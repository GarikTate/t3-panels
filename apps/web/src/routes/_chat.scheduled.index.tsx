import { createFileRoute } from "@tanstack/react-router";

import { ScheduledTasksList } from "../scheduledSection/ScheduledTasksList";

export const Route = createFileRoute("/_chat/scheduled/")({
  component: ScheduledTasksList,
});
