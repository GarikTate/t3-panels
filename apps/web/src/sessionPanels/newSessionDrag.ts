import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { PointerEvent as ReactPointerEvent } from "react";
import { SidebarPointerSensor } from "../components/Sidebar.pointer";
import {
  endThreadContextDrag,
  moveThreadContextDrag,
  type SessionPanelDropTarget,
  sessionPanelDropTargetAt,
} from "../components/chat/threadContextDrag";
import { sessionPanelsAvailable } from "./openSession";
import { sessionPanelStore } from "./store";

// Previews need a session identity; the real draft exists only after the drop.
const PREVIEW_THREAD_ID = ThreadId.make("new-session-preview");

/** Drags a new session out of a control; `onDrop` creates it at the released panel target. */
export function beginNewSessionDrag(
  event: ReactPointerEvent,
  environmentId: EnvironmentId | null,
  onDrop: (target: SessionPanelDropTarget) => void,
) {
  const pointer = event.nativeEvent;
  if (!pointer.isPrimary || pointer.button !== 0 || pointer.pointerType === "touch") return;
  if (environmentId === null || !sessionPanelsAvailable()) return;
  if (!sessionPanelStore.getState().enabled) return;
  const threadRef = scopeThreadRef(environmentId, PREVIEW_THREAD_ID);
  return new SidebarPointerSensor({
    event: pointer,
    active: "new-session",
    options: {
      distance: 6,
      onAttach: () => {},
      onFinish: endThreadContextDrag,
      onDrop: (point) => {
        const target = sessionPanelDropTargetAt(point);
        if (target) onDrop(target);
        return true;
      },
    },
    onStart: () => {},
    onMove: (point) => moveThreadContextDrag(point, { title: "New session", count: 1, threadRef }),
    onPending: () => {},
    onAbort: () => {},
    onCancel: () => {},
    onEnd: () => {},
  });
}
