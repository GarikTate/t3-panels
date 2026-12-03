// Electron boot boundary. Runs before main/Clerk can open either fork profile.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  initializeStore,
  acquireOperation,
  releaseOperation,
  processIdentity,
  recordFailure,
  registerArtifact,
} from "./state-backup.mjs";

export function initializeBackups(electron) {
  const { app, dialog } = electron;
  // The shipped fork is Windows-only; dev and official profiles are never candidates.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This Node-only boot gate precedes the Effect runtime.
  if (NodeOS.platform() !== "win32" || !app.isPackaged) return;
  const config = {
    home: NodePath.resolve(
      process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3-panels"),
    ),
    profile: NodePath.join(process.env.APPDATA?.trim() || app.getPath("appData"), "t3-panels"),
    root: NodePath.join(
      process.env.LOCALAPPDATA || NodePath.join(NodeOS.homedir(), "AppData", "Local"),
      "t3-panels-backups",
    ),
    executable: process.execPath,
    artifactFiles: [
      NodePath.join(process.resourcesPath, "app.asar"),
      NodePath.join(process.resourcesPath, "server.asar"),
    ],
  };
  const report = (error) => {
    console.error("[state-backup]", error);
    try {
      recordFailure(config, error);
    } catch (logError) {
      console.error("[state-backup] cannot persist failure", logError);
    }
  };
  let gate;
  try {
    initializeStore(config);
    // Bounded stale-owner recovery prevents crashes stranding all later launches.
    const restoreToken = process.env.T3_PANELS_RESTORE_HANDOFF;
    delete process.env.T3_PANELS_RESTORE_HANDOFF;
    gate = acquireOperation(config, 150_000, { restoreToken });
    const identity = processIdentity(process.pid);
    const lease = NodePath.join(config.root, "leases", `${process.pid}.json`);
    NodeFS.writeFileSync(lease, JSON.stringify(identity));
    // Keep the OS transaction until Clerk confirms the actual Electron profile owner.
    // A second version delivering a native link cannot publish its artifact pointer.
    process.once("t3-panels:primary-instance", (primary) => {
      try {
        if (primary) registerArtifact(config, gate.token);
        else NodeFS.unlinkSync(lease);
        releaseOperation(config, gate.token, !primary);
        gate = undefined;
      } catch (error) {
        report(error);
        dialog.showErrorBox("T3 Panels could not claim its state", error.message);
        app.exit(1);
      }
    });
    process.once("exit", () => {
      try {
        NodeFS.unlinkSync(lease);
      } catch (error) {
        if (error.code !== "ENOENT") report(error);
      }
    });
    const failure = NodePath.join(config.root, "last-error.json");
    if (NodeFS.existsSync(failure)) {
      const previous = JSON.parse(NodeFS.readFileSync(failure, "utf8"));
      console.error("[state-backup] previous backup failure", previous);
      app.once("ready", () =>
        dialog.showErrorBox(
          "T3 Panels backup needs attention",
          `${previous.message}\nBackup folder: ${config.root}`,
        ),
      );
      NodeFS.unlinkSync(failure);
    }
  } catch (error) {
    report(error);
    dialog.showErrorBox(
      "T3 Panels could not safely open its state",
      `The backup gate could not be acquired. The profiles have not been opened.\n${error.message}\nBackup folder: ${config.root}`,
    );
    app.exit(1);
    if (gate) releaseOperation(config, gate.token, true);
    throw error;
  }
}
