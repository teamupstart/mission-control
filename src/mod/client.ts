import { DAEMON_PROTOCOL_CAPABILITIES, daemonHealthCompatibility } from "@shared/daemon-protocol.ts";
import {
  HomeDispatchInboxSchema,
  HomeDispatchLaunchContextSchema,
  type HomeDispatchLaunchContext,
  HomeDispatchResidentsSchema,
  HomeDispatchSendResultSchema,
  HomeDispatchTranscriptSchema,
  type HomeDispatchResidents,
  type HomeDispatchTranscript,
  HomeDispatchReceiptSchema,
  HomeSessionRegistrationAnswerSchema,
  HomeDispatchFixResultSchema,
  HomeDispatchLauncherChoicesResponseSchema,
  HomeDispatchLauncherReposResponseSchema,
  type HomeDispatchAnswerRequest,
  type HomeDispatchFixRequest,
  type HomeDispatchFixResult,
  type HomeDispatchInbox,
  type HomeDispatchLauncherChoicesResponse,
  type HomeDispatchLauncherReposResponse,
  type HomeDispatchReceipt,
  type HomeSessionRegistration,
  type HomeSessionRegistrationAnswer,
} from "@shared/home-dispatch.ts";
import { HomeDispatchRetroBandSchema, type HomeDispatchRetroBand } from "@shared/home-dispatch-retro-band.ts";
import { HomeDispatchRetroResultSchema, type HomeDispatchRetroResult, type RetroRequest } from "@shared/home-dispatch-retro.ts";
import {
  HomeDispatchWorkflowBandRunsSchema,
  HomeDispatchWorkflowBandViewSchema,
  type HomeDispatchWorkflowBandRuns,
  type HomeDispatchWorkflowBandView,
} from "@shared/home-dispatch-workflow-band.ts";
import type { RunRequest } from "@shared/home-dispatch-run.ts";
import { readRunStatus, type RunStatusReading } from "@shared/run-status-reading.ts";
import type { TaskKind } from "@shared/types.ts";
import type { CoreHost, ModFetchInit } from "./host.ts";

/** The client needs only `fetch`, so flows (P11) can pass any host that has it. */
type Fetcher = Pick<CoreHost, "fetch">;

/**
 * The mod's whole daemon surface (spec 7.10): `/api/health` and `/dispatch/*`, nothing else.
 * `src/mod/allowed-calls.json` lists the same two and the `mod-calls` smoke check and a unit
 * test fail when a path outside it appears anywhere under `src/mod/`.
 *
 * Every function answers a value and never throws: a daemon that is not running is ordinary
 * (the person may simply not have started it), so it is `down`, not an error.
 */

export const HEALTH_PATH = "/api/health";
export const SESSIONS_PATH = "/dispatch/sessions";
export const INBOX_PATH = "/dispatch/inbox";
export const ANSWERS_PATH = "/dispatch/answers";
export const RESIDENTS_PATH = "/dispatch/residents";
export const WORKFLOW_FIXES_PATH = "/dispatch/workflow-fixes";
export const WORKFLOW_RUNS_PATH = "/dispatch/workflow-runs";
export const RETROS_PATH = "/dispatch/retros";
export const taskPath = (taskId: string, tail: "transcript" | "send" | "launch-context" | "retro"): string => `/dispatch/tasks/${encodeURIComponent(taskId)}/${tail}`;

export type DaemonResult<T> =
  | { kind: "ok"; value: T }
  /** The headless-mode flag is off (or the daemon is too old to have the routes). Show nothing. */
  | { kind: "off" }
  /** Nothing answered, or what answered is not Mission Control. */
  | { kind: "down" }
  /** The token was refused; the person's token file changed or is unreadable. */
  | { kind: "unauthorized" }
  /**
   * Any other reply, including one this build cannot read. `message` is the daemon's own `error` text
   * when it sent one, and `code` its machine-readable reason (a workflow fix's `stale`, for one).
   */
  | { kind: "error"; status: number; message?: string; code?: string; fix?: string };

/** What `GET /api/health` says about the flag: the capability is listed only while it is on. */
export async function checkHealth(host: Fetcher): Promise<DaemonResult<null>> {
  let reply;
  try {
    reply = await host.fetch(HEALTH_PATH);
  } catch {
    return { kind: "down" };
  }
  if (reply.status !== 200) return { kind: "down" };
  let body: unknown;
  try {
    body = JSON.parse(reply.text);
  } catch {
    return { kind: "down" };
  }
  const verdict = daemonHealthCompatibility(body, DAEMON_PROTOCOL_CAPABILITIES.homeDispatch);
  if (verdict === "unreachable") return { kind: "down" };
  return verdict === "compatible" ? { kind: "ok", value: null } : { kind: "off" };
}

