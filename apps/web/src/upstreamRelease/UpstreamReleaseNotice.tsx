import * as Schema from "effect/Schema";
import { ExternalLinkIcon, PackageIcon } from "lucide-react";
import { useEffect } from "react";

import { useLocalStorage } from "../hooks/useLocalStorage";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import {
  fetchLatestStableRelease,
  refreshUpstreamRelease,
  shouldShowUpstreamNotice,
  UPSTREAM_BASE_VERSION,
  UPSTREAM_RELEASE_DISMISSED_KEY,
  UPSTREAM_RELEASE_KEY,
  UpstreamReleaseCheck,
  type UpstreamRelease,
} from "./upstreamRelease";

const CHECK_TICK_MS = 60 * 60 * 1000;
const DismissedTag = Schema.NullOr(Schema.String);

export function UpstreamReleaseNotice({
  fetchRelease = fetchLatestStableRelease,
}: {
  readonly fetchRelease?: () => Promise<UpstreamRelease | null>;
}) {
  const [check] = useLocalStorage(UPSTREAM_RELEASE_KEY, null, UpstreamReleaseCheck);
  const [dismissedTag, setDismissedTag] = useLocalStorage(
    UPSTREAM_RELEASE_DISMISSED_KEY,
    null,
    DismissedTag,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls GitHub's release feed on a timer.
  useEffect(() => {
    const refresh = () => void refreshUpstreamRelease(fetchRelease, Date.now());
    refresh();
    const interval = window.setInterval(refresh, CHECK_TICK_MS);
    return () => window.clearInterval(interval);
  }, [fetchRelease]);

  const latest = check?.latest ?? null;
  if (!latest || !shouldShowUpstreamNotice({ latest, base: UPSTREAM_BASE_VERSION, dismissedTag })) {
    return null;
  }
  const version = latest.tag.replace(/^v/, "");
  const date = new Date(latest.publishedAt).toLocaleDateString(undefined, { dateStyle: "medium" });

  return (
    <SidebarMenuItem className="shrink-0">
      <Popover>
        <PopoverTrigger
          render={
            <SidebarMenuButton aria-label={`T3 Code ${version} is available`} size="icon">
              <PackageIcon />
            </SidebarMenuButton>
          }
        />
        <PopoverPopup align="end" side="top">
          <div className="flex max-w-xs flex-col gap-1 py-1 text-sm">
            <p className="font-medium">
              T3 Code {version} is out ({date})
            </p>
            <p className="text-muted-foreground">Ask Claude to port it into T3 Panels.</p>
            <div className="mt-1 flex items-center justify-between gap-3">
              <a
                className="inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                href={latest.url}
                rel="noreferrer"
                target="_blank"
              >
                Release notes
                <ExternalLinkIcon aria-hidden className="size-3" />
              </a>
              <Button onClick={() => setDismissedTag(latest.tag)} size="xs" variant="ghost">
                Dismiss for this version
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
