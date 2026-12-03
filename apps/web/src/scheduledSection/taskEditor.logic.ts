import type { RuntimeMode } from "@t3tools/contracts";
import { parseWebhookFilterDrafts } from "@t3tools/client-runtime/scheduled-task-webhook";

import {
  scheduleFromDraft,
  type DraftState,
} from "../components/settings/scheduledTasksSettings.logic";

/**
 * What the stock form's `submit` would send for this draft, normalized as `submit` normalizes
 * it, so two drafts that save the same task key the same. Leaves out `enabled` (the switch saves
 * on its own) and the form's bookkeeping. `includeWriteOnly` adds a typed signing secret, which
 * counts as unsaved but never shows up in a live task.
 */
export function draftSaveKey(
  draft: DraftState,
  options?: {
    readonly clampRuntimeMode?: (mode: RuntimeMode) => RuntimeMode;
    readonly includeWriteOnly?: boolean;
  },
): string {
  const webhook = draft.scheduleMode === "webhook";
  const schedule = scheduleFromDraft(draft);
  const parsedFilters = parseWebhookFilterDrafts(draft.filters);
  const selected = draft.modelSelection;
  const model =
    selected === null
      ? null
      : {
          instanceId: selected.instanceId,
          model: selected.model,
          options: selected.options ?? null,
        };
  return JSON.stringify([
    draft.title.trim(),
    draft.prompt.trim(),
    schedule === null ? rawSchedule(draft) : withoutWriteOnly(schedule),
    webhook ? ("filters" in parsedFilters ? parsedFilters.filters : draft.filters) : null,
    draft.projectId,
    draft.threadId || null,
    draft.threadMode,
    draft.workspaceMode === "root"
      ? { type: "root" }
      : draft.workspaceMode === "existing_worktree"
        ? { type: "existing_worktree", worktreePath: draft.existingWorktreePath.trim() }
        : {
            type: "worktree",
            baseRef: draft.baseRef.trim() || "main",
            startFromOrigin: draft.startFromOrigin,
          },
    model,
    options?.clampRuntimeMode?.(draft.runtimeMode) ?? draft.runtimeMode,
    draft.interactionMode,
    options?.includeWriteOnly === true ? draft.signatureSecret.trim() : null,
  ]);
}

// The secret is keyed on its own, and only for the dirty check; filters are keyed parsed.
function withoutWriteOnly(schedule: NonNullable<ReturnType<typeof scheduleFromDraft>>) {
  if (schedule.type !== "webhook") return schedule;
  const { filters: _filters, signature, ...rest } = schedule;
  if (!signature) return { ...rest, signature: signature ?? null };
  const { secret: _secret, secretRef: _secretRef, ...stored } = signature;
  return { ...rest, signature: stored };
}

/** A schedule `submit` would refuse: keyed by what was typed. */
function rawSchedule(draft: DraftState) {
  return {
    mode: draft.scheduleMode,
    intervalMinutes: draft.intervalMinutes,
    timeOfDay: draft.timeOfDay,
    runAt: draft.runAt,
    weekdays: [...draft.weekdays].toSorted(),
    signature: draft.signatureEnabled
      ? [draft.signatureHeader.trim(), draft.signatureEncoding, draft.signaturePrefix]
      : null,
    maxDeliveryAgeMinutes: draft.maxDeliveryAgeMinutes,
    replayKey: draft.replayKey,
    coalesceKey: draft.coalesceKey,
    coalesceWindowSeconds: draft.coalesceWindowSeconds,
  };
}
