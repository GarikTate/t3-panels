import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentId,
  isListedThreadLineage,
  type OrchestrationV2AppThreadLineage,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";

/** Which masters hide their starred sub-agents is a view preference of this desktop profile. */
export const STARRED_SUBAGENTS_COLLAPSED_KEY = "archy-t3:starred-subagents-collapsed";

const ThreadKeys = Schema.Array(Schema.String);
const EMPTY: ReadonlyArray<string> = [];

export function useCollapsedStarredMasters(): ReadonlySet<string> {
  const [collapsed] = useLocalStorage(STARRED_SUBAGENTS_COLLAPSED_KEY, EMPTY, ThreadKeys);
  return new Set(collapsed);
}

function toggleKey(storageKey: string, key: string, present: boolean) {
  writeLocalStorageValue(
    storageKey,
    (keys: ReadonlyArray<string>) =>
      present ? (keys.includes(key) ? keys : [...keys, key]) : keys.filter((item) => item !== key),
    EMPTY,
    ThreadKeys,
  );
}

export function setStarredMasterCollapsed(masterKey: string, collapsed: boolean) {
  toggleKey(STARRED_SUBAGENTS_COLLAPSED_KEY, masterKey, collapsed);
}

type LineageThread = {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly lineage: OrchestrationV2AppThreadLineage;
};

// The nearest ancestor with its own sidebar row, by lineage. A broken chain (missing parent,
// cycle, other environment) resolves to the thread itself.
function lineageMasterId(
  threadId: ThreadId,
  environmentId: EnvironmentId,
  threads: readonly LineageThread[],
): ThreadId {
  const findThread = (id: ThreadId) =>
    threads.find((thread) => thread.id === id && thread.environmentId === environmentId);
  const visited = new Set<ThreadId>();
  let thread = findThread(threadId);
  while (thread !== undefined && !isListedThreadLineage(thread.lineage)) {
    if (thread.lineage.parentThreadId === null || visited.has(thread.id)) return threadId;
    visited.add(thread.id);
    thread = findThread(thread.lineage.parentThreadId);
  }
  return thread?.id ?? threadId;
}

/** A starred sub-agent is a pinned one, so agents star it with the pin tools they already have. */
export function isStarredSubagent(thread: {
  readonly lineage: OrchestrationV2AppThreadLineage;
  readonly pinnedAt?: unknown;
}): boolean {
  return thread.lineage.relationshipToParent === "subagent" && thread.pinnedAt != null;
}

/** Starred sub-agents by the sidebar key of their nearest listed ancestor, in list order. */
export function groupStarredSubagents<T extends LineageThread & { readonly pinnedAt?: unknown }>(
  threads: readonly T[],
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const thread of threads) {
    if (!isStarredSubagent(thread)) continue;
    const masterId = lineageMasterId(thread.id, thread.environmentId, threads);
    const master = threads.find(
      (candidate) => candidate.id === masterId && candidate.environmentId === thread.environmentId,
    );
    if (!master || !isListedThreadLineage(master.lineage)) continue;
    const masterKey = scopedThreadKey(scopeThreadRef(master.environmentId, master.id));
    grouped.set(masterKey, [...(grouped.get(masterKey) ?? []), thread]);
  }
  return grouped;
}
