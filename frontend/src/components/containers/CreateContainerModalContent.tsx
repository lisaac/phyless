import { Component, createSignal, createResource, createEffect, createMemo, Show, For, onMount, onCleanup } from "solid-js";
import { ToggleTag } from "../shared/ActionButton";
import { Modal } from "../shared/Modal";
import { PullOptions, createPullOptions, pullModeLabel, isBrowserDownload, browserPullSpec, browserWorkerReady } from "../shared/PullOptions";
import { Button, Chip, fieldCls } from "../shared/Button";
import { RunComposeEditor } from "../shared/RunComposeEditor";
import { Tabs } from "../shared/Tabs";
import { get, imageInspectUrl } from "../../api/client";
import { enqueue, queued } from "../../stores/taskQueue";
import { copyToClipboard } from "../../api/clipboard";
import { countComposeServices, cliToCompose } from "../../api/convert";
import { toast } from "../shared/Toast";
import { emptyForm, formToPayload, formToRunCmd, parseRun, parseRunIntoForm, validateForm, type CreateForm } from "./containerForm";
import { inspectToRunCmd, displayImage } from "../../api/inspect";
import { RegisterComposeModal } from "../compose/RegisterComposeModal";
import type { ImageSummary, NetworkSummary, ContainerSummary, Template } from "../../types";
import { settled } from "../../stores/resource";
import { errorText, t, T, tx, type Text } from "../../i18n";

type Tab = "form" | "cmd";

const restartOpts = () => [
  { value: "", label: t("container.create.restartNo") },
  { value: "always", label: "always" },
  { value: "unless-stopped", label: "unless-stopped" },
  { value: "on-failure", label: "on-failure" },
];

const pullOpts = () => [
  { value: "", label: t("container.create.pullDefault") },
  { value: "always", label: "always" },
  { value: "missing", label: "missing" },
  { value: "never", label: "never" },
];

const LOG_DRIVERS = ["", "json-file", "local", "syslog", "journald", "gelf", "fluentd", "awslogs", "splunk", "none"];

const CAP_LIST = [
  "NET_ADMIN", "NET_RAW", "NET_BIND_SERVICE",
  "SYS_ADMIN", "SYS_PTRACE", "SYS_TIME", "SYS_CHROOT",
  "DAC_OVERRIDE", "DAC_READ_SEARCH",
  "CHOWN", "FOWNER", "SETUID", "SETGID", "SETFCAP",
  "KILL", "IPC_LOCK", "MKNOD", "AUDIT_WRITE",
];

