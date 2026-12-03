import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import { build } from "vite-plus/pack";
import { assert, it } from "vite-plus/test";
import desktopConfig from "../vite.config.ts";
import * as Backup from "./state-backup.mjs";
import {
  initializeStore,
  snapshotState,
  restoreState,
  acquireOperation,
  releaseOperation,
  processIdentity,
  identityAlive,
  loadStore,
} from "./state-backup.mjs";

function fixture() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-backup-test-"));
  const config = {
    home: NodePath.join(directory, ".t3-panels"),
    profile: NodePath.join(directory, "t3-panels"),
    root: NodePath.join(directory, "t3-panels-backups"),
    executable: NodePath.join(directory, "artifact", "T3 Panels.exe"),
    artifactFiles: [
      NodePath.join(directory, "artifact", "resources", "app.asar"),
      NodePath.join(directory, "artifact", "resources", "server.asar"),
    ],
  };
  for (const file of [
    [NodePath.join(config.home, "userdata", "statev2.sqlite"), "history before upgrade"],
    [NodePath.join(config.profile, "Local Storage", "leveldb", "000001.ldb"), "unsent draft"],
    [config.executable, "last good executable"],
    [config.artifactFiles[0], "last good application"],
    [config.artifactFiles[1], "last good server"],
  ]) {
    NodeFS.mkdirSync(NodePath.dirname(file[0]), { recursive: true });
    NodeFS.writeFileSync(...file);
  }
  initializeStore(config);
  return { config, cleanup: () => NodeFS.rmSync(directory, { recursive: true, force: true }) };
}

// Snapshot files are read-only; simulate a tool that ignores that and edits one in place.
function corrupt(file, text) {
  NodeFS.chmodSync(file, 0o666);
  NodeFS.appendFileSync(file, text);
}

function mappedWrite(file, offset, value) {
  // Writes through a memory-mapped view; Windows leaves size, mtime and ctime unchanged.
  const result = NodeChildProcess.spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$m=[IO.MemoryMappedFiles.MemoryMappedFile]::CreateFromFile($env:T3_TEST_FILE,'Open'); $v=$m.CreateViewAccessor(); $v.Write([long]$env:T3_TEST_OFFSET,[byte]$env:T3_TEST_VALUE); $v.Dispose(); $m.Dispose()",
    ],
    {
      env: {
        ...process.env,
        T3_TEST_FILE: file,
        T3_TEST_OFFSET: `${offset}`,
        T3_TEST_VALUE: `${value}`,
      },
      windowsHide: true,
    },
  );
  assert.equal(result.status, 0, result.stderr?.toString());
}

it("copies before the close, then writes only what changed and links unchanged files to the last snapshot", () => {
  const { config, cleanup } = fixture();
  try {
    const live = (name) => NodePath.join(config.home, "userdata", name);
    const saved = (id, name) =>
      NodePath.join(config.root, "snapshots", id, "home", "userdata", name);
    const mib = 1024 * 1024;
    // Large and recently written: kept private before the close even though it is unchanged.
    NodeFS.writeFileSync(live("statev2.sqlite"), Buffer.alloc(64 * mib, 1));
    for (const name of ["kept", "mapped", "removed"]) NodeFS.writeFileSync(live(name), name);
    const first = snapshotState(config, "manual");
    const write = (offset, text) => {
      const descriptor = NodeFS.openSync(live("statev2.sqlite"), "r+");
      NodeFS.writeSync(descriptor, Buffer.from(text), 0, text.length, offset);
      NodeFS.closeSync(descriptor);
    };
    const seed = Backup.prepareSnapshot(config);
    // Everything below happens after the pre-close copy, before the stopped snapshot.
    write(5 * mib, "page");
    const before = NodeFS.statSync(live("mapped"), { bigint: true });
    mappedWrite(live("mapped"), 1, 0x41);
    const after = NodeFS.statSync(live("mapped"), { bigint: true });
    assert.deepEqual(
      [after.size, after.mtimeNs, after.ctimeNs],
      [before.size, before.mtimeNs, before.ctimeNs],
    );
    NodeFS.unlinkSync(live("removed"));
    NodeFS.writeFileSync(live("added"), "added");
    NodeFS.mkdirSync(live("empty"));
    const second = snapshotState(config, "pre-upgrade", undefined, seed);
    Backup.validateSnapshot(config, second.id, true);
    Backup.validateSnapshot(config, first.id, true);
    for (const name of ["statev2.sqlite", "mapped", "kept", "added"])
      assert.deepEqual(
        NodeFS.readFileSync(saved(second.id, name)),
        NodeFS.readFileSync(live(name)),
      );
    assert.equal(NodeFS.readFileSync(saved(second.id, "mapped"), "utf8"), "mApped");
    assert.equal(NodeFS.readFileSync(saved(first.id, "mapped"), "utf8"), "mapped");
    assert.isFalse(NodeFS.existsSync(saved(second.id, "removed")));
    assert.isTrue(NodeFS.statSync(saved(second.id, "empty")).isDirectory());
    const inode = (id, name) => NodeFS.statSync(saved(id, name)).ino;
    assert.equal(inode(second.id, "kept"), inode(first.id, "kept"));
    assert.notEqual(inode(second.id, "mapped"), inode(first.id, "mapped"));
    // One 4 MiB database chunk, the 6-byte mapped file and the 5-byte new file.
    assert.deepEqual(second.written, { files: 3, bytes: 4 * mib + 11 });
    assert.isFalse(NodeFS.readdirSync(config.root).some((name) => name.startsWith("seed-")));
    for (const name of ["statev2.sqlite", "mapped", "kept", "added"])
      assert.equal(NodeFS.statSync(saved(second.id, name)).mode & 0o222, 0);
  } finally {
    cleanup();
  }
});

