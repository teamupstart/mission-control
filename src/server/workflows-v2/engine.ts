import { randomUUID } from "node:crypto";
import type { ReviewActor, ReviewItem, PlanDecisionAnswer, Session, Task } from "@shared/types.ts";
import type { WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { isRoundStarter, v2RunIsOpen, type V2CardKind, type V2MemberKind, type V2RoundStarter } from "@shared/workflow-v2/lists.ts";
import { memberKindOf } from "@shared/workflow-v2/walk.ts";
import { WORKFLOW_COMMAND_INTERPRETERS, WORKFLOW_LIMITS, type WorkflowRunSummary, type WorkflowVersion } from "@shared/workflow.ts";
import { parsePrUrl } from "../inspector/github.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import type { ReviewManager } from "../reviews.ts";
import { observeV2Round, observeV2Run } from "../telemetry/workflows-v2.ts";
import { V2Cards, type CardResolution, type CardText } from "./cards.ts";
import { slotOfRepoRoot } from "./checkouts.ts";
import { commandMemberName } from "./command-rows.ts";
import { dropCopies, type TakeCopy } from "./copy.ts";
import { decide, objections, type Action, type DecideFacts } from "./decide.ts";
import type { V2Evidence } from "./evidence.ts";
import type { V2Files } from "./files.ts";
import { afterCommit, getWorkflowPolicy, type WorkflowLibrary } from "./library.ts";
import type { JudgeParts, MemberOutcome, RoundContext, StageMember } from "./members/member.ts";
import { progressOf, type V2Step } from "./members/step.ts";
import { askedAgain } from "./instructions.ts";
import { V2Messages, findingsMessage, fullFindings, type FindingsInput, type Inject } from "./messages.ts";
import { outageForNextRound, outageOf, wasUnavailable } from "./outage.ts";
import type { PlanText } from "./plans.ts";
import type { ReadRequest, RoundRequest } from "./request.ts";
import type { BindingRow, CopyRepo, MemberState, ResultRow, RoundRow, RunPullRequest, RunRow, V2Store } from "./store.ts";
import { V2Tend, type TendParts } from "./tend.ts";
import { V2_TIMES } from "./times.ts";
import { leftovers, type Leftovers } from "./leftovers.ts";
import { notesOf, openFindings, runDetails, runSummary, type AtWork, type Named } from "./view.ts";

// The loop. Read what is stored, ask `decide`, write the next action down, and carry it out. Every
// event ends here, and so does the sweep, so a missed event costs a few seconds and nothing else.

export interface EngineDeps {
  registry: Registry;
  reviews: Pick<ReviewManager, "create" | "closeSuperseded" | "moveCard">;
  store: V2Store;
  workflows: Pick<WorkflowLibrary, "getWorkflow" | "getWorkflowVersionById">;
  evidence: V2Evidence;
  files: V2Files;
  takeCopy: TakeCopy;
  readRequest: ReadRequest;
  /** The text of plans that are in no diff, for a round that is about to start. */
  savedPlans?: (task: Task | null) => PlanText[];
  members: Partial<Record<V2MemberKind, StageMember>>;
  /** Steps also hear when the session submits, and look out for a late pull request. */
  steps?: V2Step;
  inject: Inject;
  now?: () => number;
  skipPassedJudges?: () => boolean;
  /** A run's first round started, so the work is there for the skills that follow it. */
  workSubmitted?: (sessionId: string) => void;
  /** Notes about the checkouts as they are when a run has finished. Tests replace it. */
  leftovers?: Leftovers;
  /** What reads transcripts, checkouts and the account's usage. Tests replace it. */
  tend?: TendParts;
}

/** More than one decision ever needs. Reaching it means `decide` and the tables disagree. */
const MAX_STEPS = 500;

export class V2Engine {
  readonly messages: V2Messages;
  readonly cards: V2Cards;
  readonly tend: V2Tend;
  readonly store: V2Store;
  readonly now: () => number;
  private readonly copying = new Map<string, Promise<void>>();
  /** The rows whose member is at work now. In memory only: after a restart they all start again. */
  private readonly working = new Set<string>();
  private readonly lookingAfter = new Set<Promise<void>>();
  private readonly deciding = new Set<string>();
  private readonly again = new Set<string>();
  private readonly published = new Map<string, string>();
  private stopped = false;

  constructor(readonly deps: EngineDeps) {
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.messages = new V2Messages({
      store: deps.store, registry: deps.registry, inject: deps.inject, now: this.now,
      changed: (bindingId) => this.publishLatest(bindingId),
    });
    this.cards = new V2Cards({
      store: deps.store, reviews: deps.reviews, now: this.now, answered: (runId) => this.answered(runId),
      askAgain: (run) => this.askAgain(run),
    });
    this.tend = new V2Tend(this, deps.tend);
  }

  get isStopped(): boolean { return this.stopped; }

  // ---- what is stored, as the rest of the engine reads it ----

  named(versionId: string): Named {
    const version = this.deps.workflows.getWorkflowVersionById(versionId);
    return { version, name: (version && this.deps.workflows.getWorkflow(version.workflowId)?.name) || "Workflow" };
  }

  /** The bound session, while it still holds the bound conversation. */
  sessionOf(binding: BindingRow): Session | null {
    const session = binding.sessionId ? this.deps.registry.getSession(binding.sessionId) : undefined;
    return session && noteKeyFor(session) === binding.noteKey && session.state !== "exited" ? session : null;
  }

  taskOf(binding: BindingRow): Task | null {
    const session = this.sessionOf(binding);
    return (binding.taskId ? this.deps.registry.getTask(binding.taskId) : undefined)
      ?? (session ? this.deps.registry.taskForSession(session.id, session.cwd) : undefined) ?? null;
  }

  summary(run: RunRow): WorkflowRunSummary {
    const binding = this.store.bindings.get(run.bindingId)!;
    return runSummary(run, binding, this.named(run.workflowVersionId), this.store.resultsOf(run.id), this.store.askedAt(run), this.atWork(run));
  }

  private atWork(run: RunRow): AtWork {
    return { copying: this.copying.has(run.id), rows: this.working };
  }

  details(runId: string): WorkflowV2RunDetails | null {
    const run = this.store.runs.get(runId);
    const binding = run && this.store.bindings.get(run.bindingId);
    if (!run || !binding) return null;
    const session = this.sessionOf(binding);
    return runDetails({
      store: this.store, evidence: this.deps.evidence, run, binding, session,
      named: this.named(run.workflowVersionId), inHand: this.tend.waiting(binding), atWork: this.atWork(run),
    });
  }

  /** The findings of a round without anything cut, for `get_workflow_run`. */
  findingsText(runId: string): string | null {
    const run = this.store.runs.get(runId);
    const message = run && this.store.messagesOf(runId).filter((item) => item.kind === "findings").at(-1);
    if (!run || message?.round == null) return null;
    return fullFindings(this.findingsInput(run, message.round));
  }

  // ---- rounds and runs ----

  /** Start the next round of the open run, or a new run. The caller has checked that it may. */
  startRound(binding: BindingRow, by: RoundRow["startedBy"], summary: string): RunRow {
    const session = this.sessionOf(binding);
    const open = this.store.openRunOf(binding.id);
    const earlier = open ? null : this.store.latestRunOf(binding.id);
    const before = open && this.store.roundOf(open.id, open.round);
    // Read before anything is written. A change to the request counts from this round on.
    const request = this.request(binding, session) ?? {
      text: before?.requestText ?? "(No request was recorded for this session.)",
      version: before?.requestVersion ?? null, messages: before?.messages ?? [],
    };
    const plans = this.savedPlans(binding);
    const at = this.now();
    const run = this.store.write(() => {
      const current = open ?? this.store.runs.insert(this.newRun(binding, at));
      const round = open ? open.round + 1 : 1;
      this.store.runs.update(current.id, {
        state: "judging", result: null, round, waitKind: "copy", nextAt: null, outage: outageForNextRound(current, at), updatedAt: at,
      });
      this.store.rounds.insert({
        id: randomUUID(), runId: current.id, round, startedBy: by, summary, requestText: request.text,
        requestVersion: request.version, messages: request.messages, copies: [], outcome: null, createdAt: at, updatedAt: at,
      });
      this.deps.evidence.attachPlan(binding.id, plans);
      this.deps.evidence.join(binding.id, current.id, round);
      this.messages.drop(current.id);
      this.messages.dropEarly(binding.id);
      // Each run after the first has a reminder of its own.
      const again = !open && this.store.runs.all("binding_id = ?", binding.id).length > 1;
      this.store.bindings.update(binding.id, { pendingSubmission: null, updatedAt: at, ...(again ? { remindedAt: null } : {}) });
      this.store.event(binding.id, current.id, "round_started", `Round ${round} started. ${isRoundStarter(by) ? STARTED_BY[by] : "An ensemble chose this work."}`, at, { round });
      observeV2Round(this.observed(this.store.runs.get(current.id)!), by, at);
      return this.store.runs.get(current.id)!;
    });
    if (!open) {
      // A new run looks for its own pull request.
      if (earlier?.cardReviewId) this.closeCard(earlier);
      if (session) this.deps.workSubmitted?.(session.id);
    }
    this.advance(run.id);
    return this.store.runs.get(run.id) ?? run;
  }

  /** A plan that can't be read is no reason not to review either. It just can't be published then. */
  private savedPlans(binding: BindingRow): PlanText[] {
    try {
      return this.deps.savedPlans?.(this.taskOf(binding)) ?? [];
    } catch (error) {
      console.error("workflows v2: the session's saved plan could not be read", error);
      return [];
    }
  }

  /** What was asked for, or null when it can't be read. That is never a reason not to review. */
  private request(binding: BindingRow, session: Session | null): RoundRequest | null {
    try {
      return session && this.deps.readRequest(session, binding.noteKey, this.store.messagesOfBinding(binding.id));
    } catch (error) {
      console.error("workflows v2: the session's request could not be read", error);
      return null;
    }
  }

  /**
   * The conversation is about to go on elsewhere. A turn that is under way ends with its session, so
   * a step that is done when its turn ends would look done. It is asked for again over there.
   */
  interrupted(bindingId: string): void {
    const binding = this.store.bindings.get(bindingId);
    const run = binding && this.store.openRunOf(bindingId);
    if (!run || run.state !== "step" || this.sessionOf(binding)?.state === "idle") return;
    for (const row of this.openSteps(run)) {
      if (this.messages.sentFor(row)) this.store.results.update(row.id, { parts: { ...progressOf(row), again: true }, updatedAt: this.now() });
    }
  }

  /** The session is another one now, and hasn't seen what the judges wanted. */
  tellAgain(bindingId: string): void {
    const binding = this.store.bindings.get(bindingId);
    const run = this.store.openRunOf(bindingId);
    if (run?.state === "step") {
      for (const row of this.store.resultsOf(run.id)) {
        if (row.kind === "step" && row.state !== "done") this.store.results.update(row.id, { parts: { ...progressOf(row), again: true }, updatedAt: this.now() });
      }
    }
    if (!binding || run?.state !== "working") return;
    const findings = this.store.messagesOf(run.id).filter((message) => message.kind === "findings" && message.round === run.round).at(-1);
    if (!findings || findings.state === "waiting" || findings.state === "preview") return;
    this.messages.add({ binding, runId: run.id, round: run.round, kind: "findings", text: findings.text });
  }

  private newRun(binding: BindingRow, at: number): RunRow {
    const { version } = this.named(binding.workflowVersionId);
    return {
      id: `v2-${randomUUID()}`, bindingId: binding.id, workflowVersionId: binding.workflowVersionId, state: "judging",
      result: null, round: 1, extraRounds: 0, members: version ? membersOf(version, binding) : {}, acceptedAt: null,
      cardReviewId: null, cardKind: null, cardNodeId: null, waitKind: "copy", nextAt: null, outage: null, prs: [],
      notes: [], endedReason: null, createdAt: at, updatedAt: at, endedAt: null,
    };
  }

  /** End a run without a result. Its card closes, and nothing more is judged or typed for it. */
  stopRun(runId: string, reason: string): void {
    const run = this.store.runs.get(runId);
    if (!run || !v2RunIsOpen(run.state)) return;
    const closing = this.cards.close(run);
    const at = this.now();
    this.store.write(() => {
      this.store.runs.update(runId, { state: "stopped", endedReason: reason, waitKind: null, nextAt: null, endedAt: at, updatedAt: at });
      closing.persist();
      this.store.event(run.bindingId, runId, "stopped", `The run was stopped. ${reason}`, at);
    });
    afterCommit(() => {
      closing.publish();
      this.afterEnd(runId);
    });
  }

  /** What an ended run leaves behind: calls to cancel, and messages nobody needs. */
  private afterEnd(runId: string): void {
    const run = this.store.runs.get(runId);
    if (!run) return;
    this.messages.drop(runId);
    for (const row of this.store.resultsOf(runId)) {
      if (row.state === "done") continue;
      void this.cancel(row);
      this.store.results.update(row.id, {
        state: "done", outcome: "skipped", note: "Not finished, because the run ended.", nextAt: null, updatedAt: this.now(),
      });
    }
    this.publish(runId);
    this.publishBinding(run.bindingId);
  }

  private async cancel(row: ResultRow): Promise<void> {
    try {
      await this.deps.members[row.kind]?.cancel(row);
    } catch (error) {
      console.error("workflows v2: a member could not be cancelled", error);
    }
  }

  private answered(runId: string): void {
    const run = this.store.runs.get(runId);
    // The answer to a finished run's card. It may have left a message to send.
    if (run?.state === "finished") {
      this.publish(runId);
      return this.messages.pump();
    }
    if (run?.state === "stopped") return this.afterEnd(runId);
    // Going on without a review leaves no judge at work.
    if (run?.result === "not_reviewed") for (const row of this.store.resultsOf(runId)) if (row.kind === "judge") void this.cancel(row);
    this.advance(runId);
  }

  resolveCard(review: ReviewItem | null | undefined, action: string, by: ReviewActor, selections: readonly PlanDecisionAnswer[] | null): CardResolution | null {
    return this.cards.resolution(review, action, by, selections);
  }

  // ---- what you change on a run ----

  addRounds(run: RunRow, rounds: number, note: string | null): void {
    const closing = run.cardKind === "rounds_used_up" ? this.cards.close(run) : null;
    const at = this.now();
    this.store.write(() => {
      closing?.persist();
      this.store.runs.update(run.id, {
        extraRounds: Math.min(run.extraRounds + rounds, WORKFLOW_LIMITS.repairRoundsMax), updatedAt: at,
        ...(closing ? { state: "judging", waitKind: null } : {}),
      });
      this.store.event(run.bindingId, run.id, "rounds_added", `You gave it ${rounds} more ${rounds === 1 ? "round" : "rounds"}.`, at, { note, round: run.round });
    });
    closing?.publish();
    this.advance(run.id);
  }

  setMember(run: RunRow, nodeId: string, on: boolean): boolean {
    const member = run.members[nodeId];
    if (!member) return false;
    // Its limit card has nothing left to ask once the judge is off.
    const closing = !on && run.cardKind === "judge_limit" && run.cardNodeId === nodeId ? this.cards.close(run) : null;
    const row = this.store.resultOf(run.id, run.round, nodeId);
    const at = this.now();
    this.store.write(() => {
      closing?.persist();
      this.store.runs.update(run.id, {
        members: { ...run.members, [nodeId]: { ...member, off: !on, offNote: on ? null : "You switched it off for this run." } },
        updatedAt: at,
        ...(closing ? { state: "judging", waitKind: null } : {}),
      });
      if (!on && row && row.state !== "done") {
        this.store.results.update(row.id, { state: "done", outcome: "skipped", note: "You switched it off for this run.", finishedAt: at, updatedAt: at });
      }
      this.store.event(run.bindingId, run.id, "member", `You switched ${member.name} ${on ? "on" : "off"}.`, at, { nodeId, on });
    });
    if (!on && row && row.state !== "done") void this.cancel(row);
    closing?.publish();
    this.advance(run.id);
    return true;
  }

  setFeedback(run: RunRow, nodeId: string, feedback: string | null): boolean {
    const member = run.members[nodeId];
    if (!member) return false;
    const at = this.now();
    this.store.write(() => {
      this.store.runs.update(run.id, { members: { ...run.members, [nodeId]: { ...member, feedback } }, updatedAt: at });
      this.store.event(run.bindingId, run.id, "feedback", feedback ? `You gave ${member.name} critical feedback.` : `You removed the critical feedback for ${member.name}.`, at, { nodeId });
    });
    this.publish(run.id);
    return true;
  }

  // ---- the loop ----

  /** Do everything a run can do now. Asked again whenever something about it changes. */
  advance(runId: string): void {
    if (this.stopped) return;
    if (this.deciding.has(runId)) {
      this.again.add(runId);
      return;
    }
    this.deciding.add(runId);
    try {
      for (let step = 0; step < MAX_STEPS; step += 1) {
        this.again.delete(runId);
        const run = this.store.runs.get(runId);
        const binding = run && this.store.bindings.get(run.bindingId);
        const facts = run && binding && this.facts(run, binding);
        if (!run || !binding || !facts) break;
        let more = false;
        for (const action of decide(facts)) more = this.apply(action, run, binding, facts) || more;
        if (!more && !this.again.has(runId)) break;
      }
    } finally {
      this.deciding.delete(runId);
    }
    this.publish(runId);
    this.messages.pump();
  }

  private facts(run: RunRow, binding: BindingRow): DecideFacts | null {
    const { version } = this.named(run.workflowVersionId);
    if (!version) return null;
    return {
      graph: version.graph,
      state: run.state,
      round: run.round,
      maxRepairRounds: binding.maxRepairRounds,
      extraRounds: run.extraRounds,
      accepted: run.acceptedAt !== null,
      members: run.members,
      results: this.store.resultsOf(run.id).map((row) => ({ ...row, unavailable: wasUnavailable(row), reused: row.reusedRound !== null })),
      copiesAfter: this.store.roundOf(run.id, run.round)?.copies.map((copy) => copy.after) ?? [],
      samePlanSince: this.deps.evidence.samePlanSince(run, run.round),
      skipPassedJudges: (this.deps.skipPassedJudges ?? (() => getWorkflowPolicy().skipPassedJudges))(),
      unreviewed: run.result === "not_reviewed",
      merged: run.prs.length > 0 && run.prs.every((pr) => pr.state !== "open") && run.prs.some((pr) => pr.state === "merged"),
    };
  }

  /** Write an action down and carry it out. True when `decide` has to be asked again. */
  private apply(action: Action, run: RunRow, binding: BindingRow, facts: DecideFacts): boolean {
    const at = this.now();
    switch (action.do) {
      case "take_copy":
        this.copy(run, binding, action.after);
        return false;
      case "wait":
        // During a step `tend` says what the run waits for, because the work is with the session.
        if (run.state !== action.state || (run.waitKind !== action.for && action.state !== "step")) {
          this.store.runs.update(run.id, { state: action.state, waitKind: action.for, nextAt: null, updatedAt: at });
        }
        return false;
      case "start": {
        const row = this.addResult(run, action.nodeId, { state: "running" });
        const member = this.deps.members[row.kind];
        const round = this.context(run.id);
        if (member && round) member.start(row, round);
        return true;
      }
      case "reuse": {
        const source = this.store.resultOf(run.id, action.fromRound, action.nodeId);
        this.addResult(run, action.nodeId, {
          state: "done", outcome: "passed", summary: source?.summary ?? null, note: source?.note ?? null,
          reusedRound: source?.reusedRound ?? action.fromRound, parts: source?.parts ?? null, finishedAt: at,
        });
        return true;
      }
      case "skip":
        this.addResult(run, action.nodeId, { state: "done", outcome: "skipped", note: action.note, finishedAt: at });
        return true;
      case "switch_off": {
        const current = this.store.runs.get(run.id)!;
        const member = current.members[action.nodeId]!;
        this.store.write(() => {
          this.store.runs.update(run.id, { members: { ...current.members, [action.nodeId]: { ...member, off: true, offNote: action.note } }, updatedAt: at });
          this.store.event(binding.id, run.id, "member", `${member.name}: ${action.note}`, at, { nodeId: action.nodeId, on: false });
        });
        return true;
      }
      case "open_card":
        this.cards.open(run, binding, {
          ...this.cardText(action, run, facts), ...(action.card === "no_judge" ? { nextAt: at + V2_TIMES.probe() } : {}),
        });
        return false;
      case "send_findings":
        this.sendBack(run, binding);
        return false;
      case "finish":
        this.finish(run, binding, action.result, action.note);
        return false;
    }
  }

  private addResult(run: RunRow, nodeId: string, state: Partial<ResultRow> & Pick<ResultRow, "state">): ResultRow {
    const at = this.now();
    return this.store.results.insert({
      id: randomUUID(), runId: run.id, round: run.round, nodeId, kind: run.members[nodeId]?.kind ?? "judge", outcome: null,
      note: null, summary: null, findings: [], tries: 0, nextAt: null, firstFailedAt: null, error: null, runner: null,
      model: null, outputRef: null, exitCode: null, process: null, parts: null, reusedRound: null, createdAt: at,
      updatedAt: at, finishedAt: null, ...state,
    });
  }

  /** The copy judges get. One at a time per run, and tried again until it works. */
  private copy(run: RunRow, binding: BindingRow, after: string | null): void {
    // `nextAt` belongs to what the run waits for, so before its first try a copy has none.
    if (this.copying.has(run.id) || (run.waitKind === "copy" && (run.nextAt ?? 0) > this.now())) return;
    const session = this.sessionOf(binding);
    const failing = outageOf(run).copy;
    // Counted as well as timed, so a computer that slept still gets its tries.
    const lastResort = failing !== undefined && failing.tries >= COPY_TRIES && this.now() - failing.since >= V2_TIMES.copyLimit();
    const done = this.deps.takeCopy({
      runId: run.id, round: run.round, after, cwd: session?.cwd ?? binding.sessionCwd, task: this.taskOf(binding),
      session: { id: binding.sessionId ?? binding.noteKey, cwd: session?.cwd ?? binding.sessionCwd },
      ...(lastResort ? { lastResort } : {}),
    }).then(async (copy) => {
      const current = this.store.runs.get(run.id);
      const round = this.store.roundOf(run.id, run.round);
      if (!round || !current || !v2RunIsOpen(current.state) || current.round !== run.round) return dropCopies(copy.repos);
      const at = this.now();
      this.store.write(() => {
        this.store.rounds.update(round.id, { copies: [...round.copies, copy], updatedAt: at });
        const { copy: _over, ...outage } = outageOf(current);
        this.store.runs.update(run.id, { nextAt: null, outage, updatedAt: at });
      });
    }).catch((error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      const current = this.store.runs.get(run.id);
      if (!current || !v2RunIsOpen(current.state) || current.round !== run.round) return;
      const at = this.now();
      const outage = outageOf(current);
      const before = outage.copy;
      if (before?.error !== text) {
        this.store.event(run.bindingId, run.id, "copy_failed", `The work couldn't be copied: ${text}`, at);
      }
      this.store.runs.update(run.id, { nextAt: at + V2_TIMES.copyRetry(), outage: { ...outage, copy: { error: text, since: before?.since ?? at, tries: (before?.tries ?? 0) + 1 } }, updatedAt: at });
    }).finally(() => {
      this.copying.delete(run.id);
      this.advance(run.id);
    });
    this.copying.set(run.id, done);
  }

  /** What a member reads about its round, fresh. */
  private context(runId: string): RoundContext | null {
    const run = this.store.runs.get(runId);
    const binding = run && this.store.bindings.get(run.bindingId);
    const round = run && this.store.roundOf(runId, run.round);
    const { version, name } = run ? this.named(run.workflowVersionId) : { version: null, name: "" };
    if (!run || !binding || !round || !version) return null;
    return {
      binding, run, round, version, workflowName: name, session: this.sessionOf(binding), task: this.taskOf(binding),
      settle: (row, outcome) => this.settle(row, outcome),
      atWork: (row, on) => this.setAtWork(row, on),
    };
  }

  private setAtWork(row: ResultRow, on: boolean): void {
    if (this.working.has(row.id) === on) return;
    if (on) this.working.add(row.id);
    else this.working.delete(row.id);
    if (!this.stopped) this.publish(row.runId);
  }

  private settle(row: ResultRow, outcome: MemberOutcome): void {
    const live = this.store.results.get(row.id);
    const run = this.store.runs.get(row.runId);
    if (!live || !run || live.state === "done" || !v2RunIsOpen(run.state) || run.round !== live.round) return;
    const at = this.now();
    const done = { state: "done", nextAt: null, error: null, updatedAt: at, finishedAt: at } as const;
    const name = run.members[row.nodeId]?.name ?? "A judge";
    if (run.state === "asking" && run.cardKind === "no_judge" && this.probed(run, live, outcome)) return;
    this.store.write(() => {
      const say = (text: string): void => this.store.event(run.bindingId, run.id, "result", text, at, { nodeId: row.nodeId, round: row.round });
      switch (outcome.is) {
        case "passed":
          this.store.results.update(row.id, {
            ...done, outcome: "passed", summary: outcome.summary ?? null, note: outcome.note ?? null, ...cut(outcome),
          });
          return say(row.kind === "step" ? `${name} is done.` : `${name} passed round ${row.round}.`);
        case "failed":
          this.store.results.update(row.id, { ...done, outcome: "failed", summary: outcome.summary, findings: outcome.findings, ...cut(outcome) });
          return say(`${name} wants changes in round ${row.round}.`);
        case "skipped":
          this.store.results.update(row.id, {
            ...done, outcome: "skipped", note: outcome.note, firstFailedAt: outcome.unavailable ? live.firstFailedAt ?? at : null,
            ...(outcome.tell ? { parts: { ...progressOf(live), tell: outcome.tell } } : {}),
          });
          return say(`${name} was ${row.kind === "step" ? "left" : "skipped"}. ${outcome.note}`);
        case "retry":
          this.store.results.update(row.id, {
            state: "retry", nextAt: outcome.at, error: outcome.error, firstFailedAt: live.firstFailedAt ?? at, updatedAt: at,
          });
          return say(row.kind === "step" ? `GitHub couldn't be asked about the pull request: ${outcome.error}.` : `${name} couldn't run: ${outcome.error}`);
        case "ask":
          this.store.results.update(row.id, { state: "asking", nextAt: null, error: outcome.reason, updatedAt: at });
          return say(`${name} can't go on without you: ${outcome.reason}`);
      }
    });
    this.advance(run.id);
  }

  /**
   * A judge was tried while the card says that none could run. True when it still can't. When it
   * could, the card closes, and the others that were skipped for the same reason get their turn.
   */
  private probed(run: RunRow, row: ResultRow, outcome: MemberOutcome): boolean {
    const at = this.now();
    if (outcome.is !== "passed" && outcome.is !== "failed") {
      const why = outcome.is === "skipped" ? outcome.note : outcome.is === "retry" ? `It couldn't run: ${outcome.error}` : outcome.reason;
      this.store.write(() => {
        this.store.results.update(row.id, { state: "done", outcome: "skipped", note: why, nextAt: null, finishedAt: at, updatedAt: at });
        this.store.runs.update(run.id, { nextAt: at + V2_TIMES.probe(), updatedAt: at });
      });
      this.publish(run.id);
      return true;
    }
    const closing = this.cards.close(run);
    this.store.write(() => {
      closing.persist();
      this.store.runs.update(run.id, { state: "judging", waitKind: null, updatedAt: at });
      for (const other of this.store.resultsOf(run.id)) {
        if (other.round === run.round && other.id !== row.id && wasUnavailable(other)) this.store.results.remove("id = ?", other.id);
      }
      this.store.event(run.bindingId, run.id, "judges_back", "A judge could run again, so the card was closed and the round goes on.", at, { round: run.round });
    });
    closing.publish();
    return false;
  }

  /** While the card is open, one of the judges is tried every few minutes: the one tried longest ago. */
  private probe(run: RunRow): void {
    if (run.state !== "asking" || run.cardKind !== "no_judge" || (run.nextAt ?? 0) > this.now()) return;
    const rows = this.store.resultsOf(run.id).filter((row) => row.round === run.round && row.kind === "judge");
    if (rows.some((row) => row.state !== "done")) return;
    const next = rows.filter((row) => wasUnavailable(row) && !run.members[row.nodeId]?.off).sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))[0];
    if (next) this.store.results.update(next.id, { state: "retry", outcome: null, nextAt: this.now(), finishedAt: null, updatedAt: this.now() });
  }

  private findingsInput(run: RunRow, round: number): FindingsInput {
    const answered = this.store.eventsOf(run.id).filter((event) => {
      const data = event.data as { note?: string | null; round?: number } | null;
      return (event.kind === "card_answered" || event.kind === "rounds_added") && data?.round === round && data.note;
    }).at(-1);
    return {
      runId: run.id,
      round,
      workflowName: this.named(run.workflowVersionId).name,
      note: (answered?.data as { note?: string } | undefined)?.note ?? null,
      stage: this.store.resultsOf(run.id)
        .filter((row) => row.round === round && row.state === "done" && row.outcome !== null && !run.members[row.nodeId]?.off)
        .map((row) => ({
          name: run.members[row.nodeId]?.name ?? "A judge", outcome: row.outcome!, summary: row.summary, note: row.note,
          findings: row.findings, feedback: run.members[row.nodeId]?.feedback ?? null,
        })),
    };
  }

  private sendBack(run: RunRow, binding: BindingRow): void {
    const at = this.now();
    const text = findingsMessage(this.findingsInput(run, run.round));
    this.store.write(() => {
      this.messages.add({ binding, runId: run.id, round: run.round, kind: "findings", text });
      this.closeRound(run, "failed", at);
      this.store.runs.update(run.id, { state: "working", waitKind: "message", nextAt: null, updatedAt: at });
      this.store.event(binding.id, run.id, "findings", `The findings of round ${run.round} go back to the session.`, at);
    });
  }

  private finish(run: RunRow, binding: BindingRow, result: NonNullable<RunRow["result"]>, note: string | null): void {
    const at = this.now();
    const closing = this.cards.close(run);
    const rows = this.store.resultsOf(run.id);
    const repos = this.store.roundOf(run.id, run.round)?.copies.at(-1)?.repos ?? [];
    const persist = (): void => {
      closing.persist();
      this.closeRound(run, "passed", at);
      this.store.runs.update(run.id, {
        state: "finished", result, notes: [...(note ? [note] : []), ...notesOf(run, rows, repos)],
        waitKind: null, nextAt: null, endedAt: at, updatedAt: at,
      });
      this.store.event(binding.id, run.id, "finished", `The run finished after round ${run.round}.`, at, { result });
    };
    const missing = rows.find((row) => row.round === run.round && progressOf(row).tell === "no_pull_request");
    // The card and the end of the run are one write, so you are always told.
    if (missing) this.cards.tell(run, binding, this.missingCard(run, missing), persist);
    else this.store.write(persist);
    closing.publish();
    this.afterEnd(run.id);
    this.lookAfter(run, binding, repos);
  }

  /** Commits and files the judges never saw, and commits that weren't pushed. They hold nothing up. */
  private lookAfter(run: RunRow, binding: BindingRow, repos: readonly CopyRepo[]): void {
    const cwd = this.sessionOf(binding)?.cwd ?? binding.sessionCwd;
    const done = (this.deps.leftovers ?? leftovers)({ cwd, task: this.taskOf(binding), copies: repos }).then((found) => {
      const current = this.store.runs.get(run.id);
      if (!current || found.length === 0) return;
      this.store.runs.update(run.id, { notes: [...new Set([...current.notes, ...found])], updatedAt: this.now() });
      this.publish(run.id);
    }).catch((error: unknown) => {
      console.error("workflows v2: the checkouts could not be read after a run", error);
    }).finally(() => this.lookingAfter.delete(done));
    this.lookingAfter.add(done);
  }

  private closeRound(run: RunRow, outcome: "passed" | "failed", at: number): void {
    const round = this.store.roundOf(run.id, run.round);
    if (round) this.store.rounds.update(round.id, { outcome, updatedAt: at });
  }

  private missingCard(run: RunRow, row: ResultRow): CardText {
    return {
      kind: "no_pull_request", nodeId: row.nodeId, question: "Should the session be asked for it again?",
      body: [
        `${this.named(run.workflowVersionId).name} has finished, but no pull request is open. ${row.note ?? ""}${progressOf(row).reminders > 0 ? " The session was reminded twice." : ""}`,
        run.prs.length > 0 ? `**There already**\n\n${run.prs.map((pr) => `- [${pr.repoSlot}, #${pr.number}](${pr.url}) is ${pr.state}`).join("\n")}` : "",
        "This card closes by itself when the pull request appears.",
        `[Open the run](#/runs/${run.id})`,
      ].filter(Boolean).join("\n\n"),
    };
  }

  // ---- steps and pull requests ----

  private openSteps(run: RunRow): ResultRow[] {
    return this.store.resultsOf(run.id).filter((row) => row.round === run.round && row.kind === "step" && row.state !== "done");
  }

  /** The session called `submit_work` during a step. */
  stepSubmitted(run: RunRow): void {
    const round = this.context(run.id);
    if (round) for (const row of this.openSteps(run)) this.deps.steps?.submitted(row, round);
  }

  /** You pressed **Skip this step**. False when no step is open. */
  skipStep(run: RunRow): boolean {
    const [row] = this.openSteps(run);
    if (row) this.settle(row, { is: "skipped", note: "You skipped it." });
    return row !== undefined;
  }

  /** What was found on GitHub or by the Registry. A pull request is never forgotten, only updated. */
  setPullRequests(runId: string, found: readonly RunPullRequest[]): void {
    const run = this.store.runs.get(runId);
    if (!run || found.length === 0) return;
    const prs = new Map(run.prs.map((pr) => [pr.url, pr]));
    for (const pr of found) prs.set(pr.url, pr);
    const next = [...prs.values()].sort((a, b) => a.repoSlot.localeCompare(b.repoSlot) || a.number - b.number);
    if (JSON.stringify(next) === JSON.stringify(run.prs)) return;
    this.store.runs.update(runId, { prs: next, updatedAt: this.now() });
    this.publish(runId);
  }

  /** What Mission Control's own poller knows, so a merge is noticed without asking GitHub again. */
  private readPullRequests(run: RunRow, binding: BindingRow): void {
    const session = this.sessionOf(binding);
    if (!session) return;
    const task = this.taskOf(binding);
    const known = (session.task?.repoPrs ?? []).map((repo) => ({
      slot: slotOfRepoRoot(task, repo.repoRoot), url: repo.prUrl, state: repo.prState,
    }));
    if (session.prUrl && !known.some((pr) => pr.url === session.prUrl)) known.push({ slot: "repo-01", url: session.prUrl, state: session.prState });
    this.setPullRequests(run.id, known.flatMap(({ slot, url, state }): RunPullRequest[] => {
      const number = url ? parsePrUrl(url)?.number : undefined;
      if (!url || number === undefined || (state !== "open" && state !== "merged" && state !== "closed")) return [];
      const before = run.prs.find((pr) => pr.url === url);
      // One that was over before this run saw it open belongs to earlier work.
      if (!before && (state !== "open" || !v2RunIsOpen(run.state))) return [];
      const repoSlot = before?.repoSlot ?? slot;
      // A repository the task doesn't have isn't part of this run.
      return repoSlot ? [{ repoSlot, url, number, state }] : [];
    }));
  }

  /** Runs that finished keep their pull requests current, and look out for one that never came. */
  private watchFinished(): void {
    for (const binding of this.store.activeBindings()) {
      const run = this.store.latestRunOf(binding.id);
      if (run?.state !== "finished") continue;
      this.readPullRequests(run, binding);
      this.deps.steps?.watch(run, binding);
    }
  }

  /** The pull request a finished run went without is there now. */
  pullRequestAppeared(runId: string): void {
    const run = this.store.runs.get(runId);
    if (!run) return;
    this.closeCard(run);
    this.store.event(run.bindingId, runId, "pull_request", "The pull request is there now.", this.now());
    this.publish(runId);
  }

  /** Close the card a finished run left you. */
  closeCard(run: RunRow): void {
    if (!run.cardReviewId) return;
    const closing = this.cards.close(run);
    this.store.write(closing.persist);
    closing.publish();
    this.publish(run.id);
  }

  /** Ask for the pull request once more. The run stays finished. Answers with why it can't. */
  private askAgain(run: RunRow): string | (() => void) {
    const binding = this.store.bindings.get(run.bindingId);
    const asked = this.store.messagesOf(run.id).filter((message) => message.kind === "step" && message.nodeId === run.cardNodeId).at(-1);
    if (binding?.state !== "active" || !this.sessionOf(binding) || !asked) {
      return "The session is gone, so it can't be asked again. Close this card instead.";
    }
    return () => {
      this.messages.add({
        binding, runId: run.id, round: asked.round, nodeId: asked.nodeId, kind: "step", text: askedAgain(asked.text, randomUUID().slice(0, 8)),
      });
    };
  }

  private cardText(action: Extract<Action, { do: "open_card" }>, run: RunRow, facts: DecideFacts): CardText {
    const { name } = this.named(run.workflowVersionId);
    const rows = this.store.resultsOf(run.id);
    const nameOf = (nodeId: string): string => run.members[nodeId]?.name ?? "A judge";
    const findings = openFindings(rows, nameOf);
    const link = `[Open the run](#/runs/${run.id})`;
    const shown = findings.slice(0, 12).map((finding) => `- **${finding.judge}:** ${finding.title}`);
    if (findings.length > shown.length) shown.push(`- and ${findings.length - shown.length} more`);
    const open = shown.length > 0 ? `**Still open**\n\n${shown.join("\n")}` : "";
    const judge = action.nodeId ? nameOf(action.nodeId) : "";
    const body: Partial<Record<V2CardKind, string[]>> = {
      rounds_used_up: [
        `${name} has reviewed this work ${run.round} times, and the last round still wants changes.`,
        open,
        unseen(run, rows) ? `**Not run in this round:** ${unseen(run, rows)}. If you accept the work, they are skipped.` : "",
      ],
      judge_limit: [
        `${judge} has sent the work back ${objections(facts, action.nodeId ?? "")} times, which is more than this workflow allows without asking you.`,
        open,
      ],
      command_cant_run: [`${judge} can't run: ${action.reason ?? "no reason was given"}`],
      no_judge: [
        `None of the judges of round ${run.round} could run, so nobody has looked at this work yet. One of them is tried again every ${minutes(V2_TIMES.probe())}. When one answers, this card closes by itself and the review goes on.`,
        rows.filter((row) => row.round === run.round && wasUnavailable(row)).map((row) => `- **${nameOf(row.nodeId)}:** ${row.note ?? "it couldn't run"}`).join("\n"),
      ],
    };
    const question: Partial<Record<V2CardKind, string>> = {
      rounds_used_up: "What should happen with this work?",
      judge_limit: `What should happen with ${judge}?`,
      command_cant_run: `What should happen with ${judge}?`,
      no_judge: "Should the run go on without a review?",
    };
    return {
      kind: action.card, nodeId: action.nodeId, question: question[action.card] ?? "What should happen?",
      body: [...(body[action.card] ?? []), link].filter(Boolean).join("\n\n"),
    };
  }

  // ---- time ----

  /** Everything a timer drives: retries, members that watch something, and messages that wait. */
  sweep(): void {
    if (this.stopped) return;
    for (const run of this.store.openRuns()) {
      try {
        this.probe(run);
        const bound = this.store.bindings.get(run.bindingId);
        if (bound) this.readPullRequests(run, bound);
        for (const row of this.store.resultsOf(run.id)) {
          if (row.state === "done" || row.round !== run.round) continue;
          const round = this.context(run.id);
          if (round) this.deps.members[row.kind]?.check(row, round);
        }
        this.advance(run.id);
      } catch (error) {
        console.error(`workflows v2: run ${run.id} could not be looked at`, error);
      }
    }
    this.tend.attend();
    this.watchFinished();
    this.messages.pump();
  }

  // ---- telling the rest of Mission Control ----

  publish(runId: string): void {
    let run = this.store.runs.get(runId);
    if (!run) return;
    // A judge's row changes without its run. The page reads its run again when `updatedAt` moves.
    const newest = Math.max(...this.store.resultsOf(runId).map((row) => row.updatedAt));
    if (newest > run.updatedAt) {
      this.store.runs.update(runId, { updatedAt: newest });
      run = { ...run, updatedAt: newest };
    }
    const summary = this.summary(run);
    const text = JSON.stringify(summary);
    if (this.published.get(runId) === text) return;
    this.published.set(runId, text);
    observeV2Run(this.observed(run), this.store.resultsOf(runId), this.now());
    this.deps.registry.upsertWorkflowRun(summary, "v2");
  }

  /** What telemetry reads of a run. */
  private observed(run: RunRow) {
    const workflowId = this.deps.workflows.getWorkflowVersionById(run.workflowVersionId)?.workflowId ?? null;
    const workflow = workflowId ? this.deps.workflows.getWorkflow(workflowId) : null;
    return { run, binding: this.store.bindings.get(run.bindingId)!, workflowId, builtin: workflow ? Boolean(workflow.builtin) : null };
  }

  /** A message or the binding moved. The page reads its run again when the summary changes. */
  private publishLatest(bindingId: string): void {
    const run = this.store.latestRunOf(bindingId);
    if (!run) return this.publishBinding(bindingId);
    this.store.runs.update(run.id, { updatedAt: this.now() });
    this.publish(run.id);
  }

  /** Set by the port, which knows how a binding is shown. */
  publishBinding: (bindingId: string) => void = () => {};

  forget(runId: string): void {
    this.published.delete(runId);
    this.deps.registry.removeWorkflowRun(runId);
  }

  /** Whether a restart now would throw work away: a copy, a judge's call or a message under way. */
  busy(): boolean {
    return this.copying.size > 0 || this.store.openRuns().some((run) => this.messages.typingInto(run.bindingId)
      || this.store.resultsOf(run.id).some((row) => row.state === "running" && row.kind !== "step"));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    // Rows stay as they are: a judge that was running is asked again after the restart, and a
    // Command starts again. Waited for, so that a Command's processes end before the daemon does.
    const running = this.store.openRuns().flatMap((run) => this.store.resultsOf(run.id)).filter((row) => row.state === "running");
    await Promise.all(running.map((row) => this.cancel(row)));
    await Promise.all([...this.copying.values(), ...this.lookingAfter]);
    await this.deps.members.step?.settled?.();
    await this.tend.settled();
    await this.messages.stop();
  }

  /** Every copy, lookup and message under way has ended. For tests. */
  async settled(): Promise<void> {
    await this.tend.settled();
    await Promise.all(this.copying.values());
    await this.deps.members.step?.settled?.();
    await this.messages.settled();
    await Promise.all(this.lookingAfter);
  }
}

