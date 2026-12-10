import { createSignal } from "solid-js";
import { get, imageInspectUrl, request } from "../api/client";
import { coded } from "../api/coded";
import { resolveImage, matchesRemote, remoteDigests, credsFor, type Creds, type RegistryCreds, type RemoteDigests } from "../api/registryPull";
import { upgradeImageRef, imagePlatform, envDifferingFromImage, isLocalSource, type EnvCandidate } from "../api/inspect";
import type { ImageSource } from "../types";
import type { BrowserPullCallbacks } from "./browserPull";
import { codeText, errorText, t } from "../i18n";

// "Is there a newer image?" results, keyed by container id. Server mode asks
// POST /api/containers/check-updates (same network path as a pull with the
// chosen proxy); browser mode resolves manifests through the CF worker. Both
// land here and are persisted per browser — a viewer convenience, not truth.

export type UpdateStatus = "update" | "local-newer" | "latest" | "unsupported" | "error";
export interface UpdateCheck {
  id: string;
  ref: string;
  status: UpdateStatus;
  local_id: string;
  remote_id?: string;
  error?: string;
  // Code/params of error when phyless authored it (server results, local rules).
  error_code?: string;
  error_params?: Record<string, string>;
  checkedAt: number;
}

const KEY = "phyless_update_checks";
const MAX_AGE = 30 * 24 * 3600_000;

function load(): Record<string, UpdateCheck> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, UpdateCheck>;
    const now = Date.now();
    return Object.fromEntries(Object.entries(raw).filter(([, c]) => c && now - c.checkedAt < MAX_AGE));
  } catch {
    return {};
  }
}

const [checks, setChecks] = createSignal<Record<string, UpdateCheck>>(load());

export function recordChecks(results: Omit<UpdateCheck, "checkedAt">[]): void {
  const checkedAt = Date.now();
  const next = { ...checks() };
  for (const r of results) next[r.id] = { ...r, checkedAt };
  setChecks(next);
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage disabled — memory still works */ }
}

// A result only describes the image the container had when it was checked:
// once the container runs another image (upgraded / recreated) it no longer applies.
export function updateCheckFor(id: string, imageId?: string): UpdateCheck | undefined {
  const c = checks()[id];
  return c && (!imageId || c.local_id === imageId) ? c : undefined;
}

export const isUpgradable = (c?: UpdateCheck) => c?.status === "update" || c?.status === "local-newer";

const UPDATE_LABEL_KEY = {
  update: "task.update.label.update",
  "local-newer": "task.update.label.localNewer",
  latest: "task.update.label.latest",
  unsupported: "task.update.label.unsupported",
  error: "task.update.label.error",
} as const satisfies Record<UpdateStatus, string>;

/** Label of a check status in the current locale. */
export const updateLabelText = (s: UpdateStatus): string => t(UPDATE_LABEL_KEY[s]);

/** Why a check failed or was unsupported, in the current locale. */
export const updateCheckError = (c: UpdateCheck): string => codeText(c.error_code, c.error_params, c.error ?? "");

/** @deprecated use updateLabelText; getters keep old readers locale-aware. */
export const UPDATE_LABEL = Object.defineProperties({} as Record<UpdateStatus, string>,
  Object.fromEntries((Object.keys(UPDATE_LABEL_KEY) as UpdateStatus[]).map((s) => [s, { get: () => updateLabelText(s), enumerable: true }])));

// Earlier phyless upgrades copied the whole Config, including the previous
// image's ENV, into the replacement. On such a container (marked by the pin
// label) a variable differing from the current image may be a stale default
// or a deliberate override — only the user can tell, so the upgrade dialog asks.
export async function staleEnvCandidates(
  id: string,
  fetch: <T>(path: string) => Promise<T> = get,
): Promise<EnvCandidate[]> {
  type EnvInspect = { Image?: string; Config?: { Env?: string[] | null } };
  const info = await fetch<EnvInspect>(`/api/containers/${encodeURIComponent(id)}/inspect`);
  if (!info.Image) return [];
  const image = await fetch<EnvInspect>(imageInspectUrl(info.Image));
  return envDifferingFromImage(info.Config?.Env, image.Config?.Env);
}

// ── Runner (executed by taskQueue as a "update-check" task) ──────────────────

export interface UpdateCheckParams {
  ids: string[];
  mode: "server" | "browser";
  pullOptions?: Record<string, unknown>;
  workerUrl?: string;
  creds?: RegistryCreds;
}

type Inspect = { Id?: string; Image?: string; Config?: { Image?: string; Labels?: Record<string, string> }; ImageSource?: ImageSource };

// The server's code for an image it never checks against a registry.
const LOCAL_SOURCE_CODE = { build: "image.update_build_source", local: "image.update_local_source" } as const;

// Sets a backend-coded reason (the same codes the server check uses).
function setCoded(r: Omit<UpdateCheck, "checkedAt">, code: "image.update_not_tag_ref" | (typeof LOCAL_SOURCE_CODE)[keyof typeof LOCAL_SOURCE_CODE]) {
  r.error_code = code;
  r.error = t(`errors.${code}`);
}
type ImageInfo = { Id?: string; Os?: string; Architecture?: string; Variant?: string; RepoDigests?: string[] };

