import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { DEFAULT_CLIENT_SETTINGS, ThreadId } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// The routes code-split these; loading them with the file keeps their ~11s cold compile off the first test.
import "../components/ThreadRouteView";
import "./SessionPanelWorkspace";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { createSessionPanelStore, SESSION_PANEL_STORAGE_KEY, sessionPanelStore } from "./store";
import {
  DraftId,
  useComposerDraftStore,
  subscribeDraftThreadPromotion,
} from "../composerDraftStore";
import { environmentThreadShells } from "../state/threads";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { openSessionInPanels } from "./openSession";
import { SessionPanelSettings } from "./SessionPanelSettings";
import { emptyLayout, getPanelGeometry, MAX_PANELS } from "./layout";
import { clearFakeEnvironmentCache } from "../../test/environmentCache";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  dispatchedCommands,
  emitShellSnapshot,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

async function setup(name: string) {
  await page.viewport(1800, 1000);
  appAtomRegistry.reset();
  // Every test shares ENVIRONMENT_ID, so the last test's cached shell would boot stale rows that the
  // live snapshot then replaces, and the sidebar shift guard drops presses on rows that just appeared.
  await clearFakeEnvironmentCache();
  sessionPanelStore.setState({
    enabled: false,
    linkMode: "newpanel",
    newPanelSide: "right",
    recentGroupIds: [],
    notice: null,
    flash: null,
    layout: emptyLayout(),
  });
  useThreadSelectionStore.getState().clearSelection();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  return Array.from({ length: 9 }, (_, i) => threadWithHistory(`${name}-${i}`, 1));
}

const groupHolding = (threadId: string) =>
  sessionPanelStore
    .getState()
    .layout.groups.find((group) => group.tabs.some((tab) => tab.threadRef.threadId === threadId))!
    .id;

/** Eight panels in four columns of two, the grid the whole-panel drag tests measure. */
function fourByTwo(threads: Awaited<ReturnType<typeof setup>>) {
  const prepared = createSessionPanelStore();
  const ref = (index: number) => scopeThreadRef(ENVIRONMENT_ID, threads[index]!.id);
  for (let index = 0; index < 4; index++) prepared.getState().openSession(ref(index), "panel");
  for (let index = 0; index < 4; index++)
    prepared
      .getState()
      .dockSession(ref(index + 4), prepared.getState().layout.groups[index]!.id, "bottom");
  return prepared;
}

const mouse = (action: "move" | "down" | "up", x: number, y: number) =>
  act(() => commands.mouse(action, x, y));
async function beginPointerDrag(node: Element) {
  const bounds = node.getBoundingClientRect();
  await mouse("down", bounds.x + 4, bounds.y + 4);
  await mouse("move", bounds.x + 20, bounds.y + 4);
}
async function finishPointerDrag(node: Element) {
  const bounds = node.getBoundingClientRect();
  await mouse("move", bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await mouse("up", bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
}

it("closes a panel from its visible top-right X after the grip without deleting its conversation", async () => {
  const threads = await setup("visible-close");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  const view = screen.getByTestId(`session-view-${threads[1]!.id}`);
  await expect.element(view.getByTestId("composer-editor")).toBeVisible();
  expect(view.element().querySelector('button[aria-label="Close panel"]')).not.toBeNull();
  const close = view.getByRole("button", { name: "Close panel", exact: true });
  await expect.element(close).toBeVisible();
  const panelBounds = view.element().getBoundingClientRect();
  const closeBounds = close.element().getBoundingClientRect();
  const gripBounds = view
    .getByRole("button", { name: "Move panel", exact: true })
    .element()
    .getBoundingClientRect();
  expect(panelBounds.right - closeBounds.right).toBeLessThan(12);
  expect(gripBounds.right).toBeLessThanOrEqual(closeBounds.left);
  expect(view.element().querySelector('summary[aria-label="Panel actions"]')).toBeNull();
  await close.click();
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(1);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("closes individual inactive and active tabs and reflows the last tab's panel while preserving drafts", async () => {
  const threads = await setup("tab-close");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  for (const thread of threads.slice(1, 3))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "tab"));
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  await expect.element(view(2).getByTestId("composer-editor")).toBeVisible();
  await view(2).getByTestId("composer-editor").fill("closed tab draft survives");
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[3]!.id), "panel"));
  await expect.element(view(3).getByTestId("composer-editor")).toBeVisible();
  await view(3).getByTestId("composer-editor").fill("remaining panel draft survives");
  const retained = view(3).getByTestId("composer-editor").element();
  const focused = sessionPanelStore.getState().layout.focusedGroupId;
  const firstGroupId = sessionPanelStore.getState().layout.groups[0]!.id;
  const closeTab = (visible: number, closing: number) =>
    view(visible).getByRole("button", {
      name: `Close tab ${threads[closing]!.title}`,
      exact: true,
    });
  await closeTab(2, 1).click();
  expect(sessionPanelStore.getState().layout.focusedGroupId).toBe(focused);
  expect(
    sessionPanelStore.getState().layout.groups[0]!.tabs.map((tab) => tab.threadRef.threadId),
  ).toEqual([threads[0]!.id, threads[2]!.id]);
  await expect.element(view(2).getByTestId("composer-editor")).toBeVisible();
  await closeTab(2, 2).click();
  await expect.element(view(0).getByTestId("composer-editor")).toBeVisible();
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(2);
  await closeTab(0, 0).click();
  expect(sessionPanelStore.getState().layout.groups.map((group) => group.id)).not.toContain(
    firstGroupId,
  );
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(1);
  const workspace = screen.getByTestId("session-panel-workspace").element().getBoundingClientRect();
  expect(Math.abs(view(3).element().getBoundingClientRect().width - workspace.width)).toBeLessThan(
    1,
  );
  expect(view(3).getByTestId("composer-editor").element()).toBe(retained);
  await expect
    .element(view(3).getByTestId("composer-editor"))
    .toHaveTextContent("remaining panel draft survives");
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id), "tab"));
  await expect
    .element(view(2).getByTestId("composer-editor"))
    .toHaveTextContent("closed tab draft survives");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("settling a session closes its tab, then its panel, and finally leaves the workspace empty", async () => {
  const threads = await setup("settle-close");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "tab"));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id), "panel"));
  await expect
    .element(screen.getByTestId(`session-view-${threads[2]!.id}`).getByTestId("composer-editor"))
    .toBeVisible();
  const openThreadIds = () =>
    sessionPanelStore
      .getState()
      .layout.groups.map((group) => group.tabs.map((tab) => tab.threadRef.threadId));
  const settle = async (index: number) => {
    const row = document.querySelector(`[data-thread-item$="${threads[index]!.id}"]`)!;
    await userEvent.hover(row);
    await userEvent.click(row.querySelector('button[aria-label="Settle thread"]')!);
  };

  await settle(1);
  await vi.waitFor(() => expect(openThreadIds()).toEqual([[threads[0]!.id], [threads[2]!.id]]));
  // The panel's own header Settle button works like the sidebar's.
  await screen
    .getByTestId(`session-view-${threads[2]!.id}`)
    .getByRole("button", { name: "Settle thread", exact: true })
    .click();
  await vi.waitFor(() => expect(openThreadIds()).toEqual([[threads[0]!.id]]));
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[0]!.id}`),
  );
  await settle(0);
  await vi.waitFor(() => expect(openThreadIds()).toEqual([]));
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
  expect(
    dispatchedCommands()
      .filter((command) => command.type === "thread.settle")
      .map((command) => ("threadId" in command ? command.threadId : null)),
  ).toEqual([threads[1]!.id, threads[2]!.id, threads[0]!.id]);
});
function desktop() {
  const previous = window.desktopBridge;
  const menu = vi.fn().mockResolvedValue(null);
  window.desktopBridge = {
    ...previous,
    onMenuAction: () => () => {},
    getWindowZoomFactor: () => 1,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    showContextMenu: menu,
  } as NonNullable<typeof window.desktopBridge>;
  return {
    menu,
    [Symbol.dispose]() {
      if (previous) window.desktopBridge = previous;
      else delete window.desktopBridge;
      sessionPanelStore.setState({ enabled: false });
      window.localStorage.removeItem(SESSION_PANEL_STORAGE_KEY);
    },
  };
}

/** Pauses the panel flash so it stays until the next landing replaces it. */
function holdFlash() {
  const style = document.createElement("style");
  style.textContent = "[data-session-panel-flash] { animation-play-state: paused !important; }";
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it("uses real sidebar modifiers only when panels are enabled and keeps stock selection OFF", async () => {
  const threads = await setup("sidebar-panels");
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  const row = (index: number) =>
    screen.getByRole("button", { name: new RegExp(`sidebar-panels-${index}`) }).first();
  await userEvent.click(row(1), { modifiers: ["Shift"] });
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[0]!.id}`);
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(0);
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await expect.element(screen.getByTestId("session-panel-workspace")).toBeVisible();
  // Session links is New panel: plain opens a panel, Shift replaces, Alt (even with Shift) adds a tab.
  await row(1).click();
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(2));
  await userEvent.click(row(2), { modifiers: ["Alt", "Shift"] });
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(2);
  expect(sessionPanelStore.getState().layout.groups.at(-1)?.tabs).toHaveLength(2);
  await userEvent.click(row(3), { modifiers: ["Shift"] });
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[3]!.id}`),
  );
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(2);
  const beforeSelection = sessionPanelStore.getState().layout;
  await userEvent.click(row(4), { modifiers: ["Control", "Shift", "Alt"] });
  expect(sessionPanelStore.getState().layout).toBe(beforeSelection);
  expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(1);
});

it.each([
  { modifier: "Shift", groups: 2, focusedTabs: 1 },
  { modifier: "Alt", groups: 1, focusedTabs: 2 },
] as const)(
  "opens a new session from the New thread button with $modifier",
  async ({ modifier, groups, focusedTabs }) => {
    const threads = await setup(`new-button-${modifier}`);
    using _environment = installFakeEnvironment(threads, { answerProjectFiles: true });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
    );
    await router.load();
    // AppRoot owns the router.
    await using screen = await render(<AppRoot router={router} />, { router: false });
    await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
    using _desktop = desktop();
    await act(() => sessionPanelStore.getState().setEnabled(true));
    await expect.element(screen.getByTestId("session-panel-workspace")).toBeVisible();
    const originalTab = sessionPanelStore.getState().layout.groups[0]!.tabs[0];
    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: [modifier],
    });
    await vi.waitFor(() => expect(router.state.location.pathname).toMatch(/^\/draft\//));
    const draftId = DraftId.make(router.state.location.pathname.slice("/draft/".length));
    const draftThreadId = useComposerDraftStore.getState().getDraftSession(draftId)?.threadId;
    await vi.waitFor(() => {
      const { layout } = sessionPanelStore.getState();
      expect(layout.groups).toHaveLength(groups);
      const focused = layout.groups.find((group) => group.id === layout.focusedGroupId);
      expect(focused?.tabs).toHaveLength(focusedTabs);
      expect(focused?.tabs.find((tab) => tab.id === focused.activeTabId)?.threadRef.threadId).toBe(
        draftThreadId,
      );
    });
    expect(sessionPanelStore.getState().layout.groups[0]!.tabs[0]).toEqual(originalTab);
    expect(sessionPanelStore.getState().pendingPlacement).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: new RegExp(`new-button-${modifier}-3`) }).first(),
      { modifiers: ["Shift"] },
    );
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[3]!.id}`),
    );
    expect(sessionPanelStore.getState().layout.groups).toHaveLength(groups);
  },
);