/** At least this often a copy is tried before the round goes on with less. */
const COPY_TRIES = 3;

const cut = ({ planCut }: { planCut?: true }): { parts?: JudgeParts } => (planCut ? { parts: { planCut } } : {});

const minutes = (ms: number): string => {
  const count = Math.max(1, Math.round(ms / 60_000));
  return count === 1 ? "minute" : `${count} minutes`;
};

const STARTED_BY: Record<V2RoundStarter, string> = {
  session: "The session submitted its work.",
  operator: "You submitted the work.",
  mission_control: "Mission Control submitted the work.",
};

/** The judges and Commands this round never reached, by name. */
function unseen(run: RunRow, rows: readonly ResultRow[]): string {
  const seen = new Set(rows.filter((row) => row.round === run.round).map((row) => row.nodeId));
  return Object.entries(run.members).filter(([nodeId, member]) => !seen.has(nodeId) && member.kind !== "step" && !member.off)
    .map(([, member]) => member.name).join(", ");
}

/** A run's own copy of its members, so what you change on it stays with it. */
export function membersOf(version: WorkflowVersion, binding: Pick<BindingRow, "judgeLimitRounds" | "judgeLimitThen">): Record<string, MemberState> {
  const members: Record<string, MemberState> = {};
  for (const node of version.graph.nodes) {
    const kind = memberKindOf(node.kind);
    if (!kind) continue;
    const inspector = node.kind === "check" && WORKFLOW_COMMAND_INTERPRETERS[node.slot] === "inspector";
    members[node.id] = {
      kind,
      name: node.kind === "persona" ? node.persona.name : node.kind === "session_action" ? node.action.name : node.kind === "check" ? commandMemberName(node.slot) : node.id,
      limit: kind === "judge" || inspector ? binding.judgeLimitRounds : null,
      atLimit: binding.judgeLimitThen,
      // Local Inspector is an extra pair of eyes. A run never waits for you because of it.
      mayAsk: !inspector,
      recheck: node.kind === "persona" && node.recheckAfterRepair === true,
      off: false,
      offNote: null,
      feedback: null,
    };
  }
  return members;
}
