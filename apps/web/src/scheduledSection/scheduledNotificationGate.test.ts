import { expect, it } from "vite-plus/test";

import { judgeScheduledNotification } from "./scheduledNotificationGate";

it.each([
  [
    "new-session run, scheduled turn (any kind)",
    { inScope: "owned-run", latestRun: { scheduled: true, createdBy: "system" } },
    "silent",
  ],
  [
    "same-session chat, scheduled turn",
    { inScope: "kept-or-bound", latestRun: { scheduled: true, createdBy: "system" } },
    "silent",
  ],
  [
    "the user's own turn in that chat",
    { inScope: "kept-or-bound", latestRun: { scheduled: false, createdBy: "user" } },
    "notify",
  ],
  [
    "delegated-completion wake in a run chat",
    { inScope: "owned-run", latestRun: { scheduled: false, createdBy: "agent" } },
    "silent",
  ],
  [
    "background-command wake in a run chat",
    { inScope: "owned-run", latestRun: { scheduled: false, createdBy: "agent" } },
    "silent",
  ],
  [
    "wake in a same-session chat (known limit)",
    { inScope: "kept-or-bound", latestRun: { scheduled: false, createdBy: "agent" } },
    "notify",
  ],
  [
    "message the user typed in a run chat",
    { inScope: "owned-run", latestRun: { scheduled: false, createdBy: "user" } },
    "notify",
  ],
  ["unknown run", { inScope: "owned-run", latestRun: undefined }, "hold"],
  ["failed lookup, scheduler-created", { inScope: "unclassified", lookupFailed: true }, "silent"],
  ["failed lookup, unrelated chat", { inScope: "out", lookupFailed: true }, "notify"],
  ["new shell where every task is bound", { inScope: "out" }, "notify"],
  [
    "unclassified shell with a known run waits for its owner",
    { inScope: "unclassified", latestRun: { scheduled: false, createdBy: "user" } },
    "hold",
  ],
  ["config not loaded yet", { configLoaded: false, inScope: "out" }, "hold"],
  [
    "config not loaded, feature unknown",
    { configLoaded: false, featureOn: false, inScope: "out" },
    "hold",
  ],
  ["task list still loading", { tasksLoaded: false, inScope: "out" }, "hold"],
  ["first ownership answer pending", { ownershipReady: false, inScope: "out" }, "hold"],
  [
    "first ownership answer failed, unrelated chat",
    { ownershipReady: false, lookupFailed: true, inScope: "out" },
    "notify",
  ],
  [
    "first ownership answer failed, scheduler candidate waits for a retry",
    { ownershipReady: false, lookupFailed: true, inScope: "unclassified" },
    "hold",
  ],
  [
    "first ownership answer failed, remembered run waits for a retry",
    { ownershipReady: false, lookupFailed: true, inScope: "owned-run" },
    "hold",
  ],
  [
    "feature off needs neither tasks nor ownership",
    { featureOn: false, tasksLoaded: false, ownershipReady: false, inScope: "out" },
    "notify",
  ],
  [
    "feature off",
    { featureOn: false, inScope: "owned-run", latestRun: { scheduled: true, createdBy: "system" } },
    "notify",
  ],
] as const)("%s", (_label, input, expected) =>
  expect(
    judgeScheduledNotification({
      featureOn: true,
      configLoaded: true,
      tasksLoaded: true,
      ownershipReady: true,
      lookupFailed: false,
      latestRun: undefined,
      ...input,
    }),
  ).toBe(expected),
);
