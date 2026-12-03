import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import {
  acquireOperation,
  loadStore,
  recordFailure,
  releaseOperation,
  restoreState,
  snapshotState,
  reserveOperation,
} from "./state-backup.mjs";

// CTO-operated: ELECTRON_RUN_AS_NODE=1 <fork.exe> <bundled-helper> backup <root> pre-upgrade
// Restore is one action: validate, preserve current roots, restore both, launch the matching artifact.
const [command, target, argument] = process.argv.slice(2);
let config;
let token;
let launch;
try {
  if (command === "--help") {
    console.log(
      "T3 Panels stopped-state backup helper\nbackup <absolute-store-root> [pre-upgrade|manual]\nrestore <absolute-store-root> <snapshot-id>\nRestore verifies hashes, preserves current roots, restores both profiles and launches the matching fork artifact.",
    );
  } else {
    if (!["backup", "restore"].includes(command))
      throw new Error(
        "Expected backup <root> [pre-upgrade|manual] or restore <root> <snapshot-id>",
      );
    config = loadStore(NodePath.resolve(target));
    token = acquireOperation(config, 150_000).token;
    if (command === "backup")
      console.log(JSON.stringify(snapshotState(config, argument || "manual")));
    else {
      const result = restoreState(config, argument);
      reserveOperation(config, token, { kind: "restore-launch", artifact: result.artifact });
      launch = result.executable;
      console.log(JSON.stringify(result));
    }
  }
} catch (error) {
  console.error(error);
  if (config) recordFailure(config, error);
  process.exitCode = 1;
} finally {
  if (config && token) releaseOperation(config, token);
}
if (launch) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.T3_PANELS_RESTORE_HANDOFF = token;
  const child = NodeChildProcess.spawn(launch, [], {
    env,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", (error) => {
    recordFailure(config, error);
    console.error(error);
    process.exitCode = 1;
  });
  child.unref();
}
