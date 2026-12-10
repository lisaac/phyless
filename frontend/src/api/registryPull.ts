// Browser-side OCI registry client. Runs the token dance and resolves an image
// to its config + layer descriptors, all through the user's CF worker (which
// adds CORS). Layers themselves are streamed later by dockerTar via layerBlobUrl.
//
// v1 constraints (mirrors the server-side proxy): tag references only (no
// digests), Linux only, manifest/config bounded at 16 MiB, non-distributable
// (foreign) layers rejected. gzip/zstd/uncompressed layers all pass through
// untouched — the daemon decompresses.

import { joinTx, textError, tx, type Text } from "../i18n";
import { codedMsg } from "./coded";

const dec = new TextDecoder();

const MAX_META = 16 << 20;
const MAX_ERROR_TEXT = 4096;
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export interface Creds {
  username: string;
  secret: string;
}

export interface ResolvedImage {
  repoTag: string;
  digest: string; // tag's top-level digest: the index for multi-arch images, else the manifest
  registryHost: string;
  repository: string;
  config: { hex: string; size: number; bytes: Uint8Array };
  layers: { hex: string; digest: string; size: number; mediaType: string }[];
  manifest: { mediaType: string; digest: string; size: number; bytes: Uint8Array };
  platform: { os: string; architecture: string; variant?: string };
  authHeader: string | null;
}

// What the registry serves for a tag, as digests. matchesRemote is the TS twin
// of the backend's RemoteImage.Matches — keep the rules identical.
export interface RemoteDigests { digest: string; manifest: string; config: string }

export const remoteDigests = (img: ResolvedImage): RemoteDigests =>
  ({ digest: img.digest, manifest: img.manifest.digest, config: `sha256:${img.config.hex}` });

/** Whether a local image is what the registry serves: classic store (ID =
 *  config digest), containerd store (ID = index or platform manifest digest)
 *  or a daemon pull (RepoDigests). Proxy/browser imports have no RepoDigests. */
export function matchesRemote(local: { Id?: string; RepoDigests?: string[] } | null | undefined, r: RemoteDigests): boolean {
  if (!local?.Id) return false;
  if ([r.config, r.digest, r.manifest].some((d) => d && d.toLowerCase() === local.Id!.toLowerCase())) return true;
  return !!r.digest && (local.RepoDigests ?? []).some((d) => d.endsWith(`@${r.digest}`));
}

export interface ParsedRef {
  registryHost: string; // host actually queried (registry-1.docker.io for Hub)
  repository: string; // API path, e.g. "library/nginx"
  tag: string;
  displayRef: string; // what the image is tagged as, e.g. "nginx:1.27"
}

export function parseImageRef(ref: string): ParsedRef {
  const trimmed = ref.trim();
  if (!trimmed) throw textError(tx("task.registry.refEmpty"));
  if (trimmed.includes("@")) throw textError(tx("task.registry.digestUnsupported"));

  let remainder = trimmed;
  let host = "";
  const slash = trimmed.indexOf("/");
  const first = slash >= 0 ? trimmed.slice(0, slash) : "";
  // A registry host has a dot, a colon (port) or is "localhost".
  if (first && (first.includes(".") || first.includes(":") || first === "localhost")) {
    host = first;
    remainder = trimmed.slice(slash + 1);
  }

  const colon = remainder.lastIndexOf(":");
  const lastSlash = remainder.lastIndexOf("/");
  let repository = remainder;
  let tag = "latest";
  if (colon > lastSlash) {
    repository = remainder.slice(0, colon);
    tag = remainder.slice(colon + 1);
  }
  if (!repository) throw textError(tx("task.registry.refInvalid"));

  const isHub = host === "" || host === "docker.io" || host === "index.docker.io" || host === "registry-1.docker.io";
  if (isHub) {
    if (!repository.includes("/")) repository = "library/" + repository;
    const display = repository.startsWith("library/") ? repository.slice("library/".length) : repository;
    return { registryHost: "registry-1.docker.io", repository, tag, displayRef: `${display}:${tag}` };
  }
  return { registryHost: host, repository, tag, displayRef: `${host}/${repository}:${tag}` };
}

/** Browser credentials keyed by registry host ("docker.io", "ghcr.io", …). */
export type RegistryCreds = Record<string, Creds>;

/** Normalized credential key for a bare host: Hub aliases become "docker.io";
 *  "" for something that is not a registry host. */
