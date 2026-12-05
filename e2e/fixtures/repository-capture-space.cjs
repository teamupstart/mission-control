// Faults apply only to writes in this fixture daemon's disposable snapshot store.
const fs = require("node:fs");
const { join, sep } = require("node:path");
const { syncBuiltinESMExports } = require("node:module");

if (process.env.MISSION_HOME) {
  const root = fs.realpathSync(process.env.MISSION_HOME);
  const pending = join(root, "workflow-repositories", "pending") + sep;
  const marker = join(root, "capture-space-fault");
  const fault = path => String(path).startsWith(pending) && fs.existsSync(marker) && fs.readFileSync(marker, "utf8");
  const statfs = fs.statfsSync;
  fs.statfsSync = (path, ...args) => {
    const stat = statfs(path, ...args);
    if (fault(path) === "guard") stat.bavail = 1;
    return stat;
  };
  const writeFileSync = fs.writeFileSync;
  fs.writeFileSync = (path, ...args) => {
    if (String(path).endsWith("/promotion.tmp") && fault(path) === "promote")
      throw Object.assign(new Error("private promotion details"), { code: "ENOSPC" });
    return writeFileSync(path, ...args);
  };
  const writeFile = fs.promises.writeFile;
  fs.promises.writeFile = async (path, data, options) => {
    const mode = String(path).endsWith("/manifest.tmp") && fault(path);
    if (mode === "io") throw Object.assign(new Error("private I/O details"), { code: "EIO" });
    if (mode === "write") {
      await writeFile(path, "{", options);
      throw Object.assign(new Error("private write details"), { code: "ENOSPC" });
    }
    return writeFile(path, data, options);
  };
  syncBuiltinESMExports();
}
