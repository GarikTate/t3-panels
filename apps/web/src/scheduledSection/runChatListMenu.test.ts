import { ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { runChatListMenuItemsFor } from "./runChatListMenu";
import type { RunOwnershipView } from "./runOwnership";

const run = ThreadId.make("run-7");
const taskX = ScheduledTaskId.make("x");

function view(patch: {
  owner?: { taskId: ScheduledTaskId; archived: boolean } | null | undefined;
  inChatList?: boolean;
  chatListSupported?: boolean;
}): RunOwnershipView {
  const owner = "owner" in patch ? patch.owner : { taskId: taskX, archived: false };
  return {
    ready: true,
    error: null,
    ownerOf: (threadId) => (threadId === run ? owner : undefined),
    kept: new Set(),
    chatList: new Set(patch.inChatList ? [run] : []),
    chatListSupported: patch.chatListSupported ?? true,
    triggerOf: () => undefined,
    isNew: () => false,
    runCount: () => ({ total: 0, unarchived: 0 }),
  };
}

it.each([
  {
    name: "an owned unarchived run offers Move to chat list",
    state: { view: view({}) },
    expected: [{ id: "scheduled-run:to-chat-list", label: "Move to chat list" }],
  },
  {
    name: "a run in the chat list offers Move back to Scheduled",
    state: { view: view({ inChatList: true }) },
    expected: [{ id: "scheduled-run:to-scheduled", label: "Move back to Scheduled" }],
  },
  {
    name: "the feature off offers nothing",
    state: { view: view({}), featureOn: false },
    expected: [],
  },
  {
    name: "an older server without chatList offers nothing",
    state: { view: view({ chatListSupported: false }) },
    expected: [],
  },
  {
    name: "an archived run offers nothing",
    state: { view: view({ owner: { taskId: taskX, archived: true } }) },
    expected: [],
  },
  {
    name: "a chat that is not a run offers nothing",
    state: { view: view({ owner: null }) },
    expected: [],
  },
  {
    name: "a thread not asked about yet offers nothing",
    state: { view: view({ owner: undefined }) },
    expected: [],
  },
  {
    name: "a connection without operate scope sees the item disabled",
    state: { view: view({}), canOperate: false },
    expected: [{ id: "scheduled-run:to-chat-list", label: "Move to chat list", disabled: true }],
  },
])("$name", ({ state, expected }) => {
  expect(
    runChatListMenuItemsFor({ featureOn: true, threadId: run, canOperate: true, ...state }),
  ).toEqual(expected);
});
