package stats

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"phyless/backend/internal/docker"
)

type fakeSource struct {
	ids      []string
	listErr  error
	delay    time.Duration // per StatsOnce call, honours ctx
	body     string
	inStats  atomic.Int32
	overlap  atomic.Bool // a list call started while a stats call was in flight
	lists    atomic.Int32
	openBody atomic.Int32
}

func (f *fakeSource) ListRunningContainers(ctx context.Context, _ ...string) ([]docker.ContainerSummary, error) {
	f.lists.Add(1)
	if f.inStats.Load() > 0 {
		f.overlap.Store(true)
	}
	if f.listErr != nil {
		return nil, f.listErr
	}
	out := make([]docker.ContainerSummary, len(f.ids))
	for i, id := range f.ids {
		out[i].ID = id
	}
	return out, nil
}

type countedBody struct {
	io.Reader
	f    *fakeSource
	once sync.Once
}

func (b *countedBody) Close() error { b.once.Do(func() { b.f.openBody.Add(-1) }); return nil }

func (f *fakeSource) StatsOnce(ctx context.Context, _ string) (io.ReadCloser, error) {
	f.inStats.Add(1)
	defer f.inStats.Add(-1)
	select {
	case <-time.After(f.delay):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	body := f.body
	if body == "" {
		body = `{"memory_stats":{"usage":100}}`
	}
	f.openBody.Add(1)
	return &countedBody{Reader: strings.NewReader(body), f: f}, nil
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func recv(t *testing.T, ch <-chan []byte) []byte {
	t.Helper()
	select {
	case f := <-ch:
		return f
	case <-time.After(5 * time.Second):
		t.Fatal("no frame")
		return nil
	}
}

func TestGoroutinesReturnToBaseline(t *testing.T) {
	base := runtime.NumGoroutine()
	src := &fakeSource{ids: []string{"a", "b", "c"}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h := newHub(ctx, src, 10*time.Millisecond, 30*time.Millisecond)

	ch, _, unsub := h.Subscribe(0)
	recv(t, ch)
	recv(t, ch)
	unsub()
	waitFor(t, "grace stop", func() bool { return runtime.NumGoroutine() <= base })
	h.mu.Lock()
	if h.running || h.histLen != 0 {
		t.Fatal("hub not reset after grace")
	}
	h.mu.Unlock()

	// Restart, then runtime cancel mid-round (slow stats) with a subscriber still attached.
	src.delay = time.Hour
	_, _, unsub = h.Subscribe(0)
	defer unsub()
	waitFor(t, "stats in flight", func() bool { return src.inStats.Load() > 0 })
	cancel()
	waitFor(t, "cancel stop", func() bool { return runtime.NumGoroutine() <= base })
	if n := src.openBody.Load(); n != 0 {
		t.Fatalf("%d bodies left open", n)
	}
}

func TestErrorTickAndProtocol(t *testing.T) {
	src := &fakeSource{listErr: errors.New("dial unix /var/run/secret.sock: refused")}
	h := newHub(t.Context(), src, 10*time.Millisecond, time.Millisecond)
	ch, hist, unsub := h.Subscribe(0)
	defer unsub()
	if string(hist) != `{"type":"hist","interval":10,"ticks":[]}` {
		t.Fatalf("empty hist = %s", hist)
	}
	f := recv(t, ch)
	var tick struct {
		Type, Error string
		T           int64
		Rows        []any
	}
	if err := json.Unmarshal(f, &tick); err != nil || tick.Type != "tick" || tick.Error != "stats unavailable" || len(tick.Rows) != 0 || tick.T == 0 {
		t.Fatalf("error tick = %s", f)
	}
	if strings.Contains(string(f), "sock") {
		t.Fatal("daemon error leaked")
	}

	recv(t, ch)
	_, hist2, unsub2 := h.Subscribe(0)
	defer unsub2()
	var hf struct {
		Type     string
		Interval int
		Ticks    []json.RawMessage
	}
	if err := json.Unmarshal(hist2, &hf); err != nil || hf.Type != "hist" || len(hf.Ticks) < 2 {
		t.Fatalf("hist = %s", hist2)
	}
}

func TestEncodeTick(t *testing.T) {
	got := string(encodeTick(time.UnixMilli(1700000000123), []row{{id: "abc", cpu: 12.345, mem: 1, memLimit: 2, rx: 3, tx: 4, blkR: 5, blkW: 6, pids: 7}}, false))
	want := `{"type":"tick","t":1700000000123,"rows":[["abc",12.3,1,2,3,4,5,6,7]]}`
	if got != want {
		t.Fatalf("got %s\nwant %s", got, want)
	}
}

func parse(t *testing.T, s string) *rawStats {
	t.Helper()
	var r rawStats
	if err := json.Unmarshal([]byte(s), &r); err != nil {
		t.Fatal(err)
	}
	return &r
}

func TestCompute(t *testing.T) {
	t0 := time.Unix(1000, 0)
	first := parse(t, `{"read":"2024-01-01T00:00:00Z",
		"cpu_stats":{"cpu_usage":{"total_usage":1000,"percpu_usage":[1,2]},"system_cpu_usage":10000},
		"memory_stats":{"usage":1000,"limit":5000,"stats":{"total_inactive_file":300,"inactive_file":100}},
		"networks":{"eth0":{"rx_bytes":100,"tx_bytes":50},"eth1":{"rx_bytes":100,"tx_bytes":50}},
		"blkio_stats":{"io_service_bytes_recursive":[{"op":"Read","value":10},{"op":"write","value":20},{"op":"Total","value":30}]},
		"pids_stats":{"current":4}}`)
	r, s := compute("x", first, nil, t0)
	if r.cpu != 0 || r.rx != 0 || r.blkW != 0 { // first sample without precpu
		t.Fatalf("first sample rates must be 0: %+v", r)
	}
	if r.mem != 700 || r.memLimit != 5000 || r.pids != 4 { // cgroup v1 cache
		t.Fatalf("first row = %+v", r)
	}

	second := parse(t, `{"read":"2024-01-01T00:00:02Z",
		"cpu_stats":{"cpu_usage":{"total_usage":2000,"percpu_usage":[1,2]},"system_cpu_usage":20000},
		"memory_stats":{"usage":1000,"stats":{"inactive_file":100}},
		"networks":{"eth0":{"rx_bytes":1100,"tx_bytes":250}},
		"blkio_stats":{"io_service_bytes_recursive":[{"op":"read","value":410},{"op":"Write","value":20}]}}`)
	r, s = compute("x", second, &s, t0.Add(time.Hour)) // read timestamps win over wall clock
	// cpu: 1000/10000 * 2 percpu * 100 = 20; rx (1100-200)/2s; tx (250-100)/2s.
	if r.cpu != 20 || r.rx != 450 || r.tx != 75 || r.blkR != 200 || r.blkW != 0 || r.mem != 900 || r.memLimit != 0 {
		t.Fatalf("second row = %+v", r)
	}

	// Counter reset (container restarted) and Podman (no stats map, no read).
	reset := parse(t, `{"cpu_stats":{"cpu_usage":{"total_usage":5},"system_cpu_usage":30000,"online_cpus":4},
		"memory_stats":{"usage":800},"networks":{"eth0":{"rx_bytes":1,"tx_bytes":1}}}`)
	r, _ = compute("x", reset, &s, t0)
	if r.cpu != 0 || r.rx != 0 || r.tx != 0 || r.mem != 800 {
		t.Fatalf("reset row = %+v", r)
	}

	// First sample from an old daemon that filled precpu; online_cpus wins.
	old := parse(t, `{"cpu_stats":{"cpu_usage":{"total_usage":3000},"system_cpu_usage":20000,"online_cpus":4},
		"precpu_stats":{"cpu_usage":{"total_usage":1000},"system_cpu_usage":10000},
		"memory_stats":{"usage":1000,"stats":{"total_inactive_file":2000,"inactive_file":100}}}`)
	r, _ = compute("x", old, nil, t0)
	if r.cpu != 80 || r.mem != 900 { // v1 key present but >= usage falls through to v2
		t.Fatalf("precpu row = %+v", r)
	}

	// Wall clock fallback when the daemon sends no read time.
	a, b := parse(t, `{"networks":{"e":{"rx_bytes":0}}}`), parse(t, `{"networks":{"e":{"rx_bytes":1000}}}`)
	_, sa := compute("x", a, nil, t0)
	if r, _ = compute("x", b, &sa, t0.Add(4*time.Second)); r.rx != 250 {
		t.Fatalf("wall rate = %d", r.rx)
	}
}

func TestPrevDroppedForGoneContainers(t *testing.T) {
	src := &fakeSource{ids: []string{"a", "b"}}
	h := newHub(t.Context(), src, time.Hour, time.Hour)
	prev := map[string]sample{}
	h.round(prev, time.Hour)
	src.ids = []string{"b"}
	h.round(prev, time.Hour)
	if _, ok := prev["a"]; ok || len(prev) != 1 {
		t.Fatalf("prev = %v", prev)
	}
}

func TestSlowSubscriberDoesNotBlockOthers(t *testing.T) {
	h := newHub(t.Context(), &fakeSource{ids: []string{"a"}}, 5*time.Millisecond, time.Hour)
	_, _, unsubSlow := h.Subscribe(0) // never reads
	defer unsubSlow()
	ch, _, unsub := h.Subscribe(0)
	defer unsub()
	for range 10 {
		recv(t, ch)
	}
}

func TestConcurrentSubscribe(t *testing.T) {
	h := newHub(t.Context(), &fakeSource{ids: []string{"a", "b"}}, time.Millisecond, time.Millisecond)
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			for range 50 {
				ch, _, unsub := h.Subscribe(0)
				select {
				case <-ch:
				case <-time.After(time.Millisecond):
				}
				unsub()
			}
		})
	}
	wg.Wait()
}

