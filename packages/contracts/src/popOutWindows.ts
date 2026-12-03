import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";

export const PopOutThreadTarget = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** A file window (.33): this file of the chat's workspace instead of the chat. */
  relativePath: Schema.optional(Schema.NonEmptyString),
});
export type PopOutThreadTarget = typeof PopOutThreadTarget.Type;

/** The search parameter that carries a file window's file on its chat route. */
export const POP_OUT_FILE_SEARCH_PARAM = "file";

export const PopOutOpenResult = Schema.Literals(["opened", "focused", "disabled"]);
export type PopOutOpenResult = typeof PopOutOpenResult.Type;

export const PopOutPreviewRequest = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  url: Schema.String,
});
export type PopOutPreviewRequest = typeof PopOutPreviewRequest.Type;

export type PopOutWindowKind = "main" | "popout";

export interface T3PopOutBridge {
  readonly windowKind: PopOutWindowKind;
  readonly open: (target: PopOutThreadTarget) => Promise<PopOutOpenResult>;
  readonly setEnabled: (enabled: boolean) => Promise<void>;
  readonly openPreviewInMain: (request: PopOutPreviewRequest) => Promise<void>;
  readonly onPreviewRequest: (listener: (request: PopOutPreviewRequest) => void) => () => void;
}
