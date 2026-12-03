import type { AnyRouter } from "@tanstack/react-router";
import {
  EnvironmentId,
  type ScheduledRunOwnershipInput,
  type ScheduledRunOwnershipResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { runOwnershipFor } from "../scheduledSection/runOwnership";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
  ownership: {
    answer: (_input: unknown) => null as unknown,
    fail: false,
    clients: new Map<string, unknown>(),
  },
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((id: string) => configAtom(id)) as never,
      scheduledTasksLive: ((input: { environmentId: string }) =>
        tasksAtom(input.environmentId)) as never,
    },
  };
});
vi.mock(import("../scheduledSection/runOwnership"), async (original) => {
  const actual = await original();
  const clients = state.ownership.clients as Map<
    string,
    ReturnType<typeof actual.createRunOwnershipClient>
  >;
  return {
    ...actual,
    runOwnershipFor: ((id: string) => {
      const client =
        clients.get(id) ??
        actual.createRunOwnershipClient(async (input) => {
          if (state.ownership.fail) throw new Error("ownership unavailable");
          return state.ownership.answer(input) as ScheduledRunOwnershipResult;
        });
      clients.set(id, client);
      return client;
    }) as never,
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
// keepAlive: a value set on an unmounted atom would be dropped.
const configAtom = Atom.family((_id: string) => Atom.make<unknown>(null).pipe(Atom.keepAlive));
const tasksAtom = Atom.family((_id: string) =>
  Atom.make<unknown>(AsyncResult.success({ tasks: [] })).pipe(Atom.keepAlive),
);
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.settingsListeners.clear();
  state.ownership.fail = false;
  state.ownership.clients.clear();
  state.ownership.answer = () => emptyAnswer();
  for (const id of ["one", "two"]) {
    // A stock server: the config is loaded and the scheduled feature is off.
    appAtomRegistry.set(configAtom(id), {
      settings: { t3PanelsScheduled: false },
      environment: { capabilities: {} },
    });
    appAtomRegistry.set(tasksAtom(id), AsyncResult.success({ tasks: [] }));
  }
  registry.set(environmentIdsAtom, ["one", "two"]);
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "Approval needed" : "Input needed";
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it("presents completion notifications and sound as soon as the shell completes", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  expect(TestNotification.sent.map((sent) => sent.title)).toEqual(["Thread completed"]);
  expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
});

it.each([
  { client: "desktop app", when: "at startup", bridge: {}, beforeGesture: 1 },
  { client: "browser", when: "on the first gesture", bridge: undefined, beforeGesture: 0 },
])("readies notification sound in the $client $when", async ({ bridge, beforeGesture }) => {
  await using app = setup();
  using _bridge = stubGlobal("desktopBridge", bridge);
  state.mode = "sound";
  app.start();
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture);
  document.dispatchEvent(new Event("pointerdown"));
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture + 1);
});

it.each([false, true])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const watching = (
      turnId: string,
      turnState: string,
      completedAt: string | null,
      latestRunBackgroundWake: boolean,
      pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
    ) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake,
            pendingBackgroundTasks,
          },
        ],
      }),
    });
    const monitor = [{ taskId: "watch", kind: "monitor" as const }];
    const titles = () => TestNotification.sent.map(({ title }) => title);
    state.shells.set(
      "one",
      watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(titles()).toEqual(["Thread completed"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(titles()).toEqual(["Thread completed"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    expect(titles()).toEqual(["Thread completed", "Thread completed"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
  },
);

it.each([false, true])(
  "does not replay a notified completion after reconnect (continued: %s)",
  async (continued) => {
    await using app = setup();
    app.start();
    const completed = shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    });
    state.shells.set("one", completed);
    state.shells.set("one", { ...completed, status: "cached" });
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
    state.shells.set("one", continued ? shell() : completed);
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
  },
);

const emptyAnswer = (patch: Partial<ScheduledRunOwnershipResult> = {}) =>
  ({
    cursor: 1,
    owned: [],
    kept: [],
    threads: [],
    runs: [],
    ...patch,
  }) as ScheduledRunOwnershipResult;
const completedAt = (turnId: string, at = "2026-09-13T07:00:01.000Z") =>
  shell({ latestTurn: { turnId, state: "completed", completedAt: at } });
const switchOn = () =>
  appAtomRegistry.set(configAtom("one"), {
    settings: { t3PanelsScheduled: true },
    environment: { capabilities: { scheduledRunOwnership: true } },
  });
const trigger = (runId: string, scheduled: boolean, createdBy: "user" | "agent" | "system") => ({
  runId,
  scheduled,
  createdBy,
});
const oneClient = () => runOwnershipFor(EnvironmentId.make("one"));
const answered = (runId: string) =>
  vi.waitFor(() =>
    expect(
      oneClient()
        .view()
        .triggerOf(runId as never),
    ).toBeDefined(),
  );

it("a run chat stays silent for its scheduled turn and notifies for a turn the user started", async () => {
  await using app = setup();
  switchOn();
  state.ownership.answer = (input) =>
    emptyAnswer({
      owned: [{ threadId: "thread", taskId: "task", archived: false }] as never,
      runs: ((input as ScheduledRunOwnershipInput).runIds ?? []).map((id) =>
        id === "turn" ? trigger(id, true, "system") : trigger(id, false, "user"),
      ) as never,
    });
  app.start();
  oneClient().pull();
  await vi.waitFor(() => expect(oneClient().view().ready).toBe(true));
  state.shells.set("one", completedAt("turn"));
  await answered("turn");
  expect(TestNotification.sent).toEqual([]);
  state.shells.set("one", completedAt("typed", "2026-09-13T07:00:09.000Z"));
  await vi.waitFor(() =>
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]),
  );
});

it("a kept chat stays silent for its scheduled turn after its last task is deleted (G6)", async () => {
  await using app = setup();
  switchOn();
  state.ownership.answer = (input) =>
    emptyAnswer({
      kept: ["thread"] as never,
      runs: ((input as ScheduledRunOwnershipInput).runIds ?? []).map((id) =>
        trigger(id, true, "system"),
      ) as never,
    });
  app.start();
  oneClient().pull();
  await vi.waitFor(() => expect(oneClient().view().kept.size).toBe(1));
  state.shells.set("one", completedAt("turn"));
  await answered("turn");
  expect(TestNotification.sent).toEqual([]);
});

it("a failed lookup drops a run chat's notification and logs; an unrelated chat still notifies", async () => {
  await using app = setup();
  switchOn();
  using logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  state.ownership.answer = () =>
    emptyAnswer({ owned: [{ threadId: "thread", taskId: "task", archived: false }] as never });
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  oneClient().pull();
  await vi.waitFor(() => expect(oneClient().view().ready).toBe(true));
  state.ownership.fail = true;
  const done = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
  };
  state.shells.set("one", shell(done, { id: "other", ...done }));
  await vi.waitFor(() => expect(oneClient().view().error).not.toBeNull());
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
  expect(logged).toHaveBeenCalled();
});

