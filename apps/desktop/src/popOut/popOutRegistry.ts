import type { PopOutThreadTarget } from "@t3tools/contracts";
import type * as Electron from "electron";

import type { DesktopIpcInvokeEvent } from "../ipc/DesktopIpc.ts";
import {
  CONTEXT_MENU_CHANNEL,
  GET_APP_BRANDING_CHANNEL,
  GET_CLIENT_SETTINGS_CHANNEL,
  GET_HOST_ENVIRONMENT_ID_CHANNEL,
  GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL,
  GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL,
  GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL,
  GET_PREFERRED_SYSTEM_LANGUAGES_CHANNEL,
  GET_RELAY_TELEMETRY_ENABLED_CHANNEL,
  GET_SYSTEM_LOCALE_CHANNEL,
  GET_WINDOW_FULLSCREEN_STATE_CHANNEL,
  OPEN_EXTERNAL_CHANNEL,
  PROBE_REMOTE_EDITORS_CHANNEL,
  READ_MEDIA_CHANNEL,
  SET_THEME_CHANNEL,
  SYNC_HTML_FULLSCREEN_CHANNEL,
} from "../ipc/channels.ts";
import { POP_OUT_OPEN_PREVIEW_CHANNEL } from "./popOutChannels.ts";

export interface PopOutWindowLike {
  readonly webContents: { readonly id: number; readonly mainFrame: unknown };
  isDestroyed(): boolean;
  destroy(): void;
  once(event: "closed", listener: () => void): unknown;
}

export interface PopOutSenderPolicy {
  readonly isTrustedSender: (event: DesktopIpcInvokeEvent, channel: string) => boolean;
}

export interface PopOutRegistry<
  W extends PopOutWindowLike = PopOutWindowLike,
> extends PopOutSenderPolicy {
  readonly enabled: () => boolean;
  readonly setEnabled: (enabled: boolean) => void;
  readonly find: (key: string) => W | undefined;
  readonly register: (key: string, window: W) => void;
  readonly closeAll: () => void;
}

// Pop-outs show one chat; allow only what a single chat view needs.
const POP_OUT_ALLOWED_CHANNELS: ReadonlySet<string> = new Set([
  GET_APP_BRANDING_CHANNEL,
  GET_RELAY_TELEMETRY_ENABLED_CHANNEL,
  GET_SYSTEM_LOCALE_CHANNEL,
  GET_PREFERRED_SYSTEM_LANGUAGES_CHANNEL,
  GET_WINDOW_FULLSCREEN_STATE_CHANNEL,
  GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL,
  GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL,
  GET_HOST_ENVIRONMENT_ID_CHANNEL,
  GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL,
  GET_CLIENT_SETTINGS_CHANNEL,
  SET_THEME_CHANNEL,
  READ_MEDIA_CHANNEL,
  CONTEXT_MENU_CHANNEL,
  OPEN_EXTERNAL_CHANNEL,
  SYNC_HTML_FULLSCREEN_CHANNEL,
  PROBE_REMOTE_EDITORS_CHANNEL,
  POP_OUT_OPEN_PREVIEW_CHANNEL,
]);

export const popOutKey = (target: PopOutThreadTarget): string =>
  `${target.environmentId}\u0000${target.threadId}` +
  (target.relativePath === undefined ? "" : `\u0000${target.relativePath}`);

export const makePopOutRegistry = <
  W extends PopOutWindowLike = PopOutWindowLike,
>(): PopOutRegistry<W> => {
  const windows = new Map<string, W>();
  let enabled = true;

  return {
    enabled: () => enabled,
    setEnabled: (next) => {
      enabled = next;
    },
    find: (key) => windows.get(key),
    register: (key, window) => {
      const previous = windows.get(key);
      windows.set(key, window);
      if (previous === window) return;
      // A replaced window would be orphaned: no longer trusted, and missed by closeAll.
      if (previous !== undefined && !previous.isDestroyed()) previous.destroy();
      window.once("closed", () => {
        if (windows.get(key) === window) windows.delete(key);
      });
    },
    closeAll: () => {
      const open = [...windows.values()];
      windows.clear();
      for (const window of open) {
        if (!window.isDestroyed()) window.destroy();
      }
    },
    isTrustedSender: (event, channel) => {
      if (!POP_OUT_ALLOWED_CHANNELS.has(channel) || event.senderFrame == null) return false;
      for (const window of windows.values()) {
        if (window.isDestroyed() || window.webContents.id !== event.sender.id) continue;
        // Read at call time: Chromium swaps the main frame on navigation.
        return window.webContents.mainFrame === event.senderFrame;
      }
      return false;
    },
  };
};

export const popOutRegistry: PopOutRegistry<Electron.BrowserWindow> = makePopOutRegistry();
