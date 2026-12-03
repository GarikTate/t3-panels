import "../index.css";
import { createBrowserHistory, createMemoryHistory } from "@tanstack/react-router";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2Run,
  type ScheduledTask,
  type ScheduledTaskRunThread,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// The routes code-split these; loading them with the file keeps their cold compile off the first test.
import "../components/ThreadRouteView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { startMainAppLocationTracking } from "~/components/sidebar/mainAppLocation";
import { emptyLayout } from "~/sessionPanels/layout";
import { SESSION_PANEL_STORAGE_KEY, sessionPanelStore } from "~/sessionPanels/store";
import { STARRED_SUBAGENTS_COLLAPSED_KEY } from "~/starredSubagents/starredSubagents";
import { readThreadShell } from "~/state/entities";
import { readEnvironment } from "~/state/environments";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentShell } from "~/state/shell";
import {
  chatListRequests,
  delayScheduledRunOwnership,
  dispatchedCommands,
  dropConnection,
  emitScheduledTasks,
  emitShellSnapshot,
  emitThreadRemoved,
  ENVIRONMENT_ID,
  failScheduledRunOwnership,
  failScheduledTaskRunThreads,
  failScheduledTaskWrite,
  holdScheduledTaskWrites,
  installFakeEnvironment,
  PROJECT_ID,
  restoreConnection,
  runningRun,
  scheduledTask,
  scheduledTaskRunThreadCalls,
  scheduledTaskWrites,
  setChatListScheduledRuns,
  setKeptScheduledRuns,
  setScheduledFeature,
  setScheduledTaskRunThreads,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import { act, render } from "../../test/render";
import { SESSION_PANEL_DROP_EVENT } from "../components/chat/threadContextDrag";
import { lastKnownScheduledKey } from "./lastKnownScheduled";
import { runOwnershipFor } from "./runOwnership";
import {
  SCHEDULED_SECTION_EXPANDED_KEY,
  SCHEDULED_TASK_OPEN_KEY,
  scheduledTaskPath,
} from "./scheduledSection.logic";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const weekday = scheduledTask({
  id: ScheduledTaskId.make("task-weekday"),
  title: "Weekly team meeting agenda",
  schedule: { type: "fixed_time", timeOfDay: "20:00", weekdays: [1, 2, 3, 4, 5] },
});
const paused = scheduledTask({
  id: ScheduledTaskId.make("task-paused"),
  title: "Reminder: review demo notes",
  enabled: false,
});

async function setup() {
  await page.viewport(1400, 1000);
  appAtomRegistry.reset();
  window.localStorage.removeItem(SCHEDULED_SECTION_EXPANDED_KEY);
  window.localStorage.removeItem(SCHEDULED_TASK_OPEN_KEY);
  window.localStorage.removeItem(STARRED_SUBAGENTS_COLLAPSED_KEY);
  window.localStorage.removeItem(SESSION_PANEL_STORAGE_KEY);
  window.localStorage.removeItem("t3code:sidebar:settled-expanded");
  window.localStorage.removeItem(lastKnownScheduledKey(ENVIRONMENT_ID));
  sessionPanelStore.setState({ enabled: false, linkMode: "newpanel", layout: emptyLayout() });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    // Schedule labels follow the Time format setting; these cases read 24-hour times.
    timestampFormat: "24-hour",
  });
}

async function mountApp(
  threadId: FakeThread["id"],
  history = createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
) {
  const router = getRouter(history);
  await router.load();
  return { router, screen: await render(<AppRoot router={router} />, { router: false }) };
}

/**
 * A browser history on the test frame's own URL, put back on dispose. Memory history never asks
 * blockers about back (only push and replace), so browser back needs the real thing.
 */
function frameHistory(threadId: FakeThread["id"]) {
  const start = window.location.href;
  window.history.replaceState(null, "", `/${ENVIRONMENT_ID}/${threadId}`);
  const history = createBrowserHistory();
  return {
    history,
    [Symbol.dispose]() {
      history.destroy();
      window.history.replaceState(null, "", start);
    },
  };
}

/** The task page; its own dialogs portal outside it. */
const taskModal = () => page.getByRole("dialog", { name: "Scheduled task" });

it("lists scheduled tasks in a collapsed section that remembers being opened", async () => {
  await setup();
  const thread = threadWithHistory("sched-home", 1);
  using _environment = installFakeEnvironment([thread], {
    scheduledTasks: [weekday, paused],
    scheduledRunOwnership: {},
  });
  const { router, screen: mounted } = await mountApp(thread.id);
  await using screen = mounted;
  const toggle = screen.getByTestId("sidebar-scheduled-toggle");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  // The count; the label beside it opens the full list.
  await expect.element(toggle).toHaveTextContent("2");
  await toggle.click();
  await expect.element(screen.getByRole("link", { name: new RegExp(weekday.title) })).toBeVisible();
  await expect.element(screen.getByText("Weekdays at 20:00")).toBeVisible();
  await screen.getByText("Archived · 1").click();
  await expect.element(screen.getByText("Paused")).toBeVisible();
  expect(window.localStorage.getItem(SCHEDULED_SECTION_EXPANDED_KEY)).toBe("true");
  await screen.getByRole("button", { name: "New scheduled task" }).click();
  // Dialogs portal outside the render container, so they are found on the page.
  await expect.element(page.getByRole("heading", { name: "New task" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("heading", { name: "New task" })).not.toBeInTheDocument();
  await screen.getByRole("link", { name: new RegExp(weekday.title) }).click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/scheduled/${ENVIRONMENT_ID}/task-weekday`),
  );
  await expect.element(page.getByRole("heading", { name: weekday.title })).toBeVisible();
  await router.navigate(scheduledTaskPath(ENVIRONMENT_ID, "task-gone"));
  await expect.element(page.getByText("This task no longer exists.")).toBeVisible();
  // The page follows the live task list.
  await emitScheduledTasks([
    weekday,
    paused,
    scheduledTask({ id: ScheduledTaskId.make("task-gone"), title: "Back again" }),
  ]);
  await expect.element(page.getByRole("heading", { name: "Back again" })).toBeVisible();
  await expect.element(page.getByText("This task no longer exists.")).not.toBeInTheDocument();
});

/** Ends the thread's last run with this status at that time. */
function completedAt(
  thread: FakeThread,
  iso: string,
  status: OrchestrationV2Run["status"] = "completed",
): FakeThread {
  const last = thread.runs.at(-1)!;
  return {
    ...thread,
    runs: [...thread.runs.slice(0, -1), { ...last, status, completedAt: DateTime.makeUnsafe(iso) }],
  };
}

/** Appends a newer run, such as a manual follow-up in the same chat, that completed at that time. */
function withCompletedRun(thread: FakeThread, runId: string, iso: string): FakeThread {
  const last = thread.runs.at(-1)!;
  return {
    ...thread,
    runs: [
      ...thread.runs,
      {
        ...last,
        id: RunId.make(runId),
        ordinal: last.ordinal + 1,
        status: "completed",
        completedAt: DateTime.makeUnsafe(iso),
      },
    ],
  };
}

const runHome = threadWithHistory("sched-home", 1);
const tRun3: FakeThread = {
  ...threadWithHistory("t-run-3", 1),
  runs: [runningRun(ThreadId.make("t-run-3"), "t-run-3-run-0", 1, "t-run-3-user-0")],
};
// Completed after its last visit, so unread.
const tRun1 = completedAt(threadWithHistory("t-run-1", 1), "2026-11-12T20:05:00.000Z");
// Failed, then visited.
const tRun2: FakeThread = {
  ...completedAt(threadWithHistory("t-run-2", 1), "2026-11-11T20:05:00.000Z", "failed"),
  lastVisitedAt: "2026-11-11T21:00:00.000Z",
};

function runFixture(
  thread: FakeThread,
  lastRunAt: string,
  status: ScheduledTaskRunThread["status"],
  unread: boolean,
): ScheduledTaskRunThread {
  return {
    threadId: thread.id,
    title: thread.title,
    createdAt: lastRunAt,
    lastRunAt,
    runId: thread.runs.at(-1)!.id,
    status,
    unread,
    archived: false,
  };
}

// Newest first, as the server returns them.
const runFixtures = [
  runFixture(tRun3, "2026-11-13T20:03:00.000Z", "running", false),
  runFixture(tRun1, "2026-11-12T20:03:00.000Z", "succeeded", true),
  runFixture(tRun2, "2026-11-11T20:03:00.000Z", "failed", false),
];
const weekdayWithRuns = { ...weekday, runCount: 3, lastRunAt: "2026-11-13T20:03:00.000Z" };

function desktop() {
  const previous = window.desktopBridge;
  const menu = vi.fn().mockResolvedValue(null);
  window.desktopBridge = {
    ...previous,
    onMenuAction: () => () => {},
    getWindowZoomFactor: () => 1,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    showContextMenu: menu,
  } as NonNullable<typeof window.desktopBridge>;
  return {
    menu,
    [Symbol.dispose]() {
      if (previous) window.desktopBridge = previous;
      else delete window.desktopBridge;
      sessionPanelStore.setState({ enabled: false });
      window.localStorage.removeItem(SESSION_PANEL_STORAGE_KEY);
    },
  };
}

it("opens a task page over the chat with details and a new-thread history that follows its chats", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome, tRun3, tRun1, tRun2], {
    scheduledTasks: [weekdayWithRuns],
    scheduledRunOwnership: {},
    scheduledTaskRunThreads: { [weekday.id]: runFixtures },
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await screen.getByTestId("sidebar-scheduled-toggle").click();
  await screen.getByRole("link", { name: new RegExp(weekday.title) }).click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/scheduled/${ENVIRONMENT_ID}/task-weekday`),
  );
  await expect.element(page.getByRole("heading", { name: weekday.title })).toBeVisible();
  await expect.element(page.getByLabelText("Prompt")).toHaveValue(weekday.prompt);
  const runs = page.getByTestId("scheduled-run");
  await vi.waitFor(() =>
    expect(runs.elements().map((row) => row.textContent)).toEqual([
      expect.stringContaining("Running"),
      expect.stringContaining("Succeeded"),
      expect.stringContaining("Failed"),
    ]),
  );
  expect(runs.nth(1).getByLabelText("Unread").elements()).toHaveLength(1);
  expect(runs.nth(2).getByLabelText("Unread").elements()).toHaveLength(0);
  // The scheduled run finishes; the task record does not change (the scheduler marks it at dispatch).
  const callsBefore = scheduledTaskRunThreadCalls().length;
  const done = completedAt(tRun3, "2026-11-13T20:10:00.000Z");
  await emitShellSnapshot([runHome, done, tRun1, tRun2]);
  await expect.element(runs.first()).toMatchTextContent("Succeeded");
  expect(runs.first().getByLabelText("Unread").elements()).toHaveLength(1);
  expect(scheduledTaskRunThreadCalls().length).toBe(callsBefore);
  // A manual follow-up runs in the same chat and finishes: the fetch-time "running" must not come back.
  const followedUp = withCompletedRun(done, "run-3-manual", "2026-11-13T21:00:00.000Z");
  await emitShellSnapshot([runHome, followedUp, tRun1, tRun2]);
  await expect.element(runs.first()).not.toMatchTextContent(/Running|Succeeded/);
  expect(runs.first().getByLabelText("Unread").elements()).toHaveLength(1);
  // A later visit clears the dot.
  await emitShellSnapshot([
    runHome,
    { ...followedUp, lastVisitedAt: "2026-11-13T22:00:00.000Z" },
    tRun1,
    tRun2,
  ]);
  await vi.waitFor(() => expect(runs.first().getByLabelText("Unread").elements()).toHaveLength(0));
  // thread.removed is sent for archive and delete alike, so a chat leaving the shell keeps its
  // row with its fetch-time values.
  await emitShellSnapshot([runHome, followedUp, tRun1]);
  await expect.element(runs.nth(2)).toMatchTextContent("Failed");
  expect(runs.elements()).toHaveLength(3);
  // It was deleted: a finished dispatch bumps runCount, and the refetched membership drops it.
  setScheduledTaskRunThreads(
    weekday.id,
    runFixtures.filter((run) => run.threadId !== tRun2.id),
  );
  await emitScheduledTasks([
    { ...weekdayWithRuns, runCount: 4, lastRunAt: "2026-11-14T20:03:00.000Z" },
  ]);
  await vi.waitFor(() => expect(scheduledTaskRunThreadCalls().length).toBeGreaterThan(callsBefore));
  await vi.waitFor(() => expect(runs.elements()).toHaveLength(2));
  await runs.first().click();
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/t-run-3`));
});

it("opens a history row in a new panel when Session links is set to New panel", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome, tRun3, tRun1, tRun2], {
    scheduledTasks: [weekdayWithRuns],
    scheduledTaskRunThreads: { [weekday.id]: runFixtures },
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(1));
  await router.navigate(scheduledTaskPath(ENVIRONMENT_ID, weekday.id));
  const runs = page.getByTestId("scheduled-run");
  // Ctrl is ignored on the task page: nothing opens and nothing navigates.
  const before = sessionPanelStore.getState().layout;
  const path = router.state.location.pathname;
  await userEvent.click(runs.nth(0), { modifiers: ["Control"] });
  expect(sessionPanelStore.getState().layout).toBe(before);
  expect(router.state.location.pathname).toBe(path);
  await runs.nth(1).click();
  await vi.waitFor(() => {
    const { layout } = sessionPanelStore.getState();
    expect(layout.groups).toHaveLength(2);
    expect(layout.groups.at(-1)!.tabs[0]!.threadRef.threadId).toBe("t-run-1");
  });
});

it("shows a one-thread task's chat as its history and closes back to the chat it opened over", async () => {
  await setup();
  const bound = threadWithHistory("sched-bound", 1);
  const empty = threadWithHistory("sched-empty", 0);
  using _environment = installFakeEnvironment([runHome, bound, empty], {
    scheduledTasks: [
      scheduledTask({
        id: ScheduledTaskId.make("task-bound"),
        title: "Daily notes",
        threadId: bound.id,
        threadMode: "continue",
      }),
      scheduledTask({
        id: ScheduledTaskId.make("task-empty"),
        title: "Empty",
        threadId: empty.id,
        threadMode: "continue",
      }),
    ],
    scheduledTaskRunThreads: {},
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  // startAppServices runs this in the app; it records the chat the page opens over.
  using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await router.navigate(scheduledTaskPath(ENVIRONMENT_ID, "task-bound"));
  // History lists every mode's runs, with the current chat pinned first (E4, J12).
  await expect.element(page.getByTestId("scheduled-run")).toMatchTextContent("Thread sched-bound");
  expect(scheduledTaskRunThreadCalls()).toEqual(["task-bound"]);
  // A never-run task bound to an empty chat shows no status at all, not "Running" or "Failed".
  await router.navigate(scheduledTaskPath(ENVIRONMENT_ID, "task-empty"));
  await expect.element(page.getByTestId("scheduled-run")).toMatchTextContent("Thread sched-empty");
  await expect
    .element(page.getByTestId("scheduled-run"))
    .not.toMatchTextContent(/Running|Succeeded|Failed|Cancelled/);
  await router.navigate(scheduledTaskPath(ENVIRONMENT_ID, "task-bound"));
  await expect.element(page.getByTestId("scheduled-run")).toMatchTextContent("Thread sched-bound");
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${runHome.id}`),
  );
});

