import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  clampManagedRuntimeMode,
  type EnvironmentId,
  type RuntimeMode,
  type ScheduledTask,
} from "@t3tools/contracts";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { taskToDraft } from "../components/settings/scheduledTasksSettings.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useEnvironment } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { createFormBridge, useBridged, type ScheduledTaskEditorSeam } from "./editorSeam";
import { draftSaveKey } from "./taskEditor.logic";
import { ChoiceDialog } from "./useLeaveGuard";

export const AGENT_CHANGED_NOTICE =
  "An agent changed this task. Saving will replace their changes.";

function reportFailure(title: string, error: unknown) {
  console.error(title, error);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : String(error),
    }),
  );
}

/**
 * The task page's editor: the stock form mounted from a saved baseline, with explicit Save and
 * Cancel, an agent-change notice, and an on/off switch that saves at once (design 5.4, R0).
 */
export function useTaskEditor(input: {
  readonly environmentId: EnvironmentId;
  readonly liveTask: ScheduledTask | null;
}): {
  seam: Pick<ScheduledTaskEditorSeam, "formBridge" | "onSaved">;
  formKey: number;
  formTask: ScheduledTask | null;
  dirty: boolean;
  agentChanged: boolean;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  save: () => Promise<"saved" | "not-saved">;
  discard: () => void;
  replaceDialog: ReactNode;
} {
  const { environmentId, liveTask } = input;
  const [bridge] = useState(createFormBridge);
  const form = useBridged(bridge);
  const managedPolicy = useEnvironment(environmentId)?.serverConfig?.managedPolicy;
  const keyOptions = {
    clampRuntimeMode: (mode: RuntimeMode) => clampManagedRuntimeMode(managedPolicy, mode) ?? mode,
  };
  // The baseline: the task the form was last mounted from.
  const [formTask, setFormTask] = useState(liveTask);
  const [formKey, setFormKey] = useState(0);
  const [agentChanged, setAgentChanged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState<((replace: boolean) => void) | null>(null);
  const savedRef = useRef(false);
  const previousLive = useRef<{ id: string; key: string; enabled: boolean } | null>(null);
  const flipsInFlight = useRef(0);
  // The server's enabled as last heard, from a push or a switch call's reply.
  const serverEnabled = useRef<boolean | null>(null);
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
  });

  const remountFrom = (task: ScheduledTask) => {
    setFormTask(task);
    setFormKey((key) => key + 1);
    setAgentChanged(false);
  };
  // The first loaded task, or another task on the same page: the form starts from it.
  if (liveTask !== null && formTask?.id !== liveTask.id) remountFrom(liveTask);

  const liveKey = liveTask === null ? null : draftSaveKey(taskToDraft(liveTask), keyOptions);
  const baselineKey = formTask === null ? null : draftSaveKey(taskToDraft(formTask), keyOptions);
  const dirty =
    form !== null &&
    formTask !== null &&
    draftSaveKey(form.draft, { ...keyOptions, includeWriteOnly: true }) !==
      draftSaveKey(taskToDraft(formTask), { ...keyOptions, includeWriteOnly: true });

  const copyEnabled = (enabled: boolean) => {
    if (bridge.read()?.draft.enabled !== enabled) {
      bridge.setDraftSilently((draft) => ({ ...draft, enabled }));
    }
    setFormTask((task) =>
      task === null || task.enabled === enabled ? task : { ...task, enabled },
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the server's pushes of this task to the open form: a remount while clean, the agent notice while dirty, an agent's pause copied into the switch
  useEffect(() => {
    // A save in flight settles first; its echo is then judged against the new baseline.
    if (liveTask === null || liveKey === null || baselineKey === null || saving) return;
    const previous = previousLive.current;
    previousLive.current = { id: liveTask.id, key: liveKey, enabled: liveTask.enabled };
    if (previous === null || previous.id !== liveTask.id || previous.enabled !== liveTask.enabled) {
      serverEnabled.current = liveTask.enabled;
    }
    if (previous === null || previous.id !== liveTask.id) return;
    // Equal to the baseline: this page's own save, or no change. Equal to the last push: run
    // bookkeeping, which no field of the key reads.
    if (liveKey !== baselineKey && liveKey !== previous.key) {
      // oxlint-disable-next-line react/set-state-in-effect -- a server push judged against the last push, which only this effect tracks
      if (!dirty) return remountFrom(liveTask);
      setAgentChanged(true);
    }
    // While the switch's own call is in flight, its result settles the baseline (Fable F4).
    if (liveTask.enabled !== previous.enabled && flipsInFlight.current === 0) {
      copyEnabled(liveTask.enabled);
    }
  });

  const flip = async (enabled: boolean) => {
    if (formTask === null) return;
    flipsInFlight.current += 1;
    setFormTask((task) => (task === null ? task : { ...task, enabled }));
    const result = await toggle({ environmentId, input: { id: formTask.id, enabled } });
    flipsInFlight.current -= 1;
    if (result._tag === "Success") {
      const saved = result.value.task.enabled;
      serverEnabled.current = saved;
      setFormTask((task) => (task === null ? task : { ...task, enabled: saved }));
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    // Back to what the server last said, which another flip in flight may already have changed.
    const restored = serverEnabled.current ?? !enabled;
    bridge.setDraftSilently((draft) => ({ ...draft, enabled: restored }));
    setFormTask((task) => (task === null ? task : { ...task, enabled: restored }));
    reportFailure("Could not update scheduled task", squashAtomCommandFailure(result));
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the form's on/off switch saves on its own: subscribes to the user's flips of the bridged draft
  useEffect(() => bridge.onEnabledFlip((enabled) => void flip(enabled)));

  const save = async (): Promise<"saved" | "not-saved"> => {
    if (bridge.read() === null) return "not-saved";
    if (agentChanged) {
      const replace = await new Promise<boolean>((resolve) => setConfirmReplace(() => resolve));
      setConfirmReplace(null);
      if (!replace) return "not-saved";
    }
    savedRef.current = false;
    await bridge.submit();
    return savedRef.current ? "saved" : "not-saved";
  };

  return {
    seam: {
      formBridge: bridge,
      // The server's task becomes the baseline, so its normalization never reads as unsaved (R4).
      onSaved: (task) => {
        savedRef.current = true;
        remountFrom(task);
      },
    },
    formKey,
    formTask,
    dirty,
    agentChanged,
    saving,
    setSaving,
    save,
    discard: () => {
      if (liveTask !== null) remountFrom(liveTask);
    },
    replaceDialog: (
      <ChoiceDialog
        title={AGENT_CHANGED_NOTICE}
        open={confirmReplace !== null}
        onDismiss={() => confirmReplace?.(false)}
        choices={[
          { label: "Keep editing", onChoose: () => confirmReplace?.(false) },
          { label: "Replace", primary: true, onChoose: () => confirmReplace?.(true) },
        ]}
      />
    ),
  };
}
