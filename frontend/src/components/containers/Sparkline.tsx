import { Component, onMount, onCleanup, createEffect } from "solid-js";

// ponytail: tiny canvas line chart instead of a chart lib; upgrade to a real
// charting dep only if multi-series/axes are needed.
// `data` is a plain array, or a ring buffer read from `head` (oldest slot,
// i.e. the next write) for its newest `len` values. A ring mutated in place
// must change `head`/`len` to trigger a redraw.
export const Sparkline: Component<{
  data: ArrayLike<number>; head?: number; len?: number; max?: number; color?: string; class?: string;
}> = (props) => {
  let canvas!: HTMLCanvasElement;
  let raf = 0;
  let visible = true;
  const draw = () => {
    raf = 0;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr) || canvas.width, h = Math.round(canvas.clientHeight * dpr) || canvas.height;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    ctx.clearRect(0, 0, w, h);
    const { data } = props;
    const n = data.length, len = Math.min(props.len ?? n, n), start = (props.head ?? 0) + n - len;
    if (len < 2) return;
    const at = (i: number) => data[(start + i) % n];
    let max = props.max ?? 0;
    if (props.max === undefined) for (let i = 0; i < len; i++) max = Math.max(max, at(i));
    max = max || 1;
    ctx.strokeStyle = props.color ?? "#60a5fa";
    ctx.lineWidth = 1.5 * dpr;
    ctx.beginPath();
    for (let i = 0; i < len; i++) {
      const x = (i / (len - 1)) * w, y = h - (at(i) / max) * (h - ctx.lineWidth) - ctx.lineWidth / 2;
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
  };
  const schedule = () => { if (!raf && visible) raf = requestAnimationFrame(draw); };
  createEffect(() => { props.data; props.head; props.len; props.max; props.color; schedule(); });
  onMount(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; schedule(); });
    io.observe(canvas);
    onCleanup(() => io.disconnect());
  });
  onCleanup(() => cancelAnimationFrame(raf));
  return <canvas ref={canvas} width="240" height="60" class={props.class ?? "block h-[60px] w-full bg-zinc-950"} />;
};

/** Thin usage bar, `frac` clamped to 0–1. */
export const Meter: Component<{ frac: number; class?: string }> = (props) => (
  <div class="mt-0.5 h-1 w-full bg-zinc-500/20">
    <div class={`h-full ${props.class ?? "bg-sky-500"}`} style={{ width: `${Math.min(1, Math.max(0, props.frac)) * 100}%` }} />
  </div>
);
