import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS, ThreadId } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// The routes code-split these; loading them with the file keeps their ~11s cold compile off the first test.
import "../components/ThreadRouteView";
import "./SessionPanelWorkspace";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import { openSessionInPanels } from "./openSession";
import { SESSION_PANEL_STORAGE_KEY, sessionPanelStore } from "./store";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../test/render";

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

async function setup() {
  await page.viewport(1800, 1000);
  appAtomRegistry.reset();
  sessionPanelStore.setState({
    enabled: false,
    linkMode: "newpanel",
    notice: null,
    layout: { version: 2, groups: [], focusedGroupId: null, root: null },
  });
  useThreadSelectionStore.getState().clearSelection();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
}

/** A per-test clipboard, never the user's OS clipboard. */
function clipboard(failure?: Error, pending?: Promise<void>) {
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let text = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        await pending;
        if (failure) throw failure;
        text = value;
      },
      readText: async () => text,
    },
  });
  return {
    [Symbol.dispose]() {
      if (previous) Object.defineProperty(navigator, "clipboard", previous);
      else Reflect.deleteProperty(navigator, "clipboard");
      sessionPanelStore.setState({ enabled: false });
      window.localStorage.removeItem(SESSION_PANEL_STORAGE_KEY);
    },
  };
}

it("copies the inline durable link while streaming with panels OFF, preserving an unsent draft and selection", async () => {
  await setup();
  let confirmCopy!: () => void;
  const pending = new Promise<void>((resolve) => {
    confirmCopy = resolve;
  });
  using _clipboard = clipboard(undefined, pending);
  const original = threadWithHistory("copy-off", 1);
  const thread = {
    ...original,
    runs: original.runs.map((run) => ({ ...run, status: "running" as const, completedAt: null })),
    items: original.items.map((item) =>
      item.type === "assistant_message"
        ? { ...item, status: "running" as const, streaming: true, completedAt: null }
        : item,
    ),
  };
  using _environment = installFakeEnvironment([thread]);
  useComposerDraftStore
    .getState()
    .setRuntimeMode(scopeThreadRef(ENVIRONMENT_ID, thread.id), "auto-accept-edits");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const editor = screen.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Stop generation", exact: true }))
    .toBeVisible();
  await editor.fill("Keep this unsent draft");
  const selected = editor.element().firstChild!;
  const range = document.createRange();
  range.selectNodeContents(selected);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  const focused = document.activeElement;
  const action = screen.getByRole("button", { name: "Copy link", exact: true });
  await expect.element(action).toBeVisible();
  expect(action.element().closest("[data-chat-composer-overlay]")).not.toBeNull();
  const controls = action
    .element()
    .closest("[data-chat-composer-footer-controls], [data-chat-composer-resting-controls]");
  expect(controls).not.toBeNull();
  const permissions = controls!.querySelector('[data-composer-shortcut="composer.mode"]');
  expect(permissions).not.toBeNull();
  expect(action.element().parentElement).toBe(permissions!.parentElement!.parentElement);
  const actionBounds = action.element().getBoundingClientRect();
  const permissionsBounds = permissions!.getBoundingClientRect();
  expect(Math.abs(actionBounds.y - permissionsBounds.y)).toBeLessThanOrEqual(2);
  expect(actionBounds.left).toBeGreaterThanOrEqual(permissionsBounds.right);
  await action.click();
  expect(await navigator.clipboard.readText()).toBe("");
  confirmCopy();
  // Upstream copies silently (no success toast since v0.1.10).
  await vi.waitFor(async () =>
    expect(await navigator.clipboard.readText()).toBe("archy-t3://v2/environment-render/copy-off"),
  );
  await expect.element(editor).toHaveTextContent("Keep this unsent draft");
  expect(document.activeElement).toBe(focused);
  expect(window.getSelection()!.toString()).toBe("Keep this unsent draft");
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${thread.id}`);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it("copies the clicked displayed pane through focus, tab and group moves without routing", async () => {
  await setup();
  using _clipboard = clipboard();
  const threads = ["copy-alpha", "copy-beta", "copy-gamma"].map((name) =>
    threadWithHistory(name, 1),
  );
  using _environment = installFakeEnvironment(threads);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = stubGlobal("desktopBridge", {
    ...window.desktopBridge,
    onMenuAction: () => () => {},
    getWindowZoomFactor: () => 1,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    showContextMenu: vi.fn().mockResolvedValue(null),
  });
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  const view = (index: number) => screen.getByTestId(`session-view-${threads[index]!.id}`);
  await expect.element(view(1).getByTestId("composer-editor")).toBeVisible();
  await view(1).getByTestId("composer-editor").fill("Beta stays unsent");
  for (const index of [0, 1]) {
    const path = router.state.location.pathname;
    const focused = sessionPanelStore.getState().layout.focusedGroupId;
    await view(index).getByRole("button", { name: "Copy link", exact: true }).click();
    await vi.waitFor(async () =>
      expect(await navigator.clipboard.readText()).toBe(
        `archy-t3://v2/environment-render/${threads[index]!.id}`,
      ),
    );
    expect(router.state.location.pathname).toBe(path);
    expect(sessionPanelStore.getState().layout.focusedGroupId).toBe(focused);
  }
  await page.viewport(1000, 1000);
  for (const index of [0, 1]) {
    const action = view(index).getByRole("button", { name: "Copy link", exact: true });
    await expect.element(action).toBeVisible();
    await vi.waitFor(() => {
      const surface = action.element().closest("[data-chat-composer-main-surface]")!;
      const actionBounds = action.element().getBoundingClientRect();
      const surfaceBounds = surface.getBoundingClientRect();
      expect(actionBounds.left).toBeGreaterThanOrEqual(surfaceBounds.left);
      expect(actionBounds.right).toBeLessThanOrEqual(surfaceBounds.right);
    });
  }
  await page.viewport(1800, 1000);
  const keyboardPath = router.state.location.pathname;
  const keyboardFocus = sessionPanelStore.getState().layout.focusedGroupId;
  (
    view(0).getByRole("button", { name: "Copy link", exact: true }).element() as HTMLElement
  ).focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(async () =>
    expect(await navigator.clipboard.readText()).toBe(
      "archy-t3://v2/environment-render/copy-alpha",
    ),
  );
  expect(router.state.location.pathname).toBe(keyboardPath);
  expect(sessionPanelStore.getState().layout.focusedGroupId).toBe(keyboardFocus);
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id), "tab"));
  await expect.element(view(2).getByTestId("composer-editor")).toBeVisible();
  // Arrange a moved group; pointer movement is covered by the workspace suite.
  await act(() => {
    const state = sessionPanelStore.getState();
    state.movePanel(state.layout.groups[1]!.id, state.layout.groups[0]!.id);
  });
  await view(2).getByRole("tab", { name: threads[1]!.title, exact: true }).click();
  await expect
    .element(view(1).getByTestId("composer-editor"))
    .toHaveTextContent("Beta stays unsent");
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id), "replace"));
  const path = router.state.location.pathname;
  await view(1).getByRole("button", { name: "Copy link", exact: true }).click();
  await vi.waitFor(async () =>
    expect(await navigator.clipboard.readText()).toBe("archy-t3://v2/environment-render/copy-beta"),
  );
  expect(router.state.location.pathname).toBe(path);
  await expect
    .element(view(1).getByTestId("composer-editor"))
    .toHaveTextContent("Beta stays unsent");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});

