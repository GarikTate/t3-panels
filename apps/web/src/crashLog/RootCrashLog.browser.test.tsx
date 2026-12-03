import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
  useLocation,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { CRASH_LOG_TAG } from "./crashRecord";
import { rememberComponentStack, useRecordRootCrash } from "./rootCrashLog";

function LoopingList(): never {
  throw new Error("Minified React error #185");
}

// Mirrors RootRouteErrorView's seam: router pathname plus the hook, re-rendered on demand.
function ErrorView({ error }: ErrorComponentProps) {
  const pathname = useLocation({ select: (location) => location.pathname });
  useRecordRootCrash(error, pathname);
  const [renders, setRenders] = useState(0);
  return <button onClick={() => setRenders(renders + 1)}>Rerender {renders}</button>;
}

describe("root crash log", () => {
  it("emits one tagged console.error with the component stack per caught error", async () => {
    const router = createRouter({
      routeTree: createRootRoute({
        component: LoopingList,
        errorComponent: ErrorView,
        onCatch: rememberComponentStack,
      }),
      history: createMemoryHistory({ initialEntries: ["/local/thread-a"] }),
    });
    using consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Our own router: the test router has no error component and disables the catch boundary.
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await userEvent.click(screen.getByRole("button", { name: "Rerender 0" }));
    await expect.element(screen.getByRole("button", { name: "Rerender 1" })).toBeVisible();

    const tagged = consoleError.mock.calls.filter(
      ([first]) => typeof first === "string" && first.startsWith(CRASH_LOG_TAG),
    );
    expect(tagged).toHaveLength(1);
    const record = JSON.parse(String(tagged[0]![0]).slice(CRASH_LOG_TAG.length + 1));
    expect(record.pathname).toBe("/local/thread-a");
    expect(record.error.message).toBe("Minified React error #185");
    expect(record.componentStack).toContain("LoopingList");
  });
});
