// An in-process environment for app render scenarios: a fetch stub for its HTTP API and a
// session that answers the shell, thread and config subscriptions from fixtures. Other RPCs
// stay pending so nothing retries on timers. Everything above the wire is the app's own.
import {
  type AssetCreateUrlResult,
  AuthStandardClientScopes,
  EnvironmentId,
  EventId,
  ExecutionEnvironmentDescriptor,
  MessageId,
  NodeId,
  OrchestrationV2DispatchCommandError,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ServerConfig,
  type ServerSettings,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  WsRpcGroup,
  type VcsStatusStreamEvent,
  type ModelSelection,
  type OrchestrationProjectShell,
  type OrchestrationV2Command,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type TerminalMetadataStreamEvent,
  type ScheduledTask,
  ScheduledTaskError,
  type ScheduledTaskId,
  type ScheduledTaskListResult,
  type ScheduledTaskListRunThreadsInput,
  type ScheduledTaskRunThread,
  type OrchestrationV2GetOlderSettledThreadsInput,
  type OrchestrationV2OlderSettledThreadsPage,
  type OrchestrationV2ShellSnapshot,
  type ScheduledRunChatListInput,
  type ScheduledRunOwnershipInput,
  type ScheduledRunOwnershipResult,
  type ServerConfigStreamEvent,
  scheduledRunThreadStatus,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskUpsertInput,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import type {
  ConnectionAttemptError,
  ConnectionCatalogEntry,
  EnvironmentConnectionLease,
  RouteCheck,
} from "@t3tools/client-runtime/connection";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { APP_VERSION } from "~/branding";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { RpcSchema } from "effect/rpc";

export const ENVIRONMENT_ID = EnvironmentId.make("environment-render");
export const PROJECT_ID = ProjectId.make("project-render");
const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

const descriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "Render scenarios",
  platform: { os: "linux", arch: "x64" },
  // A matching version, since a mismatch adds an update banner a typical user never sees.
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    repositoryIdentity: true,
    sideChats: true,
    freshContext: true,
    fileAttachments: { maxUploadBytes: 10_000_000 },
  },
};
const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};

const readyProvider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
) => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-03-17T19:12:28.000Z",
  models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
});
export const CODEX_PROVIDER = readyProvider(CODEX, "codex", [
  { slug: "gpt-5.4", name: "GPT-5.4" },
  { slug: "gpt-5.5", name: "GPT-5.5" },
]);
export const CLAUDE_PROVIDER = {
  ...readyProvider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
  ]),
  slashCommands: [{ name: "compact" }],
};

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
const makeServerConfig = (
  providers: ReadonlyArray<unknown>,
  supportsIssues = false,
): ServerConfig => ({
  ...decodeServerConfig({
    threadLinkMetadata: true,
    environment: {
      ...descriptor,
      capabilities: { ...descriptor.capabilities, issues: supportsIssues },
    },
    auth,
    cwd: "/workspace/render",
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  }),
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
});
let baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
const serverConfig = (): ServerConfig =>
  withRunOwnership(withScheduledTaskCapabilities(shellServerConfig()));
// A server only leaves threads out of the shell when it serves their families.
const shellServerConfig = (): ServerConfig =>
  threads.some((thread) => !inShell(thread))
    ? { ...withServerSettings(baseServerConfig), shellThreadFamilies: true }
    : withServerSettings(baseServerConfig);

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
};

const base = (threadId: ThreadId, runId: RunId, id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: AT,
  completedAt: AT,
  updatedAt: AT,
});

function userItem(threadId: ThreadId, runId: RunId, id: string, ordinal: number, text: string) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
  } satisfies OrchestrationV2TurnItem;
}

export function assistantItem(
  threadId: ThreadId,
  runId: RunId,
  id: string,
  ordinal: number,
  text: string,
  streaming = false,
) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming,
    ...(streaming ? { status: "running" as const, completedAt: null } : {}),
  } satisfies OrchestrationV2TurnItem;
}

function run(
  threadId: ThreadId,
  id: RunId,
  ordinal: number,
  userMessageId: string,
  modelSelection: ModelSelection = MODEL,
) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: AT,
    startedAt: AT,
    completedAt: AT,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run;
}

const archivedNow = (threadId: ThreadId) =>
  threads.some((thread) => thread.id === threadId && thread.archived === true);

// Like the server, a pinned (starred) subagent and a run in the chat list stay in the shell.
const inShell = (thread: FakeThread) =>
  !thread.olderSettled &&
  !thread.archived &&
  (!thread.offShell || thread.pinned === true || chatListRunThreads.includes(thread.id));

