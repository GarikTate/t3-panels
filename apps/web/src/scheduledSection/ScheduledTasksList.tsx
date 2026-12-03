import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  scheduledTaskThreadMode,
  type EnvironmentId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { ScheduledRelativeLabel } from "../components/settings/ScheduledTasksSettings";
import { scheduleLabel } from "../components/settings/scheduledTasksSettings.logic";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Switch } from "../components/ui/switch";
import { useClientSettings } from "../hooks/useSettings";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useQuietThreadShell } from "../state/entities";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { formatEnvironmentQueryError } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { readEnvironmentScope } from "../state/session";
import { buildThreadRouteParams } from "../threadRoutes";
import { ScheduledTaskEditorHost } from "./ScheduledTaskEditorHost";
import { SCHEDULED_THREAD_MODE_LABELS } from "./scheduledModes";
import { scheduledTaskArchived, scheduledTaskPath } from "./scheduledSection.logic";

const scheduledListTasksAtom = environmentAtomList("web-scheduled-list-tasks", (environmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

type ListedTask = { readonly environmentId: EnvironmentId; readonly task: ScheduledTask };

function lastRunVariant(status: ScheduledTask["lastRunStatus"]) {
  if (status === "failed") return "error";
  if (status === "succeeded") return "success";
  if (status === "running") return "info";
  return "outline";
}

export function ScheduledTasksList() {
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connected = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const connectedIds =
    primaryEnvironmentId !== null && connected.includes(primaryEnvironmentId)
      ? [primaryEnvironmentId, ...connected.filter((id) => id !== primaryEnvironmentId)]
      : connected;
  const results = useAtomValue(scheduledListTasksAtom(environmentIdsKey(connectedIds)));
  const creationEnvironmentId: EnvironmentId | undefined = connectedIds[0];

  const needle = query.trim().toLowerCase();
  const listed: ListedTask[] = connectedIds.flatMap((environmentId, index) =>
    (AsyncResult.getOrElse(results[index]!, () => null)?.tasks ?? [])
      .filter(
        (task) =>
          needle === "" ||
          task.title.toLowerCase().includes(needle) ||
          task.prompt.toLowerCase().includes(needle),
      )
      .map((task) => ({ environmentId, task })),
  );
  const active = listed.filter(({ task }) => !scheduledTaskArchived(task));
  const finished = listed.filter(({ task }) => scheduledTaskArchived(task));
  const loaded = results.some((result) => AsyncResult.isSuccess(result));
  const errors = connectedIds.flatMap((environmentId, index) => {
    const result = results[index]!;
    return result._tag === "Failure"
      ? [{ environmentId, message: formatEnvironmentQueryError(result.cause) }]
      : [];
  });
  const environmentLabel = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    "Unknown machine";
  const showEnvironment = environments.length > 1;
  const offline = environments.filter(
    (environment) => environment.connection.phase !== "connected",
  );

  return (
    <AppRouteModal label="Scheduled">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">Scheduled</h1>
          <Button
            size="sm"
            variant="outline"
            disabled={creationEnvironmentId === undefined}
            onClick={() => setCreating(true)}
          >
            + New task
          </Button>
          <AppRouteModalClose />
        </header>
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-5 text-sm">
          <div>
            <Input
              aria-label="Search tasks"
              placeholder="Search tasks"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {errors.map(({ environmentId, message }) => (
            <p key={environmentId} role="alert" className="text-destructive">
              Could not load scheduled tasks on {environmentLabel(environmentId)}: {message}
            </p>
          ))}
          {offline.map((environment) => (
            <p key={environment.environmentId} className="text-muted-foreground">
              {environment.label}: Not connected
            </p>
          ))}
          {!loaded && errors.length === 0 && connectedIds.length > 0 ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : null}
          {loaded && listed.length === 0 ? (
            <p className="text-muted-foreground">
              {needle === "" ? "No scheduled tasks yet" : "No tasks match your search"}
            </p>
          ) : null}
          {active.length > 0 ? (
            <div data-testid="scheduled-tasks-active">
              <SettingsSection title="Active">
                {active.map((entry) => (
                  <TaskListRow
                    key={`${entry.environmentId}:${entry.task.id}`}
                    {...entry}
                    machine={showEnvironment ? environmentLabel(entry.environmentId) : null}
                  />
                ))}
              </SettingsSection>
            </div>
          ) : null}
          {finished.length > 0 ? (
            <div data-testid="scheduled-tasks-finished" className="border-t pt-6">
              <SettingsSection title="Finished">
                {finished.map((entry) => (
                  <TaskListRow
                    key={`${entry.environmentId}:${entry.task.id}`}
                    {...entry}
                    machine={showEnvironment ? environmentLabel(entry.environmentId) : null}
                  />
                ))}
              </SettingsSection>
            </div>
          ) : null}
        </div>
      </div>
      {creating && creationEnvironmentId !== undefined ? (
        <ScheduledTaskEditorHost
          environmentId={creationEnvironmentId}
          task={null}
          onClose={() => setCreating(false)}
        />
      ) : null}
    </AppRouteModal>
  );
}

function TaskListRow(props: ListedTask & { machine: string | null }) {
  const { environmentId, task } = props;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [busy, setBusy] = useState(false);
  const canToggle = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
  });
  const threadMode = scheduledTaskThreadMode(task);
  const onToggle = async () => {
    if (busy || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    setBusy(true);
    const result = await toggle({ environmentId, input: { id: task.id, enabled: !task.enabled } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not update scheduled task",
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  return (
    <SettingsRow
      data-testid="scheduled-task-row"
      className="relative hover:bg-accent/40"
      title={
        // The title link stretches over the row; the switch and chat link sit above it.
        <Link
          {...scheduledTaskPath(environmentId, task.id)}
          className="outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        >
          {task.title}
        </Link>
      }
      description={<span className="line-clamp-2 whitespace-pre-line">{task.prompt}</span>}
      status={
        <div className="flex flex-wrap items-center gap-2">
          <span>
            {scheduleLabel(task.schedule, timestampFormat)} ·{" "}
            {task.blockedByPolicy !== undefined ? (
              task.blockedByPolicy
            ) : !task.enabled ? (
              "Paused"
            ) : task.schedule.type === "webhook" ? (
              "Listening"
            ) : task.nextRunAt ? (
              <>
                Next run <ScheduledRelativeLabel value={task.nextRunAt} />
              </>
            ) : (
              "Not scheduled"
            )}
          </span>
          <Badge variant="outline">
            {threadMode === "new_thread" ? (
              SCHEDULED_THREAD_MODE_LABELS.new_thread
            ) : (
              <>
                Same session · in{" "}
                {task.threadId !== null ? (
                  <ChatLink environmentId={environmentId} threadId={task.threadId} />
                ) : (
                  "its chat"
                )}
              </>
            )}
          </Badge>
          <Badge variant="outline">{task.modelSelection.model}</Badge>
          {props.machine !== null ? <Badge variant="outline">{props.machine}</Badge> : null}
          {task.lastRunStatus !== "never" ? (
            <Badge variant={lastRunVariant(task.lastRunStatus)}>{task.lastRunStatus}</Badge>
          ) : null}
        </div>
      }
      control={
        <Switch
          className="relative"
          checked={task.enabled}
          disabled={busy || !canToggle}
          aria-label={`Enable ${task.title}`}
          onCheckedChange={() => void onToggle()}
        />
      }
    />
  );
}

export function ChatLink(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const title = useQuietThreadShell(ref)?.title.trim();
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      className="relative max-w-64 truncate underline underline-offset-2 hover:text-foreground"
    >
      {title || "Open thread"}
    </Link>
  );
}
