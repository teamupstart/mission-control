import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { Session } from "@shared/types.ts";
import type { V2Wait } from "@shared/workflow-v2/lists.ts";
import { V2_SUBMIT_LIMITS } from "@shared/workflow-v2/requests.ts";
import { sessionMessages, transcriptFor } from "../harness/index.ts";
import type { SdkTurnFailure, TurnEnd } from "../harness/types.ts";
import { harnessUsageBlockedUntil } from "../harness/usage-windows.ts";
import { noteKeyFor } from "../registry.ts";
import { transferForNote } from "../session-transfers/store.ts";
import { continueAt } from "./continue.ts";
import type { V2Engine } from "./engine.ts";
import { NO_SUMMARY, continueMessage, reminderMessage } from "./instructions.ts";
import { deliveryBlocked } from "./messages.ts";
import { holding, quiet, type Quiet } from "./quiet.ts";
import type { BindingRow, MessageRow, RunRow } from "./store.ts";
import { V2_TIMES } from "./times.ts";
import { hasWork, type HasWork } from "./work.ts";

// Looks after every bound session while the work is in its hands: before the first round, and
// while it makes changes. A session that forgets to submit is reminded once and then submitted
// for, and one whose turn failed is told to go on (plan sections 3.2 and 5).

export interface Waiting { for: V2Wait; until: number | null; text: string }

/** What a session has done since a message to it, as a step reads it. */
export interface Standing {
  /** A turn began after the message. */
  began: boolean;
  /** That turn has ended, and nothing of it is still open. */
  over: boolean;
  /** The session has stopped for long enough to be reminded. */
  quiet: boolean;
  /** Its turns can't be seen, so only what they leave behind tells. */
  unseen: boolean;
}

/** Tests replace what reads a transcript, Git or the account's usage. */
export interface TendParts {
  /** How a terminal session's last turn ended. `unseen` when its harness never tells. */
  turnEnd?: (session: Session) => TurnEnd | "unseen" | null;
  hasWork?: HasWork;
  blockedUntil?: typeof harnessUsageBlockedUntil;
  lastReply?: (session: Session) => string | null;
}

type Act = "remind" | "submit" | "continue" | null;
interface Next { act: Act; waiting: Waiting }

/** What was found out about one session since it last did something. */
interface WorkSeen { key: string; work: boolean | null; again: number; looking: Promise<void> | null }

export class V2Tend {
  private readonly parts: Required<TendParts>;
  private readonly work = new Map<string, WorkSeen>();
  private readonly shown = new Map<string, string>();
  /** Sessions whose turn you stopped, until it has ended. Its error is no failure. */
  private readonly stopping = new Set<string>();

  constructor(private readonly engine: V2Engine, parts: TendParts = {}) {
    this.parts = {
      turnEnd: parts.turnEnd ?? turnEndReader(),
      hasWork: parts.hasWork ?? hasWork,
      blockedUntil: parts.blockedUntil ?? harnessUsageBlockedUntil,
      lastReply: parts.lastReply ?? lastReplyOf,
    };
  }

  private get store() { return this.engine.store; }

  // ---- what the session did ----

  /** A turn of a session Mission Control runs itself ended. */
  turnDone(sessionId: string, failure: SdkTurnFailure | null): void {
    const stopped = this.stopping.delete(sessionId);
    const binding = this.boundTo(sessionId);
    if (!binding) return;
    if (failure && !stopped) this.turnFailed(binding, failure, this.engine.now());
    else this.wentOn(binding);
  }

  /** You pressed Stop. That is a word from you, and what the turn ends with isn't a failure. */
  turnStopped(sessionId: string): void {
    const binding = this.boundTo(sessionId);
    if (!binding) return;
    if (this.engine.deps.registry.getSession(sessionId)?.state !== "idle") this.stopping.add(sessionId);
    this.store.event(binding.id, this.store.openRunOf(binding.id)?.id ?? null, "turn_stopped", "You stopped the session's turn.", this.engine.now());
    this.wentOn(binding);
  }

  /** When you last pressed Stop, or 0. */
  private stoppedAt(binding: BindingRow): number {
    return this.store.events.first("binding_id = ? AND kind = 'turn_stopped' ORDER BY created_at DESC", binding.id)?.createdAt ?? 0;
  }

  private boundTo(sessionId: string): BindingRow | null {
    return this.store.bindings.first("state = 'active' AND session_id = ?", sessionId);
  }

