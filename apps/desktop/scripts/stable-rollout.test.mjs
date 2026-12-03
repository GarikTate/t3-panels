import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { assert, it, vi } from "vite-plus/test";
import * as Backup from "./state-backup.mjs";
import * as Rollout from "./stable-rollout.mjs";

function fixture() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rollout-test-"));
  const slot = NodePath.join(directory, "accepted-slot");
  const config = {
    home: NodePath.join(directory, ".t3-panels"),
    profile: NodePath.join(directory, "t3-panels"),
    root: NodePath.join(directory, "t3-panels-backups"),
    executable: NodePath.join(slot, "T3 Panels.exe"),
    artifactFiles: [
      NodePath.join(slot, "resources", "app.asar"),
      NodePath.join(slot, "resources", "server.asar"),
    ],
  };
  function write(file, text) {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
  }
  function payload(name, version) {
    const root = NodePath.join(directory, name);
    for (const file of [
      "T3 Panels.exe",
      "resources/app.asar",
      "resources/server.asar",
      "locales/en.pak",
    ])
      write(NodePath.join(root, file), `${version}:${file}`);
    return root;
  }
  payload("accepted-slot", "old");
  write(NodePath.join(config.home, "userdata", "statev2.sqlite"), "old history");
  write(NodePath.join(config.profile, "draft"), "old draft");
  Backup.initializeStore(config);
  const candidate = payload("candidate", "new");
  const request = () => ({
    candidate,
    inventory: Rollout.inventoryPayload(candidate),
    recoveryRoot: NodePath.join(directory, "deployments"),
  });
  return {
    directory,
    slot,
    config,
    candidate,
    payload,
    write,
    request,
    options: { processesAtPaths: () => [] },
    cleanup: () => NodeFS.rmSync(directory, { recursive: true, force: true }),
  };
}

it("privately archives seeded hardlinked cache bytes without writing through external cache links", () => {
  const f = fixture();
  try {
    const relative = NodePath.join("resources", "server-compile-cache", "seeded-cache");
    const seeded = NodePath.join(f.slot, relative);
    const external = NodePath.join(f.directory, "external-cache", "seeded-cache");
    f.write(seeded, "old seeded cache");
    NodeFS.mkdirSync(NodePath.dirname(external), { recursive: true });
    NodeFS.linkSync(seeded, external);
    const candidateCache = NodePath.join(f.candidate, relative);
    f.write(candidateCache, "new seeded cache");
    const externalCandidate = NodePath.join(f.directory, "external-cache", "candidate-cache");
    NodeFS.linkSync(candidateCache, externalCandidate);
    const old = Rollout.inventoryPayload(f.slot);
    const result = Rollout.promoteRelease(f.config, f.request(), f.options);
    assert.deepEqual(Rollout.inventoryPayload(result.archive), old);
    for (const entry of old.filter((entry) => entry.type === "file"))
      assert.equal(NodeFS.statSync(NodePath.join(result.archive, entry.path)).nlink, 1);
    for (const entry of Rollout.inventoryPayload(f.slot).filter((entry) => entry.type === "file"))
      assert.equal(NodeFS.statSync(NodePath.join(f.slot, entry.path)).nlink, 1);
    assert.equal(NodeFS.readFileSync(external, "utf8"), "old seeded cache");
    assert.equal(NodeFS.readFileSync(externalCandidate, "utf8"), "new seeded cache");
    NodeFS.writeFileSync(external, "later external cache write");
    NodeFS.writeFileSync(externalCandidate, "later external candidate write");
    assert.equal(
      NodeFS.readFileSync(NodePath.join(result.archive, relative), "utf8"),
      "old seeded cache",
    );
    assert.equal(NodeFS.readFileSync(NodePath.join(f.slot, relative), "utf8"), "new seeded cache");
    Backup.validateSnapshot(f.config, result.snapshot.id, true);
  } finally {
    f.cleanup();
  }
});

