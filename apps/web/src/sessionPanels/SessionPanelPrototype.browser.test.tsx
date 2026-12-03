import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { useState } from "react";
import { AppRoot } from "~/AppRoot";
// The routes code-split these; loading them with the file keeps their ~11s cold compile off the first test.
import "../components/ThreadRouteView";
import "./SessionPanelWorkspace";
import { SessionPanelPrototype } from "./SessionPanelPrototype";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useComposerHandleContext } from "~/composerHandleContext";
import { useRightPanelStore, selectThreadRightPanelState } from "~/rightPanelStore";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  dispatchedCommands,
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
// Keep AppRoot, its connection and palette; replace only the route's renderer owner.
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: IsolationHarness }));

const fixture = vi.hoisted(() => ({ threads: [] as ReturnType<typeof threadWithHistory>[] }));
function setup(name: string) {
  // The real app registry retains connection atoms after unmount; each scenario supplies new shells.
  appAtomRegistry.reset();
  fixture.threads = [
    threadWithHistory(`${name}-panel-a`, 1),
    threadWithHistory(`${name}-panel-b`, 1),
    threadWithHistory(`${name}-panel-c`, 1),
  ];
  return fixture.threads;
}
function IsolationHarness() {
  const threads = fixture.threads;
  const paletteComposer = useComposerHandleContext();
  const [readiness, setReadiness] = useState("");
  return (
    <div style={{ flex: 1, minWidth: 0 }}>
      <button onClick={() => paletteComposer?.current?.insertTextAtEnd("palette")}>
        Insert from palette bridge
      </button>
      <button onClick={() => setReadiness(paletteComposer?.current ? "ready" : "unavailable")}>
        Read composer availability
      </button>
      <output data-testid="composer-availability">{readiness}</output>
      <SessionPanelPrototype
        threads={[
          scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id),
          scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id),
          scopeThreadRef(ENVIRONMENT_ID, threads[2]!.id),
        ]}
      />
    </div>
  );
}

it("exposes no palette handle for an unavailable thread and follows composer availability", async () => {
  const threads = setup("availability");
  using _environment = installFakeEnvironment(threads.slice(1));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });
  await expect.element(screen.getByTestId("panel-1").getByTestId("composer-editor")).toBeVisible();
  await screen.getByRole("button", { name: "Read composer availability" }).click();
  await expect
    .element(screen.getByTestId("composer-availability"))
    .toHaveTextContent("unavailable");
  await screen.getByRole("button", { name: "Insert from palette bridge" }).click();
  await screen.getByTestId("panel-1").getByText("availability-panel-b: question 0").click();
  await screen.getByRole("button", { name: "Read composer availability" }).click();
  await expect.element(screen.getByTestId("composer-availability")).toHaveTextContent("ready");
  await screen.getByRole("button", { name: "Insert from palette bridge" }).click();
  await expect
    .element(screen.getByTestId("panel-1").getByTestId("composer-editor"))
    .toHaveTextContent("palette");
  await screen.getByTestId("panel-0").click();
  await screen.getByRole("button", { name: "Read composer availability" }).click();
  await expect
    .element(screen.getByTestId("composer-availability"))
    .toHaveTextContent("unavailable");
});

it("routes typing from the timeline only to the locally focused composer", async () => {
  const threads = setup("typing");
  using _environment = installFakeEnvironment(threads);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByTestId("panel-1").getByTestId("composer-editor")).toBeVisible();
  await screen.getByTestId("panel-1").getByText("typing-panel-b: question 0").click();
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  document.body.dispatchEvent(
    new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true }),
  );
  await expect
    .element(screen.getByTestId("panel-1").getByTestId("composer-editor"))
    .toHaveTextContent("x");
  expect(screen.getByTestId("panel-0").getByTestId("composer-editor").element().textContent).toBe(
    "",
  );
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "pasted");
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  document.body.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
  await expect
    .element(screen.getByTestId("panel-1").getByTestId("composer-editor"))
    .toHaveTextContent("xpasted");
  await screen.getByRole("button", { name: "Insert from palette bridge" }).click();
  await expect
    .element(screen.getByTestId("panel-1").getByTestId("composer-editor"))
    .toHaveTextContent("xpastedpalette");
  expect(screen.getByTestId("panel-0").getByTestId("composer-editor").element().textContent).toBe(
    "",
  );
  expect(screen.getByTestId("panel-2").getByTestId("composer-editor").element().textContent).toBe(
    "",
  );
});