it("keeps other navigation from inheriting a placement while a Shift-clicked new session starts", async () => {
  const threads = await setup("new-button-pending");
  // Project-file reads stay unanswered, so the new session never finishes starting.
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await expect.element(screen.getByTestId("session-panel-workspace")).toBeVisible();
  // A new draft now opens before the project file is read, so a Shift-click start no longer
  // stays pending here; hold its placement as a start still in flight would.
  await act(() => sessionPanelStore.getState().setPendingPlacement({ mode: "panel" }));
  expect(sessionPanelStore.getState().pendingPlacement).not.toBeNull();
  // Palette, history and link navigation route without placing the session first.
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: threads[3]!.id },
    }),
  );
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[3]!.id}`),
  );
  const { layout } = sessionPanelStore.getState();
  expect(layout.groups).toHaveLength(1);
  expect(layout.groups[0]!.tabs.map((tab) => tab.threadRef.threadId)).toEqual([threads[3]!.id]);
  expect(sessionPanelStore.getState().pendingPlacement).toBeNull();
});

// Reuse at the cap is store-tested; replacing the focused chat runs the same scroll path without 18 renders.
it("scrolls a panel into view when it is added or its chat is replaced", async () => {
  const threads = await setup("panel-scroll");
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  const workspace = screen.getByTestId("session-panel-workspace");
  await expect.element(workspace).toBeVisible();
  const scroller = workspace.element().parentElement!;
  const inView = (threadId: string) => {
    const panel = screen.getByTestId(`session-view-${threadId}`).element().getBoundingClientRect();
    const box = scroller.getBoundingClientRect();
    return panel.left >= box.left - 1 && panel.right <= box.right + 1;
  };
  for (const thread of threads.slice(1, 6))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "panel"));
  expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth);
  await vi.waitFor(() => expect(inView(threads[5]!.id)).toBe(true));
  expect(scroller.scrollLeft).toBeGreaterThan(0);
  const first = groupHolding(threads[0]!.id);
  await act(() => sessionPanelStore.getState().focusGroup(first));
  scroller.scrollLeft = scroller.scrollWidth;
  await vi.waitFor(() => expect(inView(threads[0]!.id)).toBe(false));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[6]!.id), "replace"));
  expect(sessionPanelStore.getState().layout.focusedGroupId).toBe(first);
  await vi.waitFor(() => expect(inView(threads[6]!.id)).toBe(true));
});

it("scrolls to and flashes a chat already open off-screen when a sidebar row or link lands on it, but not for a click inside a panel", async () => {
  const threads = await setup("panel-refocus");
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  using _flash = holdFlash();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  const workspace = screen.getByTestId("session-panel-workspace");
  await expect.element(workspace).toBeVisible();
  const scroller = workspace.element().parentElement!;
  const panel = (index: number) =>
    screen.getByTestId(`session-view-${threads[index]!.id}`).element().getBoundingClientRect();
  const inView = (index: number) => {
    const box = scroller.getBoundingClientRect();
    return panel(index).left >= box.left - 1 && panel(index).right <= box.right + 1;
  };
  for (const thread of threads.slice(1, 6))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "panel"));
  await vi.waitFor(() => expect(inView(5)).toBe(true));
  expect(inView(0)).toBe(false);

  await screen
    .getByRole("button", { name: new RegExp(threads[0]!.title) })
    .first()
    .click();
  await vi.waitFor(() =>
    expect(sessionPanelStore.getState().layout.focusedGroupId).toBe(groupHolding(threads[0]!.id)),
  );
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(6);
  await vi.waitFor(() => expect(inView(0)).toBe(true));
  expect(sessionPanelStore.getState().flash).toEqual({
    groupId: groupHolding(threads[0]!.id),
    id: 1,
  });
  // The flash paints over the whole panel, its composer and split edge included.
  const overlay = screen.getByTestId("session-panel-flash").element() as HTMLElement;
  const { left, right, top, bottom } = panel(0);
  const composer = screen
    .getByTestId(`session-view-${threads[0]!.id}`)
    .getByTestId("composer-editor")
    .element()
    .getBoundingClientRect();
  overlay.style.pointerEvents = "auto";
  const hits = [
    [left + 1, (top + bottom) / 2],
    [right - 1, (top + bottom) / 2],
    [(left + right) / 2, top + 1],
    [(left + right) / 2, (top + bottom) / 2],
    [(composer.left + composer.right) / 2, (composer.top + composer.bottom) / 2],
    [(left + right) / 2, bottom - 1],
  ].map(([x, y]) => document.elementFromPoint(x!, y!));
  overlay.style.pointerEvents = "";
  expect(hits.map((hit) => (hit === overlay ? "flash" : hit?.outerHTML.slice(0, 120)))).toEqual(
    hits.map(() => "flash"),
  );
  // It holds full strength through the landing's first frames before it fades out.
  const [animation] = overlay.getAnimations();
  for (const [time, opacity] of [
    [0, 1],
    [250, 1],
  ] as const) {
    animation!.currentTime = time;
    expect(Number(getComputedStyle(overlay).opacity)).toBe(opacity);
  }
  animation!.currentTime = 650;
  expect(Number(getComputedStyle(overlay).opacity)).toBeLessThan(0.3);
  animation!.currentTime = 0;

  // A link to the chat the focused panel already shows brings that panel back into view.
  scroller.scrollLeft = scroller.scrollWidth;
  await vi.waitFor(() => expect(inView(0)).toBe(false));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id)));
  const landed = { groupId: groupHolding(threads[0]!.id), id: 2 };
  expect(sessionPanelStore.getState().flash).toEqual(landed);
  await vi.waitFor(() => expect(inView(0)).toBe(true));
  await expect
    .element(screen.getByTestId("session-panel-flash"))
    .toHaveAttribute("data-session-panel-flash", landed.groupId);

  // A press in the visible part of a half-hidden panel focuses it where it is.
  const box = scroller.getBoundingClientRect();
  const half = [1, 2, 3, 4, 5].find(
    (index) => panel(index).left < box.right - 40 && panel(index).right > box.right,
  )!;
  const scrolled = scroller.scrollLeft;
  const point = { x: panel(half).left + 20, y: panel(half).top + panel(half).height / 2 };
  await mouse("down", point.x, point.y);
  await mouse("up", point.x, point.y);
  await vi.waitFor(() =>
    expect(sessionPanelStore.getState().layout.focusedGroupId).toBe(
      groupHolding(threads[half]!.id),
    ),
  );
  expect(scroller.scrollLeft).toBe(scrolled);
  expect(sessionPanelStore.getState().flash).toEqual(landed);
});

it("at 18 panels a sidebar drop previews and replaces the least recently used panel", async () => {
  const threads = await setup("cap-preview");
  // Unknown chats render as light placeholders, so 17 of the 18 panels stay cheap.
  const missing = (index: number) =>
    scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(`cap-preview-missing-${index}`));
  const prepared = createSessionPanelStore();
  for (let index = 1; index < MAX_PANELS; index++)
    prepared.getState().openSession(missing(index), "panel");
  prepared.getState().openSession(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id), "panel");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() =>
    sessionPanelStore.setState({
      enabled: true,
      layout: prepared.getState().layout,
      recentGroupIds: prepared.getState().recentGroupIds,
    }),
  );
  const view = (threadId: string) => screen.getByTestId(`session-view-${threadId}`);
  await expect.element(view(threads[0]!.id).getByTestId("composer-editor")).toBeVisible();
  const oldest = groupHolding(missing(1).threadId);
  const before = sessionPanelStore.getState().layout;
  const row = screen
    .getByRole("button", { name: new RegExp(threads[1]!.title) })
    .first()
    .element()
    .getBoundingClientRect();
  await mouse("down", row.x + 100, row.y + row.height / 2);
  await mouse("move", row.x + 120, row.y + row.height / 2);
  const target = view(threads[0]!.id).element().getBoundingClientRect();
  const point = { x: target.x + target.width / 2, y: target.y + target.height - 8 };
  await mouse("move", point.x, point.y);
  const preview = screen.getByTestId("panel-dock-preview");
  await expect.element(preview).toHaveTextContent("Replace chat");
  const reused = view(missing(1).threadId).element().getBoundingClientRect();
  const shown = preview.element().getBoundingClientRect();
  for (const key of ["x", "y", "width", "height"] as const)
    expect(shown[key]).toBeCloseTo(reused[key], 0);
  expect(sessionPanelStore.getState().layout).toBe(before);
  await mouse("up", point.x, point.y);
  const after = sessionPanelStore.getState().layout;
  expect(after.groups).toHaveLength(MAX_PANELS);
  expect(after.focusedGroupId).toBe(oldest);
  const group = after.groups.find((candidate) => candidate.id === oldest)!;
  expect(group.tabs.find((tab) => tab.id === group.activeTabId)!.threadRef.threadId).toBe(
    threads[1]!.id,
  );
});

// The settings route needs Clerk, which this harness lacks, so the section renders on its own.
it("saves the New panels open on choice from its settings row", async () => {
  await setup("panel-side");
  using _desktop = desktop();
  await using screen = await render(<SessionPanelSettings />);
  await screen.getByRole("combobox", { name: "New panels open on" }).click();
  await page.getByRole("option", { name: "Left" }).click();
  await vi.waitFor(() => expect(sessionPanelStore.getState().newPanelSide).toBe("left"));
  await expect
    .element(screen.getByRole("combobox", { name: "New panels open on" }))
    .toHaveTextContent("Left");
});

it("drags the New thread button onto a panel edge, cancelling outside panels or with Escape", async () => {
  const threads = await setup("new-button-drag");
  using _environment = installFakeEnvironment(threads, { answerProjectFiles: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  const original = screen.getByTestId(`session-view-${threads[0]!.id}`);
  await expect.element(original).toBeVisible();
  const before = sessionPanelStore.getState().layout;
  const path = router.state.location.pathname;
  const begin = async () => {
    const button = screen
      .getByRole("button", { name: "New thread", exact: true })
      .element()
      .getBoundingClientRect();
    await mouse("down", button.x + button.width / 2, button.y + button.height / 2);
    await mouse("move", button.x + button.width / 2 + 20, button.y + button.height / 2);
    const target = original.element().getBoundingClientRect();
    const point = { x: target.right - 8, y: target.y + target.height / 2 };
    await mouse("move", point.x, point.y);
    await expect
      .element(screen.getByTestId("panel-dock-preview"))
      .toHaveAttribute("data-dock-side", "right");
    return point;
  };
  await begin();
  await userEvent.keyboard("{Escape}");
  const button = screen
    .getByRole("button", { name: "New thread", exact: true })
    .element()
    .getBoundingClientRect();
  // Releasing on the button after Escape must not click it.
  await mouse("move", button.x + button.width / 2, button.y + button.height / 2);
  await mouse("up", button.x + button.width / 2, button.y + button.height / 2);
  expect(router.state.location.pathname).toBe(path);
  await begin();
  await mouse("up", 10, 10);
  expect(router.state.location.pathname).toBe(path);
  expect(sessionPanelStore.getState().layout).toBe(before);
  expect(sessionPanelStore.getState().pendingPlacement).toBeNull();
  expect(router.state.location.pathname).toBe(path);
  await expect.element(screen.getByTestId("panel-dock-preview")).not.toBeInTheDocument();
  const point = await begin();
  await mouse("up", point.x, point.y);
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(2));
  const { groups } = sessionPanelStore.getState().layout;
  expect(groups[0]!.tabs).toEqual(before.groups[0]!.tabs);
  const created = screen.getByTestId(`session-view-${groups[1]!.tabs[0]!.threadRef.threadId}`);
  await expect.element(created).toBeVisible();
  expect(created.element().getBoundingClientRect().left).toBeGreaterThanOrEqual(
    original.element().getBoundingClientRect().right - 1,
  );
  expect(sessionPanelStore.getState().pendingPlacement).toBeNull();
});

it("treats a New thread button press without movement as a plain click", async () => {
  const threads = await setup("new-button-press");
  using _environment = installFakeEnvironment(threads, { answerProjectFiles: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await expect.element(screen.getByTestId("session-panel-workspace")).toBeVisible();
  const button = screen
    .getByRole("button", { name: "New thread", exact: true })
    .element()
    .getBoundingClientRect();
  await mouse("down", button.x + button.width / 2, button.y + button.height / 2);
  await mouse("move", button.x + button.width / 2 + 2, button.y + button.height / 2);
  await mouse("up", button.x + button.width / 2 + 2, button.y + button.height / 2);
  await vi.waitFor(() => expect(router.state.location.pathname).toMatch(/^\/draft\//));
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(1);
  await expect.element(screen.getByTestId("panel-dock-preview")).not.toBeInTheDocument();
});

it.each([{ modifiers: [] }, { modifiers: ["Shift"] }, { modifiers: ["Alt"] }] as const)(
  "creates the first group after closing the final view with modifiers %s",
  async ({ modifiers }) => {
    const threads = await setup(`empty-${modifiers.join("")}`);
    using _environment = installFakeEnvironment(threads, { acceptCommands: true });
    const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
    await router.load();
    // AppRoot owns the router.
    await using screen = await render(<AppRoot router={router} />, { router: false });
    await expect
      .element(screen.getByRole("button", { name: new RegExp(threads[0]!.title) }).first())
      .toBeVisible();
    using _desktop = desktop();
    await act(() => sessionPanelStore.getState().setEnabled(true));
    await expect.element(screen.getByTestId("session-panel-workspace")).toBeVisible();
    // The index opens a new draft at once, which the first panel holds; closing it empties the layout.
    await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(1));
    await screen.getByRole("button", { name: "Close panel", exact: true }).click();
    await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(0));
    await userEvent.click(
      screen.getByRole("button", { name: new RegExp(threads[0]!.title) }).first(),
      { modifiers: [...modifiers] },
    );
    await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(1));
    const view = screen.getByTestId(`session-view-${threads[0]!.id}`);
    await view.getByRole("button", { name: "Close panel", exact: true }).click();
    await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(0));
    await userEvent.click(
      screen.getByRole("button", { name: new RegExp(threads[1]!.title) }).first(),
      { modifiers: [...modifiers] },
    );
    await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(1));
    expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  },
);

it("shows recovery notices while OFF and restores saved layout, selected tab and ratios", async () => {
  const threads = await setup("restore-panels");
  using _environment = installFakeEnvironment(threads);
  using logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const recovered = createSessionPanelStore({
    storage: { getItem: () => '{"version":99}', setItem: () => {} },
  });
  sessionPanelStore.setState({ notice: recovered.getState().notice });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByRole("alert")).toHaveTextContent(recovered.getState().notice!);
  expect(logged).toHaveBeenCalledTimes(1);
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id), "tab"));
  await expect
    .element(screen.getByTestId(`session-view-${threads[2]!.id}`).getByTestId("composer-editor"))
    .toBeVisible();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[2]!.id}`),
  );
  const split = getPanelGeometry(sessionPanelStore.getState().layout).splits[0]!;
  await act(() => sessionPanelStore.getState().resizeSplit(split.id, 0.65));
  const saved = window.localStorage.getItem(SESSION_PANEL_STORAGE_KEY)!;
  await act(() => sessionPanelStore.getState().setEnabled(false));
  const restored = createSessionPanelStore({
    storage: { getItem: () => saved, setItem: () => {} },
  }).getState();
  await act(() =>
    sessionPanelStore.setState({
      layout: restored.layout,
      enabled: true,
    }),
  );
  await expect
    .element(screen.getByTestId(`session-view-${threads[2]!.id}`).getByTestId("composer-editor"))
    .toBeVisible();
  expect(getPanelGeometry(sessionPanelStore.getState().layout).splits[0]!.ratio).toBe(0.65);
  expect(sessionPanelStore.getState().layout).toEqual(restored.layout);
});

