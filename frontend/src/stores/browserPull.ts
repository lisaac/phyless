// Browser-pull runner: resolve → up-to-date check → assemble tar → stream to
// daemon. Kept out of taskQueue so it is unit-testable with injected deps; the
// queue wires note/progress/signal to a task's UI state.

import { buildDockerLoadTar } from "../api/dockerTar";
import { resolveImage, matchesRemote, remoteDigests, blobUrl, proxiedGet, authHeaderFromChallenge, registryResponseError, credsFor, type Creds, type RegistryCreds, type ResolvedImage } from "../api/registryPull";
import { streamTarToDaemon } from "../api/imageLoadStream";
import { backendFetch, get, imageInspectUrl } from "../api/client";
import { awaitHelper, helperStops, isHelperEvent } from "../api/selfRestart";
import { upgradeImageRef, imagePlatform, isLocalSource } from "../api/inspect";
import type { ImageSource } from "../types";

export interface BrowserPullParams {
  ref: string;
  platform: string;
  workerUrl: string;
  token: string;
  creds?: RegistryCreds;
}

export interface BrowserPullCallbacks {
  note: (msg: string) => void;
  progress?: (line: string) => void;
  signal: AbortSignal;
}

export interface BrowserPullDeps {
  resolveImage: typeof resolveImage;
  buildDockerLoadTar: typeof buildDockerLoadTar;
  streamTarToDaemon: typeof streamTarToDaemon;
  inspectLocal: (ref: string, signal: AbortSignal) => Promise<{ Id?: string; RepoDigests?: string[] } | null>;
  // Daemon OS/arch (e.g. "linux/arm64"), used when the caller left platform blank.
  daemonPlatform: (signal: AbortSignal) => Promise<string>;
  openLayer: (img: ResolvedImage, index: number, workerUrl: string, signal: AbortSignal, creds?: Creds) => Promise<ReadableStream<Uint8Array>>;
}

export const defaultDeps: BrowserPullDeps = {
  resolveImage,
  buildDockerLoadTar,
  streamTarToDaemon,
  inspectLocal: async (ref, signal) => {
    try {
      return await get<{ Id?: string; RepoDigests?: string[] }>(imageInspectUrl(ref), signal);
    } catch {
      return null; // not present locally (or inspect failed) — proceed to pull
    }
  },
  daemonPlatform: async (signal) => {
    try {
      const p = await get<{ os?: string; architecture?: string; variant?: string }>("/api/system/platform", signal);
      if (p?.os && p?.architecture) return [p.os, p.architecture, p.variant].filter(Boolean).join("/");
    } catch {
      /* reported below */
    }
    // Guessing amd64 would load the wrong image on an ARM host.
    throw new Error("无法获取 Docker 宿主机平台，请在「平台」中手动指定，如 linux/arm64");
  },
  openLayer: async (img, index, workerUrl, signal, creds) => {
    const layer = img.layers[index];
    const target = blobUrl(img.registryHost, img.repository, layer.digest);
    let resp = await proxiedGet(workerUrl, target, img.authHeader ? { Authorization: img.authHeader } : {}, signal);
    if (resp.status === 401) {
      // The manifest-phase token can expire before a large image finishes; get a
      // fresh one from the challenge and reuse it for the remaining layers.
      const wa = resp.headers.get("WWW-Authenticate");
      if (wa) {
        await resp.body?.cancel();
        img.authHeader = await authHeaderFromChallenge(workerUrl, wa, creds, signal);
        resp = await proxiedGet(workerUrl, target, { Authorization: img.authHeader }, signal);
      }
    }
    if (!resp.ok) throw await registryResponseError(resp, "下载镜像层");
    if (!resp.body) throw new Error("下载镜像层失败：响应为空");
    return resp.body;
  },
};

