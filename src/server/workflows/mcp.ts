import { checkControlsEnabled, compactWorkflowRun, controllableChecks, offerCheckToggle, prioritizeCheck } from "./check-controls.ts";
import { projectInboxStageLedger, workflowStageLedgerEnabled } from "./stage-ledger.ts";
import { canMessage } from "@shared/pane.ts";
import { recoveryRoute } from "@shared/workflow-actions.ts";
import { recoveryReceipt } from "./recovery-receipt.ts";
import { mcpRecoveryOrigin } from "./recovery-move.ts";
import { redactUnverifiedForSession, redactUnverifiedResponse } from "./session-redaction.ts";
import type { Context, Hono } from "hono";
import type { z } from "zod";
import { SCOUT_SUBMISSION_CREDENTIAL_HEADER } from "@shared/harness-runtime.mjs";
import {
  ConfigureWorkflowCommandSchema,
  GetWorkflowRunSchema, ListWorkflowRunsSchema, ReadWorkflowCommandOutputMcpSchema,
  WorkflowMcpActionSchema,
  type WorkflowActionRequestSchema, workflowActionPath,
} from "@shared/workflow-mcp.ts";
import type { WorkflowBinding, WorkflowRunDetail, WorkflowRunPage, WorkflowRunSummary } from "@shared/workflow.ts";
import { HEADLESS_MODE_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID, WORKFLOW_SESSION_RECOVERY_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { isRecoveryRequestOfRun, recoveryChoicesFor, recoveryOfferIsStale, workflowAttentionMoves, type WorkflowAttentionMove } from "@shared/workflow-recovery-moves.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { checkToken } from "../auth.ts";
import { logEvent } from "../db.ts";
import { parseBody } from "../http-body.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import type { SessionGrantScope } from "@shared/residents.ts";
import { sessionControlCaller, sessionControlRequestHint } from "../session-control.ts";
import type { ConfigureRepositoryCommandInput, WorkflowCommandManager } from "./commands.ts";
import type { ReviewManager } from "../reviews.ts";
import { GRANT_OPERATOR_ONLY_ERROR, grantRecorded, operatorChoseGrant } from "./grant-authority.ts";
import type { WorkflowManager } from "./manager.ts";
import { decodeWorkflowRunCursor, encodeWorkflowRunCursor } from "./store.ts";

/**
 * Signed identity is mandatory for self-control too; caller IDs never come from arguments.
 * Exported for `workflow_library` (`library-mcp.ts`), which gates on the same two checks.
 */
export function callerFor(c: Context, registry: Registry) {
  if (!checkToken(c.req.header("x-harness-token"))) {
    return { response: c.json({ error: "unauthorized" }, 401) };
  }
  const caller = sessionControlCaller(registry, c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER));
  return caller ? { caller } : { response: c.json({ error: "A current signed session credential is required" }, 403) };
}

function ownsBinding(registry: Registry, caller: string, binding: WorkflowBinding | null): boolean {
  const session = registry.getSession(caller);
  return Boolean(session && binding?.sessionId === caller && binding.noteKey === noteKeyFor(session));
}

function actionIsOwned(
  manager: WorkflowManager, registry: Registry, caller: string,
  request: z.infer<typeof WorkflowActionRequestSchema>,
): boolean {
  if ("sessionId" in request) return request.sessionId === caller;
  if ("bindingId" in request) {
    return ownsBinding(registry, caller, manager.store.getBinding(request.bindingId))
      && (request.action !== "reattach" || request.parameters.sessionId === caller);
  }
  const delivery = "deliveryId" in request ? manager.store.getDelivery(request.deliveryId) : null;
  const run = manager.store.getRun("runId" in request ? request.runId : delivery?.runId ?? "");
  if (!run || !ownsBinding(registry, caller, manager.store.getBinding(run.bindingId))) return false;
  // Old packets retain their original destination after reattachment. They cannot be
  // acknowledged on behalf of that other conversation merely because the binding moved.
  return !("deliveryId" in request) || Boolean(delivery?.sessionId === caller
    && delivery.noteKey === noteKeyFor(registry.getSession(caller)!));
}

/**
 * Add `recoveryChoices` to a run read for a session, built by the same shared builder the
 * dashboard's moves come from. Absent with the preview flag off, and for a run that is not
 * stopped with a move on offer, so the read is unchanged there.
 */
