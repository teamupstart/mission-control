import { isAbsolute } from "node:path";
import { probeFactorySession } from "../factory-sdk.ts";
import { resolveBinPath } from "../util/exec.ts";
import { readFactoryApiKey } from "./credentials.ts";

const STARTUP_ERRORS = {
  disabled: "Factory Droid preview is off.",
  "missing-cli": "Install Droid on the daemon host and make it available on its PATH.",
  "missing-key": "Create a private FACTORY_API_KEY file in the daemon state directory.",
  startup: "Factory Droid could not open, close, or resume a session.",
} as const;

export class FactoryStartupError extends Error {
  constructor(readonly code: keyof typeof STARTUP_ERRORS) {
    // Vendor diagnostics can contain child output, protocol metadata or credentials.
    super(STARTUP_ERRORS[code]);
    this.name = "FactoryStartupError";
  }
}

interface FactoryStartupOptions {
  enabled: boolean;
  stateDir: string;
  /** A private scratch home owned by the smoke runner. */
  home: string;
  cwd: string;
  binary?: string;
}

/** Internal package smoke seam; never called by Setup or dispatch. Sends no prompt. */
export async function runFactoryStartupCheck({ enabled, stateDir, home, cwd, binary = "droid" }: FactoryStartupOptions): Promise<void> {
  if (!enabled) throw new FactoryStartupError("disabled");
  const execPath = await resolveBinPath(binary);
  if (!execPath || !isAbsolute(execPath)) throw new FactoryStartupError("missing-cli");
  const apiKey = await readFactoryApiKey(stateDir);
  if (!apiKey) throw new FactoryStartupError("missing-key");

  try {
    await probeFactorySession({ executable: execPath, apiKey, home, cwd });
  } catch {
    throw new FactoryStartupError("startup");
  }
}
