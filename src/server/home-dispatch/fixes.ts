import type { Handler, Hono } from "hono";
import {
  HomeDispatchFixRequestSchema,
  type HomeDispatchFixRefusal,
  type HomeDispatchFixResult,
} from "@shared/home-dispatch.ts";
import type { WorkflowRunDetail } from "@shared/workflow.ts";
import { isRecoveryRequestOfRun, recoveryChoicesFor, type RecoveryChoice } from "@shared/workflow-recovery-moves.ts";
import type { Task } from "@shared/types.ts";
import { parseBody } from "../http-body.ts";
import { type WorkflowManager } from "../workflows/manager.ts";
import { isCliRequest, resolveCaller } from "./caller.ts";
import { runForTask, runsBySession, sameRepo, taskRepoRoots } from "./inbox.ts";
import { grantRange } from "./fix-offer.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// `POST /dispatch/workflow-fixes`: run one fix the inbox offered (`fix-offer.ts`). It calls the
// dashboard's own route in process, so a fix run here has exactly the dashboard's effect. This
// file decides only who may run what and how a refusal reads.

type AppHandler = (deps: HomeDispatchDeps, app: Hono) => Handler;

/**
 * Where the route reads the offer from. A seam so a test can offer a move no real run offers today
 * (one that asks for a typed phrase, or one the workflow then refuses); nothing else replaces it.
 */
export const fixOfferSource = { choicesFor: recoveryChoicesFor };

/** The event a fix run from a headless client leaves in the run's history. */
export const HEADLESS_FIX_EVENT = "headless_fix_run";

interface Refusal {
  status: 400 | 403 | 404 | 409 | 503;
  code: HomeDispatchFixRefusal;
  error: string;
}

const refuse = (status: Refusal["status"], code: HomeDispatchFixRefusal, error: string): { refusal: Refusal } =>
  ({ refusal: { status, code, error } });

const STALE = "This run has moved on since the fix was offered, so it was not run. Read the inbox again to see what it offers now.";

/** Whether a task belongs to the caller's repository: any repository it is made of is theirs. */
function inCallersRepository(task: Task, repoRoot: string | null): boolean {
  return taskRepoRoots(task).some((root) => sameRepo(repoRoot, root));
}

/** A fix that asks for a typed phrase runs only when that exact phrase arrives. */
export function phraseRefusal(
  confirmation: Pick<NonNullable<RecoveryChoice["confirmation"]>, "requirePhrase"> | null,
  typed: string | undefined,
): { refusal: Refusal } | null {
  const phrase = confirmation?.requirePhrase;
  if (phrase === undefined || typed === phrase) return null;
  return refuse(403, "phrase_required", `This fix needs the exact phrase "${phrase}" typed to confirm it. Nothing was changed.`);
}

/** A grant's count: the suggested one when the request names none, else a whole number in range. */
function grantCount(asked: unknown, detail: WorkflowRunDetail): number | { refusal: Refusal } {
  const { suggested, min, max } = grantRange(detail);
  if (asked === undefined) return suggested;
  if (typeof asked !== "number" || !Number.isInteger(asked) || asked < min || asked > max) {
    return refuse(400, "bad_count",
      `Rounds must be a whole number from ${min} to ${max}; this run's workflow limit leaves ${max}. Nothing was changed.`);
  }
  return asked;
}

/** What the first headless request for this id recorded: the fix, the task and the result it answered with. */
interface RecordedFix { fixId: string; taskId: string; rounds?: number; status: HomeDispatchFixResult["status"]; phase: string | null }

/**
 * The headless run of this request id, read back from the run's own history, or null when none
 * was recorded here (the id may still have been applied by another surface). A replay answers from
 * this record and never from the current offer or run state, which have moved on since.
 */
