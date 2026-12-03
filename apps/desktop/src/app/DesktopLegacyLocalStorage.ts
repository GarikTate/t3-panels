import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

/** The fork never imports Local Storage from an official T3 Code profile. */
export class DesktopLegacyLocalStorage extends Context.Service<
  DesktopLegacyLocalStorage,
  {
    readonly load: (userDataPath: string) => Effect.Effect<void>;
    readonly take: Effect.Effect<Option.Option<Readonly<Record<string, string>>>>;
    readonly complete: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopLegacyLocalStorage") {}

export const layer = Layer.succeed(DesktopLegacyLocalStorage, {
  load: Effect.fn("DesktopLegacyLocalStorage.load")((_userDataPath: string) => Effect.void),
  take: Effect.succeedNone,
  complete: Effect.void,
});
