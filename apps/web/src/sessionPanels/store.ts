import { ScopedThreadRef, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { createStore } from "zustand/vanilla";

import type { SessionPanelDropTarget } from "../components/chat/threadContextDrag";

import {
  closeGroup,
  closeTab,
  dockPanel,
  dockSession,
  dockTab,
  emptyLayout,
  getPanelGeometry,
  MAX_PANELS,
  focusTab,
  holdsThread,
  moveTab,
  movePanel,
  openFile,
  openSession,
  resizeSplit,
  type DockSide,
  type DockScope,
  type NewPanelSide,
  type PanelGroup,
  type PanelNode,
  type PanelTab,
  type SessionPanelLayout,
} from "./layout";

export const SESSION_PANEL_STORAGE_KEY = "archy-t3:session-panels";

const PanelGroupSchema = Schema.Struct({
  id: TrimmedNonEmptyString,
  activeTabId: TrimmedNonEmptyString,
  tabs: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      threadRef: ScopedThreadRef,
      file: Schema.optional(Schema.Struct({ relativePath: Schema.NonEmptyString })),
    }),
  ),
});
const PanelNodeSchema: Schema.Codec<PanelNode> = Schema.suspend(() =>
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("group"), groupId: TrimmedNonEmptyString }),
    Schema.Struct({
      type: Schema.Literal("split"),
      id: TrimmedNonEmptyString,
      axis: Schema.Literals(["horizontal", "vertical"]),
      ratio: Schema.Number,
      first: PanelNodeSchema,
      second: PanelNodeSchema,
    }),
  ]),
);
const SavedPanelState = Schema.Struct({
  version: Schema.Literal(2),
  enabled: Schema.Boolean,
  linkMode: Schema.Literals(["newpanel", "useactive"]),
  newPanelSide: Schema.optional(Schema.Literals(["right", "left"])),
  // "reading" is the .32 full-window view, now read as "window".
  markdownOpen: Schema.optional(Schema.Literals(["window", "panel", "reading"])),
  recentGroupIds: Schema.optional(Schema.Array(Schema.String)),
  layout: Schema.Struct({
    version: Schema.Literal(2),
    groups: Schema.Array(PanelGroupSchema),
    focusedGroupId: Schema.NullOr(TrimmedNonEmptyString),
    root: Schema.NullOr(PanelNodeSchema),
  }),
});
type SavedPanelState = typeof SavedPanelState.Type;
const decodeSavedPanelState = Schema.decodeUnknownSync(SavedPanelState);
const LegacyPanelState = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  linkMode: Schema.Literals(["newpanel", "useactive"]),
  columnRatios: Schema.Array(Schema.Number),
  rowRatios: Schema.Array(Schema.Number),
  layout: Schema.Struct({
    version: Schema.Literal(1),
    groups: Schema.Array(Schema.Struct({ ...PanelGroupSchema.fields, slot: Schema.Number })),
    focusedGroupId: Schema.NullOr(TrimmedNonEmptyString),
  }),
});
const decodeLegacyPanelState = Schema.decodeUnknownSync(LegacyPanelState);

export interface SessionPanelStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

/** Where the next newly routed session lands instead of replacing the focused panel. */
export type PendingPlacement =
  | { readonly mode: "panel" | "tab" }
  | { readonly target: SessionPanelDropTarget };

/** Where a Markdown file link opens (.33): its own pop-out window or its own panel. */
export type MarkdownOpenMode = "window" | "panel";

interface PanelState extends SavedPanelState {
  readonly newPanelSide: NewPanelSide;
  readonly markdownOpen: MarkdownOpenMode;
  /** Group IDs, most recently focused first; always exactly the layout's groups. */
  readonly recentGroupIds: ReadonlyArray<string>;
}

/** A one-shot highlight on the panel an open request landed on; each landing gets a new `id`. */
export interface PanelFlash {
  readonly groupId: string;
  readonly id: number;
}

