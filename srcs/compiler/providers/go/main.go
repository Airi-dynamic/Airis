// Batch semantic extraction: go/packages + go/types, no per-token language-server requests.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"unicode/utf8"

	"golang.org/x/tools/go/packages"
)

type Input struct {
	Directory  string   `json:"directory"`
	Module     string   `json:"module"`
	Patterns   []string `json:"patterns"`
	BuildFlags []string `json:"buildFlags"`
}
type Source struct {
	Text     string `json:"text"`
	Hash     string `json:"hash"`
	Language string `json:"language"`
}
type Location struct {
	File  string `json:"file"`
	Start int    `json:"start"`
	End   int    `json:"end"`
}
type Symbol struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	Kind        string     `json:"kind"`
	Definitions []Location `json:"definitions"`
	Language    string     `json:"language"`
	Status      string     `json:"status"`
}
type Occurrence struct {
	Location
	Symbol string `json:"symbol"`
	Role   string `json:"role"`
}
type Output struct {
	Version     int               `json:"version"`
	Backend     string            `json:"backend"`
	Files       map[string]Source `json:"files"`
	Symbols     []Symbol          `json:"symbols"`
	Occurrences []Occurrence      `json:"occurrences"`
	Unresolved  []Location        `json:"unresolved"`
	Diagnostics []string          `json:"diagnostics"`
	Compiled    []string          `json:"compiled"`
}

func sum(s string) string { hash := sha256.Sum256([]byte(s)); return hex.EncodeToString(hash[:]) }

