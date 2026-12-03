import type * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import { makeRotatingLogFileWriter } from "../app/DesktopObservability.ts";

// Matches CRASH_LOG_TAG in apps/web/src/crashLog/crashRecord.ts.
const CRASH_TAG = "[t3-panels:crash] ";
export const RENDERER_CRASH_LOG_FILE = "renderer-crashes.ndjson";

function crashLine(message: string): string | null {
  if (!message.startsWith(CRASH_TAG)) return null;
  try {
    const record: unknown = JSON.parse(message.slice(CRASH_TAG.length));
    return typeof record === "object" && record !== null ? JSON.stringify(record) : null;
  } catch {
    return null;
  }
}

/** Appends the web app's tagged crash records from a renderer's console to the logs directory. */
export const makeRendererCrashLog = Effect.fn("RendererCrashLog.make")(function* (logDir: string) {
  const path = yield* Path.Path;
  const writer = yield* makeRotatingLogFileWriter({
    filePath: path.join(logDir, RENDERER_CRASH_LOG_FILE),
    maxBytes: 1024 * 1024,
    maxFiles: 2,
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("Renderer crash log could not be opened.").pipe(
        Effect.as({ writeText: (_chunk: string) => Effect.void }),
      ),
    ),
  );
  const lines = yield* Queue.sliding<string>(64);
  yield* Effect.forever(
    Queue.take(lines).pipe(Effect.flatMap((line) => writer.writeText(`${line}\n`))),
  ).pipe(Effect.forkScoped);

  const attach = (webContents: Electron.WebContents): (() => void) => {
    const onMessage = (details: { readonly message: string }) => {
      const line = crashLine(details.message);
      if (line !== null) Queue.offerUnsafe(lines, line);
    };
    webContents.on("console-message", onMessage);
    return () => webContents.removeListener("console-message", onMessage);
  };
  return { attach };
});
