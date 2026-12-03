import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type DesktopAppActivationRequest,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
// @ts-ignore -- TS6307 test-only cross-app source boundary; the checker reports an expect-error here as unused even on a fresh build.
import { DesktopAppActivationBroker } from "../../desktop/src/app/DesktopAppActivationBroker";

import {
  handleDesktopAppActivationRequest,
  type DesktopAppActivationDependencies,
} from "./desktopAppActivation";

const environmentId = EnvironmentId.make("primary");
const existingProjectId = ProjectId.make("project-existing");
const createdProjectId = ProjectId.make("project-created");
const threadId = ThreadId.make("thread-1");
function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const request = {
  version: 1,
  requestId: "request-1",
  type: "open-workspace",
  workspaceRoot: "/workspace/project",
  platform: "linux",
} as const;

function dependencies(
  overrides: Partial<DesktopAppActivationDependencies> = {},
): DesktopAppActivationDependencies {
  return {
    getTarget: () => ({ environmentId, platform: "linux" }),
    findProject: () => ({
      id: existingProjectId,
      environmentId,
      workspaceRoot: request.workspaceRoot,
    }),
    createProject: vi.fn(async () => createdProjectId),
    waitForProject: vi.fn(async () => undefined),
    openThread: vi.fn(async () => ({ threadId })),
    resolveThread: vi.fn(async () => ({ projectId: existingProjectId })),
    openSessionInPanels: vi.fn(() => true),
    navigateToThread: vi.fn(async () => undefined),
    isRequestPending: vi.fn(async () => true),
    ...overrides,
  };
}

