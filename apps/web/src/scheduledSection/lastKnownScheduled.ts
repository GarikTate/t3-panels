import { type EnvironmentId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";

/**
 * What a cold start needs before its first ownership answer: the switch and the runs the chat
 * list hid. Bounded by the shell, which holds each task's newest five runs.
 */
const LastKnownScheduled = Schema.NullOr(
  Schema.Struct({
    featureOn: Schema.Boolean,
    runs: Schema.Array(Schema.Tuple([ThreadId, ScheduledTaskId])),
  }),
);
export type LastKnownScheduled = NonNullable<typeof LastKnownScheduled.Type>;

export const lastKnownScheduledKey = (environmentId: EnvironmentId) =>
  `archy-t3:scheduled-last-known:${environmentId}`;

/** Storage failures are logged and read as nothing saved, which is stock behaviour. */
export const readLastKnownScheduled = (environmentId: EnvironmentId): LastKnownScheduled | null =>
  readLocalStorageValue(lastKnownScheduledKey(environmentId), null, LastKnownScheduled);

export const saveLastKnownScheduled = (environmentId: EnvironmentId, value: LastKnownScheduled) =>
  writeLocalStorageValue(lastKnownScheduledKey(environmentId), value, null, LastKnownScheduled);
