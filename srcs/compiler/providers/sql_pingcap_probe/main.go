// Exact, read-only secondary MySQL syntax probe. This does not index symbols.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sort"

	"github.com/pingcap/parser"
	"github.com/pingcap/parser/ast"
	_ "github.com/pingcap/parser/test_driver"
)

type input struct {
	File   string `json:"file"`
	Source string `json:"source"`
}

type result struct {
	File       string         `json:"file"`
	SHA256     string         `json:"sha256"`
	Statements int            `json:"statements"`
	NodeTypes  map[string]int `json:"nodeTypes,omitempty"`
	Tables     []tableDecl    `json:"tables,omitempty"`
	Warnings   []string       `json:"warnings,omitempty"`
	Error      string         `json:"error,omitempty"`
}

type tableDecl struct {
	Statement int      `json:"statement"`
	Name      string   `json:"name"`
	Columns   []string `json:"columns"`
}

type typeCounter struct{ counts map[string]int }

func (v typeCounter) Enter(node ast.Node) (ast.Node, bool) {
	typ := reflect.TypeOf(node)
	if typ.Kind() == reflect.Ptr {
		typ = typ.Elem()
	}
	v.counts[typ.Name()]++
	return node, false
}

func (v typeCounter) Leave(node ast.Node) (ast.Node, bool) { return node, true }

func probe(files []input) []result {
	output := make([]result, 0, len(files))
	for _, file := range files {
		hash := sha256.Sum256([]byte(file.Source))
		entry := result{File: file.File, SHA256: hex.EncodeToString(hash[:])}
		statements, warnings, err := parser.New().Parse(file.Source, "utf8mb4", "utf8mb4_bin")
		for _, warning := range warnings {
			entry.Warnings = append(entry.Warnings, warning.Error())
		}
		if err != nil {
			entry.Error = err.Error()
		} else {
			entry.Statements = len(statements)
			entry.NodeTypes = make(map[string]int)
			visitor := typeCounter{counts: entry.NodeTypes}
			for number, statement := range statements {
				if _, ok := statement.Accept(visitor); !ok {
					entry.Error = "AST traversal failed"
					break
				}
				if create, ok := statement.(*ast.CreateTableStmt); ok {
					if create.Table == nil || create.Table.Name.O == "" {
						entry.Error = "CREATE TABLE lacks a literal table name"
						break
					}
					declaration := tableDecl{Statement: number, Name: create.Table.Name.O}
					for _, column := range create.Cols {
						if column.Name == nil || column.Name.Name.O == "" {
							entry.Error = "CREATE TABLE has a nonliteral column name"
							break
						}
						declaration.Columns = append(declaration.Columns, column.Name.Name.O)
					}
					if entry.Error != "" {
						break
					}
					entry.Tables = append(entry.Tables, declaration)
				}
			}
		}
		sort.Strings(entry.Warnings)
		output = append(output, entry)
	}
	return output
}

func main() {
	var files []input
	if err := json.NewDecoder(os.Stdin).Decode(&files); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(probe(files)); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
}
