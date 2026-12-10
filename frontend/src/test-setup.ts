// jsdom reports navigator.language "en-US": pin the UI to zh (the language
// existing assertions are written in) before and after every test. zh is
// bundled statically, so the switch is synchronous.
import { afterEach, beforeEach } from "vitest";
import { setLocale } from "./i18n";

const pinZh = () => {
  void setLocale("zh");
  localStorage.removeItem("phyless_locale");
};
pinZh();
beforeEach(pinZh);
afterEach(pinZh);
