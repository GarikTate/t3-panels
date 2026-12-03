// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

vi.mock("node:module", () => ({ enableCompileCache: vi.fn() }));
vi.mock("../../../scripts/lib/server-compile-cache.ts", () => ({
  enablePreparedServerCache: vi.fn(() => false),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
});

it.each(["0", "1"])("keeps Electron node mode %s cache separate from official T3", async (mode) => {
  vi.stubEnv("APPIMAGE", "");
  vi.stubEnv("ELECTRON_RUN_AS_NODE", mode);
  vi.stubEnv("XDG_CACHE_HOME", NodeOS.tmpdir());
  await import("./compileCache.ts");
  const directory = NodePath.join(NodeOS.tmpdir(), "t3-panels", "compile-cache");
  expect(NodeModule.enableCompileCache).toHaveBeenCalledWith(directory);
  if (mode === "1") {
    expect(enablePreparedServerCache).toHaveBeenCalledWith(process.argv[1] ?? "", directory);
  }
});
