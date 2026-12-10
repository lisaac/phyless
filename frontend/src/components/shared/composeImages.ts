import { fullImageRef, imageRegistryHost } from "../../api/registryPull";
import { containerImageRef, isLocalSource } from "../../api/inspect";
import type { ComposePullPlan } from "../../stores/browserPull";
import type { ContainerSummary, ImageSource } from "../../types";
import { t } from "../../i18n";

// Which images a Compose operation pulls, per service, from the same source the
// operation itself uses: the loaded project (pull-plan) for Up/Pull/Update, the
// running containers for auto-upgrade. Pure, so the list, the registry chips
// and the account filter all come from one answer.

/** image: pulled by tag; digest: pinned by digest (still pulled);
 *  build: built from a Dockerfile, its FROM bases pulled when the verb builds;
 *  local: a local or locally built image no registry pull can refresh (see
 *  source for which). */
export type ComposeImageKind = "image" | "digest" | "build" | "local";

export interface ComposeImageEntry {
  service: string;
  ref: string;
  kind: ComposeImageKind;
  /** Backend provenance of a running container's image (kind local). */
  source?: ImageSource;
  /** FROM images of a build service, only when this operation builds. */
  bases?: string[];
}

export interface ComposeImageRow {
  ref: string;
  kind: ComposeImageKind;
  source?: ImageSource;
  services: string[];
  bases: string[];
}

/** host "" holds build services and local images: nothing pulled for them. */
export interface ComposeImageGroup { host: string; rows: ComposeImageRow[]; services: number }

const LABEL_PROJECT = "com.docker.compose.project";
const LABEL_SERVICE = "com.docker.compose.service";

export type ComposePlanVerb = "up" | "pull" | "build" | "update";

/** Whether a Compose verb may run a build (and so pull the Dockerfile bases).
 *  Up builds a build service whose image is missing (and the server proxy path
 *  pre-pulls its bases), so its bases count too. */
export function verbBuilds(verb: ComposePlanVerb, canBuild?: boolean): boolean {
  return verb === "build" || verb === "up" || ((verb === "pull" || verb === "update") && canBuild === true);
}

function isPlan(v: unknown): v is ComposePullPlan {
  return !!v && typeof v === "object" && Array.isArray((v as ComposePullPlan).images) && Array.isArray((v as ComposePullPlan).rejected);
}

/** Entries of an Up/Pull/Build/Update from GET /api/compose/pull-plan; null
 *  when the answer isn't a plan. Build only builds, so it lists no image
 *  services; bases are listed (and counted) only for verbs that build. */
export function entriesFromPlan(plan: unknown, verb: ComposePlanVerb, canBuild?: boolean): ComposeImageEntry[] | null {
  if (!isPlan(plan)) return null;
  const builds = verbBuilds(verb, canBuild);
  const pulls = verb !== "build";
  const out: ComposeImageEntry[] = [];
  if (pulls) for (const i of plan.images) out.push({ service: i.service, ref: i.ref, kind: "image" });
  for (const r of plan.rejected) {
    if (r.reason === "build") {
      const bases = builds ? (plan.build_bases ?? []).filter((b) => b.service === r.service).map((b) => b.ref) : [];
      out.push({ service: r.service, ref: r.ref ?? "", kind: "build", bases });
    } else if (r.reason === "digest" && pulls) {
      out.push({ service: r.service, ref: r.ref, kind: "digest" });
    }
  }
  return out;
}

