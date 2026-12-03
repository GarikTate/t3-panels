import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { lazy, Suspense } from "react";

import { useProject, useQuietThreadShell } from "../state/entities";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../state/server";

const FilePreviewPanel = lazy(() => import("../components/files/FilePreviewPanel"));
const noop = () => {};

/** Upstream's file viewer for one file of a chat's workspace, as the side viewer shows it. */
export function MarkdownFileView(props: {
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
  readonly line: number | null;
  readonly requestId: number;
  readonly active: boolean;
  readonly onOpenFile: (path: string) => void;
}) {
  const shell = useQuietThreadShell(props.threadRef);
  const project = useProject(
    shell ? scopeProjectRef(props.threadRef.environmentId, shell.projectId) : null,
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const availableEditors =
    useAtomValue(serverEnvironment.configValueAtom(props.threadRef.environmentId))
      ?.availableEditors ?? [];
  const cwd = shell?.worktreePath ?? project?.workspaceRoot;
  if (!project || !cwd)
    return (
      <p className="p-6 text-sm text-muted-foreground">
        This file&apos;s chat is not loaded or no longer exists, so the file can&apos;t be shown.
      </p>
    );
  return (
    <Suspense fallback={null}>
      <FilePreviewPanel
        key={cwd}
        environmentId={props.threadRef.environmentId}
        cwd={cwd}
        projectName={project.title}
        projectId={project.id}
        relativePath={props.relativePath}
        threadRef={props.threadRef}
        composerDraftTarget={props.threadRef}
        keybindings={keybindings}
        availableEditors={availableEditors}
        openInShortcutEnabled={props.active}
        revealLine={props.line}
        revealRequestId={props.requestId}
        onOpenFile={props.onOpenFile}
        onNavigateFolder={(path) => props.onOpenFile(path === "" ? "." : path)}
        folderTrail={undefined}
        onPendingChange={noop}
        selectedFilePending={false}
        workspaceMutationId={null}
        renderMarkdownByDefault
      />
    </Suspense>
  );
}
