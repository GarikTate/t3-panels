import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  isProviderNativeSubagentThread,
  MessageId,
  type ModelSelection,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ScheduledTask,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { McpSchema, McpServer } from "effect/ai";

import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";

const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

/** A task delegated here always has a local child thread. */
const localChild = (childThreadId: ThreadId | null): ThreadId => {
  if (childThreadId === null) throw new Error("expected a local delegated child");
  return childThreadId;
};

// Effect returns a declared tool failure as `isError` with its encoded payload
// as JSON text, never as `structuredContent`.

const parentThreadId = ThreadId.make("thread:mcp-orchestrator-parent");
const projectId = ProjectId.make("project:mcp-orchestrator");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexModel = "gpt-5.4";
const parentPrompt = "Keep this parent turn active while orchestration tools are tested.";
const delegatedPrompt = "Inspect the delegated API boundary and return the result.";
const delegatedResult = "Delegated API boundary inspected.";
const cancellationPrompt = "Remain active until the parent cancels this delegated task.";
const queuedFollowupPrompt = "Complete the queued follow-up and return the final result.";
const queuedFollowupResult = "Queued delegated follow-up completed.";
const decodeThreadRead = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);
const longFollowupResult = "Long delegated follow-up line. ".repeat(1_500);

const decodeDelegateTaskResult = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskResult);
const decodeThreadInterruptResult = Schema.decodeUnknownEffect(
  OrchestratorMcpThreadInterruptResult,
);
const decodeThreadSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);

const codexSelection = {
  instanceId: codexInstanceId,
  model: codexModel,
} satisfies ModelSelection;

const delegatedTaskStatusTranscriptFile = new URL(
  "../orchestration-v2/testkit/fixtures/delegated_task_status/codex_transcript.ndjson",
  import.meta.url,
);

const readDelegatedTaskStatusTranscript = Effect.fn("readDelegatedTaskStatusTranscript")(
  function* (followupResult: string) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(NodeURL.fileURLToPath(delegatedTaskStatusTranscriptFile));
    // The recording names the parent, then the child, after the fixture's titles; this test's differ.
    const threadNames = ["MCP replay parent", delegatedPrompt];
    const transcript = yield* decodeProviderReplayNdjson(
      text
        .replaceAll(queuedFollowupResult, followupResult)
        .replace(
          /"name":"Replay fixture: delegated_task_status"/g,
          () => `"name":${JSON.stringify(threadNames.shift())}`,
        ),
    );
    // The recording ends when the recorder closes the app-server while the parent
    // turn is still open. This test keeps acting as that parent afterwards, and
    // replaying the exit would kill the shared process and fail the parent run.
    return {
      ...transcript,
      entries: transcript.entries.filter((entry) => entry.type !== "runtime_exit"),
    };
  },
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function makeProviderSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor>;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities:
          input.optionDescriptors === undefined
            ? null
            : { optionDescriptors: input.optionDescriptors },
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const layerMemorySecretStore = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const stored = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
    set: (name, value) => Effect.sync(() => void stored.set(name, value)),
    create: (name, value) => Effect.sync(() => void stored.set(name, value)),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = stored.get(name);
        if (existing) return existing;
        const value = new Uint8Array(bytes).fill(7);
        stored.set(name, value);
        return value;
      }),
    remove: (name) => Effect.sync(() => void stored.delete(name)),
  });
});

const layerUnusedScheduledTaskStub = Layer.succeed(
  ScheduledTaskService.ScheduledTaskService,
  ScheduledTaskService.ScheduledTaskService.of({
    list: () => Effect.succeed({ tasks: [] }),
    subscribeList: () => Stream.succeed({ tasks: [] }),
    upsert: () => Effect.die("ScheduledTaskService.upsert is unused in this test"),
    setEnabled: () => Effect.die("ScheduledTaskService.setEnabled is unused in this test"),
    delete: () => Effect.die("ScheduledTaskService.delete is unused in this test"),
    deleteForThread: () => Effect.die("unused in this test"),
    moveThreadTasks: () => Effect.die("unused in this test"),
    runNow: () => Effect.die("ScheduledTaskService.runNow is unused in this test"),
    rotateWebhookToken: () => Effect.die("unused in this test"),
    listWebhookDeliveries: () => Effect.die("unused in this test"),
    getWebhookDelivery: () => Effect.die("unused in this test"),
    listRunThreads: () => Effect.die("unused in this test"),
    triggerWebhook: () => Effect.die("unused in this test"),
  }),
);