it.each(["home", "slot"])(
  "refuses a stopped snapshot while a process runs from the %s folder",
  async (where) => {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This exercises real Windows process paths outside Effect.
    if (NodeOS.platform() !== "win32") return;
    const { config, cleanup } = fixture();
    const folder = where === "home" ? config.home : NodePath.dirname(config.executable);
    const executable = NodePath.join(folder, "tools", "ping.exe");
    NodeFS.mkdirSync(NodePath.dirname(executable), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(process.env.SystemRoot, "System32", "PING.EXE"), executable);
    const child = NodeChildProcess.spawn(executable, ["-n", "30", "127.0.0.1"], {
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      assert.throws(() => snapshotState(config, "manual"), /process is running/i);
      assert.deepEqual(NodeFS.readdirSync(NodePath.join(config.root, "snapshots")), []);
    } finally {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      cleanup();
    }
  },
);

it("never publishes while a Chromium cache file keeps changing during the stopped copy", async () => {
  const { config, cleanup } = fixture();
  const file = NodePath.join(config.profile, "Cache", "Cache_Data", "data_1");
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, "cache");
  const writer = NodeChildProcess.spawn(
    process.execPath,
    [
      "-e",
      "const fs=require('fs');console.log('ready');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),2)",
      file,
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  );
  try {
    await new Promise((resolve) => writer.stdout.once("data", resolve));
    assert.throws(() => snapshotState(config, "manual"), /changed during|exclusive/i);
    assert.deepEqual(NodeFS.readdirSync(NodePath.join(config.root, "snapshots")), []);
  } finally {
    writer.kill();
    await new Promise((resolve) => writer.once("exit", resolve));
    cleanup();
  }
});

it("keeps shared snapshot files read-only through pruning and restores writable state", () => {
  const { config, cleanup } = fixture();
  try {
    const now = 1_800_000_000_000;
    const history = NodePath.join(config.home, "userdata", "statev2.sqlite");
    const expired = snapshotState(config, "clean-exit", now - 9 * 86_400_000);
    const kept = snapshotState(config, "manual", now);
    assert.isFalse(NodeFS.existsSync(NodePath.join(config.root, "snapshots", expired.id)));
    const saved = NodePath.join(
      config.root,
      "snapshots",
      kept.id,
      "home",
      "userdata",
      "statev2.sqlite",
    );
    assert.equal(NodeFS.statSync(saved).mode & 0o222, 0);
    assert.throws(() => NodeFS.appendFileSync(saved, "x"), /EPERM|EACCES/);
    NodeFS.writeFileSync(history, "newer history");
    restoreState(config, kept.id);
    assert.equal(NodeFS.readFileSync(history, "utf8"), "history before upgrade");
    NodeFS.appendFileSync(history, " and more");
    Backup.validateSnapshot(config, kept.id, true);
  } finally {
    cleanup();
  }
});

it("rewrites every changed byte from exclusive reads when the USN journal is unavailable", () => {
  const { config, cleanup } = fixture();
  process.env.T3_PANELS_TEST_NO_USN = "1";
  try {
    const mapped = NodePath.join(config.home, "userdata", "mapped");
    NodeFS.writeFileSync(mapped, "mapped");
    snapshotState(config, "manual");
    const seed = Backup.prepareSnapshot(config);
    mappedWrite(mapped, 1, 0x41);
    const snapshot = snapshotState(config, "manual", undefined, seed);
    assert.equal(snapshot.written.files, snapshot.files.length);
    const saved = NodePath.join(
      config.root,
      "snapshots",
      snapshot.id,
      "home",
      "userdata",
      "mapped",
    );
    assert.equal(NodeFS.readFileSync(saved, "utf8"), "mApped");
    Backup.validateSnapshot(config, snapshot.id, true);
  } finally {
    delete process.env.T3_PANELS_TEST_NO_USN;
    cleanup();
  }
});

it("keeps an earlier seed when a second pre-close copy runs", () => {
  const { config, cleanup } = fixture();
  try {
    const first = Backup.prepareSnapshot(config);
    const second = Backup.prepareSnapshot(config);
    const one = snapshotState(config, "manual", undefined, first);
    const two = snapshotState(config, "manual", undefined, second);
    Backup.validateSnapshot(config, one.id, true);
    Backup.validateSnapshot(config, two.id, true);
  } finally {
    cleanup();
  }
});

it("seeds around SQLite's 1 GiB lock bytes held by the running app, then copies them exactly", async () => {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This exercises real Windows byte-range locks outside Effect.
  if (NodeOS.platform() !== "win32") return;
  const { config, cleanup } = fixture();
  const history = NodePath.join(config.home, "userdata", "statev2.sqlite");
  const lockByte = 0x40000000;
  const descriptor = NodeFS.openSync(history, "r+");
  NodeFS.ftruncateSync(descriptor, lockByte + 8 * 1024 * 1024);
  NodeFS.writeSync(descriptor, Buffer.from("page past the lock"), 0, 18, lockByte + 4096);
  NodeFS.closeSync(descriptor);
  // Like SQLite's PENDING lock: an exclusive byte-range lock that makes other readers fail.
  const holder = NodeChildProcess.spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$s=[IO.File]::Open($env:T3_TEST_FILE,'Open','ReadWrite','ReadWrite'); $s.Lock(1073741824,1); [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null; $s.Unlock(1073741824,1); $s.Dispose()",
    ],
    {
      env: { ...process.env, T3_TEST_FILE: history },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    holder.stdin.end("\n");
    await new Promise((resolve) => holder.once("exit", resolve));
  };
  try {
    await new Promise((resolve, reject) => {
      holder.stdout.once("data", resolve);
      holder.once("exit", (code) => reject(new Error(`lock holder exited ${code}`)));
    });
    const seed = Backup.prepareSnapshot(config);
    const record = JSON.parse(
      NodeFS.readFileSync(NodePath.join(config.root, `${seed}.json`), "utf8"),
    );
    assert.isNull(record.files[NodePath.join("home", "userdata", "statev2.sqlite")].key);
    await release();
    const snapshot = snapshotState(config, "pre-upgrade", undefined, seed);
    const saved = NodePath.join(
      config.root,
      "snapshots",
      snapshot.id,
      "home",
      "userdata",
      "statev2.sqlite",
    );
    // The manifest hash comes from the stopped live bytes; validation re-hashes the saved copy.
    const region = (file) => {
      const bytes = Buffer.alloc(8 * 1024 * 1024);
      const handle = NodeFS.openSync(file, "r");
      NodeFS.readSync(handle, bytes, 0, bytes.length, lockByte);
      NodeFS.closeSync(handle);
      return bytes;
    };
    assert.deepEqual(region(saved), region(history));
    assert.equal(NodeFS.statSync(saved).size, NodeFS.statSync(history).size);
    assert.deepEqual(snapshot.written, { files: 1, bytes: 4 * 1024 * 1024 });
    Backup.validateSnapshot(config, snapshot.id, true);
  } finally {
    await release();
    cleanup();
  }
});

it.each([0, 10])(
  "defers a file the running app locks whole-range (%i bytes) to the stopped copy",
  async (size) => {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This exercises real Windows byte-range locks outside Effect.
    if (NodeOS.platform() !== "win32") return;
    const { config, cleanup } = fixture();
    const relative = NodePath.join("IndexedDB", "t3code_app_0.indexeddb.leveldb", "LOCK");
    const file = NodePath.join(config.profile, relative);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, "x".repeat(size));
    // Like LevelDB's LOCK file: locked for the app's whole lifetime.
    const holder = NodeChildProcess.spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$s=[IO.File]::Open($env:T3_TEST_FILE,'Open','ReadWrite','ReadWrite'); $s.Lock(0,1099511627776); [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null; $s.Unlock(0,1099511627776); $s.Dispose()",
      ],
      {
        env: { ...process.env, T3_TEST_FILE: file },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      holder.stdin.end("\n");
      await new Promise((resolve) => holder.once("exit", resolve));
    };
    try {
      await new Promise((resolve, reject) => {
        holder.stdout.once("data", resolve);
        holder.once("exit", (code) => reject(new Error(`lock holder exited ${code}`)));
      });
      const seed = Backup.prepareSnapshot(config);
      const record = JSON.parse(
        NodeFS.readFileSync(NodePath.join(config.root, `${seed}.json`), "utf8"),
      );
      assert.isNull(record.files[NodePath.join("profile", relative)].key);
      await release();
      const snapshot = snapshotState(config, "pre-upgrade", undefined, seed);
      const saved = NodePath.join(config.root, "snapshots", snapshot.id, "profile", relative);
      assert.equal(NodeFS.readFileSync(saved, "utf8"), "x".repeat(size));
      assert.equal(snapshot.written.files, 1);
      Backup.validateSnapshot(config, snapshot.id, true);
    } finally {
      await release();
      cleanup();
    }
  },
);