it("keeps a task page and its unsaved edit through a reconnect, which also retries failed history (X3)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome, tRun3, tRun1, tRun2], {
    scheduledTasks: [weekdayWithRuns],
    scheduledTaskRunThreads: { [weekday.id]: runFixtures },
  });
  failScheduledTaskRunThreads("History is busy");
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await router.navigate(scheduledTaskPath(ENVIRONMENT_ID, weekday.id));
  await expect.element(page.getByText(/Could not load run history/)).toBeVisible();
  const name = page.getByLabelText("Name");
  await userEvent.type(name, " draft");
  const typed = `${weekday.title} draft`;
  await expect.element(name).toHaveValue(typed);
  // The laptop sleeps: the session closes and the reconnect waits.
  await dropConnection();
  await vi.waitFor(() =>
    expect(readEnvironment(ENVIRONMENT_ID)?.connection.phase).not.toBe("connected"),
  );
  await expect.element(name).toHaveValue(typed);
  // The last loaded task stays, with its actions off until the machine is back.
  const modal = taskModal();
  await expect.element(modal.getByRole("status")).toHaveTextContent("Not connected");
  for (const action of ["Save", "Run now", "Delete"]) {
    await expect.element(modal.getByRole("button", { name: action, exact: true })).toBeDisabled();
  }
  // The leave question cannot save either.
  await modal.getByRole("button", { name: "Close", exact: true }).click();
  const guard = page.getByRole("dialog", { name: "Unsaved changes" });
  await expect.element(guard.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await guard.getByRole("button", { name: "Keep editing" }).click();
  await expect.element(guard).not.toBeInTheDocument();
  failScheduledTaskRunThreads(null);
  restoreConnection();
  await vi.waitFor(() =>
    expect(readEnvironment(ENVIRONMENT_ID)?.connection.phase).toBe("connected"),
  );
  await vi.waitFor(() => expect(page.getByTestId("scheduled-run").elements()).toHaveLength(3));
  await expect.element(page.getByText(/Could not load run history/)).not.toBeInTheDocument();
  await expect.element(name).toHaveValue(typed);
  await expect.element(modal.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
});

it("explains when a machine cannot list run history", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [weekday] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await router.navigate(scheduledTaskPath(ENVIRONMENT_ID, weekday.id));
  await expect.element(page.getByText("History isn't available on this machine")).toBeVisible();
  expect(scheduledTaskRunThreadCalls()).toEqual([]);
  // An environment this client does not know has no such task, instead of loading forever (X3).
  await router.navigate(scheduledTaskPath(EnvironmentId.make("environment-gone"), weekday.id));
  await expect.element(page.getByText("This task no longer exists.")).toBeVisible();
});

async function openStockSettingsEditor(router: ReturnType<typeof getRouter>, taskTitle?: string) {
  await router.navigate({ to: "/settings/scheduled-tasks" });
  if (taskTitle === undefined) {
    await page.getByRole("button", { name: "New task", exact: true }).click();
    await expect.element(page.getByRole("heading", { name: "New task" })).toBeVisible();
    return;
  }
  await page.getByRole("button", { name: `Actions for ${taskTitle}` }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await expect.element(page.getByRole("heading", { name: "Edit task" })).toBeVisible();
}

it("starts a fork task on the project checkout and stock Settings still on a worktree", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], {
    scheduledTasks: [weekday],
    scheduledRunOwnership: {},
    scheduledTaskThreadModes: true,
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await screen.getByTestId("sidebar-scheduled-toggle").click();
  await screen.getByRole("button", { name: "New scheduled task" }).click();
  await expect.element(page.getByRole("heading", { name: "New task" })).toBeVisible();
  await expect
    .element(page.getByRole("combobox", { name: "Workspace" }))
    .toHaveTextContent("Use the project checkout");
  const destination = page.getByRole("combobox", { name: "Destination", exact: true });
  await expect.element(destination).toHaveTextContent("New session each run");
  await destination.click();
  await expect
    .element(page.getByRole("option", { name: "Same session (keeps memory)" }))
    .toBeVisible();
  expect(
    page.getByRole("option", { name: /fresh session/ }).elements(),
    "a new task is not offered the old fresh-session mode",
  ).toHaveLength(0);
  await userEvent.keyboard("{Escape}");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("heading", { name: "New task" })).not.toBeInTheDocument();

  await openStockSettingsEditor(router);
  await expect
    .element(page.getByRole("combobox", { name: "Workspace" }))
    .toHaveTextContent("Create a new worktree");
  await expect
    .element(page.getByRole("combobox", { name: "Destination", exact: true }))
    .toHaveTextContent("New thread each run");
});

