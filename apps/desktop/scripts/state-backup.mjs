// Node-only boundary: also bundled for ELECTRON_RUN_AS_NODE after Electron exits.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";

// Backups hash archive bytes; Electron's patched fs treats ASAR files as directories.
const NodeFS = NodeModule.createRequire(process.execPath)(
  process.versions.electron ? "original-fs" : "node:fs",
);

const STORE = "t3-panels-state-backups-v1";
const activeOperations = new Map();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const readJson = (file) => {
  noLinks(file);
  return JSON.parse(NodeFS.readFileSync(file, "utf8"));
};
const writeJson = (file, value) => {
  noLinks(file);
  const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
  const descriptor = NodeFS.openSync(temporary, "wx");
  try {
    NodeFS.writeFileSync(descriptor, JSON.stringify(value, null, 2));
    NodeFS.fsyncSync(descriptor);
  } finally {
    NodeFS.closeSync(descriptor);
  }
  NodeFS.renameSync(temporary, file);
};
const inside = (parent, child) => {
  const relative = NodePath.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${NodePath.sep}`) &&
      relative !== ".." &&
      !NodePath.isAbsolute(relative))
  );
};

function noLinks(file) {
  for (let current = file; ; current = NodePath.dirname(current)) {
    if (NodeFS.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`Redirected link is not an owned path: ${current}`);
    if (NodePath.dirname(current) === current) return;
  }
}

function validate(config) {
  for (const [key, name] of [
    ["home", ".t3-panels"],
    ["profile", "t3-panels"],
    ["root", "t3-panels-backups"],
  ]) {
    const value = config[key];
    if (
      typeof value !== "string" ||
      !NodePath.isAbsolute(value) ||
      NodePath.basename(value) !== name ||
      NodePath.resolve(value) !== value
    )
      throw new Error(`Expected absolute owned ${key} path ending in ${name}`);
    noLinks(value);
  }
  const roots = [config.home, config.profile, config.root];
  for (const first of roots)
    for (const second of roots) {
      if (first !== second && (inside(first, second) || inside(second, first)))
        throw new Error("Owned roots must not overlap");
      if (NodePath.parse(first).root.toLowerCase() !== NodePath.parse(second).root.toLowerCase())
        throw new Error("Owned roots must share a volume for atomic restore");
    }
  for (const file of [config.executable, ...config.artifactFiles]) {
    if (!NodePath.isAbsolute(file) || roots.some((root) => inside(root, file)))
      throw new Error("Artifact must remain outside the owned state roots");
    noLinks(file);
  }
}

export function initializeStore(config) {
  validate(config);
  NodeFS.mkdirSync(config.root, { recursive: true });
  const marker = NodePath.join(config.root, "store.json");
  if (NodeFS.existsSync(marker)) {
    const previous = readJson(marker);
    if (
      previous.kind !== STORE ||
      previous.home !== config.home ||
      previous.profile !== config.profile
    )
      throw new Error("Backup store belongs to different owned roots");
  } else writeJson(marker, { ...config, kind: STORE });
  for (const child of ["snapshots", "leases", "recovery"]) {
    noLinks(NodePath.join(config.root, child));
    NodeFS.mkdirSync(NodePath.join(config.root, child), { recursive: true });
  }
}

export function registerArtifact(config, token) {
  validate(config);
  if (activeOperations.get(config.root)?.token !== token)
    throw new Error("Artifact registration requires the backup operation gate");
  writeJson(NodePath.join(config.root, "store.json"), { ...config, kind: STORE });
}

export function loadStore(root) {
  const config = readJson(NodePath.join(root, "store.json"));
  if (config.kind !== STORE || config.root !== root) throw new Error("Unknown owned backup store");
  validate(config);
  return config;
}

export function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid process identity");
  // Creation ticks distinguish a captured process from an unrelated reused PID.
  const started = NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($null -ne $p) { $p.StartTime.ToUniversalTime().Ticks }; exit 0`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 10_000 },
  ).trim();
  return { pid, started };
}

export function identityAlive(identity) {
  if (!identity || !Number.isSafeInteger(identity.pid) || !identity.started) return false;
  return processIdentity(identity.pid).started === identity.started;
}

