import { T } from "gt-react";
import { type ReactNode } from "react";

import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "./ui/sheet";

export function RightPanelSheet(props: {
  animationDurationMs: number;
  children: ReactNode;
  open: boolean;
  container?: HTMLElement | null | undefined;
  onClose: () => void;
}) {
  return (
    <Sheet
      modal={props.container ? false : undefined}
      open={props.open}
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        // Base UI's dismiss handler fires on held Esc repeats after a nested popup closes.
        if (eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
          return eventDetails.cancel();
        }
        if (
          props.container &&
          (eventDetails.reason === "escape-key" ||
            eventDetails.reason === "outside-press" ||
            eventDetails.reason === "focus-out")
        ) {
          const target =
            eventDetails.event instanceof FocusEvent
              ? eventDetails.event.relatedTarget
              : eventDetails.event.target;
          if (
            !(target instanceof Node) ||
            !props.container.contains(target) ||
            eventDetails.event.defaultPrevented
          ) {
            eventDetails.cancel();
            eventDetails.allowPropagation();
            return;
          }
        }
        props.onClose();
      }}
    >
      <SheetPopup
        container={props.container ?? undefined}
        transitionDurationMs={props.animationDurationMs}
        side="right"
        showCloseButton={false}
        keepMounted
        className={
          props.container
            ? "h-full w-full min-w-0 max-w-md"
            : "w-[min(42vw,28rem)] min-w-80 max-w-[28rem] max-[760px]:w-[min(88vw,24rem)] max-[760px]:min-w-0 wco:mt-(--workspace-topbar-height) wco:h-[calc(100%-var(--workspace-topbar-height))] wco:max-h-[calc(100%-var(--workspace-topbar-height))]"
        }
      >
        <SheetHeader className="sr-only">
          <SheetTitle>
            <T>Workspace panel</T>
          </SheetTitle>
        </SheetHeader>
        {props.children}
      </SheetPopup>
    </Sheet>
  );
}
