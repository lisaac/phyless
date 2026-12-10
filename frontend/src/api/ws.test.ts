import { afterEach, expect, it } from "vitest";
import { setLocale } from "../i18n";
import { textFrame } from "./ws";

afterEach(async () => { await setLocale("zh"); });

it("renders a coded error frame in the current locale", async () => {
  const frame = JSON.stringify({ type: "error", error: "容器未运行，无法进入调试模式", code: "container.debug_not_running" });
  await setLocale("en");
  const out = textFrame(frame);
  expect(out.error).toBe(true);
  expect(out.text).not.toMatch(/[一-鿿]/);
  await setLocale("zh");
  expect(textFrame(frame).text).toBe("容器未运行，无法进入调试模式");
});

it("shows uncoded and legacy errors as is, and passes other text through", () => {
  expect(textFrame(JSON.stringify({ type: "error", error: "No such container: x" }))).toEqual({ error: true, text: "No such container: x" });
  expect(textFrame("error: boom")).toEqual({ error: true, text: "error: boom" });
  expect(textFrame("{not json")).toEqual({ error: false, text: "{not json" });
  expect(textFrame("hello")).toEqual({ error: false, text: "hello" });
});
