// T3 Panels fork suite: runs only the fork's tests, each package with its own Vite+ runner.
// The lists are hard-coded so a port sees what is covered; docs/fork/FEATURES.md explains them.
// A listed fork case name that matches no test fails its group, so renames get noticed.
// --known-env-failures is for Windows environments with the failures in KNOWN_ENV_FAILURES.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const IDLE_LIMIT_MS = 10 * 60 * 1000;
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime.
const isWindows = process.platform === "win32";

const KNOWN_ENV_FAILURES = [
  // Windows symlink EPERM on this machine; fails without the fork too.
  {
    file: "apps/server/src/environment/ServerEnvironment.test.ts",
    name: "publishes proven install ownership only for manually updated servers",
  },
  // Fails only when the checkout has a repository-root .env (Clerk useAuth outside ClerkProvider).
  {
    file: "apps/web/src/components/desktop/DesktopAppActivationCoordinator.browser.test.tsx",
    name: "resolves durable native targets before changing panels",
  },
];

// forkFiles: test files fork commits created. upstreamWhole: upstream test files run in full.
// upstreamFiltered: upstream test files run with -t on the fork's case names.
// Upstream test files the fork touched without adding a case are listed in FEATURES.md.
const GROUPS = [
  {
    name: "apps/server",
    cwd: "apps/server",
    args: ["test", "run"],
    forkFiles: [
      "src/orchestration-v2/ShellStream.scheduledRuns.test.ts",
      "src/scheduledTasks/ScheduledRunOwnership.test.ts",
      // Port check: run history reads `scheduled-task-message:<taskId>:` message ids.
      "src/scheduledTasks/ScheduledTaskRunHistory.test.ts",
      // Port checks 1-3: launch id format, the hinted receipts index, the rank mirror.
      "src/scheduledTasks/scheduledRunOwnershipSql.test.ts",
      "src/scheduledTasks/scheduledTaskDelete.test.ts",
      // .26 auto-settle: eligibility rules and the reactor.
      "src/scheduledTasks/ScheduledRunSettle.test.ts",
      "src/scheduledTasks/ScheduledRunSettleReactor.test.ts",
    ],
    upstreamWhole: [
      // Part A port check (capability flags); also holds a known Windows failure.
      "src/environment/ServerEnvironment.test.ts",
    ],
    upstreamFiltered: {
      "src/mcp/OrchestratorMcpService.test.ts": [
        "delete_scheduled_task with the switch off archives nothing",
        "delete_scheduled_task reports a failed archive as an orchestration error",
        "a run deleting its own task keeps its own thread and archives the others",
        "unbinds into fresh sessions in one call",
      ],
      // Part A port check.
      "src/mcp/OrchestratorMcpToolkit.integration.test.ts": [
        "schedule_task",
        "a prompt-only edit from a differently configured caller keeps the task's target",
      ],
      "src/orchestration-v2/ProjectionStore.test.ts": [
        "older-settled pages and counts skip owned runs only when asked",
      ],
      // Port check 1: the coupling assertion on the thread.create receipt.
      "src/orchestration-v2/ThreadLaunchService.test.ts": ["replays a server-allocated launch"],
      // Starred sub-agents: fork assertions inside upstream cases.
      "src/orchestration-v2/ShellStream.test.ts": [
        "drops idle leaf children but keeps live ones and the middle of nested chains",
      ],
      "src/orchestration-v2/runtimeLayer.test.ts": [
        "applies lifecycle commands idempotently and emits archive/removal shell deltas",
      ],
      "src/ws.test.ts": [
        "shell snapshots omit idle children and older settled threads only on request",
      ],
      // Port check 5 (S3 reservation tests) and the kept table.
      "src/scheduledTasks/ScheduledTaskService.test.ts": [
        "a first run's bind records the chat as kept",
        "the kept table exists before the first scheduler write",
        "clearThread unbinds a bound task",
        "a delete while a run is launching is refused and changes nothing",
        "a run cannot start while delete holds the slot",
        "after a failed archive and a restart, deleting again archives the rest",
        "deleting task a never archives task a:1's runs",
        "deleting a task never archives a run in the chat list (.30)",
        "deleteForThread archives the removed task's runs and logs a failure",
        "with the switch off, delete archives nothing",
      ],
    },
  },
  {
    name: "apps/web (unit)",
    cwd: "apps/web",
    args: ["test", "run", "--project", "unit"],
    forkFiles: [
      "src/crashLog/crashRecord.test.ts",
      "src/lineageTimes/agentStartedAgo.test.ts",
      "src/markdownReading/markdownLinks.test.ts",
      "src/newChatLink/openNewChat.test.ts",
      "src/popOut/openInPopOut.test.ts",
      "src/popOut/popOutBridge.test.ts",
      "src/popOut/popOutStorage.test.ts",
      "src/scheduledSection/reloadTriggers.test.ts",
      "src/scheduledSection/runChatListMenu.test.ts",
      "src/scheduledSection/runOwnership.test.ts",
      "src/scheduledSection/scheduledModes.test.ts",
      "src/wordCount/wordCountLabel.test.ts",
      "src/scheduledSection/scheduledNotificationGate.test.ts",
      "src/scheduledSection/scheduledSection.logic.test.ts",
      "src/scheduledSection/scheduledVisibility.test.ts",
      "src/scheduledSection/taskEditor.logic.test.ts",
      "src/sessionPanels/clickModel.test.ts",
      "src/sessionPanels/layout.test.ts",
      "src/sessionPanels/settingsSearchItems.test.ts",
      "src/sessionPanels/store.test.ts",
      "src/starredSubagents/starredSubagents.test.ts",
      "src/upstreamRelease/upstreamRelease.test.ts",
    ],
    upstreamWhole: [
      // Native conversation links and new-chat links; nearly every case is the fork's.
      "src/desktopAppActivation.test.ts",
    ],
    upstreamFiltered: {
      "src/components/threadActionMenu.logic.test.ts": [
        "labels the pin item",
        "puts Open in new window first and keeps it enabled without operate",
        "leaves out the items that navigate away when navigation is not allowed",
      ],
      "src/hooks/showThreadUndoNotice.test.ts": [
        "summarizes with a label in place of the verb and still groups by action",
      ],
      "src/hooks/useHandleNewThread.test.ts": [
        "freshDraft skips an empty stored draft for the project",
        "freshDraft skips the empty draft the current route shows",
        "two concurrent freshDraft calls give two draft ids",
      ],
      "src/hooks/useThreadActions.undo.test.ts": [
        "says a starred sub-agent was unstarred when settling or unpinning it",
      ],
    },
  },
  {
    name: "apps/web (browser)",
    cwd: "apps/web",
    args: ["test", "run", "--project", "browser"],
    forkFiles: [
      "src/components/RightPanelSheet.browser.test.tsx",
      "src/components/RightPanelTitlebar.browser.test.tsx",
      "src/components/desktop/DesktopAppActivationCoordinator.browser.test.tsx",
      "src/crashLog/RootCrashLog.browser.test.tsx",
      "src/markdownReading/openMarkdownLink.browser.test.tsx",
      "src/popOut/PopOutMenus.browser.test.tsx",
      "src/popOut/PopOutMode.browser.test.tsx",
      // Port checks 6-7 (W2 reload, W3b menu) live here too.
      "src/scheduledSection/ScheduledSection.browser.test.tsx",
      "src/scheduledSection/inlineEditorSpike.browser.test.tsx",
      "src/sessionPanels/PanelOverlays.browser.test.tsx",
      "src/sessionPanels/RightPanelToggle.browser.test.tsx",
      "src/sessionPanels/SessionCopyLink.browser.test.tsx",
      "src/sessionPanels/SessionPanelPrototype.browser.test.tsx",
      "src/sessionPanels/SessionPanelWorkspace.browser.test.tsx",
      "src/sessionPanels/ThreadRouteVisibility.browser.test.tsx",
      "src/starredSubagents/StarredSubagents.browser.test.tsx",
      "src/upstreamRelease/UpstreamReleaseNotice.browser.test.tsx",
    ],
    upstreamWhole: [],
    upstreamFiltered: {
      "src/components/DiffPanel.browser.test.tsx": [
        "keeps an explicit renderer's diff selection when the route names another thread",
      ],
      "src/components/Sidebar.browser.test.tsx": [
        "leaves panels untouched while they are off",
        "Ctrl-click on a search result selects it without opening or clearing the search",
        "opens a search result as a new panel",
        "marks only displayed panel tabs and follows panel focus",
        "marks no chat row Focused while a Markdown file panel is focused (.32)",
      ],
      "src/components/Sidebar.drag.browser.test.tsx": [
        "drops the dragged search result into a panel even when another selected thread comes first",
      ],
      "src/components/ThreadNotificationCoordinator.badge.browser.test.ts": [
        "a run chat stays silent for its scheduled turn and notifies for a turn the user started",
        "a kept chat stays silent for its scheduled turn after its last task is deleted",
        "a failed lookup drops a run chat's notification and logs",
        "holds a scheduled run's completion until the first ownership answer",
        "holds a scheduler candidate when the first ownership answer fails",
        "a failed task list is logged and shown in the section header",
      ],
      "src/components/chat/MessagesTimeline.browser.test.tsx": [
        "coalesces content size notifications before reading layout again for the current rows",
        // .31: the Cite bubble shows the highlighted text's word count.
        "offers Cite for text an agent sent with send_to_user",
      ],
      // .26: draft rows drag into panels.
      "src/components/sidebar/SidebarDraftBlock.browser.test.tsx": [
        "drags an unsent draft row into a session panel",
      ],
      "src/components/chat/ThreadRelationshipsControl.browser.test.tsx": [
        "shows when a Lineage agent started, keeps counting after it finishes",
        "opens a Lineage agent in session panels with",
        "ignores Ctrl on a Lineage agent while session panels are on",
        "drags a Lineage row into a panel and closes the Lineage popover as the drag starts",
        "stars a sub-agent from Lineage by pinning it, and unstars it without a confirm",
      ],
      "src/components/chat/threadContextDrag.browser.test.tsx": [
        "targets the whole panel instead of its nested composer",
      ],
      "src/components/chat/useChatShortcuts.browser.test.tsx": [
        "leaves Escape untouched when the renderer does not own global shortcuts",
      ],
      "src/components/preview/PreviewPanelShell.browser.test.tsx": [
        "returns fallback focus to its owning pane's toggle",
      ],
      "src/lib/workspaceFocus.browser.test.ts": [
        "targets only the focused session panel when visible renderers share area names",
      ],
    },
  },
  {
    name: "apps/desktop",
    cwd: "apps/desktop",
    args: ["test", "run"],
    forkFiles: [
      "scripts/stable-rollout.test.mjs",
      "scripts/state-backup.test.mjs",
      "src/app/DesktopLegacyLocalStorage.test.ts",
      "src/app/DesktopSessionLinks.test.ts",
      "src/compileCache.test.ts",
      "src/crashLog/RendererCrashLog.test.ts",
      "src/popOut/popOutPreloadBridge.test.ts",
      "src/popOut/popOutRegistry.test.ts",
      "src/popOut/popOutWindows.test.ts",
      "src/updates/DesktopUpdatePolicy.test.ts",
    ],
    upstreamWhole: [],
    upstreamFiltered: {
      "src/app/DesktopAppActivationBroker.test.ts": [
        "keeps a cold session queued until renderer and local environment readiness",
        "queues a cold session link and coalesces duplicate warm deliveries before completion",
        "two identical new-chat links while the renderer starts make two requests",
      ],
      "src/app/DesktopAppIdentity.test.ts": ["avoids the official legacy development profile"],
      "src/app/DesktopClerk.test.ts": [
        "delivers a native session through the existing activation path",
      ],
      "src/app/DesktopCliCommand.test.ts": [
        "leaves Windows PATH and global commands untouched on fork first launch",
      ],
      "src/app/DesktopEnvironment.test.ts": [
        "honors an explicit disposable home in both desktop modes",
      ],
      "src/app/DesktopUserData.test.ts": [
        "isolates the fork profile without copying official credentials",
      ],
      "src/ipc/DesktopIpc.test.ts": [
        "answers a registered pop-out's top frame on allowlisted channels only",
      ],
      "src/window/DesktopWindow.test.ts": [
        "delivers menu actions and capture events to the main window while a pop-out has focus",
      ],
    },
  },
  {
    name: "packages/contracts",
    cwd: "packages/contracts",
    args: ["test", "run", "--config", "../../vite.config.ts", "--dir", "."],
    forkFiles: ["src/newChatLink.test.ts", "src/scheduledRunOwnership.test.ts"],
    upstreamWhole: [],
    upstreamFiltered: {},
  },
  {
    name: "packages/client-runtime",
    cwd: "packages/client-runtime",
    args: ["test", "run"],
    forkFiles: [],
    upstreamWhole: [],
    upstreamFiltered: {
      // Port check 6: shell resume and reloadRequests.
      "src/state/shell-sync.test.ts": [
        "reloadEnvironmentShell drops the resume origin and bumps the generation",
      ],
    },
  },
  {
    name: "packages/shared",
    cwd: "packages/shared",
    args: ["test", "run", "--config", "../../vite.config.ts", "--dir", "."],
    forkFiles: [],
    upstreamWhole: [],
    upstreamFiltered: { "src/threadLinks.test.ts": ["fork thread transport"] },
  },
  {
    name: "scripts",
    cwd: "scripts",
    args: ["test", "run", "--config", "../vite.config.ts", "--dir", "."],
    forkFiles: [],
    upstreamWhole: [],
    upstreamFiltered: {
      "build-desktop-artifact.test.ts": [
        "isolates Windows Panels identity and never embeds an upstream or mock update feed",
      ],
    },
  },
];

