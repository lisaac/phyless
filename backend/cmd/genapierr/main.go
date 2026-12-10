// Command genapierr scans the backend for apierr.Def(<code>, <zh template>)
// calls and writes frontend/src/i18n/generated/errorCodes.ts: the ErrorCode
// union, each code's template parameter names and the zh template table.
//
// Run it through `go generate ./...` (the directive lives in
// internal/apierr). Both Def arguments must be string literals; anything else
// fails with file:line. See docs/i18n.md 「错误码协议」.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"phyless/backend/internal/apierr"
)

const (
	apierrImport = "phyless/backend/internal/apierr"
	outRel       = "frontend/src/i18n/generated/errorCodes.ts"
	backendRel   = "backend"
)

type def struct {
	code, template, pos string
}

func main() {
	root := flag.String("root", "", "repository root (default: directory holding go.mod, searched upward)")
	flag.Parse()
	if *root == "" {
		r, err := findRoot()
		if err != nil {
			fail(err)
		}
		*root = r
	}
	out, err := generate(*root)
	if err != nil {
		fail(err)
	}
	path := filepath.Join(*root, outRel)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		fail(err)
	}
	if err := os.WriteFile(path, out, 0o644); err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "genapierr:", err)
	os.Exit(1)
}

// findRoot walks up from the working directory to the directory with go.mod.
func findRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("go.mod not found above working directory")
		}
		dir = parent
	}
}

// generate scans <root>/backend and renders the TypeScript file.
func generate(root string) ([]byte, error) {
	defs, err := scan(root)
	if err != nil {
		return nil, err
	}
	return render(defs), nil
}

func scan(root string) ([]def, error) {
	fset := token.NewFileSet()
	var defs []def
	var errs []string
	walkRoot := filepath.Join(root, backendRel)
	err := filepath.WalkDir(walkRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if path != walkRoot && (name == "testdata" || name == "node_modules" || strings.HasPrefix(name, ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		f, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		local := ""
		for _, imp := range f.Imports {
			if p, _ := strconv.Unquote(imp.Path.Value); p == apierrImport {
				local = "apierr"
				if imp.Name != nil {
					local = imp.Name.Name
				}
			}
		}
		if local == "" || local == "_" {
			return nil
		}
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "Def" {
				return true
			}
			if x, ok := sel.X.(*ast.Ident); !ok || x.Name != local {
				return true
			}
			pos := relPos(root, fset.Position(call.Pos()))
			if len(call.Args) != 2 {
				errs = append(errs, pos+": apierr.Def needs exactly 2 arguments")
				return true
			}
			var vals [2]string
			for i, a := range call.Args {
				lit, ok := a.(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					errs = append(errs, relPos(root, fset.Position(a.Pos()))+": apierr.Def arguments must be string literals")
					return true
				}
				v, err := strconv.Unquote(lit.Value)
				if err != nil {
					errs = append(errs, pos+": "+err.Error())
					return true
				}
				vals[i] = v
			}
			defs = append(defs, def{code: vals[0], template: vals[1], pos: pos})
			return true
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	seen := map[string]string{}
	for _, d := range defs {
		if !apierr.CodePattern.MatchString(d.code) {
			errs = append(errs, fmt.Sprintf("%s: invalid code %q (want %s)", d.pos, d.code, apierr.CodePattern))
		}
		if prev, dup := seen[d.code]; dup {
			errs = append(errs, fmt.Sprintf("%s: duplicate code %q (first at %s)", d.pos, d.code, prev))
		}
		seen[d.code] = d.pos
	}
	if len(errs) > 0 {
		sort.Strings(errs)
		return nil, fmt.Errorf("%s", strings.Join(errs, "\n"))
	}
	sort.Slice(defs, func(i, j int) bool { return defs[i].code < defs[j].code })
	return defs, nil
}

func relPos(root string, p token.Position) string {
	if rel, err := filepath.Rel(root, p.Filename); err == nil {
		p.Filename = filepath.ToSlash(rel)
	}
	return fmt.Sprintf("%s:%d", p.Filename, p.Line)
}

// tsString renders s as a double-quoted TS string literal.
func tsString(s string) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	return strings.TrimSuffix(b.String(), "\n")
}

func render(defs []def) []byte {
	var b strings.Builder
	b.WriteString("// Code generated by genapierr. DO NOT EDIT.\n")
	b.WriteString("// Source: apierr.Def calls in backend/ (run `go generate ./...` in backend).\n\n")
	b.WriteString("export type ErrorCode =")
	if len(defs) == 0 {
		b.WriteString(" never;\n")
	} else {
		for _, d := range defs {
			b.WriteString("\n  | " + tsString(d.code))
		}
		b.WriteString(";\n")
	}
	b.WriteString("\nexport const ERROR_PARAMS: { [K in ErrorCode]: readonly string[] } = {\n")
	for _, d := range defs {
		names := apierr.Placeholders(d.template)
		quoted := make([]string, len(names))
		for i, n := range names {
			quoted[i] = tsString(n)
		}
		fmt.Fprintf(&b, "  %s: [%s],\n", tsString(d.code), strings.Join(quoted, ", "))
	}
	b.WriteString("};\n")
	b.WriteString("\nexport const ERROR_ZH: Record<ErrorCode, string> = {\n")
	for _, d := range defs {
		fmt.Fprintf(&b, "  %s: %s,\n", tsString(d.code), tsString(d.template))
	}
	b.WriteString("};\n")
	return []byte(b.String())
}
