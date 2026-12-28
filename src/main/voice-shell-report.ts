import { setTimeout as delay } from "node:timers/promises";

/**
 * Per-attempt timeout for routine `/voice/shell-report` and push-to-talk key-down POSTs.
 * Sized to absorb transient 2-5 s daemon stalls while staying below `VOICE_SHELL_REPORT_LAPSE_MS`
 * (15 s) across one retry.
 */
export const SHELL_REPORT_TIMEOUT_MS = 7_000;
/** Bounded retry delays (ms) for routine and key-down shell reports on transient daemon stalls. */
export const SHELL_REPORT_RETRY_DELAYS_MS = [0, 300] as const;
/** Fast timeout and retry delays (ms) preserved for push-to-talk key-up edge delivery. */
export const KEY_UP_SHELL_REPORT_TIMEOUT_MS = 500;
export const KEY_UP_SHELL_REPORT_RETRY_DELAYS_MS = [0, 100, 250] as const;

export interface ShellReportPostResult {
  ok: boolean;
  status: number;
}

export function isRetryableShellReportFailure(response: ShellReportPostResult | undefined): boolean {
  if (!response) return true;
  return response.status === 408 || response.status === 429 || response.status >= 500;
}

export interface ShellReportRetryOptions<T> {
  /** Produces the payload for each attempt so routine retries carry fresh timestamps. */
  report(): T;
  post(report: T, signal: AbortSignal): Promise<ShellReportPostResult | undefined>;
  /** Stops retries immediately if the connection, hardware owner, mode, or edge changed. */
  shouldContinue(): boolean;
  lifetime: AbortSignal;
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface ShellReportDeliveryOutcome {
  accepted: boolean;
  /** False when the delivery was superseded or cancelled before reaching a terminal outcome. */
  relevant: boolean;
  status?: number;
}

/**
 * Delivers a `/voice/shell-report` with bounded timeout and retry backoff on transient daemon
 * stalls (timeouts, connection errors, HTTP 408/429/5xx). Non-retryable 4xx replies stop at once.
 */
export async function postShellReportWithRetry<T>(options: ShellReportRetryOptions<T>): Promise<ShellReportDeliveryOutcome> {
  const timeoutMs = options.timeoutMs ?? SHELL_REPORT_TIMEOUT_MS;
  const delays = options.retryDelaysMs ?? SHELL_REPORT_RETRY_DELAYS_MS;
  const wait = options.wait ?? (async (ms: number, signal: AbortSignal) => {
    try { await delay(ms, undefined, { signal }); }
    catch { /* Lifetime abort exits on the next shouldContinue check. */ }
  });
  let lastStatus: number | undefined;
  for (let i = 0; i < delays.length; i++) {
    const backoffMs = delays[i]!;
    if (backoffMs > 0) await wait(backoffMs, options.lifetime);
    if (options.lifetime.aborted || !options.shouldContinue()) return { accepted: false, relevant: false };
    const response = await options.post(
      options.report(),
      AbortSignal.any([options.lifetime, AbortSignal.timeout(timeoutMs)]),
    );
    if (options.lifetime.aborted || !options.shouldContinue()) return { accepted: false, relevant: false };
    if (response?.ok) return { accepted: true, relevant: true, status: response.status };
    lastStatus = response?.status;
    if (!isRetryableShellReportFailure(response)) break;
  }
  return { accepted: false, relevant: true, status: lastStatus };
}

/**
 * Delivers a push-to-talk edge report while reusing the captured edge object and timestamp across
 * retries. Key-down uses the routine stall-tolerant budget; key-up keeps its fast 500 ms /
 * [0, 100, 250] ms retry schedule so capture closes promptly without ending a newer hold.
 */
export function postEdgeShellReport<T extends { pushToTalk: boolean }>(
  edge: T,
  options: Omit<ShellReportRetryOptions<T>, "report" | "timeoutMs" | "retryDelaysMs">,
): Promise<ShellReportDeliveryOutcome> {
  if (edge.pushToTalk) {
    return postShellReportWithRetry({ ...options, report: () => edge });
  }
  return postShellReportWithRetry({
    ...options,
    report: () => edge,
    timeoutMs: KEY_UP_SHELL_REPORT_TIMEOUT_MS,
    retryDelaysMs: KEY_UP_SHELL_REPORT_RETRY_DELAYS_MS,
  });
}
