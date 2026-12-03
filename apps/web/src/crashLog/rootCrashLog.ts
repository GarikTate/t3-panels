import { useEffect, type ErrorInfo } from "react";

import { APP_VERSION } from "../branding";
import { sessionPanelStore } from "../sessionPanels/store";
import { buildCrashRecord, crashLogLine } from "./crashRecord";

// V8 keeps 10 frames by default; an update-depth crash spends those inside React and the list.
// Loaded with the root route, so it applies before any crash is thrown.
if (Error.stackTraceLimit < 50) Error.stackTraceLimit = 50;

const componentStacks = new WeakMap<object, string>();
const recorded = new WeakSet<object>();

// The root route's onCatch. The router types it as (error) => void but passes React's ErrorInfo too;
// its error view never sees the component stack.
export function rememberComponentStack(error: Error, info?: ErrorInfo): void {
  if (typeof error === "object" && error !== null && info?.componentStack) {
    componentStacks.set(error, info.componentStack);
  }
}

function recordRootCrash(error: unknown, pathname: string): void {
  const key = typeof error === "object" && error !== null ? error : null;
  if (key) {
    if (recorded.has(key)) return;
    recorded.add(key);
  }
  const panels = sessionPanelStore.getState();
  const record = buildCrashRecord({
    error,
    componentStack: (key && componentStacks.get(key)) ?? null,
    pathname,
    appVersion: APP_VERSION,
    timestamp: new Date().toISOString(),
    viewport: {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
    },
    panels: { enabled: panels.enabled, layout: panels.layout },
  });
  console.error(crashLogLine(record));
}

export function useRecordRootCrash(error: unknown, pathname: string): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes to the console (desktop crash log); runs after componentDidCatch stored the component stack.
  useEffect(() => {
    recordRootCrash(error, pathname);
  }, [error, pathname]);
}
