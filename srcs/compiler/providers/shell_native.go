// Command shell-symbols indexes frozen Bash syntax without executing it.
// Build against mvdan.cc/sh/v3 at the audited v3.10.0 source commit.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"unicode/utf8"

	"mvdan.cc/sh/v3/syntax"
)

const parserCommit = "392da98b03853d889822bc2f62d61f4f92f37fa4"

// Every AST form is accounted for. New grammar constructs fail before a
// project receipt can be signed, rather than silently inheriting old roles.
var reviewedNodes = map[string]bool{}

func init() {
	for _, name := range strings.Fields(`File Comment Stmt Assign Redirect CallExpr Subshell Block
		IfClause WhileClause ForClause WordIter CStyleLoop BinaryCmd FuncDecl Word Lit
		SglQuoted DblQuoted CmdSubst ParamExp Slice Replace Expansion ArithmExp ArithmCmd
		BinaryArithm UnaryArithm ParenArithm CaseClause CaseItem TestClause BinaryTest
		UnaryTest ParenTest DeclClause ArrayExpr ArrayElem ExtGlob ProcSubst TimeClause
		CoprocClause LetClause BraceExp TestDecl`) {
		reviewedNodes["*syntax."+name] = true
	}
}

type request struct {
	Directory string   `json:"directory"`
	Files     []string `json:"files"`
	Guides    string   `json:"guides"`
	Parser    struct {
		SourceCommit string `json:"sourceCommit"`
		GuidesSha256 string `json:"guidesSha256"`
	} `json:"parser"`
}
type card struct {
	Title   string        `json:"titleZh"`
	Body    string        `json:"bodyZh"`
	Sources []interface{} `json:"sources"`
}
type guideCorpus struct {
	Schema        int             `json:"schema"`
	Language      string          `json:"language"`
	SyntaxVersion string          `json:"syntaxVersion"`
	Guides        map[string]card `json:"guides"`
}
type span struct {
	File  string `json:"file"`
	Start uint   `json:"start"`
	End   uint   `json:"end"`
}
type symbol struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Kind        string `json:"kind"`
	Language    string `json:"language"`
	Status      string `json:"status"`
	Definitions []span `json:"definitions"`
}
type guide struct {
	ID       string        `json:"id"`
	Language string        `json:"language"`
	Title    string        `json:"titleZh"`
	Body     string        `json:"bodyZh"`
	Sources  []interface{} `json:"sources"`
}
type occurrence struct {
	File   string `json:"file"`
	Start  uint   `json:"start"`
	End    uint   `json:"end"`
	Symbol string `json:"symbol,omitempty"`
	Guide  string `json:"guide,omitempty"`
	Role   string `json:"role"`
}
type dynamic struct {
	File   string `json:"file"`
	Start  uint   `json:"start"`
	Reason string `json:"reason"`
}
type sourceFile struct {
	Text     string `json:"text"`
	Hash     string `json:"hash"`
	Language string `json:"language"`
}
type result struct {
	Version      int                    `json:"version"`
	Backend      string                 `json:"backend"`
	Files        map[string]sourceFile  `json:"files"`
	Compiled     []string               `json:"compiled"`
	Symbols      []symbol               `json:"symbols"`
	Guides       []guide                `json:"guides"`
	Occurrences  []occurrence           `json:"occurrences"`
	Dynamic      []dynamic              `json:"dynamic"`
	Unresolved   []interface{}          `json:"unresolved"`
	Diagnostics  []interface{}          `json:"diagnostics"`
	Capabilities map[string]interface{} `json:"capabilities"`
}

func hash(data []byte) string { d := sha256.Sum256(data); return hex.EncodeToString(d[:]) }

