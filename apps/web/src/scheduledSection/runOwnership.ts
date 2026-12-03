import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type EnvironmentId,
  type RunId,
  type ScheduledRunOwnershipInput,
  type ScheduledRunOwnershipResult,
  type ScheduledRunTriggerAnswer,
  type ScheduledTaskId,
  type ScopedThreadRef,
  type ThreadId,
  scheduledFeatureOn,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShells } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { readLastKnownScheduled } from "./lastKnownScheduled";

export type RunOwnershipView = {
  readonly ready: boolean;
  readonly error: string | null;
  /** `undefined`: not asked yet. `null`: asked, not a scheduled run. */
  readonly ownerOf: (
    threadId: ThreadId,
  ) => { taskId: ScheduledTaskId; archived: boolean } | null | undefined;
  readonly kept: ReadonlySet<ThreadId>;
  /** Owned runs the user moved to the chat list or replied to; empty until an answer carries it. */
  readonly chatList: ReadonlySet<ThreadId>;
  /** The last answer had `chatList`; an older fork server leaves it out. */
  readonly chatListSupported: boolean;
  readonly triggerOf: (runId: RunId) => ScheduledRunTriggerAnswer | undefined;
  /** Not in the shell when any answered request was sent, so no answer has covered it yet. */
  readonly isNew: (threadId: ThreadId) => boolean;
  /** The task's answered runs; `total` includes archived ones. */
  readonly runCount: (taskId: ScheduledTaskId) => { total: number; unarchived: number };
};

type Ids = { threadIds?: ReadonlyArray<ThreadId>; runIds?: ReadonlyArray<RunId> };
type Owner = { taskId: ScheduledTaskId; archived: boolean } | null;

/**
 * One environment's answers about which threads are scheduled runs. One request is in flight;
 * ids asked meanwhile batch into the next one. Failures stay in `view().error`.
 */
