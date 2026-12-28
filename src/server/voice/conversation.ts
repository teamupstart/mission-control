import { randomUUID } from "node:crypto";
import { ConversationQuestions, type ExchangeOutcome, type QuestionOwner } from "./conversation-questions.ts";
import { activePaneDialog, awaitsOperator } from "@shared/session.ts";
import { ConversationRouting, type Guest, type RecipientLookup } from "./conversation-routing.ts";
import { decideRecipient } from "./decide.ts";
import type { ReviewItem, Session } from "@shared/types.ts";
import { ConversationWork, type WorkCue } from "./conversation-work.ts";
import { canMessage } from "@shared/pane.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey, speechSafeTopic } from "@shared/voice-announcements.ts";
import type { ConversationCancellation, ConversationMutation, VoiceConversation, VoiceState, VoiceConfig } from "@shared/voice.ts";
import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "@shared/voice-replies.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { Registry } from "../registry.ts";
import type { ReplyFiling } from "../voice-replies.ts";
import { resolveSpeaker, type Speaker } from "./announcements.ts";
import { conversationBlock, conversationGuidance } from "./conversation-answer.ts";
import { ConversationListener, type ConversationTurn } from "./conversation-listener.ts";
import type { AnnouncementOutcome, VoiceSpeechManager } from "./speech.ts";
import { speakerStore } from "./speakers.ts";

interface Target extends Speaker {
  sessionId: string;
  identity: string;
  name: string;
  listener: string;
  generation: string;
  guidance: string;
  mode: VoiceConversation["mode"];
}

export type PlaybackObservation = {
  generation: string; eventKey: string; jobId: string; atUs: number;
  outcome: "started" | AnnouncementOutcome;
};

export interface ConversationPorts {
  registry: Pick<Registry, "getSession" | "getTask" | "listResidentRuns" | "operatorReplyIdentity" | "actionablePendingReviews" | "subscribe">;
  state(): VoiceState;
  listener(): string | null;
  unavailable(voiceId: string): string | null;
  questions?: QuestionOwner;
  config?(): VoiceConfig;
  busy?(): boolean;
  decide?: RecipientLookup;
  operatorName(): string;
  hostNowUs(): number;
  publish(): void;
  speech(): Pick<VoiceSpeechManager, "open" | "stopAll"> & Partial<Pick<VoiceSpeechManager, "revalidate">>;
  submit(turn: ConversationTurn, queued: (id: string) => void): "accepted" | "sent" | "failed";
  retract(): void;
}

const FAILURE = "I couldn’t get a spoken answer.";

type ScanRead = () => ReturnType<Registry["queuedSpokenRead"]>;
type ReplyEligibility = { status: "eligible"; generation: number | undefined } | { status: "pending" | "unconfirmed" };

interface QueueNotice {
  held(): boolean;
  handedOff: boolean;
  retry?: ReturnType<typeof setTimeout>;
}

/** The call, not the session lifetime, owns all speech permissions. Nothing here survives restart. */
export class VoiceConversationCoordinator {
  readonly input = new ConversationListener();
  private generation: string = randomUUID();
  private target: Readonly<Target> | null = null;
  private readonly requests = new Map<string, {
    retry?: ReturnType<typeof setTimeout>; steerCycle?: number; deliveredCycle?: number;
    scanRead?: ScanRead;
    notice?: QueueNotice; uncertain?: boolean;
  }>();
  readonly work: ConversationWork;
  private readonly questions?: ConversationQuestions;
  private readonly routing: ConversationRouting;
  private original?: Readonly<Target>;
  private readonly outcomes = new Set<(event: ExchangeOutcome) => void>();

  readbackOverlap(onsetUs: number, job: string) {
    this.questions?.readbackOverlap(onsetUs, job);
  }

  cancelQuestion(request: ConversationCancellation): "cancelled" | "inactive" | "conflict" {
    if (this.questions?.cancel(request)) return "cancelled";
    // Edits can also target inbox-only reviews. Distinguish confirmed absence
    // in this call from a refusal or a request against a different generation.
    if (request.scope === "review" && request.generation === this.target?.generation &&
        this.questions?.projection?.reviewId !== request.reviewId) return "inactive";
    return "conflict";
  }

