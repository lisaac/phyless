package apierr

import (
	"errors"
	"fmt"
	"reflect"
	"testing"
)

func mustPanic(t *testing.T, name string, f func()) {
	t.Helper()
	defer func() {
		if recover() == nil {
			t.Fatalf("%s: expected panic", name)
		}
	}()
	f()
}

func TestDefValidatesCode(t *testing.T) {
	for _, bad := range []string{"", "nodot", "Upper.case", "a.", ".a", "a.b-c", "a..b", "1a.b", "a.b c"} {
		mustPanic(t, bad, func() { Def(bad, "x") })
	}
	Def("apierrtest.valid_code_1", "x")
	Def("apierrtest.multi.seg_2", "x")
	mustPanic(t, "duplicate", func() { Def("apierrtest.valid_code_1", "y") })
}

func TestNewRendersParams(t *testing.T) {
	k := Def("apierrtest.render", "删除 {{name}} 失败（{{ count }} 项）")
	e := k.New(P{"name": "web", "count": "3"})
	if got, want := e.Error(), "删除 web 失败（3 项）"; got != want {
		t.Fatalf("Error() = %q, want %q", got, want)
	}
	if e.Code() != "apierrtest.render" {
		t.Fatalf("Code() = %q", e.Code())
	}
	if !reflect.DeepEqual(e.Params(), P{"name": "web", "count": "3"}) {
		t.Fatalf("Params() = %v", e.Params())
	}
}

func TestMissingParamLeavesPlaceholder(t *testing.T) {
	k := Def("apierrtest.missing", "a {{name}} b {{other}}")
	if got := k.New(P{"name": "x"}).Error(); got != "a x b {{other}}" {
		t.Fatalf("got %q", got)
	}
	if got := k.New(nil).Error(); got != "a {{name}} b {{other}}" {
		t.Fatalf("got %q", got)
	}
}

func TestParamsAreCopied(t *testing.T) {
	k := Def("apierrtest.copy", "{{name}}")
	p := P{"name": "a"}
	e := k.New(p)
	p["name"] = "b"
	e.Params()["name"] = "c"
	if e.Error() != "a" {
		t.Fatalf("params aliased: %q", e.Error())
	}
	if k.New(nil).Params() != nil || k.New(P{}).Params() != nil {
		t.Fatal("empty params should be nil")
	}
}

func TestWrap(t *testing.T) {
	k := Def("apierrtest.wrap", "失败：{{detail}}")
	cause := errors.New("daemon said no")
	e := k.Wrap(fmt.Errorf("ctx: %w", cause), nil)
	if e.Error() != "失败：ctx: daemon said no" {
		t.Fatalf("Error() = %q", e.Error())
	}
	if !errors.Is(e, cause) {
		t.Fatal("Unwrap chain broken")
	}
	if e.Params()["detail"] != "ctx: daemon said no" {
		t.Fatalf("detail = %q", e.Params()["detail"])
	}
	// An explicit detail wins.
	e = k.Wrap(cause, P{"detail": "custom"})
	if e.Error() != "失败：custom" {
		t.Fatalf("explicit detail overwritten: %q", e.Error())
	}
	// nil err behaves like New.
	if e := k.Wrap(nil, nil); e.Unwrap() != nil || e.Params() != nil {
		t.Fatal("Wrap(nil) should not set detail or cause")
	}
}

func TestErrorsAsAndIs(t *testing.T) {
	k := Def("apierrtest.as", "x {{name}}")
	other := Def("apierrtest.as_other", "y")
	sentinel := k.New(nil)
	err := fmt.Errorf("outer: %w", k.New(P{"name": "n"}))
	var ae *Error
	if !errors.As(err, &ae) || ae.Code() != "apierrtest.as" {
		t.Fatal("errors.As failed")
	}
	if !errors.Is(err, sentinel) {
		t.Fatal("errors.Is by kind failed")
	}
	if !k.Matches(err) || other.Matches(err) || k.Matches(errors.New("x")) || k.Matches(nil) {
		t.Fatal("Matches wrong")
	}
	if Of(err) != ae || Of(errors.New("x")) != nil || Of(nil) != nil {
		t.Fatal("Of wrong")
	}
	if errors.Is(err, other.New(nil)) {
		t.Fatal("errors.Is matched a different kind")
	}
}

func TestPlaceholders(t *testing.T) {
	got := Placeholders("{{b}} {{ a }} {{b}} {{}} {x}")
	if !reflect.DeepEqual(got, []string{"a", "b"}) {
		t.Fatalf("got %v", got)
	}
	if got := Placeholders("none"); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
}

func TestWrapNestsInnerErrors(t *testing.T) {
	outer := Def("test.nest_outer", "外层：{{detail}}")
	inner := Def("test.nest_inner", "内层 {{name}}")
	plain := Def("test.nest_plain", "纯文本")
	e := outer.Wrap(inner.New(P{"name": "x"}), nil)
	p := e.Params()
	if p["detail"] != "内层 x" || p["detail.code"] != "test.nest_inner" || p["detail.name"] != "x" {
		t.Fatalf("nested: %v", p)
	}
	j := outer.Wrap(errors.Join(plain.New(nil), errors.New("daemon")), nil).Params()
	if j["detail.n"] != "2" || j["detail.0.code"] != "test.nest_plain" || j["detail.1"] != "daemon" || j["detail.1.code"] != "" {
		t.Fatalf("join: %v", j)
	}
	// Wrapped with context: plain text only.
	if w := outer.Wrap(fmt.Errorf("ctx: %w", inner.New(nil)), nil).Params(); w["detail.code"] != "" {
		t.Fatalf("fmt wrap must stay plain: %v", w)
	}
}
