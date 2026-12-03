import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskId,
  type ThreadId,
  scheduledFeatureOn,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useRef } from "react";

import { usePromotingDraftThreadKeys } from "../composerDraftStore";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { environmentSummaries } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import {
  type LastKnownScheduled,
  readLastKnownScheduled,
  saveLastKnownScheduled,
} from "./lastKnownScheduled";
import { reloadTriggers, requestShellReload, type ReloadInputs } from "./reloadTriggers";
import { runOwnershipFor, type RunOwnershipView } from "./runOwnership";

/**
 * A run of a live task, not a task's chat, not kept, not starred and not in the chat list
 * (design 5.5 clauses 2-4).
 * With no task list yet, the answer alone decides: the server already left out tasks' chats.
 */
export function isScheduledRunHidden(
  shell: EnvironmentThreadShell,
  view: RunOwnershipView,
  tasks: ReadonlyArray<ScheduledTask> | null,
): boolean {
  const owner = view.ownerOf(shell.id);
  return (
    owner != null &&
    shell.pinnedAt === null &&
    !view.kept.has(shell.id) &&
    !view.chatList.has(shell.id) &&
    (tasks === null ||
      (tasks.some((task) => task.id === owner.taskId) &&
        !tasks.some((task) => task.threadId === shell.id)))
  );
}

/**
 * A new shell no answer has covered, in a project where a task without a chat can launch one
 * (G9). Before the first answer nothing is new, so the list never empties on connect. The
 * scheduler never creates subagents, and a promoting draft is the user's own send (E11). A failed
 * lookup holds nothing: the section header shows the error instead.
 */
export function isHeldForClassification(
  shell: EnvironmentThreadShell,
  view: RunOwnershipView,
  tasks: ReadonlyArray<ScheduledTask>,
  promotingKeys: ReadonlyArray<string>,
): boolean {
  return (
    view.error === null &&
    view.isNew(shell.id) &&
    view.ownerOf(shell.id) === undefined &&
    !view.kept.has(shell.id) &&
    shell.lineage.relationshipToParent !== "subagent" &&
    !promotingKeys.includes(scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id))) &&
    tasks.some((task) => task.projectId === shell.projectId && task.threadId === null) &&
    !tasks.some((task) => task.threadId === shell.id)
  );
}

const ownershipViewAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const client = runOwnershipFor(environmentId);
    get.addFinalizer(client.subscribe(() => get.setSelf(client.view())));
    return client.view();
  }).pipe(Atom.withLabel(`scheduled-run-ownership:${environmentId}`)),
);

const removedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(environmentShell.stateValueAtom(environmentId)).removedAt).pipe(
    Atom.withLabel(`scheduled-run-removals:${environmentId}`),
  ),
);

export type VisibilityInputs = {
  readonly environmentId: EnvironmentId;
  readonly configLoaded: boolean;
  readonly featureOn: boolean;
  readonly tasks: ReadonlyArray<ScheduledTask> | null;
  readonly view: RunOwnershipView;
  readonly removedAt: ReadonlyMap<ThreadId, number>;
};

const visibilityInputsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): VisibilityInputs => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const tasks = AsyncResult.getOrElse(
      get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} })),
      () => null,
    );
    // Not connected (a reconnect, or a cold start's cached shell): the last known state holds.
    const previous = Option.getOrNull(get.self<VisibilityInputs>());
    return {
      environmentId,
      configLoaded: config !== null,
      featureOn:
        config !== null
          ? scheduledFeatureOn(config)
          : (previous?.featureOn ?? readLastKnownScheduled(environmentId)?.featureOn ?? false),
      tasks: tasks?.tasks ?? previous?.tasks ?? null,
      view: get(ownershipViewAtom(environmentId)),
      removedAt: get(removedAtAtom(environmentId)),
    };
  }).pipe(Atom.withLabel(`scheduled-run-visibility:${environmentId}`)),
);