  observeExchange(listener: (event: ExchangeOutcome) => void) {
    this.outcomes.add(listener);
    return () => this.outcomes.delete(listener);
  }

  private readonly observers = new Set<(event: PlaybackObservation) => void>();
  private unsubscribe?: () => void;
  private transitioning = false;
  private available = false;

  constructor(private readonly ports: ConversationPorts) {
    this.routing = new ConversationRouting({
      enabled: () => !!this.target && !this.original && this.routingAllowed() && this.valid(this.target),
      primary: () => this.target && !this.original ? this.spokenName(this.target.sessionId) ?? "current session" : undefined,
      idle: () => !ports.busy?.() && !this.questions?.projection,
      guest: id => this.guest(id),
      review: (sessionId, id) => ports.questions?.forSession(sessionId).find(q => q.id === id),
      nowUs: ports.hostNowUs,
      say: (line, key, current) => !!this.target && this.say(this.target, line, key, { current, privateExchange: true }),
      decide: ports.decide ?? decideRecipient,
      deliver: turn => {
        if (this.target && turn.generation === this.generation && this.valid(this.target)) this.deliver(this.target, turn);
      },
      visit: (guest, review) => this.visit(guest, review),
      refresh: () => ports.speech().revalidate?.(),
    });
    if (ports.questions) {
      this.questions = new ConversationQuestions({
        owner: ports.questions,
        target: () => {
          const target = this.target;
          const session = target && ports.registry.getSession(target.sessionId);
          if (!target || !session || activePaneDialog(session) || !this.valid(target)) return;
          return { ...target, member: session.task?.ensemble?.ordinal };
        },
        nowUs: ports.hostNowUs,
        say: (line, key, current) => !!this.target && this.say(this.target, line, key, { current, privateExchange: true }),
        changed: () => queueMicrotask(() => { if (this.target) ports.publish(); }),
        terminal: event => {
          if (this.original && event.generation === this.generation) this.back(event.result);
          for (const listener of this.outcomes) listener(event);
        },
      });
    }
    this.work = new ConversationWork({
      ask: review => this.questions?.offer(review) ?? false,
      session: () => this.target && !this.original ? ports.registry.getSession(this.target.sessionId) : undefined,
      pendingReviews: id => ports.registry.actionablePendingReviews(id),
      speak: cue => !!this.target && this.say(this.target, cue.line, cue.key, { cue }),
      correcting: generation => [...this.requests.values()].some(request =>
        request.deliveredCycle === generation && !!request.retry),
      refresh: () => ports.speech().revalidate?.(),
      now: () => Date.now(),
    });
  }

  private routingAllowed() {
    const config = this.ports.config?.();
    return config?.conversationRouting === true && config.spokenReplies.inboxQuestions &&
      this.ports.questions?.privateAnnouncements() === false;
  }

  private spokenName(sessionId: string) {
    return speechSafeTopic(this.ports.state().roster.find(r => r.sessionId === sessionId)?.name, 4);
  }

  private guest(sessionId: string): Guest | undefined {
    if (!this.target || this.target.sessionId === sessionId) return;
    const resolved = this.resolve(sessionId);
    if (!resolved || activePaneDialog(resolved.session)) return;
    const { speaker, identity } = resolved;
    if (speakerStore.muted(speaker.sourceKey) || this.ports.unavailable(speaker.voiceId)) return;
    // Never use a task title in a guest alert.
    const name = this.spokenName(sessionId);
    if (!name) return;
    return { ...speaker, sessionId, identity, name };
  }

  question(...args: Parameters<ConversationWork["question"]>) {
    const [review, current, allowed] = args;
    if (!this.target || this.original) return false;
    if (review.sessionId === this.target.sessionId) {
      this.routing.drop("A new question arrived. Nothing sent.");
      return this.work.question(...args);
    }
    if (!allowed || !current() || !this.routingAllowed()) return false;
    this.routing.filed(review);
    return true;
  }