export function createRunOwnershipClient(
  fetch: (input: ScheduledRunOwnershipInput) => Promise<ScheduledRunOwnershipResult>,
  /** The shell's thread ids now, or null before it has loaded. */
  shellThreadIds: () => ReadonlyArray<ThreadId> | null = () => null,
  /** Runs a previous launch hid, trusted until the first answer replaces them. */
  remembered: ReadonlyArray<readonly [ThreadId, ScheduledTaskId]> = [],
) {
  let cursor: number | undefined;
  let owners: ReadonlyMap<ThreadId, Owner> = new Map(
    remembered.map(([threadId, taskId]) => [threadId, { taskId, archived: false }]),
  );
  let triggers: ReadonlyMap<RunId, ScheduledRunTriggerAnswer> = new Map();
  let kept: ReadonlySet<ThreadId> = new Set();
  let chatList: ReadonlySet<ThreadId> = new Set();
  let chatListSupported = false;
  let error: string | null = null;
  // Every answer lists each run created before its read, so threads in the shell when its request
  // went out are classified by it. Kept apart from `owners` so reaskAll never sends it.
  let covered: ReadonlySet<ThreadId> | null = null;
  // the user's own sends (promoting drafts): never new, so never held, even once promotion ends.
  let ownSends: ReadonlySet<ThreadId> = new Set();
  const pendingThreads = new Set<ThreadId>();
  const pendingRuns = new Set<RunId>();
  const askingThreads = new Set<ThreadId>();
  const askingRuns = new Set<RunId>();
  let wantPull = false;
  let inFlight = false;
  const listeners = new Set<() => void>();

  const makeView = (): RunOwnershipView => {
    const ownersNow = owners;
    const triggersNow = triggers;
    const coveredNow = covered;
    const ownSendsNow = ownSends;
    const counts = new Map<ScheduledTaskId, { total: number; unarchived: number }>();
    for (const owner of ownersNow.values()) {
      if (owner === null) continue;
      const count = counts.get(owner.taskId) ?? { total: 0, unarchived: 0 };
      counts.set(owner.taskId, {
        total: count.total + 1,
        unarchived: count.unarchived + (owner.archived ? 0 : 1),
      });
    }
    return {
      ready: cursor !== undefined,
      error,
      ownerOf: (threadId) => ownersNow.get(threadId),
      kept,
      chatList,
      chatListSupported,
      triggerOf: (runId) => triggersNow.get(runId),
      isNew: (threadId) =>
        coveredNow !== null && !coveredNow.has(threadId) && !ownSendsNow.has(threadId),
      runCount: (taskId) => counts.get(taskId) ?? { total: 0, unarchived: 0 },
    };
  };
  let current = makeView();
  const publish = () => {
    current = makeView();
    for (const listener of listeners) listener();
  };

  const apply = (result: ScheduledRunOwnershipResult) => {
    // The first answer (no cursor) lists every owned run, so it replaces the remembered ones.
    const nextOwners = new Map(cursor === undefined ? [] : owners);
    for (const row of result.owned) {
      nextOwners.set(row.threadId, { taskId: row.taskId, archived: row.archived });
    }
    for (const row of result.threads) {
      nextOwners.set(
        row.threadId,
        row.taskId === null ? null : { taskId: row.taskId, archived: row.archived },
      );
    }
    const nextTriggers = new Map(triggers);
    for (const row of result.runs) nextTriggers.set(row.runId, row);
    owners = nextOwners;
    triggers = nextTriggers;
    kept = new Set(result.kept);
    chatList = new Set(result.chatList ?? []);
    chatListSupported = result.chatList !== undefined;
    cursor = result.cursor;
    error = null;
  };

  const pump = () => {
    if (inFlight || (!wantPull && pendingThreads.size === 0 && pendingRuns.size === 0)) return;
    const threadIds = [...pendingThreads];
    const runIds = [...pendingRuns];
    pendingThreads.clear();
    pendingRuns.clear();
    wantPull = false;
    inFlight = true;
    for (const id of threadIds) askingThreads.add(id);
    for (const id of runIds) askingRuns.add(id);
    const shellAtRequest = shellThreadIds();
    const done = () => {
      inFlight = false;
      askingThreads.clear();
      askingRuns.clear();
    };
    fetch({
      ...(cursor === undefined ? {} : { since: cursor }),
      ...(threadIds.length === 0 ? {} : { threadIds }),
      ...(runIds.length === 0 ? {} : { runIds }),
    }).then(
      (result) => {
        done();
        apply(result);
        if (shellAtRequest !== null) covered = new Set([...(covered ?? []), ...shellAtRequest]);
        publish();
        pump();
      },
      (cause: unknown) => {
        done();
        // Keep the ids so the next ask or pull retries them; no automatic retry loop.
        for (const id of threadIds) pendingThreads.add(id);
        for (const id of runIds) pendingRuns.add(id);
        error = cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);
        console.error("Scheduled run ownership could not be read.", cause);
        publish();
      },
    );
  };

  const ask = (ids: Ids) => {
    for (const id of ids.threadIds ?? []) {
      if (!owners.has(id) && !askingThreads.has(id)) pendingThreads.add(id);
    }
    for (const id of ids.runIds ?? []) {
      if (!triggers.has(id) && !askingRuns.has(id)) pendingRuns.add(id);
    }
    pump();
  };

  return {
    ask,
    /** the user's own sends: asked as they arrive, so the answer is in before promotion ends. */
    askOwnSends(threadIds: ReadonlyArray<ThreadId>) {
      const added = threadIds.filter((id) => !ownSends.has(id));
      if (added.length === 0) return;
      ownSends = new Set([...ownSends, ...added]);
      publish();
      ask({ threadIds: added });
    },
    /** Ask again about ids already answered (a removal or reappearance may have changed them). */
    reask(ids: Ids) {
      for (const id of ids.threadIds ?? []) if (owners.has(id)) pendingThreads.add(id);
      for (const id of ids.runIds ?? []) if (triggers.has(id)) pendingRuns.add(id);
      pump();
    },
    /** After a reconnect or shell reload: every answer may be stale. */
    reaskAll() {
      for (const id of owners.keys()) pendingThreads.add(id);
      for (const id of triggers.keys()) pendingRuns.add(id);
      wantPull = true;
      pump();
    },
    /** A failure from outside the client (the task list) that the section header should show. */
    reportError(message: string) {
      error = message;
      publish();
    },
    pull() {
      wantPull = true;
      pump();
    },
    view: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type RunOwnershipClient = ReturnType<typeof createRunOwnershipClient>;

// One client per environment, living as long as the app registry (a test reset starts afresh).
const clientAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(() => {
    const shell = environmentShell.stateValueAtom(environmentId);
    return createRunOwnershipClient(
      (input) => {
        const atom = serverEnvironment.scheduledRunOwnership({ environmentId, input });
        appAtomRegistry.refresh(atom);
        return Effect.runPromise(
          AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }),
        );
      },
      () =>
        Option.match(appAtomRegistry.get(shell).snapshot, {
          onNone: () => null,
          onSome: (snapshot) => snapshot.threads.map((thread) => thread.id),
        }),
      readLastKnownScheduled(environmentId)?.runs ?? [],
    );
  }).pipe(Atom.keepAlive, Atom.withLabel(`scheduled-run-ownership-client:${environmentId}`)),
);