it("copies and restores Chromium cache files whose snapshot paths exceed MAX_PATH", () => {
  const { config, cleanup } = fixture();
  try {
    const relative = NodePath.join("Code Cache", "electron-preload", `${"A".repeat(210)}.cache`);
    const file = NodePath.join(config.profile, relative);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, "long Chromium cache bytes");
    const snapshot = snapshotState(config, "pre-upgrade");
    assert.isAbove(
      NodePath.join(config.root, "snapshots", snapshot.id, "profile", relative).length,
      260,
    );
    NodeFS.writeFileSync(file, "newer bytes");
    restoreState(config, snapshot.id);
    assert.equal(NodeFS.readFileSync(file, "utf8"), "long Chromium cache bytes");
  } finally {
    cleanup();
  }
});

it("hashes physical ASAR artifact bytes under Electron Node mode", () => {
  const { config, cleanup } = fixture();
  try {
    const electron = NodeModule.createRequire(import.meta.url)("electron");
    const core = NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "state-backup.mjs")).href;
    const code = `import { snapshotState } from ${JSON.stringify(core)}; console.log(JSON.stringify(snapshotState(JSON.parse(process.env.T3_TEST_CONFIG), 'manual').artifact.files));`;
    const child = NodeChildProcess.spawnSync(electron, ["--input-type=module", "-e", code], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", T3_TEST_CONFIG: JSON.stringify(config) },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    const records = JSON.parse(child.stdout);
    for (const file of config.artifactFiles) {
      const expected = NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(file))
        .digest("hex");
      assert.equal(records.find((record) => record.path === file)?.sha256, expected);
    }
  } finally {
    cleanup();
  }
});

it("does not replace the captured last-good artifact while a later launch is waiting on a backup", () => {
  const { config, cleanup } = fixture();
  try {
    const candidate = {
      ...config,
      executable: NodePath.join(NodePath.dirname(config.executable), "candidate.exe"),
    };
    initializeStore(candidate);
    assert.equal(loadStore(config.root).executable, config.executable);
  } finally {
    cleanup();
  }
});

it.each([1, 2, 3, 4])("fails closed if a process dies after root swap %i", (cut) => {
  const { config, cleanup } = fixture();
  try {
    const snapshot = snapshotState(config, "manual");
    const code = `
      const fs = require('node:fs');
      const original = fs.renameSync;
      let swaps = 0;
      fs.renameSync = function(from, to) {
        const result = original(from, to);
        if ([from, to].some(p => p === process.env.T3_TEST_HOME || p === process.env.T3_TEST_PROFILE) && ++swaps === Number(process.env.T3_TEST_CUT)) process.exit(37);
        return result;
      };
      require('node:module').syncBuiltinESMExports();
      import(process.env.T3_TEST_CORE).then(m => m.restoreState(JSON.parse(process.env.T3_TEST_CONFIG), process.env.T3_TEST_SNAPSHOT));
    `;
    const child = NodeChildProcess.spawnSync(process.execPath, ["-e", code], {
      windowsHide: true,
      env: {
        ...process.env,
        T3_TEST_CORE: NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "state-backup.mjs"))
          .href,
        T3_TEST_CONFIG: JSON.stringify(config),
        T3_TEST_HOME: config.home,
        T3_TEST_PROFILE: config.profile,
        T3_TEST_CUT: String(cut),
        T3_TEST_SNAPSHOT: snapshot.id,
      },
    });
    assert.equal(child.status, 37, child.stderr?.toString());
    assert.throws(() => acquireOperation(config), /incomplete restore/i);
  } finally {
    cleanup();
  }
});

it("requires the executable and both canonical ASAR hashes before either root can move", () => {
  const { config, cleanup } = fixture();
  try {
    const snapshot = snapshotState(config, "manual");
    const file = NodePath.join(config.root, "snapshots", snapshot.id, "manifest.json");
    const altered = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    altered.artifact.files = altered.artifact.files.slice(0, 1);
    NodeFS.writeFileSync(file, JSON.stringify(altered));
    NodeFS.writeFileSync(config.artifactFiles[0], "altered application");
    assert.throws(() => restoreState(config, snapshot.id), /artifact|manifest/i);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(config.home, "userdata", "statev2.sqlite"), "utf8"),
      "history before upgrade",
    );
  } finally {
    cleanup();
  }
});