export interface SessionPanelState extends PanelState {
  readonly notice: string | null;
  readonly flash: PanelFlash | null;
  readonly clearFlash: (id: number) => void;
  readonly pendingPlacement: PendingPlacement | null;
  readonly setPendingPlacement: (placement: PendingPlacement | null) => void;
  readonly setEnabled: (enabled: boolean) => void;
  readonly setLinkMode: (mode: SavedPanelState["linkMode"]) => void;
  readonly setNewPanelSide: (side: NewPanelSide) => void;
  readonly setMarkdownOpen: (mode: MarkdownOpenMode) => void;
  /** The panel reused at `MAX_PANELS`: least recently focused, never the focused one or `source`. */
  readonly reuseGroupId: (source?: string) => string | undefined;
  readonly adoptCurrentSession: (threadRef: ScopedThreadRef) => void;
  /** With `flash`, an open that lands on a session some panel already holds flashes that panel. */
  readonly openSession: (
    threadRef: ScopedThreadRef,
    mode: "replace" | "panel" | "tab",
    options?: { readonly flash?: boolean },
  ) => void;
  /** Opens a file from `threadRef`'s chat as its own panel, or focuses the panel showing it. */
  readonly openFile: (threadRef: ScopedThreadRef, relativePath: string) => void;
  readonly closeGroup: (groupId: string) => void;
  readonly closeTab: (tabId: string) => void;
  readonly movePanel: (
    sourceGroupId: string,
    targetGroupId: string,
    mode?: "insert" | "swap",
  ) => void;
  readonly dockPanel: (
    sourceGroupId: string,
    targetGroupId: string,
    side: DockSide,
    scope?: DockScope,
  ) => void;
  readonly dockTab: (
    tabId: string,
    targetGroupId: string,
    side: DockSide,
    index?: number,
    scope?: DockScope,
  ) => void;
  readonly dockSession: (
    threadRef: ScopedThreadRef,
    targetGroupId: string,
    side: DockSide,
    index?: number,
    scope?: DockScope,
  ) => void;
  readonly moveTab: (tabId: string, targetGroupId: string, index?: number) => void;
  readonly resizeSplit: (splitId: string, ratio: number) => void;
  readonly focusGroup: (groupId: string) => void;
  readonly selectTab: (groupId: string, tabId: string) => void;
}

function defaultState(): PanelState {
  return {
    version: 2,
    enabled: false,
    linkMode: "newpanel",
    newPanelSide: "right",
    markdownOpen: "window",
    recentGroupIds: [],
    layout: emptyLayout(),
  };
}

/** The focused group first, then the remembered order, then never-focused groups in layout order. */
function orderRecency(recent: ReadonlyArray<string>, layout: SessionPanelLayout) {
  const ids = new Set(layout.groups.map((group) => group.id));
  return [
    ...new Set(
      [layout.focusedGroupId, ...recent, ...ids].filter(
        (id): id is string => id !== null && ids.has(id),
      ),
    ),
  ];
}

const groupHolding = (layout: SessionPanelLayout, matches: (tab: PanelTab) => boolean) =>
  layout.groups.find((group) => group.tabs.some(matches))?.id;

const validRatios = (values: ReadonlyArray<number>, length: number) =>
  values.length === length && values.every((value) => Number.isFinite(value) && value > 0);

function validateGroups(groups: ReadonlyArray<PanelGroup>, focusedGroupId: string | null) {
  const groupIds = new Set<string>();
  const tabIds = new Set<string>();
  const refs = new Set<string>();
  if (groups.length > MAX_PANELS) throw new Error("Invalid session panel bounds.");
  for (const group of groups) {
    if (
      groupIds.has(group.id) ||
      group.tabs.length === 0 ||
      !group.tabs.some((tab) => tab.id === group.activeTabId)
    )
      throw new Error("Invalid session panel group.");
    groupIds.add(group.id);
    for (const tab of group.tabs) {
      const refKey = JSON.stringify([
        tab.threadRef.environmentId,
        tab.threadRef.threadId,
        tab.file?.relativePath ?? null,
      ]);
      if (tabIds.has(tab.id) || refs.has(refKey))
        throw new Error("Duplicate session panel tab or conversation reference.");
      tabIds.add(tab.id);
      refs.add(refKey);
    }
  }
  if (
    (groups.length === 0 && focusedGroupId !== null) ||
    (groups.length > 0 && (focusedGroupId === null || !groupIds.has(focusedGroupId)))
  )
    throw new Error("Invalid focused session panel.");
  return groupIds;
}

