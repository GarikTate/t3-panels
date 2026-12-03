import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Link, useRouter } from "@tanstack/react-router";
import { MessagesSquareIcon, StarIcon } from "lucide-react";
import { useState, type MouseEvent } from "react";

import { resolveSidebarThreadStatus } from "../components/Sidebar.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { cn } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { openSessionInPanels } from "../sessionPanels/openSession";
import { beginThreadPanelDrag } from "../sessionPanels/threadPanelDrag";
import { PanelTabRenameField, usePanelTabMenu } from "../sessionPanels/PanelTabMenu";
import { PANEL_ROW_CLASS_NAME, usePanelPresence } from "../sessionPanels/usePanelPresence";
import { useQuietThreadShell } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import {
  applyRunChatListMenuAction,
  isRunChatListMenuId,
  runChatListMenuItems,
  setRunInChatList,
  type RunChatListMenuId,
} from "./runChatListMenu";
import { runOwnershipFor, useRunInChatList } from "./runOwnership";
import {
  liveRunRow,
  openRunThread,
  runStatusLabel,
  type RunRowFallback,
} from "./scheduledSection.logic";

const WAITING_LABELS = { approval: "Needs approval", input: "Needs input" } as const;

/** One run under its task: live from its shell when loaded, else from the History row. */
export function SidebarRunRow(props: {
  threadRef: ScopedThreadRef;
  fallback: RunRowFallback;
  title: string;
}) {
  const { threadRef } = props;
  const shell = useQuietThreadShell(threadRef);
  const localLastVisitedAt = useUiStateStore(
    (state) => state.threadLastVisitedAtById[scopedThreadKey(threadRef)],
  );
  const { status, unread } = liveRunRow(props.fallback, shell, localLastVisitedAt);
  const sidebarStatus = shell === null ? null : resolveSidebarThreadStatus(shell);
  const waiting =
    sidebarStatus === "approval" || sidebarStatus === "input"
      ? WAITING_LABELS[sidebarStatus]
      : null;
  const presence = usePanelPresence(threadRef);
  const inChatList = useRunInChatList(threadRef);
  const [renaming, setRenaming] = useState(false);
  const threadMenu = usePanelTabMenu(threadRef, () => setRenaming(true));
  const fallbackMenu = useFallbackRunMenu(threadRef);
  const title = shell?.title.trim() || props.title || "Open thread";

  if (renaming) {
    return (
      <div className="flex min-h-7 items-center px-1">
        <PanelTabRenameField
          threadRef={threadRef}
          title={title}
          onDone={() => setRenaming(false)}
        />
      </div>
    );
  }
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(threadRef)}
      data-testid="sidebar-scheduled-run"
      onClick={(event) => {
        if (openRunThread(threadRef, event)) event.preventDefault();
      }}
      onPointerDown={(event) =>
        beginThreadPanelDrag(event, threadRef, title, undefined, chatListDrop(threadRef))
      }
      onContextMenu={shell === null ? fallbackMenu : threadMenu}
      aria-label={
        presence === null
          ? undefined
          : `${title}, ${presence === "focused" ? "Focused panel" : "Visible in panel"}`
      }
      className={cn(
        "relative flex min-h-7 w-full items-center gap-2 overflow-hidden rounded-md px-2 text-xs",
        presence === null ? "hover:bg-sidebar-row-hover" : PANEL_ROW_CLASS_NAME[presence],
        waiting !== null
          ? "text-destructive"
          : presence === null
            ? "text-sidebar-muted-foreground hover:text-sidebar-foreground"
            : "text-sidebar-foreground",
      )}
    >
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {presence !== null ? (
        <span
          aria-hidden
          className="shrink-0 rounded-sm border border-sidebar-border px-1 text-2xs text-sidebar-muted-foreground"
        >
          {presence === "focused" ? "Focused" : "Visible"}
        </span>
      ) : null}
      {inChatList ? (
        <MessagesSquareIcon role="img" aria-label="In chat list" className="size-3 shrink-0" />
      ) : null}
      {shell?.pinnedAt != null ? (
        <StarIcon role="img" aria-label="Starred" className="size-3 shrink-0" />
      ) : null}
      {waiting !== null ? (
        <span className="shrink-0">{waiting}</span>
      ) : status !== null && status !== "succeeded" ? (
        <span className={cn("shrink-0", status === "failed" && "text-destructive")}>
          {runStatusLabel(status)}
        </span>
      ) : null}
      {unread ? (
        <span role="img" aria-label="Unread" className="size-2 shrink-0 rounded-full bg-primary" />
      ) : null}
    </Link>
  );
}

