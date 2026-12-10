import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@solidjs/testing-library";
import { Modal } from "./Modal";

describe("Modal", () => {
  it("Esc closes only the topmost of nested modals", () => {
    const outer = vi.fn(), inner = vi.fn();
    render(() => (
      <Modal open onClose={outer} title="outer">
        <Modal open onClose={inner} title="inner">x</Modal>
      </Modal>
    ));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });
});
