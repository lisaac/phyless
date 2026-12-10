import { Component, createSignal } from "solid-js";
import { Button } from "./Button";
import { Modal } from "./Modal";
import { t, text, type Text } from "../../i18n";

// Text (a thunk) follows a locale switch while the dialog is open.
type ConfirmOptions = {
  title?: string | Text;
  confirmText?: string | Text;
  danger?: boolean;
};
type PendingConfirm = ConfirmOptions & { message: string | Text; resolve: (confirmed: boolean) => void };

const [pending, setPending] = createSignal<PendingConfirm | null>(null);

/** Opens the app's modal confirmation dialog instead of the browser prompt. */
export const confirmAction = (message: string | Text, options: ConfirmOptions = {}) => new Promise<boolean>((resolve) => {
  pending()?.resolve(false);
  setPending({ message, ...options, resolve });
});

const resolve = (confirmed: boolean) => {
  const current = pending();
  if (!current) return;
  setPending(null);
  current.resolve(confirmed);
};

export const ConfirmModal: Component = () => (
  <Modal open={!!pending()} onClose={() => resolve(false)} title={text(pending()?.title ?? t("shared.confirm.title"))} priority>
    <p class="mb-4 whitespace-pre-line break-all text-sm text-zinc-300">{text(pending()?.message ?? "")}</p>
    <div class="flex justify-end gap-2">
      <Button onClick={() => resolve(false)}>{t("common.action.cancel")}</Button>
      <Button variant={pending()?.danger ? "danger" : "primary"} onClick={() => resolve(true)}>
        {text(pending()?.confirmText ?? t("common.action.confirm"))}
      </Button>
    </div>
  </Modal>
);