it("preserves corrupt expired snapshots and logs them instead of treating their headers as deletion authority", () => {
  const { config, cleanup } = fixture();
  try {
    const now = 1_800_000_000_000;
    const snapshot = snapshotState(config, "manual", now - 9 * 86_400_000);
    const file = NodePath.join(config.root, "snapshots", snapshot.id, "manifest.json");
    const altered = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    altered.reason = "foreign-reason";
    NodeFS.writeFileSync(file, JSON.stringify(altered));
    const damaged = snapshotState(config, "clean-exit", now - 9 * 86_400_000 + 1);
    const damagedDirectory = NodePath.join(config.root, "snapshots", damaged.id);
    corrupt(NodePath.join(damagedDirectory, "home", "userdata", "statev2.sqlite"), "x");
    snapshotState(config, "manual", now);
    assert.equal(NodeFS.existsSync(file), true);
    assert.equal(NodeFS.existsSync(damagedDirectory), true);
    const log = NodeFS.readFileSync(NodePath.join(config.root, "backup.log"), "utf8");
    assert.match(log, /skip|corrupt|invalid/i);
    assert.include(log, `Skipped invalid/corrupt/foreign snapshot ${damaged.id}`);
  } finally {
    cleanup();
  }
});

it("reserves restored state for the verified artifact across the process-lock handoff", () => {
  const { config, cleanup } = fixture();
  try {
    const snapshot = snapshotState(config, "manual");
    assert.isFunction(Backup.reserveOperation);
    const operation = acquireOperation(config);
    restoreState(config, snapshot.id);
    Backup.reserveOperation(config, operation.token, {
      kind: "restore-launch",
      artifact: snapshot.artifact,
    });
    assert.throws(() => acquireOperation(config), /reserved|handoff|matching/i);
    const candidate = {
      ...config,
      executable: NodePath.join(NodePath.dirname(config.executable), "wrong-version.exe"),
    };
    assert.throws(
      () => acquireOperation(candidate, 0, { restoreToken: operation.token }),
      /artifact|matching/i,
    );
    const selected = acquireOperation(config, 0, { restoreToken: operation.token });
    releaseOperation(config, selected.token);
  } finally {
    cleanup();
  }
});

function installedArtifact(config, snapshot) {
  const source = NodePath.dirname(config.executable);
  const destination = NodePath.join(NodePath.dirname(config.root), "installed-artifact");
  NodeFS.cpSync(source, destination, { recursive: true });
  const files = snapshot.artifact.files.map((file) => ({
    ...file,
    path: NodePath.join(destination, NodePath.relative(source, file.path)),
  }));
  return { executable: files[0].path, files };
}

it("restores an archive-bound snapshot through its identical installed artifact handoff", () => {
  const { config, cleanup } = fixture();
  let operation;
  try {
    const snapshot = snapshotState(config, "manual");
    const manifestPath = NodePath.join(config.root, "snapshots", snapshot.id, "manifest.json");
    const original = NodeFS.readFileSync(manifestPath, "utf8");
    const artifact = installedArtifact(config, snapshot);
    const installed = {
      ...config,
      executable: artifact.executable,
      artifactFiles: artifact.files.slice(1).map((file) => file.path),
    };
    NodeFS.writeFileSync(NodePath.join(config.home, "userdata", "statev2.sqlite"), "new schema");
    const deployment = {
      kind: "t3-panels-deployment-v1",
      phase: "deployment",
      home: config.home,
      profile: config.profile,
      root: config.root,
      token: "deployment-token",
    };
    const journalPath = NodePath.join(config.root, "restore-intent.json");
    NodeFS.writeFileSync(journalPath, JSON.stringify(deployment));
    const lease = NodePath.join(config.root, "leases", "123.json");
    NodeFS.writeFileSync(lease, JSON.stringify({ pid: 123, started: "" }));
    assert.throws(
      () =>
        restoreState(installed, snapshot.id, {
          launchArtifact: artifact,
          deploymentToken: deployment.token,
        }),
      /gate|operation/i,
    );
    assert.equal(NodeFS.existsSync(lease), true);
    operation = acquireOperation(installed, 0, { deploymentToken: deployment.token });
    for (const changed of [
      { kind: "other" },
      { phase: "other" },
      { home: `${config.home}-other` },
      { profile: `${config.profile}-other` },
      { root: `${config.root}-other` },
      { token: "" },
      { token: "wrong" },
    ]) {
      const rejected = JSON.stringify({ ...deployment, ...changed });
      NodeFS.writeFileSync(journalPath, rejected);
      assert.throws(
        () =>
          restoreState(installed, snapshot.id, {
            launchArtifact: artifact,
            deploymentToken: deployment.token,
          }),
        /deployment|incomplete restore/i,
      );
      assert.equal(NodeFS.readFileSync(journalPath, "utf8"), rejected);
      assert.equal(NodeFS.existsSync(lease), true);
      assert.deepEqual(NodeFS.readdirSync(NodePath.join(config.root, "recovery")), []);
    }
    NodeFS.writeFileSync(journalPath, JSON.stringify(deployment));
    for (const options of [{}, { deploymentToken: "wrong" }]) {
      assert.throws(
        () => restoreState(installed, snapshot.id, { launchArtifact: artifact, ...options }),
        /deployment|incomplete restore/i,
      );
      assert.equal(NodeFS.existsSync(lease), true);
    }
    const result = restoreState(installed, snapshot.id, {
      launchArtifact: artifact,
      deploymentToken: deployment.token,
    });
    assert.equal(result.executable, installed.executable);
    assert.deepEqual(result.artifact, artifact);
    const restored = JSON.parse(NodeFS.readFileSync(journalPath, "utf8"));
    assert.deepEqual(restored.artifact, artifact);
    assert.equal(restored.token, operation.token);
    assert.equal(restored.phase, "awaiting-launch");
    assert.equal(NodeFS.readFileSync(manifestPath, "utf8"), original);
    Backup.reserveOperation(installed, operation.token, {
      kind: "restore-launch",
      artifact: result.artifact,
    });
    assert.throws(() => acquireOperation(installed), /reserved|matching/i);
    assert.throws(
      () => acquireOperation(config, 0, { restoreToken: operation.token }),
      /matching artifact/i,
    );
    operation = acquireOperation(installed, 0, { restoreToken: operation.token });
    releaseOperation(installed, operation.token);
    assert.equal(NodeFS.existsSync(NodePath.join(config.root, "restore-intent.json")), false);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(config.home, "userdata", "statev2.sqlite"), "utf8"),
      "history before upgrade",
    );
  } finally {
    if (operation) releaseOperation(config, operation.token, true);
    cleanup();
  }
});

