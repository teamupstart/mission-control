import type { VoiceState } from "@shared/voice.ts";
import type { SpokenName } from "@shared/voice-names.ts";
import { heardForm, matchHeardName } from "@shared/voice-heard-words.ts";
import type { VoiceUtterance } from "@shared/voice-routing.ts";

/** Listener negotiation belongs here. Keep the saved listening mode on refusal. */
export function listenerBlock(state: VoiceState, listener: string | null, detectedCall: boolean, qualified = false): string | null {
  if (state.mode === "off") return "Turn on Voice addressing.";
  if (state.muted) return "Unmute Voice.";
  if (detectedCall) return "A call is in progress.";
  if (!state.pushToTalkSession && !qualified) {
    return "This listener can’t isolate your voice during playback. Choose Push-to-talk in Voice settings.";
  }
  if (!listener) return "Connect a speech listener.";
  if (state.pushToTalkSession ? state.mode !== "waiting-for-key" && state.mode !== "push-to-talk" : state.mode !== "listening") {
    return state.reasons.includes("shortcut") ? "Register the Push-to-talk shortcut." : "Check microphone access and listener setup.";
  }
  if (state.speech.model.status !== "ready") return "Download Mission Control voices.";
  if (!state.speech.catalog.neural.length) return "Connect a listener that plays Mission Control voices.";
  return null;
}

export interface ConversationPress {
  readonly pressedAtUs: number;
  readonly interruptedJob?: string;
}

export interface ConversationTurn extends ConversationPress {
  readonly generation: string;
  readonly listener: string;
  readonly sessionId: string | null;
  readonly identity: string | null;
  readonly onsetUs: number;
  readonly utterance: Readonly<VoiceUtterance>;
}

export function commandPreview(words: string): boolean {
  const text = words.trim().toLowerCase().replace(/\s+/gu, " ");
  return "talk to ".startsWith(text) || text.startsWith("talk to ") || "end conversation".startsWith(text) || /^end conversation\b/u.test(text);
}

export function conversationCommand(words: string, roster: readonly SpokenName[]) {
  const text = words.trim().replace(/[.!?]+$/u, "").trim();
  if (/^end\s+conversation$/iu.test(text)) return { action: "end" } as const;
  const name = /^talk\s+to\s+(.+)$/iu.exec(text)?.[1];
  if (!name || name.length > 80 || !/^[\p{L}\p{N} .'’_-]+$/u.test(name)) return null;
  // Only a roster match reserves the utterance, including ambiguous or unavailable names.
  const phrase = heardForm(name);
  // The matcher indexes by word count. Only the full phrase can be a command.
  const heard: (string | undefined)[] = [];
  heard[phrase.split(" ").length - 1] = phrase;
  const candidates = matchHeardName(heard, roster)?.candidates;
  if (!candidates?.length) return null;
  const target = candidates.length === 1 ? candidates[0] : undefined;
  return { action: "start", sessionId: target?.state === "running" ? target.sessionId : null } as const;
}

/** A grant can drain after it has been retired. Host time also fences late onset reports. */
export class ConversationListener {
  private retiredThrough = -1;
  private readonly onsets = new Map<string, {
    roster: readonly SpokenName[];
    identities: ReadonlyMap<string, string | null>;
  }>();
  private readonly consumed = new Set<number>();
  private readonly ids = new Set<string>();
  private interruption?: ConversationPress;

  retire(at: number) {
    this.retiredThrough = Math.max(at, this.retiredThrough);
    this.onsets.clear();
    this.interruption = undefined;
  }

  retired(time: number) { return time <= this.retiredThrough; }

  interrupt(pressedAtUs: number, interruptedJob: string) {
    this.interruption = { pressedAtUs, interruptedJob };
  }

  onset(key: string, roster: readonly SpokenName[], identity: (id: string) => string | null) {
    if (this.onsets.has(key)) return;
    if (this.onsets.size >= 16) this.onsets.delete(this.onsets.keys().next().value!);
    this.onsets.set(key, { roster, identities: new Map(roster.flatMap(entry =>
      entry.sessionId ? [[entry.sessionId, identity(entry.sessionId)] as const] : [])) });
  }

  command(key: string | undefined, text: string, roster: readonly SpokenName[], identity: (id: string) => string | null) {
    const onset = key && this.onsets.get(key);
    const now = conversationCommand(text, roster);
    // A keyed release without its snapshot cannot prove the call sign kept its owner.
    if (!onset) return key && now?.action === "start" ? { action: "start", sessionId: null } as const : now;
    const original = conversationCommand(text, onset.roster);
    if (original?.action === "start" || now?.action === "start") {
      const id = original?.action === "start" && original.sessionId;
      return { action: "start", sessionId: id && now?.action === "start" && now.sessionId === id &&
        onset.identities.get(id) === identity(id) ? id : null } as const;
    }
    return now;
  }

  complete(pressedAtUs: number, onsetUs: number, utterance: VoiceUtterance, listener: string,
    generation: string, target: { sessionId: string; identity: string } | null): ConversationTurn | null {
    if (this.retired(pressedAtUs) || this.consumed.has(pressedAtUs) || this.ids.has(utterance.id)) return null;
    if (this.consumed.size >= 64) {
      this.consumed.delete(this.consumed.values().next().value!);
      this.ids.delete(this.ids.values().next().value!);
    }
    this.consumed.add(pressedAtUs);
    this.ids.add(utterance.id);
    return Object.freeze({ pressedAtUs, onsetUs, listener, generation, utterance,
      interruptedJob: this.interruption?.pressedAtUs === pressedAtUs ? this.interruption.interruptedJob : undefined,
      sessionId: target?.sessionId ?? null, identity: target?.identity ?? null });
  }
}
