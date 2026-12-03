// Package stats samples resource usage of every running container on demand
// and fans one compact frame per round out to all subscribers, instead of one
// Docker stats stream per container per browser socket.
package stats

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	"phyless/backend/internal/docker"
)

const (
	interval    = 5 * time.Second
	grace       = 30 * time.Second // keep sampling after the last subscriber leaves
	historySize = 60
	concurrency = 8
	maxBody     = 1 << 20 // same ceiling as ws.MaxStatsFrameSize
)

// Source is the slice of *docker.Client the hub needs.
type Source interface {
	ListRunningContainers(ctx context.Context, labels ...string) ([]docker.ContainerSummary, error)
	StatsOnce(ctx context.Context, id string) (io.ReadCloser, error)
}

// Hub lives as long as ctx (one Docker runtime state). It runs no goroutine
// while nobody is subscribed.
type Hub struct {
	ctx             context.Context
	src             Source
	interval, grace time.Duration

	mu        sync.Mutex
	subs      map[chan []byte]struct{}
	running   bool
	lastLeave time.Time
	hist      [historySize][]byte // ring of encoded tick frames; frames are never mutated
	histNext  int
	histLen   int
}

func NewHub(ctx context.Context, src Source) *Hub { return newHub(ctx, src, interval, grace) }

func newHub(ctx context.Context, src Source, interval, grace time.Duration) *Hub {
	return &Hub{ctx: ctx, src: src, interval: interval, grace: grace, subs: map[chan []byte]struct{}{}}
}

// Subscribe returns a latest-wins channel of tick frames, the history frame to
// send first, and the unsubscribe func (call exactly once).
func (h *Hub) Subscribe() (<-chan []byte, []byte, func()) {
	ch := make(chan []byte, 1)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	ticks := make([][]byte, 0, h.histLen)
	for i := range h.histLen {
		ticks = append(ticks, h.hist[(h.histNext-h.histLen+i+historySize)%historySize])
	}
	// After ctx is cancelled the loop has exited with running still true, so
	// no new loop starts; the WS handlers end with the same ctx.
	if !h.running && h.ctx.Err() == nil {
		h.running = true
		go h.loop()
	}
	h.mu.Unlock()

	b := []byte(`{"type":"hist","interval":`)
	b = strconv.AppendInt(b, h.interval.Milliseconds(), 10)
	b = append(b, `,"ticks":[`...)
	for i, t := range ticks {
		if i > 0 {
			b = append(b, ',')
		}
		b = append(b, t...)
	}
	b = append(b, "]}"...)

	return ch, b, func() {
		h.mu.Lock()
		delete(h.subs, ch)
		if len(h.subs) == 0 {
			h.lastLeave = time.Now()
		}
		h.mu.Unlock()
	}
}

func (h *Hub) loop() {
	ticker := time.NewTicker(h.interval) // drops ticks while a slow round runs
	defer ticker.Stop()
	prev := map[string]sample{} // owned by this goroutine; freed when it exits
	for {
		h.round(prev)
		select {
		case <-h.ctx.Done():
			return
		case <-ticker.C:
		}
		h.mu.Lock()
		// ponytail: grace is checked per tick, so it really ends 0..interval later.
		if len(h.subs) == 0 && time.Since(h.lastLeave) >= h.grace {
			h.running = false
			h.hist, h.histNext, h.histLen = [historySize][]byte{}, 0, 0
			h.mu.Unlock()
			return
		}
		h.mu.Unlock()
	}
}

func (h *Hub) round(prev map[string]sample) {
	listCtx, cancel := context.WithTimeout(h.ctx, h.interval)
	list, err := h.src.ListRunningContainers(listCtx)
	cancel()
	if h.ctx.Err() != nil {
		return
	}
	if err != nil { // never echo daemon errors: they can carry paths/hosts
		h.publish(encodeTick(time.Now(), nil, true))
		return
	}

	type result struct {
		raw  rawStats
		wall time.Time
		ok   bool
	}
	results := make([]result, len(list))
	sem := make(chan struct{}, concurrency)
	var wg sync.WaitGroup
	for i, c := range list {
		sem <- struct{}{}
		wg.Add(1)
		go func() {
			defer func() { <-sem; wg.Done() }()
			results[i].raw, results[i].ok = h.fetch(c.ID)
			results[i].wall = time.Now()
		}()
	}
	wg.Wait()
	if h.ctx.Err() != nil {
		return
	}

	seen := make(map[string]bool, len(list))
	rows := make([]row, 0, len(list))
	for i, c := range list {
		seen[c.ID] = true
		if !results[i].ok {
			continue
		}
		var p *sample
		if s, ok := prev[c.ID]; ok {
			p = &s
		}
		r, s := compute(c.ID, &results[i].raw, p, results[i].wall)
		prev[c.ID] = s
		rows = append(rows, r)
	}
	for id := range prev {
		if !seen[id] {
			delete(prev, id)
		}
	}
	h.publish(encodeTick(time.Now(), rows, false))
}

func (h *Hub) fetch(id string) (rawStats, bool) {
	ctx, cancel := context.WithTimeout(h.ctx, h.interval)
	defer cancel()
	var raw rawStats
	rc, err := h.src.StatsOnce(ctx, id)
	if err != nil {
		return raw, false
	}
	defer rc.Close()
	return raw, json.NewDecoder(io.LimitReader(rc, maxBody)).Decode(&raw) == nil
}

