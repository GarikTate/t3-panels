import "../index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { SidebarMenu, SidebarProvider } from "../components/ui/sidebar";
import {
  UPSTREAM_RELEASE_DISMISSED_KEY,
  UPSTREAM_RELEASE_KEY,
  type UpstreamRelease,
} from "./upstreamRelease";
import { UpstreamReleaseNotice } from "./UpstreamReleaseNotice";

function setup(tag: string) {
  window.localStorage.removeItem(UPSTREAM_RELEASE_KEY);
  window.localStorage.removeItem(UPSTREAM_RELEASE_DISMISSED_KEY);
  const release: UpstreamRelease = {
    tag,
    name: `T3 Code ${tag}`,
    publishedAt: "2026-11-20T10:00:00Z",
    url: `https://github.com/pingdotgg/t3code/releases/tag/${tag}`,
  };
  return vi.fn(async () => release);
}

function ui(fetchRelease: () => Promise<UpstreamRelease | null>) {
  return (
    <SidebarProvider defaultOpen>
      <SidebarMenu>
        <UpstreamReleaseNotice fetchRelease={fetchRelease} />
      </SidebarMenu>
    </SidebarProvider>
  );
}

it("shows a newer stable release until it is dismissed for that version", async () => {
  const fetchRelease = setup("v0.1.14");
  await using screen = await render(ui(fetchRelease));

  await userEvent.click(screen.getByRole("button", { name: "T3 Code 0.1.14 is available" }));
  await expect.element(page.getByText(/^T3 Code 0.1.14 is out \(.+\)$/)).toBeVisible();
  await expect.element(page.getByText("Ask Claude to port it into T3 Panels.")).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "Release notes" }))
    .toHaveAttribute("href", "https://github.com/pingdotgg/t3code/releases/tag/v0.1.14");

  await userEvent.click(page.getByRole("button", { name: "Dismiss for this version" }));
  await expect
    .element(screen.getByRole("button", { name: "T3 Code 0.1.14 is available" }))
    .not.toBeInTheDocument();
  expect(window.localStorage.getItem(UPSTREAM_RELEASE_DISMISSED_KEY)).toBe('"v0.1.14"');

  await screen.rerender(ui(fetchRelease));
  expect(fetchRelease).toHaveBeenCalledOnce();
  await expect
    .element(screen.getByRole("button", { name: "T3 Code 0.1.14 is available" }))
    .not.toBeInTheDocument();
});

it("shows nothing when the latest release is the version T3 Panels is based on", async () => {
  const fetchRelease = setup("v0.1.13");
  await using screen = await render(ui(fetchRelease));

  await vi.waitFor(() => expect(window.localStorage.getItem(UPSTREAM_RELEASE_KEY)).not.toBeNull());
  await expect
    .element(screen.getByRole("button", { name: /is available/ }))
    .not.toBeInTheDocument();
});
