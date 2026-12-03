import type { ScopedThreadRef } from "@t3tools/contracts";

/** A Markdown file opened from a chat (.32); the tab's `threadRef` is that chat, for its workspace. */
export interface PanelFile {
  readonly relativePath: string;
}

export interface PanelTab {
  readonly id: string;
  readonly threadRef: ScopedThreadRef;
  readonly file?: PanelFile | undefined;
}

/** True for the chat tab of `threadRef`; a file tab only borrows its chat's ref. */
export const holdsThread = (tab: PanelTab, threadRef: ScopedThreadRef) =>
  tab.file === undefined &&
  tab.threadRef.environmentId === threadRef.environmentId &&
  tab.threadRef.threadId === threadRef.threadId;

export interface PanelGroup {
  readonly id: string;
  readonly tabs: ReadonlyArray<PanelTab>;
  readonly activeTabId: string;
}

export type PanelNode =
  | { readonly type: "group"; readonly groupId: string }
  | {
      readonly type: "split";
      readonly id: string;
      readonly axis: "horizontal" | "vertical";
      readonly ratio: number;
      readonly first: PanelNode;
      readonly second: PanelNode;
    };
export type DockSide = "left" | "right" | "top" | "bottom" | "center";
export type DockScope = "panel" | "workspace";

export interface SessionPanelLayout {
  readonly version: 2;
  readonly groups: ReadonlyArray<PanelGroup>;
  readonly focusedGroupId: string | null;
  readonly root: PanelNode | null;
}

const MAX_PANEL_COLUMNS = 6;
const MAX_PANEL_ROWS = 3;
export const MAX_PANELS = MAX_PANEL_COLUMNS * MAX_PANEL_ROWS;
export type NewPanelSide = "right" | "left";
/** Where a new panel goes, and which panel to reuse once the workspace holds `MAX_PANELS`. */
export interface PanelPlacement {
  readonly side?: NewPanelSide;
  readonly reuseGroupId?: string | undefined;
}

export function emptyLayout(): SessionPanelLayout {
  return { version: 2, groups: [], focusedGroupId: null, root: null };
}

const leaf = (groupId: string): PanelNode => ({ type: "group", groupId });
function axisNodes(node: PanelNode, axis: "horizontal" | "vertical"): ReadonlyArray<PanelNode> {
  return node.type === "split" && node.axis === axis
    ? [...axisNodes(node.first, axis), ...axisNodes(node.second, axis)]
    : [node];
}
function equalize(node: PanelNode, axis: "horizontal" | "vertical"): PanelNode {
  if (node.type === "group" || node.axis !== axis) return node;
  const firstCount = axisNodes(node.first, axis).length;
  const secondCount = axisNodes(node.second, axis).length;
  return {
    ...node,
    ratio: firstCount / (firstCount + secondCount),
    first: equalize(node.first, axis),
    second: equalize(node.second, axis),
  };
}
function removeNode(node: PanelNode, groupId: string): PanelNode | null {
  if (node.type === "group") return node.groupId === groupId ? null : node;
  const first = removeNode(node.first, groupId);
  const second = removeNode(node.second, groupId);
  if (first === node.first && second === node.second) return node;
  if (!first) return second;
  if (!second) return first;
  const result = { ...node, first, second };
  return axisNodes(node, node.axis).length !== axisNodes(result, node.axis).length
    ? equalize(result, node.axis)
    : result;
}
function replaceNode(node: PanelNode, targetGroupId: string, replacement: PanelNode): PanelNode {
  if (node.type === "group") return node.groupId === targetGroupId ? replacement : node;
  const first = replaceNode(node.first, targetGroupId, replacement);
  const second = replaceNode(node.second, targetGroupId, replacement);
  if (first === node.first && second === node.second) return node;
  const result = { ...node, first, second };
  return axisNodes(result, node.axis).length !== axisNodes(node, node.axis).length
    ? equalize(result, node.axis)
    : result;
}
function splitBeside(
  root: PanelNode,
  source: PanelNode,
  targetGroupId: string,
  side: Exclude<DockSide, "center">,
  id: string,
  scope: DockScope = "panel",
): PanelNode {
  const before = side === "left" || side === "top";
  const axis = side === "left" || side === "right" ? "horizontal" : "vertical";
  const target = scope === "workspace" ? root : leaf(targetGroupId);
  const split: PanelNode = {
    type: "split",
    id,
    axis,
    ratio: 0.5,
    first: before ? source : target,
    second: before ? target : source,
  };
  return scope === "workspace" ? equalize(split, axis) : replaceNode(root, targetGroupId, split);
}
function replaceSubtree(node: PanelNode, target: PanelNode, replacement: PanelNode): PanelNode {
  if (node === target) return replacement;
  if (node.type === "group") return node;
  const first = replaceSubtree(node.first, target, replacement);
  const second = replaceSubtree(node.second, target, replacement);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}
