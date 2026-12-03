import {
  DESKTOP_APP_ACTIVATION_REQUEST_TIMEOUT_MS,
  DesktopAppActivationFailure,
  type DesktopAppActivationRequest,
  type DesktopAppActivationResponse,
  type EnvironmentId,
  type ExecutionEnvironmentPlatformOs,
  parseNewChatLink,
  type ProjectId,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { FORK_THREAD_LINK_PROTOCOL, parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Schema from "effect/Schema";
import { openNewChat } from "./newChatLink/openNewChat";

export interface DesktopAppActivationProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}

export interface DesktopAppActivationTarget {
  readonly environmentId: EnvironmentId;
  readonly platform: ExecutionEnvironmentPlatformOs;
}

export interface DesktopAppActivationDependencies {
  readonly getTarget: () => DesktopAppActivationTarget | null;
  readonly findProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => DesktopAppActivationProject | null;
  readonly createProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => Promise<ProjectId>;
  readonly waitForProject: (projectRef: ScopedProjectRef) => Promise<void>;
  readonly openThread: (
    projectRef: ScopedProjectRef,
    options?: { readonly prompt?: string; readonly freshDraft?: true },
  ) => Promise<{ readonly threadId: ThreadId } | null>;
  readonly resolveThread: (
    ref: ScopedThreadRef,
    signal: AbortSignal,
  ) => Promise<{ readonly projectId: ProjectId } | null>;
  readonly openSessionInPanels: (ref: ScopedThreadRef) => boolean;
  readonly navigateToThread: (ref: ScopedThreadRef) => Promise<void>;
  readonly isRequestPending: (requestId: string) => Promise<boolean>;
}

class NativeActivationStopped extends Schema.TaggedError<NativeActivationStopped>()(
  "NativeActivationStopped",
  {
    response: DesktopAppActivationFailure,
  },
) {}
const isNativeActivationStopped = Schema.is(NativeActivationStopped);

function failure(
  requestId: string,
  code: DesktopAppActivationFailure["code"],
  message: string,
): DesktopAppActivationFailure {
  return { version: 1, requestId, ok: false, code, message };
}

function desktopPlatformToEnvironmentOs(
  platform: Extract<DesktopAppActivationRequest, { type: "open-workspace" }>["platform"],
): ExecutionEnvironmentPlatformOs {
  return platform === "win32" ? "windows" : platform;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

export async function handleDesktopAppActivationRequest(
  request: DesktopAppActivationRequest,
  dependencies: DesktopAppActivationDependencies,
  signal?: AbortSignal,
): Promise<DesktopAppActivationResponse> {
  const target = dependencies.getTarget();
  if (target === null) {
    return failure(
      request.requestId,
      "environment-unavailable",
      "The desktop app's primary local environment is not connected.",
    );
  }

  if (request.type === "open-thread") {
    const newChat = parseNewChatLink(request.href);
    if (newChat.kind !== "not-new-chat") return openNewChat(request, newChat, dependencies);
    const link = request.href.startsWith(`${FORK_THREAD_LINK_PROTOCOL}://v2/`)
      ? parseThreadLinkHref(request.href)
      : null;
    // Opaque ids may contain colons, slashes and literal percent escapes. Classify paths only;
    // keep the shared parser's exact id for the durable lookup.
    const unsafeSegment = (value: string) => {
      let path = value;
      try {
        path = decodeURIComponent(value);
      } catch {
        // A literal percent is legal in a shared opaque id; it is not URL decoding input.
      }
      return (
        /[?#\\\u0000-\u001f]/.test(value) ||
        /^(?:[a-z]:[\\/]|[\\/]|file:|~[\\/])/i.test(path) ||
        /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(path)
      );
    };
    if (
      link === null ||
      link.environmentId === null ||
      unsafeSegment(link.environmentId) ||
      unsafeSegment(link.threadId)
    ) {
      return failure(
        request.requestId,
        "invalid-request",
        "The T3 Panels session link is invalid.",
      );
    }
    if (link.environmentId !== target.environmentId) {
      return failure(
        request.requestId,
        "environment-unavailable",
        "This session link belongs to another environment.",
      );
    }
    const ref = { environmentId: link.environmentId, threadId: link.threadId };
    const expiresAt =
      request.expiresAtEpochMs ?? Date.now() + DESKTOP_APP_ACTIVATION_REQUEST_TIMEOUT_MS;
    const expired = () =>
      failure(
        request.requestId,
        "request-timeout",
        "The session request expired before it could open.",
      );
    const canceled = () =>
      failure(
        request.requestId,
        "renderer-unavailable",
        "The session request is no longer active.",
      );
    if (signal?.aborted) return canceled();
    if (Date.now() >= expiresAt) return expired();
    const queryController = new AbortController();
    let reject!: (error: NativeActivationStopped) => void;
    const stopped = new Promise<never>((_resolve, fail) => {
      reject = fail;
    });
    const stop = (response: DesktopAppActivationFailure) => {
      reject(new NativeActivationStopped({ response }));
      queryController.abort();
    };
    const timeout = setTimeout(() => stop(expired()), expiresAt - Date.now());
    const onAbort = () => stop(canceled());
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const thread = await Promise.race([
        dependencies.resolveThread(ref, queryController.signal),
        stopped,
      ]);
      if (thread === null) {
        return failure(
          request.requestId,
          "thread-open-failed",
          "This session is no longer available in the local environment.",
        );
      }
      const pending = await Promise.race([
        dependencies.isRequestPending(request.requestId),
        stopped,
      ]);
      if (!pending || signal?.aborted) return canceled();
      if (Date.now() >= expiresAt) return expired();
      if (!dependencies.openSessionInPanels(ref)) await dependencies.navigateToThread(ref);
      return {
        version: 1,
        requestId: request.requestId,
        ok: true,
        projectId: thread.projectId,
        threadId: ref.threadId,
      };
    } catch (error) {
      if (isNativeActivationStopped(error)) return error.response;
      return failure(
        request.requestId,
        "thread-open-failed",
        errorMessage(error, "T3 Panels could not open the session."),
      );
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      queryController.abort();
    }
  }

  const requestPlatform = desktopPlatformToEnvironmentOs(request.platform);
  if (requestPlatform !== target.platform) {
    return failure(
      request.requestId,
      "platform-mismatch",
      `The command path is for ${requestPlatform}, but the desktop app's primary environment uses ${target.platform}. Cross-platform path mapping is not supported.`,
    );
  }

  let projectId = dependencies.findProject(target.environmentId, request.workspaceRoot)?.id ?? null;
  if (projectId === null) {
    try {
      projectId = await dependencies.createProject(target.environmentId, request.workspaceRoot);
      await dependencies.waitForProject({ environmentId: target.environmentId, projectId });
    } catch (error) {
      return failure(
        request.requestId,
        "project-create-failed",
        errorMessage(error, "T3 Code could not add the project."),
      );
    }
  }

  try {
    const opened = await dependencies.openThread({
      environmentId: target.environmentId,
      projectId,
    });
    if (opened === null) {
      return failure(
        request.requestId,
        "thread-open-failed",
        "T3 Code could not open a new thread for the project.",
      );
    }
    return {
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId,
      threadId: opened.threadId,
    };
  } catch (error) {
    return failure(
      request.requestId,
      "thread-open-failed",
      errorMessage(error, "T3 Code could not open a new thread for the project."),
    );
  }
}
