import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { scheduledFeatureOn } from "@t3tools/contracts";
import { useStore } from "zustand";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { Switch } from "../components/ui/switch";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { usePrimaryEnvironmentId } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { usePopOutWindowsEnabled } from "../popOut/popOutSettings";
import { sessionPanelsAvailable } from "./openSession";
import { sessionPanelStore } from "./store";

/** Only a primary server that advertises the capability has a switch to flip. */
function ScheduledSectionRow() {
  const environmentId = usePrimaryEnvironmentId();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, "Scheduled section");
  const setting = useSearchableSetting();
  if (environmentId === null || config?.environment.capabilities.scheduledRunOwnership !== true) {
    return null;
  }
  return (
    <SettingsRow
      {...setting("scheduled-section")}
      description={<T>Runs live under their task in the sidebar. Off: stock T3 behaviour.</T>}
      control={
        <Switch
          aria-label="Scheduled section"
          checked={scheduledFeatureOn(config)}
          onCheckedChange={(checked) =>
            void update({ environmentId, input: { patch: { t3PanelsScheduled: checked } } })
          }
        />
      }
    />
  );
}

export function SessionPanelSettings() {
  const state = useStore(sessionPanelStore);
  const [popOutWindowsEnabled, setPopOutWindowsEnabled] = usePopOutWindowsEnabled();
  const panelsAvailable = sessionPanelsAvailable();
  const gt = useGT();
  const setting = useSearchableSetting();
  return (
    <SettingsSection id="session-panels" title={gt("Session panels")}>
      <ScheduledSectionRow />
      {panelsAvailable ? (
        <>
          <SettingsRow
            {...setting("session-panels-enabled")}
            description={
              <T>Keep conversations side by side on this desktop. Saved only on this device.</T>
            }
            control={
              <Switch
                aria-label="Session panels"
                checked={state.enabled}
                onCheckedChange={state.setEnabled}
              />
            }
          />
          <SettingsRow
            {...setting("session-links")}
            description={
              <T>
                Where a plain click on a chat opens. Shift-click does the opposite, and Alt-click
                opens a tab in the focused panel.
              </T>
            }
            control={
              <Select
                value={state.linkMode}
                onValueChange={(value) => {
                  if (value === "newpanel" || value === "useactive") state.setLinkMode(value);
                }}
              >
                <SelectTrigger aria-label="Session links" className="w-44">
                  <SelectValue>
                    {state.linkMode === "newpanel" ? "New panel" : "Focused panel"}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="newpanel">New panel</SelectItem>
                  <SelectItem value="useactive">Focused panel</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            {...setting("new-panel-side")}
            description={
              <T>
                The edge where a new panel appears. At 18 panels, the least recently used panel is
                reused.
              </T>
            }
            control={
              <Select
                value={state.newPanelSide}
                onValueChange={(value) => {
                  if (value === "right" || value === "left") state.setNewPanelSide(value);
                }}
              >
                <SelectTrigger aria-label="New panels open on" className="w-44">
                  <SelectValue>{state.newPanelSide === "right" ? "Right" : "Left"}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="right">Right</SelectItem>
                  <SelectItem value="left">Left</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            {...setting("markdown-open")}
            description={
              <T>
                Where a Markdown file linked in a chat opens: its own window you can move to another
                monitor, or a new panel (needs session panels on). Other files open in the side
                viewer.
              </T>
            }
            control={
              <Select
                value={state.markdownOpen}
                onValueChange={(value) => {
                  if (value === "window" || value === "panel") state.setMarkdownOpen(value);
                }}
              >
                <SelectTrigger aria-label="Open Markdown files in" className="w-44">
                  <SelectValue>
                    {state.markdownOpen === "window" ? "New window" : "New panel"}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="window">New window</SelectItem>
                  <SelectItem value="panel">New panel</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
          {window.t3PopOut ? (
            <SettingsRow
              {...setting("pop-out-windows")}
              description={
                <T>
                  Open a chat in its own window from its right-click menu, and Markdown files in
                  their own window. Turn this off if a T3 Code update breaks it.
                </T>
              }
              control={
                <Switch
                  aria-label="Pop-out windows"
                  checked={popOutWindowsEnabled}
                  onCheckedChange={setPopOutWindowsEnabled}
                />
              }
            />
          ) : null}
        </>
      ) : null}
    </SettingsSection>
  );
}
