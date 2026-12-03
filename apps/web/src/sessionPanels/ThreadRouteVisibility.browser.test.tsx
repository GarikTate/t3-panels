import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { AppRoot } from "~/AppRoot";
// The routes code-split these; loading them with the file keeps their ~11s cold compile off the first test.
import "../components/ThreadRouteView";
import "./SessionPanelWorkspace";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { sessionPanelStore } from "./store";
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
vi.mock("~/components/chat/ThreadVisitWatermark", () => ({
  ThreadVisitWatermark: () => <span data-testid="stock-visit-tracker" />,
}));

it("retains stock visit tracking under Settings when session panels are OFF", async () => {
  appAtomRegistry.reset();
  sessionPanelStore.setState({ enabled: false });
  using _environment = installFakeEnvironment([threadWithHistory("off-modal", 1)]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/off-modal`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="stock-visit-tracker"]')).not.toBeNull(),
  );
  await act(() => router.navigate({ to: "/settings/general" }));
  expect(document.querySelector('[data-testid="stock-visit-tracker"]')).not.toBeNull();
});
