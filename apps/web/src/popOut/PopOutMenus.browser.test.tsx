import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  DEFAULT_CLIENT_SETTINGS,
  type ContextMenuItem,
  type PopOutOpenResult,
  type PopOutPreviewRequest,
  type PopOutThreadTarget,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// The routes code-split these; loading them with the file keeps their cold compile off the first test.
import "../components/ThreadRouteView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { emptyLayout } from "../sessionPanels/layout";
import { SESSION_PANEL_STORAGE_KEY, sessionPanelStore } from "../sessionPanels/store";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
import { startPopOutHost } from "./popOutHost";
import { POP_OUT_WINDOWS_KEY } from "./popOutSettings";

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
// Settings' T3 Connect sign-in needs a ClerkProvider, which this mount (like a self-hosted build) lacks.
vi.mock(import("../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => false,
}));

/** `host` is what the desktop reads as its own environment; null in WSL-backend mode. */
async function setup(name: string, host: string | null = ENVIRONMENT_ID) {
  await page.viewport(1800, 1000);
  appAtomRegistry.reset();
  appAtomRegistry.set(hostEnvironmentIdAtom, host);
  sessionPanelStore.setState({ enabled: false, notice: null, layout: emptyLayout() });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  window.localStorage.removeItem(POP_OUT_WINDOWS_KEY);
  const preview: { listener: ((request: PopOutPreviewRequest) => void) | null } = {
    listener: null,
  };
  const open = vi.fn(async (_target: PopOutThreadTarget): Promise<PopOutOpenResult> => "opened");
  const setEnabled = vi.fn(async (_enabled: boolean) => {});
  const onPreviewRequest = vi.fn((listener: (request: PopOutPreviewRequest) => void) => {
    preview.listener = listener;
    return () => {};
  });
  window.t3PopOut = {
    windowKind: "main",
    open,
    setEnabled,
    openPreviewInMain: vi.fn(async () => {}),
    onPreviewRequest,
  };
  return {
    home: threadWithHistory(`${name}-home`, 1),
    other: threadWithHistory(`${name}-other`, 1),
    bridge: { open, setEnabled, onPreviewRequest },
    preview,
    [Symbol.dispose]() {
      delete window.t3PopOut;
      window.localStorage.removeItem(POP_OUT_WINDOWS_KEY);
    },
  };
}

/** The main window's desktop bridge; installed after the mount, as the panels tests do. */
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
      window.localStorage.removeItem(SESSION_PANEL_STORAGE_KEY);
    },
  };
}

async function mountApp(threads: ReadonlyArray<FakeThread>) {
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  return router;
}

const menuIds = (call: ReadonlyArray<unknown> | undefined) =>
  ((call?.[0] ?? []) as ReadonlyArray<ContextMenuItem<string>>).map((item) => item.id);

it("offers Open in new window on a local chat's sidebar and header menus and opens it", async () => {
  using fixture = await setup("menus");
  const { home, other, bridge } = fixture;
  using _environment = installFakeEnvironment([home, other]);
  const router = await mountApp([home, other]);
  // Started before the render, as appInit does.
  using _host = { [Symbol.dispose]: startPopOutHost(router) };
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using desktopBridge = desktop();
  const { menu } = desktopBridge;
  menu.mockResolvedValueOnce("open-in-new-window");
  // The sidebar shift guard drops pointer presses on a row that appeared under 500ms ago; keys pass.
  (
    screen
      .getByRole("button", { name: new RegExp(other.title) })
      .first()
      .element() as HTMLElement
  ).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await vi.waitFor(() =>
    expect(menu.mock.calls[0]![0]).toContainEqual(
      expect.objectContaining({ id: "open-in-new-window", label: "Open in new window" }),
    ),
  );
  await vi.waitFor(() =>
    expect(bridge.open).toHaveBeenCalledWith({ environmentId: ENVIRONMENT_ID, threadId: other.id }),
  );
  await screen.getByRole("button", { name: `Thread actions for ${home.title}` }).click();
  await vi.waitFor(() => expect(menu).toHaveBeenCalledTimes(2));
  expect(menuIds(menu.mock.calls[1])[0]).toBe("open-in-new-window");
});

it("hides every entry and tells the desktop when Pop-out windows is turned off", async () => {
  using fixture = await setup("off");
  const { home, other, bridge } = fixture;
  using _environment = installFakeEnvironment([home, other]);
  const router = await mountApp([home, other]);
  const stopHost = startPopOutHost(router);
  using _host = { [Symbol.dispose]: stopHost };
  expect(startPopOutHost(router)).toBe(stopHost); // the app's host is the only one
  expect(bridge.onPreviewRequest).toHaveBeenCalledTimes(1);
  expect(bridge.setEnabled.mock.calls).toEqual([[true]]);
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using desktopBridge = desktop();
  const { menu } = desktopBridge;
  await router.navigate({ to: "/settings/general" });
  // Settings opens in a modal, outside the app's container.
  await page.getByRole("switch", { name: "Pop-out windows" }).click();
  await vi.waitFor(() => expect(bridge.setEnabled.mock.calls).toEqual([[true], [false]]));
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: home.id },
  });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: new RegExp(other.title) }).first(), {
    button: "right",
  });
  await screen.getByRole("button", { name: `Thread actions for ${home.title}` }).click();
  await vi.waitFor(() => expect(menu).toHaveBeenCalledTimes(2));
  expect(menuIds(menu.mock.calls[0])).not.toContain("open-in-new-window");
  expect(menuIds(menu.mock.calls[1])).not.toContain("open-in-new-window");
  expect(menuIds(menu.mock.calls[1])).toContain("rename");
});

it("offers no Open in new window when the desktop does not host the chat's environment (WSL backend)", async () => {
  using fixture = await setup("wsl", null);
  const { home, other } = fixture;
  using _environment = installFakeEnvironment([home, other]);
  const router = await mountApp([home, other]);
  using _host = { [Symbol.dispose]: startPopOutHost(router) };
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using desktopBridge = desktop();
  const { menu } = desktopBridge;
  // The sidebar shift guard drops pointer presses on a row that appeared under 500ms ago; keys pass.
  (
    screen
      .getByRole("button", { name: new RegExp(other.title) })
      .first()
      .element() as HTMLElement
  ).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await screen.getByRole("button", { name: `Thread actions for ${home.title}` }).click();
  await vi.waitFor(() => expect(menu).toHaveBeenCalledTimes(2));
  expect(menuIds(menu.mock.calls[0])).not.toContain("open-in-new-window");
  expect(menuIds(menu.mock.calls[1])).not.toContain("open-in-new-window");
  expect(menuIds(menu.mock.calls[1])).toContain("rename");
});

it("opens a pop-out's preview request on that chat in the main window", async () => {
  using fixture = await setup("preview");
  const { home, other, preview } = fixture;
  using _environment = installFakeEnvironment([home, other]);
  const router = await mountApp([home, other]);
  using _host = { [Symbol.dispose]: startPopOutHost(router) };
  // AppRoot owns the router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  preview.listener!({
    environmentId: ENVIRONMENT_ID,
    threadId: other.id,
    url: "http://localhost:5173/",
  });
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
  );
});