it("rejects metadata staging across the backup-store volume before creating recovery files", () => {
  const f = fixture();
  try {
    const otherDrive =
      NodePath.parse(f.config.root).root.toLowerCase() === "z:\\" ? "y:\\" : "z:\\";
    const config = {
      ...f.config,
      root: NodePath.join(otherDrive, "disposable", "t3-panels-backups"),
    };
    assert.throws(() => Rollout.promoteRelease(config, f.request(), f.options), /backup.*volume/i);
    assert.isFalse(NodeFS.existsSync(f.request().recoveryRoot));
  } finally {
    f.cleanup();
  }
});

it.each(["copy-error", "rename-error", "copy-crash", "rename-crash"])(
  "recovers hardlink archive materialization after native %s",
  (cut) => {
    const f = fixture();
    try {
      const outside = [];
      for (const name of ["first-cache", "second-cache"]) {
        const source = NodePath.join(f.slot, "resources", "server-compile-cache", name);
        const external = NodePath.join(f.directory, "external-cache", name);
        f.write(source, name);
        NodeFS.mkdirSync(NodePath.dirname(external), { recursive: true });
        NodeFS.linkSync(source, external);
        outside.push({
          file: external,
          bytes: NodeFS.readFileSync(external),
          modified: NodeFS.statSync(external).mtimeMs,
        });
      }
      const old = Rollout.inventoryPayload(f.slot);
      const child = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "-e",
          `
      const fs=require('node:fs');
      const mode=process.env.ROLLOUT_CUT;
      const copy=fs.copyFileSync;
      fs.copyFileSync=function(from,to,flags){
        if(to.endsWith('.private.tmp')&&mode==='copy-error') throw new Error('injected archive copy');
        const result=copy(from,to,flags);
        if(to.endsWith('.private.tmp')&&mode==='copy-crash') process.exit(37);
        return result;
      };
      const rename=fs.renameSync;
      fs.renameSync=function(from,to){
        if(from.endsWith('.private.tmp')&&mode==='rename-error') throw new Error('injected archive rename');
        const result=rename(from,to);
        if(from.endsWith('.private.tmp')&&mode==='rename-crash') process.exit(37);
        return result;
      };
      require('node:module').syncBuiltinESMExports();
      import(process.env.ROLLOUT_MODULE).then(m=>{
        try {m.promoteRelease(JSON.parse(process.env.ROLLOUT_CONFIG),JSON.parse(process.env.ROLLOUT_REQUEST),{processesAtPaths:()=>[]});process.exitCode=2}
        catch(error){if(!String(error).includes('injected archive'))throw error}
      });
    `,
        ],
        {
          env: {
            ...process.env,
            ROLLOUT_CUT: cut,
            ROLLOUT_CONFIG: JSON.stringify(f.config),
            ROLLOUT_REQUEST: JSON.stringify(f.request()),
            ROLLOUT_MODULE: NodeURL.pathToFileURL(
              NodePath.join(import.meta.dirname, "stable-rollout.mjs"),
            ).href,
          },
          encoding: "utf8",
          windowsHide: true,
        },
      );
      assert.equal(child.status, cut.endsWith("crash") ? 37 : 0, child.stderr);
      if (cut.endsWith("crash")) {
        assert.throws(() => Backup.acquireOperation(f.config), /incomplete restore/i);
        const journal = JSON.parse(
          NodeFS.readFileSync(NodePath.join(f.config.root, "restore-intent.json"), "utf8"),
        );
        Rollout.recoverDeployment(f.config, journal.token);
      }
      assert.deepEqual(Rollout.inventoryPayload(f.slot), old);
      for (const external of outside) {
        assert.deepEqual(NodeFS.readFileSync(external.file), external.bytes);
        assert.equal(NodeFS.statSync(external.file).mtimeMs, external.modified);
      }
      for (const id of NodeFS.readdirSync(NodePath.join(f.config.root, "snapshots")))
        Backup.validateSnapshot(f.config, id, true);
      assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "restore-intent.json")));
    } finally {
      f.cleanup();
    }
  },
);