  private turnFailed(binding: BindingRow, failure: SdkTurnFailure, at: number): void {
    if (binding.turnFailure !== null && binding.turnFailureAt === at) return;
    this.store.bindings.update(binding.id, {
      turnFailure: failure.kind, turnFailureAt: at,
      nextAt: continueAt(failure.kind, at, binding.continueTries, this.blocked(binding, failure.kind, at)), updatedAt: this.engine.now(),
    });
    // The daemon retries an overloaded model by itself first, and the session stays at work meanwhile.
    if (failure.kind === "capacity" && this.engine.sessionOf(binding)?.state !== "idle") return;
    this.store.event(binding.id, this.store.openRunOf(binding.id)?.id ?? null, "turn_failed", `The session's turn failed: ${failure.message}`, this.engine.now());
  }

  private wentOn(binding: BindingRow): void {
    this.engine.messages.dropContinue(binding.id);
    if (binding.turnFailure === null && binding.continueTries === 0) return;
    this.store.bindings.update(binding.id, { turnFailure: null, turnFailureAt: null, continueTries: 0, nextAt: null, updatedAt: this.engine.now() });
  }

  private blocked(binding: BindingRow, kind: SdkTurnFailure["kind"], at: number): number | null {
    return kind === "exhausted" ? this.parts.blockedUntil(binding.sessionAgent, this.engine.now(), at) : null;
  }

  /** What a terminal session's transcript says, and whether a usage limit has been lifted early. */
  private readTurn(binding: BindingRow, session: Session): void {
    if (session.runtime !== "sdk" && session.state === "idle") {
      const end = this.parts.turnEnd(session);
      if (end && end !== "unseen") {
        if (end.failure && !end.stopped) {
          // Stop took back what came before it, and the transcript still ends with that.
          if (end.at > this.stoppedAt(binding)) this.turnFailed(binding, end.failure, end.at);
        }
        else if (binding.turnFailureAt !== null && end.at >= binding.turnFailureAt) this.wentOn(binding);
      }
    }
    const { turnFailure, turnFailureAt, nextAt, continueTries } = this.store.bindings.get(binding.id)!;
    if (turnFailure !== "exhausted" || turnFailureAt === null || nextAt === null) return;
    const blocked = this.blocked(binding, turnFailure, turnFailureAt);
    const reset = (blocked ?? this.engine.now()) + V2_TIMES.afterReset();
    const next = continueTries > 0 ? Math.max(nextAt, blocked === null ? 0 : reset) : blocked === null ? Math.min(nextAt, reset) : reset;
    if (next !== nextAt) this.store.bindings.update(binding.id, { nextAt: next });
  }

  // ---- what happens next ----

  /** Every bound session, on every sweep. */
  attend(): void {
    for (const binding of this.store.activeBindings()) {
      try {
        this.one(binding.id);
      } catch (error) {
        console.error(`workflows v2: binding ${binding.id} could not be looked at`, error);
      }
    }
  }

  private one(bindingId: string): void {
    const binding = this.store.bindings.get(bindingId);
    if (binding?.state !== "active") return;
    const now = this.engine.now();
    const session = this.engine.sessionOf(binding);
    if (!session) {
      const known = binding.sessionId ? this.engine.deps.registry.getSession(binding.sessionId) : undefined;
      // It may be there still, with another conversation. An ended one stays until it is removed.
      if (binding.sessionLeftAt === null && (!known || noteKeyFor(known) !== binding.noteKey)) {
        this.store.bindings.update(binding.id, { sessionLeftAt: now, updatedAt: now });
      }
      const run = this.inHand(binding)?.run;
      if (run && binding.sessionLeftAt !== null && now >= binding.sessionLeftAt + V2_TIMES.noSession()) {
        return this.engine.stopRun(run.id, "Its session was gone for a day.");
      }
    } else {
      this.readTurn(binding, session);
    }
    const next = this.next(this.store.bindings.get(bindingId)!);
    if (next?.act) this.carryOut(next.act, bindingId);
    this.show(bindingId);
  }

