import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const storage = new Map();
const localStorage = {
  setItem: (key, value) => storage.set(key, value),
  getItem: (key) => storage.get(key) ?? null,
  removeItem: (key) => storage.delete(key),
};
const document = {
  body: { append() {} },
  addEventListener() {},
  createElement: () => ({ style: {} }),
  getElementById: () => null,
};
const location = { href: "https://example.github.io/phyless/", origin: "https://example.github.io", pathname: "/phyless/" };
const window = {
  fetch: async () => new Response("asset"),
  open: () => null,
};
const source = await readFile(new URL("./bootstrap.js", import.meta.url), "utf8");
vm.runInNewContext(source, { window, Math, Number, Array, Object, location, document, localStorage, URL, Request, Response, Date, JSON, Promise, setTimeout, clearTimeout, setInterval, clearInterval });

const containers = window.__phylessDemo.request("GET", "/api/containers").data;
assert.equal(containers.length, 10);
assert.ok(containers.every((c) => c.ImageID && c.NetworkSettings.Networks));
assert.equal(window.__phylessDemo.request("GET", "/api/system/summary").data.containers, 10);
assert.ok(window.__phylessDemo.request("GET", "/api/containers/a1b2c3d4e5f6/files?path=%2F&diff=1").data.every((e) => e.change || e.kinds));
assert.equal(window.__phylessDemo.request("POST", "/api/containers/check-updates", JSON.stringify({ ids: ["a1b2c3d4e5f6"] })).data[0].status, "update");
assert.equal(window.__phylessDemo.request("GET", "/api/config/files/content?path=%2Fhostname").text, "phyless-host\n");
const df = window.__phylessDemo.request("GET", "/api/system/df").data;
assert.equal(df.images.count, 7);
assert.ok(df.images.reclaimable > 0 && df.volumes.size > 0 && df.build_cache.size > 0);
const pruned = await window.__phylessDemo.runTask({ url: "/api/system/prune", body: JSON.stringify({ containers: true, images: "unused", volumes: "anonymous", networks: false, build_cache: true }) });
assert.equal(pruned.containers.deleted, 1);
assert.equal(pruned.images.deleted, 2); // alpine + redis, freed by the container prune
assert.equal(pruned.volumes.deleted, 1);
assert.equal(window.__phylessDemo.request("GET", "/api/system/df").data.build_cache.size, 0);

const frames = [];
const ws = new window.WebSocket("wss://example.github.io/ws/stats?interval=1");
ws.onmessage = (ev) => frames.push(JSON.parse(ev.data));
await new Promise((r) => setTimeout(r, 1100));
ws.close();
assert.equal(frames[0].type, "hist");
assert.equal(frames[0].ticks.length, 40);
const rows = frames[0].ticks.at(-1).rows;
assert.equal(rows.length, 8); // running only: paused qbittorrent and exited redis are absent
assert.ok(rows.every((r) => r.length === 9 && r[1] >= 0 && r[2] > 0 && r[2] <= r[3]));
assert.equal(frames.at(-1).type, "tick");

await window.__phylessDemo.runTask({ url: "/api/containers/a1b2c3d4e5f6/stop", title: "停止 phyless" });
assert.equal(window.__phylessDemo.request("GET", "/api/containers").data[0].State, "exited");
assert.equal((await window.fetch("https://registry.example/v2/" )).status, 403);
assert.equal(localStorage.getItem("phyless_token"), "demo-token");

console.log("demo mock smoke test passed");
