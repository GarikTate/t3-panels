import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "../AppRoot";
// The routes code-split these; loading them with the file keeps their ~11s cold compile off the first test.
import "../components/ThreadRouteView";
import "./SessionPanelWorkspace";
import "../components/ChatView";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { getRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { sessionPanelStore, SESSION_PANEL_STORAGE_KEY } from "./store";
import { emptyLayout } from "./layout";
import { openSessionInPanels } from "./openSession";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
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

async function setup(name: string, width: number) {
  await page.viewport(width, 1000);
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
  });
  return [threadWithHistory(`${name}-a`, 1), threadWithHistory(`${name}-b`, 1)];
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

it.each([
  { presentation: "inline", populated: false, content: "empty" },
  { presentation: "inline", populated: true, content: "occupied" },
  { presentation: "contained sheet", populated: false, content: "empty" },
  { presentation: "contained sheet", populated: true, content: "occupied" },
] as const)(
  "closes an $content $presentation with the second ChatView header toggle",
  async ({ presentation, populated }) => {
    const threads = await setup(
      `toggle-${presentation}-${populated}`,
      presentation === "inline" ? 1600 : 1800,
    );
    using _environment = installFakeEnvironment(threads, { acceptCommands: true });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
    );
    await router.load();
    // AppRoot provides its own router.
    await using screen = await render(<AppRoot router={router} />, { router: false });
    await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
    using _desktop = desktop();
    await act(() => sessionPanelStore.getState().setEnabled(true));
    if (presentation === "contained sheet") {
      await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
    }
    const view = screen.getByTestId(`session-view-${threads[0]!.id}`);
    const ref = scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id);
    const editor = view.getByTestId("composer-editor");
    await editor.fill("keep my conversation draft");
    const retainedEditor = editor.element();
    const toggle = () => view.getByRole("button", { name: "Toggle right panel", exact: true });
    const firstToggleBounds = toggle().element().getBoundingClientRect();
    await toggle().click();
    await expect.element(view.getByLabelText("Open a surface", { exact: true })).toBeVisible();
    if (populated) {
      await view.getByRole("button", { name: /^Files\s*F$/ }).click();
      await vi.waitFor(() =>
        expect(
          selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref)
            .activeSurfaceId,
        ).toBe("files"),
      );
      await expect
        .element(view.getByRole("region", { name: "Workspace panel: Files", exact: true }))
        .toBeVisible();
    }
    const surfaces = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      ref,
    ).surfaces;
    const providerCommands = [...dispatchedCommands()];
    if (presentation === "inline") {
      const x = firstToggleBounds.left + firstToggleBounds.width / 2;
      const y = firstToggleBounds.top + firstToggleBounds.height / 2;
      await commands.mouse("down", x, y);
      await commands.mouse("up", x, y);
    } else {
      await toggle().click();
    }
    await vi.waitFor(() =>
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).isOpen,
      ).toBe(false),
    );
    await expect.element(toggle()).toHaveAttribute("aria-pressed", "false");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces,
    ).toEqual(surfaces);
    expect(editor.element()).toBe(retainedEditor);
    expect(editor.element().textContent).toContain("keep my conversation draft");
    expect(dispatchedCommands()).toEqual(providerCommands);
    await toggle().click();
    await vi.waitFor(() =>
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).isOpen,
      ).toBe(true),
    );
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces,
    ).toEqual(surfaces);
  },
);

it("lets two visible conversations own independent sheets without cross-pane dismissal or focus", async () => {
  const threads = await setup("independent-sheets", 1800);
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  // AppRoot provides its own router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await act(() => openSessionInPanels(scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id), "panel"));
  const first = screen.getByTestId(`session-view-${threads[0]!.id}`);
  const second = screen.getByTestId(`session-view-${threads[1]!.id}`);
  const firstRef = scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id);
  const secondRef = scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id);
  await first.getByRole("button", { name: "Toggle right panel", exact: true }).click();
  await expect.element(first.getByRole("dialog")).toBeVisible();
  await second.getByRole("button", { name: "Toggle right panel", exact: true }).click();
  await expect.element(second.getByRole("dialog")).toBeVisible();
  await expect.element(first.getByRole("dialog")).toBeVisible();
  await second.getByLabelText("Open a surface", { exact: true }).click();
  await userEvent.keyboard("{Escape}");
  // A closed sheet with no surfaces leaves no store entry, so read through the selector.
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, secondRef).isOpen,
    ).toBe(false),
  );
  await expect.element(first.getByRole("dialog")).toBeVisible();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, firstRef).isOpen,
  ).toBe(true);
  expect(first.element().contains(document.activeElement)).toBe(false);
});
