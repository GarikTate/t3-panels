import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  closeGroup,
  closeTab,
  dockPanel,
  dockSession,
  dockTab,
  emptyLayout,
  getPanelGeometry,
  MAX_PANELS,
  moveTab,
  movePanel,
  openSession,
  resizeSplit,
} from "./layout";

const ref = (id: number) => ({
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make(`thread-${id}`),
});
const open = (
  layout: ReturnType<typeof emptyLayout>,
  id: number,
  mode: "replace" | "panel" | "tab" = "panel",
) => openSession(layout, ref(id), mode, { groupId: `group-${id}`, tabId: `tab-${id}` });
const populated = (count: number) => {
  let layout = emptyLayout();
  for (let id = 1; id <= count; id++) layout = open(layout, id);
  return layout;
};
const place = (layout: ReturnType<typeof emptyLayout>, id: number, side: "right" | "left") =>
  openSession(layout, ref(id), "panel", { groupId: `group-${id}`, tabId: `tab-${id}` }, { side });
const columnOrder = (layout: ReturnType<typeof emptyLayout>) =>
  getPanelGeometry(layout)
    .groups.toSorted((a, b) => a.x - b.x || a.y - b.y)
    .map((group) => group.groupId);
const rect = (layout: ReturnType<typeof emptyLayout>, groupId: string) =>
  getPanelGeometry(layout).groups.find((group) => group.groupId === groupId)!;
const stackedColumns = () =>
  resizeSplit(
    dockSession(populated(3), ref(4), "group-1", "bottom", {
      groupId: "group-4",
      tabId: "tab-4",
      splitId: "stack",
    }),
    "stack",
    0.63,
  );

