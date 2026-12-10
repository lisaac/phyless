import { t } from "../../i18n";

// The debug shell (backend debugshell.Start) prints locale-neutral markers
// ESC ] 7337 ; <event> ; <arg> BEL instead of a banner; replace them with
// localized yellow lines. Markers may be split across WebSocket frames, so a
// trailing partial marker is held back until the next chunk.
const OSC = "\x1b]7337;";
const MARKER = /\x1b\]7337;([A-Za-z.]+);([^\x07\x1b]*)\x07/g;
const MAX_HOLD = 4096; // a marker longer than this is not ours: pass it through

const yellow = (lines: string) => lines.split("\n").map((l) => `\x1b[33m${l}\x1b[0m\r\n`).join("");

function bannerText(event: string, arg: string): string | undefined {
  switch (event) {
    case "debug.start": return t("container.terminal.debug.start", { helper: arg });
    case "debug.chroot": return t("container.terminal.debug.chroot", { path: arg });
    case "debug.fallback": return t("container.terminal.debug.fallback", { root: arg });
    case "debug.cdFailed": return t("container.terminal.debug.cdFailed", { root: arg });
  }
  return undefined;
}

export function createDebugBannerFilter(): (chunk: string) => string {
  let held = "";
  return (chunk) => {
    let data = held + chunk;
    held = "";
    // Hold an unterminated marker, or a tail that could be the start of one.
    const open = data.lastIndexOf(OSC);
    if (open >= 0 && !data.includes("\x07", open) && data.length - open < MAX_HOLD) {
      held = data.slice(open);
      data = data.slice(0, open);
    } else {
      for (let n = Math.min(OSC.length - 1, data.length); n > 0; n--) {
        if (OSC.startsWith(data.slice(-n))) {
          held = data.slice(-n);
          data = data.slice(0, -n);
          break;
        }
      }
    }
    return data.replace(MARKER, (whole, event: string, arg: string) => {
      const line = bannerText(event, arg);
      return line === undefined ? whole : yellow(line);
    });
  };
}
