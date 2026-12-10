import { Component, createSignal, onMount, Show } from "solid-js";
import { createResourceStore } from "../../stores/resource";
import { Table, type Column } from "../shared/Table";
import { Button, PageHeader, fieldCls } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { queued } from "../../stores/taskQueue";
import { toast } from "../shared/Toast";
import type { User, Role } from "../../types";
import { errorText, t, tx } from "../../i18n";

export const UsersPage: Component = () => {
  const store = createResourceStore<User>("/api/users", "id");
  const [show, setShow] = createSignal(false);
  const [editing, setEditing] = createSignal<User | null>(null);
  const [newPassword, setNewPassword] = createSignal("");
  const [form, setForm] = createSignal<{ username: string; password: string; role: Role }>({
    username: "", password: "", role: "viewer",
  });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const closeEditor = () => { setEditing(null); setNewPassword(""); };

  onMount(() => store.refresh());

  const create = async () => {
    try {
      const username = form().username;
      await queued(tx("settings.users.task.create", { name: username }), "POST", "/api/users", form());
      setShow(false); setForm({ username: "", password: "", role: "viewer" });
      await store.refresh();
    } catch (e) { toast.error(() => errorText(e)); }
  };
  const remove = async (id: string) => {
    try { await queued(tx("settings.users.task.delete"), "DELETE", `/api/users/${id}`); await store.refresh(); }
    catch (e) { toast.error(() => errorText(e)); }
  };
  const changePassword = async () => {
    const user = editing();
    if (!user) return;
    try {
      await queued(tx("settings.users.passwordTitle", { name: user.username }), "PUT", `/api/users/${user.id}`, { password: newPassword() });
      closeEditor();
    } catch (e) { toast.error(() => errorText(e)); }
  };

  const columns = (): Column<User>[] => [
    { header: t("common.field.username"), cell: (u) => <span class="font-medium">{u.username}</span> },
    { header: t("settings.users.role"), cell: (u) => <span>{u.role}</span> },
    { header: t("common.field.action"), cell: (u) => <div class="flex gap-2"><Button onClick={() => setEditing(u)}>{t("settings.users.changePassword")}</Button><Button variant="danger" onClick={() => remove(u.id)}>{t("common.action.delete")}</Button></div> },
  ];

  return (
    <div>
      <PageHeader title={t("nav.link.users")}>
        <Button variant="primary" onClick={() => setShow(true)}>{t("settings.users.create")}</Button>
      </PageHeader>
      <Show when={store.error()}><p class="mb-2 text-sm text-red-400">{store.error()}</p></Show>
      <Table rows={store.items()} columns={columns()} rowKey={(u) => u.id} />

      <Modal open={show()} onClose={() => setShow(false)} title={t("settings.users.create")}>
        <input class={`mb-2 ${fieldCls}`} placeholder={t("common.field.username")} value={form().username} onInput={(e) => set("username", e.currentTarget.value)} />
        <input class={`mb-2 ${fieldCls}`} type="password" placeholder={t("common.field.password")} value={form().password} onInput={(e) => set("password", e.currentTarget.value)} />
        <select class={`mb-3 ${fieldCls}`} value={form().role} onChange={(e) => set("role", e.currentTarget.value)}>
          <option value="viewer">viewer</option>
          <option value="operator">operator</option>
          <option value="admin">admin</option>
        </select>
        <div class="flex justify-end gap-2">
          <Button onClick={() => setShow(false)}>{t("common.action.cancel")}</Button>
          <Button variant="primary" onClick={create}>{t("common.action.create")}</Button>
        </div>
      </Modal>

      <Modal open={!!editing()} onClose={closeEditor} title={t("settings.users.passwordTitle", { name: editing()?.username ?? "" })}>
        <input class={`mb-3 ${fieldCls}`} type="password" placeholder={t("settings.users.newPassword")} value={newPassword()} onInput={(e) => setNewPassword(e.currentTarget.value)} />
        <div class="flex justify-end gap-2"><Button onClick={closeEditor}>{t("common.action.cancel")}</Button><Button variant="primary" disabled={!newPassword()} onClick={changePassword}>{t("common.action.save")}</Button></div>
      </Modal>
    </div>
  );
};
