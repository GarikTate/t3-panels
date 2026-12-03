import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { GripVerticalIcon, XIcon } from "lucide-react";
import {
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { useStore } from "zustand";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  SESSION_PANEL_DROP_EVENT,
  useThreadContextDragGhost,
  type SessionPanelDrop,
  type SessionPanelDropTarget,
} from "../components/chat/threadContextDrag";
import { LinkPullRequestDialogHost } from "../components/pullRequest/LinkPullRequestDialog";
import { SidebarInset } from "../components/ui/sidebar";
import { useResizeDrag } from "../hooks/useResizeDrag";
import { useQuietThreadShell } from "../state/entities";
import { observeResize } from "../lib/observeResize";
import { buildThreadRouteParams, type ThreadRouteTarget } from "../threadRoutes";
import {
  movePanel,
  dockPanel,
  dockSession,
  dockTab,
  getPanelGeometry,
  holdsThread,
  MAX_PANELS,
  resizeSplit,
  type DockSide,
  type PanelGroup,
  type PanelTab,
  type SessionPanelLayout,
} from "./layout";
import { MarkdownFileView } from "../markdownReading/MarkdownFileView";
import { openFileFromMarkdownView } from "../markdownReading/openMarkdownLink";
import { PanelRenderer } from "./PanelRenderer";
import { PanelTabRenameField, usePanelTabMenu } from "./PanelTabMenu";
import {
  openFileInPanels,
  openSessionInPanels,
  registerSessionPanelNavigation,
  syncFocusedPanelRoute,
} from "./openSession";
import { sessionPanelStore } from "./store";
import "./sessionPanelFlash.css";
import { WORKSPACE_DOCK_EDGE_PX, workspaceDockTarget } from "./workspaceDockTarget";

type PanelDrag = { kind: "group" | "tab"; id: string };
type DragModifiers = { shiftKey: boolean; altKey: boolean };
type DockTarget = SessionPanelDropTarget & { header?: boolean };
type PanelRect = { x: number; y: number; width: number; height: number };
const dockSides = ["left", "right", "top", "bottom", "center"] as const;

function panelOperation(
  side: DockSide,
  modifiers: DragModifiers,
): { kind: "move"; mode: "insert" | "swap" } | { kind: "dock"; side: DockSide } {
  if (modifiers.shiftKey) return { kind: "dock", side: "center" };
  if (modifiers.altKey) return { kind: "move", mode: "swap" };
  return side === "center" ? { kind: "move", mode: "insert" } : { kind: "dock", side };
}

function insertionTarget(layout: SessionPanelLayout, active: PanelDrag, target: DockTarget) {
  if (active.kind !== "tab" || target.index === undefined) return target;
  const source = layout.groups.find((group) => group.tabs.some((tab) => tab.id === active.id));
  const sourceIndex = source?.tabs.findIndex((tab) => tab.id === active.id) ?? -1;
  return source?.id === target.groupId && sourceIndex < target.index
    ? { ...target, index: target.index - 1 }
    : target;
}

function sessionInsertionTarget(
  layout: SessionPanelLayout,
  threadRef: ScopedThreadRef,
  target: DockTarget,
) {
  for (const group of layout.groups) {
    const tab = group.tabs.find((candidate) => holdsThread(candidate, threadRef));
    if (tab) return insertionTarget(layout, { kind: "tab", id: tab.id }, target);
  }
  return target;
}

const layoutHasSession = (layout: SessionPanelLayout, threadRef: ScopedThreadRef) =>
  layout.groups.some((group) => group.tabs.some((tab) => holdsThread(tab, threadRef)));

/** A tab's view identity; a file tab (.32) shares its chat's ref but not its view. */
const tabKey = (tab: PanelTab) =>
  tab.file
    ? `${scopedThreadKey(tab.threadRef)}:file:${tab.file.relativePath}`
    : scopedThreadKey(tab.threadRef);

/** A pending placement belongs to the new draft only; any other route discards it. */
function placeRoutedSession(threadRef: ScopedThreadRef, isDraft: boolean) {
  const state = sessionPanelStore.getState();
  const placement = state.pendingPlacement;
  if (placement) state.setPendingPlacement(null);
  if (!placement || !isDraft || layoutHasSession(state.layout, threadRef)) {
    // A route that already matches the focused panel is that panel's own route sync, not a landing.
    const group = state.layout.groups.find(
      (candidate) => candidate.id === state.layout.focusedGroupId,
    );
    const focusedTab = group?.tabs.find((tab) => tab.id === group.activeTabId);
    const echo =
      focusedTab !== undefined &&
      scopedThreadKey(focusedTab.threadRef) === scopedThreadKey(threadRef);
    // A focused file panel (.32) routes to its chat; that echo keeps the file panel focused.
    if (echo && focusedTab.file) return;
    state.openSession(threadRef, "replace", { flash: !echo });
    return;
  }
  if ("mode" in placement) state.openSession(threadRef, placement.mode);
  else {
    const destination = sessionInsertionTarget(state.layout, threadRef, placement.target);
    state.dockSession(
      threadRef,
      destination.groupId,
      destination.side,
      destination.index,
      destination.scope,
    );
  }
  // A dock onto a panel that no longer exists opens nothing, so the route returns to the focused panel.
  if (!layoutHasSession(sessionPanelStore.getState().layout, threadRef)) syncFocusedPanelRoute();
}

