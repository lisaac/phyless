import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";

vi.mock("../../stores/taskQueue", () => ({ enqueue: vi.fn(), queued: vi.fn() }));
vi.mock("../../api/client", () => ({
  get: vi.fn(async (path: string) => path === "/api/registries"
    ? [{ id: "r1", url: "docker.io", username: "alice" }, { id: "r2", url: "ghcr.io", username: "bob" }]
    : []),
  request: vi.fn(),
  getToken: () => "token",
  imageInspectUrl: (id: string) => id,
}));
vi.mock("../compose/RegisterComposeModal", () => ({ RegisterComposeModal: () => null }));
vi.mock("../shared/CodeEditor", () => ({
  CodeEditor: (props: { value: string; onChange: (v: string) => void; language?: string }) =>
    <textarea aria-label={props.language === "yaml" ? "compose" : "run"} value={props.value} onInput={(e) => props.onChange(e.currentTarget.value)} />,
}));

import { CreateContainerModal } from "./CreateContainerModalContent";

afterEach(() => { cleanup(); localStorage.clear(); });

const group = (name: string) => screen.queryByRole("radiogroup", { name: `${name} 账号` });

it("narrows server accounts to the registry of the image in the run command", async () => {
  render(() => <CreateContainerModal open initialRun="docker run -d ghcr.io/acme/api:1" onClose={() => {}} />);
  await screen.findByText("bob");
  expect(group("GitHub")).toBeTruthy();
  expect(group("Docker Hub")).toBeNull();

  fireEvent.input(screen.getByLabelText("run"), { target: { value: "docker run -d nginx:1.27" } });
  expect(group("Docker Hub")).toBeTruthy();
  expect(group("GitHub")).toBeNull();
});
