import {
  bootBridgeCalls,
  bootRejectedBridgeCalls,
  bridgeCalls,
  forwardedPreviews,
  realLocalStorage,
  rejectedBridgeCalls,
  resetPopOutWindow,
  shownContextMenus,
} from "../../test/popOutWindow";
import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  DiscoveredLocalServer,
  POP_OUT_FILE_SEARCH_PARAM,
  WS_METHODS,
  type ClientSettings,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import type { OpenPreviewMutation } from "~/browser/openFileInPreview";
// The routes code-split these; loading them with the file keeps their cold compile off the first test.
import "../components/ThreadRouteView";
import { openDiscoveredPort } from "~/components/preview/openDiscoveredPort";
import { openTerminalLinkInPreview } from "~/components/preview/openTerminalLinkInPreview";
import { COMPOSER_DRAFT_STORAGE_KEY } from "~/composerDraftStore";
import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { emptyLayout } from "../sessionPanels/layout";
import { sessionPanelStore } from "../sessionPanels/store";
import {
  answerRpc,
  emitShellSnapshot,
  emitThreadArchived,
  emitThreadDeleted,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { startPopOutServiceList } from "./popOutServices";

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

async function setup(name: string, settings: Partial<ClientSettings> = {}) {
  resetPopOutWindow({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...settings,
  });
  await page.viewport(1400, 1000);
  appAtomRegistry.reset();
  sessionPanelStore.setState({ enabled: false, notice: null, layout: emptyLayout() });
  // Each mount hydrates from the bridge, as a pop-out does once at boot.
  __resetClientSettingsPersistenceForTests();
  return threadWithHistory(`${name}-popped`, 1);
}

const threadPath = (thread: FakeThread) => `/${ENVIRONMENT_ID}/${thread.id}`;

async function mountApp(thread: FakeThread) {
  const router = getRouter(createMemoryHistory({ initialEntries: [threadPath(thread)] }));
  await router.load();
  return { router, screen: await render(<AppRoot router={router} />, { router: false }) };
}

type RenderedApp = Awaited<ReturnType<typeof mountApp>>["screen"];

const SERVER = Schema.decodeSync(DiscoveredLocalServer)({
  host: "localhost",
  port: 5173,
  url: "http://localhost:5173/",
  processName: null,
  pid: null,
  terminal: null,
});

/** A desktop with the integrated browser, so links choose the app's preview. */
function withPreviewBridge(): Disposable {
  const bridge = window.desktopBridge as { preview?: unknown };
  bridge.preview = {};
  return {
    [Symbol.dispose]: () => {
      delete bridge.preview;
    },
  };
}

it("boots through the pop-out service list with no rejected desktop call, theme sync included, showing only the chat", async () => {
  const thread = await setup("boot");
  using _environment = installFakeEnvironment([thread, threadWithHistory("boot-other", 1)]);
  await act(() => sessionPanelStore.getState().setEnabled(true));
  const router = getRouter(createMemoryHistory({ initialEntries: [threadPath(thread)] }));
  // Acquired before the render, so it is disposed after the screen unmounts.
  using _services = { [Symbol.dispose]: startPopOutServiceList(router) };
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  expect(bootBridgeCalls).toContain("setTheme"); // useTheme's module-load sync reached the allowed channel
  expect(bootRejectedBridgeCalls).toEqual([]);
  // Client settings hydrate once per page, at module load or at this mount.
  expect([...bootBridgeCalls, ...bridgeCalls]).toContain("getClientSettings");
  expect(rejectedBridgeCalls).toEqual([]);
  expect(screen.getByRole("button", { name: "New thread", exact: true }).elements()).toHaveLength(
    0,
  );
  expect(screen.getByTestId("session-panel-workspace").elements()).toHaveLength(0);
});

it("stays on its chat when code tries to navigate", async () => {
  const thread = await setup("pin");
  const other = threadWithHistory("pin-other", 1);
  using _environment = installFakeEnvironment([thread, other]);
  const { router, screen: mounted } = await mountApp(thread);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  // Keyboard shortcuts and the palette are not asserted here: their commands are never installed in a
  // pop-out, so a key press could not fail this test. They stay in the hand test (B7 step 5).
  const path = threadPath(thread);
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: other.id },
  });
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(path));
  await router.navigate({ to: "/settings/general" });
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(path));
});