async function withRecoveryChoices(response: Response, mayAct: boolean, control: boolean, registry: Registry, manager: WorkflowManager): Promise<Response> {
  // A read-only grant may see the run but not run its moves, so it is offered neither the
  // executable requests nor a question the operator could only answer into a denial.
  const legacy = featureEnabled(WORKFLOW_SESSION_RECOVERY_FLAG_ID);
  const cards = featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID);
  const ledgerEnabled = workflowStageLedgerEnabled();
  const offerChecks = control && checkControlsEnabled();
  if (!response.ok || (!offerChecks && ((!mayAct && !ledgerEnabled) || (!legacy && !cards)))) return response;
  const text = await response.text();
  const headers = { "content-type": response.headers.get("content-type") ?? "application/json" };
  try {
    const detail = JSON.parse(text) as WorkflowRunDetail;
    if (offerChecks) {
      const recovery = offerCheckToggle(manager, detail.summary);
      detail.summary.recovery = recovery;
      detail.run.recovery = recovery;
    }
    const choices = mayAct && legacy && recoveryChoicesFor(detail, cards, ledgerEnabled);
    const ledger = ledgerEnabled && projectInboxStageLedger(manager, detail, "session");
    const owner = detail.binding.sessionId && registry.getSession(detail.binding.sessionId);
    const moves = mayAct && cards && detail.summary.attention && workflowAttentionMoves(detail, {
      publishable: detail.summary.publishable ?? null, canMessage: !!owner && canMessage(owner),
      stageLedger: ledgerEnabled,
    }).map((move): WorkflowAttentionMove => move.request?.action === "skip-stage"
      ? { ...move, request: null, mode: "dashboard-only",
        reason: "Choose this scoped fix in the dashboard Inbox or a current registered session pane." }
      : move);
    return new Response(JSON.stringify({ ...detail, ...(choices && { recoveryChoices: choices }),
      ...(ledger && { stageLedger: ledger }), ...(moves && { attentionMoves: moves }) }), { status: response.status, headers });
  } catch {
    return new Response(text, { status: response.status, headers });
  }
}

const denied = (
  c: Context,
  caller: string | null = null,
  menuScope: (sessionId: string) => SessionGrantScope | null = () => "control",
) => {
  const hint = sessionControlRequestHint(caller, menuScope);
  return c.json({
    error: `Enable Control other sessions on the calling session to access another session's workflow${hint ? `.${hint}` : ""}`,
  }, 403);
};

/** What `list_workflow_runs` may ask for. `noteKey` keeps it to one conversation's runs. */
export type WorkflowRunFilter = Pick<z.infer<typeof ListWorkflowRunsSchema>, "status" | "workflowId" | "session"> & { noteKey?: string };

type RunPosition = { updatedAt: number; id: string };
/** Whether `a` comes before `b` in the list. */
const listedBefore = (a: RunPosition, b: RunPosition) => a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.id > b.id);

/** One page out of this engine's page and the other engine's runs. */
export function mergedPage(page: WorkflowRunPage, others: readonly WorkflowRunSummary[], cursor: RunPosition | null, limit: number): WorkflowRunPage {
  // This engine has more runs after `end`, so a run of the other engine from there on waits for the next page.
  const end = page.nextCursor ? decodeWorkflowRunCursor(page.nextCursor) : null;
  const here = others.filter((run) => (!cursor || listedBefore(cursor, run)) && (!end || listedBefore(run, end)));
  const all = [...page.items, ...here].sort((a, b) => listedBefore(a, b) ? -1 : 1);
  const items = all.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: all.length > limit && last ? encodeWorkflowRunCursor({ updatedAt: last.updatedAt, id: last.id }) : page.nextCursor };
}

/** The other engine's runs, behind the same tools. Each answers null for a run it doesn't have. */
export interface WorkflowRunsElsewhere {
  /** Its runs that match, newest change first, then by id: the order `list_workflow_runs` pages in. */
  matching(filter: WorkflowRunFilter): WorkflowRunSummary[];
  /** The conversation behind a run, a binding or a session this engine has. */
  ownerOf(named: { runId?: string; bindingId?: string; sessionId?: string; deliveryId?: string }): string | null;
  readForSession(runId: string): { noteKey: string; run: object } | null;
  commandOutput(input: z.infer<typeof ReadWorkflowCommandOutputMcpSchema>): { noteKey: string; page: object | null } | null;
  configurable(runId: string): { noteKey: string; target: Pick<ConfigureRepositoryCommandInput, "runs" | "run" | "binding"> } | null;
  configured(runId: string): void;
}