/**
 * Whether a daemon reply is the "flag is off" answer: while the headless-mode flag is off the whole
 * `/dispatch/*` group answers 404 `{ feature: "headless-mode" }`. The one definition of that contract,
 * used by every daemon call the mod makes (this file's and the flows'), so a missing route is never
 * read as the flag being off.
 */
export function isFlagOffAnswer(status: number, body: unknown): boolean {
  return status === 404 && body !== null && typeof body === "object" && (body as { feature?: unknown }).feature === "headless-mode";
}

/** The daemon's refusal text (`{ error }`), so a stale plan or a settled question can be told to the person. */
function refusalMessage(text: string): { message?: string; code?: string; fix?: string; featureOff?: true } {
  try {
    const body = JSON.parse(text) as { error?: unknown; code?: unknown; fix?: unknown; feature?: unknown };
    if (body.feature !== undefined) return { featureOff: true };
    return {
      ...(typeof body.error === "string" && body.error ? { message: body.error } : {}),
      ...(typeof body.code === "string" && body.code ? { code: body.code } : {}),
      ...(typeof body.fix === "string" && body.fix ? { fix: body.fix } : {}),
    };
  } catch {
    return {};
  }
}

function messageOf(text: string): { message?: string; code?: string; fix?: string } {
  const { message, code, fix } = refusalMessage(text);
  return { ...(message ? { message } : {}), ...(code ? { code } : {}), ...(fix ? { fix } : {}) };
}

async function call<T>(
  host: Fetcher,
  path: string,
  init: ModFetchInit,
  parse: (value: unknown) => T | null,
): Promise<DaemonResult<T>> {
  let reply;
  try {
    reply = await host.fetch(path, init);
  } catch {
    return { kind: "down" };
  }
  let body: unknown;
  try {
    body = JSON.parse(reply.text);
  } catch {
    body = undefined;
  }
  // Any other 404 (a route that is not there, a session the daemon forgot) is an error, not the flag being
  // off; the daemon's own refusal text, when it sent one, travels with it.
  if (reply.status === 404) return isFlagOffAnswer(reply.status, body) ? { kind: "off" } : { kind: "error", status: 404, ...messageOf(reply.text) };
  if (reply.status === 401) return { kind: "unauthorized" };
  if (reply.status !== 200) return { kind: "error", status: reply.status, ...messageOf(reply.text) };
  if (body === undefined) return { kind: "error", status: reply.status };
  const value = parse(body);
  return value === null ? { kind: "error", status: reply.status } : { kind: "ok", value };
}

