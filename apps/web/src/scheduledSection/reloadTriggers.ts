import { type EnvironmentId, type ScheduledTaskId, type ThreadId } from "@t3tools/contracts";
import { reloadEnvironmentShell } from "@t3tools/client-runtime/state/shell";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { environmentShell } from "../state/shell";

export type ReloadReason =
  | "feature-flipped"
  | "classification-flipped"
  | "task-with-runs-left"
  | "newest-five-removed";

export type ReloadInputs = {
  featureOn: boolean;
  ownerOf: ReadonlyMap<ThreadId, ScheduledTaskId>;
  kept: ReadonlySet<ThreadId>;
  chatList: ReadonlySet<ThreadId>;
  boundThreadIds: ReadonlySet<ThreadId>;
  tasksWithRuns: ReadonlySet<ScheduledTaskId>;
  liveTaskIds: ReadonlySet<ScheduledTaskId>;
  newestFive: ReadonlySet<ThreadId>;
  removedThreadIds: ReadonlySet<ThreadId>;
};

const isExcluded = (inputs: ReloadInputs, threadId: ThreadId) =>
  inputs.kept.has(threadId) || inputs.chatList.has(threadId) || inputs.boundThreadIds.has(threadId);

/** Why the server's shell filter may now disagree with the client's. Empty means no reload. */
export function reloadTriggers(
  before: ReloadInputs,
  after: ReloadInputs,
): ReadonlyArray<ReloadReason> {
  const reasons: ReloadReason[] = [];
  if (before.featureOn !== after.featureOn) reasons.push("feature-flipped");
  const flipped = [...after.ownerOf.keys()].some(
    (threadId) =>
      before.ownerOf.has(threadId) && isExcluded(before, threadId) !== isExcluded(after, threadId),
  );
  if (flipped) reasons.push("classification-flipped");
  const taskLeft = [...after.tasksWithRuns].some(
    (taskId) => before.liveTaskIds.has(taskId) && !after.liveTaskIds.has(taskId),
  );
  if (taskLeft) reasons.push("task-with-runs-left");
  const newestRemoved = [...before.newestFive, ...after.newestFive].some(
    (threadId) => after.removedThreadIds.has(threadId) && !before.removedThreadIds.has(threadId),
  );
  if (newestRemoved) reasons.push("newest-five-removed");
  return reasons;
}

export type ReloadSchedulerDeps = {
  /** Resolves false when the environment has no running shell. */
  reload: () => Promise<boolean>;
  generation: () => number;
  /** Calls the listener on each shell change; returns the unsubscribe. */
  onShellChange: (listener: () => void) => () => void;
};

/**
 * A reload is in flight until the shell's generation passes the value it had at the request.
 * Requests during it schedule exactly one more reload after it.
 */
export function createReloadScheduler(deps: ReloadSchedulerDeps) {
  let running = false;
  let again = false;
  const finish = () => {
    running = false;
    if (again) request();
  };
  const request = (): void => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    again = false;
    const startedAt = deps.generation();
    deps.reload().then(
      (reloading) => {
        if (!reloading) {
          console.error("Scheduled shell reload skipped: the environment has no running shell.");
          finish();
          return;
        }
        const settled = () => deps.generation() > startedAt;
        const stop = deps.onShellChange(() => {
          if (settled()) {
            stop();
            finish();
          }
        });
        if (settled()) {
          stop();
          finish();
        }
      },
      (cause: unknown) => {
        console.error("Scheduled shell reload failed.", cause);
        finish();
      },
    );
  };
  return request;
}

// One scheduler per environment, living as long as the app registry.
const schedulerAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(() => {
    const shell = environmentShell.stateValueAtom(environmentId);
    return createReloadScheduler({
      reload: () => Effect.runPromise(reloadEnvironmentShell(environmentId)),
      generation: () => appAtomRegistry.get(shell).generation,
      onShellChange: (listener) => subscribeAtomChanges(shell, listener),
    });
  }).pipe(Atom.keepAlive, Atom.withLabel(`scheduled-shell-reload:${environmentId}`)),
);

export function requestShellReload(environmentId: EnvironmentId): void {
  appAtomRegistry.get(schedulerAtom(environmentId))();
}
