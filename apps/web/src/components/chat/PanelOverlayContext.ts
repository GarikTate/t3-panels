import { createContext } from "react";

/** Session tabs keep their chat mounted while their local overlays are hidden. */
export const PanelOverlayContext = createContext<{
  readonly container: HTMLElement | null;
  readonly visible: boolean;
} | null>(null);
