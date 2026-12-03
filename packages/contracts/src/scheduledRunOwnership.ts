import * as Schema from "effect/Schema";

import { NonNegativeInt, RunId, ScheduledTaskId, ThreadId } from "./baseSchemas.ts";
import { OrchestrationV2Actor } from "./orchestrationV2.ts";

export const ScheduledRunOwnershipInput = Schema.Struct({
  /** Application event sequence of the last answer; omitted for the first pull. */
  since: Schema.optional(NonNegativeInt),
  threadIds: Schema.optional(Schema.Array(ThreadId)),
  runIds: Schema.optional(Schema.Array(RunId)),
});
export type ScheduledRunOwnershipInput = typeof ScheduledRunOwnershipInput.Type;

export const ScheduledRunOwnedThread = Schema.Struct({
  threadId: ThreadId,
  taskId: ScheduledTaskId,
  archived: Schema.Boolean,
});
export type ScheduledRunOwnedThread = typeof ScheduledRunOwnedThread.Type;

export const ScheduledRunThreadAnswer = Schema.Struct({
  threadId: ThreadId,
  taskId: Schema.NullOr(ScheduledTaskId),
  archived: Schema.Boolean,
});
export type ScheduledRunThreadAnswer = typeof ScheduledRunThreadAnswer.Type;

export const ScheduledRunTriggerAnswer = Schema.Struct({
  runId: RunId,
  scheduled: Schema.Boolean,
  createdBy: Schema.NullOr(OrchestrationV2Actor),
});
export type ScheduledRunTriggerAnswer = typeof ScheduledRunTriggerAnswer.Type;

export const ScheduledRunOwnershipResult = Schema.Struct({
  cursor: NonNegativeInt,
  owned: Schema.Array(ScheduledRunOwnedThread),
  kept: Schema.Array(ThreadId),
  threads: Schema.Array(ScheduledRunThreadAnswer),
  runs: Schema.Array(ScheduledRunTriggerAnswer),
  /** Every owned run in the chat list, answered in full on every pull. */
  chatList: Schema.optional(Schema.Array(ThreadId)),
});
export type ScheduledRunOwnershipResult = typeof ScheduledRunOwnershipResult.Type;

export const ScheduledRunChatListInput = Schema.Struct({
  threadId: ThreadId,
  inChatList: Schema.Boolean,
});
export type ScheduledRunChatListInput = typeof ScheduledRunChatListInput.Type;

/** Every message a scheduler fire posts has this id prefix (ScheduledTaskService runTask). */
export const isScheduledTaskMessageId = (id: string): boolean =>
  id.startsWith("scheduled-task-message:");

/** The Scheduled section is on only when the setting is on and the server advertises support. */
export const scheduledFeatureOn = (
  config:
    | {
        readonly settings: { readonly t3PanelsScheduled?: boolean } | null;
        readonly environment: {
          readonly capabilities: { readonly scheduledRunOwnership?: boolean };
        };
      }
    | null
    | undefined,
): boolean =>
  config?.settings?.t3PanelsScheduled === true &&
  config.environment.capabilities.scheduledRunOwnership === true;
