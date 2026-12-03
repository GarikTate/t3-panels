import type { ScopedThreadRef } from "@t3tools/contracts";
import type { PointerEvent as ReactPointerEvent } from "react";
import { SidebarPointerSensor } from "../components/Sidebar.pointer";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag,
  sessionPanelDropTargetAt,
} from "../components/chat/threadContextDrag";
import { chatListDropTargetAt, markChatListDropOver } from "../scheduledSection/chatListDrop";
import { sessionPanelsOn } from "./openSession";

/**
 * Drags a chat row that sits outside the sidebar sortable list into a session panel, or, given
 * `onChatListDrop`, onto the chat list, which works with panels off too.
 */
export function beginThreadPanelDrag(
  event: ReactPointerEvent,
  threadRef: ScopedThreadRef,
  title: string,
  onStart?: () => void,
  onChatListDrop?: () => void,
) {
  const pointer = event.nativeEvent;
  if (!pointer.isPrimary || pointer.button !== 0 || pointer.pointerType === "touch") return;
  if (!sessionPanelsOn() && !onChatListDrop) return;
  return new SidebarPointerSensor({
    event: pointer,
    active: `${threadRef.environmentId}:${threadRef.threadId}`,
    options: {
      distance: 6,
      onAttach: () => {},
      onFinish: () => {
        markChatListDropOver(null);
        endThreadContextDrag();
      },
      onDrop: (point) => {
        if (onChatListDrop && chatListDropTargetAt(point) !== null) {
          onChatListDrop();
          return true;
        }
        return (
          sessionPanelsOn() &&
          sessionPanelDropTargetAt(point) !== undefined &&
          dropThreadContext(point, [threadRef])
        );
      },
    },
    onStart: () => onStart?.(),
    onMove: (point) => {
      if (onChatListDrop) markChatListDropOver(chatListDropTargetAt(point));
      if (sessionPanelsOn()) moveThreadContextDrag(point, { title, count: 1, threadRef });
    },
    onPending: () => {},
    onAbort: () => {},
    onCancel: () => {},
    onEnd: () => {},
  });
}
