import { msg } from "gt-react";
import type { SettingsSearchItem } from "../components/settings/settingsSearch";

/** T3 Panels rows in General > Session panels, spread into upstream's search registry. */
export const SESSION_PANEL_SETTINGS_SEARCH_ITEMS = [
  {
    id: "scheduled-section",
    title: msg("Scheduled section"),
    to: "/settings/general",
    primaryEnvironmentOnly: true,
    searchTerms: ["scheduled tasks runs sidebar task stock behaviour"],
  },
  {
    id: "session-panels-enabled",
    title: msg("Session panels"),
    to: "/settings/general",
    desktopOnly: true,
    searchTerms: ["panel side by side split conversations chats"],
  },
  {
    id: "session-links",
    title: msg("Session links"),
    to: "/settings/general",
    desktopOnly: true,
    searchTerms: ["panel click open chat new panel focused panel shift alt tab"],
  },
  {
    id: "new-panel-side",
    title: msg("New panels open on"),
    to: "/settings/general",
    desktopOnly: true,
    searchTerms: ["panel side edge left right"],
  },
  {
    id: "markdown-open",
    title: msg("Open Markdown files in"),
    to: "/settings/general",
    desktopOnly: true,
    searchTerms: ["markdown md file new own separate window monitor wide panel read"],
  },
  {
    id: "pop-out-windows",
    title: msg("Pop-out windows"),
    to: "/settings/general",
    desktopOnly: true,
    searchTerms: ["popout pop out window chat separate right-click"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
