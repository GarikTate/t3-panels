import { describe, expect, it, vi } from "vite-plus/test";

import { searchSettings } from "../components/settings/settingsSearch";

// The panel rows exist only in the desktop app.
vi.mock("~/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/env")>()),
  isElectron: true,
}));

describe("Session panels settings search", () => {
  it("finds each fork row by its title and words on the General page", () => {
    for (const [query, id] of [
      ["session panels", "session-panels-enabled"],
      ["session links", "session-links"],
      ["new panels", "new-panel-side"],
      ["scheduled section", "scheduled-section"],
      ["pop-out", "pop-out-windows"],
      ["open markdown", "markdown-open"],
      ["markdown window", "markdown-open"],
    ] as const) {
      expect(searchSettings(query)[0], query).toMatchObject({ id, to: "/settings/general" });
    }
    const panelIds = searchSettings("panel").map((item) => item.id);
    expect(panelIds).toEqual(
      expect.arrayContaining(["session-panels-enabled", "session-links", "new-panel-side"]),
    );
    expect(searchSettings("scheduled").map((item) => item.id)).toContain("scheduled-section");
  });
});
