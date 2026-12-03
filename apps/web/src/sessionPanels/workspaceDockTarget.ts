export const WORKSPACE_DOCK_EDGE_PX = 16;

export function workspaceDockTarget(
  element: HTMLElement | null,
  point: { x: number; y: number },
  groupId: string,
) {
  const workspace = element?.closest<HTMLElement>("[data-session-panel-workspace]");
  if (!workspace) return;
  const bounds = workspace.getBoundingClientRect();
  if (point.y < bounds.top || point.y > bounds.bottom) return;
  if (point.x >= bounds.left && point.x <= bounds.left + WORKSPACE_DOCK_EDGE_PX)
    return { groupId, side: "left", scope: "workspace" } as const;
  if (point.x <= bounds.right && point.x >= bounds.right - WORKSPACE_DOCK_EDGE_PX)
    return { groupId, side: "right", scope: "workspace" } as const;
}
