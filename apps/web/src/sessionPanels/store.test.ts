import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createSessionPanelStore, SESSION_PANEL_STORAGE_KEY } from "./store";
import { dockSession, getPanelGeometry, MAX_PANELS } from "./layout";

const ref = (id: number) => ({
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make(`thread-${id}`),
});

function memoryStorage(initial: string | null = null) {
  let saved = initial;
  let writes = 0;
  return {
    getItem: (_key: string) => saved,
    setItem: (_key: string, value: string) => {
      saved = value;
      writes++;
    },
    read: () => saved,
    writes: () => writes,
  };
}

function savedState() {
  return {
    version: 1,
    enabled: true,
    linkMode: "newpanel",
    columnRatios: [1, 2, 3, 4],
    rowRatios: [2, 1],
    layout: {
      version: 1,
      groups: [
        {
          id: "group-1",
          slot: 0,
          activeTabId: "tab-2",
          tabs: [
            { id: "tab-1", threadRef: ref(1) },
            { id: "tab-2", threadRef: ref(2) },
          ],
        },
      ],
      focusedGroupId: "group-1",
    },
  };
}

describe("client-local session panel store", () => {
  it("previews sidebar docking without saving and persists each changed drop once across restart", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    store.getState().dockSession(ref(1), "empty", "center");
    expect(storage.writes()).toBe(1);
    const original = store.getState().layout;
    const first = original.groups[0]!;
    const ids = { groupId: "preview", tabId: "preview-tab", splitId: "preview-split" };
    const preview = dockSession(original, ref(2), first.id, "right", ids);
    expect(dockSession(original, ref(2), first.id, "right", ids)).toEqual(preview);
    expect(store.getState().layout).toBe(original);
    expect(storage.writes()).toBe(1);
    store.getState().dockSession(ref(2), first.id, "right");
    expect(storage.writes()).toBe(2);
    const second = store.getState().layout.groups[1]!;
    store.getState().dockSession(ref(2), first.id, "center", 0);
    expect(storage.writes()).toBe(3);
    expect(store.getState().layout.groups).toHaveLength(1);
    expect(store.getState().layout.groups[0]!.tabs[0]).toBe(second.tabs[0]);
    store.getState().dockSession(ref(1), first.id, "center");
    expect(storage.writes()).toBe(4);
    expect(createSessionPanelStore({ storage }).getState().layout).toEqual(store.getState().layout);
    const before = store.getState();
    before.dockSession(ref(1), first.id, "center");
    before.dockSession(ref(3), "missing", "right");
    expect(store.getState()).toBe(before);
    expect(storage.writes()).toBe(4);
  });

  it("migrates the screenshot gap into three equal columns, retaining all nine conversations", () => {
    const saved = savedState();
    saved.columnRatios = [1, 1, 1, 1];
    saved.rowRatios = [1, 1];
    saved.layout.groups = [0, 4, 2, 6, 3, 7].map((slot, index) => ({
      id: `group-${index}`,
      slot,
      activeTabId: `tab-${index}`,
      tabs: [{ id: `tab-${index}`, threadRef: ref(index) }],
    }));
    for (let index = 0; index < 3; index++)
      saved.layout.groups[index]!.tabs.push({ id: `extra-${index}`, threadRef: ref(10 + index) });
    saved.layout.focusedGroupId = "group-4";
    const storage = memoryStorage(JSON.stringify(saved));
    const state = createSessionPanelStore({ storage }).getState();
    expect(state.version).toBe(2);
    expect(state.notice).toBeNull();
    expect(
      state.layout.groups.map((group) => ({
        id: group.id,
        tabs: group.tabs,
        activeTabId: group.activeTabId,
      })),
    ).toEqual(saved.layout.groups.map(({ slot: _slot, ...group }) => group));
    expect(state.layout.focusedGroupId).toBe("group-4");
    const geometry = getPanelGeometry(state.layout);
    for (const group of geometry.groups) {
      expect(group.width).toBeCloseTo(1 / 3);
      expect(group.height).toBe(0.5);
    }
    expect([...new Set(geometry.groups.map((group) => group.x))]).toHaveLength(3);
    expect(storage.writes()).toBe(0);
    state.setLinkMode("useactive");
    expect(JSON.parse(storage.read()!).version).toBe(2);
  });

  it("migrates only occupied rows and columns, retaining their original proportions", () => {
    const saved = savedState();
    saved.layout.groups.push({
      id: "group-2",
      slot: 7,
      activeTabId: "tab-3",
      tabs: [{ id: "tab-3", threadRef: ref(3) }],
    });
    const layout = createSessionPanelStore({
      storage: memoryStorage(JSON.stringify(saved)),
    }).getState().layout;
    expect(getPanelGeometry(layout).groups).toMatchObject([
      { groupId: "group-1", width: 0.2, height: 1 },
      { groupId: "group-2", width: 0.8, height: 1 },
    ]);
  });

  it("persists tab reordering and tab edge docking once per operation", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    store.getState().openSession(ref(1), "panel");
    store.getState().openSession(ref(2), "tab");
    store.getState().openSession(ref(3), "tab");
    const group = store.getState().layout.groups[0]!;
    const writes = storage.writes();
    store.getState().moveTab(group.tabs[2]!.id, group.id, 0);
    expect(storage.writes()).toBe(writes + 1);
    expect(store.getState().layout.groups[0]!.tabs[0]).toBe(group.tabs[2]);
    store.getState().dockTab(group.tabs[1]!.id, group.id, "right");
    expect(storage.writes()).toBe(writes + 2);
    expect(createSessionPanelStore({ storage }).getState().layout).toEqual(store.getState().layout);
  });

  it.each([
    "missing leaf",
    "duplicate leaf",
    "duplicate split",
    "extra leaf",
    "bad ratio",
    "bad axis",
    "empty split ID",
    "wrong version",
  ])("rejects invalid v2 trees: %s", (problem) => {
    using error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createSessionPanelStore();
    store.getState().openSession(ref(1), "panel");
    store.getState().openSession(ref(2), "panel");
    const layout = store.getState().layout;
    const root = layout.root!;
    if (root.type !== "split") throw new Error("Expected split fixture");
    const mutations = {
      "missing leaf": { root: root.first },
      "duplicate leaf": { root: { ...root, second: root.first } },
      "duplicate split": { root: { ...root, second: { ...root } } },
      "extra leaf": { root: { ...root, second: { type: "group", groupId: "absent" } } },
      "bad ratio": { root: { ...root, ratio: 1 } },
      "bad axis": { root: { ...root, axis: "diagonal" } },
      "empty split ID": { root: { ...root, id: " " } },
      "wrong version": { version: 1 },
    };
    const saved = {
      version: 2,
      enabled: true,
      linkMode: "newpanel",
      layout: { ...layout, ...mutations[problem as keyof typeof mutations] },
    };
    const state = createSessionPanelStore({
      storage: memoryStorage(JSON.stringify(saved)),
    }).getState();
    expect(state.layout.groups).toEqual([]);
    expect(state.notice).toEqual(expect.any(String));
    expect(error).toHaveBeenCalledTimes(1);
  });
  it("starts off and adopts a durable selection only on an explicit empty-layout action", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    expect(store.getState()).toMatchObject({ enabled: false, linkMode: "newpanel", notice: null });
    expect(storage.writes()).toBe(0);
    store.getState().setEnabled(true);
    expect(store.getState().layout.groups).toEqual([]);
    store.getState().adoptCurrentSession(ref(1));
    expect(store.getState().layout.groups[0]?.tabs[0]?.threadRef).toEqual(ref(1));
    const layout = store.getState().layout;
    store.getState().adoptCurrentSession(ref(2));
    store.getState().setEnabled(false);
    store.getState().setEnabled(true);
    expect(store.getState().layout).toBe(layout);
  });

  it("round-trips stable identities, focused selection, preferences and committed split sizes", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    store.getState().setEnabled(true);
    store.getState().setLinkMode("useactive");
    store.getState().setNewPanelSide("left");
    store.getState().openSession(ref(1), "panel");
    store.getState().openSession(ref(2), "tab");
    store.getState().openSession(ref(3), "panel");
    const first = store.getState().layout.groups[0]!;
    store.getState().selectTab(first.id, first.tabs[0]!.id);
    const second = store.getState().layout.groups[1]!;
    store.getState().dockPanel(first.id, second.id, "bottom");
    const split = getPanelGeometry(store.getState().layout).splits[0]!;
    store.getState().resizeSplit(split.id, 0.7);
    const beforeMove = storage.writes();
    store.getState().movePanel(first.id, second.id);
    expect(storage.writes()).toBe(beforeMove + 1);
    expect(
      getPanelGeometry(store.getState().layout).groups.find((group) => group.groupId === first.id),
    ).toMatchObject({ y: 0, height: 0.7 });
    const restored = createSessionPanelStore({ storage }).getState();
    expect(restored.layout).toEqual(store.getState().layout);
    expect(restored).toMatchObject({
      enabled: true,
      linkMode: "useactive",
      newPanelSide: "left",
      recentGroupIds: store.getState().recentGroupIds,
      notice: null,
    });
    expect(JSON.parse(storage.read()!)).toEqual({
      version: 2,
      enabled: true,
      linkMode: "useactive",
      newPanelSide: "left",
      markdownOpen: "window",
      recentGroupIds: restored.recentGroupIds,
      layout: restored.layout,
    });
    expect(SESSION_PANEL_STORAGE_KEY).toMatch(/^archy-t3:/);
  });

  it("does not publish or write exact no-ops at the panel cap", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    for (let id = 1; id <= MAX_PANELS; id++) store.getState().openSession(ref(id), "panel");
    const before = store.getState();
    const writes = storage.writes();
    const group = before.layout.groups[MAX_PANELS - 1]!;
    let updates = 0;
    store.subscribe(() => updates++);
    before.dockSession(ref(MAX_PANELS), group.id, "center");
    before.openSession(ref(MAX_PANELS), "panel");
    before.selectTab(group.id, group.activeTabId);
    before.focusGroup(group.id);
    before.focusGroup("absent");
    before.selectTab(group.id, "absent");
    before.setEnabled(false);
    before.setLinkMode("newpanel");
    before.setNewPanelSide("right");
    const split = getPanelGeometry(before.layout).splits[0]!;
    before.resizeSplit(split.id, split.ratio);
    expect(store.getState()).toBe(before);
    expect(storage.writes()).toBe(writes);
    expect(updates).toBe(0);
    before.openSession(ref(MAX_PANELS + 1), "tab");
    expect(store.getState().layout.groups[MAX_PANELS - 1]?.tabs).toHaveLength(2);
  });

  it("tracks panel recency and reuses the least recently focused panel at the cap, for opens and drops", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    for (let id = 1; id <= MAX_PANELS; id++) store.getState().openSession(ref(id), "panel");
    const groupIds = store.getState().layout.groups.map((group) => group.id);
    const activeThread = (groupId: string) => {
      const group = store.getState().layout.groups.find((candidate) => candidate.id === groupId)!;
      return group.tabs.find((tab) => tab.id === group.activeTabId)!.threadRef;
    };
    expect(store.getState().recentGroupIds).toEqual(groupIds.toReversed());
    store.getState().focusGroup(groupIds[0]!);
    expect(store.getState().recentGroupIds[0]).toBe(groupIds[0]);
    store.getState().openSession(ref(19), "panel");
    expect(store.getState().layout.groups).toHaveLength(MAX_PANELS);
    expect(activeThread(groupIds[1]!)).toEqual(ref(19));
    expect(store.getState().layout.focusedGroupId).toBe(groupIds[1]);
    expect(store.getState().recentGroupIds.slice(0, 2)).toEqual([groupIds[1], groupIds[0]]);
    store.getState().dockSession(ref(20), groupIds[5]!, "right");
    expect(activeThread(groupIds[2]!)).toEqual(ref(20));
    expect(store.getState().layout.focusedGroupId).toBe(groupIds[2]);
    const layout = store.getState().layout;
    store.getState().openSession(ref(9), "panel");
    expect(store.getState().layout.focusedGroupId).toBe(groupIds[8]);
    expect(store.getState().layout.root).toBe(layout.root);
    expect(store.getState().layout.groups.map((group) => group.tabs)).toEqual(
      layout.groups.map((group) => group.tabs),
    );
    expect(store.getState().recentGroupIds[0]).toBe(groupIds[8]);
    store.getState().closeGroup(groupIds[4]!);
    expect(store.getState().recentGroupIds).not.toContain(groupIds[4]);
    expect(store.getState().recentGroupIds).toHaveLength(MAX_PANELS - 1);
    expect(createSessionPanelStore({ storage }).getState().recentGroupIds).toEqual(
      store.getState().recentGroupIds,
    );
  });

  it("never reuses the focused panel or a dragged tab's own panel, even when saved as least recent", () => {
    const store = createSessionPanelStore();
    for (let id = 1; id <= MAX_PANELS; id++) store.getState().openSession(ref(id), "panel");
    store.getState().openSession(ref(19), "tab");
    const { layout } = store.getState();
    const groupIds = layout.groups.map((group) => group.id);
    const saved = {
      version: 2,
      enabled: true,
      linkMode: "newpanel",
      recentGroupIds: [...groupIds.slice(1, -1), groupIds.at(-1), groupIds[0], "stale"],
      layout: { ...layout, focusedGroupId: groupIds[0] },
    };
    const restore = () =>
      createSessionPanelStore({ storage: memoryStorage(JSON.stringify(saved)) });
    const opened = restore();
    expect(opened.getState().recentGroupIds).toEqual([groupIds[0], ...groupIds.slice(1)]);
    opened.getState().openSession(ref(20), "panel");
    expect(opened.getState().layout.groups[0]).toEqual(layout.groups[0]);
    expect(opened.getState().layout.focusedGroupId).toBe(groupIds.at(-1));
    const dragged = restore();
    dragged.getState().dockTab(layout.groups.at(-1)!.tabs[1]!.id, groupIds[0]!, "right");
    const after = dragged.getState().layout;
    expect(after.groups.at(-1)!.tabs.map((tab) => tab.threadRef)).toEqual([ref(MAX_PANELS)]);
    expect(after.groups.at(-2)!.tabs.map((tab) => tab.threadRef)).toEqual([ref(19)]);
    expect(after.focusedGroupId).toBe(groupIds.at(-2));
  });

  it("opens new panels at the edge chosen in Settings", () => {
    const store = createSessionPanelStore();
    store.getState().openSession(ref(1), "panel");
    store.getState().setNewPanelSide("left");
    store.getState().openSession(ref(2), "panel");
    expect(getPanelGeometry(store.getState().layout).groups[0]!.groupId).toBe(
      store.getState().layout.focusedGroupId,
    );
  });

  it("flashes the panel an open lands on, but not a new panel or tab, a plain open, or panels off", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    store.getState().setEnabled(true);
    store.getState().openSession(ref(1), "panel", { flash: true });
    store.getState().openSession(ref(2), "panel", { flash: true });
    store.getState().openSession(ref(3), "tab", { flash: true });
    expect(store.getState().flash).toBeNull();
    const [first, second] = store.getState().layout.groups;
    store.getState().openSession(ref(1), "replace");
    expect(store.getState().flash).toBeNull();
    const writes = storage.writes();
    store.getState().openSession(ref(2), "replace", { flash: true });
    expect(store.getState().flash).toEqual({ groupId: second!.id, id: 1 });
    store.getState().openSession(ref(2), "replace", { flash: true });
    expect(store.getState().layout.focusedGroupId).toBe(second!.id);
    expect(store.getState().flash).toEqual({ groupId: second!.id, id: 2 });
    store.getState().openSession(ref(1), "tab", { flash: true });
    expect(store.getState().flash).toEqual({ groupId: first!.id, id: 3 });
    expect(storage.writes()).toBe(writes + 2);
    store.getState().clearFlash(2);
    expect(store.getState().flash?.id).toBe(3);
    store.getState().clearFlash(3);
    expect(store.getState().flash).toBeNull();
    store.getState().setEnabled(false);
    store.getState().openSession(ref(2), "replace", { flash: true });
    expect(store.getState().flash).toBeNull();
  });

  it("loads a saved state from before panel sides and recency", () => {
    const store = createSessionPanelStore();
    store.getState().openSession(ref(1), "panel");
    store.getState().openSession(ref(2), "panel");
    store.getState().openSession(ref(3), "panel");
    const { layout } = store.getState();
    const saved = {
      version: 2,
      enabled: true,
      linkMode: "newpanel",
      layout: { ...layout, focusedGroupId: layout.groups[1]!.id },
    };
    const state = createSessionPanelStore({
      storage: memoryStorage(JSON.stringify(saved)),
    }).getState();
    expect(state.notice).toBeNull();
    expect(state.newPanelSide).toBe("right");
    expect(state.recentGroupIds).toEqual([
      layout.groups[1]!.id,
      layout.groups[0]!.id,
      layout.groups[2]!.id,
    ]);
  });

  it("persists moves and view closures without storing conversation data", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    store.getState().openSession(ref(1), "panel");
    store.getState().openSession(ref(2), "panel");
    const [first, second] = store.getState().layout.groups;
    store.getState().moveTab(first!.tabs[0]!.id, second!.id);
    expect(store.getState().layout.groups).toHaveLength(1);
    store.getState().closeTab(second!.tabs[0]!.id);
    store.getState().closeGroup(second!.id);
    expect(createSessionPanelStore({ storage }).getState().layout).toEqual({
      version: 2,
      groups: [],
      focusedGroupId: null,
      root: null,
    });
  });

  it("persists only scoped identities when callers supply extra conversation fields", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    const threadRef = { ...ref(1), draft: "private", history: ["private"], provider: "private" };
    store.getState().openSession(threadRef, "panel");
    const saved = JSON.parse(storage.read()!);
    expect(saved.layout.groups[0].tabs[0].threadRef).toEqual({
      environmentId: "local",
      threadId: "thread-1",
    });
    expect(storage.read()).not.toContain("private");
  });

  it("keeps equal thread IDs in different environments distinct across restart", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    store.getState().openSession(ref(1), "panel");
    store
      .getState()
      .openSession({ ...ref(1), environmentId: EnvironmentId.make("remote") }, "panel");
    expect(createSessionPanelStore({ storage }).getState().layout.groups).toHaveLength(2);
  });

  it.each([0, 1, -1, Infinity, Number.NaN])(
    "rejects invalid resize commits visibly without saving: %s",
    (ratio) => {
      using error = vi.spyOn(console, "error").mockImplementation(() => {});
      const storage = memoryStorage();
      const store = createSessionPanelStore({ storage });
      store.getState().resizeSplit("split", ratio);
      expect(store.getState().layout.groups).toEqual([]);
      expect(store.getState().notice).toEqual(expect.any(String));
      expect(error).toHaveBeenCalledTimes(1);
      expect(storage.writes()).toBe(0);
    },
  );

  it.each([
    ["old version", (saved: ReturnType<typeof savedState>) => (saved.version = 0)],
    ["unknown version", (saved) => (saved.version = 2)],
    ["old layout", (saved) => (saved.layout.version = 0)],
    ["third row", (saved) => (saved.layout.groups[0]!.slot = 8)],
    ["fractional slot", (saved) => (saved.layout.groups[0]!.slot = 0.5)],
    ["negative slot", (saved) => (saved.layout.groups[0]!.slot = -1)],
    ["empty group", (saved) => (saved.layout.groups[0]!.tabs = [])],
    ["bad active ID", (saved) => (saved.layout.groups[0]!.activeTabId = "missing")],
    ["bad focus", (saved) => (saved.layout.focusedGroupId = "missing")],
    ["missing focus", (saved) => Object.assign(saved.layout, { focusedGroupId: null })],
    ["duplicate tab ID", (saved) => (saved.layout.groups[0]!.tabs[1]!.id = "tab-1")],
    ["duplicate ref", (saved) => (saved.layout.groups[0]!.tabs[1]!.threadRef = ref(1))],
    ["empty group ID", (saved) => (saved.layout.groups[0]!.id = "")],
    ["empty tab ID", (saved) => (saved.layout.groups[0]!.tabs[0]!.id = " ")],
    [
      "empty environment",
      (saved) => Object.assign(saved.layout.groups[0]!.tabs[0]!.threadRef, { environmentId: "" }),
    ],
    [
      "invalid thread type",
      (saved) => Object.assign(saved.layout.groups[0]!.tabs[0]!.threadRef, { threadId: 123 }),
    ],
    [
      "empty thread",
      (saved) => Object.assign(saved.layout.groups[0]!.tabs[0]!.threadRef, { threadId: " " }),
    ],
    ["zero ratio", (saved) => (saved.columnRatios[0] = 0)],
    ["negative ratio", (saved) => (saved.rowRatios[0] = -1)],
    ["nonfinite ratio", (saved) => (saved.rowRatios[0] = Infinity)],
    ["extra column", (saved) => saved.columnRatios.push(1)],
    ["missing row", (saved) => saved.rowRatios.pop()],
    ["bad preference", (saved) => (saved.linkMode = "unknown")],
    [
      "duplicate slots",
      (saved) =>
        saved.layout.groups.push({
          ...saved.layout.groups[0]!,
          id: "group-2",
          tabs: [{ id: "tab-3", threadRef: ref(3) }],
          activeTabId: "tab-3",
        }),
    ],
    [
      "duplicate groups",
      (saved) =>
        saved.layout.groups.push({
          ...saved.layout.groups[0]!,
          slot: 1,
          tabs: [{ id: "tab-3", threadRef: ref(3) }],
          activeTabId: "tab-3",
        }),
    ],
    [
      "nine groups",
      (saved) => {
        saved.layout.groups = Array.from({ length: 9 }, (_, index) => ({
          id: `g-${index}`,
          slot: index,
          activeTabId: `t-${index}`,
          tabs: [{ id: `t-${index}`, threadRef: ref(index) }],
        }));
      },
    ],
  ] satisfies ReadonlyArray<readonly [string, (saved: ReturnType<typeof savedState>) => unknown]>)(
    "resets %s with a visible notice and a logged error",
    (_name, corrupt) => {
      using error = vi.spyOn(console, "error").mockImplementation(() => {});
      const saved = savedState();
      corrupt(saved);
      const storage = memoryStorage(JSON.stringify(saved));
      const store = createSessionPanelStore({ storage });
      expect(store.getState().layout.groups).toEqual([]);
      expect(store.getState().notice).toEqual(expect.any(String));
      expect(error).toHaveBeenCalled();
      expect(storage.writes()).toBe(0);
    },
  );

  it("rejects malformed JSON and an empty layout with stale focus", () => {
    using error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const value of [
      "{",
      "null",
      JSON.stringify({
        ...savedState(),
        layout: { version: 1, groups: [], focusedGroupId: "old" },
      }),
    ]) {
      const state = createSessionPanelStore({ storage: memoryStorage(value) }).getState();
      expect(state.layout.groups).toEqual([]);
      expect(state.notice).toEqual(expect.any(String));
    }
    expect(error).toHaveBeenCalledTimes(3);
  });

  it("logs failed reads and continues editing in memory", () => {
    using error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createSessionPanelStore({
      storage: {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
      },
    });
    expect(store.getState().notice).toEqual(expect.any(String));
    store.getState().openSession(ref(1), "panel");
    expect(store.getState().layout.groups).toHaveLength(1);
    expect(store.getState().notice).toEqual(expect.any(String));
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("keeps in-memory edits on failed writes and clears the failure only after a successful save", () => {
    using error = vi.spyOn(console, "error").mockImplementation(() => {});
    const storage = memoryStorage();
    let fail = true;
    let attempts = 0;
    const store = createSessionPanelStore({
      storage: {
        ...storage,
        setItem: (key, value) => {
          attempts++;
          if (fail) throw new Error("quota");
          storage.setItem(key, value);
        },
      },
    });
    store.getState().openSession(ref(1), "panel");
    expect(store.getState().layout.groups).toHaveLength(1);
    expect(store.getState().notice).toEqual(expect.any(String));
    expect(storage.read()).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(attempts).toBe(1);
    fail = false;
    store.getState().setEnabled(true);
    expect(store.getState().notice).toBeNull();
    expect(createSessionPanelStore({ storage }).getState().layout.groups).toHaveLength(1);
  });
});

