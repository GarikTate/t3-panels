import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";

const NEW_CHAT_PREFIX = "archy-t3://v2/";
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

export type NewChatLinkParse =
  | { readonly kind: "not-new-chat" }
  | { readonly kind: "invalid" }
  | {
      readonly kind: "ok";
      readonly environmentId: EnvironmentId;
      readonly projectRoot: string;
      readonly prompt: string;
    };

/** `archy-t3://v2/<environmentId>/new?project=<workspace root>&prompt=<text>` */
export function buildNewChatLink(input: {
  readonly environmentId: string;
  readonly projectRoot: string;
  readonly prompt: string;
}): string {
  const query = new URLSearchParams({ project: input.projectRoot, prompt: input.prompt });
  return `${NEW_CHAT_PREFIX}${encodeURIComponent(input.environmentId)}/new?${query}`;
}

export function parseNewChatLink(href: string): NewChatLinkParse {
  if (!href.startsWith(NEW_CHAT_PREFIX)) return { kind: "not-new-chat" };
  const rest = href.slice(NEW_CHAT_PREFIX.length);
  const queryStart = rest.indexOf("?");
  const path = queryStart < 0 ? rest : rest.slice(0, queryStart);
  const slash = path.indexOf("/");
  if (slash < 0 || path.slice(slash + 1) !== "new") return { kind: "not-new-chat" };
  const invalid = { kind: "invalid" } as const;
  if (queryStart < 0 || rest.includes("#")) return invalid;
  let environmentId: EnvironmentId | null;
  try {
    environmentId = Option.getOrNull(decodeEnvironmentId(decodeURIComponent(path.slice(0, slash))));
  } catch {
    return invalid;
  }
  const query = new URLSearchParams(rest.slice(queryStart + 1));
  const projects = query.getAll("project");
  const prompts = query.getAll("prompt");
  if (environmentId === null || projects.length !== 1 || prompts.length !== 1) return invalid;
  const projectRoot = projects[0]!;
  const prompt = prompts[0]!;
  // An empty draft would be dropped when the next new chat claims its project.
  if (projectRoot.trim() === "" || prompt.trim() === "") return invalid;
  return { kind: "ok", environmentId, projectRoot, prompt };
}

export function isNewChatLinkHref(href: string): boolean {
  return parseNewChatLink(href).kind !== "not-new-chat";
}
