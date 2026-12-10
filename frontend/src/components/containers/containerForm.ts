import { shellQuote } from "../../api/shell";
import { t } from "../../i18n";

export interface CreateForm {
  name: string;
  image: string;
  cmd: string;
  entrypoint?: string[];
  env: string;
  restart_policy: string;
  network_mode: string;
  ports: string;
  binds: string;
  hostname: string;
  working_dir: string;
  user: string;
  dns: string;
  devices: string;
  tmpfs: string;
  cap_add: string;
  cap_drop: string;
  privileged: boolean;
  readonly_rootfs: boolean;
  publish_all: boolean;
  interactive: boolean;
  tty: boolean;
  auto_remove: boolean;
  init: boolean;
  no_healthcheck: boolean;
  memory: string;
  memory_swap: string;
  cpu_quota: string;
  cpu_period: string;
  cpu_shares: string;
  sysctls: string;
  labels: string;
  log_driver: string;
  log_opts: string;
  pull_policy: string;
}

export function emptyForm(): CreateForm {
  return {
    name: "", image: "", cmd: "", env: "", restart_policy: "unless-stopped", network_mode: "",
    ports: "", binds: "", hostname: "", working_dir: "", user: "", dns: "",
    devices: "", tmpfs: "", cap_add: "", cap_drop: "",
    privileged: false, readonly_rootfs: false, publish_all: false,
    interactive: false, tty: false, auto_remove: false, init: false, no_healthcheck: false,
    memory: "", memory_swap: "", cpu_quota: "", cpu_period: "", cpu_shares: "",
    sysctls: "", labels: "", log_driver: "", log_opts: "", pull_policy: "",
  };
}

const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
const csv = (s: string) => s.split(",").map((l) => l.trim()).filter(Boolean);
function kvObject(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of lines(s)) {
    const i = l.indexOf("=");
    if (i > 0) out[l.slice(0, i)] = l.slice(i + 1);
  }
  return out;
}

export function formToPayload(f: CreateForm): Record<string, unknown> {
  const p: Record<string, unknown> = { name: f.name, image: f.image };
  if (f.cmd.trim()) p.cmd = csv(f.cmd);
  if (f.entrypoint !== undefined) p.entrypoint = f.entrypoint;
  if (f.env.trim()) p.env = lines(f.env);
  if (f.restart_policy) p.restart_policy = f.restart_policy;
  if (f.network_mode) p.network_mode = f.network_mode;
  if (f.ports.trim()) p.ports = lines(f.ports);
  if (f.binds.trim()) p.binds = lines(f.binds);
  if (f.hostname.trim()) p.hostname = f.hostname;
  if (f.working_dir.trim()) p.working_dir = f.working_dir;
  if (f.user.trim()) p.user = f.user;
  if (f.dns.trim()) p.dns = lines(f.dns);
  if (f.devices.trim()) p.devices = lines(f.devices);
  if (f.tmpfs.trim()) p.tmpfs = lines(f.tmpfs);
  if (f.cap_add.trim()) p.cap_add = csv(f.cap_add);
  if (f.cap_drop.trim()) p.cap_drop = csv(f.cap_drop);
  if (f.privileged) p.privileged = true;
  if (f.readonly_rootfs) p.readonly_rootfs = true;
  if (f.publish_all) p.publish_all = true;
  if (f.interactive) p.interactive = true;
  if (f.tty) p.tty = true;
  if (f.auto_remove) p.auto_remove = true;
  if (f.init) p.init = true;
  if (f.no_healthcheck) p.no_healthcheck = true;
  if (f.memory.trim()) p.memory = Number(f.memory) * 1024 * 1024;
  if (f.memory_swap.trim()) {
    const v = Number(f.memory_swap);
    p.memory_swap = v === -1 ? -1 : v * 1024 * 1024;
  }
  if (f.cpu_quota.trim()) p.cpu_quota = Number(f.cpu_quota);
  if (f.cpu_period.trim()) p.cpu_period = Number(f.cpu_period);
  if (f.cpu_shares.trim()) p.cpu_shares = Number(f.cpu_shares);
  if (f.sysctls.trim()) p.sysctls = kvObject(f.sysctls);
  if (f.labels.trim()) p.labels = kvObject(f.labels);
  if (f.log_driver.trim()) {
    p.log_driver = f.log_driver;
    if (f.log_opts.trim()) p.log_opts = kvObject(f.log_opts);
  }
  if (f.pull_policy) p.pull_policy = f.pull_policy;
  return p;
}

