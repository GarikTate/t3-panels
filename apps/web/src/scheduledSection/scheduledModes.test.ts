import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  taskToDraft,
  unbindDraftFromThread,
} from "../components/settings/scheduledTasksSettings.logic";
import { forkThreadModes, keepWorkspaceChangeProject, keepWorkspaceUnbind } from "./scheduledModes";

const boundRootTask: ScheduledTask = {
  id: ScheduledTaskId.make("task-1"),
  title: "Daily notes",
  prompt: "Write the notes",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("p-1"),
  threadId: ThreadId.make("t-1"),
  threadMode: "continue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-11-16T00:00:00.000Z",
  updatedAt: "2026-11-16T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

it("keeps the project checkout when a fork draft unbinds or changes project", () => {
  const bound = taskToDraft(boundRootTask);
  expect(bound).toMatchObject({ threadId: "t-1", workspaceMode: "root", projectId: "p-1" });
  expect(keepWorkspaceUnbind(bound)).toMatchObject({ threadId: "", workspaceMode: "root" });
  expect(keepWorkspaceChangeProject(bound, "p-2")).toMatchObject({
    threadId: "",
    workspaceMode: "root",
    projectId: "p-2",
  });
  // Stock unchanged (scheduledTasksSettings.logic.ts unbindDraftFromThread).
  expect(unbindDraftFromThread(bound).workspaceMode).toBe("worktree");
});

it("offers the old fresh-session mode only to a task that already uses it", () => {
  expect(forkThreadModes("continue").map((c) => c.label)).toEqual([
    "New session each run",
    "Same session (keeps memory)",
  ]);
  expect(forkThreadModes(null).map((c) => c.mode)).toEqual(["new_thread", "continue"]);
  expect(forkThreadModes("fresh_session").map((c) => c.mode)).toEqual([
    "new_thread",
    "continue",
    "fresh_session",
  ]);
});
