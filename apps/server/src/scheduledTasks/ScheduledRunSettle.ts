import { type ThreadId, isScheduledTaskMessageId } from "@t3tools/contracts";

import { isAutoSettlementCandidate } from "../orchestration-v2/ThreadSettlementService.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export type ScheduledRunForSettle = {
  readonly threadId: ThreadId;
  readonly createdAt: string;
  /** `unsettledAt` is set; a new turn clears `settledOverride` but keeps it, so it is read apart. */
  readonly unsettledByHand: boolean;
  /** In the chat list: never auto-settled, though it still counts toward which run is newest. */
  readonly inChatList: boolean;
  /** Ids of the user-authored messages that are not notifications or delegated completions. */
  readonly userMessageIds: ReadonlyArray<string>;
  /** Upstream's settlement candidate; null when upstream would not settle the thread at all. */
  readonly candidate: ProjectionStore.ProjectionSettlementCandidate | null;
};

/** One task's unarchived runs in, the older runs to auto-settle out. The newest always stays. */
export const selectRunsToSettle = (
  runs: ReadonlyArray<ScheduledRunForSettle>,
  nowMs: number,
): ReadonlyArray<ProjectionStore.ProjectionSettlementCandidate> =>
  runs
    .toSorted(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        right.threadId.localeCompare(left.threadId),
    )
    .slice(1)
    .flatMap((run) =>
      run.candidate !== null &&
      !run.inChatList &&
      !run.unsettledByHand &&
      run.candidate.status !== "failed" &&
      // A reply is any user message other than the prompt the scheduler posted.
      run.userMessageIds.every(isScheduledTaskMessageId) &&
      isAutoSettlementCandidate(run.candidate, nowMs)
        ? [run.candidate]
        : [],
    );
