import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { ScheduledTaskPage } from "../scheduledSection/ScheduledTaskPage";

function ScheduledTaskRoute() {
  const { environmentId, taskId } = Route.useParams();
  return (
    <ScheduledTaskPage
      environmentId={environmentId as EnvironmentId}
      taskId={taskId as ScheduledTaskId}
    />
  );
}

export const Route = createFileRoute("/_chat/scheduled/$environmentId/$taskId")({
  component: ScheduledTaskRoute,
});