describe("orchestrator MCP toolkit", () => {
  it.live.each([
    { label: "distinct", result: queuedFollowupResult, latestSummary: queuedFollowupResult },
    { label: "identical", result: delegatedResult, latestSummary: null },
    { label: "emoji", result: "😀", latestSummary: "😀" },
    { label: "long", result: longFollowupResult, latestSummary: longFollowupResult },
  ])("reports $label child results", ({ result, latestSummary }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("delegated-task-status");
      const rawTranscript = yield* readDelegatedTaskStatusTranscript(result);
      const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptWorkspace(rawTranscript, cwd),
      );
      const layerOrchestrator = ProviderReplayHarness.layerProviderReplay(
        {
          name: "delegated-task-status/codex",
          transcript,
          commands: [],
          runtimePolicyOverride: { cwd },
        },
        CodexOrchestratorReplayHarness,
      );
      // SQL spans carry no bound parameters, so this records which thread each tool read.
      const threadRecordReads: Array<{
        readonly threadId: ThreadId;
        readonly fields: ReadonlyArray<string>;
      }> = [];
      const layerOrchestration = Layer.merge(
        layerOrchestrator,
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.gen(function* () {
            const service = yield* ThreadManagementService.ThreadManagementService;
            return ThreadManagementService.ThreadManagementService.of({
              ...service,
              getThreadRecords: (threadId, fields, filter) =>
                Effect.sync(() => threadRecordReads.push({ threadId, fields })).pipe(
                  Effect.andThen(service.getThreadRecords(threadId, fields, filter)),
                ),
            });
          }),
        ).pipe(
          Layer.provide(
            ThreadManagementService.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
              ),
            ),
          ),
        ),
      );
      const layerProviderRegistry = ProviderRegistryMock.layer([
        makeProviderSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: codexModel,
        }),
      ]);
      const layerTest = layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(layerOrchestration),
        Layer.provide(
          CodexOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(transcript).pipe(
            Layer.provide(McpProviderSessions.layer),
          ),
        ),
        Layer.provide(layerProviderRegistry),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerUnusedScheduledTaskStub),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({ workspaceScanDirectory: Effect.succeed }),
        ),
        Layer.provideMerge(
          SecretRequests.layer.pipe(
            Layer.provide(layerMemorySecretStore),
            Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
            Layer.provide(layerOrchestration),
          ),
        ),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const parentCreate = yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:create"),
          threadId: parentThreadId,
          projectId,
          title: "MCP replay parent",
          modelSelection: codexSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:start"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:mcp-replay-parent:start"),
          text: parentPrompt,
          attachments: [],
          modelSelection: codexSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: parentCreate.sequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Parent provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-replay"),
          requestNamespace: "mcp-provider-session-replay-parent",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "mcp-provider-session-replay-parent",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const invoke = (name: string, args: Record<string, unknown>, scope = invocation) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const delegationStartSequence = yield* orchestrator.getThreadEventSequence(parentThreadId);
        const delegatedCall = yield* invoke("delegate_task", {
          task: delegatedPrompt,
          target: {
            providerInstanceId: codexInstanceId,
            model: codexModel,
          },
          mode: "async",
          clientRequestId: "delegate-codex-replay-1",
        });
        const delegatedStart = yield* decodeDelegateTaskResult(
          delegatedCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegatedStart.childRunId).not.toBeNull();
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: delegationStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "context-transfer.created" &&
                stored.event.payload.type === "subagent_result" &&
                stored.event.payload.sourceThreadId === delegatedStart.childThreadId &&
                stored.event.payload.sourcePoint.runId === delegatedStart.childRunId,
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Delegated result transfer was not created."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const delegatedStatusCall = yield* invoke("task_status", {
          taskId: delegatedStart.taskId,
        });
        const delegated = yield* decodeDelegateTaskResult(
          delegatedStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegated).toMatchObject({
          status: "completed",
          summary: delegatedResult,
          providerInstanceId: codexInstanceId,
          hasPendingChildRuns: false,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });
        expect(delegated.resultContextTransferId).not.toBeNull();

        const delegatedChild = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(delegatedChild.thread.lineage.relationshipToParent).toBe("subagent");
        expect(isProviderNativeSubagentThread(delegatedChild.thread)).toBe(false);
        const followupStartSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const runningFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: cancellationPrompt,
          clientRequestId: "delegated-child-replay-running-1",
        });
        const runningFollowup = yield* decodeThreadSendResult(
          runningFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: followupStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const queuedFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: queuedFollowupPrompt,
          mode: "queue",
          clientRequestId: "delegated-child-replay-queued-1",
        });
        const queuedFollowup = yield* decodeThreadSendResult(
          queuedFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(queuedFollowup).toMatchObject({
          status: "queued",
          delivery: "queued",
        });

        const pendingProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        const followupTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter(
          (task) => task.childThreadId === delegated.childThreadId && task.id !== delegated.taskId,
        );
        expect(followupTasks).toHaveLength(2);
        expect(followupTasks.every((task) => task.result === null)).toBe(true);
        expect(followupTasks.map((task) => task.id)).toEqual([
          runningFollowup.taskId,
          queuedFollowup.taskId,
        ]);
        expect(pendingProjection.runs.find((run) => run.id === delegated.childRunId)?.status).toBe(
          "completed",
        );
        expect(pendingProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "running",
        );
        expect(pendingProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "queued",
        );
        expect(
          (yield* orchestrator.getThreadProjection(parentThreadId)).runs.some(
            (run) => run.status === "running",
          ),
        ).toBe(true);

        const pendingStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const pendingStatus = yield* decodeDelegateTaskResult(
          pendingStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(pendingStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: true,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });

        const finalSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const interruptCall = yield* invoke("t3_thread_interrupt", {
          threadId: localChild(delegated.childThreadId),
          runId: runningFollowup.runId,
          reason: "Allow the queued replay follow-up to run.",
          clientRequestId: "interrupt-delegated-child-replay-1",
        });
        const interrupt = yield* decodeThreadInterruptResult(interruptCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(interrupt).toMatchObject({
          runId: runningFollowup.runId,
          status: "interrupt_requested",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedFollowup.runId &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Queued follow-up did not complete."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const finalProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(finalProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "interrupted",
        );
        expect(finalProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "completed",
        );
        expect(
          finalProjection.turnItems.find(
            (item) => item.runId === runningFollowup.runId && item.type === "run_interrupt_result",
          ),
        ).toMatchObject({
          message: "Stopped by an agent: Allow the queued replay follow-up to run.",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === followupTasks[1]!.id &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up task did not settle."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const finishedParent = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[0]!.id)?.status,
        ).toBe("interrupted");
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id),
        ).toMatchObject({
          status: "completed",
          result,
        });
        expect(
          finishedParent.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === delegated.childThreadId,
          ),
        ).toHaveLength(3);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id)
            ?.completionDelivery?.state,
        ).toBe("claimed");
        const finalStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const finalStatus = yield* decodeDelegateTaskResult(finalStatusCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(finalStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: false,
          latestTerminalRunId: queuedFollowup.runId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: latestSummary,
        });
        const followupTransfer = finishedParent.contextTransfers.find(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourcePoint.runId === queuedFollowup.runId,
        );
        expect(followupTransfer).toBeDefined();
        expect(finalStatus.latestTerminalResultContextTransferId).toBe(followupTransfer?.id);
        expect(finalStatus.latestTerminalResultContextTransferId).not.toBe(
          delegated.resultContextTransferId,
        );
        const transferReads: Array<string> = [];
        const messageReads: Array<string> = [];
        const runReads: Array<string> = [];
        const projectionTableReads: Array<string> = [];
        const acknowledgementReads: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (typeof query !== "string") return;
              let parent = Option.getOrUndefined(span.parent);
              while (parent?._tag === "Span") {
                if (
                  parent.name === "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution"
                ) {
                  acknowledgementReads.push(query);
                  break;
                }
                parent = Option.getOrUndefined(parent.parent);
              }
              for (const [, table] of query.matchAll(/FROM orchestration_v2_projection_(\w+)/gi)) {
                projectionTableReads.push(table!);
              }
              if (/SELECT[\s\S]*FROM orchestration_v2_projection_context_transfers/i.test(query)) {
                transferReads.push(query);
              }
              if (/SELECT\s+payload_json\s+FROM orchestration_v2_projection_runs/i.test(query)) {
                runReads.push(query);
              }
              if (
                /SELECT\s+payload_json\s+FROM orchestration_v2_projection_messages/i.test(query)
              ) {
                messageReads.push(query);
              }
            };
            return span;
          },
        });
        const wait = yield* invoke(
          "t3_thread_wait",
          { threadId: delegated.childThreadId, runId: queuedFollowup.runId },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(wait.isError).not.toBe(true);
        const expectedWait = {
          threadId: delegated.childThreadId,
          runId: queuedFollowup.runId,
          status: "completed",
          timedOut: false,
        };
        expect(wait.structuredContent).toEqual(expectedWait);
        expect(messageReads).toEqual([]);
        expect(transferReads).toHaveLength(0);
        const settledWait = yield* invoke(
          "t3_thread_wait",
          {
            threadId: delegated.childThreadId,
            runId: queuedFollowup.runId,
            untilDelegatedWorkSettled: true,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(settledWait.isError).not.toBe(true);
        expect(settledWait.structuredContent).toMatchObject({
          ...expectedWait,
          resultRun: { runId: queuedFollowup.runId, status: "completed" },
        });
        expect(messageReads.length).toBeGreaterThan(0);
        expect(
          messageReads.filter((query) => query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        // The orchestrator's restart-continuation guard still reads its own records.
        expect(
          messageReads.filter((query) => !query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        const parentlessRead = yield* invoke(
          "t3_thread_read",
          {
            threadId: delegated.childThreadId,
            limit: 100,
            maxCharsPerItem: result === "😀" ? 1 : 50_000,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(parentlessRead.isError).not.toBe(true);
        expect(transferReads).toHaveLength(0);
        const afterParentlessRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterParentlessRead.subagents.find((task) => task.id === queuedFollowup.taskId)
            ?.completionDelivery?.state,
        ).toBe("claimed");

        const read = yield* invoke("t3_thread_read", {
          threadId: delegated.childThreadId,
          limit: 100,
          ...(result === "😀" ? { maxCharsPerItem: 1 } : {}),
        }).pipe(Effect.withTracer(tracer));
        expect(read.isError).not.toBe(true);
        expect(transferReads.length).toBeGreaterThan(0);
        const firstPage = yield* decodeThreadRead(read.structuredContent);
        const finalItem = firstPage.items.find((item) => item.text === result.slice(0, 500));
        expect(finalItem).toBeDefined();
        if (result.length > 500) {
          yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: result.length,
          });
        } else {
          expect(read.structuredContent).toEqual(parentlessRead.structuredContent);
        }
        let text = finalItem!.text ?? "";
        let nextTextOffset = finalItem?.nextTextOffset ?? null;
        while (nextTextOffset !== null) {
          const beforeContinuation = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(
            beforeContinuation.subagents.find((task) => task.id === queuedFollowup.taskId)
              ?.completionDelivery?.state,
          ).toBe("claimed");
          const continuation = yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: nextTextOffset,
            maxCharsPerItem: 50_000,
          }).pipe(Effect.withTracer(tracer));
          const nextPage = yield* decodeThreadRead(continuation.structuredContent);
          text += nextPage.items[0]?.text ?? "";
          nextTextOffset = nextPage.items[0]?.nextTextOffset ?? null;
        }
        expect(text).toBe(result);
        // The acknowledgement reads the task and its spawning run by id, not the parent's history.
        expect(acknowledgementReads.length).toBeGreaterThan(0);
        expect(
          acknowledgementReads.filter(
            (query) =>
              /FROM orchestration_v2_projection_(nodes|run_attempts)\b/.test(query) ||
              (/FROM orchestration_v2_projection_runs\b/.test(query) &&
                !query.includes("AND run_id IN")) ||
              (/FROM orchestration_v2_projection_subagents\b/.test(query) &&
                !query.includes("AND subagent_id IN")),
          ),
        ).toEqual([]);
        const afterRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterRead.subagents.find((task) => task.id === queuedFollowup.taskId)?.completionDelivery
            ?.state,
        ).toBe("acknowledged");

        const messageReadsBeforeCapabilities = messageReads.length;
        const tableReadsBeforeCapabilities = projectionTableReads.length;
        const capabilities = yield* invoke("orchestrator_capabilities", {}).pipe(
          Effect.withTracer(tracer),
        );
        expect(capabilities.isError).not.toBe(true);
        expect(messageReads).toHaveLength(messageReadsBeforeCapabilities);
        // The caller check reads only the thread row, never its history.
        expect(new Set(projectionTableReads.slice(tableReadsBeforeCapabilities))).toEqual(
          new Set(["threads"]),
        );
        const runReadsBeforeStatus = runReads.length;
        const transferReadsBeforeStatus = transferReads.length;
        const threadRecordReadsBeforeStatus = threadRecordReads.length;
        const statusAgain = yield* invoke("task_status", { taskId: delegated.taskId }).pipe(
          Effect.withTracer(tracer),
        );
        expect(statusAgain.isError).not.toBe(true);
        // A task wait reads result transfers and runs from the child; the parent's stay unread.
        expect(runReads).toHaveLength(runReadsBeforeStatus + 1);
        expect(transferReads).toHaveLength(transferReadsBeforeStatus + 1);
        expect(
          threadRecordReads
            .slice(threadRecordReadsBeforeStatus)
            .filter(({ fields }) => fields.includes("runs") || fields.includes("contextTransfers"))
            .map(({ threadId }) => threadId),
        ).toEqual([delegated.childThreadId]);
      }).pipe(Effect.provide(layerTest));
    }),
  );
});