function restoreJournal(config, options) {
  const file = NodePath.join(config.root, "restore-intent.json");
  if (!NodeFS.existsSync(file)) {
    if (options.deploymentToken !== undefined)
      throw new Error("Missing deployment recovery journal");
    return;
  }
  const journal = readJson(file);
  if (options.deploymentToken !== undefined || journal.kind === "t3-panels-deployment-v1") {
    if (
      journal.kind === "t3-panels-deployment-v1" &&
      journal.phase === "deployment" &&
      journal.home === config.home &&
      journal.profile === config.profile &&
      journal.root === config.root &&
      options.restoreToken === undefined &&
      typeof options.deploymentToken === "string" &&
      options.deploymentToken.length > 0 &&
      options.deploymentToken === journal.token
    )
      return journal;
    throw new Error("Incomplete restore requires CTO recovery before either profile can be opened");
  }
  if (
    journal.phase !== "awaiting-launch" ||
    journal.home !== config.home ||
    journal.profile !== config.profile
  )
    throw new Error("Incomplete restore requires CTO recovery before either profile can be opened");
  if (!options.restoreToken || options.restoreToken !== journal.token)
    throw new Error("Restored state is reserved for its matching artifact launch");
  validateArtifact(config, journal.artifact, true);
  if (config.executable !== journal.artifact.executable)
    throw new Error("Restored state requires the matching artifact");
}

export function acquireOperation(config, waitMs = 0, options = {}) {
  validate(config);
  const file = NodePath.join(config.root, "coordination.sqlite");
  noLinks(file);
  const deadline = Date.now() + waitMs;
  while (true) {
    let database;
    try {
      // A stable SQLite file supplies kernel lifetime locking. Never unlink/recreate it.
      // SQLite releases the exclusive transaction on process death, including power loss.
      database = new NodeSqlite.DatabaseSync(file);
      database.exec(
        "PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS reservation (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL); BEGIN EXCLUSIVE;",
      );
      // Recheck after obtaining the OS lock: this launch may have waited through a failed swap.
      restoreJournal(config, options);
      const row = database.prepare("SELECT value FROM reservation WHERE id=1").get();
      if (row) {
        const reservation = JSON.parse(row.value);
        if (reservation.kind === "restore-launch") {
          if (options.restoreToken !== reservation.token)
            throw new Error("Restored state is reserved for its matching artifact handoff");
          validateArtifact(config, reservation.artifact, true);
          if (config.executable !== reservation.artifact.executable)
            throw new Error("Restored state requires the matching artifact");
        } else if (reservation.kind === "after-exit") {
          // Exit backups were removed; a pre-removal helper may still be copying, a dead one is cleared.
          if (Date.now() - reservation.created < 30_000 || identityAlive(reservation.owner)) {
            const busy = new Error("Backup operation is running; state has not been opened");
            busy.backupBusy = true;
            throw busy;
          }
        } else throw new Error("Unknown backup reservation; state remains closed");
        database.prepare("DELETE FROM reservation WHERE id=1").run();
      }
      const lock = {
        created: Date.now(),
        token: options.restoreToken || NodeCrypto.randomUUID(),
      };
      activeOperations.set(config.root, {
        ...lock,
        database,
        restoring: Boolean(options.restoreToken),
      });
      return lock;
    } catch (error) {
      database?.close();
      if (!(error.backupBusy || error.errcode === 5 || error.errcode === 6)) throw error;
      if (Date.now() >= deadline)
        throw new Error("Backup operation is running; state has not been opened", { cause: error });
      sleep(200);
    }
  }
}

export function releaseOperation(config, token, rollback = false) {
  const operation = activeOperations.get(config.root);
  if (!operation || operation.token !== token) return;
  operation.database.exec(rollback ? "ROLLBACK" : "COMMIT");
  operation.database.close();
  activeOperations.delete(config.root);
  if (operation.restoring && !rollback)
    NodeFS.unlinkSync(NodePath.join(config.root, "restore-intent.json"));
}

export function reserveOperation(config, token, intent) {
  const operation = activeOperations.get(config.root);
  if (!operation || operation.token !== token)
    throw new Error("Reservation requires the active process lock");
  operation.database.prepare("INSERT OR REPLACE INTO reservation(id,value) VALUES(1,?)").run(
    JSON.stringify({
      ...intent,
      token,
      created: Date.now(),
      owner: intent.owner || processIdentity(process.pid),
    }),
  );
  operation.database.exec("COMMIT");
  operation.database.close();
  activeOperations.delete(config.root);
}

export function assertStopped(config) {
  noLinks(NodePath.join(config.root, "leases"));
  for (const name of NodeFS.readdirSync(NodePath.join(config.root, "leases"))) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = NodePath.join(config.root, "leases", name);
    noLinks(file);
    if (identityAlive(readJson(file)))
      throw new Error("Fork writer is running; state has not been copied or restored");
    NodeFS.unlinkSync(file);
  }
}

function treeFiles(root, relative = "") {
  noLinks(root);
  const result = [];
  for (const name of NodeFS.readdirSync(NodePath.join(root, relative))) {
    const local = NodePath.join(relative, name);
    const file = NodePath.join(root, local);
    const stat = NodeFS.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error(`State contains a redirected link: ${local}`);
    if (stat.isDirectory()) result.push(...treeFiles(root, local));
    else if (stat.isFile()) result.push(local);
    else throw new Error(`State contains an unsupported file: ${local}`);
  }
  return result.sort();
}

