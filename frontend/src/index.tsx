import { render } from "solid-js/web";
import "./index.css";
import "./stores/theme"; // side-effect: applies stored theme before first render
import { initLocale } from "./i18n";
import { App } from "./App";

// Load the detected locale first so an en user never sees a zh flash.
// initLocale never rejects (a failed load falls back to zh).
void initLocale().finally(() => render(() => <App />, document.getElementById("root")!));