export function registerSession(
  host: Fetcher,
  body: HomeSessionRegistration,
): Promise<DaemonResult<HomeSessionRegistrationAnswer>> {
  return call(host, SESSIONS_PATH, { method: "POST", body }, (v) => {
    const parsed = HomeSessionRegistrationAnswerSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

export function fetchInbox(
  host: Fetcher,
  query: { repoRoot: string | null; sessionId: string; fixContract?: string },
): Promise<DaemonResult<HomeDispatchInbox>> {
  const params = new URLSearchParams();
  if (query.repoRoot) params.set("repo", query.repoRoot);
  if (query.fixContract) params.set("fixContract", query.fixContract);
  params.set("session", query.sessionId);
  return call(host, `${INBOX_PATH}?${params.toString()}`, { method: "GET" }, (v) => {
    const parsed = HomeDispatchInboxSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `GET /dispatch/retros`: the retros worth running, those under way and the newest `history` finished ones, and the tasks `+ Any task` lists. */
export function fetchRetroBand(
  host: Fetcher,
  query: { repoRoot: string | null; sessionId: string; history: number },
): Promise<DaemonResult<HomeDispatchRetroBand>> {
  const params = new URLSearchParams();
  if (query.repoRoot) params.set("repo", query.repoRoot);
  params.set("session", query.sessionId);
  params.set("history", String(query.history));
  return call(host, `${RETROS_PATH}?${params.toString()}`, { method: "GET" }, (v) => {
    const parsed = HomeDispatchRetroBandSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `GET /dispatch/workflow-runs`: live bound sessions, open runs and the newest `history` finished runs. */
export function fetchWorkflowBandRuns(
  host: Fetcher,
  query: { repoRoot: string | null; sessionId: string; history: number },
): Promise<DaemonResult<HomeDispatchWorkflowBandRuns>> {
  const params = new URLSearchParams();
  if (query.repoRoot) params.set("repo", query.repoRoot);
  params.set("session", query.sessionId);
  params.set("history", String(query.history));
  return call(host, `${WORKFLOW_RUNS_PATH}?${params.toString()}`, { method: "GET" }, (v) => {
    const parsed = HomeDispatchWorkflowBandRunsSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `GET /dispatch/workflow-runs/{id}?session=&round=N`: one run's stages at one round, walked by the daemon. A `null` round walks the run's default round. */
export function fetchWorkflowBandView(
  host: Fetcher,
  query: { sessionId: string; runId: string; round: number | null },
): Promise<DaemonResult<HomeDispatchWorkflowBandView>> {
  const params = new URLSearchParams({ session: query.sessionId });
  if (query.round !== null) params.set("round", String(query.round));
  return call(host, `${WORKFLOW_RUNS_PATH}/${encodeURIComponent(query.runId)}?${params.toString()}`, { method: "GET" }, (v) => {
    const parsed = HomeDispatchWorkflowBandViewSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `POST /dispatch/answers`: the person's answer, approval or request for changes (7.8). */
export function postAnswer(host: Fetcher, body: HomeDispatchAnswerRequest): Promise<DaemonResult<HomeDispatchReceipt>> {
  return call(host, ANSWERS_PATH, { method: "POST", body }, (v) => {
    const parsed = HomeDispatchReceiptSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `GET /dispatch/residents` (7.24). A 404 or 501 is `error`: the route is off or not in this daemon yet. */
export function fetchResidents(host: Fetcher, query: { repoRoot: string | null; sessionId: string }): Promise<DaemonResult<HomeDispatchResidents>> {
  const params = new URLSearchParams();
  if (query.repoRoot) params.set("repo", query.repoRoot);
  params.set("session", query.sessionId);
  return call(host, `${RESIDENTS_PATH}?${params.toString()}`, { method: "GET" }, (v) => {
    const parsed = HomeDispatchResidentsSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `POST /dispatch/residents/{runId}/{run-now|pause|resume}`. */
export function postResidentAction(host: Fetcher, runId: string, action: string, caller: { sessionId: string; cwd: string }): Promise<DaemonResult<unknown>> {
  return call(host, `${RESIDENTS_PATH}/${encodeURIComponent(runId)}/${encodeURIComponent(action)}`, { method: "POST", body: caller }, (v) => v);
}

/**
 * `POST /dispatch/tasks/{taskId}/retro`: starts the task's retro. A refusal (404, 409, 500, 503) carries
 * the same body shape as an answer, with `ok: false` and a `message` to show, so both come back as a
 * value for the caller to word. A 404 that is not the flag-off answer, and any body this build cannot
 * read, is an `error`: the daemon is older than this mod and has no such route.
 */
export async function postRetro(host: Fetcher, taskId: string, request: RetroRequest = {}): Promise<DaemonResult<HomeDispatchRetroResult>> {
  let reply;
  try {
    reply = await host.fetch(taskPath(taskId, "retro"), { method: "POST", body: request });
  } catch {
    return { kind: "down" };
  }
  let body: unknown;
  try {
    body = JSON.parse(reply.text);
  } catch {
    body = undefined;
  }
  if (isFlagOffAnswer(reply.status, body)) return { kind: "off" };
  if (reply.status === 401) return { kind: "unauthorized" };
  const parsed = HomeDispatchRetroResultSchema.safeParse(body);
  if (parsed.success) return { kind: "ok", value: parsed.data };
  return { kind: "error", status: reply.status, ...messageOf(reply.text) };
}

/** `POST /dispatch/workflow-fixes`: runs one fix a blocked run's inbox item offered. The daemon decides everything; a refusal carries its `code`. */
export function postWorkflowFix(host: Fetcher, body: HomeDispatchFixRequest): Promise<DaemonResult<HomeDispatchFixResult>> {
  return call(host, WORKFLOW_FIXES_PATH, { method: "POST", body }, (v) => {
    const parsed = HomeDispatchFixResultSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `GET /dispatch/tasks/{taskId}/transcript?session=&since=` (7.23): what the chat view reads. */
export function fetchTranscript(host: Fetcher, query: { taskId: string; sessionId: string; since: number }): Promise<DaemonResult<HomeDispatchTranscript>> {
  const params = new URLSearchParams({ session: query.sessionId, since: String(query.since) });
  return call(host, `${taskPath(query.taskId, "transcript")}?${params.toString()}`, { method: "GET" }, (v) => {
    const parsed = HomeDispatchTranscriptSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `GET /dispatch/tasks/{taskId}/launch-context?session=`: what the task was given at launch, read once per follow. */
export function fetchLaunchContext(host: Fetcher, query: { taskId: string; sessionId: string }): Promise<DaemonResult<HomeDispatchLaunchContext>> {
  const params = new URLSearchParams({ session: query.sessionId });
  return call(host, `${taskPath(query.taskId, "launch-context")}?${params.toString()}`, { method: "GET" }, (v) => {
    const parsed = HomeDispatchLaunchContextSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `GET /dispatch/workers/{workerSessionId}/launch-context?session=`: the same sections, for a worker named by its session id. */
export function fetchWorkerLaunchContext(host: Fetcher, query: { workerSessionId: string; sessionId: string }): Promise<DaemonResult<HomeDispatchLaunchContext>> {
  const params = new URLSearchParams({ session: query.sessionId });
  const path = "/dispatch/workers/" + encodeURIComponent(query.workerSessionId) + "/launch-context?" + params.toString();
  return call(host, path, { method: "GET" }, (v) => {
    const parsed = HomeDispatchLaunchContextSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `POST /dispatch/tasks/{taskId}/send`: the person's words, unchanged, to the worker. */
export function postSend(host: Fetcher, taskId: string, body: { sessionId: string; text: string }): Promise<DaemonResult<{ ok: true; at: number }>> {
  return call(host, taskPath(taskId, "send"), { method: "POST", body }, (v) => {
    const parsed = HomeDispatchSendResultSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `POST /dispatch/launcher/repos`: the Repo step's current repository and its nearby checkouts. */
export function fetchLauncherRepos(host: Fetcher, body: { sessionId: string; cwd: string }): Promise<DaemonResult<HomeDispatchLauncherReposResponse>> {
  return call(host, "/dispatch/launcher/repos", { method: "POST", body }, (v) => {
    const parsed = HomeDispatchLauncherReposResponseSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `POST /dispatch/launcher/choices`: a kind's After work, Model and Effort choices. */
export function fetchLauncherChoices(host: Fetcher, body: { sessionId: string; kind: TaskKind }): Promise<DaemonResult<HomeDispatchLauncherChoicesResponse>> {
  return call(host, "/dispatch/launcher/choices", { method: "POST", body }, (v) => {
    const parsed = HomeDispatchLauncherChoicesResponseSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/**
 * What the launcher reads of a run's answer: the task's title, and whether it was saved to the backlog.
 * The full shape is `RunAnswerSchema`; the mod reads these two fields by hand so that schema (the whole
 * resolved plan) stays out of the bundle, which has a size cap.
 */
export interface RunReceipt {
  title: string;
  shelved: boolean;
  /** The task's id, kept to read its status. Never shown: a person is told the call sign or the title. */
  taskId: string;
  callSign?: string;
}

/**
 * `POST /dispatch/run`: creates the task the way `mctl run` does, attributed to the calling session. A
 * refusal is an `error` result carrying the daemon's sentence (`message`) and, for a trust refusal, `fix`.
 */
export function postRun(host: Fetcher, body: RunRequest, guard?: () => boolean): Promise<DaemonResult<RunReceipt>> {
  // `guard` is the host's last look before the request leaves: a session that ended while it read its token files nothing.
  return call(host, "/dispatch/run", { method: "POST", body, ...(guard ? { guard } : {}) }, (v) => {
    if (v === null || typeof v !== "object") return null;
    const answer = v as { task?: { id?: unknown; title?: unknown; callSign?: unknown }; shelved?: unknown };
    if (typeof answer.task?.id !== "string" || answer.task.id === "") return null;
    return {
      title: typeof answer.task.title === "string" ? answer.task.title : "",
      shelved: answer.shelved === true,
      taskId: answer.task.id,
      ...(typeof answer.task?.callSign === "string" && answer.task.callSign !== "" ? { callSign: answer.task.callSign } : {}),
    };
  });
}

/**
 * `POST /dispatch/launcher/trust`: one trust change. `grant-repo` trusts that repository only and never
 * turns Live delivery on; `enable-live` turns Live delivery on and trusts nothing. A guarded folder is
 * refused with the guard's sentence (`error` result, `message`).
 */
export function postLauncherTrust(
  host: Fetcher,
  body: { sessionId: string; op: "grant-repo"; repo: string } | { sessionId: string; op: "enable-live" },
  guard?: () => boolean,
): Promise<DaemonResult<{ liveEnabled: boolean }>> {
  // Read by hand, as the run receipt is: the full schema would add zod's weight to a size-capped bundle.
  return call(host, "/dispatch/launcher/trust", { method: "POST", body, ...(guard ? { guard } : {}) }, (v) => {
    if (v === null || typeof v !== "object") return null;
    const answer = v as { liveEnabled?: unknown };
    return typeof answer.liveEnabled === "boolean" ? { liveEnabled: answer.liveEnabled } : null;
  });
}

/** `GET /dispatch/runs/{taskId}`: where the launch stands, read with the shared bundle-safe decoder. */
export function fetchRunProgress(host: Fetcher, taskId: string): Promise<DaemonResult<RunStatusReading>> {
  return call(host, "/dispatch/runs/" + encodeURIComponent(taskId), { method: "GET" }, readRunStatus);
}