function recordedFix(manager: WorkflowManager, runId: string, requestId: string): RecordedFix | null {
  for (const event of manager.store.runEventsOfKind(runId, HEADLESS_FIX_EVENT)) {
    const body = event.payload;
    if (typeof body !== "object" || body === null || Array.isArray(body) || body.requestId !== requestId) continue;
    if (typeof body.fixId !== "string" || typeof body.taskId !== "string" || typeof body.status !== "string") continue;
    return {
      fixId: body.fixId, taskId: body.taskId, status: body.status as RecordedFix["status"],
      phase: typeof body.phase === "string" ? body.phase : null,
      ...(typeof body.rounds === "number" ? { rounds: body.rounds } : {}),
    };
  }
  return null;
}

type Answer = { refusal: Refusal } | { result: HomeDispatchFixResult };
const inFlight = new Map<string, Promise<Answer>>();

/**
 * One call at a time per request id. A repeat that arrives while the first is still applying (after
 * the dashboard route ran, before the headless record is written) waits for the first to finish and
 * then runs its own checks, so it replays from the record only if it is the same caller scope, task
 * and fix. The first's answer is never shared with it.
 */
async function runOnce(key: string, run: () => Promise<Answer>): Promise<Answer> {
  for (let running = inFlight.get(key); running; running = inFlight.get(key)) await running.catch(() => undefined);
  const started = run();
  inFlight.set(key, started);
  try {
    return await started;
  } finally {
    if (inFlight.get(key) === started) inFlight.delete(key);
  }
}

