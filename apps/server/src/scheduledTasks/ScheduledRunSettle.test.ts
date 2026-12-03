import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { type ScheduledRunForSettle, selectRunsToSettle } from "./ScheduledRunSettle.ts";

type Candidate = ProjectionStore.ProjectionSettlementCandidate;

const NOW_MS = Date.parse("2026-11-16T12:00:00.000Z");
const at = (iso: string) => DateTime.makeUnsafe(iso);

const candidate = (id: string, overrides: Partial<Candidate> = {}): Candidate => ({
  id: ThreadId.make(id),
  projectId: ProjectId.make("p"),
  branch: null,
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
  linkedPullRequest: null,
  createdAt: at("2026-11-16T08:00:00.000Z"),
  updatedAt: at("2026-11-16T08:05:00.000Z"),
  archivedAt: null,
  settledOverride: null,
  pinnedAt: null,
  autoSettleDisabledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  latestUserMessageAt: null,
  latestResumingMessageAt: null,
  status: "completed",
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  ...overrides,
});

const run = (
  id: string,
  hour: number,
  input: {
    candidate?: Partial<Candidate> | null;
    userMessageIds?: ReadonlyArray<string>;
    unsettledByHand?: boolean;
    inChatList?: boolean;
  } = {},
): ScheduledRunForSettle => ({
  threadId: ThreadId.make(id),
  createdAt: `2026-11-16T${String(hour).padStart(2, "0")}:00:00.000Z`,
  unsettledByHand: input.unsettledByHand ?? false,
  inChatList: input.inChatList ?? false,
  userMessageIds: input.userMessageIds ?? [],
  candidate: input.candidate === null ? null : candidate(id, input.candidate),
});

const settled = (runs: ReadonlyArray<ScheduledRunForSettle>) =>
  selectRunsToSettle(runs, NOW_MS).map((thread) => thread.id);

describe("selectRunsToSettle", () => {
  it("keeps the newest run by creation time and settles the older ones", () => {
    // Listed out of order, and the newest one failed: it still stays.
    expect(
      settled([
        run("r2", 2),
        run("r4", 4, { candidate: { status: "failed" } }),
        run("r1", 1),
        run("r3", 3),
      ]),
    ).toEqual(["r3", "r2", "r1"]);
  });

  it("never settles a run in the chat list, which still counts as newest (.30)", () => {
    expect(
      settled([run("newest", 10), run("listed", 9, { inChatList: true }), run("old", 8)]),
    ).toEqual(["old"]);
  });

  it("counts a newest run upstream would not settle (running, settled) as the newest", () => {
    expect(settled([run("r1", 1), run("r2", 2), run("r3", 3, { candidate: null })])).toEqual([
      "r2",
      "r1",
    ]);
  });

  it.each<[string, Parameters<typeof run>[2]]>([
    ["failed", { candidate: { status: "failed" } }],
    ["not an upstream candidate (running, waiting, settled)", { candidate: null }],
    ["pinned", { candidate: { pinnedAt: at("2026-11-16T09:00:00.000Z") } }],
    [
      "auto-settle turned off",
      { candidate: { autoSettleDisabledAt: at("2026-11-16T09:00:00.000Z") } },
    ],
    ["un-settled by hand", { candidate: { settledOverride: "active" } }],
    // A later turn cleared settledOverride, but unsettledAt stays and still protects it.
    ["un-settled by hand, then continued", { unsettledByHand: true }],
    ["archived", { candidate: { archivedAt: at("2026-11-16T09:00:00.000Z") } }],
    [
      "snoozed",
      {
        candidate: {
          snoozedAt: at("2026-11-16T09:00:00.000Z"),
          snoozedUntil: at("2026-11-17T09:00:00.000Z"),
        },
      },
    ],
    ["replied to", { userMessageIds: ["scheduled-task-message:t:1:scheduled", "message-1"] }],
  ])("keeps an older run that is %s", (_, input) => {
    expect(settled([run("r1", 1, input), run("r2", 2), run("r3", 3)])).toEqual(["r2"]);
  });

  it("settles a run whose only user message is the scheduled prompt", () => {
    expect(
      settled([
        run("r1", 1, { userMessageIds: ["scheduled-task-message:t:1:scheduled"] }),
        run("r2", 2),
      ]),
    ).toEqual(["r1"]);
  });
});
