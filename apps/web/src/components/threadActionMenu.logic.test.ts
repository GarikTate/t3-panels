import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadActionMenuItems,
  threadActionRequiresOperate,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
  });

  it.each([
    { isSubagent: false, isPinned: false, label: "Pin thread" },
    { isSubagent: true, isPinned: false, label: "Star in sidebar" },
    { isSubagent: true, isPinned: true, label: "Unstar from sidebar" },
  ] as const)(
    "labels the pin item $label and needs operate permission",
    ({ isSubagent, isPinned, label }) => {
      const pinItems = (canOperate: boolean) =>
        buildThreadActionMenuItems({ ...baseState, canOperate, isPinned, isSubagent }).filter(
          (item) => item.id === "pin" || item.id === "unpin",
        );
      expect(pinItems(true).map((item) => [item.label, item.disabled ?? false])).toEqual([
        [label, false],
      ]);
      expect(pinItems(false).map((item) => item.disabled)).toEqual([true]);
    },
  );

  it.each([true, false])(
    "puts Open in new window first and keeps it enabled without operate (canOperate: %s)",
    (canOperate) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate,
        canOpenInNewWindow: true,
      });
      expect(items[0]).toEqual({ id: "open-in-new-window", label: "Open in new window" });
      expect(threadActionRequiresOperate("open-in-new-window")).toBe(false);
      expect(
        buildThreadActionMenuItems({ ...baseState, canOperate }).some(
          (item) => item.id === "open-in-new-window",
        ),
      ).toBe(false);
    },
  );

  it("leaves out the items that navigate away when navigation is not allowed", () => {
    const state = {
      ...baseState,
      branch: "main",
      projectFilter: { label: "Project", isActive: false },
    };
    const navigationItems = ["new-thread-on-branch", "project-settings", "filter-by-project"];
    const ids = (items: ReturnType<typeof buildThreadActionMenuItems>) =>
      items.map((item) => item.id);
    expect(ids(buildThreadActionMenuItems(state))).toEqual(expect.arrayContaining(navigationItems));
    const items = buildThreadActionMenuItems({ ...state, navigationAllowed: false });
    expect(ids(items).filter((id) => navigationItems.includes(id))).toEqual([]);
    expect(items.find((item) => item.id === "copy")?.children?.map((child) => child.id)).toContain(
      "copy-branch",
    );
  });

  it.each([
    ["while the thread is running", { isRunning: true }],
    ["before any run has completed", { hasCompletedRun: false }],
  ])("omits mark unread %s", (_, overrides) => {
    const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
    expect(items.map((item) => item.id)).not.toContain("mark-unread");
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });
});