it("preserves renderer nodes and drafts through group/tab moves, modal navigation and toggling", async () => {
  const threads = await setup("identity-panels");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  await expect.element(view(0).getByTestId("composer-editor")).toBeVisible();
  await view(0).getByTestId("composer-editor").fill("draft alpha");
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  await expect.element(view(1).getByTestId("composer-editor")).toBeVisible();
  await view(1).getByTestId("composer-editor").fill("draft beta");
  const a = view(0).getByTestId("composer-editor").element();
  const b = view(1).getByTestId("composer-editor").element();
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id), "tab"));
  await expect.element(view(2).getByTestId("composer-editor")).toBeVisible();
  const targetGroup = sessionPanelStore.getState().layout.groups[0]!.id;
  await beginPointerDrag(
    view(2).getByRole("button", { name: "Move panel", exact: true }).element(),
  );
  await finishPointerDrag(screen.getByTestId(`panel-drop-${targetGroup}-center`).element());
  expect(view(0).getByTestId("composer-editor").element()).toBe(a);
  expect(view(1).getByTestId("composer-editor").element()).toBe(b);
  await beginPointerDrag(
    view(2).getByRole("tab", { name: threads[2]!.title, exact: true }).element(),
  );
  await finishPointerDrag(screen.getByTestId(`panel-drop-${targetGroup}-center`).element());
  await expect.element(view(1).getByTestId("composer-editor")).toBeVisible();
  expect(view(1).getByTestId("composer-editor").element()).toBe(b);
  await expect.element(view(1).getByTestId("composer-editor")).toHaveTextContent("draft beta");
  await view(2).getByRole("tab", { name: threads[0]!.title, exact: true }).click();
  await expect.element(view(0).getByTestId("composer-editor")).toHaveTextContent("draft alpha");
  expect(view(0).getByTestId("composer-editor").element()).toBe(a);
  // A visible, unfocused composer accepts the first click and becomes the keyboard owner.
  await view(1).getByTestId("composer-editor").fill("draft beta edited");
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[1]!.id}`),
  );
  await act(() => router.navigate({ to: "/settings/general" }));
  expect(view(1).element().closest("[inert]")).not.toBeNull();
  expect(view(0).getByTestId("composer-editor").element()).toBe(a);
  await act(() => router.history.back());
  await expect
    .element(view(1).getByTestId("composer-editor"))
    .toHaveTextContent("draft beta edited");
  expect(view(1).getByTestId("composer-editor").element()).toBe(b);
  const layout = sessionPanelStore.getState().layout;
  await act(() => sessionPanelStore.getState().setEnabled(false));
  await expect
    .element(screen.getByTestId("composer-editor"))
    .toHaveTextContent("draft beta edited");
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await expect
    .element(view(1).getByTestId("composer-editor"))
    .toHaveTextContent("draft beta edited");
  expect(sessionPanelStore.getState().layout).toBe(layout);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("opens keyboard context-menu panel/tab actions and creates a draft in the focused pane", async () => {
  const threads = await setup("keyboard-panels");
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using bridge = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await expect.element(screen.getByTestId("session-panel-workspace")).toBeVisible();
  const row = (index: number) =>
    screen.getByRole("button", { name: new RegExp(`keyboard-panels-${index}`) }).first();
  bridge.menu.mockResolvedValueOnce("session-panel");
  await userEvent.click(row(1), { modifiers: ["Shift"] });
  await expect
    .element(screen.getByTestId(`session-view-${threads[1]!.id}`).getByTestId("composer-editor"))
    .toBeVisible();
  (row(1).element() as HTMLElement).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await vi.waitFor(() => expect(bridge.menu).toHaveBeenCalledTimes(1));
  // The target already occupies the focused panel, so the menu focuses it without duplication.
  expect(bridge.menu.mock.calls[0]?.[0]).toEqual(
    expect.arrayContaining([
      { id: "session-panel", label: "Open in new panel" },
      { id: "session-tab", label: "Open as tab" },
    ]),
  );
  bridge.menu.mockResolvedValueOnce("session-tab");
  (row(2).element() as HTMLElement).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await vi.waitFor(() =>
    expect(sessionPanelStore.getState().layout.groups[0]?.tabs).toHaveLength(2),
  );
  await userEvent.dblClick(row(3), { modifiers: ["Alt"] });
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(1);
  expect(sessionPanelStore.getState().layout.groups[0]?.tabs).toHaveLength(3);
  expect(row(3).element().querySelector("input")).toBeNull();
  bridge.menu.mockResolvedValueOnce("new-thread-on-branch");
  (row(2).element() as HTMLElement).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await vi.waitFor(() => expect(router.state.location.pathname.startsWith("/draft/")).toBe(true));
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(1);
  const draftId = DraftId.make(router.state.location.pathname.slice("/draft/".length));
  const draft = useComposerDraftStore.getState().getDraftSession(draftId)!;
  await expect
    .element(screen.getByTestId(`session-view-${draft.threadId}`).getByTestId("composer-editor"))
    .toBeVisible();
  await screen
    .getByTestId(`session-view-${draft.threadId}`)
    .getByTestId("composer-editor")
    .fill("new unsent draft");
  const draftColumn = screen
    .getByTestId(`session-view-${draft.threadId}`)
    .getByTestId("composer-editor")
    .element()
    .closest("[data-chat-column]");
  using promotion = new DisposableStack();
  promotion.defer(
    subscribeDraftThreadPromotion({
      registry: appAtomRegistry,
      threadShellAtom: environmentThreadShells.quietThreadShellAtom,
      threadRefsAtom: environmentThreadShells.threadRefsAtom,
    }),
  );
  await act(() => emitShellSnapshot([...threads, threadWithHistory(draft.threadId, 0)]));
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${draft.threadId}`),
  );
  expect(
    screen
      .getByTestId(`session-view-${draft.threadId}`)
      .getByTestId("composer-editor")
      .element()
      .closest("[data-chat-column]"),
  ).toBe(draftColumn);
  await expect
    .element(screen.getByTestId(`session-view-${draft.threadId}`).getByTestId("composer-editor"))
    .toHaveTextContent("new unsent draft");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

