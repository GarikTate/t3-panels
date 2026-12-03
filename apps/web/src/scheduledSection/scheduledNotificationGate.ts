import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type EnvironmentId,
  type OrchestrationV2Actor,
  type ScheduledTask,
  scheduledFeatureOn,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { useComposerDraftStore } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { formatEnvironmentQueryError } from "../state/query";
import { serverEnvironment } from "../state/server";
import { runOwnershipFor } from "./runOwnership";
import { isHeldForClassification } from "./scheduledVisibility";

type InScope = "owned-run" | "kept-or-bound" | "unclassified" | "out";
type Verdict = "notify" | "silent" | "hold";

export type ScheduledNotificationInput = {
  readonly featureOn: boolean;
  readonly inScope: InScope;
  readonly latestRun: { scheduled: boolean; createdBy: OrchestrationV2Actor | null } | undefined;
  readonly lookupFailed: boolean;
  /** The server config, the task list and the first ownership answer; unknown is not "off". */
  readonly configLoaded: boolean;
  readonly tasksLoaded: boolean;
  readonly ownershipReady: boolean;
};

/** Design 5.6: a scheduled execution never notifies; only threads that could carry one are judged. */
export function judgeScheduledNotification(input: ScheduledNotificationInput): Verdict {
  if (!input.configLoaded) return "hold";
  if (!input.featureOn) return "notify";
  if (!input.tasksLoaded || (!input.ownershipReady && !input.lookupFailed)) return "hold";
  if (input.inScope === "out") return "notify";
  // The first lookup failed, so no run is known yet: wait for its retry instead of guessing.
  if (!input.ownershipReady) return "hold";
  const run = input.latestRun;
  if (run === undefined) return input.lookupFailed ? "silent" : "hold";
  if (input.inScope === "kept-or-bound") return run.scheduled ? "silent" : "notify";
  if (input.inScope === "owned-run") {
    return !run.scheduled && run.createdBy === "user" ? "notify" : "silent";
  }
  // A new shell: its owner decides, and the answer re-judges it.
  return input.lookupFailed ? "silent" : "hold";
}

const gateInputsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const result = get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }));
    const known = Option.getOrNull(AsyncResult.value(result));
    return {
      configLoaded: config !== null,
      featureOn: scheduledFeatureOn(config),
      tasksLoaded: result._tag !== "Initial",
      tasks: known?.tasks ?? ([] as ReadonlyArray<ScheduledTask>),
      tasksError: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause) : null,
    };
  }).pipe(Atom.keepAlive, Atom.withLabel(`scheduled-notification-gate:${environmentId}`)),
);

// One pending judgment per thread; a newer observation of the thread supersedes it.
const holds = new Map<string, () => void>();

/** Drops every pending judgment of an environment, so none fires after the coordinator stops. */
export function cancelScheduledHolds(environmentId: EnvironmentId): void {
  for (const [key, stop] of holds) {
    if (!key.startsWith(`${environmentId}:`)) continue;
    stop();
    holds.delete(key);
  }
}

export function gateScheduledNotification(
  environmentId: EnvironmentId,
  state: { readonly thread: EnvironmentThreadShell },
  present: () => void,
): void {
  const { thread } = state;
  const key = `${environmentId}:${thread.id}`;
  holds.get(key)?.();
  holds.delete(key);
  const client = runOwnershipFor(environmentId);
  const runId = thread.latestRun?.runId ?? null;
  let misses = 0;

  const verdictNow = (): Verdict => {
    const inputs = appAtomRegistry.get(gateInputsAtom(environmentId));
    if (runId === null) return "notify";
    if (inputs.tasksError !== null && client.view().error === null) {
      console.error("Scheduled tasks could not be read.", inputs.tasksError);
      // Without the task list a bound chat's scheduled turn cannot be told apart (known limit).
      client.reportError(`Scheduled tasks are unavailable: ${inputs.tasksError}`);
    }
    const view = client.view();
    const promoting = Object.values(
      useComposerDraftStore.getState().draftThreadsByThreadKey,
    ).flatMap((draft) => (draft.promotedTo ? [scopedThreadKey(draft.promotedTo)] : []));
    const inScope: InScope =
      view.kept.has(thread.id) || inputs.tasks.some((task) => task.threadId === thread.id)
        ? "kept-or-bound"
        : view.ownerOf(thread.id) != null
          ? "owned-run"
          : isHeldForClassification(
                thread,
                // Before any answer no shell has been asked about, so each candidate is new.
                { ...view, error: null, ...(view.ready ? {} : { isNew: () => true }) },
                inputs.tasks,
                promoting,
              )
            ? "unclassified"
            : "out";
    const input = {
      featureOn: inputs.featureOn,
      configLoaded: inputs.configLoaded,
      tasksLoaded: inputs.tasksLoaded,
      ownershipReady: view.ready,
      inScope,
      latestRun: view.triggerOf(runId),
      lookupFailed: view.error !== null,
    };
    const verdict = judgeScheduledNotification(input);
    if (
      verdict === "silent" &&
      input.lookupFailed &&
      judgeScheduledNotification({ ...input, lookupFailed: false }) === "hold"
    ) {
      console.error(
        `Scheduled notification dropped: run ownership could not be read (${view.error}).`,
      );
    }
    return verdict;
  };

  const first = verdictNow();
  if (first === "notify") return present();
  if (first === "silent") return;
  let asked = false;
  let retried = false;
  const settle = (fromClient: boolean) => {
    const verdict = verdictNow();
    if (verdict === "hold") {
      const { configLoaded, featureOn, tasksLoaded } = appAtomRegistry.get(
        gateInputsAtom(environmentId),
      );
      if (configLoaded && featureOn && !asked) {
        asked = true;
        client.ask({ threadIds: [thread.id], runIds: runId === null ? [] : [runId] });
      } else if (!retried && client.view().error !== null && !client.view().ready) {
        retried = true;
        client.pull();
      } else if (fromClient && asked && tasksLoaded && client.view().ready) {
        misses += 1;
        if (misses === 2) {
          console.error(
            `Scheduled notification still waiting: run ${runId} is unknown after an answer that covered it.`,
          );
        }
      }
      return;
    }
    stop();
    if (verdict === "notify") present();
  };
  const stopClient = client.subscribe(() => settle(true));
  const stopInputs = appAtomRegistry.subscribe(gateInputsAtom(environmentId), () => settle(false));
  const stop = () => {
    stopClient();
    stopInputs();
    if (holds.get(key) === stop) holds.delete(key);
  };
  holds.set(key, stop);
  settle(false);
}
