import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { visibilityParentKey } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";

import { useAnyEnvironmentHiding, useQuietThreadShell } from "../state/entities";
import { useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, useEnvironmentThread } from "../state/threads";
import { isThreadRouteSnapshotAuthoritative, resolveThreadRouteRenderState } from "../threadRoutes";

/**
 * Whether the pop-out's chat is gone: deleted, archived, or a thread `ThreadRouteView` would
 * redirect home. Mirrors each of its server-thread `<Navigate to="/">` branches, so the pop-out's
 * pin and that redirect never fight. Reads the chat's own state, not where the router went.
 */
export function usePopOutTargetGone(ref: ScopedThreadRef): boolean {
  const shell = useQuietThreadShell(ref);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(ref.environmentId),
  );
  const detail = useEnvironmentThread(ref.environmentId, ref.threadId);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAnyEnvironmentHiding();
  const thread = Option.getOrNull(Option.map(detail.data, (projection) => projection.thread));
  const parentKey =
    shell === null && thread !== null ? visibilityParentKey(ref.environmentId, thread) : null;
  const parentShell = useQuietThreadShell(parentKey === null ? null : parseThreadKey(parentKey));

  const missing =
    resolveThreadRouteRenderState({
      bootstrapComplete,
      serverThreadExists: shell !== null,
      serverThreadDeleted: shell?.deletedAt != null,
      unlistedThreadDetail: detail,
      draftThreadExists: false,
    }) === "missing";
  const archived = shell?.archivedAt != null || thread?.archivedAt != null;
  const hiddenByTagFilter = hiddenKeys.has(threadKey(ref));
  const offShellBlocked =
    hidingAnywhere &&
    shell === null &&
    !(parentKey !== null && parentShell !== null && !hiddenKeys.has(parentKey)) &&
    bootstrapComplete &&
    thread !== null;
  return missing || archived || hiddenByTagFilter || offShellBlocked;
}