func run(req request) (result, error) {
	r := result{Version: 1, Backend: "mvdan-shell/v3.10.0", Files: map[string]sourceFile{},
		Compiled: []string{}, Symbols: []symbol{}, Guides: []guide{}, Occurrences: []occurrence{},
		Dynamic: []dynamic{}, Unresolved: []interface{}{}, Diagnostics: []interface{}{},
		Capabilities: map[string]interface{}{"shell": map[string]string{
			"definition": "dynamic", "references": "dynamic", "explain": "complete"}}}
	if req.Parser.SourceCommit != parserCommit {
		return r, fmt.Errorf("Shell parser source commit differs from frozen configuration")
	}
	guideBytes, err := os.ReadFile(req.Guides)
	if err != nil {
		return r, err
	}
	if hash(guideBytes) != req.Parser.GuidesSha256 {
		return r, fmt.Errorf("Shell guide corpus differs from frozen configuration")
	}
	var corpus guideCorpus
	if err := json.Unmarshal(guideBytes, &corpus); err != nil {
		return r, err
	}
	if corpus.Schema != 1 || corpus.Language != "shell" || corpus.SyntaxVersion != "Bash / mvdan.cc/sh/v3 v3.10.0 audited subset" {
		return r, fmt.Errorf("unsupported Shell guide corpus")
	}
	guideIDs := map[string]string{}
	for key, card := range corpus.Guides {
		if card.Title == "" || len(card.Body) < 80 || len(card.Sources) == 0 {
			return r, fmt.Errorf("incomplete Shell card: %s", key)
		}
		encoded, _ := json.Marshal([]interface{}{corpus.SyntaxVersion, key, card})
		id := hash(encoded)
		guideIDs[key] = id
		r.Guides = append(r.Guides, guide{ID: id, Language: "shell", Title: card.Title, Body: card.Body, Sources: card.Sources})
	}
	sort.Slice(r.Guides, func(i, j int) bool { return r.Guides[i].ID < r.Guides[j].ID })
	root, err := filepath.EvalSymlinks(req.Directory)
	if err != nil {
		return r, err
	}
	if !filepath.IsAbs(root) {
		return r, fmt.Errorf("Shell workspace must be absolute")
	}
	sort.Strings(req.Files)
	seen := map[string]bool{}
	for _, name := range req.Files {
		if name == "" || filepath.IsAbs(name) || strings.Contains(name, "\\") ||
			strings.ContainsAny(name, "\x00\n\r") || name == "." ||
			strings.HasPrefix(name, "../") || strings.Contains(name, "/../") || strings.Contains(name, "//") || seen[name] {
			return r, fmt.Errorf("unsafe or repeated Shell file: %q", name)
		}
		seen[name] = true
		full, err := filepath.EvalSymlinks(filepath.Join(root, name))
		if err != nil {
			return r, err
		}
		if !strings.HasPrefix(full, root+string(os.PathSeparator)) {
			return r, fmt.Errorf("Shell file escapes frozen workspace: %s", name)
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return r, err
		}
		if !utf8.Valid(data) {
			return r, fmt.Errorf("invalid Shell UTF-8: %s", name)
		}
		parser := syntax.NewParser(syntax.Variant(syntax.LangBash), syntax.KeepComments(true))
		file, err := parser.Parse(strings.NewReader(string(data)), name)
		if err != nil {
			return r, fmt.Errorf("%s: %w", name, err)
		}
		r.Files[name] = sourceFile{Text: string(data), Hash: hash(data), Language: "shell"}
		r.Compiled = append(r.Compiled, name)
		functions := map[string]string{}
		for _, stmt := range file.Stmts {
			if decl, ok := stmt.Cmd.(*syntax.FuncDecl); ok {
				key := decl.Name.Value
				if functions[key] != "" {
					return r, fmt.Errorf("duplicate top-level Shell function %s in %s requires flow audit", key, name)
				}
				id := hash([]byte("shell-function/1\x00" + name + "\x00" + key))
				functions[key] = id
				def := span{File: name, Start: decl.Name.Pos().Offset(), End: decl.Name.End().Offset()}
				r.Symbols = append(r.Symbols, symbol{ID: id, Name: key, Kind: "function", Language: "shell", Status: "static", Definitions: []span{def}})
				r.Occurrences = append(r.Occurrences, occurrence{File: name, Start: def.Start, End: def.End, Symbol: id, Role: "definition"})
			}
		}
		var roleError error
		syntax.Walk(file, func(node syntax.Node) bool {
			if node == nil {
				return false
			}
			if kind := reflect.TypeOf(node).String(); !reviewedNodes[kind] {
				roleError = fmt.Errorf("unaudited Shell AST role %s in %s", kind, name)
				return false
			}
			switch n := node.(type) {
			case *syntax.ParamExp:
				r.Dynamic = append(r.Dynamic, dynamic{File: name, Start: n.Pos().Offset(), Reason: "Shell parameter expansion depends on runtime environment, assignment order and sourcing"})
			case *syntax.Assign:
				r.Dynamic = append(r.Dynamic, dynamic{File: name, Start: n.Pos().Offset(), Reason: "Shell assignment value and effective scope depend on execution flow"})
			case *syntax.CmdSubst:
				r.Dynamic = append(r.Dynamic, dynamic{File: name, Start: n.Pos().Offset(), Reason: "command substitution executes in a runtime environment and may change computed arguments"})
			case *syntax.Redirect:
				r.Dynamic = append(r.Dynamic, dynamic{File: name, Start: n.Pos().Offset(), Reason: "redirection target and filesystem effect are resolved at execution time"})
			case *syntax.ProcSubst:
				r.Dynamic = append(r.Dynamic, dynamic{File: name, Start: n.Pos().Offset(), Reason: "process substitution creates a runtime stream, not a static source link"})
			case *syntax.CallExpr:
				if len(n.Args) == 0 {
					break
				}
				word := n.Args[0]
				command := word.Lit()
				start, end := word.Pos().Offset(), word.End().Offset()
				if id := functions[command]; id != "" {
					r.Occurrences = append(r.Occurrences, occurrence{File: name, Start: start, End: end, Symbol: id, Role: "reference"})
				} else if id := guideIDs[command]; id != "" {
					r.Occurrences = append(r.Occurrences, occurrence{File: name, Start: start, End: end, Guide: id, Role: "guide"})
				} else {
					r.Dynamic = append(r.Dynamic, dynamic{File: name, Start: start, Reason: "command resolution depends on PATH, shell functions, aliases or runtime expansion"})
				}
			}
			return true
		})
		if roleError != nil {
			return r, roleError
		}
	}
	return r, nil
}

func main() {
	var req request
	input, err := io.ReadAll(io.LimitReader(os.Stdin, 128<<20))
	if err == nil {
		err = json.Unmarshal(input, &req)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	result, err := run(req)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
