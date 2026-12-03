import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { useThreadSelectionStore } from "../threadSelectionStore";
import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useServerConfigs, useQuietThreadShells } from "../state/entities";
import * as panelNavigation from "../sessionPanels/openSession";
import { sessionPanelStore } from "../sessionPanels/store";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../sessionPanels/openSession", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };
    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);
    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  it("marks only displayed panel tabs and follows panel focus while preserving stock route selection", async () => {
    using stack = new DisposableStack();
    vi.mocked(panelNavigation.sessionPanelsAvailable).mockReturnValue(true);
    stack.defer(() => vi.mocked(panelNavigation.sessionPanelsAvailable).mockReset());
    const previousSettings = getClientSettings();
    const previousPanels = sessionPanelStore.getState();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    stack.defer(() => sessionPanelStore.setState(previousPanels));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: false });
    const activeProject = project("active");
    const threads = Array.from({ length: 3 }, (_, index) => threadShell(activeProject.id, index));
    const refs = threads.map((thread) => ({
      environmentId: thread.environmentId,
      threadId: thread.id,
    }));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: refs[1]! });
    sessionPanelStore.setState({
      enabled: true,
      layout: { version: 2, groups: [], root: null, focusedGroupId: null },
    });
    sessionPanelStore.getState().openSession(refs[0]!, "replace");
    sessionPanelStore.getState().openSession(refs[1]!, "panel");
    sessionPanelStore.getState().openSession(refs[2]!, "tab");
    const [firstGroup, secondGroup] = sessionPanelStore.getState().layout.groups;
    sessionPanelStore.getState().focusGroup(firstGroup!.id);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="local:thread-${index}"]`)!;
    await expect.element(screen.getByText("Thread 2").first()).toBeInTheDocument();
    expect(row(0).getAttribute("aria-current")).toBe("page");
    expect(row(0).getAttribute("aria-label")).toContain("Focused panel");
    expect(row(2).getAttribute("aria-label")).toContain("Visible in panel");
    expect(row(2).hasAttribute("aria-current")).toBe(false);
    expect(row(1).getAttribute("aria-label")).not.toContain("panel");
    expect(row(1).hasAttribute("aria-current")).toBe(false);

    await act(() => sessionPanelStore.getState().focusGroup(secondGroup!.id));
    expect(row(2).getAttribute("aria-current")).toBe("page");
    expect(row(0).getAttribute("aria-label")).toContain("Visible in panel");

    await act(() => sessionPanelStore.getState().setEnabled(false));
    expect(row(1).getAttribute("aria-current")).toBe("page");
    expect(row(0).getAttribute("aria-label")).not.toContain("panel");
    expect(row(2).getAttribute("aria-label")).not.toContain("panel");

    await act(() => sessionPanelStore.getState().setEnabled(true));
    await userEvent.fill(screen.getByRole("combobox", { name: "Search threads" }), "Thread");
    await expect
      .element(screen.getByRole("option", { name: /Thread 2,.*Focused panel/ }))
      .toHaveAttribute("aria-current", "page");
    await expect
      .element(screen.getByRole("option", { name: /Thread 0,.*Visible in panel/ }))
      .not.toHaveAttribute("aria-current");
    await expect
      .element(screen.getByRole("option", { name: /^Thread 1,/ }))
      .not.toHaveAttribute("data-session-panel-state");
  });

  it("marks no chat row Focused while a Markdown file panel is focused (.32)", async () => {
    using stack = new DisposableStack();
    vi.mocked(panelNavigation.sessionPanelsAvailable).mockReturnValue(true);
    stack.defer(() => vi.mocked(panelNavigation.sessionPanelsAvailable).mockReset());
    const previousSettings = getClientSettings();
    const previousPanels = sessionPanelStore.getState();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    stack.defer(() => sessionPanelStore.setState(previousPanels));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: false });
    const activeProject = project("active");
    const threads = Array.from({ length: 2 }, (_, index) => threadShell(activeProject.id, index));
    const refs = threads.map((thread) => ({
      environmentId: thread.environmentId,
      threadId: thread.id,
    }));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    // A focused file panel routes to the chat its link came from.
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: refs[1]! });
    sessionPanelStore.setState({
      enabled: true,
      layout: { version: 2, groups: [], root: null, focusedGroupId: null },
    });
    sessionPanelStore.getState().openSession(refs[0]!, "replace");
    sessionPanelStore.getState().openFile(refs[1]!, "docs/notes.md");
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="local:thread-${index}"]`)!;
    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    expect(row(1).hasAttribute("aria-current")).toBe(false);
    expect(row(1).getAttribute("aria-label")).not.toContain("panel");
    expect(row(0).hasAttribute("aria-current")).toBe(false);
    expect(row(0).getAttribute("aria-label")).toContain("Visible in panel");

    // With its chat also in a panel, that chat row is Visible, still not Focused.
    const fileGroupId = sessionPanelStore.getState().layout.focusedGroupId!;
    await act(() => {
      sessionPanelStore.getState().openSession(refs[1]!, "panel");
      sessionPanelStore.getState().focusGroup(fileGroupId);
    });
    expect(row(1).hasAttribute("aria-current")).toBe(false);
    expect(row(1).getAttribute("aria-label")).toContain("Visible in panel");
  });

  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

