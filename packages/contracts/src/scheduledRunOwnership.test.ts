import { describe, expect, it } from "vite-plus/test";

import { isScheduledTaskMessageId, scheduledFeatureOn } from "./scheduledRunOwnership.ts";

const config = (setting: boolean | undefined, capability: boolean | undefined) => ({
  settings: setting === undefined ? {} : { t3PanelsScheduled: setting },
  environment: {
    capabilities: capability === undefined ? {} : { scheduledRunOwnership: capability },
  },
});

describe("scheduledFeatureOn", () => {
  it.each([
    ["setting and capability on", config(true, true), true],
    ["capability missing (stock or older server)", config(true, undefined), false],
    ["setting off", config(false, true), false],
    ["setting missing", config(undefined, true), false],
    ["no config", null, false],
    ["undefined config", undefined, false],
  ])("%s", (_name, input, expected) => {
    expect(scheduledFeatureOn(input)).toBe(expected);
  });
});

it("recognizes scheduler message ids", () => {
  expect(isScheduledTaskMessageId("scheduled-task-message:t:1:manual")).toBe(true);
  expect(isScheduledTaskMessageId("message-1")).toBe(false);
});
