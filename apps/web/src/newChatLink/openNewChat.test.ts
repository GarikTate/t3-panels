import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  parseNewChatLink,
  type DesktopAppActivationRequest,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { DesktopAppActivationDependencies } from "../desktopAppActivation";
import { sessionPanelStore } from "../sessionPanels/store";
import { openNewChat } from "./openNewChat";

const environmentId = EnvironmentId.make("primary");
const projectId = ProjectId.make("project-demo");
const projectRoot = "C:\\Users\\dev\\Projects\\demo";
const initialPanels = sessionPanelStore.getState();

function setup(panels: "off" | "on") {
  vi.stubGlobal("window", { desktopBridge: {} });
  sessionPanelStore.setState(initialPanels, true);
  if (panels === "off") return;
  sessionPanelStore.getState().setEnabled(true);
}

function dependencies(overrides: Partial<DesktopAppActivationDependencies> = {}) {
  const placements: unknown[] = [];
  const deps: DesktopAppActivationDependencies = {
    getTarget: () => ({ environmentId, platform: "windows" }),
    findProject: (_environmentId, workspaceRoot) =>
      workspaceRoot === projectRoot ? { id: projectId, environmentId, workspaceRoot } : null,
    createProject: vi.fn(async () => projectId),
    waitForProject: vi.fn(async () => undefined),
    openThread: vi.fn(async () => {
      placements.push(sessionPanelStore.getState().pendingPlacement);
      return { threadId: ThreadId.make("thread-new") };
    }),
    resolveThread: vi.fn(async () => null),
    openSessionInPanels: vi.fn(() => false),
    navigateToThread: vi.fn(async () => undefined),
    isRequestPending: vi.fn(async () => true),
    ...overrides,
  };
  return { deps, placements };
}

const prompt = "Fix A&B #3\nLink: https://x.test/a?b=1";
const link = (env = "primary", root = projectRoot) =>
  `archy-t3://v2/${env}/new?${new URLSearchParams({ project: root, prompt })}`;
const request = (href: string): DesktopAppActivationRequest => ({
  version: 1,
  requestId: "native-1",
  type: "open-thread",
  href,
});

async function open(href: string, deps: DesktopAppActivationDependencies) {
  const parsed = parseNewChatLink(href);
  if (parsed.kind === "not-new-chat") throw new Error(`Not a new-chat link: ${href}`);
  return openNewChat(request(href), parsed, deps);
}

describe("openNewChat", () => {
  it.each([
    [
      "an invalid link",
      "off",
      link().replace("&prompt=", "&nothing="),
      "invalid-request",
      "The new-chat link is invalid.",
    ],
    [
      "another environment",
      "on",
      link("other"),
      "environment-unavailable",
      "This new-chat link belongs to another environment.",
    ],
    [
      "an unknown project",
      "on",
      link("primary", "C:\\elsewhere"),
      "invalid-request",
      "No project here has that folder.",
    ],
  ] as const)("refuses %s without opening a chat", async (_case, panels, href, code, message) => {
    setup(panels);
    const { deps } = dependencies();

    expect(await open(href, deps)).toEqual({
      version: 1,
      requestId: "native-1",
      ok: false,
      code,
      message,
    });
    expect(deps.openThread).not.toHaveBeenCalled();
  });

  it("opens a fresh draft with the fallback when the prompt reference is not resolved", async () => {
    setup("off");
    const { deps } = dependencies();
    expect(
      await open(link() + "&promptRef=00000000-0000-4000-8000-000000000001", deps),
    ).toMatchObject({
      ok: true,
    });
    expect(deps.openThread).toHaveBeenCalledWith(
      { environmentId, projectId },
      { prompt, freshDraft: true },
    );
  });

  it("opens a fresh draft with the prompt in a new panel when panels are on", async () => {
    setup("on");
    const { deps, placements } = dependencies();

    expect(await open(link(), deps)).toMatchObject({ ok: true, projectId, threadId: "thread-new" });
    expect(deps.openThread).toHaveBeenCalledExactlyOnceWith(
      { environmentId, projectId },
      { prompt, freshDraft: true },
    );
    expect(placements).toEqual([{ mode: "panel" }]);
  });

  it("opens a fresh draft with the prompt and no placement when panels are off", async () => {
    setup("off");
    const { deps, placements } = dependencies();

    expect(await open(link(), deps)).toMatchObject({ ok: true, projectId, threadId: "thread-new" });
    expect(deps.openThread).toHaveBeenCalledExactlyOnceWith(
      { environmentId, projectId },
      { prompt, freshDraft: true },
    );
    expect(placements).toEqual([null]);
  });
});
