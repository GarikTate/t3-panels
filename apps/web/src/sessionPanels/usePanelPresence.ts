import type { ScopedThreadRef } from "@t3tools/contracts";
import { useStore } from "zustand";

import { holdsThread } from "./layout";
import { sessionPanelsAvailable } from "./openSession";
import { type SessionPanelState, sessionPanelStore } from "./store";

export type PanelPresence = "focused" | "visible" | null;

/** Returns a string so a row re-renders only when its own presence changes. */
export function usePanelPresence(threadRef: ScopedThreadRef): PanelPresence {
  return useStore(sessionPanelStore, (state): PanelPresence => {
    if (!state.enabled || !sessionPanelsAvailable()) return null;
    let visible = false;
    for (const group of state.layout.groups) {
      const active = group.tabs.find((tab) => tab.id === group.activeTabId);
      if (!active || !holdsThread(active, threadRef)) continue;
      if (group.id === state.layout.focusedGroupId) return "focused";
      visible = true;
    }
    return visible ? "visible" : null;
  });
}

/**
 * The sidebar's panel rows: each panel's shown chat, and the focused panel's chat. `focused` is
 * undefined when no panel is focused (the route decides) and null for a focused file panel (.32).
 */
export function sidebarPanelRows(state: SessionPanelState, panelsEnabled: boolean) {
  if (!panelsEnabled) return { displayed: [], focused: undefined };
  const displayed: Array<{ readonly groupId: string; readonly threadRef: ScopedThreadRef }> = [];
  let focused: ScopedThreadRef | null | undefined;
  for (const group of state.layout.groups) {
    const tab = group.tabs.find((candidate) => candidate.id === group.activeTabId);
    if (!tab) continue;
    if (group.id === state.layout.focusedGroupId) focused = tab.file ? null : tab.threadRef;
    if (!tab.file) displayed.push({ groupId: group.id, threadRef: tab.threadRef });
  }
  return { displayed, focused };
}

/** Sidebar row fill and left stripe for a thread shown in a panel. Colors are theme roles. */
export const PANEL_ROW_CLASS_NAME = {
  focused:
    "bg-sidebar-panel-focused before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-0.75 before:bg-sidebar-panel-focused-stripe before:content-['']",
  visible:
    "bg-sidebar-panel-visible before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-0.75 before:bg-sidebar-panel-visible-stripe before:content-['']",
} as const;