export function registryCredsHost(host: string): string {
  const value = host.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/(?:v[12]\/?)?$/, "").replace(/\/+$/, "");
  if (!value || /[/@\s]/.test(value) || !(value.includes(".") || value.includes(":") || value === "localhost")) return "";
  const parsed = parseImageRef(`${value}/x`).registryHost;
  return parsed === "registry-1.docker.io" ? "docker.io" : parsed;
}

/** Credentials host ("docker.io", "ghcr.io", …) an image ref pulls from; ""
 *  when it is not a pullable name (empty, an image ID). A digest is ignored. */
export function imageRegistryHost(ref: string): string {
  const name = ref.trim().split("@")[0];
  if (!name || /^(sha256:)?[0-9a-f]{12,64}$/i.test(name)) return "";
  try {
    const host = parseImageRef(name).registryHost;
    return host === "registry-1.docker.io" ? "docker.io" : host.toLowerCase();
  } catch {
    return "";
  }
}

/** A ref spelled out the way Docker resolves it: registry (docker.io when
 *  omitted), library/ for official Hub images and :latest when untagged, e.g.
 *  "nginx" → "docker.io/library/nginx:latest". IDs and blanks come back as is. */
export function fullImageRef(ref: string): string {
  const raw = ref.trim();
  if (!raw || /^(sha256:)?[0-9a-f]{12,64}$/i.test(raw)) return raw;
  const at = raw.indexOf("@");
  const name = at >= 0 ? raw.slice(0, at) : raw;
  const digest = at >= 0 ? raw.slice(at) : "";
  const slash = name.indexOf("/");
  const first = slash >= 0 ? name.slice(0, slash) : "";
  let host = "docker.io";
  let rest = name;
  if (first && (first.includes(".") || first.includes(":") || first === "localhost")) {
    host = first.toLowerCase();
    rest = name.slice(slash + 1);
  }
  if (host === "index.docker.io" || host === "registry-1.docker.io") host = "docker.io";
  if (host === "docker.io" && !rest.includes("/")) rest = `library/${rest}`;
  const tagged = rest.lastIndexOf(":") > rest.lastIndexOf("/");
  return `${host}/${rest}${tagged || digest ? "" : ":latest"}${digest}`;
}

/** Only the credentials of the registry a ref lives on — never another one's. */
export function credsFor(creds: RegistryCreds | undefined, ref: string): Creds | undefined {
  if (!creds) return undefined;
  try {
    const host = parseImageRef(ref).registryHost;
    return creds[host === "registry-1.docker.io" ? "docker.io" : host];
  } catch {
    return undefined;
  }
}

export function parseWWWAuthenticate(header: string): { scheme: string; realm: string; service?: string; scope?: string } {
  const scheme = (header.split(/\s+/, 1)[0] || "").toLowerCase();
  const params: Record<string, string> = {};
  const re = /(\w+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header))) params[m[1].toLowerCase()] = m[2];
  return { scheme, realm: params.realm || "", service: params.service, scope: params.scope };
}

export function proxied(workerUrl: string, target: string): string {
  return `${workerUrl.replace(/\/+$/, "")}?url=${encodeURIComponent(target)}`;
}

export function blobUrl(registryHost: string, repository: string, digest: string): string {
  return `https://${registryHost}/v2/${repository}/blobs/${digest}`;
}

export function layerBlobUrl(workerUrl: string, registryHost: string, repository: string, digest: string): string {
  return proxied(workerUrl, blobUrl(registryHost, repository, digest));
}

export function hexOf(digest: string): string {
  const i = digest.indexOf(":");
  return i >= 0 ? digest.slice(i + 1) : digest;
}

// isForeignLayer rejects non-distributable/foreign layers, which cannot be
// pulled from the registry the way normal layers can.
export function isForeignLayer(mediaType: string): boolean {
  return /foreign|nondistributable/i.test(mediaType);
}

interface TokenCache {
  header: string | null;
}

export async function proxiedGet(workerUrl: string, target: string, headers: Record<string, string>, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetch(proxied(workerUrl, target), { headers, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw textError(withDetail(tx("task.registry.workerUnreachable"), error instanceof Error ? error.message : ""));
  }
}

function responseErrorText(raw: string): string | Text {
  const text = raw.trim();
  if (!text || text.startsWith("<")) return "";
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return text.slice(0, MAX_ERROR_TEXT);
    const body = parsed as Record<string, unknown>;
    // phyless relays (server route) answer {error, code, params}.
    if (typeof body.error === "string" && body.error.trim()) {
      return codedMsg(body.code, body.params, body.error.trim());
    }
    if (typeof body.message === "string" && body.message.trim()) return body.message.trim();
    if (Array.isArray(body.errors)) {
      const messages = body.errors.map((item) => {
        if (typeof item === "string") return item;
        if (!item || typeof item !== "object") return "";
        const error = item as Record<string, unknown>;
        return typeof error.message === "string" ? error.message : typeof error.code === "string" ? error.code : "";
      }).filter(Boolean);
      if (messages.length) return joinTx(...messages.flatMap((m, i) => (i ? [tx("task.sep.semicolon"), m] : [m])));
    }
  } catch {
    // Plain-text registry errors are useful too.
  }
  return text.slice(0, MAX_ERROR_TEXT);
}

