import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import { getDesktopUrl } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { POP_OUT_PREVIEW_REQUEST_CHANNEL, POP_OUT_WINDOW_ARGUMENT } from "./popOutChannels.ts";
import { makePopOutRegistry } from "./popOutRegistry.ts";
import { makePopOutWindows } from "./popOutWindows.ts";

type Listener = (...args: readonly unknown[]) => unknown;

const target = {
  environmentId: EnvironmentId.make("env:1"),
  threadId: ThreadId.make("thread/1"),
};

const makeFakeWindow = (id: number, loadFails = false) => {
  const windowListeners = new Map<string, Listener[]>();
  const persistentListeners = new Map<string, Listener>();
  const webContentsListeners = new Map<string, Listener>();
  let destroyed = false;
  let visible = false;
  let windowOpenHandler: Listener | undefined;
  const fire = (eventName: string) => {
    for (const listener of windowListeners.get(eventName)?.splice(0) ?? []) listener();
  };
  const webContents = {
    id,
    mainFrame: {},
    isDestroyed: () => destroyed,
    on: (eventName: string, listener: Listener) =>
      void webContentsListeners.set(eventName, listener),
    setWindowOpenHandler: (handler: Listener) => {
      windowOpenHandler = handler;
    },
    setIgnoreMenuShortcuts: vi.fn<(ignore: boolean) => void>(),
    send: vi.fn<(channel: string, ...args: readonly unknown[]) => void>(),
    focus: () => undefined,
    replaceMisspelling: () => undefined,
  };
  const destroy = vi.fn(() => {
    destroyed = true;
    fire("closed");
  });
  const loadURL = vi.fn<(url: string) => Promise<void>>(() =>
    loadFails ? Promise.reject(new Error("ERR_CONNECTION_REFUSED (-102)")) : Promise.resolve(),
  );
  const window = {
    webContents,
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    destroy,
    loadURL,
    once: (eventName: string, listener: Listener) => {
      windowListeners.set(eventName, [...(windowListeners.get(eventName) ?? []), listener]);
    },
    on: (eventName: string, listener: Listener) =>
      void persistentListeners.set(eventName, listener),
  };
  return {
    window: window as unknown as Electron.BrowserWindow,
    destroy,
    loadURL,
    send: webContents.send,
    setIgnoreMenuShortcuts: webContents.setIgnoreMenuShortcuts,
    fire,
    listenerCount: (eventName: string) => windowListeners.get(eventName)?.length ?? 0,
    contentsListener: (eventName: string) => webContentsListeners.get(eventName),
    windowListener: (eventName: string) => persistentListeners.get(eventName),
    windowOpenHandler: () => windowOpenHandler,
    show: () => {
      visible = true;
    },
  };
};

const layerDesktopEnvironment = DesktopEnvironment.layer({
  dirname: "C:/repo/apps/desktop/dist-electron",
  homeDirectory: "C:/Users/alice",
  platform: "win32",
  processArch: "x64",
  appVersion: "1.2.3",
  appPath: "C:/repo",
  isPackaged: false,
  resourcesPath: "C:/repo/resources",
  runningUnderArm64Translation: false,
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      DesktopConfig.layerTest({ VITE_DEV_SERVER_URL: "http://127.0.0.1:5733" }),
    ),
  ),
);

const failureTag = (exit: Exit.Exit<unknown, { readonly _tag: string }>) =>
  Exit.findErrorOption(exit).pipe(Option.map((error) => error._tag));

const setup = (input: { readonly hostEnvironmentId?: string | null } = {}) => {
  const main = makeFakeWindow(1);
  let mainOpen = true;
  let failNextLoad = false;
  const hostEnvironmentIdReads: string[] = [];
  const windows: Array<ReturnType<typeof makeFakeWindow>> = [];
  const created: Array<{
    readonly options: Electron.BrowserWindowConstructorOptions;
    readonly behavior: { readonly auxiliary?: boolean } | undefined;
  }> = [];
  const revealed: Electron.BrowserWindow[] = [];
  const openedExternal: unknown[] = [];
  const layer = Layer.mergeAll(
    layerDesktopEnvironment,
    Layer.mock(ElectronWindow.ElectronWindow)({
      // Creation yields once, so two opens racing on the same chat really interleave.
      create: (options, behavior) =>
        Effect.yieldNow.pipe(
          Effect.andThen(
            Effect.sync(() => {
              created.push({ options, behavior });
              const fake = makeFakeWindow(100 + windows.length, failNextLoad);
              failNextLoad = false;
              windows.push(fake);
              return fake.window;
            }),
          ),
        ),
      main: Effect.sync(() => (mainOpen ? Option.some(main.window) : Option.none())),
      reveal: (window) => Effect.sync(() => void revealed.push(window)),
    }),
    Layer.mock(ElectronTheme.ElectronTheme)({ shouldUseDarkColors: Effect.succeed(true) }),
    Layer.mock(ElectronShell.ElectronShell)({
      openExternal: (url) => Effect.sync(() => openedExternal.push(url) > 0),
    }),
    Layer.mock(ElectronMenu.ElectronMenu)({ popupTemplate: () => Effect.void }),
    FileSystem.layerNoop({
      readFileString: (path) =>
        Effect.sync(() => {
          hostEnvironmentIdReads.push(path);
          return `${input.hostEnvironmentId === undefined ? "env:1" : (input.hostEnvironmentId ?? "")}
`;
        }),
    }),
  );
  return {
    main,
    windows,
    created,
    revealed,
    openedExternal,
    hostEnvironmentIdReads,
    layer,
    closeMain: () => {
      mainOpen = false;
    },
    failNextLoad: () => {
      failNextLoad = true;
    },
    popOuts: makePopOutWindows(makePopOutRegistry()),
  };
};

