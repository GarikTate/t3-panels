import "../../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildNewChatLink,
  DEFAULT_CLIENT_SETTINGS,
  type DesktopAppActivationRequest,
  type DesktopAppActivationResponse,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { createNewThreadHandler } from "~/hooks/useHandleNewThread";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openSessionInPanels } from "~/sessionPanels/openSession";
import { SESSION_PANEL_STORAGE_KEY, sessionPanelStore } from "~/sessionPanels/store";
import { readThreadShell } from "~/state/entities";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

function desktop() {
  const previous = window.desktopBridge;
  let ready = false;
  let receive: ((request: DesktopAppActivationRequest) => void) | null = null;
  const completed = new Map<string, (response: DesktopAppActivationResponse) => void>();
  const off = () => () => {};
  window.desktopBridge = {
    getAppBranding: () => null,
    getSystemLocale: () => null,
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentBearerToken: async () => "fixture-only-native-auth",
    getLocalEnvironmentEnabled: () => true,
    getRelayTelemetryEnabled: () => false,
    getWindowZoomFactor: () => 1,
    onQuitShortcut: off,
    onMenuAction: off,
    onSshPasswordPrompt: off,
    onTrackpadScrollBegin: off,
    onTrackpadScrollEnd: off,
    appActivation: {
      isPending: async (requestId: string) => completed.has(requestId),
      setReady: async (value: boolean) => {
        ready = value;
      },
      onRequest: (listener: (request: DesktopAppActivationRequest) => void) => {
        receive = listener;
        return () => {
          receive = null;
        };
      },
      complete: async (response: DesktopAppActivationResponse) => {
        completed.get(response.requestId)?.(response);
        completed.delete(response.requestId);
      },
    },
  } as unknown as NonNullable<typeof window.desktopBridge>;
  let sequence = 0;
  return {
    ready: () => ready,
    open(href: string) {
      const requestId = `native-browser-${++sequence}`;
      return new Promise<DesktopAppActivationResponse>((resolve) => {
        completed.set(requestId, resolve);
        receive!({ version: 1, requestId, type: "open-thread", href });
      });
    },
    [Symbol.dispose]() {
      if (previous) window.desktopBridge = previous;
      else delete window.desktopBridge;
      sessionPanelStore.setState({ enabled: false });
      window.localStorage.removeItem(SESSION_PANEL_STORAGE_KEY);
    },
  };
}