func TestRoundsDoNotOverlap(t *testing.T) {
	src := &fakeSource{ids: []string{"a", "b", "c"}, delay: 30 * time.Millisecond}
	h := newHub(t.Context(), src, 10*time.Millisecond, time.Hour) // per-request timeout 10ms < delay
	ch, _, unsub := h.Subscribe(0)
	defer unsub()
	for range 4 {
		recv(t, ch)
	}
	if src.overlap.Load() {
		t.Fatal("a round started while the previous one was still fetching")
	}
}

func TestSamplesAtFastestSubscriberAndPacesEachOne(t *testing.T) {
	src := &fakeSource{ids: []string{"a"}}
	h := newHub(t.Context(), src, time.Hour, time.Hour)
	slow, _, unsubSlow := h.Subscribe(time.Hour)
	defer unsubSlow()
	<-slow // first round
	time.Sleep(50 * time.Millisecond)
	if n := src.lists.Load(); n != 1 {
		t.Fatalf("hourly subscriber alone sampled %d rounds", n)
	}

	// A faster subscriber re-plans the wait immediately and sets the hub rate,
	// while the hourly one is not sent the extra ticks.
	fast, _, unsubFast := h.Subscribe(10 * time.Millisecond)
	for range 3 {
		select {
		case <-fast:
		case <-time.After(5 * time.Second):
			t.Fatal("fast subscriber starved")
		}
	}
	select {
	case <-slow:
		t.Fatal("hourly subscriber got a tick before its interval")
	default:
	}

	unsubFast()
	time.Sleep(30 * time.Millisecond) // let an in-flight round finish
	n := src.lists.Load()
	time.Sleep(60 * time.Millisecond)
	if src.lists.Load() != n {
		t.Fatal("hub kept the fast rate after the fast subscriber left")
	}
}

func TestClampInterval(t *testing.T) {
	for in, want := range map[time.Duration]time.Duration{
		0: interval, time.Millisecond: MinInterval, 10 * time.Second: 10 * time.Second, time.Hour: MaxInterval,
	} {
		if got := ClampInterval(in); got != want {
			t.Errorf("ClampInterval(%v) = %v, want %v", in, got, want)
		}
	}
}
