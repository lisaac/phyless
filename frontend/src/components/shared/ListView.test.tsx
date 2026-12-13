import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { createListView, createSelection, by, More } from "./ListView";

// Only the deep-link test sets search params; elsewhere the view has none.
const router = vi.hoisted(() => ({ search: {} as Record<string, string | undefined>, setSearch: vi.fn() }));
vi.mock("@solidjs/router", () => ({ useSearchParams: () => [router.search, router.setSearch] }));

const items = Array.from({ length: 500 }, (_, i) => ({ name: `item-${i}` }));

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); router.search = {}; router.setSearch.mockClear(); });

// createRoot's body runs inside one update cycle, so effects (the limit reset)
// only flush after it returns — build the view here, assert outside.
const view = () => createRoot((d) => { dispose = d; return createListView(() => items, (i) => i.name); });

describe("createListView", () => {
  it("seeds the search from ?q= once and drops it from the URL", () => {
    router.search = { q: "item-42" };
    const v = view();
    expect(v.query()).toBe("item-42");
    expect(v.filtered().map((i) => i.name)).toContain("item-42");
    expect(router.setSearch).toHaveBeenCalledWith({ q: undefined }, { replace: true });
  });

  it("filters case-insensitively on the trimmed query", () => {
    const v = view();
    expect(v.filtered()).toBe(items); // empty query: same array, no copy
    v.setQuery("  ITEM-499 ");
    expect(v.filtered().map((i) => i.name)).toEqual(["item-499"]);
  });

  it("grows on loadMore and resets the limit when the query changes", () => {
    const v = view();
    const page = v.visible().length;
    expect(page).toBeGreaterThan(0);
    expect(v.hasMore()).toBe(true);

    v.loadMore();
    expect(v.visible().length).toBe(page * 2);

    v.setQuery("item-1");
    expect(v.visible().length).toBe(page);
  });

  it("filters by chip and cycles header sort asc → desc → off", () => {
    const rows = [{ n: "b10", v: 2 }, { n: "a2", v: 1 }, { n: "b9", v: 3 }];
    const v = createRoot((d) => {
      dispose = d;
      return createListView(() => rows, (r) => r.n, {
        sort: { n: by((r) => r.n), v: by((r) => r.v) },
        filters: [
          { key: "b", label: "b", tone: "zinc", match: (r) => r.n.startsWith("b") },
          { key: "a", label: "a", tone: "zinc", match: (r) => r.n.startsWith("a") },
          { key: "big", label: "big", tone: "zinc", group: "v", match: (r) => r.v > 1 },
        ],
      });
    });
    v.toggleSort("n");
    expect(v.filtered().map((r) => r.n)).toEqual(["a2", "b9", "b10"]); // natural order
    v.toggleSort("n");
    expect(v.filtered().map((r) => r.n)).toEqual(["b10", "b9", "a2"]);
    v.toggleSort("n");
    expect(v.filtered()).toBe(rows);
    v.toggleSort("v");
    v.setFilter(["b"]);
    expect(v.count("b")).toBe(2);
    expect(v.filtered().map((r) => r.v)).toEqual([2, 3]);
    v.setFilter(["b", "a"]); // same group → OR
    expect(v.filtered().map((r) => r.v)).toEqual([1, 2, 3]);
    v.setFilter(["a", "big"]); // different groups → AND
    expect(v.filtered()).toEqual([]);
  });
});

describe("More", () => {
  afterEach(cleanup);
  it("caps items, expands in place without bubbling to the row, and folds back", () => {
    let rowClicks = 0;
    render(() => <div onClick={() => rowClicks++}><More each={[1, 2, 3, 4, 5]} max={2}>{(n) => <span>n{n}</span>}</More></div>);
    expect(screen.queryByText("n3")).toBeNull();
    fireEvent.click(screen.getByText("+3 更多"));
    expect(screen.getByText("n5")).toBeTruthy();
    expect(rowClicks).toBe(0);
    fireEvent.click(screen.getByText("收起"));
    expect(screen.queryByText("n3")).toBeNull();
  });
});

describe("createSelection", () => {
  it("acts only on selected rows still in the list", () => {
    createRoot((dispose) => {
      const [rows, setRows] = createSignal(["a", "b", "c"]);
      const sel = createSelection(rows, (r) => r);
      sel.setAll(true);
      expect(sel.all()).toBe(true);
      expect(sel.count()).toBe(3);
      setRows(["a", "c"]); // b removed by a poll, or hidden by the search
      expect(sel.ids()).toEqual(["a", "c"]);
      expect(sel.all()).toBe(true);
      sel.toggle("a");
      expect(sel.picked()).toEqual(["c"]);
      expect(sel.all()).toBe(false);
      sel.clear();
      expect(sel.count()).toBe(0);
      dispose();
    });
  });
});
