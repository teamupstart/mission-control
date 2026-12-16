import { createHash } from "node:crypto";
import { isRequestInputQuestion } from "@shared/async-input.ts";
import { activePaneDialog, awaitsOperator, lastCompletedWorkGeneration } from "@shared/session.ts";
import type { ReviewItem, Session, SessionBlockerKind, WorkCycleSummary } from "@shared/types.ts";
import type { SpokenWorkUpdate } from "@shared/voice-direct-answers.ts";
import { announcementKey } from "@shared/voice-announcements.ts";
import { conversationBlock } from "./conversation-answer.ts";

const PROGRESS_INTERVAL = 180_000;
const TRANSITION_GRACE = 1200;
const BLOCKER_LINES: Record<SessionBlockerKind, string> = {
  question: "I’m waiting for someone else to answer a question.",
  dependency: "I’m blocked by a dependency. Check the session for details.",
  service: "I’m waiting for a service. Check the session for details.",
  other: "I’m blocked. Check the session for details.",
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

interface Episode {
  lastProgress: number;
  seen: Set<string>;
}

interface Completion {
  logicalKey: string;
  dueAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  retry: boolean;
  renewed: boolean;
  revision: number;
  cue?: WorkCue;
}

interface InputNeed {
  key: string;
  generation?: number;
  handedOff: boolean;
  pane: boolean;
  reviewId?: string;
}

export interface WorkCue {
  key: string;
  line: string;
  valid(): boolean;
  ready?(): boolean | "pending";
  handedOff?(): void;
  settled?(): void;
  need?: boolean;
}

interface WorkPorts {
  session(): Session | undefined;
  pendingReviews?(sessionId: string): ReviewItem[];
  speak(cue: WorkCue): boolean;
  correcting?(generation: number): boolean;
  refresh(): void;
  now(): number;
}

function manual(session: Session) {
  return !!activePaneDialog(session) || (session.stateConfirmed &&
    (session.state === "awaiting_review" || session.state === "awaiting_input"));
}

function explainsInput(review: ReviewItem) {
  return isRequestInputQuestion(review) && review.waitMode !== "message" && !review.goalAmendment && !review.intentProposal;
}

function deferCompletion(session: Session) {
  return !!(session.blocker || session.awaiting || manual(session) ||
    session.pendingReviews || session.openQuestions || session.snoozedPlanForms);
}

/** One observer on the coordinator's existing Registry subscription. Work generation
 * advances at completion, including when a second turn prevents an idle projection.
 * No transcript text, file polling or activity timestamps are sources of milestones. */
export class ConversationWork {
  private readonly episodes = new Map<string, Episode>();
  private identity = "";
  private active?: WorkCycleSummary;
  private started = false;
  private paused = false;
  private startCue?: WorkCue;
  private readonly outcomes = new Map<string, "final" | "unplayed" | "fallback">();
  private blocker?: string;
  private blockerRetry?: ReturnType<typeof setTimeout>;
  private inputNeed?: InputNeed;
  private inputSequence = 0;
  private startTimer?: ReturnType<typeof setTimeout>;
  private readonly completions = new Map<number, Completion>();
  private readonly suspended = new Map<string, { active?: WorkCycleSummary; completions: Map<number, Completion> }>();
  private manualTimer?: ReturnType<typeof setTimeout>;
  private readonly decisionRetries = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly ports: WorkPorts) {}

  attach(identity: string, session: Session) {
    this.identity = digest(identity);
    const cycle = session.workCycle;
    this.active = cycle?.active ? cycle : undefined;
    this.started = session.state === "working"; // the greeting already identified this work
    const previous = this.suspended.get(this.identity);
    this.suspended.delete(this.identity);
    if (previous && cycle) {
      for (const [generation, pending] of previous.completions) {
        if (pending.logicalKey !== cycle.logicalKey || generation >= cycle.generation) continue;
        this.completions.set(generation, pending);
        const remaining = (pending.dueAt ?? 0) - this.ports.now();
        if (remaining > 0) this.armCompletion(pending, remaining);
      }
      // Work observed before the switch may have finished while another
      // speaker had the floor. Never infer an outcome on a first visit.
      const completed = lastCompletedWorkGeneration(cycle);
      if (completed !== null && previous.active?.logicalKey === cycle.logicalKey && previous.active.generation <= completed) {
        this.scheduleCompletion(previous.active.generation, cycle.logicalKey);
      }
    }
    this.changed(session);
  }

  detach(reason: "switch" | "end" = "end") {
    clearTimeout(this.startTimer);
    clearTimeout(this.blockerRetry);
    for (const pending of this.completions.values()) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
      this.deferCue(pending);
    }
    if (reason === "end") this.suspended.clear();
    else if (this.identity) {
      // Keep only work metadata. A return needs a fresh speech claim and
      // the original deadline, never a timer or job from the old call.
      this.suspended.set(this.identity, { active: this.active, completions: new Map(this.completions) });
      if (this.suspended.size > 64) this.suspended.delete(this.suspended.keys().next().value!);
    }
    this.completions.clear();
    clearTimeout(this.manualTimer);
    for (const timer of this.decisionRetries.values()) clearTimeout(timer);
    this.decisionRetries.clear();
    this.identity = "";
    this.active = undefined;
    this.paused = false;
    this.startCue = undefined;
    this.inputNeed = undefined;
    this.blocker = undefined;
  }

  private key(event: string) { return "conversation-work:" + digest(this.identity + ":" + event); }

  private episodeKey(generation: number) { return this.identity + ":" + generation; }

  private running(generation: number) {
    const session = this.ports.session();
    const cycle = session?.workCycle;
    return !!session && !!cycle?.active && cycle.generation === generation && this.active?.generation === generation &&
      !this.hasOutcome(generation) && session.stateConfirmed && session.state === "working" &&
      !session.pause && !session.blocker && !awaitsOperator(session);
  }

  private recordOutcome(generation: number, outcome: "final" | "fallback") {
    this.outcomes.set(this.episodeKey(generation), outcome);
    if (this.outcomes.size > 128) this.outcomes.delete(this.outcomes.keys().next().value!);
  }

  hasOutcome(generation: number) {
    return this.outcomes.has(this.episodeKey(generation));
  }

  /** Corrections and newly opened needs revoke any unplayed audio. */
  correctionStarted(generation: number) {
    const pending = this.completions.get(generation);
    if (pending) this.deferCue(pending);
    this.ports.refresh();
  }

  private deferCue(pending: Completion) {
    if (!pending.cue) return;
    pending.cue = undefined;
    pending.revision++;
    pending.retry = false;
  }

  /** An admitted answer or recovery cue can arrive on either side of Stop.
   * Delivery alone proves nothing about whether a final will arrive. */
  settleAnswer(generation: number, admitted: boolean) {
    if (!admitted) {
      // A correction can outlast completion grace without another session event.
      this.offerCompletions();
      return;
    }
    this.recordOutcome(generation, "final");
    const pending = this.completions.get(generation);
    if (pending) {
      clearTimeout(pending.timer);
      pending.cue = undefined;
    }
    this.completions.delete(generation);
    if (generation === this.active?.generation) clearTimeout(this.startTimer);
    this.ports.refresh();
  }

  /** A switch can settle queued audio after detach. Remember the missed
   * outcome for its original episode, but only schedule speech while attached. */
  onAnswerUnplayed(generation: number) {
    const identity = this.identity;
    const key = this.episodeKey(generation);
    const logicalKey = this.ports.session()?.workCycle?.logicalKey;
    return () => {
      if (this.outcomes.get(key) !== "final") return;
      this.outcomes.set(key, "unplayed");
      if (this.identity !== identity) {
        // Stop may have preceded the switch, leaving no active turn on return.
        const previous = this.suspended.get(identity);
        if (previous && logicalKey) previous.completions.set(generation, this.newCompletion(logicalKey));
        return;
      }
      const cycle = this.ports.session()?.workCycle;
      if (cycle && cycle.generation > generation) this.scheduleCompletion(generation, cycle.logicalKey);
    };
  }

  /** The generation advance proves completion even when the next turn is
   * already active. Give each ended turn its own chance to receive a final. */
  private scheduleCompletion(generation: number, logicalKey: string) {
    const outcome = this.outcomes.get(this.episodeKey(generation));
    if ((outcome && outcome !== "unplayed") || this.completions.has(generation)) return;
    const pending = this.newCompletion(logicalKey);
    this.completions.set(generation, pending);
    this.armCompletion(pending);
  }

  private newCompletion(logicalKey: string): Completion {
    return { logicalKey, retry: false, renewed: false, revision: 0 };
  }

  private armCompletion(pending: Completion, delay = TRANSITION_GRACE) {
    pending.dueAt = this.ports.now() + delay;
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      pending.dueAt = undefined;
      this.offerCompletions();
    }, delay).unref();
  }

  /** Recheck deferred outcomes when the Registry clears a need or the
   * coordinator releases a correction without admitting its answer. */
  private offerCompletions() {
    if (!this.completions.size) return;
    const live = this.ports.session();
    if (!live) return;
    if (deferCompletion(live)) {
      for (const pending of this.completions.values()) this.deferCue(pending);
      return;
    }
    for (const [generation, pending] of this.completions) {
      if (pending.timer || pending.cue || this.ports.correcting?.(generation)) continue;
      if (live.workCycle?.logicalKey !== pending.logicalKey || live.workCycle.generation <= generation) {
        this.completions.delete(generation);
        continue;
      }
      const cue: WorkCue = {
        // A final can displace an already claimed neutral notice.
        key: this.key((this.outcomes.get(this.episodeKey(generation)) === "unplayed" ? "recovery:" : "done:") + generation + ":" + pending.revision),
        line: this.active ? "My previous turn has ended." : "My turn has ended.",
        valid: () => {
          const session = this.ports.session();
          const cycle = session?.workCycle;
          return !!session && !deferCompletion(session) && pending.cue === cue &&
            cycle?.logicalKey === pending.logicalKey && cycle.generation > generation &&
            this.outcomes.get(this.episodeKey(generation)) !== "final" && !this.ports.correcting?.(generation);
        },
        handedOff: () => {
          if (pending.cue !== cue || this.completions.get(generation) !== pending) return;
          this.completions.delete(generation);
          this.recordOutcome(generation, "fallback");
        },
        settled: () => {
          // Handoff, a final, or a superseding need already released that
          // reservation. Only an unplayed admission gets a fresh claim.
          if (pending.cue !== cue || this.completions.get(generation) !== pending) return;
          this.deferCue(pending);
          if (pending.renewed) {
            this.completions.delete(generation);
            return;
          }
          pending.renewed = true;
          this.armCompletion(pending);
        },
      };
      // A handoff may happen synchronously. Reserve the slot before offering
      // speech and retry a refusal once under the same claim.
      pending.cue = cue;
      if (!this.ports.speak(cue)) {
        pending.cue = undefined;
        // After one timed retry, wait for a live update to offer again.
        if (!pending.retry) {
          pending.retry = true;
          this.armCompletion(pending);
        }
      }
    }
  }

  changed(session: Session) {
    const cycle = session.workCycle;
    const previous = this.active;
    const next = cycle?.active ? cycle : undefined;
    const active = next?.generation;
    const transition = previous?.generation !== active || previous?.logicalKey !== next?.logicalKey;
    if (transition) {
      this.active = next;
      this.started = false;
      this.startCue = undefined;
      clearTimeout(this.startTimer);
      if (previous && cycle?.logicalKey === previous.logicalKey && lastCompletedWorkGeneration(cycle) === previous.generation) {
        this.scheduleCompletion(previous.generation, previous.logicalKey);
      }
    }
    if (active !== undefined && !this.started && !this.hasOutcome(active) && (transition || this.paused) && !session.pause) {
      // Give short answers and a verified start receipt first opportunity.
      clearTimeout(this.startTimer);
      this.startTimer = setTimeout(() => this.start(active), TRANSITION_GRACE).unref();
    }
    this.paused = !!session.pause;
    const blocker = session.blocker?.id;
    if (blocker !== this.blocker) {
      clearTimeout(this.blockerRetry);
      this.blocker = blocker;
      if (session.blocker) {
        const cue: WorkCue = {
          key: this.key("blocker:" + blocker), line: BLOCKER_LINES[session.blocker.kind], need: true,
          valid: () => this.ports.session()?.blocker?.id === blocker,
        };
        this.blockerRetry = this.offerNeed(cue);
      }
    }
    const pane = !!activePaneDialog(session);
    if (!manual(session)) {
      clearTimeout(this.manualTimer);
      this.inputNeed = undefined;
    } else if (!this.inputNeed || this.inputNeed.generation !== active || this.inputNeed.pane !== pane) {
      clearTimeout(this.manualTimer);
      // The session publication may precede the corresponding review filing.
      const need: InputNeed = {
        key: this.key("manual:" + active + ":" + session.lastActivity + ":" + ++this.inputSequence),
        generation: active, handedOff: false, pane,
      };
      this.inputNeed = need;
      const valid = () => {
        const live = this.ports.session();
        if (this.inputNeed !== need || !live || !manual(live) || live.blocker) return false;
        // Message-mode questions never hold the agent. A pane dialog is
        // independent even when the agent also has a pending inbox gate.
        if (need.reviewId) return need.handedOff && !!live.pendingReviews;
        if (pane || !live.pendingReviews) return true;
        if (live.state === "awaiting_review") return false;
        return !this.ports.pendingReviews?.(live.id).some(explainsInput);
      };
      const cue = { key: need.key, line: "I need your input. Check the session.", need: true, valid,
        handedOff: () => { need.handedOff = true; } };
      this.manualTimer = setTimeout(() => {
        if (valid()) this.manualTimer = this.offerNeed(cue);
      }, 250).unref();
    }
    this.offerCompletions();
    this.ports.refresh();
  }

  private offerNeed(cue: WorkCue, onRetry?: () => void) {
    if (this.ports.speak(cue)) return;
    return setTimeout(() => {
      onRetry?.();
      if (cue.valid()) this.ports.speak(cue);
    }, 250).unref();
  }

  start(generation: number, ready?: WorkCue["ready"]) {
    if (this.started || !this.running(generation)) return;
    const previous = this.startCue;
    if (previous && (ready || !previous.ready)) return;
    // At the state deadline, replace an unplayed request-specific start.
    // Its admission claimed the old key even if native attribution expired.
    const cue: WorkCue = {
      key: this.key("start:" + generation + (previous ? ":state" : "")), line: "I’m on it.",
      valid: () => this.startCue === cue && this.running(generation), ready,
      handedOff: () => { if (this.startCue === cue) this.started = true; },
    };
    this.startCue = cue;
    if (!this.ports.speak(cue)) this.startCue = previous;
    else if (previous) this.ports.refresh();
  }

  question(review: ReviewItem, current: () => boolean, inboxFallback = false, inherit?: (key: string) => void) {
    const session = this.ports.session();
    if (!this.identity || review.sessionId !== session?.id || !current()) return false;
    const need = this.inputNeed;
    // Only a call-mode question can explain this session's input wait.
    // An independent approval or an asynchronous ask needs its own notice.
    if (need && explainsInput(review) && session.state === "awaiting_input" &&
        !activePaneDialog(session) && (!need.reviewId || need.reviewId === review.id)) {
      clearTimeout(this.manualTimer);
      need.reviewId = review.id;
      if (need.handedOff) {
        inherit?.(need.key);
        return true;
      }
      this.ports.refresh();
    }
    const line = isRequestInputQuestion(review) ? "I have a question. Answer it in your inbox." :
      "I need a decision. Check your inbox.";
    const cue = { key: announcementKey.question(review.id), line, need: true, valid: current };
    // Leave an eligible inbox announcement its turn on refusal. Otherwise
    // this call is the only owner that can retry the still-open decision.
    if (inboxFallback) return this.ports.speak(cue);
    if (!this.decisionRetries.has(cue.key)) {
      const timer = this.offerNeed(cue, () => this.decisionRetries.delete(cue.key));
      if (timer) this.decisionRetries.set(cue.key, timer);
    }
    return true;
  }

  progress(generation: number, update: SpokenWorkUpdate, ready: NonNullable<WorkCue["ready"]>) {
    const line = conversationBlock(update.spoken);
    if (!line || update.spoken !== "<spoken>" + line + "</spoken>") return "invalid";
    if (!this.identity || !this.running(generation)) return false;
    const words = line.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (/^(?:there s |there is )?no (?:changes?|updates?|news)(?: yet| so far)?$/u.test(words)) return false;
    const status = words.replace(/^(?:i m|i am|we re|we are) /u, "");
    if (/^(?:still working(?: on (?:it|this))?|working on it|checking again|still waiting|just checking|making progress)$/u.test(status)) return false;
    if (/^(?:(?:work is|it s) )?(?:still )?in progress$/u.test(words)) return false;
    if (/^(?:still )?polling(?: again)?$/u.test(status)) return false;
    if (/^(?:it s been |about |another )?(?:\d+|one|two|three|four|five|ten) (?:seconds?|minutes?|hours?)(?: have)?(?: elapsed| passed| so far)?$/u.test(words)) return false;
    const evidence = digest(update.milestone);
    const wording = digest(words);
    // A switch away and back preserves the clock only for the same work cycle.
    const key = this.episodeKey(generation);
    const episode = this.episodes.get(key) ?? { lastProgress: -Infinity, seen: new Set<string>() };
    const now = this.ports.now();
    if (episode.seen.has(evidence) || episode.seen.has(wording) || now - episode.lastProgress < PROGRESS_INTERVAL) return false;
    if (!this.ports.speak({ key: this.key("progress:" + generation + ":" + evidence), line, valid: () => this.running(generation), ready })) return false;
    this.episodes.delete(key);
    this.episodes.set(key, episode);
    if (this.episodes.size > 64) this.episodes.delete(this.episodes.keys().next().value!);
    episode.seen.add(evidence);
    episode.seen.add(wording);
    while (episode.seen.size > 128) episode.seen.delete(episode.seen.values().next().value!);
    episode.lastProgress = now;
    return true;
  }
}