export interface UpdateCheckDeps {
  post: (body: unknown, signal: AbortSignal) => Promise<Omit<UpdateCheck, "checkedAt">[]>;
  inspectContainer: (id: string, signal: AbortSignal) => Promise<Inspect>;
  inspectImage: (ref: string, signal: AbortSignal) => Promise<ImageInfo | null>;
  resolve: (ref: string, platform: string, workerUrl: string, creds: Creds | undefined, signal: AbortSignal) => Promise<RemoteDigests>;
}

export const defaultUpdateCheckDeps: UpdateCheckDeps = {
  post: (body, signal) => request("POST", "/api/containers/check-updates", body, signal),
  inspectContainer: (id, signal) => get<Inspect>(`/api/containers/${encodeURIComponent(id)}/inspect`, signal),
  inspectImage: (ref, signal) => get<ImageInfo>(imageInspectUrl(ref), signal).catch(() => null),
  resolve: async (ref, platform, workerUrl, creds, signal) => {
    // ponytail: resolveImage also fetches the (small) config blob; a manifest-only variant saves one request per image.
    return remoteDigests(await resolveImage(ref, platform, workerUrl, creds, signal));
  },
};

const tagRef = (ref: string) => !!ref && !ref.startsWith("sha256:") && !ref.includes("@");


export async function runUpdateCheck(p: UpdateCheckParams, cb: BrowserPullCallbacks, deps: UpdateCheckDeps = defaultUpdateCheckDeps): Promise<void> {
  const aborted = () => { if (cb.signal.aborted) throw new Error(t("common.state.cancelled")); };
  let results: Omit<UpdateCheck, "checkedAt">[];
  if (p.mode === "server") {
    cb.note(() => t("task.update.serverChecking", { n: p.ids.length }));
    // Keep the code/params only when well-formed.
    results = (await deps.post({ ids: p.ids, ...p.pullOptions }, cb.signal)).map((r) => {
      const { error_code, error_params, ...rest } = r;
      const c = coded(error_code, error_params);
      return c.code ? { ...rest, error_code: c.code, error_params: { ...c.params } } : rest;
    });
  } else {
    if (!p.workerUrl?.trim()) throw new Error(t("task.update.noWorker"));
    results = [];
    const remotes = new Map<string, Promise<RemoteDigests>>();
    // Containers commonly share images and tags; inspect each once.
    const images = new Map<string, Promise<ImageInfo | null>>();
    const inspectImage = (ref: string) => {
      if (!images.has(ref)) images.set(ref, deps.inspectImage(ref, cb.signal));
      return images.get(ref)!;
    };
    for (const [i, id] of p.ids.entries()) {
      aborted();
      const r: Omit<UpdateCheck, "checkedAt"> = { id, ref: "", status: "error", local_id: "" };
      results.push(r);
      try {
        const info = await deps.inspectContainer(id, cb.signal);
        r.id = info.Id || id;
        r.local_id = info.Image ?? "";
        r.ref = upgradeImageRef(info);
        if (!tagRef(r.ref) || r.ref === r.local_id) { r.status = "unsupported"; setCoded(r, "image.update_not_tag_ref"); continue; }
        const cur = await inspectImage(r.local_id);
        if (!cur?.Id) throw new Error(t("task.update.cannotReadImage"));
        const platform = imagePlatform(cur);
        const key = `${r.ref}|${platform}`;
        {
          const ref = r.ref, n = i + 1;
          cb.note(() => t("task.update.checking", { i: n, n: p.ids.length, ref }));
        }
        const tag = await inspectImage(r.ref);
        const tagMoved = !!tag?.Id && tag.Id !== r.local_id;
        // Same rule as the server: a local or phyless-built image is never
        // compared with (or fetched from) a registry.
        if (isLocalSource(info.ImageSource)) {
          if (tagMoved) r.status = "local-newer";
          else { r.status = "unsupported"; setCoded(r, LOCAL_SOURCE_CODE[info.ImageSource as keyof typeof LOCAL_SOURCE_CODE]); }
          continue;
        }
        let remote: RemoteDigests;
        try {
          if (!remotes.has(key)) remotes.set(key, deps.resolve(r.ref, platform, p.workerUrl, credsFor(p.creds, r.ref), cb.signal));
          remote = await remotes.get(key)!;
        } catch (e) {
          aborted();
          if (tagMoved) { r.status = "local-newer"; continue; }
          throw e;
        }
        r.remote_id = remote.config;
        r.status = matchesRemote(cur, remote) ? "latest" : tagMoved && matchesRemote(tag, remote) ? "local-newer" : "update";
      } catch (e) {
        aborted();
        r.status = "error";
        r.error = errorText(e);
        const c = coded((e as { code?: unknown })?.code, (e as { params?: unknown })?.params);
        if (c.code) { r.error = e instanceof Error ? e.message : r.error; r.error_code = c.code; r.error_params = { ...c.params }; }
      }
    }
  }
  aborted();
  recordChecks(results);
  const n = (s: UpdateStatus) => results.filter((r) => r.status === s).length;
  const counts = { update: n("update") + n("local-newer"), latest: n("latest"), unsupported: n("unsupported"), error: n("error") };
  cb.note(() => t("task.update.summary", counts));
}
