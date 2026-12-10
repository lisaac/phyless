import { afterEach, expect, it } from "vitest";
import { setLocale } from "../i18n";
import { dockerServerName } from "./dockerServer";

afterEach(async () => { await setLocale("zh"); });

it("renders the unnamed default server in the current locale", async () => {
  await setLocale("en");
  expect(dockerServerName({ name: "", host: "" })).toBe("Local Docker");
  expect(dockerServerName({ name: "", host: "tcp://a:2375" })).toBe("Default Docker");
  expect(dockerServerName({ name: "prod", host: "" })).toBe("prod");
  await setLocale("zh");
  expect(dockerServerName({ name: "", host: "" })).toBe("本机 Docker");
});
