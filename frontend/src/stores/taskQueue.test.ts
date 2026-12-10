import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("../api/client", () => ({ getToken: () => "token", setToken: vi.fn(), quietBackendDown: vi.fn(), reportBackendDown: () => new Error("backend down") }));
vi.mock("../components/shared/Toast", () => ({ toast: { error: toastError } }));

class FakeXHR {
  static requests: FakeXHR[] = [];
  upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
  status = 200;
  responseText = "";
  contentType: string | null = null;
  onload?: () => void;
  onprogress?: () => void;
  onabort?: () => void;
  onerror?: () => void;
  method = ""; url = ""; headers: Record<string, string> = {}; sent: unknown;
  open(m: string, u: string) { this.method = m; this.url = u; }
  setRequestHeader(k: string, v: string) { this.headers[k] = v; }
  send(b: unknown) { this.sent = b; }
  getResponseHeader() { return this.contentType; }
  abort = vi.fn(() => this.onabort?.());
  constructor() { FakeXHR.requests.push(this); }
  finish(text: string, status = 200) { this.status = status; this.responseText = text; this.onload?.(); }
}

const load = () => import("./taskQueue");
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => { FakeXHR.requests = []; toastError.mockClear(); vi.stubGlobal("XMLHttpRequest", FakeXHR); localStorage.clear(); vi.resetModules(); });
afterEach(() => vi.unstubAllGlobals());

describe("taskQueue scheduling", () => {
  it("counts only running tasks and decreases as they finish", async () => {
    const q = await load();
    const a = q.enqueue({ title: "a", url: "/a" });
    const b = q.enqueue({ title: "b", url: "/b" });

    expect(q.runningCount()).toBe(2);
    FakeXHR.requests[0].finish("");
    await a.done;
    expect(q.runningCount()).toBe(1);
    FakeXHR.requests[1].finish("");
    await b.done;
    expect(q.runningCount()).toBe(0);
  });

  it("opens the drawer on enqueue by default", async () => {
    const q = await load();
    q.enqueue({ title: "a", url: "/a" });
    expect(q.panelHidden()).toBe(false);
  });

  it("announces new tasks without opening the drawer when auto-open is off", async () => {
    const q = await load();
    q.setAutoOpenPanel(false);
    const announced: string[] = [];
    const onEnqueued = (e: Event) => announced.push((e as CustomEvent<{ id: string }>).detail.id);
    window.addEventListener(q.ENQUEUED_EVENT, onEnqueued);

    const { id } = q.enqueue({ title: "a", url: "/a" });

    expect(q.panelHidden()).toBe(true);
    expect(announced).toEqual([id]);
    window.removeEventListener(q.ENQUEUED_EVENT, onEnqueued);
  });

  it("serializes tasks sharing a key and runs different keys concurrently", async () => {
    const q = await load();
    const a = q.enqueue({ title: "a", url: "/a", key: "k" });
    const b = q.enqueue({ title: "b", url: "/b", key: "k" });
    const c = q.enqueue({ title: "c", url: "/c", key: "other" });
    expect(FakeXHR.requests.map((r) => r.url)).toEqual(["/a", "/c"]);
    expect(q.tasks.list.find((t) => t.id === b.id)?.status).toBe("queued");
    FakeXHR.requests[0].finish('{"status":"done"}\n');
    expect(FakeXHR.requests.map((r) => r.url)).toEqual(["/a", "/c", "/b"]);
    expect((await a.done).status).toBe("done");
    expect(q.tasks.list.find((t) => t.id === c.id)?.status).toBe("running");
  });

  it("a task holding several keys waits until every one is free", async () => {
    const q = await load();
    q.enqueue({ title: "dst", url: "/dst", key: "vol" });
    const move = q.enqueue({ title: "move", url: "/move", key: ["vol", "ctr"] });
    const src = q.enqueue({ title: "src", url: "/src", key: "ctr" });
    // "src" may pass the waiting move: only the running "dst" holds a key.
    expect(FakeXHR.requests.map((r) => r.url)).toEqual(["/dst", "/src"]);
    FakeXHR.requests[0].finish('{"status":"done"}\n');
    expect(q.tasks.list.find((t) => t.id === move.id)?.status).toBe("queued"); // "ctr" still busy
    FakeXHR.requests[1].finish('{"status":"done"}\n');
    await src.done;
    expect(FakeXHR.requests.map((r) => r.url)).toEqual(["/dst", "/src", "/move"]);
  });

  it("cancels a queued task without starting it", async () => {
    const q = await load();
    q.enqueue({ title: "a", url: "/a", key: "k" });
    const b = q.enqueue({ title: "b", url: "/b", key: "k" });
    q.cancel(b.id);
    expect((await b.done).status).toBe("cancelled");
    FakeXHR.requests[0].finish("");
    expect(FakeXHR.requests).toHaveLength(1);
  });

  it("cancels running and queued work without sending queued work to a new server", async () => {
    const q = await load();
    const running = q.enqueue({ title: "running", url: "/running", key: "server" });
    const queued = q.enqueue({ title: "queued", url: "/queued", key: "server" });

    q.cancelActiveTasks();

    expect(FakeXHR.requests).toHaveLength(1);
    expect((await running.done).status).toBe("cancelled");
    expect((await queued.done).status).toBe("cancelled");
  });
});