it.each(["mismatched", "expired"])(
  "preflights a %s rollback snapshot before staging or taking the state gate",
  (failure) => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const f = fixture();
    try {
      const snapshot = Backup.snapshotState(
        f.config,
        failure === "expired" ? "clean-exit" : "pre-upgrade",
        now - (failure === "expired" ? 9 * 86_400_000 : 0),
      );
      if (failure === "expired") f.payload("candidate", "old");
      assert.throws(
        () =>
          Rollout.promoteRelease(f.config, f.request(), {
            ...f.options,
            restoreSnapshot: snapshot.id,
          }),
        /rollback.*(matching|expired)/i,
      );
      assert.isFalse(NodeFS.existsSync(f.request().recoveryRoot));
      assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
      Backup.validateSnapshot(f.config, snapshot.id, true);
    } finally {
      clock.mockRestore();
      f.cleanup();
    }
  },
);

it("promotes twice at one EXE pathname, rebinds each new snapshot once and invalidates canonical cache", () => {
  const f = fixture();
  try {
    const first = Rollout.promoteRelease(f.config, f.request(), f.options);
    const original = Backup.validateSnapshot(f.config, first.snapshot.id, true);
    assert.equal(original.artifact.executable, NodePath.join(first.archive, "T3 Panels.exe"));
    const immutable = NodeFS.readFileSync(
      NodePath.join(f.config.root, "snapshots", first.snapshot.id, "manifest.json"),
    );
    const next = Backup.snapshotState(f.config, "manual");
    f.payload("candidate-two", "third");
    const candidate = NodePath.join(f.directory, "candidate-two");
    const second = Rollout.promoteRelease(
      f.config,
      { ...f.request(), candidate, inventory: Rollout.inventoryPayload(candidate) },
      f.options,
    );
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "third:T3 Panels.exe");
    assert.deepEqual(
      NodeFS.readFileSync(
        NodePath.join(f.config.root, "snapshots", first.snapshot.id, "manifest.json"),
      ),
      immutable,
    );
    assert.equal(
      Backup.validateSnapshot(f.config, next.id, true).artifact.executable,
      NodePath.join(second.archive, "T3 Panels.exe"),
    );
    for (const id of NodeFS.readdirSync(NodePath.join(f.config.root, "snapshots")))
      Backup.validateSnapshot(f.config, id, true);
    assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "artifact-cache.json")));
    assert.equal(Backup.loadStore(f.config.root).executable, f.config.executable);
  } finally {
    f.cleanup();
  }
});

it("snapshots state written after the pre-close copy, before the stopped gate", () => {
  const f = fixture();
  try {
    const history = NodePath.join(f.config.home, "userdata", "statev2.sqlite");
    const result = Rollout.promoteRelease(f.config, f.request(), {
      ...f.options,
      checkpoint: (phase) => {
        if (phase === "staged") NodeFS.writeFileSync(history, "history written while closing");
      },
    });
    const saved = NodePath.join(
      f.config.root,
      "snapshots",
      result.snapshot.id,
      "home",
      "userdata",
      "statev2.sqlite",
    );
    assert.equal(NodeFS.readFileSync(saved, "utf8"), "history written while closing");
    assert.equal(result.snapshot.written.files, 1);
    Backup.validateSnapshot(f.config, result.snapshot.id, true);
  } finally {
    f.cleanup();
  }
});

it("logs a pre-close copy failure without raising the in-app backup alert", () => {
  const f = fixture();
  try {
    NodeFS.symlinkSync(f.slot, NodePath.join(f.config.profile, "redirect"), "junction");
    assert.throws(
      () => Rollout.promoteRelease(f.config, f.request(), f.options),
      /redirected link/i,
    );
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
    assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "last-error.json")));
    const log = NodeFS.readFileSync(NodePath.join(f.config.root, "backup.log"), "utf8");
    assert.match(log, /redirected link/i);
    assert.isEmpty(NodeFS.readdirSync(f.config.root).filter((name) => name.startsWith("seed-")));
  } finally {
    f.cleanup();
  }
});

