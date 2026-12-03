import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  scheduledTaskThreadMode,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskId,
  type ScheduledTaskRunThreadsCursor,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { ScheduledTaskEditorForm } from "../components/settings/ScheduledTasksSettings";
import { SettingsScopeProvider } from "../components/settings/SettingsScopeContext";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useQuietThreadShell } from "../state/entities";
import { openSessionInPanels } from "../sessionPanels/openSession";
import { useEnvironment } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { confirmDelete } from "./editorSeam";
import { ChatLink } from "./ScheduledTasksList";
import { useFallbackRunMenu } from "./SidebarRunRow";
import { forkEditorSeam } from "./scheduledModes";
import {
  liveRunRow,
  openRunThread,
  runStatusLabel,
  type RunRowFallback,
} from "./scheduledSection.logic";
import { useLeaveGuard } from "./useLeaveGuard";
import { AGENT_CHANGED_NOTICE, useTaskEditor } from "./useTaskEditor";

const DATE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type TaskEditor = ReturnType<typeof useTaskEditor>;
type ConfirmLeave = ReturnType<typeof useLeaveGuard>["confirmLeave"];

function reportFailure(title: string, error: unknown) {
  console.error(title, error);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : String(error),
    }),
  );
}

export function ScheduledTaskPage(props: {
  environmentId: EnvironmentId;
  taskId: ScheduledTaskId;
}) {
  const environment = useEnvironment(props.environmentId);
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const tasksQuery = useEnvironmentQuery(
    connected
      ? serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const loadedTasks = tasksQuery.data?.tasks;
  const liveTask = loadedTasks?.find((candidate) => candidate.id === props.taskId) ?? null;
  // While the machine reconnects (laptop wake) the list is gone; keep the page and an open editor.
  const [lastTask, setLastTask] = useState<ScheduledTask | null>(null);
  if (loadedTasks !== undefined && liveTask !== lastTask) setLastTask(liveTask);
  const task =
    loadedTasks !== undefined
      ? liveTask
      : environment !== null && lastTask?.id === props.taskId
        ? lastTask
        : null;
  // Owned here, beside the live task and the modal, so the guard sees every way out.
  const editor = useTaskEditor({ environmentId: props.environmentId, liveTask: task });
  const canUpsert = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(props.environmentId),
  );
  const canSave = connected && canUpsert && !editor.saving;
  const guard = useLeaveGuard({
    dirty: editor.dirty,
    canSave,
    save: editor.save,
    discard: editor.discard,
  });

  return (
    <AppRouteModal label="Scheduled task" beforeClose={guard.beforeClose}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {task ? (
          <ScheduledTaskDetails
            key={task.id}
            environmentId={props.environmentId}
            task={task}
            connected={connected}
            canSave={canSave}
            historyAvailable={
              environment?.serverConfig?.environment.capabilities.scheduledTaskRunThreads === true
            }
            editor={editor}
            confirmLeave={guard.confirmLeave}
          />
        ) : (
          <>
            <header className="flex min-h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
              <div className="flex-1" />
              <AppRouteModalClose />
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-5 text-sm">
              {environment === null ? (
                <p className="text-muted-foreground">This task no longer exists.</p>
              ) : !connected ? (
                <p className="text-muted-foreground">Not connected</p>
              ) : tasksQuery.error !== null ? (
                <p role="alert" className="text-destructive">
                  Could not load this task: {tasksQuery.error}
                </p>
              ) : loadedTasks === undefined ? (
                <p className="text-muted-foreground">Loading…</p>
              ) : (
                <p className="text-muted-foreground">This task no longer exists.</p>
              )}
            </div>
          </>
        )}
      </div>
      {guard.dialog}
      {editor.replaceDialog}
    </AppRouteModal>
  );
}