it("retains distinct drafts and exact composer DOM nodes across group swap and cross-group tab movement", async () => {
  const threads = setup("drafts");
  using _environment = installFakeEnvironment(threads);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const a = screen.getByTestId("panel-0").getByTestId("composer-editor");
  const b = screen.getByTestId("panel-1").getByTestId("composer-editor");
  await expect.element(a).toBeVisible();
  await a.fill("draft alpha");
  await b.fill("draft beta");
  const aNode = a.element();
  const bNode = b.element();
  const aLeft = aNode.getBoundingClientRect().left;
  await screen.getByTestId("panel-0").getByRole("button", { name: "Swap groups" }).click();
  expect(a.element()).toBe(aNode);
  expect(b.element()).toBe(bNode);
  expect(aNode.getBoundingClientRect().left).toBeGreaterThan(aLeft);
  await expect.element(a).toHaveTextContent("draft alpha");
  await expect.element(b).toHaveTextContent("draft beta");
  await screen
    .getByTestId("panel-0")
    .getByRole("button", { name: "Move tab to other group" })
    .click();
  await expect.element(screen.getByTestId("panel-2").getByTestId("composer-editor")).toBeVisible();
  expect(a.element()).toBe(aNode);
  expect(b.element()).toBe(bNode);
  await expect.element(a).toHaveTextContent("draft alpha");
  await screen.getByTestId("panel-0").getByRole("button", { name: "Show tab 2" }).click();
  await expect.element(b).toBeVisible();
  expect(b.element()).toBe(bNode);
  await expect.element(b).toHaveTextContent("draft beta");
});

it("does not mark the retained hidden tab visited until it is shown", async () => {
  const threads = setup("visits");
  using _environment = installFakeEnvironment(threads, { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByTestId("panel-0").getByTestId("composer-editor")).toBeVisible();
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter((command) => command.type === "thread.visit").length,
    ).toBeGreaterThan(0),
  );
  expect(
    dispatchedCommands().filter(
      (command) => command.type === "thread.visit" && command.threadId === threads[2]!.id,
    ),
  ).toEqual([]);
  await screen.getByTestId("panel-0").getByRole("button", { name: "Show tab 3" }).click();
  await expect.element(screen.getByTestId("panel-2").getByTestId("composer-editor")).toBeVisible();
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().some(
        (command) => command.type === "thread.visit" && command.threadId === threads[2]!.id,
      ),
    ).toBe(true),
  );
});

it("forwards desktop menu actions only to the focused renderer", async () => {
  const threads = setup("menu");
  using _environment = installFakeEnvironment(threads);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByTestId("panel-0").getByTestId("composer-editor")).toBeVisible();
  // Install after app bootstrap; only focus-sensitive renderer subscriptions change next.
  using restore = new DisposableStack();
  const previous = window.desktopBridge;
  restore.defer(() => {
    if (previous) window.desktopBridge = previous;
    else delete window.desktopBridge;
  });
  const listeners = new Set<(action: string) => void>();
  window.desktopBridge = {
    ...previous,
    onMenuAction: (listener: (action: string) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getWindowZoomFactor: () => 1,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  } as NonNullable<typeof window.desktopBridge>;
  await screen.getByTestId("panel-1").getByText("menu-panel-b: question 0").click();
  await vi.waitFor(() => expect(listeners.size).toBeGreaterThan(0));
  await act(() => listeners.forEach((listener) => listener("rightPanel.toggle")));
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        scopeThreadRef(ENVIRONMENT_ID, threads[1]!.id),
      ).isOpen,
    ).toBe(true),
  );
  for (const index of [0, 2]) {
    expect(
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        scopeThreadRef(ENVIRONMENT_ID, threads[index]!.id),
      ).isOpen,
    ).toBe(false);
  }
});

it("mounts each open terminal drawer once across the renderer pool", async () => {
  const threads = setup("terminals");
  using _environment = installFakeEnvironment(threads);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const refs = threads.map((thread) => scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByTestId("panel-0").getByTestId("composer-editor")).toBeVisible();
  await act(() =>
    refs.forEach((ref) => useTerminalUiStateStore.getState().setTerminalOpen(ref, true)),
  );
  await vi.waitFor(() =>
    expect(screen.container.querySelectorAll('[data-terminal-owner="drawer"]').length).toBe(3),
  );
  for (let i = 0; i < refs.length; i++) {
    const panel = screen.getByTestId(`panel-${i}`).element();
    expect(panel.getAttribute("data-session-panel-key")).toBe(scopedThreadKey(refs[i]!));
    expect(panel.querySelectorAll('[data-terminal-owner="drawer"]').length).toBe(1);
  }
});