export async function runBrowserPull(params: BrowserPullParams, cb: BrowserPullCallbacks, deps: BrowserPullDeps = defaultDeps): Promise<void> {
  if (cb.signal.aborted) throw new Error("已取消");
  cb.note("解析镜像信息…");
  // A chosen platform is pulled exactly; only the daemon's own may fall back
  // to an older ARM variant, as `docker pull` does.
  const chosen = params.platform?.trim() ?? "";
  const platform = chosen || (await deps.daemonPlatform(cb.signal));
  cb.signal.throwIfAborted();
  const img = await deps.resolveImage(params.ref, platform, params.workerUrl, credsFor(params.creds, params.ref), cb.signal, !!chosen);
  if (cb.signal.aborted) throw new Error("已取消");

  const local = await deps.inspectLocal(img.repoTag, cb.signal);
  if (cb.signal.aborted) throw new Error("已取消");
  if (matchesRemote(local, remoteDigests(img))) {
    cb.note("镜像已是最新，无需下载");
    return;
  }

  cb.note("经浏览器下载并流式导入…");
  const tar = deps.buildDockerLoadTar({
    configHex: img.config.hex,
    configBytes: img.config.bytes,
    layers: img.layers.map((l) => ({ hex: l.hex, size: l.size })),
    repoTag: img.repoTag,
    manifest: img.manifest,
    platform: img.platform,
    openLayer: (i) => deps.openLayer(img, i, params.workerUrl, cb.signal, credsFor(params.creds, params.ref)),
  });
  // Every digest we got from the registry: the server marks the loaded tag
  // as registry-sourced only when the daemon's image ID is one of them.
  const d = remoteDigests(img);
  await deps.streamTarToDaemon({ tar, token: params.token, onProgress: cb.progress, signal: cb.signal, registryDigests: [d.config, d.manifest, d.digest] });
}

// --- Compose: preload every project image, then orchestrate locally ---

export interface ComposePullPlan {
  images: { service: string; ref: string; platform?: string }[];
  build_bases?: { service: string; ref: string; platform?: string }[];
  rejected: { service: string; ref: string; reason: string }[];
}

export interface BrowserPullComposeParams {
  id: string;
  mode: "pull" | "up" | "build";
  workerUrl: string;
  token: string;
  creds?: RegistryCreds;
}

export interface BrowserPullComposeDeps {
  fetchPlan: (id: string, signal: AbortSignal) => Promise<ComposePullPlan>;
  runBrowserPull: (params: BrowserPullParams, cb: BrowserPullCallbacks) => Promise<void>;
  // Runs `compose up` with pull_policy=never so the daemon uses the just-loaded
  // local images and never reaches out to the registry.
  composeUp: (id: string, token: string, onProgress: ((line: string) => void) | undefined, signal: AbortSignal) => Promise<void>;
  composeBuild: (id: string, token: string, onProgress: ((line: string) => void) | undefined, signal: AbortSignal) => Promise<void>;
}

const rejectReasonText: Record<string, string> = { build: "含 build", digest: "digest 引用" };

const MAX_STREAM_LINE = 256 * 1024;

// Shared streamed mutation path for browser-preload follow-up actions. It
// keeps body/progress parsing in one place for Compose, create and upgrade.
export async function streamPost(
  path: string,
  opts: { body?: unknown; token: string; onProgress?: (line: string) => void; signal: AbortSignal },
): Promise<void> {
  const headers: Record<string, string> = { Authorization: `Bearer ${opts.token}` };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const resp = await backendFetch(path, {
    method: "POST",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });
  if (!resp.ok) throw await streamResponseError(resp);
  if (!resp.body) throw new Error("请求未返回进度流");
  const reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  // Set at the handoff to phyless's helper container; from then on the
  // helper's result decides, whether this stream ends, drops or hangs.
  let helper: Promise<void> | undefined;
  let helperEnded: Promise<typeof ended> | undefined;
  const ended = { done: true as const, value: undefined };
  const consume = (line: string) => {
    if (line.length > MAX_STREAM_LINE) throw new Error("进度行过大");
    const s = line.trim();
    if (!s) return;
    try {
      const evt = JSON.parse(s) as { error?: string; errorDetail?: { message?: string }; status?: string; stream?: string };
      if (evt.error || evt.errorDetail) {
        const msg = evt.error || evt.errorDetail?.message || "请求失败";
        if (helper) { opts.onProgress?.(`✕ ${msg}`); return; }
        throw new Error(msg);
      }
      if (isHelperEvent(evt) && !helper) {
        helper = awaitHelper((m) => opts.onProgress?.(m), opts.signal, helperStops(evt));
        helperEnded = helper.then(() => ended, () => ended); // also marks the rejection handled; awaited below
      }
      const progress = evt.stream ?? evt.status;
      if (progress) opts.onProgress?.(progress.trim());
    } catch (e) {
      if (e instanceof SyntaxError) { opts.onProgress?.(s); return; } // plain progress
      throw e;
    }
  };
  try {
    for (;;) {
      const read = reader.read();
      const { value, done } = helperEnded ? await Promise.race([read, helperEnded]) : await read;
      if (done) break;
      buf += value;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      if (buf.length > MAX_STREAM_LINE) throw new Error("进度行过大");
      lines.forEach(consume);
    }
    if (buf) consume(buf);
  } catch (err) {
    // After the handoff a broken stream is phyless being stopped by the helper.
    if (!helper || opts.signal.aborted) throw err;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  await helper;
}

async function streamResponseError(resp: Response): Promise<Error> {
  const raw = await resp.text().catch(() => "");
  let detail = raw.trim().slice(0, 4096);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError();
    const body = parsed as Record<string, unknown>;
    if (typeof body.error === "string") detail = body.error;
    else if (typeof body.message === "string") detail = body.message;
  } catch {
    // Keep a useful plain-text backend error.
  }
  const prefix = resp.status === 401 ? "未授权" : resp.status === 404 ? "请求目标不存在" : resp.status === 429 ? "请求过于频繁" : "请求失败";
  return new Error(`${prefix}（${resp.status}）${detail ? `：${detail}` : ""}`);
}

