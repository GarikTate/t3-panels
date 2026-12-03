import { ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { createReloadScheduler, reloadTriggers, type ReloadInputs } from "./reloadTriggers";

const t = (id: string) => ThreadId.make(id);
const task = (id: string) => ScheduledTaskId.make(id);

const base: ReloadInputs = {
  featureOn: true,
  ownerOf: new Map([[t("a"), task("x")]]),
  kept: new Set(),
  chatList: new Set(),
  boundThreadIds: new Set(),
  tasksWithRuns: new Set([task("x")]),
  liveTaskIds: new Set([task("x")]),
  newestFive: new Set([t("a")]),
  removedThreadIds: new Set(),
};

it.each([
  { row: "the switch flips", change: { featureOn: false }, expected: ["feature-flipped"] },
  {
    row: "an owned thread is kept",
    change: { kept: new Set([t("a")]) },
    expected: ["classification-flipped"],
  },
  {
    row: "an owned thread moves to the chat list",
    change: { chatList: new Set([t("a")]) },
    expected: ["classification-flipped"],
  },
  {
    row: "an owned thread is bound",
    change: { boundThreadIds: new Set([t("a")]) },
    expected: ["classification-flipped"],
  },
  {
    row: "a task with runs leaves",
    change: { liveTaskIds: new Set<ScheduledTaskId>() },
    expected: ["task-with-runs-left"],
  },
  {
    row: "a newest-five thread is archived or removed",
    change: { removedThreadIds: new Set([t("a")]) },
    expected: ["newest-five-removed"],
  },
  {
    row: "a new run appears",
    change: {
      ownerOf: new Map([
        [t("a"), task("x")],
        [t("b"), task("x")],
      ]),
      newestFive: new Set([t("a"), t("b")]),
    },
    expected: [],
  },
  {
    row: "a thread outside the newest five is archived",
    change: { removedThreadIds: new Set([t("old")]) },
    expected: [],
  },
  {
    row: "a task without runs leaves",
    change: { tasksWithRuns: new Set<ScheduledTaskId>(), liveTaskIds: new Set<ScheduledTaskId>() },
    expected: [],
  },
])("reloadTriggers: $row", ({ change, expected }) => {
  expect(reloadTriggers(base, { ...base, ...change })).toEqual(expected);
});

it("an unarchive is not a reason", () => {
  const archived = { ...base, removedThreadIds: new Set([t("a")]) };
  expect(reloadTriggers(archived, base)).toEqual([]);
});

it("an owned thread moving back from the chat list is a reason (.30)", () => {
  expect(reloadTriggers({ ...base, chatList: new Set([t("a")]) }, base)).toEqual([
    "classification-flipped",
  ]);
});

/** A shell whose generation and reload completion the test drives by hand. */
function setupScheduler() {
  let generation = 0;
  let known = true;
  const reloads: Array<() => void> = [];
  const listeners = new Set<() => void>();
  const request = createReloadScheduler({
    reload: () =>
      new Promise<boolean>((resolve) => {
        reloads.push(() => resolve(known));
      }),
    generation: () => generation,
    onShellChange: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  });
  const tick = async () => {
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  };
  return {
    request,
    reloads,
    tick,
    unknownEnvironment: () => void (known = false),
    queued: async () => {
      reloads[reloads.length - 1]!();
      await tick();
    },
    advance: async () => {
      generation += 1;
      for (const listener of listeners) listener();
      await tick();
    },
  };
}

it("triggers across several ticks while a reload is pending add exactly one reload, after the generation advances", async () => {
  const h = setupScheduler();
  h.request();
  await h.tick();
  await h.queued();
  h.request();
  await h.tick();
  h.request();
  await h.tick();
  h.request();
  expect(h.reloads).toHaveLength(1);

  await h.advance();
  expect(h.reloads).toHaveLength(2);

  await h.queued();
  await h.advance();
  expect(h.reloads).toHaveLength(2);
});

it("a reload for an unknown environment frees the scheduler", async () => {
  const h = setupScheduler();
  h.unknownEnvironment();
  h.request();
  await h.queued();
  h.request();
  expect(h.reloads).toHaveLength(2);
});
