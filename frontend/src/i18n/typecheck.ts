// Compile-time contract of the dictionaries, checked by `npm run typecheck`
// (never imported or executed). Each @ts-expect-error must stay an error.
import type { Shape } from "./core";
import type zhCommon from "./locales/zh/common";
import { t } from "./index";

export function typeContract(): void {
  // @ts-expect-error unknown key
  t("common.action.nope");
  // @ts-expect-error a block is not a translatable key
  t("common.action");
  // @ts-expect-error a template's params are required
  t("common.time.minutesAgo");
  // @ts-expect-error every placeholder must be supplied
  t("nav.header.refreshSettingsOn", {});
  // @ts-expect-error a key without placeholders takes no params
  t("common.action.save", { n: 1 });
  // @ts-expect-error function entries keep their signature
  t("common.unit.seconds", { n: "1" });
  t("common.time.minutesAgo", { n: 3 });
  t("common.unit.items", { n: 2 });
}

// @ts-expect-error a locale missing a key fails
export const missingKey = { choice: { all: "", none: "", yes: "" } } satisfies Pick<Shape<typeof zhCommon>, "choice">;
// @ts-expect-error a locale with an extra key fails
export const extraKey = { choice: { all: "", none: "", yes: "", no: "", maybe: "" } } satisfies Pick<Shape<typeof zhCommon>, "choice">;
// @ts-expect-error function entries must keep their parameter type
export const badFn = { seconds: (p: { n: string }) => p.n, items: (p: { n: number }) => `${p.n}`, second: "" } satisfies Shape<typeof zhCommon>["unit"];