it.each(["altered", "missing", "identity", "size", "executable", "records"])(
  "rejects a %s installed launch artifact before any state or journal mutation",
  (failure) => {
    const { config, cleanup } = fixture();
    try {
      const snapshot = snapshotState(config, "manual");
      const artifact = installedArtifact(config, snapshot);
      const installed = {
        ...config,
        executable: artifact.executable,
        artifactFiles: artifact.files.slice(1).map((file) => file.path),
      };
      if (failure === "altered") NodeFS.writeFileSync(artifact.files[1].path, "altered");
      if (failure === "missing") NodeFS.unlinkSync(artifact.files[2].path);
      if (failure === "identity") {
        const bytes = "different but accurately recorded executable";
        NodeFS.writeFileSync(artifact.executable, bytes);
        artifact.files[0].size = Buffer.byteLength(bytes);
        artifact.files[0].sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      }
      if (failure === "size") artifact.files[2].size++;
      if (failure === "executable") installed.executable = config.executable;
      if (failure === "records") artifact.files.pop();
      const lease = NodePath.join(config.root, "leases", "123.json");
      NodeFS.writeFileSync(lease, JSON.stringify({ pid: 123, started: "" }));
      const state = NodePath.join(config.home, "userdata", "statev2.sqlite");
      NodeFS.writeFileSync(state, "current state");
      assert.throws(
        () => restoreState(installed, snapshot.id, { launchArtifact: artifact }),
        /artifact|matching|canonical/i,
      );
      assert.equal(NodeFS.readFileSync(state, "utf8"), "current state");
      assert.equal(NodeFS.existsSync(lease), true);
      assert.equal(NodeFS.existsSync(NodePath.join(config.root, "restore-intent.json")), false);
      assert.deepEqual(NodeFS.readdirSync(NodePath.join(config.root, "recovery")), []);
    } finally {
      cleanup();
    }
  },
);

it("admits only the exact deployment recovery token without clearing its barrier on release", () => {
  const { config, cleanup } = fixture();
  let operation;
  try {
    const file = NodePath.join(config.root, "restore-intent.json");
    const journal = {
      kind: "t3-panels-deployment-v1",
      phase: "deployment",
      home: config.home,
      profile: config.profile,
      root: config.root,
      token: "controller-recovery-token",
    };
    NodeFS.writeFileSync(file, JSON.stringify(journal));
    for (const options of [
      {},
      { deploymentToken: "" },
      { deploymentToken: "wrong" },
      { restoreToken: journal.token },
      { deploymentToken: journal.token, restoreToken: journal.token },
    ])
      assert.throws(() => {
        operation = acquireOperation(config, 0, options);
      }, /incomplete restore/i);
    for (const changed of [
      { kind: "other" },
      { phase: "other" },
      { home: `${config.home}-other` },
      { profile: `${config.profile}-other` },
      { root: `${config.root}-other` },
      { token: "" },
    ]) {
      NodeFS.writeFileSync(file, JSON.stringify({ ...journal, ...changed }));
      assert.throws(
        () => acquireOperation(config, 0, { deploymentToken: journal.token }),
        /incomplete restore/i,
      );
    }
    const original = JSON.stringify(journal);
    NodeFS.writeFileSync(file, original);
    operation = acquireOperation(config, 0, { deploymentToken: journal.token });
    releaseOperation(config, operation.token);
    assert.equal(NodeFS.readFileSync(file, "utf8"), original);
    assert.throws(() => acquireOperation(config), /incomplete restore/i);
    NodeFS.unlinkSync(file);
    assert.throws(() => {
      operation = acquireOperation(config, 0, { deploymentToken: journal.token });
    }, /missing deployment/i);
  } finally {
    if (operation) releaseOperation(config, operation.token, true);
    cleanup();
  }
});

it.each(["returned", "failed"])(
  "keeps a continuous recovery barrier when a deployment restore rollback has %s",
  (rollback) => {
    const { config, cleanup } = fixture();
    try {
      const snapshot = snapshotState(config, "manual");
      const code = `
        const fs=require('node:fs'); const path=require('node:path'); const assert=require('node:assert/strict');
        const config=JSON.parse(process.env.T3_TEST_CONFIG);
        const file=path.join(config.root,'restore-intent.json');
        const journal={kind:'t3-panels-deployment-v1',phase:'deployment',home:config.home,profile:config.profile,root:config.root,token:'deployment-token'};
        fs.writeFileSync(file,JSON.stringify(journal));
        const rename=fs.renameSync; const unlink=fs.unlinkSync; let writes=0;
        fs.renameSync=(from,to)=>{
          if(to===file) {
            assert.ok(fs.existsSync(file),'Recovery journal must never disappear during exchange');
            if(writes++===0) assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),journal);
          }
          if(from===config.profile) throw new Error('injected state swap');
          if(to===config.home && process.env.T3_TEST_ROLLBACK==='failed') throw new Error('injected rollback failure');
          return rename(from,to);
        };
        fs.unlinkSync=target=>{if(target===file) throw new Error('Recovery journal must not be removed');return unlink(target)};
        require('node:module').syncBuiltinESMExports();
        import(process.env.T3_TEST_CORE).then(m=>{
          const operation=m.acquireOperation(config,0,{deploymentToken:journal.token});
          assert.throws(()=>m.restoreState(config,process.env.T3_TEST_SNAPSHOT,{deploymentToken:journal.token}),
            process.env.T3_TEST_ROLLBACK==='failed'?/injected rollback failure/:/Restore failed/);
          m.releaseOperation(config,operation.token);
          assert.ok(writes>=2);
          const retained=JSON.parse(fs.readFileSync(file,'utf8'));
          if(process.env.T3_TEST_ROLLBACK==='returned') {
            assert.deepEqual(retained,journal);
            assert.equal(fs.readFileSync(path.join(config.home,'userdata','statev2.sqlite'),'utf8'),'history before upgrade');
            const recovery=m.acquireOperation(config,0,{deploymentToken:journal.token});
            m.releaseOperation(config,recovery.token);
          } else {
            assert.equal(retained.phase,'preserved-home');
            assert.throws(()=>m.acquireOperation(config,0,{deploymentToken:journal.token}),/incomplete restore/i);
          }
          assert.throws(()=>m.acquireOperation(config),/incomplete restore/i);
        });
      `;
      const child = NodeChildProcess.spawnSync(process.execPath, ["-e", code], {
        windowsHide: true,
        env: {
          ...process.env,
          T3_TEST_CONFIG: JSON.stringify(config),
          T3_TEST_CORE: NodeURL.pathToFileURL(
            NodePath.join(import.meta.dirname, "state-backup.mjs"),
          ).href,
          T3_TEST_SNAPSHOT: snapshot.id,
          T3_TEST_ROLLBACK: rollback,
        },
      });
      assert.equal(child.status, 0, child.stderr?.toString());
    } finally {
      cleanup();
    }
  },
);

