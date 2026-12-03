import {
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  type DesktopBridge,
  type PopOutPreviewRequest,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { POP_OUT_PREVIEW_REQUEST_CHANNEL, POP_OUT_WINDOW_ARGUMENT } from "./popOutChannels.ts";
import {
  adaptDesktopBridgeForWindow,
  makePopOutBridge,
  type PopOutIpcRenderer,
  readWindowKind,
} from "./popOutPreloadBridge.ts";

type IpcListener = (event: unknown, payload: unknown) => void;

const fakeIpc = () => {
  const listeners = new Map<string, Set<IpcListener>>();
  const ipc: PopOutIpcRenderer = {
    invoke: async () => undefined,
    on: (channel, listener) => {
      const set = listeners.get(channel) ?? new Set<IpcListener>();
      set.add(listener);
      listeners.set(channel, set);
    },
    removeListener: (channel, listener) => {
      listeners.get(channel)?.delete(listener);
    },
  };
  const emit = (channel: string, payload: unknown) => {
    for (const listener of listeners.get(channel) ?? []) listener({}, payload);
  };
  const count = (channel: string) => listeners.get(channel)?.size ?? 0;
  return { ipc, emit, count };
};

// One saved-settings value on disk, shared by every window, like the desktop's client-settings file.
const savedSettingsBridge = () => {
  let saved: ClientSettings = DEFAULT_CLIENT_SETTINGS;
  const bridge = {
    getClientSettings: async () => saved,
    setClientSettings: async (settings: ClientSettings) => {
      saved = settings;
    },
  } as unknown as DesktopBridge;
  return { bridge, saved: () => saved };
};

describe("popOutPreloadBridge", () => {
  it("reads the pop-out window kind from the process arguments", () => {
    expect(readWindowKind(["electron", POP_OUT_WINDOW_ARGUMENT])).toBe("popout");
    expect(readWindowKind(["electron", "--archy-window-kind=main"])).toBe("main");
    expect(readWindowKind(["electron"])).toBe("main");
  });

  it("keeps saved connections out of a pop-out and leaves the main window's bridge alone", async () => {
    const getConnectionCatalog = vi.fn(async () => "{}");
    const setConnectionCatalog = vi.fn(async () => true);
    const bridge = { getConnectionCatalog, setConnectionCatalog } as unknown as DesktopBridge;

    expect(adaptDesktopBridgeForWindow(bridge, "main")).toBe(bridge);

    const popOut = adaptDesktopBridgeForWindow(bridge, "popout");
    await expect(popOut.getConnectionCatalog()).resolves.toBeNull();
    await expect(popOut.setConnectionCatalog("{}")).rejects.toThrow(
      "Saved connections are managed in the main window.",
    );
    expect(getConnectionCatalog).not.toHaveBeenCalled();
    expect(setConnectionCatalog).not.toHaveBeenCalled();
  });

  it("gives a pop-out no Apple Speech, whose channels it cannot reach", () => {
    const appleSpeech = { supportedLocales: vi.fn(async () => ["en-US"]) };
    const bridge = { appleSpeech } as unknown as DesktopBridge;

    expect(adaptDesktopBridgeForWindow(bridge, "main").appleSpeech).toBe(appleSpeech);
    expect(adaptDesktopBridgeForWindow(bridge, "popout").appleSpeech).toBeUndefined();
  });

  it("a pop-out's settings change never overwrites the main window's newer settings", async () => {
    const { bridge, saved } = savedSettingsBridge();
    const main = adaptDesktopBridgeForWindow(bridge, "main");
    const popOut = adaptDesktopBridgeForWindow(bridge, "popout");

    const bootSnapshot = await popOut.getClientSettings();
    expect(bootSnapshot).toEqual(DEFAULT_CLIENT_SETTINGS);
    if (bootSnapshot === null) throw new Error("expected saved settings at boot");

    await main.setClientSettings({ ...bootSnapshot, timestampFormat: "24-hour" });
    await expect(
      popOut.setClientSettings({
        ...bootSnapshot,
        confirmThreadArchive: !bootSnapshot.confirmThreadArchive,
      }),
    ).resolves.toBeUndefined();
    expect(saved()).toMatchObject({
      timestampFormat: "24-hour",
      confirmThreadArchive: bootSnapshot.confirmThreadArchive,
    });

    // A later main-window change still lands, and a pop-out opened now boots with it.
    await main.setClientSettings({ ...saved(), confirmThreadArchive: true });
    await popOut.setClientSettings({ ...bootSnapshot, timestampFormat: "12-hour" });
    expect(saved()).toMatchObject({ timestampFormat: "24-hour", confirmThreadArchive: true });
    await expect(popOut.getClientSettings()).resolves.toEqual(saved());
  });

  it("passes on only well-formed preview requests", () => {
    const { ipc, emit, count } = fakeIpc();
    const bridge = makePopOutBridge("main", ipc);
    expect(bridge.windowKind).toBe("main");

    const received: PopOutPreviewRequest[] = [];
    const unsubscribe = bridge.onPreviewRequest((request) => received.push(request));

    const wellFormed = { environmentId: "e", threadId: "t", url: "http://x/" };
    emit(POP_OUT_PREVIEW_REQUEST_CHANNEL, wellFormed);
    emit(POP_OUT_PREVIEW_REQUEST_CHANNEL, { environmentId: "e", threadId: "t", url: 1 });
    emit(POP_OUT_PREVIEW_REQUEST_CHANNEL, { environmentId: "e", url: "http://x/" });
    emit(POP_OUT_PREVIEW_REQUEST_CHANNEL, { environmentId: 1, threadId: "t", url: "http://x/" });
    emit(POP_OUT_PREVIEW_REQUEST_CHANNEL, null);
    emit(POP_OUT_PREVIEW_REQUEST_CHANNEL, "http://x/");
    expect(received).toEqual([wellFormed]);

    unsubscribe();
    expect(count(POP_OUT_PREVIEW_REQUEST_CHANNEL)).toBe(0);
    emit(POP_OUT_PREVIEW_REQUEST_CHANNEL, wellFormed);
    expect(received).toHaveLength(1);
  });
});
