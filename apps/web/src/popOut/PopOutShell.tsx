import type { ScopedThreadRef } from "@t3tools/contracts";
import { Navigate, Outlet, useLocation, useRouter } from "@tanstack/react-router";
import { Component, useRef, useState, type ErrorInfo, type ReactNode } from "react";

import { AppSidebarLayout } from "../components/AppSidebarLayout";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import { GuestShareDialogHost } from "../components/chat/GuestShareControls";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { CustomSnoozeDialogHost } from "../components/CustomSnoozeDialog";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { ComposerHandleContext } from "../composerHandleContext";
import { MarkdownFileWindow } from "../markdownReading/MarkdownFileWindow";
import {
  buildThreadRouteParams,
  isThreadRoutePathname,
  resolveThreadRouteRef,
} from "../threadRoutes";
import { readPopOutFilePath } from "./popOutBridge";
import { usePopOutTargetGone } from "./popOutTarget";

function PopOutGoneNotice({ message = "This chat is no longer available." }: { message?: string }) {
  return (
    <SidebarInset className="h-dvh">
      {/* The window has no native title bar, so this strip is what drags it. */}
      <div aria-hidden className="drag-region h-(--workspace-topbar-height) shrink-0" />
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
        <p className="text-sm text-muted-foreground">{message}</p>
        <Button onClick={() => window.close()}>Close window</Button>
      </div>
    </SidebarInset>
  );
}

/** A pop-out has no sidebar to fall back on, so a render failure shows a notice, never a blank window. */
class PopOutErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("[pop-out] the chat failed to render", error, info.componentStack);
  }

  override render() {
    return this.state.failed ? (
      <PopOutGoneNotice message="This chat couldn't be shown in this window." />
    ) : (
      this.props.children
    );
  }
}

/** Keeps the window on its chat; a separate component so its reads never re-render the route. */
function PopOutPin({
  bootRef,
  goneMessage,
  children,
}: {
  bootRef: ScopedThreadRef;
  goneMessage?: string;
  children: ReactNode;
}) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const gone = usePopOutTargetGone(bootRef);
  if (gone) return <PopOutGoneNotice {...(goneMessage ? { message: goneMessage } : {})} />;
  if (!isThreadRoutePathname(pathname, bootRef)) {
    return (
      <Navigate to="/$environmentId/$threadId" params={buildThreadRouteParams(bootRef)} replace />
    );
  }
  return children;
}

/** The whole app in a pop-out window: one chat or one of its files, no sidebar, palette or panels. */
export function PopOutShell() {
  const router = useRouter();
  // The pop-out always opens at `/$environmentId/$threadId`.
  const [bootRef] = useState(() =>
    resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {}),
  );
  const [filePath] = useState(() => readPopOutFilePath(router.state.location.searchStr));
  // Stands in for the command palette's provider, which a pop-out does not mount.
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);
  return (
    <ComposerHandleContext value={composerHandleRef}>
      <AppSidebarLayout showSidebar={false}>
        {bootRef ? (
          <PopOutErrorBoundary>
            {filePath === null ? (
              <PopOutPin bootRef={bootRef}>
                <Outlet />
              </PopOutPin>
            ) : (
              <PopOutPin bootRef={bootRef} goneMessage="This file's chat is no longer available.">
                <MarkdownFileWindow threadRef={bootRef} relativePath={filePath} />
              </PopOutPin>
            )}
          </PopOutErrorBoundary>
        ) : (
          <PopOutGoneNotice />
        )}
      </AppSidebarLayout>
      <ConfirmDialogHost />
      <CustomSnoozeDialogHost />
      <GuestShareDialogHost />
    </ComposerHandleContext>
  );
}