it("shows an MCP-launched chat whose id needs encoding, opened at the desktop's encoded URL", async () => {
  await setup("mcp");
  // The id shape `t3_thread_launch` gives a chat; its ":" are percent-encoded in the window URL.
  const thread = threadWithHistory(`mcp:launch:${"2aacb852".repeat(8)}`, 1);
  using _environment = installFakeEnvironment([thread]);
  // Built as popOutWindows.ts builds the window's hash route.
  const encodedPath = `/${encodeURIComponent(ENVIRONMENT_ID)}/${encodeURIComponent(thread.id)}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [encodedPath] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
});

it("shows a file pop-out as that file, rendered, and none of its chat", async () => {
  const thread = await setup("file");
  using _environment = installFakeEnvironment([thread], { answerProjectFiles: true });
  const notes = "/workspace/render/docs/notes.md";
  using _files = answerRpc(WS_METHODS.projectsReadFile, () => {
    const contents = "# Reading notes\n\nWide enough to read.";
    return Effect.succeed({
      relativePath: notes,
      contents,
      byteLength: contents.length,
      truncated: false,
    });
  });
  // Built as popOutWindows.ts builds a file window's hash route.
  const search = `?${POP_OUT_FILE_SEARCH_PARAM}=${encodeURIComponent(notes)}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [threadPath(thread) + search] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const fileWindow = screen.getByTestId("markdown-file-window");
  await expect.element(fileWindow.getByRole("heading", { name: "Reading notes" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "notes.md", level: 1 })).toBeVisible();
  expect(screen.getByTestId("composer-editor").elements()).toHaveLength(0);
  expect(rejectedBridgeCalls).toEqual([]);
});

it("offers neither Open in new window nor items that navigate away in its header menu", async () => {
  const thread = await setup("menu");
  // The desktop hosts this chat, so only the window kind keeps the entry out.
  appAtomRegistry.set(hostEnvironmentIdAtom, ENVIRONMENT_ID);
  using _environment = installFakeEnvironment([thread]);
  const { screen: mounted } = await mountApp(thread);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await screen.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  await vi.waitFor(() => expect(shownContextMenus).toHaveLength(1));
  const ids = shownContextMenus[0]!.map((item) => item.id);
  expect(ids).toContain("rename");
  for (const id of ["open-in-new-window", "new-thread-on-branch", "project-settings"]) {
    expect(ids).not.toContain(id);
  }
});

it("keeps pop-out drafts out of saved storage", async () => {
  const thread = await setup("draft");
  using _environment = installFakeEnvironment([thread]);
  const { screen: mounted } = await mountApp(thread);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await userEvent.type(screen.getByTestId("composer-editor"), "pop-out draft");
  window.dispatchEvent(new Event("beforeunload"));
  await vi.waitFor(() =>
    expect(window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "").toContain(
      "pop-out draft",
    ),
  );
  expect(realLocalStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "").not.toContain("pop-out draft");
});

// The pop-out must never open its own preview session; the main window opens it.
const openOwnPreview: OpenPreviewMutation = () =>
  Promise.resolve(AsyncResult.failure(Cause.die(new Error("The pop-out opened its own preview."))));

