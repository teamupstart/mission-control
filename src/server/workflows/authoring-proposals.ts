// Human-approved workflow library writes (Phase 4 of docs/plans/mcp-workflow-authoring/).
//
// Four `workflow_library` writes reach live consumers and so wait for a person: publishing a
// version (optionally moving the requester's own binding to it), changing a built-in's repair
// round limits, editing a Persona something uses, and editing or resetting Grill. A request is
// stored here beside a review card the daemon raises and words itself, and returns at once. Only a
// person's answer applies it, inside the transaction that settles the card, and only to the state
// the card showed: every re-check a direct write would make runs again first, and a mismatch
// settles `stale` and writes nothing. The pattern is the resident instruction proposals'
// (`src/server/residents/instruction-changes.ts`).
//
// The apply calls the same manager method the Library's own route calls, inside a hold
// (`post-commit.ts`): the manager's rules and revision checks run unchanged, and its upsert events,
// summary refresh and a rebind's check stops run only after the card's transaction commits.
// Every outcome leaves one `workflow_library_write` audit event (C7) under the requester's
// session id, written in the same transaction as the outcome it records.
import type {
  PlanDecisionAnswer,
  ReviewActor,
  ReviewItem,
  Session,
} from "@shared/types.ts";
import type {
  WorkflowBinding,
  WorkflowJudgeRepairPolicy,
  WorkflowPublishedBy,
} from "@shared/workflow.ts";
import {
  WORKFLOW_AUTHORING_APPLY,
  WORKFLOW_AUTHORING_DECISION,
  WORKFLOW_AUTHORING_DECLINE,
  cardName,
  quotedForCard,
  type WorkflowAuthoringKind,
  type WorkflowAuthoringOutcome,
  type WorkflowAuthoringStatus,
} from "@shared/workflow-authoring-cards.ts";
import {
  WORKFLOW_LIBRARY_ACTIONS,
  type WorkflowLibraryTargetKind,
  type WorkflowLibraryWriteOperation,
  type WorkflowLibraryWriteOutcome,
} from "@shared/workflow-library-mcp.ts";
import { openDb } from "../db.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import type { ReviewAction, ReviewManager } from "../reviews.ts";
import { logLibraryWrite } from "./library-audit.ts";
import type { WorkflowManager } from "./manager.ts";
import type { PersonaManager, PersonaUses } from "./personas.ts";
import { holdingEffects } from "./post-commit.ts";
import type { SessionActionManager } from "./session-actions.ts";
import { recordWorkflowLibraryAction } from "../telemetry/workflow-actions.ts";

// --- Payloads -------------------------------------------------------------------------------
// Everything a card shows and its apply needs, recorded when the request was made. The card is
// rendered from this alone, so what the operator approved is exactly what is stored.

export interface PublishPayload {
  workflowId: string;
  /** The requesting session's name when it asked, for the attribution if it has gone since. */
  requesterName: string;
  workflowName: string;
  expectedDraftRevision: number;
  /** The version the apply inserts. Re-checked: another publish first makes the card stale. */
  version: number;
  fingerprint: string;
  /** The version this one follows, for the change summary's heading. Null for a first version. */
  previousVersion: number | null;
  /** `summarizeWorkflowChange` against the current version. Names inside are session-written. */
  changeLines: string[];
  /** The draft's warnings, as `validate` reports them. */
  warnings: string[];
  impact: {
    /** Task kind labels whose dispatch default names this workflow. */
    kindDefaults: string[];
    /** Active bindings that stay on an older version of this workflow. */
    olderBindings: number;
    /** Whether the requesting session is bound to this workflow now. */
    requesterBound: boolean;
  };
  /** Set by `rebindMyBinding`: the requester's active binding, recorded when it asked. */
  rebind: { bindingId: string; noteKey: string; fromVersion: number } | null;
}

export interface RoundLimitPayload {
  workflowId: string;
  workflowName: string;
  current: { maxRepairRounds: number; judgeRepairPolicy: WorkflowJudgeRepairPolicy | null };
  /** As the round-limit route takes it: null puts a value back on what ships. */
  proposed: { maxRepairRounds: number | null; judgeRepairPolicy?: WorkflowJudgeRepairPolicy | null };
  shipped: { maxRepairRounds: number | null; judgeRepairPolicy: WorkflowJudgeRepairPolicy | null };
}

