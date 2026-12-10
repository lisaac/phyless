// Package apierr defines phyless's structured, user-visible error (and
// message) codes. See docs/i18n.md 「错误码协议」.
//
// Every user-visible text phyless itself authors is declared once as a
// package-level Kind:
//
//	var ErrFoo = apierr.Def("compose.foo_failed", "无法处理 {{name}}：{{detail}}")
//
// and raised with ErrFoo.New(apierr.P{"name": n}) or ErrFoo.Wrap(err, p).
// Both arguments of Def must be string literals: cmd/genapierr scans them to
// generate frontend/src/i18n/generated/errorCodes.ts (go generate ./...).
//
// The zh template is the fallback text: (*Error).Error() renders it, so logs
// and existing err.Error() consumers keep working, and API responses carry
// it in "error" next to "code"/"params" for clients that cannot translate.
//
// Params are plain strings that reach the browser verbatim; never put
// passwords, tokens, registry credentials, .env values or headers in them.
package apierr

//go:generate go run phyless/backend/cmd/genapierr

import (
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// CodePattern is the required shape of a code: "<domain>.<snake_case>".
var CodePattern = regexp.MustCompile(`^[a-z]+(\.[a-z0-9_]+)+$`)

// PlaceholderPattern matches a {{name}} template placeholder (inner spaces
// allowed, matching the frontend's resolveTemplate).
var PlaceholderPattern = regexp.MustCompile(`\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}`)

// P holds template parameters. Values are shown to the user verbatim.
type P map[string]string

// Kind is one registered code with its zh fallback template.
type Kind struct {
	code     string
	template string
}

var (
	registryMu sync.Mutex
	registry   = map[string]*Kind{}
)

// Def registers a code. It panics (at package init) when the code does not
// match CodePattern or was already registered. Both arguments must be string
// literals so cmd/genapierr can extract them.
func Def(code, zhTemplate string) *Kind {
	if !CodePattern.MatchString(code) {
		panic(fmt.Sprintf("apierr: invalid code %q (want %s)", code, CodePattern))
	}
	registryMu.Lock()
	defer registryMu.Unlock()
	if _, dup := registry[code]; dup {
		panic(fmt.Sprintf("apierr: duplicate code %q", code))
	}
	k := &Kind{code: code, template: zhTemplate}
	registry[code] = k
	return k
}

// Code returns the registered code.
func (k *Kind) Code() string { return k.code }

// Template returns the zh fallback template.
func (k *Kind) Template() string { return k.template }

// New returns an *Error of this kind. p may be nil.
func (k *Kind) New(p P) *Error {
	return &Error{kind: k, params: clone(p)}
}

// Wrap returns an *Error of this kind wrapping err. Unless p already sets
// "detail", it is filled from err (see Nest). A nil err behaves like New.
func (k *Kind) Wrap(err error, p P) *Error {
	params := clone(p)
	if err != nil {
		if _, ok := params["detail"]; !ok {
			if params == nil {
				params = P{}
			}
			Nest(params, "detail", err)
		}
	}
	return &Error{kind: k, params: params, cause: err}
}

// Nest sets p[name] to err's zh text and, when err is phyless-authored,
// also its structure, so a client renders the inner text in its own
// language instead of showing the zh fallback inside a translated sentence:
//
//	name.code, name.<param>...   err is an *Error (its params nest further)
//	name.n, name.0..., name.1... err is an errors.Join; parts nest the same way
//
// Anything else (daemon text, fmt.Errorf wrapping) is only the plain text.
func Nest(p P, name string, err error) {
	p[name] = err.Error()
	switch e := err.(type) {
	case *Error:
		p[name+".code"] = e.kind.code
		for k, v := range e.params {
			p[name+"."+k] = v
		}
	case interface{ Unwrap() []error }:
		parts := e.Unwrap()
		p[name+".n"] = fmt.Sprint(len(parts))
		for i, part := range parts {
			Nest(p, fmt.Sprintf("%s.%d", name, i), part)
		}
	}
}

// Matches reports whether err's chain contains an *Error of this Kind.
func (k *Kind) Matches(err error) bool {
	return errors.Is(err, &Error{kind: k})
}

// Error is an instance of a Kind with concrete params.
type Error struct {
	kind   *Kind
	params P
	cause  error
}

// Error renders the zh template with the params.
func (e *Error) Error() string { return Render(e.kind.template, e.params) }

// Unwrap returns the wrapped error, if any.
func (e *Error) Unwrap() error { return e.cause }

// Is reports whether target is an *Error of the same Kind, so a package-level
// e.g. `var ErrX = kind.New(nil)` works as an errors.Is sentinel.
func (e *Error) Is(target error) bool {
	t, ok := target.(*Error)
	return ok && t.kind == e.kind
}

// Of returns the first *Error in err's chain, or nil.
func Of(err error) *Error {
	var ae *Error
	if errors.As(err, &ae) {
		return ae
	}
	return nil
}

// Code returns the error's code.
func (e *Error) Code() string { return e.kind.code }

// Kind returns the error's Kind.
func (e *Error) Kind() *Kind { return e.kind }

// Params returns a copy of the params (nil when there are none).
func (e *Error) Params() P { return clone(e.params) }

// Render substitutes {{name}} placeholders with p. A placeholder without a
// value is left in place verbatim (never panics), which keeps the gap visible
// instead of silently producing a malformed sentence.
func Render(template string, p P) string {
	if !strings.Contains(template, "{{") {
		return template
	}
	return PlaceholderPattern.ReplaceAllStringFunc(template, func(m string) string {
		name := PlaceholderPattern.FindStringSubmatch(m)[1]
		if v, ok := p[name]; ok {
			return v
		}
		return m
	})
}

// Placeholders returns the sorted, de-duplicated parameter names used in a
// template.
func Placeholders(template string) []string {
	seen := map[string]bool{}
	names := []string{}
	for _, m := range PlaceholderPattern.FindAllStringSubmatch(template, -1) {
		if !seen[m[1]] {
			seen[m[1]] = true
			names = append(names, m[1])
		}
	}
	sort.Strings(names)
	return names
}

// Registered returns every registered Kind sorted by code.
func Registered() []*Kind {
	registryMu.Lock()
	defer registryMu.Unlock()
	out := make([]*Kind, 0, len(registry))
	for _, k := range registry {
		out = append(out, k)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].code < out[j].code })
	return out
}

func clone(p P) P {
	if len(p) == 0 {
		return nil
	}
	out := make(P, len(p))
	for k, v := range p {
		out[k] = v
	}
	return out
}
