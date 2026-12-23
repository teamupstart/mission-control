import { randomUUID } from "node:crypto";
import { ANNOUNCEMENT_FRESH_MS, announcementKey } from "@shared/voice-announcements.ts";
import { heardForm, sameHeardName } from "@shared/voice-heard-words.ts";
import type { ReviewItem } from "@shared/types.ts";
import type { ConversationTurn } from "./conversation-listener.ts";
import type { PlaybackObservation } from "./conversation.ts";
import { ordinaryGuestQuestion, fingerprint } from "./conversation-questions.ts";
import { RECIPIENT_BUDGET_MS, withinVoiceDeadline, type RecipientDecision } from "./decide.ts";

export interface Guest {
  sessionId: string;
  name: string;
  identity: string;
  sourceKey: string;
  voiceId: string;
}

interface RecipientCues {
  name: string;
  options: string[];
}

interface Offer {
  guest: Guest;
  cues: RecipientCues;
  key: string;
  expires: number;
  live(): ReviewItem | undefined;
  started?: number;
  heard?: { atUs: number; expiresUs: number };
}

interface Hold {
  turn: ConversationTurn;
  offers: Offer[];
  names: string[];
  controller: AbortController;
  expires: number;
  timer?: NodeJS.Timeout;
  prompt?: string;
  started?: number;
}

export type RecipientLookup = (text: string, count: number, signal: AbortSignal) => Promise<RecipientDecision>;

interface Ports {
  enabled(): boolean;
  idle(): boolean;
  guest(id: string): Guest | undefined;
  primary(): string | undefined;
  review(sessionId: string, id: string): ReviewItem | undefined;
  decide: RecipientLookup;
  say(line: string, key?: string, current?: () => boolean): boolean;
  deliver(turn: ConversationTurn): void;
  visit(guest: Guest, review: ReviewItem): void;
  refresh(): void;
  nowUs(): number;
}

const MAX_GUESTS = 2;
const CLARIFY_MS = 20_000;
const cancelled = /^(?:cancel|never mind|nevermind|skip|dismiss|forget it|neither)$/iu;

