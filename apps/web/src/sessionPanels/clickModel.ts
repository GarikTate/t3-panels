export type ClickLike = Pick<
  MouseEvent | KeyboardEvent,
  "shiftKey" | "altKey" | "ctrlKey" | "metaKey"
> & {
  readonly button?: number;
};

/** Ctrl/Meta or a non-primary button: the click is not ours to open anything. */
export function isIgnoredPanelClick(event: ClickLike): boolean {
  return (event.button !== undefined && event.button !== 0) || event.ctrlKey || event.metaKey;
}

/** Plain follows `linkMode`, Shift flips it, Alt opens a tab; null leaves the click to the caller. */
export function resolveClickOpenMode(
  event: ClickLike,
  linkMode: "newpanel" | "useactive",
): "panel" | "replace" | "tab" | null {
  if (isIgnoredPanelClick(event)) return null;
  if (event.altKey) return "tab";
  const newPanel = (linkMode === "newpanel") !== event.shiftKey;
  return newPanel ? "panel" : "replace";
}
