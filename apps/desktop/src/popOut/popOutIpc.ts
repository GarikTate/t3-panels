import { PopOutOpenResult, PopOutPreviewRequest, PopOutThreadTarget } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import {
  POP_OUT_OPEN_CHANNEL,
  POP_OUT_OPEN_PREVIEW_CHANNEL,
  POP_OUT_SET_ENABLED_CHANNEL,
} from "./popOutChannels.ts";
import { popOutRegistry } from "./popOutRegistry.ts";
import { makePopOutWindows } from "./popOutWindows.ts";

const popOutWindows = makePopOutWindows(popOutRegistry);

const openPopOut = DesktopIpc.makeIpcMethod({
  channel: POP_OUT_OPEN_CHANNEL,
  payload: PopOutThreadTarget,
  result: PopOutOpenResult,
  handler: popOutWindows.open,
});

const setPopOutEnabled = DesktopIpc.makeIpcMethod({
  channel: POP_OUT_SET_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: popOutWindows.setEnabled,
});

const openPopOutPreview = DesktopIpc.makeIpcMethod({
  channel: POP_OUT_OPEN_PREVIEW_CHANNEL,
  payload: PopOutPreviewRequest,
  result: Schema.Void,
  handler: popOutWindows.forwardPreview,
});

export const installPopOutIpcHandlers = Effect.fn("desktop.ipc.installPopOutHandlers")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    yield* ipc.handle(openPopOut);
    yield* ipc.handle(setPopOutEnabled);
    yield* ipc.handle(openPopOutPreview);
  },
);