function sha256(file) {
  const digest = NodeCrypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const descriptor = NodeFS.openSync(file, "r");
  try {
    let bytes;
    while ((bytes = NodeFS.readSync(descriptor, buffer, 0, buffer.length, null)) > 0)
      digest.update(buffer.subarray(0, bytes));
  } finally {
    NodeFS.closeSync(descriptor);
  }
  return digest.digest("hex");
}

// Restore proves every current file is unlocked by acquiring all of them exclusively at once.
const EXCLUSIVE_CHECK = String.raw`
$ErrorActionPreference='Stop'
$handles = New-Object System.Collections.Generic.List[object]
try {
  foreach ($root in ($env:T3_PANELS_CHECK_ROOTS | ConvertFrom-Json)) {
    foreach ($item in Get-ChildItem -LiteralPath $root -Recurse -Force) {
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'State contains redirected links' }
      if (!$item.PSIsContainer) { $handles.Add([IO.File]::Open($item.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)) }
    }
  }
} finally { foreach ($stream in $handles) { $stream.Dispose() } }
`;

function exclusiveCheck(roots) {
  for (const root of roots) treeFiles(root);
  try {
    NodeChildProcess.execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", EXCLUSIVE_CHECK],
      {
        env: {
          ...process.env,
          T3_PANELS_CHECK_ROOTS: JSON.stringify(
            roots.map((root) => NodePath.toNamespacedPath(root)),
          ),
        },
        windowsHide: true,
        // Opening ~14,000 files took ~48 s right after the app closed (2026-11-29).
        timeout: 600_000,
        stdio: "pipe",
      },
    );
  } catch (cause) {
    throw new Error(
      "Exclusive stopped-state check failed. See backup.log for the filesystem error.",
      { cause },
    );
  }
}

