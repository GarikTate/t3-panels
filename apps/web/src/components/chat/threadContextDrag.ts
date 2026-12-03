import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { type RefObject, useEffect, useEffectEvent, useSyncExternalStore } from "react";
import type { DockScope, DockSide } from "../../sessionPanels/layout";
import { workspaceDockTarget } from "../../sessionPanels/workspaceDockTarget";

import type { ThreadContextDropRef } from "./threadContextDrop.logic";

export const THREAD_CONTEXT_DROP_EVENT = "t3-thread-context-drop";
export const SESSION_PANEL_DROP_EVENT = "t3-session-panel-drop";

export interface SessionPanelDropTarget {
  readonly groupId: string;
  readonly side: DockSide;
  readonly index?: number;
  readonly scope?: DockScope;
}

export interface SessionPanelDrop {
  readonly threadRef: ScopedThreadRef;
  readonly target: SessionPanelDropTarget;
}

export function useThreadContextDrop(
  targetRef: RefObject<EventTarget | null>,
  environmentId: EnvironmentId,
  targetKey: string,
  onDrop: (refs: ReadonlyArray<ThreadContextDropRef>, isActive: () => boolean) => void,
) {
  const handleDrop = useEffectEvent(onDrop);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the target element to thread-context drop events and marks old drops inactive
  useEffect(() => {
    const target = targetRef.current;
    if (!target) return;
    let active = true;
    const listener = (event: Event) =>
      handleDrop((event as CustomEvent<ReadonlyArray<ThreadContextDropRef>>).detail, () => active);
    target.addEventListener(THREAD_CONTEXT_DROP_EVENT, listener);
    return () => {
      active = false;
      target.removeEventListener(THREAD_CONTEXT_DROP_EVENT, listener);
    };
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new environment or target ends the previous listener, so isActive reports false to drops still in flight for it.
    environmentId,
    targetKey,
    targetRef,
  ]);
}

const DROP_TARGET_ATTRIBUTE = "data-thread-context-drop";
const DROP_OVER_ATTRIBUTE = "data-thread-context-over";
const PANEL_DROP_TARGET_ATTRIBUTE = "data-session-panel-drop";

export interface ThreadContextDragGhost {
  readonly x: number;
  readonly y: number;
  readonly title: string;
  readonly count: number;
  readonly threadRef?: ScopedThreadRef;
  readonly panelTarget?: SessionPanelDropTarget;
}

let ghost: ThreadContextDragGhost | null = null;
const listeners = new Set<() => void>();

function setGhost(next: ThreadContextDragGhost | null) {
  if (ghost === next) return;
  ghost = next;
  for (const listener of listeners) listener();
}

export function useThreadContextDragGhost(): ThreadContextDragGhost | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => ghost,
    () => null,
  );
}

let overTarget: HTMLElement | null = null;

function findDropTarget(point: { x: number; y: number }): HTMLElement | null {
  const element = document.elementFromPoint(point.x, point.y);
  if (element?.closest('[data-session-panel-divider], [data-slot="sidebar-rail"]')) {
    const panel = document
      .elementsFromPoint(point.x, point.y)
      .map((candidate) => candidate.closest<HTMLElement>(`[${PANEL_DROP_TARGET_ATTRIBUTE}]`))
      .find((candidate) => candidate !== null);
    if (panel) return panel;
  }
  return (
    element?.closest<HTMLElement>(`[${PANEL_DROP_TARGET_ATTRIBUTE}]`) ??
    element?.closest<HTMLElement>(`[${DROP_TARGET_ATTRIBUTE}]`) ??
    null
  );
}

export function isSessionPanelDropTarget(point: { x: number; y: number }): boolean {
  return findDropTarget(point)?.hasAttribute(PANEL_DROP_TARGET_ATTRIBUTE) ?? false;
}

function panelDropTarget(
  point: { x: number; y: number },
  element: HTMLElement | null,
): SessionPanelDropTarget | undefined {
  const groupId = element?.getAttribute(PANEL_DROP_TARGET_ATTRIBUTE);
  if (groupId === null || groupId === undefined) return undefined;
  const workspaceTarget = workspaceDockTarget(element, point, groupId);
  if (workspaceTarget) return workspaceTarget;
  const tab = document
    .elementFromPoint(point.x, point.y)
    ?.closest<HTMLElement>("[data-session-panel-tab-index]");
  if (tab && element?.contains(tab)) {
    const bounds = tab.getBoundingClientRect();
    return {
      groupId,
      side: "center",
      index:
        Number(tab.getAttribute("data-session-panel-tab-index")) +
        Number(point.x > bounds.left + bounds.width / 2),
    };
  }
  const header = element?.querySelector<HTMLElement>("[data-session-panel-header]");
  if (header) {
    const bounds = header.getBoundingClientRect();
    if (
      point.x >= bounds.left &&
      point.x <= bounds.right &&
      point.y >= bounds.top &&
      point.y <= bounds.bottom
    ) {
      return {
        groupId,
        side: "center",
        index: header.querySelectorAll("[data-session-panel-tab-index]").length,
      };
    }
  }
  const bounds = element!.getBoundingClientRect();
  const x = (point.x - bounds.left) / bounds.width;
  const y = (point.y - bounds.top) / bounds.height;
  return {
    groupId,
    side: !groupId
      ? "center"
      : x < 0.25
        ? "left"
        : x > 0.75
          ? "right"
          : y < 0.25
            ? "top"
            : y > 0.75
              ? "bottom"
              : "center",
  };
}

export function sessionPanelDropTargetAt(point: {
  x: number;
  y: number;
}): SessionPanelDropTarget | undefined {
  return panelDropTarget(point, findDropTarget(point));
}

export function moveThreadContextDrag(
  point: { x: number; y: number },
  label: { title: string; count: number; threadRef?: ScopedThreadRef },
) {
  const target = findDropTarget(point);
  if (target !== overTarget) {
    overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
    if (!target?.hasAttribute(PANEL_DROP_TARGET_ATTRIBUTE))
      target?.setAttribute(DROP_OVER_ATTRIBUTE, "true");
    overTarget = target;
  }
  const panelTarget = panelDropTarget(point, target);
  setGhost({ x: point.x, y: point.y, ...label, ...(panelTarget ? { panelTarget } : {}) });
}

export function endThreadContextDrag() {
  overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
  overTarget = null;
  setGhost(null);
}

export function dropThreadContext(
  point: { x: number; y: number },
  threads: ReadonlyArray<ThreadContextDropRef>,
): boolean {
  const target = findDropTarget(point);
  if (!target || threads.length === 0) return false;
  const panelTarget = panelDropTarget(point, target);
  if (panelTarget) {
    target.dispatchEvent(
      new CustomEvent<SessionPanelDrop>(SESSION_PANEL_DROP_EVENT, {
        detail: { threadRef: threads[0]!, target: panelTarget },
      }),
    );
    return true;
  }
  target.dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: threads }));
  return true;
}

export function threadContextDropTargetProps() {
  return { [DROP_TARGET_ATTRIBUTE]: "true" } as const;
}
