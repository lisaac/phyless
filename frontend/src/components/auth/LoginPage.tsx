import { Component, createSignal, onMount, Show } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { doLogin, doSetup } from "../../stores/auth";
import { ApiError, get } from "../../api/client";
import { buttonCls, fieldCls } from "../shared/Button";
import { ThemeButton } from "../shared/ThemeIcon";
import { LocaleButton } from "../shared/LocaleButton";
import { t, errorText, text, tx, type Text } from "../../i18n";
import { Logo } from "../shared/Logo";

export const LoginPage: Component = () => {
  const navigate = useNavigate();
  const [username, setUsername] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [remember, setRemember] = createSignal(false);
  const [confirmPassword, setConfirmPassword] = createSignal("");
  const [configured, setConfigured] = createSignal<boolean | null>(null);
  // Text, so the message follows the language switch on this page.
  const [error, setErrorRaw] = createSignal<string | Text>("");
  const setError = (v: string | Text) => setErrorRaw(() => v);
  const [busy, setBusy] = createSignal(false);

  onMount(() => {
    void get<{ configured: boolean }>("/api/auth/setup")
      .then((state) => setConfigured(state.configured))
      .catch((err) => setError(() => errorText(err)));
  });

  const submit = async (e: Event) => {
    e.preventDefault();
    if (configured() === false && password() !== confirmPassword()) {
      setError(tx("auth.error.passwordMismatch"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (configured() === false) await doSetup(password());
      else await doLogin(username(), password(), remember());
      navigate("/containers", { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? tx("auth.error.badCredentials") : () => errorText(err));
    } finally {
      setBusy(false);
    }
  };


  return (
    <div class="flex h-full items-center justify-center bg-zinc-950 p-4">
      <form onSubmit={submit} class="w-full max-w-sm rounded-xl border border-zinc-800 bg-zinc-900 p-8 shadow-2xl">
        <div class="mb-7">
          <div class="mb-1 flex items-center gap-2">
            <Logo class="h-7 w-7" />
            <span class="font-semibold tracking-tight text-zinc-100">phyless</span>
            {/* Same language/theme toggles as the sidebar header (default auto). */}
            <span class="ml-auto flex items-center gap-1"><LocaleButton /><ThemeButton /></span>
          </div>
          <p class="mt-4 text-lg font-semibold text-zinc-100">{configured() === false ? t("auth.setup.title") : t("auth.login.title")}</p>
          <p class="mt-0.5 text-sm text-zinc-500">{configured() === false ? t("auth.setup.subtitle") : t("auth.login.subtitle")}</p>
        </div>

        <Show when={configured() !== false}>
          <div class="mb-4">
            <label class="mb-1.5 block text-sm font-medium text-zinc-300">{t("common.field.username")}</label>
            <input
              class={fieldCls}
              placeholder="admin"
              autocomplete="username"
              value={username()}
              onInput={(e) => setUsername(e.currentTarget.value)}
            />
          </div>
        </Show>
        <div class="mb-5">
          <label class="mb-1.5 block text-sm font-medium text-zinc-300">{t("common.field.password")}</label>
          <input
            class={fieldCls}
            type="password"
            placeholder="••••••••"
            autocomplete={configured() === false ? "new-password" : "current-password"}
            value={password()}
            onInput={(e) => setPassword(e.currentTarget.value)}
          />
        </div>
        <Show when={configured() !== false}>
          <label class="-mt-2 mb-5 flex items-center gap-2 text-sm text-zinc-400">
            <input type="checkbox" checked={remember()} onChange={(e) => setRemember(e.currentTarget.checked)} />
            {t("auth.login.remember")}
          </label>
        </Show>
        <Show when={configured() === false}>
          <div class="mb-5">
            <label class="mb-1.5 block text-sm font-medium text-zinc-300">{t("auth.setup.confirmPassword")}</label>
            <input class={fieldCls} type="password" placeholder="••••••••" autocomplete="new-password" value={confirmPassword()} onInput={(e) => setConfirmPassword(e.currentTarget.value)} />
          </div>
        </Show>

        {error() && (
          <div class="mb-4 rounded-md border border-red-500/20 bg-red-500/10 px-3 py-2 text-sm text-red-400">
            {text(error())}
          </div>
        )}

        <button
          type="submit"
          class={`w-full ${buttonCls("primary")}`}
          disabled={busy() || configured() === null}
        >
          {busy() ? t("common.state.processing") : configured() === false ? t("auth.setup.submit") : t("auth.login.submit")}
        </button>

      </form>
    </div>
  );
};