/** The main window's pop-out bridge, so thread menus can offer "Open in new window". */
function mainPopOutWindow() {
  appAtomRegistry.set(hostEnvironmentIdAtom, ENVIRONMENT_ID);
  window.t3PopOut = {
    windowKind: "main",
    open: async () => "opened",
    setEnabled: async () => {},
    openPreviewInMain: async () => {},
    onPreviewRequest: () => () => {},
  };
  return {
    [Symbol.dispose]() {
      delete window.t3PopOut;
    },
  };
}

it("right-clicking a panel tab opens its thread menu, including Open in new window and rename", async () => {
  const threads = await setup("tab-menu");
  using _popOut = mainPopOutWindow();
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using bridge = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  for (const thread of threads.slice(1, 3))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "tab"));
  const tab = screen.getByRole("tab", { name: threads[1]!.title, exact: true });
  await expect.element(tab).toBeVisible();
  bridge.menu.mockResolvedValueOnce("rename");
  await userEvent.click(tab, { button: "right" });
  await vi.waitFor(() => {
    const ids = bridge.menu.mock.calls.at(-1)![0].map((item: { id: string }) => item.id);
    expect(ids).toEqual(
      expect.arrayContaining(["open-in-new-window", "settle", "rename", "archive"]),
    );
  });
  const field = screen.getByRole("textbox", { name: "Thread title" });
  await expect.element(field).toHaveValue(threads[1]!.title);
  await userEvent.clear(field);
  await userEvent.type(field, "Renamed in tab{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.metadata.update",
        threadId: threads[1]!.id,
        title: "Renamed in tab",
      }),
    ),
  );
});

it("docks individual tabs on every edge, cancels outside/Escape, and commits region resize only on release", async () => {
  const threads = await setup("drag-panels");
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  await expect.element(view(1).getByTestId("composer-editor")).toBeVisible();
  const a = view(0).getByTestId("composer-editor").element();
  const b = view(1).getByTestId("composer-editor").element();
  const groupA = sessionPanelStore.getState().layout.groups[0]!.id;
  const begin = () =>
    beginPointerDrag(view(1).getByRole("tab", { name: threads[1]!.title, exact: true }).element());
  const target = (side: string) => screen.getByTestId(`panel-drop-${groupA}-${side}`);
  for (const side of ["left", "right", "top", "bottom"] as const) {
    await begin();
    await expect.element(target(side)).toBeVisible();
    const dropBounds = target(side).element().getBoundingClientRect();
    await mouse("move", dropBounds.x + dropBounds.width / 2, dropBounds.y + dropBounds.height / 2);
    await expect
      .element(screen.getByTestId("panel-dock-preview"))
      .toHaveAttribute("data-dock-side", side);
    await mouse("up", dropBounds.x + dropBounds.width / 2, dropBounds.y + dropBounds.height / 2);
    const first = view(0).element().getBoundingClientRect();
    const second = view(1).element().getBoundingClientRect();
    if (side === "left") expect(second.right).toBeLessThanOrEqual(first.left + 1);
    if (side === "right") expect(first.right).toBeLessThanOrEqual(second.left + 1);
    if (side === "top") expect(second.bottom).toBeLessThanOrEqual(first.top + 1);
    if (side === "bottom") expect(first.bottom).toBeLessThanOrEqual(second.top + 1);
    expect(view(0).getByTestId("composer-editor").element()).toBe(a);
    expect(view(1).getByTestId("composer-editor").element()).toBe(b);
  }
  const beforeCancel = sessionPanelStore.getState().layout;
  await begin();
  await userEvent.keyboard("{Escape}");
  await mouse("up", 10, 10);
  expect(sessionPanelStore.getState().layout).toBe(beforeCancel);
  await begin();
  await mouse("up", -1000, -1000);
  expect(sessionPanelStore.getState().layout).toBe(beforeCancel);
  const divider = screen
    .getByRole("separator", { name: "Resize panel rows" })
    .element() as HTMLElement;
  expect(divider.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    view(0).element().getBoundingClientRect().bottom - 2,
  );
  expect(divider.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    view(1).element().getBoundingClientRect().top + 2,
  );
  const resize = async () => {
    const bounds = divider.getBoundingClientRect();
    await mouse("down", bounds.x + 2, bounds.y + 2);
    await mouse("move", bounds.x + 2, bounds.y + 60);
    return bounds;
  };
  const beforeResize = sessionPanelStore.getState().layout;
  const bounds = await resize();
  expect(sessionPanelStore.getState().layout).toBe(beforeResize);
  await mouse("up", bounds.x + 2, bounds.y + 60);
  expect(sessionPanelStore.getState().layout).not.toEqual(beforeResize);
  const committed = sessionPanelStore.getState().layout;
  await resize();
  await userEvent.keyboard("{Escape}");
  await mouse("up", 10, 10);
  expect(sessionPanelStore.getState().layout).toBe(committed);
  await resize();
  await act(() => window.dispatchEvent(new Event("blur")));
  await mouse("up", 10, 10);
  expect(sessionPanelStore.getState().layout).toBe(committed);
  let pointerId = 0;
  divider.addEventListener(
    "pointerdown",
    (event) => {
      pointerId = event.pointerId;
    },
    { once: true },
  );
  await resize();
  expect(divider.hasPointerCapture(pointerId)).toBe(true);
  await act(() => divider.releasePointerCapture(pointerId));
  await mouse("up", 10, 10);
  expect(sessionPanelStore.getState().layout).toBe(committed);
  divider.focus();
  await userEvent.keyboard("{ArrowUp}");
  expect(sessionPanelStore.getState().layout).not.toEqual(committed);
  await act(() => divider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(getPanelGeometry(sessionPanelStore.getState().layout).splits[0]!.ratio).toBe(0.5);
  await begin();
  await finishPointerDrag(target("center").element());
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(1);
  expect(sessionPanelStore.getState().layout.groups[0]!.tabs).toHaveLength(2);
  expect(view(0).getByTestId("composer-editor").element()).toBe(a);
  expect(view(1).getByTestId("composer-editor").element()).toBe(b);
});

it.each([
  ["tab", "tab body"],
  ["tab", "empty header"],
  ["sidebar", "tab body"],
  ["sidebar", "empty header"],
  ["tab", "header padding"],
  ["sidebar", "header padding"],
  ["tab", "header grip"],
  ["sidebar", "header grip"],
  ["tab", "header X"],
  ["sidebar", "header X"],
] as const)("groups a dragged %s at the %s without making a split", async (source, destination) => {
  const threads = await setup(`header-${source}-${destination}`);
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "tab"));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id), "panel"));
  const targetView = screen.getByTestId(`session-view-${threads[1]!.id}`);
  const tab = targetView
    .getByRole("tab", { name: threads[0]!.title, exact: true })
    .element()
    .getBoundingClientRect();
  const lastTab = targetView
    .getByRole("tab", { name: threads[1]!.title, exact: true })
    .element()
    .getBoundingClientRect();
  let x = destination === "tab body" ? tab.right - 8 : lastTab.right + 25;
  let y = tab.y + tab.height / 2;
  if (destination === "header padding") {
    const bounds = targetView
      .element()
      .querySelector("[data-session-panel-header]")!
      .getBoundingClientRect();
    x = bounds.left + bounds.width / 2;
    y = bounds.top + 1;
  } else if (destination === "header grip" || destination === "header X") {
    const bounds = targetView
      .getByRole("button", {
        name: destination === "header grip" ? "Move panel" : "Close panel",
        exact: true,
      })
      .element()
      .getBoundingClientRect();
    x = bounds.x + bounds.width / 2;
    y = bounds.y + bounds.height / 2;
  }
  expect(
    targetView
      .element()
      .querySelector("[data-session-panel-header]")!
      .contains(document.elementFromPoint(x, y)),
  ).toBe(true);
  const dragged =
    source === "tab"
      ? screen
          .getByTestId(`session-view-${threads[2]!.id}`)
          .getByRole("tab", { name: threads[2]!.title, exact: true })
          .element()
      : screen
          .getByRole("button", { name: new RegExp(threads[2]!.title) })
          .first()
          .element();
  const start = dragged.getBoundingClientRect();
  await mouse("down", start.x + 15, start.y + start.height / 2);
  await mouse("move", start.x + 35, start.y + start.height / 2);
  await mouse("move", x, y);
  const insertion = screen.getByTestId("panel-dock-preview");
  await expect.element(insertion).toBeVisible();
  expect(insertion.element().getBoundingClientRect().height).toBeLessThanOrEqual(tab.height + 2);
  expect(insertion.element().getBoundingClientRect().width).toBeLessThanOrEqual(2.1);
  expect(document.querySelectorAll('[data-testid^="panel-tab-drop-"] .bg-info')).toHaveLength(0);
  await mouse("up", x, y);
  const layout = sessionPanelStore.getState().layout;
  expect(layout.groups).toHaveLength(1);
  expect(layout.groups[0]!.tabs.map((tab) => tab.threadRef.threadId)).toEqual(
    destination === "tab body"
      ? [threads[0]!.id, threads[2]!.id, threads[1]!.id]
      : [threads[0]!.id, threads[1]!.id, threads[2]!.id],
  );
});