// Generate a docker run command from form fields
export function formToRunCmd(f: CreateForm): string {
  const parts: string[] = ["docker run -d"];
  if (f.entrypoint !== undefined) parts.push(`--entrypoint ${shellQuote(f.entrypoint[0] ?? "")}`);
  if (f.pull_policy) parts.push(`--pull ${f.pull_policy}`);
  if (f.name) parts.push(`--name ${f.name}`);
  if (f.hostname) parts.push(`-h ${f.hostname}`);
  if (f.user) parts.push(`-u ${f.user}`);
  if (f.restart_policy) parts.push(`--restart ${f.restart_policy}`);
  if (f.network_mode) parts.push(`--network ${f.network_mode}`);
  if (f.working_dir) parts.push(`-w ${f.working_dir}`);
  if (f.interactive) parts.push("-i");
  if (f.tty) parts.push("-t");
  if (f.privileged) parts.push("--privileged");
  if (f.readonly_rootfs) parts.push("--read-only");
  if (f.publish_all) parts.push("-P");
  if (f.auto_remove) parts.push("--rm");
  if (f.init) parts.push("--init");
  if (f.no_healthcheck) parts.push("--no-healthcheck");
  for (const p of lines(f.ports)) parts.push(`-p ${p}`);
  for (const e of lines(f.env)) parts.push(`-e ${shellQuote(e)}`);
  for (const b of lines(f.binds)) parts.push(`-v ${shellQuote(b)}`);
  for (const d of lines(f.dns)) parts.push(`--dns ${d}`);
  for (const d of lines(f.devices)) parts.push(`--device ${d}`);
  for (const m of lines(f.tmpfs)) parts.push(`--tmpfs ${m}`);
  for (const [k, v] of Object.entries(kvObject(f.sysctls))) parts.push(`--sysctl ${shellQuote(`${k}=${v}`)}`);
  for (const [k, v] of Object.entries(kvObject(f.labels))) parts.push(`--label ${shellQuote(`${k}=${v}`)}`);
  for (const c of csv(f.cap_add)) parts.push(`--cap-add ${c}`);
  for (const c of csv(f.cap_drop)) parts.push(`--cap-drop ${c}`);
  if (f.memory) parts.push(`-m ${f.memory}m`);
  if (f.memory_swap) parts.push(`--memory-swap ${Number(f.memory_swap) === -1 ? "-1" : f.memory_swap + "m"}`);
  if (f.cpu_quota) parts.push(`--cpu-quota ${f.cpu_quota}`);
  if (f.cpu_period) parts.push(`--cpu-period ${f.cpu_period}`);
  if (f.cpu_shares) parts.push(`--cpu-shares ${f.cpu_shares}`);
  if (f.log_driver) {
    parts.push(`--log-driver ${f.log_driver}`);
    for (const [k, v] of Object.entries(kvObject(f.log_opts))) parts.push(`--log-opt ${shellQuote(`${k}=${v}`)}`);
  }
  if (f.image) parts.push(f.image);
  if (f.cmd.trim()) for (const c of csv(f.cmd)) parts.push(shellQuote(c));
  return parts.join(" \\\n  ");
}

// Shell-aware tokenizer — strips quotes and handles spaces inside them.
// `unclosed` reports a quote left open (the rest of the line would otherwise
// silently become one token).
function shellTokenize(s: string): { tokens: string[]; unclosed: boolean } {
  const tokens: string[] = [];
  let tok = "", inDQ = false, inSQ = false, started = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inDQ) {
      if (c === '"') inDQ = false;
      else if (c === "\\") tok += s[++i] ?? "";
      else tok += c;
    } else if (inSQ) {
      if (c === "'") inSQ = false;
      else tok += c;
    } else if (c === '"') { inDQ = true; started = true; }
    else if (c === "'") { inSQ = true; started = true; }
    else if (c === "\\" && i + 1 < s.length) { tok += s[++i]; started = true; }
    else if (/\s/.test(c)) { if (started) { tokens.push(tok); tok = ""; started = false; } }
    else { tok += c; started = true; }
  }
  if (started) tokens.push(tok);
  return { tokens, unclosed: inDQ || inSQ };
}

