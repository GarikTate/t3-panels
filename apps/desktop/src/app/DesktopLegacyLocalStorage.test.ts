import * as NodePath from "@effect/platform-node/NodePath";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";

it.effect("does not inspect or import official Local Storage into the fork", () => {
  const accesses: string[] = [];
  const record = (path: string) => Effect.sync(() => accesses.push(path));
  return Effect.gen(function* () {
    const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
    yield* legacy.load("/appdata/t3-panels");
    assert.isTrue(Option.isNone(yield* legacy.take));
    yield* legacy.complete;
    assert.deepStrictEqual(accesses, []);
  }).pipe(
    Effect.provide(
      DesktopLegacyLocalStorage.layer.pipe(
        Layer.provide(NodePath.layerPosix),
        Layer.provide(
          FileSystem.layerNoop({
            exists: (path) => record(path).pipe(Effect.as(false)),
            readDirectory: (path) => record(path).pipe(Effect.as([])),
            writeFileString: (path) => record(path).pipe(Effect.asVoid),
          }),
        ),
        Layer.provide(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            isDevelopment: false,
            appDataDirectory: "/appdata",
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
      ),
    ),
  );
});
