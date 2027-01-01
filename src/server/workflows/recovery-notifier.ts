import { workflowStageLedgerEnabled } from "./stage-ledger.ts";
import { workflowPreparationRecovery } from "@shared/workflow-lifecycle.ts";
import type { ReviewItem } from "@shared/types.ts";
import type { WorkflowBinding, WorkflowRunDetail } from "@shared/workflow.ts";
import { WORKFLOW_INBOX_CARDS_FLAG_ID, WORKFLOW_SESSION_RECOVERY_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  recoveryChoicesFor,
  recoveryKeysIn,
  recoveryMarkerIsCurrent,
  recoveryNoteText,
  type RecoveryChoices,
} from "@shared/workflow-recovery-moves.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import { workflowErrorCode, workflowLog } from "./log.ts";
import type { WorkflowStore } from "./store.ts";

/** The outbox the hidden note is queued into: `PendingTurnManager`, bound at daemon start. */
export interface RecoveryNoteOutbox {
  submitWorkflowRecoveryNote(sessionId: string, text: string): { ok: boolean; error?: string };
}

/** The two review operations the notifier consumes; `ReviewManager` satisfies it as it is. */
export interface RecoveryQuestions {
  /** One session's open asks, or every session's when none is named. */
  openAsks(sessionId?: string): ReviewItem[];
  withdrawQuestion(sessionId: string, id: string, reason: string): unknown;
}

export interface WorkflowRecoveryNotifierDeps {
  registry: Registry;
  store: WorkflowStore;
  /** The run as the dashboard reads it, with its recovery summary. */
  run: (runId: string) => { kind: "found"; detail: WorkflowRunDetail } | { kind: "missing" | "corrupt" };
  outbox: () => RecoveryNoteOutbox | null;
  reviews: () => RecoveryQuestions | null;
  enabled?: () => boolean;
}

/**
 * Tells a blocked run's owning session once, and takes its question back once the run moves on.
 *
 * Driven by the manager's run publication, which every state change passes through, so it needs
 * no timer of its own. Both halves read `recoveryChoicesFor`, the same builder the dashboard and
 * `get_workflow_run` read, so the note, the question and the withdrawal can never disagree about
 * which stop they mean.
 */
export class WorkflowRecoveryNotifier {
  constructor(private readonly deps: WorkflowRecoveryNotifierDeps) {}

  private enabled(): boolean {
    return (this.deps.enabled ?? (() => featureEnabled(WORKFLOW_SESSION_RECOVERY_FLAG_ID)))();
  }

