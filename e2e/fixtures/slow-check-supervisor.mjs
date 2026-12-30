import { CHECK_SUPERVISOR_MARKER } from "../../src/shared/owned-runtime.mjs";

// Hold only the isolated workflow supervisor before its readiness byte. The real
// daemon's deadline should kill it before it can launch the fake review command.
if (process.execArgv.some(arg => arg.startsWith(`// ${CHECK_SUPERVISOR_MARKER}`))) {
  await new Promise(resolve => setTimeout(resolve, 45_000));
}