// Generic compose command streamer: POST /api/compose/<verb>, parse NDJSON,
// throw on an error event or non-ok status. Body/Content-Type only when a body
// is given (matches the XHR path — a bodyless verb sends no Content-Type).
export async function streamCompose(
  verb: string,
  id: string,
  opts: { body?: unknown; token: string; onProgress?: (line: string) => void; signal: AbortSignal },
): Promise<void> {
  return streamPost(`/api/compose/${verb}?id=${encodeURIComponent(id)}`, opts);
}

// Browser-preload a list of already-resolved service images (loops runBrowserPull).
// Reject policy stays with the caller — this only pulls what it is handed.
export async function preloadComposeImages(
  images: { service: string; ref: string; platform?: string }[],
  opts: { workerUrl: string; token: string; creds?: RegistryCreds },
  cb: BrowserPullCallbacks,
  runPull: (params: BrowserPullParams, cb: BrowserPullCallbacks) => Promise<void>,
): Promise<void> {
  for (const img of images) {
    cb.note(`拉取 ${img.service}：${img.ref}`);
    await runPull(
      { ref: img.ref, platform: img.platform ?? "", workerUrl: opts.workerUrl, token: opts.token, creds: opts.creds },
      { note: cb.note, progress: cb.progress, signal: cb.signal },
    );
  }
}

export const defaultComposeDeps: BrowserPullComposeDeps = {
  fetchPlan: (id, signal) => get<ComposePullPlan>(`/api/compose/pull-plan?id=${encodeURIComponent(id)}`, signal),
  runBrowserPull: (params, cb) => runBrowserPull(params, cb),
  composeUp: (id, token, onProgress, signal) => streamCompose("up", id, { body: { pull_policy: "never" }, token, onProgress, signal }),
  composeBuild: (id, token, onProgress, signal) => streamCompose("build", id, { token, onProgress, signal }),
};

export async function runBrowserPullCompose(
  params: BrowserPullComposeParams,
  cb: BrowserPullCallbacks,
  deps: BrowserPullComposeDeps = defaultComposeDeps,
): Promise<void> {
  cb.note("解析 Compose 项目镜像…");
  const plan = await deps.fetchPlan(params.id, cb.signal);
  if (cb.signal.aborted) throw new Error("已取消");
  if (params.mode === "build") {
    await preloadComposeImages(plan.build_bases ?? [], { workerUrl: params.workerUrl, token: params.token, creds: params.creds }, cb, deps.runBrowserPull);
    cb.note("构建 Compose 镜像…");
    await deps.composeBuild(params.id, params.token, cb.progress, cb.signal);
    return;
  }
  if (plan.rejected.length) {
    const detail = plan.rejected.map((r) => `${r.service}（${rejectReasonText[r.reason] ?? r.reason}）`).join("，");
    throw new Error(`以下服务无法用浏览器下载：${detail}。请改用服务端代理。`);
  }
  await preloadComposeImages(plan.images, { workerUrl: params.workerUrl, token: params.token, creds: params.creds }, cb, deps.runBrowserPull);
  if (params.mode === "up") {
    cb.note("启动 Compose（使用本地镜像）…");
    await deps.composeUp(params.id, params.token, cb.progress, cb.signal);
  } else {
    cb.note("镜像预加载完成");
  }
}

