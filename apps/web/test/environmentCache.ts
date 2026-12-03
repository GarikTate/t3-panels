import { Persistence } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as ConnectionStorage from "~/connection/storage";
import { ENVIRONMENT_ID } from "./fakeEnvironment";

// Kept out of fakeEnvironment.ts: the driver mock factory imports that file, and storage's imports
// reach the mocked driver, so loading it there deadlocks the mock.
/** Forgets the shell and threads the app cached for ENVIRONMENT_ID, so the next mount boots from the live snapshot alone. */
export async function clearFakeEnvironmentCache(): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* Persistence.EnvironmentCacheStore).clear(ENVIRONMENT_ID);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
}
