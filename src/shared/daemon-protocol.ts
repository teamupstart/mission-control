/** An idle /events stream sends a named ping at this interval. */
export const EVENT_STREAM_HEARTBEAT_MS = 15_000;

/** Named SSE frame and /events query selector for the desktop tray. */
export const REPORT_COUNTS_EVENT = "report_counts";

/** Private Electron utility-process status for a completed timed shutdown. Standalone daemons exit zero. */
export const DAEMON_LIVE_DURATION_EXIT_CODE = 91;
/** Private utility-process status for a refused live duration configuration. */
export const DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE = 92;

/** Positive refusal before a prompt crossed its transport's write boundary. */
export const LIVE_RUN_DRAINING_CODE = "live_run_draining";

/**
 * Capabilities that let independently updated clients prove the daemon speaks the wire
 * contract they are about to use. Keep values append-only: an older client may inspect a
 * newer daemon, and an older daemon simply omits capabilities it does not understand.
 */
export const DAEMON_PROTOCOL_CAPABILITIES = {
  criterionMappedWorkflowEvidence: "criterion-mapped-workflow-evidence-v1",
  daemonExecutableEnvironment: "daemon-executable-environment-v1",
  multipleScoutReports: "multiple-scout-reports-v1",
  inboxScoutReports: "inbox-scout-reports-v1",
  explicitScoutFiles: "explicit-scout-files-v1",
  workflowCoverageMutations: "workflow-coverage-mutations-v1",
  /**
   * Headless mode's `/dispatch/*` routes. Unlike the others, `GET /api/health` lists it only
   * while the `headless-mode` flag is on (`advertisedDaemonCapabilities`).
   */
  homeDispatch: "home-dispatch-v1",
  /** The pane's Workflows and Residents tabs and chat. Listed with `homeDispatch`, so only while `headless-mode` is on. */
  homeDispatchPaneExtras: "home-dispatch-pane-extras-v1",
  trayReportCounts: "tray-report-counts-v1",
  /**
   * The daemon understands `MissionReport.counts.inbox`, the Inbox figures it computes. Listed
   * whatever the `inbox-title-bar` flag says: the flag decides whether `inbox` is present, and
   * the capability tells a daemon that omits it on purpose from one too old to send it.
   */
  inboxFigures: "inbox-figures",
  workflowEvidenceReplacements: "workflow-evidence-replacements-v1",
  workflowTextWithdrawals: "workflow-text-withdrawals-v1",
} as const;

export type DaemonProtocolCapability =
  (typeof DAEMON_PROTOCOL_CAPABILITIES)[keyof typeof DAEMON_PROTOCOL_CAPABILITIES];

/** The capabilities `GET /api/health` lists, given the flags that gate some of them. */
export function advertisedDaemonCapabilities(
  flags: { headlessMode: boolean },
): DaemonProtocolCapability[] {
  return Object.values(DAEMON_PROTOCOL_CAPABILITIES).filter((capability) => {
    // Both ride on headless mode: with it off, nothing under /dispatch answers at all.
    if (capability === DAEMON_PROTOCOL_CAPABILITIES.homeDispatch || capability === DAEMON_PROTOCOL_CAPABILITIES.homeDispatchPaneExtras) return flags.headlessMode;
    return true;
  });
}

export type DaemonCompatibility = "compatible" | "incompatible" | "unreachable";

export function daemonHealthCompatibility(
  value: unknown,
  capability: DaemonProtocolCapability,
): DaemonCompatibility {
  if (typeof value !== "object" || value === null) return "unreachable";
  const health = value as { service?: unknown; capabilities?: unknown };
  if (health.service !== "mission-control") return "unreachable";
  return Array.isArray(health.capabilities) && health.capabilities.includes(capability)
    ? "compatible"
    : "incompatible";
}

/** Browser-safe structural check for the unauthenticated loopback health response. */
export function daemonHealthSupports(
  value: unknown,
  capability: DaemonProtocolCapability,
): boolean {
  return daemonHealthCompatibility(value, capability) === "compatible";
}

/**
 * Whether `GET /api/health` says this daemon can ask the desktop shell to confirm a workflow
 * decision, which it can only do when the app started it (the private utility-process channel).
 * `null` means the response says nothing: an older daemon, an unreadable body or no answer. A
 * caller keeps its earlier behavior then, so only an explicit `false` ever changes what it does.
 */
export function daemonHealthWorkflowDecisionChannel(value: unknown): boolean | null {
  if (typeof value !== "object" || value === null) return null;
  const health = value as { service?: unknown; workflowDecisionChannel?: unknown };
  if (health.service !== "mission-control") return null;
  return typeof health.workflowDecisionChannel === "boolean" ? health.workflowDecisionChannel : null;
}

/** Whether a workflow-evidence request would be changed or rejected by the older wire shape. */
export function workflowEvidenceNeedsCriterionMappedCapability(input: {
  coverage?: readonly unknown[];
  commandOutputs?: readonly { exitCode: number }[];
}): boolean {
  return (input.coverage?.length ?? 0) > 0
    || (input.commandOutputs ?? []).some((item) => item.exitCode < 0);
}
