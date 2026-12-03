const DROP_TARGET_ATTRIBUTE = "data-scheduled-chat-list-drop";
const OVER_ATTRIBUTE = "data-scheduled-chat-list-over";

export const SCHEDULED_CHAT_LIST_OVER_CLASS_NAME =
  "data-[scheduled-chat-list-over=true]:rounded-md data-[scheduled-chat-list-over=true]:ring-2 data-[scheduled-chat-list-over=true]:ring-inset data-[scheduled-chat-list-over=true]:ring-ring/50";

export function scheduledChatListDropTargetProps() {
  return { [DROP_TARGET_ATTRIBUTE]: "true" } as const;
}

export function chatListDropTargetAt(point: { x: number; y: number }): HTMLElement | null {
  return (
    document
      .elementFromPoint(point.x, point.y)
      ?.closest<HTMLElement>(`[${DROP_TARGET_ATTRIBUTE}]`) ?? null
  );
}

let overTarget: HTMLElement | null = null;

export function markChatListDropOver(target: HTMLElement | null): void {
  if (target === overTarget) return;
  overTarget?.removeAttribute(OVER_ATTRIBUTE);
  target?.setAttribute(OVER_ATTRIBUTE, "true");
  overTarget = target;
}
