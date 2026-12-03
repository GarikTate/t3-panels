import { expect, it } from "vite-plus/test";

import { formatRanTitle, formatStartedAgo } from "./AgentStartedAgo";

it.each([
  [null, null],
  ["not a date", null],
  ["2026-11-16T10:00:00.000Z", "started just now"],
  ["2026-11-16T10:00:05.000Z", "started just now"],
  ["2026-11-16T09:51:00.000Z", "started 9m ago"],
  ["2026-11-16T07:00:00.000Z", "started 3h ago"],
  ["2026-11-13T10:00:00.000Z", "started 3d ago"],
])("%s → %s", (iso, expected) =>
  expect(formatStartedAgo(iso, Date.parse("2026-11-16T10:00:30.000Z"))).toBe(expected),
);

it("titles a finished agent with its duration", () =>
  expect(
    formatRanTitle(
      {
        status: "completed",
        startedAt: "2026-11-16T10:00:00.000Z",
        completedAt: "2026-11-16T10:04:12.000Z",
      },
      0,
    ),
  ).toBe("Ran 4m 12s"));

it("titles a running agent with its live duration", () =>
  expect(
    formatRanTitle(
      { status: "running", startedAt: "2026-11-16T10:00:00.000Z", completedAt: null },
      Date.parse("2026-11-16T10:01:05.000Z"),
    ),
  ).toBe("Running for 1m 5s"));