function childProcess(code, config, extra = {}) {
  const child = NodeChildProcess.spawn(process.execPath, ["-e", code], {
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: {
      ...process.env,
      T3_TEST_CONFIG: JSON.stringify(config),
      T3_TEST_CORE: NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "state-backup.mjs"))
        .href,
      T3_TEST_RUNTIME: NodeURL.pathToFileURL(
        NodePath.join(import.meta.dirname, "state-backup-runtime.mjs"),
      ).href,
      ...extra,
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.completion = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`Test child exited ${code}: ${stderr}`)),
    );
  });
  child.ready = Promise.race([
    new Promise((resolve) =>
      child.on("message", (message) => {
        if (message === "ready") resolve();
      }),
    ),
    child.completion.then(() => {
      throw new Error("Test child exited before its milestone");
    }),
  ]);
  return child;
}

it("holds the same SQLite kernel gate during deployment controller recovery", async () => {
  const { config, cleanup } = fixture();
  const journalPath = NodePath.join(config.root, "restore-intent.json");
  const journal = JSON.stringify({
    kind: "t3-panels-deployment-v1",
    phase: "deployment",
    home: config.home,
    profile: config.profile,
    root: config.root,
    token: "deployment-token",
  });
  NodeFS.writeFileSync(journalPath, journal);
  const child = childProcess(
    `import(process.env.T3_TEST_CORE).then(m=>{
      const config=JSON.parse(process.env.T3_TEST_CONFIG);
      const lock=m.acquireOperation(config,0,{deploymentToken:'deployment-token'});
      process.once('message',()=>{m.releaseOperation(config,lock.token);process.exit(0)});
      process.send('ready');
    });`,
    config,
  );
  let operation;
  try {
    await child.ready;
    const inode = NodeFS.statSync(NodePath.join(config.root, "coordination.sqlite")).ino;
    assert.throws(
      () => acquireOperation(config, 0, { deploymentToken: "deployment-token" }),
      /operation.*running/i,
    );
    child.send("release gate");
    await child.completion;
    operation = acquireOperation(config, 0, { deploymentToken: "deployment-token" });
    assert.equal(NodeFS.statSync(NodePath.join(config.root, "coordination.sqlite")).ino, inode);
    releaseOperation(config, operation.token);
    assert.equal(NodeFS.readFileSync(journalPath, "utf8"), journal);
  } finally {
    if (child.exitCode === null) child.kill();
    await Promise.allSettled([child.completion]);
    if (operation) releaseOperation(config, operation.token, true);
    cleanup();
  }
});

it("keeps one OS lock owner when two processes contend after a previous owner crashes", async () => {
  const { config, cleanup } = fixture();
  const code = `
    const fs=require('node:fs'); const path=require('node:path');
    import(process.env.T3_TEST_CORE).then(m => {
      const config=JSON.parse(process.env.T3_TEST_CONFIG);
      const lock=m.acquireOperation(config, 8000);
      fs.appendFileSync(path.join(config.root,'ownership-order'), process.env.T3_TEST_ID+' acquired\\n');
      fs.writeFileSync(path.join(config.root,process.env.T3_TEST_ID+'-held'),'yes');
      process.on('message',()=>{
        if(!process.env.T3_TEST_CRASH) { fs.appendFileSync(path.join(config.root,'ownership-order'),process.env.T3_TEST_ID+' released\\n'); m.releaseOperation(config,lock.token); }
        process.exit(0);
      });
      process.send('ready');
    });`;
  const children = [];
  try {
    const original = childProcess(code, config, { T3_TEST_ID: "crashed", T3_TEST_CRASH: "yes" });
    children.push(original);
    await original.ready;
    assert.throws(() => acquireOperation(config), /operation.*running/i);
    const inode = NodeFS.statSync(NodePath.join(config.root, "coordination.sqlite")).ino;
    original.send("exit without releasing");
    await original.completion;
    NodeFS.writeFileSync(NodePath.join(config.root, "ownership-order"), "");
    for (const id of ["a", "b"]) children.push(childProcess(code, config, { T3_TEST_ID: id }));
    const winner = await Promise.race(
      children.slice(1).map((child) => child.ready.then(() => child)),
    );
    assert.equal(
      ["a", "b"].filter((id) => NodeFS.existsSync(NodePath.join(config.root, `${id}-held`))).length,
      1,
    );
    assert.throws(() => acquireOperation(config), /operation.*running/i);
    winner.send("release first owner");
    await winner.completion;
    const remaining = children.slice(1).find((child) => child !== winner);
    await remaining.ready;
    remaining.send("release second owner");
    await Promise.all(children.map((child) => child.completion));
    const order = NodeFS.readFileSync(NodePath.join(config.root, "ownership-order"), "utf8")
      .trim()
      .split("\n");
    assert.equal(order.length, 4);
    assert.match(order[1], / released$/);
    assert.equal(NodeFS.statSync(NodePath.join(config.root, "coordination.sqlite")).ino, inode);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.allSettled(children.map((child) => child.completion));
    cleanup();
  }
});

