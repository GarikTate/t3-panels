import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type * as Electron from "electron";
import * as NodeEvents from "node:events";

import { makeRendererCrashLog, RENDERER_CRASH_LOG_FILE } from "./RendererCrashLog.ts";

const consoleMessage = (message: string, level = "error") => ({ message, level });

describe("RendererCrashLog", () => {
  it.effect("writes only tagged JSON console messages, one line each, until detached", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-crash-log-" });
      let written = yield* Deferred.make<void>();
      const layerFile = Layer.succeed(FileSystem.FileSystem, {
        ...fileSystem,
        writeFile: (filePath, bytes, options) =>
          fileSystem
            .writeFile(filePath, bytes, options)
            .pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
      });
      const contents = Object.assign(new NodeEvents.EventEmitter(), { id: 1 });
      const filePath = path.join(directory, RENDERER_CRASH_LOG_FILE);

      yield* Effect.gen(function* () {
        const crashLog = yield* makeRendererCrashLog(directory);
        const detach = crashLog.attach(contents as unknown as Electron.WebContents);

        contents.emit("console-message", consoleMessage("ordinary error"));
        contents.emit("console-message", consoleMessage("[t3-panels:crash] not json"));
        contents.emit("console-message", consoleMessage('[t3-panels:crash] "a string"'));
        contents.emit(
          "console-message",
          consoleMessage('[t3-panels:crash] {"error":{"message":"first"}}'),
        );
        yield* Deferred.await(written);
        assert.equal(yield* fileSystem.readFileString(filePath), '{"error":{"message":"first"}}\n');

        detach();
        assert.equal(contents.listenerCount("console-message"), 0);
        written = yield* Deferred.make<void>();
        contents.emit("console-message", consoleMessage('[t3-panels:crash] {"late":true}'));
        crashLog.attach(contents as unknown as Electron.WebContents);
        contents.emit(
          "console-message",
          consoleMessage('[t3-panels:crash] {"error":{"message":"second"}}', "info"),
        );
        yield* Deferred.await(written);
        assert.equal(
          yield* fileSystem.readFileString(filePath),
          '{"error":{"message":"first"}}\n{"error":{"message":"second"}}\n',
        );
      }).pipe(Effect.provide(layerFile), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