function rectangleStyle(rectangle: PanelRect): CSSProperties {
  return {
    position: "absolute",
    left: `${rectangle.x * 100}%`,
    top: `${rectangle.y * 100}%`,
    width: `${rectangle.width * 100}%`,
    height: `${rectangle.height * 100}%`,
  };
}

function destinationRectangle(rectangle: PanelRect, side: DockSide): PanelRect {
  if (side === "center") return rectangle;
  const horizontal = side === "left" || side === "right";
  return {
    x: rectangle.x + (side === "right" ? rectangle.width / 2 : 0),
    y: rectangle.y + (side === "bottom" ? rectangle.height / 2 : 0),
    width: rectangle.width / (horizontal ? 2 : 1),
    height: rectangle.height / (horizontal ? 1 : 2),
  };
}

function insertionRectangle(container: HTMLElement | null, target: DockTarget): PanelRect | null {
  if (!container || target.index === undefined) return null;
  const pane = [...container.querySelectorAll<HTMLElement>("[data-session-panel-drop]")].find(
    (element) => element.getAttribute("data-session-panel-drop") === target.groupId,
  );
  const list = pane?.querySelector<HTMLElement>("[role=tablist]");
  if (!list) return null;
  const bounds = list.getBoundingClientRect();
  const workspace = container.getBoundingClientRect();
  const tabs = [...list.querySelectorAll<HTMLElement>("[data-session-panel-tab-index]")];
  const tab = tabs[target.index];
  const edge =
    tab?.getBoundingClientRect().left ?? tabs.at(-1)?.getBoundingClientRect().right ?? bounds.left;
  const x = Math.max(bounds.left, Math.min(bounds.right - 2, edge));
  return {
    x: (x - workspace.left) / workspace.width,
    y: (bounds.top - workspace.top) / workspace.height,
    width: 2 / workspace.width,
    height: bounds.height / workspace.height,
  };
}

function routeRef(target: ThreadRouteTarget | null) {
  if (target?.kind === "server") return target.threadRef;
  if (!target) return null;
  const drafts = useComposerDraftStore.getState();
  const draft = drafts.getDraftSession(target.draftId);
  return draft
    ? { environmentId: draft.environmentId, threadId: draft.threadId }
    : drafts.getPromotedDraftRedirect(target.draftId);
}

export function SessionPanelNotice() {
  const notice = useStore(sessionPanelStore, (state) => state.notice);
  return notice ? (
    <div
      role="alert"
      className="fixed top-10 right-4 z-50 max-w-lg rounded border bg-background p-3 text-sm shadow"
    >
      {notice}
    </div>
  ) : null;
}

