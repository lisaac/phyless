// Browser-pull runner: resolve → up-to-date check → assemble tar → stream to
// daemon. Kept out of taskQueue so it is unit-testable with injected deps; the
// queue wires note/progress/signal to a task's UI state.

import { buildDockerLoadTar } from "../api/dockerTar";
import { resolveImage, matchesRemote, remoteDigests, blobUrl, proxiedGet, authHeaderFromChallenge, registryResponseError, withDetail, credsFor, type Creds, type RegistryCreds, type ResolvedImage } from "../api/registryPull";
import { streamTarToDaemon } from "../api/imageLoadStream";
import { backendFetch, get, imageInspectUrl } from "../api/client";
import { apiErrorFrom, codedError, codedMsg } from "../api/coded";
import { awaitHelper, helperStops, isHelperEvent, isHelperPending } from "../api/selfRestart";
import { upgradeImageRef, imagePlatform } from "../api/inspect";
import { type Text, tx, textError, joinTx } from "../i18n";

// A progress message: a Text follows the locale (task notes re-render).
export type Msg = string | Text;

export interface BrowserPullParams {
  ref: string;
  platform: string;
  workerUrl: string;
  token: string;
  creds?: RegistryCreds;
}

export interface BrowserPullCallbacks {
  note: (msg: Msg) => void;
  progress?: (line: Msg) => void;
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
    throw textError(tx("task.pull.daemonPlatformFailed"));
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
    if (!resp.ok) throw await registryResponseError(resp, "layer");
    if (!resp.body) throw textError(tx("task.pull.layerEmpty"));
    return resp.body;
  },
};

export async function runBrowserPull(params: BrowserPullParams, cb: BrowserPullCallbacks, deps: BrowserPullDeps = defaultDeps): Promise<void> {
  if (cb.signal.aborted) throw textError(tx("common.state.cancelled"));
  cb.note(tx("task.pull.resolving"));
  // A chosen platform is pulled exactly; only the daemon's own may fall back
  // to an older ARM variant, as `docker pull` does.
  const chosen = params.platform?.trim() ?? "";
  const platform = chosen || (await deps.daemonPlatform(cb.signal));
  cb.signal.throwIfAborted();
  const img = await deps.resolveImage(params.ref, platform, params.workerUrl, credsFor(params.creds, params.ref), cb.signal, !!chosen);
  if (cb.signal.aborted) throw textError(tx("common.state.cancelled"));

  const local = await deps.inspectLocal(img.repoTag, cb.signal);
  if (cb.signal.aborted) throw textError(tx("common.state.cancelled"));
  if (matchesRemote(local, remoteDigests(img))) {
    cb.note(tx("task.pull.upToDate"));
    return;
  }

  cb.note(tx("task.pull.streaming"));
  const tar = deps.buildDockerLoadTar({
    configHex: img.config.hex,
    configBytes: img.config.bytes,
    layers: img.layers.map((l) => ({ hex: l.hex, size: l.size })),
    repoTag: img.repoTag,
    manifest: img.manifest,
    platform: img.platform,
    openLayer: (i) => deps.openLayer(img, i, params.workerUrl, cb.signal, credsFor(params.creds, params.ref)),
  });
  await deps.streamTarToDaemon({ tar, token: params.token, onProgress: cb.progress, signal: cb.signal });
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
  composeUp: (id: string, token: string, onProgress: ((line: Msg) => void) | undefined, signal: AbortSignal) => Promise<void>;
  composeBuild: (id: string, token: string, onProgress: ((line: Msg) => void) | undefined, signal: AbortSignal) => Promise<void>;
}

const REJECT_REASON = { build: "task.pull.rejectBuild", digest: "task.pull.rejectDigest" } as const;

// The services a browser pull cannot fetch, as one whole-sentence error.
function rejectedError(rejected: ComposePullPlan["rejected"]): Error {
  const services = joinTx(...rejected.flatMap((r, i) => {
    const item = tx("task.pull.rejectedService", {
      service: r.service,
      reason: Object.hasOwn(REJECT_REASON, r.reason) ? tx(REJECT_REASON[r.reason as keyof typeof REJECT_REASON]) : r.reason,
    });
    return i ? [tx("task.sep.comma"), item] : [item];
  }));
  return textError(tx("task.pull.rejected", { services }));
}

const MAX_STREAM_LINE = 256 * 1024;