it.effect("opens one auxiliary chat window per thread and focuses it on the next open", () => {
  const { created, revealed, windows, popOuts, layer } = setup();
  return Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    assert.equal(yield* popOuts.open(target), "opened");
    assert.equal(yield* popOuts.open(target), "focused"); // before ready-to-show: no second window
    assert.equal(created.length, 1);
    assert.deepEqual(created[0]!.behavior, { auxiliary: true });
    assert.include(
      created[0]!.options.webPreferences!.additionalArguments!,
      POP_OUT_WINDOW_ARGUMENT,
    );
    assert.equal(created[0]!.options.webPreferences!.preload, environment.preloadPath);
    assert.isTrue(created[0]!.options.webPreferences!.sandbox);
    assert.isFalse(created[0]!.options.webPreferences!.webviewTag);
    assert.equal(created[0]!.options.backgroundColor, "#000000");
    const popOut = windows[0]!;
    assert.deepEqual(popOut.loadURL.mock.calls[0], [`${getDesktopUrl(true)}#/env%3A1/thread%2F1`]);
    assert.deepEqual(revealed, []); // not shown before it has painted

    popOut.fire("ready-to-show");
    assert.deepEqual(revealed, [popOut.window]);
    popOut.show();
    assert.equal(yield* popOuts.open(target), "focused");
    assert.deepEqual(revealed, [popOut.window, popOut.window]);
    assert.equal(created.length, 1);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "opens a workspace file in its own window named after the file, apart from its chat",
  () => {
    const { created, windows, popOuts, layer } = setup();
    return Effect.gen(function* () {
      const file = { ...target, relativePath: "docs/Read me.md" };
      assert.equal(yield* popOuts.open(file), "opened");
      assert.equal(yield* popOuts.open(target), "opened"); // the chat keeps its own window
      assert.equal(yield* popOuts.open(file), "focused");
      assert.equal(yield* popOuts.open({ ...file, relativePath: "docs/other.md" }), "opened");
      assert.equal(created.length, 3);
      assert.equal(created[0]!.options.title, "Read me.md");
      assert.deepEqual(windows[0]!.loadURL.mock.calls[0], [
        `${getDesktopUrl(true)}#/env%3A1/thread%2F1?file=docs%2FRead%20me.md`,
      ]);
      // The page would retitle the window after its chat; a file window keeps the file name.
      const titleUpdate = { preventDefault: vi.fn() };
      windows[0]!.windowListener("page-title-updated")!(titleUpdate);
      assert.equal(titleUpdate.preventDefault.mock.calls.length, 1);
      assert.isUndefined(windows[1]!.windowListener("page-title-updated"));
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a double click on Open in new window gives one window and focuses it", () => {
  const { created, popOuts, layer } = setup();
  return Effect.gen(function* () {
    const results = yield* Effect.all([popOuts.open(target), popOuts.open(target)], {
      concurrency: "unbounded",
    });
    assert.deepEqual([...results].sort(), ["focused", "opened"]);
    assert.equal(created.length, 1);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "turning off closes open pop-outs and refuses new ones; the main window closes them too",
  () => {
    const { main, created, windows, popOuts, layer } = setup();
    return Effect.gen(function* () {
      assert.equal(yield* popOuts.open(target), "opened");
      yield* popOuts.setEnabled(false);
      assert.equal(windows[0]!.destroy.mock.calls.length, 1);
      assert.equal(yield* popOuts.open(target), "disabled");
      assert.equal(created.length, 1);

      yield* popOuts.setEnabled(true);
      assert.equal(yield* popOuts.open(target), "opened");
      assert.equal(
        yield* popOuts.open({ ...target, threadId: ThreadId.make("thread/2") }),
        "opened",
      );
      assert.equal(main.listenerCount("closed"), 1); // one hook per main window
      main.fire("closed");
      assert.deepEqual(
        windows.map((window) => window.destroy.mock.calls.length),
        [1, 1, 1],
      );
      assert.equal(yield* popOuts.open(target), "opened");
      assert.equal(created.length, 4);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("keeps Ctrl+W for the chat and blocks its auto-repeat, like the main window", () => {
  const { windows, popOuts, layer } = setup();
  return Effect.gen(function* () {
    yield* popOuts.open(target);
    const popOut = windows[0]!;
    const beforeInput = popOut.contentsListener("before-input-event")!;
    const press = (input: { readonly isAutoRepeat: boolean; readonly key?: string }) => {
      const event = { preventDefault: vi.fn() };
      beforeInput(event, {
        type: "keyDown",
        control: true,
        meta: false,
        alt: false,
        shift: false,
        key: input.key ?? "w",
        isAutoRepeat: input.isAutoRepeat,
      });
      return event.preventDefault.mock.calls.length;
    };

    assert.equal(press({ isAutoRepeat: false }), 0);
    assert.deepEqual(popOut.setIgnoreMenuShortcuts.mock.lastCall, [true]);
    assert.equal(press({ isAutoRepeat: true }), 1);
    assert.equal(press({ isAutoRepeat: true, key: "r" }), 0);
    assert.deepEqual(popOut.setIgnoreMenuShortcuts.mock.lastCall, [false]);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps the pop-out on the app and sends other links to the browser", () => {
  const { windows, openedExternal, popOuts, layer } = setup();
  return Effect.gen(function* () {
    yield* popOuts.open(target);
    const popOut = windows[0]!;
    const navigate = (url: string) => {
      const event = { preventDefault: vi.fn() };
      popOut.contentsListener("will-navigate")!(event, url);
      return event.preventDefault.mock.calls.length;
    };

    assert.equal(navigate(`${getDesktopUrl(true)}#/env%3A1/thread%2F1`), 0);
    assert.equal(navigate("https://example.com/"), 1);
    assert.equal(navigate("file:///etc/passwd"), 1);
    assert.deepEqual(popOut.windowOpenHandler()!({ url: "https://t3.codes/" }), {
      action: "deny",
    });
    assert.deepEqual(popOut.windowOpenHandler()!({ url: "javascript:alert(1)" }), {
      action: "deny",
    });
    const attach = { preventDefault: vi.fn() };
    popOut.contentsListener("will-attach-webview")!(attach, {}, {});
    assert.equal(attach.preventDefault.mock.calls.length, 1);
    assert.deepEqual(openedExternal, ["https://example.com/", "https://t3.codes/"]);
  }).pipe(Effect.provide(layer));
});

it.effect("sends a pop-out's preview link to the main window and brings it forward", () => {
  const { main, revealed, popOuts, layer, closeMain } = setup();
  return Effect.gen(function* () {
    const request = { ...target, url: "http://localhost:5173/" };
    yield* popOuts.forwardPreview(request);
    assert.deepEqual(main.send.mock.calls, [[POP_OUT_PREVIEW_REQUEST_CHANNEL, request]]);
    assert.deepEqual(revealed, [main.window]);

    const rejected = yield* Effect.exit(
      popOuts.forwardPreview({ ...target, url: "file:///etc/passwd" }),
    );
    assert.deepEqual(failureTag(rejected), Option.some("PopOutPreviewRejectedError"));

    closeMain();
    const noMain = yield* Effect.exit(popOuts.forwardPreview(request));
    assert.deepEqual(failureTag(noMain), Option.some("PopOutMainWindowMissingError"));
    assert.equal(main.send.mock.calls.length, 1);
    assert.equal(revealed.length, 1);
  }).pipe(Effect.provide(layer));
});

it.effect("refuses chats that are not on this computer's own server", () => {
  const { created, hostEnvironmentIdReads, popOuts, layer } = setup();
  return Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const remote = yield* Effect.exit(
      popOuts.open({ ...target, environmentId: EnvironmentId.make("env:ssh") }),
    );
    assert.deepEqual(failureTag(remote), Option.some("PopOutNotLocalError"));
    assert.deepEqual(hostEnvironmentIdReads, [
      environment.path.join(environment.stateDir, "environment-id"),
    ]);
    assert.equal(created.length, 0);
    assert.equal(yield* popOuts.open(target), "opened");
  }).pipe(Effect.provide(layer));
});

it.effect("refuses every chat when this computer's server id is unknown", () => {
  const { created, popOuts, layer } = setup({ hostEnvironmentId: null });
  return Effect.gen(function* () {
    assert.deepEqual(
      failureTag(yield* Effect.exit(popOuts.open(target))),
      Option.some("PopOutNotLocalError"),
    );
    assert.equal(created.length, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("a window that fails to load is closed and reported, and the next click retries", () => {
  const { created, windows, popOuts, layer, failNextLoad } = setup();
  return Effect.gen(function* () {
    failNextLoad();
    const failed = yield* Effect.exit(popOuts.open(target));
    assert.deepEqual(failureTag(failed), Option.some("PopOutLoadError"));
    assert.equal(windows[0]!.destroy.mock.calls.length, 1);

    assert.equal(yield* popOuts.open(target), "opened");
    assert.equal(created.length, 2);
    assert.equal(windows[1]!.destroy.mock.calls.length, 0);
  }).pipe(Effect.provide(layer));
});