/** `message: detail`, or just the message when there is no detail. */
export const withDetail = (message: Text, detail: string | Text): Text => detail ? tx("task.withDetail", { message, detail }) : message;

/** What a registry request was doing, named in its error. */
export type RegistryAction = "request" | "token" | "layer" | "serverLogin" | "workerLogin" | "search" | "tags" | "inspect";

const ACTION_KEY = {
  request: "task.registry.action.request",
  token: "task.registry.action.token",
  layer: "task.registry.action.layer",
  serverLogin: "task.registry.action.serverLogin",
  workerLogin: "task.registry.action.workerLogin",
  search: "task.registry.action.search",
  tags: "task.registry.action.tags",
  inspect: "task.registry.action.inspect",
} as const satisfies Record<RegistryAction, string>;

/** A failed registry response; callers branch on `status`, never on the text. */
export class RegistryError extends Error {
  // errorText() reads `text`, so the message follows a locale switch (textError()).
  constructor(readonly text: Text, readonly status: number) {
    super(text());
    this.name = "RegistryError";
  }
}

export async function registryResponseError(resp: Response, action: RegistryAction): Promise<RegistryError> {
  const detail = responseErrorText(await readBounded(resp, 64 * 1024).then((b) => new TextDecoder().decode(b)).catch(() => ""));
  const what = tx(ACTION_KEY[action]);
  let message: Text;
  if (resp.status === 401) message = tx("task.registry.authFailed");
  else if (resp.status === 404) message = tx("task.registry.notFound");
  else if (resp.status === 429) {
    const retryAfter = resp.headers.get("Retry-After");
    message = retryAfter && /^\d+$/.test(retryAfter)
      ? tx("task.registry.tooManyRetryIn", { action: what, s: retryAfter })
      : tx("task.registry.tooMany", { action: what });
  } else message = tx("task.registry.failed", { action: what, status: resp.status });
  return new RegistryError(withDetail(message, detail), resp.status);
}

export async function authorizedGet(
  workerUrl: string,
  target: string,
  accept: string,
  creds: Creds | undefined,
  cache: TokenCache,
  signal?: AbortSignal,
): Promise<Response> {
  const headers: Record<string, string> = { Accept: accept };
  if (cache.header) headers.Authorization = cache.header;
  let resp = await proxiedGet(workerUrl, target, headers, signal);
  if (resp.status === 401) {
    const wa = resp.headers.get("WWW-Authenticate");
    if (!wa) throw await registryResponseError(resp, "request");
    await resp.body?.cancel();
    const challenge = parseWWWAuthenticate(wa);
    if (challenge.scheme === "basic") {
      if (!creds) throw textError(tx("task.registry.credsRequired"));
      cache.header = "Basic " + btoa(`${creds.username}:${creds.secret}`);
    } else {
      cache.header = "Bearer " + (await fetchToken(workerUrl, challenge, creds, signal));
    }
    headers.Authorization = cache.header;
    resp = await proxiedGet(workerUrl, target, headers, signal);
  }
  if (!resp.ok) throw await registryResponseError(resp, "request");
  return resp;
}

async function fetchToken(
  workerUrl: string,
  challenge: { realm: string; service?: string; scope?: string },
  creds: Creds | undefined,
  signal?: AbortSignal,
): Promise<string> {
  if (!challenge.realm) throw textError(tx("task.registry.authIncomplete"));
  const url = new URL(challenge.realm);
  if (challenge.service) url.searchParams.set("service", challenge.service);
  if (challenge.scope) url.searchParams.set("scope", challenge.scope);
  const headers: Record<string, string> = {};
  if (creds) headers.Authorization = "Basic " + btoa(`${creds.username}:${creds.secret}`);
  const resp = await proxiedGet(workerUrl, url.toString(), headers, signal);
  if (!resp.ok) throw await registryResponseError(resp, "token");
  const body = JSON.parse(new TextDecoder().decode(await readBounded(resp, MAX_META))) as { token?: string; access_token?: string };
  const token = body.token || body.access_token;
  if (!token) throw textError(tx("task.registry.noToken"));
  return token;
}