export type PersonaEditOperation = "update_persona" | "archive_persona" | "set_persona_repository_access";
export interface PersonaEditPayload {
  personaId: string;
  personaName: string;
  operation: PersonaEditOperation;
  /** The manager's input for `operation`, revision token included. */
  input: Record<string, unknown>;
  uses: PersonaUses;
  /** Field names this edit changes, for the card. */
  changedFields: string[];
  /** Each changed field but the guidance as `field: old → new`, which the card quotes. */
  fieldChanges?: string[];
  /** A line diff of the guidance, when the edit changes it. */
  guidanceDiff: string | null;
}

export type GrillEditOperation = "update_session_action" | "reset_session_action";
export interface GrillEditPayload {
  sessionActionId: string;
  actionName: string;
  operation: GrillEditOperation;
  input: Record<string, unknown>;
  changedFields: string[];
  /** Each changed field but the instruction as `field: old → new`, which the card quotes. */
  fieldChanges?: string[];
  instructionDiff: string;
}

export type ProposalPayload =
  | { kind: "publish"; payload: PublishPayload }
  | { kind: "round_limit"; payload: RoundLimitPayload }
  | { kind: "persona_edit"; payload: PersonaEditPayload }
  | { kind: "grill_edit"; payload: GrillEditPayload };

/** The library operation each kind's audit events and telemetry action name. */
function operationOf(proposal: ProposalPayload): WorkflowLibraryWriteOperation {
  switch (proposal.kind) {
    case "publish": return "request_publish";
    case "round_limit": return "request_round_limit";
    case "persona_edit": return proposal.payload.operation;
    case "grill_edit": return proposal.payload.operation;
  }
}

const TARGET_KIND: Record<WorkflowAuthoringKind, WorkflowLibraryTargetKind> = {
  publish: "workflow",
  round_limit: "workflow",
  persona_edit: "persona",
  grill_edit: "session_action",
};

// --- The card -------------------------------------------------------------------------------

export interface AuthoringCard {
  title: string;
  question: string;
  body: string;
  applyLabel: string;
  declineLabel: string;
}

function rounds(value: number | null, shipped: number | null): string {
  return value === null ? `the shipped default${shipped === null ? "" : ` (${shipped})`}` : String(value);
}

function judgePolicy(policy: WorkflowJudgeRepairPolicy | null | undefined): string {
  if (!policy) return "the shipped default";
  return `${policy.maxRounds} round${policy.maxRounds === 1 ? "" : "s"} per judge, then ${policy.exhaustion}`;
}

/** A Persona or Grill card's changed fields: each old → new value, quoted, or only their names. */
function fieldLines(changedFields: string[], fieldChanges: string[] | undefined): string[] {
  if (fieldChanges?.length) return ["**Changed fields:**", quotedForCard(fieldChanges.join("\n"))];
  const named = changedFields.filter((field) => field !== "guidanceMarkdown" && field !== "promptMarkdown");
  return named.length ? [`Fields changed: ${named.join(", ")}.`] : [];
}

/**
 * The card for a stored proposal, in the daemon's words. Every session-written value is either a
 * name (one line, clipped, Markdown stripped: `cardName`) or sits inside a fenced, bounded quote
 * (`quotedForCard`), so the requesting session cannot frame the operator's question.
 */
