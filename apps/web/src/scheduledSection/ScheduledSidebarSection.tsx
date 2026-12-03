import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { hasUnseenRunFailure } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId, ScheduledTask } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { CalendarClockIcon, ChevronDownIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { hasUnseenCompletion, resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { Button } from "../components/ui/button";
import { CollapsibleSectionHeader } from "../components/ui/collapsible-section-header";
import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { useClientSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import {
  groupStarredSubagents,
  useCollapsedStarredMasters,
} from "../starredSubagents/starredSubagents";
import { StarredSubagentToggle } from "../starredSubagents/StarredSubagentToggle";
import { useQuietThreadShells } from "../state/entities";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { environmentSummaries } from "../state/presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { useUiStateStore } from "../uiStateStore";
import { useRunOwnership, type RunOwnershipView } from "./runOwnership";
import { ScheduledTaskEditorHost } from "./ScheduledTaskEditorHost";
import {
  newestRunRows,
  runWaitsOnYou,
  SCHEDULED_SECTION_EXPANDED_KEY,
  SCHEDULED_TASK_OPEN_KEY,
  scheduledTaskArchived,
  scheduledTaskListed,
  scheduledTaskPath,
  scheduledTaskSummary,
} from "./scheduledSection.logic";
import { visibilityInputsListAtom } from "./scheduledVisibility";
import { SidebarRunRow } from "./SidebarRunRow";

const scheduledSectionTasksAtom = environmentAtomList(
  "web-scheduled-section-tasks",
  (environmentId) => serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

const TaskKeys = Schema.Array(Schema.String);
const NO_KEYS: ReadonlyArray<string> = [];
const NO_RUNS: ReadonlyArray<EnvironmentThreadShell> = [];

type TaskEntry = {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly view: RunOwnershipView;
};

const taskKey = (environmentId: EnvironmentId, taskId: string) => `${environmentId}:${taskId}`;

/**
 * Whether a listed task has a run waiting on you, for the closed section header. Derived, so the
 * header re-renders only when the answer flips, never on each shell change.
 */
const sectionNeedsAttentionAtom = Atom.family((idsKey: string) =>
  Atom.make((get) => {
    const environments = get(visibilityInputsListAtom(idsKey));
    return get(environmentThreadShells.quietThreadShellsAtom).some((shell) => {
      if (!runWaitsOnYou(shell)) return false;
      const environment = environments.find(
        (candidate) => candidate.environmentId === shell.environmentId,
      );
      if (environment === undefined || !environment.featureOn) return false;
      const owner = environment.view.ownerOf(shell.id);
      return (
        owner != null &&
        (environment.tasks ?? []).some(
          (task) => task.id === owner.taskId && scheduledTaskListed(task, environment.view),
        )
      );
    });
  }).pipe(Atom.withLabel(`scheduled-section-attention:${idsKey}`)),
);

function NeedsAttentionDot() {
  return (
    <span
      role="img"
      aria-label="Needs attention"
      className="size-2 shrink-0 rounded-full bg-destructive"
    />
  );
}

/** A section header accessory: the attention dot while closed, then the count. */
function HeaderAccessory(props: { attention: boolean; count: ReactNode }) {
  if (!props.attention) return props.count;
  return (
    <span className="flex items-center gap-1.5">
      <NeedsAttentionDot />
      {props.count}
    </span>
  );
}

export function ScheduledSidebarSection() {
  const [expanded, setExpanded] = useLocalStorage(
    SCHEDULED_SECTION_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [creating, setCreating] = useState(false);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const known = useAtomValue(environmentSummaries.environmentIdsAtom);
  const connected = useConnectedEnvironmentIds();
  const orderedIds =
    primaryEnvironmentId !== null && known.includes(primaryEnvironmentId)
      ? [primaryEnvironmentId, ...known.filter((id) => id !== primaryEnvironmentId)]
      : known;
  const visibility = useAtomValue(visibilityInputsListAtom(environmentIdsKey(orderedIds)));
  // An environment that is off (setting off, or a server without the capability) has no section.
  // One that is not connected keeps its last known tasks, so the section stays through a reconnect.
  const shownIds = orderedIds.filter(
    (id) => visibility.find((candidate) => candidate.environmentId === id)?.featureOn === true,
  );
  const connectedIds = shownIds.filter((id) => connected.includes(id));
  const idsKey = environmentIdsKey(shownIds);
  const queries = useAtomValue(scheduledSectionTasksAtom(idsKey));
  const attention = useAtomValue(sectionNeedsAttentionAtom(idsKey));
  const loaded = queries.some((query) => AsyncResult.isSuccess(query));
  const entries: TaskEntry[] = shownIds.flatMap((environmentId, index) => {
    const data = AsyncResult.getOrElse(queries[index]!, () => null);
    const inputs = visibility.find((candidate) => candidate.environmentId === environmentId)!;
    return (data?.tasks ?? inputs.tasks ?? [])
      .filter((task) => scheduledTaskListed(task, inputs.view))
      .map((task) => ({ environmentId, task, view: inputs.view }));
  });
  const errors = shownIds.flatMap((environmentId, index) => {
    const query = queries[index]!;
    return query._tag === "Failure" && connected.includes(environmentId)
      ? [{ environmentId, message: formatEnvironmentQueryError(query.cause) }]
      : [];
  });
  const creationEnvironmentId: EnvironmentId | undefined = connectedIds[0];

  if (shownIds.length === 0) return null;

  return (
    <div className="mx-0.5">
      <div className="flex items-center gap-1">
        <div className="flex h-8 min-w-0 flex-1 items-center gap-1 text-xs font-medium text-sidebar-muted-foreground">
          <Link
            to="/scheduled"
            className="flex h-8 min-w-0 cursor-pointer items-center truncate rounded-md px-2 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            Scheduled
          </Link>
          <button
            type="button"
            data-testid="sidebar-scheduled-toggle"
            aria-label="Show scheduled tasks"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="flex h-8 min-w-0 flex-1 cursor-pointer items-center justify-end gap-2 rounded-md px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            <HeaderAccessory
              attention={!expanded && attention}
              count={
                loaded ? <span className="font-normal tabular-nums">{entries.length}</span> : null
              }
            />
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
            />
          </button>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label="New scheduled task"
          disabled={creationEnvironmentId === undefined}
          onClick={() => setCreating(true)}
        >
          <PlusIcon />
        </Button>
      </div>
      {connectedIds.map((environmentId) => (
        <RunOwnershipStatus key={environmentId} environmentId={environmentId} />
      ))}
      {expanded ? (
        <ul>
          <ScheduledTaskList entries={entries} />
          {loaded && entries.length === 0 ? (
            <li className="list-none px-2.5 py-2 text-xs text-muted-foreground">
              No scheduled tasks yet
            </li>
          ) : null}
          {errors.map(({ environmentId, message }) => (
            <li
              key={environmentId}
              className="list-none px-2.5 py-2 text-xs text-destructive"
              role="alert"
            >
              Could not load scheduled tasks: {message}
            </li>
          ))}
        </ul>
      ) : null}
      {creating && creationEnvironmentId !== undefined ? (
        <ScheduledTaskEditorHost
          environmentId={creationEnvironmentId}
          task={null}
          onClose={() => setCreating(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * Mounted only while the section is open. A closed section still reads quiet thread shells
 * through `RunOwnershipStatus` (reply stamps), just not this list's.
 */
function ScheduledTaskList(props: { entries: ReadonlyArray<TaskEntry> }) {
  const shells = useQuietThreadShells();
  const lastVisited = useUiStateStore((state) => state.threadLastVisitedAtById);
  const [openKeys] = useLocalStorage(SCHEDULED_TASK_OPEN_KEY, NO_KEYS, TaskKeys);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const collapsedMasters = useCollapsedStarredMasters();
  const views = new Map(props.entries.map((entry) => [entry.environmentId, entry.view] as const));
  const runsByTask = new Map<string, EnvironmentThreadShell[]>();
  for (const shell of shells) {
    const owner = views.get(shell.environmentId)?.ownerOf(shell.id);
    if (owner == null) continue;
    const key = taskKey(shell.environmentId, owner.taskId);
    runsByTask.set(key, [...(runsByTask.get(key) ?? []), shell]);
  }
  const starredByRun = groupStarredSubagents(shells);
  const active = props.entries.filter((entry) => !scheduledTaskArchived(entry.task));
  const archived = props.entries.filter((entry) => scheduledTaskArchived(entry.task));
  const runsOf = (entry: TaskEntry) =>
    runsByTask.get(taskKey(entry.environmentId, entry.task.id)) ?? NO_RUNS;
  const needsAttention = (entry: TaskEntry) => runsOf(entry).some(runWaitsOnYou);

  const row = (entry: TaskEntry) => {
    const key = taskKey(entry.environmentId, entry.task.id);
    const runs = runsOf(entry);
    return (
      <FoldingTaskRow
        key={key}
        environmentId={entry.environmentId}
        task={entry.task}
        runs={runs}
        counts={entry.view.runCount(entry.task.id)}
        open={openKeys.includes(key)}
        attention={needsAttention(entry)}
        unread={runs.some((shell) => {
          const input = {
            ...shell,
            lastVisitedAt: resolveThreadLastVisitedAt(
              shell.lastVisitedAt,
              lastVisited[scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id))],
            ),
          };
          return hasUnseenCompletion(input) || hasUnseenRunFailure(input);
        })}
        starredByRun={starredByRun}
        collapsedMasters={collapsedMasters}
      />
    );
  };

  return (
    <>
      {active.map(row)}
      {archived.length > 0 ? (
        <li className="list-none">
          <CollapsibleSectionHeader
            expanded={archivedOpen}
            onClick={() => setArchivedOpen(!archivedOpen)}
            accessory={
              !archivedOpen && archived.some(needsAttention) ? <NeedsAttentionDot /> : null
            }
          >
            {`Archived · ${archived.length}`}
          </CollapsibleSectionHeader>
          {archivedOpen ? <ul>{archived.map(row)}</ul> : null}
        </li>
      ) : null}
    </>
  );
}

function TaskLabel(props: { task: ScheduledTask }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <>
      <CalendarClockIcon aria-hidden className="size-4 shrink-0" />
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{props.task.title}</span>
        <span className="truncate text-xs text-muted-foreground">
          {scheduledTaskSummary(props.task, timestampFormat)}
        </span>
      </span>
    </>
  );
}

function FoldingTaskRow(props: {
  environmentId: EnvironmentId;
  task: ScheduledTask;
  /** The task's runs with a loaded shell, in no particular order. */
  runs: ReadonlyArray<EnvironmentThreadShell>;
  counts: { total: number; unarchived: number };
  open: boolean;
  attention: boolean;
  unread: boolean;
  starredByRun: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>;
  collapsedMasters: ReadonlySet<string>;
}) {
  const { environmentId, task } = props;
  const key = taskKey(environmentId, task.id);
  const toggle = () =>
    writeLocalStorageValue(
      SCHEDULED_TASK_OPEN_KEY,
      (keys: ReadonlyArray<string>) =>
        keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key],
      NO_KEYS,
      TaskKeys,
    );
  return (
    <li className="list-none">
      <div data-testid="sidebar-scheduled-task" className="flex items-center gap-0.5">
        <button
          type="button"
          aria-label={`Runs of ${task.title}`}
          aria-expanded={props.open}
          onClick={toggle}
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3 transition-transform", props.open && "rotate-90")}
          />
        </button>
        <Link
          {...scheduledTaskPath(environmentId, task.id)}
          className={cn(
            "flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1 text-left text-sm hover:bg-sidebar-row-hover",
            props.attention
              ? "text-destructive"
              : "text-sidebar-muted-foreground hover:text-sidebar-foreground",
          )}
        >
          <TaskLabel task={task} />
        </Link>
        {props.attention ? <NeedsAttentionDot /> : null}
        {!props.open && props.unread ? (
          <span
            role="img"
            aria-label="Unread"
            className="size-2 shrink-0 rounded-full bg-primary"
          />
        ) : null}
      </div>
      {props.open ? (
        <TaskRuns
          environmentId={environmentId}
          task={task}
          runs={props.runs}
          counts={props.counts}
          starredByRun={props.starredByRun}
          collapsedMasters={props.collapsedMasters}
        />
      ) : null}
    </li>
  );
}

function TaskRuns(props: {
  environmentId: EnvironmentId;
  task: ScheduledTask;
  runs: ReadonlyArray<EnvironmentThreadShell>;
  counts: { total: number; unarchived: number };
  starredByRun: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>;
  collapsedMasters: ReadonlySet<string>;
}) {
  const { environmentId, task } = props;
  const history = useEnvironmentQuery(
    serverEnvironment.scheduledTaskRunThreads({
      environmentId,
      input: { id: task.id, limit: 5, unarchivedOnly: true },
    }),
  );
  const refresh = history.refresh;
  // Any change to the task, or to which runs it owns or has archived, may change the page.
  const version = JSON.stringify([task, props.counts]);
  const seen = useRef(version);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server's run page follows task pushes and ownership answers; it is fetched again, nothing is mirrored.
  useEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    refresh();
  }, [version, refresh]);
  const rows = newestRunRows(history.data?.threads ?? null, props.runs);

  return (
    <ul className="ms-6">
      {rows.map((row) => {
        const ref = scopeThreadRef(environmentId, row.threadId);
        const key = scopedThreadKey(ref);
        const starred = props.starredByRun.get(key) ?? [];
        const collapsed = props.collapsedMasters.has(key);
        return (
          <li key={key} className="list-none">
            <SidebarRunRow threadRef={ref} fallback={row.fallback} title={row.title} />
            {starred.length > 0 ? (
              <ul>
                <StarredSubagentToggle
                  masterKey={key}
                  count={starred.length}
                  collapsed={collapsed}
                />
                {collapsed
                  ? null
                  : starred.map((agent) => (
                      <li key={agent.id} className="ms-3 list-none">
                        <SidebarRunRow
                          threadRef={scopeThreadRef(agent.environmentId, agent.id)}
                          fallback={{ runId: null, status: null, unread: false }}
                          title={agent.title}
                        />
                      </li>
                    ))}
              </ul>
            ) : null}
          </li>
        );
      })}
      {history.error !== null ? (
        <li className="list-none px-2 py-1 text-xs text-destructive" role="alert">
          Could not load runs: {history.error}
        </li>
      ) : null}
      {props.counts.total > rows.length ? (
        <li className="list-none">
          <Link
            {...scheduledTaskPath(environmentId, task.id)}
            className="flex min-h-7 items-center rounded-md px-2 text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          >
            {`Show all ${props.counts.total} ›`}
          </Link>
        </li>
      ) : null}
    </ul>
  );
}

/** Keeps one environment's run ownership current and shows why it could not be read. */
function RunOwnershipStatus(props: { environmentId: EnvironmentId }) {
  const { error } = useRunOwnership(props.environmentId);
  if (error === null) return null;
  return (
    <p className="px-2.5 py-1 text-xs text-destructive" role="alert">
      {`Scheduled runs could not be classified: ${error}`}
    </p>
  );
}