type Acc = Partial<CreateForm> & { _lists: Record<string, string[]> };
const push = (r: Acc, key: string, v: string) => { (r._lists[key] ??= []).push(v); };

// Docker memory value (bytes by default, b/k/m/g/t suffix) → form MB.
function memoryMB(v: string, allowUnlimited: boolean): string | null {
  if (allowUnlimited && v === "-1") return "-1";
  const m = v.match(/^(\d+)([bkmgt]?)$/i);
  if (!m) return null;
  const exp = ({ "": 0, b: 0, k: 1, m: 2, g: 3, t: 4 } as Record<string, number>)[m[2].toLowerCase()];
  return String(Number(m[1]) * 1024 ** (exp - 2));
}
const intValue = (v: string) => (/^\d+$/.test(v) ? v : null);

// Value flags the create form carries. Each returns an error for a bad value.
const VALUE_FLAGS: Record<string, (r: Acc, v: string) => string | void> = {
  "--name": (r, v) => { r.name = v; },
  "--network": (r, v) => { r.network_mode = v; },
  "--restart": (r, v) => { r.restart_policy = v; },
  "--hostname": (r, v) => { r.hostname = v; },
  "--user": (r, v) => { r.user = v; },
  "--workdir": (r, v) => { r.working_dir = v; },
  "--pull": (r, v) => {
    if (!["always", "missing", "never"].includes(v)) return t("container.form.pullValue", { value: v });
    r.pull_policy = v;
  },
  "--log-driver": (r, v) => { r.log_driver = v; },
  "--publish": (r, v) => push(r, "ports", v),
  "--env": (r, v) => push(r, "env", v),
  "--volume": (r, v) => push(r, "binds", v),
  "--dns": (r, v) => push(r, "dns", v),
  "--device": (r, v) => push(r, "devices", v),
  "--tmpfs": (r, v) => push(r, "tmpfs", v),
  "--sysctl": (r, v) => (v.indexOf("=") > 0 ? push(r, "sysctls", v) : t("container.form.needKv", { flag: "--sysctl", value: v })),
  "--label": (r, v) => (v.indexOf("=") > 0 ? push(r, "labels", v) : t("container.form.needKv", { flag: "--label", value: v })),
  "--log-opt": (r, v) => (v.indexOf("=") > 0 ? push(r, "log_opts", v) : t("container.form.needKv", { flag: "--log-opt", value: v })),
  "--cap-add": (r, v) => push(r, "cap_add", v),
  "--cap-drop": (r, v) => push(r, "cap_drop", v),
  "--memory": (r, v) => { const mb = memoryMB(v, false); if (mb === null) return t("container.form.invalid", { flag: "--memory", value: v }); r.memory = mb; },
  "--memory-swap": (r, v) => { const mb = memoryMB(v, true); if (mb === null) return t("container.form.invalid", { flag: "--memory-swap", value: v }); r.memory_swap = mb; },
  "--cpu-shares": (r, v) => { if (intValue(v) === null) return t("container.form.needInt", { flag: "--cpu-shares", value: v }); r.cpu_shares = v; },
  "--cpu-quota": (r, v) => { if (intValue(v) === null) return t("container.form.needInt", { flag: "--cpu-quota", value: v }); r.cpu_quota = v; },
  "--cpu-period": (r, v) => { if (intValue(v) === null) return t("container.form.needInt", { flag: "--cpu-period", value: v }); r.cpu_period = v; },
  "--entrypoint": (r, v) => { r.entrypoint = v === "" ? [] : [v]; },
};
const VALUE_ALIASES: Record<string, string> = {
  "--net": "--network", "-h": "--hostname", "-u": "--user", "-w": "--workdir", "-p": "--publish",
  "-e": "--env", "-v": "--volume", "-l": "--label", "-m": "--memory", "-c": "--cpu-shares",
};
const BOOL_FLAGS: Record<string, keyof CreateForm | null> = {
  "--detach": null, "--interactive": "interactive", "--tty": "tty", "--rm": "auto_remove", "--init": "init",
  "--privileged": "privileged", "--read-only": "readonly_rootfs", "--publish-all": "publish_all",
  "--no-healthcheck": "no_healthcheck",
};
const BOOL_SHORT: Record<string, string> = { d: "--detach", i: "--interactive", t: "--tty", P: "--publish-all" };
// Real `docker run` flags the create form has no field for. Creating from a
// command that uses them would silently drop them, so the strict check
// refuses and points at 注册 Compose, which keeps them.
const UNSUPPORTED_VALUE_FLAGS = new Set([
  "--domainname", "--network-alias", "--net-alias", "--ip", "--ip6", "--mac-address", "--add-host", "--link",
  "--link-local-ip", "--dns-option", "--dns-search", "--expose", "--env-file", "--label-file",
  "--volume-driver", "--volumes-from", "--mount", "--group-add", "--runtime", "--stop-signal", "--stop-timeout",
  "--cpus", "--cpu-rt-period", "--cpu-rt-runtime", "--cpu-count", "--cpu-percent", "--cpuset-cpus", "--cpuset-mems",
  "--memory-reservation", "--memory-swappiness", "--kernel-memory", "--shm-size", "--blkio-weight",
  "--blkio-weight-device", "--device-read-bps", "--device-read-iops", "--device-write-bps", "--device-write-iops",
  "--io-maxbandwidth", "--io-maxiops", "--security-opt", "--ulimit", "--ipc", "--pid", "--userns", "--uts",
  "--isolation", "--cgroup-parent", "--cgroupns", "--health-cmd", "--health-interval", "--health-retries",
  "--health-start-period", "--health-timeout", "--health-start-interval", "--attach", "-a", "--cidfile",
  "--oom-score-adj", "--pids-limit", "--platform", "--gpus", "--storage-opt", "--device-cgroup-rule",
  "--annotation", "--log-opt-file", "--detach-keys", "--restart-condition",
]);
const UNSUPPORTED_BOOL_FLAGS = new Set(["--oom-kill-disable", "--sig-proxy", "--disable-content-trust", "--quiet", "-q", "--use-api-socket"]);

