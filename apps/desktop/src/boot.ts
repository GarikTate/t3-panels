require("./compileCache.cjs");
if (process.versions.electron) {
  require("./state-backup-runtime.cjs").initializeBackups(require("electron"));
}
require("./main.cjs");