  private visit(guest: Guest, review: ReviewItem) {
    const primary = this.target;
    if (!primary || this.original || !this.valid(primary) || !this.routingAllowed()) return;
    // A guest has no delivery grant or work feed. Only its one review can speak.
    const target = { ...guest, generation: randomUUID(), mode: primary.mode, listener: primary.listener, guidance: "" };
    this.transition(target, primary);
    if (this.target === target && !this.questions?.offer(review, true)) this.back("invalidated");
  }

  private back(result: ExchangeOutcome["result"]) {
    const primary = this.original;
    if (!primary || this.transitioning) return;
    if (!this.reachable(primary)) return this.retire();
    const next = { ...primary, generation: randomUUID() };
    this.transition(next);
    if (this.target !== next) return;
    const name = this.spokenName(primary.sessionId) ?? "your session";
    this.say(next, (result === "submitted" ? "Answer sent. " : "No answer sent. ") + "Back to " + name + ".");
    const session = this.ports.registry.getSession(next.sessionId);
    if (session && this.target === next) this.work.attach(next.identity, session);
  }

  private watchTarget() {
    this.unsubscribe ??= this.ports.registry.subscribe(event => {
      if (!this.target) return;
      if (event.type === "review_upsert") this.revalidate();
      if (event.type === "session_upsert" && event.session.id === this.target.sessionId) {
        this.revalidate();
        const live = this.target && this.ports.registry.getSession(this.target.sessionId);
        if (live && !this.original && live.id === event.session.id) this.work.changed(live);
        return;
      }
      if (event.type === "session_remove") {
        if (event.id === this.original?.sessionId) this.retire();
        else if (event.id === this.target.sessionId) {
          if (this.original) this.back("invalidated");
          else this.retire();
        } else this.routing.refresh();
      } else if (event.type === "session_upsert" || event.type === "voice_roster" || event.type === "resident_run_upsert" || event.type === "resident_run_remove") this.revalidate();
    });
  }

  get changing() { return this.transitioning; }
  get current() { return this.target; }
  get epoch() { return this.generation; }
  identity = (id: string) => this.ports.registry.operatorReplyIdentity(id);

  projection(unavailable: string | null, mode: VoiceConversation["mode"] = "push-to-talk"): VoiceConversation {
    const target = this.target;
    return { generation: this.generation, mode, status: target ? "connected" : "idle",
      ...(this.questions?.projection && { question: this.questions.projection }),
      target: target ? { sessionId: target.sessionId, name: target.name } : null, unavailable };
  }

  private resolve(id: string) {
    const { registry } = this.ports;
    const session = registry.getSession(id);
    const identity = session && this.identity(id);
    if (!session || !identity || !canMessage(session)) return null;
    const speaker = resolveSpeaker(registry, speakerStore, { sessionId: id });
    return { session, identity, speaker };
  }

  private valid(target: Readonly<Target>): boolean {
    return this.target === target && this.reachable(target) &&
      (!this.original || (this.routingAllowed() && this.reachable(this.original)));
  }

  private reachable(target: Readonly<Target>): boolean {
    const call = this.ports.state().conversation;
    if (this.ports.listener() !== target.listener || call?.unavailable !== null ||
        call.mode !== target.mode) return false;
    const live = this.resolve(target.sessionId);
    return live?.identity === target.identity && live.speaker.sourceKey === target.sourceKey &&
      live.speaker.voiceId === target.voiceId && !speakerStore.muted(target.sourceKey) && !this.ports.unavailable(target.voiceId);
  }

  /** Invalidate even an idle window's pending start if prerequisites disappear and return. */
  availability(available: boolean) {
    if (this.available && !available && !this.target && !this.transitioning) {
      this.generation = randomUUID();
      this.input.retire(this.ports.hostNowUs());
    }
    this.available = available;
  }

  revalidate() {
    if (!this.target || this.transitioning) return;
    if (this.original && !this.reachable(this.original)) return this.retire();
    if (!this.valid(this.target)) return this.original ? this.back("invalidated") : this.retire();
    this.questions?.revalidate();
    this.routing.refresh();
  }

