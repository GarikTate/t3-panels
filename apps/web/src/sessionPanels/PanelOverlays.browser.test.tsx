import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { AppRoot } from "../AppRoot";
// The routes code-split these; loading them with the file keeps their ~11s cold compile off the first test.
import "../components/ThreadRouteView";
import "./SessionPanelWorkspace";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { getRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { sessionPanelStore, SESSION_PANEL_STORAGE_KEY } from "./store";
import { emptyLayout } from "./layout";
import { openSessionInPanels } from "./openSession";
import {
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

async function setup(name: string) {
  await page.viewport(1800, 1000);
  appAtomRegistry.reset();
  sessionPanelStore.setState({
    enabled: false,
    linkMode: "newpanel",
    notice: null,
    layout: emptyLayout(),
  });
  useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    chatWidth: "comfortable",
  });
  return Array.from({ length: 3 }, (_, index) => threadWithHistory(`${name}-${index}`, 1));
}

function desktop() {
  const previous = window.desktopBridge;
  window.desktopBridge = {
    ...previous,
    onMenuAction: () => () => {},
    getWindowZoomFactor: () => 1,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    showContextMenu: async () => null,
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

it("bounds a narrow panel's right sheet and hides it with its retained tab", async () => {
  const threads = await setup("bounded-sheet");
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
  const view = screen.getByTestId(`session-view-${threads[0]!.id}`);
  const editor = view.getByTestId("composer-editor");
  await editor.fill("retained while the sheet is hidden");
  const retained = editor.element();
  await view.getByRole("button", { name: "Toggle right panel", exact: true }).click();
  await expect.element(page.getByLabelText("Open a surface", { exact: true })).toBeVisible();
  const sheet = page.getByRole("dialog");
  const bounds = view.element().getBoundingClientRect();
  await vi.waitFor(() => {
    const popup = sheet.element().getBoundingClientRect();
    expect(popup.left).toBeGreaterThanOrEqual(bounds.left);
    expect(popup.right).toBeLessThanOrEqual(bounds.right);
    expect(popup.top).toBeGreaterThanOrEqual(bounds.top);
    expect(popup.bottom).toBeLessThanOrEqual(bounds.bottom);
  });
  const ref = scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id);
  console.info(
    "PANEL_OVERLAY_EVIDENCE",
    JSON.stringify({
      owner: bounds.toJSON(),
      sheet: sheet.element().getBoundingClientRect().toJSON(),
    }),
  );
  await screen
    .getByTestId(`session-view-${threads[1]!.id}`)
    .getByTestId("composer-editor")
    .fill("another panel stays usable");
  await expect.element(page.getByLabelText("Open a surface", { exact: true })).toBeVisible();
  await act(() => openSessionInPanels(ref, "replace"));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id), "tab"));
  await expect.element(page.getByLabelText("Open a surface", { exact: true })).not.toBeVisible();
  expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).isOpen).toBe(
    true,
  );
  await act(() => openSessionInPanels(ref, "replace"));
  await expect.element(page.getByLabelText("Open a surface", { exact: true })).toBeVisible();
  expect(editor.element()).toBe(retained);
  expect(editor.element().textContent).toContain("retained while the sheet is hidden");
});

it("keeps a narrow panel's details popup inside its owner and suspends it while hidden", async () => {
  const threads = await setup("bounded-details");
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
  const view = screen.getByTestId(`session-view-${threads[0]!.id}`);
  await view.getByRole("button", { name: "Toggle thread details panel", exact: true }).click();
  const popup = page.getByRole("dialog", { name: "Thread details", exact: true });
  await expect.element(popup).toBeVisible();
  const bounds = view.element().getBoundingClientRect();
  await vi.waitFor(() => {
    const card = popup.element().getBoundingClientRect();
    expect(card.left).toBeGreaterThanOrEqual(bounds.left);
    expect(card.right).toBeLessThanOrEqual(bounds.right);
    expect(card.bottom).toBeLessThanOrEqual(bounds.bottom);
  });
  const ref = scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id);
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id), "tab"));
  await vi.waitFor(() =>
    expect(
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-thread-details-panel="popover"]'),
      ).some((element) => element.checkVisibility()),
    ).toBe(false),
  );
  expect(
    useRightPanelStore.getState().threadPanelVisibilityByThreadKey[scopedThreadKey(ref)]
      ?.popoverOpen,
  ).toBe(true);
  await act(() => openSessionInPanels(ref, "replace"));
  await expect.element(popup).toBeVisible();
});

it("matches stock reading and composer widths with the same sidebar, preference and details state", async () => {
  const threads = await setup("matched-width");
  await page.viewport(1320, 1000);
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  const ref = scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id);
  const measurements: unknown[] = [];
  for (const details of [false, true]) {
    await act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", details));
    const read = () => {
      const canvas = screen.container.querySelector<HTMLElement>("[data-chat-canvas]")!;
      const composer = screen.container.querySelector<HTMLElement>("[data-chat-composer-stack]")!;
      const lane = screen.container.querySelector<HTMLElement>(".chat-content-lane")!;
      const surface = canvas.closest<HTMLElement>("[data-session-panel-surface]");
      return {
        canvas: canvas.clientWidth,
        composer: composer.getBoundingClientRect().width,
        reading: lane.getBoundingClientRect().width,
        inset: getComputedStyle(canvas).getPropertyValue("--chat-lane-inset-end"),
        cap: getComputedStyle(canvas).getPropertyValue("--chat-content-max-width"),
        border: surface ? surface.offsetWidth - surface.clientWidth : 0,
        sidebar: screen.container
          .querySelector<HTMLElement>("[data-slot=sidebar-gap]")
          ?.getBoundingClientRect().width,
      };
    };
    await act(() => sessionPanelStore.getState().setEnabled(false));
    await vi.waitFor(() => {
      expect(read().canvas).toBeGreaterThan(1000);
      if (details) expect(Number.parseFloat(read().inset)).toBeGreaterThan(0);
      else expect(Number.parseFloat(read().inset)).toBe(0);
    });
    const stock = read();
    await act(() => sessionPanelStore.getState().setEnabled(true));
    await vi.waitFor(() => {
      expect(read().canvas + read().border).toBe(stock.canvas);
      expect(read().sidebar).toBe(stock.sidebar);
      expect(read().cap).toBe(stock.cap);
    });
    const panels = read();
    await act(() => sessionPanelStore.getState().setEnabled(false));
    await page.viewport(1320 - panels.border, 1000);
    await vi.waitFor(() => {
      expect(read().canvas).toBe(panels.canvas);
      expect(Math.abs(read().composer - panels.composer)).toBeLessThanOrEqual(1);
      expect(Math.abs(read().reading - panels.reading)).toBeLessThanOrEqual(1);
      expect(read().sidebar).toBe(panels.sidebar);
      expect(read().cap).toBe(panels.cap);
    });
    measurements.push({ details, stock, panels, matchedInteriorStock: read() });
    await page.viewport(1320, 1000);
  }
  console.info("PANEL_WIDTH_EVIDENCE", JSON.stringify(measurements));
});

it("preserves the stock viewport sheet when panels are off", async () => {
  const threads = await setup("stock-sheet");
  await page.viewport(900, 1000);
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await screen.getByRole("button", { name: "Toggle right panel", exact: true }).click();
  const sheet = page.getByRole("dialog");
  await expect.element(sheet).toBeVisible();
  await vi.waitFor(() => expect(sheet.element().getBoundingClientRect().right).toBe(900));
  expect(sheet.element().closest("[data-session-panel-key]")).toBeNull();
});