describe("Markdown file panels (.32)", () => {
  const activeTab = (store: ReturnType<typeof createSessionPanelStore>) => {
    const { layout } = store.getState();
    const group = layout.groups.find((candidate) => candidate.id === layout.focusedGroupId)!;
    return group.tabs.find((tab) => tab.id === group.activeTabId)!;
  };

  it("loads a saved layout from before file panels and defaults Markdown to New window", () => {
    const store = createSessionPanelStore();
    store.getState().openSession(ref(1), "panel");
    const saved = {
      version: 2,
      enabled: true,
      linkMode: "newpanel",
      layout: store.getState().layout,
    };
    const state = createSessionPanelStore({ storage: memoryStorage(JSON.stringify(saved)) });
    expect(state.getState().notice).toBeNull();
    expect(state.getState().markdownOpen).toBe("window");
    expect(state.getState().layout).toEqual(store.getState().layout);
  });

  it("reads the .32 Reading view choice as New window and saves it that way", () => {
    const store = createSessionPanelStore();
    store.getState().openSession(ref(1), "panel");
    const saved = {
      version: 2,
      enabled: true,
      linkMode: "newpanel",
      markdownOpen: "reading",
      layout: store.getState().layout,
    };
    const storage = memoryStorage(JSON.stringify(saved));
    const state = createSessionPanelStore({ storage });
    expect(state.getState().notice).toBeNull();
    expect(state.getState().markdownOpen).toBe("window");
    expect(state.getState().layout).toEqual(store.getState().layout);
    state.getState().setNewPanelSide("left");
    expect(JSON.parse(storage.read()!).markdownOpen).toBe("window");
  });

  it("opens a file as its own panel at the chosen edge, focuses it again, and round-trips it", () => {
    const storage = memoryStorage();
    const store = createSessionPanelStore({ storage });
    store.getState().setMarkdownOpen("panel");
    store.getState().openSession(ref(1), "panel");
    store.getState().setNewPanelSide("left");
    store.getState().openFile(ref(1), "docs/notes.md");
    const { layout } = store.getState();
    expect(layout.groups).toHaveLength(2);
    expect(activeTab(store)).toMatchObject({
      threadRef: ref(1),
      file: { relativePath: "docs/notes.md" },
    });
    expect(getPanelGeometry(layout).groups[0]!.groupId).toBe(layout.focusedGroupId);
    store.getState().focusGroup(layout.groups[0]!.id);
    store.getState().openFile(ref(1), "docs/notes.md");
    expect(store.getState().layout.groups).toHaveLength(2);
    expect(store.getState().layout.focusedGroupId).toBe(layout.focusedGroupId);
    const restored = createSessionPanelStore({ storage }).getState();
    expect(restored.layout).toEqual(store.getState().layout);
    expect(restored.markdownOpen).toBe("panel");
  });

  it("never treats a file panel as its chat: opening the chat adds or focuses a chat tab", () => {
    const store = createSessionPanelStore();
    store.getState().openFile(ref(1), "docs/notes.md");
    const fileGroupId = store.getState().layout.focusedGroupId;
    store.getState().openSession(ref(1), "panel");
    expect(store.getState().layout.groups).toHaveLength(2);
    expect(activeTab(store).file).toBeUndefined();
    store.getState().selectTab(fileGroupId!, store.getState().layout.groups[0]!.activeTabId);
    expect(store.getState().layout.focusedGroupId).toBe(fileGroupId);
    expect(activeTab(store).file).toEqual({ relativePath: "docs/notes.md" });
    store.getState().openSession(ref(2), "replace");
    expect(activeTab(store)).toEqual({ id: expect.any(String), threadRef: ref(2) });
  });

  it("reuses the least recently used panel for a file at the cap", () => {
    const store = createSessionPanelStore();
    for (let id = 1; id <= MAX_PANELS; id++) store.getState().openSession(ref(id), "panel");
    const leastRecent = store.getState().layout.groups[0]!.id;
    store.getState().openFile(ref(MAX_PANELS), "docs/notes.md");
    expect(store.getState().layout.groups).toHaveLength(MAX_PANELS);
    expect(store.getState().layout.focusedGroupId).toBe(leastRecent);
    expect(activeTab(store).file).toEqual({ relativePath: "docs/notes.md" });
  });

  it("closes a file panel like any panel", () => {
    const store = createSessionPanelStore();
    store.getState().openSession(ref(1), "panel");
    store.getState().openFile(ref(1), "docs/notes.md");
    store.getState().closeGroup(store.getState().layout.focusedGroupId!);
    expect(store.getState().layout.groups.map((group) => group.tabs)).toEqual([
      [{ id: expect.any(String), threadRef: ref(1) }],
    ]);
  });
});
