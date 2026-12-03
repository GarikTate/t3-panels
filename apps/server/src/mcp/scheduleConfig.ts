import {
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledTask,
  scheduledTaskThreadMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";

type WorkspaceStrategyInput = NonNullable<OrchestratorMcpScheduleTaskInput["workspaceStrategy"]>;

interface Modes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

interface ResolvedScheduleTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type ScheduleTarget = NonNullable<OrchestratorMcpScheduleTaskInput["target"]>;

export type ScheduleChat = Pick<
  OrchestrationV2ThreadShell,
  "modelSelection" | "runtimeMode" | "interactionMode" | "worktreePath" | "branch"
>;

/** What the service lends the schedule policy, so the policy stays out of the upstream file. */
export interface ScheduleConfigDeps {
  /** `delegate_task`'s resolver, with `base` standing in for the parent thread's model. */
  readonly resolveTarget: (input: {
    readonly parent: {
      readonly thread: {
        readonly projectId: ProjectId;
        readonly modelSelection: ModelSelection;
        /** The caller's mode: only a full-access caller may pick an agent's own mode. */
        readonly runtimeMode: RuntimeMode;
      };
    };
    readonly target: ScheduleTarget | undefined;
  }) => Effect.Effect<ResolvedScheduleTarget, OrchestratorMcpFailure>;
  readonly isProviderInstanceEnabledForProject: (input: {
    readonly projectId: ProjectId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<boolean>;
  readonly loadChat: (threadId: ThreadId) => Effect.Effect<Modes, OrchestratorMcpFailure>;
  readonly defaultWorkspace: (
    requested: WorkspaceStrategyInput | undefined,
    projectId: ProjectId,
  ) => Effect.Effect<OrchestrationV2ThreadLaunchWorkspaceStrategy, OrchestratorMcpFailure>;
}

interface ScheduleConfigRequest {
  readonly target?: ScheduleTarget | undefined;
  readonly workspaceStrategy?: WorkspaceStrategyInput | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
}

const BOUND_TASK_SETTINGS =
  "A same-session task uses its chat's model, workspace and modes. Change the chat instead.";

const assertProviderEnabled = Effect.fn("OrchestratorMcpService.assertScheduleProviderEnabled")(
  function* (projectId: ProjectId, instanceId: ProviderInstanceId, deps: ScheduleConfigDeps) {
    if (yield* deps.isProviderInstanceEnabledForProject({ projectId, instanceId })) return;
    return yield* new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message: `Provider ${instanceId} is turned off for project ${projectId}.`,
    });
  },
);

/** The model a task's runs use, from `base` and the requested target, enabled for the task's project. */
const resolveScheduleTarget = Effect.fn("OrchestratorMcpService.resolveScheduleTarget")(function* (
  input: {
    readonly projectId: ProjectId;
    readonly base: ModelSelection;
    readonly callerRuntimeMode: RuntimeMode;
    readonly target: ScheduleTarget | undefined;
  },
  deps: ScheduleConfigDeps,
) {
  const resolved = yield* deps.resolveTarget({
    parent: {
      thread: {
        projectId: input.projectId,
        modelSelection: input.base,
        runtimeMode: input.callerRuntimeMode,
      },
    },
    target: input.target,
  });
  yield* assertProviderEnabled(input.projectId, resolved.modelSelection.instanceId, deps);
  return resolved;
});

/**
 * The model, workspace and modes `schedule_task` saves. On create, omitted fields inherit
 * `base` and the caller's modes; on update they keep the task's. A task bound to a chat
 * runs with that chat's settings, so it refuses them.
 */
export const resolveScheduleConfig = Effect.fn("OrchestratorMcpService.resolveScheduleConfig")(
  function* (
    input: {
      readonly request: ScheduleConfigRequest;
      readonly existing: ScheduledTask | null;
      /** The resolved binding's chat. */
      readonly threadId: ThreadId | null;
      readonly projectId: ProjectId;
      readonly limits: Modes;
      /** Create: the caller's model or the project's default. Update: the task's model. */
      readonly base: ModelSelection;
    },
    deps: ScheduleConfigDeps,
  ) {
    const { request, existing, threadId, projectId, limits } = input;
    const requested = [
      request.target,
      request.workspaceStrategy,
      request.runtimeMode,
      request.interactionMode,
    ];
    if (threadId !== null && requested.some((field) => field !== undefined)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: BOUND_TASK_SETTINGS,
      });
    }

    const target =
      request.target !== undefined || (existing === null && threadId === null)
        ? yield* resolveScheduleTarget(
            {
              projectId,
              base: input.base,
              callerRuntimeMode: limits.runtimeMode,
              target: request.target,
            },
            deps,
          )
        : undefined;
    // A kept model runs in the task's own project only until the task moves or unbinds.
    if (
      target === undefined &&
      existing !== null &&
      threadId === null &&
      (projectId !== existing.projectId || existing.threadId !== null)
    ) {
      yield* assertProviderEnabled(projectId, existing.modelSelection.instanceId, deps);
    }
    // An omitted mode is kept, stepped down to what a newly targeted provider offers.
    const runtimeMode =
      existing === null || request.runtimeMode !== undefined
        ? yield* resolveRuntimeMode(limits.runtimeMode, request.runtimeMode, target)
        : target === undefined
          ? existing.runtimeMode
          : yield* resolveRuntimeMode(existing.runtimeMode, undefined, target);
    const interactionMode =
      existing !== null && request.interactionMode === undefined
        ? existing.interactionMode
        : yield* resolveInteractionMode(limits.interactionMode, request.interactionMode);

    // A chat the task already posts into was checked when the task was loaded.
    if (threadId !== null && threadId !== existing?.threadId) {
      const chat = yield* deps.loadChat(threadId);
      yield* resolveRuntimeMode(limits.runtimeMode, chat.runtimeMode);
      yield* resolveInteractionMode(limits.interactionMode, chat.interactionMode);
    }

    // Reset an omitted workspace to the project checkout when the binding flips or the project moves.
    const keepsWorkspace =
      existing !== null &&
      (threadId === null) === (existing.threadId === null) &&
      projectId === existing.projectId;
    const workspaceStrategy =
      request.workspaceStrategy === undefined && keepsWorkspace
        ? existing.workspaceStrategy
        : yield* deps.defaultWorkspace(request.workspaceStrategy, projectId);

    return {
      modelSelection: target?.modelSelection ?? input.base,
      workspaceStrategy,
      runtimeMode,
      interactionMode,
    };
  },
);

