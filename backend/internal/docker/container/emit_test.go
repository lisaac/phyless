package container

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"testing"

	"phyless/backend/internal/apierr"
)

func TestEmitCarriesCodes(t *testing.T) {
	var buf bytes.Buffer
	EmitMsg(&buf, MsgPullingImage.New(apierr.P{"image": "nginx:1"}))
	EmitDoneMsg(&buf, "abc", MsgUpgradeDone.New(apierr.P{"id": "abc"}))
	EmitError(&buf, fmt.Errorf("ctx: %w", ErrUpgradePull.Wrap(errors.New("denied"), nil)))
	EmitError(&buf, errors.New("raw daemon error"))
	EmitStream(&buf, "  | %s", "log line")

	dec := json.NewDecoder(&buf)
	var got []map[string]any
	for dec.More() {
		var ev map[string]any
		if err := dec.Decode(&ev); err != nil {
			t.Fatal(err)
		}
		got = append(got, ev)
	}
	if len(got) != 5 {
		t.Fatalf("events = %v", got)
	}
	if got[0]["stream"] != "正在拉取镜像 nginx:1 …" || got[0]["code"] != "container.pulling_image" || got[0]["params"].(map[string]any)["image"] != "nginx:1" {
		t.Fatalf("msg = %v", got[0])
	}
	if got[1]["container_id"] != "abc" || got[1]["code"] != "container.upgrade_done" {
		t.Fatalf("done = %v", got[1])
	}
	if got[2]["error"] != "ctx: pull 失败: denied" || got[2]["code"] != "container.upgrade_pull_failed" {
		t.Fatalf("error = %v", got[2])
	}
	if _, ok := got[3]["code"]; ok || got[3]["error"] != "raw daemon error" {
		t.Fatalf("raw error = %v", got[3])
	}
	if _, ok := got[4]["code"]; ok || got[4]["stream"] != "  | log line" {
		t.Fatalf("raw stream = %v", got[4])
	}
}