export interface RunParse {
  form: Partial<CreateForm>;
  /** Anything that would make the created container differ from the command. */
  errors: string[];
}

// Parse a docker run command into form fields. Token-based, so quoting works
// the way a shell reads it. Every flag is accounted for: a typo, a missing
// value or a flag the form can't carry becomes an error instead of being
// dropped (or, worse, an unknown flag's value being taken as the image).
export function parseRun(run: string): RunParse {
  const errors: string[] = [];
  const r: Acc = { _lists: {} };
  const joined = run.trim().replace(/\\\r?\n\s*/g, " ");
  const { tokens, unclosed } = shellTokenize(joined);
  if (unclosed) errors.push(t("container.form.unclosedQuote"));
  let i = 0;
  if (tokens[0] === "docker" && tokens[1] === "run") i = 2;
  else if (tokens[0] === "docker" && tokens[1] === "container" && tokens[2] === "run") i = 3;
  else errors.push(t("container.form.notDockerRun"));

  const unknown: string[] = [], unsupported: string[] = [];
  const apply = (flag: string, value: string | undefined) => {
    const handler = VALUE_FLAGS[flag];
    if (value === undefined) { errors.push(t("container.form.missingValue", { flag })); return; }
    const err = handler(r, value);
    if (err) errors.push(err);
  };
  for (; i < tokens.length; i++) {
    const w = tokens[i];
    if (!w.startsWith("-") || w === "-") break; // the image
    if (w === "--") { i++; break; }
    const eq = w.indexOf("=");
    const long = w.startsWith("--");
    // --flag=value / -f=value / --flag value
    let flag = long || eq > 0 ? (eq > 0 ? w.slice(0, eq) : w) : w;
    const inline = eq > 0 ? w.slice(eq + 1) : undefined;
    if (!long && eq < 0 && w.length > 2) {
      // Short cluster: -dit, or a value flag with its value attached (-p8080:80).
      const first = "-" + w[1];
      if (VALUE_ALIASES[first]) { apply(VALUE_ALIASES[first], w.slice(2)); continue; }
      const letters = [...w.slice(1)];
      if (letters.every((c) => BOOL_SHORT[c])) {
        for (const c of letters) { const key = BOOL_FLAGS[BOOL_SHORT[c]]; if (key) (r as Record<string, unknown>)[key] = true; }
      } else unknown.push(w);
      continue;
    }
    flag = VALUE_ALIASES[flag] ?? (BOOL_SHORT[flag.slice(1)] && !long ? BOOL_SHORT[flag.slice(1)] : flag);
    if (VALUE_FLAGS[flag]) {
      apply(flag, inline ?? tokens[++i]);
    } else if (flag in BOOL_FLAGS) {
      if (inline !== undefined && inline !== "true") { if (inline !== "false") errors.push(t("container.form.boolValue", { flag })); continue; }
      const key = BOOL_FLAGS[flag];
      if (key) (r as Record<string, unknown>)[key] = true;
    } else if (UNSUPPORTED_VALUE_FLAGS.has(flag)) {
      unsupported.push(flag);
      if (inline === undefined) i++;
    } else if (UNSUPPORTED_BOOL_FLAGS.has(flag)) {
      unsupported.push(flag);
    } else {
      unknown.push(flag);
    }
  }
  if (unknown.length) errors.push(t("container.form.unknownFlags", { flags: unknown.join(" ") }));
  if (unsupported.length) errors.push(t("container.form.unsupportedFlags", { flags: [...new Set(unsupported)].join(" ") }));

  const image = tokens[i];
  if (image === undefined || image === "") errors.push(t("container.form.missingImage"));
  else {
    r.image = image;
    const args = tokens.slice(i + 1);
    // The form carries the command as a comma-separated list.
    if (args.some((a) => a.includes(","))) errors.push(t("container.form.commaInArgs"));
    if (args.length) r.cmd = args.join(",");
  }

  const { _lists: lists, ...form } = r;
  for (const key of ["ports", "env", "binds", "dns", "devices", "tmpfs", "sysctls", "labels", "log_opts"] as const) {
    if (lists[key]) form[key] = lists[key].join("\n");
  }
  if (lists.cap_add) form.cap_add = lists.cap_add.join(",");
  if (lists.cap_drop) form.cap_drop = lists.cap_drop.join(",");
  return { form, errors };
}

