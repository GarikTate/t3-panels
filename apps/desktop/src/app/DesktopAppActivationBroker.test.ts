import { ProjectId, ThreadId, type DesktopAppActivationRequest } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { DesktopAppActivationBroker } from "./DesktopAppActivationBroker.ts";

const request: DesktopAppActivationRequest = {
  version: 1,
  requestId: "request-1",
  type: "open-workspace",
  workspaceRoot: "/workspace/project",
  platform: "linux",
};

describe("DesktopAppActivationBroker", () => {
  it("keeps a cold session queued until renderer and local environment readiness", async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
    try {
      const response = broker.request({
        version: 1,
        requestId: "cold",
        type: "open-thread",
        href: "archy-t3://v2/local/thread-1",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      broker.registerRenderer(send);
      expect(send).toHaveBeenCalledOnce();
      broker.complete({
        version: 1,
        requestId: "cold",
        ok: true,
        projectId: ProjectId.make("p"),
        threadId: ThreadId.make("thread-1"),
      });
      await expect(response).resolves.toMatchObject({ ok: true });
    } finally {
      broker.close();
      vi.useRealTimers();
    }
  });
  it("queues a cold session link and coalesces duplicate warm deliveries before completion", async () => {
    const send = vi.fn();
    const activate = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate });
    const link = {
      version: 1,
      requestId: "native-1",
      type: "open-thread",
      href: "archy-t3://v2/local/thread-1",
    } as const;
    const first = broker.request(link);
    const duplicate = broker.request({ ...link, requestId: "native-2" });
    expect(send).not.toHaveBeenCalled();
    broker.registerRenderer(send);
    expect(send).toHaveBeenCalledTimes(1);
    broker.complete({
      version: 1,
      requestId: "native-1",
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    });
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(duplicate).resolves.toMatchObject({ ok: true, requestId: "native-2" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledTimes(2);
    broker.close();
  });
  it("two identical new-chat links while the renderer starts make two requests", async () => {
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
    const link = {
      version: 1,
      requestId: "new-1",
      type: "open-thread",
      href: "archy-t3://v2/local/new?project=C%3A%5Cwork&prompt=Hi",
    } as const;
    const first = broker.request(link);
    const second = broker.request({ ...link, requestId: "new-2" });
    broker.registerRenderer(send);
    const opened = (requestId: string) => ({
      version: 1 as const,
      requestId,
      ok: true as const,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make(requestId),
    });
    broker.complete(opened("new-1"));
    broker.complete(opened("new-2"));
    await expect(first).resolves.toMatchObject({ threadId: "new-1" });
    await expect(second).resolves.toMatchObject({ threadId: "new-2" });
    expect(send.mock.calls.map(([sent]) => sent.requestId)).toEqual(["new-1", "new-2"]);
    broker.close();
  });
  it("focuses immediately and waits for renderer readiness", async () => {
    const activate = vi.fn();
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate });

    const response = broker.request(request);
    expect(activate).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();

    broker.registerRenderer(send);
    expect(send).toHaveBeenCalledWith(request);
    broker.complete({
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    });

    await expect(response).resolves.toMatchObject({ ok: true, projectId: "project-1" });
    broker.close();
  });

  it("fails an in-flight request when the renderer goes away", async () => {
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
    broker.registerRenderer(vi.fn());

    const response = broker.request(request);
    broker.clearRenderer();

    await expect(response).resolves.toMatchObject({
      ok: false,
      code: "renderer-unavailable",
    });
    broker.close();
  });

  it("never sends a canceled request that was queued behind another request", async () => {
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: vi.fn() });
    broker.registerRenderer(send);
    const secondRequest = { ...request, requestId: "request-2" };

    const firstResponse = broker.request(request);
    const secondResponse = broker.request(secondRequest);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(request);

    broker.cancel(secondRequest.requestId);
    broker.complete({
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    });

    await expect(firstResponse).resolves.toMatchObject({ ok: true });
    await expect(secondResponse).resolves.toMatchObject({ ok: false });
    expect(send).toHaveBeenCalledTimes(1);
    broker.close();
  });
});