it("ignores overflowing tab zones when dropping onto the neighbouring panel's visible tab", async () => {
  const threads = await setup("overflowing-neighbour-with-long-titles");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  for (const thread of threads.slice(1, 3))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "tab"));
  for (const thread of threads.slice(3, 5))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "panel"));
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  const tablist = view(2).getByRole("tablist").element();
  expect(tablist.scrollWidth).toBeGreaterThan(tablist.clientWidth);
  const before = sessionPanelStore.getState().layout;
  const retained = view(4).getByTestId("composer-editor").element();
  const target = view(3)
    .getByRole("tab", { name: threads[3]!.title, exact: true })
    .element()
    .getBoundingClientRect();
  await beginPointerDrag(
    view(4).getByRole("tab", { name: threads[4]!.title, exact: true }).element(),
  );
  const x = target.x + target.width / 2;
  const y = target.y + target.height / 2;
  expect(view(3).element().contains(document.elementFromPoint(x, y))).toBe(true);
  await mouse("move", x, y);
  await mouse("up", x, y);
  const after = sessionPanelStore.getState().layout;
  expect(after.groups).toHaveLength(2);
  expect(after.groups[0]).toBe(before.groups[0]);
  expect(after.groups[1]!.tabs.map((tab) => tab.threadRef.threadId)).toEqual([
    threads[4]!.id,
    threads[3]!.id,
  ]);
  expect(view(4).getByTestId("composer-editor").element()).toBe(retained);
});

it.each(["top", "bottom"] as const)(
  "moves C to the %s of A, stacking them while B fills the remaining width",
  async (side) => {
    const threads = await setup(`whole-panel-${side}`);
    using _environment = installFakeEnvironment(threads, { acceptCommands: true });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });
    await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
    using _desktop = desktop();
    await act(() => sessionPanelStore.getState().setEnabled(true));
    for (const thread of threads.slice(1, 3))
      await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "panel"));
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[3]!.id), "tab"));
    const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
    await expect.element(view(3).getByTestId("composer-editor")).toBeVisible();
    await view(0).getByTestId("composer-editor").fill("A survives stacking");
    const retained = view(0).getByTestId("composer-editor").element();
    const before = sessionPanelStore.getState().layout;
    await beginPointerDrag(
      view(3).getByRole("button", { name: "Move panel", exact: true }).element(),
    );
    const target = screen.getByTestId(`panel-drop-${before.groups[0]!.id}-${side}`);
    await expect.element(target).toBeVisible();
    await finishPointerDrag(target.element());
    const after = sessionPanelStore.getState().layout;
    expect(after.groups).toBe(before.groups);
    const workspace = screen
      .getByTestId("session-panel-workspace")
      .element()
      .getBoundingClientRect();
    const a = view(0).element().getBoundingClientRect();
    const b = view(1).element().getBoundingClientRect();
    const c = view(3).element().getBoundingClientRect();
    expect(a.width).toBeCloseTo(workspace.width / 2);
    expect(c.width).toBeCloseTo(workspace.width / 2);
    expect(b.width).toBeCloseTo(workspace.width / 2);
    expect(a.height).toBeCloseTo(workspace.height / 2);
    expect(c.height).toBeCloseTo(workspace.height / 2);
    expect(b.height).toBeCloseTo(workspace.height);
    expect(a.x).toBeCloseTo(c.x);
    expect(a.right).toBeCloseTo(b.left);
    expect(side === "top" ? c.bottom : a.bottom).toBeCloseTo(side === "top" ? a.top : c.top);
    expect(view(0).getByTestId("composer-editor").element()).toBe(retained);
    await expect
      .element(view(0).getByTestId("composer-editor"))
      .toHaveTextContent("A survives stacking");
    expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  },
);

