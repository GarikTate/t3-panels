import type { ScopedThreadRef } from "@t3tools/contracts";
import { isPopOutWindow } from "../popOut/popOutBridge";
import { type ClickLike, resolveClickOpenMode } from "./clickModel";
import { holdsThread } from "./layout";
import { type PendingPlacement, sessionPanelStore } from "./store";

/** Panels belong to this desktop client; this setting never changes server settings. */
export function sessionPanelsAvailable() {
  return typeof window !== "undefined" && window.desktopBridge !== undefined && !isPopOutWindow();
}

let navigateFocused: (() => void) | null = null;

export function registerSessionPanelNavigation(navigate: () => void) {
  navigateFocused = navigate;
  return () => {
    if (navigateFocused === navigate) navigateFocused = null;
  };
}

export function syncFocusedPanelRoute() {
  navigateFocused?.();
}

export function sessionPanelsOn() {
  return sessionPanelsAvailable() && sessionPanelStore.getState().enabled;
}

/** Closes every tab holding the session, and a panel left with none; false while panels are off. */
export function closeSessionInPanels(threadRef: ScopedThreadRef): boolean {
  if (!sessionPanelsOn()) return false;
  const state = sessionPanelStore.getState();
  const tabIds = state.layout.groups.flatMap((group) =>
    group.tabs.filter((tab) => holdsThread(tab, threadRef)).map((tab) => tab.id),
  );
  if (tabIds.length === 0) return true;
  for (const tabId of tabIds) state.closeTab(tabId);
  syncFocusedPanelRoute();
  return true;
}

/**
 * True whenever panels are on, even when the session was already focused. A session some panel
 * already holds flashes that panel; a press inside the panel itself passes `flash: false`.
 */
export function openSessionInPanels(
  threadRef: ScopedThreadRef,
  mode: "replace" | "panel" | "tab" | "link" = "link",
  { flash = true }: { readonly flash?: boolean } = {},
): boolean {
  const state = sessionPanelStore.getState();
  if (!sessionPanelsAvailable() || !state.enabled) return false;
  const actualMode = mode === "link" ? (state.linkMode === "newpanel" ? "panel" : "replace") : mode;
  const before = state.layout;
  state.openSession(threadRef, actualMode, { flash });
  const after = sessionPanelStore.getState().layout;
  const existing = after.groups.some((group) =>
    group.tabs.some((tab) => holdsThread(tab, threadRef)),
  );
  if (after !== before || existing) syncFocusedPanelRoute();
  return true;
}

/** Opens a file from `threadRef`'s chat in its own panel (.32); false while panels are off. */
export function openFileInPanels(threadRef: ScopedThreadRef, relativePath: string): boolean {
  if (!sessionPanelsOn()) return false;
  sessionPanelStore.getState().openFile(threadRef, relativePath);
  syncFocusedPanelRoute();
  return true;
}

/** False when panels are off or the click is not ours (Ctrl/Meta, non-primary button). */
export function openSessionFromClick(threadRef: ScopedThreadRef, event: ClickLike): boolean {
  if (!sessionPanelsOn()) return false;
  const mode = resolveClickOpenMode(event, sessionPanelStore.getState().linkMode);
  if (mode === null) return false;
  return openSessionInPanels(threadRef, mode);
}

/** Places the session `start` routes to; the workspace consumes the placement on that route. */
export async function startNewSessionInPanels(
  placement: PendingPlacement,
  start: () => Promise<unknown>,
): Promise<void> {
  sessionPanelStore.getState().setPendingPlacement(placement);
  try {
    await start();
  } finally {
    // Navigation resolves before React commits the route, so clear an unconsumed placement after it.
    setTimeout(() => {
      const state = sessionPanelStore.getState();
      if (state.pendingPlacement === placement) state.setPendingPlacement(null);
    }, 0);
  }
}