it("does not let a second-version native delivery relabel the primary owner's artifact or start a backup on quit", async () => {
  const { config, cleanup } = fixture();
  const candidateDirectory = NodePath.join(NodePath.dirname(config.root), "candidate-artifact");
  const candidate = {
    ...config,
    executable: NodePath.join(candidateDirectory, "T3 Panels.exe"),
    artifactFiles: [
      NodePath.join(candidateDirectory, "resources", "app.asar"),
      NodePath.join(candidateDirectory, "resources", "server.asar"),
    ],
  };
  NodeFS.cpSync(NodePath.dirname(config.executable), candidateDirectory, { recursive: true });
  const code = `
    const fs=require('node:fs'); const path=require('node:path'); const EventEmitter=require('node:events').EventEmitter;
    const config=JSON.parse(process.env.T3_TEST_CONFIG);
    process.execPath=config.executable; process.resourcesPath=path.dirname(config.artifactFiles[0]);
    process.env.APPDATA=path.dirname(config.profile); process.env.LOCALAPPDATA=path.dirname(config.root); process.env.T3CODE_HOME=config.home;
    import(process.env.T3_TEST_RUNTIME).then(m=>{
      const app=new EventEmitter(); app.isPackaged=true; app.getPath=()=>path.dirname(config.profile); app.exit=code=>process.exit(code); app.hasSingleInstanceLock=()=>process.env.T3_TEST_PRIMARY==='yes';
      m.initializeBackups({app,dialog:{showErrorBox:(title,message)=>{throw new Error(title+': '+message)}}});
      process.emit('t3-panels:primary-instance',process.env.T3_TEST_PRIMARY==='yes');
      if(process.env.T3_TEST_PRIMARY==='yes') {
        process.once('message',()=>{app.emit('will-quit');process.exit(0)});
      }
      process.send('ready');
    });`;
  const children = [];
  try {
    const primary = childProcess(code, config, {
      T3_TEST_PRIMARY: "yes",
    });
    children.push(primary);
    await primary.ready;
    const second = childProcess(code, candidate, {
      T3_TEST_PRIMARY: "no",
    });
    children.push(second);
    await second.ready;
    await second.completion;
    assert.equal(loadStore(config.root).executable, config.executable);
    primary.send("clean fake main exit");
    await primary.completion;
    assert.deepEqual(
      NodeFS.readdirSync(config.root).filter((name) => name.startsWith("request-")),
      [],
    );
    assert.isFalse(NodeFS.existsSync(NodePath.join(config.root, "last-error.json")));
    releaseOperation(config, acquireOperation(config).token);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.allSettled(children.map((child) => child.completion));
    cleanup();
  }
});

it("copies stopped history and drafts, then restores the matching artifact and both roots", () => {
  const { config, cleanup } = fixture();
  try {
    const snapshot = snapshotState(config, "pre-upgrade");
    assert.isString(snapshot.id);
    NodeFS.writeFileSync(NodePath.join(config.home, "userdata", "statev2.sqlite"), "new schema");
    NodeFS.writeFileSync(
      NodePath.join(config.profile, "Local Storage", "leveldb", "000001.ldb"),
      "new draft",
    );
    const result = restoreState(config, snapshot.id);
    assert.equal(result.executable, config.executable);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(config.home, "userdata", "statev2.sqlite"), "utf8"),
      "history before upgrade",
    );
    assert.equal(
      NodeFS.readFileSync(
        NodePath.join(config.profile, "Local Storage", "leveldb", "000001.ldb"),
        "utf8",
      ),
      "unsent draft",
    );
    assert.equal(
      NodeFS.readFileSync(
        NodePath.join(result.recovery, "home", "userdata", "statev2.sqlite"),
        "utf8",
      ),
      "new schema",
    );
  } finally {
    cleanup();
  }
});

it("refuses backup and restore while a registered writer with the same creation identity is live", () => {
  const { config, cleanup } = fixture();
  try {
    const snapshot = snapshotState(config, "manual");
    NodeFS.mkdirSync(NodePath.join(config.root, "leases"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(config.root, "leases", `${process.pid}.json`),
      JSON.stringify(processIdentity(process.pid)),
    );
    assert.throws(() => snapshotState(config, "manual"), /writer.*running/i);
    assert.throws(() => restoreState(config, snapshot.id), /writer.*running/i);
    assert.equal(identityAlive({ pid: process.pid, started: "different creation time" }), false);
  } finally {
    cleanup();
  }
});

it("retains seven days and pinned pre-upgrade snapshots without deleting foreign folders", () => {
  const { config, cleanup } = fixture();
  try {
    const now = 1_800_000_000_000;
    const old = now - 9 * 86_400_000;
    const expired = snapshotState(config, "clean-exit", old);
    const pinned = snapshotState(config, "pre-upgrade", old + 1);
    // Retained snapshots are not hashed by prune; restore still verifies their bytes.
    // Replaced, not appended: unchanged files are hard links shared with the expired snapshot.
    const rotten = NodePath.join(
      config.root,
      "snapshots",
      pinned.id,
      "home",
      "userdata",
      "statev2.sqlite",
    );
    NodeFS.rmSync(rotten);
    NodeFS.writeFileSync(rotten, "history before upgradex");
    NodeFS.mkdirSync(NodePath.join(config.root, "snapshots", "foreign-folder"));
    snapshotState(config, "clean-exit", now);
    assert.equal(NodeFS.existsSync(NodePath.join(config.root, "snapshots", expired.id)), false);
    assert.equal(NodeFS.existsSync(NodePath.join(config.root, "snapshots", pinned.id)), true);
    assert.isFalse(NodeFS.existsSync(NodePath.join(config.root, "backup.log")));
    assert.throws(() => Backup.validateSnapshot(config, pinned.id, false), /integrity/i);
    assert.equal(
      NodeFS.existsSync(NodePath.join(config.root, "snapshots", "foreign-folder")),
      true,
    );
  } finally {
    cleanup();
  }
});

it("refuses overlapping, relative, official-profile, and redirected roots before copying or deleting", () => {
  const { config, cleanup } = fixture();
  try {
    for (const changed of [
      { root: NodePath.join(config.home, "t3-panels-backups") },
      { home: ".t3-panels" },
      { profile: NodePath.join(NodePath.dirname(config.profile), "t3code") },
    ])
      assert.throws(() => initializeStore({ ...config, ...changed }), /owned|absolute|overlap/i);
    const redirected = NodePath.join(
      NodePath.dirname(config.root),
      "redirect",
      "t3-panels-backups",
    );
    NodeFS.symlinkSync(config.root, NodePath.dirname(redirected), "junction");
    assert.throws(() => initializeStore({ ...config, root: redirected }), /link|redirect/i);
    assert.throws(() => restoreState(config, "../../escape"), /snapshot/i);
  } finally {
    cleanup();
  }
});

it("rejects altered state and binaries before moving either current root", () => {
  const { config, cleanup } = fixture();
  try {
    const snapshot = snapshotState(config, "manual");
    NodeFS.writeFileSync(config.executable, "altered binary");
    assert.throws(() => restoreState(config, snapshot.id), /artifact|hash/i);
    NodeFS.writeFileSync(config.executable, "last good executable");
    corrupt(
      NodePath.join(
        config.root,
        "snapshots",
        snapshot.id,
        "profile",
        "Local Storage",
        "leveldb",
        "000001.ldb",
      ),
      "corrupt",
    );
    assert.throws(() => restoreState(config, snapshot.id), /hash|integrity/i);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(config.home, "userdata", "statev2.sqlite"), "utf8"),
      "history before upgrade",
    );
  } finally {
    cleanup();
  }
});