it("still raises the in-app backup alert when the after-close copy fails", () => {
  const f = fixture();
  try {
    const redirect = NodePath.join(f.config.profile, "redirect");
    assert.throws(
      () =>
        Rollout.promoteRelease(f.config, f.request(), {
          ...f.options,
          checkpoint: (phase) => {
            if (phase === "staged") NodeFS.symlinkSync(f.slot, redirect, "junction");
          },
        }),
      /redirected link/i,
    );
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
    assert.isTrue(NodeFS.existsSync(NodePath.join(f.config.root, "last-error.json")));
  } finally {
    f.cleanup();
  }
});

it("promotes past an unrelated corrupt archived snapshot that restore still refuses", () => {
  const f = fixture();
  try {
    const first = Rollout.promoteRelease(f.config, f.request(), f.options);
    const draft = NodePath.join(f.config.root, "snapshots", first.snapshot.id, "profile", "draft");
    NodeFS.chmodSync(draft, 0o666);
    NodeFS.appendFileSync(draft, "corrupt");
    f.payload("candidate-two", "third");
    const candidate = NodePath.join(f.directory, "candidate-two");
    const second = Rollout.promoteRelease(
      f.config,
      { ...f.request(), candidate, inventory: Rollout.inventoryPayload(candidate) },
      f.options,
    );
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "third:T3 Panels.exe");
    assert.equal(
      Backup.validateSnapshot(f.config, second.snapshot.id, true).artifact.executable,
      NodePath.join(second.archive, "T3 Panels.exe"),
    );
    const history = NodePath.join(f.config.home, "userdata", "statev2.sqlite");
    const before = NodeFS.readFileSync(history);
    assert.throws(
      () => Backup.restoreState(f.config, first.snapshot.id),
      /integrity hash verification failed/i,
    );
    assert.deepEqual(NodeFS.readFileSync(history), before);
  } finally {
    f.cleanup();
  }
});

it("aborts unchanged before the swap when a snapshot on the live slot is corrupt", () => {
  const f = fixture();
  try {
    Rollout.promoteRelease(f.config, f.request(), f.options);
    const manual = Backup.snapshotState(f.config, "manual");
    const draft = NodePath.join(f.config.root, "snapshots", manual.id, "profile", "draft");
    NodeFS.chmodSync(draft, 0o666);
    NodeFS.appendFileSync(draft, "corrupt");
    f.payload("candidate-two", "third");
    const candidate = NodePath.join(f.directory, "candidate-two");
    assert.throws(
      () =>
        Rollout.promoteRelease(
          f.config,
          { ...f.request(), candidate, inventory: Rollout.inventoryPayload(candidate) },
          f.options,
        ),
      /integrity hash verification failed/i,
    );
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "new:T3 Panels.exe");
    assert.equal(
      Backup.readSnapshotManifest(f.config, manual.id).artifact.executable,
      f.config.executable,
    );
    assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "restore-intent.json")));
    const deployments = NodePath.join(f.directory, "deployments");
    const outcome = NodePath.join(
      deployments,
      NodeFS.readdirSync(deployments).sort().at(-1),
      "outcome.json",
    );
    if (NodeFS.existsSync(outcome))
      assert.notEqual(JSON.parse(NodeFS.readFileSync(outcome, "utf8")).outcome, "promoted");
  } finally {
    f.cleanup();
  }
});

it.each(["missing", "extra", "size", "hash", "traversal", "link", "overlap"])(
  "rejects %s payload before any installed mutation",
  (failure) => {
    const f = fixture();
    try {
      const request = f.request();
      if (failure === "missing") NodeFS.unlinkSync(NodePath.join(f.candidate, "locales", "en.pak"));
      if (failure === "extra") f.write(NodePath.join(f.candidate, "extra"), "unexpected");
      if (failure === "size")
        NodeFS.appendFileSync(NodePath.join(f.candidate, "T3 Panels.exe"), "more");
      if (failure === "hash")
        f.write(NodePath.join(f.candidate, "T3 Panels.exe"), "bad:T3 Panels.exe");
      if (failure === "traversal") request.inventory[0].path = NodePath.join("..", "outside");
      if (failure === "link")
        NodeFS.symlinkSync(f.slot, NodePath.join(f.candidate, "redirect"), "junction");
      if (failure === "overlap") request.recoveryRoot = NodePath.join(f.config.root, "deployments");
      assert.throws(
        () => Rollout.promoteRelease(f.config, request, f.options),
        /inventory|link|overlap/i,
      );
      assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
      assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "restore-intent.json")));
    } finally {
      f.cleanup();
    }
  },
);