export interface FakeThread {
  /** Makes this a side chat of that thread. */
  readonly sideChatOf?: ThreadId;
  /** Makes this a subagent of that thread. */
  readonly subagentOf?: ThreadId;
  /** Left out of the shell like an idle subagent; only its family read returns it. */
  readonly offShell?: true;
  readonly pinned?: true;
  /** ISO wake time. */
  readonly snoozedUntil?: string;
  /** ISO visit time, in place of the fixed one. */
  readonly lastVisitedAt?: string;
  /** Makes this a subagent the provider started under that thread, which takes no messages. */
  readonly providerSubagentOf?: ThreadId;
  /** Makes this an older settled thread the shell leaves out; only its family read returns it. */
  readonly olderSettled?: true;
  /** Settled after the older-settled cut, so the shell keeps it. */
  readonly settled?: true;
  readonly deleted?: true;
  /** Archived: out of the shell, and an archived run in ownership answers. */
  readonly archived?: true;
  /** Waiting on this kind of runtime request, such as an approval or user input. */
  readonly pendingRequest?: "permission" | "user_input";
  readonly tags?: ReadonlyArray<string>;
  readonly id: ThreadId;
  readonly title: string;
  /** Defaults to GPT-5.4 on Codex. */
  readonly modelSelection?: ModelSelection;
  /** The first is the thread's active provider thread. */
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly issues?: OrchestrationV2ThreadShell["issues"];
  readonly pullRequests?: OrchestrationV2ThreadShell["pullRequests"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runtimeRequests?: OrchestrationV2ThreadProjection["runtimeRequests"];
}

/** A thread of `turns` user prompts, each answered in markdown with a list and inline code. */
export function threadWithHistory(
  name: string,
  turns: number,
  modelSelection: ModelSelection = MODEL,
): FakeThread {
  const id = ThreadId.make(name);
  const runs: OrchestrationV2Run[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const runId = RunId.make(`${name}-run-${turn}`);
    runs.push(run(id, runId, turn + 1, `${name}-user-${turn}`, modelSelection));
    items.push(
      userItem(id, runId, `${name}-user-${turn}`, turn * 2, `${name}: question ${turn}`),
      assistantItem(
        id,
        runId,
        `${name}-assistant-${turn}`,
        turn * 2 + 1,
        `Answer ${turn} for ${name}.\n\n- checked \`Sidebar.tsx\`\n- ran the tests\n\n` +
          "The width is now `clamp(next, MIN_WIDTH, MAX_WIDTH)`, so the layout no longer jumps.",
      ),
    );
  }
  return { id, title: `Thread ${name}`, modelSelection, runs, items };
}

/** A one-turn thread whose agent waits on an answer to one question. */
export function threadWithQuestion(name: string, question: string): FakeThread {
  const thread = threadWithHistory(name, 1);
  const requestId = RuntimeRequestId.make(`${name}-request`);
  return {
    ...thread,
    items: [
      ...thread.items,
      {
        ...base(thread.id, RunId.make(`${name}-run-0`), `${name}-question`, 2),
        type: "user_input_request",
        requestId,
        responseMode: "message",
        questions: [
          {
            id: "choice",
            header: "Choice",
            question,
            required: true,
            allowCustomAnswer: false,
            options: [{ label: "Continue", value: "continue", description: "Resume work" }],
          },
        ],
      },
    ],
    runtimeRequests: [
      {
        id: requestId,
        nodeId: NodeId.make(`${name}-node`),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: AT,
        resolvedAt: null,
      },
    ],
  };
}

const parentOf = (thread: FakeThread) =>
  thread.sideChatOf ?? thread.subagentOf ?? thread.providerSubagentOf;

function shellOf(thread: FakeThread): OrchestrationV2ThreadShell {
  const latest = thread.runs.at(-1);
  const modelSelection = thread.modelSelection ?? MODEL;
  return {
    id: thread.id,
    projectId: PROJECT_ID,
    title: thread.title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: thread.providerThreads?.[0]?.id ?? null,
    ...(thread.issues === undefined ? {} : { issues: thread.issues }),
    ...(thread.pullRequests === undefined ? {} : { pullRequests: thread.pullRequests }),
    lineage: {
      rootThreadId: parentOf(thread) ?? thread.id,
      parentThreadId: parentOf(thread) ?? null,
      relationshipToParent: thread.subagentOf || thread.providerSubagentOf ? "subagent" : null,
      ...(thread.sideChatOf ? { sideChat: true } : {}),
    },
    forkedFrom: null,
    createdBy: thread.providerSubagentOf ? "agent" : "user",
    creationSource: thread.providerSubagentOf ? "provider" : "web",
    latestRunId: latest?.id ?? null,
    activeRunId: null,
    // Idle reads as waiting on the user, which shows a per-second duration in the sidebar.
    status: latest?.status ?? "idle",
    latestRunCompletedAt: latest?.completedAt ?? null,
    pendingRuntimeRequest: thread.pendingRequest
      ? {
          id: RuntimeRequestId.make(`${thread.id}-request`),
          kind: thread.pendingRequest,
          createdAt: AT,
        }
      : null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: thread.items.length,
    visibleItemCount: thread.items.length,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: thread.olderSettled || thread.settled ? "settled" : null,
    settledAt: thread.olderSettled ? AT : thread.settled ? SETTLED_RECENTLY : null,
    pinnedAt: thread.pinned ? AT : null,
    snoozedUntil: thread.snoozedUntil ? DateTime.makeUnsafe(thread.snoozedUntil) : null,
    snoozedAt: thread.snoozedUntil ? AT : null,
    lastVisitedAt: visitedAt(thread),
    deletedAt: thread.deleted ? AT : null,
    ...(thread.tags ? { tags: [...thread.tags] } : {}),
  };
}

function projectionOf(thread: FakeThread): OrchestrationV2ThreadProjection {
  const shell = shellOf(thread);
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = thread.items.map(
    (item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: thread.id,
      sourceItemId: item.id,
      item,
    }),
  );
  return {
    thread: {
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      branch: shell.branch,
      worktreePath: shell.worktreePath,
      activeProviderThreadId: shell.activeProviderThreadId,
      lineage: shell.lineage,
      forkedFrom: null,
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: AT,
      updatedAt: AT,
      archivedAt: null,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      lastVisitedAt: visitedAt(thread),
      deletedAt: thread.deleted ? AT : null,
    },
    runs: [...thread.runs],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [...(thread.providerThreads ?? [])],
    providerTurns: [],
    runtimeRequests: [...(thread.runtimeRequests ?? [])],
    messages: [],
    plans: [],
    turnItems: [...thread.items],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: AT,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Keyed by thread id: a live thread subscription's queue, for pushing events to it.
const threadSubscribers = new Map<string, Queue.Queue<OrchestrationV2ThreadStreamItem>>();
const shellSubscribers = new Set<Queue.Queue<OrchestrationV2ShellStreamItem>>();
let terminalMetadataSubscriber: Queue.Queue<TerminalMetadataStreamEvent> | null = null;
let threads: ReadonlyArray<FakeThread> = [];
let dispatched: OrchestrationV2Command[] = [];
let acceptCommands = false;
let answerProjectFiles = false;
let projects: ReadonlyArray<OrchestrationProjectShell> = [project];
let holdCommand: (command: OrchestrationV2Command) => boolean = () => false;
let pendingDispatches: Array<{
  readonly command: OrchestrationV2Command;
  readonly reply: Deferred.Deferred<never, OrchestrationV2DispatchCommandError>;
}> = [];
let pendingAssetUrls: Array<Deferred.Deferred<AssetCreateUrlResult>> = [];
let sequence = 1;
let vcsStatusSubscriber: Queue.Queue<VcsStatusStreamEvent> | null = null;
// Part A: scheduled tasks. Null means the scenario did not ask, so those RPCs stay pending.
const scheduledTaskSubscribers = new Set<Queue.Queue<ScheduledTaskListResult>>();
let scheduledTasks: ReadonlyArray<ScheduledTask> | null = null;
let runThreadsByTask: Readonly<Record<string, ReadonlyArray<ScheduledTaskRunThread>>> | null = null;
let runThreadCalls: string[] = [];
let runThreadsFailure: string | null = null;
// Failed by dropConnection(); while `reconnectGate` is set, new connections wait for it.
let sessionClosed = Deferred.makeUnsafe<never, ConnectionAttemptError>();
let reconnectGate: Deferred.Deferred<void> | null = null;

const subscribe = <A>(first: ReadonlyArray<A>, register?: (queue: Queue.Queue<A>) => () => void) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<A>();
      yield* Queue.offerAll(queue, first);
      if (register) {
        const unregister = register(queue);
        yield* Effect.addFinalizer(() => Effect.sync(unregister));
      }
      return Stream.fromQueue(queue);
    }),
  );

