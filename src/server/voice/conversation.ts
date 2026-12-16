import { randomUUID } from "node:crypto";
import { canMessage } from "@shared/pane.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey, speechSafeTopic } from "@shared/voice-announcements.ts";
import type { ConversationMutation, VoiceConversation, VoiceState } from "@shared/voice.ts";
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
  registry: Pick<Registry, "getSession" | "getTask" | "listResidentRuns" | "operatorReplyIdentity" | "subscribe">;
  state(): VoiceState;
  listener(): string | null;
  unavailable(voiceId: string): string | null;
  operatorName(): string;
  hostNowUs(): number;
  publish(): void;
  speech(): Pick<VoiceSpeechManager, "open" | "stopAll">;
  submit(turn: ConversationTurn, queued: (id: string) => void): "sent" | "queued" | "blocked" | "failed";
  retract(): void;
}

const FAILURE = "I couldn’t get a spoken answer.";

/** The call, not the session lifetime, owns all speech permissions. Nothing here survives restart. */
export class VoiceConversationCoordinator {
  readonly input = new ConversationListener();
  private generation: string = randomUUID();
  private target: Readonly<Target> | null = null;
  private readonly requests = new Map<string, { retry?: ReturnType<typeof setTimeout> }>();
  private readonly observers = new Set<(event: PlaybackObservation) => void>();
  private unsubscribe?: () => void;
  private transitioning = false;
  private available = false;

  constructor(private readonly ports: ConversationPorts) {}

  private watchTarget() {
    this.unsubscribe ??= this.ports.registry.subscribe(event => {
      if (!this.target) return;
      if (event.type === "session_remove" && event.id === this.target.sessionId) this.retire();
      else if (event.type === "session_upsert" || event.type === "voice_roster" || event.type === "resident_run_upsert" || event.type === "resident_run_remove") this.revalidate();
    });
  }

  get changing() { return this.transitioning; }
  get current() { return this.target; }
  get epoch() { return this.generation; }
  identity = (id: string) => this.ports.registry.operatorReplyIdentity(id);

  projection(unavailable: string | null, mode: VoiceConversation["mode"] = "push-to-talk"): VoiceConversation {
    const target = this.target;
    return { generation: this.generation, mode, status: target ? "connected" : "idle",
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
    const call = this.ports.state().conversation;
    if (this.target !== target || this.ports.listener() !== target.listener || call?.unavailable !== null ||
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
    if (this.target && !this.transitioning && !this.valid(this.target)) this.retire();
  }

  private transition(next: Readonly<Target> | null) {
    this.transitioning = true;
    this.target = null;
    this.generation = next?.generation ?? randomUUID();
    this.input.retire(this.ports.hostNowUs());
    for (const request of this.requests.values()) clearTimeout(request.retry);
    this.requests.clear();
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
  dispose() { this.retire(); this.observers.clear(); }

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
    if (this.target?.sessionId === sessionId && this.valid(this.target)) return null;
    const sign = state.roster.find(entry => entry.sessionId === sessionId)?.name;
    const name = (sign || speaker.name || "Session").slice(0, 64);
    const target = Object.freeze({ ...speaker, name, sessionId, identity, listener, mode: state.conversation.mode, generation: randomUUID(),
      guidance: conversationGuidance(this.ports.operatorName()) });
    this.transition(target);
    const who = speechSafeTopic(sign, 4);
    const status = session.state === "working" ? "I’m working." : "I’m here.";
    this.say(target, who ? who + " here. " + (session.state === "working" ? status : "Ready to listen.") : status);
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
    let committed = false;
    const queued = (id: string) => {
      committed = true;
      if (this.target !== target) return;
      // Only a committed follow-up supersedes an outstanding correction.
      for (const [previous, request] of this.requests) if (request.retry) this.forget(previous);
      if (this.requests.size >= 128) this.forget(this.requests.keys().next().value!);
      this.requests.set(id, {});
    };
    let outcome;
    try { outcome = this.ports.submit(turn, queued); }
    catch { outcome = committed ? "queued" : "failed"; }
    if (outcome === "queued") this.say(target, "Your message is queued.");
    if (outcome === "blocked") this.say(target, "Message queued. Answer the question in your inbox.");
    if (outcome === "failed") this.say(target, "I couldn’t send that message.");
    return committed;
  }

  private forget(id: string) {
    clearTimeout(this.requests.get(id)?.retry);
    this.requests.delete(id);
  }

  hasGrant(sessionId: string, requestId: string): boolean {
    const target = this.target;
    return target?.sessionId === sessionId && this.requests.has(requestId) && this.valid(target);
  }

  guidance(sessionId: string, requestId: string): string | null {
    return this.target && this.hasGrant(sessionId, requestId) ? this.target.guidance : null;
  }

  /** Ask the authenticated caller once, while the final is still amendable. No autonomous tool-capable turn. */
  requestCorrection(sessionId: string, id: string, proposed: string): boolean {
    const target = this.target;
    const request = this.requests.get(id);
    if (!target || !request || request.retry || !this.hasGrant(sessionId, id) || conversationBlock(proposed)) return false;
    request.retry = setTimeout(() => {
      if (this.requests.get(id) !== request) return;
      this.forget(id);
      this.say(target, FAILURE, announcementKey.final(target.sourceKey, id));
    }, 30_000).unref();
    return true;
  }

  final(sessionId: string, id: string, identity: string, verifiedText: string | null, filing: ReplyFiling | null, stagedAt = Date.now()) {
    const target = this.target;
    if (!target || identity !== target.identity || !this.hasGrant(sessionId, id)) return filing?.file();
    this.forget(id);
    const line = verifiedText && conversationBlock(verifiedText);
    const key = announcementKey.final(target.sourceKey, id);
    if (!line) {
      filing?.file();
      this.say(target, FAILURE, key);
      return;
    }
    filing?.wait();
    if (!this.say(target, line, key, filing, stagedAt)) filing?.file();
  }

  observe(listener: (event: PlaybackObservation) => void) {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }

  private say(target: Readonly<Target>, text: string, eventKey = "conversation:" + randomUUID(), filing?: ReplyFiling | null, at = Date.now()) {
    // Freshness gates the first start. Retried fetches still require the same live conversation.
    let started = false;
    const valid = () => (started || Date.now() - at < ANNOUNCEMENT_FRESH_MS) && this.valid(target);
    if (!valid()) return false;
    const generation = target.generation;
    const report = (jobId: string, outcome: PlaybackObservation["outcome"], atUs = this.ports.hostNowUs()) => {
      const event = { generation, eventKey, jobId, atUs, outcome };
      for (const listener of this.observers) listener(event);
    };
    let jobId = "";
    const job = this.ports.speech().open("announcement", "", null, {
      conversation: generation, eventKey, priority: "interactive", kind: "reply",
      speaker: target.sourceKey, voice: { engine: "neural", id: target.voiceId },
      valid, checkHandoff: valid, render: () => text,
      handedOff: () => filing?.handedOff("takeaway"),
      playbackStarted: (id, atUs) => {
        started = true;
        report(id, "started", atUs);
      },
      settled: (outcome, atUs) => { filing?.settled(outcome); report(jobId, outcome, atUs); },
    });
    jobId = job?.id ?? "";
    return !!job;
  }
}
