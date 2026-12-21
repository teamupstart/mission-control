import { z } from "zod";
import { VOICE_BACKENDS } from "./voice.ts";
import { canTakeSpokenMessage, normalizeSpokenName, type SpokenName } from "./voice-names.ts";
import { exactHeardLength, heardForm, isPrefixFillerOrOpener, matchHeardName, nearHeardNames, preferRunningName, sameHeardName, VOICE_PREFIX_NOISE_WORDS } from "./voice-heard-words.ts";
import { matchesVoiceInboxCommand } from "./voice-inbox-command.ts";
import { recognizeResend, type HeardMessage, type ResendOf, type ResendRecipient, type ResentBy, type VoiceCardResend } from "./voice-resend.ts";


const WordTiming = z.object({
  text: z.string().min(1),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
}).strict().refine((word) => word.endMs >= word.startMs);

export const VoiceUtteranceSchema = z.object({
  id: z.string().min(1).max(128).regex(/^[A-Za-z0-9._~-]+$/u, "Use URL-unreserved characters for the capture ID.")
    .refine((id) => id !== "." && id !== "..", "A capture ID cannot be a dot segment."),
  text: z.string().min(1).max(16_384).refine((text) => text.trim().length > 0),
  words: z.array(WordTiming).max(4096).default([]),
  capturedAt: z.number().int().nonnegative(),
  backend: z.enum(VOICE_BACKENDS),
}).strict();
export type VoiceUtterance = z.infer<typeof VoiceUtteranceSchema>;

/** A native rewrite that may need reverting against the roster at final submission. */
export const VoiceListenerUtteranceSchema = VoiceUtteranceSchema.extend({
  beforeInboxRewrite: VoiceUtteranceSchema.pick({ text: true, words: true }).optional(),
});
export type VoiceListenerUtterance = z.infer<typeof VoiceListenerUtteranceSchema>;

/** Detail text emitted when a not-running target's session is gone and cannot be relaunched or followed up. */
export const VOICE_SESSION_UNAVAILABLE_DETAIL = "The selected session is unavailable.";

export type VoiceDeliveryOutcome = "sent" | "queued" | "held" | "not-running" | "failed";
export const VoiceCountdownNoticeSchema = z.object({
  kind: z.literal("countdown").default("countdown"),
  id: z.string().uuid(),
  title: z.string().max(256),
  body: z.string().max(32768),
  remainingMs: z.number().int().positive(),
  scope: z.enum(["single", "both", "remaining"]).default("single"),
}).strict();
export const VoicePickerNoticeSchema = z.object({
  kind: z.literal("picker"),
  id: z.string().uuid(),
  title: z.string().max(256),
  body: z.string().max(32768),
  remainingMs: z.number().int().positive().optional(),
}).strict();
export const VoiceCardNoticeSchema = z.union([
  VoiceCountdownNoticeSchema,
  VoicePickerNoticeSchema,
]);
export type VoiceCardNotice = z.input<typeof VoiceCardNoticeSchema>;
/** A focus race can be retried on blur. A null result ends the request without an action. */
export type VoiceCardNoticeResult = "cancel" | "send-now" | "window-focused" | null;
export interface VoiceCard {
  id: string;
  state: "pending" | "resolving" | "unsure" | "cancelled" | VoiceDeliveryOutcome;
  parts: {
    target: SpokenName | null;
    /** The outbox owner when a restored turn no longer has a spoken roster entry. */
    restoredSession?: { id: string; name: string };
    text: string;
    outcome?: VoiceDeliveryOutcome | "cancelled";
    /** The addressed command executed for this receipt. */
    command?: VoiceAddressedCommand;
    detail?: string;
    /** True when a not-running target's session is gone (no relaunch or follow-up offer). */
    unavailable?: boolean;
    /** The exact outbox row to recall, including after a two-part delivery. */
    turnId?: string;
    /** Addressed stops run as soon as routing resolves, even during a split's countdown. */
    immediateStop?: boolean;
  }[];
  mentions?: SpokenName[];
  windowMs?: number;
  deadline: number | null;
  candidates: { kind: "agent" | "question"; id: string; title: string; detail: string; target?: SpokenName }[];
  reason: string;
  /** What an unsure card from prefix recovery heard before the name, verbatim from the capture. */
  prefix?: string;
  openQuestions: number;
  questionTitle?: string;
  detail?: string;
  /** A resend card (reason `resend` or `resend-recipient`): where its words came from. */
  resend?: VoiceCardResend;
}

export interface HeardEntry {
  id: string;
  time: number;
  text: string;
  outcome: VoiceCard["state"] | "control" | "ignored";
  rule: string;
  matchedName: string | null;
  /** Stable recipient identity, so the push-to-talk picker can order duplicate names. */
  matchedKey?: string;
  matchedReferenceName?: true;
  /** Words prefix recovery dropped before the name, verbatim from the start of `text`. */
  prefix?: string;
  /** The names offered on the unsure card, in display order. */
  suggested?: string[];
  pauseMs: number | null;
  detail: string;
  /** Memory only: the words this entry holds as a message or a stop. Only these entries can be resent. */
  message?: HeardMessage;
  /** Memory only, on a source: the resend that is choosing, counting down or delivered. */
  resentBy?: ResentBy;
  /** Memory only, on a resend command: the message it resends. */
  resendOf?: ResendOf;
  /** Typed on the voice practice page rather than heard. Routed the same way, among practice agents only. */
  typed?: true;
}

