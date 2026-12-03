import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// The routes code-split these; loading them with the file keeps their cold compile off the first test.
import "../components/ThreadRouteView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  emitShellSnapshot,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
import { STARRED_SUBAGENTS_COLLAPSED_KEY } from "./starredSubagents";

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

const keyOf = (thread: FakeThread) => scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
const row = (thread: FakeThread) =>
  document.querySelector<HTMLElement>(`[data-thread-item="${keyOf(thread)}"]`);

async function setup() {
  await page.viewport(1400, 1000);
  appAtomRegistry.reset();
  window.localStorage.removeItem(STARRED_SUBAGENTS_COLLAPSED_KEY);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const master = threadWithHistory("star-master", 1);
  const other = threadWithHistory("star-other", 1);
  const busy: FakeThread = { ...threadWithHistory("star-busy", 1), subagentOf: master.id };
  // The shell leaves idle, unpinned subagents out, so the client never received this one.
  const idle: FakeThread = {
    ...threadWithHistory("star-idle", 1),
    subagentOf: master.id,
    offShell: true,
  };
  return { master, other, busy, idle };
}

async function mountApp(threadId: FakeThread["id"]) {
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
  );
  await router.load();
  return { router, screen: await render(<AppRoot router={router} />, { router: false }) };
}

it("shows a pinned sub-agent under its master, toggles it, steps past it and survives a remount", async () => {
  const { master, other, busy, idle } = await setup();
  using _environment = installFakeEnvironment([master, other, busy, idle]);
  {
    const { router, screen: mounted } = await mountApp(master.id);
    await using screen = mounted;
    await vi.waitFor(() => expect(row(other)).not.toBeNull());
    expect(row(busy)).toBeNull();

    // An agent pins the live child, then an idle child this client never received.
    await emitShellSnapshot([master, other, { ...busy, pinned: true }, idle]);
    await vi.waitFor(() => expect(row(busy)).not.toBeNull());
    await emitShellSnapshot([master, other, { ...busy, pinned: true }, { ...idle, pinned: true }]);
    await vi.waitFor(() => expect(row(idle)).not.toBeNull());
    const after = (first: HTMLElement | null, second: HTMLElement | null) =>
      Boolean(first!.compareDocumentPosition(second!) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(after(row(master), row(busy))).toBe(true);
    expect(after(row(busy), row(other))).toBe(true);

    await screen.getByRole("button", { name: "Hide starred sub-agents", exact: true }).click();
    await vi.waitFor(() => expect(row(busy)).toBeNull());
    expect(row(idle)).toBeNull();
    await screen.getByRole("button", { name: "Show starred sub-agents", exact: true }).click();
    await vi.waitFor(() => expect(row(busy)).not.toBeNull());

    await userEvent.click(row(busy)!.querySelector<HTMLElement>("[data-sidebar-row]")!);
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${busy.id}`),
    );
    await vi.waitFor(() =>
      expect(row(busy)!.querySelector('[aria-current="page"]')).not.toBeNull(),
    );
    // Stepping through threads still starts from the master's place in the list.
    await userEvent.keyboard("{Control>}{Shift>}]{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
    );

    // The live child goes idle; its pin keeps it in the shell.
    await emitShellSnapshot([
      master,
      other,
      { ...busy, pinned: true, offShell: true },
      { ...idle, pinned: true },
    ]);
  }

  // A cold start reads only the shell, with no star list or family reads on this client.
  appAtomRegistry.reset();
  await using _remounted = (await mountApp(master.id)).screen;
  await vi.waitFor(() => expect(row(busy)).not.toBeNull());
  expect(row(idle)).not.toBeNull();
});

it("a snoozed starred child shows its own wake action", async () => {
  const { master, other, busy } = await setup();
  const snoozed: FakeThread = { ...busy, pinned: true, snoozedUntil: "2099-01-01T09:00:00.000Z" };
  using _environment = installFakeEnvironment([master, other, snoozed]);
  await using _screen = (await mountApp(other.id)).screen;
  await vi.waitFor(() =>
    expect(row(snoozed)!.querySelector('[aria-label="Wake thread now"]')).not.toBeNull(),
  );
  expect(row(snoozed)!.querySelector('[aria-label="Settle thread"]')).toBeNull();
  // The row menu reads the same child state as the hover action.
  await userEvent.click(row(snoozed)!.querySelector<HTMLElement>("[data-sidebar-row]")!, {
    button: "right",
  });
  const menu = page.getByRole("menu");
  await expect.element(menu.getByRole("menuitem", { name: "Wake thread" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
});
