import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { text } from "../../i18n";

const mock = vi.hoisted(() => ({ enqueue: vi.fn(), queued: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock("../../stores/taskQueue", () => ({ enqueue: mock.enqueue, queued: mock.queued }));
vi.mock("../../api/client", () => ({ get: vi.fn().mockResolvedValue([]), imageInspectUrl: (id: string) => id }));
vi.mock("../shared/Toast", () => ({ toast: { error: mock.error, success: mock.success } }));
vi.mock("../compose/RegisterComposeModal", () => ({
  RegisterComposeModal: (props: { open: boolean }) => (props.open ? <div>register-open</div> : null),
}));
vi.mock("../shared/CodeEditor", () => ({
  CodeEditor: (props: { value: string; onChange: (v: string) => void; language?: string }) =>
    <textarea aria-label={props.language === "yaml" ? "compose" : "run"} value={props.value} onInput={(e) => props.onChange(e.currentTarget.value)} />,
}));

import { CreateContainerModal } from "./CreateContainerModalContent";

beforeEach(() => { mock.enqueue.mockReset(); mock.error.mockReset(); });
afterEach(cleanup);

const renderWith = (run: string) => render(() => <CreateContainerModal open initialRun={run} onClose={() => {}} />);
const createBtn = () => screen.getAllByText("创建容器").find((el) => el.tagName === "BUTTON")!;

it("does not create a container from a run command it cannot carry exactly", async () => {
  renderWith("docker run -d --restrat always nginx");
  fireEvent.click(createBtn());
  expect(mock.enqueue).not.toHaveBeenCalled();
  expect(text(mock.error.mock.calls[0][0])).toContain("--restrat");

  fireEvent.input(screen.getByLabelText("run"), { target: { value: "docker run -d --ulimit nofile=1024 nginx" } });
  fireEvent.click(createBtn());
  expect(mock.enqueue).not.toHaveBeenCalled();
  expect(text(mock.error.mock.calls[1][0])).toContain("--ulimit");
});

it("creates exactly what a valid command says", async () => {
  renderWith("docker run -d --name web -e A=1 nginx");
  fireEvent.input(screen.getByLabelText("run"), { target: { value: "docker run -d --name web nginx:1.27" } });
  fireEvent.click(createBtn());
  expect(mock.enqueue).toHaveBeenCalledTimes(1);
  const body = mock.enqueue.mock.calls[0][0].body;
  expect(body).toMatchObject({ name: "web", image: "nginx:1.27" });
  expect(body.env).toBeUndefined(); // removed from the command → not carried over
});

it("does not register the last good conversion when the current command fails to convert", async () => {
  renderWith("docker run -d nginx");
  fireEvent.input(screen.getByLabelText("run"), { target: { value: "not a command" } });
  fireEvent.click(screen.getByText("注册 Compose"));
  expect(screen.queryByText("register-open")).toBeNull();
  expect(mock.error).toHaveBeenCalled();
});