export function renderAuthoringCard(proposal: ProposalPayload, requesterName: string): AuthoringCard {
  const requester = cardName(requesterName);
  switch (proposal.kind) {
    case "publish": {
      const p = proposal.payload;
      const name = cardName(p.workflowName);
      const impact = [
        p.impact.kindDefaults.length
          ? `- New tasks of ${p.impact.kindDefaults.join(", ")} default to this workflow, so they pin version ${p.version}.`
          : "- No task kind defaults to this workflow.",
        `- ${p.impact.olderBindings} active binding${p.impact.olderBindings === 1 ? "" : "s"} stay${p.impact.olderBindings === 1 ? "s" : ""} on older versions; publishing does not move them.`,
        p.impact.requesterBound
          ? `- The requesting session, ${requester}, is bound to this workflow.`
          : `- The requesting session, ${requester}, is not bound to this workflow.`,
        ...(p.rebind
          ? [`- **Rebind:** approving also cancels ${requester}'s active run on version ${p.rebind.fromVersion} and rebinds that session to version ${p.version}.`]
          : []),
      ];
      return {
        title: `Publish version ${p.version} of ${name}?`,
        question: `Publish version ${p.version} of ${name}?`,
        body: [
          `${requester} asks to publish version ${p.version} of the workflow ${name} from draft revision ${p.expectedDraftRevision}.`,
          p.previousVersion === null ? "**What it contains** (first version):" : `**What changes against version ${p.previousVersion}:**`,
          quotedForCard(p.changeLines.join("\n")),
          ...(p.warnings.length ? ["**Warnings:**", quotedForCard(p.warnings.join("\n"))] : []),
          "**Impact:**",
          impact.join("\n"),
          `Approving publishes exactly this snapshot (fingerprint \`${p.fingerprint.slice(0, 12)}\`). If the draft, a Persona or an Action it freezes changes first, nothing is published.`,
        ].join("\n\n"),
        applyLabel: `Publish v${p.version}`,
        declineLabel: "Don't publish",
      };
    }
    case "round_limit": {
      const p = proposal.payload;
      const name = cardName(p.workflowName);
      const lines = [
        `- Repair rounds: ${p.current.maxRepairRounds} → ${rounds(p.proposed.maxRepairRounds, p.shipped.maxRepairRounds)}`,
        ...(p.proposed.judgeRepairPolicy !== undefined
          ? [`- Per-judge repair limit: ${judgePolicy(p.current.judgeRepairPolicy)} → ${judgePolicy(p.proposed.judgeRepairPolicy ?? p.shipped.judgeRepairPolicy)}`]
          : []),
      ];
      return {
        title: `Change the round limits of ${name}?`,
        question: `Change the round limits of the built-in workflow ${name}?`,
        body: [
          `${requester} asks to change the repair round limits of the built-in workflow ${name}.`,
          lines.join("\n"),
          "The change applies to every new binding of this workflow. Existing bindings keep the values they captured. If the limits change before you answer, nothing is changed.",
        ].join("\n\n"),
        applyLabel: "Change round limits",
        declineLabel: "Keep current limits",
      };
    }
    case "persona_edit": {
      const p = proposal.payload;
      const name = cardName(p.personaName);
      const uses = [
        ...p.uses.residents.slice(0, 5).map((resident) => `- Resident ${cardName(resident.name, 60)}`),
        ...p.uses.tasks.slice(0, 5).map((task) => `- Task ${cardName(task.title, 60)} (${task.status})`),
      ];
      const more = p.uses.residents.length + p.uses.tasks.length - uses.length;
      const verb = p.operation === "archive_persona" ? "archive" : p.operation === "set_persona_repository_access" ? "change the repository access of" : "edit";
      const access = p.operation === "set_persona_repository_access" ? String(p.input.repositoryAccess) : null;
      return {
        title: `${verb[0]!.toUpperCase()}${verb.slice(1)} the Persona ${name}?`,
        question: `${verb[0]!.toUpperCase()}${verb.slice(1)} the Persona ${name}, which is in use?`,
        body: [
          `${requester} asks to ${verb} the Persona ${name}. It is in use, and these see the change at once:`,
          uses.join("\n") + (more > 0 ? `\n- and ${more} more` : ""),
          ...(access ? [`Repository access becomes **${access === "read" ? "read" : "none"}**.`] : []),
          ...fieldLines(p.changedFields, p.fieldChanges),
          ...(p.guidanceDiff ? ["**Guidance change:**", quotedForCard(p.guidanceDiff, "diff")] : []),
          "If the Persona changes before you answer, nothing is changed.",
        ].join("\n\n"),
        applyLabel: p.operation === "archive_persona" ? "Archive Persona" : "Apply the edit",
        declineLabel: "Keep current Persona",
      };
    }
    case "grill_edit": {
      const p = proposal.payload;
      const reset = p.operation === "reset_session_action";
      return {
        title: reset ? "Reset Grill to its shipped instruction?" : "Change Grill's instruction?",
        question: reset ? "Reset Grill to its shipped instruction?" : "Change the instruction Grill sends?",
        body: [
          reset
            ? `${requester} asks to put the built-in Session Action Grill back on its shipped instruction.`
            : `${requester} asks to change the built-in Session Action Grill.`,
          ...(reset ? [] : fieldLines(p.changedFields, p.fieldChanges)),
          "**Instruction change:**",
          quotedForCard(p.instructionDiff, "diff"),
          "Every later Grill-me-first task receives this text. If Grill changes before you answer, nothing is changed.",
        ].join("\n\n"),
        applyLabel: reset ? "Reset Grill" : "Apply to Grill",
        declineLabel: "Keep current Grill",
      };
    }
  }
}