const groupCount = (node: PanelNode): number =>
  node.type === "group" ? 1 : groupCount(node.first) + groupCount(node.second);
/** Until there are six columns a new panel is a column at `side`; then it stacks into the edge-most column with room. */
function appendPanel(layout: SessionPanelLayout, groupId: string, side: NewPanelSide): PanelNode {
  const panel = leaf(groupId);
  if (!layout.root) return panel;
  const id = `${groupId}:split`;
  const pair = (axis: "horizontal" | "vertical", existing: PanelNode): PanelNode => ({
    type: "split",
    id,
    axis,
    ratio: 0.5,
    first: side === "right" ? existing : panel,
    second: side === "right" ? panel : existing,
  });
  const columns = axisNodes(layout.root, "horizontal");
  if (columns.length < MAX_PANEL_COLUMNS)
    return equalize(pair("horizontal", layout.root), "horizontal");
  const column = (side === "right" ? columns.toReversed() : columns).find(
    (candidate) => groupCount(candidate) < MAX_PANEL_ROWS,
  )!;
  return replaceSubtree(layout.root, column, equalize(pair("vertical", column), "vertical"));
}
/** Shows `threadRef` (or its `file`) in the group's active tab and focuses it; unchanged when the group is missing. */
function replaceActiveThread(
  layout: SessionPanelLayout,
  groupId: string | null | undefined,
  threadRef: ScopedThreadRef,
  file?: PanelFile | undefined,
): SessionPanelLayout {
  const target = layout.groups.find((group) => group.id === groupId);
  if (!target) return layout;
  return {
    ...layout,
    focusedGroupId: target.id,
    groups: layout.groups.map((group) =>
      group !== target
        ? group
        : {
            ...group,
            tabs: group.tabs.map((tab) =>
              tab.id === group.activeTabId
                ? { id: tab.id, threadRef, ...(file ? { file } : {}) }
                : tab,
            ),
          },
    ),
  };
}

export function openSession(
  layout: SessionPanelLayout,
  threadRef: ScopedThreadRef,
  mode: "replace" | "panel" | "tab",
  ids: { readonly groupId: string; readonly tabId: string },
  placement: PanelPlacement = {},
): SessionPanelLayout {
  for (const group of layout.groups) {
    const existing = group.tabs.find((tab) => holdsThread(tab, threadRef));
    if (!existing) continue;
    if (layout.focusedGroupId === group.id && group.activeTabId === existing.id) return layout;
    return {
      ...layout,
      focusedGroupId: group.id,
      groups: layout.groups.map((candidate) =>
        candidate.id === group.id ? { ...candidate, activeTabId: existing.id } : candidate,
      ),
    };
  }
  const tab = { id: ids.tabId, threadRef };
  if (mode === "panel" || layout.groups.length === 0) {
    if (layout.groups.length >= MAX_PANELS)
      return replaceActiveThread(layout, placement.reuseGroupId, threadRef);
    return {
      ...layout,
      groups: [...layout.groups, { id: ids.groupId, tabs: [tab], activeTabId: tab.id }],
      focusedGroupId: ids.groupId,
      root: appendPanel(layout, ids.groupId, placement.side ?? "right"),
    };
  }
  if (mode === "replace") return replaceActiveThread(layout, layout.focusedGroupId, threadRef);
  return {
    ...layout,
    groups: layout.groups.map((group) =>
      group.id !== layout.focusedGroupId
        ? group
        : { ...group, tabs: [...group.tabs, tab], activeTabId: tab.id },
    ),
  };
}

/** Focuses the file's panel, or opens it as a new panel like `openSession(..., "panel")` (.32). */
export function openFile(
  layout: SessionPanelLayout,
  threadRef: ScopedThreadRef,
  file: PanelFile,
  ids: { readonly groupId: string; readonly tabId: string },
  placement: PanelPlacement = {},
): SessionPanelLayout {
  for (const group of layout.groups) {
    const existing = group.tabs.find(
      (tab) =>
        tab.file?.relativePath === file.relativePath &&
        tab.threadRef.environmentId === threadRef.environmentId &&
        tab.threadRef.threadId === threadRef.threadId,
    );
    if (existing) return focusTab(layout, group.id, existing.id);
  }
  if (layout.groups.length >= MAX_PANELS)
    return replaceActiveThread(layout, placement.reuseGroupId, threadRef, file);
  const tab = { id: ids.tabId, threadRef, file };
  return {
    ...layout,
    groups: [...layout.groups, { id: ids.groupId, tabs: [tab], activeTabId: tab.id }],
    focusedGroupId: ids.groupId,
    root: appendPanel(layout, ids.groupId, placement.side ?? "right"),
  };
}