function migrateLegacy(value: unknown): SavedPanelState {
  const saved = decodeLegacyPanelState(value);
  validateGroups(saved.layout.groups, saved.layout.focusedGroupId);
  if (!validRatios(saved.columnRatios, 4) || !validRatios(saved.rowRatios, 2))
    throw new Error("Invalid legacy panel size ratios.");
  const slots = new Set<number>();
  for (const group of saved.layout.groups) {
    if (!Number.isInteger(group.slot) || group.slot < 0 || group.slot > 7 || slots.has(group.slot))
      throw new Error("Invalid legacy panel slot.");
    slots.add(group.slot);
  }
  function join(
    nodes: ReadonlyArray<{ node: PanelNode; weight: number }>,
    axis: "horizontal" | "vertical",
  ): PanelNode {
    const [first, ...rest] = nodes;
    if (rest.length === 0) return first!.node;
    const scale = Math.max(...nodes.map((item) => item.weight));
    return {
      type: "split",
      id: `migrated:${axis}:${nodes.map((item) => (item.node.type === "group" ? item.node.groupId : item.node.id)).join(":")}`,
      axis,
      ratio: first!.weight / scale / nodes.reduce((sum, item) => sum + item.weight / scale, 0),
      first: first!.node,
      second: join(rest, axis),
    };
  }
  const columns = Array.from({ length: 4 }, (_, column) => {
    const rows = [0, 1].flatMap((row) => {
      const group = saved.layout.groups.find((candidate) => candidate.slot === row * 4 + column);
      return group
        ? [{ node: { type: "group" as const, groupId: group.id }, weight: saved.rowRatios[row]! }]
        : [];
    });
    return rows.length === 0
      ? []
      : [{ node: join(rows, "vertical"), weight: saved.columnRatios[column]! }];
  }).flat();
  return {
    version: 2,
    enabled: saved.enabled,
    linkMode: saved.linkMode,
    layout: {
      version: 2,
      groups: saved.layout.groups.map(({ slot: _slot, ...group }) => group),
      focusedGroupId: saved.layout.focusedGroupId,
      root: columns.length === 0 ? null : join(columns, "horizontal"),
    },
  };
}

function decodeSavedState(value: string): SavedPanelState {
  const parsed: unknown = JSON.parse(value);
  const saved =
    typeof parsed === "object" && parsed !== null && "version" in parsed && parsed.version === 1
      ? migrateLegacy(parsed)
      : decodeSavedPanelState(parsed);
  const groupIds = validateGroups(saved.layout.groups, saved.layout.focusedGroupId);
  const leaves = new Set<string>();
  const splitIds = new Set<string>();
  function validateNode(node: PanelNode) {
    if (node.type === "group") {
      if (!groupIds.has(node.groupId) || leaves.has(node.groupId))
        throw new Error("Invalid session panel tree leaf.");
      leaves.add(node.groupId);
      return;
    }
    if (splitIds.has(node.id) || !Number.isFinite(node.ratio) || node.ratio <= 0 || node.ratio >= 1)
      throw new Error("Invalid session panel split.");
    splitIds.add(node.id);
    validateNode(node.first);
    validateNode(node.second);
  }
  if (saved.layout.root) validateNode(saved.layout.root);
  if (leaves.size !== groupIds.size || (groupIds.size === 0 && saved.layout.root !== null))
    throw new Error("Session panel tree does not match groups.");
  for (const rect of getPanelGeometry(saved.layout).groups) {
    if (
      ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
      rect.width <= 0 ||
      rect.height <= 0 ||
      rect.x < 0 ||
      rect.y < 0 ||
      rect.x + rect.width > 1 + Number.EPSILON ||
      rect.y + rect.height > 1 + Number.EPSILON
    )
      throw new Error("Invalid session panel geometry.");
  }
  return saved;
}

