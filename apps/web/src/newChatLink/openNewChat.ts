import type {
  DesktopAppActivationFailure,
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
  NewChatLinkParse,
} from "@t3tools/contracts";

import { useComposerDraftStore } from "../composerDraftStore";
import type { DesktopAppActivationDependencies } from "../desktopAppActivation";
import {
  closeSessionInPanels,
  sessionPanelsOn,
  startNewSessionInPanels,
} from "../sessionPanels/openSession";
import { sessionPanelStore } from "../sessionPanels/store";
import { readThreadShell } from "../state/entities";

/** Opens an unsent draft holding the link's prompt: in a new panel when panels are on. */
export async function openNewChat(
  request: DesktopAppActivationRequest,
  link: Exclude<NewChatLinkParse, { kind: "not-new-chat" }>,
  deps: DesktopAppActivationDependencies,
): Promise<DesktopAppActivationResponse> {
  const failure = (
    code: DesktopAppActivationFailure["code"],
    message: string,
  ): DesktopAppActivationFailure => ({
    version: 1,
    requestId: request.requestId,
    ok: false,
    code,
    message,
  });
  if (link.kind === "invalid") return failure("invalid-request", "The new-chat link is invalid.");
  if (link.environmentId !== deps.getTarget()?.environmentId) {
    return failure("environment-unavailable", "This new-chat link belongs to another environment.");
  }
  const project = deps.findProject(link.environmentId, link.projectRoot);
  if (project === null) return failure("invalid-request", "No project here has that folder.");
  const panels = sessionPanelsOn();

  const projectRef = { environmentId: link.environmentId, projectId: project.id };
  const start = () => deps.openThread(projectRef, { prompt: link.prompt, freshDraft: true });
  // The fresh draft's remap deletes the project's previous empty draft, even one a panel shows.
  const draftTabs = panels
    ? sessionPanelStore
        .getState()
        .layout.groups.flatMap((group) => group.tabs.map((tab) => tab.threadRef))
        .filter((ref) => useComposerDraftStore.getState().getDraftIdByRef(ref) !== null)
    : [];
  try {
    let opened = null as Awaited<ReturnType<typeof start>>;
    const run = async () => {
      opened = await start();
    };
    if (panels) await startNewSessionInPanels({ mode: "panel" }, run);
    else await run();
    if (opened === null) {
      return failure("thread-open-failed", "T3 Code could not open a new chat for the project.");
    }
    for (const ref of draftTabs) {
      const gone =
        useComposerDraftStore.getState().getDraftIdByRef(ref) === null &&
        readThreadShell(ref) === null;
      if (gone) closeSessionInPanels(ref);
    }
    return {
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId: project.id,
      threadId: opened.threadId,
    };
  } catch (error) {
    const message = error instanceof Error && error.message.trim() !== "" ? error.message : null;
    return failure(
      "thread-open-failed",
      message ?? "T3 Code could not open a new chat for the project.",
    );
  }
}
