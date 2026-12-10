package compose

import (
	"bytes"
	"testing"

	"phyless/backend/internal/apierr"
)

var testMsg = apierr.Def("composetest.msg", "完成 {{name}}")

func TestNDJSONWriterEmitMsgFlushesPendingFirst(t *testing.T) {
	var buf bytes.Buffer
	w := NewNDJSONWriter(&buf)
	_, _ = w.Write([]byte("partial"))
	w.EmitMsg(testMsg.New(apierr.P{"name": "x"}))
	want := `{"stream":"partial"}` + "\n" + `{"stream":"完成 x","code":"composetest.msg","params":{"name":"x"}}` + "\n"
	if buf.String() != want || w.Err() != nil {
		t.Fatalf("got %q", buf.String())
	}
}
