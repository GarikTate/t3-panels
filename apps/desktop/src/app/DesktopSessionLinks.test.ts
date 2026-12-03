import { describe, expect, it, vi } from "vite-plus/test";
import { isSessionLink, registerSessionLinkProtocol } from "./DesktopSessionLinks.ts";

describe("fork session protocol adapter", () => {
  it("registers only the fork scheme and reports a failed registration", async () => {
    const schemes: string[] = [];
    await registerSessionLinkProtocol(
      { isPackaged: true, isDevelopment: false, platform: "win32" },
      {
        setAsDefaultProtocolClient: async (scheme) => {
          schemes.push(scheme);
          return true;
        },
      },
    );
    expect(schemes).toEqual(["archy-t3"]);
    await expect(
      registerSessionLinkProtocol(
        { isPackaged: true, isDevelopment: false, platform: "win32" },
        {
          setAsDefaultProtocolClient: async () => false,
        },
      ),
    ).rejects.toThrow("Could not register");
  });

  it.each([
    { isPackaged: false, isDevelopment: true, platform: "win32" },
    { isPackaged: false, isDevelopment: false, platform: "win32" },
    { isPackaged: true, isDevelopment: true, platform: "win32" },
    { isPackaged: true, isDevelopment: false, platform: "linux" },
    { isPackaged: true, isDevelopment: false, platform: "darwin" },
  ])("never registers a source development executable: %o", async (input) => {
    const setAsDefaultProtocolClient = vi.fn(async () => true);
    await registerSessionLinkProtocol(input, { setAsDefaultProtocolClient });
    expect(setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  it("claims malformed owned links for visible errors and leaves all official/auth namespaces alone", () => {
    expect(isSessionLink("archy-t3://v2/local/thread-1")).toBe(true);
    expect(isSessionLink("archy-t3:bad")).toBe(true);
    for (const href of [
      "claude://session",
      "t3-thread://v2/local/thread-1",
      "t3code://app/auth/callback",
      "t3code-dev://app/settings/providers",
      "file:///C:/work",
      "https://example.com",
    ]) {
      expect(isSessionLink(href)).toBe(false);
    }
  });
});