it("silently clears a dead legacy exit-backup reservation but waits for a live one", () => {
  const { config, cleanup } = fixture();
  try {
    releaseOperation(config, acquireOperation(config).token);
    const reserve = (owner) => {
      const database = new NodeSqlite.DatabaseSync(
        NodePath.join(config.root, "coordination.sqlite"),
      );
      database
        .prepare("INSERT OR REPLACE INTO reservation(id,value) VALUES(1,?)")
        .run(JSON.stringify({ kind: "after-exit", token: "old", created: 0, owner }));
      database.close();
    };
    reserve(processIdentity(process.pid));
    assert.throws(() => acquireOperation(config), /operation.*running/i);
    reserve({ pid: 999_999, started: "1" });
    NodeFS.writeFileSync(NodePath.join(config.root, "request-old.json"), "{}");
    NodeFS.writeFileSync(
      NodePath.join(config.root, "leases", "999999.json"),
      JSON.stringify({ pid: 999_999, started: "1" }),
    );
    releaseOperation(config, acquireOperation(config).token);
    assert.isFalse(NodeFS.existsSync(NodePath.join(config.root, "last-error.json")));
  } finally {
    cleanup();
  }
});

it("does not let an old release token unlock the replacement operation", () => {
  const { config, cleanup } = fixture();
  try {
    const lock = acquireOperation(config);
    assert.throws(() => acquireOperation(config), /operation.*running/i);
    releaseOperation(config, lock.token);
    const recovered = acquireOperation(config);
    releaseOperation(config, lock.token);
    assert.throws(() => acquireOperation(config), /operation.*running/i);
    releaseOperation(config, recovered.token);
  } finally {
    cleanup();
  }
});

it("never publishes a snapshot when Windows holds a live SQLite file exclusively", async () => {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This exercises the real Windows file-sharing boundary outside Effect.
  if (NodeOS.platform() !== "win32") return;
  const { config, cleanup } = fixture();
  const file = NodePath.join(config.home, "userdata", "statev2.sqlite");
  const child = NodeChildProcess.spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$s=[IO.File]::Open($env:T3_TEST_LOCK_FILE,'Open','ReadWrite','None'); [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null; $s.Dispose()",
    ],
    {
      env: { ...process.env, T3_TEST_LOCK_FILE: file },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  try {
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`lock holder exited ${code}`)));
    });
    assert.throws(() => snapshotState(config, "manual"), /exclusive|locked|copy/i);
    assert.deepEqual(NodeFS.readdirSync(NodePath.join(config.root, "snapshots")), []);
  } finally {
    child.stdin.end("\n");
    await new Promise((resolve) => child.once("exit", resolve));
    cleanup();
  }
});

it("bundles a standalone operator helper that pins a stopped pre-upgrade snapshot", async () => {
  const { config, cleanup } = fixture();
  const output = NodePath.join(config.root, "test-bundle");
  try {
    const packConfig = desktopConfig.pack.find((entry) =>
      entry.entry?.includes("scripts/state-backup-helper.mjs"),
    );
    assert.ok(packConfig);
    await build({
      ...packConfig,
      config: false,
      cwd: NodePath.resolve(import.meta.dirname, ".."),
      outDir: output,
      tsconfig: false,
      sourcemap: false,
      onSuccess: undefined,
      logLevel: "silent",
    });
    const runtime = NodeModule.createRequire(import.meta.url)(
      NodePath.join(output, "state-backup-runtime.cjs"),
    );
    assert.isFunction(runtime.initializeBackups);
    const help = NodeChildProcess.execFileSync(
      process.execPath,
      [NodePath.join(output, "state-backup-helper.cjs"), "--help"],
      { encoding: "utf8", windowsHide: true },
    );
    assert.match(help, /backup <absolute-store-root>/);
    assert.deepEqual(NodeFS.readdirSync(NodePath.join(config.root, "snapshots")), []);
    const result = JSON.parse(
      NodeChildProcess.execFileSync(
        process.execPath,
        [NodePath.join(output, "state-backup-helper.cjs"), "backup", config.root, "pre-upgrade"],
        { encoding: "utf8", windowsHide: true },
      ),
    );
    assert.equal(result.reason, "pre-upgrade");
    assert.equal(
      NodeFS.readFileSync(
        NodePath.join(
          config.root,
          "snapshots",
          result.id,
          "profile",
          "Local Storage",
          "leveldb",
          "000001.ldb",
        ),
        "utf8",
      ),
      "unsent draft",
    );
    assert.equal(NodeFS.existsSync(NodePath.join(config.root, "operation.json")), false);
  } finally {
    cleanup();
  }
});
