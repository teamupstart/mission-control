export function collectSchemaKeywords(node: unknown, set?: Set<string>): Set<string>;
export function sanitizeGeminiJsonSchema(node: unknown, isRoot?: boolean): unknown;
export function geminiSdkThinkingConfig(
  model: string,
  effort: string | null | undefined,
): { thinkingBudget: number } | { thinkingLevel: string } | undefined;

export interface AuditSealCheckInput {
  workloadId: string;
  attemptId: string;
  auditPath: string;
  sealPath: string;
}

export interface AuditSealCheckResult {
  ok: boolean;
  elapsedMs?: number;
  reason?: string;
  seal?: Record<string, unknown>;
  auditLineCount?: number;
  auditRecords?: Array<Record<string, unknown>>;
}

export function verifyAuditSeal(
  mcpLaunch: AuditSealCheckInput,
  timeoutMs?: number,
): Promise<AuditSealCheckResult>;

export function verifySdkMcpClient(
  root: string,
  repoFixture: { view: Record<string, unknown>; objectDirectory: string },
  gitBinary: string,
  deps?: { mcpBundle?: string; sealTimeoutMs?: number },
): Promise<{
  mcpTools: Array<Record<string, unknown>>;
  readOk: boolean;
  deniedPathCode: string;
  mcpSeal: AuditSealCheckResult;
}>;

export interface HandshakeDeps {
  locateAgy?: () => Promise<{ path: string } | null>;
  checkAgyVersion?: (binaryPath: string) => Promise<string>;
  runLoginStatus?: (
    binaryPath: string,
    cwd: string,
  ) => { status: number | null; stdout: string; stderr: string };
  agyArgsPrefix?: string[];
  postureDelayMs?: number;
  sealTimeoutMs?: number;
  realHome?: string;
}

export interface HandshakeOutcome {
  status: "HANDSHAKE_OK" | "BLOCKED";
  reason?: string;
  agyVersion: string | null;
  detail?: string;
  winningPostureName?: string;
  winningHome?: string | null;
  records: Array<Record<string, unknown>>;
  summary: Record<string, unknown>;
}

export function resolveHeadlessVerdict(
  agyHandshake: Pick<HandshakeOutcome, "status">,
  agyLive?: { ok: boolean } | null,
): "PASS" | "DEGRADED_WITH_FALLBACK" | "BLOCKED";

export function resolveProbeExitCode(input: {
  live: boolean;
  sdkVerdict: "PASS" | "DEGRADED_WITH_FALLBACK" | "BLOCKED";
  headlessVerdict: "PASS" | "DEGRADED_WITH_FALLBACK" | "BLOCKED";
  agyLive?: { ok: boolean } | null;
}): 0 | 1;

export function runAgyHandshakeAndTeardown(
  root: string,
  repoFixture: { view: Record<string, unknown>; objectDirectory: string },
  gitBinary: string,
  deps?: HandshakeDeps,
): Promise<HandshakeOutcome>;

export interface LivePermissionOutcome {
  ok: boolean;
  summary: {
    ok: boolean;
    modelUsed: string | null;
    modeVerified: boolean;
    workloadValid: boolean;
    workloadRepairUsed: boolean;
    unitValid: boolean;
    unitReplyBytes: number | null;
    mcpPermissionsApprovedCount: number;
    nonMcpPermissionsRejectedCount: number;
    observedBuiltins: Array<Record<string, unknown>>;
    confinementDenialExercised: boolean;
    confinementViolations: Array<Record<string, unknown>>;
    canaryLeaked: boolean;
    auditSealVerified: boolean;
    auditLineCount: number;
    successfulReadRecorded: boolean;
    closeOk: boolean;
    cleanExit: boolean;
    exitInfo: Record<string, unknown> | null;
  };
  records: Array<Record<string, unknown>>;
}

export function runAgyLivePermissionExchange(
  root: string,
  repoFixture: { view: Record<string, unknown>; objectDirectory: string },
  gitBinary: string,
  handshake: Pick<HandshakeOutcome, "winningHome">,
  requestedModel: string | null,
  deps?: Pick<HandshakeDeps, "locateAgy" | "agyArgsPrefix" | "postureDelayMs" | "sealTimeoutMs">,
): Promise<LivePermissionOutcome>;
