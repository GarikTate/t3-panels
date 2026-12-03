import type { ScopedThreadRef } from "@t3tools/contracts";
import { forkThreadLink } from "@t3tools/shared/threadLinks";
import { LinkIcon } from "lucide-react";
import { useId } from "react";

import { ComposerControl, ComposerControlIcon } from "../components/chat/ComposerControl";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { copyThreadReference } from "../lib/copyThreadReference";

/** Receives only this view's durable identity; drafts must pass null. */
export function SessionCopyLink({
  threadRef,
  size = "sm",
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly size?: "sm" | "xs";
}) {
  const descriptionId = useId();
  const explanation = threadRef
    ? "Copy a session link that opens on this machine only."
    : "Save this conversation by sending its first message before copying a link. Links open on this machine only.";
  return (
    <>
      <span id={descriptionId} className="sr-only">
        {explanation}
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <ComposerControl
              data-session-copy-link
              size={size}
              aria-disabled={threadRef === null}
              aria-describedby={descriptionId}
              // Keep the composer's selection when copying with a pointer.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (threadRef === null) return;
                void copyThreadReference({
                  kind: "thread",
                  value: forkThreadLink(threadRef),
                  description: "Opens on this machine only.",
                  clipboardTarget: "session link",
                  successTitle: "Link copied",
                  failureTitle: "Failed to copy link",
                });
              }}
            />
          }
        >
          <ComposerControlIcon icon={LinkIcon} size={size} />
          <span data-composer-control-label>Copy link</span>
        </TooltipTrigger>
        <TooltipPopup>{explanation}</TooltipPopup>
      </Tooltip>
    </>
  );
}
