// Faults apply only to the fixture daemon's disposable snapshot store and named checkout.
const fs = require("node:fs");
const { join, sep } = require("node:path");
const { syncBuiltinESMExports } = require("node:module");

if (process.env.MISSION_HOME) {
  const root = fs.realpathSync(process.env.MISSION_HOME);
  const pending = join(root, "workflow-repositories", "pending") + sep;
  const marker = join(root, "capture-space-fault");
  const fault = path => String(path).startsWith(pending) && fs.existsSync(marker) && fs.readFileSync(marker, "utf8");
  const lstat = fs.promises.lstat;
  fs.promises.lstat = async (path, options) => {
    const stat = await lstat(path, options);
    // Simulate a worktree change between the held descriptor and closing path check.
    if (options?.bigint && fs.existsSync(marker) && fs.readFileSync(marker, "utf8") === "churn:" + String(path)) {
      stat.ctimeNs += 1n;
    }
    return stat;
  };
  const statfs = fs.statfsSync;
  fs.statfsSync = (path, ...args) => {
    const stat = statfs(path, ...args);
    if (fault(path) === "guard") stat.bavail = 1;
    return stat;
  };
  const writeFileSync = fs.writeFileSync;
  fs.writeFileSync = (path, ...args) => {
    if (String(path).endsWith("/promotion.tmp")) {
      const mode = fault(path);
      if (mode === "promote" || mode === "promote-io")
        throw Object.assign(new Error("private promotion details"), { code: mode === "promote" ? "ENOSPC" : "EIO" });
    }
    return writeFileSync(path, ...args);
  };
  const writeFile = fs.promises.writeFile;
  fs.promises.writeFile = async (path, data, options) => {
    const mode = String(path).endsWith("/manifest.tmp") && fault(path);
    if (mode === "io" || (mode && mode.startsWith("io-and-churn:"))) {
      if (mode !== "io") writeFileSync(marker, "churn:" + mode.slice("io-and-churn:".length));
      throw Object.assign(new Error("private I/O details"), { code: "EIO" });
    }
    if (mode === "write" || (mode && mode.startsWith("write-and-churn:"))) {
      await writeFile(path, "{", options);
      // Report the directory change only after the manifest write has begun.
      if (mode !== "write") writeFileSync(marker, "churn:" + mode.slice("write-and-churn:".length));
      throw Object.assign(new Error("private write details"), { code: "ENOSPC" });
    }
    return writeFile(path, data, options);
  };
  syncBuiltinESMExports();
}
