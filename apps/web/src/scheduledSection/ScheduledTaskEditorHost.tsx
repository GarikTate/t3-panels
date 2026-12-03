import {
  scheduledTaskThreadMode,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { useState } from "react";

import { ScheduledTaskEditorForm } from "../components/settings/ScheduledTasksSettings";
import { SettingsScopeProvider } from "../components/settings/SettingsScopeContext";
import { Dialog, DialogPopup } from "../components/ui/dialog";
import { forkEditorSeam } from "./scheduledModes";

/** The Settings task editor with the fork's modes and workspace rules, opened outside Settings. */
export function ScheduledTaskEditorHost(props: {
  environmentId: EnvironmentId;
  task: ScheduledTask | null;
  onClose: () => void;
}) {
  const [saving, setSaving] = useState(false);
  return (
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !saving) props.onClose();
        }}
      >
        <DialogPopup className="max-w-xl">
          <ScheduledTaskEditorForm
            initialEnvironmentId={props.environmentId}
            task={props.task}
            saving={saving}
            onSavingChange={setSaving}
            onClose={props.onClose}
            seam={forkEditorSeam({
              current: props.task ? scheduledTaskThreadMode(props.task) : null,
              presentation: "dialog",
            })}
          />
        </DialogPopup>
      </Dialog>
    </SettingsScopeProvider>
  );
}
