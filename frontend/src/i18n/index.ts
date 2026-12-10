// The only public entry of the i18n module (docs/i18n.md). Business code
// imports from here; never from core, locales or generated directly.
export { t, text, setLocale, initLocale, locale, localePref, type Key, type Text } from "./core";
export { LOCALES, type Locale, type LocalePref } from "./detect";
export { fmt, type DateStyle } from "./format";
export { errorText, codeText, type CodeParams } from "./errors";
export { T } from "./rich";
export { tx, codeTx, joinTx, textError, storeText, loadText, codeOf, type StoredText } from "./text";
