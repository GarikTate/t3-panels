import {
  POP_OUT_FILE_SEARCH_PARAM,
  type PopOutPreviewRequest,
  type PopOutThreadTarget,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import { isWebLink } from "../app/DesktopWebLinks.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import { getDesktopUrl } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { getHostEnvironmentId } from "../ipc/methods/localEnvironment.ts";
import {
  getWindowTitleBarOptions,
  isSameOriginRendererNavigation,
} from "../window/DesktopWindow.ts";
import { POP_OUT_PREVIEW_REQUEST_CHANNEL, POP_OUT_WINDOW_ARGUMENT } from "./popOutChannels.ts";
import { popOutKey, type PopOutRegistry } from "./popOutRegistry.ts";

const { logWarning } = makeComponentLogger("desktop-pop-out");

class PopOutPreviewRejectedError extends Schema.TaggedError<PopOutPreviewRejectedError>()(
  "PopOutPreviewRejectedError",
  {},
) {
  override get message(): string {
    return "Only http and https links open in the main window's browser.";
  }
}

class PopOutMainWindowMissingError extends Schema.TaggedError<PopOutMainWindowMissingError>()(
  "PopOutMainWindowMissingError",
  {},
) {
  override get message(): string {
    return "The main window isn't open, so this link can't open in its browser.";
  }
}

class PopOutNotLocalError extends Schema.TaggedError<PopOutNotLocalError>()(
  "PopOutNotLocalError",
  {},
) {
  override get message(): string {
    return "Only chats on this computer's own server can open in a new window.";
  }
}

class PopOutLoadError extends Schema.TaggedError<PopOutLoadError>()("PopOutLoadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The new window couldn't load this chat. Try again.";
  }
}

// The same source the renderer reads through GET_HOST_ENVIRONMENT_ID_CHANNEL.
const readHostEnvironmentId = getHostEnvironmentId.handler(undefined).pipe(
  // Decoding an undefined payload as Void cannot fail.
  Effect.orDie,
  Effect.map((id) => (typeof id === "string" ? id : null)),
);

const popOutUrl = (applicationUrl: string, target: PopOutThreadTarget): string =>
  `${applicationUrl}#/${encodeURIComponent(target.environmentId)}/${encodeURIComponent(target.threadId)}` +
  (target.relativePath === undefined
    ? ""
    : `?${POP_OUT_FILE_SEARCH_PARAM}=${encodeURIComponent(target.relativePath)}`);

const fileName = (path: string): string => path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;