const V2_NEEDS_NO_ACTION = "This is a V2 workflow, and trigger_workflow_action isn't needed for it. "
  + "When your work is ready, or ready again, call submit_work: that starts the next round. "
  + "Mission Control retries what failed by itself and asks the operator about the rest.";

export function registerWorkflowMcpRoutes(
  app: Hono, registry: Registry, getManager: () => WorkflowManager | null,
  getCommands: () => WorkflowCommandManager | null = () => null,
  getReviews: () => ReviewManager | null = () => null,
  /** A run that isn't in this store, from the engine that has it, with the conversation it belongs to. */
  getElsewhere: () => WorkflowRunsElsewhere | null = () => null,
  /** Session-control scope for the calling session, used to tailor 403 guidance. */
  menuScope: (sessionId: string) => SessionGrantScope | null = () => "control",
): void {
  app.post("/mcp/workflows/list", async (c) => {
    const auth = callerFor(c, registry);
    if (auth.response) return auth.response;
    const parsed = await parseBody(c, ListWorkflowRunsSchema);
    if (!parsed.ok) return parsed.res;
    // Body parsing yields: revalidate the signed identity before reading any state.
    const current = callerFor(c, registry);
    if (current.response) return current.response;
    const manager = getManager();
    const elsewhere = getElsewhere();
    if (!manager && !elsewhere) return c.json({ error: "Workflow manager unavailable" }, 503);
    const cursor = parsed.data.cursor ? decodeWorkflowRunCursor(parsed.data.cursor) : null;
    if (parsed.data.cursor && !cursor) return c.json({ error: "cursor is invalid" }, 400);
    const caller = current.caller!;
    const owner = registry.sessionControlEnabled(caller, "read") ? undefined
      : { sessionId: caller, noteKey: noteKeyFor(registry.getSession(caller)!) };
    // Apply ownership in SQL before LIMIT/cursor selection. Recheck the
    // signed caller and current access after the worker releases its snapshot.
    const limit = parsed.data.limit ?? 50;
    const page: WorkflowRunPage = await manager?.runPage({ ...parsed.data, limit, cursor, owner }) ?? { items: [], nextCursor: null };
    const stillCurrent = callerFor(c, registry);
    if (stillCurrent.response) return stillCurrent.response;
    if (!registry.sessionControlEnabled(caller, "read")
      && (!owner || owner.noteKey !== noteKeyFor(registry.getSession(caller)!)
        || page.items.some(item => !ownsBinding(registry, caller, manager!.store.getBinding(item.bindingId))))) {
      return denied(c, caller, menuScope);
    }
    if (manager && checkControlsEnabled() && registry.sessionControlEnabled(caller)) {
      for (const item of page.items) item.recovery = offerCheckToggle(manager, item);
    }
    if (!elsewhere) return c.json(redactUnverifiedForSession(page));
    const { status, workflowId, session } = parsed.data;
    const others = elsewhere.matching({ status, workflowId, session, noteKey: owner?.noteKey });
    return c.json(redactUnverifiedForSession(mergedPage(page, others, cursor, limit)));
  });

  app.post("/mcp/workflows/read", async (c) => {
    const auth = callerFor(c, registry);
    if (auth.response) return auth.response;
    const parsed = await parseBody(c, GetWorkflowRunSchema);
    if (!parsed.ok) return parsed.res;
    const current = callerFor(c, registry);
    if (current.response) return current.response;
    const elsewhere = getElsewhere()?.readForSession(parsed.data.runId);
    if (elsewhere) {
      const own = elsewhere.noteKey === noteKeyFor(registry.getSession(current.caller!)!);
      return own || registry.sessionControlEnabled(current.caller!, "read") ? c.json(elsewhere.run) : denied(c, current.caller!, menuScope);
    }
    const manager = getManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const allowed = () => registry.sessionControlEnabled(current.caller!, "read") || ownsBinding(registry, current.caller!,
      manager.store.getBinding(manager.store.getRun(parsed.data.runId)?.bindingId ?? ""));
    if (!allowed()) return denied(c, current.caller!, menuScope);
    if (parsed.data.view === "compact") {
      if (!checkControlsEnabled()) return c.json({ code: "feature_disabled", error: "Enable Workflow check controls." }, 409);
      const compact = compactWorkflowRun(manager, parsed.data.runId, registry.sessionControlEnabled(current.caller!));
      return compact ? c.json(compact) : c.json({ code: "workflow_run_not_found", error: "No such workflow run" }, 404);
    }
    const response = await app.request(`http://localhost/api/workflow-runs/${encodeURIComponent(parsed.data.runId)}`, { headers: { host: "localhost" } });
    const stillCurrent = callerFor(c, registry);
    if (stillCurrent.response) return stillCurrent.response;
    if (!allowed()) return denied(c, current.caller!, menuScope);
    const caller = current.caller!;
    const mayAct = ownsBinding(registry, caller,
      manager.store.getBinding(manager.store.getRun(parsed.data.runId)?.bindingId ?? ""))
      || registry.sessionControlEnabled(caller);
    return withRecoveryChoices(await redactUnverifiedResponse(response), mayAct, registry.sessionControlEnabled(caller), registry, manager);
  });

  app.post("/mcp/workflows/read-command-output", async (c) => {
    const auth = callerFor(c, registry);
    if (auth.response) return auth.response;
    const parsed = await parseBody(c, ReadWorkflowCommandOutputMcpSchema);
    if (!parsed.ok) return parsed.res;
    const current = callerFor(c, registry);
    if (current.response) return current.response;
    const elsewhere = getElsewhere()?.commandOutput(parsed.data);
    if (elsewhere) {
      const own = elsewhere.noteKey === noteKeyFor(registry.getSession(current.caller!)!);
      if (!own && !registry.sessionControlEnabled(current.caller!, "read")) return denied(c, current.caller!, menuScope);
      return elsewhere.page ? c.json(elsewhere.page)
        : c.json({ code: "command_output_not_found", error: "No such retained Command output" }, 404);
    }
    const manager = getManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const allowed = () => registry.sessionControlEnabled(current.caller!, "read") || ownsBinding(
      registry,
      current.caller!,
      manager.store.getBinding(manager.store.getRun(parsed.data.runId)?.bindingId ?? ""),
    );
    if (!allowed()) return denied(c, current.caller!, menuScope);
    const query = new URLSearchParams({ audience: "session" });
    if (parsed.data.cursor) query.set("cursor", parsed.data.cursor);
    if (parsed.data.limit) query.set("limit", String(parsed.data.limit));
    const response = await app.request(
      `http://localhost/api/workflow-runs/${encodeURIComponent(parsed.data.runId)}`
      + `/attempts/${encodeURIComponent(parsed.data.attemptId)}`
      + `/command-output/${encodeURIComponent(parsed.data.artifactId)}`
      + (query.size > 0 ? `?${query}` : ""),
      { headers: { host: "localhost" } },
    );
    const stillCurrent = callerFor(c, registry);
    if (stillCurrent.response) return stillCurrent.response;
    return allowed() ? response : denied(c, current.caller!, menuScope);
  });

  /**
   * Set one slot's Command for the repository the caller's own run reviews.
   *
   * Own runs only, with no delegated path: this writes the operator's Command catalog, which
   * `control_session` is documented never to alter, so the Control other sessions grant does
   * not stretch to it. Identity and ownership are this route's; every rule about whether the
   * write may happen - operator confirmation included - and what it does to the run belongs
   * to `WorkflowCommandManager.configureRepositoryCommand`.
   */
  app.post("/mcp/workflows/configure-command", async (c) => {
    const auth = callerFor(c, registry);
    if (auth.response) return auth.response;
    const parsed = await parseBody(c, ConfigureWorkflowCommandSchema);
    if (!parsed.ok) return parsed.res;
    const current = callerFor(c, registry);
    if (current.response) return current.response;
    const manager = getManager();
    const commands = getCommands();
    const elsewhere = getElsewhere()?.configurable(parsed.data.runId);
    if (!commands || (!manager && !elsewhere)) return c.json({ error: "Workflow Command catalog unavailable" }, 503);
    const caller = current.caller!;
    const { runId, slot, command } = parsed.data;
    const run = elsewhere ? null : manager?.store.getRun(runId);
    const binding = run ? manager!.store.getBinding(run.bindingId) : null;
    const target = elsewhere ? elsewhere.target : run && binding ? { runs: manager!.store, run, binding } : null;
    const owned = elsewhere ? elsewhere.noteKey === noteKeyFor(registry.getSession(caller)!) : ownsBinding(registry, caller, binding);
    if (!target || !owned) {
      return c.json({ error: "Only the session that owns this workflow run can configure its Command" }, 403);
    }
    const reviews = getReviews();
    const result = commands.configureRepositoryCommand({
      ...target, slot, command, sessionId: caller, reviews: registry.reviewsFor(caller),
      requestConfirmation: reviews
        ? (card) => reviews.create(caller, "input", card.title, card.question, [card.decision]).id
        : undefined,
    });
    if (!result.ok) {
      const status = result.reason === "unconfirmed" ? 403 : result.reason === "not_found" ? 404 : 409;
      return c.json({
        error: result.message,
        code: result.reason,
        ...(result.confirmation ? { confirmation: result.confirmation } : {}),
        ...(result.confirmationReviewId ? { confirmationReviewId: result.confirmationReviewId } : {}),
      }, status);
    }
    logEvent(caller, Date.now(), "workflow_mcp_command_configured", { runId, slot, repoRoot: result.repoRoot });
    if (elsewhere) getElsewhere()?.configured(runId);
    return c.json({
      slot,
      repoRoot: result.repoRoot,
      command,
      revision: result.view.revision,
      forgivenRuns: result.forgiven,
      restoredRuns: result.restored,
      confirmationReviewId: result.confirmationReviewId,
      next: elsewhere ? "Call submit_work again, also when no files changed. The Command then runs in the next round."
        : "Resubmit the run with trigger_workflow_action resubmit; pass resubmitUnchanged: true when no files changed.",
    });
  });

  app.post("/mcp/workflows/act", async (c) => {
    const auth = callerFor(c, registry);
    if (auth.response) return auth.response;
    const parsed = await parseBody(c, WorkflowMcpActionSchema);
    if (!parsed.ok) return parsed.res;
    const current = callerFor(c, registry);
    if (current.response) return current.response;
    const { request } = parsed.data;
    const caller = current.caller!;
    const elsewhere = getElsewhere()?.ownerOf(request);
    if (elsewhere) {
      if (elsewhere !== noteKeyFor(registry.getSession(caller)!) && !registry.sessionControlEnabled(caller)) return denied(c, caller, menuScope);
      return c.json({ code: "not_for_v2", error: V2_NEEDS_NO_ACTION }, 409);
    }
    const manager = getManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const own = actionIsOwned(manager, registry, caller, request);
    if (!own && !registry.sessionControlEnabled(caller)) return denied(c, caller, menuScope);
    // A recovery request names the offer it was made under. If the run now offers something else
    // (a push changed the Inspector verdict), it is refused rather than run on a stale reading.
    const cards = featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID);
    const route = recoveryRoute(request.action);
    if (request.action === "skip-stage") {
      return c.json({ error: "Choose the scoped exception in the Inbox.", code: "operator_only" }, 403);
    }
    const toggleAllowed = () => {
      if (!workflowStageLedgerEnabled() || request.action !== "set-nodes-disabled" || !request.parameters.disabled) return true;
      if (!checkControlsEnabled() || !registry.sessionControlEnabled(caller)
        || request.parameters.requestId.startsWith("recovery-")) return false;
      const checks = controllableChecks(manager, manager.store.getRunMetadata(request.runId));
      if (request.parameters.nodeIds.every(id => checks.some(node => node.id === id))) return true;
      // The last skipped Command can complete the run before the caller sees the response.
      const saved = manager.store.requestHistory(request.runId, request.parameters.requestId)
        ?.filter(event => event.kind === "node_disabled").map(event => event.payload);
      return saved?.length === request.parameters.nodeIds.length && saved.every(payload =>
        !!payload && typeof payload === "object" && !Array.isArray(payload)
        && typeof payload.nodeId === "string" && request.parameters.nodeIds.includes(payload.nodeId));
    };
    if (request.action === "set-nodes-disabled" && !toggleAllowed()) {
      const error = isRecoveryRequestOfRun(request.parameters.requestId, request.runId)
        ? "Stage skips are unavailable in workflow Inbox recovery."
        : "Use Runs to disable nodes. MCP requires Workflow check controls, Control other sessions and only Commands on a capturing or running run.";
      return c.json({ code: "recovery_not_offered", error }, 409);
    }
    if (request.action === "retry" && request.parameters.moveToFront) {
      if (!registry.sessionControlEnabled(caller)) return denied(c, caller, menuScope);
      if (!checkControlsEnabled()) return c.json({ code: "feature_disabled", error: "Enable Workflow check controls." }, 409);
      const { requestId, nodeAttemptId } = request.parameters;
      const result = nodeAttemptId && !requestId.startsWith("recovery-")
        && prioritizeCheck(manager, request.runId, nodeAttemptId, requestId, mcpRecoveryOrigin(registry, caller));
      return result ? c.json(result) : c.json({ code: "check_not_overdue",
        error: "Choose a local Command behind another waiter with at least five minutes of eligible wait time. Read compact status again." }, 409);
    }
    if (route?.preview && !cards) {
      return c.json({ code: "feature_disabled", error: "Workflow attention is disabled." }, 409);
    }
    if ((cards || featureEnabled(WORKFLOW_SESSION_RECOVERY_FLAG_ID)) && "runId" in request
      && "requestId" in request.parameters && typeof request.parameters.requestId === "string"
      && request.parameters.requestId.startsWith("recovery-")) {
      const found = manager.run(request.runId);
      if (found.kind === "found" && recoveryOfferIsStale(found.detail, request.parameters.requestId, {
        accepted: !!recoveryReceipt(manager.store, request.runId, request.parameters.requestId, route?.receipt),
        action: cards ? request.action : undefined,
        stageLedger: workflowStageLedgerEnabled(),
      })) {
        const refusal = found.detail.summary.recovery?.retryRefusal;
        if (request.action === "retry" && refusal) {
          manager.refuseStaleDeliveryRetry(request.runId, request.parameters.requestId, refusal);
          return c.json({ error: refusal, code: "recovery_offer_stale" }, 409);
        }
        return c.json({ error: "Already handled: the run no longer offers this move. Read it again with get_workflow_run.",
          code: "recovery_offer_stale" }, 409);
      }
    }
    // Repair rounds are the operator's to give, on a run the caller owns or controls alike. A
    // session runs a grant only when the operator picked exactly it in a recovery question; a
    // replay of a grant the run already recorded changes nothing, so it passes.
    if (featureEnabled(HEADLESS_MODE_FLAG_ID) && request.action === "grant-rounds") {
      const found = manager.run(request.runId);
      const binding = manager.store.getBinding(manager.store.getRun(request.runId)?.bindingId ?? "");
      const chosen = found.kind === "found" && featureEnabled(WORKFLOW_SESSION_RECOVERY_FLAG_ID)
        && operatorChoseGrant(found.detail, request,
          [...registry.reviewsFor(caller), ...(binding?.sessionId ? registry.reviewsFor(binding.sessionId) : [])]);
      if (!chosen && !grantRecorded(manager.store.listEvents(request.runId), request.parameters.requestId)) {
        logEvent(caller, Date.now(), "workflow_mcp_action", {
          controller: caller, action: request.action, delegated: !own, status: 403,
        });
        return c.json({ error: GRANT_OPERATOR_ONLY_ERROR, code: "grant_operator_only" }, 403);
      }
    }
    const response = await app.request(`http://localhost${workflowActionPath(request)}`, {
      method: "POST", headers: { host: "localhost", "content-type": "application/json",
        "x-mission-operation-surface": "mcp", "x-mission-operation-actor": "agent" },
      body: JSON.stringify(request.parameters),
    }, {
      workflowOrigin: cards || request.action === "reattach" ? mcpRecoveryOrigin(registry, caller) : undefined,
      workflowAuthorized: () => callerFor(c, registry).caller === caller && toggleAllowed()
        && (actionIsOwned(manager, registry, caller, request) || registry.sessionControlEnabled(caller)),
    });
    logEvent(caller, Date.now(), "workflow_mcp_action", {
      controller: caller, action: request.action, delegated: !own, status: response.status,
    });
    return response;
  });
}
