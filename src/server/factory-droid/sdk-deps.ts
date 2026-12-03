import { isAbsolute } from "node:path";
import { resolveBinPath } from "../util/exec.ts";
import { readFactoryApiKey } from "./credentials.ts";

const STARTUP_TIMEOUT_MS = 5000;

const STARTUP_ERRORS = {
  disabled: "Factory Droid preview is off.",
  "missing-cli": "Install Droid on the daemon host and make it available on its PATH.",
  "missing-key": "Create a private FACTORY_API_KEY file in the daemon state directory.",
  "transport-log-enabled": "Disable FACTORY_DROID_SDK_TRANSPORT_LOG before starting Droid through Mission Control.",
  "sdk-unavailable": "The bundled Factory Droid SDK could not be loaded.",
  "invalid-key": "Factory Droid rejected the API key.",
  "rate-or-quota": "Factory Droid reported a rate or quota limit.",
  timeout: "Factory Droid did not initialize in time.",
  startup: "Factory Droid could not start or close a session.",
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
  cwd: string;
  binary?: string;
}

/** Internal package smoke seam; never called by Setup or dispatch. Sends no prompt. */
export async function runFactoryStartupCheck({ enabled, stateDir, cwd, binary = "droid" }: FactoryStartupOptions): Promise<void> {
  if (!enabled) throw new FactoryStartupError("disabled");
  const execPath = await resolveBinPath(binary);
  if (!execPath || !isAbsolute(execPath)) throw new FactoryStartupError("missing-cli");
  const apiKey = await readFactoryApiKey(stateDir);
  if (!apiKey) throw new FactoryStartupError("missing-key");

  // The SDK's transport trace writes raw protocol bytes before observability redaction.
  const transportLog = process.env.FACTORY_DROID_SDK_TRANSPORT_LOG?.trim().toLowerCase() ?? "";
  if (!["", "0", "false", "off", "no"].includes(transportLog)) {
    throw new FactoryStartupError("transport-log-enabled");
  }
  const sdk = await import("@factory/droid-sdk/node").catch(() => {
    throw new FactoryStartupError("sdk-unavailable");
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STARTUP_TIMEOUT_MS);
  try {
    const session = await sdk.createSession({
      execPath, apiKey, cwd, abortSignal: controller.signal,
      autoRejectPermissionRequests: true, disableBuiltinSkills: true,
      observability: { logger: { log: () => {} } },
    });
    clearTimeout(timer);
    // SDK 0.11 bounds the close RPC to 30s, then closes the transport and reaps Droid
    // (stdin EOF, SIGTERM after 2s, SIGKILL after another 3s). The startup abort cannot
    // cancel close() once the SDK marks the session closed.
    await session.close();
  } catch (error) {
    if (controller.signal.aborted) throw new FactoryStartupError("timeout");
    if (error instanceof sdk.ProtocolError) {
      // Startup only exposes JSON-RPC metadata; never guess from free-form provider text.
      const { code, data } = error.metadata ?? {};
      const reason = data && typeof data === "object" && "reason" in data ? data.reason : null;
      if (code === sdk.JsonRpcErrorCode.AUTHENTICATION_ERROR || reason === "model_authentication_failed") {
        throw new FactoryStartupError("invalid-key");
      }
      if (reason === "model_rate_limited" || reason === "model_usage_exhausted") {
        throw new FactoryStartupError("rate-or-quota");
      }
    }
    throw new FactoryStartupError("startup");
  } finally {
    clearTimeout(timer);
  }
}