describe("bounded split-tree session panel layout", () => {
  it("moves a full-height panel before a stacked column at the workspace edge", () => {
    const layout = open(open(stackedColumns(), 2), 5, "tab");
    const before = structuredClone(layout);
    const stacked =
      layout.root?.type === "split" && layout.root.first.type === "split"
        ? layout.root.first.first
        : null;
    expect(stacked).not.toBeNull();
    const moved = dockPanel(layout, "group-2", "group-1", "left", "outer", "workspace");
    expect(rect(moved, "group-2")).toMatchObject({ x: 0, y: 0, height: 1 });
    expect(rect(moved, "group-1")).toMatchObject({ y: 0, height: 0.63 });
    expect(rect(moved, "group-4")).toMatchObject({ y: 0.63, height: 0.37 });
    expect(rect(moved, "group-1").x).toBeCloseTo(1 / 3);
    expect(rect(moved, "group-4").x).toBeCloseTo(1 / 3);
    expect(rect(moved, "group-3")).toMatchObject({ y: 0, height: 1 });
    expect(rect(moved, "group-3").x).toBeCloseTo(2 / 3);
    for (const group of getPanelGeometry(moved).groups) expect(group.width).toBeCloseTo(1 / 3);
    expect(
      moved.root?.type === "split" && moved.root.second.type === "split" && moved.root.second.first,
    ).toBe(stacked);
    expect(moved.groups).toBe(layout.groups);
    expect(moved.focusedGroupId).toBe("group-2");
    expect(layout).toEqual(before);

    const local = dockPanel(layout, "group-2", "group-1", "left", "local");
    expect(rect(local, "group-2")).toMatchObject({ x: 0, y: 0, height: 0.63 });
    expect(rect(local, "group-4")).toMatchObject({ x: 0, y: 0.63, height: 0.37 });
    const right = dockPanel(layout, "group-2", "group-4", "right", "outer-right", "workspace");
    expect(rect(right, "group-2")).toMatchObject({ y: 0, height: 1 });
    expect(rect(right, "group-2").x).toBeCloseTo(2 / 3);
    expect(rect(right, "group-1")).toMatchObject({ x: 0, y: 0, height: 0.63 });
    expect(rect(right, "group-4")).toMatchObject({ x: 0, y: 0.63, height: 0.37 });
    expect(right.groups).toBe(layout.groups);
  });

  it.each(["new", "singleton", "tab"] as const)(
    "docks a %s sidebar conversation around the root and retains existing identities",
    (mode) => {
      const layout = mode === "tab" ? open(stackedColumns(), 5, "tab") : stackedColumns();
      const id = mode === "singleton" ? 2 : 5;
      const ids = { groupId: "sidebar", tabId: "sidebar-tab", splitId: "outer" };
      const docked = dockSession(layout, ref(id), "group-4", "left", ids, undefined, "workspace");
      const sourceId = mode === "singleton" ? "group-2" : "sidebar";
      const columns = mode === "singleton" ? 3 : 4;
      expect(rect(docked, sourceId)).toMatchObject({ x: 0, y: 0, height: 1 });
      expect(rect(docked, "group-1")).toMatchObject({ y: 0, height: 0.63 });
      expect(rect(docked, "group-4")).toMatchObject({ y: 0.63, height: 0.37 });
      expect(rect(docked, "group-1").x).toBeCloseTo(1 / columns);
      expect(rect(docked, "group-4").x).toBeCloseTo(1 / columns);
      for (const group of getPanelGeometry(docked).groups)
        expect(group.width).toBeCloseTo(1 / columns);
      for (const group of layout.groups) {
        if (mode === "tab" && group.id === "group-4") continue;
        expect(docked.groups.find((candidate) => candidate.id === group.id)).toBe(group);
      }
      const original = layout.groups
        .flatMap((group) => group.tabs)
        .find((tab) => tab.threadRef.threadId === ref(id).threadId);
      if (original)
        expect(docked.groups.find((group) => group.id === sourceId)!.tabs[0]).toBe(original);
      for (const tab of layout.groups.flatMap((group) => group.tabs))
        expect(docked.groups.flatMap((group) => group.tabs)).toContain(tab);
      expect(
        docked.groups
          .flatMap((group) => group.tabs)
          .filter((tab) => tab.threadRef.threadId === ref(id).threadId),
      ).toHaveLength(1);
    },
  );

  it("extracts a stacked panel from its own target and ignores existing full-height outer positions", () => {
    const layout = stackedColumns();
    const moved = dockPanel(layout, "group-1", "group-1", "left", "outer", "workspace");
    expect(rect(moved, "group-1")).toMatchObject({ x: 0, y: 0, height: 1, width: 0.25 });
    expect(rect(moved, "group-4")).toMatchObject({ x: 0.25, y: 0, height: 1, width: 0.25 });
    expect(moved.groups).toBe(layout.groups);
    expect(dockPanel(moved, "group-1", "group-4", "left", "unchanged", "workspace")).toBe(moved);
    expect(dockPanel(moved, "group-3", "group-4", "right", "unchanged", "workspace")).toBe(moved);
    expect(dockPanel(layout, "group-1", "group-1", "left", "local")).toBe(layout);
    const sole = populated(1);
    expect(dockPanel(sole, "group-1", "group-1", "left", "sole", "workspace")).toBe(sole);
  });

  it("shares width evenly when inserting a panel between existing columns", () => {
    const layout = populated(3);
    const moved = dockPanel(layout, "group-1", "group-3", "left", "between");
    const geometry = getPanelGeometry(moved);
    expect(geometry.groups.map((group) => group.groupId)).toEqual([
      "group-2",
      "group-1",
      "group-3",
    ]);
    for (const group of geometry.groups) expect(group.width).toBeCloseTo(1 / 3);
    expect(geometry.minWidth).toBe(getPanelGeometry(layout).minWidth);
  });

  it("keeps the layout unchanged when dropping a panel beside its current neighbour", () => {
    const layout = populated(3);
    expect(dockPanel(layout, "group-3", "group-2", "right", "unchanged")).toBe(layout);
  });

  it("shares width across the row when adding a sidebar conversation between columns", () => {
    const layout = populated(3);
    const docked = dockSession(layout, ref(4), "group-2", "right", {
      groupId: "group-4",
      tabId: "tab-4",
      splitId: "between",
    });
    const geometry = getPanelGeometry(docked);
    expect(geometry.groups.map((group) => group.groupId)).toEqual([
      "group-1",
      "group-2",
      "group-4",
      "group-3",
    ]);
    for (const group of geometry.groups) expect(group.width).toBeCloseTo(0.25);
    expect(geometry.minWidth).toBe(getPanelGeometry(populated(4)).minWidth);
  });

  it.each(["center", "left", "right", "top", "bottom"] as const)(
    "docks an unopened sidebar reference to %s without replacing existing tabs",
    (side) => {
      const layout = populated(2);
      const before = structuredClone(layout);
      const ids = { groupId: "sidebar", tabId: "sidebar-tab", splitId: "sidebar-split" };
      const docked = dockSession(layout, ref(3), "group-1", side, ids, 0);
      expect(layout).toEqual(before);
      expect(docked.groups.flatMap((group) => group.tabs)).toHaveLength(3);
      expect(docked.groups[1]).toBe(layout.groups[1]);
      if (side === "center") {
        expect(docked.root).toBe(layout.root);
        expect(docked.groups).toHaveLength(2);
        expect(docked.groups[0]).toMatchObject({
          activeTabId: "sidebar-tab",
          tabs: [{ id: "sidebar-tab", threadRef: ref(3) }, { id: "tab-1" }],
        });
        expect(docked.focusedGroupId).toBe("group-1");
      } else {
        const expected = dockTab(open(layout, 3, "tab"), "tab-3", "group-1", side, ids);
        expect(docked.root).toEqual(expected.root);
        expect(docked.groups[2]).toEqual({
          id: "sidebar",
          activeTabId: "sidebar-tab",
          tabs: [{ id: "sidebar-tab", threadRef: ref(3) }],
        });
        expect(docked.focusedGroupId).toBe("sidebar");
      }
    },
  );

  it.each(["center", "left", "right", "top", "bottom"] as const)(
    "moves an existing scoped reference to %s with its original tab identity",
    (side) => {
      const layout = open(populated(2), 3, "tab");
      const before = structuredClone(layout);
      const ids = { groupId: "sidebar", tabId: "unused", splitId: "sidebar-split" };
      const docked = dockSession(layout, ref(3), "group-1", side, ids, 0);
      expect(docked).toEqual(dockTab(layout, "tab-3", "group-1", side, ids, 0));
      expect(docked.groups.flatMap((group) => group.tabs).find((tab) => tab.id === "tab-3")).toBe(
        layout.groups[1]!.tabs[1],
      );
      expect(layout).toEqual(before);
    },
  );

  it("selects a hidden same-group sidebar tab and preserves exact active no-ops", () => {
    const layout = open(populated(1), 2, "tab");
    const ids = { groupId: "unused", tabId: "unused", splitId: "unused" };
    const selected = dockSession(layout, ref(1), "group-1", "center", ids);
    expect(selected.groups[0]!.activeTabId).toBe("tab-1");
    expect(selected.groups[0]!.tabs).toBe(layout.groups[0]!.tabs);
    expect(selected.focusedGroupId).toBe("group-1");
    expect(dockSession(selected, ref(1), "group-1", "center", ids)).toBe(selected);
    expect(dockSession(layout, ref(1), "group-1", "center", ids, 0).groups[0]!.activeTabId).toBe(
      "tab-1",
    );
    expect(dockSession(layout, ref(1), "group-1", "center", ids, 0.5)).toBe(layout);
  });

  it("collapses an existing singleton source on center drops and reuses it on edge drops", () => {
    const layout = populated(3);
    const ids = { groupId: "unused", tabId: "unused", splitId: "sidebar-split" };
    const centered = dockSession(layout, ref(3), "group-1", "center", ids);
    expect(centered.groups.map((group) => group.id)).toEqual(["group-1", "group-2"]);
    expect(centered.groups[0]!.tabs[1]).toBe(layout.groups[2]!.tabs[0]);
    expect(getPanelGeometry(centered).groups.map((group) => group.width)).toEqual([0.5, 0.5]);
    const above = dockSession(layout, ref(3), "group-1", "top", ids);
    expect(above).toEqual(dockPanel(layout, "group-3", "group-1", "top", ids.splitId));
    expect(rect(above, "group-3")).toMatchObject({ x: 0, y: 0, width: 0.5, height: 0.5 });
    expect(rect(above, "group-1")).toMatchObject({ x: 0, y: 0.5, width: 0.5, height: 0.5 });
    expect(rect(above, "group-2")).toMatchObject({ x: 0.5, y: 0, width: 0.5, height: 1 });
  });

  it("reuses the given panel at the cap for edge drops, allows center drops, and rejects invalid destinations", () => {
    const full = populated(MAX_PANELS);
    const ids = { groupId: "new", tabId: "new-tab", splitId: "new-split" };
    const reusedByOpen = openSession(full, ref(19), "panel", ids, { reuseGroupId: "group-3" });
    for (const scope of ["panel", "workspace"] as const) {
      for (const side of ["left", "right", "top", "bottom"] as const) {
        expect(dockSession(full, ref(19), "group-1", side, ids, undefined, scope)).toBe(full);
        expect(
          dockSession(full, ref(19), "group-1", side, ids, undefined, scope, "group-3"),
        ).toEqual(reusedByOpen);
        expect(dockSession(full, ref(18), "group-1", side, ids, undefined, scope).groups).toBe(
          full.groups,
        );
      }
    }
    const centered = dockSession(full, ref(19), "group-1", "center", ids);
    expect(centered.groups).toHaveLength(MAX_PANELS);
    expect(centered.groups[0]!.tabs).toHaveLength(2);
    expect(dockSession(centered, ref(19), "group-2", "right", ids)).toBe(centered);
    expect(dockSession(centered, ref(19), "group-2", "right", ids, undefined, "workspace")).toBe(
      centered,
    );
    expect(dockSession(full, ref(1), "missing", "center", ids)).toBe(full);
    expect(dockSession(full, ref(19), "missing", "left", ids)).toBe(full);
    expect(dockSession(full, ref(19), "group-1", "center", ids, Number.NaN)).toBe(full);
  });

  it("creates the first group in an empty workspace and deduplicates by environment and thread", () => {
    const ids = { groupId: "new", tabId: "new-tab", splitId: "new-split" };
    const first = dockSession(emptyLayout(), ref(1), "missing", "bottom", ids);
    expect(first).toEqual(openSession(emptyLayout(), ref(1), "panel", ids));
    expect(dockSession(first, ref(1), "new", "center", ids, 0)).toBe(first);
    const remote = { ...ref(1), environmentId: EnvironmentId.make("remote") };
    const docked = dockSession(first, remote, "new", "center", { ...ids, tabId: "remote" });
    expect(docked.groups[0]!.tabs.map((tab) => tab.threadRef)).toEqual([ref(1), remote]);
  });

  it("inserts whole panels down each column, shifting slots without swapping or resizing", () => {
    const layout = open(populated(8), 9, "tab");
    const slots = getPanelGeometry(layout).groups.toSorted((a, b) => a.x - b.x || a.y - b.y);
    expect(slots.map((slot) => slot.groupId)).toEqual([
      "group-1",
      "group-2",
      "group-3",
      "group-4",
      "group-5",
      "group-6",
      "group-7",
      "group-8",
    ]);
    const moved = movePanel(layout, "group-8", "group-2");
    const after = getPanelGeometry(moved).groups.toSorted((a, b) => a.x - b.x || a.y - b.y);
    expect(after.map((slot) => slot.groupId)).toEqual([
      "group-1",
      "group-8",
      "group-2",
      "group-3",
      "group-4",
      "group-5",
      "group-6",
      "group-7",
    ]);
    expect(after.map(({ groupId: _groupId, ...bounds }) => bounds)).toEqual(
      slots.map(({ groupId: _groupId, ...bounds }) => bounds),
    );
    expect(moved.groups).toBe(layout.groups);
    expect(moved.focusedGroupId).toBe("group-8");
    expect(moved.groups[7]!.tabs).toHaveLength(2);
    expect(getPanelGeometry(moved).splits).toEqual(getPanelGeometry(layout).splits);
    const forward = movePanel(moved, "group-8", "group-6");
    expect(columnOrder(forward)).toEqual([
      "group-1",
      "group-2",
      "group-3",
      "group-4",
      "group-5",
      "group-6",
      "group-8",
      "group-7",
    ]);
    expect(movePanel(layout, "group-1", "group-1")).toBe(layout);
    expect(movePanel(layout, "missing", "group-1")).toBe(layout);
    expect(movePanel(layout, "group-1", "missing")).toBe(layout);
  });
  it.each([
    ["group-8", "group-5"],
    ["group-5", "group-8"],
  ])("swaps only %s and %s while preserving panel content and split sizes", (source, target) => {
    const initial = open(populated(8), 9, "tab");
    const split = getPanelGeometry(initial).splits[0]!;
    const layout = resizeSplit(initial, split.id, 0.6);
    const before = structuredClone(layout);
    const geometry = getPanelGeometry(layout);
    const swapped = movePanel(layout, source, target, "swap");
    const after = getPanelGeometry(swapped);
    expect(after.groups.map((group) => group.groupId)).toEqual([
      "group-1",
      "group-2",
      "group-3",
      "group-4",
      "group-8",
      "group-6",
      "group-7",
      "group-5",
    ]);
    expect(after.groups.map(({ groupId: _groupId, ...bounds }) => bounds)).toEqual(
      geometry.groups.map(({ groupId: _groupId, ...bounds }) => bounds),
    );
    expect(after.splits).toEqual(geometry.splits);
    expect(swapped.groups).toBe(layout.groups);
    expect(swapped.focusedGroupId).toBe(source);
    expect(layout).toEqual(before);
    expect(movePanel(layout, source, source, "swap")).toBe(layout);
    expect(movePanel(layout, "missing", target, "swap")).toBe(layout);
    expect(movePanel(layout, source, "missing", "swap")).toBe(layout);
    const empty = emptyLayout();
    expect(movePanel(empty, source, target, "swap")).toBe(empty);
  });

  it.each(["replace", "panel", "tab"] as const)("creates the first group for %s", (mode) => {
    const layout = open(emptyLayout(), 1, mode);
    expect(layout).toEqual({
      version: 2,
      groups: [{ id: "group-1", activeTabId: "tab-1", tabs: [{ id: "tab-1", threadRef: ref(1) }] }],
      focusedGroupId: "group-1",
      root: { type: "group", groupId: "group-1" },
    });
  });

  it.each([
    ["right", ["group-1", "group-2", "group-3", "group-4"]],
    ["left", ["group-4", "group-1", "group-2", "group-3"]],
  ] as const)("adds a new column at the %s edge whichever panel is focused", (side, order) => {
    const layout = place(open(populated(3), 1), 4, side);
    expect(columnOrder(layout)).toEqual(order);
    for (const group of getPanelGeometry(layout).groups) expect(group.width).toBeCloseTo(0.25);
    expect(layout.focusedGroupId).toBe("group-4");
  });

  it("stacks into the far-right column at six columns, bottom first, then the next column inward", () => {
    const six = populated(6);
    for (const group of getPanelGeometry(six).groups) expect(group.width).toBeCloseTo(1 / 6);
    const seven = place(six, 7, "right");
    expect(rect(seven, "group-6")).toMatchObject({ y: 0, height: 0.5 });
    expect(rect(seven, "group-7")).toMatchObject({ y: 0.5, height: 0.5 });
    expect(rect(seven, "group-7").x).toBeCloseTo(5 / 6);
    const eight = place(seven, 8, "right");
    for (const [id, y] of [
      ["group-6", 0],
      ["group-7", 1 / 3],
      ["group-8", 2 / 3],
    ] as const) {
      expect(rect(eight, id).y).toBeCloseTo(y);
      expect(rect(eight, id).height).toBeCloseTo(1 / 3);
    }
    const nine = place(eight, 9, "right");
    expect(rect(nine, "group-9")).toMatchObject({ y: 0.5, height: 0.5 });
    expect(rect(nine, "group-9").x).toBeCloseTo(4 / 6);
    expect(rect(nine, "group-5")).toMatchObject({ y: 0, height: 0.5 });
    for (const group of getPanelGeometry(nine).groups) expect(group.width).toBeCloseTo(1 / 6);
  });

  it("mirrors stacking at the top of the far-left column for the left edge", () => {
    let layout = populated(6);
    for (const id of [7, 8, 9]) layout = place(layout, id, "left");
    expect(columnOrder(layout).slice(0, 5)).toEqual([
      "group-8",
      "group-7",
      "group-1",
      "group-9",
      "group-2",
    ]);
    expect(rect(layout, "group-8")).toMatchObject({ x: 0, y: 0 });
    expect(rect(layout, "group-9")).toMatchObject({ y: 0, height: 0.5 });
    expect(rect(layout, "group-9").x).toBeCloseTo(1 / 6);
  });

  it("fills six columns of three, then reuses only the panel it is given", () => {
    const full = populated(MAX_PANELS);
    const geometry = getPanelGeometry(full).groups;
    expect(geometry).toHaveLength(18);
    for (const group of geometry) {
      expect(group.width).toBeCloseTo(1 / 6);
      expect(group.height).toBeCloseTo(1 / 3);
    }
    expect(open(full, 19)).toBe(full);
    const ids = { groupId: "unused", tabId: "unused" };
    const reused = openSession(full, ref(19), "panel", ids, { reuseGroupId: "group-3" });
    expect(reused.root).toBe(full.root);
    expect(reused.focusedGroupId).toBe("group-3");
    expect(reused.groups.find((group) => group.id === "group-3")!.tabs).toEqual([
      { id: "tab-3", threadRef: ref(19) },
    ]);
    expect(reused.groups.filter((group) => group.id !== "group-3")).toEqual(
      full.groups.filter((group) => group.id !== "group-3"),
    );
    const existing = openSession(full, ref(5), "panel", ids, { reuseGroupId: "group-3" });
    expect(existing.focusedGroupId).toBe("group-5");
    expect(existing.root).toBe(full.root);
    expect(existing.groups.map((group) => group.tabs)).toEqual(
      full.groups.map((group) => group.tabs),
    );
    expect(open(full, 19, "tab").groups[17]!.tabs).toHaveLength(2);
  });

  it("replaces only the focused active thread while retaining group and tab identities", () => {
    const layout = populated(2);
    const replaced = open(layout, 3, "replace");
    expect(replaced.groups[0]).toBe(layout.groups[0]);
    expect(replaced.root).toBe(layout.root);
    expect(replaced.groups[1]!.tabs).toEqual([{ id: "tab-2", threadRef: ref(3) }]);
  });

  it("deduplicates scoped references while keeping equal remote thread IDs distinct", () => {
    const layout = open(open(emptyLayout(), 1), 2, "tab");
    const selected = open(layout, 1, "tab");
    expect(selected.groups[0]!.tabs).toHaveLength(2);
    expect(selected.groups[0]!.activeTabId).toBe("tab-1");
    expect(
      openSession(selected, { ...ref(1), environmentId: EnvironmentId.make("remote") }, "panel", {
        groupId: "remote",
        tabId: "remote-tab",
      }).groups,
    ).toHaveLength(2);
  });

  it.each(["left", "right", "top", "bottom"] as const)(
    "docks a group to %s and collapses its empty old region",
    (side) => {
      const layout = populated(3);
      const moved = dockPanel(layout, "group-1", "group-3", side, "dock");
      expect(moved.groups).toBe(layout.groups);
      expect(moved.focusedGroupId).toBe("group-1");
      const source = rect(moved, "group-1");
      const target = rect(moved, "group-3");
      if (side === "left" || side === "right") {
        expect(source.width).toBe(target.width);
        expect(source.y).toBe(target.y);
        expect(side === "left" ? source.x < target.x : source.x > target.x).toBe(true);
      } else {
        expect(source.height).toBe(target.height);
        expect(source.x).toBe(target.x);
        expect(side === "top" ? source.y < target.y : source.y > target.y).toBe(true);
      }
      expect(
        getPanelGeometry(moved).groups.reduce((sum, group) => sum + group.width * group.height, 0),
      ).toBeCloseTo(1);
    },
  );

  it("closes a complete column and evenly redistributes surviving columns", () => {
    const layout = closeGroup(populated(8), "group-2");
    const geometry = getPanelGeometry(layout);
    expect(geometry.groups).toHaveLength(7);
    for (const group of geometry.groups) expect(group.width).toBeCloseTo(1 / 5);
    expect([...new Set(geometry.groups.map((group) => group.x))]).toHaveLength(5);
    expect(rect(layout, "group-7").height).toBeCloseTo(1 / 3);
    expect(layout.groups.map((group) => group.id)).toEqual([
      "group-1",
      "group-3",
      "group-4",
      "group-5",
      "group-6",
      "group-7",
      "group-8",
    ]);
  });

  it("center merges whole groups without replacing tab objects", () => {
    const layout = open(populated(2), 3, "tab");
    const merged = dockPanel(layout, "group-2", "group-1", "center", "unused");
    expect(merged.groups).toHaveLength(1);
    expect(merged.groups[0]!.tabs).toEqual([...layout.groups[0]!.tabs, ...layout.groups[1]!.tabs]);
    expect(merged.groups[0]!.tabs[2]).toBe(layout.groups[1]!.tabs[1]);
    expect(merged.groups[0]!.activeTabId).toBe("tab-3");
    expect(rect(merged, "group-1")).toMatchObject({ x: 0, y: 0, width: 1, height: 1 });
  });

  it("moves and reorders existing tabs at a final insertion index", () => {
    const layout = open(open(populated(2), 3, "tab"), 4, "tab");
    const reordered = moveTab(layout, "tab-4", "group-2", 0);
    expect(reordered.groups[1]!.tabs.map((tab) => tab.id)).toEqual(["tab-4", "tab-2", "tab-3"]);
    expect(moveTab(reordered, "tab-4", "group-2", 0)).toBe(reordered);
    const moved = moveTab(reordered, "tab-1", "group-2", 1);
    expect(moved.groups).toHaveLength(1);
    expect(moved.groups[0]!.tabs[1]).toBe(layout.groups[0]!.tabs[0]);
    expect(moved.root).toEqual({ type: "group", groupId: "group-2" });
  });

  it("splits out an individual tab, moves a last tab as its existing group, and reuses a panel at the cap", () => {
    const layout = open(populated(2), 3, "tab");
    const split = dockTab(layout, "tab-3", "group-1", "bottom", {
      groupId: "new",
      splitId: "new-split",
    });
    expect(split.groups).toHaveLength(3);
    expect(split.groups[2]!.tabs[0]).toBe(layout.groups[1]!.tabs[1]);
    expect(split.groups[1]!.activeTabId).toBe("tab-2");
    const moved = dockTab(populated(2), "tab-1", "group-2", "bottom", {
      groupId: "unused",
      splitId: "dock",
    });
    expect(moved.groups.map((group) => group.id)).toEqual(["group-1", "group-2"]);
    const full = open(populated(MAX_PANELS), 19, "tab");
    const ids = { groupId: "extra", splitId: "extra-split" };
    expect(dockTab(full, "tab-19", "group-1", "right", ids)).toBe(full);
    expect(dockTab(full, "tab-19", "group-1", "right", ids, undefined, "panel", "group-18")).toBe(
      full,
    );
    const reused = dockTab(full, "tab-19", "group-1", "right", ids, undefined, "panel", "group-3");
    expect(reused.groups).toHaveLength(MAX_PANELS);
    expect(reused.groups[17]!.tabs.map((tab) => tab.id)).toEqual(["tab-18"]);
    expect(reused.groups[2]!.tabs).toEqual([{ id: "tab-3", threadRef: ref(19) }]);
    expect(reused.focusedGroupId).toBe("group-3");
    expect(
      dockTab(full, "tab-1", "group-2", "left", { groupId: "unused", splitId: "move" }).groups,
    ).toHaveLength(MAX_PANELS);
  });

  it("resizes only a split's region and exports subtree pixel minima", () => {
    const layout = dockPanel(populated(3), "group-1", "group-3", "bottom", "vertical");
    const before = rect(layout, "group-2");
    const resized = resizeSplit(layout, "vertical", 0.7);
    expect(rect(resized, "group-2")).toEqual(before);
    expect(rect(resized, "group-3").height).toBeCloseTo(0.7);
    expect(rect(resized, "group-1").height).toBeCloseTo(0.3);
    expect(resized.groups).toBe(layout.groups);
    const geometry = getPanelGeometry(resized);
    expect(geometry.minWidth).toBe(720);
    expect(geometry.minHeight).toBeCloseTo(1000);
    expect(geometry.splits.find((split) => split.id === "vertical")).toMatchObject({
      minFirst: 300,
      minSecond: 300,
    });
    for (const ratio of [0, 1, -1, NaN, Infinity])
      expect(resizeSplit(resized, "vertical", ratio)).toBe(resized);
    expect(resizeSplit(resized, "vertical", 0.7)).toBe(resized);
  });

  it("closes views, selects an adjacent group, and ignores stale actions", () => {
    const layout = populated(3);
    expect(closeGroup(layout, "group-3").focusedGroupId).toBe("group-2");
    expect(closeTab(open(emptyLayout(), 1), "tab-1")).toEqual(emptyLayout());
    const tabbed = open(open(emptyLayout(), 1), 2, "tab");
    expect(closeTab(tabbed, "tab-2").groups[0]!.activeTabId).toBe("tab-1");
    expect(moveTab(layout, "missing", "group-1")).toBe(layout);
    expect(moveTab(layout, "tab-1", "missing")).toBe(layout);
    expect(moveTab(layout, "tab-1", "group-1")).toBe(layout);
    expect(dockPanel(layout, "group-1", "group-1", "left", "s")).toBe(layout);
    expect(dockPanel(layout, "missing", "group-1", "left", "s")).toBe(layout);
    expect(closeTab(layout, "missing")).toBe(layout);
    expect(closeGroup(layout, "missing")).toBe(layout);
    expect(resizeSplit(layout, "missing", 0.4)).toBe(layout);
  });

  it.each(["horizontal", "vertical"] as const)(
    "keeps nested resized %s panes above their minimum dimensions",
    (axis) => {
      const layout = {
        ...populated(3),
        root: {
          type: "split" as const,
          id: "outer",
          axis,
          ratio: 0.8,
          first: {
            type: "split" as const,
            id: "inner",
            axis,
            ratio: 0.75,
            first: { type: "group" as const, groupId: "group-1" },
            second: { type: "group" as const, groupId: "group-2" },
          },
          second: { type: "group" as const, groupId: "group-3" },
        },
      };
      const geometry = getPanelGeometry(layout);
      expect(geometry.splits[0]!.minFirst).toBe(axis === "horizontal" ? 1440 : 1200);
      for (const rectangle of geometry.groups) {
        expect(rectangle.width * geometry.minWidth).toBeGreaterThanOrEqual(360 - 0.001);
        expect(rectangle.height * geometry.minHeight).toBeGreaterThanOrEqual(300 - 0.001);
      }
    },
  );
});