// Browser container create/upgrade keep the same serial preload → local mutation
// shape. The follow-up request always forces the server to use local images.
export interface BrowserActionParams {
  pull: BrowserPullParams;
  path: string;
  body: Record<string, unknown>;
  note?: string;
}

export interface BrowserActionDeps {
  runBrowserPull: (params: BrowserPullParams, cb: BrowserPullCallbacks) => Promise<void>;
  streamPost: typeof streamPost;
}

export const defaultActionDeps: BrowserActionDeps = { runBrowserPull, streamPost };

export async function runBrowserAction(
  params: BrowserActionParams,
  cb: BrowserPullCallbacks,
  deps: BrowserActionDeps = defaultActionDeps,
): Promise<void> {
  await deps.runBrowserPull(params.pull, cb);
  if (cb.signal.aborted) throw new Error("已取消");
  if (params.note) cb.note(params.note);
  await deps.streamPost(params.path, {
    body: params.body,
    token: params.pull.token,
    onProgress: cb.progress,
    signal: cb.signal,
  });
}

export interface BrowserCreateParams {
  ref: string;
  platform: string;
  workerUrl: string;
  token: string;
  creds?: RegistryCreds;
  body: Record<string, unknown>;
}

export async function runBrowserCreate(
  params: BrowserCreateParams,
  cb: BrowserPullCallbacks,
  deps: BrowserActionDeps = defaultActionDeps,
): Promise<void> {
  await runBrowserAction({
    pull: { ref: params.ref, platform: params.platform, workerUrl: params.workerUrl, token: params.token, creds: params.creds },
    path: "/api/containers",
    body: { ...params.body, pull_policy: "never" },
    note: "创建容器（使用本地镜像）…",
  }, cb, deps);
}

type UpgradeInspect = {
  Image?: string;
  Config?: { Image?: string; Labels?: Record<string, string> };
  ImageSource?: ImageSource;
};
type ImageInspect = { Os?: string; Architecture?: string; Variant?: string };

function upgradeTarget(info: UpgradeInspect, image: ImageInspect): { ref: string; platform: string } {
  const ref = upgradeImageRef(info);
  const platform = imagePlatform(image);
  if (!ref.trim()) throw new Error("容器缺少可升级的镜像引用");
  if (!platform) throw new Error("原镜像平台信息缺失");
  return { ref, platform };
}

export interface BrowserUpgradeParams {
  id: string;
  envFromImage?: string[];
  removeOldImage?: boolean;
  workerUrl: string;
  token: string;
  creds?: RegistryCreds;
}

export interface BrowserUpgradeDeps {
  inspectContainer: (id: string, signal: AbortSignal) => Promise<UpgradeInspect>;
  inspectImage: (id: string, signal: AbortSignal) => Promise<ImageInspect>;
  runBrowserPull: (params: BrowserPullParams, cb: BrowserPullCallbacks) => Promise<void>;
  streamPost: typeof streamPost;
}

export const defaultUpgradeDeps: BrowserUpgradeDeps = {
  inspectContainer: (id, signal) => get<UpgradeInspect>(`/api/containers/${encodeURIComponent(id)}/inspect`, signal),
  inspectImage: (id, signal) => get<ImageInspect>(imageInspectUrl(id), signal),
  ...defaultActionDeps,
};