func (h *Hub) publish(frame []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.hist[h.histNext] = frame
	h.histNext = (h.histNext + 1) % historySize
	h.histLen = min(h.histLen+1, historySize)
	for ch := range h.subs {
		select { // latest wins: replace a frame the client has not taken yet
		case <-ch:
		default:
		}
		select {
		case ch <- frame:
		default:
		}
	}
}

// --- computation ---------------------------------------------------------

type cpuStats struct {
	Usage struct {
		Total  uint64   `json:"total_usage"`
		PerCPU []uint64 `json:"percpu_usage"`
	} `json:"cpu_usage"`
	System uint64 `json:"system_cpu_usage"`
	Online uint32 `json:"online_cpus"`
}

// rawStats is the subset of Docker's StatsResponse the hub reads.
type rawStats struct {
	Read   time.Time `json:"read"`
	CPU    cpuStats  `json:"cpu_stats"`
	PreCPU cpuStats  `json:"precpu_stats"`
	Memory struct {
		Usage uint64            `json:"usage"`
		Limit uint64            `json:"limit"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
	Networks map[string]struct {
		Rx uint64 `json:"rx_bytes"`
		Tx uint64 `json:"tx_bytes"`
	} `json:"networks"`
	Blkio struct {
		Bytes []struct {
			Op    string `json:"op"`
			Value uint64 `json:"value"`
		} `json:"io_service_bytes_recursive"`
	} `json:"blkio_stats"`
	Pids struct {
		Current uint64 `json:"current"`
	} `json:"pids_stats"`
}

// sample is what the next round needs to compute deltas.
type sample struct {
	read, wall                time.Time
	cpuTotal, cpuSystem       uint64
	rx, tx, blkRead, blkWrite uint64
}

type row struct {
	id                                      string
	cpu                                     float64
	mem, memLimit, rx, tx, blkR, blkW, pids uint64
}

func compute(id string, s *rawStats, prev *sample, wall time.Time) (row, sample) {
	cur := sample{read: s.Read, wall: wall, cpuTotal: s.CPU.Usage.Total, cpuSystem: s.CPU.System}
	for _, n := range s.Networks {
		cur.rx += n.Rx
		cur.tx += n.Tx
	}
	for _, e := range s.Blkio.Bytes {
		switch {
		case strings.EqualFold(e.Op, "read"):
			cur.blkRead += e.Value
		case strings.EqualFold(e.Op, "write"):
			cur.blkWrite += e.Value
		}
	}
	r := row{id: id, mem: memNoCache(s), memLimit: s.Memory.Limit, pids: s.Pids.Current}

	before := prev
	if before == nil && s.PreCPU.System > 0 { // old daemons ignore one-shot and fill precpu
		before = &sample{cpuTotal: s.PreCPU.Usage.Total, cpuSystem: s.PreCPU.System}
	}
	if before != nil && s.CPU.Usage.Total > before.cpuTotal && s.CPU.System > before.cpuSystem {
		cpus := float64(s.CPU.Online)
		if cpus == 0 {
			cpus = float64(max(len(s.CPU.Usage.PerCPU), 1))
		}
		r.cpu = float64(s.CPU.Usage.Total-before.cpuTotal) / float64(s.CPU.System-before.cpuSystem) * cpus * 100
	}

	if prev != nil {
		var secs float64
		if !cur.read.IsZero() && !prev.read.IsZero() {
			secs = cur.read.Sub(prev.read).Seconds()
		} else {
			secs = cur.wall.Sub(prev.wall).Seconds()
		}
		r.rx = rate(cur.rx, prev.rx, secs)
		r.tx = rate(cur.tx, prev.tx, secs)
		r.blkR = rate(cur.blkRead, prev.blkRead, secs)
		r.blkW = rate(cur.blkWrite, prev.blkWrite, secs)
	}
	return r, cur
}

func rate(cur, prev uint64, secs float64) uint64 {
	if secs <= 0 || cur < prev {
		return 0
	}
	return uint64(math.Round(float64(cur-prev) / secs))
}

// memNoCache matches the docker CLI: drop reclaimable page cache (cgroup v1
// total_inactive_file, v2 inactive_file). Podman sends no stats map and
// already excludes it.
func memNoCache(s *rawStats) uint64 {
	u := s.Memory.Usage
	if v, ok := s.Memory.Stats["total_inactive_file"]; ok && v < u {
		return u - v
	}
	if v := s.Memory.Stats["inactive_file"]; v < u {
		return u - v
	}
	return u
}

func encodeTick(t time.Time, rows []row, failed bool) []byte {
	b := make([]byte, 0, 64+len(rows)*128)
	b = append(b, `{"type":"tick","t":`...)
	b = strconv.AppendInt(b, t.UnixMilli(), 10)
	b = append(b, `,"rows":[`...)
	for i, r := range rows {
		if i > 0 {
			b = append(b, ',')
		}
		id, _ := json.Marshal(r.id)
		b = append(append(b, '['), id...)
		b = append(b, ',')
		b = strconv.AppendFloat(b, math.Round(r.cpu*10)/10, 'f', -1, 64)
		for _, v := range [...]uint64{r.mem, r.memLimit, r.rx, r.tx, r.blkR, r.blkW, r.pids} {
			b = strconv.AppendUint(append(b, ','), v, 10)
		}
		b = append(b, ']')
	}
	b = append(b, ']')
	if failed {
		b = append(b, `,"error":"stats unavailable"`...)
	}
	return append(b, '}')
}
