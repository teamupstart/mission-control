import type { Handler, Hono } from "hono";
import {
  HomeDispatchFixRequestSchema,
  SCOPED_STAGE_FIX_CONTRACT,
  SCOPED_STAGE_FIX_UPDATE,
  scopedStageFixNode,
  type HomeDispatchFixRefusal,
  type HomeDispatchFixResult,
} from "@shared/home-dispatch.ts";
import type { WorkflowRunDetail } from "@shared/workflow.ts";
import { isRecoveryRequestOfRun, type RecoveryChoice } from "@shared/workflow-recovery-moves.ts";
import type { Task } from "@shared/types.ts";
import { parseBody } from "../http-body.ts";
import { HEADLESS_FIX_EVENT, recoveryReceipt } from "../workflows/recovery-receipt.ts";
import { requireHomeSession } from "./sessions.ts";
import { isCliRequest, resolveCaller } from "./caller.ts";
import { runForTask, runsBySession, sameRepo, taskRepoRoots, workflowTask } from "./inbox.ts";
import { workflowItemId } from "@shared/home-dispatch-inbox.ts";
import { WorkflowActionRequestSchema, workflowActionPath } from "@shared/workflow-mcp.ts";
import { WORKFLOW_INBOX_CARDS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { grantRange, offeredMoves } from "./fix-offer.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// `POST /dispatch/workflow-fixes`: run one fix the inbox offered (`fix-offer.ts`). It calls the
// dashboard's own route in process, so a fix run here has exactly the dashboard's effect. This
// file decides only who may run what and how a refusal reads.

type AppHandler = (deps: HomeDispatchDeps, app: Hono) => Handler;

export { fixOfferSource } from "./fix-offer.ts";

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
    const cards = featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID);
    const run = manager!.store.getRun(body.runId);
    if (!run) return refuse(404, "not_offered", "There is no such workflow run.");
    const binding = manager!.store.getBinding(run.bindingId);
    const standalone = body.taskId === workflowItemId(run.id);
    const owner = (cards || standalone) && binding?.sessionId ? workflowTask(deps, binding.sessionId, run.startedAt) : undefined;
    const task = standalone ? owner : deps.registry.getTask(body.taskId);
    if (!task && !standalone) return refuse(404, "not_offered", "There is no such task.");
    // A run without a task can be reached only from its bound repository.
    if (task ? !inCallersRepository(task, caller.repoRoot) : !sameRepo(binding?.repoRoot || binding?.sessionRepoRoot || null, caller.repoRoot)) {
      return refuse(403, "outside_repository", "That task belongs to a different repository than this session, so its workflow cannot be fixed from here.");
    }

    const scopedNode = scopedStageFixNode(body.fixId);
    const scoped = scopedNode !== undefined;
    const repository = binding?.repoRoot || binding?.sessionRepoRoot || null;
    if (scoped && !sameRepo(repository, caller.repoRoot)) {
      return refuse(403, "outside_repository", "This exception belongs to a different repository.");
    }
    if (scoped && body.contract !== SCOPED_STAGE_FIX_CONTRACT) {
      return refuse(403, "client_update_required", SCOPED_STAGE_FIX_UPDATE);
    }
    const stageAuthorized = () => {
      if (!sessionId) return false;
      const current = requireHomeSession(deps, sessionId);
      return current.ok && sameRepo(current.session.repoRoot, repository);
    };
    if (scoped && body.rounds !== undefined) {
      return refuse(400, "bad_count", "This fix reserves the exact round and budget shown in the offer.");
    }
    const replay = scoped ? manager!.replayHeadlessStageException(run.id, body.requestId, scopedNode,
      () => (standalone || owner?.id === body.taskId) && stageAuthorized()) : null;
    if (replay) {
      if (!replay.ok) return refuse(409, "stale", STALE);
      return { result: { ok: true, fixId: body.fixId, runId: run.id, idempotent: true,
        status: run.status, phase: run.currentPhase, receipt: replay.value.receipt } };
    }

    // A request this run already took is answered with what the first headless call did, before the
    // inbox's run selection or any offer is read: after a grant the run offers something else, and
    // another run may now win the task's inbox slot, and a repeat must be neither stale nor lost.
    const receiptForRequest = recoveryReceipt(manager!.store, body.runId, body.requestId);
    if (receiptForRequest) {
      const first = receiptForRequest.headless;
      // Applied by another surface (the dashboard, a session): this client did not run it.
      if (!first) return refuse(409, "stale", STALE);
      if (first.taskId !== body.taskId || first.fixId !== body.fixId
        || (task && binding?.sessionId !== task.sessionId)) {
        return refuse(409, "not_offered", "That request id already ran a different fix.");
      }
      return { result: {
        ok: true, fixId: first.fixId, runId: body.runId, idempotent: true,
        ...(first.rounds !== undefined ? { rounds: first.rounds } : {}), status: first.status, phase: first.phase,
      } };
    }

    const owned = cards
      ? standalone || owner?.id === body.taskId
      : !standalone && task?.sessionId && runForTask(task, runsBySession(deps).get(task.sessionId))?.id === body.runId;
    if (!owned) {
      return refuse(404, "not_offered", "That workflow run does not belong to this task.");
    }
    const found = manager!.run(body.runId);
    if (found.kind !== "found") return refuse(404, "not_offered", "There is no such workflow run.");
    const detail = found.detail;
    const choices = offeredMoves(deps, detail, cards, body.contract);
    const choice = choices.find(({ fix }) => fix.id === body.fixId);
    if (choice && !choice.request) {
      return refuse(403, "dashboard_only", `${choice.fix.reason} Open the run in the dashboard to do it.`);
    }
    if (!choice?.request || choice.fix.requestId !== body.requestId) {
      if (scoped) return refuse(409, "stale", STALE);
      // An id this daemon made for an earlier stop of this run is stale; anything else was never offered.
      const anotherOffered = choices.some(({ fix }) => fix.requestId === body.requestId);
      const earlierStop = isRecoveryRequestOfRun(body.requestId, body.runId);
      return !anotherOffered && earlierStop
        ? refuse(409, "stale", STALE)
        : refuse(403, "not_offered", "That fix is not one this run offers. Read the inbox again to see its fixes.");
    }
    const unconfirmed = phraseRefusal(choice.fix.confirmation, body.confirmPhrase);
    if (unconfirmed) return unconfirmed;
    const parameters: Record<string, unknown> = { ...choice.request.parameters };
    let rounds: number | undefined;
    if (choice.fix.grant) {
      const count = grantCount(body.rounds, detail);
      if (typeof count !== "number") return count;
      rounds = count;
      parameters.rounds = count;
    }

    const request = choice.request;
    let path: string;
    if (request.action === "inbox-message") {
      path = workflowActionPath(request);
    } else {
      const action = WorkflowActionRequestSchema.safeParse({ ...request, parameters });
      if (!action.success) return refuse(409, "refused", "The workflow did not accept these fix parameters. Nothing was changed.");
      path = workflowActionPath(action.data);
    }
    const receipt = {
      requestId: body.requestId, fixId: choice.fix.id, taskId: body.taskId,
      surface: "headless", sessionId, ...(rounds !== undefined ? { rounds } : {}),
    };
    // The route spreads workflowOrigin only when it records a newly accepted mutation.
    // Snapshot the result at that point, so a retry after a lost response can replay the
    // original answer from the same event, even if the run has since moved on.
    let accepted: HomeDispatchFixResult | undefined;
    const reply = await app.request(`http://localhost${path}`, {
      method: "POST",
      headers: { host: c.req.header("host") ?? "127.0.0.1", "content-type": "application/json" },
      body: JSON.stringify(parameters),
    }, cards ? {
      ...(scoped ? { workflowAuthorized: stageAuthorized } : {}),
      workflowOrigin: {
        ...receipt, actor: "operator",
        get result() {
          accepted = resultOf(false);
          return { status: accepted.status, phase: accepted.phase };
        },
      },
    } : undefined);
    const replyBody = (await reply.json().catch(() => ({}))) as { error?: unknown; idempotent?: unknown };
    if (!reply.ok) {
      const reason = typeof replyBody.error === "string" ? replyBody.error : "The workflow refused the fix.";
      return refuse(reply.status === 404 ? 404 : 409, "refused", `${reason} Nothing was changed.`);
    }
    const idempotent = replyBody.idempotent === true;
    const result = accepted ?? resultOf(idempotent);
    if (scoped && "receipt" in replyBody && typeof replyBody.receipt === "string") result.receipt = replyBody.receipt;
    if (!cards && !idempotent) {
      manager!.store.appendEvent(body.runId, HEADLESS_FIX_EVENT, {
        ...receipt, status: result.status, phase: result.phase,
      });
    }
    return { result };

    function resultOf(idempotent: boolean): HomeDispatchFixResult {
      const current = manager!.store.getRunMetadata(body.runId) ?? detail.run;
      return {
        ok: true, fixId: body.fixId, runId: body.runId, idempotent,
        ...(rounds !== undefined ? { rounds } : {}),
        status: current.status, phase: current.currentPhase || null,
      };
    }
  }
};