// Lenient fill for the 表单 tab / templates: whatever could be read.
export function parseRunIntoForm(run: string): Partial<CreateForm> {
  return parseRun(run).form;
}

// Checks a filled form before it is submitted: numbers that would otherwise
// turn into NaN (sent as null = "no limit") and key=value lines that would be
// dropped.
export function validateForm(f: CreateForm): string[] {
  const errors: string[] = [];
  if (!f.image.trim()) errors.push(t("container.form.imageRequired"));
  const num = (label: string, v: string, allowUnlimited = false) => {
    const s = v.trim();
    if (s && !/^\d+$/.test(s) && !(allowUnlimited && s === "-1")) errors.push(t("container.form.notNonNegInt", { label, value: s }));
  };
  num(t("container.form.label.memory"), f.memory);
  num(t("container.form.label.memorySwap"), f.memory_swap, true);
  num(t("container.form.label.cpuShares"), f.cpu_shares);
  num("CPU Quota", f.cpu_quota);
  num("CPU Period", f.cpu_period);
  const kv = (label: string, v: string) => {
    const bad = lines(v).filter((l) => l.indexOf("=") <= 0);
    if (bad.length) errors.push(t("container.form.needKv", { flag: label, value: bad.join(", ") }));
  };
  kv("Sysctls", f.sysctls);
  kv(t("container.form.label.labels"), f.labels);
  if (f.log_driver.trim()) kv(t("container.form.label.logOpts"), f.log_opts);
  return errors;
}
