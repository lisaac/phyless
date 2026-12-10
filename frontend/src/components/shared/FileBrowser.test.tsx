import { describe, it, expect, vi } from "vitest";
import { fireEvent, render } from "@solidjs/testing-library";
import { FileBrowser } from "./FileBrowser";
import { modeToOctal } from "./PermissionModal";

describe("FileBrowser", () => {
  it("lists entries from listPath", async () => {
    const listPath = vi.fn().mockResolvedValue([
      { name: "etc", is_dir: true, size: 0 },
      { name: "file.txt", is_dir: false, size: 12 },
    ]);
    const { findByText } = render(() => <FileBrowser listPath={listPath} />);
    expect(await findByText(/file.txt/)).toBeTruthy();
    expect(listPath).toHaveBeenCalledWith("/");
  });

  it("offers writes only where the backend allows them", async () => {
    const vol = { type: "volume", source: "v", destination: "/data" };
    const listPath = vi.fn().mockResolvedValue([
      { name: "data", is_dir: true, size: 0, mount: vol },
      { name: "etc", is_dir: true, size: 0 },
      { name: "link", is_dir: false, size: 0, mode: "lrwxrwxrwx", mount: vol },
    ]);
    const op = vi.fn().mockResolvedValue(undefined);
    const { findByText, container } = render(() => (
      <FileBrowser listPath={listPath} onRename={op} onDelete={op} onChmod={op} onCopy={op} onMove={op} mountsOnly />
    ));
    await findByText(/etc/);
    // Icon buttons (by tooltip), then what each row's ⋯ menu holds.
    const rows = [...container.querySelectorAll("tbody tr")].map((tr) => {
      const icons = [...tr.querySelectorAll("td:last-child button")].map((b) => b.getAttribute("title"));
      const more = tr.querySelector<HTMLButtonElement>('button[title="更多"]');
      more?.click();
      const menu = [...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
      if (more) fireEvent.keyDown(window, { key: "Escape" });
      return { icons: icons.filter((x) => x !== "更多"), menu };
    });
    // mount point: chmod + copy only; rootfs of a stopped container: copy only;
    // symlink inside a mount: rename/delete/copy/move, no chmod.
    expect(rows).toEqual([
      { icons: [], menu: ["权限", "复制到…"] },
      { icons: [], menu: ["复制到…"] },
      { icons: ["重命名", "删除"], menu: ["复制到…", "移动到…"] },
    ]);
  });

  it("copy/move resolve, then the listing refreshes", async () => {
    const listPath = vi.fn().mockResolvedValue([{ name: "a", is_dir: false, size: 0 }]);
    const onMove = vi.fn().mockResolvedValue(undefined);
    const { findByTitle } = render(() => <FileBrowser listPath={listPath} onMove={onMove} />);
    (await findByTitle("更多")).click();
    (document.querySelector('[role="menuitem"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(listPath).toHaveBeenCalledTimes(2));
    expect(onMove).toHaveBeenCalledWith("/a");
  });

  it("pickDir lists symlinks too and enters them like directories", async () => {
    const listPath = vi.fn().mockResolvedValue([{ name: "cfg", is_dir: false, size: 0, mode: "lrwxrwxrwx" }]);
    const { findByText } = render(() => <FileBrowser pickDir listPath={listPath} />);
    (await findByText(/cfg/)).click();
    await vi.waitFor(() => expect(listPath).toHaveBeenLastCalledWith("/cfg"));
  });

  it("the ⋯ button closes its own open menu", async () => {
    const listPath = vi.fn().mockResolvedValue([{ name: "a", is_dir: false, size: 0 }]);
    const { findByTitle } = render(() => <FileBrowser listPath={listPath} onCopy={vi.fn()} />);
    const more = await findByTitle("更多");
    fireEvent.pointerDown(more); fireEvent.click(more);
    expect(document.querySelector('[role="menu"]')).toBeTruthy();
    fireEvent.pointerDown(more); fireEvent.click(more);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("pickDir lists directories only, without columns or actions", async () => {
    const listPath = vi.fn().mockResolvedValue([
      { name: "etc", is_dir: true, size: 0 },
      { name: "file.txt", is_dir: false, size: 12 },
    ]);
    const { findByText, queryByText, container } = render(() => <FileBrowser pickDir listPath={listPath} onDelete={vi.fn()} />);
    await findByText(/etc/);
    expect(queryByText(/file.txt/)).toBeNull();
    expect(container.querySelectorAll("thead th")).toHaveLength(1);
    expect(container.querySelector("tbody button")).toBeNull();
  });
});

describe("modeToOctal", () => {
  it("reads ls modes including special bits", () => {
    expect(modeToOctal("-rw-r--r--")).toBe("644");
    expect(modeToOctal("drwxr-xr-x")).toBe("755");
    expect(modeToOctal("-rwsr-sr-t")).toBe("7755");
    expect(modeToOctal("-rwSr--r-T")).toBe("5644");
    expect(modeToOctal("")).toBe("");
  });
});

describe("FileBrowser rename", () => {
  it("refuses a name that already exists and commits once", async () => {
    const listPath = vi.fn().mockResolvedValue([
      { name: "a", is_dir: false, size: 0 },
      { name: "b", is_dir: false, size: 0 },
    ]);
    const onRename = vi.fn().mockResolvedValue(undefined);
    const { findAllByTitle, container } = render(() => <FileBrowser listPath={listPath} onRename={onRename} />);
    const rename = async (to: string) => {
      (await findAllByTitle("重命名"))[0].click();
      const input = container.querySelector("tbody input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: to } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.blur(input);
    };
    await rename("b");
    expect(onRename).not.toHaveBeenCalled();
    await rename("c");
    expect(onRename.mock.calls).toEqual([["/a", "/c"]]);
  });
});