it("refuses an internally consistent inventory that omits a canonical executable", () => {
  const f = fixture();
  try {
    NodeFS.unlinkSync(NodePath.join(f.candidate, "T3 Panels.exe"));
    assert.throws(() => Rollout.promoteRelease(f.config, f.request(), f.options), /canonical/i);
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
  } finally {
    f.cleanup();
  }
});

it("keeps the deployment barrier if a newly promoted image maps before failed-promotion recovery", () => {
  const f = fixture();
  try {
    let promoted = false;
    assert.throws(
      () =>
        Rollout.promoteRelease(f.config, f.request(), {
          processesAtPaths: () => (promoted ? [{ ProcessId: 123 }] : []),
          checkpoint: (phase) => {
            if (phase === "promoted") {
              promoted = true;
              throw new Error("failed promotion with new process");
            }
          },
        }),
      /recovery remains closed/i,
    );
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "new:T3 Panels.exe");
    assert.throws(() => Backup.acquireOperation(f.config), /incomplete restore/i);
    const journal = JSON.parse(
      NodeFS.readFileSync(NodePath.join(f.config.root, "restore-intent.json"), "utf8"),
    );
    Rollout.recoverDeployment(f.config, journal.token);
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
  } finally {
    f.cleanup();
  }
});

it("rejects active leases before snapshotting and returns the old slot after a process starts during retirement", () => {
  const f = fixture();
  try {
    const lease = NodePath.join(f.config.root, "leases", `${process.pid}.json`);
    f.write(lease, JSON.stringify(Backup.processIdentity(process.pid)));
    assert.throws(
      () => Rollout.promoteRelease(f.config, f.request(), f.options),
      /writer.*running/i,
    );
    assert.lengthOf(NodeFS.readdirSync(NodePath.join(f.config.root, "snapshots")), 0);
    NodeFS.unlinkSync(lease);
    let retired = false;
    assert.throws(
      () =>
        Rollout.promoteRelease(f.config, f.request(), {
          checkpoint: (phase) => {
            if (phase === "retired") retired = true;
          },
          processesAtPaths: (paths) =>
            retired ? [{ ExecutablePath: paths[1], ProcessId: 123 }] : [],
        }),
      /process.*running/i,
    );
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
    assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "restore-intent.json")));
  } finally {
    f.cleanup();
  }
});

it("aborts mismatched slot-bound snapshots without replacing the slot or original manifest", () => {
  const f = fixture();
  try {
    const snapshot = Backup.snapshotState(f.config, "manual");
    const file = NodePath.join(f.config.root, "snapshots", snapshot.id, "manifest.json");
    snapshot.artifact.files[0].sha256 = "0".repeat(64);
    f.write(file, JSON.stringify(snapshot));
    const original = NodeFS.readFileSync(file);
    assert.throws(
      () => Rollout.promoteRelease(f.config, f.request(), f.options),
      /slot-bound.*mismatch/i,
    );
    assert.deepEqual(NodeFS.readFileSync(file), original);
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
    assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "restore-intent.json")));
  } finally {
    f.cleanup();
  }
});

