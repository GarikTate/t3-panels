import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "./orchestrationV2.ts";
import type { OrchestratorMcpTarget } from "./orchestratorMcp.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import { ScheduledTaskThreadMode } from "./scheduledTask.ts";

/** The upstream strategy union, except a worktree may omit `baseRef`; the server fills in the project's default. */
const ScheduleWorkspaceStrategyInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("root"), branch: Schema.optional(TrimmedNonEmptyString) }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    worktreePath: TrimmedNonEmptyString,
    branch: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: Schema.optional(TrimmedNonEmptyString),
    branch: Schema.optional(TrimmedNonEmptyString),
    startFromOrigin: Schema.optional(Schema.Boolean),
  }),
]);

/**
 * The model, workspace and modes `schedule_task` accepts. `orchestratorMcp.ts` passes its
 * target schema in, because importing it here would make a module cycle.
 */
export const scheduleConfigInputFields = (target: typeof OrchestratorMcpTarget) => {
  const { providerInstanceId, driverKind, model, options } = target.fields;
  return {
    target: Schema.optional(Schema.Struct({ providerInstanceId, driverKind, model, options })),
    workspaceStrategy: Schema.optional(ScheduleWorkspaceStrategyInput),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
  };
};

/** How a scheduled task's runs are configured, from the task or from its chat. */
export const ScheduledTaskEffectiveConfigFields = {
  threadMode: ScheduledTaskThreadMode,
  model: ModelSelection,
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  settingsFrom: Schema.Literals(["task", "chat"]),
};