// Shared streamed mutation path for browser-preload follow-up actions. It
// keeps body/progress parsing in one place for Compose, create and upgrade.
export async function streamPost(
  path: string,
  opts: { body?: unknown; token: string; onProgress?: (line: Msg) => void; signal: AbortSignal },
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
  if (!resp.body) throw textError(tx("task.stream.noProgress"));
  const reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  // Set at the handoff to phyless's helper container; from then on the
  // helper's result decides, whether this stream ends, drops or hangs.
  let helper: Promise<void> | undefined;
  let helperEnded: Promise<typeof ended> | undefined;
  const ended = { done: true as const, value: undefined };
  // Set when the backend announced a coming handoff (see isHelperPending).
  let pendingStops: boolean | undefined;
  const consume = (line: string) => {
    if (line.length > MAX_STREAM_LINE) throw textError(tx("task.queue.lineTooLarge"));
    const s = line.trim();
    if (!s) return;
    try {
      const evt = JSON.parse(s) as { error?: string; errorDetail?: { message?: string }; status?: string; stream?: string; code?: unknown; params?: unknown };
      if (evt.error || evt.errorDetail) {
        const msg = evt.error || evt.errorDetail?.message;
        const err = msg ? codedError(msg, evt.code, evt.params) : textError(tx("task.stream.failed"));
        if (helper) { const m = codedMsg(evt.code, evt.params, err.message); opts.onProgress?.(joinTx("✕ ", m)); return; }
        throw err;
      }
      if (isHelperPending(evt)) pendingStops = helperStops(evt);
      if (isHelperEvent(evt) && !helper) {
        helper = awaitHelper((m) => opts.onProgress?.(m), opts.signal, helperStops(evt));
        helperEnded = helper.then(() => ended, () => ended); // also marks the rejection handled; awaited below
      }
      if (evt.stream) opts.onProgress?.(codedMsg(evt.code, evt.params, evt.stream.trim()));
      else if (evt.status) opts.onProgress?.(evt.status.trim());
    } catch (e) {
      if (e instanceof SyntaxError) { opts.onProgress?.(s); return; } // plain progress
      throw e;
    }
  };
  try {
    for (;;) {
      const read = reader.read().catch((e: unknown) => {
        // Dropped after the announcement but before the handoff line: follow
        // the helper as if that line had arrived. Errors the backend reported
        // come from consume() and still fail the task.
        if (helper || pendingStops === undefined || opts.signal.aborted) throw e;
        helper = awaitHelper((m) => opts.onProgress?.(m), opts.signal, pendingStops);
        return ended;
      });
      const { value, done } = helperEnded ? await Promise.race([read, helperEnded]) : await read;
      if (done) break;
      buf += value;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      if (buf.length > MAX_STREAM_LINE) throw textError(tx("task.queue.lineTooLarge"));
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
  let detail: string | Text = raw.trim().slice(0, 4096);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError();
    const body = parsed as Record<string, unknown>;
    if (typeof body.error === "string") { const e = apiErrorFrom(resp.status, raw); detail = codedMsg(e.code, e.params, e.message); }
    else if (typeof body.message === "string") detail = body.message;
  } catch {
    // Keep a useful plain-text backend error.
  }
  const status = resp.status;
  const message = status === 401 ? tx("task.stream.http401", { status }) : status === 404 ? tx("task.stream.http404", { status })
    : status === 429 ? tx("task.stream.http429", { status }) : tx("task.stream.httpFailed", { status });
  return textError(withDetail(message, detail));
}

// Generic compose command streamer: POST /api/compose/<verb>, parse NDJSON,
// throw on an error event or non-ok status. Body/Content-Type only when a body
// is given (matches the XHR path — a bodyless verb sends no Content-Type).
export async function streamCompose(
  verb: string,
  id: string,
  opts: { body?: unknown; token: string; onProgress?: (line: Msg) => void; signal: AbortSignal },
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
    cb.note(tx("task.pull.pullingService", { service: img.service, ref: img.ref }));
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
  cb.note(tx("task.pull.composeResolving"));
  const plan = await deps.fetchPlan(params.id, cb.signal);
  if (cb.signal.aborted) throw textError(tx("common.state.cancelled"));
  if (params.mode === "build") {
    await preloadComposeImages(plan.build_bases ?? [], { workerUrl: params.workerUrl, token: params.token, creds: params.creds }, cb, deps.runBrowserPull);
    cb.note(tx("task.pull.composeBuilding"));
    await deps.composeBuild(params.id, params.token, cb.progress, cb.signal);
    return;
  }
  if (plan.rejected.length) {
    throw rejectedError(plan.rejected);
  }
  await preloadComposeImages(plan.images, { workerUrl: params.workerUrl, token: params.token, creds: params.creds }, cb, deps.runBrowserPull);
  if (params.mode === "up") {
    cb.note(tx("task.pull.composeUpLocal"));
    await deps.composeUp(params.id, params.token, cb.progress, cb.signal);
  } else {
    cb.note(tx("task.pull.preloaded"));
  }
}

// Browser container create/upgrade keep the same serial preload → local mutation
// shape. The follow-up request always forces the server to use local images.
export interface BrowserActionParams {
  pull: BrowserPullParams;
  path: string;
  body: Record<string, unknown>;
  note?: Msg;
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
  if (cb.signal.aborted) throw textError(tx("common.state.cancelled"));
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
    note: tx("task.pull.createLocal"),
  }, cb, deps);
}