export function runOwnershipFor(environmentId: EnvironmentId): RunOwnershipClient {
  return appAtomRegistry.get(clientAtom(environmentId));
}

type ReplyStamps = ReadonlyMap<ThreadId, string | null>;

/** Each owned run outside the chat list, with its latest reply the user typed. */
export function ownedRunReplyStamps(
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "id" | "latestUserAuthoredMessageAt">>,
  view: RunOwnershipView,
): ReplyStamps {
  const stamps = new Map<ThreadId, string | null>();
  for (const thread of threads) {
    if (view.ownerOf(thread.id) != null && !view.chatList.has(thread.id)) {
      stamps.set(thread.id, thread.latestUserAuthoredMessageAt ?? null);
    }
  }
  return stamps;
}

/** A run whose reply stamp is new or changed since the last observation; a removal is not. */
export function replyStampChanged(before: ReplyStamps | null, after: ReplyStamps): boolean {
  if (before === null) return false;
  for (const [threadId, stamp] of after) {
    if (!before.has(threadId) || before.get(threadId) !== stamp) return true;
  }
  return false;
}

export function useRunInChatList(threadRef: ScopedThreadRef): boolean {
  const client = runOwnershipFor(threadRef.environmentId);
  return useSyncExternalStore(client.subscribe, () =>
    client.view().chatList.has(threadRef.threadId),
  );
}

export function useRunOwnership(environmentId: EnvironmentId) {
  const client = runOwnershipFor(environmentId);
  const view = useSyncExternalStore(client.subscribe, client.view);
  const featureOn = scheduledFeatureOn(
    useAtomValue(serverEnvironment.configValueAtom(environmentId)),
  );
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  ).data;
  const shell = useAtomValue(environmentShell.stateValueAtom(environmentId));
  const gone = useRef(new Set<ThreadId>());
  const threads = useQuietThreadShells().filter((thread) => thread.environmentId === environmentId);
  const stampsKey = JSON.stringify([...ownedRunReplyStamps(threads, view)]);
  const lastStamps = useRef<ReplyStamps | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- every task-list push may bind or drop a run; the server is asked, nothing is mirrored into React state.
  useEffect(() => {
    if (featureOn && tasks !== null) client.pull();
  }, [client, featureOn, tasks]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new shell snapshot (reconnect, reload) can leave every answer stale.
  useEffect(() => {
    gone.current.clear();
    if (featureOn && shell.generation > 0) client.reaskAll();
  }, [client, featureOn, shell.generation]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a removed or reappearing thread may have changed owner, so the server is asked again.
  useEffect(() => {
    if (!featureOn) return;
    const removed = [...shell.removedAt.keys()].filter((id) => !gone.current.has(id));
    for (const id of removed) gone.current.add(id);
    const threads = Option.isSome(shell.snapshot) ? shell.snapshot.value.threads : [];
    const back =
      gone.current.size === 0
        ? []
        : threads.map((thread) => thread.id).filter((id) => gone.current.has(id));
    for (const id of back) gone.current.delete(id);
    if (removed.length > 0 || back.length > 0) client.reask({ threadIds: [...removed, ...back] });
  }, [client, featureOn, shell.removedAt, shell.snapshot]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a reply on any device can move a run into the chat list; the server is asked again.
  useEffect(() => {
    const stamps: ReplyStamps = new Map(JSON.parse(stampsKey) as Array<[ThreadId, string | null]>);
    const before = lastStamps.current;
    lastStamps.current = stamps;
    if (featureOn && replyStampChanged(before, stamps)) client.pull();
  }, [client, featureOn, stampsKey]);

  return { ...view, ask: (ids: Ids) => (featureOn ? client.ask(ids) : undefined) };
}