it("resolves durable native targets before changing panels, preserves drafts, deduplicates, and falls back OFF", async () => {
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
  const threads = Array.from({ length: 9 }, (_, i) => ({
    ...threadWithHistory(i === 1 ? "thread:delegated/mcp%3A1" : `native-${i}`, 1),
    ...(i === 1 ? { olderSettled: true as const } : {}),
  }));
  using _environment = installFakeEnvironment(threads, {
    acceptCommands: true,
    answerProjectFiles: true,
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // Connect the web fixture before installing a desktop transport, then mount the coordinator afresh.
  await using initial = await render(<AppRoot router={router} />, { router: false });
  await expect.element(initial.getByTestId("composer-editor")).toBeVisible();
  await initial.unmount();
  using bridge = desktop();
  // AppRoot owns the real application router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await vi.waitFor(() => expect(bridge.ready()).toBe(true));
  await act(() => sessionPanelStore.getState().setEnabled(true));
  const first = screen.getByTestId("composer-editor").first();
  await first.fill("Unsent original native draft");
  const firstEditor = first.element();
  const settledRef = scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id);
  expect(readThreadShell(settledRef)).toBeNull();
  await expect(
    bridge.open(`archy-t3://v2/${ENVIRONMENT_ID}/${threads[1]!.id}`),
  ).resolves.toMatchObject({ ok: true });
  await expect
    .element(screen.getByTestId(`session-view-${threads[1]!.id}`).getByTestId("composer-editor"))
    .toBeVisible();
  expect(firstEditor.isConnected).toBe(true);
  expect(firstEditor.textContent).toBe("Unsent original native draft");
  await expect(
    bridge.open(`archy-t3://v2/${ENVIRONMENT_ID}/${threads[1]!.id}`),
  ).resolves.toMatchObject({ ok: true });
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(2);
  const rapid = await act(() =>
    Promise.all([
      bridge.open(`archy-t3://v2/${ENVIRONMENT_ID}/${threads[2]!.id}`),
      bridge.open(`archy-t3://v2/${ENVIRONMENT_ID}/${threads[3]!.id}`),
    ]),
  );
  expect(rapid.map((response) => response.ok)).toEqual([true, true]);
  expect(
    sessionPanelStore
      .getState()
      .layout.groups.slice(-2)
      .map((group) => group.tabs[0]!.threadRef.threadId),
  ).toEqual([threads[2]!.id, threads[3]!.id]);
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[3]!.id}`),
  );
  const beforeMissing = sessionPanelStore.getState().layout;
  const beforePath = router.state.location.pathname;
  for (const href of [
    `archy-t3://v2/${ENVIRONMENT_ID}/missing`,
    "archy-t3://v2/foreign/thread",
    `archy-t3://v2/${ENVIRONMENT_ID}/C:/file`,
  ]) {
    await expect(bridge.open(href)).resolves.toMatchObject({ ok: false });
    expect(sessionPanelStore.getState().layout).toBe(beforeMissing);
    expect(router.state.location.pathname).toBe(beforePath);
  }
  const prompt = "Fix A&B #3 + 50% off?\nLine 2 ✅\nLink: https://x.test/a?b=1&c=2#d";
  const newChat = buildNewChatLink({
    environmentId: ENVIRONMENT_ID,
    projectRoot: "/workspace/render",
    prompt,
  });
  // An empty draft of the same project in its own panel: the first link's new draft replaces it.
  sessionPanelStore.getState().setPendingPlacement({ mode: "panel" });
  const emptyDraft = await act(() =>
    createNewThreadHandler(router)({ environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID }),
  );
  const emptyRef = scopeThreadRef(ENVIRONMENT_ID, emptyDraft!.threadId);
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(5));
  const newChats: unknown[] = [];
  for (const expectedPanels of [5, 6]) {
    const opened = await act(() => bridge.open(newChat));
    expect(opened).toMatchObject({ ok: true });
    const threadId = opened.ok ? opened.threadId : null;
    expect(sessionPanelStore.getState().layout.groups).toHaveLength(expectedPanels);
    expect(useComposerDraftStore.getState().getDraftIdByRef(emptyRef)).toBeNull();
    await expect
      .element(screen.getByTestId(`session-view-${emptyRef.threadId}`))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("Conversation unavailable")).not.toBeInTheDocument();
    const composer = screen.getByTestId(`session-view-${threadId}`).getByTestId("composer-editor");
    // The editor renders each line as its own paragraph, so its text has no newlines.
    await vi.waitFor(() =>
      expect(composer.element().textContent).toBe(prompt.replaceAll("\n", "")),
    );
    const draftId = useComposerDraftStore
      .getState()
      .getDraftIdByRef(scopeThreadRef(ENVIRONMENT_ID, threadId!));
    expect(useComposerDraftStore.getState().getComposerDraft(draftId!)?.prompt).toBe(prompt);
    newChats.push(threadId);
  }
  expect(new Set(newChats).size).toBe(2);
  await act(() => {
    for (const thread of threads.slice(2, 8))
      openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, thread.id), "panel");
  });
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(8);
  await expect(
    bridge.open(`archy-t3://v2/${ENVIRONMENT_ID}/${threads[8]!.id}`),
  ).resolves.toMatchObject({ ok: true });
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(9);
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threads[8]!.id}`),
  );
  await act(() => sessionPanelStore.getState().setEnabled(false));
  await expect(
    bridge.open(`archy-t3://v2/${ENVIRONMENT_ID}/${threads[0]!.id}`),
  ).resolves.toMatchObject({ ok: true });
  await expect
    .element(screen.getByTestId("composer-editor"))
    .toHaveTextContent("Unsent original native draft");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
});