const handlers: Record<string, (input: never) => unknown> = {
  [ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata]: (input: {
    readonly threadIds: ReadonlyArray<ThreadId>;
  }) =>
    Effect.sync(() =>
      Object.fromEntries(
        threads
          .filter((thread) => !thread.deleted && input.threadIds.includes(thread.id))
          .map((thread) => [thread.id, { title: thread.title, projectId: project.id }]),
      ),
    ),
  // Recorded, and accepted only when the scenario asks, since a pending command holds every
  // later command on its thread. Accepted commands' events never arrive; an accepted archive or
  // unarchive changes only what later reads answer.
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
    Effect.suspend(() => {
      dispatched.push(command);
      if (acceptCommands && !holdCommand(command)) {
        if (command.type === "thread.archive" || command.type === "thread.unarchive") {
          const archive = command.type === "thread.archive";
          threads = threads.map((thread) => {
            if (thread.id !== command.threadId) return thread;
            const { archived: _archived, ...unarchived } = thread;
            return archive ? { ...unarchived, archived: true } : unarchived;
          });
        }
        if (command.type !== "thread.fork" || !command.sideChat || shellSubscribers.size === 0)
          return Effect.succeed({ sequence: sequence + 1 });
        const fork: FakeThread = {
          id: command.targetThreadId,
          title: command.title ?? "Side chat",
          sideChatOf: command.sourceThreadId,
          runs: [],
          items: [],
        };
        threads = [...threads, fork];
        sequence += 1;
        const update: OrchestrationV2ShellStreamItem = {
          kind: "thread.updated",
          sequence,
          location: "active",
          thread: shellOf(fork),
        };
        return Effect.forEach(shellSubscribers, (queue) => Queue.offer(queue, update), {
          discard: true,
        }).pipe(Effect.as({ sequence }));
      }
      const reply = Deferred.makeUnsafe<never, OrchestrationV2DispatchCommandError>();
      pendingDispatches.push({ command, reply });
      return Deferred.await(reply);
    }),
  // Held like any other unanswered call, until `answerAssetUrls`.
  [WS_METHODS.assetsCreateUrl]: () =>
    Effect.suspend(() => {
      const reply = Deferred.makeUnsafe<AssetCreateUrlResult>();
      pendingAssetUrls.push(reply);
      return Deferred.await(reply);
    }),
  [WS_METHODS.subscribeTerminalMetadata]: () =>
    subscribe<TerminalMetadataStreamEvent>([{ type: "snapshot", terminals: [] }], (queue) => {
      terminalMetadataSubscriber = queue;
      return () => {
        if (terminalMetadataSubscriber === queue) terminalMetadataSubscriber = null;
      };
    }),
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
    subscribe<OrchestrationV2ShellStreamItem>(
      [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 1,
            snapshotSequence: sequence,
            projects,
            threads: threads.filter(inShell).map(shellOf),
            archivedThreads: [],
            ...olderSettledCut(),
          },
        },
        { kind: "synchronized" },
      ],
      (queue) => {
        shellSubscribers.add(queue);
        return () => {
          shellSubscribers.delete(queue);
        };
      },
    ),
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { readonly threadId: ThreadId }) => {
    const thread = threads.find((candidate) => candidate.id === input.threadId);
    if (!thread) return Stream.never;
    return subscribe<OrchestrationV2ThreadStreamItem>(
      [
        { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
        { kind: "synchronized" },
      ],
      (queue) => {
        threadSubscribers.set(thread.id, queue);

        // A replaced subscription closes after its successor registers.
        return () => {
          if (threadSubscribers.get(thread.id) === queue) threadSubscribers.delete(thread.id);
        };
      },
    );
  },
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: { readonly threadId: ThreadId }) => {
    const rootOf = (thread: FakeThread) => parentOf(thread) ?? thread.id;
    const requested = threads.find((candidate) => candidate.id === input.threadId);
    return Effect.succeed({
      snapshotSequence: sequence,
      threads: requested
        ? threads.filter((thread) => rootOf(thread) === rootOf(requested)).map(shellOf)
        : [],
    });
  },
  [WS_METHODS.subscribeVcsStatus]: () =>
    subscribe<VcsStatusStreamEvent>([], (queue) => {
      vcsStatusSubscriber = queue;
      return () => {
        if (vcsStatusSubscriber === queue) vcsStatusSubscriber = null;
      };
    }),
  // Opt-in, since answering lets new drafts open, including the index route's automatic one.
  [WS_METHODS.projectsReadFile]: (input: { readonly relativePath: string }) =>
    answerProjectFiles
      ? Effect.succeed({
          relativePath: input.relativePath,
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        })
      : Effect.never,
  [WS_METHODS.subscribeServerConfig]: () => subscribeConfig(),
  // Part A: scheduled tasks. Unanswered unless the scenario passes `scheduledTasks`.
  [WS_METHODS.scheduledTasksSubscribe]: () =>
    scheduledTasks === null
      ? Stream.never
      : subscribe<ScheduledTaskListResult>([{ tasks: scheduledTasks }], (queue) => {
          scheduledTaskSubscribers.add(queue);
          return () => {
            scheduledTaskSubscribers.delete(queue);
          };
        }),
  [WS_METHODS.scheduledTasksListRunThreads]: (input: ScheduledTaskListRunThreadsInput) =>
    Effect.suspend(() => {
      runThreadCalls.push(input.id);
      if (runThreadsFailure !== null) {
        return Effect.fail(new ScheduledTaskError({ message: runThreadsFailure }));
      }
      if (runThreadsByTask === null) return Effect.never;
      const rows = (runThreadsByTask[input.id] ?? [])
        .map((run) => ({ ...run, archived: run.archived || archivedNow(run.threadId) }))
        .filter((run) => input.unarchivedOnly !== true || !run.archived);
      // Fixtures list rows newest first, so a cursor pages by position.
      const start =
        input.cursor === undefined
          ? 0
          : rows.findIndex((run) => run.threadId === input.cursor!.threadId) + 1;
      const limit = input.limit ?? 50;
      const page = rows.slice(start, start + limit);
      const last = page.at(-1);
      const nextCursor =
        start + limit < rows.length && last !== undefined
          ? { lastRunAt: last.lastRunAt, threadId: last.threadId }
          : null;
      const bound = boundChatRow(input);
      return Effect.succeed({
        threads: bound === null ? page : [bound, ...page],
        truncated: nextCursor !== null,
        nextCursor,
      });
    }),
};