export const workflowFixHandler: AppHandler = (deps, app) => async (c) => {
  const parsed = await parseBody(c, HomeDispatchFixRequestSchema);
  if (!parsed.ok) return parsed.res;
  const body = parsed.data;
  // Before the caller is resolved: the command line names a repository, not a session, and is refused whatever it names.
  if (isCliRequest(c)) {
    return c.json({ code: "refused", error: "Workflow fixes are run from a session's inbox pane, not the command line." }, 403);
  }
  const outcome = await resolveCaller(deps, c, { sessionId: body.sessionId, cwd: body.cwd });
  if (!outcome.ok) return c.json({ code: "refused", error: outcome.error }, outcome.status);
  const { caller, sessionId } = outcome.resolved;
  if (sessionId === null) return c.json({ code: "refused", error: "A fix is run by a registered session." }, 403);
  const manager = deps.workflows;
  if (!manager) return c.json({ code: "refused", error: "The workflow manager is unavailable." }, 503);

  const answered = await runOnce(body.runId + ":" + body.requestId, decide);
  if ("refusal" in answered) {
    return c.json({ code: answered.refusal.code, error: answered.refusal.error }, answered.refusal.status);
  }
  return c.json(answered.result);

  async function decide(): Promise<{ refusal: Refusal } | { result: HomeDispatchFixResult }> {
    const task = deps.registry.getTask(body.taskId);
    if (!task) return refuse(404, "not_offered", "There is no such task.");
    // Only a task made of the calling session's own repository. The run is then matched to the
    // task the way the inbox does, so a client cannot pair a task it may reach with another run.
    if (!inCallersRepository(task, caller.repoRoot)) {
      return refuse(403, "outside_repository", "That task belongs to a different repository than this session, so its workflow cannot be fixed from here.");
    }
    const run = manager!.store.getRun(body.runId);
    if (!run) return refuse(404, "not_offered", "There is no such workflow run.");

    // A request this run already took is answered with what the first headless call did, before the
    // inbox's run selection or any offer is read: after a grant the run offers something else, and
    // another run may now win the task's inbox slot, and a repeat must be neither stale nor lost.
    if (manager!.runRecordedRequest(body.runId, body.requestId)) {
      const first = recordedFix(manager!, body.runId, body.requestId);
      // Applied by another surface (the dashboard, a session): this client did not run it.
      if (!first) return refuse(409, "stale", STALE);
      if (first.taskId !== body.taskId || first.fixId !== body.fixId
        || manager!.store.getBinding(run.bindingId)?.sessionId !== task.sessionId) {
        return refuse(409, "not_offered", "That request id already ran a different fix.");
      }
      return { result: {
        ok: true, fixId: first.fixId, runId: body.runId, idempotent: true,
        ...(first.rounds !== undefined ? { rounds: first.rounds } : {}), status: first.status, phase: first.phase,
      } };
    }

    const owned = task.sessionId ? runForTask(task, runsBySession(deps).get(task.sessionId)) : undefined;
    if (!owned || owned.id !== body.runId) {
      return refuse(404, "not_offered", "That workflow run does not belong to this task.");
    }
    const found = manager!.run(body.runId);
    if (found.kind !== "found") return refuse(404, "not_offered", "There is no such workflow run.");
    const detail = found.detail;

    const offer = fixOfferSource.choicesFor(detail);
    const choices = offer?.choices ?? [];
    const choice = choices.find((candidate) => candidate.id === body.fixId);
    const offeredRequest = (candidate: RecoveryChoice) => candidate.mode === "session" ? candidate.request.parameters.requestId : null;
    if (choice?.mode === "dashboard-only") {
      return refuse(403, "dashboard_only", `${choice.reason} Open the run in the dashboard to do it.`);
    }
    if (!choice || offeredRequest(choice) !== body.requestId) {
      // An id this daemon made for an earlier stop of this run is stale; anything else was never offered.
      const anotherOffered = choices.some((candidate) => offeredRequest(candidate) === body.requestId);
      const earlierStop = isRecoveryRequestOfRun(body.requestId, body.runId);
      return !anotherOffered && earlierStop
        ? refuse(409, "stale", STALE)
        : refuse(403, "not_offered", "That fix is not one this run offers. Read the inbox again to see its fixes.");
    }
    const unconfirmed = phraseRefusal(choice.confirmation, body.confirmPhrase);
    if (unconfirmed) return unconfirmed;
    const parameters: Record<string, unknown> = { ...choice.request.parameters };
    let rounds: number | undefined;
    if (choice.kind === "grant-rounds") {
      const count = grantCount(body.rounds, detail);
      if (typeof count !== "number") return count;
      rounds = count;
      parameters.rounds = count;
    }

    // The dashboard's own route, in process: the same handler, validation and idempotency.
    // Every typed recovery action is run-scoped (`RecoveryMoveRequest`), so its route is this one.
    const path = `/api/workflow-runs/${encodeURIComponent(choice.request.runId)}/${choice.request.action}`;
    const reply = await app.request(`http://localhost${path}`, {
      method: "POST",
      headers: { host: c.req.header("host") ?? "127.0.0.1", "content-type": "application/json" },
      body: JSON.stringify(parameters),
    });
    const replyBody = (await reply.json().catch(() => ({}))) as { error?: unknown; idempotent?: unknown };
    if (!reply.ok) {
      const reason = typeof replyBody.error === "string" ? replyBody.error : "The workflow refused the fix.";
      return refuse(reply.status === 404 ? 404 : 409, "refused", `${reason} Nothing was changed.`);
    }
    const idempotent = replyBody.idempotent === true;
    const after = manager!.run(body.runId);
    const result = resultOf(after.kind === "found" ? after.detail : detail, choice.id, idempotent, rounds);
    // The record carries the result, so a replay returns exactly this.
    if (!idempotent) {
      manager!.store.appendEvent(body.runId, HEADLESS_FIX_EVENT, {
        requestId: body.requestId,
        fixId: choice.id,
        taskId: body.taskId,
        surface: "headless",
        sessionId,
        status: result.status,
        phase: result.phase,
        ...(rounds !== undefined ? { rounds } : {}),
      });
    }
    return { result };
  }

  function resultOf(detail: WorkflowRunDetail, fixId: string, idempotent: boolean, rounds?: number): HomeDispatchFixResult {
    return {
      ok: true,
      fixId,
      runId: detail.run.id,
      idempotent,
      ...(rounds !== undefined ? { rounds } : {}),
      status: detail.run.status,
      phase: detail.run.currentPhase || null,
    };
  }
};
