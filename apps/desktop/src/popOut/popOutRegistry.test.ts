import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  GET_CLIENT_SETTINGS_CHANNEL,
  SET_CLIENT_SETTINGS_CHANNEL,
  SET_CONNECTION_CATALOG_CHANNEL,
} from "../ipc/channels.ts";
import { makePopOutRegistry, popOutKey } from "./popOutRegistry.ts";

const fakePopOut = (input: { readonly id: number; readonly mainFrame: unknown }) => {
  const closedListeners: Array<() => void> = [];
  let destroyed = false;
  const window = {
    webContents: { id: input.id, mainFrame: input.mainFrame },
    destroyCount: 0,
    isDestroyed: () => destroyed,
    destroy: () => {
      window.destroyCount += 1;
      destroyed = true;
    },
    once: (_event: "closed", listener: () => void) => void closedListeners.push(listener),
    fireClosed: () => {
      for (const listener of closedListeners.splice(0)) listener();
    },
  };
  return window;
};

it("trusts a registered pop-out's top frame on allowed channels only, until it closes", () => {
  const registry = makePopOutRegistry();
  const frame = {};
  const window = fakePopOut({ id: 7, mainFrame: frame });
  registry.register("env\u0000t1", window);
  expect(registry.find("env\u0000t1")).toBe(window);
  expect(
    registry.isTrustedSender(
      { sender: { id: 7 }, senderFrame: frame },
      GET_CLIENT_SETTINGS_CHANNEL,
    ),
  ).toBe(true);
  expect(
    registry.isTrustedSender(
      { sender: { id: 7 }, senderFrame: frame },
      SET_CONNECTION_CATALOG_CHANNEL,
    ),
  ).toBe(false);
  expect(
    registry.isTrustedSender({ sender: { id: 7 }, senderFrame: {} }, GET_CLIENT_SETTINGS_CHANNEL),
  ).toBe(false);
  expect(
    registry.isTrustedSender(
      { sender: { id: 8 }, senderFrame: frame },
      GET_CLIENT_SETTINGS_CHANNEL,
    ),
  ).toBe(false);
  expect(
    registry.isTrustedSender(
      { sender: { id: 7 }, senderFrame: frame },
      SET_CLIENT_SETTINGS_CHANNEL,
    ),
  ).toBe(false);
  const swapped = {};
  window.webContents.mainFrame = swapped; // the frame changed after a navigation
  expect(
    registry.isTrustedSender(
      { sender: { id: 7 }, senderFrame: frame },
      GET_CLIENT_SETTINGS_CHANNEL,
    ),
  ).toBe(false);
  expect(
    registry.isTrustedSender(
      { sender: { id: 7 }, senderFrame: swapped },
      GET_CLIENT_SETTINGS_CHANNEL,
    ),
  ).toBe(true);
  window.fireClosed();
  expect(registry.find("env\u0000t1")).toBeUndefined();
  expect(
    registry.isTrustedSender(
      { sender: { id: 7 }, senderFrame: swapped },
      GET_CLIENT_SETTINGS_CHANNEL,
    ),
  ).toBe(false);
});

it("replacing a live window under the same key destroys the old one, so closeAll cannot miss it", () => {
  const registry = makePopOutRegistry();
  const first = fakePopOut({ id: 1, mainFrame: {} });
  const second = fakePopOut({ id: 2, mainFrame: {} });
  registry.register("env\u0000t1", first);
  registry.register("env\u0000t1", first);
  expect(first.destroyCount).toBe(0);

  registry.register("env\u0000t1", second);

  expect(first.destroyCount).toBe(1);
  first.fireClosed();
  expect(registry.find("env\u0000t1")).toBe(second);
  registry.closeAll();
  expect([first.destroyCount, second.destroyCount]).toEqual([1, 1]);
});

it("keys a file window apart from its chat and from other files", () => {
  const chat = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("a") };
  const keys = new Set([
    popOutKey(chat),
    popOutKey({ ...chat, relativePath: "docs/notes.md" }),
    popOutKey({ ...chat, relativePath: "docs/other.md" }),
  ]);
  expect(keys.size).toBe(3);
  expect(popOutKey({ ...chat, relativePath: "docs/notes.md" })).toBe(
    popOutKey({ ...chat, relativePath: "docs/notes.md" }),
  );
});

it("closes every pop-out and keeps the enabled flag", () => {
  const registry = makePopOutRegistry();
  const first = fakePopOut({ id: 1, mainFrame: {} });
  const second = fakePopOut({ id: 2, mainFrame: {} });
  const environmentId = EnvironmentId.make("env");
  const firstKey = popOutKey({ environmentId, threadId: ThreadId.make("a") });
  const secondKey = popOutKey({ environmentId, threadId: ThreadId.make("b") });
  expect(firstKey).not.toBe(secondKey);
  registry.register(firstKey, first);
  registry.register(secondKey, second);
  expect(registry.find(secondKey)).toBe(second);

  registry.closeAll();

  expect([first.destroyCount, second.destroyCount]).toEqual([1, 1]);
  expect([registry.find(firstKey), registry.find(secondKey)]).toEqual([undefined, undefined]);
  expect(registry.enabled()).toBe(true);
  registry.setEnabled(false);
  expect(registry.enabled()).toBe(false);
});