  private carryOut(act: Exclude<Act, null>, bindingId: string): void {
    const { engine, store } = this;
    const binding = store.bindings.get(bindingId)!;
    const run = store.openRunOf(bindingId);
    const at = engine.now();
    const id = randomUUID().slice(0, 8);
    const about = { binding, runId: run?.id ?? null, round: run?.round ?? null };
    switch (act) {
      case "submit": {
        const session = engine.sessionOf(binding);
        const said = session && this.parts.lastReply(session);
        engine.startRound(binding, "mission_control", said ? said.slice(0, V2_SUBMIT_LIMITS.summaryChars) : NO_SUMMARY);
        return;
      }
      case "remind": {
        const { version, name } = engine.named(binding.workflowVersionId);
        const knowsHow = store.messagesOfBinding(bindingId).some((message) => message.sentAt !== null
          && message.sessionId === binding.sessionId && (message.kind === "reminder" || message.kind === "instructions"));
        store.write(() => {
          engine.messages.add({
            ...about, kind: "reminder",
            text: reminderMessage({ id, workflowName: name, version, after: run && { runId: run.id, round: run.round }, knowsHow }),
          });
          store.bindings.update(bindingId, { remindedAt: at, updatedAt: at });
          store.event(bindingId, run?.id ?? null, "reminder", "The session stopped without submitting, so it is reminded once.", at);
        });
        return;
      }
      case "continue": {
        const kind = binding.turnFailure as SdkTurnFailure["kind"];
        const tries = binding.continueTries + 1;
        store.write(() => {
          engine.messages.add({ ...about, kind: "continue", text: continueMessage(id) });
          store.bindings.update(bindingId, { continueTries: tries, nextAt: continueAt(kind, at, tries, null), updatedAt: at });
          store.event(bindingId, run?.id ?? null, "continue", "The session is told to go on after its failed turn.", at);
        });
      }
    }
  }

  /** The work is in the session's hands: no round has started, or it makes the changes of one. */
  private inHand(binding: BindingRow): { run: RunRow | null } | null {
    const run = this.store.latestRunOf(binding.id);
    if (!run) return { run: null };
    return run.state === "working" || run.state === "step" ? { run } : null;
  }

  private next(binding: BindingRow): Next | null {
    const hand = this.inHand(binding);
    if (!hand) return null;
    const { run } = hand;
    const wait = (kind: V2Wait, text: string, until: number | null = null): Next => ({ act: null, waiting: { for: kind, until, text } });
    if (!run && binding.triggerMode === "manual") {
      return wait("manual_start", binding.pendingSubmission
        ? "The session has submitted its work. The review starts when you start it."
        : "The review starts when you start it.");
    }
    if (transferForNote(binding.noteKey)) return wait("no_session", "The session is moving to a terminal. This goes on there.");
    const session = this.engine.sessionOf(binding);
    const own = this.engine.messages.open(binding);
    const onlyShows = deliveryBlocked(binding, session);
    if (run && session && onlyShows) {
      const shown = this.store.messagesOf(run.id).filter((item) => (item.kind === "findings" || item.kind === "step") && item.round === run.round).at(-1);
      if (shown?.state === "preview" && run.state === "step") {
        return wait("preview_delivery", `${this.stepName(run)} is ready below. Nothing is typed into the session, so copy it there yourself. You can also skip this step.`);
      }
      if (shown?.kind === "findings" && shown.state === "preview") {
        return wait("preview_delivery", "The findings are ready below. Nothing is typed into the session, so copy them to it yourself.");
      }
    }
    const step = run?.state === "step" ? this.store.resultsOf(run.id).find((row) => row.kind === "step" && row.state === "retry" && (row.nextAt ?? 0) > this.engine.now()) : undefined;
    if (step) {
      return wait("github", `GitHub couldn't be asked about the pull request: ${step.error}. If it still can't be asked after the last try, the run goes on with a note.`, step.nextAt);
    }
    const verdict = quiet(this.facts(binding, run, session, own));
    if (!verdict.quiet) {
      if (verdict.for === "failed_turn" && onlyShows) {
        return wait("preview_delivery", `${verdict.text} Nothing is typed into it, so tell it to go on yourself.`);
      }
      if (verdict.look) this.lookForWork(binding, session!);
      const due = verdict.for === "failed_turn" && verdict.until !== null && verdict.until <= this.engine.now() && own === null;
      return { act: due ? "continue" : null, waiting: { for: verdict.for, until: verdict.until, text: this.sentence(verdict, binding, run, own, onlyShows) } };
    }
    if (run?.state === "step") return wait("step", `The session has stopped. Mission Control is checking whether ${this.stepName(run)} is done.`);
    if (run && onlyShows) {
      return wait("preview_delivery", "The session has stopped. Nothing is typed into it, so it submits when you tell it to, or you submit for it.");
    }
    const remind = !onlyShows && binding.remindedAt === null;
    return { act: remind ? "remind" : "submit", waiting: { for: "session_work", until: this.engine.now(), text: remind ? "The session is about to be reminded." : "Mission Control is submitting the work." } };
  }