it.each(["draft", "server"] as const)(
  "keeps a reserved draft link disabled on the %s route and explains why for keyboard users",
  async (routeKind) => {
    await setup();
    using _clipboard = clipboard();
    using _environment = installFakeEnvironment([]);
    const draftId = DraftId.make("copy-unsaved-draft");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make("reserved-copy-thread"),
      });
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [
          routeKind === "draft" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/reserved-copy-thread`,
        ],
      }),
    );
    await router.load();
    // AppRoot owns the router.
    await using screen = await render(<AppRoot router={router} />, { router: false });
    await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
    const action = screen.getByRole("button", { name: "Copy link", exact: true });
    expect(
      action
        .element()
        .closest("[data-chat-composer-footer-controls], [data-chat-composer-resting-controls]"),
    ).not.toBeNull();
    await expect.element(action).toHaveAttribute("aria-disabled", "true");
    await expect.element(action).toHaveAccessibleDescription(/Save this conversation/);
    (action.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(await navigator.clipboard.readText()).toBe("");
    expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  },
);

it("shows and logs a real clipboard API rejection without reporting success or changing the draft", async () => {
  await setup();
  using _clipboard = clipboard(new DOMException("Clipboard permission denied", "NotAllowedError"));
  const thread = threadWithHistory("copy-denied", 1);
  using _environment = installFakeEnvironment([thread]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await screen.getByTestId("composer-editor").fill("Do not send this");
  using logged = vi.spyOn(console, "error").mockImplementation(() => {});
  await screen.getByRole("button", { name: "Copy link", exact: true }).click();
  await expect.element(page.getByText("Failed to copy link", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Link copied", { exact: true })).not.toBeInTheDocument();
  expect(logged).toHaveBeenCalledWith(expect.objectContaining({ target: "session link" }));
  expect(await navigator.clipboard.readText()).toBe("");
  await expect.element(screen.getByTestId("composer-editor")).toHaveTextContent("Do not send this");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});