const bareName = (ref: string) => {
  const full = fullImageRef(ref).split("@")[0];
  const noTag = full.lastIndexOf(":") > full.lastIndexOf("/") ? full.slice(0, full.lastIndexOf(":")) : full;
  return noTag.replace(/^docker\.io\/library\//, "");
};

/** Compose's default name for a build service's image (`<project>-<service>`,
 *  `<project>_<service>` before v2). Only a fallback for a backend that does
 *  not report ImageSource: an explicit `image:` next to `build:` cannot be
 *  told apart from a pulled image here. */
export function isLocalBuildRef(ref: string, project: string, service: string): boolean {
  if (!ref || !project || !service) return !ref;
  const name = bareName(ref).toLowerCase();
  const p = project.toLowerCase(), s = service.toLowerCase();
  return name === `${p}-${s}` || name === `${p}_${s}`;
}

/** Entries of a Compose auto-upgrade: the project's running containers, which
 *  is exactly what the backend checks and pulls. The backend's ImageSource
 *  says which are local; the name heuristic only fills in when it is absent. */
export function entriesFromContainers(containers: readonly ContainerSummary[]): ComposeImageEntry[] {
  return containers.filter((c) => c.State === "running").map((c) => {
    const service = c.Labels?.[LABEL_SERVICE] || (c.Names?.[0] ?? "").replace(/^\//, "");
    const ref = containerImageRef(c);
    const source: ImageSource | undefined = c.ImageSource
      ?? (isLocalBuildRef(ref, c.Labels?.[LABEL_PROJECT] ?? "", service) ? "build" : undefined);
    if (isLocalSource(source)) return { service, ref, kind: "local", source };
    return { service, ref, kind: ref.includes("@") ? "digest" : "image", ...(source ? { source } : {}) };
  });
}

/** Refs the operation pulls: tagged and digest images plus build bases. */
export function pulledRefs(entries: readonly ComposeImageEntry[]): { service: string; ref: string }[] {
  return entries.flatMap((e) =>
    e.kind === "image" || e.kind === "digest" ? (e.ref ? [{ service: e.service, ref: e.ref }] : [])
      : e.kind === "build" ? (e.bases ?? []).map((ref) => ({ service: e.service, ref }))
        : []);
}

/** Registries the operation pulls from (the account filter), and which
 *  services use each one. */
export function composeImageFocus(entries: readonly ComposeImageEntry[]): { focus: string[]; usage: Record<string, string[]>; refs: string[] } {
  const usage: Record<string, string[]> = {};
  const refs = new Set<string>();
  for (const { service, ref } of pulledRefs(entries)) {
    const host = imageRegistryHost(ref);
    if (!host) continue;
    refs.add(ref);
    const list = (usage[host] ??= []);
    if (!list.includes(service)) list.push(service);
  }
  for (const list of Object.values(usage)) list.sort();
  return { focus: Object.keys(usage).sort(), usage, refs: [...refs] };
}

/** Rows grouped by registry; one row per distinct ref, listing every service
 *  that uses it. Build services stay one row each. Biggest registry first,
 *  build/local last. */
export function groupComposeImages(entries: readonly ComposeImageEntry[]): ComposeImageGroup[] {
  const groups = new Map<string, Map<string, ComposeImageRow>>();
  for (const e of entries) {
    const host = e.kind === "build" || e.kind === "local" ? "" : imageRegistryHost(e.ref);
    const key = e.kind === "build" ? `build\0${e.service}` : `${e.kind}\0${fullImageRef(e.ref)}`;
    let rows = groups.get(host);
    if (!rows) groups.set(host, (rows = new Map()));
    const row = rows.get(key);
    if (row) {
      if (!row.services.includes(e.service)) row.services.push(e.service);
      for (const b of e.bases ?? []) if (!row.bases.includes(b)) row.bases.push(b);
    } else {
      rows.set(key, { ref: e.ref, kind: e.kind, ...(e.source ? { source: e.source } : {}), services: [e.service], bases: [...(e.bases ?? [])] });
    }
  }
  const out = [...groups].map(([host, rows]): ComposeImageGroup => {
    const list = [...rows.values()];
    for (const r of list) r.services.sort();
    list.sort((a, b) => a.services[0].localeCompare(b.services[0]));
    return { host, rows: list, services: new Set(list.flatMap((r) => r.services)).size };
  });
  return out.sort((a, b) => (a.host === "" ? 1 : 0) - (b.host === "" ? 1 : 0) || b.services - a.services || a.host.localeCompare(b.host));
}

/** Short inline list of names (services, registries) in the current locale. */
export const joinNames = (names: readonly string[]): string => names.join(t("shared.list.sep"));

/** 「sonarr、radarr 等 5 个服务」 */
export function serviceUsageText(services: readonly string[]): string {
  if (services.length <= 3) return joinNames(services);
  return t("shared.composeImages.usageMore", { names: joinNames(services.slice(0, 2)), n: services.length, more: services.length - 2 });
}

/** 「共 N 个服务 · M 个 registry」 */
export function composeImageSummary(entries: readonly ComposeImageEntry[]): string {
  const services = new Set(entries.map((e) => e.service)).size;
  const registries = composeImageFocus(entries).focus.length;
  return t("shared.composeImages.summary", { services, registries });
}
