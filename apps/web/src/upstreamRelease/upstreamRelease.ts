import * as Schema from "effect/Schema";

import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";

/** The upstream T3 Code release this fork is ported from; bump it after porting a release. */
export const UPSTREAM_BASE_VERSION = "0.1.13";

export const UPSTREAM_RELEASE_KEY = "archy-t3:upstream-release";
export const UPSTREAM_RELEASE_DISMISSED_KEY = "archy-t3:upstream-release-dismissed";

// GitHub allows 60 unauthenticated requests per hour per IP; one check per six hours is plenty.
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
// `/releases/latest` already excludes drafts and prereleases.
const LATEST_RELEASE_URL = "https://api.github.com/repos/pingdotgg/t3code/releases/latest";

const UpstreamRelease = Schema.Struct({
  tag: Schema.String,
  name: Schema.String,
  publishedAt: Schema.String,
  url: Schema.String,
});
export type UpstreamRelease = typeof UpstreamRelease.Type;

export const UpstreamReleaseCheck = Schema.NullOr(
  Schema.Struct({ checkedAt: Schema.Number, latest: Schema.NullOr(UpstreamRelease) }),
);

const GitHubRelease = Schema.Struct({
  tag_name: Schema.String,
  name: Schema.NullOr(Schema.String),
  published_at: Schema.String,
  html_url: Schema.String,
});
const decodeGitHubRelease = Schema.decodeUnknownSync(GitHubRelease);

export function parseStableVersion(tag: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isNewerStable(tag: string, base: string): boolean {
  const next = parseStableVersion(tag);
  const current = parseStableVersion(base);
  if (!next || !current) return false;
  for (let index = 0; index < 3; index += 1) {
    if (next[index] !== current[index]) return next[index]! > current[index]!;
  }
  return false;
}

export function shouldShowUpstreamNotice(input: {
  readonly latest: { readonly tag: string } | null;
  readonly base: string;
  readonly dismissedTag: string | null;
}): boolean {
  return (
    input.latest !== null &&
    input.latest.tag !== input.dismissedTag &&
    isNewerStable(input.latest.tag, input.base)
  );
}

export async function fetchLatestStableRelease(
  fetchImpl: typeof fetch = fetch,
): Promise<UpstreamRelease | null> {
  const response = await fetchImpl(LATEST_RELEASE_URL, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw new Error(`GitHub latest release request failed: ${response.status}`);
  const release = decodeGitHubRelease(await response.json());
  if (!parseStableVersion(release.tag_name)) return null;
  return {
    tag: release.tag_name,
    name: release.name ?? release.tag_name,
    publishedAt: release.published_at,
    url: release.html_url,
  };
}

/** Re-checks GitHub once the cached result is six hours old; a failure keeps the old result. */
export async function refreshUpstreamRelease(
  fetchRelease: () => Promise<UpstreamRelease | null>,
  now: number,
): Promise<void> {
  const cached = readLocalStorageValue(UPSTREAM_RELEASE_KEY, null, UpstreamReleaseCheck);
  if (cached && now - cached.checkedAt < MAX_AGE_MS) return;
  try {
    const latest = await fetchRelease();
    writeLocalStorageValue(
      UPSTREAM_RELEASE_KEY,
      { checkedAt: now, latest },
      null,
      UpstreamReleaseCheck,
    );
  } catch (error) {
    console.warn("[upstream-release] Could not check for a new T3 Code release.", error);
  }
}
