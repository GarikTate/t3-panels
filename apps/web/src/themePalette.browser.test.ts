import { converter } from "culori/fn";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { PANEL_ROW_CLASS_NAME } from "./sessionPanels/usePanelPresence";
import {
  applyThemeColorPreview,
  applyThemePalette,
  getStandardPaintedThemeColors,
  GROVE_THEME,
} from "./themePalette";

const toRgb = converter("rgb");

function paintedChannels(variable: string, canvas: readonly number[] = [0, 0, 0]): number[] {
  const probe = document.createElement("div");
  probe.style.backgroundColor = `var(${variable})`;
  document.body.append(probe);
  try {
    const color = toRgb(getComputedStyle(probe).backgroundColor)!;
    const alpha = color.alpha ?? 1;
    return [color.r, color.g, color.b].map(
      (channel, index) => (channel * alpha + (canvas[index]! / 255) * (1 - alpha)) * 255,
    );
  } finally {
    probe.remove();
  }
}

describe("standard painted theme colors", () => {
  it("match the chip surfaces index.css paints", () => {
    const root = document.documentElement;
    try {
      for (const appearance of ["light", "dark"] as const) {
        root.classList.toggle("dark", appearance === "dark");
        const colors = getStandardPaintedThemeColors(appearance);
        const canvas = paintedChannels("--background");
        for (const [variable, role] of [
          ["--background", "canvas"],
          ["--card", "surface"],
          ["--surface-raised", "surfaceRaised"],
          ["--message-surface", "messageSurface"],
        ] as const) {
          const expected = toRgb(colors[role])!;
          const painted = paintedChannels(variable, canvas);
          [expected.r, expected.g, expected.b].forEach((channel, index) => {
            expect(Math.abs(channel * 255 - painted[index]!), `${appearance} ${role}`).toBeLessThan(
              1.5,
            );
          });
        }
      }
    } finally {
      root.classList.remove("dark");
    }
  });
});

describe("session-panel sidebar rows", () => {
  it("paint the panel theme roles, matching the old sidebar-text tint until a theme overrides one", () => {
    const root = document.documentElement;
    const sidebar = document.createElement("div");
    sidebar.setAttribute("data-app-sidebar", "");
    const rows = (["focused", "visible"] as const).map((presence) => {
      const row = document.createElement("div");
      row.className = PANEL_ROW_CLASS_NAME[presence];
      const fill = document.createElement("div");
      const stripe = document.createElement("div");
      sidebar.append(row, fill, stripe);
      return { presence, row, fill, stripe };
    });
    const oldTint = (percent: number) =>
      `color-mix(in oklab, var(--contrast-sidebar-foreground) ${percent}%, transparent)`;
    rows[0]!.fill.style.backgroundColor = oldTint(18);
    rows[0]!.stripe.style.backgroundColor = oldTint(85);
    rows[1]!.fill.style.backgroundColor = oldTint(9);
    rows[1]!.stripe.style.backgroundColor = oldTint(35);
    document.body.append(sidebar);
    const rgba = (value: string) => {
      const color = toRgb(value)!;
      return [color.r, color.g, color.b, color.alpha ?? 1].map((channel) => channel.toFixed(2));
    };
    const expectOldLook = (label: string) => {
      for (const { presence, row, fill, stripe } of rows) {
        expect(rgba(getComputedStyle(row).backgroundColor), `${label} ${presence} fill`).toEqual(
          rgba(getComputedStyle(fill).backgroundColor),
        );
        expect(
          rgba(getComputedStyle(row, "::before").backgroundColor),
          `${label} ${presence} stripe`,
        ).toEqual(rgba(getComputedStyle(stripe).backgroundColor));
      }
    };
    try {
      for (const appearance of ["light", "dark"] as const) {
        root.classList.toggle("dark", appearance === "dark");
        expectOldLook(`standard ${appearance}`);
      }
      const groveDark = GROVE_THEME.variants!.dark!;
      applyThemeColorPreview(groveDark, "dark");
      expectOldLook("grove dark");

      applyThemeColorPreview(
        { ...groveDark, sidebarPanelFocused: "oklch(0.7 0.2 30 / 0.5)" },
        "dark",
      );
      expect(rgba(getComputedStyle(rows[0]!.row).backgroundColor)).toEqual(
        rgba("oklch(0.7 0.2 30 / 0.5)"),
      );
    } finally {
      sidebar.remove();
      applyThemePalette("system", "light");
      root.classList.remove("dark");
    }
  });
});