/**
 * A typed practice line's capture ID: `typed:<uuid>`, and its separated parts `typed:<uuid>:<n>`.
 * A listener's capture ID cannot contain `:` (`VoiceUtteranceSchema`), so no heard capture can
 * carry this prefix, and a stored heard-log row keeps its typed provenance in its ID alone.
 */
export const TYPED_CAPTURE_PREFIX = "typed:";

export function isTypedCaptureId(id: string): boolean {
  return id.startsWith(TYPED_CAPTURE_PREFIX);
}

export function voiceCardCanExpire(card: Pick<VoiceCard, "state" | "parts">): boolean {
  return !["pending", "resolving", "unsure", "held"].includes(card.state)
    && !card.parts.some(part => part.outcome === "held" || (part.immediateStop && !part.outcome));
}

/**
 * Where a later name would split an utterance: the first target's message (`head`) and the later
 * name's (`tail`), each verbatim from the text. Both messages need content beyond separators.
 */
export interface VoiceSplitPoint {
  target: SpokenName;
  /** Character offset of this name in the original utterance. */
  at: number;
  /** More than one captured target could be addressed starting at this offset. */
  ambiguousTarget?: true;
  commands?: readonly (VoiceAddressedCommand | undefined)[];
  head: string;
  tail: string;
}

/** Drop what joins two commands from the end of the first: separators and a joining word. */
function splitHead(text: string): string {
  // A comma may separate independent commands, or introduce one joining phrase.
  // Everything before that boundary belongs to the first message, including punctuation.
  const prefix = text.trim();
  const raw = prefix.replace(/,$/u, "").trimEnd();
  // When only the comma separates the commands, a lone "and" or "then"
  // can be the first message's final word. Preserve that reading.
  const unmarkedJoiner = prefix.endsWith(",") ? /\s+and\s+then$/iu : /\s+(?:and\s+then|and|then)$/iu;
  const conjunction = /(?:^|,\s*|(?<=[\p{Sentence_Terminal};:…])\s+)(?:and\s+then|and|then|also|plus)$/iu.exec(raw)
    ?? unmarkedJoiner.exec(raw);
  if (!conjunction) return raw;
  const preceding = raw.slice(0, conjunction.index).trimEnd();
  // A literal directive or an unfinished phrase ("replace x with", "rename x to")
  // still needs the final word as its argument. The comma alone separates the address.
  const before = preceding.replace(/[\p{P}\s]+$/u, "");
  const literalVerb = /\b(?:spell|say|type|quote|repeat|pronounce|define|write|print)$/iu.exec(before);
  if (conjunction[0].startsWith(",")) {
    // "Say, then" still needs its object. "Update the keyword, and" already has one.
    const bareDirective = literalVerb && /^(?:please\s+)?$/iu.test(before.slice(0, literalVerb.index));
    return bareDirective ? raw : preceding;
  }
  if (prefix.endsWith(",") && /^\s+and\s+then$/iu.test(conjunction[0])) {
    // In "between if and then, Alice", the comma ends the comparison. Its "and" pairs
    // the two operands. A comparison already containing that "and" can take a joiner.
    const clause = before.split(/[.!?;:]/u).at(-1) ?? "";
    if (clause.match(/\b(?:between|and)\b/giu)?.at(-1)?.toLowerCase() === "between") return raw;
  }
  if (literalVerb || /\b(?:word|term|literal|keyword|token|conjunction|titled|entitled|called|named|labelled|labeled)$/iu.test(before)) return raw;
  if (/\b(?:or|use)$/iu.test(before)) return raw;
  // A replacement can introduce its literal operand with "with the text" or "to the string".
  if (/\b(?:with|to|from|as)\s+(?:the\s+)?(?:text|string|value)$/iu.test(before)) return raw;
  const preposition = /\b(?:with|to|from|by|as|for|of|into)$/iu.exec(before);
  if (!preposition) return preceding;
  // In "who this is for", the question word already supplies the object of "for".
  const clause = before.slice(0, preposition.index).trimEnd().split(/[,;:.!?]|\b(?:and|but|then)\b/iu).at(-1) ?? "";
  const completeQuestion = /\b(?:who|whom|what|which)\b/iu.test(clause) &&
    /\b(?:am|is|are|was|were)(?:\s+(?:this|that|it|they|these|those|we|you|he|she|I))?$/iu.test(clause);
  return completeQuestion ? preceding : raw;
}

export type VoiceAddressedCommand = "stop";
export type VoiceRouteDecision = Decision;

/**
 * Present only on a decision prefix recovery produced: the words said before the call sign,
 * verbatim from the start of the capture up to the name. Every other field describes the rest.
 */
interface Recovered { prefix?: string }

