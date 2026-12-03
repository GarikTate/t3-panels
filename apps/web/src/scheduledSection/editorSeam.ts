import type { ScheduledTask, ScheduledTaskThreadMode } from "@t3tools/contracts";
import {
  createElement,
  useLayoutEffect,
  useSyncExternalStore,
  type ComponentProps,
  type Dispatch,
  type SetStateAction,
} from "react";

import type { DraftState } from "../components/settings/scheduledTasksSettings.logic";
import {
  DialogFooter as UiDialogFooter,
  DialogHeader as UiDialogHeader,
} from "../components/ui/dialog";
import { requestConfirmDialog } from "../confirmDialog";

export type ScheduledTaskThreadModeChoice = {
  readonly mode: ScheduledTaskThreadMode;
  readonly label: string;
};

export type ScheduledTaskFormBridge = {
  readonly draft: DraftState;
  readonly setDraft: Dispatch<SetStateAction<DraftState>>;
  readonly submit: () => Promise<void>;
  readonly saving: boolean;
};

/** What the fork passes the stock task editor form. Without it the form is stock. */
export type ScheduledTaskEditorSeam = {
  readonly presentation: "dialog" | "inline";
  readonly formBridge?: FormBridge;
  readonly onSaved?: (task: ScheduledTask) => void;
  readonly threadModes: ReadonlyArray<ScheduledTaskThreadModeChoice>;
  readonly newTaskDefaults?: Partial<DraftState>;
  readonly unbindDraft?: (draft: DraftState) => DraftState;
  readonly changeProject?: (draft: DraftState, projectId: string) => DraftState;
};

export function threadModeChoices(
  labels: Record<ScheduledTaskThreadMode, string>,
): ReadonlyArray<ScheduledTaskThreadModeChoice> {
  return (Object.keys(labels) as ScheduledTaskThreadMode[]).map((mode) => ({
    mode,
    label: labels[mode],
  }));
}

/** Deleting archives the task's runs and is final, so every Delete asks first. */
export async function confirmDelete(): Promise<boolean> {
  return (
    (await requestConfirmDialog("Delete this task?\nIts runs are archived.", {
      variant: "destructive",
    })) ?? window.confirm("Delete this task? Its runs are archived.")
  );
}

type SeamChrome = { readonly seam: ScheduledTaskEditorSeam | undefined };

// An inline form leaves its title and buttons to the page; the stock Cancel is a DialogClose.
export function DialogHeader({
  seam,
  ...props
}: ComponentProps<typeof UiDialogHeader> & SeamChrome) {
  return seam?.presentation === "inline" ? null : createElement(UiDialogHeader, props);
}

export function DialogFooter({
  seam,
  ...props
}: ComponentProps<typeof UiDialogFooter> & SeamChrome) {
  return seam?.presentation === "inline" ? null : createElement(UiDialogFooter, props);
}

export type FormBridge = ReturnType<typeof createFormBridge>;

/**
 * Hands the stock form's private draft to the fork page that owns Save, Cancel and the leave
 * guard. One bridge per page mount. `onEnabledFlip` reports only the user's own flips: a
 * (re)mounted form sets a new baseline, and values the page applies go through
 * `setDraftSilently`.
 */
export function createFormBridge() {
  let snapshot: ScheduledTaskFormBridge | null = null;
  let latest: Pick<ScheduledTaskFormBridge, "setDraft" | "submit"> | null = null;
  let baselineEnabled: boolean | null = null;
  let silentEnabled: boolean | null = null;
  const listeners = new Set<() => void>();
  const flipListeners = new Set<(enabled: boolean) => void>();
  // Stable across renders; they call the form's latest functions.
  const setDraft: ScheduledTaskFormBridge["setDraft"] = (action) => latest?.setDraft(action);
  const submit = () => {
    if (latest === null) throw new Error("No form mounted");
    return latest.submit();
  };

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const publish = (form: ScheduledTaskFormBridge) => {
    latest = { setDraft: form.setDraft, submit: form.submit };
    if (snapshot !== null && snapshot.draft === form.draft && snapshot.saving === form.saving) {
      return;
    }
    if (silentEnabled !== null) {
      baselineEnabled = silentEnabled;
      silentEnabled = null;
    }
    const flipped = baselineEnabled !== null && form.draft.enabled !== baselineEnabled;
    baselineEnabled = form.draft.enabled;
    snapshot = { draft: form.draft, setDraft, submit, saving: form.saving };
    emit();
    if (flipped) for (const listener of flipListeners) listener(form.draft.enabled);
  };

  const clear = () => {
    snapshot = null;
    latest = null;
    baselineEnabled = null;
    silentEnabled = null;
    emit();
  };

  return {
    publish,
    clear,
    /** The mounted form's own submit; with none mounted there is nothing to save, so it throws. */
    submit,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read: (): ScheduledTaskFormBridge | null => snapshot,
    onEnabledFlip(listener: (enabled: boolean) => void): () => void {
      flipListeners.add(listener);
      return () => flipListeners.delete(listener);
    },
    /** Applies a value the page copied in itself (an agent's change), which is not a user flip. */
    setDraftSilently(action: SetStateAction<DraftState>): void {
      setDraft((current) => {
        const next = typeof action === "function" ? action(current) : action;
        silentEnabled = next.enabled;
        return next;
      });
    },
  };
}

/** The page's view of the bridged form; null while no form is mounted. */
export function useBridged(bridge: FormBridge): ScheduledTaskFormBridge | null {
  return useSyncExternalStore(bridge.subscribe, bridge.read);
}

/** Rendered inside the stock form; does nothing without a bridge. */
export function PublishForm({
  bridge,
  form,
}: {
  readonly bridge: FormBridge | undefined;
  readonly form: ScheduledTaskFormBridge;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the stock form's private draft to the fork page that owns Save, Cancel and the leave guard
  useLayoutEffect(() => bridge?.publish(form));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an unmounted form has no draft; the next mount sets a new enabled baseline
  useLayoutEffect(() => bridge?.clear, [bridge]);
  return null;
}
