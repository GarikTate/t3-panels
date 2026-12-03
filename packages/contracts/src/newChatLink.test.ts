import { describe, expect, it } from "vite-plus/test";

import { buildNewChatLink, isNewChatLinkHref, parseNewChatLink } from "./newChatLink.ts";

describe("new-chat link", () => {
  it("round-trips a prompt exactly (Review Focus 2)", () => {
    const prompt = "Fix A&B #3 + 50% off?\nLine 2 ✅\nLink: https://x.test/a?b=1&c=2#d";
    const href = buildNewChatLink({
      environmentId: "env-1",
      projectRoot: "C:\\Users\\dev\\Projects\\demo",
      prompt,
    });
    expect(parseNewChatLink(href)).toEqual({
      kind: "ok",
      environmentId: "env-1",
      projectRoot: "C:\\Users\\dev\\Projects\\demo",
      prompt,
    });
  });

  it("tells new-chat links from thread links", () => {
    expect(parseNewChatLink("archy-t3://v2/env-1/thread-1").kind).toBe("not-new-chat");
    expect(parseNewChatLink("archy-t3://v2/env-1/new").kind).toBe("invalid");
    expect(isNewChatLinkHref("archy-t3://v2/env-1/new?project=x&prompt=y")).toBe(true);
  });

  it("ignores unknown params such as an unswapped taskboard promptRef", () => {
    expect(
      parseNewChatLink("archy-t3://v2/env-1/new?project=x&prompt=y&promptRef=0123456789abcdef"),
    ).toEqual({ kind: "ok", environmentId: "env-1", projectRoot: "x", prompt: "y" });
  });
});
