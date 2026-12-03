import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { getLocalStorageItem, removeLocalStorageItem } from "../hooks/useLocalStorage";

import {
  fetchLatestStableRelease,
  isNewerStable,
  parseStableVersion,
  refreshUpstreamRelease,
  shouldShowUpstreamNotice,
  UPSTREAM_RELEASE_KEY,
} from "./upstreamRelease";

const release = (tag: string) => ({
  tag,
  name: `T3 Code ${tag}`,
  publishedAt: "2026-11-20T10:00:00Z",
  url: `https://github.com/pingdotgg/t3code/releases/tag/${tag}`,
});

describe("parseStableVersion", () => {
  it.each([
    ["v0.1.10", [0, 1, 10]],
    ["1.2.3", [1, 2, 3]],
    ["v0.1.9-preview.20261111.4536", null],
    ["nightly", null],
    ["v1.2", null],
    ["", null],
  ])("%s", (tag, expected) => {
    expect(parseStableVersion(tag)).toEqual(expected);
  });
});

describe("isNewerStable", () => {
  it.each([
    ["v0.1.10", "0.1.9", true],
    ["v0.2.0", "0.1.9", true],
    ["1.0.0", "0.1.9", true],
    ["v0.1.9", "0.1.9", false],
    ["v0.1.8", "0.1.9", false],
    ["v0.0.99", "0.1.9", false],
    ["v0.1.10-beta.1", "0.1.9", false],
    ["garbage", "0.1.9", false],
  ])("%s over %s is %s", (tag, base, expected) => {
    expect(isNewerStable(tag, base)).toBe(expected);
  });
});

describe("shouldShowUpstreamNotice", () => {
  it("shows a newer release until that exact tag is dismissed", () => {
    const latest = { tag: "v0.1.10" };
    expect(shouldShowUpstreamNotice({ latest, base: "0.1.9", dismissedTag: null })).toBe(true);
    expect(shouldShowUpstreamNotice({ latest, base: "0.1.9", dismissedTag: "v0.1.10" })).toBe(
      false,
    );
    expect(
      shouldShowUpstreamNotice({
        latest: { tag: "v0.1.11" },
        base: "0.1.9",
        dismissedTag: "v0.1.10",
      }),
    ).toBe(true);
  });

  it("hides when there is no release or it is not newer", () => {
    expect(shouldShowUpstreamNotice({ latest: null, base: "0.1.9", dismissedTag: null })).toBe(
      false,
    );
    expect(
      shouldShowUpstreamNotice({ latest: { tag: "v0.1.9" }, base: "0.1.9", dismissedTag: null }),
    ).toBe(false);
  });
});

describe("fetchLatestStableRelease", () => {
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("maps GitHub's latest release", async () => {
    const fetchImpl = vi.fn(async () =>
      response({
        tag_name: "v0.1.10",
        name: "T3 Code v0.1.10",
        published_at: "2026-11-20T10:00:00Z",
        html_url: "https://github.com/pingdotgg/t3code/releases/tag/v0.1.10",
        prerelease: false,
        draft: false,
      }),
    );
    await expect(fetchLatestStableRelease(fetchImpl)).resolves.toEqual(release("v0.1.10"));
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.github.com/repos/pingdotgg/t3code/releases/latest",
      expect.anything(),
    );
  });

  it("returns null for a tag that is not a plain stable version", async () => {
    const fetchImpl = async () =>
      response({
        tag_name: "v0.1.10-preview.1",
        name: null,
        published_at: "2026-11-20T10:00:00Z",
        html_url: "https://github.com/pingdotgg/t3code/releases/tag/v0.1.10-preview.1",
      });
    await expect(fetchLatestStableRelease(fetchImpl)).resolves.toBeNull();
  });

  it("rejects on an HTTP error", async () => {
    await expect(
      fetchLatestStableRelease(async () => response({ message: "rate limited" }, 403)),
    ).rejects.toThrow("403");
  });
});

describe("refreshUpstreamRelease", () => {
  const SIX_HOURS = 6 * 60 * 60 * 1000;

  // Unit tests run in Node, where useLocalStorage falls back to an in-memory store.
  function setup() {
    removeLocalStorageItem(UPSTREAM_RELEASE_KEY);
  }

  it("fetches when nothing is cached, then skips until six hours have passed", async () => {
    setup();
    const fetchRelease = vi.fn(async () => release("v0.1.10"));
    await refreshUpstreamRelease(fetchRelease, 1_000);
    expect(getLocalStorageItem(UPSTREAM_RELEASE_KEY, Schema.Unknown)).toEqual({
      checkedAt: 1_000,
      latest: release("v0.1.10"),
    });

    await refreshUpstreamRelease(fetchRelease, 1_000 + SIX_HOURS - 1);
    expect(fetchRelease).toHaveBeenCalledTimes(1);

    await refreshUpstreamRelease(fetchRelease, 1_000 + SIX_HOURS);
    expect(fetchRelease).toHaveBeenCalledTimes(2);
  });

  it("logs a failed check and keeps the previous result", async () => {
    setup();
    await refreshUpstreamRelease(async () => release("v0.1.10"), 1_000);
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await refreshUpstreamRelease(async () => {
      throw new Error("offline");
    }, 1_000 + SIX_HOURS);
    expect(warn).toHaveBeenCalledOnce();
    expect(getLocalStorageItem(UPSTREAM_RELEASE_KEY, Schema.Unknown)).toEqual({
      checkedAt: 1_000,
      latest: release("v0.1.10"),
    });
  });
});