describe("schedule_task", () => {
  const p1 = ProjectId.make("p-1");
  const p2 = ProjectId.make("p-2");
  const claudeInstanceId = ProviderInstanceId.make("claude");
  const haiku = { instanceId: claudeInstanceId, model: "claude-haiku-5-5" } as const;
  const callerSelection = { instanceId: codexInstanceId, model: "gpt-6" } as const;
  const destSelection = { instanceId: codexInstanceId, model: "gpt-5.4" } as const;
  const chat = (
    id: string,
    projectId: ProjectId,
    state: { archived?: boolean; runtimeMode?: "approval-required" } = {},
  ) => ({
    ...liveThreadShell(ThreadId.make(id), { runtimeMode: state.runtimeMode ?? "full-access" }),
    projectId,
    modelSelection: callerSelection,
    archivedAt: state.archived === true ? DateTime.makeUnsafe("2026-11-01T00:00:00.000Z") : null,
  });
  const chats = new Map(
    [
      chat("chat-caller", p1),
      {
        ...chat("chat-dest", p1),
        modelSelection: destSelection,
        worktreePath: "/repo/p-1/.worktrees/dest",
        branch: "t3/dest",
      },
      chat("chat-other", p2),
      chat("chat-archived", p1, { archived: true }),
      chat("chat-restricted", p1, { runtimeMode: "approval-required" }),
    ].map((shell) => [shell.id, shell]),
  );
  const providers = [
    {
      ...makeProviderSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-6",
      }),
      models: ["gpt-6", "gpt-5.4"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
    },
    {
      ...makeProviderSnapshot({
        instanceId: claudeInstanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        model: "claude-haiku-5-5",
      }),
      supportedRuntimeModes: ["approval-required", "auto-accept-edits"] as const,
    },
  ];
  const base: ScheduledTask = {
    id: ScheduledTaskId.make("task-1"),
    title: "Nightly",
    prompt: "Check the build",
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    projectId: p1,
    threadId: null,
    threadMode: "new_thread",
    workspaceStrategy: { type: "root" },
    modelSelection: haiku,
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };
  const boundTo = (id: string): ScheduledTask => ({
    ...base,
    threadId: ThreadId.make(id),
    threadMode: "continue",
  });
  const freshBoundTo = (id: string): ScheduledTask => ({
    ...boundTo(id),
    threadMode: "fresh_session",
  });
  const unboundContinue: ScheduledTask = { ...base, threadMode: "continue" };
  const newThreadTask = base;

  const callerScope: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:schedule-task"),
    requestNamespace: "provider:chat-caller",
    thread: {
      threadId: ThreadId.make("chat-caller"),
      providerSessionId: "provider:chat-caller",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const clientScope: McpInvocationContext.McpInvocationScope = {
    ...callerScope,
    requestNamespace: "client:schedule-task",
    thread: undefined,
    client: { sessionId: "schedule-task", label: "Claude Code", access: "full-access" },
  };
  const restrictedScope: McpInvocationContext.McpInvocationScope = {
    ...callerScope,
    requestNamespace: "provider:chat-restricted",
    thread: {
      ...callerScope.thread!,
      threadId: ThreadId.make("chat-restricted"),
      providerSessionId: "provider:chat-restricted",
    },
  };

  const run = (
    existing: ScheduledTask | null,
    { caller, tool = "schedule_task", ...args }: Record<string, unknown>,
  ) =>
    Effect.gen(function* () {
      const upserts = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
      const layer = McpHttpServer.layerOrchestratorToolkit.pipe(
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
          }),
        ),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) => Effect.succeed(chats.get(threadId) ?? null),
            getThreadRecords: (threadId) =>
              Effect.succeed(idleThreadProjection(chats.get(threadId)!)),
            // Project p-2 turns Codex off, so a p-1 caller's model is unavailable there.
            isProviderInstanceEnabledForProject: (input) =>
              Effect.succeed(!(input.projectId === p2 && input.instanceId === codexInstanceId)),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
            refreshInstance: () => Effect.succeed(providers),
          }),
        ),
        Layer.provide(
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([codexInstanceId, claudeInstanceId]),
          }),
        ),
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () => Effect.succeed({ tasks: existing === null ? [] : [existing] }),
            upsert: (input) =>
              Ref.update(upserts, (all) => [...all, input]).pipe(
                Effect.as({ task: existing ?? base }),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeedSome({
                id,
                workspaceRoot: `/repo/${id}`,
                defaultModelSelection: codexSelection,
              } as never),
          }),
        ),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
      );
      const result = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        return yield* server
          .callTool({
            name: tool as string,
            arguments:
              tool !== "schedule_task"
                ? args
                : existing === null
                  ? {
                      prompt: "Check the build",
                      schedule: { type: "interval", everyMs: 3_600_000 },
                      ...(caller === "client" ? { projectId: p1 } : {}),
                      ...args,
                    }
                  : { scheduledTaskId: existing.id, ...args },
          })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              caller === "client"
                ? clientScope
                : caller === "restricted"
                  ? restrictedScope
                  : callerScope,
            ),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      }).pipe(Effect.provide(layer));
      return { result, upserts: yield* Ref.get(upserts) };
    });

  it.effect.each([
    {
      label: "create new_thread",
      existing: null,
      args: { threadMode: "new_thread" },
      expected: { threadMode: "new_thread", threadId: null },
    },
    {
      label: "create continue + destination",
      existing: null,
      args: { threadMode: "continue", destinationThreadId: "chat-dest" },
      expected: { threadMode: "continue", threadId: "chat-dest" },
    },
    {
      label: "create continue from a chat",
      existing: null,
      args: { threadMode: "continue" },
      expected: { threadMode: "continue", threadId: "chat-caller" },
    },
    {
      label: "create continue, client caller",
      existing: null,
      args: { threadMode: "continue", caller: "client" },
      expected: { threadMode: "continue", threadId: null },
    },
    {
      label: "continue on bound continue keeps its chat (E2)",
      existing: boundTo("chat-dest"),
      args: { threadMode: "continue" },
      expected: { threadMode: "continue", threadId: "chat-dest" },
    },
    {
      label: "continue on unbound continue stays unbound (G15)",
      existing: unboundContinue,
      args: { threadMode: "continue" },
      expected: { threadMode: "continue", threadId: null },
    },
    {
      label: "destination moves a bound task",
      existing: boundTo("chat-dest"),
      args: { destinationThreadId: "chat-caller" },
      expected: { threadMode: "continue", threadId: "chat-caller" },
    },
    {
      label: "new_thread to continue binds caller",
      existing: newThreadTask,
      args: { threadMode: "continue" },
      expected: { threadMode: "continue", threadId: "chat-caller" },
    },
    {
      label: "continue to new_thread unbinds",
      existing: boundTo("chat-dest"),
      args: { threadMode: "new_thread" },
      expected: { threadMode: "new_thread", threadId: null },
    },
    {
      label: "legacy fresh task gains memory",
      existing: freshBoundTo("chat-dest"),
      args: { threadMode: "continue" },
      expected: { threadMode: "continue", threadId: "chat-dest" },
    },
    {
      label: "freshSession on update is no longer dropped",
      existing: boundTo("chat-dest"),
      args: { freshSession: true },
      expected: { threadMode: "fresh_session", threadId: "chat-dest" },
    },
    {
      label: "unbind + fresh in one call",
      existing: boundTo("chat-dest"),
      args: { bindToCurrentThread: false, freshSession: true },
      expected: { threadMode: "fresh_session", threadId: null, clearThread: true },
    },
    {
      label: "project move with new_thread",
      existing: boundTo("chat-dest"),
      args: { projectId: "p-2", threadMode: "new_thread" },
      expected: {
        threadMode: "new_thread",
        threadId: null,
        projectId: "p-2",
        workspaceStrategy: { type: "root" },
      },
    },
    {
      label: "agent new_thread task with no workspace is stored as root (H1)",
      existing: null,
      args: { threadMode: "new_thread" },
      expected: { workspaceStrategy: { type: "root" } },
    },
    {
      label: "legacy bindToCurrentThread:false create is stored as root (J15)",
      existing: null,
      args: { bindToCurrentThread: false },
      expected: { workspaceStrategy: { type: "root" } },
    },
    {
      label: "an update that unbinds keeps root (H1)",
      existing: boundTo("chat-dest"),
      args: { threadMode: "new_thread" },
      expected: { workspaceStrategy: { type: "root" } },
    },
    {
      label: "an explicit worktree keeps its base branch",
      existing: null,
      args: {
        threadMode: "new_thread",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      },
      expected: { workspaceStrategy: { type: "worktree", baseRef: "main" } },
    },
    {
      label: "an explicit worktree still gets a base branch",
      existing: null,
      args: { threadMode: "new_thread", workspaceStrategy: { type: "worktree" } },
      expected: { workspaceStrategy: { type: "worktree", baseRef: "origin/main" } },
    },
    {
      label: "an explicit existing checkout is kept",
      existing: null,
      args: {
        threadMode: "new_thread",
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo/wt-1" },
      },
      expected: {
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo/wt-1" },
      },
    },
    {
      label: "project move with destination there",
      existing: boundTo("chat-dest"),
      args: { projectId: "p-2", destinationThreadId: "chat-other" },
      expected: { threadMode: "continue", threadId: "chat-other", projectId: "p-2" },
    },
  ])("$label", ({ existing, args, expected }) =>
    Effect.gen(function* () {
      const { result, upserts } = yield* run(existing, args);
      expect(result.isError).not.toBe(true);
      expect(upserts).toHaveLength(1);
      expect(upserts[0]).toMatchObject(expected);
    }),
  );

  const bound = boundTo("chat-dest");
  it.effect.each([
    {
      existing: bound,
      args: { threadMode: "new_thread", destinationThreadId: "chat-dest" },
      needle: "destinationThreadId",
    },
    {
      existing: bound,
      args: { threadMode: "new_thread", bindToCurrentThread: true },
      needle: "bindToCurrentThread",
    },
    {
      existing: bound,
      args: { threadMode: "new_thread", freshSession: true },
      needle: "freshSession",
    },
    {
      existing: bound,
      args: { threadMode: "continue", bindToCurrentThread: false },
      needle: "bindToCurrentThread",
    },
    {
      existing: bound,
      args: { threadMode: "continue", freshSession: true },
      needle: "freshSession",
    },
    {
      existing: bound,
      args: { destinationThreadId: "chat-dest", bindToCurrentThread: true },
      needle: "different chat",
    },
    {
      existing: bound,
      args: { destinationThreadId: "chat-dest", bindToCurrentThread: false },
      needle: "bindToCurrentThread: false",
    },
    // The fixture task is bound, so it cannot keep its chat in another project.
    { existing: bound, args: { projectId: "p-2" }, needle: "project" },
    {
      existing: bound,
      args: { threadMode: "continue", destinationThreadId: "chat-other" },
      needle: "project",
    },
    {
      existing: bound,
      args: { threadMode: "continue", destinationThreadId: "chat-archived" },
      needle: "archived",
    },
    {
      existing: null,
      args: { threadMode: "new_thread", destinationThreadId: "chat-dest" },
      needle: "destinationThreadId",
    },
    {
      existing: null,
      args: { threadMode: "new_thread", bindToCurrentThread: true },
      needle: "bindToCurrentThread",
    },
    {
      existing: null,
      args: { threadMode: "continue", freshSession: true },
      needle: "freshSession",
    },
    {
      existing: null,
      args: { destinationThreadId: "chat-caller", bindToCurrentThread: false },
      needle: "bindToCurrentThread: false",
    },
    {
      existing: null,
      args: { threadMode: "continue", destinationThreadId: "chat-archived" },
      needle: "archived",
    },
    // The calling chat is in p-1, so it cannot be a p-2 task's chat.
    { existing: null, args: { projectId: "p-2", threadMode: "continue" }, needle: "project" },
    {
      existing: null,
      args: { threadMode: "continue", destinationThreadId: "chat-missing" },
      needle: "chat-missing",
      code: "thread_not_found",
    },
  ])("refuses %# naming $needle", ({ existing, args, needle, code }) =>
    Effect.gen(function* () {
      const { result, upserts } = yield* run(existing, args);
      expect(result.isError).toBe(true);
      const failure = JSON.parse((result.content[0] as { type: "text"; text: string }).text);
      expect(failure.code).toBe(code ?? "invalid_request");
      expect(failure.message).toContain(needle);
      expect(upserts).toEqual([]);
    }),
  );

  const failureOf = (result: { readonly content: ReadonlyArray<unknown> }) =>
    JSON.parse((result.content[0] as { type: "text"; text: string }).text) as {
      code: string;
      message: string;
    };
  const haikuTarget = { providerInstanceId: "claude", model: "claude-haiku-5-5" };

  it.effect(
    "a prompt-only edit from a differently configured caller keeps the task's target, workspace and modes (E6)",
    () =>
      Effect.gen(function* () {
        const { result, upserts } = yield* run(base, { prompt: "Check the deploy" });
        expect(result.isError).not.toBe(true);
        expect(upserts).toHaveLength(1);
        expect(upserts[0]).toMatchObject({
          prompt: "Check the deploy",
          modelSelection: haiku,
          workspaceStrategy: { type: "root" },
          runtimeMode: "approval-required",
          interactionMode: "default",
        });
      }),
  );

  it.effect("creates a Haiku task at approval-required from a full-access caller (G5)", () =>
    Effect.gen(function* () {
      const { result, upserts } = yield* run(null, {
        threadMode: "new_thread",
        target: haikuTarget,
        runtimeMode: "approval-required",
      });
      expect(result.isError).not.toBe(true);
      expect(upserts[0]?.modelSelection).toMatchObject(haiku);
      expect(upserts[0]?.runtimeMode).toBe("approval-required");
      expect(result.structuredContent).toMatchObject({ settingsFrom: "task" });
    }),
  );

  it.effect("refuses an unknown model and saves nothing", () =>
    Effect.gen(function* () {
      const { result, upserts } = yield* run(null, {
        threadMode: "new_thread",
        target: { providerInstanceId: "claude", model: "claude-nonexistent" },
      });
      expect(result.isError).toBe(true);
      expect(failureOf(result).code).toBe("model_unavailable");
      expect(upserts).toEqual([]);
    }),
  );

  it.effect("refuses a provider disabled for the task's project (E9)", () =>
    Effect.gen(function* () {
      // The caller's Codex model is inherited, but p-2 turns Codex off.
      const { result, upserts } = yield* run(null, { projectId: "p-2", threadMode: "new_thread" });
      expect(result.isError).toBe(true);
      expect(failureOf(result).code).toBe("provider_unavailable");
      expect(upserts).toEqual([]);
    }),
  );

  it.effect("refuses moving a task into a project that turns its provider off", () =>
    Effect.gen(function* () {
      const { result, upserts } = yield* run(
        { ...base, modelSelection: codexSelection },
        { projectId: "p-2" },
      );
      expect(result.isError).toBe(true);
      expect(failureOf(result).code).toBe("provider_unavailable");
      expect(upserts).toEqual([]);
    }),
  );

  it.effect("a new target steps a kept runtime mode down to what its provider offers", () =>
    Effect.gen(function* () {
      const { result, upserts } = yield* run(
        { ...base, modelSelection: codexSelection, runtimeMode: "auto" },
        { target: haikuTarget },
      );
      expect(result.isError).not.toBe(true);
      expect(upserts[0]).toMatchObject({ modelSelection: haiku, runtimeMode: "auto-accept-edits" });
    }),
  );

  it.effect("a client caller with no thread inherits the project's default model (E9)", () =>
    Effect.gen(function* () {
      const { result, upserts } = yield* run(null, { caller: "client", threadMode: "new_thread" });
      expect(result.isError).not.toBe(true);
      expect(upserts[0]?.modelSelection).toEqual(codexSelection);
    }),
  );

  it.effect("refuses a runtime mode above the caller's ceiling", () =>
    Effect.gen(function* () {
      for (const existing of [null, base]) {
        const { result, upserts } = yield* run(existing, {
          caller: "restricted",
          ...(existing === null ? { threadMode: "new_thread" } : {}),
          runtimeMode: "full-access",
        });
        expect(result.isError).toBe(true);
        expect(failureOf(result).code).toBe("runtime_mode_escalation_denied");
        expect(upserts).toEqual([]);
      }
    }),
  );

  it.effect("a restricted caller cannot bind a task to a broader-mode chat (E7)", () =>
    Effect.gen(function* () {
      for (const existing of [null, base]) {
        const { result, upserts } = yield* run(existing, {
          caller: "restricted",
          threadMode: "continue",
          destinationThreadId: "chat-dest",
        });
        expect(result.isError).toBe(true);
        expect(failureOf(result).code).toBe("runtime_mode_escalation_denied");
        expect(upserts).toEqual([]);
      }
    }),
  );

  it.effect("a bound task refuses target, workspace and modes (D4)", () =>
    Effect.gen(function* () {
      const fields = [
        { target: haikuTarget },
        { workspaceStrategy: { type: "root" } },
        { runtimeMode: "approval-required" },
        { interactionMode: "plan" },
      ];
      const calls = [
        ...fields.map((args) => ({ existing: boundTo("chat-dest"), args })),
        // This call binds the task, so the fields are refused too.
        { existing: null, args: { threadMode: "continue", runtimeMode: "approval-required" } },
      ];
      for (const { existing, args } of calls) {
        const { result, upserts } = yield* run(existing, args);
        expect(result.isError).toBe(true);
        expect(failureOf(result)).toMatchObject({
          code: "invalid_request",
          message:
            "A same-session task uses its chat's model, workspace and modes. Change the chat instead.",
        });
        expect(upserts).toEqual([]);
      }
    }),
  );

  it.effect("an unbound continue task that has not run accepts them", () =>
    Effect.gen(function* () {
      const { result, upserts } = yield* run(unboundContinue, {
        target: { providerInstanceId: "codex", model: "gpt-5.4" },
        workspaceStrategy: { type: "root", branch: "nightly" },
        runtimeMode: "auto",
        interactionMode: "plan",
      });
      expect(result.isError).not.toBe(true);
      expect(upserts[0]).toMatchObject({
        threadMode: "continue",
        threadId: null,
        modelSelection: destSelection,
        workspaceStrategy: { type: "root", branch: "nightly" },
        runtimeMode: "auto",
        interactionMode: "plan",
      });
    }),
  );

  it.effect("a bound task reports its chat's settings", () =>
    Effect.gen(function* () {
      const { result } = yield* run(boundTo("chat-dest"), { tool: "list_scheduled_tasks" });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        tasks: [
          {
            threadMode: "continue",
            settingsFrom: "chat",
            model: destSelection,
            runtimeMode: "full-access",
            workspaceStrategy: {
              type: "existing_worktree",
              worktreePath: "/repo/p-1/.worktrees/dest",
              branch: "t3/dest",
            },
            worktreePath: "/repo/p-1/.worktrees/dest",
            branch: "t3/dest",
          },
        ],
      });
    }),
  );
});