// authHeaderFromChallenge turns a 401's WWW-Authenticate header into a fresh
// Authorization header. Used to re-authorize a layer blob fetch whose token has
// expired mid-pull (registry tokens are short-lived; a large image can outlive
// the one obtained during the manifest phase).
export async function authHeaderFromChallenge(workerUrl: string, wwwAuthenticate: string, creds?: Creds, signal?: AbortSignal): Promise<string> {
  const challenge = parseWWWAuthenticate(wwwAuthenticate);
  if (challenge.scheme === "basic") {
    if (!creds) throw textError(tx("task.registry.credsRequired"));
    return "Basic " + btoa(`${creds.username}:${creds.secret}`);
  }
  return "Bearer " + (await fetchToken(workerUrl, challenge, creds, signal));
}

export async function readBounded(resp: Response, limit: number): Promise<Uint8Array> {
  const len = resp.headers.get("Content-Length");
  if (len && Number(len) > limit) {
    await resp.body?.cancel();
    throw textError(tx("task.registry.tooLarge"));
  }
  if (!resp.body) return new Uint8Array();
  const reader = resp.body.getReader();
  let bytes = new Uint8Array(0);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return bytes.subarray(0, size);
      if (size + value.byteLength > limit) throw textError(tx("task.registry.tooLarge"));
      if (size + value.byteLength > bytes.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(4096, size + value.byteLength, bytes.length * 2)));
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

// crypto.subtle only exists in secure contexts (HTTPS / localhost); a panel
// opened over plain HTTP on a LAN IP falls back to this. Manifests are small.
const K = Uint32Array.from(Array.from({ length: 64 }, (_, i) => {
  let n = 2, c = 0;
  for (;; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (prime && c++ === i) break;
  }
  return (Math.cbrt(n) % 1) * 2 ** 32;
}));

export function sha256Fallback(bytes: Uint8Array): Uint8Array {
  const len = bytes.length, total = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor(len / 2 ** 29));
  view.setUint32(total - 4, len * 8);
  const h = Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      w[i] = w[i - 16] + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + w[i - 7] + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10));
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  const out = new Uint8Array(32);
  h.forEach((x, i) => new DataView(out.buffer).setUint32(i * 4, x));
  return out;
}

async function sha256Digest(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  const hash = subtle ? await subtle.digest("SHA-256", bytes as unknown as BufferSource) : sha256Fallback(bytes);
  const hex = Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return "sha256:" + hex;
}

/** Parses os/arch[/variant] with Docker's aliases: x86_64→amd64,
 *  aarch64→arm64 (v8 implied), arm→arm/v7, armhf→arm/v7, armel→arm/v6. */
export function parsePlatform(raw: string): { os: string; architecture: string; variant?: string } {
  const [rawOs, rawArch, rawVariant] = (raw || "linux/amd64").trim().toLowerCase().split("/");
  let architecture = rawArch || "amd64";
  let variant = rawVariant ?? "";
  if (architecture === "x86_64" || architecture === "x86-64") architecture = "amd64";
  else if (architecture === "aarch64" || architecture === "arm64") { architecture = "arm64"; if (variant === "v8" || variant === "8") variant = ""; }
  else if (architecture === "armhf") { architecture = "arm"; variant = "v7"; }
  else if (architecture === "armel") { architecture = "arm"; variant = "v6"; }
  else if (architecture === "arm") variant = /^v?[5-8]$/.test(variant) ? `v${variant.replace("v", "")}` : "v7";
  return { os: rawOs || "linux", architecture, ...(variant ? { variant } : {}) };
}

function isIndex(mediaType: string, doc: { manifests?: unknown }): boolean {
  return /image\.index|manifest\.list/.test(mediaType) || Array.isArray(doc.manifests);
}

interface PlatformDesc {
  digest: string;
  platform?: { os?: string; architecture?: string; variant?: string };
}

/** Docker's order: the exact platform, then — unless the user chose the
 *  platform (`exact`) — older 32-bit ARM variants. */