function snapshotNode(node: PanelNode): PanelNode {
  return node.type === "group"
    ? { type: "group", groupId: node.groupId }
    : {
        type: "split",
        id: node.id,
        axis: node.axis,
        ratio: node.ratio,
        first: snapshotNode(node.first),
        second: snapshotNode(node.second),
      };
}
// Persist only view identities; drafts and conversation content belong to their own stores.
function snapshot(state: PanelState): PanelState {
  return {
    version: 2,
    enabled: state.enabled,
    linkMode: state.linkMode,
    newPanelSide: state.newPanelSide,
    markdownOpen: state.markdownOpen,
    recentGroupIds: state.recentGroupIds,
    layout: {
      version: 2,
      focusedGroupId: state.layout.focusedGroupId,
      root: state.layout.root ? snapshotNode(state.layout.root) : null,
      groups: state.layout.groups.map((group) => ({
        id: group.id,
        activeTabId: group.activeTabId,
        tabs: group.tabs.map((tab) => ({
          id: tab.id,
          threadRef: {
            environmentId: tab.threadRef.environmentId,
            threadId: tab.threadRef.threadId,
          },
          ...(tab.file ? { file: { relativePath: tab.file.relativePath } } : {}),
        })),
      })),
    },
  };
}

export function createSessionPanelStore({
  storage,
}: { readonly storage?: SessionPanelStorage } = {}) {
  let initial = defaultState();
  let notice: string | null = null;
  try {
    const saved = storage?.getItem(SESSION_PANEL_STORAGE_KEY);
    if (saved !== null && saved !== undefined) {
      const decoded = decodeSavedState(saved);
      initial = {
        ...decoded,
        newPanelSide: decoded.newPanelSide ?? "right",
        markdownOpen: decoded.markdownOpen === "panel" ? "panel" : "window",
        recentGroupIds: orderRecency(decoded.recentGroupIds ?? [], decoded.layout),
      };
    }
  } catch (error) {
    notice = "Saved session panels could not be restored. The panel layout was reset.";
    console.error(notice, error);
  }

  return createStore<SessionPanelState>()((set, get) => {
    function commit(next: Partial<PanelState>) {
      const state = { ...get(), ...next };
      let nextNotice = state.notice;
      if (storage) {
        try {
          storage.setItem(SESSION_PANEL_STORAGE_KEY, JSON.stringify(snapshot(state)));
          nextNotice = null;
        } catch (error) {
          nextNotice =
            "Session panel changes could not be saved. They remain available in this window.";
          console.error(nextNotice, error);
        }
      }
      set({ ...next, notice: nextNotice });
    }
    function updateLayout(next: SessionPanelLayout) {
      if (next !== get().layout)
        commit({ layout: next, recentGroupIds: orderRecency(get().recentGroupIds, next) });
    }
    function reuseGroupId(source?: string) {
      const { recentGroupIds, layout } = get();
      return recentGroupIds.findLast((id) => id !== layout.focusedGroupId && id !== source);
    }
    return {
      ...initial,
      notice,
      flash: null,
      clearFlash: (id) => {
        if (get().flash?.id === id) set({ flash: null });
      },
      pendingPlacement: null,
      reuseGroupId,
      setPendingPlacement: (pendingPlacement) => set({ pendingPlacement }),
      setEnabled: (enabled) => {
        if (enabled !== get().enabled) commit({ enabled });
      },
      setLinkMode: (linkMode) => {
        if (linkMode !== get().linkMode) commit({ linkMode });
      },
      setNewPanelSide: (newPanelSide) => {
        if (newPanelSide !== get().newPanelSide) commit({ newPanelSide });
      },
      setMarkdownOpen: (markdownOpen) => {
        if (markdownOpen !== get().markdownOpen) commit({ markdownOpen });
      },
      adoptCurrentSession: (threadRef) => {
        if (get().enabled && get().layout.groups.length === 0)
          get().openSession(threadRef, "panel");
      },
      openSession: (threadRef, mode, { flash = false } = {}) => {
        const holder = groupHolding(get().layout, (tab) => holdsThread(tab, threadRef));
        updateLayout(
          openSession(
            get().layout,
            threadRef,
            mode,
            { groupId: SecureRandom.uuidV4Unsafe(), tabId: SecureRandom.uuidV4Unsafe() },
            { side: get().newPanelSide, reuseGroupId: reuseGroupId() },
          ),
        );
        if (flash && holder !== undefined && get().enabled)
          set({ flash: { groupId: holder, id: (get().flash?.id ?? 0) + 1 } });
      },
      openFile: (threadRef, relativePath) =>
        updateLayout(
          openFile(
            get().layout,
            threadRef,
            { relativePath },
            { groupId: SecureRandom.uuidV4Unsafe(), tabId: SecureRandom.uuidV4Unsafe() },
            { side: get().newPanelSide, reuseGroupId: reuseGroupId() },
          ),
        ),
      closeGroup: (groupId) => updateLayout(closeGroup(get().layout, groupId)),
      closeTab: (tabId) => updateLayout(closeTab(get().layout, tabId)),
      movePanel: (source, target, mode) =>
        updateLayout(movePanel(get().layout, source, target, mode)),
      dockPanel: (source, target, side, scope) =>
        updateLayout(
          dockPanel(get().layout, source, target, side, SecureRandom.uuidV4Unsafe(), scope),
        ),
      dockTab: (tab, target, side, index, scope) =>
        updateLayout(
          dockTab(
            get().layout,
            tab,
            target,
            side,
            { groupId: SecureRandom.uuidV4Unsafe(), splitId: SecureRandom.uuidV4Unsafe() },
            index,
            scope,
            reuseGroupId(groupHolding(get().layout, (candidate) => candidate.id === tab)),
          ),
        ),
      dockSession: (threadRef, target, side, index, scope) =>
        updateLayout(
          dockSession(
            get().layout,
            threadRef,
            target,
            side,
            {
              groupId: SecureRandom.uuidV4Unsafe(),
              tabId: SecureRandom.uuidV4Unsafe(),
              splitId: SecureRandom.uuidV4Unsafe(),
            },
            index,
            scope,
            reuseGroupId(groupHolding(get().layout, (tab) => holdsThread(tab, threadRef))),
          ),
        ),
      moveTab: (tab, target, index) => updateLayout(moveTab(get().layout, tab, target, index)),
      resizeSplit: (id, ratio) => {
        if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
          const notice = "Session panel split sizes must be finite fractions between zero and one.";
          console.error(notice);
          set({ notice });
          return;
        }
        updateLayout(resizeSplit(get().layout, id, ratio));
      },
      focusGroup: (groupId) => {
        const group = get().layout.groups.find((candidate) => candidate.id === groupId);
        if (group) get().selectTab(group.id, group.activeTabId);
      },
      selectTab: (groupId, tabId) => {
        const tab = get()
          .layout.groups.find((group) => group.id === groupId)
          ?.tabs.find((candidate) => candidate.id === tabId);
        if (tab?.file) updateLayout(focusTab(get().layout, groupId, tabId));
        else if (tab) get().openSession(tab.threadRef, "panel");
      },
    };
  });
}

export type SessionPanelStore = ReturnType<typeof createSessionPanelStore>;
export const sessionPanelStore = createSessionPanelStore(
  typeof window === "undefined"
    ? {}
    : {
        storage: {
          getItem: (key) => window.localStorage.getItem(key),
          setItem: (key, value) => window.localStorage.setItem(key, value),
        },
      },
);
