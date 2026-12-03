import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { makePopOutRegistry } from "../popOut/popOutRegistry.ts";
import {
  GET_APP_BRANDING_CHANNEL,
  GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL,
  SET_CONNECTION_CATALOG_CHANNEL,
  TAKE_LEGACY_LOCAL_STORAGE_CHANNEL,
} from "./channels.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

it.effect("answers only the main window's top frame", () =>
  Effect.gen(function* () {
    const mainFrame = {};
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }).pipe(
          Layer.provide(
            Layer.mock(ElectronWindow.ElectronWindow, {
              main: Effect.succeedSome({
                webContents: { id: 1, mainFrame },
              } as unknown as Electron.BrowserWindow),
            }),
          ),
        ),
      ),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );
    yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });

    const senders = {
      app: { sender: { id: 1 }, senderFrame: mainFrame },
      appSubframe: { sender: { id: 1 }, senderFrame: {} },
      previewGuest: { sender: { id: 2 }, senderFrame: {} },
    };
    const results: Record<string, unknown> = {};
    for (const [name, sender] of Object.entries(senders)) {
      const event = { ...sender, returnValue: "unset" as unknown };
      sync.get("token-sync")!(event);
      results[name] = [
        yield* Effect.promise(() =>
          Promise.resolve(invoke.get("token")!(sender, undefined)).catch(() => "rejected"),
        ),
        event.returnValue,
      ];
    }
    assert.deepEqual(results, {
      app: ["secret", "secret"],
      appSubframe: ["rejected", undefined],
      previewGuest: ["rejected", undefined],
    });
  }),
);

it.effect("answers a registered pop-out's top frame on allowlisted channels only", () =>
  Effect.gen(function* () {
    const mainFrame = {};
    const popFrame = {};
    const popOuts = makePopOutRegistry();
    popOuts.register("env\u0000t1", {
      webContents: { id: 3, mainFrame: popFrame },
      isDestroyed: () => false,
      destroy: () => undefined,
      once: () => undefined,
    });
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer(
          {
            removeHandler: (channel) => void invoke.delete(channel),
            handle: (channel, listener) => void invoke.set(channel, listener),
            removeAllListeners: (channel) => void sync.delete(channel),
            on: (channel, listener) => void sync.set(channel, listener),
          },
          popOuts,
        ).pipe(
          Layer.provide(
            Layer.mock(ElectronWindow.ElectronWindow, {
              main: Effect.succeedSome({
                webContents: { id: 1, mainFrame },
              } as unknown as Electron.BrowserWindow),
            }),
          ),
        ),
      ),
    );
    const channels = {
      token: GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL,
      catalog: SET_CONNECTION_CATALOG_CHANNEL,
      branding: GET_APP_BRANDING_CHANNEL,
      legacy: TAKE_LEGACY_LOCAL_STORAGE_CHANNEL,
    };
    for (const channel of [channels.token, channels.catalog]) {
      yield* ipc.handle({ channel, handler: () => Effect.succeed("ok") });
    }
    for (const channel of [channels.branding, channels.legacy]) {
      yield* ipc.handleSync({ channel, handler: () => Effect.succeed("ok") });
    }

    const senders = {
      app: { sender: { id: 1 }, senderFrame: mainFrame },
      popOut: { sender: { id: 3 }, senderFrame: popFrame },
      popOutSubframe: { sender: { id: 3 }, senderFrame: {} },
    };
    const results: Record<string, Record<string, unknown>> = {};
    for (const [name, sender] of Object.entries(senders)) {
      const answers: Record<string, unknown> = {};
      for (const key of ["token", "catalog"] as const) {
        answers[key] = yield* Effect.promise(() =>
          Promise.resolve(invoke.get(channels[key])!(sender, undefined)).catch(() => "rejected"),
        );
      }
      for (const key of ["branding", "legacy"] as const) {
        const event = { ...sender, returnValue: "unset" as unknown };
        sync.get(channels[key])!(event);
        answers[key] = event.returnValue;
      }
      results[name] = answers;
    }
    assert.deepEqual(results, {
      app: { token: "ok", catalog: "ok", branding: "ok", legacy: "ok" },
      popOut: { token: "ok", catalog: "rejected", branding: "ok", legacy: undefined },
      popOutSubframe: {
        token: "rejected",
        catalog: "rejected",
        branding: undefined,
        legacy: undefined,
      },
    });
  }).pipe(Effect.scoped),
);
