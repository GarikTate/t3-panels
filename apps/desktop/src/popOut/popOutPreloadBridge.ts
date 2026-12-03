import type {
  DesktopBridge,
  PopOutOpenResult,
  PopOutPreviewRequest,
  PopOutWindowKind,
  T3PopOutBridge,
} from "@t3tools/contracts";

import {
  POP_OUT_OPEN_CHANNEL,
  POP_OUT_OPEN_PREVIEW_CHANNEL,
  POP_OUT_PREVIEW_REQUEST_CHANNEL,
  POP_OUT_SET_ENABLED_CHANNEL,
  POP_OUT_WINDOW_ARGUMENT,
} from "./popOutChannels.ts";

type PopOutIpcListener = (event: unknown, payload: unknown) => void;

export interface PopOutIpcRenderer {
  invoke(channel: string, payload?: unknown): Promise<unknown>;
  on(channel: string, listener: PopOutIpcListener): unknown;
  removeListener(channel: string, listener: PopOutIpcListener): unknown;
}

export const readWindowKind = (argv: ReadonlyArray<string>): PopOutWindowKind =>
  argv.includes(POP_OUT_WINDOW_ARGUMENT) ? "popout" : "main";

const isPreviewRequest = (payload: unknown): payload is PopOutPreviewRequest => {
  if (typeof payload !== "object" || payload === null) return false;
  const { environmentId, threadId, url } = payload as Record<string, unknown>;
  return (
    typeof environmentId === "string" && typeof threadId === "string" && typeof url === "string"
  );
};

export const makePopOutBridge = (
  windowKind: PopOutWindowKind,
  ipc: PopOutIpcRenderer,
): T3PopOutBridge => ({
  windowKind,
  open: async (target) => (await ipc.invoke(POP_OUT_OPEN_CHANNEL, target)) as PopOutOpenResult,
  setEnabled: async (enabled) => {
    await ipc.invoke(POP_OUT_SET_ENABLED_CHANNEL, enabled);
  },
  openPreviewInMain: async (request) => {
    await ipc.invoke(POP_OUT_OPEN_PREVIEW_CHANNEL, request);
  },
  onPreviewRequest: (listener) => {
    const wrapped: PopOutIpcListener = (_event, payload) => {
      if (isPreviewRequest(payload)) listener(payload);
    };
    ipc.on(POP_OUT_PREVIEW_REQUEST_CHANNEL, wrapped);
    return () => {
      ipc.removeListener(POP_OUT_PREVIEW_REQUEST_CHANNEL, wrapped);
    };
  },
});

// A pop-out connects only to local environments, and its settings changes stay in its own memory
// so a stale whole-snapshot write can never overwrite the main window's newer settings.
// Apple Speech's channels are not open to pop-outs, so a pop-out looks like a desktop without it.
export const adaptDesktopBridgeForWindow = (
  bridge: DesktopBridge,
  windowKind: PopOutWindowKind,
): DesktopBridge => {
  if (windowKind === "main") return bridge;
  const { appleSpeech: _appleSpeech, ...popOutBridge } = bridge;
  return {
    ...popOutBridge,
    getConnectionCatalog: async () => null,
    setConnectionCatalog: async () => {
      throw new Error("Saved connections are managed in the main window.");
    },
    setClientSettings: async () => {},
  };
};