// Auto-resize textarea to fit its content
function autoH(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

export const CreateContainerModal: Component<{
  open: boolean;
  onClose: () => void;
  // When set, jumps to CMD tab with this run command pre-loaded and hides the source selection row.
  initialRun?: string;
}> = (props) => {
  const DEFAULT_RUN = "docker run -d --name my-container nginx:latest";
  const [tab, setTab] = createSignal<Tab>(props.initialRun ? "cmd" : "form");
  const [form, setForm] = createSignal<CreateForm>(emptyForm());
  const [runCmd, setRunCmd] = createSignal(props.initialRun ?? DEFAULT_RUN);
  const [liveRun, setLiveRun] = createSignal(runCmd());
  const [liveCompose, setLiveCompose] = createSignal("");
  // Conversion error in the cmd tab: liveCompose then still holds the last
  // good conversion, which must not be registered in place of what was typed.
  // Text, so a conversion error follows a locale switch.
  const [liveError, setLiveErrorRaw] = createSignal<string | Text>("");
  const setLiveError = (v: string | Text) => setLiveErrorRaw(() => v);
  const [showRegister, setShowRegister] = createSignal(false);
  // Detected live from the compose.yaml content, not from how the modal was
  // opened — pasting a multi-service compose.yaml into the box (or loading
  // a batch of containers' run commands) hides the 表单 tab and swaps the
  // primary action to "注册 Compose", same as it would for a single service.
  const serviceCount = () => countComposeServices(liveCompose());
  const isMulti = () => serviceCount() > 1;
  const [savingTpl, setSavingTpl] = createSignal(false);
  const [tplName, setTplName] = createSignal("");
  const pull = createPullOptions();

  const [allImages] = createResource(
    () => props.open,
    (open) => open ? get<ImageSummary[]>("/api/images") : Promise.resolve([]),
  );

  // Keep select boxes on the user's choice (not auto-reset)
  const [selectedTplId, setSelectedTplId] = createSignal("");
  const [selectedContainerId, setSelectedContainerId] = createSignal("");

  // Sync state whenever the modal opens (or initialRun changes while already
  // open — e.g. clicking Run/Compose on a different container). The modal
  // stays mounted across opens now (so PullStatusWidget survives past
  // onClose), so this can no longer rely on remount-time signal init.
  createEffect(() => {
    if (!props.open) return;
    pull.reset();
    if (props.initialRun) {
      setRunCmd(props.initialRun);
      setLiveRun(props.initialRun);
      // Compute liveCompose here too, synchronously, rather than waiting for
      // RunComposeEditor to mount and report it back through the actions
      // render-prop a tick later — isMulti()/the tab list read liveCompose
      // on the very first render, and without this the 表单 tab briefly (or
      // persistently, if the effect below lost the race) showed even for a
      // batch of multiple containers.
      try { setLiveCompose(cliToCompose(props.initialRun)); setLiveError(""); } catch (e) { setLiveCompose(""); setLiveError(() => errorText(e)); }
      setTab("cmd");
      return;
    }
    setForm(emptyForm());
    setRunCmd(DEFAULT_RUN);
    setLiveRun(DEFAULT_RUN);
    setLiveCompose("");
    setLiveError("");
    setTab("form");
    setSelectedTplId("");
    setSelectedContainerId("");
    setSavingTpl(false);
    setTplName("");
  });

  // The 表单 tab only makes sense for a single service — if the compose
  // content turns out to describe more than one (however that happened:
  // pasted in, converted from a batch of containers' run commands, or just
  // edited into that shape), force back to the cmd tab.
  createEffect(() => {
    if (isMulti() && tab() === "form") setTab("cmd");
  });

  // Cap dropdowns (Add + Drop share same close listener)
  const [capAddOpen, setCapAddOpen] = createSignal(false);
  const [capDropOpen, setCapDropOpen] = createSignal(false);
  let capAddRef!: HTMLDivElement;
  let capDropRef!: HTMLDivElement;
  onMount(() => {
    const close = (e: MouseEvent) => {
      if (!capAddRef?.contains(e.target as Node)) setCapAddOpen(false);
      if (!capDropRef?.contains(e.target as Node)) setCapDropOpen(false);
    };
    document.addEventListener("mousedown", close);
    onCleanup(() => document.removeEventListener("mousedown", close));
  });

  const set = <K extends keyof CreateForm>(k: K, v: CreateForm[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  const [networks] = createResource(
    () => props.open,
    (open) => open ? get<NetworkSummary[]>("/api/networks") : Promise.resolve([]),
  );
  const [containers] = createResource(
    () => props.open,
    (open) => open ? get<ContainerSummary[]>("/api/containers") : Promise.resolve([]),
  );
  const [templates, { refetch: refetchTpls }] = createResource(
    () => props.open,
    (open) => open ? get<Template[]>("/api/templates") : Promise.resolve([]),
  );

  const imageOptions = () =>
    (settled(allImages) ?? []).flatMap((img) => img.RepoTags ?? []).filter(Boolean);
  const networkOptions = () => [
    { value: "", label: t("container.create.networkDefault") },
    { value: "host", label: "host" },
    { value: "none", label: "none" },
    ...(settled(networks) ?? []).map((n) => ({ value: n.Name, label: n.Name })),
  ];

  const switchTab = (newTab: Tab) => {
    if (newTab === "cmd" && tab() === "form") {
      setRunCmd(formToRunCmd(form()));
    } else if (newTab === "form" && tab() === "cmd") {
      const run = liveRun() || runCmd();
      const partial = parseRunIntoForm(run);
      if (Object.keys(partial).length > 0) setForm((f) => ({ ...f, ...partial }));
    }
    setTab(newTab);
  };

  // Creation streams progress through the global task queue, so close this
  // form immediately and hand off to the task panel.
  const submit = () => {
    const invalid = validateForm(form());
    if (invalid.length) { const f = form(); toast.error(() => validateForm(f).join("\n")); return; }
    const image = form().image.trim();
    const shown = form().name || image;
    const title = tx("container.create.task", { name: shown });
    const body = formToPayload(form());
    if (isBrowserDownload(pull.value)) {
      if (!browserWorkerReady(pull.value)) return;
      const spec = browserPullSpec(title, image, form().name ? `container:${form().name}` : `container:${image}`, pull.value);
      enqueue({
        ...spec,
        body: { ...body, ...(pull.value.platform.trim() ? { platform: pull.value.platform.trim() } : {}) },
        meta: { ...spec.meta, type: "browser-pull-action", action: "create" },
      });
    } else {
      enqueue({
        title,
        url: "/api/containers",
        body: { ...body, ...pull.payload() },
        key: form().name ? `container:${form().name}` : undefined,
        meta: { type: "create" },
      });
    }
    setForm(emptyForm());
    setSelectedTplId("");
    setSelectedContainerId("");
    closeModal();
  };

  const closeModal = () => { pull.reset(); props.onClose(); };

  const loadTemplate = (cmd: string) => {
    setRunCmd(cmd);
    setLiveRun(cmd);
    const partial = parseRunIntoForm(cmd);
    setForm((f) => ({ ...f, ...partial }));
    toast.success(() => t("container.create.templateLoaded"));
  };

  const loadFromContainer = async (id: string) => {
    if (!id) return;
    try {
      const containerInspect: Record<string, unknown> = await get(`/api/containers/${id}/inspect`);
      const imageId = (containerInspect?.Image as string) ?? "";
      let imageInspect = {};
      if (imageId) {
        try { imageInspect = await get(imageInspectUrl(imageId)); } catch { /* non-fatal */ }
      }
      const cmd = inspectToRunCmd(containerInspect, imageInspect);
      // Same as "查看Run命令": show clean command in CMD tab, don't auto-parse into form
      setRunCmd(cmd);
      setLiveRun(cmd);
      setTab("cmd");
      toast.success(() => t("container.create.runLoaded"));
    } catch (e) {
      toast.error(() => t("container.create.readFailed", { error: errorText(e) }));
    }
  };

  // Image the pull options narrow their accounts to. In the cmd tab form()
  // is only synced on tab switch / submit, so read it from the live command.
  const pullImage = createMemo(() => (tab() === "cmd" ? parseRunIntoForm(liveRun() || runCmd()).image ?? "" : form().image));

  const getCurrentRun = () =>
    tab() === "cmd" ? (liveRun() || runCmd()) : formToRunCmd(form());

  const saveTemplate = async () => {
    const name = tplName().trim();
    if (!name) return;
    try {
      await queued(tx("container.create.saveTemplateTask", { name }), "POST", "/api/templates", { name, cmd: getCurrentRun() });
      toast.success(() => t("container.create.templateSaved", { name }));
      setTplName("");
      setSavingTpl(false);
      refetchTpls();
    } catch (e) {
      toast.error(() => errorText(e));
    }
  };

  const deleteTemplate = async (id: string) => {
    try {
      await queued(tx("container.create.deleteTemplateTask"), "DELETE", `/api/templates/${id}`);
      refetchTpls();
    } catch (e) {
      toast.error(() => errorText(e));
    }
  };

  const toggleCap = (k: "cap_add" | "cap_drop", cap: string) => {
    const caps = form()[k].split(",").map((c) => c.trim()).filter(Boolean);
    const idx = caps.indexOf(cap);
    if (idx >= 0) caps.splice(idx, 1); else caps.push(cap);
    set(k, caps.join(","));
  };
  const activeCaps = (k: "cap_add" | "cap_drop") =>
    form()[k].split(",").map((c) => c.trim()).filter(Boolean);

  // ── Field helpers ──────────────────────────────────────────────────────────
  const selCls = `${fieldCls} appearance-none pr-8`;
  const selArrow = <span class="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-xs text-zinc-500">▾</span>;

  const inp = (label: string, k: keyof CreateForm, ph = "", tip?: string) => (
    <label class="block">
      <span class="mb-1 block text-xs text-zinc-500 cursor-help" title={tip}>{label}</span>
      <input class={fieldCls} placeholder={ph}
        value={form()[k] as string}
        onInput={(e) => set(k, e.currentTarget.value as never)} />
    </label>
  );

  const ta = (label: string, k: keyof CreateForm, ph = "", tip?: string) => (
    <label class="block">
      <span class="mb-1 block text-xs text-zinc-500 cursor-help" title={tip}>{label}</span>
      <textarea
        rows={2}
        class={`${fieldCls} resize-none overflow-hidden font-mono text-xs`}
        placeholder={ph}
        value={form()[k] as string}
        ref={(el) => setTimeout(() => autoH(el), 0)}
        onInput={(e) => { set(k, e.currentTarget.value as never); autoH(e.currentTarget); }}
      />
    </label>
  );

  const sel = (label: string, k: keyof CreateForm, opts: { value: string; label: string }[], tip?: string) => (
    <label class="block">
      <span class="mb-1 block text-xs text-zinc-500 cursor-help" title={tip}>{label}</span>
      <div class="relative">
        <select class={selCls} value={form()[k] as string}
          onChange={(e) => set(k, e.currentTarget.value as never)}>
          <For each={opts}>{(o) => <option value={o.value}>{o.label}</option>}</For>
        </select>
        {selArrow}
      </div>
    </label>
  );

  const rg = (label: string, k: keyof CreateForm, opts: { value: string; label: string }[], tip?: string) => (
    <div>
      <span class="mb-1 block text-xs text-zinc-500 cursor-help" title={tip}>{label}</span>
      <div class="flex flex-wrap gap-1">
        <For each={opts}>
          {(o) => (
            <Chip active={form()[k] === o.value} onClick={() => set(k, o.value as never)}>{o.label}</Chip>
          )}
        </For>
      </div>
    </div>
  );

  const tog = (label: string, k: "privileged" | "readonly_rootfs" | "publish_all" | "interactive" | "tty" | "auto_remove" | "init" | "no_healthcheck", warn = false) => (
    <Chip active={!!form()[k]} warn={warn} onClick={() => set(k, !form()[k] as never)}>{label}</Chip>
  );

  const SectionLabel = (p: { children: string }) => (
    <p class="text-xs text-zinc-400 mt-1">{p.children}</p>
  );

  return (
    <>
    {/* Hidden (not unmounted — state must survive) while the register-compose
        modal is up, so the two don't visually stack on top of each other. */}
    <Modal open={props.open && !showRegister()} onClose={closeModal} title={t("container.create.title")} wide noBackdropClose>

      {/* ── Quick selectors ────────────────────────────────────────────────── */}
      <div class={`mb-3 flex flex-wrap gap-2${props.initialRun ? " hidden" : ""}`}>
        {/* Template select — stays on selection */}
        <div class="flex flex-1 items-center gap-1 min-w-0">
          <div class="relative flex-1 min-w-0">
          <select
            class={`${fieldCls} appearance-none pr-8`}
            value={selectedTplId()}
            onChange={(e) => {
              const id = e.currentTarget.value;
              setSelectedTplId(id);
              const tpl = (settled(templates) ?? []).find((x) => x.id === id);
              if (tpl) loadTemplate(tpl.cmd);
            }}
          >
            <option value="">{t("container.create.pickTemplate")}</option>
            <For each={settled(templates) ?? []}>
              {(tpl) => <option value={tpl.id}>{tpl.name}</option>}
            </For>
          </select>
          <span class="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-xs text-zinc-500">▾</span>
          </div>
          <Show when={(settled(templates) ?? []).length > 0}>
            <details class="relative shrink-0">
              <summary class="cursor-pointer border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-500 hover:text-zinc-200 list-none">
                {t("container.create.manage")}
              </summary>
              <div class="absolute right-0 z-10 mt-1 w-52 border border-zinc-700 bg-zinc-950 p-2 shadow-2xl">
                <For each={settled(templates) ?? []}>
                  {(tpl) => (
                    <div class="flex items-center justify-between py-1 text-xs">
                      <span class="truncate text-zinc-300">{tpl.name}</span>
                      <button class="ml-2 shrink-0 text-red-400 hover:text-red-300"
                        onClick={() => void deleteTemplate(tpl.id)}>{t("common.action.delete")}</button>
                    </div>
                  )}
                </For>
              </div>
            </details>
          </Show>
        </div>

        {/* Container clone select — stays on selection */}
        <div class="relative flex-1 min-w-0">
          <select
            class={`${fieldCls} appearance-none pr-8`}
            value={selectedContainerId()}
            onChange={(e) => {
              const id = e.currentTarget.value;
              setSelectedContainerId(id);
              if (id) void loadFromContainer(id);
            }}
          >
            <option value="">{t("container.create.cloneFrom")}</option>
            <For each={settled(containers) ?? []}>
              {(c) => (
                <option value={c.Id}>
                  {(c.Names[0] ?? "").replace(/^\//, "")} — {displayImage(c.Image, c.Labels)}
                </option>
              )}
            </For>
          </select>
          <span class="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-xs text-zinc-500">▾</span>
        </div>
      </div>

      {/* ── Tabs — 表单 hidden once the content describes >1 service ────── */}
      <div class="mb-4">
        <Tabs
          tabs={isMulti() ? [{ key: "cmd", label: t("container.create.tabCmd") }] : [{ key: "form", label: t("container.create.tabForm") }, { key: "cmd", label: t("container.create.tabCmd") }]}
          active={tab()}
          onChange={switchTab}
        />
      </div>

      <Show when={!isMulti()}>
        {/* Pull mode is global (remembered in this browser); collapsed by default, summary shows the current mode. */}
        <details class="mb-3">
          <summary class="cursor-pointer select-none py-1 text-xs text-zinc-500 hover:text-zinc-300">
            <T k="container.create.pullProxy" slots={{ mode: <span class="text-zinc-300">{pullModeLabel(pull.value)}</span> }} />
          </summary>
          <PullOptions options={pull} showPlatform allowBrowser images={[pullImage()]} />
        </details>
      </Show>

      {/* ── Save template bar ─────────────────────────────────────────────── */}
      <Show when={savingTpl()}>
        <div class="mb-3 flex items-center gap-2 border border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-700 dark:bg-zinc-800/40">
          <span class="text-xs text-zinc-400">{t("container.create.templateName")}</span>
          <input
            class="flex-1 border border-zinc-700 bg-zinc-800 px-2 py-1 text-sm outline-none"
            placeholder="my-nginx"
            value={tplName()}
            onInput={(e) => setTplName(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void saveTemplate(); if (e.key === "Escape") setSavingTpl(false); }}
            ref={(el) => setTimeout(() => el?.focus(), 50)}
          />
          <Button variant="primary" onClick={() => void saveTemplate()}>{t("common.action.save")}</Button>
          <Button onClick={() => setSavingTpl(false)}>{t("common.action.cancel")}</Button>
        </div>
      </Show>

      {/* ══ FORM TAB ══════════════════════════════════════════════════════════ */}
      <Show when={tab() === "form"}>
        <div class="space-y-4">

          {/* 基本 */}
          <SectionLabel>{t("container.create.sec.basic")}</SectionLabel>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {inp(t("container.create.field.name"), "name", "my-container", t("container.create.tip.name"))}
            <label class="block">
              <span class="mb-1 block text-xs text-zinc-500 cursor-help" title={t("container.create.tip.image")}>{t("container.create.field.image")}</span>
              <input
                list="phyless-image-list"
                class={fieldCls}
                placeholder="nginx:latest"
                value={form().image}
                onInput={(e) => set("image", e.currentTarget.value)}
              />
              <datalist id="phyless-image-list">
                <For each={imageOptions()}>{(tag) => <option value={tag} />}</For>
              </datalist>
            </label>
          </div>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {rg(t("container.create.field.restart"), "restart_policy", restartOpts(), t("container.create.tip.restart"))}
            {rg(t("container.create.field.pull"), "pull_policy", pullOpts(), t("container.create.tip.pull"))}
          </div>
          <div>
            <span class="mb-1 block text-xs text-zinc-500 cursor-help" title={t("container.create.tip.flags")}>{t("container.create.field.flags")}</span>
            <div class="flex flex-wrap gap-1">
              {tog(t("container.create.flag.interactive"), "interactive")}
              {tog("-t TTY", "tty")}
              {tog(t("container.create.flag.autoRemove"), "auto_remove")}
              {tog(t("container.create.flag.init"), "init")}
              {tog(t("container.create.flag.noHealthcheck"), "no_healthcheck")}
              {tog(t("container.create.flag.publishAll"), "publish_all")}
              {tog(t("container.create.flag.readOnly"), "readonly_rootfs")}
              {tog(t("container.create.flag.privileged"), "privileged", true)}
            </div>
          </div>
          {ta(t("container.create.field.cmd"), "cmd", "nginx,-g,daemon off;", t("container.create.tip.cmd"))}

          {/* 网络 & 端口 */}
          <SectionLabel>{t("container.create.sec.network")}</SectionLabel>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {sel(t("container.create.field.network"), "network_mode", networkOptions(), t("container.create.tip.network"))}
            {ta(t("container.create.field.ports"), "ports", "8080:80\n443:443/tcp", t("container.create.tip.ports"))}
          </div>
          {/* 存储 & 环境 */}
          <SectionLabel>{t("container.create.sec.storage")}</SectionLabel>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {ta(t("container.create.field.binds"), "binds", "/data:/data\n/etc/localtime:/etc/localtime:ro", t("container.create.tip.binds"))}
            {ta(t("container.create.field.env"), "env", "TZ=Asia/Shanghai\nDEBUG=false", t("container.create.tip.env"))}
          </div>

          {/* 高级 */}
          <details>
            <summary class="cursor-pointer text-xs text-zinc-500 hover:text-zinc-300 select-none py-1">
              {t("container.create.advanced")}
            </summary>
            <div class="mt-3 space-y-3">
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {inp(t("container.create.field.user"), "user", t("container.create.ph.user"), t("container.create.tip.user"))}
                {inp(t("container.create.field.hostname"), "hostname", t("container.create.ph.hostname"), t("container.create.tip.hostname"))}
              </div>
              {inp(t("container.create.field.workdir"), "working_dir", "/app", t("container.create.tip.workdir"))}
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {ta("DNS (--dns)", "dns", "8.8.8.8\n1.1.1.1", t("container.create.tip.dns"))}
                {ta(t("container.create.field.devices"), "devices", "/dev/snd:/dev/snd", t("container.create.tip.devices"))}
              </div>
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {ta("tmpfs (--tmpfs)", "tmpfs", "/run:size=64m\n/tmp", t("container.create.tip.tmpfs"))}
                {ta("Sysctls", "sysctls", "net.core.somaxconn=1024", t("container.create.tip.sysctls"))}
              </div>

              {/* Cap Add + Cap Drop — single-row combo: text input + dropdown picker */}
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {/* Cap Add */}
                <div>
                  <span class="mb-1 block text-xs text-zinc-500 cursor-help" title={t("container.create.tip.capAdd")}>Cap Add (--cap-add)</span>
                  <div class="relative" ref={capAddRef!}>
                    <div class="flex">
                      <input
                        class="flex-1 min-w-0 border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-mono outline-none transition-colors"
                        placeholder="NET_ADMIN,SYS_PTRACE,…"
                        value={form().cap_add}
                        onInput={(e) => set("cap_add", e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        class="shrink-0 border border-l-0 border-zinc-700 bg-zinc-800 px-2 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200"
                        onClick={() => setCapAddOpen((v) => !v)}
                      >▾</button>
                    </div>
                    <Show when={capAddOpen()}>
                      <div class="absolute z-20 left-0 top-full mt-0.5 w-72 border border-zinc-700 bg-zinc-950 shadow-2xl p-2 flex flex-wrap gap-1 max-h-44 overflow-y-auto">
                        <For each={CAP_LIST}>
                          {(cap) => <ToggleTag active={activeCaps("cap_add").includes(cap)} onClick={() => toggleCap("cap_add", cap)}>{cap}</ToggleTag>}
                        </For>
                      </div>
                    </Show>
                  </div>
                </div>

                {/* Cap Drop */}
                <div>
                  <span class="mb-1 block text-xs text-zinc-500 cursor-help" title={t("container.create.tip.capDrop")}>Cap Drop (--cap-drop)</span>
                  <div class="relative" ref={capDropRef!}>
                    <div class="flex">
                      <input
                        class="flex-1 min-w-0 border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-mono outline-none transition-colors"
                        placeholder="ALL"
                        value={form().cap_drop}
                        onInput={(e) => set("cap_drop", e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        class="shrink-0 border border-l-0 border-zinc-700 bg-zinc-800 px-2 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200"
                        onClick={() => setCapDropOpen((v) => !v)}
                      >▾</button>
                    </div>
                    <Show when={capDropOpen()}>
                      <div class="absolute z-20 right-0 top-full mt-0.5 w-72 border border-zinc-700 bg-zinc-900 shadow-2xl p-2 flex flex-wrap gap-1 max-h-44 overflow-y-auto">
                        <For each={CAP_LIST}>
                          {(cap) => <ToggleTag danger active={activeCaps("cap_drop").includes(cap)} onClick={() => toggleCap("cap_drop", cap)}>{cap}</ToggleTag>}
                        </For>
                      </div>
                    </Show>
                  </div>
                </div>
              </div>

              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {ta(t("container.create.field.labels"), "labels", "team=infra\nenv=prod", t("container.create.tip.labels"))}
              </div>
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {inp(t("container.create.field.memory"), "memory", "256", t("container.create.tip.memory"))}
                {inp(t("container.create.field.memorySwap"), "memory_swap", t("container.create.ph.memorySwap"), t("container.create.tip.memorySwap"))}
                {inp(t("container.create.field.cpuShares"), "cpu_shares", "1024", t("container.create.tip.cpuShares"))}
              </div>
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {inp("CPU Quota (μs)", "cpu_quota", "50000", t("container.create.tip.cpuQuota"))}
                {inp("CPU Period (μs)", "cpu_period", "100000", t("container.create.tip.cpuPeriod"))}
              </div>
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label class="block">
                  <span class="mb-1 block text-xs text-zinc-500 cursor-help" title={t("container.create.tip.logDriver")}>{t("container.create.field.logDriver")}</span>
                  <div class="relative">
                    <select class={selCls} value={form().log_driver}
                      onChange={(e) => set("log_driver", e.currentTarget.value)}>
                      <For each={LOG_DRIVERS}>{(d) => <option value={d}>{d || t("container.create.logDriverDefault")}</option>}</For>
                    </select>
                    {selArrow}
                  </div>
                </label>
                {ta(t("container.create.field.logOpts"), "log_opts", "max-size=10m\nmax-file=3")}
              </div>
            </div>
          </details>
        </div>

        {/* Form footer */}
        <div class="mt-5 flex items-center justify-end gap-2 border-t border-zinc-800 pt-4">
          <Button onClick={() => setSavingTpl(true)}>{t("container.create.saveAsTemplate")}</Button>
          <Button onClick={closeModal}>{t("common.action.cancel")}</Button>
          <Button variant="primary" onClick={submit}>{t("container.create.submit")}</Button>
        </div>
      </Show>

      {/* ══ CMD TAB ═══════════════════════════════════════════════════════════ */}
      <Show when={tab() === "cmd"}>
        <div class="flex h-[65dvh] flex-col sm:h-[65vh]">
          <div class="flex-1 min-h-0">
            <RunComposeEditor
              initialRun={runCmd()}
              actions={(s) => {
                setLiveRun(s.run);
                setLiveCompose(s.compose);
                setLiveError(s.error);
                const copy = async (label: string, text: string) => {
                  if (await copyToClipboard(text)) toast.success(() => t("container.create.copied", { what: label }));
                  else toast.error(() => t("container.create.copyFailed", { what: label }));
                };
                return (
                  <div class="flex flex-wrap items-center justify-end gap-2">
                    <Button onClick={() => setRunCmd(DEFAULT_RUN)}>{t("container.create.clear")}</Button>
                    <Button onClick={() => void copy("Run", s.run)}>{t("container.create.copyRun")}</Button>
                    <Button onClick={() => void copy("Compose", s.compose)}>{t("container.create.copyCompose")}</Button>
                  </div>
                );
              }}
            />
          </div>
          <div class="mt-3 flex justify-end gap-2 border-t border-zinc-800 pt-3">
            <Button onClick={() => setSavingTpl(true)}>{t("container.create.saveAsTemplate")}</Button>
            <Button onClick={closeModal}>{t("common.action.cancel")}</Button>
            <Button
              variant="primary"
              onClick={() => {
                if (liveError()) { toast.error(tx("container.create.cmdInvalid", { error: liveError() })); return; }
                setShowRegister(true);
              }}
            >{t("container.create.register")}</Button>
            {/* "创建容器" only makes sense for a single service — POST
                /api/containers creates exactly one container, it can't fan
                out to N. For multiple services, 注册 Compose above is the
                only available action. */}
            <Show when={!isMulti()}>
              <Button
                variant="primary"
                onClick={() => {
                  // Strict: anything the form can't carry exactly refuses
                  // instead of creating a different container. Replace, not
                  // merge, so values removed from the command don't survive.
                  const run = liveRun() || runCmd();
                  const { form: partial, errors } = parseRun(run);
                  // Re-parsed when shown, so the messages follow a locale switch.
                  if (errors.length) { toast.error(() => parseRun(run).errors.join("\n")); return; }
                  setForm({ ...emptyForm(), ...partial });
                  void submit();
                }}
              >{t("container.create.submit")}</Button>
            </Show>
          </div>
        </div>
      </Show>
    </Modal>
    <RegisterComposeModal
      open={showRegister()}
      initialCompose={liveCompose()}
      onClose={() => setShowRegister(false)}
      onRegistered={() => { setShowRegister(false); closeModal(); }}
    />
    </>
  );
};