function ScheduledTaskDetails({
  environmentId,
  task,
  connected,
  canSave,
  historyAvailable,
  editor,
  confirmLeave,
}: {
  environmentId: EnvironmentId;
  task: ScheduledTask;
  connected: boolean;
  canSave: boolean;
  historyAvailable: boolean;
  editor: TaskEditor;
  confirmLeave: ConfirmLeave;
}) {
  const [running, setRunning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [runsVersion, setRunsVersion] = useState(0);
  const canRun = useAtomValue(serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId));
  const canDelete = useAtomValue(
    serverEnvironment.deleteScheduledTask.permissionAtom(environmentId),
  );
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run now",
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
  });
  const formTask = editor.formTask ?? task;
  const bound = scheduledTaskThreadMode(task) !== "new_thread" ? task.threadId : null;

  const runNow = async () => {
    setRunning(true);
    const result = await run({ environmentId, input: { id: task.id } });
    setRunning(false);
    if (result._tag === "Success") return setRunsVersion((version) => version + 1);
    if (!isAtomCommandInterrupted(result)) {
      reportFailure("Could not run scheduled task", squashAtomCommandFailure(result));
    }
  };
  // Success removes the task from the live list, and the page says it no longer exists.
  const deleteTask = async () => {
    // Runs are archived and the task is gone for good, and a typed draft goes with it.
    if (!(await confirmDelete())) return;
    setDeleting(true);
    const result = await remove({ environmentId, input: { id: task.id } });
    setDeleting(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure("Could not delete scheduled task", squashAtomCommandFailure(result));
    }
  };

  return (
    <>
      <header className="flex min-h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
        <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
          <Link to="/scheduled" className="shrink-0 text-muted-foreground hover:text-foreground">
            Scheduled
          </Link>
          <span aria-hidden className="text-muted-foreground">
            /
          </span>
          <h1 className="min-w-0 truncate font-medium">{task.title}</h1>
        </nav>
        <Button
          size="sm"
          variant="ghost"
          disabled={deleting || !connected || !canDelete}
          aria-busy={deleting}
          onClick={() => void deleteTask()}
        >
          Delete
        </Button>
        {task.schedule.type === "webhook" ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={running || !connected || !canRun}
            onClick={() => void runNow()}
          >
            Run now
          </Button>
        )}
        <AppRouteModalClose />
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto text-sm lg:flex-row lg:overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col lg:min-h-0">
          <section aria-label="Task" className="flex-1 space-y-4 p-5 lg:min-h-0 lg:overflow-y-auto">
            {!connected ? (
              <p role="status" className="text-destructive">
                Not connected
              </p>
            ) : null}
            <p className="text-muted-foreground">
              Next run:{" "}
              {task.nextRunAt ? DATE_TIME.format(new Date(task.nextRunAt)) : "Not scheduled"}
            </p>
            {bound !== null ? (
              <p className="rounded-md border bg-muted/40 p-3">
                This task posts into <ChatLink environmentId={environmentId} threadId={bound} />.
                Its runs use that chat's model, workspace and modes; the Model and Workspace below
                apply only if it switches to New session each run.
              </p>
            ) : null}
            <SettingsScopeProvider search={{}} onChange={() => {}}>
              <ScheduledTaskEditorForm
                key={editor.formKey}
                initialEnvironmentId={environmentId}
                task={formTask}
                saving={editor.saving}
                onSavingChange={editor.setSaving}
                onClose={() => {}}
                seam={{
                  ...forkEditorSeam({
                    presentation: "inline",
                    current: scheduledTaskThreadMode(formTask),
                  }),
                  ...editor.seam,
                }}
              />
            </SettingsScopeProvider>
            {editor.agentChanged ? (
              <p role="alert" className="text-destructive">
                {AGENT_CHANGED_NOTICE}
              </p>
            ) : null}
          </section>
          <div className="flex shrink-0 items-center justify-end gap-2 px-5 py-3">
            {editor.dirty ? (
              <span className="me-auto text-muted-foreground">Unsaved changes</span>
            ) : null}
            <Button
              variant="outline"
              disabled={!editor.dirty || editor.saving}
              onClick={editor.discard}
            >
              Cancel
            </Button>
            <Button disabled={!editor.dirty || !canSave} onClick={() => void editor.save()}>
              Save
            </Button>
          </div>
        </div>
        <section
          aria-label="History"
          className="shrink-0 space-y-2 border-t p-5 lg:w-96 lg:overflow-y-auto lg:border-s lg:border-t-0"
        >
          <h2 className="font-medium">History</h2>
          {historyAvailable ? (
            <TaskHistory
              version={`${task.runCount}:${runsVersion}`}
              environmentId={environmentId}
              task={task}
              confirmLeave={confirmLeave}
            />
          ) : bound !== null ? (
            <HistoryRow
              environmentId={environmentId}
              threadId={bound}
              title="Open thread"
              at={task.lastRunAt}
              archived={false}
              fallback={{
                runId: null,
                status: task.lastRunStatus === "never" ? null : task.lastRunStatus,
                unread: false,
              }}
              confirmLeave={confirmLeave}
            />
          ) : (
            <p className="text-muted-foreground">History isn't available on this machine</p>
          )}
        </section>
      </div>
    </>
  );
}

/**
 * Every run newest first, 50 a page. A new version (a finished dispatch, Run now) refetches
 * page 1 and drops older pages, which would otherwise leave a gap below the new page 1.
 */
