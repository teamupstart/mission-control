import type { Page, TestInfo } from "@playwright/test";

/**
 * Safe failure metadata for a spec that fails only under load. It keeps request kinds, statuses,
 * failure codes and timing. It never keeps a request or response body, a header, or page text.
 */
export interface Trail {
  lines: string[];
}

export function recordTrail(page: Page, match: (path: string) => boolean): Trail {
  const trail: Trail = { lines: [] };
  const t0 = Date.now();
  const stamp = () => String(Date.now() - t0).padStart(6);
  const label = (method: string, url: string, body: () => unknown) => {
    const { pathname } = new URL(url);
    if (!match(pathname)) return undefined;
    let kind = "";
    try {
      const sent = body() as { kind?: unknown } | null;
      // Only a short token is kept, so a body that is not a form kind cannot reach the log.
      if (typeof sent?.kind === "string" && /^[a-z][a-z-]{0,39}$/.test(sent.kind)) kind = " kind=" + sent.kind;
    } catch { /* a body that is not JSON has no kind */ }
    return `${method} ${pathname}${kind}`;
  };
  page.on("request", request => {
    const text = label(request.method(), request.url(), () => request.postDataJSON());
    if (text) trail.lines.push(`+${stamp()}ms request  ${text}`);
  });
  page.on("response", response => {
    const request = response.request();
    const text = label(request.method(), response.url(), () => request.postDataJSON());
    if (text) trail.lines.push(`+${stamp()}ms response ${text} -> ${response.status()}`);
  });
  page.on("requestfailed", request => {
    const text = label(request.method(), request.url(), () => request.postDataJSON());
    if (text) trail.lines.push(`+${stamp()}ms failed   ${text} (${request.failure()?.errorText ?? "unknown"})`);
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
  } catch (error) { return { unreadable: (error as Error).message.slice(0, 80) }; } finally { clearTimeout(timer); }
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
