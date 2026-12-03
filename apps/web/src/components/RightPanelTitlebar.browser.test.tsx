import "../index.css";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { RightPanelTabs } from "./RightPanelTabs";
import { PanelLayoutControls, WorkspaceTitlebarControls } from "./chat/PanelLayoutControls";

vi.mock(import("../env"), async (original) => ({
  ...(await original()),
  isElectron: true,
}));

it.each([
  { contained: true, location: "pane below its tab strip" },
  { contained: false, location: "stock window" },
])(
  "keeps the $location inline toggle inside the Electron no-drag exclusion",
  async ({ contained }) => {
    await page.viewport(1600, 1000);
    const noop = () => {};
    await using screen = await render(
      <section
        data-session-panel-key={contained ? "owner" : undefined}
        style={{
          position: "relative",
          top: contained ? 80 : 0,
          height: 600,
          width: contained ? 1200 : 1600,
        }}
      >
        <div style={{ position: "relative", display: "flex", height: "100%" }}>
          <WorkspaceTitlebarControls
            contained={contained}
            showMaximizeControl
            rightPanelOpen
            animationsActive={false}
            maximized={false}
            onToggleMaximized={noop}
          >
            <PanelLayoutControls
              terminalAvailable
              terminalOpen={false}
              terminalShortcutLabel={null}
              threadPanelOpen={false}
              threadPanelPresentation="inline"
              threadPanelShortcutLabel={null}
              rightPanelAvailable
              rightPanelOpen
              rightPanelShortcutLabel={null}
              onToggleTerminal={noop}
              onToggleThreadPanel={noop}
              onToggleRightPanel={noop}
            />
          </WorkspaceTitlebarControls>
          <div style={{ flex: 1 }} />
          <RightPanelTabs
            mode="inline"
            open
            keybindings={[]}
            getShortcutContext={() => ({
              terminalFocus: false,
              terminalOpen: false,
              previewFocus: false,
              previewOpen: false,
              isWeb: false,
              isDesktop: true,
            })}
            surfaces={[]}
            environmentId={null}
            activeSurfaceId={null}
            pendingSurfaceIds={new Set()}
            previewSessions={{}}
            desktopByTabId={{}}
            terminalLabelsById={new Map()}
            onActivate={noop}
            onCloseSurface={noop}
            onCloseOtherSurfaces={noop}
            onCloseSurfacesToRight={noop}
            onCloseAllSurfaces={noop}
            onCopyFilePath={noop}
            onAddBrowser={noop}
            onAddBrowserInProfile={noop}
            onAddTerminal={noop}
            onAddDiff={noop}
            onAddFiles={noop}
            onAddPullRequest={noop}
            onAddPullRequests={noop}
            onAddDevice={noop}
            browserAvailable={false}
            terminalAvailable={false}
            diffAvailable={false}
            filesAvailable={false}
            pullRequestAvailable={false}
            pullRequestsAvailable={false}
            deviceAvailable={false}
          >
            {null}
          </RightPanelTabs>
        </div>
      </section>,
    );
    const toggle = screen
      .getByRole("button", { name: "Toggle right panel", exact: true })
      .element();
    const tabbar = screen.container.querySelector<HTMLElement>("[data-right-panel-tabbar]")!;
    expect(getComputedStyle(tabbar).getPropertyValue("-webkit-app-region")).toBe("drag");
    const exclusion = tabbar.querySelector<HTMLElement>(":scope > span[aria-hidden]:last-child")!;
    expect(getComputedStyle(exclusion).getPropertyValue("-webkit-app-region")).toBe("no-drag");
    const button = toggle.getBoundingClientRect();
    const excluded = exclusion.getBoundingClientRect();
    console.info(
      "DESKTOP_TOGGLE_REGIONS",
      JSON.stringify({ contained, button: button.toJSON(), excluded: excluded.toJSON() }),
    );
    expect(excluded.top).toBeLessThanOrEqual(button.top);
    expect(excluded.bottom).toBeGreaterThanOrEqual(button.bottom);
    expect(excluded.left).toBeLessThanOrEqual(button.left);
    expect(excluded.right).toBeGreaterThanOrEqual(button.right);
  },
);
