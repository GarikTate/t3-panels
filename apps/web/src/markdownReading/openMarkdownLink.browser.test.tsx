import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  type PopOutOpenResult,
  type PopOutThreadTarget,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// The routes code-split these; loading them with the file keeps their cold compile off the first test.
import "../components/ThreadRouteView";
import "../sessionPanels/SessionPanelWorkspace";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { POP_OUT_WINDOWS_KEY } from "../popOut/popOutSettings";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { emptyLayout } from "../sessionPanels/layout";
import { openSessionInPanels } from "../sessionPanels/openSession";
import { SessionPanelSettings } from "../sessionPanels/SessionPanelSettings";
import { SESSION_PANEL_STORAGE_KEY, sessionPanelStore } from "../sessionPanels/store";
import { clearFakeEnvironmentCache } from "../../test/environmentCache";
import {
  answerRpc,
  assistantItem,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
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

const NOTES = "/workspace/render/docs/notes.md";
const SOURCE = "/workspace/render/src/app.ts";

async function setup(name: string) {
  await page.viewport(1600, 1000);
  appAtomRegistry.reset();
  appAtomRegistry.set(hostEnvironmentIdAtom, ENVIRONMENT_ID);
  await clearFakeEnvironmentCache();
  useRightPanelStore.setState({ byThreadKey: {} });
  sessionPanelStore.setState({
    enabled: false,
    linkMode: "newpanel",
    newPanelSide: "right",
    markdownOpen: "window",
    recentGroupIds: [],
    notice: null,
    flash: null,
    layout: emptyLayout(),
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const base = threadWithHistory(name, 1);
  const thread = {
    ...base,
    items: [
      base.items[0]!,
      assistantItem(
        base.id,
        base.runs[0]!.id,
        `${name}-links`,
        1,
        `Read [the notes](${NOTES}) and [the source](${SOURCE}).`,
      ),
    ],
  };
  return [thread, threadWithHistory(`${name}-other`, 1)];
}

/** Serves every file read; Markdown gets a heading so the rendered view is visible. */
function answerFiles() {
  return answerRpc(WS_METHODS.projectsReadFile, (input: { readonly relativePath: string }) => {
    const contents = input.relativePath.endsWith(".md")
      ? "# Reading notes\n\nWide enough to read."
      : "export const app = 1;\n";
    return Effect.succeed({
      relativePath: input.relativePath,
      contents,
      byteLength: contents.length,
      truncated: false,
    });
  });
}

let currentRouter: ReturnType<typeof getRouter> | null = null;

async function openApp(threads: Awaited<ReturnType<typeof setup>>) {
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  currentRouter = router;
  await router.load();
  const screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor").first()).toBeVisible();
  return screen;
}

const link = (path: string) =>
  page.getByRole("link", { name: new RegExp(path.split("/").at(-1)!.replace(".", "\\.")) });

const sideSurface = (threadId: ThreadId) =>
  selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    scopeThreadRef(ENVIRONMENT_ID, threadId),
  );

it("opens a Markdown link in its own window by default, and the same link again focuses that window", async () => {
  const threads = await setup("md-window");
  using _environment = installFakeEnvironment(threads, { answerProjectFiles: true });
  using _files = answerFiles();
  // The app boots as a web client; the desktop bridges are installed once it runs, as in the panel tests.
  await using screen = await openApp(threads);
  using _desktop = desktop();
  using popOut = popOutBridge();
  await expect.element(link(NOTES)).toBeVisible();

  await userEvent.click(link(NOTES).element());
  // The chat resolves the link against its workspace, as for the side viewer.
  const relativePath = "docs/notes.md";
  const target = { environmentId: ENVIRONMENT_ID, threadId: threads[0]!.id, relativePath };
  await vi.waitFor(() => expect(popOut.open).toHaveBeenCalledWith(target));
  await expect(popOut.open.mock.results[0]!.value).resolves.toBe("opened");
  // Nothing in the main window moves: no overlay, no side viewer, no panel.
  expect(page.getByRole("dialog").elements()).toHaveLength(0);
  await expect.element(screen.getByTestId("composer-editor").first()).toBeVisible();
  expect(sideSurface(threads[0]!.id)).toBeNull();
  expect(sessionPanelStore.getState().layout.groups).toEqual([]);

  await userEvent.click(link(NOTES).element());
  await vi.waitFor(() => expect(popOut.open).toHaveBeenCalledTimes(2));
  expect(popOut.open.mock.calls[1]).toEqual([target]);
  await expect(popOut.open.mock.results[1]!.value).resolves.toBe("focused");
  expect(popOut.windows).toEqual(new Set([JSON.stringify(target)]));
  expect(sideSurface(threads[0]!.id)).toBeNull();
});

it("falls back to the side viewer, or a panel while panels are on, where pop-out windows are unavailable", async () => {
  const threads = await setup("md-fallback");
  using _environment = installFakeEnvironment(threads, { answerProjectFiles: true });
  using _files = answerFiles();
  await using screen = await openApp(threads);
  using _desktop = desktop();
  using popOut = popOutBridge();
  window.localStorage.setItem(POP_OUT_WINDOWS_KEY, "false");
  await expect.element(link(NOTES)).toBeVisible();

  await userEvent.click(link(NOTES).element());
  await vi.waitFor(() => expect(sideSurface(threads[0]!.id)).toMatchObject({ kind: "file" }));

  useRightPanelStore.setState({ byThreadKey: {} });
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await userEvent.click(link(NOTES).element());
  const filePanel = screen.getByTestId("session-file-view");
  await expect.element(filePanel.getByRole("heading", { name: "Reading notes" })).toBeVisible();
  expect(popOut.open).not.toHaveBeenCalled();
});

it("with New panel and panels on, opens the file as its own panel that closes like any panel", async () => {
  const threads = await setup("md-panel");
  using _environment = installFakeEnvironment(threads, { answerProjectFiles: true });
  using _files = answerFiles();
  await using screen = await openApp(threads);
  using _desktop = desktop();
  using popOut = popOutBridge();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => sessionPanelStore.getState().setMarkdownOpen("panel"));
  await expect.element(link(NOTES)).toBeVisible();

  await userEvent.click(link(NOTES).element());
  const filePanel = screen.getByTestId("session-file-view");
  await expect.element(filePanel.getByRole("heading", { name: "Reading notes" })).toBeVisible();
  await expect.element(filePanel.getByRole("tab", { name: "notes.md" })).toBeVisible();
  expect(sessionPanelStore.getState().layout.groups).toHaveLength(2);
  expect(popOut.open).not.toHaveBeenCalled();
  // The chat keeps its own panel; the file panel never counts as that chat.
  await expect.element(screen.getByTestId(`session-view-${threads[0]!.id}`)).toBeVisible();
  const fileGroupId = sessionPanelStore.getState().layout.focusedGroupId;
  const route = (index: number) => `/${ENVIRONMENT_ID}/${threads[index]!.id}`;
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  await vi.waitFor(() => expect(currentRouter!.state.location.pathname).toBe(route(1)));
  // Focusing the file panel routes to its chat; arriving there must not focus the chat's panel.
  await filePanel.getByRole("tab", { name: "notes.md" }).click();
  await vi.waitFor(() => expect(currentRouter!.state.location.pathname).toBe(route(0)));
  await act(async () => {});
  expect(sessionPanelStore.getState().layout.focusedGroupId).toBe(fileGroupId);

  await filePanel.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect.element(filePanel).not.toBeInTheDocument();
  expect(
    sessionPanelStore.getState().layout.groups.map((group) => group.tabs.map((tab) => tab.file)),
  ).toEqual([[undefined], [undefined]]);
});

it("opens the file in the side viewer, or a panel while panels are on, when the desktop refuses or fails the window", async () => {
  const threads = await setup("md-refused");
  using _environment = installFakeEnvironment(threads, { answerProjectFiles: true });
  using _files = answerFiles();
  await using screen = await openApp(threads);
  using _desktop = desktop();
  // The desktop's own switch is off although this window's copy says on.
  let answer = async (): Promise<PopOutOpenResult> => "disabled";
  using popOut = popOutBridge(() => answer());
  await expect.element(link(NOTES)).toBeVisible();

  await userEvent.click(link(NOTES).element());
  await vi.waitFor(() => expect(sideSurface(threads[0]!.id)).toMatchObject({ kind: "file" }));
  expect(popOut.open).toHaveBeenCalledTimes(1);

  useRightPanelStore.setState({ byThreadKey: {} });
  answer = () => Promise.reject(new Error("Only chats on this computer's own server can open."));
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  using _logged = { [Symbol.dispose]: () => errors.mockRestore() };
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await userEvent.click(link(NOTES).element());
  const filePanel = screen.getByTestId("session-file-view");
  await expect.element(filePanel.getByRole("heading", { name: "Reading notes" })).toBeVisible();
  expect(popOut.open).toHaveBeenCalledTimes(2);
  expect(sideSurface(threads[0]!.id)).toBeNull();
});

it("keeps opening a non-Markdown file in the side viewer", async () => {
  const threads = await setup("md-other");
  using _environment = installFakeEnvironment(threads, { answerProjectFiles: true });
  using _files = answerFiles();
  await using _screen = await openApp(threads);
  using _desktop = desktop();
  using popOut = popOutBridge();
  await expect.element(link(SOURCE)).toBeVisible();

  await userEvent.click(link(SOURCE).element());
  await vi.waitFor(() => expect(sideSurface(threads[0]!.id)).toMatchObject({ kind: "file" }));
  expect(popOut.open).not.toHaveBeenCalled();
});

it("saves the Open Markdown files in choice from its settings row", async () => {
  await setup("md-setting");
  using _desktop = desktop();
  await using screen = await render(<SessionPanelSettings />);
  const select = screen.getByRole("combobox", { name: "Open Markdown files in" });
  await expect.element(select).toHaveTextContent("New window");
  await select.click();
  await page.getByRole("option", { name: "New panel" }).click();
  await vi.waitFor(() => expect(sessionPanelStore.getState().markdownOpen).toBe("panel"));
  await expect.element(select).toHaveTextContent("New panel");
});

function desktop() {
  const previous = window.desktopBridge;
  window.desktopBridge = {
    ...previous,
    onMenuAction: () => () => {},
    getWindowZoomFactor: () => 1,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    showContextMenu: vi.fn().mockResolvedValue(null),
  } as NonNullable<typeof window.desktopBridge>;
  return {
    [Symbol.dispose]() {
      if (previous) window.desktopBridge = previous;
      else delete window.desktopBridge;
      sessionPanelStore.setState({ enabled: false });
      window.localStorage.removeItem(SESSION_PANEL_STORAGE_KEY);
    },
  };
}

/** The main window's pop-out bridge; like the desktop, one window per target, focused on reopen. */
function popOutBridge(answer?: () => Promise<PopOutOpenResult>) {
  const windows = new Set<string>();
  const open = vi.fn(async (target: PopOutThreadTarget): Promise<PopOutOpenResult> => {
    if (answer) return answer();
    const key = JSON.stringify(target);
    if (windows.has(key)) return "focused";
    windows.add(key);
    return "opened";
  });
  window.t3PopOut = {
    windowKind: "main",
    open,
    setEnabled: vi.fn(async () => {}),
    openPreviewInMain: vi.fn(async () => {}),
    onPreviewRequest: () => () => {},
  };
  return {
    open,
    windows,
    [Symbol.dispose]() {
      delete window.t3PopOut;
      window.localStorage.removeItem(POP_OUT_WINDOWS_KEY);
    },
  };
}