type Decision =
  | { kind: "control"; command: "cancel" } & Recovered
  | { kind: "control"; command: "pick"; cardId: string; candidateId: string }
  | { kind: "addressed"; command?: VoiceAddressedCommand; target: SpokenName; match: "exact" | "phonetic"; text: string; pauseMs: number | null } & Recovered
  | { kind: "needs-model"; candidates: SpokenName[]; text: string; reason: "ambiguous-name"; match: "exact" | "phonetic"; command?: VoiceAddressedCommand; splits: VoiceSplitPoint[]; pauseMs: number | null }
  | { kind: "needs-model"; candidates: SpokenName[]; text: string; reason: "second-name"; pauseMs: number | null;
      /** The fixed first target: the model never chooses it (the first-word rule, spike S3). */
      target: SpokenName; match: "exact" | "phonetic";
      /** Each later name that could start a message of its own, in the order it was said. */
      splits: VoiceSplitPoint[] } & Recovered
  /**
   * Prefix recovery found a possible call sign after a word it cannot vouch for. The operator
   * confirms the recipient on an unsure card; nothing is sent and no model is asked.
   */
  | { kind: "suggest"; candidates: SpokenName[]; text: string; prefix: string; command?: VoiceAddressedCommand; pauseMs: number | null }
  | { kind: "ignored"; reason: "near-miss" | "no-name" | "no-message" | "ambiguous-pick"; closest?: string; closestReferenceName?: true } & Recovered
  /** "Send that to Luna": resend the last undelivered voice message (`recognizeResend`). No model reads it. */
  | { kind: "resend"; recipient: ResendRecipient };

const normalized = heardForm;
const preferRunning = preferRunningName;

function barePhrase(text: string): string {
  return normalizeSpokenName(text).replace(/[\p{Sentence_Terminal}…]+$/u, "").trimEnd();
}

function addressedCommand(text: string, wrappersClosed: boolean): VoiceAddressedCommand | undefined {
  return wrappersClosed && barePhrase(text) === "stop" ? "stop" : undefined;
}

interface Token { raw: string; index: number }

/** The heard forms of the one or two (`HEARD_NAME_WORDS`) words from `token` that can be one name: two only with spaces between them. */
function namesStartingAt(text: string, token: Token, next?: Token): [string] | [string, string] {
  const first = normalized(token.raw);
  if (!next || !/^\s+$/u.test(text.slice(token.index + token.raw.length, next.index))) return [first];
  return [first, normalized(text.slice(token.index, next.index + next.raw.length))];
}

function observedPause(words: VoiceUtterance["words"], tokens: Token[], addressWords: number): number | null {
  let index = 0;
  let previousEndMs = 0;
  for (const word of words) {
    const timedText = normalized(word.text);
    if (!timedText) continue;
    const token = tokens[index];
    if (!token || normalized(token.raw) !== timedText) return null;
    if (index === addressWords) return word.startMs - previousEndMs;
    previousEndMs = word.endMs;
    index++;
  }
  return null;
}

// Unicode paired brackets and typographic quote pairs. An unknown closer stays in the message.
const WRAPPER_PAIRS = new Set(`
  "" '' () [] {} «» ‹› ‘’ “” ‛’ ‟” ‚’ „” 〝〞 〝〟
  ༺༻ ༼༽ ᚛᚜ ⁅⁆ ⁽⁾ ₍₎ ⌈⌉ ⌊⌋ 〈〉 ❨❩ ❪❫ ❬❭ ❮❯ ❰❱ ❲❳ ❴❵
  ⟅⟆ ⟦⟧ ⟨⟩ ⟪⟫ ⟬⟭ ⟮⟯ ⦃⦄ ⦅⦆ ⦇⦈ ⦉⦊ ⦋⦌ ⦍⦐ ⦏⦎ ⦑⦒ ⦓⦔ ⦕⦖ ⦗⦘
  ⧘⧙ ⧚⧛ ⧼⧽ ⸂⸃ ⸄⸅ ⸉⸊ ⸌⸍ ⸜⸝ ⸠⸡ ⸢⸣ ⸤⸥ ⸦⸧ ⸨⸩ ⹕⹖ ⹗⹘ ⹙⹚ ⹛⹜
  〈〉 《》 「」 『』 【】 〔〕 〖〗 〘〙 〚〛 ︗︘ ︵︶ ︷︸ ︹︺ ︻︼ ︽︾ ︿﹀ ﹁﹂ ﹃﹄ ﹇﹈
  ﹙﹚ ﹛﹜ ﹝﹞ （） ［］ ｛｝ ｟｠ ｢｣
`.trim().split(/\s+/u));