/** Dropping on the chat list moves the run there, whenever its menu would offer Move to chat list. */
function chatListDrop(threadRef: ScopedThreadRef) {
  const offered = runChatListMenuItems(threadRef).some(
    (item) => item.id === "scheduled-run:to-chat-list" && !item.disabled,
  );
  return offered ? () => void setRunInChatList(threadRef, true) : undefined;
}

function failureToast(title: string, error: unknown) {
  console.error(title, error);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : String(error),
    }),
  );
}

type FallbackAction = "open" | "archive" | "unarchive";

/**
 * The menu of a run whose shell has not loaded: the thread menu needs the shell. History passes
 * its row's archived flag, its own guarded open, and a refetch for after a change.
 */
export function useFallbackRunMenu(
  threadRef: ScopedThreadRef,
  options?: {
    readonly archived?: boolean;
    readonly open?: () => void;
    readonly onChanged?: () => void;
  },
) {
  const router = useRouter();
  const archive = useOrchestrationCommand(threadEnvironment.archive, { reportFailure: false });
  const unarchive = useOrchestrationCommand(threadEnvironment.unarchive, { reportFailure: false });
  return (event: MouseEvent) => {
    event.preventDefault();
    const position = { x: event.clientX, y: event.clientY };
    void (async () => {
      const api = readLocalApi();
      if (!api) return;
      const ownership = runOwnershipFor(threadRef.environmentId);
      const archived =
        options?.archived ?? ownership.view().ownerOf(threadRef.threadId)?.archived === true;
      const items: ReadonlyArray<ContextMenuItem<FallbackAction | RunChatListMenuId>> = [
        { id: "open", label: "Open" },
        ...runChatListMenuItems(threadRef),
        archived ? { id: "unarchive", label: "Unarchive" } : { id: "archive", label: "Archive" },
      ];
      const clicked = await settlePromise(() => api.contextMenu.show(items, position));
      if (clicked._tag === "Failure") {
        failureToast("Run actions unavailable", squashAtomCommandFailure(clicked));
        return;
      }
      if (clicked.value === null) return;
      if (clicked.value === "open") {
        if (options?.open) return options.open();
        if (openSessionInPanels(threadRef, "link")) return;
        const navigated = await settlePromise(() =>
          router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          }),
        );
        if (navigated._tag === "Failure") {
          failureToast("Could not open run", squashAtomCommandFailure(navigated));
        }
        return;
      }
      if (isRunChatListMenuId(clicked.value)) {
        await applyRunChatListMenuAction(threadRef, clicked.value);
        options?.onChanged?.();
        return;
      }
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) {
        failureToast("Run action unavailable", new Error("This connection cannot change threads."));
        return;
      }
      const command = clicked.value === "archive" ? archive : unarchive;
      const result = await command({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          failureToast(
            clicked.value === "archive" ? "Failed to archive run" : "Failed to unarchive run",
            squashAtomCommandFailure(result),
          );
        }
        return;
      }
      // No shell event reports a run that was never loaded, so ask its owner again (K4).
      ownership.reask({ threadIds: [threadRef.threadId] });
      options?.onChanged?.();
    })();
  };
}
