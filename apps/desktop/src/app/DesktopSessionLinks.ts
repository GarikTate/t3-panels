import { FORK_THREAD_LINK_PROTOCOL } from "@t3tools/shared/threadLinks";

/** Claim only the fork namespace; malformed owned links still get a visible activation error. */
export function isSessionLink(value: string): boolean {
  return value.toLowerCase().startsWith(`${FORK_THREAD_LINK_PROTOCOL}:`);
}

/** Source development requires the dev runner; never register Electron alone as its launcher. */
export async function registerSessionLinkProtocol(
  input: {
    readonly isPackaged: boolean;
    readonly isDevelopment: boolean;
    readonly platform: string;
  },
  platform: { readonly setAsDefaultProtocolClient: (scheme: string) => Promise<boolean> },
): Promise<void> {
  if (!input.isPackaged || input.isDevelopment || input.platform !== "win32") return;
  if (!(await platform.setAsDefaultProtocolClient(FORK_THREAD_LINK_PROTOCOL))) {
    throw new Error("Could not register the T3 Panels session-link handler.");
  }
}