const installPopOutGuards = (input: {
  readonly window: Electron.BrowserWindow;
  readonly applicationUrl: string;
  readonly platform: NodeJS.Platform;
  readonly shell: ElectronShell.ElectronShell["Service"];
  readonly menu: ElectronMenu.ElectronMenu["Service"];
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => unknown;
}): void => {
  const { window, applicationUrl, platform, shell, menu, runFork } = input;
  const contents = window.webContents;
  const openSafeExternal = (url: string) => {
    if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) runFork(shell.openExternal(url));
  };

  contents.setWindowOpenHandler(({ url }) => {
    openSafeExternal(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (isSameOriginRendererNavigation({ applicationUrl, navigationUrl: url })) return;
    event.preventDefault();
    openSafeExternal(url);
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("context-menu", (event, params) => {
    event.preventDefault();
    if (window.isDestroyed()) return;
    const template: Electron.MenuItemConstructorOptions[] = [];
    if (params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
        template.push({
          label: suggestion,
          click: () => {
            if (!contents.isDestroyed()) contents.replaceMisspelling(suggestion);
          },
        });
      }
      if (params.dictionarySuggestions.length === 0) {
        template.push({ label: "No suggestions", enabled: false });
      }
      template.push({ type: "separator" });
    }
    template.push(
      { role: "cut", enabled: params.editFlags.canCut },
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { role: "selectAll", enabled: params.editFlags.canSelectAll },
    );
    runFork(menu.popupTemplate({ window, template }));
  });
  contents.on("before-input-event", (event, input) => {
    if (window.isDestroyed()) return;
    const modifier = platform === "darwin" ? input.meta : input.control;
    const closeShortcut = modifier && !input.alt && !input.shift && input.key.toLowerCase() === "w";
    // Cmd/Ctrl+W reaches the chat, which closes its own tab or terminal.
    contents.setIgnoreMenuShortcuts(closeShortcut);
    // A held Cmd/Ctrl+W closes one tab or terminal, not each one behind it.
    if (closeShortcut && input.type === "keyDown" && input.isAutoRepeat) event.preventDefault();
  });
};

export const makePopOutWindows = (registry: PopOutRegistry<Electron.BrowserWindow>) => {
  // Serializes open and setEnabled, so a double click cannot create two windows for one chat.
  const mutex = Semaphore.makeUnsafe(1);
  const watchedMainWindows = new WeakSet<Electron.BrowserWindow>();

  const open = Effect.fn("desktop.popOut.open")(function* (target: PopOutThreadTarget) {
    if (!registry.enabled()) return "disabled" as const;
    // The renderer hides the entry for other environments; this is the desktop's own check.
    if (target.environmentId !== (yield* readHostEnvironmentId)) {
      return yield* new PopOutNotLocalError();
    }
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const key = popOutKey(target);
    const existing = registry.find(key);
    if (existing !== undefined && !existing.isDestroyed()) {
      // A window still loading is revealed by its own ready-to-show.
      if (existing.isVisible()) yield* electronWindow.reveal(existing);
      return "focused" as const;
    }

    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const shell = yield* ElectronShell.ElectronShell;
    const menu = yield* ElectronMenu.ElectronMenu;
    const shouldUseDarkColors = yield* (yield* ElectronTheme.ElectronTheme).shouldUseDarkColors;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const applicationUrl = getDesktopUrl(environment.isDevelopment);
    const window = yield* electronWindow.create(
      {
        width: 960,
        height: 900,
        minWidth: 480,
        minHeight: 400,
        show: false,
        autoHideMenuBar: true,
        title:
          target.relativePath === undefined
            ? environment.displayName
            : fileName(target.relativePath),
        backgroundColor: shouldUseDarkColors ? "#000000" : "#ffffff",
        // Appearance sync sets the title-bar overlay on every window, pop-outs included.
        ...getWindowTitleBarOptions(shouldUseDarkColors, environment.platform),
        webPreferences: {
          preload: environment.preloadPath,
          additionalArguments: [POP_OUT_WINDOW_ARGUMENT],
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webviewTag: false,
        },
      },
      { auxiliary: true },
    );
    registry.register(key, window);
    // The page titles itself after the chat; a file window keeps the file name.
    if (target.relativePath !== undefined) {
      window.on("page-title-updated", (event) => event.preventDefault());
    }
    installPopOutGuards({
      window,
      applicationUrl,
      platform: environment.platform,
      shell,
      menu,
      runFork,
    });
    window.once("ready-to-show", () => {
      runFork(electronWindow.reveal(window));
    });

    const main = yield* electronWindow.main;
    if (Option.isSome(main) && !watchedMainWindows.has(main.value)) {
      watchedMainWindows.add(main.value);
      main.value.once("closed", registry.closeAll);
    }

    // A window left registered after a failed load would turn every later click into a silent focus.
    yield* Effect.tryPromise({
      try: () => window.loadURL(popOutUrl(applicationUrl, target)),
      catch: (cause) => new PopOutLoadError({ cause }),
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (!window.isDestroyed()) window.destroy();
        }).pipe(
          Effect.andThen(logWarning("pop-out window failed to load", { cause: error.cause })),
        ),
      ),
    );
    return "opened" as const;
  }, mutex.withPermits(1));

  const setEnabled = Effect.fn("desktop.popOut.setEnabled")(function (enabled: boolean) {
    return Effect.sync(() => {
      registry.setEnabled(enabled);
      // Closing them also drops their IPC trust.
      if (!enabled) registry.closeAll();
    }).pipe(mutex.withPermits(1));
  });

  const forwardPreview = Effect.fn("desktop.popOut.forwardPreview")(function* (
    request: PopOutPreviewRequest,
  ) {
    if (!isWebLink(request.url)) return yield* new PopOutPreviewRejectedError();
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const main = yield* electronWindow.main;
    if (Option.isNone(main)) return yield* new PopOutMainWindowMissingError();
    main.value.webContents.send(POP_OUT_PREVIEW_REQUEST_CHANNEL, request);
    yield* electronWindow.reveal(main.value);
  });

  return { open, setEnabled, forwardPreview };
};