  private facts(binding: BindingRow, run: RunRow | null, session: Session | null, own: MessageRow | null): Parameters<typeof quiet>[0] {
    const { registry } = this.engine.deps;
    const last = this.engine.messages.lastSent(binding.id);
    const driven = session?.runtime === "sdk";
    const end = session && !driven ? this.parts.turnEnd(session) : null;
    const goal = session && registry.getGoal(session.id);
    // What a task was launched with isn't you talking to its session.
    const launched = goal?.promptRevision === 1 && this.engine.taskOf(binding) !== null;
    const operatorAt = Math.max(
      launched ? 0 : goal?.latestPromptAcceptedAt ?? 0, this.stoppedAt(binding),
      end !== null && end !== "unseen" && end.stopped ? end.at : 0,
    );
    // Findings or a reminder that came after the failure got the session going again.
    const over = last !== null && last.kind !== "continue" && (last.sentAt ?? 0) > (binding.turnFailureAt ?? 0);
    return {
      now: this.engine.now(),
      session,
      goneUntil: run && binding.sessionLeftAt !== null ? binding.sessionLeftAt + V2_TIMES.noSession() : null,
      question: session !== null && this.engine.messages.asksYou(session),
      seen: driven || end !== "unseen",
      ended: driven || end !== null,
      failure: binding.turnFailure !== null && !over ? { kind: binding.turnFailure as SdkTurnFailure["kind"], nextAt: binding.nextAt } : null,
      operatorAt: operatorAt || null,
      ownAt: last?.sentAt ?? null,
      own: own && { nextAt: own.nextAt },
      // Only the first round needs something to review. After that the judges have asked for it.
      work: run ? true : session && this.workOf(binding, session),
    };
  }

  /** The reason the session isn't quiet, and what follows from it. */
  private sentence(verdict: Exclude<Quiet, { quiet: true }>, binding: BindingRow, run: RunRow | null, own: MessageRow | null, onlyShows: boolean): string {
    const { text } = verdict;
    if (run?.state === "step") return this.stepSentence(verdict, run);
    const messageWaits = own?.kind === "findings" ? "The findings wait until then." : "";
    const add = (...more: string[]): string => [text, ...more].filter(Boolean).join(" ");
    switch (verdict.for) {
      case "session_work":
        if (run && verdict.until === null) return `The session is making the changes from round ${run.round}. It submits when it is done, or you can submit for it.`;
        if (verdict.until === null || (run && onlyShows)) return text;
        return add(!onlyShows && binding.remindedAt === null ? "If it doesn't submit, it is reminded once." : "If it doesn't submit, Mission Control submits for it.");
      case "message":
        if (own?.state === "unsure") return "A message may not have reached the session. It is sent again if the session stays idle.";
        return own?.kind === "findings" ? "The findings are sent as soon as the session is idle." : text;
      case "failed_turn": return add("It is told to go on.");
      case "no_session": return add(run ? "The run goes on in the task's next session." : "The workflow waits for the task's next session.");
      default: return add(messageWaits);
    }
  }

  private stepName(run: RunRow): string {
    const row = this.store.resultsOf(run.id).find((item) => item.round === run.round && item.kind === "step" && item.state !== "done");
    return `the step ${(row && run.members[row.nodeId]?.name) ?? "it was given"}`;
  }

  private stepSentence(verdict: Exclude<Quiet, { quiet: true }>, run: RunRow): string {
    const { text } = verdict;
    switch (verdict.for) {
      case "session_work": return verdict.until === null ? `The session is doing ${this.stepName(run)}.` : text;
      case "session_unseen": return `Mission Control can't see how this session's turns end. This goes on when what ${this.stepName(run)} asks for is there, when the session submits, or when you skip the step.`;
      case "message": return `The session gets ${this.stepName(run)} as soon as it is idle.`;
      case "failed_turn": return `${text} It is told to go on.`;
      case "no_session": return `${text} The run goes on in the task's next session.`;
      default: return text;
    }
  }