describe("desktop app activation", () => {
  const sessionRequest = (href = "archy-t3://v2/primary/thread-1") =>
    ({
      version: 1,
      requestId: "native-1",
      type: "open-thread",
      href,
    }) as DesktopAppActivationRequest;

  it("never mutates panels after the real broker expires a deferred metadata lookup", async () => {
    vi.useFakeTimers();
    const metadata = deferred<{ projectId: ProjectId }>();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 20, activate: vi.fn() });
    let lookupSignal: AbortSignal | undefined;
    const deps = dependencies({
      resolveThread: (_ref, signal) => {
        lookupSignal = signal;
        return metadata.promise;
      },
      isRequestPending: async (id) => broker.isPending(id),
    });
    let processing = Promise.resolve();
    broker.registerRenderer((delivered) => {
      processing = handleDesktopAppActivationRequest(delivered, deps).then((response) =>
        broker.complete(response),
      );
    });
    try {
      const response = broker.request(sessionRequest());
      await vi.advanceTimersByTimeAsync(20);
      await expect(response).resolves.toMatchObject({ ok: false, code: "request-timeout" });
      expect(lookupSignal?.aborted).toBe(true);
      metadata.resolve({ projectId: existingProjectId });
      await processing;
      expect(deps.openSessionInPanels).not.toHaveBeenCalled();
      expect(deps.navigateToThread).not.toHaveBeenCalled();
    } finally {
      metadata.resolve({ projectId: existingProjectId });
      broker.close();
      vi.useRealTimers();
    }
  });

  it("bounds a hung metadata wait so the existing ordered renderer queue opens the next valid link", async () => {
    vi.useFakeTimers();
    const metadata = deferred<{ projectId: ProjectId }>();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 20, activate: vi.fn() });
    const deps = dependencies({
      resolveThread: (ref) =>
        ref.threadId === threadId
          ? metadata.promise
          : Promise.resolve({ projectId: existingProjectId }),
      isRequestPending: async (id) => broker.isPending(id),
    });
    let queue = Promise.resolve();
    broker.registerRenderer((delivered) => {
      queue = queue.then(async () =>
        broker.complete(await handleDesktopAppActivationRequest(delivered, deps)),
      );
    });
    try {
      const first = broker.request(sessionRequest());
      const second = broker.request({
        ...sessionRequest("archy-t3://v2/primary/next"),
        requestId: "native-next",
      });
      await vi.advanceTimersByTimeAsync(40);
      await expect(first).resolves.toMatchObject({ ok: false, code: "request-timeout" });
      await expect(second).resolves.toMatchObject({ ok: true, threadId: "next" });
      metadata.resolve({ projectId: existingProjectId });
      await queue;
      expect(deps.openSessionInPanels).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        threadId: "next",
      });
    } finally {
      metadata.resolve({ projectId: existingProjectId });
      broker.close();
      vi.useRealTimers();
    }
  });

  it("preserves arrival order for two distinct live clicks", async () => {
    const metadata = deferred<{ projectId: ProjectId }>();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
    const deps = dependencies({
      resolveThread: (ref) =>
        ref.threadId === threadId
          ? metadata.promise
          : Promise.resolve({ projectId: existingProjectId }),
      isRequestPending: async (id) => broker.isPending(id),
    });
    let queue = Promise.resolve();
    broker.registerRenderer((delivered) => {
      queue = queue.then(async () =>
        broker.complete(await handleDesktopAppActivationRequest(delivered, deps)),
      );
    });
    try {
      const first = broker.request(sessionRequest());
      const second = broker.request({
        ...sessionRequest("archy-t3://v2/primary/next"),
        requestId: "native-next",
      });
      metadata.resolve({ projectId: existingProjectId });
      await expect(first).resolves.toMatchObject({ ok: true, threadId });
      await expect(second).resolves.toMatchObject({ ok: true, threadId: "next" });
      await queue;
      expect(vi.mocked(deps.openSessionInPanels).mock.calls).toEqual([
        [{ environmentId, threadId }],
        [{ environmentId, threadId: "next" }],
      ]);
    } finally {
      broker.close();
    }
  });

  it("checks main-process cancellation even while the renderer deadline is still live", async () => {
    const metadata = deferred<{ projectId: ProjectId }>();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
    const deps = dependencies({
      resolveThread: () => metadata.promise,
      isRequestPending: async (id) => broker.isPending(id),
    });
    let processing = Promise.resolve();
    broker.registerRenderer((delivered) => {
      processing = handleDesktopAppActivationRequest(delivered, deps).then((response) =>
        broker.complete(response),
      );
    });
    try {
      const response = broker.request(sessionRequest());
      broker.cancel("native-1");
      metadata.resolve({ projectId: existingProjectId });
      await expect(response).resolves.toMatchObject({ ok: false });
      await processing;
      expect(deps.openSessionInPanels).not.toHaveBeenCalled();
      expect(deps.navigateToThread).not.toHaveBeenCalled();
    } finally {
      broker.close();
    }
  });

  it("aborts the native metadata wait when the renderer subscription is closed", async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    let querySignal: AbortSignal | undefined;
    const deps = dependencies({
      resolveThread: (_ref, signal) => {
        querySignal = signal;
        started.resolve();
        return new Promise(() => {});
      },
    });
    const response = handleDesktopAppActivationRequest(sessionRequest(), deps, controller.signal);
    await started.promise;
    controller.abort();
    await expect(response).resolves.toMatchObject({ ok: false, code: "renderer-unavailable" });
    expect(querySignal?.aborted).toBe(true);
    expect(deps.openSessionInPanels).not.toHaveBeenCalled();
  });

  it.each(["thread:delegated-task:mcp%3A1", "thread:delegated/mcp%3A1", "thread:literal%percent"])(
    "opens a shared opaque thread id exactly as written: %s",
    async (id) => {
      const deps = dependencies();
      expect(
        await handleDesktopAppActivationRequest(
          sessionRequest(`archy-t3://v2/primary/${id}`),
          deps,
        ),
      ).toMatchObject({ ok: true, threadId: id });
      expect(deps.resolveThread).toHaveBeenCalledWith(
        { environmentId, threadId: id },
        expect.any(AbortSignal),
      );
      expect(deps.openSessionInPanels).toHaveBeenCalledWith({ environmentId, threadId: id });
    },
  );

  it("opens a known durable session without creating a project or provider thread", async () => {
    const deps = dependencies();
    const response = await handleDesktopAppActivationRequest(sessionRequest(), deps);
    expect(response).toMatchObject({ ok: true, projectId: existingProjectId, threadId });
    expect(deps.resolveThread).toHaveBeenCalledWith(
      { environmentId, threadId },
      expect.any(AbortSignal),
    );
    expect(deps.openSessionInPanels).toHaveBeenCalledWith({ environmentId, threadId });
    expect(deps.createProject).not.toHaveBeenCalled();
    expect(deps.openThread).not.toHaveBeenCalled();
    expect(deps.navigateToThread).not.toHaveBeenCalled();
  });

  it.each([
    "archy-t3://v1/thread-1",
    "archy-t3://v2/primary/",
    "archy-t3://v2/other/thread-1",
    "archy-t3://v2/primary/C:/Users/dev/Projects/demo/file",
    "archy-t3://v2/primary/%2E%2E%2Ffile",
    "archy-t3://v2/primary//etc/passwd",
    "archy-t3://v2/primary/../file",
    "archy-t3://v2/primary/file:///C:/work",
    "archy-t3://v2/primary/thread-1?path=C:/work",
    "archy-t3://v2/primary/thread-1#file",
    "archy-t3://v2/primary/new",
    "file:///C:/Users/dev/Projects/demo/file",
    "t3-thread://v2/primary/thread-1",
  ])("rejects an invalid or foreign target without changing layout: %s", async (href) => {
    const deps = dependencies();
    expect(await handleDesktopAppActivationRequest(sessionRequest(href), deps)).toMatchObject({
      ok: false,
    });
    expect(deps.resolveThread).not.toHaveBeenCalled();
    expect(deps.openSessionInPanels).not.toHaveBeenCalled();
    expect(deps.navigateToThread).not.toHaveBeenCalled();
  });

  it("a new-chat href reaches openNewChat", async () => {
    const deps = dependencies();
    const href = "archy-t3://v2/primary/new?project=%2Fworkspace%2Fproject&prompt=Hello+there";
    expect(await handleDesktopAppActivationRequest(sessionRequest(href), deps)).toMatchObject({
      ok: true,
      projectId: existingProjectId,
      threadId,
    });
    expect(deps.openThread).toHaveBeenCalledExactlyOnceWith(
      { environmentId, projectId: existingProjectId },
      { prompt: "Hello there", freshDraft: true },
    );
    expect(deps.resolveThread).not.toHaveBeenCalled();
  });

  it("keeps current panes when the durable target is missing", async () => {
    const deps = dependencies({ resolveThread: vi.fn(async () => null) });
    expect(await handleDesktopAppActivationRequest(sessionRequest(), deps)).toMatchObject({
      ok: false,
      code: "thread-open-failed",
    });
    expect(deps.openSessionInPanels).not.toHaveBeenCalled();
    expect(deps.navigateToThread).not.toHaveBeenCalled();
  });

  it("navigates the validated thread with panels OFF and leaves it to panels when they are ON", async () => {
    const deps = dependencies({ openSessionInPanels: vi.fn(() => false) });
    expect(await handleDesktopAppActivationRequest(sessionRequest(), deps)).toMatchObject({
      ok: true,
    });
    expect(deps.navigateToThread).toHaveBeenCalledWith({ environmentId, threadId });
    const full = dependencies({ openSessionInPanels: vi.fn(() => true) });
    expect(await handleDesktopAppActivationRequest(sessionRequest(), full)).toMatchObject({
      ok: true,
    });
    expect(full.navigateToThread).not.toHaveBeenCalled();
  });

  it("waits for a created project before it opens the thread", async () => {
    const order: string[] = [];
    const deps = dependencies({
      findProject: () => null,
      createProject: vi.fn(async () => {
        order.push("create");
        return createdProjectId;
      }),
      waitForProject: vi.fn(async () => {
        order.push("project-event");
      }),
      openThread: vi.fn(async () => {
        order.push("open-thread");
        return { threadId };
      }),
    });

    const response = await handleDesktopAppActivationRequest(request, deps);

    expect(order).toEqual(["create", "project-event", "open-thread"]);
    expect(response).toMatchObject({ ok: true, projectId: createdProjectId });
  });

  it("rejects a Windows path when the primary environment is WSL", async () => {
    const response = await handleDesktopAppActivationRequest(
      { ...request, platform: "win32" },
      dependencies({ getTarget: () => ({ environmentId, platform: "linux" }) }),
    );

    expect(response).toMatchObject({ ok: false, code: "platform-mismatch" });
  });
});