// --- The store ------------------------------------------------------------------------------

interface ProposalRow {
  review_id: string;
  session_id: string;
  kind: WorkflowAuthoringKind;
  target_id: string;
  target_revision: number | null;
  payload_json: string;
  expected_fingerprint: string | null;
  outcome_json: string | null;
  created_at: number;
  settled_at: number | null;
}

function rowFor(reviewId: string): ProposalRow | null {
  return (openDb().prepare("SELECT * FROM workflow_authoring_proposals WHERE review_id = ?").get(reviewId) as
    ProposalRow | undefined) ?? null;
}

function openRowFor(kind: WorkflowAuthoringKind, targetId: string): ProposalRow | null {
  return (openDb().prepare("SELECT * FROM workflow_authoring_proposals WHERE kind = ? AND target_id = ? AND settled_at IS NULL")
    .get(kind, targetId) as ProposalRow | undefined) ?? null;
}

/** Write a proposal's one outcome. Guarded on `settled_at`, so a second settle changes nothing. */
function settleRow(reviewId: string, outcome: WorkflowAuthoringOutcome, at: number): boolean {
  const result = openDb()
    .prepare("UPDATE workflow_authoring_proposals SET outcome_json = ?, settled_at = ? WHERE review_id = ? AND settled_at IS NULL")
    .run(JSON.stringify(outcome), at, reviewId);
  return Number(result.changes) === 1;
}

/**
 * Run `write` in a savepoint that is rolled back unless `keep` accepts its result, so a refused
 * write leaves nothing behind even when a store method wrote part of it before refusing. Joins
 * the caller's transaction when there is one, and is its own otherwise.
 */
function inSavepoint<T>(name: string, write: () => T, keep: (result: T) => boolean): T {
  const db = openDb();
  db.exec(`SAVEPOINT ${name}`);
  let result: T;
  try {
    result = write();
  } catch (error) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw error;
  }
  if (!keep(result)) db.exec(`ROLLBACK TO ${name}`);
  db.exec(`RELEASE ${name}`);
  return result;
}

/**
 * Run a manager write to see whether it would apply, then undo it: its rows are rolled back and
 * its post-write effects are dropped unrun. A card request uses this to refuse, before raising a
 * card, an edit its apply would refuse anyway (a name taken, an effort the model lacks).
 */
export function trialWrite<T>(write: () => T): T {
  const held = holdingEffects(() => inSavepoint("workflow_authoring_trial", write, () => false));
  return held.result;
}

export interface AuthoringProposalDeps {
  registry: Registry;
  reviews: ReviewManager;
  workflows: () => WorkflowManager | null;
  personas: () => PersonaManager | null;
  sessionActions: () => SessionActionManager | null;
  now?: () => number;
}

/** The refusal of an answer the resolve route returns as-is. */
export interface AuthoringRefusal { status: 403 | 409; error: string }
export type AuthoringResolution = { refusal: AuthoringRefusal } | { persist: () => void; publish: () => void };

export interface AuthoringRequest {
  caller: Session;
  proposal: ProposalPayload;
  targetId: string;
  /** The revision the request was made against; null for a round limit, which has none. */
  targetRevision: number | null;
  fingerprint?: string | null;
  /** The revision before, for the audit event. */
  revisionBefore: number | null;
}

/** A pending receipt: the review id the outcome arrives under. */
export interface AuthoringReceipt { reviewId: string; superseded: string | null }

export class AuthoringProposals {
  private readonly now: () => number;

  constructor(private readonly deps: AuthoringProposalDeps) {
    this.now = deps.now ?? Date.now;
    // `withdraw_question` on a card settles its proposal in the withdrawal's own transaction.
    deps.reviews.onAgentWithdrawal((review) => this.withdrawn(review));
  }

  private audit(row: Pick<ProposalRow, "session_id" | "kind" | "target_id" | "target_revision" | "review_id">, proposal: ProposalPayload,
    actor: ReviewActor, outcome: WorkflowLibraryWriteOutcome, revisionAfter: number | null = null): void {
    logLibraryWrite({
      sessionId: row.session_id,
      actor,
      operation: operationOf(proposal),
      targetKind: TARGET_KIND[row.kind],
      targetId: row.target_id,
      revisionBefore: row.target_revision,
      revisionAfter,
      proposalReviewId: row.review_id,
      outcome,
    }, this.now());
  }