  private transition(next: Readonly<Target> | null, original?: Readonly<Target>) {
    this.transitioning = true;
    this.target = null;
    this.original = original;
    this.routing.retire();
    this.generation = next?.generation ?? randomUUID();
    this.input.retire(this.ports.hostNowUs());
    for (const request of this.requests.values()) {
      clearTimeout(request.retry);
      clearTimeout(request.notice?.retry);
    }
    this.requests.clear();
    this.questions?.retire();
    this.work.detach(next ? "switch" : "end");
    try {
      this.ports.speech().stopAll();
      if (next) {
        this.ports.retract();
        this.watchTarget();
      } else {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
      this.target = next;
    } finally {
      this.transitioning = false;
      this.ports.publish();
    }
  }

  retire() { if (this.target) this.transition(null); }
  dispose() { this.retire(); this.observers.clear(); this.outcomes.clear(); }

  change({ action, sessionId, generation }: ConversationMutation): string | null {
    if (this.transitioning || generation !== this.generation) return "The conversation changed. Try again.";
    if (action === "end") {
      if (this.target?.sessionId !== sessionId) return "That conversation has ended.";
      this.retire();
      return null;
    }
    const state = this.ports.state();
    const listener = this.ports.listener();
    if (!listener || !state.conversation || state.conversation.unavailable) return state.conversation?.unavailable ?? "Conversation is unavailable.";
    const resolved = this.resolve(sessionId);
    if (!resolved) return "This session cannot receive messages.";
    const { session, identity, speaker } = resolved;
    if (speakerStore.muted(speaker.sourceKey)) return "Unmute this speaker first.";
    const unavailable = this.ports.unavailable(speaker.voiceId);
    if (unavailable) return unavailable;
    if (this.target?.sessionId === sessionId && !this.original && this.valid(this.target)) {
      this.routing.drop();
      return null;
    }
    const sign = state.roster.find(entry => entry.sessionId === sessionId)?.name;
    const name = (sign || speaker.name || "Session").slice(0, 64);
    const target = Object.freeze({ ...speaker, name, sessionId, identity, listener, mode: state.conversation.mode, generation: randomUUID(),
      guidance: conversationGuidance(this.ports.operatorName()) });
    this.transition(target);
    const who = speechSafeTopic(sign, 4);
    const status = session.state === "working" ? "I’m working." : "I’m here.";
    this.say(target, who ? who + " here. " + (session.state === "working" ? status : "Ready to listen.") : status);
    if (this.target === target) this.work.attach(identity, session);
    return null;
  }

  /** The only delivery port. Callers have already validated release bounds and listener ownership. */
  accept(turn: ConversationTurn, command: ReturnType<ConversationListener["command"]>) {
    const target = this.target;
    if (turn.generation !== this.generation || turn.listener !== this.ports.listener() ||
      (target && (turn.sessionId !== target.sessionId || turn.identity !== target.identity || !this.valid(target)))) return false;
    if (command) {
      const sessionId = command.action === "start" ? command.sessionId : target?.sessionId;
      if (!sessionId || this.change({ action: command.action, sessionId, generation: turn.generation })) {
        if (target) this.say(target, "I couldn’t switch. Check the call sign and speaker.");
        else if (command.action === "start" && this.ports.state().conversation?.unavailable === null) {
          this.ports.speech().open("confirmation", "I couldn’t connect. Check the call sign and speaker.", null);
        }
        return false;
      }
      return true;
    }
    if (!target) return false;
    if (this.questions?.accept(turn) || this.original || this.routing.accept(turn)) return true;
    return this.deliver(target, turn);
  }

  private deliver(target: Readonly<Target>, turn: ConversationTurn) {
    let committed: string | undefined;
    const queued = (id: string) => {
      committed = id;
      if (this.target !== target || this.requests.has(id)) return;
      // Only a committed follow-up supersedes an outstanding correction.
      for (const [previous, request] of this.requests) if (request.retry) this.forget(previous);
      if (this.requests.size >= 128) this.forget(this.requests.keys().next().value!);
      const session = this.ports.registry.getSession(target.sessionId);
      const cycle = session?.workCycle;
      this.requests.set(id, {
        steerCycle: session?.state === "working" && cycle?.active ? cycle.generation : undefined,
      });
    };
    let outcome;
    try { outcome = this.ports.submit(turn, queued); }
    catch { outcome = committed ? "accepted" : "failed"; }
    if (outcome === "failed") this.say(target, "I couldn’t send that message.");
    return committed !== undefined;
  }

  canSteer(session: Session, id: string): boolean {
    const cycle = session.workCycle;
    return session.state === "working" && !!cycle?.active && !awaitsOperator(session) &&
      this.requests.get(id)?.steerCycle === cycle.generation && this.hasGrant(session.id, id);
  }

  /** The outbox owns native matching. A reply can arrive between its polls. */
  awaitRead(sessionId: string, id: string, scan: ScanRead) {
    const request = this.requests.get(id);
    if (request && this.hasGrant(sessionId, id)) request.scanRead = scan;
  }

  /** No live grant leaves ordinary reply policy in charge. A queued read
   * decides eligibility directly, independently of receipt publication. */
  replyEligibility(sessionId: string, id: string): ReplyEligibility | undefined {
    const request = this.requests.get(id);
    if (!request || !this.hasGrant(sessionId, id)) return;
    if (request.uncertain) return { status: "unconfirmed" };
    const read = request.scanRead?.() ?? request.deliveredCycle;
    if (read === "pending" || read === "unconfirmed") return { status: read };
    return { status: "eligible", generation: read };
  }

  delivered(sessionId: string, id: string, generation: number) {
    const request = this.requests.get(id);
    if (!request || !this.hasGrant(sessionId, id)) return;
    clearTimeout(request.notice?.retry);
    request.scanRead = undefined;
    request.deliveredCycle = generation;
  }

  deliveryStatus(sessionId: string, id: string, status: "failed" | "uncertain") {
    const request = this.requests.get(id);
    const target = this.target;
    if (!request || !target || !this.hasGrant(sessionId, id)) return;
    if (status === "failed") {
      this.forget(id);
      this.say(target, "I couldn’t send that message.");
    } else if (status === "uncertain") {
      if (request.uncertain) return;
      clearTimeout(request.notice?.retry);
      request.scanRead = undefined;
      request.uncertain = true;
      this.say(target, "I couldn’t confirm delivery. Check the session before sending again.");
    }
  }

  queueNotice(sessionId: string, id: string, status: "queued" | "blocked", held: () => boolean) {
    const request = this.requests.get(id);
    const target = this.target;
    if (!request || !target || target.sessionId !== sessionId || request.uncertain || request.deliveredCycle !== undefined) return;
    // The hold can change before handoff. Retire the old offer permanently,
    // even if the row later returns to the original hold reason.
    if (request.notice?.handedOff || request.notice?.held() || !held()) return;
    clearTimeout(request.notice?.retry);
    const notice: QueueNotice = { held, handedOff: false };
    request.notice = notice;
    const current = (handoff: boolean) => {
      if (this.requests.get(id) !== request || request.notice !== notice) return false;
      // A native read can retire the wait before its consuming cycle is
      // published. Refresh only at handoff, then ask the outbox again.
      if (handoff) request.scanRead?.();
      return !request.uncertain && request.deliveredCycle === undefined && held();
    };
    const line = status === "blocked" ? "Message queued. Check your inbox." : "Your message is queued.";
    const key = "conversation:" + randomUUID();
    const offer = () => this.say(target, line, key, { current, handedOff: () => { notice.handedOff = true; } });
    // Both offers and their audio handoffs must still describe this request.
    if (!offer()) notice.retry = setTimeout(offer, 250).unref();
  }

  private forget(id: string, admitted = false, generation?: number) {
    const request = this.requests.get(id);
    clearTimeout(request?.retry);
    clearTimeout(request?.notice?.retry);
    this.requests.delete(id);
    const cycle = generation ?? request?.deliveredCycle;
    if (cycle !== undefined && (admitted || request?.retry)) this.work.settleAnswer(cycle, admitted);
  }

  hasGrant(sessionId: string, requestId: string): boolean {
    const target = this.target;
    return target?.sessionId === sessionId && this.requests.has(requestId) && this.valid(target);
  }

  guidance(sessionId: string, requestId: string): string | null {
    if (!this.target || !this.hasGrant(sessionId, requestId)) return null;
    const covers = featureEnabled(VOICE_INBOX_REPLIES_FLAG) && featureEnabled(FOCUSED_INBOX_FLAG_ID);
    return covers ? conversationGuidance(this.ports.operatorName(), { covers: true }) : this.target.guidance;
  }

  /** Ask the authenticated caller once, while the final is still amendable. No autonomous tool-capable turn. */
  requestCorrection(sessionId: string, id: string, proposed: string): boolean {
    const target = this.target;
    const request = this.requests.get(id);
    if (!target || !request || request.retry || !this.hasGrant(sessionId, id) || conversationBlock(proposed)) return false;
    request.retry = setTimeout(() => {
      if (this.requests.get(id) !== request) return;
      this.final(sessionId, id, target.identity, null, null);
    }, 30_000).unref();
    if (request.deliveredCycle !== undefined) this.work.correctionStarted(request.deliveredCycle);
    return true;
  }

  final(
    sessionId: string,
    id: string,
    identity: string,
    verifiedText: string | null,
    filing: ReplyFiling | null,
    stagedAt = Date.now(),
    verifiedLine?: string | null,
  ) {
    const target = this.target;
    if (!target || identity !== target.identity) return filing?.file();
    const eligibility = this.replyEligibility(sessionId, id);
    if (eligibility?.status !== "eligible") return filing?.file();
    const { generation } = eligibility;
    // Several requests can share a turn. An admitted final or a handed-off
    // neutral cue owns its one spoken outcome. Keep later replies in writing.
    if (generation !== undefined && this.work.hasOutcome(generation)) {
      this.forget(id);
      return filing?.file();
    }
    const line = verifiedLine !== undefined ? verifiedLine : (verifiedText && conversationBlock(verifiedText));
    const key = announcementKey.final(target.sourceKey, id);
    if (line) filing?.wait();
    else filing?.file();
    const admitted = this.say(target, line || FAILURE, key, {
      filing: line ? filing : null, at: line ? stagedAt : Date.now(),
      unplayed: generation === undefined ? undefined : this.work.onAnswerUnplayed(generation),
    });
    if (line && !admitted) filing?.file();
    this.forget(id, admitted, generation);
  }

  observe(listener: (event: PlaybackObservation) => void) {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }

  private say(target: Readonly<Target>, text: string, eventKey = "conversation:" + randomUUID(),
    { filing, at = Date.now(), cue, current, handedOff, unplayed, privateExchange }: {
      filing?: ReplyFiling | null; at?: number; cue?: WorkCue; current?: (handoff: boolean) => boolean; handedOff?: () => void;
      unplayed?: () => void; privateExchange?: boolean;
    } = {}) {
    // Freshness gates the first start. Retried fetches still require the same live conversation.
    let started = false;
    const valid = (handoff = false) => (started || Date.now() - at < ANNOUNCEMENT_FRESH_MS) && this.valid(target) &&
      (!cue || cue.valid()) && (!current || current(handoff));
    if (!valid()) return false;
    const generation = target.generation;
    const report = (jobId: string, outcome: PlaybackObservation["outcome"], atUs = this.ports.hostNowUs()) => {
      const event = { generation, eventKey, jobId, atUs, outcome };
      this.questions?.playback(event);
      if (generation === this.generation) this.routing.playback(event);
      for (const listener of this.observers) listener(event);
    };
    let jobId = "";
    const job = this.ports.speech().open("announcement", "", null, {
      conversation: generation, eventKey, privateExchange, priority: cue ? "background" : "interactive", kind: cue?.need ? "needs-you" : cue ? "update" : "reply",
      speaker: target.sourceKey, voice: { engine: "neural", id: target.voiceId },
      valid, checkHandoff: () => valid(true) && (cue?.ready?.() ?? true), render: () => text,
      handedOff: () => {
        unplayed = undefined;
        handedOff?.();
        cue?.handedOff?.();
        filing?.handedOff("takeaway");
      },
      playbackStarted: (id, atUs) => {
        started = true;
        report(id, "started", atUs);
      },
      settled: (outcome, atUs) => {
        // Preparation can settle inside open(). Finish recording admission first.
        if (unplayed) queueMicrotask(unplayed);
        cue?.settled?.();
        filing?.settled(outcome);
        report(jobId, outcome, atUs);
      },
    });
    jobId = job?.id ?? "";
    return !!job;
  }
}
