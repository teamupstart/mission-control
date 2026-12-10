import { readFile } from "node:fs/promises";
import { daemonBaseUrl, readDaemonToken } from "../mod/daemon-link.ts";
import { shapingReferences, type Shaper, type ShapingConfigView, type ShapingIntent, type TaskShaping } from "../shared/shaping.ts";
import type { TrustFetch } from "./trust.ts";

/**
 * The task shaping routes as `mctl` calls them: the same intents Settings > Task shaping sends,
 * with the operator's own daemon token. Nothing here decides what to register; the shapers setup
 * step does. See `docs/task-shaping.md#the-shaping-api`.
 */
export interface ShapingDeps {
  env: Readonly<Record<string, string | undefined>>;
  fetch: TrustFetch;
}

/** A refusal from the daemon, carrying its `error` code and the reason it gave, never a request body. */
export class ShapingRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
    this.name = "ShapingRequestError";
  }
}

/** What `GET /api/shaping` and `PUT /api/shaping` answer, as far as `mctl` reads it. */
export interface ShapingRead {
  config: ShapingConfigView;
}

/** What `POST /api/shaping/test` answers, as far as `mctl` reads it. */
export interface ShapingDryRun {
  summary: TaskShaping;
}

// A write waits for the daemon's folder scan; a dry run waits for the shaper itself, whose whole
// step is bounded at 10 s by default, so both get room past those budgets.
const WRITE_TIMEOUT_MS = 15_000;
const DRY_RUN_TIMEOUT_MS = 30_000;

async function call<T>(deps: ShapingDeps, method: "GET" | "PUT" | "POST", path: string, body: unknown, timeoutMs: number): Promise<T> {
  const token = await readDaemonToken(deps.env, (file) => readFile(file, "utf8"));
  const response = await deps.fetch(`${daemonBaseUrl(deps.env)}${path}`, {
    method,
    headers: { "x-harness-token": token, "x-harness-surface": "cli", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const refusal = (payload ?? {}) as { error?: unknown; reason?: unknown };
    const code = typeof refusal.error === "string" ? refusal.error : null;
    const reason = typeof refusal.reason === "string" ? refusal.reason : null;
    if (response.status === 404 && code !== "unknown_shaper") {
      throw new ShapingRequestError("task shaping is off in the daemon; the flag step turns it on", 404, code);
    }
    throw new ShapingRequestError(reason ?? code ?? `HTTP ${response.status}`, response.status, code);
  }
  return payload as T;
}

export const readShaping = (deps: ShapingDeps): Promise<ShapingRead> =>
  call(deps, "GET", "/api/shaping", undefined, WRITE_TIMEOUT_MS);

export const writeShaping = (deps: ShapingDeps, intent: ShapingIntent): Promise<ShapingRead> =>
  call(deps, "PUT", "/api/shaping", intent, WRITE_TIMEOUT_MS);

export const dryRunShaper = (
  deps: ShapingDeps,
  request: { id: string; repository: string; prompt?: string; expect?: string },
): Promise<ShapingDryRun> => call(deps, "POST", "/api/shaping/test", request, DRY_RUN_TIMEOUT_MS);

/** Whether any header the shaper sends references `{caller.user}`, which fails closed when none is declared. */
export function sendsCallerUser(shaper: Shaper): boolean {
  const transport = shaper.transport;
  const headers = transport.type === "http" ? transport.headers
    : transport.type === "mcp" && transport.server.type === "http" ? transport.server.headers : {};
  return Object.values(headers).some((value) => (shapingReferences(value) ?? []).includes("caller.user"));
}
