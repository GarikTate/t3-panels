import type { SessionPanelLayout } from "../sessionPanels/layout";

// The desktop main process writes console messages starting with this tag to renderer-crashes.ndjson.
export const CRASH_LOG_TAG = "[t3-panels:crash]";

export interface CrashRecordInput {
  readonly error: unknown;
  readonly componentStack: string | null;
  readonly pathname: string;
  readonly appVersion: string;
  readonly timestamp: string;
  readonly viewport: {
    readonly innerWidth: number;
    readonly innerHeight: number;
    readonly devicePixelRatio: number;
  };
  readonly panels: { readonly enabled: boolean; readonly layout: SessionPanelLayout };
}

function describeError(error: unknown) {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack ?? null };
  }
  let message: string;
  try {
    message = typeof error === "string" ? error : (JSON.stringify(error) ?? String(error));
  } catch {
    message = String(error);
  }
  return { name: null, message, stack: null };
}

export function buildCrashRecord(input: CrashRecordInput) {
  const { layout } = input.panels;
  return {
    timestamp: input.timestamp,
    appVersion: input.appVersion,
    pathname: input.pathname,
    error: describeError(input.error),
    componentStack: input.componentStack,
    viewport: input.viewport,
    panels: {
      enabled: input.panels.enabled,
      count: layout.groups.length,
      groups: layout.groups.map((group) => ({
        groupId: group.id,
        focused: group.id === layout.focusedGroupId,
        tabs: group.tabs.map((tab) => ({
          threadId: tab.threadRef.threadId,
          visible: tab.id === group.activeTabId,
        })),
      })),
    },
  };
}

export type CrashRecord = ReturnType<typeof buildCrashRecord>;

export function crashLogLine(record: CrashRecord): string {
  return `${CRASH_LOG_TAG} ${JSON.stringify(record)}`;
}
