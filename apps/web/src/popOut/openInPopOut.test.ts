import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { popOutAvailable } from "./openInPopOut";

it.each([
  { windowKind: "main", enabled: true, primary: "local", thread: "local", expected: true },
  { windowKind: "popout", enabled: true, primary: "local", thread: "local", expected: false },
  { windowKind: "main", enabled: false, primary: "local", thread: "local", expected: false },
  { windowKind: "main", enabled: true, primary: "local", thread: "remote", expected: false },
  { windowKind: "main", enabled: true, primary: null, thread: "local", expected: false },
  { windowKind: undefined, enabled: true, primary: "local", thread: "local", expected: false },
] as const)("offers a pop-out for $windowKind/$thread: $expected", (row) => {
  expect(
    popOutAvailable({
      windowKind: row.windowKind,
      enabled: row.enabled,
      primaryEnvironmentId: row.primary === null ? null : EnvironmentId.make(row.primary),
      threadEnvironmentId: EnvironmentId.make(row.thread),
    }),
  ).toBe(row.expected);
});