it.each(["staged", "before-retire", "retired", "rebound", "before-promote", "promoted"])(
  "recovers a real filesystem deployment failure at %s",
  (cut) => {
    const f = fixture();
    try {
      const snapshot = Backup.snapshotState(f.config, "manual");
      const manifest = NodePath.join(f.config.root, "snapshots", snapshot.id, "manifest.json");
      const original = NodeFS.readFileSync(manifest);
      const cache = NodeFS.readFileSync(NodePath.join(f.config.root, "artifact-cache.json"));
      const store = NodeFS.readFileSync(NodePath.join(f.config.root, "store.json"));
      assert.throws(
        () =>
          Rollout.promoteRelease(f.config, f.request(), {
            ...f.options,
            checkpoint: (phase) => {
              if (phase === cut) throw new Error(`injected ${cut} failure`);
            },
          }),
        /injected/,
      );
      assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
      assert.deepEqual(NodeFS.readFileSync(manifest), original);
      assert.deepEqual(
        NodeFS.readFileSync(NodePath.join(f.config.root, "artifact-cache.json")),
        cache,
      );
      assert.deepEqual(NodeFS.readFileSync(NodePath.join(f.config.root, "store.json")), store);
      Backup.validateSnapshot(f.config, snapshot.id, true);
      assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "restore-intent.json")));
    } finally {
      f.cleanup();
    }
  },
);

it.each(["retired", "rebound", "manifest-stage", "promoted"])(
  "recovers after actual controller process death at %s under the original SQLite gate",
  (cut) => {
    const f = fixture();
    try {
      Backup.snapshotState(f.config, "manual");
      const request = f.request();
      const child = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import {createRequire,syncBuiltinESMExports} from 'node:module';
      const fs=createRequire(import.meta.url)('node:fs');
      const rename=fs.renameSync;
      fs.renameSync=function(from,to) {
        if(process.env.ROLLOUT_CUT==='manifest-stage' && to.includes('snapshots') && to.endsWith('manifest.json')) process.exit(37);
        return rename(from,to);
      };
      syncBuiltinESMExports();
      const {promoteRelease}=await import(${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "stable-rollout.mjs")).href)});
      promoteRelease(JSON.parse(process.env.ROLLOUT_CONFIG), JSON.parse(process.env.ROLLOUT_REQUEST), {
        processesAtPaths: () => [], checkpoint: phase => { if (phase === process.env.ROLLOUT_CUT) process.exit(37); }
      });
    `,
        ],
        {
          env: {
            ...process.env,
            ROLLOUT_CONFIG: JSON.stringify(f.config),
            ROLLOUT_REQUEST: JSON.stringify(request),
            ROLLOUT_CUT: cut,
          },
          encoding: "utf8",
          windowsHide: true,
        },
      );
      assert.equal(child.status, 37, child.stderr);
      assert.throws(() => Backup.acquireOperation(f.config), /incomplete restore/i);
      const journal = JSON.parse(
        NodeFS.readFileSync(NodePath.join(f.config.root, "restore-intent.json"), "utf8"),
      );
      assert.throws(() => Rollout.recoverDeployment(f.config, "wrong"), /incomplete restore/i);
      const held = Backup.acquireOperation(f.config, 0, { deploymentToken: journal.token });
      try {
        assert.throws(
          () => Rollout.recoverDeployment(f.config, journal.token),
          /operation.*running/i,
        );
      } finally {
        Backup.releaseOperation(f.config, held.token);
      }
      Rollout.recoverDeployment(f.config, journal.token);
      assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
      for (const id of NodeFS.readdirSync(NodePath.join(f.config.root, "snapshots")))
        Backup.validateSnapshot(f.config, id, true);
      const gate = Backup.acquireOperation(f.config);
      Backup.releaseOperation(f.config, gate.token);
    } finally {
      f.cleanup();
    }
  },
);

it("rolls back matching bytes and state at the same EXE path with a core-owned launch reservation", () => {
  const f = fixture();
  try {
    const first = Rollout.promoteRelease(f.config, f.request(), f.options);
    f.write(NodePath.join(f.config.home, "userdata", "statev2.sqlite"), "new history");
    const restored = Rollout.promoteRelease(
      f.config,
      {
        ...f.request(),
        candidate: first.archive,
        inventory: Rollout.inventoryPayload(first.archive),
      },
      { ...f.options, restoreSnapshot: first.snapshot.id },
    );
    assert.equal(restored.executable, f.config.executable);
    assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
    assert.equal(
      NodeFS.readFileSync(NodePath.join(f.config.home, "userdata", "statev2.sqlite"), "utf8"),
      "old history",
    );
    assert.equal(
      Backup.validateSnapshot(f.config, first.snapshot.id, true).artifact.executable,
      NodePath.join(first.archive, "T3 Panels.exe"),
    );
    assert.throws(() => Backup.acquireOperation(f.config), /reserved/i);
    const launch = Backup.acquireOperation(f.config, 0, { restoreToken: restored.restoreToken });
    Backup.releaseOperation(f.config, launch.token);
    assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "restore-intent.json")));
  } finally {
    f.cleanup();
  }
});

it.each(["archive", "original-metadata"])(
  "keeps crashed deployment closed if its %s recovery evidence is corrupt",
  (cut) => {
    const f = fixture();
    try {
      const child = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import {promoteRelease} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "stable-rollout.mjs")).href)};
      promoteRelease(JSON.parse(process.env.ROLLOUT_CONFIG),JSON.parse(process.env.ROLLOUT_REQUEST),{
        processesAtPaths:()=>[],checkpoint:phase=>{if(phase==='retired')process.exit(37)}
      });
    `,
        ],
        {
          env: {
            ...process.env,
            ROLLOUT_CONFIG: JSON.stringify(f.config),
            ROLLOUT_REQUEST: JSON.stringify(f.request()),
          },
          encoding: "utf8",
          windowsHide: true,
        },
      );
      assert.equal(child.status, 37, child.stderr);
      const journal = JSON.parse(
        NodeFS.readFileSync(NodePath.join(f.config.root, "restore-intent.json"), "utf8"),
      );
      const file =
        cut === "archive"
          ? NodePath.join(journal.archive, "locales", "en.pak")
          : NodePath.join(journal.operation, "originals", "store.json");
      const original = NodeFS.readFileSync(file);
      NodeFS.appendFileSync(file, "corrupt");
      assert.throws(() => Rollout.recoverDeployment(f.config, journal.token), /inventory|hash/i);
      assert.throws(() => Backup.acquireOperation(f.config), /incomplete restore/i);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(f.config.home, "userdata", "statev2.sqlite"), "utf8"),
        "old history",
      );
      NodeFS.writeFileSync(file, original);
      Rollout.recoverDeployment(f.config, journal.token);
      assert.equal(NodeFS.readFileSync(f.config.executable, "utf8"), "old:T3 Panels.exe");
    } finally {
      f.cleanup();
    }
  },
);

