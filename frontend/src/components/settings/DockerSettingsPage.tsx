import { Component, For, Show, createSignal, onMount } from "solid-js";
import { request } from "../../api/client";
import { queued } from "../../stores/taskQueue";
import { cancelDockerServerRequests, dockerServerChanged, dockerServerName } from "../../stores/dockerServer";
import { toast } from "../shared/Toast";
import { Button, PageHeader, fieldCls } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { Table, type Column } from "../shared/Table";
import type { DockerServer, DockerSettings } from "../../types";
import { errorText, t, type Key, tx } from "../../i18n";

type Form = { name: string; host: string; tls: boolean; ca_pem: string; cert_pem: string; key_pem: string };

const emptyForm = (): Form => ({ name: "", host: "", tls: false, ca_pem: "", cert_pem: "", key_pem: "" });

// Podman's Docker-compatible API sockets (docs/podman.md).
const hostPresets: { label: Key; host: string }[] = [
  { label: "settings.docker.preset.docker", host: "unix:///var/run/docker.sock" },
  { label: "settings.docker.preset.podmanRoot", host: "unix:///run/podman/podman.sock" },
  { label: "settings.docker.preset.podmanRootless", host: "unix:///run/user/1000/podman/podman.sock" },
];

export const DockerSettingsPage: Component = () => {
  const [settings, setSettings] = createSignal<DockerSettings>({ servers: [], active_id: "" });
  const [show, setShow] = createSignal(false);
  const [editing, setEditing] = createSignal<DockerServer>();
  const [form, setForm] = createSignal<Form>(emptyForm());

  const load = async () => {
    try { setSettings(await request<DockerSettings>("GET", "/api/settings/docker")); }
    catch (e) { toast.error(() => errorText(e)); }
  };
  onMount(() => { void load(); });

  const openCreate = () => {
    setEditing(undefined);
    setForm(emptyForm());
    setShow(true);
  };
  const openEdit = (server: DockerServer) => {
    setEditing(server);
    setForm({ name: server.name, host: server.host, tls: server.tls, ca_pem: "", cert_pem: "", key_pem: "" });
    setShow(true);
  };
  const close = () => setShow(false);
  const setText = (key: "name" | "host" | "ca_pem" | "cert_pem" | "key_pem", value: string) => setForm((f) => ({ ...f, [key]: value }));
  const isActive = (server: DockerServer) => server.id === settings().active_id;

  const save = async () => {
    const current = editing();
    const f = form();
    const updatesActiveServer = Boolean(current && isActive(current) && (
      f.host.trim() !== current.host || f.tls !== current.tls ||
      f.ca_pem.trim() || f.cert_pem.trim() || f.key_pem.trim()
    ));
    const body: Record<string, string | boolean> = { name: f.name.trim(), host: f.host.trim(), tls: f.tls };
    if (f.tls) {
      if (f.ca_pem.trim()) body.ca_pem = f.ca_pem;
      if (f.cert_pem.trim()) body.cert_pem = f.cert_pem;
      if (f.key_pem.trim()) body.key_pem = f.key_pem;
    }
    if (updatesActiveServer) cancelDockerServerRequests();
    try {
      await queued(
        current ? tx("settings.docker.task.save") : tx("settings.docker.task.add"),
        current ? "PUT" : "POST",
        current ? "/api/settings/docker/servers/" + current.id : "/api/settings/docker/servers",
        body,
      );
      close();
      if (updatesActiveServer) {
        dockerServerChanged();
        toast.success(() => t("settings.docker.savedSwitched"));
        return;
      }
      await load();
      toast.success(() => t("common.state.saved"));
    } catch (e) { toast.error(() => errorText(e)); }
  };
  const select = async (server: DockerServer) => {
    cancelDockerServerRequests();
    try {
      await queued(tx("settings.docker.task.select"), "POST", "/api/settings/docker/servers/" + server.id + "/select");
      dockerServerChanged();
      toast.success(() => t("settings.docker.switched"));
    } catch (e) { toast.error(() => errorText(e)); }
  };
  const remove = async (server: DockerServer) => {
    try {
      await queued(tx("settings.docker.task.delete"), "DELETE", "/api/settings/docker/servers/" + server.id);
      await load();
    } catch (e) { toast.error(() => errorText(e)); }
  };

  const columns = (): Column<DockerServer>[] => [
    {
      header: t("settings.docker.col.server"),
      cell: (server) => <div class="flex items-center gap-2"><span class="font-medium">{dockerServerName(server)}</span><Show when={isActive(server)}><span class="text-xs text-emerald-400">{t("settings.docker.current")}</span></Show></div>,
    },
    { header: "Docker API", cell: (server) => <code class="text-xs text-zinc-400">{server.host || t("settings.docker.localHost")}</code> },
    { header: t("settings.docker.col.connection"), cell: (server) => <span>{server.tls ? "TLS" : t("settings.docker.plain")}</span> },
    {
      header: t("common.field.action"),
      cell: (server) => (
        <div class="flex gap-1">
          <Show when={!isActive(server)}><Button onClick={() => select(server)}>{t("settings.docker.use")}</Button></Show>
          <Button onClick={() => openEdit(server)}>{t("common.action.edit")}</Button>
          <Show when={!isActive(server)}><Button variant="danger" onClick={() => remove(server)}>{t("common.action.delete")}</Button></Show>
        </div>
      ),
    },
  ];

  const saved = () => editing();
  // Editing the unnamed default server: hint the label an empty name renders as.
  const namePlaceholder = () => {
    const server = editing();
    return server && !server.name ? dockerServerName(server) : t("settings.docker.namePlaceholder");
  };
  return (
    <div class="max-w-5xl">
      <PageHeader title={t("nav.link.dockerSettings")} description={t("settings.docker.description")}>
        <Button variant="primary" onClick={openCreate}>{t("settings.docker.addServer")}</Button>
      </PageHeader>
      <Table rows={settings().servers} columns={columns()} rowKey={(server) => server.id} />

      <Modal open={show()} onClose={close} title={editing() ? t("settings.docker.editTitle") : t("settings.docker.addTitle")}>
        <label class="mb-3 block text-sm text-zinc-300">
          {t("common.field.name")}
          <input class={`mt-1 ${fieldCls}`} placeholder={namePlaceholder()} value={form().name} onInput={(e) => setText("name", e.currentTarget.value)} />
        </label>
        <label class="mb-3 block text-sm text-zinc-300">
          {t("settings.docker.hostLabel")}
          <input class={`mt-1 ${fieldCls}`} placeholder={t("settings.docker.hostPlaceholder")} value={form().host} onInput={(e) => setText("host", e.currentTarget.value)} />
          {/* Examples live under the field: a placeholder this long is clipped on phones and in English. */}
          <span class="mt-1 block text-xs text-zinc-500">{t("settings.docker.hostHelp")}</span>
        </label>
        <div class="-mt-2 mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
          <span>{t("settings.docker.presets")}</span>
          <For each={hostPresets}>
            {(p) => <button type="button" class="text-zinc-400 underline hover:text-zinc-200" title={p.host} onClick={() => setText("host", p.host)}>{t(p.label)}</button>}
          </For>
          <span>{t("settings.docker.podmanHint")}</span>
        </div>
        <label class="flex items-center gap-2 text-sm text-zinc-300">
          <input type="checkbox" checked={form().tls} onChange={(e) => setForm((f) => ({ ...f, tls: e.currentTarget.checked }))} />
          {t("settings.docker.tls")}
        </label>
        <Show when={form().tls}>
          <p class="mt-3 text-sm text-zinc-500">{t("settings.docker.pemNote")}</p>
          <PemField label={t("settings.docker.caPem")} value={form().ca_pem} saved={saved()?.has_ca_pem ?? false} onInput={(value) => setText("ca_pem", value)} />
          <PemField label={t("settings.docker.certPem")} value={form().cert_pem} saved={saved()?.has_cert_pem ?? false} onInput={(value) => setText("cert_pem", value)} />
          <PemField label={t("settings.docker.keyPem")} value={form().key_pem} saved={saved()?.has_key_pem ?? false} onInput={(value) => setText("key_pem", value)} />
        </Show>
        <div class="mt-5 flex justify-end gap-2">
          <Button onClick={close}>{t("common.action.cancel")}</Button>
          <Button variant="primary" onClick={save}>{t("common.action.save")}</Button>
        </div>
      </Modal>
    </div>
  );
};

const PemField: Component<{ label: string; value: string; saved: boolean; onInput: (value: string) => void }> = (props) => (
  <label class="mt-3 block text-sm text-zinc-300">
    {props.label}
    <textarea
      class={`mt-1 min-h-28 font-mono !text-xs ${fieldCls}`}
      placeholder={props.saved ? t("settings.docker.pemSaved") : "-----BEGIN ...-----"}
      value={props.value}
      onInput={(e) => props.onInput(e.currentTarget.value)}
    />
  </label>
);