  /** Sweep even without a run publication, including on startup with the preview already on. */
  withdrawReplaced(): void {
    if (!featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID)) return;
    this.withdrawStale(null, this.deps.reviews()?.openAsks() ?? [], null);
  }

  /** Evaluate one run. Never throws: the state change it reports has already committed. */
  consider(runId: string): string | undefined {
    try {
      const cards = featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID);
      if (cards) this.withdrawReplaced();
      if (!this.enabled()) return "session recovery is disabled";
      // Cheap reads first: publication runs on every state change of every run, and the full
      // detail is only worth building for a stopped run or one with a question still open.
      // Metadata only: `getRun` also parses the run's frozen intent, which can be megabytes, and
      // this runs on every publication of every run. The full detail is read below only when this
      // evaluation can act on it.
      const run = this.deps.store.getRunMetadata(runId);
      const binding = run ? this.deps.store.getBinding(run.bindingId) : null;
      if (!run) return;
      const sessionId = binding ? this.owningSession(binding) : null;
      // Every session's questions for this run, not only the owner's: a session with Control other
      // sessions files its question in its own inbox, and it must go when the dashboard answers.
      const questions = cards ? [] : this.openQuestionsFor(run.id);
      if (questions.length === 0 && run.status !== "blocked") return;
      if (questions.length === 0 && !sessionId) return "the owning session is unavailable";
      // Nothing to withdraw, and no note this evaluation could send: there is no outbox, or this
      // stop's note is already queued. Return before building the run detail, which reads every
      // submission's payload, because a blocked run is published on every sweep and state change.
      if (questions.length === 0 && !this.deps.outbox()) return "the session outbox is unavailable";
      if (questions.length === 0 && (workflowPreparationRecovery({ status: run.status, phase: run.currentPhase, gateState: run.gateState ?? null })?.state === "pending"
        || this.deps.store.recoveryNoteRecorded(run.id, run.currentPhase, this.deps.store.currentRound(run.id)))) return;
      const result = this.deps.run(runId);
      if (result.kind !== "found") return "the workflow details are unavailable";
      const choices = recoveryChoicesFor(result.detail, cards, workflowStageLedgerEnabled());
      if (!cards) this.withdrawStale(run.id, questions, choices?.ask ? choices.key : null);
      if (!sessionId) return "the owning session is unavailable";
      if (!choices?.choices.length) return "there are no available recovery moves";
      return this.noteOnce(sessionId, result.detail, choices);
    } catch (error) {
      workflowLog("warn", {
        event: "recovery_note_failed",
        run: runId,
        error: workflowErrorCode(error),
      });
      return "the recovery check failed";
    }
  }

  /** The session that owns this binding right now, or null when nobody can be told. */
  private owningSession(binding: WorkflowBinding): string | null {
    if (binding.state !== "active" || !binding.sessionId) return null;
    const session = this.deps.registry.getSession(binding.sessionId);
    if (!session || session.state === "exited" || binding.noteKey !== noteKeyFor(session)) return null;
    return session.id;
  }

  /** Open asks, from any session, that carry a recovery marker for this run. */
  private openQuestionsFor(runId: string): ReviewItem[] {
    const reviews = this.deps.reviews();
    return reviews
      ? reviews.openAsks().filter((review) =>
        recoveryKeysIn(review.body).some((key) => key.startsWith(`${runId}:`)))
      : [];
  }

  private noteOnce(sessionId: string, detail: WorkflowRunDetail, choices: RecoveryChoices): string | undefined {
    const { run } = detail;
    if (this.deps.store.recoveryNoteRecorded(run.id, choices.phase, choices.round)) return;
    const outbox = this.deps.outbox();
    if (!outbox) return "the session outbox is unavailable";
    try {
      const sent = outbox.submitWorkflowRecoveryNote(sessionId, recoveryNoteText(choices, detail.summary.workflowName));
      if (!sent.ok) {
        workflowLog("warn", { event: "recovery_note_unsent", run: run.id, error: "outbox_refused" });
        return sent.error === "pending turns are still starting" ? "the session outbox is starting"
          : "the session outbox refused the message";
      }
    } catch (error) {
      workflowLog("warn", { event: "recovery_note_unsent", run: run.id, error: workflowErrorCode(error) });
      return "the session outbox failed to save the message";
    }
    // Recorded only once the note is in the durable outbox, never before. A crash between the two
    // repeats the note after a restart (at least once), where recording first would lose it for
    // good. Evaluation is synchronous, so nothing else can queue this stop's note in between.
    // A note not queued (no outbox yet, session unable to take a message) leaves no record, so
    // the next evaluation tries again.
    this.deps.store.claimRecoveryNote(run.id, choices.phase, choices.round);
  }

  /**
   * Withdraw the session's open recovery questions for this run that name a stop it has left.
   *
   * A null run id replaces every marked message with the preview card. Otherwise,
   * "First answer wins": the operator choosing in the dashboard changes the run, the run is
   * published, and the question that offered the old stop goes away. A question for the CURRENT
   * stop stays. A call-mode question cannot be withdrawn by contract, and is left to its call.
   */
  private withdrawStale(runId: string | null, questions: readonly ReviewItem[], currentKey: string | null): void {
    const reviews = this.deps.reviews();
    if (!reviews) return;
    for (const review of questions) {
      const stale = recoveryKeysIn(review.body).some((key) => runId === null || (key.startsWith(`${runId}:`) && key !== currentKey));
      if (!stale || review.waitMode !== "message") continue;
      try {
        reviews.withdrawQuestion(review.sessionId, review.id, runId === null
          ? "Replaced by the workflow card in the Inbox"
          : "Already handled: the workflow run has moved on from the stop this question asked about.");
      } catch (error) {
        workflowLog("warn", { event: "recovery_question_not_withdrawn", run: runId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}

/**
 * The marker in a question's text that names an offer the run no longer makes, or null.
 *
 * Checked when the question is registered, so an operator never sees a card for a decision the
 * dashboard (or a push that changed the Inspector verdict) has already overtaken.
 */
export function staleRecoveryMarker(
  text: string,
  manager: { run(runId: string): { kind: "found"; detail: WorkflowRunDetail } | { kind: "missing" | "corrupt" } } | null,
): string | null {
  const keys = recoveryKeysIn(text);
  if (featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID)) return keys[0] ?? null;
  if (!manager) return null;
  for (const key of keys) {
    const found = manager.run(key.split(":")[0]!);
    // A run whose record is gone offers nothing, so a question about it is obsolete too.
    if (found.kind === "missing") return key;
    if (found.kind === "found" && !recoveryMarkerIsCurrent(found.detail, key)) return key;
  }
  return null;
}