// Unanswered calls stay pending, like a server that has not replied yet.
const client = new Proxy(handlers, {
  get: (target, method: string) =>
    target[method] ??
    (() => {
      const rpc = WsRpcGroup.requests.get(method);
      return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
    }),
});

const session: EnvironmentConnectionLease["session"] = {
  client: client as unknown as WsRpcProtocolClient,
  initialConfig: Effect.sync(serverConfig),
  subscribeServerConfig: () => subscribeConfig(),
  ready: Effect.void,
  probe: Effect.void,
  inboundFrames: Effect.succeed(0),
  closed: Effect.suspend(() => Deferred.await(sessionClosed)),
};

/** Stands in for client-runtime's ConnectionDriver: every connection opens the session above. */
export const fakeDriver = {
  connect: (
    entry: ConnectionCatalogEntry,
  ): Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope> =>
    Effect.suspend(() =>
      reconnectGate === null ? Effect.void : Deferred.await(reconnectGate),
    ).pipe(
      Effect.as({
        prepared: {
          environmentId: ENVIRONMENT_ID,
          label: descriptor.label,
          httpBaseUrl: window.location.origin,
          socketUrl: window.location.origin.replace(/^http/, "ws"),
          httpAuthorization: null,
          target: entry.target,
        },
        session,
        refusedRouteIds: [],
      }),
    ),
  preflight: () => Effect.succeed(true),
  checkHost: () => Effect.succeed<RouteCheck>("unchecked"),
};
export type FakeDriver = typeof fakeDriver;

const realFetch = globalThis.fetch;
const encodedDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor)(
  Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor)(descriptor),
);