/**
 * The bound chat's shell among the results of `scheduledTaskRunModes`
 * (OrchestratorMcpService.ts:1893), which appends it after the task's own modes.
 */
export function scheduleChatOf(
  runModes: ReadonlyArray<Modes | OrchestrationV2ThreadShell> | undefined,
): ScheduleChat | undefined {
  return runModes?.find((modes): modes is OrchestrationV2ThreadShell => "modelSelection" in modes);
}

/** How a task's runs are configured: from its chat when bound, else from the task. */
export function scheduledTaskEffectiveConfig(
  task: ScheduledTask,
  chat: ScheduleChat | undefined,
): Pick<
  OrchestratorMcpScheduledTask,
  | "threadMode"
  | "model"
  | "workspaceStrategy"
  | "runtimeMode"
  | "interactionMode"
  | "worktreePath"
  | "branch"
  | "settingsFrom"
> {
  const threadMode = scheduledTaskThreadMode(task);
  if (task.threadId !== null && chat !== undefined) {
    const branch = chat.branch === null ? {} : { branch: chat.branch };
    return {
      threadMode,
      model: chat.modelSelection,
      workspaceStrategy:
        chat.worktreePath === null
          ? { type: "root", ...branch }
          : { type: "existing_worktree", worktreePath: chat.worktreePath, ...branch },
      runtimeMode: chat.runtimeMode,
      interactionMode: chat.interactionMode,
      worktreePath: chat.worktreePath,
      branch: chat.branch,
      settingsFrom: "chat",
    };
  }
  const workspace = task.workspaceStrategy;
  return {
    threadMode,
    model: task.modelSelection,
    workspaceStrategy: workspace,
    runtimeMode: task.runtimeMode,
    interactionMode: task.interactionMode,
    worktreePath: workspace.type === "existing_worktree" ? workspace.worktreePath : null,
    branch: workspace.branch ?? null,
    settingsFrom: "task",
  };
}
