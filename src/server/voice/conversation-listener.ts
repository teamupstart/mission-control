import type { VoiceState } from "@shared/voice.ts";
import type { SpokenName } from "@shared/voice-names.ts";
import { heardForm, matchHeardName, VOICE_PREFIX_FILLERS, VOICE_PREFIX_OPENERS } from "@shared/voice-heard-words.ts";
import { spokenWords, type VoiceUtterance } from "@shared/voice-routing.ts";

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

function previewPrefixes(phrases: readonly string[]) {
  return new Set(phrases.flatMap(phrase => Array.from(phrase, (_, i) => phrase.slice(0, i + 1))));
}

const LETS_TALK = ["let’s talk", "let's talk", "lets talk"];
const LETS_TALK_PREFIXES = previewPrefixes(LETS_TALK);
const FILLER_OR_OPENER_PREFIXES = previewPrefixes([...VOICE_PREFIX_FILLERS, ...VOICE_PREFIX_OPENERS]);
const NAME_SEPARATOR = /(?:[,.:;!?] ?| )$/u;
const END_PUNCTUATION = /[.!?]+$/u;
const MAX_HEARD_NAME_LENGTH = 80;

function letsTalkCommand(words: string, roster: readonly SpokenName[], preview = false) {
  const text = words.toLowerCase().replace(/\s+/gu, " ");
  for (const suffix of preview ? LETS_TALK_PREFIXES : LETS_TALK) {
    if (!text.endsWith(suffix)) continue;
    const before = text.slice(0, -suffix.length);
    const separator = NAME_SEPARATOR.exec(before);
    if (!separator) continue;
    for (const { name, exactOnly } of callSignCandidates(before.slice(0, separator.index).trimEnd())) {
      const command = startCommand(name, roster, exactOnly);
      if (command) return command;
    }
  }
  return null;
}

function* callSignCandidates(text: string) {
  const fallbacks: string[] = [];
  let pending = false;
  for (const { word, index } of spokenWords(text)) {
    const form = heardForm(word);
    if (VOICE_PREFIX_FILLERS.has(form)) {
      if (text.length - index <= MAX_HEARD_NAME_LENGTH) fallbacks.push(text.slice(index));
      pending = true;
      continue;
    }
    // An opener can be part of a name, as in “Well Done”.
    yield { name: text.slice(index), exactOnly: false };
    pending = VOICE_PREFIX_OPENERS.has(form);
    if (!pending) break;
  }
  if (pending) yield { name: "", exactOnly: false };
  // Only try literal names like “Hmm Sidekick” after all stripped readings missed.
  for (const name of fallbacks) yield { name, exactOnly: true };
}

export function conversationCommand(words: string, roster: readonly SpokenName[]) {
  const text = words.trim().replace(END_PUNCTUATION, "").trim();
  if (/^end\s+conversation$/iu.test(text)) return { action: "end" } as const;
  const name = /^talk\s+to\s+(.+)$/iu.exec(text)?.[1];
  const legacy = name ? startCommand(name, roster) : null;
  return legacy ?? letsTalkCommand(text, roster);
}

function startCommand(name: string, roster: readonly SpokenName[], exactOnly = false) {
  if (!name || name.length > MAX_HEARD_NAME_LENGTH || !/^[\p{L}\p{N} .'’_-]+$/u.test(name)) return null;
  // Only a roster match reserves the utterance, including ambiguous or unavailable names.
  const phrase = heardForm(name);
  // The matcher indexes by word count. Only the full phrase can be a command.
  const heard: (string | undefined)[] = [];
  heard[phrase.split(" ").length - 1] = phrase;
  const match = matchHeardName(heard, roster);
  if (!match || (exactOnly && match.match !== "exact")) return null;
  const { candidates } = match;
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

  commandPreview(key: string, words: string): boolean {
    const text = words.trim().toLowerCase().replace(/\s+/gu, " ");
    if ("talk to ".startsWith(text) || text.startsWith("talk to ") || "end conversation".startsWith(text) || /^end conversation\b/u.test(text)) return true;
    const onset = this.onsets.get(key);
    if (!onset) return false;
    const preview = text.replace(END_PUNCTUATION, "").trimEnd().replace(NAME_SEPARATOR, "").trimEnd();
    // “Captain” may grow into “Captain L”. Only a completed hold needs a full roster match.
    for (const { name, exactOnly } of callSignCandidates(preview)) {
      // A partial filler or opener such as “Um, wel” can still precede a call sign.
      if (!name || FILLER_OR_OPENER_PREFIXES.has(name)) return true;
      if (name.length > MAX_HEARD_NAME_LENGTH) continue;
      if (startCommand(name, onset.roster, exactOnly)) return true;
      const prefix = heardForm(name).replaceAll(" ", "");
      if (prefix && onset.roster.some(entry => heardForm(entry.name).replaceAll(" ", "").startsWith(prefix))) return true;
    }
    return !!letsTalkCommand(preview, onset.roster, true);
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
