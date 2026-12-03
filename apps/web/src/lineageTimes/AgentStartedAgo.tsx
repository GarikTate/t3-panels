import { secondTick } from "@t3tools/client-runtime/clock";
import type { RuntimeSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts";
import { deriveSubagentElapsedMs, formatDuration } from "@t3tools/shared/orchestrationTiming";

type StartedAgoAgent = Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt">;

export function formatStartedAgo(startedAtIso: string | null, nowMs: number): string | null {
  if (startedAtIso === null) return null;
  const startMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startMs)) return null;
  const minutes = Math.floor((nowMs - startMs) / 60_000);
  if (!(minutes >= 1)) return "started just now";
  if (minutes < 60) return `started ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `started ${hours}h ago`;
  return `started ${Math.floor(hours / 24)}d ago`;
}

export function formatRanTitle(agent: StartedAgoAgent, nowMs: number): string {
  const elapsedMs = deriveSubagentElapsedMs(agent, nowMs);
  if (elapsedMs === null) return "";
  const duration = formatDuration(elapsedMs);
  return isOrchestrationV2WorkActive(agent.status) ? `Running for ${duration}` : `Ran ${duration}`;
}

export function AgentStartedAgo({ agent }: { agent: StartedAgoAgent }) {
  const { status, startedAt, completedAt } = agent;
  if (startedAt === null) return null;
  return (
    <span
      // "started" keeps growing after the agent finishes, so the tick is never gated on `live`.
      ref={(node) => {
        if (!node) return;
        const write = () => {
          const nowMs = Date.now();
          const text = formatStartedAgo(startedAt, nowMs) ?? "";
          if (node.textContent !== text) node.textContent = text;
          const title = formatRanTitle({ status, startedAt, completedAt }, nowMs);
          if (node.title !== title) node.title = title;
        };
        write();
        return secondTick.subscribe(write);
      }}
      className="tabular-nums"
    />
  );
}