it("moving a bound root task to another project keeps the checkout in the fork dialog only", async () => {
  await setup();
  const bound = threadWithHistory("sched-bound", 1);
  const boundRoot = scheduledTask({
    id: ScheduledTaskId.make("task-bound"),
    title: "Daily notes",
    threadId: bound.id,
    threadMode: "continue",
  });
  using _environment = installFakeEnvironment([runHome, bound], {
    scheduledTasks: [boundRoot],
    scheduledTaskRunThreads: {},
    scheduledTaskThreadModes: true,
    secondProject: true,
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  const moveToSecondProject = async () => {
    await expect
      .element(page.getByRole("combobox", { name: "Workspace" }))
      .toHaveTextContent("Use the project checkout");
    await page.getByRole("combobox", { name: "Project", exact: true }).click();
    await page.getByRole("option", { name: "second" }).click();
    await expect
      .element(page.getByRole("combobox", { name: "Project", exact: true }))
      .toHaveTextContent("second");
  };

  // The task page's inline form is the fork editor.
  await router.navigate(scheduledTaskPath(ENVIRONMENT_ID, boundRoot.id));
  await moveToSecondProject();
  await expect
    .element(page.getByRole("combobox", { name: "Workspace" }))
    .toHaveTextContent("Use the project checkout");
  await taskModal().getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(taskModal().getByText("Unsaved changes")).not.toBeInTheDocument();

  await openStockSettingsEditor(router, boundRoot.title);
  await moveToSecondProject();
  await expect
    .element(page.getByRole("combobox", { name: "Workspace" }))
    .toHaveTextContent("Create a new worktree");
});

const n8n = scheduledTask({ id: ScheduledTaskId.make("task-n8n"), title: "Check n8n" });
const listedRow = (thread: FakeThread) =>
  document.querySelector<HTMLElement>(
    `[data-thread-item="${scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id))}"]`,
  );
const remembered = (): unknown =>
  JSON.parse(window.localStorage.getItem(lastKnownScheduledKey(ENVIRONMENT_ID)) ?? "null");

it("keeps runs out of the chat list and Settled, but not out of search", async () => {
  await setup();
  const settledChat: FakeThread = { ...threadWithHistory("chat-settled", 1), settled: true };
  const run7: FakeThread = { ...threadWithHistory("run-7", 1), settled: true };
  using _environment = installFakeEnvironment([runHome, settledChat, run7], {
    scheduledTasks: [n8n],
    scheduledRunOwnership: { [run7.id]: n8n.id },
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  const settled = screen.getByTestId("sidebar-settled-shelf-toggle");
  await settled.click();
  await vi.waitFor(() => expect(listedRow(settledChat)).not.toBeNull());
  await expect.element(settled).toHaveTextContent("Settled1");
  expect(listedRow(run7)).toBeNull();
  // Starred, it is listed like any chat.
  await emitShellSnapshot([
    runHome,
    settledChat,
    { ...threadWithHistory("run-7", 1), pinned: true },
  ]);
  await vi.waitFor(() => expect(listedRow(run7)).not.toBeNull());
  // Settling unstars it (the server clears the pin), so it leaves again.
  await emitShellSnapshot([runHome, settledChat, run7]);
  await vi.waitFor(() => expect(listedRow(run7)).toBeNull());
  await expect.element(settled).toHaveTextContent("Settled1");
  const search = page.getByRole("combobox", { name: "Search threads" });
  await userEvent.fill(search, "run-7");
  await expect.element(page.getByRole("option", { name: /Thread run-7/ })).toBeVisible();
  await userEvent.fill(search, "");
  // Off is stock: the run is a settled chat again.
  await setScheduledFeature(false);
  await vi.waitFor(() => expect(listedRow(run7)).not.toBeNull());
  await expect.element(settled).toHaveTextContent("Settled2");
});

it("holds a new shell in a project with an unbound continue task until classified (D8, G9, E11)", async () => {
  await setup();
  const notes = scheduledTask({
    id: ScheduledTaskId.make("task-notes"),
    title: "Daily notes",
    threadMode: "continue",
  });
  using _environment = installFakeEnvironment([runHome], {
    scheduledTasks: [notes],
    scheduledRunOwnership: {},
  });
  const releaseFirst = delayScheduledRunOwnership();
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  // The first answer is late: the open chat stays listed meanwhile.
  await vi.waitFor(() => expect(listedRow(runHome)).not.toBeNull());
  expect(runOwnershipFor(ENVIRONMENT_ID).view().ready).toBe(false);
  releaseFirst();
  const fresh = threadWithHistory("sched-fresh", 1);
  // An answer whose request went out with the shell loaded covers it; later shells are new.
  await vi.waitFor(() => expect(runOwnershipFor(ENVIRONMENT_ID).view().isNew(fresh.id)).toBe(true));
  const release = delayScheduledRunOwnership();
  const promoted = threadWithHistory("sched-promoted", 1);
  const subagent: FakeThread = {
    ...threadWithHistory("sched-subagent", 1),
    subagentOf: runHome.id,
    pinned: true,
  };
  const draftId = DraftId.make("sched-draft");
  const drafts = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => drafts.clearDraftThread(draftId) };
  await act(() => {
    drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: promoted.id,
    });
    drafts.markDraftThreadPromoting(draftId);
  });
  await emitShellSnapshot([runHome, fresh, promoted, subagent]);
  // A manual send and a subagent cannot be scheduled runs, so they do not wait.
  await vi.waitFor(() => {
    expect(listedRow(promoted)).not.toBeNull();
    expect(listedRow(subagent)).not.toBeNull();
  });
  expect(listedRow(fresh)).toBeNull();
  // Its promotion ends before any answer: it stays listed (it was asked about, never held).
  await act(() => drafts.clearDraftThread(draftId));
  expect(listedRow(promoted)).not.toBeNull();
  release();
  await vi.waitFor(() => expect(listedRow(fresh)).not.toBeNull());
  // A failing lookup holds nothing back and says why.
  failScheduledRunOwnership("Ownership is unavailable");
  const second = threadWithHistory("sched-second", 1);
  await emitShellSnapshot([runHome, fresh, promoted, subagent, second]);
  await vi.waitFor(() => expect(listedRow(second)).not.toBeNull());
  await expect
    .element(
      screen.getByText(/^Scheduled runs could not be classified: .*Ownership is unavailable/),
    )
    .toBeVisible();
});

it("keeps runs hidden and the section shown while the machine is not connected", async () => {
  await setup();
  const run7 = threadWithHistory("run-7", 1);
  using _environment = installFakeEnvironment([runHome, run7], {
    scheduledTasks: [n8n],
    scheduledRunOwnership: { [run7.id]: n8n.id },
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  const toggle = screen.getByTestId("sidebar-scheduled-toggle");
  await expect.element(toggle).toBeVisible();
  await vi.waitFor(() => expect(runOwnershipFor(ENVIRONMENT_ID).view().ready).toBe(true));
  await vi.waitFor(() => expect(listedRow(runHome)).not.toBeNull());
  expect(listedRow(run7)).toBeNull();
  await dropConnection();
  await vi.waitFor(() =>
    expect(readEnvironment(ENVIRONMENT_ID)?.connection.phase).not.toBe("connected"),
  );
  await act(() => undefined);
  expect(toggle.query()).not.toBeNull();
  expect(listedRow(runHome)).not.toBeNull();
  expect(listedRow(run7)).toBeNull();
  restoreConnection();
  await vi.waitFor(() =>
    expect(readEnvironment(ENVIRONMENT_ID)?.connection.phase).toBe("connected"),
  );
  expect(listedRow(run7)).toBeNull();
});

it("a cold start hides the runs it remembers until the first answer, which replaces them", async () => {
  await setup();
  const run7 = threadWithHistory("run-7", 1);
  const run8 = threadWithHistory("run-8", 1);
  window.localStorage.setItem(
    lastKnownScheduledKey(ENVIRONMENT_ID),
    JSON.stringify({ featureOn: true, runs: [[run7.id, n8n.id]] }),
  );
  using _environment = installFakeEnvironment([runHome, run7, run8], {
    scheduledTasks: [n8n],
    scheduledRunOwnership: { [run8.id]: n8n.id },
  });
  const release = delayScheduledRunOwnership();
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await vi.waitFor(() => expect(listedRow(runHome)).not.toBeNull());
  expect(runOwnershipFor(ENVIRONMENT_ID).view().ready).toBe(false);
  expect(listedRow(run7)).toBeNull();
  release();
  await vi.waitFor(() => expect(runOwnershipFor(ENVIRONMENT_ID).view().ready).toBe(true));
  await vi.waitFor(() => {
    expect(listedRow(run7)).not.toBeNull();
    expect(listedRow(run8)).toBeNull();
  });
  await vi.waitFor(() =>
    expect(remembered()).toEqual({ featureOn: true, runs: [[run8.id, n8n.id]] }),
  );
  await expect.element(screen.getByTestId("sidebar-scheduled-toggle")).toBeVisible();
});

it("a run in the chat list is listed like a chat, survives a cold start, and goes back when the server says so (.30)", async () => {
  await setup();
  // run-2 is past the newest five, so only the chat list puts it in the shell.
  const runs = n8nRuns();
  window.localStorage.setItem(
    lastKnownScheduledKey(ENVIRONMENT_ID),
    JSON.stringify({ featureOn: true, runs: [["run-7", n8n.id]] }),
  );
  using _environment = installFakeEnvironment([runHome, ...runs], n8nServer(runs));
  setChatListScheduledRuns([ThreadId.make("run-7")]);
  const { screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await vi.waitFor(() => expect(listedRow(runs[6]!)).not.toBeNull());
  expect(listedRow(runs[1]!)).toBeNull();
  expect(listedRow(runs[5]!)).toBeNull();
  // A trimmed run moved in arrives through a shell reload.
  setChatListScheduledRuns([ThreadId.make("run-7"), ThreadId.make("run-2")]);
  await emitScheduledTasks([n8n]);
  await vi.waitFor(() => expect(listedRow(runs[1]!)).not.toBeNull());
  // The next cold start must not hide it before its first answer.
  await vi.waitFor(() => {
    expect(remembered()).toEqual({
      featureOn: true,
      runs: expect.arrayContaining([["run-6", n8n.id]]),
    });
    expect(remembered()).toEqual({
      featureOn: true,
      runs: expect.not.arrayContaining([["run-7", n8n.id]]),
    });
  });
  // Moved back on the server, which pushes the task list after every chat-list change.
  setChatListScheduledRuns([]);
  await emitScheduledTasks([n8n]);
  await vi.waitFor(() => {
    expect(listedRow(runs[6]!)).toBeNull();
    expect(listedRow(runs[1]!)).toBeNull();
  });
  // Both moves were the server's; the client follows and never moves a run itself.
  expect(chatListRequests()).toEqual([]);
});

it("moves threads between the chat list and their task without a restart (G8, J14)", async () => {
  await setup();
  const olderChat: FakeThread = { ...threadWithHistory("chat-older", 1), olderSettled: true };
  const runLive = threadWithHistory("run-live", 1);
  // Settled runs the shell and the older-settled pages leave out while they are runs.
  const runOld: FakeThread = { ...threadWithHistory("run-old", 1), olderSettled: true };
  const runOlder: FakeThread = { ...threadWithHistory("run-older", 1), olderSettled: true };
  using _environment = installFakeEnvironment([runHome, olderChat, runLive, runOld, runOlder], {
    scheduledTasks: [n8n],
    scheduledRunOwnership: { [runLive.id]: n8n.id, [runOld.id]: n8n.id, [runOlder.id]: n8n.id },
    shellOlderSettled: true,
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  const settled = screen.getByTestId("sidebar-settled-shelf-toggle");
  await settled.click();
  await vi.waitFor(() => expect(listedRow(olderChat)).not.toBeNull());
  await expect.element(settled).toHaveTextContent("Settled1");
  expect(listedRow(runLive)).toBeNull();
  // run-old becomes the task's chat, which keeps it: the reloaded shell counts and pages it.
  setKeptScheduledRuns([runOld.id]);
  await emitScheduledTasks([{ ...n8n, threadMode: "continue", threadId: runOld.id }]);
  await vi.waitFor(() => expect(listedRow(runOld)).not.toBeNull());
  await expect.element(settled).toHaveTextContent("Settled2");
  expect(listedRow(runLive)).toBeNull();
  // The task is deleted: its runs are chats again, the ones the shell had left out too.
  await emitScheduledTasks([]);
  await vi.waitFor(() => expect(listedRow(runLive)).not.toBeNull());
  await vi.waitFor(() => expect(listedRow(runOlder)).not.toBeNull());
  await expect.element(settled).toHaveTextContent("Settled3");
});

// The fake starts every run at this time, so runs rank by thread id, as the server breaks ties.
const RUN_AT = "2026-03-17T19:12:28.000Z";

function historyRow(
  thread: FakeThread,
  patch: Partial<ScheduledTaskRunThread> = {},
): ScheduledTaskRunThread {
  return {
    threadId: thread.id,
    title: thread.title,
    createdAt: RUN_AT,
    lastRunAt: RUN_AT,
    runId: thread.runs.at(-1)!.id,
    status: "succeeded",
    unread: false,
    archived: thread.archived === true,
    ...patch,
  };
}

/** Check n8n's runs, oldest first: run-1 archived, run-2 past the newest five, run-3 to run-7 in the shell. */
function n8nRuns(): FakeThread[] {
  return [1, 2, 3, 4, 5, 6, 7].map((index) => {
    const thread = threadWithHistory(`run-${index}`, 1);
    if (index === 1) return { ...thread, archived: true };
    if (index === 2) return { ...thread, offShell: true };
    return thread;
  });
}

function n8nServer(runs: ReadonlyArray<FakeThread>, history = runs.map((run) => historyRow(run))) {
  return {
    scheduledTasks: [n8n],
    scheduledRunOwnership: Object.fromEntries(runs.map((run) => [run.id, n8n.id])),
    scheduledTaskRunThreads: { [n8n.id]: history.toReversed() },
  };
}

const runRows = () => page.getByTestId("sidebar-scheduled-run");
const rowTitles = () =>
  runRows()
    .elements()
    .map((row) => row.textContent);

async function openTask(screen: Awaited<ReturnType<typeof mountApp>>["screen"], title: string) {
  await screen.getByTestId("sidebar-scheduled-toggle").click();
  const fold = screen.getByRole("button", { name: `Runs of ${title}` });
  await expect.element(fold).toHaveAttribute("aria-expanded", "false");
  await fold.click();
  await expect.element(fold).toHaveAttribute("aria-expanded", "true");
}

const menuIdsAt = (menu: ReturnType<typeof desktop>["menu"], index: number): string[] =>
  (menu.mock.calls.at(index)?.[0] ?? []).map((item: { id: string }) => item.id);

/** The main window's pop-out bridge, so thread menus offer "Open in new window". */
function mainPopOutWindow() {
  appAtomRegistry.set(hostEnvironmentIdAtom, ENVIRONMENT_ID);
  window.t3PopOut = {
    windowKind: "main",
    open: async () => "opened",
    setEnabled: async () => {},
    openPreviewInMain: async () => {},
    onPreviewRequest: () => () => {},
  };
  return {
    [Symbol.dispose]() {
      delete window.t3PopOut;
    },
  };
}

it("folds a task's newest five runs under it, then Show all", async () => {
  await setup();
  const runs = n8nRuns();
  using _environment = installFakeEnvironment([runHome, ...runs], n8nServer(runs));
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await openTask(screen, n8n.title);
  await vi.waitFor(() =>
    expect(rowTitles()).toEqual(
      ["run-7", "run-6", "run-5", "run-4", "run-3"].map((id) =>
        expect.stringContaining(`Thread ${id}`),
      ),
    ),
  );
  expect(window.localStorage.getItem(SCHEDULED_TASK_OPEN_KEY)).toContain(
    `${ENVIRONMENT_ID}:${n8n.id}`,
  );
  // Seven owned runs, archived ones included.
  await screen.getByRole("link", { name: "Show all 7 ›" }).click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/scheduled/${ENVIRONMENT_ID}/${n8n.id}`),
  );
});

it("opens a run with the Session links rule, Shift for the other mode and Alt for a new tab", async () => {
  await setup();
  const runs = n8nRuns();
  // Opened runs send visits; a pending one would hold later commands on these thread ids.
  using _environment = installFakeEnvironment([runHome, ...runs], {
    ...n8nServer(runs),
    acceptCommands: true,
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(1));
  await openTask(screen, n8n.title);
  await vi.waitFor(() => expect(runRows().elements()).toHaveLength(5));
  const openTabs = () =>
    sessionPanelStore
      .getState()
      .layout.groups.map((group) => group.tabs.map((tab) => tab.threadRef.threadId));
  // Session links is New panel.
  await runRows().nth(0).click();
  await vi.waitFor(() => expect(openTabs().at(-1)).toEqual(["run-7"]));
  await userEvent.click(runRows().nth(1), { modifiers: ["Shift"] });
  await vi.waitFor(() => expect(openTabs().at(-1)).toEqual(["run-6"]));
  expect(openTabs()).toHaveLength(2);
  await userEvent.click(runRows().nth(2), { modifiers: ["Alt"] });
  await vi.waitFor(() => expect(openTabs().flat()).toContain("run-5"));
  expect(openTabs()).toHaveLength(2);
  // Ctrl-click opens and selects nothing.
  const layout = sessionPanelStore.getState().layout;
  await userEvent.click(runRows().nth(3), { modifiers: ["Control"] });
  expect(sessionPanelStore.getState().layout).toBe(layout);
  expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);
});

it("marks run rows open in a panel as Focused or Visible", async () => {
  await setup();
  const runs = n8nRuns();
  using _environment = installFakeEnvironment([runHome, ...runs], {
    ...n8nServer(runs),
    acceptCommands: true,
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(1));
  await openTask(screen, n8n.title);
  await vi.waitFor(() => expect(runRows().elements()).toHaveLength(5));
  await runRows().nth(0).click();
  await runRows().nth(1).click();
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(3));
  const pills = (index: number) => runRows().nth(index).element().textContent ?? "";
  await vi.waitFor(() => {
    expect(runRows().nth(0).element().getAttribute("aria-label")).toContain("Visible in panel");
    expect(pills(0)).toContain("Visible");
    expect(runRows().nth(1).element().getAttribute("aria-label")).toContain("Focused panel");
    expect(pills(1)).toContain("Focused");
    expect(pills(2)).not.toMatch(/Focused|Visible/);
    expect(runRows().nth(2).element().getAttribute("aria-label")).toBeNull();
  });
});

/** Presses `source`, drags past the distance to `to` and releases. */
async function dragRow(source: HTMLElement, to: { x: number; y: number }) {
  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
    });
  const bounds = source.getBoundingClientRect();
  await act(() => {
    source.dispatchEvent(pointer("pointerdown", bounds.x + 10, bounds.y + 10));
    document.dispatchEvent(pointer("pointermove", to.x - 20, to.y - 20));
    document.dispatchEvent(pointer("pointermove", to.x, to.y));
    document.dispatchEvent(pointer("pointerup", to.x, to.y));
  });
}

function fakePanelDrop() {
  const panel = document.createElement("section");
  panel.dataset.sessionPanelDrop = "drop-panel";
  Object.assign(panel.style, {
    position: "fixed",
    left: "900px",
    top: "200px",
    width: "300px",
    height: "300px",
    zIndex: "100",
  });
  document.body.append(panel);
  const received: unknown[] = [];
  panel.addEventListener(SESSION_PANEL_DROP_EVENT, (event) =>
    received.push((event as CustomEvent).detail),
  );
  return { received, [Symbol.dispose]: () => panel.remove() };
}

it("drags a run row into a panel and a drop over the sidebar opens nothing", async () => {
  await setup();
  const runs = n8nRuns();
  using _environment = installFakeEnvironment([runHome, ...runs], n8nServer(runs));
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(1));
  await openTask(screen, n8n.title);
  await vi.waitFor(() => expect(runRows().elements()).toHaveLength(5));
  const layout = sessionPanelStore.getState().layout;
  const path = router.state.location.pathname;
  const scheduled = screen
    .getByTestId("sidebar-scheduled-toggle")
    .element()
    .getBoundingClientRect();
  await dragRow(runRows().nth(0).element() as HTMLElement, {
    x: scheduled.x + 20,
    y: scheduled.y + 10,
  });
  expect(sessionPanelStore.getState().layout).toBe(layout);
  expect(router.state.location.pathname).toBe(path);
  expect(chatListRequests()).toEqual([]);
  using panel = fakePanelDrop();
  await dragRow(runRows().nth(0).element() as HTMLElement, { x: 1050, y: 350 });
  expect(panel.received).toEqual([
    {
      threadRef: { environmentId: ENVIRONMENT_ID, threadId: "run-7" },
      target: { groupId: "drop-panel", side: "center" },
    },
  ]);
});

it("drags a run row onto the chat list with session panels off, and a drop on the Scheduled section does nothing (.30)", async () => {
  await setup();
  const runs = n8nRuns();
  using _environment = installFakeEnvironment([runHome, ...runs], n8nServer(runs));
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await openTask(screen, n8n.title);
  await vi.waitFor(() => expect(runRows().elements()).toHaveLength(5));
  const scheduled = screen
    .getByTestId("sidebar-scheduled-toggle")
    .element()
    .getBoundingClientRect();
  await dragRow(runRows().nth(0).element() as HTMLElement, {
    x: scheduled.x + 20,
    y: scheduled.y + 10,
  });
  expect(chatListRequests()).toEqual([]);
  const home = listedRow(runHome)!.getBoundingClientRect();
  await dragRow(runRows().nth(0).element() as HTMLElement, { x: home.x + 20, y: home.y + 10 });
  await vi.waitFor(() =>
    expect(chatListRequests()).toEqual([{ threadId: "run-7", inChatList: true }]),
  );
  await vi.waitFor(() => expect(listedRow(runs[6]!)).not.toBeNull());
  expect(document.querySelector("[data-scheduled-chat-list-over]")).toBeNull();
});

it("drags a starred sub-agent row into a panel", async () => {
  await setup();
  const helper: FakeThread = {
    ...threadWithHistory("home-helper", 1),
    subagentOf: runHome.id,
    pinned: true,
  };
  using _environment = installFakeEnvironment([runHome, helper]);
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await vi.waitFor(() => expect(listedRow(helper)).not.toBeNull());
  using panel = fakePanelDrop();
  // The sidebar's shift guard drops presses on a row that appeared under 500ms ago, so retry.
  await vi.waitFor(async () => {
    await dragRow(listedRow(helper)!, { x: 1050, y: 350 });
    expect(panel.received).not.toEqual([]);
  });
  expect(panel.received).toEqual([
    {
      threadRef: { environmentId: ENVIRONMENT_ID, threadId: helper.id },
      target: { groupId: "drop-panel", side: "center" },
    },
  ]);
});

it("shows a red row for a run waiting on approval, and its folded task row (D7)", async () => {
  await setup();
  // run-2 waits overnight while the hourly task makes five newer runs; a waiting run stays loaded.
  const runs = n8nRuns().map((run) =>
    run.id === "run-2"
      ? { ...threadWithHistory("run-2", 1), pendingRequest: "permission" as const }
      : run,
  );
  using _environment = installFakeEnvironment([runHome, ...runs], n8nServer(runs));
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  // The closed section says so too: runs never notify.
  const toggle = screen.getByTestId("sidebar-scheduled-toggle");
  await expect.element(toggle.getByLabelText("Needs attention")).toBeVisible();
  await toggle.click();
  expect(toggle.getByLabelText("Needs attention").elements()).toHaveLength(0);
  const task = screen.getByTestId("sidebar-scheduled-task");
  await expect.element(task.getByLabelText("Needs attention")).toBeVisible();
  await screen.getByRole("button", { name: `Runs of ${n8n.title}` }).click();
  await vi.waitFor(() =>
    expect(rowTitles()).toEqual(
      ["run-7", "run-6", "run-5", "run-4", "run-3", "run-2"].map((id) =>
        expect.stringContaining(`Thread ${id}`),
      ),
    ),
  );
  await expect.element(runRows().nth(5)).toMatchTextContent("Needs approval");
  expect(runRows().nth(0).getByText("Needs approval").elements()).toHaveLength(0);
});

it("right-click on a run row opens the thread menu; Star puts it in the chat list (decision 4)", async () => {
  await setup();
  const runs = n8nRuns();
  using _popOut = mainPopOutWindow();
  using _environment = installFakeEnvironment([runHome, ...runs], {
    ...n8nServer(runs),
    acceptCommands: true,
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using bridge = desktop();
  await openTask(screen, n8n.title);
  await vi.waitFor(() => expect(runRows().elements()).toHaveLength(5));
  bridge.menu.mockResolvedValueOnce("pin");
  await userEvent.click(runRows().nth(0), { button: "right" });
  await vi.waitFor(() =>
    expect(menuIdsAt(bridge.menu, -1)).toEqual(
      expect.arrayContaining([
        "open-in-new-window",
        "settle",
        "rename",
        "pin",
        "archive",
        "scheduled-run:to-chat-list",
      ]),
    ),
  );
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.pin", threadId: "run-7" }),
    ),
  );
  const starred = runs.map((run) => (run.id === "run-7" ? { ...run, pinned: true as const } : run));
  await emitShellSnapshot([runHome, ...starred]);
  await vi.waitFor(() => expect(listedRow(runs[6]!)).not.toBeNull());
  // Settling unstars it (the server clears the pin): it leaves the chat list and stays under its task.
  const settled = runs.map((run) =>
    run.id === "run-7" ? { ...run, settled: true as const } : run,
  );
  await emitShellSnapshot([runHome, ...settled]);
  await vi.waitFor(() => expect(listedRow(runs[6]!)).toBeNull());
  await expect.element(runRows().nth(0)).toMatchTextContent("Thread run-7");
});

it("Move to chat list from a run row lists and marks it; Move back to Scheduled from the chat-list row returns it (.30)", async () => {
  await setup();
  const runs = n8nRuns();
  using _environment = installFakeEnvironment([runHome, ...runs], {
    ...n8nServer(runs),
    acceptCommands: true,
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using bridge = desktop();
  await openTask(screen, n8n.title);
  await vi.waitFor(() => expect(runRows().elements()).toHaveLength(5));
  bridge.menu.mockResolvedValueOnce("scheduled-run:to-chat-list");
  await userEvent.click(runRows().nth(0), { button: "right" });
  await vi.waitFor(() =>
    expect(chatListRequests()).toEqual([{ threadId: "run-7", inChatList: true }]),
  );
  await vi.waitFor(() => expect(listedRow(runs[6]!)).not.toBeNull());
  await expect.element(runRows().nth(0).getByRole("img", { name: "In chat list" })).toBeVisible();
  bridge.menu.mockResolvedValueOnce("scheduled-run:to-scheduled");
  await userEvent.click(listedRow(runs[6]!)!.querySelector<HTMLElement>("[data-sidebar-row]")!, {
    button: "right",
  });
  await vi.waitFor(() =>
    expect(menuIdsAt(bridge.menu, -1)).toContain("scheduled-run:to-scheduled"),
  );
  await vi.waitFor(() => expect(listedRow(runs[6]!)).toBeNull());
  expect(chatListRequests()).toEqual([
    { threadId: "run-7", inChatList: true },
    { threadId: "run-7", inChatList: false },
  ]);
  await expect
    .element(runRows().nth(0).getByRole("img", { name: "In chat list" }))
    .not.toBeInTheDocument();
});

it("promotes the next run after a newest-five run is archived (K3)", async () => {
  await setup();
  const runs = n8nRuns();
  using _popOut = mainPopOutWindow();
  using _environment = installFakeEnvironment([runHome, ...runs], {
    ...n8nServer(runs),
    acceptCommands: true,
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using bridge = desktop();
  await openTask(screen, n8n.title);
  await vi.waitFor(() => expect(runRows().elements()).toHaveLength(5));
  bridge.menu.mockResolvedValueOnce("archive");
  await userEvent.click(runRows().nth(0), { button: "right" });
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.archive", threadId: "run-7" }),
    ),
  );
  // The server archives run-7, so run-2 is now among the newest five it keeps in the shell.
  const after = runs.map((run) =>
    run.id === "run-7"
      ? { ...run, archived: true as const }
      : run.id === "run-2"
        ? threadWithHistory("run-2", 1)
        : run,
  );
  setScheduledTaskRunThreads(n8n.id, after.map((run) => historyRow(run)).toReversed());
  await emitThreadRemoved(ThreadId.make("run-7"), [runHome, ...after]);
  await vi.waitFor(() =>
    expect(rowTitles()).toEqual(
      ["run-6", "run-5", "run-4", "run-3", "run-2"].map((id) =>
        expect.stringContaining(`Thread ${id}`),
      ),
    ),
  );
  await expect.element(screen.getByRole("link", { name: "Show all 7 ›" })).toBeVisible();
  // After the coalesced reload run-2 has its shell, so its row offers the thread menu.
  await vi.waitFor(() =>
    expect(readThreadShell(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("run-2")))).not.toBeNull(),
  );
  await userEvent.click(runRows().nth(4), { button: "right" });
  await vi.waitFor(() => expect(menuIdsAt(bridge.menu, -1)).toContain("open-in-new-window"));
});

it("shows a hidden run's starred sub-agent under it (G16, J8)", async () => {
  await setup();
  const runs = n8nRuns();
  const helper: FakeThread = {
    ...threadWithHistory("run-7-helper", 1),
    subagentOf: ThreadId.make("run-7"),
    pinned: true,
  };
  using _environment = installFakeEnvironment([runHome, ...runs, helper], n8nServer(runs));
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await openTask(screen, n8n.title);
  await vi.waitFor(() =>
    expect(rowTitles().slice(0, 3)).toEqual(
      ["run-7", "run-7-helper", "run-6"].map((id) => expect.stringContaining(`Thread ${id}`)),
    ),
  );
  expect(listedRow(helper)).toBeNull();
  // The run's toggle hides and shows them, as under a chat in the list.
  await screen.getByRole("button", { name: "Hide starred sub-agents" }).click();
  await vi.waitFor(() => expect(rowTitles()[1]).toContain("Thread run-6"));
  await screen.getByRole("button", { name: "Show starred sub-agents" }).click();
  await vi.waitFor(() => expect(rowTitles()[1]).toContain("Thread run-7-helper"));
});

it("lists a same-session task only while it owns an unarchived run (G11)", async () => {
  await setup();
  const notes = scheduledTask({
    id: ScheduledTaskId.make("task-notes"),
    title: "Daily notes",
    threadMode: "continue",
  });
  const lonely = scheduledTask({
    id: ScheduledTaskId.make("task-lonely"),
    title: "Weekly notes",
    threadMode: "continue",
  });
  const notesRun = threadWithHistory("notes-run", 1);
  using _environment = installFakeEnvironment([runHome, notesRun], {
    scheduledTasks: [n8n, notes, lonely],
    scheduledRunOwnership: { [notesRun.id]: notes.id },
    scheduledTaskRunThreads: { [notes.id]: [historyRow(notesRun)] },
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await screen.getByTestId("sidebar-scheduled-toggle").click();
  await expect.element(screen.getByRole("link", { name: /Daily notes/ })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /Check n8n/ })).toBeVisible();
  expect(screen.getByRole("link", { name: /Weekly notes/ }).elements()).toHaveLength(0);
  await emitThreadRemoved(notesRun.id, [runHome, { ...notesRun, archived: true }]);
  await expect.element(screen.getByRole("link", { name: /Daily notes/ })).not.toBeInTheDocument();
});

it("shows fallback rows with Open and Archive/Unarchive, and a blue dot on a folded task with an unread run (D11)", async () => {
  await setup();
  // run-6 and run-4 have no loaded shell; run-5 finished after its last visit.
  const runs = n8nRuns().map((run) =>
    run.id === "run-6" || run.id === "run-4"
      ? { ...run, offShell: true as const }
      : run.id === "run-5"
        ? completedAt(run, "2026-11-12T20:05:00.000Z")
        : run,
  );
  using _environment = installFakeEnvironment([runHome, ...runs], {
    ...n8nServer(
      runs,
      runs.map((run) =>
        run.id === "run-6" ? historyRow(run, { status: "failed", unread: true }) : historyRow(run),
      ),
    ),
    acceptCommands: true,
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using bridge = desktop();
  await screen.getByTestId("sidebar-scheduled-toggle").click();
  const task = screen.getByTestId("sidebar-scheduled-task");
  await expect.element(task.getByLabelText("Unread")).toBeVisible();
  await screen.getByRole("button", { name: `Runs of ${n8n.title}` }).click();
  await vi.waitFor(() => expect(runRows().elements()).toHaveLength(5));
  // The open task's rows carry the dots instead.
  expect(task.getByLabelText("Unread").elements()).toHaveLength(0);
  const fallback = runRows().nth(1);
  await expect.element(fallback).toMatchTextContent("Thread run-6");
  await expect.element(fallback).toMatchTextContent("Failed");
  await expect.element(fallback.getByLabelText("Unread")).toBeVisible();
  bridge.menu.mockResolvedValueOnce("archive");
  await userEvent.click(fallback, { button: "right" });
  await vi.waitFor(() =>
    expect(menuIdsAt(bridge.menu, -1)).toEqual(["open", "scheduled-run:to-chat-list", "archive"]),
  );
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.archive", threadId: "run-6" }),
    ),
  );
  // No shell event covers it; asked again, the server says archived and the row leaves.
  await vi.waitFor(() =>
    expect(rowTitles()).toEqual(
      ["run-7", "run-5", "run-4", "run-3", "run-2"].map((id) =>
        expect.stringContaining(`Thread ${id}`),
      ),
    ),
  );
  bridge.menu.mockResolvedValueOnce("open");
  await userEvent.click(runRows().nth(2), { button: "right" });
  await vi.waitFor(() =>
    expect(menuIdsAt(bridge.menu, -1)).toEqual(["open", "scheduled-run:to-chat-list", "archive"]),
  );
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/run-4`));
  // Moved to the chat list, run-2 (still with no shell) arrives through the shell reload.
  bridge.menu.mockResolvedValueOnce("scheduled-run:to-chat-list");
  await userEvent.click(runRows().nth(4), { button: "right" });
  await vi.waitFor(() =>
    expect(menuIdsAt(bridge.menu, -1)).toEqual(["open", "scheduled-run:to-chat-list", "archive"]),
  );
  await vi.waitFor(() =>
    expect(chatListRequests()).toEqual([{ threadId: "run-2", inChatList: true }]),
  );
  await vi.waitFor(() => expect(listedRow(runs[1]!)).not.toBeNull());
});

it("lists paused and finished one-offs under Archived · N", async () => {
  await setup();
  const pausedTask = scheduledTask({
    id: ScheduledTaskId.make("task-stopped"),
    title: "Stopped check",
    enabled: false,
  });
  const finished = scheduledTask({
    id: ScheduledTaskId.make("task-once"),
    title: "One-off report",
    schedule: { type: "once", runAt: "2026-11-15T10:00:00.000+00:00" },
    lastRunAt: "2026-11-15T10:00:00.000Z",
    nextRunAt: null,
  });
  // A one-off is archived once its run launches, so its run waiting on an answer is under Archived.
  const onceRun: FakeThread = {
    ...threadWithHistory("once-run", 1),
    pendingRequest: "user_input",
  };
  using _environment = installFakeEnvironment([runHome, onceRun], {
    scheduledTasks: [n8n, pausedTask, finished],
    scheduledRunOwnership: { [onceRun.id]: finished.id },
    scheduledTaskRunThreads: {},
  });
  const { screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await screen.getByTestId("sidebar-scheduled-toggle").click();
  await expect.element(screen.getByRole("link", { name: /Check n8n/ })).toBeVisible();
  const archived = screen.getByRole("button", { name: /^Archived · 2/ });
  await expect.element(archived).toHaveAttribute("aria-expanded", "false");
  await expect.element(archived.getByLabelText("Needs attention")).toBeVisible();
  expect(screen.getByRole("link", { name: /Stopped check/ }).elements()).toHaveLength(0);
  await archived.click();
  expect(archived.getByLabelText("Needs attention").elements()).toHaveLength(0);
  await expect
    .element(
      screen
        .getByTestId("sidebar-scheduled-task")
        .filter({ hasText: "One-off report" })
        .getByLabelText("Needs attention"),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("link", { name: /Stopped check/ })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /One-off report/ })).toBeVisible();
  await expect.element(screen.getByText("Paused")).toBeVisible();
  await expect.element(screen.getByText("Finished")).toBeVisible();
});

it("opens every task as a modal list from the Scheduled header", async () => {
  await setup();
  const home = threadWithHistory("sched-home", 1);
  const checkN8n = scheduledTask({
    id: ScheduledTaskId.make("task-list-n8n"),
    title: "Check n8n",
    prompt: "Look at the n8n dashboard\nand report any failed workflows",
    lastRunStatus: "succeeded",
    lastRunAt: "2026-11-15T10:00:00.000Z",
    nextRunAt: "2030-01-01T10:00:00.000Z",
  });
  const standup = scheduledTask({
    id: ScheduledTaskId.make("task-list-standup"),
    title: "Daily standup note",
    threadMode: "continue",
    threadId: home.id,
    lastRunStatus: "failed",
    lastRunAt: "2026-11-15T10:00:00.000Z",
  });
  const neverRan = scheduledTask({
    id: ScheduledTaskId.make("task-list-never"),
    title: "Never ran",
  });
  const stopped = scheduledTask({
    id: ScheduledTaskId.make("task-list-stopped"),
    title: "Stopped check",
    enabled: false,
  });
  const oneOff = scheduledTask({
    id: ScheduledTaskId.make("task-list-once"),
    title: "One-off report",
    schedule: { type: "once", runAt: "2026-11-14T10:00:00.000Z" },
    lastRunAt: "2026-11-14T10:00:00.000Z",
    lastRunStatus: "succeeded",
  });
  using _environment = installFakeEnvironment([home], {
    scheduledTasks: [checkN8n, standup, neverRan, stopped, oneOff],
    scheduledRunOwnership: {},
  });
  const { router, screen: mounted } = await mountApp(home.id);
  await using screen = mounted;
  await screen.getByRole("link", { name: "Scheduled", exact: true }).click();
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/scheduled"));
  const list = page.getByRole("dialog", { name: "Scheduled" });
  await expect.element(list.getByText("Check n8n")).toBeVisible();
  await expect.element(list.getByRole("heading", { level: 2 }).first()).toHaveTextContent("Active");
  expect(
    list
      .getByRole("heading", { level: 2 })
      .elements()
      .map((node) => node.textContent),
  ).toEqual(["Active", "Finished"]);
  const row = (title: string) => list.getByTestId("scheduled-task-row").filter({ hasText: title });
  // Active holds the live tasks, Finished the paused one and the finished one-off.
  const active = list.getByTestId("scheduled-tasks-active");
  const finished = list.getByTestId("scheduled-tasks-finished");
  for (const title of ["Check n8n", "Daily standup note", "Never ran"]) {
    await expect.element(active.getByText(title)).toBeVisible();
  }
  for (const title of ["Stopped check", "One-off report"]) {
    await expect.element(finished.getByText(title)).toBeVisible();
  }
  const n8nRow = row("Check n8n");
  await expect.element(n8nRow.getByText(/Look at the n8n dashboard/)).toBeVisible();
  await expect.element(n8nRow.getByText(/Every 1 min/)).toBeVisible();
  await expect.element(n8nRow.getByText("New session each run")).toBeVisible();
  await expect.element(n8nRow.getByText("gpt-5.4")).toBeVisible();
  await expect.element(n8nRow.getByRole("switch", { name: "Enable Check n8n" })).toBeChecked();
  await expect.element(n8nRow.getByText("succeeded")).toBeVisible();
  await expect
    .element(row("Stopped check").getByRole("switch", { name: "Enable Stopped check" }))
    .not.toBeChecked();
  const standupRow = row("Daily standup note");
  await expect.element(standupRow.getByText("failed")).toBeVisible();
  await expect.element(standupRow.getByText(/Same session · in/)).toBeVisible();
  await expect.element(standupRow.getByRole("link", { name: "Thread sched-home" })).toBeVisible();
  expect(
    row("Never ran")
      .getByText(/^(never|failed|succeeded)$/)
      .elements(),
  ).toHaveLength(0);

  await list.getByRole("textbox", { name: "Search tasks" }).fill("n8n");
  await expect.element(list.getByText("Check n8n")).toBeVisible();
  await expect.element(list.getByText("Daily standup note")).not.toBeInTheDocument();
  await expect.element(list.getByText("Finished", { exact: true })).not.toBeInTheDocument();
  await list.getByRole("textbox", { name: "Search tasks" }).fill("");

  await list.getByRole("button", { name: "+ New task" }).click();
  await expect.element(page.getByRole("heading", { name: "New task" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("heading", { name: "New task" })).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/scheduled");

  // The switch saves at once; the pushed list moves the paused task under Finished.
  await n8nRow.getByRole("switch", { name: "Enable Check n8n" }).click();
  await expect
    .element(finished.getByRole("switch", { name: "Enable Check n8n" }))
    .not.toBeChecked();
  expect(scheduledTaskWrites("setEnabled").map((write) => write.input)).toEqual([
    { id: checkN8n.id, enabled: false },
  ]);

  await list.getByRole("link", { name: "Check n8n" }).click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/scheduled/${ENVIRONMENT_ID}/task-list-n8n`),
  );
});

// The task page (W5): explicit Save and Cancel, the leave guard, the agent notice, the switch.

const NOTICE = "An agent changed this task. Saving will replace their changes.";
const editTask = scheduledTask({
  id: ScheduledTaskId.make("task-edit"),
  title: "Morning check",
  prompt: "Check the inbox",
});
const leaveGuard = () => page.getByRole("dialog", { name: "Unsaved changes" });
const replaceConfirm = () => page.getByRole("dialog", { name: NOTICE });
const deleteConfirm = () => page.getByRole("alertdialog", { name: "Delete this task?" });
const promptInput = () => taskModal().getByLabelText("Prompt");
const enabledSwitch = () => taskModal().getByRole("switch", { name: "Enabled" });
const pageButton = (name: string) => taskModal().getByRole("button", { name, exact: true });
const unsaved = () => taskModal().getByText("Unsaved changes");
const typedPrompt = `${editTask.prompt} more`;

async function openTaskPage(router: ReturnType<typeof getRouter>, task: ScheduledTask) {
  await router.navigate(scheduledTaskPath(ENVIRONMENT_ID, task.id));
  await expect.element(promptInput()).toHaveValue(task.prompt);
}

// Typing into the textarea starts at its beginning, so the edit appends with fill.
async function typeInPrompt(text = " more") {
  const field = promptInput();
  const element = field.element();
  await userEvent.fill(
    field,
    `${element instanceof HTMLTextAreaElement ? element.value : ""}${text}`,
  );
  await expect.element(unsaved()).toBeVisible();
}

/**
 * Pushes the task, then the same task again (run bookkeeping), and waits until the page shows the
 * second: by then the editor has acted on the first, so an absence asserted next is real.
 */
async function pushTask(task: ScheduledTask, year: number) {
  for (const shown of [year, year + 1000]) {
    await emitScheduledTasks([{ ...task, nextRunAt: `${shown}-06-01T12:00:00.000Z` }]);
    await expect.element(taskModal().getByText(new RegExp(`Next run: .*${shown}`))).toBeVisible();
  }
}

const onTaskPage = (router: ReturnType<typeof getRouter>, task: ScheduledTask) =>
  router.state.location.pathname === `/scheduled/${ENVIRONMENT_ID}/${task.id}`;

it("keeps Save and Cancel in view at 1400×900 without scrolling", async () => {
  await setup();
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  for (const name of ["Save", "Cancel"]) {
    const rect = pageButton(name).element().getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(0);
    expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
  }
});

it("mounts the form on the real route inside the settings scope", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await expect.element(taskModal().getByLabelText("Name")).toHaveValue(editTask.title);
  expect(
    page.getByText("Settings scope must be read inside SettingsScopeProvider.").elements(),
  ).toHaveLength(0);
  // The breadcrumb leads back to the list; a freshly mounted form has nothing to save.
  await expect.element(taskModal().getByRole("link", { name: "Scheduled" })).toBeVisible();
  expect(unsaved().elements()).toHaveLength(0);
  await expect.element(pageButton("Save")).toBeDisabled();
});

it("Save sends one upsert and Cancel restores the saved values", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await typeInPrompt();
  await pageButton("Cancel").click();
  await expect.element(promptInput()).toHaveValue(editTask.prompt);
  await expect.element(unsaved()).not.toBeInTheDocument();
  // The same bridge serves the remounted form: the remount is no flip, a real flip still is.
  expect(scheduledTaskWrites()).toEqual([]);
  await enabledSwitch().click();
  await vi.waitFor(() =>
    expect(scheduledTaskWrites().map((write) => write.method)).toEqual(["setEnabled"]),
  );
  await expect.element(enabledSwitch()).not.toBeChecked();

  await typeInPrompt(" again");
  await pageButton("Save").click();
  await vi.waitFor(() => expect(scheduledTaskWrites("upsert")).toHaveLength(1));
  expect(scheduledTaskWrites("upsert")[0]!.input).toMatchObject({
    id: editTask.id,
    prompt: `${editTask.prompt} again`,
    enabled: false,
  });
  await expect.element(unsaved()).not.toBeInTheDocument();
  await expect.element(promptInput()).toHaveValue(`${editTask.prompt} again`);
  expect(onTaskPage(router, editTask)).toBe(true);
});

const modalDismissals = {
  "the close button": () => pageButton("Close").click(),
  Escape: () => userEvent.keyboard("{Escape}"),
  "a backdrop press": () =>
    userEvent.click(document.querySelector<HTMLElement>("[data-app-modal]")!.parentElement!, {
      position: { x: 10, y: 10 },
    }),
};

it.each(Object.keys(modalDismissals) as Array<keyof typeof modalDismissals>)(
  "dismissing by %s with unsaved changes is guarded (T1)",
  async (dismissal) => {
    await setup();
    using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
    const { router, screen: mounted } = await mountApp(runHome.id);
    await using _screen = mounted;
    const dismiss = modalDismissals[dismissal];
    await openTaskPage(router, editTask);
    await typeInPrompt();
    const field = promptInput().element();

    await dismiss();
    await expect.element(leaveGuard()).toBeVisible();
    await leaveGuard().getByRole("button", { name: "Keep editing" }).click();
    await expect.element(leaveGuard()).not.toBeInTheDocument();
    expect(promptInput().element()).toBe(field);
    await expect.element(promptInput()).toHaveValue(typedPrompt);
    expect(onTaskPage(router, editTask)).toBe(true);

    // A save the form refuses keeps the page, the draft and the stock error.
    await userEvent.fill(taskModal().getByLabelText("Run every"), "0");
    await dismiss();
    await leaveGuard().getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(page.getByText("Invalid interval")).toBeVisible();
    await expect.element(leaveGuard()).not.toBeInTheDocument();
    await expect.element(promptInput()).toHaveValue(typedPrompt);
    expect(onTaskPage(router, editTask)).toBe(true);
    expect(scheduledTaskWrites("upsert")).toEqual([]);

    await dismiss();
    await leaveGuard().getByRole("button", { name: "Discard" }).click();
    await vi.waitFor(() => expect(onTaskPage(router, editTask)).toBe(false));
    expect(scheduledTaskWrites("upsert")).toEqual([]);

    await openTaskPage(router, editTask);
    await typeInPrompt();
    await dismiss();
    await leaveGuard().getByRole("button", { name: "Save", exact: true }).click();
    await vi.waitFor(() => expect(onTaskPage(router, editTask)).toBe(false));
    expect(scheduledTaskWrites("upsert").map((write) => write.input.prompt)).toEqual([typedPrompt]);
  },
);

const routerExits = {
  "a History row": () => page.getByTestId("scheduled-run").first().click(),
  "browser back": (router: ReturnType<typeof getRouter>) => router.history.back(),
  "router.navigate from an agent link": (router: ReturnType<typeof getRouter>) =>
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: tRun1.id },
    }),
};

it.each(Object.keys(routerExits) as Array<keyof typeof routerExits>)(
  "leaving by %s with unsaved changes is guarded (Review Focus 1)",
  async (exit) => {
    await setup();
    const task = { ...editTask, runCount: 3 };
    using _environment = installFakeEnvironment([runHome, tRun3, tRun1, tRun2], {
      scheduledTasks: [task],
      scheduledTaskRunThreads: { [task.id]: runFixtures },
    });
    using frame = frameHistory(runHome.id);
    const { router, screen: mounted } = await mountApp(runHome.id, frame.history);
    await using _screen = mounted;
    const leave = () => routerExits[exit](router);
    await openTaskPage(router, task);
    await vi.waitFor(() => expect(page.getByTestId("scheduled-run").elements()).toHaveLength(3));
    await typeInPrompt();

    await leave();
    await leaveGuard().getByRole("button", { name: "Keep editing" }).click();
    await expect.element(leaveGuard()).not.toBeInTheDocument();
    await expect.element(promptInput()).toHaveValue(typedPrompt);
    expect(onTaskPage(router, task)).toBe(true);

    await leave();
    await leaveGuard().getByRole("button", { name: "Discard" }).click();
    await vi.waitFor(() => expect(onTaskPage(router, task)).toBe(false));
    expect(scheduledTaskWrites("upsert")).toEqual([]);

    await openTaskPage(router, task);
    await vi.waitFor(() => expect(page.getByTestId("scheduled-run").elements()).toHaveLength(3));
    await typeInPrompt();
    await leave();
    await leaveGuard().getByRole("button", { name: "Save", exact: true }).click();
    await vi.waitFor(() => expect(onTaskPage(router, task)).toBe(false));
    expect(scheduledTaskWrites("upsert").map((write) => write.input.prompt)).toEqual([typedPrompt]);
  },
);

it("dismissing the guard dialog counts as Keep editing, for a modal close and for browser back (Opus F4)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  using frame = frameHistory(runHome.id);
  const { router, screen: mounted } = await mountApp(runHome.id, frame.history);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await typeInPrompt();
  for (const leave of [() => userEvent.keyboard("{Escape}"), () => router.history.back()]) {
    await leave();
    await expect.element(leaveGuard()).toBeVisible();
    await leaveGuard().getByRole("button", { name: "Close", exact: true }).click();
    await expect.element(leaveGuard()).not.toBeInTheDocument();
    await expect.element(promptInput()).toHaveValue(typedPrompt);
    expect(onTaskPage(router, editTask)).toBe(true);
    // The blocker was reset, not left pending: the same exit asks again.
    await leave();
    await expect.element(leaveGuard()).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(leaveGuard()).not.toBeInTheDocument();
    expect(onTaskPage(router, editTask)).toBe(true);
  }
  expect(scheduledTaskWrites()).toEqual([]);
});

it("a History row click while dirty asks first and opens the run only after Save or Discard (Opus F2)", async () => {
  await setup();
  const task = { ...editTask, runCount: 3 };
  using _environment = installFakeEnvironment([runHome, tRun3, tRun1, tRun2], {
    scheduledTasks: [task],
    scheduledTaskRunThreads: { [task.id]: runFixtures },
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using _desktop = desktop();
  await act(() => sessionPanelStore.getState().setEnabled(true));
  await vi.waitFor(() => expect(sessionPanelStore.getState().layout.groups).toHaveLength(1));
  await openTaskPage(router, task);
  const runs = page.getByTestId("scheduled-run");
  await vi.waitFor(() => expect(runs.elements()).toHaveLength(3));
  await typeInPrompt();
  const layout = sessionPanelStore.getState().layout;

  await runs.nth(1).click();
  await leaveGuard().getByRole("button", { name: "Keep editing" }).click();
  expect(sessionPanelStore.getState().layout).toBe(layout);
  expect(onTaskPage(router, task)).toBe(true);

  await runs.nth(1).click();
  await leaveGuard().getByRole("button", { name: "Discard" }).click();
  await vi.waitFor(() => {
    const groups = sessionPanelStore.getState().layout.groups;
    expect(groups.flatMap((group) => group.tabs.map((tab) => tab.threadRef.threadId))).toContain(
      "t-run-1",
    );
  });
  expect(scheduledTaskWrites("upsert")).toEqual([]);
});

it("flipping the switch while dirty saves the flip only, with no notice (T3)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await typeInPrompt();
  let enabled = editTask.enabled;
  let year = 2027;
  for (const echo of ["before the reply", "after the reply"]) {
    const release = holdScheduledTaskWrites();
    await enabledSwitch().click();
    enabled = !enabled;
    await vi.waitFor(() =>
      expect(scheduledTaskWrites("setEnabled").at(-1)?.input).toEqual({ id: editTask.id, enabled }),
    );
    const pushed = { ...editTask, enabled };
    if (echo === "before the reply") {
      await pushTask(pushed, year++);
      release();
    } else {
      release();
      await pushTask(pushed, year++);
    }
    if (enabled) await expect.element(enabledSwitch()).toBeChecked();
    else await expect.element(enabledSwitch()).not.toBeChecked();
    await expect.element(promptInput()).toHaveValue(typedPrompt);
    await expect.element(unsaved()).toBeVisible();
    expect(taskModal().getByText(NOTICE).elements()).toHaveLength(0);
  }
  expect(scheduledTaskWrites("setEnabled")).toHaveLength(2);
  expect(scheduledTaskWrites("upsert")).toEqual([]);
});

it("a Save's echo arriving before the save response is not an agent change (Sol F8, Astra F7)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await typeInPrompt();
  const release = holdScheduledTaskWrites();
  await pageButton("Save").click();
  await vi.waitFor(() => expect(scheduledTaskWrites("upsert")).toHaveLength(1));
  await pushTask({ ...editTask, prompt: typedPrompt }, 2027);
  await expect.element(promptInput()).toHaveValue(typedPrompt);
  expect(taskModal().getByText(NOTICE).elements()).toHaveLength(0);
  release();
  await expect.element(unsaved()).not.toBeInTheDocument();
  await expect.element(promptInput()).toHaveValue(typedPrompt);
  expect(taskModal().getByText(NOTICE).elements()).toHaveLength(0);
});

it("an agent pausing the task while dirty updates the switch silently and never calls setScheduledTaskEnabled (T3, Opus F1)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await typeInPrompt();
  await emitScheduledTasks([{ ...editTask, enabled: false }]);
  await expect.element(enabledSwitch()).not.toBeChecked();
  await expect.element(promptInput()).toHaveValue(typedPrompt);
  await expect.element(unsaved()).toBeVisible();
  expect(taskModal().getByText(NOTICE).elements()).toHaveLength(0);
  expect(scheduledTaskWrites()).toEqual([]);
});

it("a second flip while the first call is in flight ignores the first call's echo (Fable F4)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  const release = holdScheduledTaskWrites();
  await enabledSwitch().click();
  await expect.element(enabledSwitch()).not.toBeChecked();
  await enabledSwitch().click();
  await expect.element(enabledSwitch()).toBeChecked();
  // Config commands run one at a time per environment, so the second waits behind the first.
  const sent = () => scheduledTaskWrites("setEnabled").map((write) => write.input.enabled);
  await vi.waitFor(() => expect(sent()).toEqual([false]));
  // The first call's echo lands while the second is still in flight.
  await pushTask({ ...editTask, enabled: false }, 2027);
  await expect.element(enabledSwitch()).toBeChecked();
  // The first reply, then the second call, which the server pushes before it replies.
  release();
  await vi.waitFor(() => expect(sent()).toEqual([false, true]));
  await expect.element(enabledSwitch()).toBeChecked();
  expect(unsaved().elements()).toHaveLength(0);
});

it("an agent change while dirty shows the notice and Save asks before replacing (R0)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await typeInPrompt();
  await emitScheduledTasks([{ ...editTask, title: "Agent title" }]);
  await expect.element(taskModal().getByText(NOTICE)).toBeVisible();
  await expect.element(promptInput()).toHaveValue(typedPrompt);
  await pageButton("Save").click();
  await replaceConfirm().getByRole("button", { name: "Keep editing" }).click();
  await expect.element(replaceConfirm()).not.toBeInTheDocument();
  expect(scheduledTaskWrites("upsert")).toEqual([]);
  await pageButton("Save").click();
  await replaceConfirm().getByRole("button", { name: "Replace" }).click();
  await vi.waitFor(() => expect(scheduledTaskWrites("upsert")).toHaveLength(1));
  expect(scheduledTaskWrites("upsert")[0]!.input).toMatchObject({
    title: editTask.title,
    prompt: typedPrompt,
  });
  await expect.element(taskModal().getByText(NOTICE)).not.toBeInTheDocument();
  await expect.element(unsaved()).not.toBeInTheDocument();
});

it("an options-only agent change while dirty also shows the notice (R2)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await typeInPrompt();
  await emitScheduledTasks([
    {
      ...editTask,
      modelSelection: {
        ...editTask.modelSelection,
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    },
  ]);
  await expect.element(taskModal().getByText(NOTICE)).toBeVisible();
  await expect.element(promptInput()).toHaveValue(typedPrompt);
});

it("run bookkeeping while dirty shows no notice and keeps the draft", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await typeInPrompt();
  const field = promptInput().element();
  await emitScheduledTasks([
    {
      ...editTask,
      lastRunStatus: "running",
      lastRunAt: "2026-11-16T09:00:00.000Z",
      nextRunAt: "2026-11-16T09:01:00.000Z",
      updatedAt: "2026-11-16T09:00:00.000Z",
    },
  ]);
  await expect.element(taskModal().getByText(/Next run: .*2026/)).toBeVisible();
  expect(taskModal().getByText(NOTICE).elements()).toHaveLength(0);
  expect(promptInput().element()).toBe(field);
  await expect.element(promptInput()).toHaveValue(typedPrompt);
});

it("a clean page follows an agent's change without asking", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await emitScheduledTasks([{ ...editTask, prompt: "Agent prompt" }]);
  await expect.element(promptInput()).toHaveValue("Agent prompt");
  expect(taskModal().getByText(NOTICE).elements()).toHaveLength(0);
  expect(unsaved().elements()).toHaveLength(0);
});

it("an uppercase signature header saves once with no false notice and one remount (R4, T6)", async () => {
  await setup();
  const hook = scheduledTask({
    id: ScheduledTaskId.make("task-hook"),
    title: "On deploy",
    schedule: {
      type: "webhook",
      signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
      maxDeliveryAgeMinutes: null,
      dedupe: {},
    },
    webhook: { path: "/hooks/task-hook", url: null, hasSecret: true },
  });
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [hook] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, hook);
  const header = () => taskModal().getByLabelText("Header");
  await userEvent.fill(header(), "X-Sig");
  await expect.element(unsaved()).toBeVisible();
  const before = header().element();
  const release = holdScheduledTaskWrites();
  await pageButton("Save").click();
  await vi.waitFor(() => expect(scheduledTaskWrites("upsert")).toHaveLength(1));
  release();
  await expect.element(header()).toHaveValue("x-sig");
  const remounted = header().element();
  expect(remounted).not.toBe(before);
  await expect.element(unsaved()).not.toBeInTheDocument();
  const stored: ScheduledTask = {
    ...hook,
    schedule: {
      type: "webhook",
      signature: { header: "x-sig", encoding: "hex", prefix: "sha256=" },
      maxDeliveryAgeMinutes: null,
      dedupe: {},
    },
  };
  await pushTask(stored, 2027);
  await expect.element(header()).toHaveValue("x-sig");
  expect(header().element()).toBe(remounted);
  expect(taskModal().getByText(NOTICE).elements()).toHaveLength(0);
  expect(unsaved().elements()).toHaveLength(0);
  expect(scheduledTaskWrites("upsert")).toHaveLength(1);
});

it("shows Run now's already-running error (Review Focus 3)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  failScheduledTaskWrite("runNow", "Schedule task is already running.");
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await pageButton("Run now").click();
  await expect.element(page.getByText("Schedule task is already running.")).toBeVisible();
  await expect.element(pageButton("Run now")).toBeEnabled();
  expect(scheduledTaskWrites("runNow")).toHaveLength(1);
});

it("shows a bound task's note with a link to its chat (D4, T5)", async () => {
  await setup();
  const bound = threadWithHistory("sched-bound", 1);
  const task = scheduledTask({
    id: ScheduledTaskId.make("task-bound-note"),
    title: "Daily notes",
    threadId: bound.id,
    threadMode: "continue",
  });
  using _environment = installFakeEnvironment([runHome, bound], { scheduledTasks: [task] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, task);
  await expect
    .element(taskModal().getByText(/^This task posts into/))
    .toHaveTextContent(
      "This task posts into Thread sched-bound. Its runs use that chat's model, workspace and modes; the Model and Workspace below apply only if it switches to New session each run.",
    );
  await expect
    .element(taskModal().getByRole("link", { name: "Thread sched-bound" }))
    .toHaveAttribute("href", `/${ENVIRONMENT_ID}/${bound.id}`);
});

it("edits a finished one-off and shows the server's past-time error only on reschedule (D14)", async () => {
  await setup();
  const finished = scheduledTask({
    id: ScheduledTaskId.make("task-finished"),
    title: "One-off report",
    enabled: false,
    schedule: { type: "once", runAt: "2026-11-15T10:00:00.000Z" },
    lastRunAt: "2026-11-15T10:00:00.000Z",
    lastRunStatus: "succeeded",
    nextRunAt: null,
  });
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [finished] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, finished);
  await typeInPrompt();
  await pageButton("Save").click();
  await expect.element(unsaved()).not.toBeInTheDocument();
  expect(scheduledTaskWrites("upsert").map((write) => write.input.prompt)).toEqual([
    `${finished.prompt} more`,
  ]);
  failScheduledTaskWrite("setEnabled", "The run time has passed. Pick a time in the future.");
  await enabledSwitch().click();
  await expect
    .element(page.getByText("The run time has passed. Pick a time in the future."))
    .toBeVisible();
  await expect.element(enabledSwitch()).not.toBeChecked();
  expect(unsaved().elements()).toHaveLength(0);
});

it("pages History with Load older runs and pins the bound chat (E4, J12)", async () => {
  await setup();
  const bound = threadWithHistory("sched-bound", 1);
  const task = scheduledTask({
    id: ScheduledTaskId.make("task-paged"),
    title: "Paged task",
    threadId: bound.id,
    threadMode: "continue",
  });
  const older = Array.from({ length: 55 }, (_, index) => {
    const at = new Date(Date.UTC(2026, 9, 1) - index * 3_600_000).toISOString();
    return {
      threadId: ThreadId.make(`old-run-${String(index).padStart(2, "0")}`),
      title: `Old run ${index}`,
      createdAt: at,
      lastRunAt: at,
      runId: null,
      status: "succeeded",
      unread: false,
      archived: false,
    } satisfies ScheduledTaskRunThread;
  });
  using _environment = installFakeEnvironment([runHome, bound], {
    scheduledTasks: [task],
    scheduledTaskRunThreads: { [task.id]: older },
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, task);
  const runs = page.getByTestId("scheduled-run");
  await vi.waitFor(() => expect(runs.elements()).toHaveLength(51));
  await expect.element(runs.first()).toMatchTextContent("Thread sched-bound");
  await taskModal().getByRole("button", { name: "Load older runs" }).click();
  await vi.waitFor(() => expect(runs.elements()).toHaveLength(56));
  await expect.element(runs.last()).toMatchTextContent("Old run 54");
  expect(runs.elements().filter((row) => row.textContent?.includes("sched-bound"))).toHaveLength(1);
  expect(taskModal().getByRole("button", { name: "Load older runs" }).elements()).toHaveLength(0);
});

it("archiving and unarchiving a fallback History row updates its archived flag (K4)", async () => {
  await setup();
  const offShell: FakeThread = { ...threadWithHistory("run-off", 1), offShell: true };
  const task = { ...editTask, runCount: 1 };
  using _environment = installFakeEnvironment([runHome, offShell], {
    scheduledTasks: [task],
    scheduledTaskRunThreads: {
      [task.id]: [runFixture(offShell, "2026-11-12T20:03:00.000Z", "succeeded", false)],
    },
    acceptCommands: true,
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  using bridge = desktop();
  await openTaskPage(router, task);
  const row = page.getByTestId("scheduled-run");
  await expect.element(row).toMatchTextContent("Thread run-off");
  expect(row.getByText("Archived").elements()).toHaveLength(0);

  bridge.menu.mockResolvedValueOnce("archive");
  await userEvent.click(row, { button: "right" });
  await vi.waitFor(() => expect(menuIdsAt(bridge.menu, -1)).toEqual(["open", "archive"]));
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.archive", threadId: offShell.id }),
    ),
  );
  await expect.element(row.getByText("Archived")).toBeVisible();

  bridge.menu.mockResolvedValueOnce("unarchive");
  await userEvent.click(row, { button: "right" });
  await vi.waitFor(() => expect(menuIdsAt(bridge.menu, -1)).toEqual(["open", "unarchive"]));
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.unarchive", threadId: offShell.id }),
    ),
  );
  await expect.element(row.getByText("Archived")).not.toBeInTheDocument();
});

it("shows Not connected for a known offline environment and This task no longer exists. for an unknown one (X3)", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  await dropConnection();
  await expect.element(taskModal().getByRole("status")).toHaveTextContent("Not connected");
  await expect.element(pageButton("Run now")).toBeDisabled();
  await expect.element(pageButton("Delete")).toBeDisabled();
  await expect.element(promptInput()).toHaveValue(editTask.prompt);
  await router.navigate(scheduledTaskPath(EnvironmentId.make("environment-unknown"), editTask.id));
  await expect.element(page.getByText("This task no longer exists.")).toBeVisible();
  restoreConnection();
});

it("shows a pending Delete and the partial-failure error", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const message = "Archived 2 of 4 runs. The task is paused, not deleted. Delete again to retry.";
  failScheduledTaskWrite("delete", message);
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, editTask);
  const release = holdScheduledTaskWrites();
  await pageButton("Delete").click();
  await deleteConfirm().getByRole("button", { name: "Confirm" }).click();
  await expect.element(pageButton("Delete")).toBeDisabled();
  await vi.waitFor(() => expect(scheduledTaskWrites("delete")).toHaveLength(1));
  release();
  await expect.element(page.getByText(message)).toBeVisible();
  await expect.element(pageButton("Delete")).toBeEnabled();
  // A delete that succeeds leaves the page saying so.
  failScheduledTaskWrite("delete", null);
  await pageButton("Delete").click();
  await deleteConfirm().getByRole("button", { name: "Confirm" }).click();
  await expect.element(page.getByText("This task no longer exists.")).toBeVisible();
});

it("Delete asks first: cancelling keeps the task, its runs and the typed draft", async () => {
  await setup();
  const task = { ...editTask, runCount: 3 };
  using _environment = installFakeEnvironment([runHome, tRun3, tRun1, tRun2], {
    scheduledTasks: [task],
    scheduledTaskRunThreads: { [task.id]: runFixtures },
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await openTaskPage(router, task);
  const runs = page.getByTestId("scheduled-run");
  await vi.waitFor(() => expect(runs.elements()).toHaveLength(3));
  await typeInPrompt();
  await pageButton("Delete").click();
  await expect.element(deleteConfirm().getByText("Its runs are archived.")).toBeVisible();
  await deleteConfirm().getByRole("button", { name: "Cancel" }).click();
  await expect.element(deleteConfirm()).not.toBeInTheDocument();
  expect(scheduledTaskWrites("delete")).toEqual([]);
  expect(dispatchedCommands().filter((command) => command.type === "thread.archive")).toEqual([]);
  expect(runs.elements()).toHaveLength(3);
  await expect.element(promptInput()).toHaveValue(typedPrompt);
  expect(onTaskPage(router, task)).toBe(true);

  await pageButton("Delete").click();
  await deleteConfirm().getByRole("button", { name: "Confirm" }).click();
  await expect.element(page.getByText("This task no longer exists.")).toBeVisible();
  expect(scheduledTaskWrites("delete").map((write) => write.input)).toEqual([{ id: task.id }]);
});

it("stock Settings' row Delete asks first: cancel keeps the task, confirm deletes it", async () => {
  await setup();
  using _environment = installFakeEnvironment([runHome], { scheduledTasks: [editTask] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using _screen = mounted;
  await router.navigate({ to: "/settings/scheduled-tasks" });
  const deleteFromMenu = async () => {
    await page.getByRole("button", { name: `Actions for ${editTask.title}` }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
  };
  await deleteFromMenu();
  await vi.waitFor(() =>
    expect(deleteConfirm().getByText("Its runs are archived.").query()).not.toBeNull(),
  );
  await deleteConfirm().getByRole("button", { name: "Cancel" }).click();
  await expect.element(deleteConfirm()).not.toBeInTheDocument();
  expect(scheduledTaskWrites("delete")).toEqual([]);
  await deleteFromMenu();
  await deleteConfirm().getByRole("button", { name: "Confirm" }).click();
  await vi.waitFor(() =>
    expect(scheduledTaskWrites("delete").map((write) => write.input)).toEqual([
      { id: editTask.id },
    ]),
  );
});

const scheduledSwitch = () => page.getByRole("switch", { name: "Scheduled section" });
const settledCount = () => page.getByTestId("sidebar-settled-shelf-toggle");

it("turning the Scheduled section off restores stock for the sidebar and Settled", async () => {
  await setup();
  const settledChat: FakeThread = { ...threadWithHistory("chat-settled", 1), settled: true };
  const run7: FakeThread = { ...threadWithHistory("run-7", 1), settled: true };
  using _environment = installFakeEnvironment([runHome, settledChat, run7], {
    scheduledTasks: [n8n],
    scheduledRunOwnership: { [run7.id]: n8n.id },
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await settledCount().click();
  await expect.element(settledCount()).toHaveTextContent("Settled1");
  await expect.element(screen.getByTestId("sidebar-scheduled-toggle")).toBeVisible();
  await router.navigate({ to: "/settings/general" });
  await expect.element(scheduledSwitch()).toBeChecked();
  await expect
    .element(page.getByText("Runs live under their task in the sidebar. Off: stock T3 behaviour."))
    .toBeVisible();
  await scheduledSwitch().click();
  await expect.element(scheduledSwitch()).not.toBeChecked();
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${runHome.id}` });
  await expect.element(screen.getByTestId("sidebar-scheduled-toggle")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(listedRow(run7)).not.toBeNull());
  await expect.element(settledCount()).toHaveTextContent("Settled2");
});

it("OFF→ON→OFF with older Settled pages loaded needs no restart (G8)", async () => {
  await setup();
  const olderChat: FakeThread = { ...threadWithHistory("chat-older", 1), olderSettled: true };
  const runOld: FakeThread = { ...threadWithHistory("run-old", 1), olderSettled: true };
  using _environment = installFakeEnvironment([runHome, olderChat, runOld], {
    scheduledTasks: [n8n],
    scheduledRunOwnership: { [runOld.id]: n8n.id },
    shellOlderSettled: true,
  });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  const generation = () =>
    appAtomRegistry.get(environmentShell.stateValueAtom(ENVIRONMENT_ID)).generation;
  await settledCount().click();
  await expect.element(settledCount()).toHaveTextContent("Settled1");
  await router.navigate({ to: "/settings/general" });
  for (const on of [false, true, false]) {
    const before = generation();
    await scheduledSwitch().click();
    await vi.waitFor(() => expect(generation()).toBe(before + 1));
    if (on) await expect.element(scheduledSwitch()).toBeChecked();
    else await expect.element(scheduledSwitch()).not.toBeChecked();
  }
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${runHome.id}` });
  await vi.waitFor(() => expect(listedRow(runOld)).not.toBeNull());
  await expect.element(settledCount()).toHaveTextContent("Settled2");
  expect(screen.getByTestId("sidebar-scheduled-toggle").elements()).toHaveLength(0);
});

it("a stock server counts as off (E15)", async () => {
  await setup();
  const run7: FakeThread = { ...threadWithHistory("run-7", 1), settled: true };
  using _environment = installFakeEnvironment([runHome, run7], { scheduledTasks: [n8n] });
  const { router, screen: mounted } = await mountApp(runHome.id);
  await using screen = mounted;
  await settledCount().click();
  await expect.element(settledCount()).toHaveTextContent("Settled1");
  expect(screen.getByTestId("sidebar-scheduled-toggle").elements()).toHaveLength(0);
  await router.navigate({ to: "/settings/general" });
  await expect.element(page.getByText("Notifications").first()).toBeVisible();
  expect(scheduledSwitch().elements()).toHaveLength(0);
});
