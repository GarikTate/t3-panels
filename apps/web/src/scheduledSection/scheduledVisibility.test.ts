import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import type { RunOwnershipView } from "./runOwnership";
import { isHeldForClassification, isScheduledRunHidden } from "./scheduledVisibility";

const environmentId = EnvironmentId.make("environment-test");
const project = ProjectId.make("project-test");
const otherProject = ProjectId.make("project-other");
const run = ThreadId.make("run-7");
const taskId = ScheduledTaskId.make("task-n8n");

const task = (patch: Partial<ScheduledTask> = {}) =>
  ({ id: taskId, projectId: project, threadId: null, ...patch }) as ScheduledTask;

function view(patch: {
  owner?: { taskId: ScheduledTaskId; archived: boolean } | null;
  kept?: ReadonlyArray<ThreadId>;
  chatList?: ReadonlyArray<ThreadId>;
  error?: string;
  /** In the shell when an answered request went out (or before any answer): not new. */
  covered?: true;
}): RunOwnershipView {
  return {
    ready: true,
    error: patch.error ?? null,
    ownerOf: (threadId) => (threadId === run && "owner" in patch ? patch.owner : undefined),
    kept: new Set(patch.kept ?? []),
    chatList: new Set(patch.chatList ?? []),
    chatListSupported: true,
    triggerOf: () => undefined,
    isNew: () => patch.covered !== true,
    runCount: () => ({ total: 0, unarchived: 0 }),
  };
}

const shell = (patch: { pinned?: true; subagent?: true; projectId?: ProjectId } = {}) =>
  makeThreadFixture({
    environmentId,
    id: run,
    projectId: patch.projectId ?? project,
    pinnedAt: patch.pinned ? "2026-11-16T00:00:00.000Z" : null,
    ...(patch.subagent
      ? {
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent" as const,
          },
        }
      : {}),
  });

const owned = { taskId, archived: false };
const promoting = [`${environmentId}:${run}`];

it.each([
  { row: "owned, unstarred: hidden", shell: shell(), view: view({ owner: owned }), hidden: true },
  {
    row: "owned, starred: shown",
    shell: shell({ pinned: true }),
    view: view({ owner: owned }),
    hidden: false,
  },
  { row: "kept: shown", shell: shell(), view: view({ owner: owned, kept: [run] }), hidden: false },
  {
    row: "in the chat list: shown",
    shell: shell(),
    view: view({ owner: owned, chatList: [run] }),
    hidden: false,
  },
  {
    row: "the task's current bound chat: shown",
    shell: shell(),
    view: view({ owner: owned }),
    tasks: [task({ threadId: run, threadMode: "continue" })],
    hidden: false,
  },
  {
    row: "owner task gone: shown",
    shell: shell(),
    view: view({ owner: owned }),
    tasks: [],
    hidden: false,
  },
  { row: "not a run: shown", shell: shell(), view: view({ owner: null }), hidden: false },
  { row: "not asked yet: shown", shell: shell(), view: view({}), hidden: false },
])("isScheduledRunHidden: $row", ({ shell, view, tasks, hidden }) => {
  expect(isScheduledRunHidden(shell, view, tasks ?? [task()])).toBe(hidden);
});

it.each([
  {
    row: "a new, unknown shell in a project with an unbound task: held",
    shell: shell(),
    view: view({}),
    held: true,
  },
  {
    row: "already in the shell when an answer's request went out, or no answer yet: not held",
    shell: shell(),
    view: view({ covered: true }),
    held: false,
  },
  {
    row: "unknown shell in a project whose tasks are all bound: not held",
    shell: shell(),
    view: view({}),
    tasks: [task({ threadId: ThreadId.make("bound"), threadMode: "continue" })],
    held: false,
  },
  {
    row: "unknown shell in another project: not held",
    shell: shell({ projectId: otherProject }),
    view: view({}),
    held: false,
  },
  {
    row: "answered, not a run: not held",
    shell: shell(),
    view: view({ owner: null }),
    held: false,
  },
  { row: "answered, a run: not held", shell: shell(), view: view({ owner: owned }), held: false },
  { row: "kept: not held", shell: shell(), view: view({ kept: [run] }), held: false },
  {
    row: "a promoting draft: not held",
    shell: shell(),
    view: view({}),
    promoting,
    held: false,
  },
  { row: "a subagent: not held", shell: shell({ subagent: true }), view: view({}), held: false },
  {
    row: "lookup error: not held",
    shell: shell(),
    view: view({ error: "socket closed" }),
    held: false,
  },
])("isHeldForClassification: $row", ({ shell, view, tasks, promoting, held }) => {
  expect(isHeldForClassification(shell, view, tasks ?? [task()], promoting ?? [])).toBe(held);
});