/** Per known environment: the switch, tasks and ownership answers, last known while offline. */
export const visibilityInputsListAtom = environmentAtomList(
  "web-scheduled-run-visibility",
  visibilityInputsAtom,
);

type ReloadSource = {
  readonly featureOn: boolean;
  readonly view: RunOwnershipView;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly removedAt: ReadonlyMap<ThreadId, number>;
};

/** Each task's newest unarchived runs the server keeps in the shell (`SCHEDULED_RUN_NEWEST_KEPT`). */
export const NEWEST_KEPT = 5;
/** The rank key the server sorts a task's runs by, newest first, ties by thread id descending. */
export const runRank = (shell: EnvironmentThreadShell) =>
  shell.latestRun?.requestedAt ?? shell.createdAt;

/** W2's reload inputs for one side, with ownership read only for `threadIds`. */
function reloadInputs(source: ReloadSource, threadIds: ReadonlySet<ThreadId>): ReloadInputs {
  const ownerOf = new Map<ThreadId, ScheduledTaskId>();
  if (source.featureOn) {
    for (const threadId of threadIds) {
      const owner = source.view.ownerOf(threadId);
      if (owner != null) ownerOf.set(threadId, owner.taskId);
    }
  }
  const runsByTask = new Map<ScheduledTaskId, EnvironmentThreadShell[]>();
  for (const shell of source.shells) {
    const taskId = ownerOf.get(shell.id);
    // The server ranks a task's newest five without its chat-list runs.
    if (taskId === undefined || source.view.chatList.has(shell.id)) continue;
    const runs = runsByTask.get(taskId);
    if (runs === undefined) runsByTask.set(taskId, [shell]);
    else runs.push(shell);
  }
  const newestFive = [...runsByTask.values()].flatMap((runs) =>
    runs
      .sort((a, b) => runRank(b).localeCompare(runRank(a)) || b.id.localeCompare(a.id))
      .slice(0, NEWEST_KEPT)
      .map((shell) => shell.id),
  );
  return {
    featureOn: source.featureOn,
    ownerOf,
    kept: source.view.kept,
    chatList: source.view.chatList,
    boundThreadIds: boundThreadIds(source.tasks),
    tasksWithRuns: new Set(runsByTask.keys()),
    liveTaskIds: new Set(source.tasks.map((task) => task.id)),
    newestFive: new Set(newestFive),
    removedThreadIds: new Set(source.removedAt.keys()),
  };
}

const boundThreadIds = (tasks: ReadonlyArray<ScheduledTask>) =>
  new Set(tasks.flatMap((task) => (task.threadId === null ? [] : [task.threadId])));

/** Classification can only flip for shells, kept, chat-list and bound chats on either side. */
function comparedThreadIds(before: ReloadSource, after: ReloadSource): ReadonlySet<ThreadId> {
  return new Set([
    ...before.shells.map((shell) => shell.id),
    ...after.shells.map((shell) => shell.id),
    ...before.view.kept,
    ...after.view.kept,
    ...before.view.chatList,
    ...after.view.chatList,
    ...boundThreadIds(before.tasks),
    ...boundThreadIds(after.tasks),
  ]);
}

