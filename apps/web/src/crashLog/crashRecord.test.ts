import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildCrashRecord, CRASH_LOG_TAG, crashLogLine } from "./crashRecord";

const ref = (id: string) => ({
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make(id),
});

const base = {
  componentStack: "\n    at ChatList (chat.js:1:2)\n    at Root (root.js:3:4)",
  pathname: "/local/thread-a",
  appVersion: "0.1.10",
  timestamp: "2026-11-26T10:00:00.000Z",
  viewport: { innerWidth: 1600, innerHeight: 900, devicePixelRatio: 1.25 },
  panels: {
    enabled: true,
    layout: {
      version: 2 as const,
      focusedGroupId: "g2",
      root: null,
      groups: [
        { id: "g1", activeTabId: "t1", tabs: [{ id: "t1", threadRef: ref("thread-a") }] },
        {
          id: "g2",
          activeTabId: "t3",
          tabs: [
            { id: "t2", threadRef: ref("thread-b") },
            { id: "t3", threadRef: ref("thread-c") },
          ],
        },
      ],
    },
  },
};

describe("buildCrashRecord", () => {
  it("keeps the full error, component stack, viewport and open panels", () => {
    const error = new Error("Minified React error #185");
    error.stack = "Error: Minified React error #185\n    at updateItemSizesBatch (list.js:9:9)";

    expect(buildCrashRecord({ ...base, error })).toEqual({
      timestamp: "2026-11-26T10:00:00.000Z",
      appVersion: "0.1.10",
      pathname: "/local/thread-a",
      error: {
        name: "Error",
        message: "Minified React error #185",
        stack: "Error: Minified React error #185\n    at updateItemSizesBatch (list.js:9:9)",
      },
      componentStack: base.componentStack,
      viewport: { innerWidth: 1600, innerHeight: 900, devicePixelRatio: 1.25 },
      panels: {
        enabled: true,
        count: 2,
        groups: [
          { groupId: "g1", focused: false, tabs: [{ threadId: "thread-a", visible: true }] },
          {
            groupId: "g2",
            focused: true,
            tabs: [
              { threadId: "thread-b", visible: false },
              { threadId: "thread-c", visible: true },
            ],
          },
        ],
      },
    });
  });

  it("records a thrown non-Error value as its message", () => {
    const record = buildCrashRecord({ ...base, componentStack: null, error: "boom" });
    expect(record.error).toEqual({ name: null, message: "boom", stack: null });
    expect(record.componentStack).toBeNull();
  });

  it("formats one tagged line the desktop log can parse back", () => {
    const record = buildCrashRecord({ ...base, error: new Error("x") });
    const line = crashLogLine(record);
    expect(line.startsWith(`${CRASH_LOG_TAG} `)).toBe(true);
    expect(JSON.parse(line.slice(CRASH_LOG_TAG.length + 1))).toEqual(record);
  });
});