func run() error {
	var input Input
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return err
	}
	root, err := filepath.Abs(input.Directory)
	if err != nil {
		return err
	}
	directory := filepath.Join(root, input.Module)
	if directory != root && !strings.HasPrefix(directory, root+string(os.PathSeparator)) {
		return fmt.Errorf("module escapes snapshot")
	}
	if len(input.Patterns) == 0 {
		input.Patterns = []string{"./..."}
	}
	fset := token.NewFileSet()
	config := &packages.Config{Dir: directory, Fset: fset, Mode: packages.LoadAllSyntax | packages.NeedModule, Tests: true, BuildFlags: input.BuildFlags}
	loaded, err := packages.Load(config, input.Patterns...)
	if err != nil {
		return err
	}
	if len(loaded) == 0 {
		return fmt.Errorf("no Go packages matched")
	}
	output := Output{Version: 1, Backend: "go/packages-v0.28.0/" + runtime.Version() + "/2", Files: map[string]Source{}, Symbols: []Symbol{}, Occurrences: []Occurrence{}, Unresolved: []Location{}, Diagnostics: []string{}, Compiled: []string{}}
	all := []*packages.Package{}
	packages.Visit(loaded, nil, func(pkg *packages.Package) {
		all = append(all, pkg)
		for _, issue := range pkg.Errors {
			output.Diagnostics = append(output.Diagnostics, issue.Error())
		}
	})
	if len(output.Diagnostics) > 0 {
		sort.Strings(output.Diagnostics)
		return fmt.Errorf("Go semantic analysis failed:\n%s", strings.Join(output.Diagnostics, "\n"))
	}
	sort.Slice(all, func(i, j int) bool { return all[i].ID < all[j].ID })
	paths := map[string]string{}
	compiled := map[string]bool{}
	for _, pkg := range all {
		for _, name := range pkg.CompiledGoFiles {
			absolute, err := filepath.Abs(name)
			if err != nil {
				return err
			}
			if _, ok := paths[absolute]; ok {
				continue
			}
			bytes, err := os.ReadFile(absolute)
			if err != nil {
				return err
			}
			if len(bytes) > 64<<20 {
				return fmt.Errorf("Go source exceeds budget: %s", name)
			}
			if !utf8.Valid(bytes) {
				return fmt.Errorf("Go source is not valid UTF-8: %s", name)
			}
			relative, err := filepath.Rel(root, absolute)
			if err != nil {
				return err
			}
			relative = filepath.ToSlash(relative)
			if relative == ".." || strings.HasPrefix(relative, "../") {
				relative = "@dependencies/" + sum(string(bytes)) + "/" + filepath.Base(absolute)
			} else {
				compiled[relative] = true
			}
			paths[absolute] = relative
			output.Files[relative] = Source{string(bytes), sum(string(bytes)), "go"}
		}
	}
	locate := func(pos token.Pos, length int) (Location, error) {
		p := fset.PositionFor(pos, false)
		name, ok := paths[p.Filename]
		if !ok {
			return Location{}, fmt.Errorf("Go location outside captured sources: %s", p.Filename)
		}
		if p.Offset < 0 || p.Offset+length > len(output.Files[name].Text) {
			return Location{}, fmt.Errorf("invalid Go source position")
		}
		return Location{name, p.Offset, p.Offset + length}, nil
	}
	definitions := map[types.Object]Location{}
	packageDeclarations := map[string]Location{}
	for _, pkg := range all {
		for _, file := range pkg.Syntax {
			loc, err := locate(file.Name.Pos(), len(file.Name.Name))
			if err != nil {
				return err
			}
			if _, ok := packageDeclarations[pkg.PkgPath]; !ok {
				packageDeclarations[pkg.PkgPath] = loc
			}
		}
		if pkg.TypesInfo == nil {
			continue
		}
		for name, obj := range pkg.TypesInfo.Defs {
			if obj == nil {
				continue
			}
			loc, err := locate(name.Pos(), len(name.Name))
			if err != nil {
				return err
			}
			definitions[obj] = loc
		}
	}
	identities := map[types.Object]string{}
	symbols := map[string]Symbol{}
	identity := func(obj types.Object) (string, error) {
		if id, ok := identities[obj]; ok {
			return id, nil
		}
		decls := []Location{}
		status := "static"
		if loc, ok := definitions[obj]; ok {
			decls = append(decls, loc)
		} else if imported, ok := obj.(*types.PkgName); ok {
			if loc, exists := packageDeclarations[imported.Imported().Path()]; exists {
				decls = append(decls, loc)
			} else if imported.Imported() == types.Unsafe {
				status = "builtin"
			} else {
				return "", fmt.Errorf("imported package source not captured: %s", imported.Imported().Path())
			}
		} else if obj.Pos().IsValid() {
			loc, err := locate(obj.Pos(), len(obj.Name()))
			if err != nil {
				return "", err
			}
			if output.Files[loc.File].Text[loc.Start:loc.End] != obj.Name() {
				return "", fmt.Errorf("Go declaration position does not identify its name: %s", obj.Name())
			}
			decls = append(decls, loc)
		} else {
			status = "builtin"
		}
		pkgPath := ""
		if obj.Pkg() != nil {
			pkgPath = obj.Pkg().Path()
		}
		serialized, _ := json.Marshal(decls)
		kind := fmt.Sprintf("%T", obj)
		id := sum("go/1\x00" + pkgPath + "\x00" + kind + "\x00" + obj.Name() + "\x00" + string(serialized))
		identities[obj] = id
		symbols[id] = Symbol{id, obj.Name(), kind, decls, "go", status}
		return id, nil
	}
	for _, pkg := range all {
		if pkg.TypesInfo == nil {
			return fmt.Errorf("Go package lacks type information: %s", pkg.ID)
		}
		collect := func(values map[*ast.Ident]types.Object, role string) error {
			for name, obj := range values {
				if obj == nil {
					continue
				}
				loc, err := locate(name.Pos(), len(name.Name))
				if err != nil {
					return err
				}
				if !compiled[loc.File] {
					continue
				}
				id, err := identity(obj)
				if err != nil {
					return err
				}
				output.Occurrences = append(output.Occurrences, Occurrence{loc, id, role})
			}
			return nil
		}
		if err := collect(pkg.TypesInfo.Defs, "definition"); err != nil {
			return err
		}
		if err := collect(pkg.TypesInfo.Uses, "reference"); err != nil {
			return err
		}
		for _, file := range pkg.Syntax {
			var auditErr error
			ast.Inspect(file, func(node ast.Node) bool {
				name, ok := node.(*ast.Ident)
				if !ok || name == file.Name || name.Name == "_" || pkg.TypesInfo.Defs[name] != nil || pkg.TypesInfo.Uses[name] != nil || auditErr != nil {
					return true
				}
				loc, err := locate(name.Pos(), len(name.Name))
				if err != nil {
					auditErr = err
					return false
				}
				if compiled[loc.File] {
					output.Unresolved = append(output.Unresolved, loc)
				}
				return true
			})
			if auditErr != nil {
				return auditErr
			}
		}
	}
	for _, symbol := range symbols {
		output.Symbols = append(output.Symbols, symbol)
	}
	// Reference scope is the frozen project. Preserve dependency source only for real definition targets.
	needed := map[string]bool{}
	for name := range compiled {
		needed[name] = true
	}
	for _, symbol := range symbols {
		for _, loc := range symbol.Definitions {
			needed[loc.File] = true
		}
	}
	for name := range output.Files {
		if !needed[name] {
			delete(output.Files, name)
		}
	}
	sort.Slice(output.Symbols, func(i, j int) bool { return output.Symbols[i].ID < output.Symbols[j].ID })
	sort.Slice(output.Occurrences, func(i, j int) bool {
		a, b := output.Occurrences[i], output.Occurrences[j]
		if a.File != b.File {
			return a.File < b.File
		}
		if a.Start != b.Start {
			return a.Start < b.Start
		}
		if a.End != b.End {
			return a.End < b.End
		}
		if a.Symbol != b.Symbol {
			return a.Symbol < b.Symbol
		}
		return a.Role < b.Role
	})
	for name := range compiled {
		output.Compiled = append(output.Compiled, name)
	}
	sort.Strings(output.Compiled)
	return json.NewEncoder(os.Stdout).Encode(output)
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