export function selectPlatform(manifests: PlatformDesc[], want: { os: string; architecture: string; variant?: string }, exact = false): PlatformDesc | undefined {
  const arm = !exact && want.architecture === "arm" && /^v[5-8]$/.test(want.variant ?? "");
  const variants = arm ? Array.from({ length: Number(want.variant![1]) - 4 }, (_, i) => `v${Number(want.variant![1]) - i}`) : [want.variant];
  for (const variant of variants) {
    const pick = manifests.find(
      (m) => m.platform?.os === want.os && m.platform?.architecture === want.architecture && (!variant || m.platform?.variant === variant),
    );
    if (pick) return pick;
  }
  return undefined;
}

export async function resolveImage(ref: string, platform: string, workerUrl: string, creds?: Creds, signal?: AbortSignal, exact = false): Promise<ResolvedImage> {
  if (!workerUrl.trim()) throw textError(tx("task.registry.noWorker"));
  const parsed = parseImageRef(ref);
  const want = parsePlatform(platform);
  if (want.os !== "linux") throw textError(tx("task.registry.linuxOnly"));

  const cache: TokenCache = { header: null };
  const manifestUrl = `https://${parsed.registryHost}/v2/${parsed.repository}/manifests/${parsed.tag}`;
  let resp = await authorizedGet(workerUrl, manifestUrl, MANIFEST_ACCEPT, creds, cache, signal);
  let raw = await readBounded(resp, MAX_META);
  const topDigest = await sha256Digest(raw);
  let doc = JSON.parse(dec.decode(raw)) as {
    mediaType?: string;
    manifests?: PlatformDesc[];
    config?: { digest: string; size: number; mediaType: string };
    layers?: { digest: string; size: number; mediaType: string }[];
  };
  let mediaType = doc.mediaType || (resp.headers.get("Content-Type") || "").split(";")[0].trim();

  let chosen = want;
  if (isIndex(mediaType, doc)) {
    const pick = selectPlatform(doc.manifests || [], want, exact);
    if (!pick) throw textError(tx("task.registry.noPlatform", { platform: [want.os, want.architecture, want.variant].filter(Boolean).join("/") }));
    // The tar's index records what was actually chosen (e.g. arm/v6 on a v7 daemon).
    chosen = { os: want.os, architecture: want.architecture, ...(pick.platform?.variant ? { variant: pick.platform.variant } : {}) };
    const byDigest = `https://${parsed.registryHost}/v2/${parsed.repository}/manifests/${pick.digest}`;
    resp = await authorizedGet(workerUrl, byDigest, MANIFEST_ACCEPT, creds, cache, signal);
    raw = await readBounded(resp, MAX_META);
    doc = JSON.parse(dec.decode(raw));
    mediaType = doc.mediaType || (resp.headers.get("Content-Type") || "").split(";")[0].trim();
  }

  if (!doc.config || !Array.isArray(doc.layers)) throw textError(tx("task.registry.unsupportedManifest"));
  if (doc.config.size > MAX_META) throw textError(tx("task.registry.configTooLarge"));
  for (const layer of doc.layers) {
    if (isForeignLayer(layer.mediaType)) throw textError(tx("task.registry.foreignLayer", { type: layer.mediaType }));
    if (layer.size < 0) throw textError(tx("task.registry.badLayerSize"));
  }

  // Compute the manifest digest from the exact bytes we received rather than
  // trusting Docker-Content-Digest: dockerTar names the manifest blob and the
  // index.json entry by this digest, so a header that disagrees with the bytes
  // would make `docker load`'s OCI path fail digest verification.
  const manifestDigest = await sha256Digest(raw);

  const configResp = await authorizedGet(workerUrl, blobUrl(parsed.registryHost, parsed.repository, doc.config.digest), "*/*", creds, cache, signal);
  const configBytes = await readBounded(configResp, MAX_META);
  const cfg = JSON.parse(dec.decode(configBytes)) as { os?: string; architecture?: string; variant?: string };
  if ((cfg.os || "") !== want.os) throw textError(tx("task.registry.osMismatch"));
  if ((cfg.architecture || "") !== want.architecture) throw textError(tx("task.registry.archMismatch"));

  return {
    repoTag: parsed.displayRef,
    digest: topDigest,
    registryHost: parsed.registryHost,
    repository: parsed.repository,
    config: { hex: hexOf(doc.config.digest), size: doc.config.size, bytes: configBytes },
    layers: doc.layers.map((l) => ({ hex: hexOf(l.digest), digest: l.digest, size: l.size, mediaType: l.mediaType })),
    manifest: { mediaType: mediaType || "application/vnd.oci.image.manifest.v1+json", digest: manifestDigest, size: raw.byteLength, bytes: raw },
    platform: chosen,
    authHeader: cache.header,
  };
}
