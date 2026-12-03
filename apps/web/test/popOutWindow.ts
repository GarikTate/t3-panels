// Makes this test page a desktop pop-out window. Import it first, before any app module: app
// modules read the bridge and capture `localStorage` when they load (useTheme syncs the native
// theme on first import).
import type {
  ClientSettings,
  ContextMenuItem,
  DesktopBridge,
  PopOutPreviewRequest,
  T3PopOutBridge,
} from "@t3tools/contracts";

import { installPopOutStorage, resetOverlayStorage } from "../src/popOut/popOutStorage";

// Keep in step with POP_OUT_ALLOWED_CHANNELS (apps/desktop/src/popOut/popOutRegistry.ts): the
// bridge methods behind those channels, plus the ones that never reach the desktop's IPC guard.
const POP_OUT_BRIDGE_METHODS: Readonly<
  Record<string, (...args: ReadonlyArray<unknown>) => unknown>
> = {
  getAppBranding: () => null,
  getRelayTelemetryEnabled: () => false,
  getSystemLocale: () => null,
  getPreferredSystemLanguages: () => [],
  getWindowFullscreenState: () => false,
  getLocalEnvironmentBootstraps: () => [],
  getLocalEnvironmentEnabled: () => true,
  getHostEnvironmentId: () => Promise.resolve(null),
  getLocalEnvironmentBearerToken: () => Promise.resolve("pop-out-test-token"),
  // What the main window saved; a pop-out reads it once, when it hydrates.
  getClientSettings: () => Promise.resolve(savedClientSettings),
  // The pop-out adapter keeps client settings and saved connections out of the desktop's copy.
  setClientSettings: () => Promise.resolve(),
  getConnectionCatalog: () => Promise.resolve(null),
  setTheme: () => Promise.resolve(),
  readMedia: () => Promise.resolve(null),
  showContextMenu: (items) => {
    shownContextMenus.push(items as ReadonlyArray<ContextMenuItem<string>>);
    return Promise.resolve(null);
  },
  openExternal: () => Promise.resolve(false),
  probeRemoteEditors: () => Promise.resolve([]),
  getClientPlatform: () => "linux",
  getPathForFile: () => "",
  getWindowZoomFactor: () => 1,
};

export const bridgeCalls: string[] = [];
export const rejectedBridgeCalls: string[] = [];
/** The calls made while the app's modules loaded, before the first test reset the lists. */
export const bootBridgeCalls: string[] = [];
export const bootRejectedBridgeCalls: string[] = [];
export const forwardedPreviews: PopOutPreviewRequest[] = [];
/** The items of each context menu the pop-out asked the desktop to show. */
export const shownContextMenus: ReadonlyArray<ContextMenuItem<string>>[] = [];
let booted = false;
let savedClientSettings: ClientSettings | null = null;

function reject(method: string): Promise<never> {
  rejectedBridgeCalls.push(method);
  return Promise.reject(new Error(`Rejected ${method} from a sender that is not the app window.`));
}

/** A desktop bridge as a pop-out sees it: methods behind other channels reject like the desktop. */
function popOutDesktopBridge(): DesktopBridge {
  return new Proxy({} as DesktopBridge, {
    get: (target, key) => {
      if (typeof key !== "string" || key in target || key === "then" || key in Object.prototype) {
        return Reflect.get(target, key);
      }
      // Absent unless a test adds it, as on a desktop without the integrated browser.
      if (key === "preview") return undefined;
      // The desktop's pop-out adapter removes it (popOutPreloadBridge.ts).
      if (key === "appleSpeech") return undefined;
      if (/^on[A-Z]/.test(key)) {
        return () => {
          bridgeCalls.push(key);
          return () => {};
        };
      }
      const allowed = POP_OUT_BRIDGE_METHODS[key];
      if (allowed) {
        return (...args: ReadonlyArray<unknown>) => {
          bridgeCalls.push(key);
          return allowed(...args);
        };
      }
      // Grouped methods (cliCommand, webLinks, appActivation) all sit behind other channels.
      if (key === "cliCommand" || key === "webLinks" || key === "appActivation") {
        return new Proxy({}, { get: (_group, method) => () => reject(`${key}.${String(method)}`) });
      }
      return () => reject(key);
    },
  });
}

function popOutBridge(): T3PopOutBridge {
  return {
    windowKind: "popout",
    open: () => reject("t3PopOut.open"),
    setEnabled: () => reject("t3PopOut.setEnabled"),
    openPreviewInMain: (request) => {
      bridgeCalls.push("t3PopOut.openPreviewInMain");
      forwardedPreviews.push(request);
      return Promise.resolve();
    },
    onPreviewRequest: () => () => {},
  };
}

window.desktopBridge = popOutDesktopBridge();
window.t3PopOut = popOutBridge();
/** The saved storage under the overlay, which the pop-out must never write. */
export const realLocalStorage = window.localStorage;
installPopOutStorage(window);

/** Each test file's setup() calls this first; `settings` is what the main window saved. */
export function resetPopOutWindow(settings: ClientSettings | null = null): void {
  if (!booted) {
    booted = true;
    bootBridgeCalls.push(...bridgeCalls);
    bootRejectedBridgeCalls.push(...rejectedBridgeCalls);
  }
  savedClientSettings = settings;
  forwardedPreviews.length = 0;
  shownContextMenus.length = 0;
  resetOverlayStorage(window.localStorage);
  bridgeCalls.length = 0;
  rejectedBridgeCalls.length = 0;
}