describe("sidebar chat rows follow the Session links click model", () => {
  function setupPanels(stack: DisposableStack, panelsOn: boolean) {
    vi.mocked(panelNavigation.sessionPanelsAvailable).mockReturnValue(true);
    stack.defer(() => vi.mocked(panelNavigation.sessionPanelsAvailable).mockReset());
    window.desktopBridge = {} as unknown as NonNullable<typeof window.desktopBridge>;
    stack.defer(() => {
      delete window.desktopBridge;
    });
    const previousSettings = getClientSettings();
    const previousPanels = sessionPanelStore.getState();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    stack.defer(() => sessionPanelStore.setState(previousPanels));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: false });
    const activeProject = project("active");
    const threads = Array.from({ length: 3 }, (_, index) => threadShell(activeProject.id, index));
    const refs = threads.map((thread) => ({
      environmentId: thread.environmentId,
      threadId: thread.id,
    }));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: refs[0]! });
    sessionPanelStore.setState({
      enabled: panelsOn,
      linkMode: "newpanel",
      layout: { version: 2, groups: [], root: null, focusedGroupId: null },
    });
    sessionPanelStore.getState().openSession(refs[0]!, "replace");
    return refs;
  }
  const mount = () =>
    render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
  const groups = () => sessionPanelStore.getState().layout.groups;
  const focusedThreadIds = () => {
    const { layout } = sessionPanelStore.getState();
    const group = layout.groups.find((candidate) => candidate.id === layout.focusedGroupId);
    return group?.tabs.map((tab) => tab.threadRef.threadId) ?? [];
  };
  const rowOf = (screen: { container: HTMLElement }, index: number) =>
    screen.container.querySelector<HTMLElement>(`[data-sidebar-row="local:thread-${index}"]`)!;

  it.each([
    { name: "plain click adds a panel", modifiers: [], groupCount: 2, tabs: ["thread-1"] },
    {
      name: "Shift-click replaces the focused thread",
      modifiers: ["Shift"],
      groupCount: 1,
      tabs: ["thread-1"],
    },
    {
      name: "Alt-click adds a tab",
      modifiers: ["Alt"],
      groupCount: 1,
      tabs: ["thread-0", "thread-1"],
    },
    { name: "Ctrl-click only selects", modifiers: ["Control"], groupCount: 1, tabs: ["thread-0"] },
  ] as const)("$name", async ({ modifiers, groupCount, tabs }) => {
    using stack = new DisposableStack();
    setupPanels(stack, true);
    await using screen = await mount();
    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    await userEvent.click(rowOf(screen, 1), { modifiers: [...modifiers] });
    expect(groups()).toHaveLength(groupCount);
    expect(focusedThreadIds()).toEqual(tabs);
  });

  it("leaves panels untouched while they are off", async () => {
    using stack = new DisposableStack();
    setupPanels(stack, false);
    await using screen = await mount();
    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    await userEvent.click(rowOf(screen, 1));
    expect(groups()).toHaveLength(1);
    expect(focusedThreadIds()).toEqual(["thread-0"]);
  });

  it.each([
    {
      name: "plain click opens a draft in a new panel",
      modifiers: [],
      groupCount: 2,
      tabs: ["panel-draft-thread"],
    },
    {
      name: "Shift-click opens a draft in the focused panel",
      modifiers: ["Shift"],
      groupCount: 1,
      tabs: ["panel-draft-thread"],
    },
    {
      name: "Ctrl-click on a draft is ignored",
      modifiers: ["Control"],
      groupCount: 1,
      tabs: ["thread-0"],
    },
    { name: "a draft click navigates to the draft while panels are off", panelsOff: true },
  ] as const)("$name", async (scenario) => {
    const {
      modifiers = [],
      groupCount = 1,
      tabs = ["thread-0"],
    } = scenario as {
      modifiers?: readonly ("Shift" | "Control")[];
      groupCount?: number;
      tabs?: readonly string[];
    };
    using stack = new DisposableStack();
    setupPanels(stack, !("panelsOff" in scenario));
    const composer = useComposerDraftStore.getState();
    stack.defer(() => useComposerDraftStore.setState(composer, true));
    const draftId = DraftId.make("panel-draft");
    const draftThreadId = ThreadId.make("panel-draft-thread");
    await using screen = await mount();
    await act(() => {
      composer.setProjectDraftThreadId(
        scopeProjectRef(EnvironmentId.make("local"), ProjectId.make("active")),
        draftId,
        { threadId: draftThreadId },
      );
      composer.setPrompt(draftId, "Panel draft");
    });
    // The shift guard drops pointer presses on a row that appeared under 500ms ago; keys pass.
    (screen.getByTestId("sidebar-draft-row").element() as HTMLElement).focus();
    await userEvent.keyboard(
      modifiers.length === 0 ? "{Enter}" : `{${modifiers[0]}>}{Enter}{/${modifiers[0]}}`,
    );
    expect(groups()).toHaveLength(groupCount);
    expect(focusedThreadIds()).toEqual(tabs);
    if ("panelsOff" in scenario) {
      await vi.waitFor(() =>
        expect(screen.router?.state.location.pathname).toBe(`/draft/${draftId}`),
      );
    }
  });

  it("Ctrl-click on a search result selects it without opening or clearing the search", async () => {
    using stack = new DisposableStack();
    setupPanels(stack, true);
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    await using screen = await mount();
    const search = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "Thread");
    await userEvent.click(screen.getByRole("option", { name: /^Thread 1,/ }), {
      modifiers: ["Control"],
    });
    expect(
      useThreadSelectionStore
        .getState()
        .selectedThreadKeys.has(
          scopedThreadKey(scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread-1"))),
        ),
    ).toBe(true);
    expect(groups()).toHaveLength(1);
    expect(focusedThreadIds()).toEqual(["thread-0"]);
    await expect.element(search).toHaveValue("Thread");
  });

  it("opens a search result as a new panel", async () => {
    using stack = new DisposableStack();
    setupPanels(stack, true);
    await using screen = await mount();
    await userEvent.fill(screen.getByRole("combobox", { name: "Search threads" }), "Thread");
    await userEvent.click(screen.getByRole("option", { name: /^Thread 1,/ }));
    expect(groups()).toHaveLength(2);
    expect(focusedThreadIds()).toEqual(["thread-1"]);
  });

  it.each([
    { name: "Enter adds a panel", keys: "{Enter}", groupCount: 2 },
    { name: "Shift+Enter replaces", keys: "{Shift>}{Enter}{/Shift}", groupCount: 1 },
  ])("$name on a focused row", async ({ keys, groupCount }) => {
    using stack = new DisposableStack();
    setupPanels(stack, true);
    await using screen = await mount();
    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    rowOf(screen, 1).focus();
    await userEvent.keyboard(keys);
    expect(groups()).toHaveLength(groupCount);
    expect(focusedThreadIds()).toEqual(["thread-1"]);
  });
});