  /**
   * Raise a card for a carded request, and store it. One transaction, which is the card's own
   * (`ReviewManager.create`'s `persistWith`): an open card for the same target is superseded, the
   * new row inserted and the request audited `pending_approval`, or none of it is.
   *
   * The same request again from the same session, while its card is open, is handed that card back
   * rather than superseding it with an identical one.
   */
  request(request: AuthoringRequest): AuthoringReceipt {
    const { caller, proposal, targetId, targetRevision } = request;
    const payloadJson = JSON.stringify(proposal.payload);
    const fingerprint = request.fingerprint ?? null;
    const open = openRowFor(proposal.kind, targetId);
    if (open && open.session_id === caller.id && open.payload_json === payloadJson
      && open.target_revision === targetRevision && open.expected_fingerprint === fingerprint
      && this.deps.registry.getReview(open.review_id)?.status === "pending") {
      return { reviewId: open.review_id, superseded: null };
    }
    const card = renderAuthoringCard(proposal, caller.name);
    const closing = open ? this.deps.reviews.closeSuperseded(open.review_id) : null;
    const at = this.now();
    const review = this.deps.reviews.create(caller.id, "input", card.title, card.body, [{
      id: WORKFLOW_AUTHORING_DECISION,
      question: card.question,
      options: [
        { id: WORKFLOW_AUTHORING_APPLY, label: card.applyLabel },
        { id: WORKFLOW_AUTHORING_DECLINE, label: card.declineLabel },
      ],
    }], {
      waitMode: "message",
      now: at,
      // Reuse is decided above, by payload: a different request whose card reads the same must
      // still replace the open one.
      noReuse: true,
      persistWith: (created) => {
        if (open) {
          closing?.persist();
          const outcome: WorkflowAuthoringOutcome = {
            reviewId: open.review_id, kind: open.kind, targetId: open.target_id, status: "superseded",
            message: "A newer request for the same target replaced this card before the operator answered, so nothing was changed.",
            settledBy: `session:${caller.id}`, settledAt: at,
          };
          if (settleRow(open.review_id, outcome, at)) {
            this.audit(open, { kind: open.kind, payload: JSON.parse(open.payload_json) } as ProposalPayload, `session:${caller.id}`, "superseded");
          }
        }
        openDb().prepare(`INSERT INTO workflow_authoring_proposals
            (review_id, session_id, kind, target_id, target_revision, payload_json, expected_fingerprint, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(created.id, caller.id, proposal.kind, targetId, targetRevision, payloadJson, fingerprint, at);
        this.audit({ session_id: caller.id, kind: proposal.kind, target_id: targetId, target_revision: request.revisionBefore, review_id: created.id },
          proposal, `session:${caller.id}`, "pending_approval");
      },
    });
    closing?.publish();
    return { reviewId: review.id, superseded: open?.review_id ?? null };
  }

  /** Inside the agent withdrawal's transaction: settle the card's proposal `withdrawn`. */
  private withdrawn(review: ReviewItem): void {
    const row = rowFor(review.id);
    if (!row || row.settled_at !== null) return;
    const at = this.now();
    const actor: ReviewActor = `session:${review.sessionId}`;
    const outcome: WorkflowAuthoringOutcome = {
      reviewId: row.review_id, kind: row.kind, targetId: row.target_id, status: "withdrawn",
      message: "The requesting session withdrew this request, so nothing was changed.", settledBy: actor, settledAt: at,
    };
    if (settleRow(row.review_id, outcome, at)) this.audit(row, this.proposalOf(row), actor, "withdrawn");
  }

  private proposalOf(row: ProposalRow): ProposalPayload {
    return { kind: row.kind, payload: JSON.parse(row.payload_json) } as ProposalPayload;
  }

  /**
   * How the resolve route settles a card, or null for any other review and for a card whose
   * proposal already settled. An answer from anyone but a person is refused with 403 before
   * anything settles, so the card stays open for the operator; a dismissal writes nothing, so any
   * actor that may dismiss a review may dismiss a card.
   */
  resolution(reviewId: string, action: ReviewAction, by: ReviewActor, selections: PlanDecisionAnswer[] | null): AuthoringResolution | null {
    const row = rowFor(reviewId);
    if (!row || row.settled_at !== null) return null;
    const review = this.deps.registry.getReview(reviewId);
    if (!review || review.status !== "pending") return null;
    const proposal = this.proposalOf(row);
    if (action !== "dismiss" && by !== "human") {
      this.audit(row, proposal, by, "refused_actor");
      return { refusal: { status: 403, error: "Only the operator can approve a workflow library change a session requested." } };
    }
    // An approval is applied or declined, never moved to a conversation: the card stays open.
    const chat = action === "answer" && selections?.some((selection) => selection.decisionId === WORKFLOW_AUTHORING_DECISION && selection.chat);
    if (chat) return { refusal: { status: 409, error: "A workflow library approval cannot be moved to the conversation. Approve or decline it." } };
    let release: (() => void) | null = null;
    let applied = false;
    const startedAt = this.now();
    return {
      persist: () => {
        const held = holdingEffects(() => this.settle(row, proposal, action, by, selections));
        release = held.release;
        applied = held.result === "applied";
      },
      publish: () => {
        release?.();
        // The request's one action, recorded `pending` under this card's id, now applied.
        if (applied) {
          recordWorkflowLibraryAction({ action: WORKFLOW_LIBRARY_ACTIONS[operationOf(proposal)], outcome: "applied",
            operationId: row.review_id, startedAt,
            refs: TARGET_KIND[row.kind] === "workflow" ? { workflow_id: row.target_id }
              : TARGET_KIND[row.kind] === "persona" ? { persona_id: row.target_id } : {} });
        }
      },
    };
  }

  /** Decide, and when approved write, what the answer means. Runs inside the card's transaction. */
  private settle(row: ProposalRow, proposal: ProposalPayload, action: ReviewAction, by: ReviewActor,
    selections: PlanDecisionAnswer[] | null): WorkflowAuthoringStatus | null {
    const at = this.now();
    const answer = selections?.find((selection) => selection.decisionId === WORKFLOW_AUTHORING_DECISION);
    const approved = action === "answer" && (answer?.selected ?? []).includes(WORKFLOW_AUTHORING_APPLY);
    const base = { reviewId: row.review_id, kind: row.kind, targetId: row.target_id, settledBy: by, settledAt: at };
    let outcome: WorkflowAuthoringOutcome;
    let audit: WorkflowLibraryWriteOutcome;
    if (!approved) {
      outcome = {
        ...base,
        status: "declined",
        message: action === "dismiss"
          ? "The operator dismissed this request, so nothing was changed. Do not request it again unless they ask."
          : "The operator declined this request, so nothing was changed. Do not request it again unless they ask.",
      };
      audit = "declined";
    } else {
      outcome = { ...base, ...this.apply(row, proposal) };
      audit = outcome.status === "applied" ? "applied" : "stale";
    }
    if (!settleRow(row.review_id, outcome, at)) return null;
    this.audit(row, proposal, by, audit, outcome.status === "applied" ? outcome.revisionAfter ?? null : null);
    return outcome.status;
  }

  /** The approved write, re-checked against what the card showed. */
  private apply(row: ProposalRow, proposal: ProposalPayload): Omit<WorkflowAuthoringOutcome, "reviewId" | "kind" | "targetId"> {
    const stale = (message: string, extra: Partial<WorkflowAuthoringOutcome> = {}) =>
      ({ status: "stale" as WorkflowAuthoringStatus, message: `${message} Nothing was changed. Read it again and make a new request if it is still wanted.`, ...extra });
    switch (proposal.kind) {
      case "publish": {
        const p = proposal.payload;
        const manager = this.deps.workflows();
        if (!manager) return stale("The workflow library is not available.");
        const preview = manager.store.publishPreview(p.workflowId, p.expectedDraftRevision);
        if (!preview.ok) {
          return stale(preview.reason === "revision_conflict"
            ? `The draft changed after this was requested (now revision ${preview.current?.draftRevision ?? "unknown"}).`
            : `The workflow can no longer be published as requested (${preview.reason}).`, { version: p.version });
        }
        if (preview.fingerprint !== row.expected_fingerprint || preview.alreadyPublished) {
          return stale("A Persona or Action this version would freeze changed after this was requested, or this snapshot was published meanwhile.", { version: p.version });
        }
        if (preview.version !== p.version) {
          return stale(`Another version was published first, so this one would now be version ${preview.version}, not ${p.version}.`, { version: p.version });
        }
        const session = this.deps.registry.getSession(row.session_id);
        const publishedBy: WorkflowPublishedBy = {
          source: "session",
          sessionId: row.session_id,
          // The name the card showed when it asked, not whatever the session is called now.
          sessionName: p.requesterName,
          reviewId: row.review_id,
          approvedBy: "human",
        };
        const result = inSavepoint("workflow_authoring_apply",
          () => manager.publish(p.workflowId, p.expectedDraftRevision, this.now(), row.review_id, publishedBy), (written) => written.ok);
        if (!result.ok) return stale(`The publish was refused (${result.reason}).`, { version: p.version });
        const rebind = p.rebind ? this.rebind(row, p, result.version.id, session ?? null) : undefined;
        const rebound = rebind?.applied ? ` The requesting session's binding moved to version ${result.version.version}, and its active run was cancelled.` : "";
        const skipped = rebind && !rebind.applied ? ` The rebind was skipped: ${rebind.reason}` : "";
        return {
          status: "applied",
          message: `Published version ${result.version.version} of ${cardName(p.workflowName)}.${rebound}${skipped}`,
          revisionAfter: result.version.version,
          version: result.version.version,
          ...(rebind ? { rebind } : {}),
        };
      }
      case "round_limit": {
        const p = proposal.payload;
        const manager = this.deps.workflows();
        if (!manager) return stale("The workflow library is not available.");
        const workflow = manager.store.getWorkflow(p.workflowId);
        if (!workflow?.builtin) return stale("The built-in workflow is no longer available.");
        const current = { maxRepairRounds: workflow.bindingDefaults.maxRepairRounds, judgeRepairPolicy: workflow.bindingDefaults.judgeRepairPolicy ?? null };
        if (JSON.stringify(current) !== JSON.stringify(p.current)) return stale("The round limits changed after this was requested.");
        // A reset writes "what ships", so what ships must still be what the card showed.
        const shipped = { maxRepairRounds: workflow.shippedMaxRepairRounds ?? null, judgeRepairPolicy: workflow.shippedJudgeRepairPolicy ?? null };
        const resets = p.proposed.maxRepairRounds === null || (p.proposed.judgeRepairPolicy !== undefined && p.proposed.judgeRepairPolicy === null);
        if (resets && JSON.stringify(shipped) !== JSON.stringify(p.shipped)) {
          return stale("The shipped round limits changed after this was requested, so a reset would no longer write what the card showed.");
        }
        const result = inSavepoint("workflow_authoring_apply",
          () => manager.setBuiltinRoundLimit(p.workflowId, p.proposed.maxRepairRounds, this.now(), p.proposed.judgeRepairPolicy),
          (written) => written.ok);
        if (!result.ok) return stale(`The change was refused (${result.reason}).`);
        return {
          status: "applied",
          message: `Changed the round limits of ${cardName(p.workflowName)}: repair rounds are now ${result.workflow.bindingDefaults.maxRepairRounds}.`,
          revisionAfter: null,
        };
      }
      case "persona_edit": {
        const p = proposal.payload;
        const personas = this.deps.personas();
        if (!personas) return stale("The Persona library is not available.");
        const persona = personas.get(p.personaId);
        if (!persona) return stale("The Persona no longer exists.");
        const access = p.operation === "set_persona_repository_access";
        const currentRevision = access ? persona.repositoryAccessRevision ?? null : persona.revision;
        if (currentRevision !== row.target_revision) {
          return stale(`The Persona changed after this was requested (now ${access ? "access " : ""}revision ${currentRevision ?? "unknown"}).`);
        }
        // The manager method the Library's route calls, so its own rules (the repository-access
        // preview flag, the effort a model offers) and its compare-and-set run again here.
        const input = p.input;
        const result = inSavepoint("workflow_authoring_apply", () => p.operation === "update_persona"
          ? personas.update(p.personaId, input as Parameters<PersonaManager["update"]>[1], this.now())
          : p.operation === "archive_persona"
            ? personas.archive(p.personaId, Number(input.expectedRevision), this.now())
            : personas.setRepositoryAccess(p.personaId, input as Parameters<PersonaManager["setRepositoryAccess"]>[1]),
        (written) => written.ok);
        if (!result.ok) return stale(`The edit was refused (${result.reason}).`);
        const after = access ? result.persona.repositoryAccessRevision ?? null : result.persona.revision;
        return {
          status: "applied",
          message: `${p.operation === "archive_persona" ? "Archived" : "Updated"} the Persona ${cardName(p.personaName)}${after === null ? "" : `; it is now at ${access ? "access " : ""}revision ${after}`}.`,
          revisionAfter: after,
        };
      }
      case "grill_edit": {
        const p = proposal.payload;
        const actions = this.deps.sessionActions();
        if (!actions) return stale("The Session Action library is not available.");
        const action = actions.get(p.sessionActionId);
        if (!action) return stale("Grill is not available.");
        if (action.revision !== row.target_revision) return stale(`Grill changed after this was requested (now revision ${action.revision}).`);
        const result = inSavepoint("workflow_authoring_apply", () => p.operation === "reset_session_action"
          ? actions.reset(p.sessionActionId, Number(p.input.expectedRevision), this.now())
          : actions.update(p.sessionActionId, p.input as Parameters<SessionActionManager["update"]>[1], this.now()),
        (written) => written.ok);
        if (!result.ok) return stale(`The edit was refused (${result.reason}).`);
        return {
          status: "applied",
          message: `${p.operation === "reset_session_action" ? "Reset" : "Updated"} Grill; it is now at revision ${result.action.revision}. Every later Grill-me-first task receives this text.`,
          revisionAfter: result.action.revision,
        };
      }
    }
  }

  /**
   * Move the requester's binding to the new version, when it still can: the session is still
   * registered with the same note key, its active binding is still the one the card named, and that
   * binding is on an older version of this workflow. The binding's trigger and delivery modes are
   * kept. Written in a savepoint inside the card's transaction, so a refused rebind rolls back
   * alone and the publish still applies; its run and binding events and the cancelled run's check
   * stops follow the commit.
   */
  private rebind(row: ProposalRow, p: PublishPayload, versionId: string, session: Session | null): { applied: boolean; reason?: string } {
    const plan = p.rebind!;
    const manager = this.deps.workflows()!;
    if (!session || session.state === "exited") return { applied: false, reason: "the requesting session is no longer running." };
    if (noteKeyFor(session) !== plan.noteKey) return { applied: false, reason: "the requesting session now runs a different conversation." };
    const current: WorkflowBinding | null = manager.store.activeBindingForNote(plan.noteKey);
    if (!current || current.id !== plan.bindingId) return { applied: false, reason: "the session's binding changed after the request." };
    const bound = manager.store.getWorkflowVersionById(current.workflowVersionId);
    if (!bound || bound.workflowId !== p.workflowId || bound.version >= p.version) {
      return { applied: false, reason: "the session is no longer bound to an older version of this workflow." };
    }
    try {
      const result = inSavepoint("workflow_authoring_rebind", () => manager.createBinding({
        workflowVersionId: versionId,
        sessionId: session.id,
        replaceBindingId: current.id,
        triggerMode: current.triggerMode,
        deliveryMode: current.deliveryMode,
      }, this.now()), (written) => written.ok);
      return result.ok ? { applied: true } : { applied: false, reason: `${result.message.replace(/\.$/, "")}.` };
    } catch (error) {
      return { applied: false, reason: `the binding could not be replaced (${error instanceof Error ? error.message : String(error)}).` };
    }
  }

  /**
   * What the answer did, appended to the answer message the requester receives. Null for any other
   * review, and for a card whose answer recorded no outcome.
   */
  continuationNote(reviewId: string): string | null {
    const outcome = rowFor(reviewId)?.outcome_json;
    if (!outcome) return null;
    const parsed = JSON.parse(outcome) as WorkflowAuthoringOutcome;
    return `What Mission Control did with your workflow library request (${parsed.kind}, review ${parsed.reviewId}): ${parsed.status}. ${parsed.message}`;
  }

  /**
   * One of the caller's own proposals, for `get_proposal`: its stored outcome once settled, or
   * where it stands. A runtime transfer moves an open card to its successor session; either may
   * ask. Null for a review id that is not the caller's proposal.
   */
  get(reviewId: string, callerId: string): WorkflowAuthoringOutcome | null {
    const row = rowFor(reviewId);
    const review = this.deps.registry.getReview(reviewId);
    if (!row || (row.session_id !== callerId && review?.sessionId !== callerId)) return null;
    if (row.outcome_json) return JSON.parse(row.outcome_json) as WorkflowAuthoringOutcome;
    return {
      reviewId,
      kind: row.kind,
      targetId: row.target_id,
      status: "pending",
      message: "The operator has not answered yet. The outcome arrives as a message when they do.",
    };
  }
}
