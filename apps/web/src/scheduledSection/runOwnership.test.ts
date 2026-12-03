import { RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import type { ScheduledRunOwnershipInput, ScheduledRunOwnershipResult } from "@t3tools/contracts";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import {
  createRunOwnershipClient,
  ownedRunReplyStamps,
  replyStampChanged,
  runOwnershipFor,
} from "./runOwnership";

const fakeAnswers = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../state/server", () => ({
  serverEnvironment: {
    scheduledRunOwnership: ({ environmentId }: { environmentId: string }) =>
      Atom.make(AsyncResult.success(fakeAnswers.get(environmentId))),
  },
}));

const t = (id: string) => ThreadId.make(id);
const taskX = ScheduledTaskId.make("x");

const result = (patch: Partial<ScheduledRunOwnershipResult> = {}): ScheduledRunOwnershipResult => ({
  cursor: 1,
  owned: [],
  kept: [],
  threads: [],
  runs: [],
  ...patch,
});

/** A fetch whose answers the test settles by hand, in call order. */
function setup() {
  const calls: ScheduledRunOwnershipInput[] = [];
  const settle: Array<{
    resolve: (value: ScheduledRunOwnershipResult) => void;
    reject: (cause: unknown) => void;
  }> = [];
  // The client's shell; null until it loads.
  const shell: { threadIds: ReadonlyArray<ThreadId> | null } = { threadIds: null };
  const client = createRunOwnershipClient(
    (input) =>
      new Promise((resolve, reject) => {
        calls.push(input);
        settle.push({ resolve, reject });
      }),
    () => shell.threadIds,
  );
  const flush = async () => {
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  };
  const answered = async (index: number, value: ScheduledRunOwnershipResult) => {
    settle[index]!.resolve(value);
    await flush();
  };
  const failed = async (index: number, cause: unknown) => {
    settle[index]!.reject(cause);
    await flush();
  };
  return { calls, client, shell, answered, failed };
}

it("an answer covers the shells present when its request went out; later ones are new (G9)", async () => {
  const { client, shell, answered, failed } = setup();
  // No answer yet, then an answer sent before the shell loaded: nothing is new.
  expect(client.view().isNew(t("t1"))).toBe(false);
  client.pull();
  await answered(0, result());
  expect(client.view().isNew(t("t1"))).toBe(false);

  shell.threadIds = [t("t1")];
  client.pull();
  // t2 arrives while the request is out: the answer may predate it.
  shell.threadIds = [t("t1"), t("t2")];
  await answered(1, result());
  expect(client.view().isNew(t("t1"))).toBe(false);
  expect(client.view().isNew(t("t2"))).toBe(true);

  // A failed answer covers nothing.
  client.pull();
  await failed(2, new Error("offline"));
  expect(client.view().isNew(t("t2"))).toBe(true);
  client.pull();
  await answered(3, result());
  expect(client.view().isNew(t("t2"))).toBe(false);
});

it("does not ask again for ids already in the request in flight", async () => {
  const { calls, client, answered } = setup();
  client.ask({ threadIds: [t("t1")] });
  client.ask({ threadIds: [t("t1"), t("t2")] });
  await answered(0, result({ threads: [{ threadId: t("t1"), taskId: null, archived: false }] }));
  expect(calls[1]).toEqual({ since: 1, threadIds: ["t2"] });
});

it("keeps one request in flight and batches ids that arrive meanwhile (E8)", async () => {
  const { calls, client, answered } = setup();
  client.ask({ threadIds: [t("t1")] });
  client.ask({ threadIds: [t("t2")] });
  client.ask({ threadIds: [t("t3")] });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({ threadIds: ["t1"] });

  await answered(0, result({ threads: [{ threadId: t("t1"), taskId: null, archived: false }] }));
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual({ since: 1, threadIds: ["t2", "t3"] });
});

it("keeps environments apart when task and thread ids collide (Review Focus 4)", async () => {
  const a = setup();
  const b = setup();
  a.client.ask({ threadIds: [t("t1")] });
  b.client.ask({ threadIds: [t("t1")] });
  await a.answered(0, result({ threads: [{ threadId: t("t1"), taskId: taskX, archived: false }] }));
  await b.answered(0, result({ threads: [{ threadId: t("t1"), taskId: null, archived: false }] }));
  expect(a.client.view().ownerOf(t("t1"))?.taskId).toBe("x");
  expect(b.client.view().ownerOf(t("t1"))).toBeNull();
  expect(a.client.view().ownerOf(t("other"))).toBeUndefined();
});