it.each([
  {
    path: "a chat link",
    open: (screen: RenderedApp) => screen.getByRole("link", { name: "app" }).click(),
  },
  {
    path: "a server in the details panel",
    open: (_screen: RenderedApp, thread: FakeThread) =>
      openDiscoveredPort({
        threadRef: scopeThreadRef(ENVIRONMENT_ID, thread.id),
        port: SERVER,
        openPreview: openOwnPreview,
      }),
  },
  {
    path: "a terminal link",
    open: (_screen: RenderedApp, thread: FakeThread) =>
      openTerminalLinkInPreview({
        url: "http://localhost:5173/",
        threadRef: scopeThreadRef(ENVIRONMENT_ID, thread.id),
        openPreview: openOwnPreview,
        fallbackToBrowser: () => {
          throw new Error("The terminal link left the app.");
        },
        forceBrowser: false,
      }),
  },
])("sends preview links to the main window from $path", async ({ open }) => {
  const base = await setup("link", { browserLinkTarget: "app" });
  const thread: FakeThread = {
    ...base,
    items: base.items.map((item) =>
      item.type === "assistant_message" ? { ...item, text: "[app](http://localhost:5173/)" } : item,
    ),
  };
  using _environment = installFakeEnvironment([thread]);
  using _preview = withPreviewBridge();
  const { screen: mounted } = await mountApp(thread);
  await using screen = mounted;
  await expect.element(screen.getByRole("link", { name: "app" })).toBeVisible();
  await open(screen, thread);
  await vi.waitFor(() =>
    expect(forwardedPreviews).toEqual([
      { environmentId: ENVIRONMENT_ID, threadId: thread.id, url: "http://localhost:5173/" },
    ]),
  );
});

const HIDE_TAGGED = { serverSettings: { hideTaggedThreads: true, hiddenThreadTags: ["hidden"] } };
type GoneRow = {
  readonly case: string;
  readonly others: number;
  /** The popped-out chat is an off-shell subagent of the first other chat. */
  readonly offShellChild?: true;
  readonly hide?: true;
  readonly goAway: (thread: FakeThread, rest: ReadonlyArray<FakeThread>) => Promise<void>;
};

// The server's shell query leaves deleted threads out (ProjectionStore.ts:6524), so the shell
// stream sends thread.removed and the reducer drops the row; the chat's own subscription gets
// thread.deleted.
const deleteChat: GoneRow["goAway"] = async (thread, rest) => {
  await emitShellSnapshot(rest);
  await emitThreadDeleted(thread);
};

it.each<GoneRow>([
  { case: "deleted while another chat remains", others: 1, goAway: deleteChat },
  { case: "deleted when it was the last chat", others: 0, goAway: deleteChat },
  // Only the chat's own subscription has heard, so nothing but its archivedAt says it is gone.
  { case: "archived", others: 1, goAway: (thread) => emitThreadArchived(thread) },
  {
    case: "hidden by a tag filter",
    others: 1,
    hide: true,
    // ThreadRouteView would redirect "/" here.
    goAway: (thread, rest) => emitShellSnapshot([{ ...thread, tags: ["hidden"] }, ...rest]),
  },
  {
    case: "an off-shell child whose parent gets hidden",
    others: 1,
    offShellChild: true,
    hide: true,
    goAway: (thread, [parent, ...rest]) =>
      emitShellSnapshot([{ ...parent!, tags: ["hidden"] }, thread, ...rest]),
  },
])(
  "says the chat is gone when it is $case",
  async ({ case: name, others, offShellChild, hide, goAway }) => {
    const slug = name.replaceAll(" ", "-");
    const rest = Array.from({ length: others }, (_, index) =>
      threadWithHistory(`gone-${index}-${slug}`, 1),
    );
    const popped = await setup(`gone-${slug}`);
    const thread: FakeThread = offShellChild
      ? { ...popped, subagentOf: rest[0]!.id, offShell: true }
      : popped;
    using _environment = installFakeEnvironment([thread, ...rest], hide ? HIDE_TAGGED : {});
    const { router, screen: mounted } = await mountApp(thread);
    await using screen = mounted;
    await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
    await goAway(thread, rest);
    await expect.element(screen.getByText("This chat is no longer available.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Close window" })).toBeVisible();
    expect(router.state.location.pathname).toBe(threadPath(thread));
  },
);