function reloadSources(
  environments: ReadonlyArray<VisibilityInputs>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyMap<EnvironmentId, ReloadSource> {
  return new Map(
    environments.flatMap((environment) =>
      // Until both have loaded, a missing list would read as every task leaving.
      !environment.configLoaded || environment.tasks === null
        ? []
        : [
            [
              environment.environmentId,
              {
                featureOn: environment.featureOn,
                view: environment.view,
                tasks: environment.tasks,
                shells: threads.filter(
                  (shell) => shell.environmentId === environment.environmentId,
                ),
                removedAt: environment.removedAt,
              },
            ] as const,
          ],
    ),
  );
}

/**
 * The chat list without scheduled runs and without new shells still waiting for their
 * classification. Unchanged while the feature is off or a search is typed, so search finds runs.
 */
export function useScheduledRunListFilter(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  searchQuery: string,
): ReadonlyArray<EnvironmentThreadShell> {
  const environmentIds = useAtomValue(environmentSummaries.environmentIdsAtom);
  const environments = useAtomValue(visibilityInputsListAtom(environmentIdsKey(environmentIds)));
  const promotingKeys = usePromotingDraftThreadKeys();
  const byEnvironment = new Map(
    environments.map((environment) => [environment.environmentId, environment] as const),
  );
  const held: Array<readonly [EnvironmentId, ThreadId]> = [];
  const ownSends: Array<readonly [EnvironmentId, ThreadId]> = [];
  const listed = threads.filter((shell) => {
    const environment = byEnvironment.get(shell.environmentId);
    if (environment === undefined || !environment.featureOn) return true;
    if (
      environment.view.ownerOf(shell.id) === undefined &&
      promotingKeys.includes(scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)))
    ) {
      ownSends.push([shell.environmentId, shell.id]);
    }
    if (isHeldForClassification(shell, environment.view, environment.tasks ?? [], promotingKeys)) {
      held.push([shell.environmentId, shell.id]);
      return false;
    }
    return !isScheduledRunHidden(shell, environment.view, environment.tasks);
  });
  const heldKey = JSON.stringify(held);
  const ownSendsKey = JSON.stringify(ownSends);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a held shell needs the server's keyed answer before it can be listed.
  useEffect(() => {
    const byId = new Map<EnvironmentId, ThreadId[]>();
    for (const [environmentId, threadId] of JSON.parse(heldKey) as typeof held) {
      byId.set(environmentId, [...(byId.get(environmentId) ?? []), threadId]);
    }
    for (const [environmentId, threadIds] of byId)
      runOwnershipFor(environmentId).ask({ threadIds });
  }, [heldKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a promoting draft's shell is asked about on arrival, so it is never held once promotion ends.
  useEffect(() => {
    for (const [environmentId, threadId] of JSON.parse(ownSendsKey) as typeof ownSends)
      runOwnershipFor(environmentId).askOwnSends([threadId]);
  }, [ownSendsKey]);

  const saved = useRef(new Map<EnvironmentId, string>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- local storage keeps the latest answer, so a cold start hides runs before its first one.
  useEffect(() => {
    for (const environment of environments) {
      if (!environment.configLoaded) continue;
      if (environment.featureOn && (!environment.view.ready || environment.tasks === null))
        continue;
      const runs: Array<LastKnownScheduled["runs"][number]> = [];
      for (const shell of environment.featureOn ? threads : []) {
        const owner = environment.view.ownerOf(shell.id);
        if (
          shell.environmentId === environment.environmentId &&
          owner != null &&
          isScheduledRunHidden(shell, environment.view, environment.tasks)
        ) {
          runs.push([shell.id, owner.taskId]);
        }
      }
      const next: LastKnownScheduled = { featureOn: environment.featureOn, runs };
      const key = JSON.stringify(next);
      if (saved.current.get(environment.environmentId) === key) continue;
      saved.current.set(environment.environmentId, key);
      saveLastKnownScheduled(environment.environmentId, next);
    }
  }, [environments, threads]);

  const previous = useRef<ReadonlyMap<EnvironmentId, ReloadSource>>(new Map());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server's shell filter follows ownership too; when they may disagree the shell is reloaded.
  useEffect(() => {
    const next = new Map(previous.current);
    for (const [environmentId, after] of reloadSources(environments, threads)) {
      const before = previous.current.get(environmentId);
      next.set(environmentId, after);
      if (before === undefined) continue;
      const ids = comparedThreadIds(before, after);
      const reasons = reloadTriggers(reloadInputs(before, ids), reloadInputs(after, ids));
      if (reasons.length > 0) requestShellReload(environmentId);
    }
    previous.current = next;
  }, [environments, threads]);

  return searchQuery.trim() !== "" || listed.length === threads.length ? threads : listed;
}
