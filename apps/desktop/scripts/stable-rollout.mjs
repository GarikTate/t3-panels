// CTO-only, stopped deployment controller. Runtime configuration remains unchanged.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as Backup from "./state-backup.mjs";

const KIND = "t3-panels-deployment-v1";
const hash = (file) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");
const inside = (parent, child) => {
  const relative = NodePath.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${NodePath.sep}`) &&
      relative !== ".." &&
      !NodePath.isAbsolute(relative))
  );
};
const overlap = (a, b) => inside(a, b) || inside(b, a);

function safe(file) {
  if (typeof file !== "string" || !NodePath.isAbsolute(file) || NodePath.resolve(file) !== file)
    throw new Error("Deployment requires canonical absolute paths");
  for (let current = file; ; current = NodePath.dirname(current)) {
    const stat = NodeFS.lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`Deployment rejects redirected links: ${current}`);
    if (NodePath.dirname(current) === current) return;
  }
}

function write(file, bytes, temporaryDirectory = NodePath.dirname(file)) {
  safe(file);
  safe(temporaryDirectory);
  const temporary = NodePath.join(
    temporaryDirectory,
    `${NodePath.basename(file)}.${NodeCrypto.randomUUID()}.tmp`,
  );
  const fd = NodeFS.openSync(temporary, "wx");
  try {
    NodeFS.writeFileSync(fd, bytes);
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.renameSync(temporary, file);
}
const writeJson = (file, value, temporaryDirectory) =>
  write(file, JSON.stringify(value, null, 2), temporaryDirectory);
const readJson = (file) => {
  safe(file);
  return JSON.parse(NodeFS.readFileSync(file, "utf8"));
};

export function inventoryPayload(directory) {
  safe(directory);
  if (!NodeFS.statSync(directory).isDirectory()) throw new Error("Payload must be a directory");
  const files = [];
  function walk(relative) {
    const parent = NodePath.join(directory, relative);
    safe(parent);
    for (const name of NodeFS.readdirSync(parent)) {
      const local = NodePath.join(relative, name);
      const file = NodePath.join(directory, local);
      safe(file);
      const stat = NodeFS.lstatSync(file);
      if (stat.isDirectory()) {
        files.push({ path: local, type: "directory" });
        walk(local);
      } else if (stat.isFile())
        files.push({ path: local, type: "file", size: stat.size, sha256: hash(file) });
      else throw new Error(`Unsupported payload entry: ${local}`);
    }
  }
  walk("");
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function verify(directory, expected) {
  if (!Array.isArray(expected) || expected.length === 0)
    throw new Error("Missing complete payload inventory");
  const names = new Set();
  for (const item of expected) {
    if (
      !item ||
      typeof item.path !== "string" ||
      !item.path ||
      NodePath.isAbsolute(item.path) ||
      NodePath.normalize(item.path) !== item.path ||
      item.path.split(/[\\/]/).some((part) => !part || part === "." || part === "..") ||
      names.has(item.path.toLowerCase()) ||
      !["file", "directory"].includes(item.type) ||
      (item.type === "file" &&
        (!Number.isSafeInteger(item.size) || item.size < 0 || !/^[a-f0-9]{64}$/.test(item.sha256)))
    )
      throw new Error("Invalid or traversing payload inventory");
    names.add(item.path.toLowerCase());
  }
  if (JSON.stringify(inventoryPayload(directory)) !== JSON.stringify(expected))
    throw new Error(`Complete payload inventory mismatch: ${directory}`);
}

function assertPrivate(directory, inventory) {
  for (const entry of inventory.filter((item) => item.type === "file")) {
    const file = NodePath.join(directory, entry.path);
    safe(file);
    if (NodeFS.statSync(file).nlink !== 1)
      throw new Error(`Archived or staged payload is not private: ${file}`);
  }
}

function privatizeArchive(archive, operation, inventory, options) {
  for (const entry of inventory.filter((item) => item.type === "file")) {
    const file = NodePath.join(archive, entry.path);
    safe(file);
    if (NodeFS.statSync(file).nlink === 1) continue;
    const temporary = NodePath.join(operation, `${NodeCrypto.randomUUID()}.private.tmp`);
    safe(temporary);
    // Copy out of the linked inode, then atomically exchange only our owned directory entry.
    NodeFS.copyFileSync(file, temporary, NodeFS.constants.COPYFILE_EXCL);
    const descriptor = NodeFS.openSync(temporary, "r+");
    try {
      NodeFS.fsyncSync(descriptor);
    } finally {
      NodeFS.closeSync(descriptor);
    }
    if (
      NodeFS.statSync(temporary).nlink !== 1 ||
      NodeFS.statSync(temporary).size !== entry.size ||
      hash(temporary) !== entry.sha256
    )
      throw new Error("Private archive copy failed integrity verification");
    options.checkpoint?.("archive-private-copy", entry.path);
    safe(temporary);
    safe(file);
    NodeFS.renameSync(temporary, file);
    options.checkpoint?.("archive-private", entry.path);
  }
  verify(archive, inventory);
  assertPrivate(archive, inventory);
}

function layout(config, request) {
  const slot = NodePath.dirname(config.executable);
  const roots = [
    config.home,
    config.profile,
    config.root,
    slot,
    request.candidate,
    request.recoveryRoot,
  ];
  for (const root of roots) safe(root);
  for (let i = 0; i < roots.length; i++)
    for (let j = i + 1; j < roots.length; j++)
      if (
        overlap(roots[i], roots[j]) &&
        !(
          i === 4 &&
          j === 5 &&
          inside(request.recoveryRoot, request.candidate) &&
          request.recoveryRoot !== request.candidate
        )
      )
        throw new Error("Deployment roots must not overlap");
  if (
    NodePath.parse(slot).root.toLowerCase() !==
    NodePath.parse(request.recoveryRoot).root.toLowerCase()
  )
    throw new Error("Deployment recovery must share the installed volume for atomic promotion");
  if (
    NodePath.parse(config.root).root.toLowerCase() !==
    NodePath.parse(request.recoveryRoot).root.toLowerCase()
  )
    throw new Error(
      "Deployment recovery must share the backup store volume for atomic metadata writes",
    );
  const canonical = [
    NodePath.join(slot, "resources", "app.asar"),
    NodePath.join(slot, "resources", "server.asar"),
  ];
  if (JSON.stringify(config.artifactFiles) !== JSON.stringify(canonical))
    throw new Error("Expected canonical installed ASAR paths");
  return slot;
}

function artifact(executable) {
  return {
    executable,
    files: [
      executable,
      NodePath.join(NodePath.dirname(executable), "resources", "app.asar"),
      NodePath.join(NodePath.dirname(executable), "resources", "server.asar"),
    ].map((file) => {
      safe(file);
      const stat = NodeFS.statSync(file);
      return { path: file, size: stat.size, modified: stat.mtimeMs, sha256: hash(file) };
    }),
  };
}

function processesAtPaths(paths) {
  for (const file of paths) safe(file);
  const output = NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process | Where-Object { $null -ne $_.ExecutablePath } | Select-Object ProcessId,ExecutablePath) | ConvertTo-Json -Compress",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 30_000 },
  );
  const records = JSON.parse(output || "[]");
  return (Array.isArray(records) ? records : [records]).filter((entry) =>
    paths.some((file) => file.toLowerCase() === entry.ExecutablePath.toLowerCase()),
  );
}

function assertNoProcesses(paths, options) {
  const matches = (options.processesAtPaths || processesAtPaths)(paths);
  if (!Array.isArray(matches))
    throw new Error("Process enumeration did not return a verified result");
  if (matches.length)
    throw new Error("Installed or retired executable process is still running; promotion refused");
}

function preserve(operation, source, name) {
  safe(source);
  if (!NodeFS.existsSync(source)) return { name, exists: false };
  const target = NodePath.join(operation, "originals", name);
  write(target, NodeFS.readFileSync(source));
  return { name, exists: true, sha256: hash(target) };
}

function ownedJournal(config, token) {
  const journal = readJson(NodePath.join(config.root, "restore-intent.json"));
  if (
    journal.kind !== KIND ||
    journal.phase !== "deployment" ||
    !token ||
    journal.token !== token ||
    journal.home !== config.home ||
    journal.profile !== config.profile ||
    journal.root !== config.root
  )
    throw new Error("Deployment recovery requires its exact owned journal and token");
  const slot = layout(config, journal);
  if (
    !/^\d{13}-[a-f0-9-]{36}$/.test(NodePath.basename(journal.operation)) ||
    NodePath.dirname(journal.operation) !== journal.recoveryRoot ||
    journal.slot !== slot ||
    journal.archive !== NodePath.join(journal.operation, "archive") ||
    journal.staged !== NodePath.join(journal.operation, "staged")
  )
    throw new Error("Invalid owned deployment recovery paths");
  safe(journal.operation);
  const authority = readJson(NodePath.join(journal.operation, "deployment.json"));
  if (
    JSON.stringify({ ...journal, originals: authority.originals }) !== JSON.stringify(authority) ||
    JSON.stringify(journal.originals.slice(0, authority.originals.length)) !==
      JSON.stringify(authority.originals)
  )
    throw new Error("Deployment journal differs from preserved recovery authority");
  return journal;
}

function recoverUnderGate(config, token, options = {}) {
  const journal = ownedJournal(config, token);
  const originals = NodePath.join(journal.operation, "originals");
  // Validate every backup and payload before moving anything. A damaged recovery stays closed.
  for (const entry of journal.originals) {
    if (
      !/^(store|cache|\d{13}-[a-f0-9-]{36})\.json$/.test(entry.name) ||
      typeof entry.exists !== "boolean" ||
      (entry.exists && !/^[a-f0-9]{64}$/.test(entry.sha256))
    )
      throw new Error("Invalid original metadata record");
    const file = NodePath.join(originals, entry.name);
    safe(file);
    if (entry.exists && hash(file) !== entry.sha256)
      throw new Error("Original deployment metadata hash mismatch");
  }
  const archived = NodeFS.existsSync(journal.archive);
  const failed = NodePath.join(journal.operation, "failed-installed");
  safe(failed);
  if (archived) verify(journal.archive, journal.oldInventory);
  else verify(journal.slot, journal.oldInventory);
  if (archived) {
    if (NodeFS.existsSync(journal.slot)) {
      verify(journal.slot, journal.inventory);
      safe(journal.slot);
      if (NodeFS.existsSync(failed))
        throw new Error("Deployment recovery destination already exists");
      NodeFS.renameSync(journal.slot, failed);
    }
  }
  if (NodeFS.existsSync(failed)) {
    verify(failed, journal.inventory);
    try {
      assertNoProcesses(
        [config.executable, NodePath.join(failed, NodePath.basename(config.executable))],
        options,
      );
    } catch (error) {
      if (archived && !NodeFS.existsSync(journal.slot)) {
        safe(failed);
        safe(journal.slot);
        NodeFS.renameSync(failed, journal.slot);
      }
      throw error;
    }
  }
  if (archived) {
    safe(journal.archive);
    safe(journal.slot);
    NodeFS.renameSync(journal.archive, journal.slot);
  }
  verify(journal.slot, journal.oldInventory);
  for (const entry of journal.originals) {
    const destination =
      entry.name === "store.json"
        ? NodePath.join(config.root, "store.json")
        : entry.name === "cache.json"
          ? NodePath.join(config.root, "artifact-cache.json")
          : NodePath.join(config.root, "snapshots", entry.name.slice(0, -5), "manifest.json");
    safe(destination);
    if (entry.exists)
      write(destination, NodeFS.readFileSync(NodePath.join(originals, entry.name)), originals);
    else if (NodeFS.existsSync(destination)) NodeFS.unlinkSync(destination);
  }
  for (const entry of journal.originals)
    if (entry.name !== "store.json" && entry.name !== "cache.json")
      Backup.validateSnapshot(config, entry.name.slice(0, -5), true);
  writeJson(NodePath.join(journal.operation, "outcome.json"), {
    outcome: "recovered",
    token,
    executable: config.executable,
  });
  safe(NodePath.join(config.root, "restore-intent.json"));
  NodeFS.unlinkSync(NodePath.join(config.root, "restore-intent.json"));
  return { recovery: journal.operation, executable: config.executable };
}

export function recoverDeployment(config, token) {
  const gate = Backup.acquireOperation(config, 0, { deploymentToken: token });
  try {
    Backup.assertStopped(config);
    return recoverUnderGate(config, token);
  } catch (error) {
    Backup.recordFailure(config, error);
    throw error;
  } finally {
    Backup.releaseOperation(config, gate.token);
  }
}

function preflightRestore(config, request, id, now) {
  if (!id) return;
  const snapshot = Backup.validateSnapshot(config, id, true);
  if (snapshot.reason !== "pre-upgrade" && snapshot.created < now - 7 * 86_400_000)
    throw new Error("Rollback snapshot has expired and would be pruned before restore");
  for (const [index, file] of [config.executable, ...config.artifactFiles].entries()) {
    const candidate = request.inventory.find(
      (entry) => entry.path === NodePath.relative(NodePath.dirname(config.executable), file),
    );
    const original = snapshot.artifact.files[index];
    if (candidate?.size !== original.size || candidate?.sha256 !== original.sha256)
      throw new Error("Rollback candidate requires the matching snapshot artifact bytes");
  }
}

export function promoteRelease(config, request, options = {}) {
  const slot = layout(config, request);
  const registered = Backup.loadStore(config.root);
  if (registered.home !== config.home || registered.profile !== config.profile)
    throw new Error("Deployment backup store belongs to different state roots");
  verify(request.candidate, request.inventory);
  for (const file of [config.executable, ...config.artifactFiles])
    if (
      !request.inventory.some(
        (entry) => entry.path === NodePath.relative(slot, file) && entry.type === "file",
      )
    )
      throw new Error("Candidate inventory omits a canonical executable or ASAR record");
  preflightRestore(config, request, options.restoreSnapshot, Date.now());
  // Stage complete candidate bytes before obtaining the stopped-state gate.
  safe(request.recoveryRoot);
  NodeFS.mkdirSync(request.recoveryRoot, { recursive: true });
  const operation = NodePath.join(request.recoveryRoot, `${Date.now()}-${NodeCrypto.randomUUID()}`);
  safe(operation);
  if (overlap(operation, request.candidate))
    throw new Error("Deployment operation overlaps its candidate");
  NodeFS.mkdirSync(operation);
  const staged = NodePath.join(operation, "staged");
  safe(staged);
  safe(request.candidate);
  NodeFS.cpSync(request.candidate, staged, {
    recursive: true,
    dereference: false,
    errorOnExist: true,
    force: false,
  });
  verify(staged, request.inventory);
  assertPrivate(staged, request.inventory);
  verify(request.candidate, request.inventory);
  // Copy state while the app still runs; after the close only changed bytes are written.
  let seed;
  try {
    seed = Backup.prepareSnapshot(config);
  } catch (error) {
    // The app is still open and nothing has changed: log it, but raise no in-app alert.
    Backup.recordFailure(config, error, { alert: false });
    throw error;
  }
  options.checkpoint?.("staged");
  const gate = Backup.acquireOperation(config);
  const token = NodeCrypto.randomUUID();
  let barrier = false;
  let handedOff = false;
  try {
    Backup.assertStopped(config);
    assertNoProcesses([config.executable], options);
    const oldInventory = inventoryPayload(slot);
    const oldArtifact = artifact(config.executable);
    const archive = NodePath.join(operation, "archive");
    const originals = NodePath.join(operation, "originals");
    safe(originals);
    NodeFS.mkdirSync(originals);
    const records = [
      preserve(operation, NodePath.join(config.root, "store.json"), "store.json"),
      preserve(operation, NodePath.join(config.root, "artifact-cache.json"), "cache.json"),
    ];
    const journal = {
      kind: KIND,
      phase: "deployment",
      home: config.home,
      profile: config.profile,
      root: config.root,
      token,
      slot,
      candidate: request.candidate,
      recoveryRoot: request.recoveryRoot,
      operation,
      staged,
      archive,
      inventory: request.inventory,
      oldInventory,
      originals: records,
    };
    writeJson(NodePath.join(operation, "deployment.json"), journal);
    writeJson(NodePath.join(config.root, "restore-intent.json"), journal);
    barrier = true;
    // The canonical cache can survive same-size/mtime replacement; hash the pre-upgrade bytes afresh.
    const cache = NodePath.join(config.root, "artifact-cache.json");
    safe(cache);
    if (NodeFS.existsSync(cache)) NodeFS.unlinkSync(cache);
    const snapshotTime = Date.now();
    preflightRestore(config, request, options.restoreSnapshot, snapshotTime);
    const snapshot = Backup.snapshotState(config, "pre-upgrade", snapshotTime, seed);
    const rebound = [];
    for (const id of NodeFS.readdirSync(NodePath.join(config.root, "snapshots"))) {
      if (!/^\d{13}-[a-f0-9-]{36}$/.test(id)) continue;
      const manifest = Backup.readSnapshotManifest(config, id);
      const touches = manifest.artifact.files.some((file) =>
        oldArtifact.files.some((record) => record.path.toLowerCase() === file.path.toLowerCase()),
      );
      if (!touches) continue;
      // Hash slot-bound snapshots before any change: recovery re-validates rebound ones, so a
      // corrupt one found after the swap would leave the deployment closed. The fresh one was just hashed.
      if (id !== snapshot.id) Backup.validateSnapshot(config, id, false);
      if (
        manifest.artifact.executable !== oldArtifact.executable ||
        manifest.artifact.files.some(
          (file, i) =>
            file.path !== oldArtifact.files[i].path ||
            file.sha256 !== oldArtifact.files[i].sha256 ||
            file.size !== oldArtifact.files[i].size,
        )
      )
        throw new Error(`Slot-bound snapshot artifact mismatch: ${id}`);
      records.push(
        preserve(
          operation,
          NodePath.join(config.root, "snapshots", id, "manifest.json"),
          `${id}.json`,
        ),
      );
      rebound.push(manifest);
    }
    // All originals are durable before the first snapshot manifest or installed payload changes.
    writeJson(NodePath.join(config.root, "restore-intent.json"), journal);
    options.checkpoint?.("before-retire");
    verify(slot, oldInventory);
    verify(staged, request.inventory);
    Backup.assertStopped(config);
    safe(slot);
    safe(archive);
    NodeFS.renameSync(slot, archive);
    options.checkpoint?.("retired");
    assertNoProcesses(
      [config.executable, NodePath.join(archive, NodePath.basename(config.executable))],
      options,
    );
    privatizeArchive(archive, operation, oldInventory, options);
    const archivedArtifact = artifact(NodePath.join(archive, NodePath.basename(config.executable)));
    for (const manifest of rebound) {
      writeJson(
        NodePath.join(config.root, "snapshots", manifest.id, "manifest.json"),
        { ...manifest, artifact: archivedArtifact },
        operation,
      );
      options.checkpoint?.("rebound", manifest.id);
    }
    options.checkpoint?.("before-promote");
    safe(staged);
    safe(slot);
    NodeFS.renameSync(staged, slot);
    options.checkpoint?.("promoted");
    verify(slot, request.inventory);
    // The fresh snapshot hashed every byte as it was written and verified; recheck its artifact only.
    for (const manifest of rebound)
      if (manifest.id === snapshot.id) Backup.readSnapshotManifest(config, manifest.id, true);
      else Backup.validateSnapshot(config, manifest.id, true);
    safe(cache);
    if (NodeFS.existsSync(cache)) NodeFS.unlinkSync(cache);
    Backup.registerArtifact(config, gate.token);
    if (options.restoreSnapshot) {
      const restored = Backup.restoreState(config, options.restoreSnapshot, {
        launchArtifact: artifact(config.executable),
        deploymentToken: token,
      });
      // Core owns the journal and reservation protocol from this atomic exchange onward.
      barrier = false;
      Backup.reserveOperation(config, gate.token, {
        kind: "restore-launch",
        artifact: restored.artifact,
      });
      handedOff = true;
      return {
        executable: config.executable,
        archive,
        recovery: operation,
        snapshot,
        restored,
        restoreToken: gate.token,
      };
    }
    writeJson(NodePath.join(operation, "outcome.json"), {
      outcome: "promoted",
      executable: config.executable,
      archive,
      snapshot: snapshot.id,
    });
    safe(NodePath.join(config.root, "restore-intent.json"));
    NodeFS.unlinkSync(NodePath.join(config.root, "restore-intent.json"));
    barrier = false;
    return { executable: config.executable, archive, recovery: operation, snapshot };
  } catch (error) {
    Backup.recordFailure(config, error);
    if (barrier && readJson(NodePath.join(config.root, "restore-intent.json")).kind === KIND) {
      try {
        recoverUnderGate(config, token, options);
      } catch (recoveryError) {
        Backup.recordFailure(config, recoveryError);
        throw new AggregateError(
          [error, recoveryError],
          "Deployment failed and recovery remains closed; preserved diagnostics require CTO recovery",
          { cause: recoveryError },
        );
      }
    }
    throw error;
  } finally {
    if (!handedOff) Backup.releaseOperation(config, gate.token);
  }
}