function wrappedAddressBoundary(text: string, roster: readonly SpokenName[]): number {
  const prefix = text.match(/^[\s\p{Ps}\p{Pi}"']+/u)?.[0] ?? "";
  const wrappers = prefix.match(/[\p{Ps}\p{Pi}"']/gu) ?? [];
  if (!wrappers.length) return text.length;
  const inner = text.slice(prefix.length);
  for (const mark of inner.matchAll(/[,\p{Pe}\p{Pf}"']/gu)) {
    const char = mark[0];
    if (char === ",") break;
    // An apostrophe inside a roster spelling is part of the name, even in single quotes.
    if ((char === "'" || char === "’") && /[\p{L}\p{N}]/u.test(inner[mark.index + 1] ?? "") &&
        roster.some(({ name }) => normalizeSpokenName(name).startsWith(normalizeSpokenName(inner.slice(0, mark.index + 2))))) continue;
    if (!WRAPPER_PAIRS.has(wrappers.pop()! + char)) break;
    if (!wrappers.length) {
      const end = prefix.length + mark.index + char.length;
      const adjacent = text.slice(end).match(/^[^\s,]+/u)?.[0];
      return adjacent && normalized(adjacent) ? end : text.length;
    }
  }
  return text.length;
}

function tokensIn(span: string, offset: number): Token[] {
  return Array.from(span.matchAll(/[^\s,]+/gu), (m) => ({ raw: m[0], index: offset + m.index }))
    .filter(({ raw }) => normalized(raw));
}

function openingTokens(text: string, roster: readonly SpokenName[]): Token[] {
  const boundary = wrappedAddressBoundary(text, roster);
  return tokensIn(text.slice(0, boundary), 0).concat(tokensIn(text.slice(boundary), boundary));
}

const OPENING_QUOTES = new Set([...WRAPPER_PAIRS].map(pair => pair[0]!).filter(mark => /\p{Quotation_Mark}/u.test(mark)));

function messageQuotes(body: string, offset: number) {
  const closers = new Set<number>();
  const spans: { start: number; end: number; name: string }[] = [];
  const stack: { mark: string; index: number }[] = [];
  for (const { 0: mark, index } of body.matchAll(/\\[\s\S]|\p{Quotation_Mark}/gu)) {
    if (mark.startsWith("\\")) continue;
    const open = stack.at(-1);
    if ((mark === "'" || mark === "’") && /[\p{L}\p{N}]/u.test(body[index - 1] ?? "") &&
        (!open || /[\p{L}\p{N}]/u.test(body[index + 1] ?? ""))) continue;
    if (open && WRAPPER_PAIRS.has(open.mark + mark)) {
      stack.pop();
      closers.add(offset + index);
      if (!stack.length) spans.push({ start: offset + open.index, end: offset + index, name: normalized(body.slice(open.index + 1, index)) });
    } else if (OPENING_QUOTES.has(mark)) {
      stack.push({ mark, index });
    }
  }
  return { closers, spans };
}

// A comma can fall inside a quoted address (“Will,”) or before a quoted message (Will,"go").
function messageAfterAddress(text: string, start: number, end: number): { body: string; offset: number; wrappersClosed: boolean } {
  const rest = text.slice(end).trimStart();
  const separatorLength = rest.startsWith(",") ? 1 : 0;
  let bodyStart = separatorLength;
  const address = text.slice(start, end).trimStart();
  const prefix = address.match(/^[\p{P}\s]+/u)?.[0] ?? "";
  const trailing = address.match(/\p{P}+$/u)?.[0] ?? "";
  const wrappers = prefix.match(/[\p{Ps}\p{Pi}"']/gu) ?? [];
  // Only a wrapper that closes around the name belongs to the address. Any other
  // bracket or quote after the name starts the literal message at that mark.
  for (const mark of trailing.matchAll(/[\p{Ps}\p{Pe}\p{Pi}\p{Pf}"']/gu)) {
    if (!WRAPPER_PAIRS.has((wrappers.pop() ?? "") + mark[0])) {
      const offset = end - trailing.length + mark.index;
      return { body: text.slice(offset).trimEnd(), offset, wrappersClosed: false };
    }
  }
  while (wrappers.length) {
    const closing = rest.slice(bodyStart).match(/^\s*([\p{Pe}\p{Pf}"'])/u);
    if (!closing || !WRAPPER_PAIRS.has(wrappers.at(-1)! + closing[1])) break;
    const afterMark = bodyStart + closing[0].length;
    // A straight quote can open the next word instead of closing the address.
    if ((closing[1] === '"' || closing[1] === "'") &&
        /^[^\s,\p{Sentence_Terminal}…\p{Pe}\p{Pf}"']/u.test(rest.slice(afterMark))) break;
    wrappers.pop();
    bodyStart = afterMark;
  }
  if (bodyStart > separatorLength) {
    // Terminal punctuation attached to a standalone closer also belongs to the quoted name.
    bodyStart += rest.slice(bodyStart).match(/^[\p{Sentence_Terminal}…]+/u)?.[0].length ?? 0;
    bodyStart += rest.slice(bodyStart).match(/^\s*,/u)?.[0].length ?? 0;
  }
  const body = rest.slice(bodyStart).trimStart();
  return { body, offset: text.length - body.length, wrappersClosed: wrappers.length === 0 };
}

/** The words after an utterance's first word, as a near miss on that word leaves them. */
export function messageAfterOpeningWord(text: string, roster: readonly SpokenName[]): string {
  const boundary = wrappedAddressBoundary(text, roster);
  const first = tokensIn(text.slice(0, boundary), 0)[0] ?? tokensIn(text.slice(boundary), boundary)[0];
  return first ? messageAfterAddress(text, 0, first.index + first.raw.length).body : text;
}

export interface VoiceRouteContext {
  roster: readonly SpokenName[];
  unsureCards?: readonly VoiceCard[];
  /** Candidates from a past card state at the time the speech was captured. */
  priorPickNames?: readonly string[];
  /**
   * The `voice-prefix-recovery` preview: when the first word is not a call sign, look for one in
   * the first `VOICE_ADDRESS_WINDOW_WORDS` words.
   */
  prefixRecovery?: boolean;
  /**
   * The capture is a push-to-talk hold: the operator meant it for someone. Within the address
   * window a word that only sounds like a call sign, or misses one by a letter, then asks wherever
   * it is. In Always-on it asks only with punctuation right after it, so ordinary speech that
   * happens to contain such a word ("So I can see it.", "can" for Quinn) opens no card.
   */
  localHold?: boolean;
}

/** An exact roster address takes precedence over a noise-prefixed Inbox command. */
export function isUnaddressedInboxCommand(text: string, { roster, prefixRecovery }: Pick<VoiceRouteContext, "roster" | "prefixRecovery">): boolean {
  if (!matchesVoiceInboxCommand(text)) return false;
  const [first, second] = openingTokens(text, roster);
  if (first) {
    const heard = namesStartingAt(text, first, second);
    if (roster.some(target => exactHeardLength(heard, normalized(target.name)) !== null)) return false;
  }
  return !prefixRecovery || !windowStarts(text, tokensIn(text, 0), roster).some(start => start.exact);
}

/**
 * The opening-name rule (spike S3), then, with `prefixRecovery`, the address window: the
 * earliest exact call sign in the first five words. Only an exact first word is final. With the
 * window, a possessive first word never addresses (see `routeOpening`), and a first word that
 * only sounds like a call sign is read like any other word in the window: an exact call sign
 * there wins (“Well, Luna, …” is for Luna), and otherwise the sound-alike asks on an unsure card.
 */
export function routeUtterance(utterance: VoiceUtterance, context: VoiceRouteContext): Decision {
  const decision = routeOpening(utterance, context);
  if (!context.prefixRecovery) return decision;
  const soundAlike = (decision.kind === "addressed" || decision.kind === "needs-model") && decision.match === "phonetic";
  if (!soundAlike && !(decision.kind === "ignored" && (decision.reason === "no-name" || decision.reason === "near-miss"))) return decision;
  // A first word the window passes over as a filler (“Well” for Will) is still offered, never sent.
  return addressInWindow(utterance, context) ?? recoverCancel(utterance) ?? (soundAlike ? soundAlikeAsk(decision, "") : null) ?? decision;
}

function routeOpening(utterance: VoiceUtterance, context: VoiceRouteContext): Decision {
  const { text, words } = utterance;
  // Keep offsets into the original capture. Name matching ignores boundary punctuation,
  // while a message made entirely of punctuation still has a body.
  const tokens = openingTokens(text, context.roster);
  const [firstToken, secondToken] = tokens;
  if (!firstToken) return { kind: "ignored", reason: "no-name" };
  const bodyAfter = (token: Token) => messageAfterAddress(text, 0, token.index + token.raw.length);
  const phrase = bodyAfter(tokens.at(-1)!).body ? null : normalized(text);
  const controlPhrase = barePhrase(text);
  if (controlPhrase === "cancel") return { kind: "control", command: "cancel" };
  // Read before every name rule: prefix recovery, the push-to-talk picker and the sound-alike
  // opening rule would each mishandle it. It yields only to an exact roster name as the first word.
  const resend = recognizeResend(text, context.roster);
  if (resend) return { kind: "resend", ...resend };
  const pickName = phrase !== null ? controlPhrase : null;
  if (pickName && context.priorPickNames?.some(name => normalized(name) === pickName)) {
    return { kind: "ignored", reason: "ambiguous-pick" };
  }
  const picks = (context.unsureCards ?? []).flatMap((card) => card.candidates
    .filter((candidate) => candidate.kind === "agent" && normalized(candidate.title) === pickName)
    .map((candidate) => ({ card, candidateId: candidate.id })));
  if (picks.length === 1 && picks[0]!.card.state === "unsure") {
    return { kind: "control", command: "pick", cardId: picks[0]!.card.id, candidateId: picks[0]!.candidateId };
  }
  if (picks.length) return { kind: "ignored", reason: "ambiguous-pick" };

  const names = context.roster.map((target) => ({ target, name: normalized(target.name) }));
  // Spelled as one name. A split one ("Bug fix" for Bugfix) leaves no message below, after a shorter exact name had its turn.
  if (names.some(({ name }) => name === phrase)) return { kind: "ignored", reason: "no-message" };
  const leadingNames = namesStartingAt(text, firstToken, secondToken);
  // With the address window, “Steve's build broke” talks about Steve, as it does after a prefix.
  const found = matchHeardName(leadingNames, context.roster, { possessiveTalksAbout: context.prefixRecovery });
  const candidates = found?.candidates ?? [];
  const count = found?.length ?? 1;
  const match = found?.match ?? "exact";
  if (!candidates.length) {
    const first = leadingNames[0];
    const near = nearHeardNames(first, context.roster);
    if (!near.length) return { kind: "ignored", reason: "no-name" };
    if (near.length === 1) return { kind: "ignored", reason: "near-miss", closest: near[0]!.name, ...(near[0]!.isReferenceName && { closestReferenceName: true }) };
    return { kind: "ignored", reason: "near-miss" };
  }
  const { body, offset, wrappersClosed } = bodyAfter(tokens[count - 1]!);
  if (!body) return { kind: "ignored", reason: "no-message" };
  const pauseMs = observedPause(words, tokens, count);
  const command = addressedCommand(body, wrappersClosed);
  const target = candidates[0]!;
  // A later roster name may start a message of its own or only be talked about. The first
  // target stays fixed whichever it is: the model is asked split or mention, never who.
  const splitCandidates = new Set([target]);
  const splits: VoiceSplitPoint[] = [];
  const quotes = messageQuotes(body, offset);
  let quoteIndex = 0;
  for (let i = count; i < tokens.length; i++) {
    const at = tokens[i]!;
    const nameOffset = at.index + (at.raw.match(/^\p{P}+/u)?.[0].length ?? 0);
    while (quoteIndex < quotes.spans.length && quotes.spans[quoteIndex]!.end <= nameOffset) quoteIndex++;
    const quote = quotes.spans[quoteIndex];
    const laterNames = namesStartingAt(text, at, tokens[i + 1]);
    const atStart = splits.length;
    let addressLength = 1;
    for (let length = laterNames.length; length > 0; length--) {
      const end = tokens[i + length - 1]!;
      const heard = laterNames[length - 1];
      // A quote around the name alone can mark an address. Words inside a quoted sentence belong to the message.
      if (quote && quote.start < nameOffset && heard !== quote.name) continue;
      const named = heard === undefined ? [] : names.filter(({ name }) => sameHeardName(heard, name)).map(({ target }) => target);
      if (!named.length) continue;
      const matches = named.filter(canTakeSpokenMessage);
      // A name only stopped agents answer to is message text, its words included: no shorter name inside it splits.
      if (!matches.length) {
        addressLength = Math.max(addressLength, length);
        break;
      }
      const preceding = text.slice(offset, at.index);
      const wrappers = preceding.match(/(?:^|[,\s])([\p{Ps}\p{Pi}"'\s]+)$/u)?.[1] ?? "";
      const wrapperStart = at.index - wrappers.length;
      let addressStart = wrapperStart;
      for (const mark of wrappers.matchAll(/["']/gu)) {
        const index = wrapperStart + mark.index;
        if (quotes.closers.has(index)) addressStart = index + 1;
      }
      const beforeName = text.slice(offset, addressStart).trimEnd();
      const head = splitHead(beforeName);
      // A separator or joining phrase introduces the whole call sign. With no
      // such boundary, "check the release Captain" can still address Captain.
      if (head !== beforeName || /[\p{Sentence_Terminal};:]$/u.test(beforeName)) {
        addressLength = Math.max(addressLength, length);
      }
      const second = messageAfterAddress(text, addressStart, end.index + end.raw.length);
      const tail = second.body.trim();
      const content = /[\p{L}\p{N}\p{S}]|\p{Emoji}\uFE0F|[#*]\u20E3/u;
      // Names are checked longest first. With no message after "Release Captain",
      // the second word of that call sign cannot become a message for "Release".
      if (!content.test(tail)) break;
      if (!content.test(head)) {
        // No command precedes this call sign. Its own words cannot supply that command
        // for a split starting inside the name.
        addressLength = Math.max(addressLength, length);
        break;
      }
      const commands = [addressedCommand(head, wrappersClosed), addressedCommand(second.body, second.wrappersClosed)];
      for (const other of preferRunning(matches)) {
        splits.push({ target: other, at: nameOffset, head, tail, ...(commands.some(Boolean) && { commands }) });
        splitCandidates.add(other);
      }
    }
    // For example, both Release and Release Captain may start at this word.
    if (splits.length > atStart + 1) {
      for (let j = atStart; j < splits.length; j++) splits[j]!.ambiguousTarget = true;
    }
    i += addressLength - 1;
  }
  if (candidates.length > 1) return { kind: "needs-model", reason: "ambiguous-name", match, splits, candidates, text: body, pauseMs, ...(command && { command }) };
  if (splits.length) {
    return { kind: "needs-model", reason: "second-name", candidates: [...splitCandidates], text: body, pauseMs, target, match, splits };
  }
  return { kind: "addressed", target, text: body, match, pauseMs, ...(command && { command }) };
}

// ---- the address window (the `voice-prefix-recovery` preview) ----
//
// Background noise is transcribed as words nobody said ("Mm.", "Yeah.", "So"), and the call sign
// that follows is then no longer the first word. Operator decision, 2026-12-04 (review fefb544e):
// a roster name within the first five words is almost certainly an address. The earliest exact
// name there wins, in Push-to-talk and Always-on alike. The words before it are dropped and the
// rest is the message. A message that only mentions an agent in those words can therefore be
// sent to it. The operator accepted that: agents rarely share names with people and can be
// renamed, the cancel countdown catches it, and muting is always available.
//
// Guards that remain: a relay word before the name in its own phrase ("Tell Steve, check the
// build"), a possessive ("Uh Steve's build broke") and the roster's own ambiguity handling (a
// name several agents share goes to its sole running owner, otherwise an unsure card). A
// sound-alike or one-letter near miss asks on an unsure card. No model ever chooses the recipient.

/** How many opening words the address window searches for a call sign. */
export const VOICE_ADDRESS_WINDOW_WORDS = 5;

// The filler, opener and noise word lists are in `voice-heard-words.ts`, shared with the resend grammar.
/** Before a name in its own phrase these report or relay speech ("Tell Steve, check the build"): never an address. */
const RELAY_WORDS: ReadonlySet<string> = new Set([
  "tell", "told", "ask", "asked", "say", "said", "says", "let", "have", "get", "make", "ping", "message", "remind",
  "call", "text", "email", "show", "give", "send", "thank", "thanks", "dear",
]);

/** Punctuation a recognizer can write between a noise word and the name with no space: "Mm.Sidekick". */
const GLUE = /(?<=[\p{L}\p{N}])[.!?;:…\-‐‑–—]+(?=[\p{L}\p{N}])/gu;
const POSSESSIVE = /[’']s[\p{P}]*$/u;
const SPOKEN_WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu;

/** The spoken words of `text`, each with its offset, as the address window counts them. */
export function spokenWords(text: string): { word: string; index: number }[] {
  return Array.from(text.matchAll(SPOKEN_WORD), (match) => ({ word: match[0], index: match.index }));
}

/** The most words a capture of nothing but known fillers or openers can have and still hold nothing to route. */
export const VOICE_FILLER_ONLY_WORDS = 2;

/**
 * Whether the whole capture is one or two known fillers or openers ("Um.", "Hmm, uh", "Mm-hmm."), none of
 * them a roster name spelled exactly: nothing to route, ask about or resend, in Push-to-talk and Always-on alike.
 */
export function fillerOnlyCapture(text: string, roster: readonly SpokenName[]): boolean {
  const words = spokenWords(text).map(({ word }) => normalized(word));
  const names = new Set(roster.map(target => normalized(target.name)));
  return words.length > 0 && words.length <= VOICE_FILLER_ONLY_WORDS && !names.has(normalized(text)) &&
    words.every(word => isPrefixFillerOrOpener(word) && !names.has(word));
}

/** A boundary the recognizer wrote right after the name: a comma or a sentence or clause mark. */
function delimitedAfter(text: string, token: Token): boolean {
  return /[\p{Sentence_Terminal};:…][\p{Pe}\p{Pf}"']*$/u.test(token.raw) ||
    /^[\p{Pe}\p{Pf}"']*\s*[,;:]/u.test(text.slice(token.index + token.raw.length));
}

/** Timed words after the first `skip` tokens, or none when the timings do not line up with them. */
function wordsAfter(words: VoiceUtterance["words"], tokens: Token[], skip: number): VoiceUtterance["words"] {
  let index = 0;
  for (const [position, word] of words.entries()) {
    const timedText = normalized(word.text);
    if (!timedText) continue;
    if (index === skip) return words.slice(position);
    if (normalized(tokens[index]?.raw ?? "") !== timedText) return [];
    index++;
  }
  return [];
}

/** Where a call sign can start inside one word: at the word, or after punctuation glued into it. */
function startsWithin(token: Token): Token[] {
  const starts = [token];
  for (const glue of token.raw.matchAll(GLUE)) {
    const offset = glue.index + glue[0].length;
    starts.push({ raw: token.raw.slice(offset), index: token.index + offset });
  }
  return starts;
}

/**
 * A relay word earlier in the name's own phrase, which a comma or a sentence or clause mark ends:
 * "Tell Steve", "I told Steve", "Tell Steve and Luna". "Let me think. Sidekick, ..." still addresses.
 */
export function relayedAt(text: string, at: number): boolean {
  const phrase = text.slice(0, at).split(/[,\p{Sentence_Terminal};:…]/u).at(-1) ?? "";
  return Array.from(phrase.matchAll(SPOKEN_WORD), (word) => normalized(word[0])).some((word) => RELAY_WORDS.has(word));
}

/** The roster entry spelled exactly from `start`, longest first, preferring a sole running owner. A possessive is flagged. */
function exactNameAt(text: string, start: Token, next: Token | undefined, names: readonly { target: SpokenName; name: string }[]) {
  const heard = namesStartingAt(text, start, next);
  for (let length = heard.length; length > 0; length--) {
    const last = length === 1 ? start : next!;
    const possessive = POSSESSIVE.test(last.raw);
    const spelled = possessive ? heard[length - 1]!.replace(/[’']s$/u, "") : heard[length - 1]!;
    const found = names.filter(({ name }) => sameHeardName(spelled, name)).map(({ target }) => target);
    if (found.length) return { target: preferRunning(found)[0]!, possessive };
  }
  return null;
}

/** A wrapped name glued to the next word, “(Steve)check”, split where the opening rule splits it. */
function wrappedNameAt(text: string, start: Token, roster: readonly SpokenName[], names: readonly { target: SpokenName; name: string }[]) {
  const rest = text.slice(start.index);
  const end = wrappedAddressBoundary(rest, roster);
  return end < rest.length ? exactNameAt(text, { raw: rest.slice(0, end), index: start.index }, undefined, names) : null;
}

interface WindowStart { start: Token; word: number; exact: SpokenName | null }

/** Where a call sign may start in the window, with the exact roster name spelled from there. Relayed and possessive names are left out. */
function windowStarts(text: string, tokens: Token[], roster: readonly SpokenName[]): WindowStart[] {
  const names = roster.map((target) => ({ target, name: normalized(target.name) }));
  const starts: WindowStart[] = [];
  for (let word = 0; word < tokens.length; word++) {
    for (const start of startsWithin(tokens[word]!)) {
      // A position counts the spoken words before it, so a word glued to the name counts on its own:
      // in “one two three four Mm.Sidekick” Sidekick is the sixth word, outside the window.
      if (Array.from(text.slice(0, start.index).matchAll(SPOKEN_WORD)).length >= VOICE_ADDRESS_WINDOW_WORDS) return starts;
      if (relayedAt(text, start.index)) continue;
      const exact = exactNameAt(text, start, tokens[word + 1], names) ?? wrappedNameAt(text, start, roster, names);
      // "Uh Steve's build broke" talks about Steve. A later name in the window can still address.
      if (exact?.possessive) continue;
      starts.push({ start, word, exact: exact?.target ?? null });
    }
  }
  return starts;
}

/** The opening rule read from a window start, with the timed words that follow it. */
function openingAt(utterance: VoiceUtterance, tokens: Token[], roster: readonly SpokenName[], { start, word }: WindowStart): Decision {
  return routeOpening({ ...utterance, text: utterance.text.slice(start.index),
    words: start === tokens[word] ? wordsAfter(utterance.words, tokens, word) : [] }, { roster });
}

/** The earliest exact call sign in the window, read from where it starts, with the words before it as the prefix. */
function exactAt(utterance: VoiceUtterance, tokens: Token[], roster: readonly SpokenName[], candidate: WindowStart & { exact: SpokenName }): Decision | null {
  const { start, exact } = candidate;
  const prefix = utterance.text.slice(0, start.index);
  const decision = openingAt(utterance, tokens, roster, candidate);
  if (decision.kind === "addressed") return { ...decision, prefix };
  if (decision.kind === "needs-model" && decision.reason === "second-name") {
    // Split offsets were measured in the text after the prefix; the model reads the whole capture.
    return { ...decision, prefix, splits: decision.splits.map(split => ({ ...split, at: split.at + start.index })) };
  }
  // A name several agents share, none of them the sole running one: the operator picks, never the model.
  if (decision.kind === "needs-model") {
    return { kind: "suggest", candidates: decision.candidates, text: decision.text, prefix, pauseMs: decision.pauseMs,
      ...(decision.command && { command: decision.command }) };
  }
  if (decision.kind === "ignored" && decision.reason === "no-message") {
    return { kind: "ignored", reason: "no-message", closest: exact.name, ...(exact.isReferenceName && { closestReferenceName: true }), prefix };
  }
  return null;
}

/** The operator picks from what the opening rule heard by sound: an unsure card, never a send or the model. */
function soundAlikeAsk(decision: Decision, prefix: string): Decision | null {
  if (decision.kind === "addressed") {
    return { kind: "suggest", candidates: [decision.target], text: decision.text, prefix, pauseMs: decision.pauseMs, ...(decision.command && { command: decision.command }) };
  }
  if (decision.kind !== "needs-model") return null;
  const command = decision.reason === "ambiguous-name" ? decision.command : undefined;
  return { kind: "suggest", candidates: decision.reason === "second-name" ? [decision.target] : decision.candidates, text: decision.text, prefix,
    pauseMs: decision.pauseMs, ...(command && { command }) };
}

/**
 * The earliest call sign in the first `VOICE_ADDRESS_WINDOW_WORDS` words, read through the opening
 * rule from where it starts. An exact name anywhere in the window comes before a sound-alike or a
 * near miss, which only asks: in Always-on only with punctuation right after it, unless it is the
 * first word the opening rule itself heard as an address (see `VoiceRouteContext.localHold`). Null
 * when the window holds no name that survives the guards.
 */
function addressInWindow(utterance: VoiceUtterance, { roster, localHold }: VoiceRouteContext): Decision | null {
  const { text } = utterance;
  const tokens = tokensIn(text, 0);
  const starts = windowStarts(text, tokens, roster);
  const opening = (candidate: WindowStart) => openingAt(utterance, tokens, roster, candidate);
  for (const candidate of starts) {
    if (!candidate.exact) continue;
    const decision = exactAt(utterance, tokens, roster, { ...candidate, exact: candidate.exact });
    if (decision) return decision;
  }
  for (const candidate of starts) {
    const { start } = candidate;
    // A filler or opener that only sounds like a name ("well" for Will) is not an address.
    const heardWord = normalized(start.raw);
    if (isPrefixFillerOrOpener(heardWord) || VOICE_PREFIX_NOISE_WORDS.has(heardWord)) continue;
    const decision = opening(candidate);
    const prefix = text.slice(0, start.index);
    let ask = soundAlikeAsk(decision, prefix);
    if (decision.kind === "ignored" && decision.reason === "near-miss" && decision.closest) {
      const candidates = roster.filter((target) => target.name === decision.closest && !!target.isReferenceName === !!decision.closestReferenceName);
      const after = messageAfterAddress(text, start.index, start.index + start.raw.length);
      const command = addressedCommand(after.body, after.wrappersClosed);
      ask = { kind: "suggest", candidates, text: after.body, prefix, pauseMs: null, ...(command && { command }) };
    }
    if (ask?.kind !== "suggest" || !ask.candidates.length || !ask.text) continue;
    const nameLength = decision.kind === "ignored" ? 1 : normalized(ask.candidates[0]!.name).split(" ").length;
    const last = nameLength === 1 ? start : tokens[candidate.word + nameLength - 1];
    if (!last || POSSESSIVE.test(last.raw)) continue;
    // Unsure cards wait for a pick and count against the card limit, so ambient speech must not open them:
    // without a boundary, "Uh can see what" (can for Quinn) reads exactly like "Uh Stevie check the build".
    const openingAddress = start === tokens[0] && decision.kind !== "ignored";
    if (!localHold && !openingAddress && !delimitedAfter(text, last)) continue;
    return ask;
  }
  return null;
}

/** A bare Cancel after one or two fillers or openers is the Cancel control: "Uh, cancel." */
function recoverCancel(utterance: VoiceUtterance): Decision | null {
  const { text } = utterance;
  const tokens = tokensIn(text, 0);
  for (const skip of [1, 2]) {
    const start = tokens[skip];
    if (!start) break;
    const known = tokens.slice(0, skip).every((token) => {
      const word = normalized(token.raw);
      return isPrefixFillerOrOpener(word) || (VOICE_PREFIX_NOISE_WORDS.has(word) && delimitedAfter(text, token));
    });
    if (known && barePhrase(text.slice(start.index)) === "cancel") return { kind: "control", command: "cancel", prefix: text.slice(0, start.index) };
  }
  return null;
}
