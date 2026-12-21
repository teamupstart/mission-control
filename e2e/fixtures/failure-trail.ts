import type { Page, Request, TestInfo } from "@playwright/test";

/**
 * Safe failure metadata for a spec that fails only under load. It keeps request kinds, statuses,
 * failure codes and timing. It never keeps a request or response body, a header, or page text.
 */
export interface Trail {
  lines: string[];
  /** Use only test-authored labels, never strings from the page or a request. */
  mark(label: string): void;
}

export function createTrail(): Trail {
  const lines: string[] = [];
  const started = performance.now();
  return { lines, mark(label) {
    if (lines.length === 96) lines.shift();
    lines.push(`+${Math.round(performance.now() - started)}ms ${label}`);
  } };
}

const KNOWN_FAILURES = new Set([
  "net::ERR_ABORTED", "net::ERR_FAILED", "net::ERR_TIMED_OUT", "net::ERR_CONNECTION_REFUSED",
  "net::ERR_CONNECTION_RESET", "net::ERR_CONNECTION_CLOSED", "net::ERR_BLOCKED_BY_CLIENT",
]);

/** Record only exact, test-supplied routes and action names; null opts out of reading a body. */
export function recordTrail(page: Page, paths: ReadonlyMap<string, ReadonlySet<string> | null>): Trail {
  const trail = createTrail();
  const labels = new WeakMap<Request, string>();
  let sequence = 0;
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    const kinds = paths.get(pathname);
    if (kinds === undefined) return;
    const verb = request.method();
    const method = verb === "GET" || verb === "POST" ? verb : "other-method";
    let kind = "";
    if (kinds && method === "POST") {
      try {
        const sent = request.postDataJSON() as { kind?: unknown } | null;
        kind = ` kind=${typeof sent?.kind === "string" && kinds.has(sent.kind) ? sent.kind : "unknown"}`;
      } catch { kind = " kind=unreadable"; }
    }
    const label = `#${++sequence} ${method} ${pathname}${kind}`;
    labels.set(request, label);
    trail.mark(`request ${label}`);
  });
  page.on("response", response => {
    const label = labels.get(response.request());
    if (label) trail.mark(`response ${label} -> ${response.status()}`);
  });
  page.on("requestfailed", request => {
    const label = labels.get(request);
    if (!label) return;
    const code = request.failure()?.errorText;
    trail.mark(`failed ${label} (${code && KNOWN_FAILURES.has(code) ? code : "unknown"})`);
  });
  return trail;
}

const READ_LIMIT_MS = 5_000;

/** Reads page state for a failure report without letting a closed or busy page hold up teardown. */
export async function readWithin<T>(read: () => Promise<T>): Promise<T | { unreadable: string }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), READ_LIMIT_MS); }),
    ]);
  } catch { return { unreadable: "page state unavailable" }; } finally { clearTimeout(timer); }
}

export async function attachTrail(testInfo: TestInfo, name: string, trail: Trail, extra: () => Promise<unknown>) {
  if (testInfo.status === testInfo.expectedStatus) return;
  try {
    const body = JSON.stringify({ state: await readWithin(extra), traffic: trail.lines }, null, 2);
    await testInfo.attach(name, { body, contentType: "application/json" });
    console.log(`FAILURE TRAIL ${name} (${testInfo.title})\n${body}`);
  } catch { /* the original failure is the report */ }
}

/** Rethrows a failed check with a small state summary added, so the original assertion stays. */
export async function withState<T>(check: () => Promise<T>, state: () => unknown): Promise<T> {
  try { return await check(); } catch (error) {
    const failure = error as Error;
    try { failure.message += "\nState at failure: " + JSON.stringify(state()); } catch { /* keep the original message */ }
    throw failure;
  }
}