it.each(["copy", "retire-rename", "promote-rename", "manifest-write", "restore-root"])(
  "recovers a thrown native filesystem %s error",
  (cut) => {
    const f = fixture();
    try {
      const first =
        cut === "restore-root"
          ? Rollout.promoteRelease(f.config, f.request(), f.options)
          : undefined;
      const request = first
        ? {
            ...f.request(),
            candidate: first.archive,
            inventory: Rollout.inventoryPayload(first.archive),
          }
        : f.request();
      if (first) f.write(NodePath.join(f.config.home, "userdata", "statev2.sqlite"), "new history");
      const snapshot = Backup.snapshotState(f.config, "manual");
      const original = NodeFS.readFileSync(
        NodePath.join(f.config.root, "snapshots", snapshot.id, "manifest.json"),
      );
      const child = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "-e",
          `
      const fs = require('node:fs');
      const path = require('node:path');
      const config = JSON.parse(process.env.ROLLOUT_CONFIG);
      const mode = process.env.ROLLOUT_CUT;
      let fired = false;
      const cp = fs.cpSync;
      fs.cpSync = function(from,to,options) {
        if (!fired && mode === 'copy' && path.basename(to) === 'staged') { fired = true; throw new Error('injected native copy'); }
        return cp(from,to,options);
      };
      const rename = fs.renameSync;
      fs.renameSync = function(from,to) {
        const matches = (mode === 'retire-rename' && from === path.dirname(config.executable)) ||
          (mode === 'promote-rename' && to === path.dirname(config.executable)) ||
          (mode === 'restore-root' && from === config.profile) ||
          (mode === 'manifest-write' && path.basename(to) === 'manifest.json' && to.includes(path.sep+'snapshots'+path.sep));
        if (!fired && matches) { fired = true; throw new Error('injected native '+mode); }
        return rename(from,to);
      };
      require('node:module').syncBuiltinESMExports();
      import(process.env.ROLLOUT_MODULE).then(m => {
        try { m.promoteRelease(config,JSON.parse(process.env.ROLLOUT_REQUEST),{processesAtPaths:()=>[],restoreSnapshot:process.env.ROLLOUT_SNAPSHOT||undefined}); process.exitCode=2; }
        catch(error) { if (!fired || ![error,error.cause].some(value=>String(value).includes('injected native'))) throw error; }
      });
    `,
        ],
        {
          env: {
            ...process.env,
            ROLLOUT_CONFIG: JSON.stringify(f.config),
            ROLLOUT_REQUEST: JSON.stringify(request),
            ROLLOUT_SNAPSHOT: first?.snapshot.id || "",
            ROLLOUT_CUT: cut,
            ROLLOUT_MODULE: NodeURL.pathToFileURL(
              NodePath.join(import.meta.dirname, "stable-rollout.mjs"),
            ).href,
          },
          encoding: "utf8",
          windowsHide: true,
        },
      );
      assert.equal(child.status, 0, child.stderr);
      assert.equal(
        NodeFS.readFileSync(f.config.executable, "utf8"),
        `${first ? "new" : "old"}:T3 Panels.exe`,
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(f.config.home, "userdata", "statev2.sqlite"), "utf8"),
        first ? "new history" : "old history",
      );
      assert.deepEqual(
        NodeFS.readFileSync(
          NodePath.join(f.config.root, "snapshots", snapshot.id, "manifest.json"),
        ),
        original,
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "restore-intent.json")));
    } finally {
      f.cleanup();
    }
  },
);