describe("taskQueue outcomes", () => {
  it.each([
    '{"id":"layer","status":"Pull complete","errorDetail":{"message":"denied"}}',
    '{"error":"denied"}',
    '{"id":"layer","status":"done","errorDetail":{"code":403}}',
    "null", "invalid JSON",
  ])("does not report HTTP 200 errors as success: %s", async (line) => {
    const q = await load();
    const { done } = q.enqueue({ title: "pull", url: "/pull" });
    FakeXHR.requests[0].finish(line);
    expect((await done).status).toBe("error");
  });

  it("captures layers, notes and the resulting container id", async () => {
    const q = await load();
    const { id, done } = q.enqueue({ title: "up", url: "/upgrade" });
    FakeXHR.requests[0].finish('{"id":"abc","status":"Downloading","progressDetail":{"current":1,"total":2}}\n{"stream":"done","container_id":"new-container"}\n');
    const t = await done;
    expect(t.status).toBe("done");
    expect(t.containerId).toBe("new-container");
    expect(q.tasks.list.find((x) => x.id === id)?.layers).toEqual([{ id: "abc", status: "Downloading", current: 1, total: 2 }]);
    expect(q.tasks.list.find((x) => x.id === id)?.notes).toEqual(["done"]);
  });

  it("treats a plain JSON write as success unless it carries an error", async () => {
    const q = await load();
    const ok = q.queued("create", "POST", "/api/networks", { name: "n" });
    FakeXHR.requests[0].contentType = "application/json";
    FakeXHR.requests[0].finish('{"id":"net123"}');
    await expect(ok).resolves.toBeUndefined();
    expect(q.tasks.list[0].layers).toEqual([]);
    const bad = q.queued("create", "POST", "/api/networks");
    FakeXHR.requests[1].contentType = "application/json";
    FakeXHR.requests[1].finish('{"error":"exists"}');
    await expect(bad).rejects.toThrow("exists");
    const http = q.queued("del", "DELETE", "/x");
    FakeXHR.requests[2].finish("boom", 500);
    await expect(http).rejects.toThrow("boom");
    const httpJson = q.queued("start", "POST", "/y");
    FakeXHR.requests[3].finish('{"error":"port already allocated"}', 500);
    await expect(httpJson).rejects.toThrow("port already allocated");
  });

  it("sends the right method, content type and body", async () => {
    const q = await load();
    q.enqueue({ title: "raw", method: "PUT", url: "/f", body: "text body" });
    q.enqueue({ title: "json", url: "/j", body: { a: 1 } });
    q.enqueue({ title: "del", method: "DELETE", url: "/d" });
    const [raw, json, del] = FakeXHR.requests;
    expect([raw.method, raw.headers["Content-Type"], raw.sent]).toEqual(["PUT", "text/plain", "text body"]);
    expect([json.method, json.headers["Content-Type"], json.sent]).toEqual(["POST", "application/json", '{"a":1}']);
    expect([del.method, del.sent]).toEqual(["DELETE", undefined]);
  });

  it("marks an aborted request cancelled and dispatches the settled event", async () => {
    const q = await load();
    const seen: string[] = [];
    window.addEventListener(q.SETTLED_EVENT, (e) => seen.push((e as CustomEvent).detail.status));
    const { id, done } = q.enqueue({ title: "pull", url: "/pull" });
    q.cancel(id);
    expect((await done).status).toBe("cancelled");
    expect(seen).toEqual(["cancelled"]);
  });

  it("fails before retaining an unbounded progress response", async () => {
    const q = await load();
    const { done } = q.enqueue({ title: "pull", url: "/pull" });
    FakeXHR.requests[0].finish("x".repeat(2 * 1024 * 1024 + 1));
    const t = await done;
    expect([t.status, t.error]).toEqual(["error", "进度响应过大"]);
  });

  it("logs out on 401", async () => {
    const q = await load();
    const client = await import("../api/client");
    const unauthorized = vi.fn();
    window.addEventListener("phyless:unauthorized", unauthorized);
    const { done } = q.enqueue({ title: "x", url: "/x" });
    FakeXHR.requests[0].finish("", 401);
    expect((await done).status).toBe("error");
    expect(client.setToken).toHaveBeenCalledWith(null);
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it("notifies an unseen failure until the task panel is opened", async () => {
    const q = await load();
    q.setAutoOpenPanel(false);
    const { done } = q.enqueue({ title: "pull", url: "/pull" });
    FakeXHR.requests[0].finish('{"error":"registry denied"}\n');

    await expect(done).resolves.toMatchObject({ status: "error", error: "registry denied" });
    expect(toastError).toHaveBeenCalledWith("registry denied");
    expect(q.unseenFailureCount()).toBe(1);
    q.showTaskPanel();
    expect(q.unseenFailureCount()).toBe(0);
  });
});

describe("taskQueue persistence", () => {
  it("persists status without file/body/layers and marks in-flight tasks interrupted on reload", async () => {
    const q = await load();
    const file = new File(["x"], "a.tar");
    const running = q.enqueue({ title: "load", url: "/load", file, meta: { type: "load" } });
    const finished = q.enqueue({ title: "pull", url: "/pull", body: { image: "nginx" } });
    FakeXHR.requests[1].finish('{"id":"l","status":"Downloading","progressDetail":{"current":1,"total":2}}\n');
    await finished.done;
    const stored = JSON.parse(localStorage.getItem("phyless_tasks")!);
    expect(stored).toHaveLength(2);
    expect(stored[0]).not.toHaveProperty("file");
    expect(stored[1]).not.toHaveProperty("body");
    expect(stored[1].layers).toEqual([]);
    expect(stored[0].status).toBe("running");

    vi.resetModules();
    const q2 = await load();
    const byId = Object.fromEntries(q2.tasks.list.map((t) => [t.id, t.status]));
    expect(byId[running.id]).toBe("interrupted");
    expect(byId[finished.id]).toBe("done");
    await flush();
  });

  it("keeps detailed targets while stripping request bodies and secrets", async () => {
    const q = await load();
    q.enqueue({
      title: "delete images", url: "/api/images/delete",
      body: { ids: ["sha256:a", "sha256:b"], force: true, password: "never-store-this" },
      meta: { type: "image-delete", images: ["nginx:latest", "redis:7"] },
    });
    const detail = q.tasks.list[0].details;
    expect(detail).toContainEqual({ label: "镜像", value: ["nginx:latest", "redis:7"] });
    expect(detail).toContainEqual({ label: "镜像 ID", value: ["sha256:a", "sha256:b"] });
    expect(detail).toContainEqual({ label: "强制", value: "是" });
    expect(JSON.stringify(detail)).not.toContain("never-store-this");
    expect(JSON.stringify(localStorage.getItem("phyless_tasks"))).not.toContain("never-store-this");
  });

  it("does not retain Docker TLS PEM text in task details", async () => {
    const q = await load();
    q.enqueue({
      title: "save Docker", url: "/api/settings/docker", method: "PUT",
      body: { host: "tcp://docker.example:2376", tls: true, key_pem: "never-store-this" },
    });
    expect(JSON.stringify(q.tasks.list[0].details)).not.toContain("never-store-this");
    expect(localStorage.getItem("phyless_tasks")).not.toContain("never-store-this");
  });
});

it("releases request payloads and credentials on every terminal state", async () => {
  const q = await load();
  for (const status of ["done", "error", "cancelled"] as const) {
    const task = q.enqueue({ title: status, url: "/upload", file: new File(["large"], "a.tar"), body: { password: "private" }, secret: { creds: { "docker.io": { username: "u", secret: "private" } } } });
    const xhr = FakeXHR.requests.at(-1)!;
    if (status === "cancelled") q.cancel(task.id);
    else xhr.finish(status === "error" ? '{"error":"failed"}' : "", status === "error" ? 500 : 200);
    const finished = await task.done;
    for (const value of [finished, q.tasks.list.find((t) => t.id === task.id)!]) {
      expect(value.status).toBe(status);
      expect(value.file).toBeUndefined();
      expect(value.body).toBeUndefined();
      expect(value.secret).toBeUndefined();
    }
  }
});

it("parses a large burst of short progress lines without treating it as one line", async () => {
  const q = await load();
  const task = q.enqueue({ title: "pull", url: "/pull" });
  FakeXHR.requests[0].finish('{"status":"Downloading"}\n'.repeat(12000));
  expect((await task.done).status).toBe("done");
});

it("keeps queued tasks reachable until cancelled or completed", async () => {
  const q = await load();
  q.enqueue({ title: "running", url: "/run", key: "same" });
  const task = q.enqueue({ title: "queued", url: "/run", key: "same" });
  q.remove(task.id);
  expect(q.tasks.list.some((t) => t.id === task.id)).toBe(true);
  q.cancel(task.id);
  expect((await task.done).status).toBe("cancelled");
});

it("redacts proxy credentials from details, stored metadata and completion events", async () => {
  const q = await load();
  const proxy = "http://user:private-password@proxy.example:8080/?token=private-query";
  const { done } = q.enqueue({ title: "pull", url: "/pull", body: { proxy_url: proxy }, meta: { workerUrl: proxy } });
  expect(FakeXHR.requests[0].sent).toContain("private-password"); // the actual request remains intact
  for (const text of [JSON.stringify(q.tasks.list[0].details), localStorage.getItem("phyless_tasks")!]) {
    expect(text).not.toContain("private-password");
    expect(text).not.toContain("private-query");
    expect(text).toContain("proxy.example");
  }
  FakeXHR.requests[0].finish("");
  const finished = JSON.stringify(await done);
  expect(finished).not.toContain("private-password");
  expect(finished).not.toContain("private-query");
});

it("settles synchronous transport failures and allows subsequent tasks to run", async () => {
  const q = await load();
  const open = vi.spyOn(FakeXHR.prototype, "open").mockImplementationOnce(() => { throw new Error("invalid URL"); });
  const failed = q.enqueue({ title: "bad", url: "/bad", key: "same" });
  await expect(failed.done).resolves.toMatchObject({ status: "error", error: "invalid URL" });
  const next = q.enqueue({ title: "next", url: "/next", key: "same" });
  FakeXHR.requests[1].finish("");
  await expect(next.done).resolves.toMatchObject({ status: "done" });
  open.mockRestore();
});

describe("backend codes and locale switches", () => {
  it("re-renders coded stream notes, coded errors and detail labels in the new locale", async () => {
    const q = await load();
    const { setLocale } = await import("../i18n");
    const { id } = q.enqueue({ title: "up", url: "/api/compose/up", body: { name: "web" } });
    const task = () => q.tasks.list.find((t) => t.id === id)!;
    expect(task().details[0]).toMatchObject({ label: "名称", value: "web" });
    FakeXHR.requests[0].finish([
      '{"stream":"plain daemon line"}',
      '{"stream":"✓ 完成","code":"compose.done"}',
      '{"error":"Compose 项目 \\"web\\" 已有正在进行的操作","code":"compose.busy","params":{"name":"web"}}',
    ].join("\n"));
    expect(task().notes).toEqual(["plain daemon line", "✓ 完成"]);
    expect(task().error).toBe("Compose 项目 \"web\" 已有正在进行的操作");
    await setLocale("en");
    expect(task().notes).toEqual(["plain daemon line", "✓ Done"]);
    expect(task().error).toBe("Compose project \"web\" already has an operation in progress");
    expect(task().details[0]).toMatchObject({ label: "Name", value: "web" });
    // queued()-style rejection keeps the code for errorText().
    expect(q.taskError(task())).toMatchObject({ code: "compose.busy", params: { name: "web" } });
    await setLocale("zh");
  });

  it("an HTTP error body with a code rejects queued() with that code", async () => {
    const q = await load();
    const p = q.queued("x", "POST", "/x");
    FakeXHR.requests[0].finish('{"error":"Compose 项目不存在","code":"compose.not_found"}', 404);
    await expect(p).rejects.toMatchObject({ message: "Compose 项目不存在", code: "compose.not_found" });
  });

  it("persists texts as recipes: history re-renders in the current locale after a reload", async () => {
    const q = await load();
    const { tx } = await import("../i18n");
    const { id } = q.enqueue({
      title: tx("container.action.task", { verb: tx("common.action.stop"), name: "web" }),
      url: "/api/containers/abc/stop", body: { force: true, name: "web" },
      doneLink: { href: "/containers/abc", label: tx("files.copy.viewTarget", { name: "app" }) },
    });
    const renamed = q.enqueue({ title: tx("container.detail.rename", { name: "web", to: "api" }), url: "/r" });
    const upgrade = q.enqueue({ title: tx("container.upgrade.task", { name: "db" }), url: "/u" });
    FakeXHR.requests[0].finish([
      '{"stream":"plain daemon line"}',
      '{"stream":"✓ 完成","code":"compose.done"}',
      '{"error":"Compose 项目 \\"web\\" 已有正在进行的操作","code":"compose.busy","params":{"name":"web"}}',
    ].join("\n"));
    FakeXHR.requests[1].finish("");
    expect(q.tasks.list.find((t) => t.id === renamed.id)?.status).toBe("done");
    // Old plain-string history, and an in-flight task (upgrade) that becomes interrupted.
    const stored = JSON.parse(localStorage.getItem("phyless_tasks")!);
    stored.push({ id: "old", status: "done", title: "升级 legacy", createdAt: 1, notes: ["旧备注"], details: [{ label: "名称", value: "x" }] });
    localStorage.setItem("phyless_tasks", JSON.stringify(stored));
    expect(stored[0].title).toMatchObject({ k: "container.action.task", a: [{ verb: { k: "common.action.stop" }, name: "web" }] });

    vi.resetModules();
    const q2 = await load();
    const i18n = await import("../i18n");
    const byId = (x: string) => q2.tasks.list.find((t) => t.id === x)!;
    const title = (x: string) => i18n.text(byId(x).title);
    expect(title(id)).toBe("停止 web");
    expect(title(renamed.id)).toBe("重命名 web → api");
    expect(byId(id).error).toBe("Compose 项目 \"web\" 已有正在进行的操作");

    await i18n.setLocale("en");
    expect(title(id)).toBe("Stop web");
    expect(title(renamed.id)).toBe("Rename web → api");
    expect(title(upgrade.id)).toBe("Upgrade — db");
    expect(byId(upgrade.id)).toMatchObject({ status: "interrupted", error: "Interrupted by a page reload" });
    expect(byId(id).notes).toEqual(["plain daemon line", "✓ Done"]);
    expect(byId(id).error).toBe("Compose project \"web\" already has an operation in progress");
    expect(byId(id).details).toContainEqual({ label: "Force", value: "Yes" });
    expect(byId(id).details).toContainEqual({ label: "Name", value: "web" });
    expect(byId(id).doneLink).toMatchObject({ href: "/containers/abc", label: "View app" });
    expect(q2.taskError(byId(id))).toMatchObject({ code: "compose.busy", params: { name: "web" } });
    // Older history stored rendered strings: shown as is.
    expect(byId("old")).toMatchObject({ title: "升级 legacy", notes: ["旧备注"], details: [{ label: "名称", value: "x" }] });

    // Re-persisting keeps the recipes (not the en rendering) for the next reload.
    q2.remove("old");
    vi.resetModules();
    const q3 = await load();
    const i18n3 = await import("../i18n");
    expect(i18n3.text(q3.tasks.list.find((t) => t.id === id)!.title)).toBe("停止 web");
    await i18n3.setLocale("en");
    expect(i18n3.text(q3.tasks.list.find((t) => t.id === id)!.title)).toBe("Stop web");
    await i18n3.setLocale("zh");
  });

  it("restores history of older shapes and translates the reload interruption", async () => {
    localStorage.setItem("phyless_tasks", JSON.stringify([
      { id: "t1", status: "running", title: "a", createdAt: 1, notes: ["n", 5], details: [{ label: "x", value: "y" }, null] },
      { id: "t2", status: "done", title: { bad: true }, createdAt: 2 },
      null,
    ]));
    const q = await load();
    const { setLocale } = await import("../i18n");
    expect(q.tasks.list.map((t) => [t.id, t.status, t.error, t.notes, t.details.length, t.title])).toEqual([
      ["t1", "interrupted", "页面刷新，任务已中断", ["n"], 1, "a"],
      ["t2", "done", "", [], 0, ""],
    ]);
    await setLocale("en");
    expect(q.tasks.list[0].error).toBe("Interrupted by a page reload");
    await setLocale("zh");
  });
});

describe("taskQueue self handoff", () => {
  const pending = '{"stream":"pending","code":"helper.handoff_pending","helper_pending":true,"stops":false}\n';
  const stream = (r: FakeXHR, text: string) => { r.contentType = "text/plain"; r.responseText += text; r.onprogress?.(); };

  it("follows the helper when the stream drops after the announcement but before the handoff line", async () => {
    vi.stubGlobal("location", { ...window.location, reload: vi.fn() });
    const fetchMock = vi.fn(async () => Response.json({ state: "ok" }));
    vi.stubGlobal("fetch", fetchMock);
    const q = await load();
    const t = q.enqueue({ title: "upgrade", url: "/api/containers/me/upgrade" });
    const r = FakeXHR.requests[0];
    stream(r, pending + '{"status":"Downloaded newer image"}\n');
    r.onerror?.(); // phyless stopped before "helper":true reached the browser
    expect((await t.done).status).toBe("done");
    expect(fetchMock).toHaveBeenCalledWith("/api/system/helper", expect.anything());
    expect(toastError).not.toHaveBeenCalled();
  });

  it("still reports a dropped stream that announced nothing as a failure", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const q = await load();
    const t = q.enqueue({ title: "upgrade", url: "/api/containers/other/upgrade" });
    const r = FakeXHR.requests[0];
    stream(r, '{"status":"Downloaded newer image"}\n');
    r.onerror?.();
    expect((await t.done).status).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the backend's own error when the stream drops after it", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const q = await load();
    const t = q.enqueue({ title: "upgrade", url: "/api/containers/me/upgrade" });
    const r = FakeXHR.requests[0];
    stream(r, pending + '{"error":"拉取失败"}\n');
    r.onerror?.();
    const done = await t.done;
    expect(done.status).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
