// Fixed operator-facing text only. Vendor messages, data and stderr may carry secrets.
const diagnostics = {
  authentication: "Factory authentication failed. Check the API key or model provider credentials.",
  protocol: "Droid rejected the stream JSON-RPC request. Check CLI compatibility before retrying.",
  "rate-limit": "Factory rate limited the turn. Wait before retrying.",
  quota: "Factory or the model provider exhausted its quota. Check the account or workstream budget.",
  "frame-limit": "Droid exceeded the stream frame limit. The session was stopped without replaying work.",
  "mission-tools-refused": "Droid refused or lost the Mission Control tools. The session was stopped before any work was sent.",
  "mission-tools-delayed": "Droid did not finish connecting the Mission Control tools in time. The session was stopped before any work was sent.",
  "mission-tools-stale": "Droid reports a different Mission Control tool set than this launch approved. The session was stopped before any work was sent.",
  "turn-timeout": "The Factory turn timed out without a confirmed result. The session was stopped without replaying work.",
} as const;

/** The built bundle's own handshake could not vouch for the tools. A restore may retry when the cause is transient. */
export class FactoryMissionToolsError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = "FactoryMissionToolsError";
  }
}

export class FactoryDiagnostic extends Error {
  constructor(readonly code: keyof typeof diagnostics) {
    super(diagnostics[code]);
    this.name = "FactoryDiagnostic";
  }
}

export function factoryResponseDiagnostic(code: unknown): FactoryDiagnostic | undefined {
  switch (code) {
    case -32001: return new FactoryDiagnostic("authentication");
    case -32600:
    case -32601: return new FactoryDiagnostic("protocol");
    default: return undefined;
  }
}

export function factoryTurnFailure(reason: unknown): string {
  switch (reason) {
    case "model_authentication_failed": return diagnostics.authentication;
    case "model_rate_limited": return diagnostics["rate-limit"];
    case "model_usage_exhausted": return diagnostics.quota;
    default: return "Factory turn failed";
  }
}