it("detects a real stale native process started while the deployment gate is held", () => {
  const f = fixture();
  let captured;
  try {
    // This disposable Node image models a runtime that maps the old EXE before trying its gate.
    NodeFS.copyFileSync(process.execPath, f.config.executable);
    let retired = false;
    assert.throws(
      () =>
        Rollout.promoteRelease(f.config, f.request(), {
          checkpoint: (phase) => {
            if (phase === "before-retire") {
              const launcher = `
            const child = require('node:child_process').spawn(process.env.ROLLOUT_EXE, ['-e', 'console.log("mapped");setInterval(()=>{},1000)'], {stdio:['ignore','pipe','ignore'],windowsHide:true,detached:true});
            child.on('error', error => { console.error(error); process.exit(2); });
            child.stdout.once('data', () => { child.stdout.destroy(); child.unref(); console.log(child.pid); });
          `;
              const launched = NodeChildProcess.spawnSync(process.execPath, ["-e", launcher], {
                env: { ...process.env, ROLLOUT_EXE: f.config.executable },
                encoding: "utf8",
                windowsHide: true,
              });
              assert.equal(launched.status, 0, launched.stderr);
              captured = Number(launched.stdout.trim());
              assert.isAbove(captured, 0);
            }
            if (phase === "retired") retired = true;
          },
        }),
      /process.*running/i,
    );
    assert.isTrue(retired);
    assert.equal(NodeFS.statSync(f.config.executable).size, NodeFS.statSync(process.execPath).size);
    assert.isFalse(NodeFS.existsSync(NodePath.join(f.config.root, "restore-intent.json")));
  } finally {
    if (captured && Backup.processIdentity(captured).started) {
      process.kill(captured);
      NodeChildProcess.execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Wait-Process -Id ${captured} -ErrorAction SilentlyContinue; exit 0`,
        ],
        { windowsHide: true, timeout: 10_000 },
      );
    }
    f.cleanup();
  }
});