it("inserts whole groups into existing column-first slots without splitting, merging or remounting", async () => {
  const threads = await setup("slot-insertion");
  const prepared = fourByTwo(threads);
  const original = prepared.getState().layout.groups;
  prepared.getState().closeGroup(original[3]!.id);
  prepared.getState().closeGroup(original[7]!.id);
  prepared.getState().focusGroup(prepared.getState().layout.groups.at(-1)!.id);
  prepared.getState().openSession(scopeThreadRef(ENVIRONMENT_ID, threads[8]!.id), "tab");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() =>
    sessionPanelStore.setState({ enabled: true, layout: prepared.getState().layout }),
  );
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  await expect.element(view(8).getByTestId("composer-editor")).toBeVisible();
  await view(8).getByTestId("composer-editor").fill("whole group moves together");
  const retained = view(8).getByTestId("composer-editor").element();
  const before = sessionPanelStore.getState().layout;
  const targetGroup = before.groups[3]!.id;
  const targetBounds = view(4).element().getBoundingClientRect();
  await beginPointerDrag(
    view(8).getByRole("button", { name: "Move panel", exact: true }).element(),
  );
  const target = screen.getByTestId(`panel-drop-${targetGroup}-center`);
  await expect.element(target).toBeVisible();
  await mouse(
    "move",
    targetBounds.x + targetBounds.width / 2,
    targetBounds.y + targetBounds.height / 2,
  );
  await expect.element(screen.getByTestId("panel-dock-preview")).toBeVisible();
  expect(sessionPanelStore.getState().layout).toBe(before);
  await mouse(
    "up",
    targetBounds.x + targetBounds.width / 2,
    targetBounds.y + targetBounds.height / 2,
  );
  const after = sessionPanelStore.getState().layout;
  expect(after.groups).toBe(before.groups);
  expect(getPanelGeometry(after).splits).toEqual(getPanelGeometry(before).splits);
  expect(
    getPanelGeometry(after)
      .groups.toSorted((a, b) => a.x - b.x || a.y - b.y)
      .map((slot) => slot.groupId),
  ).toEqual([
    before.groups[0]!.id,
    before.groups[5]!.id,
    before.groups[3]!.id,
    before.groups[1]!.id,
    before.groups[4]!.id,
    before.groups[2]!.id,
  ]);
  expect(view(8).getByTestId("composer-editor").element()).toBe(retained);
  await expect
    .element(view(8).getByTestId("composer-editor"))
    .toHaveTextContent("whole group moves together");
  const movedBounds = view(8).element().getBoundingClientRect();
  expect(movedBounds.x).toBeCloseTo(targetBounds.x);
  expect(movedBounds.y).toBeCloseTo(targetBounds.y);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it.each([
  {
    keys: "{Shift>}",
    release: "{/Shift}",
    label: "Add as tabs",
    merge: true,
    preHeld: false,
    edge: false,
  },
  { keys: "{Alt>}", release: "{/Alt}", label: "Swap", merge: false, preHeld: false, edge: false },
  {
    keys: "{Alt>}{Shift>}",
    release: "{/Shift}{/Alt}",
    label: "Add as tabs",
    merge: true,
    preHeld: false,
    edge: false,
  },
  { keys: "{Alt>}", release: "{/Alt}", label: "Swap", merge: false, preHeld: true, edge: false },
  {
    keys: "{Shift>}",
    release: "{/Shift}",
    label: "Add as tabs",
    merge: true,
    preHeld: false,
    edge: true,
  },
  { keys: "{Alt>}", release: "{/Alt}", label: "Swap", merge: false, preHeld: false, edge: true },
  {
    keys: "{Alt>}{Shift>}",
    release: "{/Shift}{/Alt}",
    label: "Add as tabs",
    merge: true,
    preHeld: false,
    edge: true,
  },
])(
  "uses live whole-panel modifiers: $keys selects $label in a full two-row grid",
  async ({ keys, release, label, merge, preHeld, edge }) => {
    const threads = await setup("modifier-panels");
    const prepared = fourByTwo(threads);
    prepared.getState().openSession(scopeThreadRef(ENVIRONMENT_ID, threads[8]!.id), "tab");
    using _environment = installFakeEnvironment(threads, { acceptCommands: true });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });
    await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
    using _desktop = desktop();
    await act(() =>
      sessionPanelStore.setState({ enabled: true, layout: prepared.getState().layout }),
    );
    const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
    await expect.element(view(8).getByTestId("composer-editor")).toBeVisible();
    await view(8).getByTestId("composer-editor").fill("modifier draft survives");
    const retained = view(8).getByTestId("composer-editor").element();
    const before = sessionPanelStore.getState().layout;
    const source = before.groups.at(-1)!;
    const target = before.groups[0]!;
    if (preHeld) await userEvent.keyboard(keys);
    await beginPointerDrag(
      view(8).getByRole("button", { name: "Move panel", exact: true }).element(),
    );
    const bounds = view(0).element().getBoundingClientRect();
    // Edge target makes the modifier override ordinary docking as well as center insertion.
    const x = edge ? bounds.left + 4 : bounds.x + bounds.width / 2;
    const y = edge ? bounds.y + bounds.height / 2 : bounds.bottom - 15;
    await mouse("move", x, y);
    await expect
      .element(screen.getByTestId("panel-dock-preview"))
      .toHaveTextContent(preHeld ? label : edge ? "New column" : "Move here");
    if (!preHeld) await userEvent.keyboard(keys);
    await expect.element(screen.getByTestId("panel-dock-preview")).toHaveTextContent(label);
    await userEvent.keyboard(release);
    await expect
      .element(screen.getByTestId("panel-dock-preview"))
      .toHaveTextContent(edge ? "New column" : "Move here");
    await userEvent.keyboard(keys);
    await mouse("up", x, y);
    const altReleases: boolean[] = [];
    const observeRelease = (event: KeyboardEvent) => {
      if (event.key === "Alt") altReleases.push(event.defaultPrevented);
    };
    window.addEventListener("keyup", observeRelease);
    await userEvent.keyboard(release);
    window.removeEventListener("keyup", observeRelease);
    if (keys.includes("Alt")) expect(altReleases).toEqual([true]);
    const after = sessionPanelStore.getState().layout;
    if (merge) {
      expect(after.groups).toHaveLength(7);
      expect(after.groups.find((group) => group.id === source.id)).toBeUndefined();
      const merged = after.groups.find((group) => group.id === target.id)!;
      expect(merged.tabs).toEqual([...target.tabs, ...source.tabs]);
      expect(merged.tabs.at(-1)).toBe(source.tabs.at(-1));
      expect(merged.activeTabId).toBe(source.activeTabId);
    } else {
      expect(after.groups).toBe(before.groups);
      const oldGeometry = getPanelGeometry(before);
      const newGeometry = getPanelGeometry(after);
      expect(newGeometry.splits).toEqual(oldGeometry.splits);
      expect(newGeometry.groups).toEqual(
        oldGeometry.groups.map((slot) => ({
          ...slot,
          groupId:
            slot.groupId === source.id
              ? target.id
              : slot.groupId === target.id
                ? source.id
                : slot.groupId,
        })),
      );
    }
    expect(view(8).getByTestId("composer-editor").element()).toBe(retained);
    await expect
      .element(view(8).getByTestId("composer-editor"))
      .toHaveTextContent("modifier draft survives");
    expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  },
);

it("cancels whole-panel grip and free-header drags without changing layout", async () => {
  const threads = await setup("whole-cancel");
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  const view = screen.getByTestId(`session-view-${threads[1]!.id}`);
  await expect.element(view.getByTestId("composer-editor")).toBeVisible();
  const before = sessionPanelStore.getState().layout;
  await beginPointerDrag(view.getByRole("button", { name: "Move panel", exact: true }).element());
  await userEvent.keyboard("{Escape}");
  await mouse("up", 10, 10);
  expect(sessionPanelStore.getState().layout).toBe(before);
  const tabs = view.getByRole("tablist").element().getBoundingClientRect();
  const grip = view
    .getByRole("button", { name: "Move panel", exact: true })
    .element()
    .getBoundingClientRect();
  const x = (tabs.right + grip.left) / 2;
  const y = tabs.y + tabs.height / 2;
  await mouse("down", x, y);
  await mouse("move", x + 16, y);
  await expect
    .element(screen.getByTestId(`panel-drop-${before.groups[0]!.id}-center`))
    .toBeVisible();
  await mouse("up", -1000, -1000);
  expect(sessionPanelStore.getState().layout).toBe(before);
});

it("inserts an already-open sidebar tab before another tab without shifting it one tab too far", async () => {
  const threads = await setup("sidebar-existing-tab");
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  for (const thread of threads.slice(1, 3))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "tab"));
  const view = screen.getByTestId(`session-view-${threads[2]!.id}`);
  await expect.element(view.getByTestId("composer-editor")).toBeVisible();
  const row = screen
    .getByRole("button", { name: new RegExp(threads[0]!.title) })
    .first()
    .element()
    .getBoundingClientRect();
  const target = view
    .getByRole("tab", { name: threads[2]!.title, exact: true })
    .element()
    .getBoundingClientRect();
  await mouse("down", row.x + 100, row.y + row.height / 2);
  await mouse("move", row.x + 120, row.y + row.height / 2);
  await mouse("move", target.x + 4, target.y + target.height / 2);
  await mouse("up", target.x + 4, target.y + target.height / 2);
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(1);
  expect(
    sessionPanelStore.getState().layout.groups[0]!.tabs.map((tab) => tab.threadRef.threadId),
  ).toEqual([threads[1]!.id, threads[0]!.id, threads[2]!.id]);
});