function plausible(text: string, cues: RecipientCues[]) {
  const words = heardForm(text).replace(/[’']/gu, " ");
  if (cues.some(({ name }) => sameHeardName(heardForm(name), heardForm(text)))) return true;
  // A work instruction with a name in it is still a work instruction.
  return /^(?:yes|sure|okay|ok|go ahead|let s hear (?:it|him|her|them)|what is it|what s up|what do they want|let (?:him|her|them) (?:ask|speak))$/u.test(words) ||
    /^(?:use|choose|pick|option|my answer is|go with|let s go with)\b/u.test(words) ||
    /\b(?:his|her|their|that|the|another|other|next) (?:question|request|choices|options)\b/u.test(words) ||
    /^(?:what|why|how|who)\b.*\b(?:needs?|wants?|asks?|asking|asked|waiting|blocked|question)\b/u.test(words) ||
    /^(?:let me hear|hear|answer|take|read|repeat|tell me about)\b.*\b(?:it|them|him|her|question|request)\b/u.test(words) ||
    cues.some(cue => cue.options.includes(words));
}

/** Only heard alerts become choices. A hold is consumed before any action can re-enter the coordinator. */
export class ConversationRouting {
  private waiting: Offer[] = [];
  private alert?: Offer;
  private recent: Offer[] = [];
  // An alert can disappear between physical onset and decoding. Keep only local
  // matching cues for those intervals, never a routable guest or review reference.
  private closed: { heard: number; through: number; cues: RecipientCues }[] = [];
  private hold?: Hold;
  private expiry?: NodeJS.Timeout;
  private through = -1;

  constructor(private readonly ports: Ports) {}

  filed(review: ReviewItem) {
    if (!this.ports.enabled() || !review.sessionId) return;
    const guest = this.ports.guest(review.sessionId);
    if (!guest || !ordinaryGuestQuestion(review, guest.sessionId, guest.name)) return;
    const key = announcementKey.question(review.id);
    if (this.alert?.key === key || [...this.waiting, ...this.recent].some(o => o.key === key)) return;
    const version = fingerprint(review);
    const id = review.id;
    const offer: Offer = {
      key, guest, expires: review.createdAt + ANNOUNCEMENT_FRESH_MS,
      cues: { name: guest.name, options: review.decisions?.[0]?.options.map(o => heardForm(o.label)) ?? [] },
      live: () => {
        if (Date.now() >= offer.expires || !this.ports.enabled()) return;
        const current = this.ports.guest(guest.sessionId);
        if (!current || current.identity !== guest.identity || current.sourceKey !== guest.sourceKey ||
            current.voiceId !== guest.voiceId || current.name !== guest.name) return;
        const item = this.ports.review(guest.sessionId, id);
        if (item && fingerprint(item) === version) return item;
      },
    };
    this.waiting.push(offer);
    if (this.waiting.length > 4) this.waiting.shift();
    this.refresh();
  }

  private updateRecent(next: Offer[]) {
    for (const offer of this.recent) {
      if (offer.heard === undefined || next.includes(offer)) continue;
      const through = Math.min(this.ports.nowUs(), offer.heard.expiresUs - 1);
      this.closed.push({ heard: offer.heard.atUs, through, cues: offer.cues });
      // A very late decode must not fall back to the primary after its cues age out.
      if (this.closed.length > MAX_GUESTS) this.through = Math.max(this.through, this.closed.shift()!.through);
    }
    this.recent = next;
  }

  refresh() {
    this.waiting = this.waiting.filter(o => o.live());
    this.updateRecent(this.recent.filter(o => o.live()));
    if (this.hold && !this.current(this.hold)) this.drop("The question changed. I discarded your message.");
    if (this.alert && !this.alert.live()) {
      this.alert = undefined;
      this.ports.refresh();
    }
    if (!this.hold && !this.alert && this.waiting.length && this.ports.idle()) {
      const alert = this.waiting.shift()!;
      this.alert = alert;
      if (!this.ports.say(alert.guest.name + " has a question.", alert.key,
        () => this.alert === alert && !!alert.live())) {
        this.alert = undefined;
        queueMicrotask(() => this.refresh());
      }
    }
    clearTimeout(this.expiry);
    const next = Math.min(...this.waiting.map(o => o.expires), ...this.recent.map(o => o.expires), this.alert?.expires ?? Infinity);
    if (Number.isFinite(next)) this.expiry = setTimeout(() => this.refresh(), Math.max(1, next - Date.now())).unref();
  }

  playback(event: PlaybackObservation) {
    const alert = this.alert;
    if (alert?.key === event.eventKey) {
      if (event.outcome === "started") {
        alert.started = event.atUs;
        return;
      }
      this.alert = undefined;
      if (event.outcome === "finished" && alert.started !== undefined && event.atUs >= alert.started && alert.live()) {
        const now = Date.now();
        alert.expires = Math.min(alert.expires, now + 45_000);
        // Fix the cutoff on the capture clock even if the expiry callback runs late.
        alert.heard = { atUs: event.atUs, expiresUs: this.ports.nowUs() + (alert.expires - now) * 1000 };
        this.updateRecent([...this.recent.filter(o => o.guest.sessionId !== alert.guest.sessionId), alert].slice(-MAX_GUESTS));
      }
      queueMicrotask(() => this.refresh());
    }
    const hold = this.hold;
    if (!hold || hold.prompt !== event.eventKey) return;
    if (event.outcome === "started") hold.started ??= event.atUs;
    else if (event.outcome !== "finished" && event.outcome !== "stopped") this.drop();
  }

  private current(h: Hold) {
    return this.hold === h && Date.now() < h.expires && this.ports.enabled() &&
      this.ports.primary() === h.names[0] && h.offers.every(o => this.recent.includes(o) && o.live());
  }

  private clear() {
    const previous = this.hold;
    this.hold = undefined;
    if (!previous) return;
    this.through = this.ports.nowUs();
    clearTimeout(previous.timer);
    previous.controller.abort();
    this.recent = [];
    this.closed = [];
  }

  drop(reason = "I discarded your message.") {
    if (!this.hold) return;
    this.clear();
    this.ports.refresh();
    this.ports.say(reason);
  }

  retire() {
    this.clear();
    clearTimeout(this.expiry);
    this.waiting = [];
    this.recent = [];
    this.closed = [];
    this.alert = undefined;
  }

  private clarify(h: Hold, first = 0) {
    if (!this.current(h)) return this.drop();
    const names = [...h.names];
    if (first > 0 && first < names.length) names.unshift(...names.splice(first, 1));
    h.prompt = "conversation:" + randomUUID();
    h.started = undefined;
    const key = h.prompt;
    if (!this.ports.say(names.join(" or ") + "?", key, () => this.current(h) && h.prompt === key)) this.drop();
  }

  private choose(h: Hold, index: number) {
    if (!this.current(h)) return this.drop();
    const offer = h.offers[index - 1];
    const review = offer?.live();
    this.clear();
    this.ports.refresh();
    if (!index) this.ports.deliver(h.turn);
    else if (offer && review) this.ports.visit(offer.guest, review);
  }

  accept(turn: ConversationTurn) {
    if (!this.hold && this.recent.length) this.updateRecent(this.recent.filter(o => o.live()));
    if (turn.pressedAtUs <= this.through) return true;
    const words = heardForm(turn.utterance.text);
    const pending = this.hold;
    if (pending) {
      if (!this.current(pending) || cancelled.test(words)) this.drop();
      else if (pending.started === undefined || turn.pressedAtUs < pending.started) {
        this.drop("I discarded the earlier message. Please repeat.");
      } else {
        const index = pending.names.findIndex(name => sameHeardName(heardForm(name), words));
        if (index === -1) this.clarify(pending);
        else this.choose(pending, index);
      }
      return true;
    }
    const lost = this.closed.filter(o => turn.pressedAtUs > o.heard && turn.pressedAtUs <= o.through);
    if (lost.length && (cancelled.test(words) || plausible(turn.utterance.text, lost.map(o => o.cues)))) {
      this.ports.say("The question is no longer available. Nothing sent.");
      return true;
    }
    if (!this.recent.length || !this.ports.enabled()) return false;
    const primary = this.ports.primary();
    if (!primary) return false;
    const offers = this.recent.filter(o => o.heard && turn.pressedAtUs > o.heard.atUs && turn.pressedAtUs < o.heard.expiresUs);
    if (!offers.length) return false;
    if (cancelled.test(words)) {
      this.updateRecent([]);
      this.ports.say("I left the question in the inbox.");
      return true;
    }
    if (!plausible(turn.utterance.text, offers.map(o => o.cues))) return false;
    const names = [primary, ...offers.map(o => o.guest.name)];
    if (names.some((name, index) => names.slice(0, index).some(other => sameHeardName(heardForm(name), heardForm(other))))) {
      this.ports.say("Those names overlap. Please use the inbox. Nothing sent.");
      return true;
    }
    const h: Hold = { turn, offers, names, controller: new AbortController(), expires: Date.now() + CLARIFY_MS };
    this.hold = h;
    h.timer = setTimeout(() => {
      if (this.hold === h) this.drop("The choice expired. Nothing sent.");
    }, CLARIFY_MS).unref();
    void withinVoiceDeadline(signal => this.ports.decide(turn.utterance.text, offers.length, signal),
      performance.now() + RECIPIENT_BUDGET_MS, () => performance.now(), { signal: h.controller.signal })
      .catch(() => null).then(result => {
        if (this.hold !== h) return;
        if (!result || !Number.isInteger(result.index) || result.index < 0 || result.index >= names.length) {
          return this.clarify(h);
        }
        if (result.automatic) this.choose(h, result.index);
        else this.clarify(h, result.index);
      });
    return true;
  }
}