/** Serves the environment's HTTP API and these threads until disposed. */
export function installFakeEnvironment(
  fixtures: ReadonlyArray<FakeThread>,
  options?: {
    readonly acceptCommands?: boolean;
    readonly answerProjectFiles?: boolean;
    readonly scheduledTasks?: ReadonlyArray<ScheduledTask>;
    readonly scheduledTaskRunThreads?: Readonly<
      Record<string, ReadonlyArray<ScheduledTaskRunThread>>
    >;
    readonly scheduledTaskThreadModes?: boolean;
    readonly secondProject?: boolean;
    readonly serverSettings?: Partial<ServerSettings>;
    /** Advertises `scheduledRunOwnership` and answers it: run thread id to its task. */
    readonly scheduledRunOwnership?: Readonly<Record<string, ScheduledTaskId>>;
    /** Leaves older settled threads out of the shell and serves their pages and counts. */
    readonly shellOlderSettled?: boolean;
    readonly keybindings?: ResolvedKeybindingsConfig;
    readonly extraProjects?: ReadonlyArray<Pick<OrchestrationProjectShell, "id" | "title">>;
    /** Commands left unanswered even when accepting, until `rejectPendingCommand`. */
    readonly holdCommand?: (command: OrchestrationV2Command) => boolean;
    readonly providers?: ReadonlyArray<unknown>;
  },
): Disposable {
  threads = fixtures;
  baseServerConfig = {
    ...makeServerConfig(
      options?.providers ?? [CODEX_PROVIDER],
      fixtures.some((thread) => (thread.issues?.length ?? 0) > 0),
    ),
    keybindings: options?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
  };
  dispatched = [];
  acceptCommands = options?.acceptCommands === true;
  answerProjectFiles = options?.answerProjectFiles === true;
  resetScheduledTasks(options);
  resetScheduledRunOwnership(options);
  serverSettings = options?.serverSettings ?? {};
  projects = [
    project,
    ...(options?.secondProject === true ? [secondProject] : []),
    ...(options?.extraProjects ?? []).map((extra) => ({
      ...project,
      ...extra,
      workspaceRoot: `/workspace/${extra.title}`,
    })),
  ];
  holdCommand = options?.holdCommand ?? (() => false);
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin) return realFetch(input, init);
    if (url.pathname === "/.well-known/t3/environment") return json(encodedDescriptor);
    if (url.pathname === "/api/auth/session") {
      return json({
        authenticated: true,
        auth,
        scopes: AuthStandardClientScopes,
        sessionMethod: "browser-session-cookie",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    // Snapshot endpoints fall back to the socket, which serves the same fixtures.
    if (/^\/(api|oauth|\.well-known)\//.test(url.pathname)) return json({}, 404);
    return realFetch(input, init);
  };
  return {
    [Symbol.dispose]: () => {
      globalThis.fetch = realFetch;
      threads = [];
      baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
      dispatched = [];
      acceptCommands = false;
      answerProjectFiles = false;
      resetScheduledTasks();
      resetScheduledRunOwnership();
      serverSettings = {};
      projects = [project];
      holdCommand = () => false;
      pendingDispatches = [];
      pendingAssetUrls = [];
    },
  };
}

/** Answers the oldest unanswered command with the server's rejection. */
export async function rejectPendingCommand(message: string): Promise<void> {
  const pending = pendingDispatches.shift();
  if (!pending) throw new Error("No pending command");
  await Effect.runPromise(
    Deferred.fail(
      pending.reply,
      new OrchestrationV2DispatchCommandError({
        commandId: pending.command.commandId,
        commandType: pending.command.type,
        message,
      }),
    ),
  );
}

export function hasPendingAssetUrl(): boolean {
  return pendingAssetUrls.length > 0;
}

/** Answers every held asset URL request, as a server that still has the file. */
export async function answerAssetUrls(): Promise<void> {
  const replies = pendingAssetUrls;
  pendingAssetUrls = [];
  for (const reply of replies) {
    await Effect.runPromise(
      Deferred.succeed(reply, { relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
    );
  }
}

/** Commands the app dispatched to the environment, oldest first. */
export function dispatchedCommands(): ReadonlyArray<OrchestrationV2Command> {
  return dispatched;
}

/** Server-side fixture change, delivered through the same shell subscription as startup. */
export async function emitShellSnapshot(fixtures: ReadonlyArray<FakeThread>): Promise<void> {
  if (shellSubscribers.size === 0) throw new Error("No live shell subscription");
  threads = fixtures;
  sequence += 1;
  for (const queue of shellSubscribers) {
    await Effect.runPromise(
      Queue.offer(queue, {
        kind: "snapshot",
        snapshot: {
          schemaVersion: 1,
          snapshotSequence: sequence,
          projects,
          threads: threads.filter(inShell).map(shellOf),
          archivedThreads: [],
          ...olderSettledCut(),
        },
      }),
    );
  }
}

type ThreadEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>["event"];

/** Answers one RPC method with `handler` until disposed. */
export function answerRpc(method: string, handler: (input: never) => unknown): Disposable {
  const previous = handlers[method];
  handlers[method] = handler;
  return {
    [Symbol.dispose]: () => {
      if (previous) handlers[method] = previous;
      else delete handlers[method];
    },
  };
}

/** Delivers one domain event, such as a run or turn-item update, to the thread's subscription. */
export async function emitThreadEvent(
  threadId: ThreadId,
  event: Pick<ThreadEvent, "type" | "payload">,
): Promise<void> {
  const queue = threadSubscribers.get(threadId);
  if (!queue) throw new Error(`No live subscription for ${threadId}`);
  sequence += 1;
  await Effect.runPromise(
    Queue.offer(queue, {
      kind: "event",
      sequence,
      event: { ...event, id: EventId.make(`event-${sequence}`), threadId, occurredAt: AT },
    } as OrchestrationV2ThreadStreamItem),
  );
}

export function runningRun(threadId: ThreadId, id: string, ordinal: number, userMessageId: string) {
  return {
    ...run(threadId, RunId.make(id), ordinal, userMessageId),
    status: "running" as const,
    completedAt: null,
  };
}

// Part A: scheduled tasks.

const secondProject: OrchestrationProjectShell = {
  ...project,
  id: ProjectId.make("project-second"),
  title: "second",
  workspaceRoot: "/workspace/second",
};
let threadModes = false;

function resetScheduledTasks(options?: {
  readonly scheduledTasks?: ReadonlyArray<ScheduledTask>;
  readonly scheduledTaskRunThreads?: Readonly<
    Record<string, ReadonlyArray<ScheduledTaskRunThread>>
  >;
  readonly scheduledTaskThreadModes?: boolean;
}) {
  scheduledTasks = options?.scheduledTasks ?? null;
  runThreadsByTask = options?.scheduledTaskRunThreads ?? null;
  threadModes = options?.scheduledTaskThreadModes === true;
  runThreadCalls = [];
  runThreadsFailure = null;
  resetScheduledTaskWrites();
  if (reconnectGate !== null) Deferred.doneUnsafe(reconnectGate, Effect.void);
  reconnectGate = null;
}

// Like a server with run history, it advertises the capability only when it serves it.
function withScheduledTaskCapabilities(config: ServerConfig): ServerConfig {
  if (runThreadsByTask === null && !threadModes) return config;
  return {
    ...config,
    environment: {
      ...config.environment,
      capabilities: {
        ...config.environment.capabilities,
        ...(runThreadsByTask === null ? {} : { scheduledTaskRunThreads: true }),
        ...(threadModes ? { scheduledTaskThreadModes: true } : {}),
      },
    },
  };
}

/** A valid enabled task that runs every minute in the render project, each run in a new thread. */
export function scheduledTask(
  overrides: Partial<ScheduledTask> & Pick<ScheduledTask, "id" | "title">,
): ScheduledTask {
  return {
    prompt: `Prompt for ${overrides.title}`,
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: PROJECT_ID,
    threadId: null,
    threadMode: "new_thread",
    workspaceStrategy: { type: "root" },
    modelSelection: MODEL,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-03-17T19:12:28.000Z",
    updatedAt: "2026-03-17T19:12:28.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    ...overrides,
  };
}

function visitedAt(thread: FakeThread) {
  return thread.lastVisitedAt ? DateTime.makeUnsafe(thread.lastVisitedAt) : AT;
}

/** Task ids the app asked `scheduledTasks.listRunThreads` for, oldest first. */
export function scheduledTaskRunThreadCalls(): ReadonlyArray<string> {
  return runThreadCalls;
}

/** Server-side change to which chats a task's runs created; the next listing returns it. */
export function setScheduledTaskRunThreads(
  taskId: string,
  runs: ReadonlyArray<ScheduledTaskRunThread>,
): void {
  runThreadsByTask = { ...runThreadsByTask, [taskId]: runs };
}

/** Makes later `scheduledTasks.listRunThreads` calls fail with this message; null answers again. */
export function failScheduledTaskRunThreads(message: string | null): void {
  runThreadsFailure = message;
}

/** The live session closes, as on laptop sleep, and reconnects wait for restoreConnection(). */
export async function dropConnection(): Promise<void> {
  // Loaded here: the driver module this file stands in for is mid-mock when this file loads.
  const { ConnectionTransientError } = await import("@t3tools/client-runtime/connection");
  reconnectGate ??= Deferred.makeUnsafe<void>();
  const closed = sessionClosed;
  sessionClosed = Deferred.makeUnsafe<never, ConnectionAttemptError>();
  Deferred.doneUnsafe(
    closed,
    Effect.fail(new ConnectionTransientError({ reason: "network", detail: "Connection lost" })),
  );
}

export function restoreConnection(): void {
  if (reconnectGate !== null) Deferred.doneUnsafe(reconnectGate, Effect.void);
  reconnectGate = null;
}

/** Server-side task list change, delivered to live `scheduledTasks.subscribe` subscribers. */
export async function emitScheduledTasks(tasks: ReadonlyArray<ScheduledTask>): Promise<void> {
  if (scheduledTaskSubscribers.size === 0) throw new Error("No live scheduled tasks subscription");
  scheduledTasks = tasks;
  for (const queue of scheduledTaskSubscribers) {
    await Effect.runPromise(Queue.offer(queue, { tasks }));
  }
}

// Part B: pop-out windows.

let serverSettings: Partial<ServerSettings> = {};

function withServerSettings(config: ServerConfig): ServerConfig {
  return { ...config, settings: { ...config.settings, ...serverSettings } };
}

/** Archives the thread the way the server reports it to the thread's own subscription. */
export async function emitThreadArchived(thread: FakeThread): Promise<void> {
  await emitThreadEvent(thread.id, {
    type: "thread.archived",
    payload: { ...projectionOf(thread).thread, archivedAt: AT },
  });
}

/** Deletes the thread the way the server reports it to the thread's own subscription. */
export async function emitThreadDeleted(thread: FakeThread): Promise<void> {
  await emitThreadEvent(thread.id, {
    type: "thread.deleted",
    payload: { ...projectionOf(thread).thread, deletedAt: AT },
  });
}

// Part C: scheduled run ownership (.22). Null owners: the server does not advertise it.

let runOwners: Readonly<Record<string, ScheduledTaskId>> | null = null;
let keptRunThreads: ReadonlyArray<ThreadId> = [];
let chatListRunThreads: ReadonlyArray<ThreadId> = [];
let chatListMoves: ScheduledRunChatListInput[] = [];
let ownershipCursor = 0;
let ownershipDelay: Deferred.Deferred<void> | null = null;
let ownershipFailure: string | null = null;
let olderSettledServed = false;
const configSubscribers = new Set<Queue.Queue<ServerConfigStreamEvent>>();
// `olderSettled` fixtures settle at AT, before this cut; `settled` ones after it.
const OLDER_SETTLED_BEFORE = "2026-03-18T00:00:00.000Z";
const SETTLED_RECENTLY = DateTime.makeUnsafe("2026-03-19T00:00:00.000Z");

function resetScheduledRunOwnership(options?: {
  readonly scheduledRunOwnership?: Readonly<Record<string, ScheduledTaskId>>;
  readonly shellOlderSettled?: boolean;
}) {
  runOwners = options?.scheduledRunOwnership ?? null;
  keptRunThreads = [];
  chatListRunThreads = [];
  chatListMoves = [];
  ownershipCursor = 0;
  if (ownershipDelay !== null) Deferred.doneUnsafe(ownershipDelay, Effect.void);
  ownershipDelay = null;
  ownershipFailure = null;
  olderSettledServed = options?.shellOlderSettled === true;
}

function subscribeConfig() {
  return subscribe<ServerConfigStreamEvent>(
    [{ version: 1, type: "snapshot", config: serverConfig() }],
    (queue) => {
      configSubscribers.add(queue);
      return () => {
        configSubscribers.delete(queue);
      };
    },
  );
}

function withRunOwnership(config: ServerConfig): ServerConfig {
  return {
    ...config,
    ...(olderSettledServed ? { shellOlderSettled: true, shellThreadFamilies: true } : {}),
    environment:
      runOwners === null
        ? config.environment
        : {
            ...config.environment,
            capabilities: { ...config.environment.capabilities, scheduledRunOwnership: true },
          },
  };
}

/** The server's run predicate over the fixtures: a live task's run, not a task's chat, not kept. */
function ownerOfRun(thread: FakeThread): ScheduledTaskId | null {
  const taskId = runOwners?.[thread.id];
  const tasks = scheduledTasks ?? [];
  return taskId !== undefined &&
    !thread.deleted &&
    tasks.some((task) => task.id === taskId) &&
    !tasks.some((task) => task.threadId === thread.id) &&
    !keptRunThreads.includes(thread.id)
    ? taskId
    : null;
}

/** With the feature on, the server lists a run as an older settled thread only in the chat list. */
const olderSettledListed = () =>
  threads.filter(
    (thread) =>
      thread.olderSettled &&
      !thread.deleted &&
      !thread.subagentOf &&
      !thread.sideChatOf &&
      (serverSettings.t3PanelsScheduled === false ||
        ownerOfRun(thread) === null ||
        chatListRunThreads.includes(thread.id)),
  );

const olderSettledCounts = () => {
  const count = olderSettledListed().length;
  return count === 0 ? [] : [{ projectId: PROJECT_ID, count }];
};

function olderSettledCut(): Pick<OrchestrationV2ShellSnapshot, "olderSettled"> {
  return olderSettledServed
    ? {
        olderSettled: {
          before: OLDER_SETTLED_BEFORE,
          asOfSequence: sequence,
          counts: olderSettledCounts(),
        },
      }
    : {};
}

handlers[WS_METHODS.scheduledTasksRunOwnership] = (input: ScheduledRunOwnershipInput) =>
  Effect.gen(function* () {
    if (ownershipDelay !== null) yield* Deferred.await(ownershipDelay);
    if (ownershipFailure !== null) {
      return yield* new ScheduledTaskError({ message: ownershipFailure });
    }
    ownershipCursor += 1;
    const ownerOf = (threadId: ThreadId) => {
      const thread = threads.find((candidate) => candidate.id === threadId);
      return thread === undefined ? null : ownerOfRun(thread);
    };
    return {
      cursor: ownershipCursor,
      owned: threads.flatMap((thread) => {
        const taskId = ownerOfRun(thread);
        return taskId === null
          ? []
          : [{ threadId: thread.id, taskId, archived: thread.archived === true }];
      }),
      kept: keptRunThreads,
      threads: (input.threadIds ?? []).map((threadId) => ({
        threadId,
        taskId: ownerOf(threadId),
        archived: archivedNow(threadId),
      })),
      runs: (input.runIds ?? []).map((runId) => ({ runId, scheduled: false, createdBy: null })),
      chatList: threads
        .filter((thread) => ownerOfRun(thread) !== null && chatListRunThreads.includes(thread.id))
        .map((thread) => thread.id)
        .toSorted(),
    } satisfies ScheduledRunOwnershipResult;
  });

// Like the server, every move re-emits the task list so each client asks again.
handlers[WS_METHODS.scheduledTasksSetRunChatList] = (input: ScheduledRunChatListInput) =>
  Effect.promise(async () => {
    chatListMoves.push(input);
    const others = chatListRunThreads.filter((threadId) => threadId !== input.threadId);
    chatListRunThreads = input.inChatList ? [...others, input.threadId] : others;
    if (scheduledTaskSubscribers.size > 0) await emitScheduledTasks(scheduledTasks ?? []);
  });

// Every fixture settles at AT, so a cursor with an id pages by id.
handlers[ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads] = (
  input: OrchestrationV2GetOlderSettledThreadsInput,
) =>
  Effect.sync(() => {
    const after = input.before.threadId;
    const page = olderSettledListed()
      .filter((thread) => after === undefined || thread.id > after)
      .toSorted((a, b) => a.id.localeCompare(b.id));
    return {
      snapshotSequence: sequence,
      threads: page.slice(0, input.limit).map(shellOf),
      counts: input.limit === 0 ? olderSettledCounts() : [],
    } satisfies OrchestrationV2OlderSettledThreadsPage;
  });

/** The server now holds these fixtures, and the shell reports the thread removed (archive or delete). */
export async function emitThreadRemoved(
  threadId: ThreadId,
  fixtures: ReadonlyArray<FakeThread>,
): Promise<void> {
  if (shellSubscribers.size === 0) throw new Error("No live shell subscription");
  threads = fixtures;
  sequence += 1;
  for (const queue of shellSubscribers) {
    await Effect.runPromise(
      Queue.offer(queue, { kind: "thread.removed", sequence, location: "active", threadId }),
    );
  }
}

/** Server-side change to the chats ever bound to a task; the next ownership answer carries it. */
export function setKeptScheduledRuns(threadIds: ReadonlyArray<ThreadId>): void {
  keptRunThreads = threadIds;
}

/** Server-side change to the runs in the chat list; the next ownership answer carries it. */
export function setChatListScheduledRuns(threadIds: ReadonlyArray<ThreadId>): void {
  chatListRunThreads = threadIds;
}

/** `scheduledTasks.setRunChatList` requests the app sent, oldest first. */
export function chatListRequests(): ReadonlyArray<ScheduledRunChatListInput> {
  return chatListMoves;
}

/** Ownership answers wait until the returned release runs. */
export function delayScheduledRunOwnership(): () => void {
  const delay = Deferred.makeUnsafe<void>();
  ownershipDelay = delay;
  return () => {
    Deferred.doneUnsafe(delay, Effect.void);
    if (ownershipDelay === delay) ownershipDelay = null;
  };
}

/** Makes later ownership answers fail with this message; null answers again. */
export function failScheduledRunOwnership(message: string | null): void {
  ownershipFailure = message;
}

/** Flips the server's `t3PanelsScheduled` setting and pushes it to live config subscribers. */
export async function setScheduledFeature(on: boolean): Promise<void> {
  serverSettings = { ...serverSettings, t3PanelsScheduled: on };
  const settings = serverConfig().settings;
  for (const queue of configSubscribers) {
    await Effect.runPromise(
      Queue.offer(queue, { version: 1, type: "settingsUpdated", payload: { settings } }),
    );
  }
}

/** The settings switch writes through here; the server applies it and pushes the new config. */
handlers[WS_METHODS.serverUpdateSettings] = (input: {
  readonly patch: { readonly t3PanelsScheduled?: boolean };
}) =>
  Effect.promise(async () => {
    if (input.patch.t3PanelsScheduled !== undefined) {
      await setScheduledFeature(input.patch.t3PanelsScheduled);
    }
    return serverConfig().settings;
  });

// Part D: scheduled task writes (.22 task page).

export type ScheduledTaskWrite =
  | { readonly method: "upsert"; readonly input: ScheduledTaskUpsertInput }
  | { readonly method: "setEnabled"; readonly input: ScheduledTaskSetEnabledInput }
  | { readonly method: "runNow"; readonly input: ScheduledTaskRunNowInput }
  | { readonly method: "delete"; readonly input: ScheduledTaskDeleteInput };
type ScheduledTaskWriteMethod = ScheduledTaskWrite["method"];

let taskWrites: ScheduledTaskWrite[] = [];
let taskWriteGate: Deferred.Deferred<void> | null = null;
let taskWriteFailures: Partial<Record<ScheduledTaskWriteMethod, string>> = {};

function resetScheduledTaskWrites() {
  taskWrites = [];
  if (taskWriteGate !== null) Deferred.doneUnsafe(taskWriteGate, Effect.void);
  taskWriteGate = null;
  taskWriteFailures = {};
}

/** The page 1 pin: the task's current chat first, as the server lists it (E4, J12). */
function boundChatRow(input: ScheduledTaskListRunThreadsInput): ScheduledTaskRunThread | null {
  if (input.cursor !== undefined || input.unarchivedOnly === true) return null;
  const threadId = (scheduledTasks ?? []).find((task) => task.id === input.id)?.threadId;
  const thread = threads.find((candidate) => candidate.id === threadId);
  if (thread === undefined) return null;
  if (runThreadsByTask?.[input.id]?.some((run) => run.threadId === thread.id)) return null;
  const run = thread.runs.at(-1);
  return {
    threadId: thread.id,
    title: thread.title,
    createdAt: "2026-03-17T19:12:28.000Z",
    lastRunAt: "2026-03-17T19:12:28.000Z",
    runId: run?.id ?? null,
    status: run === undefined ? "failed" : scheduledRunThreadStatus(run.status),
    unread: false,
    archived: thread.archived === true,
  };
}

const taskById = (id: ScheduledTaskId) => {
  const task = (scheduledTasks ?? []).find((candidate) => candidate.id === id);
  if (task === undefined) throw new Error(`No scheduled task ${id}`);
  return task;
};

// Like the server: header lowercased, the secret kept server-side, stored filters kept.
function upserted(input: ScheduledTaskUpsertInput): ScheduledTask {
  const stored = taskById(input.id!);
  const { schedule } = input;
  return {
    ...stored,
    title: input.title,
    prompt: input.prompt,
    enabled: input.enabled,
    schedule:
      schedule.type === "webhook"
        ? {
            type: "webhook",
            signature: schedule.signature
              ? {
                  header: schedule.signature.header.toLowerCase(),
                  encoding: schedule.signature.encoding,
                  prefix: schedule.signature.prefix,
                }
              : null,
            maxDeliveryAgeMinutes: schedule.maxDeliveryAgeMinutes ?? null,
            ...(schedule.dedupe ? { dedupe: schedule.dedupe } : {}),
            ...(schedule.filters !== undefined
              ? { filters: schedule.filters }
              : stored.schedule.type === "webhook" && stored.schedule.filters !== undefined
                ? { filters: stored.schedule.filters }
                : {}),
          }
        : schedule,
    projectId: input.projectId,
    threadId: input.threadId ?? stored.threadId,
    ...(input.threadMode !== undefined ? { threadMode: input.threadMode } : {}),
    workspaceStrategy: input.workspaceStrategy,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
  };
}

/**
 * Records the write. Answered at once, the server pushes the changed list before it replies.
 * While held (holdScheduledTaskWrites), it replies on release and leaves the push to the test,
 * so the echo can arrive before or after the reply.
 */
function answerTaskWrite<A>(
  write: ScheduledTaskWrite,
  apply: () => { readonly tasks: ReadonlyArray<ScheduledTask>; readonly result: A },
) {
  return Effect.gen(function* () {
    taskWrites.push(write);
    const held = taskWriteGate;
    if (held !== null) yield* Deferred.await(held);
    const failure = taskWriteFailures[write.method];
    if (failure !== undefined) return yield* new ScheduledTaskError({ message: failure });
    const { tasks, result } = apply();
    if (held === null) yield* Effect.promise(() => emitScheduledTasks(tasks));
    return result;
  });
}

const replaced = (task: ScheduledTask) =>
  (scheduledTasks ?? []).map((candidate) => (candidate.id === task.id ? task : candidate));

handlers[WS_METHODS.scheduledTasksUpsert] = (input: ScheduledTaskUpsertInput) =>
  answerTaskWrite({ method: "upsert", input }, () => {
    const task = upserted(input);
    return { tasks: replaced(task), result: { task } };
  });

// The W4 list's switch and the task page's switch both save through this.
handlers[WS_METHODS.scheduledTasksSetEnabled] = (input: ScheduledTaskSetEnabledInput) =>
  answerTaskWrite({ method: "setEnabled", input }, () => {
    const task = { ...taskById(input.id), enabled: input.enabled };
    return { tasks: replaced(task), result: { task } };
  });

handlers[WS_METHODS.scheduledTasksRunNow] = (input: ScheduledTaskRunNowInput) =>
  answerTaskWrite({ method: "runNow", input }, () => ({
    tasks: scheduledTasks ?? [],
    result: { task: taskById(input.id) },
  }));

handlers[WS_METHODS.scheduledTasksDelete] = (input: ScheduledTaskDeleteInput) =>
  answerTaskWrite({ method: "delete", input }, () => ({
    tasks: (scheduledTasks ?? []).filter((task) => task.id !== input.id),
    result: { id: input.id },
  }));

/** Task writes the app sent, oldest first; all kinds when none is named. */
export function scheduledTaskWrites<M extends ScheduledTaskWriteMethod = ScheduledTaskWriteMethod>(
  method?: M,
): ReadonlyArray<Extract<ScheduledTaskWrite, { readonly method: M }>> {
  return taskWrites.filter(
    (write): write is Extract<ScheduledTaskWrite, { readonly method: M }> =>
      method === undefined || write.method === method,
  );
}

/** Later task writes wait for the returned release, then reply without pushing the list. */
export function holdScheduledTaskWrites(): () => void {
  const gate = Deferred.makeUnsafe<void>();
  taskWriteGate = gate;
  return () => {
    if (taskWriteGate === gate) taskWriteGate = null;
    Deferred.doneUnsafe(gate, Effect.void);
  };
}

/** Makes later writes of this kind fail with the server's message; null answers again. */
export function failScheduledTaskWrite(
  method: ScheduledTaskWriteMethod,
  message: string | null,
): void {
  const { [method]: _previous, ...others } = taskWriteFailures;
  taskWriteFailures = message === null ? others : { ...others, [method]: message };
}