it("drops a real sidebar row as another tab in the target panel and preserves both drafts", async () => {
  const threads = await setup("sidebar-slot-replace");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  await view(0).getByTestId("composer-editor").fill("target original draft");
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  await expect.element(view(1).getByTestId("composer-editor")).toBeVisible();
  await view(1).getByTestId("composer-editor").fill("other panel draft");
  const retained = view(1).getByTestId("composer-editor").element();
  const before = sessionPanelStore.getState().layout;
  const row = screen.getByRole("button", { name: new RegExp(threads[2]!.title) }).first();
  await expect.element(row).toBeVisible();
  const start = row.element().getBoundingClientRect();
  await mouse("down", start.x + 100, start.y + start.height / 2);
  await mouse("move", start.x + 120, start.y + start.height / 2);
  const panel = view(0).element().getBoundingClientRect();
  const x = panel.x + panel.width / 2;
  const y = panel.y + panel.height / 2;
  await mouse("move", x, y);
  await expect.element(view(0)).not.toHaveAttribute("data-thread-context-over");
  expect(sessionPanelStore.getState().layout).toBe(before);
  await mouse("up", x, y);
  await expect.element(view(2).getByTestId("composer-editor")).toBeVisible();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[2]!.id}`),
  );
  const after = sessionPanelStore.getState().layout;
  expect(after.groups).toHaveLength(2);
  expect(after.focusedGroupId).toBe(before.groups[0]!.id);
  expect(after.groups[0]!.activeTabId).not.toBe(before.groups[0]!.activeTabId);
  expect(after.groups[0]!.tabs).toHaveLength(2);
  expect(after.groups[0]!.tabs[0]).toBe(before.groups[0]!.tabs[0]);
  expect(view(1).getByTestId("composer-editor").element()).toBe(retained);
  await expect
    .element(view(1).getByTestId("composer-editor"))
    .toHaveTextContent("other panel draft");
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id), "tab"));
  await expect
    .element(view(0).getByTestId("composer-editor"))
    .toHaveTextContent("target original draft");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("previews sidebar edge docking, cancels without changing layout, and creates a split only on release", async () => {
  const threads = await setup("sidebar-edge");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  await view(0).getByTestId("composer-editor").fill("sidebar edge retained");
  const editor = view(0).getByTestId("composer-editor").element();
  const before = sessionPanelStore.getState().layout;
  const begin = async () => {
    const row = screen
      .getByRole("button", { name: new RegExp(threads[1]!.title) })
      .first()
      .element()
      .getBoundingClientRect();
    await mouse("down", row.x + 100, row.y + row.height / 2);
    await mouse("move", row.x + 120, row.y + row.height / 2);
    const target = view(0).element().getBoundingClientRect();
    const point = { x: target.x + target.width / 2, y: target.y + target.height - 8 };
    await mouse("move", point.x, point.y);
    await expect
      .element(screen.getByTestId("panel-dock-preview"))
      .toHaveAttribute("data-dock-side", "bottom");
    return point;
  };
  await begin();
  expect(sessionPanelStore.getState().layout).toBe(before);
  await userEvent.keyboard("{Escape}");
  await mouse("up", 10, 10);
  expect(sessionPanelStore.getState().layout).toBe(before);
  const point = await begin();
  expect(sessionPanelStore.getState().layout).toBe(before);
  await mouse("up", point.x, point.y);
  await expect.element(view(1).getByTestId("composer-editor")).toBeVisible();
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(2);
  const first = view(0).element().getBoundingClientRect();
  const second = view(1).element().getBoundingClientRect();
  expect(first.width).toBeCloseTo(second.width);
  expect(first.height).toBeCloseTo(second.height);
  expect(first.bottom).toBeCloseTo(second.top);
  expect(view(0).getByTestId("composer-editor").element()).toBe(editor);
  await expect
    .element(view(0).getByTestId("composer-editor"))
    .toHaveTextContent("sidebar edge retained");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it.each([
  { source: "group", height: 0.25, side: "left" },
  { source: "group", height: 0.75, side: "left" },
  { source: "sidebar", height: 0.25, side: "left" },
  { source: "sidebar", height: 0.75, side: "left" },
  { source: "group", height: 0.25, side: "right" },
  { source: "sidebar", height: 0.75, side: "right" },
  { source: "tab", height: 0.75, side: "left" },
  { source: "tab", height: 0.25, side: "right" },
])(
  "docks a $source at the workspace $side edge at height $height without splitting the stacked column",
  async ({ source, height, side }) => {
    const threads = await setup(`workspace-left-${source}-${height}`);
    using _environment = installFakeEnvironment(threads, { acceptCommands: true });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });
    await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
    using _desktop = desktop();
    await act(() => sessionPanelStore.getState().setEnabled(true));
    for (const thread of threads.slice(1, 3))
      await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "panel"));
    await act(() =>
      sessionPanelStore
        .getState()
        .dockSession(
          scopeThreadRef(ENVIRONMENT_ID, threads[3]!.id),
          sessionPanelStore.getState().layout.groups[0]!.id,
          "bottom",
        ),
    );
    const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
    const retained = [];
    for (const index of [0, 3, 1]) {
      const editor = view(index).getByTestId("composer-editor");
      await expect.element(editor).toBeVisible();
      await editor.fill(`retained draft ${index}`);
      retained.push({ index, node: editor.element() });
    }
    if (source === "tab")
      await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[5]!.id), "tab"));
    const before = sessionPanelStore.getState().layout;
    const workspace = screen
      .getByTestId("session-panel-workspace")
      .element()
      .getBoundingClientRect();
    if (source === "group") {
      await beginPointerDrag(
        view(1).getByRole("button", { name: "Move panel", exact: true }).element(),
      );
    } else if (source === "tab") {
      await beginPointerDrag(
        view(5).getByRole("tab", { name: threads[5]!.title, exact: true }).element(),
      );
    } else {
      const row = screen.getByRole("button", { name: new RegExp(threads[4]!.title) }).first();
      await expect.element(row).toBeVisible();
      const bounds = row.element().getBoundingClientRect();
      await mouse("down", bounds.x + 100, bounds.y + bounds.height / 2);
      await mouse("move", bounds.x + 120, bounds.y + bounds.height / 2);
    }
    const x = side === "left" ? workspace.left + 4 : workspace.right - 4;
    const y = workspace.top + workspace.height * height;
    await mouse("move", x, y);
    const preview = screen.getByTestId("panel-dock-preview");
    await expect.element(preview).toHaveAttribute("data-dock-side", side);
    const highlight = preview.element().getBoundingClientRect();
    expect(
      Math.abs(
        side === "left" ? highlight.left - workspace.left : highlight.right - workspace.right,
      ),
    ).toBeLessThan(1);
    expect(Math.abs(highlight.top - workspace.top)).toBeLessThan(1);
    expect(Math.abs(highlight.height - workspace.height)).toBeLessThan(1);
    expect(sessionPanelStore.getState().layout).toBe(before);
    await mouse("up", x, y);
    const added = view(source === "group" ? 1 : source === "tab" ? 5 : 4);
    await expect.element(added.getByTestId("composer-editor")).toBeVisible();
    expect(sessionPanelStore.getState().layout.groups).toHaveLength(source === "group" ? 4 : 5);
    const column = added.element().getBoundingClientRect();
    const upper = view(0).element().getBoundingClientRect();
    const lower = view(3).element().getBoundingClientRect();
    expect(
      Math.abs(side === "left" ? column.left - workspace.left : column.right - workspace.right),
    ).toBeLessThan(1);
    expect(Math.abs(column.top - workspace.top)).toBeLessThan(1);
    expect(Math.abs(column.height - workspace.height)).toBeLessThan(1);
    if (side === "left") expect(column.right).toBeLessThanOrEqual(upper.left + 1);
    else expect(column.left).toBeGreaterThanOrEqual(upper.right - 1);
    expect(Math.abs(upper.left - lower.left)).toBeLessThan(1);
    expect(Math.abs(upper.width - lower.width)).toBeLessThan(1);
    expect(Math.abs(upper.bottom - lower.top)).toBeLessThan(1);
    expect(Math.abs(upper.top - workspace.top)).toBeLessThan(1);
    expect(Math.abs(lower.bottom - workspace.bottom)).toBeLessThan(1);
    for (const { index, node } of retained) {
      expect(view(index).getByTestId("composer-editor").element()).toBe(node);
      await expect
        .element(view(index).getByTestId("composer-editor"))
        .toHaveTextContent(`retained draft ${index}`);
    }
    expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  },
);

it.each(["grip", "header"] as const)(
  "moves a full-height panel back to the outer right of a stacked column with a quick %s drag",
  async (handle) => {
    const threads = await setup(`mixed-right-return-${handle}`);
    await page.viewport(1920, 1080);
    using _environment = installFakeEnvironment(threads, { acceptCommands: true });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });
    await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
    using _desktop = desktop();
    await act(() => sessionPanelStore.getState().setEnabled(true));
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
    await act(() =>
      sessionPanelStore
        .getState()
        .dockSession(
          scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id),
          sessionPanelStore.getState().layout.groups[0]!.id,
          "bottom",
        ),
    );
    const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
    for (const index of [0, 1, 2])
      await expect.element(view(index).getByTestId("composer-editor")).toBeVisible();
    const retained = view(1).getByTestId("composer-editor").element();
    const workspace = screen
      .getByTestId("session-panel-workspace")
      .element()
      .getBoundingClientRect();
    await beginPointerDrag(
      view(1).getByRole("button", { name: "Move panel", exact: true }).element(),
    );
    const y = workspace.top + workspace.height * 0.25;
    await mouse("move", workspace.left + 8, y);
    await expect
      .element(screen.getByTestId("panel-dock-preview"))
      .toHaveAttribute("data-dock-side", "left");
    await mouse("up", workspace.left + 8, y);
    await vi.waitFor(() =>
      expect(view(1).element().getBoundingClientRect().left).toBeCloseTo(workspace.left),
    );
    const moved = sessionPanelStore.getState().layout;
    const dragHandle =
      handle === "grip"
        ? view(1).getByRole("button", { name: "Move panel", exact: true }).element()
        : view(1).element().querySelector("[data-session-panel-header] > .min-w-4")!;
    const start = dragHandle.getBoundingClientRect();
    const startX = start.left + start.width / 2;
    const startY = start.top + start.height / 2;
    await mouse("down", startX, startY);
    await mouse("move", workspace.right - 8, y);
    await mouse("up", workspace.right - 8, y);
    await vi.waitFor(() => expect(sessionPanelStore.getState().layout).not.toBe(moved));
    const upper = view(0).element().getBoundingClientRect();
    const lower = view(2).element().getBoundingClientRect();
    const column = view(1).element().getBoundingClientRect();
    expect(upper.left).toBeCloseTo(workspace.left);
    expect(lower.left).toBeCloseTo(upper.left);
    expect(lower.width).toBeCloseTo(upper.width);
    expect(lower.top).toBeCloseTo(upper.bottom);
    expect(column.left).toBeCloseTo(upper.right);
    expect(column.right).toBeCloseTo(workspace.right);
    expect(column.top).toBeCloseTo(workspace.top);
    expect(column.height).toBeCloseTo(workspace.height);
    expect(sessionPanelStore.getState().layout.groups).toBe(moved.groups);
    expect(view(1).getByTestId("composer-editor").element()).toBe(retained);
    expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  },
);

it("previews the empty workspace before a sidebar drop creates its first panel", async () => {
  const threads = await setup("empty-preview");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() =>
    sessionPanelStore.getState().closeGroup(sessionPanelStore.getState().layout.groups[0]!.id),
  );
  await expect
    .element(
      screen.getByText("Choose a conversation or create a new thread to open the first panel."),
    )
    .toBeVisible();
  const bounds = screen.getByTestId("session-panel-workspace").element().getBoundingClientRect();
  const row = screen
    .getByRole("button", { name: new RegExp(threads[0]!.title) })
    .first()
    .element()
    .getBoundingClientRect();
  await mouse("down", row.x + 100, row.y + row.height / 2);
  await mouse("move", row.x + 120, row.y + row.height / 2);
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await mouse("move", x, y);
  const cue = screen.getByTestId("panel-dock-preview");
  await expect.element(cue).toBeVisible();
  const rectangle = cue.element().getBoundingClientRect();
  expect(rectangle.width).toBeCloseTo(bounds.width);
  expect(rectangle.height).toBeCloseTo(bounds.height);
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(0);
  await mouse("up", x, y);
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(1);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("keeps a local bottom preview within the current target before the source column collapses", async () => {
  const threads = await setup("local-bottom-preview");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  for (const thread of threads.slice(1, 3))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "panel"));
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  const retained = [];
  for (const index of [0, 1]) {
    const editor = view(index).getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await editor.fill(`local draft ${index}`);
    retained.push({ index, node: editor.element() });
  }
  const before = sessionPanelStore.getState().layout;
  const target = view(0).element().getBoundingClientRect();
  await beginPointerDrag(
    view(1).getByRole("tab", { name: threads[1]!.title, exact: true }).element(),
  );
  const x = target.left + target.width / 2;
  const y = target.bottom - 20;
  await mouse("move", x, y);
  const preview = screen.getByTestId("panel-dock-preview");
  await expect.element(preview).toHaveAttribute("data-dock-side", "bottom");
  const highlight = preview.element().getBoundingClientRect();
  expect(Math.abs(highlight.left - target.left)).toBeLessThan(1);
  expect(Math.abs(highlight.right - target.right)).toBeLessThan(1);
  expect(Math.abs(highlight.top - target.top - target.height / 2)).toBeLessThan(1);
  expect(Math.abs(highlight.height - target.height / 2)).toBeLessThan(1);
  expect(sessionPanelStore.getState().layout).toBe(before);
  await mouse("up", x, y);
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(3);
  const upper = view(0).element().getBoundingClientRect();
  const lower = view(1).element().getBoundingClientRect();
  expect(upper.width).toBeGreaterThan(target.width);
  expect(Math.abs(upper.left - lower.left)).toBeLessThan(1);
  expect(Math.abs(upper.width - lower.width)).toBeLessThan(1);
  expect(Math.abs(upper.bottom - lower.top)).toBeLessThan(1);
  for (const { index, node } of retained) {
    expect(view(index).getByTestId("composer-editor").element()).toBe(node);
    await expect
      .element(view(index).getByTestId("composer-editor"))
      .toHaveTextContent(`local draft ${index}`);
  }
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("migrates the screenshot's empty column into three equal columns and reclaims a closed column", async () => {
  const threads = await setup("compact-columns");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  const legacy = {
    version: 1,
    enabled: true,
    linkMode: "newpanel",
    columnRatios: [1, 1, 1, 1],
    rowRatios: [1, 1],
    layout: {
      version: 1,
      focusedGroupId: "legacy-0",
      groups: [0, 4, 2, 6, 3, 7].map((slot, index) => ({
        id: `legacy-${index}`,
        slot,
        activeTabId: `legacy-tab-${index}`,
        tabs: [
          {
            id: `legacy-tab-${index}`,
            threadRef: scopeThreadRef(ENVIRONMENT_ID, threads[index]!.id),
          },
        ],
      })),
    },
  };
  const migrated = createSessionPanelStore({
    storage: { getItem: () => JSON.stringify(legacy), setItem: () => {} },
  }).getState();
  await act(() => sessionPanelStore.setState({ layout: migrated.layout, enabled: true }));
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  for (let index = 0; index < 6; index++)
    await expect.element(view(index).getByTestId("composer-editor")).toBeVisible();
  const workspace = screen.getByTestId("session-panel-workspace").element().getBoundingClientRect();
  for (let index = 0; index < 6; index++) {
    const bounds = view(index).element().getBoundingClientRect();
    expect(Math.abs(bounds.width - workspace.width / 3)).toBeLessThan(1);
    expect(
      Math.abs(bounds.left - workspace.left - (Math.floor(index / 2) * workspace.width) / 3),
    ).toBeLessThan(1);
    expect(Math.abs(bounds.height - workspace.height / 2)).toBeLessThan(1);
  }
  await view(2).getByTestId("composer-editor").fill("survives reflow");
  const retained = view(2).getByTestId("composer-editor").element();
  await view(0).getByRole("button", { name: "Close panel", exact: true }).click();
  await view(1).getByRole("button", { name: "Close panel", exact: true }).click();
  for (let index = 2; index < 6; index++) {
    const bounds = view(index).element().getBoundingClientRect();
    expect(Math.abs(bounds.width - workspace.width / 2)).toBeLessThan(1);
  }
  expect(view(2).getByTestId("composer-editor").element()).toBe(retained);
  await expect.element(view(2).getByTestId("composer-editor")).toHaveTextContent("survives reflow");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("reorders individual tabs and undocks one at an edge without losing its composer", async () => {
  const threads = await setup("tab-docking");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  for (const thread of threads.slice(1, 3))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "tab"));
  const view = screen.getByTestId(`session-view-${threads[2]!.id}`);
  await expect.element(view.getByTestId("composer-editor")).toBeVisible();
  await view.getByTestId("composer-editor").fill("tab draft survives undocking");
  const editor = view.getByTestId("composer-editor").element();
  const groupId = sessionPanelStore.getState().layout.groups[0]!.id;
  const begin = () =>
    beginPointerDrag(view.getByRole("tab", { name: threads[2]!.title, exact: true }).element());
  const drop = async (testId: string) => {
    await expect.element(screen.getByTestId(testId)).toBeVisible();
    await finishPointerDrag(screen.getByTestId(testId).element());
  };
  await begin();
  await drop(`panel-tab-drop-${groupId}-0`);
  expect(
    sessionPanelStore.getState().layout.groups[0]!.tabs.map((tab) => tab.threadRef.threadId),
  ).toEqual([threads[2]!.id, threads[0]!.id, threads[1]!.id]);
  const unchanged = sessionPanelStore.getState().layout;
  await begin();
  const samePosition = screen
    .getByTestId(`panel-tab-drop-${groupId}-0`)
    .element()
    .getBoundingClientRect();
  const sameX = samePosition.x + samePosition.width / 2;
  const sameY = samePosition.y + samePosition.height / 2;
  await mouse("move", sameX, sameY);
  await expect.element(screen.getByTestId("panel-dock-preview")).not.toBeInTheDocument();
  expect(document.querySelectorAll('[data-testid^="panel-tab-drop-"] .bg-info')).toHaveLength(0);
  await mouse("up", sameX, sameY);
  expect(sessionPanelStore.getState().layout).toBe(unchanged);
  await begin();
  await drop(`panel-drop-${groupId}-right`);
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(2);
  expect(view.getByTestId("composer-editor").element()).toBe(editor);
  await expect
    .element(view.getByTestId("composer-editor"))
    .toHaveTextContent("tab draft survives undocking");
  await begin();
  await drop(`panel-drop-${groupId}-center`);
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(1);
  expect(sessionPanelStore.getState().layout.groups[0]!.tabs).toHaveLength(3);
  expect(view.getByTestId("composer-editor").element()).toBe(editor);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("clamps a nested resized subtree and keeps every pane readable after a window shrink", async () => {
  const threads = await setup("nested-minimum");
  await page.viewport(3200, 1000);
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  for (const thread of threads.slice(1, 3))
    await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "panel"));
  const [first, , third] = sessionPanelStore.getState().layout.groups;
  await act(() => sessionPanelStore.getState().dockPanel(third!.id, first!.id, "right"));
  const splits = getPanelGeometry(sessionPanelStore.getState().layout).splits;
  const outer = splits[0]!;
  const inner = splits[1]!;
  await act(() => sessionPanelStore.getState().resizeSplit(inner.id, 0.75));
  const divider = screen
    .getByRole("separator")
    .all()
    .find((item) => item.element().getAttribute("data-split-id") === outer.id)!;
  const bounds = divider.element().getBoundingClientRect();
  const workspace = screen.getByTestId("session-panel-workspace").element().getBoundingClientRect();
  await mouse("down", bounds.x + 2, bounds.y + 2);
  await mouse("up", workspace.left + 10, bounds.y + 2);
  const assertMinimums = () => {
    for (const thread of threads.slice(0, 3)) {
      const rect = screen
        .getByTestId(`session-view-${thread.id}`)
        .element()
        .getBoundingClientRect();
      expect(rect.width).toBeGreaterThanOrEqual(359);
      expect(rect.height).toBeGreaterThanOrEqual(299);
    }
  };
  assertMinimums();
  await page.viewport(1050, 800);
  assertMinimums();
});

it("dispatches actual markdown thread chips through panel, tab and configured active-panel modes", async () => {
  const threads = await setup("chip-panels");
  const links = threads
    .slice(1, 5)
    .map((thread) => formatThreadLink(scopeThreadRef(ENVIRONMENT_ID, thread.id), thread.title))
    .join(" ");
  threads[0] = {
    ...threads[0]!,
    items: threads[0]!.items.map((item) =>
      item.type === "assistant_message" ? { ...item, text: links } : item,
    ),
  };
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  using _flash = holdFlash();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  const source = screen.getByTestId(`session-view-${threads[0]!.id}`);
  const chip = (index: number) =>
    source.getByRole("link", { name: `Thread, ${threads[index]!.title}`, exact: true });
  await chip(1).click();
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(2));
  expect(sessionPanelStore.getState().flash).toBeNull();
  await chip(1).click();
  const landed = { groupId: groupHolding(threads[1]!.id), id: 1 };
  await vi.waitFor(() => expect(sessionPanelStore.getState().flash).toEqual(landed));
  await expect
    .element(screen.getByTestId("session-panel-flash"))
    .toHaveAttribute("data-session-panel-flash", landed.groupId);
  await userEvent.click(chip(3), { modifiers: ["Alt"] });
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(2);
  expect(sessionPanelStore.getState().layout.groups[0]?.tabs).toHaveLength(2);
  await screen
    .getByTestId(`session-view-${threads[3]!.id}`)
    .getByRole("tab", { name: threads[0]!.title, exact: true })
    .click();
  expect(sessionPanelStore.getState().flash).toEqual(landed);
  await userEvent.click(chip(2), { modifiers: ["Shift"] });
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(3));
  await act(() => sessionPanelStore.getState().setLinkMode("useactive"));
  await chip(4).click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[4]!.id}`),
  );
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(3);
  expect(sessionPanelStore.getState().layout.groups[0]?.tabs[0]?.threadRef.threadId).toBe(
    threads[4]!.id,
  );
});

it("loads an off-shell settled family and leaves the focused URL alone for a missing background pane", async () => {
  const threads = await setup("family-panels");
  threads[1] = { ...threads[1]!, olderSettled: true };
  threads[2] = { ...threads[2]!, deleted: true };
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  await expect
    .element(
      screen.getByTestId(`session-view-${threads[1]!.id}`).getByText("family-panels-1: question 0"),
    )
    .toBeVisible();
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id), "replace"));
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[0]!.id}`),
  );
  const missing = scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id);
  await act(() => {
    sessionPanelStore.getState().openSession(missing, "panel");
    sessionPanelStore
      .getState()
      .openSession(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id), "replace");
  });
  await expect
    .element(screen.getByTestId(`session-view-${missing.threadId}`).getByRole("status"))
    .toHaveTextContent(
      "Conversation unavailable. Choose another conversation or close this panel.",
    );
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[0]!.id}`);
});