function TaskHistory(props: {
  version: string;
  environmentId: EnvironmentId;
  task: ScheduledTask;
  confirmLeave: ConfirmLeave;
}) {
  const [view, setView] = useState({
    version: props.version,
    cursors: [] as ReadonlyArray<ScheduledTaskRunThreadsCursor>,
  });
  if (view.version !== props.version) setView({ version: props.version, cursors: [] });
  const pages = [undefined, ...view.cursors];
  return (
    <>
      {pages.map((cursor, index) => (
        <HistoryPage
          key={cursor?.threadId ?? "first"}
          {...props}
          cursor={cursor}
          onMore={
            index === pages.length - 1
              ? (next) =>
                  setView((current) => ({ ...current, cursors: [...current.cursors, next] }))
              : null
          }
        />
      ))}
    </>
  );
}

function HistoryPage({
  version,
  environmentId,
  task,
  confirmLeave,
  cursor,
  onMore,
}: {
  version: string;
  environmentId: EnvironmentId;
  task: ScheduledTask;
  confirmLeave: ConfirmLeave;
  cursor: ScheduledTaskRunThreadsCursor | undefined;
  onMore: ((cursor: ScheduledTaskRunThreadsCursor) => void) | null;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTaskRunThreads({
      environmentId,
      input: cursor === undefined ? { id: task.id } : { id: task.id, cursor },
    }),
  );
  const refresh = query.refresh;
  const seenVersion = useRef(version);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches which chats belong to the task when the live task reports a finished dispatch or Run now started one
  useEffect(() => {
    if (seenVersion.current === version) return;
    seenVersion.current = version;
    refresh();
  }, [version, refresh]);
  if (query.error !== null) {
    return (
      <p role="alert" className="text-destructive">
        Could not load run history: {query.error}
      </p>
    );
  }
  if (query.data === null) return <p className="text-muted-foreground">Loading…</p>;
  if (query.data.threads.length === 0 && cursor === undefined) {
    return <p className="text-muted-foreground">No runs yet</p>;
  }
  const next = query.data.nextCursor;
  return (
    <>
      <ul className="space-y-1">
        {query.data.threads.map((row) => (
          <li key={row.threadId}>
            <HistoryRow
              environmentId={environmentId}
              threadId={row.threadId}
              title={row.title}
              at={row.lastRunAt}
              archived={row.archived}
              fallback={{
                runId: row.runId,
                // The pinned chat with no run yet has nothing to report (not a failed launch).
                status: row.threadId === task.threadId && row.runId === null ? null : row.status,
                unread: row.unread,
              }}
              confirmLeave={confirmLeave}
              onChanged={query.refresh}
            />
          </li>
        ))}
      </ul>
      {onMore !== null && next !== null ? (
        <Button size="sm" variant="outline" onClick={() => onMore(next)}>
          Load older runs
        </Button>
      ) : null}
    </>
  );
}

function HistoryRow({
  environmentId,
  threadId,
  title,
  at,
  archived,
  fallback,
  confirmLeave,
  onChanged,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  title: string;
  at: string | null;
  archived: boolean;
  fallback: RunRowFallback;
  confirmLeave: ConfirmLeave;
  onChanged?: () => void;
}) {
  const navigate = useNavigate();
  const ref = scopeThreadRef(environmentId, threadId);
  const shell = useQuietThreadShell(ref);
  const localLastVisitedAt = useUiStateStore(
    (state) => state.threadLastVisitedAtById[scopedThreadKey(ref)],
  );
  const { status, unread } = liveRunRow(fallback, shell, localLastVisitedAt);
  // Without a click (the menu's Open) it follows Session links, as a plain click does.
  const open = (click?: Parameters<typeof openRunThread>[1]) =>
    confirmLeave(() =>
      (click === undefined ? openSessionInPanels(ref, "link") : openRunThread(ref, click))
        ? undefined
        : navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
    );
  const fallbackMenu = useFallbackRunMenu(ref, {
    archived,
    open: () => open(),
    ...(onChanged === undefined ? {} : { onChanged }),
  });
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      data-testid="scheduled-run"
      onClick={(event) => {
        if (event.button !== 0) return;
        if (event.ctrlKey || event.metaKey) {
          // With panels on Ctrl is ignored; off, the browser opens a new tab that leaves nothing behind.
          if (openRunThread(ref, event)) event.preventDefault();
          return;
        }
        event.preventDefault();
        // Panels change their layout before any navigation the guard could stop (Opus F2).
        open(event);
      }}
      onContextMenu={shell === null ? fallbackMenu : undefined}
      className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-accent"
    >
      <span className="min-w-0 flex-1 truncate">
        {shell?.title.trim() || title || "Open thread"}
      </span>
      {archived ? <Badge variant="outline">Archived</Badge> : null}
      {at ? <span className="text-muted-foreground">{DATE_TIME.format(new Date(at))}</span> : null}
      {status !== null ? <span>{runStatusLabel(status)}</span> : null}
      {unread ? (
        <span role="img" aria-label="Unread" className="size-2 shrink-0 rounded-full bg-primary" />
      ) : null}
    </Link>
  );
}