// Attribute-only opens: they never block the running app and skip antivirus data scans.
// A file's USN moves when a writer closes it, even for memory-mapped writes that keep mtime/ctime.
// Removal ignores the read-only flag, which hard-linked snapshot files share and must keep.
const NATIVE_STATE = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.IO; using System.Text; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class T3State {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr p, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int c, byte[] b, uint n);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle h, byte[] i);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DeviceIoControl(SafeFileHandle h, uint c, byte[] i, uint il, byte[] o, uint ol, out uint r, IntPtr v);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetFileInformationByHandle(SafeFileHandle h, int c, byte[] b, uint n);
  static string Key(string path, bool useUsn) {
    using (var h = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (h.IsInvalid) return "error:" + Marshal.GetLastWin32Error();
      byte[] basic = new byte[40], std = new byte[24], id = new byte[52], usn = new byte[1024], journal = new byte[80]; uint read;
      if (!GetFileInformationByHandleEx(h, 0, basic, 40) || !GetFileInformationByHandleEx(h, 1, std, 24) || !GetFileInformationByHandle(h, id)) return "error:" + Marshal.GetLastWin32Error();
      if ((BitConverter.ToUInt32(basic, 32) & 0x400) != 0) return "error:reparse";
      // An inactive or recreated journal makes USNs meaningless: report none, never a stale number.
      string u = useUsn && DeviceIoControl(h, 0x000900f4, null, 0, journal, 80, out read, IntPtr.Zero) && DeviceIoControl(h, 0x000900eb, new byte[] { 2, 0, 2, 0 }, 4, usn, 1024, out read, IntPtr.Zero) ? BitConverter.ToInt64(usn, 24) + "@" + BitConverter.ToUInt64(journal, 0) : "none";
      Func<int, long> ns = (o) => (BitConverter.ToInt64(basic, o) - 116444736000000000L) * 100;
      return BitConverter.ToInt64(std, 8) + ":" + ns(16) + ":" + ns(24) + ":" + (((ulong)BitConverter.ToUInt32(id, 44) << 32) | BitConverter.ToUInt32(id, 48)) + ":" + u;
    }
  }
  static void Remove(string path) {
    using (var h = CreateFileW(path, 0x10000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (h.IsInvalid || !SetFileInformationByHandle(h, 21, BitConverter.GetBytes(0x13), 4)) throw new IOException("Cannot remove " + path + ": " + Marshal.GetLastWin32Error());
    }
  }
  public static void Run(string[] processes, bool useUsn) {
    string[] lines = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)).ReadToEnd().Split('\n');
    var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    foreach (string line in lines) {
      if (line.StartsWith("D\t")) Remove(line.Substring(2));
      else if (line.StartsWith("S\t")) output.Write(Key(line.Substring(2), useUsn) + "\n");
    }
    output.Write("--processes--\n");
    foreach (string process in processes) output.Write(process + "\n");
    output.Flush();
  }
}
'@
`;

// Removes `deletes` first, then returns each scanned file's key and (optionally) "pid|exe" lines.
function nativeState(files, { deletes = [], processes = false } = {}) {
  const list = processes
    ? "@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | ForEach-Object { '' + $_.ProcessId + '|' + $_.ExecutablePath })"
    : "@()";
  const input = [
    ...deletes.map((file) => `D\t${NodePath.toNamespacedPath(file)}`),
    ...files.map((file) => `S\t${NodePath.toNamespacedPath(file)}`),
  ];
  const lines = NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      // T3_PANELS_TEST_NO_USN lets tests exercise the journal-inactive fallback.
      `${NATIVE_STATE}[T3State]::Run(${list}, (-not $env:T3_PANELS_TEST_NO_USN))`,
    ],
    {
      input: input.join("\n"),
      encoding: "utf8",
      maxBuffer: 1 << 28,
      windowsHide: true,
      timeout: 600_000,
    },
  ).split("\n");
  const separator = lines.indexOf("--processes--");
  if (separator !== files.length)
    throw new Error("State metadata scan returned an incomplete result");
  return {
    keys: lines.slice(0, separator),
    processes: lines
      .slice(separator + 1)
      .filter(Boolean)
      .map((line) => ({
        pid: Number(line.split("|")[0]),
        path: line.slice(line.indexOf("|") + 1),
      })),
  };
}

function removeTree(directory) {
  const files = NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => NodePath.join(entry.parentPath, entry.name));
  nativeState([], { deletes: files });
  NodeFS.rmSync(directory, { recursive: true });
}

const reusable = (key) =>
  typeof key === "string" && !key.startsWith("error") && !key.endsWith(":none");
const livePath = (config, relative) => {
  const [root, ...rest] = relative.split(NodePath.sep);
  return NodePath.join(config[root], ...rest);
};
// Chromium's disposable caches: thousands of files that are slow to open right after the close.
const CACHE_DIRS = new Set([
  "Cache",
  "Code Cache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "Shared Dictionary",
]);
const disposable = (path) => {
  const parts = path.split(NodePath.sep);
  if (parts[0] !== "profile") return false;
  const rest = parts[1] === "Partitions" ? parts.slice(3) : parts.slice(1);
  return rest.length > 1 && CACHE_DIRS.has(rest[0]);
};
const exclusive = (file) =>
  NodeFS.openSync(file, NodeFS.constants.O_RDONLY | NodeFS.constants.UV_FS_O_EXLOCK);

function stateTree(config) {
  const dirs = [];
  const files = [];
  const walk = (key, relative) => {
    for (const entry of NodeFS.readdirSync(NodePath.join(config[key], relative), {
      withFileTypes: true,
    })) {
      const local = NodePath.join(relative, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`State contains a redirected link: ${local}`);
      if (entry.isDirectory()) {
        dirs.push(NodePath.join(key, local));
        walk(key, local);
      } else if (entry.isFile()) files.push(NodePath.join(key, local));
      else throw new Error(`State contains an unsupported file: ${local}`);
    }
  };
  for (const key of ["home", "profile"]) {
    noLinks(config[key]);
    dirs.push(key);
    walk(key, "");
  }
  return { dirs, files: files.sort() };
}

const CHUNK = 4 * 1024 * 1024;
let chunkBuffers;
// Writes only differing chunks, read-only; a target shared with older snapshots is queued in
// `replace`, never written. While the app runs (`locked`), chunks under its byte-range locks
// (SQLite's 1 GiB lock bytes, LevelDB LOCK files, past EOF too) are skipped and the copy is
// reported partial, so the stopped copy fills them.
function syncFile(input, target, replace, locked = false) {
  chunkBuffers ??= [Buffer.allocUnsafe(CHUNK), Buffer.allocUnsafe(CHUNK)];
  const [live, copy] = chunkBuffers;
  const existing = NodeFS.lstatSync(target, { throwIfNoEntry: false });
  const inPlace = existing?.isFile() && existing.nlink === 1;
  const output = inPlace
    ? target
    : NodePath.join(NodePath.dirname(target), `${NodeCrypto.randomUUID()}.tmp`);
  if (inPlace) NodeFS.chmodSync(target, 0o666);
  const descriptor = NodeFS.openSync(output, inPlace ? "r+" : "wx+");
  const digest = NodeCrypto.createHash("sha256");
  const size = NodeFS.fstatSync(input).size;
  const read = (offset) => {
    for (let attempt = 0; ; attempt++)
      try {
        return NodeFS.readSync(input, live, 0, CHUNK, offset);
      } catch (error) {
        if (!locked || error.code !== "EBUSY" || attempt >= 20) throw error;
        sleep(5);
      }
  };
  let offset = 0;
  let written = 0;
  let partial = false;
  try {
    for (let bytes; ; offset += bytes) {
      try {
        bytes = read(offset);
      } catch (error) {
        if (!locked || error.code !== "EBUSY") throw error;
        partial = true;
        if (offset >= size) break;
        bytes = Math.min(CHUNK, size - offset);
        continue;
      }
      if (bytes === 0) break;
      const chunk = live.subarray(0, bytes);
      digest.update(chunk);
      const same = () =>
        NodeFS.readSync(descriptor, copy, 0, bytes, offset) === bytes &&
        chunk.equals(copy.subarray(0, bytes));
      if (inPlace && same()) continue;
      NodeFS.writeSync(descriptor, chunk, 0, bytes, offset);
      if (!same()) throw new Error(`Copied state bytes failed verification: ${target}`);
      written += bytes;
    }
    NodeFS.ftruncateSync(descriptor, offset);
  } finally {
    NodeFS.closeSync(descriptor);
  }
  NodeFS.chmodSync(output, 0o444);
  if (existing && !inPlace) replace.push({ output, target });
  else if (!inPlace) NodeFS.renameSync(output, target);
  return { sha256: partial ? null : digest.digest("hex"), written };
}

function artifactRecord(config) {
  const files = [config.executable, ...config.artifactFiles];
  const cachePath = NodePath.join(config.root, "artifact-cache.json");
  const previous = NodeFS.existsSync(cachePath) ? readJson(cachePath) : [];
  const records = files.map((file) => {
    const stat = NodeFS.statSync(file);
    const cached = previous.find(
      (entry) => entry.path === file && entry.size === stat.size && entry.modified === stat.mtimeMs,
    );
    return cached ?? { path: file, size: stat.size, modified: stat.mtimeMs, sha256: sha256(file) };
  });
  writeJson(cachePath, records);
  return { executable: config.executable, files: records };
}

function validateArtifact(config, artifact, verifyHashes) {
  if (
    !artifact ||
    typeof artifact.executable !== "string" ||
    !NodePath.isAbsolute(artifact.executable)
  )
    throw new Error("Invalid artifact manifest");
  const expected = [
    artifact.executable,
    NodePath.join(NodePath.dirname(artifact.executable), "resources", "app.asar"),
    NodePath.join(NodePath.dirname(artifact.executable), "resources", "server.asar"),
  ];
  if (!Array.isArray(artifact.files) || artifact.files.length !== 3)
    throw new Error(
      "Artifact manifest must contain the executable and both canonical ASAR records",
    );
  for (let index = 0; index < expected.length; index++) {
    const file = artifact.files[index];
    if (
      file?.path !== expected[index] ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      !Number.isFinite(file.modified) ||
      [config.home, config.profile, config.root].some((root) => inside(root, file.path))
    )
      throw new Error("Artifact manifest has invalid or incomplete canonical records");
    noLinks(file.path);
    if (verifyHashes && (!NodeFS.existsSync(file.path) || sha256(file.path) !== file.sha256))
      throw new Error("Matching artifact hash verification failed; restore did not change state");
  }
}

function inventory(directory) {
  return treeFiles(directory).map((file) => ({
    path: file,
    sha256: sha256(NodePath.join(directory, file)),
  }));
}

function snapshotDirectory(config, id) {
  if (typeof id !== "string" || !/^\d{13}-[a-f0-9-]{36}$/.test(id))
    throw new Error("Invalid snapshot identifier");
  const directory = NodePath.join(config.root, "snapshots", id);
  noLinks(directory);
  return directory;
}

// Ownership, schema and artifact records only; no state-file hashing.
export function readSnapshotManifest(config, id, verifyArtifact = false) {
  const directory = snapshotDirectory(config, id);
  const manifest = readJson(NodePath.join(directory, "manifest.json"));
  if (
    manifest.kind !== STORE ||
    manifest.id !== id ||
    manifest.home !== config.home ||
    manifest.profile !== config.profile ||
    !["clean-exit", "manual", "pre-upgrade"].includes(manifest.reason) ||
    !Number.isSafeInteger(manifest.created) ||
    manifest.created !== Number(id.slice(0, 13))
  )
    throw new Error("Invalid snapshot ownership or manifest schema");
  validateArtifact(config, manifest.artifact, verifyArtifact);
  if (
    !Array.isArray(manifest.files) ||
    !manifest.files.some((file) => file.path.startsWith(`home${NodePath.sep}`)) ||
    !manifest.files.some((file) => file.path.startsWith(`profile${NodePath.sep}`))
  )
    throw new Error("Incomplete snapshot state inventory");
  return manifest;
}

export function validateSnapshot(config, id, verifyArtifact) {
  const manifest = readSnapshotManifest(config, id, verifyArtifact);
  const files = inventory(snapshotDirectory(config, id)).filter(
    (entry) => entry.path !== "manifest.json",
  );
  if (JSON.stringify(files) !== JSON.stringify(manifest.files))
    throw new Error("Snapshot integrity hash verification failed; restore did not change state");
  return manifest;
}

function prune(config, now) {
  const snapshots = NodePath.join(config.root, "snapshots");
  for (const id of NodeFS.readdirSync(snapshots)) {
    if (!/^\d{13}-[a-f0-9-]{36}$/.test(id)) continue;
    try {
      const manifest = readSnapshotManifest(config, id);
      // Hash only what is about to be deleted; corrupt candidates are kept and logged.
      if (manifest.reason !== "pre-upgrade" && manifest.created < now - 7 * 86_400_000) {
        validateSnapshot(config, id, false);
        removeTree(snapshotDirectory(config, id));
      }
    } catch (error) {
      noLinks(NodePath.join(config.root, "backup.log"));
      NodeFS.appendFileSync(
        NodePath.join(config.root, "backup.log"),
        `${new Date().toISOString()} Skipped invalid/corrupt/foreign snapshot ${id}: ${error.message}\n`,
      );
    }
  }
}

function linkBase(config) {
  const snapshots = NodePath.join(config.root, "snapshots");
  for (const id of NodeFS.readdirSync(snapshots)
    .filter((name) => /^\d{13}-[a-f0-9-]{36}$/.test(name))
    .sort()
    .reverse()) {
    let manifest;
    try {
      manifest = readSnapshotManifest(config, id);
    } catch {
      continue; // prune logs invalid snapshots; an unreadable one is simply never linked.
    }
    if (manifest.sources)
      return {
        directory: snapshotDirectory(config, id),
        sources: manifest.sources,
        hashes: new Map(manifest.files.map((file) => [file.path, file.sha256])),
      };
  }
}

// Safe while the app runs: shared reads only. Files unchanged since the newest snapshot are
// hard-linked from it after re-hashing; snapshot files are never written in place afterwards.
export function prepareSnapshot(config) {
  validate(config);
  // The gate keeps a manual backup from running between an install's two steps.
  const gate = activeOperations.has(config.root) ? undefined : acquireOperation(config, 150_000);
  const id = `seed-${NodeCrypto.randomUUID()}`;
  const seed = NodePath.join(config.root, id);
  try {
    // Only abandoned seeds: an install finishes with its seed within minutes.
    for (const name of NodeFS.readdirSync(config.root)) {
      const file = NodePath.join(config.root, name);
      if (
        /^seed-[a-f0-9-]{36}(\.json)?$/.test(name) &&
        NodeFS.statSync(file).birthtimeMs < Date.now() - 86_400_000
      )
        if (name.endsWith(".json")) NodeFS.unlinkSync(file);
        else removeTree(file);
    }
    noLinks(seed);
    NodeFS.mkdirSync(seed);
    const tree = stateTree(config);
    for (const dir of tree.dirs) NodeFS.mkdirSync(NodePath.join(seed, dir), { recursive: true });
    const sources = tree.files.map((file) => livePath(config, file));
    const before = nativeState(sources).keys;
    const base = linkBase(config);
    const files = {};
    // Large, recently written files (a SQLite database checkpoints at close) stay private copies,
    // so a change at close patches only its chunks instead of rewriting a linked file whole.
    const hot = (key) => {
      const [size, modified] = key.split(":").map(Number);
      return size >= 64 * 1024 * 1024 && Date.now() - modified / 1e6 < 7 * 86_400_000;
    };
    tree.files.forEach((path, index) => {
      const key = before[index];
      const target = NodePath.join(seed, path);
      const expected = base?.hashes.get(path);
      if (expected && reusable(key) && base.sources[path] === key && !hot(key)) {
        try {
          NodeFS.linkSync(NodePath.join(base.directory, path), target);
          if (sha256(target) === expected) return void (files[path] = { key, sha256: expected });
          NodeFS.rmSync(target); // rotten bytes; clearing that inode's read-only flag is harmless
        } catch {
          NodeFS.rmSync(target, { force: true }); // link limit or rotten bytes: copy the live file
        }
      }
      let input;
      try {
        input = NodeFS.openSync(sources[index], "r");
      } catch (error) {
        if (!["EBUSY", "EPERM", "EACCES", "ENOENT"].includes(error.code)) throw error;
        return void (files[path] = null); // held exclusively or deleted by the app: copied after close
      }
      try {
        const { sha256 } = syncFile(input, target, [], true);
        files[path] = { key: sha256 ? key : null, sha256 };
      } catch (cause) {
        throw new Error(`Pre-close state copy failed: ${path}`, { cause });
      } finally {
        NodeFS.closeSync(input);
      }
    });
    const after = nativeState(sources).keys;
    tree.files.forEach((path, index) => {
      if (files[path] && after[index] !== before[index]) files[path].key = null;
    });
    writeJson(`${seed}.json`, { kind: STORE, home: config.home, profile: config.profile, files });
    return id;
  } catch (error) {
    if (NodeFS.existsSync(seed)) removeTree(seed);
    throw error;
  } finally {
    if (gate) releaseOperation(config, gate.token);
  }
}

function seedExtras(seed, tree) {
  const dirs = new Set(tree.dirs);
  const files = new Set(tree.files);
  const extras = { files: [], dirs: [] };
  const walk = (relative) => {
    for (const entry of NodeFS.readdirSync(NodePath.join(seed, relative), {
      withFileTypes: true,
    })) {
      const local = NodePath.join(relative, entry.name);
      const file = NodePath.join(seed, local);
      if (entry.isDirectory()) {
        if (!dirs.has(local)) extras.dirs.push(file);
        walk(local);
      } else if (!files.has(local)) extras.files.push(file);
    }
  };
  walk("");
  return extras;
}

// Callers own operation.json across startup/backup/restore; tests use stopped disposable roots.
export function snapshotState(config, reason, now = Date.now(), seedId = undefined) {
  validate(config);
  if (!["clean-exit", "pre-upgrade", "manual"].includes(reason))
    throw new Error("Unknown snapshot reason");
  assertStopped(config);
  const id = `${now}-${NodeCrypto.randomUUID()}`;
  seedId ??= prepareSnapshot(config);
  if (!/^seed-[a-f0-9-]{36}$/.test(seedId)) throw new Error("Invalid snapshot seed");
  // Failed seeds are never published/restorable; prepare removes them after a day.
  const seed = NodePath.join(config.root, seedId);
  noLinks(seed);
  const record = readJson(`${seed}.json`);
  if (record.kind !== STORE || record.home !== config.home || record.profile !== config.profile)
    throw new Error("Snapshot seed belongs to different owned roots");
  const tree = stateTree(config);
  const sources = tree.files.map((file) => livePath(config, file));
  // Hold every non-cache file exclusively before reading any, as the whole-tree copy did.
  const held = new Map();
  try {
    let current;
    try {
      for (const [index, path] of tree.files.entries())
        if (!disposable(path)) {
          current = path;
          const descriptor = exclusive(sources[index]);
          if (held.size < 6000) held.set(index, descriptor);
          else NodeFS.closeSync(descriptor); // CRT descriptor limit: proven here, reopened if copied
        }
    } catch (cause) {
      throw new Error(
        `Exclusive stopped-state copy failed: ${current}. See backup.log for the filesystem error.`,
        { cause },
      );
    }
    // Leftovers from the pre-close copy (files the app deleted while closing) go first.
    const extras = seedExtras(seed, tree);
    const scan = nativeState(sources, { deletes: extras.files, processes: true });
    for (const dir of extras.dirs.reverse()) NodeFS.rmSync(dir, { recursive: true, force: true });
    const slot = NodePath.dirname(config.executable);
    if (
      scan.processes.some(
        ({ pid, path }) =>
          pid !== process.pid &&
          (inside(config.home, path) || inside(config.profile, path) || inside(slot, path)),
      )
    )
      throw new Error(
        "A process is running from the installed slot or a state root; state has not been copied",
      );
    for (const dir of tree.dirs) NodeFS.mkdirSync(NodePath.join(seed, dir), { recursive: true });
    const files = [];
    const keys = {};
    const written = { files: 0, bytes: 0 };
    const replace = [];
    tree.files.forEach((path, index) => {
      const key = scan.keys[index];
      if (key.startsWith("error"))
        throw new Error(`State file metadata is unreadable (${key}): ${path}`);
      keys[path] = key;
      const seeded = record.files[path];
      const target = NodePath.join(seed, path);
      if (reusable(key) && seeded?.key === key && NodeFS.existsSync(target))
        return void files.push({ path, sha256: seeded.sha256 });
      let input = held.get(index);
      let result;
      try {
        input ??= exclusive(sources[index]);
        result = syncFile(input, target, replace);
      } catch (cause) {
        throw new Error(
          `Exclusive stopped-state copy failed: ${path}. See backup.log for the filesystem error.`,
          { cause },
        );
      } finally {
        if (!held.has(index) && input !== undefined) NodeFS.closeSync(input);
      }
      files.push({ path, sha256: result.sha256 });
      written.files++;
      written.bytes += result.written;
    });
    // Caches were not held, so prove no file moved, by USN too, while the changed ones copied.
    const settled = nativeState(sources, { deletes: replace.map(({ target }) => target) }).keys;
    const moved = settled.findIndex((key, index) => key !== scan.keys[index]);
    if (JSON.stringify(stateTree(config)) !== JSON.stringify(tree) || moved >= 0)
      throw new Error(
        `State changed during the stopped snapshot; it was not published: ${tree.files[moved] ?? "file list"} ${scan.keys[moved] ?? ""} -> ${settled[moved] ?? ""}`,
      );
    for (const { output, target } of replace) NodeFS.renameSync(output, target);
    const manifest = {
      kind: STORE,
      id,
      created: now,
      reason,
      home: config.home,
      profile: config.profile,
      artifact: artifactRecord(config),
      files,
      sources: keys,
      written,
    };
    writeJson(NodePath.join(seed, "manifest.json"), manifest);
    NodeFS.renameSync(seed, snapshotDirectory(config, id));
    NodeFS.unlinkSync(`${seed}.json`);
    prune(config, now);
    return manifest;
  } finally {
    for (const descriptor of held.values()) NodeFS.closeSync(descriptor);
  }
}

export function restoreState(config, id, options = {}) {
  validate(config);
  const journalPath = NodePath.join(config.root, "restore-intent.json");
  let deploymentJournal;
  if (options.deploymentToken !== undefined) {
    if (!NodeFS.existsSync(journalPath)) throw new Error("Missing deployment recovery journal");
    deploymentJournal = restoreJournal(config, { deploymentToken: options.deploymentToken });
    if (!activeOperations.has(config.root))
      throw new Error("Deployment restore exchange requires the active backup operation gate");
  } else if (NodeFS.existsSync(journalPath))
    throw new Error("Incomplete restore requires CTO recovery");
  let manifest;
  if (options.launchArtifact !== undefined) {
    validateArtifact(config, options.launchArtifact, true);
    if (config.executable !== options.launchArtifact.executable)
      throw new Error("Restored state requires the matching launch artifact");
    manifest = validateSnapshot(config, id, true);
    if (
      options.launchArtifact.files.some(
        (file, index) =>
          file.size !== manifest.artifact.files[index].size ||
          file.sha256 !== manifest.artifact.files[index].sha256,
      )
    )
      throw new Error("Launch artifact must exactly match the immutable snapshot artifact");
  }
  assertStopped(config);
  const directory = snapshotDirectory(config, id);
  manifest ??= validateSnapshot(config, id, true);
  const artifact = options.launchArtifact ?? manifest.artifact;
  const recovery = NodePath.join(
    config.root,
    "recovery",
    `${Date.now()}-${NodeCrypto.randomUUID()}`,
  );
  noLinks(recovery);
  NodeFS.mkdirSync(recovery);
  // Copy to staging and prove all current files unlocked before any rename.
  const staging = NodePath.join(recovery, "restored");
  NodeFS.cpSync(directory, staging, { recursive: true, dereference: false });
  // Snapshot files are read-only; the restored state must be writable again.
  for (const entry of NodeFS.readdirSync(staging, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) NodeFS.chmodSync(NodePath.join(entry.parentPath, entry.name), 0o666);
  exclusiveCheck([config.home, config.profile]);
  const moved = [];
  const installed = [];
  if (NodeFS.existsSync(journalPath)) {
    if (options.deploymentToken === undefined)
      throw new Error("Incomplete restore requires CTO recovery");
    restoreJournal(config, { deploymentToken: options.deploymentToken });
  }
  const journal = {
    home: config.home,
    profile: config.profile,
    id,
    recovery,
    token: activeOperations.get(config.root)?.token || NodeCrypto.randomUUID(),
    artifact,
    phase: "before-swap",
  };
  writeJson(journalPath, journal);
  try {
    for (const key of ["home", "profile"]) {
      NodeFS.renameSync(config[key], NodePath.join(recovery, key));
      moved.push(key);
      writeJson(journalPath, { ...journal, phase: `preserved-${key}` });
    }
    for (const key of ["home", "profile"]) {
      NodeFS.renameSync(NodePath.join(staging, key), config[key]);
      installed.push(key);
      writeJson(journalPath, { ...journal, phase: `installed-${key}` });
    }
    writeJson(journalPath, { ...journal, phase: "awaiting-launch" });
  } catch (cause) {
    for (const key of installed.reverse())
      NodeFS.renameSync(config[key], NodePath.join(staging, key));
    for (const key of moved.reverse()) NodeFS.renameSync(NodePath.join(recovery, key), config[key]);
    if (deploymentJournal) writeJson(journalPath, deploymentJournal);
    else NodeFS.unlinkSync(journalPath);
    throw new Error("Restore failed; original roots were returned", { cause });
  }
  return { executable: artifact.executable, artifact, recovery };
}

export function recordFailure(config, error, { alert = true } = {}) {
  const message = error instanceof Error ? error.stack : String(error);
  noLinks(NodePath.join(config.root, "backup.log"));
  NodeFS.appendFileSync(
    NodePath.join(config.root, "backup.log"),
    `${new Date().toISOString()} ${message}\n${error?.cause?.stderr?.toString() ?? ""}\n`,
  );
  if (!alert) return;
  writeJson(NodePath.join(config.root, "last-error.json"), {
    created: new Date().toISOString(),
    message:
      "The last fork backup or restore could not complete. See backup.log in the backup folder.",
  });
}