it("re-asks a known run id when it is removed and when it reappears (J6)", async () => {
  const { calls, client, answered } = setup();
  const runId = RunId.make("r1");
  client.ask({ threadIds: [t("t1")], runIds: [runId] });
  await answered(
    0,
    result({
      threads: [{ threadId: t("t1"), taskId: taskX, archived: false }],
      runs: [{ runId, scheduled: true, createdBy: null }],
    }),
  );
  client.ask({ threadIds: [t("t1")] });
  expect(client.view().runCount(taskX)).toEqual({ total: 1, unarchived: 1 });
  expect(calls).toHaveLength(1);

  // A removal asks again; an id never answered is not worth a request.
  client.reask({ threadIds: [t("t1"), t("unknown")], runIds: [runId] });
  expect(calls[1]).toEqual({ since: 1, threadIds: ["t1"], runIds: ["r1"] });
  await answered(1, result({ threads: [{ threadId: t("t1"), taskId: null, archived: false }] }));
  expect(client.view().ownerOf(t("t1"))).toBeNull();
  expect(client.view().runCount(taskX)).toEqual({ total: 0, unarchived: 0 });

  // Reappearing asks again and the new answer replaces the old one.
  client.reask({ threadIds: [t("t1")] });
  expect(calls).toHaveLength(3);
  await answered(2, result({ threads: [{ threadId: t("t1"), taskId: taskX, archived: true }] }));
  expect(client.view().ownerOf(t("t1"))).toEqual({ taskId: "x", archived: true });
  expect(client.view().runCount(taskX)).toEqual({ total: 1, unarchived: 0 });
});

it("asks everything again after a reconnect and shows a failure without dropping ids", async () => {
  const { calls, client, answered, failed } = setup();
  client.ask({ threadIds: [t("t1")] });
  await answered(0, result({ owned: [{ threadId: t("t1"), taskId: taskX, archived: false }] }));
  client.reaskAll();
  expect(calls[1]).toEqual({ since: 1, threadIds: ["t1"] });
  await failed(1, new Error("offline"));
  expect(client.view().error).toBe("offline");
  expect(client.view().ownerOf(t("t1"))?.taskId).toBe("x");
  client.pull();
  expect(calls[2]).toEqual({ since: 1, threadIds: ["t1"] });
});

it("an answer's chatList replaces the last one; without the field it is unsupported (.30)", async () => {
  const { client, answered } = setup();
  const owned = (id: string) => ({ threadId: t(id), taskId: taskX, archived: false });
  client.pull();
  await answered(0, result({ owned: [owned("a"), owned("b")], chatList: [t("a")] }));
  expect([...client.view().chatList]).toEqual(["a"]);
  expect(client.view().chatListSupported).toBe(true);
  // Only owned runs outside the chat list can move into it on a reply.
  const shells = ["a", "b", "c"].map((id) => ({
    id: t(id),
    latestUserAuthoredMessageAt: `stamp-${id}`,
  }));
  expect(ownedRunReplyStamps(shells, client.view())).toEqual(new Map([[t("b"), "stamp-b"]]));

  client.pull();
  await answered(1, result({ owned: [owned("a"), owned("b")] }));
  expect(client.view().chatList.size).toBe(0);
  expect(client.view().chatListSupported).toBe(false);
});

it.each([
  { row: "first observation", before: null, after: [["r", "t1"]], changed: false },
  { row: "same stamps", before: [["r", "t1"]], after: [["r", "t1"]], changed: false },
  { row: "a reply on another device", before: [["r", "t1"]], after: [["r", "t2"]], changed: true },
  { row: "a run newly in the shell", before: [], after: [["r", "t1"]], changed: true },
  { row: "a run leaves the shell", before: [["r", "t1"]], after: [], changed: false },
] as const)("replyStampChanged: $row", ({ before, after, changed }) => {
  const stamps = (rows: ReadonlyArray<readonly [string, string]>) =>
    new Map(rows.map(([id, stamp]) => [t(id), stamp]));
  expect(replyStampChanged(before === null ? null : stamps(before), stamps(after))).toBe(changed);
});

it("runOwnershipFor keeps two environments with colliding thread ids apart (Review Focus 4)", async () => {
  fakeAnswers.clear();
  const a = EnvironmentId.make("env-a");
  const b = EnvironmentId.make("env-b");
  fakeAnswers.set(a, result({ owned: [{ threadId: t("t1"), taskId: taskX, archived: false }] }));
  fakeAnswers.set(b, result({ threads: [{ threadId: t("t1"), taskId: null, archived: false }] }));
  expect(runOwnershipFor(a)).toBe(runOwnershipFor(a));
  runOwnershipFor(a).pull();
  runOwnershipFor(b).ask({ threadIds: [t("t1")] });
  await vi.waitFor(() => {
    expect(runOwnershipFor(a).view().ready && runOwnershipFor(b).view().ready).toBe(true);
  });
  expect(runOwnershipFor(a).view().ownerOf(t("t1"))?.taskId).toBe("x");
  expect(runOwnershipFor(b).view().ownerOf(t("t1"))).toBeNull();
});
