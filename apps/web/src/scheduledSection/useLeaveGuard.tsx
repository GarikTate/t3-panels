import { useBlocker } from "@tanstack/react-router";
import { useRef, useState, type ReactNode } from "react";

import { useCloseAppModal } from "../components/sidebar/mainAppLocation";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";

/** A small question with a row of answers; dismissing it (Esc, its close button) is `onDismiss`. */
export function ChoiceDialog(props: {
  readonly title: string;
  readonly open: boolean;
  readonly busy?: boolean;
  readonly onDismiss: () => void;
  readonly choices: ReadonlyArray<{
    readonly label: string;
    readonly primary?: boolean;
    readonly disabled?: boolean;
    readonly onChoose: () => void;
  }>;
}) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && props.busy !== true) props.onDismiss();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
        </DialogHeader>
        <DialogFooter>
          {props.choices.map((choice) => (
            <Button
              key={choice.label}
              variant={choice.primary === true ? "default" : "outline"}
              disabled={props.busy === true || choice.disabled === true}
              onClick={choice.onChoose}
            >
              {choice.label}
            </Button>
          ))}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type Leaving = { readonly leave: () => unknown; readonly stay: () => void };

/**
 * One `Unsaved changes` question for every way off the task page: the modal's own dismissal
 * (`beforeClose`), router exits (the blocker), and actions that change the panel layout before
 * any navigation (`confirmLeave`). Closing or reloading the app window is not guarded (T2).
 */
export function useLeaveGuard(input: {
  readonly dirty: boolean;
  /** False while the page cannot save (offline, saving, no permission), as its own Save. */
  readonly canSave: boolean;
  readonly save: () => Promise<"saved" | "not-saved">;
  readonly discard: () => void;
}): {
  beforeClose: () => boolean;
  confirmLeave: (go: () => unknown) => void;
  dialog: ReactNode;
} {
  const { dirty, canSave, save, discard } = input;
  const closeAppModal = useCloseAppModal();
  // Set while the page's own exit runs, so the blocker lets it through.
  const leavingRef = useRef(false);
  const [asking, setAsking] = useState<Leaving | null>(null);
  const [saving, setSaving] = useState(false);
  const blocker = useBlocker({
    shouldBlockFn: () => dirty && !leavingRef.current,
    withResolver: true,
    // Electron cancels a quit silently when unload is blocked (T2).
    enableBeforeUnload: false,
  });
  const pending: Leaving | null =
    asking ??
    (blocker.status === "blocked" ? { leave: blocker.proceed, stay: blocker.reset } : null);

  const leave = async (go: () => unknown) => {
    leavingRef.current = true;
    try {
      await go();
    } finally {
      leavingRef.current = false;
    }
  };
  const answer = async (choice: "save" | "discard" | "stay") => {
    if (pending === null) return;
    if (choice === "save") {
      setSaving(true);
      const result = await save().finally(() => setSaving(false));
      setAsking(null);
      // A refused save (validation, a server error) keeps the page; its toast says why.
      if (result !== "saved") return pending.stay();
    } else {
      setAsking(null);
      if (choice === "stay") return pending.stay();
      discard();
    }
    await leave(pending.leave);
  };

  return {
    beforeClose: () => {
      if (!dirty) return true;
      setAsking({ leave: closeAppModal, stay: () => {} });
      return false;
    },
    confirmLeave: (go) => {
      if (dirty) setAsking({ leave: go, stay: () => {} });
      else void leave(go);
    },
    dialog: (
      <ChoiceDialog
        title="Unsaved changes"
        open={pending !== null}
        busy={saving}
        onDismiss={() => void answer("stay")}
        choices={[
          { label: "Keep editing", onChoose: () => void answer("stay") },
          { label: "Discard", onChoose: () => void answer("discard") },
          {
            label: "Save",
            primary: true,
            disabled: !canSave,
            onChoose: () => void answer("save"),
          },
        ]}
      />
    ),
  };
}
