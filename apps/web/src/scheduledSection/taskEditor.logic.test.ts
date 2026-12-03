import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ModelSelection,
  type ScheduledTask,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { taskToDraft, type DraftState } from "../components/settings/scheduledTasksSettings.logic";
import { draftSaveKey } from "./taskEditor.logic";

const sonnet: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-5",
};
const haiku: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-haiku-5-5",
};

function intervalTask(everyMs: number): ScheduledTask {
  return {
    id: ScheduledTaskId.make("task-1"),
    title: "foo",
    prompt: "Write the notes",
    enabled: true,
    schedule: { type: "interval", everyMs },
    projectId: ProjectId.make("p-1"),
    threadId: null,
    threadMode: "new_thread",
    workspaceStrategy: { type: "root" },
    modelSelection: haiku,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };
}

const base: DraftState = taskToDraft(intervalTask(900_000));

it.each<[string, Partial<DraftState>, Partial<DraftState>]>([
  ["trailing space", { title: "foo " }, { title: "foo" }],
  [
    "model picked, then saved with that model",
    { modelSelection: sonnet },
    taskToDraft({ ...intervalTask(900_000), modelSelection: sonnet }),
  ],
  [
    "interval as minutes vs everyMs",
    { scheduleMode: "interval", intervalMinutes: "60" },
    taskToDraft(intervalTask(3_600_000)),
  ],
  [
    "worktree base branch left empty",
    { workspaceMode: "worktree", baseRef: "" },
    { workspaceMode: "worktree", baseRef: "main" },
  ],
  ["equal weekday Sets", { weekdays: new Set([1, 2]) }, { weekdays: new Set([2, 1]) }],
  ["enabled flipped (T3)", { enabled: false }, { enabled: true }],
])("%s keys the same", (_label, a, b) =>
  expect(draftSaveKey({ ...base, ...a })).toBe(draftSaveKey({ ...base, ...b })),
);

it("an options-only model change changes the key (R2)", () =>
  expect(
    draftSaveKey({
      ...base,
      modelSelection: { ...haiku, options: [{ id: "effort", value: "max" }] },
    }),
  ).not.toBe(draftSaveKey({ ...base, modelSelection: haiku })));

it("a typed secret counts as unsaved but not as a live difference (R3)", () => {
  expect(draftSaveKey({ ...base, signatureSecret: "s" }, { includeWriteOnly: true })).not.toBe(
    draftSaveKey(base, { includeWriteOnly: true }),
  );
  expect(draftSaveKey({ ...base, signatureSecret: "s" })).toBe(draftSaveKey(base));
});