export function SessionPanelWorkspace({
  target,
  modalOpen,
}: {
  readonly target: ThreadRouteTarget | null;
  readonly modalOpen: boolean;
}) {
  const navigate = useNavigate();
  const state = useStore(sessionPanelStore);
  const sidebarGhost = useThreadContextDragGhost();
  const sidebarDrag = !modalOpen && sidebarGhost?.panelTarget ? sidebarGhost : null;
  const container = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<PanelDrag | null>(null);
  const [modifiers, setModifiers] = useState<DragModifiers>({ shiftKey: false, altKey: false });
  const modifierRef = useRef(modifiers);
  const suppressAltRelease = useRef(false);
  const releasePoint = useRef<{ x: number; y: number } | null>(null);
  const [over, setOver] = useState<DockTarget | null>(null);
  const [resize, setResize] = useState<{ id: string; ratio: number } | null>(null);
  const previewId = useId();
  const previewIds = {
    groupId: `${previewId}:group`,
    tabId: `${previewId}:tab`,
    splitId: `${previewId}:split`,
  };
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );
  const updateModifiers = (next: DragModifiers) => {
    modifierRef.current = next;
    setModifiers(next);
  };
  const dragKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === "Alt" && event.type === "keyup" && suppressAltRelease.current) {
      event.preventDefault();
      suppressAltRelease.current = false;
    }
    if (drag?.kind !== "group") return;
    if (event.key === "Alt") {
      event.preventDefault();
      suppressAltRelease.current = event.type === "keydown";
    }
    updateModifiers({ shiftKey: event.shiftKey, altKey: event.altKey });
  });
  const pointerRelease = useEffectEvent((event: PointerEvent) => {
    releasePoint.current = { x: event.clientX, y: event.clientY };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures native drag keys and the final pointer position; Alt can be released after the drag ends
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => dragKey(event);
    const onPointerRelease = (event: PointerEvent) => pointerRelease(event);
    const onBlur = () => {
      suppressAltRelease.current = false;
      const next = { shiftKey: false, altKey: false };
      modifierRef.current = next;
      setModifiers(next);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKey, true);
    window.addEventListener("pointerup", onPointerRelease, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
      window.removeEventListener("pointerup", onPointerRelease, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  const focused = state.layout.groups.find((group) => group.id === state.layout.focusedGroupId);
  const focusedTab = focused?.tabs.find((tab) => tab.id === focused.activeTabId);
  const shownLayout = useRef(state.layout);
  // An unfocused panel a press or focus just landed in; focusing it must not scroll it under the cursor.
  const touchedGroupId = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window capture runs before the panels' own capture handlers, so a press outside every panel clears the touch
  useLayoutEffect(() => {
    const clear = () => {
      touchedGroupId.current = null;
    };
    window.addEventListener("pointerdown", clear, true);
    window.addEventListener("focusin", clear, true);
    return () => {
      window.removeEventListener("pointerdown", clear, true);
      window.removeEventListener("focusin", clear, true);
    };
  }, []);
  const shownFlash = useRef(state.flash);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM to a panel that was just added, reused, focused or flashed from outside it; six 360px columns overflow narrow windows
  useLayoutEffect(() => {
    const previous = shownLayout.current;
    const flashed = state.flash !== null && state.flash !== shownFlash.current;
    shownLayout.current = state.layout;
    shownFlash.current = state.flash;
    if (previous === state.layout && !flashed) return;
    const focusedThread = (layout: SessionPanelLayout) => {
      const group = layout.groups.find((candidate) => candidate.id === state.layout.focusedGroupId);
      const tab = group?.tabs.find((candidate) => candidate.id === group.activeTabId);
      return tab ? tabKey(tab) : null;
    };
    const shown = focusedThread(state.layout);
    const touched = touchedGroupId.current;
    touchedGroupId.current = null;
    if (
      shown === null ||
      touched === state.layout.focusedGroupId ||
      (!flashed &&
        state.layout.focusedGroupId === previous.focusedGroupId &&
        shown === focusedThread(previous))
    )
      return;
    [...(container.current?.querySelectorAll<HTMLElement>("[data-session-panel-drop]") ?? [])]
      .find(
        (element) =>
          element.getAttribute("data-session-panel-drop") === state.layout.focusedGroupId,
      )
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [state.layout, state.flash]);
  const targetKey =
    target?.kind === "draft" ? target.draftId : target ? scopedThreadKey(target.threadRef) : null;
  const initialized = useRef(false);
  const promoted = useComposerDraftStore((store) =>
    target?.kind === "draft" ? store.getPromotedDraftRedirect(target.draftId) : null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- installs the imperative entry point shared by sidebar, chips and native links
  useLayoutEffect(
    () =>
      registerSessionPanelNavigation(() => {
        const layout = sessionPanelStore.getState().layout;
        const group = layout.groups.find((candidate) => candidate.id === layout.focusedGroupId);
        const tab = group?.tabs.find((candidate) => candidate.id === group.activeTabId);
        if (!tab) {
          void navigate({ to: "/" });
          return;
        }
        const draftId = useComposerDraftStore.getState().getDraftIdByRef(tab.threadRef);
        if (draftId) void navigate({ to: "/draft/$draftId", params: { draftId } });
        else
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(tab.threadRef),
          });
      }),
    [navigate],
  );
  const reconcileRoute = useEffectEvent(() => {
    if (modalOpen) return;
    if (!initialized.current) {
      initialized.current = true;
      if (sessionPanelStore.getState().layout.groups.length > 0) {
        syncFocusedPanelRoute();
        return;
      }
    }
    const ref = routeRef(target);
    if (ref) placeRoutedSession(ref, target?.kind === "draft");
    if (promoted) syncFocusedPanelRoute();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- external route identity selects the focused view; layout updates must not replay the previous route
  useLayoutEffect(() => {
    reconcileRoute();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the effect event reads the current target, while only route identity and modal/promotion transitions trigger reconciliation
  }, [targetKey, modalOpen, promoted]);

  const renderedLayout = resize ? resizeSplit(state.layout, resize.id, resize.ratio) : state.layout;
  const geometry = getPanelGeometry(renderedLayout);
  const groupGeometry = new Map(geometry.groups.map((rectangle) => [rectangle.groupId, rectangle]));
  const flash = state.flash;
  const sidebarDestination =
    sidebarDrag?.threadRef && sidebarDrag.panelTarget
      ? sessionInsertionTarget(state.layout, sidebarDrag.threadRef, sidebarDrag.panelTarget)
      : null;
  const operation = panelOperation(over?.side ?? "center", modifiers);
  const destination = drag ? over : sidebarDestination;
  const sourceGroup =
    drag?.kind === "tab"
      ? state.layout.groups.find((group) => group.tabs.some((tab) => tab.id === drag.id))
      : null;
  // At the cap an edge drop replaces the chat of the least recently used panel, so preview that panel.
  const reuseId =
    state.layout.groups.length < MAX_PANELS
      ? undefined
      : drag?.kind === "tab"
        ? state.reuseGroupId(sourceGroup?.id)
        : !drag && sidebarDrag?.threadRef
          ? state.reuseGroupId(
              state.layout.groups.find((group) =>
                group.tabs.some((tab) => holdsThread(tab, sidebarDrag.threadRef!)),
              )?.id,
            )
          : undefined;
  const destinationLabel =
    drag?.kind === "group"
      ? modifiers.shiftKey
        ? "Add as tabs"
        : modifiers.altKey
          ? "Swap"
          : "Move here"
      : (drag ? over?.side : sidebarDestination?.side) === "center"
        ? sourceGroup?.id === destination?.groupId
          ? "Move tab"
          : "New tab"
        : "Split view";
  const previewLayout =
    drag && over
      ? drag.kind === "group"
        ? operation.kind === "move"
          ? movePanel(state.layout, drag.id, over.groupId, operation.mode)
          : dockPanel(
              state.layout,
              drag.id,
              over.groupId,
              operation.side,
              previewIds.splitId,
              operation.side === "center" ? undefined : over.scope,
            )
        : dockTab(
            state.layout,
            drag.id,
            over.groupId,
            over.side,
            previewIds,
            insertionTarget(state.layout, drag, over).index,
            over.scope,
            reuseId,
          )
      : sidebarDrag?.threadRef && sidebarDestination
        ? dockSession(
            state.layout,
            sidebarDrag.threadRef,
            sidebarDestination.groupId,
            sidebarDestination.side,
            previewIds,
            sidebarDestination.index,
            sidebarDestination.scope,
            reuseId,
          )
        : null;
  const emptyWorkspace = state.layout.groups.length === 0;
  const previewSide = emptyWorkspace
    ? "center"
    : drag?.kind === "group"
      ? operation.kind === "dock"
        ? operation.side
        : "center"
      : destination?.side;
  const reusedGroupId =
    reuseId !== undefined && previewSide !== "center" && previewLayout?.focusedGroupId === reuseId
      ? reuseId
      : null;
  const outerPreview =
    reusedGroupId === null && destination?.scope === "workspace" && previewSide !== "center";
  const currentTarget = emptyWorkspace
    ? { x: 0, y: 0, width: 1, height: 1 }
    : reusedGroupId
      ? groupGeometry.get(reusedGroupId)
      : destination
        ? groupGeometry.get(destination.groupId)
        : null;
  const rawDestination = drag ? over : sidebarDrag?.panelTarget;
  const tabIndicator =
    !emptyWorkspace && previewSide === "center" && rawDestination?.index !== undefined;
  const [insertionPreview, setInsertionPreview] = useState<PanelRect | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tab insertion geometry follows the live scroll box and native resize events
  useLayoutEffect(() => {
    if (!tabIndicator || !rawDestination) return;
    const measure = () =>
      setInsertionPreview(insertionRectangle(container.current, rawDestination));
    measure();
    const element = container.current;
    const stopObserving = element ? observeResize(element, measure) : undefined;
    element?.addEventListener("scroll", measure, true);
    return () => {
      stopObserving?.();
      element?.removeEventListener("scroll", measure, true);
    };
  }, [rawDestination, tabIndicator]);
  const previewRectangle =
    previewLayout && previewLayout !== state.layout && currentTarget && previewSide
      ? outerPreview
        ? { x: 0, y: 0, width: 1, height: 1 }
        : tabIndicator
          ? insertionPreview
          : reusedGroupId
            ? currentTarget
            : destinationRectangle(currentTarget, previewSide)
      : null;
  const change = (action: () => void) => {
    action();
    syncFocusedPanelRoute();
  };
  const sidebarDrop = useEffectEvent((event: Event) => {
    if (modalOpen) return;
    const { threadRef, target: rawDestination } = (event as CustomEvent<SessionPanelDrop>).detail;
    const destination = sessionInsertionTarget(state.layout, threadRef, rawDestination);
    event.stopPropagation();
    change(() =>
      state.dockSession(
        threadRef,
        destination.groupId,
        destination.side,
        destination.index,
        destination.scope,
      ),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- receives the sidebar's existing pointer-drop event on visible panel slots
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const listener = (event: Event) => sidebarDrop(event);
    element.addEventListener(SESSION_PANEL_DROP_EVENT, listener, true);
    return () => element.removeEventListener(SESSION_PANEL_DROP_EVENT, listener, true);
  }, []);
  return (
    <SidebarInset className="h-dvh min-w-0 overflow-auto" inert={modalOpen}>
      <div className="drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-center border-b text-xs text-muted-foreground">
        T3 Panels
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={(args) => {
          const collisions = args.pointerCoordinates ? pointerWithin(args) : rectIntersection(args);
          return collisions
            .filter(({ id }) => {
              const candidate = args.droppableContainers.find((candidate) => candidate.id === id);
              if (candidate?.data.current?.scope === "workspace")
                return (
                  args.pointerCoordinates !== null &&
                  !(drag?.kind === "group" && (modifiers.shiftKey || modifiers.altKey))
                );
              if (!args.pointerCoordinates || candidate?.data.current?.index === undefined)
                return true;
              const bounds = candidate.node.current
                ?.closest("[role=tablist], [data-session-panel-header]")
                ?.getBoundingClientRect();
              const point = args.pointerCoordinates;
              return (
                bounds !== undefined &&
                point.x >= bounds.left &&
                point.x <= bounds.right &&
                point.y >= bounds.top &&
                point.y <= bounds.bottom
              );
            })
            .toSorted((a, b) => {
              const first = args.droppableContainers.find((candidate) => candidate.id === a.id)
                ?.data.current as DockTarget | undefined;
              const second = args.droppableContainers.find((candidate) => candidate.id === b.id)
                ?.data.current as DockTarget | undefined;
              return (
                Number(second?.scope === "workspace") - Number(first?.scope === "workspace") ||
                Number(second?.index !== undefined) - Number(first?.index !== undefined) ||
                Number(first?.header === true) - Number(second?.header === true)
              );
            });
        }}
        onDragStart={(event) => {
          const activation = event.activatorEvent;
          releasePoint.current = null;
          if (
            event.active.data.current?.kind === "group" &&
            "altKey" in activation &&
            activation.altKey === true
          )
            suppressAltRelease.current = true;
          updateModifiers({
            shiftKey: "shiftKey" in activation && activation.shiftKey === true,
            altKey: "altKey" in activation && activation.altKey === true,
          });
          setDrag(event.active.data.current as PanelDrag);
          setOver(null);
        }}
        onDragOver={(event) => setOver(event.over ? (event.over.data.current as DockTarget) : null)}
        onDragCancel={() => {
          setDrag(null);
          setOver(null);
        }}
        onDragEnd={(event) => {
          const active = event.active.data.current as PanelDrag;
          const bounds = container.current?.getBoundingClientRect();
          const point = releasePoint.current;
          const outside =
            point &&
            bounds &&
            (point.x < bounds.left ||
              point.x > bounds.right ||
              point.y < bounds.top ||
              point.y > bounds.bottom);
          // The activating pointer move can reach an edge before dnd-kit measures its new targets.
          const edge =
            point &&
            state.layout.groups[0] &&
            (active.kind !== "group" ||
              (!modifierRef.current.shiftKey && !modifierRef.current.altKey))
              ? workspaceDockTarget(container.current, point, state.layout.groups[0].id)
              : undefined;
          const target = edge ?? (event.over?.data.current as DockTarget | undefined);
          const destination =
            target && !outside ? insertionTarget(state.layout, active, target) : null;
          if (destination) {
            change(() => {
              if (active.kind === "group") {
                const action = panelOperation(destination.side, modifierRef.current);
                if (action.kind === "move")
                  state.movePanel(active.id, destination.groupId, action.mode);
                else
                  state.dockPanel(
                    active.id,
                    destination.groupId,
                    action.side,
                    action.side === "center" ? undefined : destination.scope,
                  );
              } else
                state.dockTab(
                  active.id,
                  destination.groupId,
                  destination.side,
                  destination.index,
                  destination.scope,
                );
            });
          }
          setDrag(null);
          setOver(null);
        }}
      >
        <div
          ref={container}
          data-testid="session-panel-workspace"
          data-session-panel-workspace
          data-session-panel-drop={state.layout.groups.length === 0 ? "" : undefined}
          className="relative flex-1"
          style={{
            minWidth: geometry.minWidth,
            minHeight: geometry.minHeight,
          }}
        >
          {/* Flat keyed siblings: moving either a group or a tab never changes a view's parent. */}
          {state.layout.groups.flatMap((group) =>
            group.tabs.map((tab) => {
              const visible = tab.id === group.activeTabId;
              const focusThisPanel = () => {
                if (focused?.id === group.id) return;
                if (tab.file) change(() => state.selectTab(group.id, tab.id));
                else openSessionInPanels(tab.threadRef, "replace", { flash: false });
              };
              return (
                <section
                  key={tab.id}
                  data-session-panel-key={tabKey(tab)}
                  data-session-panel-focused={
                    visible && focused?.id === group.id ? "true" : "false"
                  }
                  data-testid={
                    tab.file ? "session-file-view" : `session-view-${tab.threadRef.threadId}`
                  }
                  data-session-panel-drop={visible ? group.id : undefined}
                  hidden={!visible}
                  inert={!visible || modalOpen}
                  className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                  style={{
                    ...rectangleStyle(groupGeometry.get(group.id)!),
                    display: visible ? "flex" : "none",
                  }}
                  onPointerDownCapture={(event) => {
                    if (focused?.id !== group.id) touchedGroupId.current = group.id;
                    if (
                      event.target instanceof Element &&
                      event.target.closest(
                        "[data-session-panel-header], [data-session-panel-drag], [data-session-copy-link]",
                      )
                    )
                      return;
                    focusThisPanel();
                  }}
                  onFocusCapture={(event) => {
                    if (focused?.id !== group.id) touchedGroupId.current = group.id;
                    if (
                      event.target instanceof Element &&
                      event.target.closest(
                        "[data-session-panel-header], [data-session-panel-drag], [data-session-copy-link]",
                      )
                    )
                      return;
                    focusThisPanel();
                  }}
                >
                  <div
                    data-session-panel-surface
                    className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-2 border-foreground/35 bg-background"
                  >
                    {visible ? (
                      <PanelHeader
                        group={group}
                        selected={tab}
                        focused={focused?.id === group.id}
                        tabDragging={drag?.kind === "tab"}
                        onChange={change}
                      />
                    ) : null}
                    {tab.file ? (
                      <div className="flex min-h-0 flex-1 flex-col">
                        <MarkdownFileView
                          threadRef={tab.threadRef}
                          relativePath={tab.file.relativePath}
                          line={null}
                          requestId={0}
                          active={focused?.id === group.id && visible}
                          onOpenFile={(path) =>
                            openFileFromMarkdownView(tab.threadRef, path, (markdown) =>
                              change(() => openFileInPanels(tab.threadRef, markdown)),
                            )
                          }
                        />
                      </div>
                    ) : (
                      <PanelRenderer
                        thread={tab.threadRef}
                        visible={visible}
                        focused={focused?.id === group.id && visible}
                        modalOpen={modalOpen}
                      />
                    )}
                  </div>
                </section>
              );
            }),
          )}
          {flash && groupGeometry.has(flash.groupId) ? (
            <div
              key={flash.id}
              data-testid="session-panel-flash"
              data-session-panel-flash={flash.groupId}
              className="pointer-events-none z-40"
              style={rectangleStyle(groupGeometry.get(flash.groupId)!)}
              onAnimationEnd={() => state.clearFlash(flash.id)}
            />
          ) : null}
          {state.layout.groups.length === 0 ? (
            <div className="grid h-full place-content-center p-8 text-sm text-muted-foreground">
              Choose a conversation or create a new thread to open the first panel.
            </div>
          ) : null}
          {drag
            ? geometry.groups.flatMap((rectangle) =>
                dockSides.map((side) => (
                  <DockZone
                    key={rectangle.groupId + side}
                    target={{ groupId: rectangle.groupId, side }}
                    rectangle={rectangle}
                    disabled={drag.kind === "group" && drag.id === rectangle.groupId}
                  />
                )),
              )
            : null}
          {drag && state.layout.groups.length > 0
            ? (["left", "right"] as const).map((side) => (
                <DockZone
                  key={`workspace-${side}`}
                  // Workspace docking wraps the root; the model only needs an existing group ID.
                  target={{ groupId: state.layout.groups[0]!.id, side, scope: "workspace" }}
                  rectangle={{ x: 0, y: 0, width: 1, height: 1 }}
                  disabled={false}
                />
              ))
            : null}
          {previewRectangle ? (
            <div
              data-testid="panel-dock-preview"
              data-dock-side={drag ? over?.side : sidebarDrag?.panelTarget?.side}
              data-dock-scope={outerPreview ? "workspace" : "panel"}
              data-dock-indicator={tabIndicator ? "tab" : "area"}
              className={
                "pointer-events-none absolute z-30 " +
                (tabIndicator
                  ? "bg-info"
                  : "rounded-md border-2 border-info bg-info/10 backdrop-blur-[2px]")
              }
              style={
                outerPreview
                  ? {
                      position: "absolute",
                      top: 0,
                      height: "100%",
                      width: WORKSPACE_DOCK_EDGE_PX,
                      ...(previewSide === "left" ? { left: 0 } : { right: 0 }),
                    }
                  : rectangleStyle(previewRectangle)
              }
            >
              <span
                className={
                  tabIndicator
                    ? "sr-only"
                    : "absolute whitespace-nowrap rounded-full bg-info px-3 py-1 text-sm font-semibold text-white shadow-sm " +
                      (outerPreview
                        ? previewSide === "left"
                          ? "top-12 left-5"
                          : "top-12 right-5"
                        : "top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2")
                }
              >
                {emptyWorkspace
                  ? "Open here"
                  : outerPreview
                    ? "New column"
                    : reusedGroupId
                      ? "Replace chat"
                      : destinationLabel}
              </span>
            </div>
          ) : null}
          {!drag && !sidebarDrag
            ? geometry.splits.map((split) => (
                <SplitDivider
                  key={split.id}
                  split={split}
                  container={container}
                  onPreview={(ratio) => setResize({ id: split.id, ratio })}
                  onFinish={() => setResize(null)}
                />
              ))
            : null}
        </div>
        <DragOverlay dropAnimation={null}>
          {drag && !previewRectangle ? (
            <div className="w-max max-w-64 rounded border bg-background px-3 py-2 text-sm shadow">
              {drag.kind === "group" ? "Move panel" : "Move tab"}
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
      {focusedTab ? <LinkPullRequestDialogHost /> : null}
    </SidebarInset>
  );
}

function PanelHeader({
  group,
  selected,
  focused,
  tabDragging,
  onChange,
}: {
  readonly group: PanelGroup;
  readonly selected: PanelTab;
  readonly focused: boolean;
  readonly tabDragging: boolean;
  readonly onChange: (action: () => void) => void;
}) {
  const { setNodeRef, setActivatorNodeRef, listeners, attributes } = useDraggable({
    id: "group:" + group.id,
    data: { kind: "group", id: group.id },
  });
  const state = useStore(sessionPanelStore);
  return (
    <div
      ref={setNodeRef}
      data-session-panel-header
      className={
        "relative flex shrink-0 cursor-grab touch-none items-center gap-1 border-b px-1 py-1 text-xs " +
        (focused ? "bg-accent/60" : "bg-muted/30")
      }
      onPointerDown={(event) => {
        if (event.target instanceof Element && event.target.closest("button, [role=tablist]"))
          return;
        listeners?.onPointerDown?.(event);
      }}
    >
      <div
        role="tablist"
        aria-label="Panel conversations"
        className="flex min-w-0 cursor-default overflow-x-auto"
      >
        {group.tabs.map((tab, index) => (
          <div key={tab.id} className="relative flex shrink-0" data-session-panel-tab-index={index}>
            {tabDragging ? (
              <>
                <TabInsertion groupId={group.id} index={index} half="left" />
                <TabInsertion groupId={group.id} index={index + 1} half="right" />
              </>
            ) : null}
            <PanelTabButton
              tab={tab}
              groupId={group.id}
              selected={tab.id === selected.id}
              onClose={() => onChange(() => state.closeTab(tab.id))}
            />
          </div>
        ))}
      </div>
      <div className="min-w-4 flex-1 self-stretch" />
      {tabDragging ? <TabInsertion groupId={group.id} index={group.tabs.length} end /> : null}
      <button
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label="Move panel"
        data-session-panel-drag
        className="shrink-0 cursor-grab touch-none rounded px-1 py-1"
      >
        <GripVerticalIcon className="size-3" />
      </button>
      <button
        aria-label="Close panel"
        className="shrink-0 cursor-pointer rounded px-2 py-1 hover:bg-accent"
        onClick={() => onChange(() => state.closeGroup(group.id))}
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
}

function PanelTabButton({
  tab,
  groupId,
  selected,
  onClose,
}: {
  readonly tab: PanelTab;
  readonly groupId: string;
  readonly selected: boolean;
  readonly onClose: () => void;
}) {
  const shell = useQuietThreadShell(tab.threadRef);
  const fileName = tab.file?.relativePath.split(/[/\\]/).findLast(Boolean);
  const thread = fileName === undefined ? shell : { title: fileName };
  const { setNodeRef, listeners, attributes } = useDraggable({
    id: "tab:" + tab.id,
    data: { kind: "tab", id: tab.id },
  });
  const [renaming, setRenaming] = useState(false);
  const openTabMenu = usePanelTabMenu(tab.threadRef, () => setRenaming(true));
  return (
    <div
      className={
        "flex min-w-0 items-center rounded " +
        (selected ? "bg-background shadow-sm" : "text-muted-foreground")
      }
    >
      {renaming ? (
        <PanelTabRenameField
          threadRef={tab.threadRef}
          title={thread?.title ?? ""}
          onDone={() => setRenaming(false)}
        />
      ) : (
        <button
          ref={setNodeRef}
          {...attributes}
          {...listeners}
          role="tab"
          data-session-panel-drag
          aria-selected={selected}
          aria-label={thread?.title ?? "New thread"}
          className="max-w-48 shrink-0 touch-none truncate rounded px-2 py-1"
          onPointerDown={(event) => {
            event.stopPropagation();
            listeners?.onPointerDown?.(event);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") event.stopPropagation();
            listeners?.onKeyDown?.(event);
          }}
          onClick={() => {
            if (!tab.file) openSessionInPanels(tab.threadRef, "replace", { flash: false });
            else {
              sessionPanelStore.getState().selectTab(groupId, tab.id);
              syncFocusedPanelRoute();
            }
          }}
          onContextMenu={tab.file ? undefined : openTabMenu}
        >
          {thread?.title ?? "New thread"}
        </button>
      )}
      <button
        aria-label={`Close tab ${thread?.title ?? "New thread"}`}
        className="shrink-0 cursor-pointer rounded px-1 py-1 hover:bg-accent"
        onClick={onClose}
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
}

function TabInsertion({
  groupId,
  index,
  end = false,
  half,
}: {
  readonly groupId: string;
  readonly index: number;
  readonly end?: boolean;
  readonly half?: "left" | "right";
}) {
  const { setNodeRef } = useDroppable({
    id: "insert:" + groupId + ":" + index + ":" + (end ? "end" : half),
    data: { groupId, side: "center", index, ...(end ? { header: true } : {}) } satisfies DockTarget,
  });
  return (
    <div
      ref={setNodeRef}
      data-testid={
        "panel-tab-drop-" +
        groupId +
        "-" +
        index +
        (half === "right" ? "-after" : end ? "-end" : "")
      }
      className={
        "pointer-events-none z-20 shrink-0 " +
        (end
          ? "absolute inset-0"
          : "absolute h-full w-1/2 " + (half === "right" ? "right-0" : "left-0"))
      }
    />
  );
}

function DockZone({
  target,
  rectangle,
  disabled,
}: {
  readonly target: DockTarget;
  readonly rectangle: PanelRect;
  readonly disabled: boolean;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: "dock:" + target.groupId + ":" + target.side + ":" + (target.scope ?? "panel"),
    data: target,
    disabled,
  });
  const zones: Record<DockSide, PanelRect> = {
    left: { x: 0, y: 0, width: 0.25, height: 1 },
    right: { x: 0.75, y: 0, width: 0.25, height: 1 },
    top: { x: 0.25, y: 0, width: 0.5, height: 0.25 },
    bottom: { x: 0.25, y: 0.75, width: 0.5, height: 0.25 },
    center: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
  };
  const zone = zones[target.side];
  return (
    <div
      ref={setNodeRef}
      data-testid={
        "panel-drop-" +
        target.groupId +
        "-" +
        target.side +
        (target.scope === "workspace" ? "-workspace" : "")
      }
      data-preview={isOver && !disabled ? "true" : "false"}
      style={
        target.scope === "workspace"
          ? {
              position: "absolute",
              top: 0,
              height: "100%",
              width: WORKSPACE_DOCK_EDGE_PX,
              ...(target.side === "left" ? { left: 0 } : { right: 0 }),
            }
          : rectangleStyle({
              x: rectangle.x + rectangle.width * zone.x,
              y: rectangle.y + rectangle.height * zone.y,
              width: rectangle.width * zone.width,
              height: rectangle.height * zone.height,
            })
      }
      className="pointer-events-none z-20"
    />
  );
}

type SplitGeometry = ReturnType<typeof getPanelGeometry>["splits"][number];

function SplitDivider({
  split,
  container,
  onPreview,
  onFinish,
}: {
  readonly split: SplitGeometry;
  readonly container: React.RefObject<HTMLDivElement | null>;
  readonly onPreview: (ratio: number) => void;
  readonly onFinish: () => void;
}) {
  const horizontal = split.axis === "horizontal";
  const bounds = () => {
    const size = horizontal ? container.current?.clientWidth : container.current?.clientHeight;
    const extent = (size ?? 0) * (horizontal ? split.width : split.height);
    return { extent, min: split.minFirst, max: extent - split.minSecond };
  };
  const drag = useResizeDrag<HTMLDivElement>(() => {
    const { extent, min, max } = bounds();
    if (!extent || max < min) return null;
    let ratio = split.ratio;
    return {
      axis: horizontal ? "x" : "y",
      width: ratio * extent,
      edge: "right",
      bounds: { min, max },
      resize: (value) => {
        ratio = value / extent;
        onPreview(ratio);
        return value;
      },
      finish: (_value, moved) => {
        if (moved) sessionPanelStore.getState().resizeSplit(split.id, ratio);
        onFinish();
      },
      cleanup: (committed) => {
        if (!committed) onFinish();
      },
    };
  });
  const { cancel, ref, onPointerDown, onPointerMove, onPointerUp } = drag;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- external Escape and window blur abandon the pointer resize without saving its preview
  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancel, true);
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancel, true);
    };
  }, [cancel]);
  const commitRatio = (ratio: number) => {
    const { extent, min, max } = bounds();
    if (!extent || max < min) return;
    sessionPanelStore
      .getState()
      .resizeSplit(split.id, Math.max(min, Math.min(max, ratio * extent)) / extent);
  };
  return (
    <div
      ref={ref}
      role="separator"
      tabIndex={0}
      data-split-id={split.id}
      data-session-panel-divider
      aria-label={horizontal ? "Resize panel columns" : "Resize panel rows"}
      aria-orientation={horizontal ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(split.ratio * 100)}
      aria-valuemin={1}
      aria-valuemax={99}
      onPointerDown={(event) => {
        event.currentTarget.focus();
        onPointerDown(event);
      }}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => {
        const rectangle = container.current?.getBoundingClientRect();
        if (
          !rectangle ||
          event.clientX < rectangle.left ||
          event.clientX > rectangle.right ||
          event.clientY < rectangle.top ||
          event.clientY > rectangle.bottom
        )
          cancel();
        else onPointerUp(event);
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onDoubleClick={() => commitRatio(0.5)}
      onKeyDown={(event) => {
        const direction = horizontal
          ? event.key === "ArrowLeft"
            ? -1
            : event.key === "ArrowRight"
              ? 1
              : 0
          : event.key === "ArrowUp"
            ? -1
            : event.key === "ArrowDown"
              ? 1
              : 0;
        if (direction) {
          event.preventDefault();
          commitRatio(split.ratio + direction * (event.shiftKey ? 0.1 : 0.02));
        } else if (event.key === "Home" || event.key === "Enter") {
          event.preventDefault();
          commitRatio(0.5);
        }
      }}
      style={
        horizontal
          ? {
              position: "absolute",
              zIndex: 15,
              top: split.y * 100 + "%",
              height: split.height * 100 + "%",
              left: `calc(${(split.x + split.width * split.ratio) * 100}% - 2px)`,
              width: 4,
              cursor: "col-resize",
            }
          : {
              position: "absolute",
              zIndex: 15,
              left: split.x * 100 + "%",
              width: split.width * 100 + "%",
              top: `calc(${(split.y + split.height * split.ratio) * 100}% - 2px)`,
              height: 4,
              cursor: "row-resize",
            }
      }
      className="touch-none hover:bg-primary/40 focus-visible:bg-primary/40 focus-visible:outline-none"
    />
  );
}
