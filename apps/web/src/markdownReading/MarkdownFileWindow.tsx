import type { ScopedThreadRef } from "@t3tools/contracts";
import { useState } from "react";

import { SidebarInset } from "../components/ui/sidebar";
import { MarkdownFileView } from "./MarkdownFileView";

/** A file pop-out window (.33): one file of the chat's workspace, rendered as the side viewer shows it. */
export function MarkdownFileWindow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
}) {
  // A file linked from this one opens here: the window has no side viewer to send it to.
  const [path, setPath] = useState(props.relativePath);
  const name = path.split(/[/\\]/).findLast(Boolean) ?? path;
  return (
    <SidebarInset className="h-dvh">
      {/* The window has no native title bar, so this strip is what drags it. */}
      <header className="drag-region flex h-(--workspace-topbar-height) shrink-0 items-center gap-3 border-b px-3 wco:pr-(--workspace-native-controls-inset)">
        <h1 className="min-w-0 shrink-0 truncate text-sm font-medium">{name}</h1>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{path}</span>
      </header>
      <div data-testid="markdown-file-window" className="flex min-h-0 flex-1 flex-col">
        <MarkdownFileView
          key={path}
          threadRef={props.threadRef}
          relativePath={path}
          line={null}
          requestId={0}
          active
          onOpenFile={setPath}
        />
      </div>
    </SidebarInset>
  );
}
