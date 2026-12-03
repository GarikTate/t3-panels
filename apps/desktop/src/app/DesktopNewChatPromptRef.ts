import { buildNewChatLink, parseNewChatLink } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { makeComponentLogger } from "./DesktopObservability.ts";

// A compatible taskboard can send a prompt reference alongside a short fallback prompt.
// Only fetch from the fixed loopback endpoint with a validated ID and explicit opt-in.
const TASKBOARD_PROMPT_URL = "http://127.0.0.1:3001/api/t3-prompt/";
const PROMPT_REF_ID = /^[a-z0-9-]{16,64}$/;
const FETCH_TIMEOUT_MS = 3_000;

type FetchPrompt = (
  url: string,
  init: { signal: AbortSignal; redirect: "error" },
) => Promise<{ readonly ok: boolean; readonly status: number; text(): Promise<string> }>;

export async function swapPromptRef(
  href: string,
  fetchPrompt: FetchPrompt = globalThis.fetch,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<{ readonly href: string; readonly warning: string | null }> {
  const link = parseNewChatLink(href);
  if (link.kind !== "ok") return { href, warning: null };
  const refs = new URLSearchParams(href.slice(href.indexOf("?") + 1)).getAll("promptRef");
  if (refs.length === 0) return { href, warning: null };

  const withPrompt = (prompt: string) =>
    buildNewChatLink({ environmentId: link.environmentId, projectRoot: link.projectRoot, prompt });
  const fallback = (warning: string | null) => ({ href: withPrompt(link.prompt), warning });

  if (process.env.T3PANELS_TASKBOARD_PROMPT_REF !== "1") return fallback(null);

  const id = refs[0]!;
  if (refs.length !== 1 || !PROMPT_REF_ID.test(id)) return fallback("malformed promptRef");
  try {
    const response = await fetchPrompt(TASKBOARD_PROMPT_URL + id, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (!response.ok) return fallback(`taskboard answered ${response.status}`);
    const prompt = await response.text();
    if (prompt.trim() === "") return fallback("taskboard returned an empty note");
    return { href: withPrompt(prompt), warning: null };
  } catch (cause) {
    return fallback(`taskboard unreachable: ${String(cause)}`);
  }
}

const { logWarning } = makeComponentLogger("desktop-new-chat-prompt-ref");

/** Resolves an opted-in taskboard prompt ticket, otherwise keeps the short fallback. */
export const resolveNewChatPromptRef = Effect.fn("DesktopNewChatPromptRef.resolve")(function* (
  href: string,
) {
  const swap = yield* Effect.promise(() => swapPromptRef(href));
  if (swap.warning !== null) {
    yield* logWarning("long-note ticket not swapped; opening the short fallback prompt", {
      reason: swap.warning,
    });
  }
  return swap.href;
});