type UpgradeInspect = {
  Image?: string;
  Config?: { Image?: string; Labels?: Record<string, string> };
};
type ImageInspect = { Os?: string; Architecture?: string; Variant?: string };

function upgradeTarget(info: UpgradeInspect, image: ImageInspect): { ref: string; platform: string } {
  const ref = upgradeImageRef(info);
  const platform = imagePlatform(image);
  if (!ref.trim()) throw textError(tx("task.pull.noUpgradeRef"));
  if (!platform) throw textError(tx("errors.container.upgrade_old_image_platform_missing"));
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
  cb.note(tx("task.pull.readingContainer"));
  const info = await deps.inspectContainer(params.id, cb.signal);
  if (cb.signal.aborted) throw textError(tx("common.state.cancelled"));
  const imageID = info.Image?.trim();
  if (!imageID) throw textError(tx("task.pull.noUpgradeRef"));
  const image = await deps.inspectImage(imageID, cb.signal);
  if (cb.signal.aborted) throw textError(tx("common.state.cancelled"));
  const target = upgradeTarget(info, image);
  await runBrowserAction({
    pull: { ref: target.ref, platform: target.platform, workerUrl: params.workerUrl, token: params.token, creds: params.creds },
    path: `/api/containers/${encodeURIComponent(params.id)}/upgrade`,
    body: {
      pull_policy: "never",
      ...(params.envFromImage?.length ? { env_from_image: params.envFromImage } : {}),
      ...(params.removeOldImage ? { remove_old_image: true } : {}),
    },
    note: tx("task.pull.upgradeLocal"),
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
    cb.note(tx("task.pull.composeResolving"));
    plan = await deps.fetchPlan(id, signal);
    if (signal.aborted) throw textError(tx("common.state.cancelled"));
    if (params.mode === "browser") {
      const blocked = plan.rejected.filter((r) => r.reason !== "build");
      if (blocked.length) {
        throw rejectedError(blocked);
      }
    }
  }

  if (params.mode === "browser") {
    if (params.canBuild) {
      await preloadComposeImages(plan?.build_bases ?? [], { workerUrl: params.workerUrl ?? "", token, creds: params.creds }, cb, deps.runBrowserPull);
      cb.note(tx("task.pull.building"));
      await deps.streamCompose("build", id, { token, onProgress: cb.progress, signal });
    }
    await preloadComposeImages(plan?.images ?? [], { workerUrl: params.workerUrl ?? "", token, creds: params.creds }, cb, deps.runBrowserPull);
  } else {
    // The plan tells the frontend whether this project also has pull-only
    // services. Pull first so a service declaring both image and build still
    // ends with the locally built image.
    if (!params.canBuild || (plan?.images.length ?? 0) > 0) {
      cb.note(tx("task.pull.pulling"));
      await deps.streamCompose("pull", id, { body: params.pullOptions, token, onProgress: cb.progress, signal });
    }
    if (params.canBuild) {
      cb.note(tx("task.pull.building"));
      await deps.streamCompose("build", id, { body: params.pullOptions, token, onProgress: cb.progress, signal });
    }
  }

  if (!params.restart) return;

  // down + up in one request: if the project runs phyless itself, the backend
  // hands the pair to its helper container instead of dying between them.
  cb.note(tx("task.pull.redeploy"));
  await deps.streamCompose("redeploy", id, { body: { pull_policy: "never" }, token, onProgress: cb.progress, signal });

}