// Windows cannot spawn the vp.cmd shim without a shell, which would mangle the -t regex.
// Run Vite+'s JS entry with this Node, as scripts/check-changed-command.ts does.
const vpCommand = (args) =>
  isWindows
    ? [process.execPath, [NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")), ...args]]
    : ["vp", args];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const parseArgs = (argv) => {
  const options = { knownEnvFailures: false, group: undefined };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--known-env-failures") options.knownEnvFailures = true;
    else if (arg === "--group") options.group = argv[++index];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
};

const formatDuration = (ms) => {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

const runVitest = (cwd, args, reportPath) =>
  new Promise((resolve) => {
    const [command, commandArgs] = vpCommand([
      ...args,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${reportPath}`,
    ]);
    const child = NodeChildProcess.spawn(command, commandArgs, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let lastOutput = Date.now();
    let hung = false;
    const onData = (stream) => (chunk) => {
      lastOutput = Date.now();
      stream.write(chunk);
    };
    child.stdout.on("data", onData(process.stdout));
    child.stderr.on("data", onData(process.stderr));
    const watchdog = setInterval(() => {
      if (Date.now() - lastOutput < IDLE_LIMIT_MS) return;
      hung = true;
      console.error(`\n[fork-suite] no output for 10 minutes; killing PID ${child.pid}`);
      if (isWindows) {
        NodeChildProcess.spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
      } else {
        child.kill("SIGKILL");
      }
    }, 30_000);
    child.on("close", (code) => {
      clearInterval(watchdog);
      let report = null;
      try {
        report = JSON.parse(NodeFS.readFileSync(reportPath, "utf8"));
      } catch {
        report = null;
      }
      resolve({ code, hung, report });
    });
  });

const relativeTestPath = (absolute) =>
  NodePath.relative(root, absolute).split(NodePath.sep).join("/").replaceAll("\\", "/");

// Turns one Vitest run into passed counts and failures; `expectedNames` checks the -t filter
// still reaches every listed fork case.
const evaluateRun = (groupCwd, run, expectedNames) => {
  const failures = [];
  let passed = 0;
  if (run.hung) failures.push({ file: groupCwd, name: "hung: no output for 10 minutes" });
  if (!run.report) {
    failures.push({ file: groupCwd, name: `no test report (exit ${run.code})` });
    return { passed, failures };
  }
  const executed = new Map();
  for (const result of run.report.testResults) {
    const file = relativeTestPath(result.name);
    const assertions = result.assertionResults ?? [];
    const failed = assertions.filter((assertion) => assertion.status === "failed");
    passed += assertions.filter((assertion) => assertion.status === "passed").length;
    for (const assertion of failed) failures.push({ file, name: assertion.fullName });
    if (result.status === "failed" && failed.length === 0) {
      failures.push({ file, name: `file failed: ${(result.message ?? "").split("\n")[0]}` });
    }
    executed.set(
      file,
      assertions
        .filter((assertion) => assertion.status === "passed" || assertion.status === "failed")
        .map((assertion) => assertion.fullName),
    );
  }
  for (const [file, names] of expectedNames) {
    const ran = executed.get(file) ?? [];
    for (const name of names) {
      if (!ran.some((fullName) => fullName.includes(name))) {
        failures.push({ file, name: `fork case not found (renamed or removed?): ${name}` });
      }
    }
  }
  if (run.code !== 0 && failures.length === 0) {
    failures.push({ file: groupCwd, name: `runner exited ${run.code} with no failed test` });
  }
  return { passed, failures };
};

const isKnown = (failure) =>
  KNOWN_ENV_FAILURES.some(
    (known) => failure.file === known.file && failure.name.includes(known.name),
  );

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  const groups = options.group ? GROUPS.filter((group) => group.name === options.group) : GROUPS;
  if (groups.length === 0) {
    throw new Error(`No group named "${options.group}". Groups: ${GROUPS.map((g) => g.name)}`);
  }

  // A missing path would make Vitest run the whole package suite, so stop before running anything.
  const missing = groups.flatMap((group) =>
    [...group.forkFiles, ...group.upstreamWhole, ...Object.keys(group.upstreamFiltered)]
      .map((file) => `${group.cwd}/${file}`)
      .filter((file) => !NodeFS.existsSync(NodePath.join(root, file))),
  );
  if (missing.length > 0) {
    console.error(`[fork-suite] missing test files, nothing run:\n  ${missing.join("\n  ")}`);
    process.exit(2);
  }

  const reportDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-suite-"));
  const started = Date.now();
  const results = [];
  try {
    for (const group of groups) {
      const groupStarted = Date.now();
      const cwd = NodePath.join(root, group.cwd);
      const runs = [];
      const whole = [...group.forkFiles, ...group.upstreamWhole];
      if (whole.length > 0) runs.push({ files: whole, names: [] });
      const filtered = Object.entries(group.upstreamFiltered);
      if (filtered.length > 0) {
        runs.push({ files: filtered.map(([file]) => file), names: filtered });
      }

      let passed = 0;
      const failures = [];
      for (const [index, run] of runs.entries()) {
        const allNames = run.names.flatMap(([, names]) => names);
        const args = [...group.args, ...run.files];
        if (allNames.length > 0) args.push("-t", allNames.map(escapeRegExp).join("|"));
        console.log(
          `\n[fork-suite] ${group.name}: ${run.files.length} file(s)` +
            (allNames.length > 0 ? `, filtered to ${allNames.length} fork case name(s)` : ""),
        );
        const reportPath = NodePath.join(reportDir, `${results.length}-${index}.json`);
        const outcome = await runVitest(cwd, args, reportPath);
        const expected = run.names.map(([file, names]) => [`${group.cwd}/${file}`, names]);
        const evaluated = evaluateRun(group.cwd, outcome, expected);
        passed += evaluated.passed;
        failures.push(...evaluated.failures);
      }

      const known = options.knownEnvFailures ? failures.filter(isKnown) : [];
      const real = failures.filter((failure) => !known.includes(failure));
      results.push({ group, passed, known, real, ms: Date.now() - groupStarted });
    }
  } finally {
    NodeFS.rmSync(reportDir, { recursive: true, force: true });
  }

  console.log("\n[fork-suite] summary");
  for (const result of results) {
    const status = result.real.length === 0 ? "PASS" : "FAIL";
    const counts = [`${result.passed} passed`];
    if (result.known.length > 0) counts.push(`${result.known.length} known (environment)`);
    if (result.real.length > 0) counts.push(`${result.real.length} failed`);
    console.log(
      `  ${status}  ${result.group.name.padEnd(24)} ${counts.join(", ").padEnd(40)} ${formatDuration(result.ms)}`,
    );
    for (const failure of result.known)
      console.log(`        known: ${failure.file} > ${failure.name}`);
    for (const failure of result.real) console.log(`        x ${failure.file} > ${failure.name}`);
  }
  const failedGroups = results.filter((result) => result.real.length > 0).length;
  console.log(
    `  ${results.length - failedGroups} of ${results.length} groups passed in ${formatDuration(Date.now() - started)}`,
  );
  process.exit(failedGroups > 0 ? 1 : 0);
};

await main();
