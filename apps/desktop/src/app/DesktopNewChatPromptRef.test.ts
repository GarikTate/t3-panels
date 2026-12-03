import { buildNewChatLink, parseNewChatLink } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { swapPromptRef } from "./DesktopNewChatPromptRef.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const ENV = "00000000-0000-4000-8000-000000000002";
const ROOT = "C:\\Users\\dev\\Projects\\demo";
const FALLBACK = "Big task\n\nThe full note is on your clipboard. Paste it here (Ctrl+V).";

function ticketHref(promptRef: string, prompt = FALLBACK): string {
  return `${buildNewChatLink({ environmentId: ENV, projectRoot: ROOT, prompt })}&promptRef=${encodeURIComponent(promptRef)}`;
}

function answering(body: string, status = 200) {
  return vi.fn(async (_url: string, _init: { signal: AbortSignal }) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  }));
}

function expectFallback(href: string) {
  const parsed = parseNewChatLink(href);
  expect(parsed).toEqual({ kind: "ok", environmentId: ENV, projectRoot: ROOT, prompt: FALLBACK });
  expect(href).not.toContain("promptRef");
}

describe("new-chat prompt ticket swap (fork)", () => {
  beforeEach(() => vi.stubEnv("T3PANELS_TASKBOARD_PROMPT_REF", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, "0", "true"])(
    "keeps the draft without fetching when the flag is %s",
    async (flag) => {
      vi.stubEnv("T3PANELS_TASKBOARD_PROMPT_REF", flag);
      const fetchPrompt = answering("must not be read");
      const swap = await swapPromptRef(ticketHref(ID), fetchPrompt);
      expect(fetchPrompt).not.toHaveBeenCalled();
      expectFallback(swap.href);
      expect(swap.warning).toBeNull();
    },
  );

  it("swaps the ticket for the full note, which round-trips exactly", async () => {
    const note =
      "Fix A&B #3 + 50% done? yes\n\nline two ✅🦉\nLink: https://x.test/a?b=1&c=2#frag\r\nend";
    const fetchPrompt = answering(note);
    const swap = await swapPromptRef(ticketHref(ID), fetchPrompt);
    expect(fetchPrompt).toHaveBeenCalledTimes(1);
    expect(fetchPrompt.mock.calls[0]![0]).toBe(`http://127.0.0.1:3001/api/t3-prompt/${ID}`);
    expect(fetchPrompt.mock.calls[0]![1]).toMatchObject({ redirect: "error" });
    expect(swap.warning).toBeNull();
    expect(swap.href).not.toContain("promptRef");
    expect(parseNewChatLink(swap.href)).toEqual({
      kind: "ok",
      environmentId: ENV,
      projectRoot: ROOT,
      prompt: note,
    });
  });

  it("keeps the fallback and warns when the taskboard answers 404", async () => {
    const swap = await swapPromptRef(ticketHref(ID), answering("Unknown or expired", 404));
    expectFallback(swap.href);
    expect(swap.warning).toContain("404");
  });

  it("keeps the fallback and warns when the taskboard is down", async () => {
    const fetchPrompt = vi.fn(async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    });
    const swap = await swapPromptRef(ticketHref(ID), fetchPrompt);
    expectFallback(swap.href);
    expect(swap.warning).toContain("ECONNREFUSED");
  });

  it("keeps the fallback and warns when the taskboard does not answer in time", async () => {
    const fetchPrompt = vi.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason));
        }),
    );
    const swap = await swapPromptRef(ticketHref(ID), fetchPrompt, 20);
    expectFallback(swap.href);
    expect(swap.warning).not.toBeNull();
  });

  it("keeps the fallback when the fetched note is empty", async () => {
    const swap = await swapPromptRef(ticketHref(ID), answering("  \n"));
    expectFallback(swap.href);
    expect(swap.warning).not.toBeNull();
  });

  it.each([
    "SHORT",
    "UPPERCASE-0123456789ABCDEF",
    "http://evil.test/x?y=1",
    "../../api/tasks",
    "a".repeat(65),
  ])("never fetches a bad id: %s", async (badId) => {
    const fetchPrompt = answering("should not be read");
    const swap = await swapPromptRef(ticketHref(badId), fetchPrompt);
    expect(fetchPrompt).not.toHaveBeenCalled();
    expectFallback(swap.href);
    expect(swap.warning).not.toBeNull();
  });

  it("never fetches when the ticket is given twice", async () => {
    const fetchPrompt = answering("x");
    const swap = await swapPromptRef(`${ticketHref(ID)}&promptRef=${ID}`, fetchPrompt);
    expect(fetchPrompt).not.toHaveBeenCalled();
    expectFallback(swap.href);
  });

  it.each([
    buildNewChatLink({ environmentId: ENV, projectRoot: ROOT, prompt: "short note" }),
    `archy-t3://v2/${ENV}/thread-1?promptRef=${ID}`,
    `archy-t3://v2/${ENV}/new?project=x&promptRef=${ID}`,
    "t3code://app/settings",
  ])("leaves a link without a usable ticket untouched: %s", async (href) => {
    const fetchPrompt = answering("x");
    const swap = await swapPromptRef(href, fetchPrompt);
    expect(swap).toEqual({ href, warning: null });
    expect(fetchPrompt).not.toHaveBeenCalled();
  });
});
