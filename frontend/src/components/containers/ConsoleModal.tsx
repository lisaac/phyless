import { Component, createSignal, createEffect } from "solid-js";
import { Modal } from "../shared/Modal";
import { Button, fieldCls } from "../shared/Button";
import { openPopup } from "../../api/fileSources";
import { t } from "../../i18n";

// Shared by ContainerListPage (per-row button) and ContainerDetailPage
// (action bar button): pick a shell command + user, then open a standalone,
// chrome-less terminal window for it (see TerminalWindowPage).
export const ConsoleModal: Component<{ target: { id: string; name: string } | null; onClose: () => void }> = (props) => {
  const [cmd, setCmd] = createSignal("/bin/sh");
  const [user, setUser] = createSignal("");

  createEffect(() => {
    if (props.target) { setCmd("/bin/sh"); setUser(""); }
  });

  const openTerminal = () => {
    const target = props.target;
    if (!target) return;
    const params = new URLSearchParams();
    if (cmd()) params.set("cmd", cmd());
    if (user()) params.set("user", user());
    params.set("name", target.name);
    openPopup(`/terminal/${target.id}?${params.toString()}`);
    props.onClose();
  };


  return (
    <Modal open={!!props.target} onClose={props.onClose} title={t("container.console.title", { name: props.target?.name ?? "" })}>
      <div class="flex flex-col gap-3">
        <label class="flex flex-col gap-1">
          <span class="text-xs text-zinc-400">{t("container.console.cmd")}</span>
          <input
            class={fieldCls}
            value={cmd()}
            onInput={(e) => setCmd(e.currentTarget.value)}
            onKeyDown={(e) => e.key === "Enter" && openTerminal()}
            placeholder="/bin/sh"
          />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-xs text-zinc-400">{t("container.console.user")}</span>
          <input
            class={fieldCls}
            value={user()}
            onInput={(e) => setUser(e.currentTarget.value)}
            onKeyDown={(e) => e.key === "Enter" && openTerminal()}
            placeholder={t("container.console.userPlaceholder")}
          />
        </label>
      </div>
      <div class="mt-4 flex justify-end gap-2">
        <Button onClick={props.onClose}>{t("common.action.cancel")}</Button>
        <Button variant="primary" onClick={openTerminal}>{t("container.common.ok")}</Button>
      </div>
    </Modal>
  );
};