export function focusTab(
  layout: SessionPanelLayout,
  groupId: string,
  tabId: string,
): SessionPanelLayout {
  const group = layout.groups.find((candidate) => candidate.id === groupId);
  if (!group?.tabs.some((tab) => tab.id === tabId)) return layout;
  if (layout.focusedGroupId === groupId && group.activeTabId === tabId) return layout;
  return {
    ...layout,
    focusedGroupId: groupId,
    groups: layout.groups.map((candidate) =>
      candidate === group ? { ...candidate, activeTabId: tabId } : candidate,
    ),
  };
}

export function movePanel(
  layout: SessionPanelLayout,
  sourceGroupId: string,
  targetGroupId: string,
  mode: "insert" | "swap" = "insert",
): SessionPanelLayout {
  const slots = getPanelGeometry(layout).groups.toSorted((a, b) => a.x - b.x || a.y - b.y);
  const sourceIndex = slots.findIndex((slot) => slot.groupId === sourceGroupId);
  const targetIndex = slots.findIndex((slot) => slot.groupId === targetGroupId);
  if (!layout.root || sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex)
    return layout;
  const orderedIds = slots.map((slot) => slot.groupId);
  if (mode === "swap") {
    orderedIds[sourceIndex] = targetGroupId;
    orderedIds[targetIndex] = sourceGroupId;
  } else {
    orderedIds.splice(sourceIndex, 1);
    orderedIds.splice(targetIndex, 0, sourceGroupId);
  }
  const replacements = new Map(slots.map((slot, index) => [slot.groupId, orderedIds[index]!]));
  function reassign(node: PanelNode): PanelNode {
    if (node.type === "group") {
      const groupId = replacements.get(node.groupId)!;
      return groupId === node.groupId ? node : { ...node, groupId };
    }
    const first = reassign(node.first);
    const second = reassign(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  }
  return { ...layout, root: reassign(layout.root), focusedGroupId: sourceGroupId };
}

export function dockPanel(
  layout: SessionPanelLayout,
  sourceGroupId: string,
  targetGroupId: string,
  side: DockSide,
  splitId: string,
  scope: DockScope = "panel",
): SessionPanelLayout {
  const source = layout.groups.find((group) => group.id === sourceGroupId);
  const target = layout.groups.find((group) => group.id === targetGroupId);
  if (
    !source ||
    !target ||
    !layout.root ||
    layout.groups.length === 1 ||
    (source === target && (scope === "panel" || side === "center"))
  )
    return layout;
  if (side !== "center") {
    const geometry = getPanelGeometry(layout).groups;
    const a = geometry.find((group) => group.groupId === sourceGroupId)!;
    const b = geometry.find((group) => group.groupId === targetGroupId)!;
    const near = (first: number, second: number) => Math.abs(first - second) < 1e-9;
    if (scope === "workspace") {
      const atEdge =
        side === "left" || side === "right"
          ? near(a.y, 0) &&
            near(a.height, 1) &&
            near(side === "left" ? a.x : a.x + a.width, side === "left" ? 0 : 1)
          : near(a.x, 0) &&
            near(a.width, 1) &&
            near(side === "top" ? a.y : a.y + a.height, side === "top" ? 0 : 1);
      if (atEdge) return layout;
    }
    const beside =
      side === "left" || side === "right"
        ? near(a.y, b.y) &&
          near(a.height, b.height) &&
          (side === "left" ? near(a.x + a.width, b.x) : near(b.x + b.width, a.x))
        : near(a.x, b.x) &&
          near(a.width, b.width) &&
          (side === "top" ? near(a.y + a.height, b.y) : near(b.y + b.height, a.y));
    if (scope === "panel" && beside) return layout;
  }
  const root = removeNode(layout.root, source.id)!;
  if (side === "center")
    return {
      ...layout,
      root,
      focusedGroupId: target.id,
      groups: layout.groups.flatMap((group) =>
        group.id === source.id
          ? []
          : group.id === target.id
            ? [{ ...group, tabs: [...group.tabs, ...source.tabs], activeTabId: source.activeTabId }]
            : [group],
      ),
    };
  return {
    ...layout,
    root: splitBeside(root, leaf(source.id), target.id, side, splitId, scope),
    focusedGroupId: source.id,
  };
}

export function moveTab(
  layout: SessionPanelLayout,
  tabId: string,
  targetGroupId: string,
  index?: number,
): SessionPanelLayout {
  const source = layout.groups.find((group) => group.tabs.some((tab) => tab.id === tabId));
  const target = layout.groups.find((group) => group.id === targetGroupId);
  if (
    !source ||
    !target ||
    (source === target && index === undefined) ||
    (index !== undefined && !Number.isInteger(index))
  )
    return layout;
  const tab = source.tabs.find((candidate) => candidate.id === tabId)!;
  const remaining = source.tabs.filter((candidate) => candidate.id !== tabId);
  const tabs = [...(source === target ? remaining : target.tabs)];
  tabs.splice(Math.max(0, Math.min(index ?? tabs.length, tabs.length)), 0, tab);
  if (source === target && tabs.every((candidate, position) => candidate === source.tabs[position]))
    return layout;
  return {
    ...layout,
    focusedGroupId: target.id,
    root:
      remaining.length === 0 && source !== target
        ? removeNode(layout.root!, source.id)
        : layout.root,
    groups: layout.groups.flatMap((group) =>
      group.id === target.id
        ? [{ ...group, tabs, activeTabId: tab.id }]
        : group.id !== source.id
          ? [group]
          : remaining.length === 0
            ? []
            : [
                {
                  ...group,
                  tabs: remaining,
                  activeTabId: group.activeTabId === tabId ? remaining[0]!.id : group.activeTabId,
                },
              ],
    ),
  };
}

export function dockTab(
  layout: SessionPanelLayout,
  tabId: string,
  targetGroupId: string,
  side: DockSide,
  ids: { readonly groupId: string; readonly splitId: string },
  index?: number,
  scope: DockScope = "panel",
  reuseGroupId?: string | null,
): SessionPanelLayout {
  if (side === "center") return moveTab(layout, tabId, targetGroupId, index);
  const source = layout.groups.find((group) => group.tabs.some((tab) => tab.id === tabId));
  if (!source || !layout.groups.some((group) => group.id === targetGroupId)) return layout;
  if (source.tabs.length === 1)
    return dockPanel(layout, source.id, targetGroupId, side, ids.splitId, scope);
  const tab = source.tabs.find((candidate) => candidate.id === tabId)!;
  if (layout.groups.length >= MAX_PANELS)
    return reuseGroupId === source.id || !layout.groups.some((group) => group.id === reuseGroupId)
      ? layout
      : replaceActiveThread(closeTab(layout, tabId), reuseGroupId, tab.threadRef, tab.file);
  const remaining = source.tabs.filter((candidate) => candidate.id !== tabId);
  return {
    ...layout,
    focusedGroupId: ids.groupId,
    root: splitBeside(layout.root!, leaf(ids.groupId), targetGroupId, side, ids.splitId, scope),
    groups: [
      ...layout.groups.map((group) =>
        group === source
          ? {
              ...group,
              tabs: remaining,
              activeTabId: group.activeTabId === tabId ? remaining[0]!.id : group.activeTabId,
            }
          : group,
      ),
      { id: ids.groupId, tabs: [tab], activeTabId: tab.id },
    ],
  };
}

export function dockSession(
  layout: SessionPanelLayout,
  threadRef: ScopedThreadRef,
  targetGroupId: string,
  side: DockSide,
  ids: { readonly groupId: string; readonly tabId: string; readonly splitId: string },
  index?: number,
  scope: DockScope = "panel",
  reuseGroupId?: string | null,
): SessionPanelLayout {
  if (layout.groups.length === 0) return openSession(layout, threadRef, "panel", ids);
  const target = layout.groups.find((group) => group.id === targetGroupId);
  if (!target || (side === "center" && index !== undefined && !Number.isInteger(index)))
    return layout;
  for (const group of layout.groups) {
    const existing = group.tabs.find((tab) => holdsThread(tab, threadRef));
    if (!existing) continue;
    const docked = dockTab(
      layout,
      existing.id,
      targetGroupId,
      side,
      ids,
      index,
      scope,
      reuseGroupId,
    );
    return group === target && side === "center"
      ? openSession(docked, threadRef, "tab", ids)
      : docked;
  }
  const tab = { id: ids.tabId, threadRef };
  if (side === "center") {
    const tabs = [...target.tabs];
    tabs.splice(Math.max(0, Math.min(index ?? tabs.length, tabs.length)), 0, tab);
    return {
      ...layout,
      focusedGroupId: target.id,
      groups: layout.groups.map((group) =>
        group === target ? { ...group, tabs, activeTabId: tab.id } : group,
      ),
    };
  }
  if (layout.groups.length >= MAX_PANELS)
    return replaceActiveThread(layout, reuseGroupId, threadRef);
  return {
    ...layout,
    focusedGroupId: ids.groupId,
    root: splitBeside(layout.root!, leaf(ids.groupId), target.id, side, ids.splitId, scope),
    groups: [...layout.groups, { id: ids.groupId, tabs: [tab], activeTabId: tab.id }],
  };
}

export function closeGroup(layout: SessionPanelLayout, groupId: string): SessionPanelLayout {
  const source = layout.groups.find((group) => group.id === groupId);
  if (!source) return layout;
  const ordered = getPanelGeometry(layout).groups.map((group) => group.groupId);
  const index = ordered.indexOf(groupId);
  const adjacent = ordered[index + 1] ?? ordered[index - 1] ?? null;
  return {
    ...layout,
    groups: layout.groups.filter((group) => group !== source),
    root: removeNode(layout.root!, groupId),
    focusedGroupId: layout.focusedGroupId === groupId ? adjacent : layout.focusedGroupId,
  };
}

export function closeTab(layout: SessionPanelLayout, tabId: string): SessionPanelLayout {
  const source = layout.groups.find((group) => group.tabs.some((tab) => tab.id === tabId));
  if (!source) return layout;
  if (source.tabs.length === 1) return closeGroup(layout, source.id);
  const remaining = source.tabs.filter((tab) => tab.id !== tabId);
  return {
    ...layout,
    groups: layout.groups.map((group) =>
      group !== source
        ? group
        : {
            ...group,
            tabs: remaining,
            activeTabId: group.activeTabId === tabId ? remaining[0]!.id : group.activeTabId,
          },
    ),
  };
}

export function resizeSplit(
  layout: SessionPanelLayout,
  splitId: string,
  ratio: number,
): SessionPanelLayout {
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1 || !layout.root) return layout;
  function resize(node: PanelNode): PanelNode {
    if (node.type === "group") return node;
    if (node.id === splitId) return node.ratio === ratio ? node : { ...node, ratio };
    const first = resize(node.first);
    const second = resize(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  }
  const root = resize(layout.root);
  return root === layout.root ? layout : { ...layout, root };
}

function minimumSize(node: PanelNode): { minWidth: number; minHeight: number } {
  if (node.type === "group") return { minWidth: 360, minHeight: 300 };
  const first = minimumSize(node.first);
  const second = minimumSize(node.second);
  return {
    minWidth:
      node.axis === "horizontal"
        ? Math.max(first.minWidth / node.ratio, second.minWidth / (1 - node.ratio))
        : Math.max(first.minWidth, second.minWidth),
    minHeight:
      node.axis === "vertical"
        ? Math.max(first.minHeight / node.ratio, second.minHeight / (1 - node.ratio))
        : Math.max(first.minHeight, second.minHeight),
  };
}
export function getPanelGeometry(layout: SessionPanelLayout) {
  const groups: Array<{ groupId: string; x: number; y: number; width: number; height: number }> =
    [];
  const splits: Array<{
    id: string;
    axis: "horizontal" | "vertical";
    ratio: number;
    x: number;
    y: number;
    width: number;
    height: number;
    minFirst: number;
    minSecond: number;
  }> = [];
  function visit(node: PanelNode, x: number, y: number, width: number, height: number) {
    if (node.type === "group") {
      groups.push({ groupId: node.groupId, x, y, width, height });
      return;
    }
    const horizontal = node.axis === "horizontal";
    const firstMinimum = minimumSize(node.first);
    const secondMinimum = minimumSize(node.second);
    splits.push({
      id: node.id,
      axis: node.axis,
      ratio: node.ratio,
      x,
      y,
      width,
      height,
      minFirst: horizontal ? firstMinimum.minWidth : firstMinimum.minHeight,
      minSecond: horizontal ? secondMinimum.minWidth : secondMinimum.minHeight,
    });
    visit(
      node.first,
      x,
      y,
      horizontal ? width * node.ratio : width,
      horizontal ? height : height * node.ratio,
    );
    visit(
      node.second,
      horizontal ? x + width * node.ratio : x,
      horizontal ? y : y + height * node.ratio,
      horizontal ? width * (1 - node.ratio) : width,
      horizontal ? height : height * (1 - node.ratio),
    );
  }
  if (layout.root) visit(layout.root, 0, 0, 1, 1);
  return {
    groups,
    splits,
    ...(layout.root ? minimumSize(layout.root) : { minWidth: 0, minHeight: 0 }),
  };
}