  /** What the bound session did since `since`, for a step that waits for it. */
  standing(binding: BindingRow, since: number): Standing {
    const session = this.engine.sessionOf(binding);
    const run = this.store.openRunOf(binding.id);
    const facts = this.facts(binding, run, session, this.engine.messages.open(binding));
    const held = holding(facts);
    const now = this.engine.now();
    const last = session?.lastActivity ?? 0;
    const began = last > since;
    const stopped = quiet(facts);
    return {
      began,
      over: began && held === null && now - last >= V2_TIMES.settle(),
      quiet: stopped.quiet,
      unseen: !stopped.quiet && stopped.for === "session_unseen",
    };
  }

  // ---- whether there is something to review ----

  private workOf(binding: BindingRow, session: Session): boolean | null {
    const seen = this.work.get(binding.id);
    return seen?.key === workKey(session) ? seen.work : null;
  }

  /** Once each time the session stops, not on every sweep. */
  private lookForWork(binding: BindingRow, session: Session): void {
    const key = workKey(session);
    const before = this.work.get(binding.id);
    if (before?.key === key && (before.looking || before.again > this.engine.now())) return;
    const seen: WorkSeen = { key, work: null, again: 0, looking: null };
    this.work.set(binding.id, seen);
    seen.looking = this.parts.hasWork({
      cwd: session.cwd ?? binding.sessionCwd, task: this.engine.taskOf(binding), sessionId: session.id,
      evidence: this.store.evidenceOf(binding.id).length > 0,
    }).then((work) => {
      seen.work = work;
    }).catch((error: unknown) => {
      console.error("workflows v2: the session's changes could not be read", error);
      seen.again = this.engine.now() + V2_TIMES.workRetry();
    }).finally(() => {
      seen.looking = null;
      if (seen.work === null || this.engine.isStopped) return;
      try {
        this.one(binding.id);
        this.engine.messages.pump();
      } catch (error) {
        console.error(`workflows v2: binding ${binding.id} could not be looked at`, error);
      }
    });
  }

  async settled(): Promise<void> {
    await Promise.all([...this.work.values()].map((seen) => seen.looking));
  }

  // ---- what you see ----

  /** What a run in the session's hands waits for, or null when the judges or you have it. */
  waiting(binding: BindingRow): Waiting | null {
    return this.next(binding)?.waiting ?? null;
  }

  /** What the session's card says. During a run only what you may not expect, because the run has a page. */
  onCard(binding: BindingRow): Waiting | null {
    if (binding.state !== "active") return null;
    const waiting = this.waiting(binding);
    return waiting && this.store.latestRunOf(binding.id) && waiting.for === "session_work" ? null : waiting;
  }

  /** Tell the dashboard when what the session waits for has changed. */
  private show(bindingId: string): void {
    const binding = this.store.bindings.get(bindingId);
    if (binding?.state !== "active") return;
    const waiting = this.waiting(binding);
    const run = waiting && this.store.openRunOf(bindingId);
    const text = JSON.stringify([run?.id, waiting]);
    if (this.shown.get(bindingId) === text) return;
    this.shown.set(bindingId, text);
    if (run) {
      this.store.runs.update(run.id, { waitKind: waiting.for, nextAt: waiting.until, updatedAt: this.engine.now() });
      this.engine.publish(run.id);
    }
    this.engine.publishBinding(bindingId);
  }
}

const workKey = (session: Session): string => `${session.id}:${session.lastActivity ?? 0}`;

/** Reads the end of a transcript again only once it has grown. */
function turnEndReader(): Required<TendParts>["turnEnd"] {
  const read = new Map<string, { path: string; size: number; end: TurnEnd | null }>();
  return (session) => {
    const spec = transcriptFor(session);
    if (!spec?.turnEnd) return "unseen";
    const path = spec.locate(session);
    const size = path ? statSync(path, { throwIfNoEntry: false })?.size : undefined;
    if (!path || size === undefined) return null;
    const before = read.get(session.id);
    if (before?.path === path && before.size === size) return before.end;
    const end = spec.turnEnd(path);
    read.set(session.id, { path, size, end });
    return end;
  };
}

/** The last thing the session said, which stands in for the summary it didn't write. */
function lastReplyOf(session: Session): string | null {
  const located = sessionMessages(session);
  if (!located) return null;
  try {
    const { messages } = located.read.window(located.path, 0, 40);
    return messages.filter((message) => message.role === "assistant" && message.text.trim()).at(-1)?.text.trim() ?? null;
  } catch {
    return null;
  }
}