export async function runBrowserUpgrade(
  params: BrowserUpgradeParams,
  cb: BrowserPullCallbacks,
  deps: BrowserUpgradeDeps = defaultUpgradeDeps,
): Promise<void> {
  cb.note("读取容器镜像信息…");
  const info = await deps.inspectContainer(params.id, cb.signal);
  if (cb.signal.aborted) throw new Error("已取消");
  const imageID = info.Image?.trim();
  if (!imageID) throw new Error("容器缺少可升级的镜像引用");
  const image = await deps.inspectImage(imageID, cb.signal);
  if (cb.signal.aborted) throw new Error("已取消");
  const target = upgradeTarget(info, image);
  const body = {
    pull_policy: "never",
    ...(params.envFromImage?.length ? { env_from_image: params.envFromImage } : {}),
    ...(params.removeOldImage ? { remove_old_image: true } : {}),
  };
  const path = `/api/containers/${encodeURIComponent(params.id)}/upgrade`;
  if (isLocalSource(info.ImageSource)) {
    // A local or phyless-built image has no registry: never download a
    // same-named image from one; upgrade from the local image only.
    cb.note("本地镜像，不从 registry 下载；升级容器（使用本地镜像）…");
    await deps.streamPost(path, { body, token: params.token, onProgress: cb.progress, signal: cb.signal });
    return;
  }
  await runBrowserAction({
    pull: { ref: target.ref, platform: target.platform, workerUrl: params.workerUrl, token: params.token, creds: params.creds },
    path,
    body,
    note: "升级容器（使用本地镜像）…",
  }, cb, deps);
}

// --- Compose pull/build and update ---
// One task, sequential, stop-on-failure. Update adds Down/Up after the image
// work; pull/build leaves existing containers untouched.

export interface ComposeUpdateParams {
  id: string;
  mode: "server" | "browser";
  canBuild: boolean;
  workerUrl?: string;
  token: string;
  creds?: RegistryCreds;
  pullOptions?: Record<string, unknown>;
  restart?: boolean;
}

export interface ComposeUpdateDeps {
  fetchPlan: (id: string, signal: AbortSignal) => Promise<ComposePullPlan>;
  runBrowserPull: (params: BrowserPullParams, cb: BrowserPullCallbacks) => Promise<void>;
  streamCompose: typeof streamCompose;
}

export const defaultUpdateDeps: ComposeUpdateDeps = {
  fetchPlan: (id, signal) => get<ComposePullPlan>(`/api/compose/pull-plan?id=${encodeURIComponent(id)}`, signal),
  runBrowserPull: (params, cb) => runBrowserPull(params, cb),
  streamCompose,
};

export async function runComposeUpdate(
  params: ComposeUpdateParams,
  cb: BrowserPullCallbacks,
  deps: ComposeUpdateDeps = defaultUpdateDeps,
): Promise<void> {
  const { id, token } = params;
  const signal = cb.signal;
  let plan: ComposePullPlan | undefined;

  if (params.canBuild || params.mode === "browser") {
    cb.note("解析 Compose 项目镜像…");
    plan = await deps.fetchPlan(id, signal);
    if (signal.aborted) throw new Error("已取消");
    if (params.mode === "browser") {
      const blocked = plan.rejected.filter((r) => r.reason !== "build");
      if (blocked.length) {
        const detail = blocked.map((r) => `${r.service}（${rejectReasonText[r.reason] ?? r.reason}）`).join("，");
        throw new Error(`以下服务无法用浏览器下载：${detail}。请改用服务端代理。`);
      }
    }
  }

  if (params.mode === "browser") {
    if (params.canBuild) {
      await preloadComposeImages(plan?.build_bases ?? [], { workerUrl: params.workerUrl ?? "", token, creds: params.creds }, cb, deps.runBrowserPull);
      cb.note("构建镜像…");
      await deps.streamCompose("build", id, { token, onProgress: cb.progress, signal });
    }
    await preloadComposeImages(plan?.images ?? [], { workerUrl: params.workerUrl ?? "", token, creds: params.creds }, cb, deps.runBrowserPull);
  } else {
    // The plan tells the frontend whether this project also has pull-only
    // services. Pull first so a service declaring both image and build still
    // ends with the locally built image.
    if (!params.canBuild || (plan?.images.length ?? 0) > 0) {
      cb.note("拉取镜像…");
      await deps.streamCompose("pull", id, { body: params.pullOptions, token, onProgress: cb.progress, signal });
    }
    if (params.canBuild) {
      cb.note("构建镜像…");
      await deps.streamCompose("build", id, { body: params.pullOptions, token, onProgress: cb.progress, signal });
    }
  }

  if (!params.restart) return;

  // down + up in one request: if the project runs phyless itself, the backend
  // hands the pair to its helper container instead of dying between them.
  cb.note("停止并移除旧容器，再启动 Compose（使用本地镜像）…");
  await deps.streamCompose("redeploy", id, { body: { pull_policy: "never" }, token, onProgress: cb.progress, signal });

}