it("holds a scheduled run's completion until the first ownership answer; an unrelated chat notifies after it", async () => {
  await using app = setup();
  switchOn();
  state.ownership.answer = (input) => {
    const asked = input as ScheduledRunOwnershipInput;
    return emptyAnswer({
      owned: [{ threadId: "thread", taskId: "task", archived: false }] as never,
      threads: (asked.threadIds ?? [])
        .filter((id) => id !== "thread")
        .map((threadId) => ({ threadId, taskId: null, archived: false })) as never,
      runs: (asked.runIds ?? []).map((id) => trigger(id, true, "system")) as never,
    });
  };
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const done = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
  };
  state.shells.set("one", shell(done, { id: "other", ...done }));
  expect(oneClient().view().ready).toBe(false);
  expect(TestNotification.sent).toEqual([]);
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  await answered("turn");
  expect(TestNotification.sent).toHaveLength(1);
});

it("holds a scheduler candidate when the first ownership answer fails, retries once, and stays silent for its scheduled turn", async () => {
  await using app = setup();
  switchOn();
  using _logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  appAtomRegistry.set(
    tasksAtom("one"),
    AsyncResult.success({ tasks: [{ id: "task", projectId: "project", threadId: null }] }),
  );
  let requests = 0;
  state.ownership.answer = () => {
    requests += 1;
    throw new Error("ownership unavailable");
  };
  app.start();
  state.shells.set("one", completedAt("turn"));
  // The gate's own ask fails, then its one retry.
  await vi.waitFor(() => expect(requests).toBe(2));
  expect(TestNotification.sent).toEqual([]);
  state.ownership.answer = (input) =>
    emptyAnswer({
      owned: [{ threadId: "thread", taskId: "task", archived: false }] as never,
      runs: ((input as ScheduledRunOwnershipInput).runIds ?? []).map((id) =>
        trigger(id, true, "system"),
      ) as never,
    });
  oneClient().pull();
  await answered("turn");
  expect(TestNotification.sent).toEqual([]);
});

it("a failed task list is logged and shown in the section header", async () => {
  await using app = setup();
  switchOn();
  using logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  appAtomRegistry.set(tasksAtom("one"), AsyncResult.failure(Cause.fail(new Error("tasks down"))));
  app.start();
  oneClient().pull();
  await vi.waitFor(() => expect(oneClient().view().ready).toBe(true));
  state.shells.set("one", completedAt("turn"));
  await vi.waitFor(() => expect(oneClient().view().error).toContain("tasks down"));
  expect(logged).toHaveBeenCalled();
});

it("opening a thread or removing its environment closes only its in-app toasts, and disabling notifications closes the rest", async () => {
  await using app = setup();
  state.inApp = true;
  focused = true;
  state.toast
    .mockReturnValueOnce("one-completed")
    .mockReturnValueOnce("one-approval")
    .mockReturnValueOnce("one-other")
    .mockReturnValueOnce("two-completed");
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const completed = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:01:00Z" },
  };
  state.shells.set("one", shell(completed, { id: "other" }));
  state.shells.set("one", shell({ ...completed, hasPendingApprovals: true }, { id: "other" }));
  state.shells.set(
    "one",
    shell({ ...completed, hasPendingApprovals: true }, { ...completed, id: "other" }),
  );
  state.shells.set("two", shell(completed));
  expect(state.toast).toHaveBeenCalledTimes(4);

  app.openThread("one", "thread");
  expect(state.closeToast.mock.calls).toEqual([["one-completed"], ["one-approval"]]);

  app.setEnvironmentIds(["one"]);
  expect(state.closeToast.mock.calls.slice(2)).toEqual([["two-completed"]]);

  state.mode = "off";
  state.inApp = false;
  app.changeSettings();
  expect(state.closeToast.mock.calls.slice(3)).toEqual([["one-other"]]);
});
