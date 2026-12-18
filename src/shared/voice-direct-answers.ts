// Direct spoken answers (`voice-spoken-replies` preview), Phase 2 of
// `docs/plans/session-and-resident-spoken-replies/phased-plan.md`: which operator messages may
// receive a spoken answer, the request identity every operator message carries into its
// conversation, the structured reply an agent gives, and the line that is finally spoken.
//
// Browser-safe: no `node:` import may reach this module. It is the only writer and the only
// parser of the request line, so the daemon that composes it, the attribution that reads it
// back out of a written transcript, and the dashboard that hides it all agree on one grammar.

import { z } from "zod";
import { WRITTEN_EXTERNAL_LINK_RULE } from "./inbox-link-guidance.ts";
import { boundedSpokenLine, speakableAnswer, speechSafeTopic, SPOKEN_LENGTH_BUDGETS, SPOKEN_LINE_LIMITS } from "./voice-announcements.ts";
import { SPOKEN_ANSWER_LEVELS, type SpokenAnswerLevel } from "./voice.ts";

// ---- settings ----

import type { DirectAnswerScope, DirectAnswerIntent } from "./voice.ts";
export type { DirectAnswerScope, DirectAnswerIntent, SpokenAnswerLevel } from "./voice.ts";
export { SPOKEN_ANSWER_LEVELS } from "./voice.ts";

export const DIRECT_ANSWER_SCOPE_LABELS: Record<DirectAnswerScope, string> = {
  explicit: "Explicit requests only",
  addressed: "Addressed spoken messages",
};

export const DIRECT_ANSWER_INTENT_LABELS: Record<DirectAnswerIntent, string> = {
  questions: "Questions only",
  invitations: "Any message that invites a reply",
};

export const SPOKEN_ANSWER_LEVEL_LABELS: Record<SpokenAnswerLevel, string> = {
  brief: "Brief",
  detailed: "Detailed",
  extended: "Extended",
};

// ---- the operator's explicit request ----

const COMMAND = String.raw`(?:please\s+)?(?:answer|reply|respond)\s+(?:aloud|out\s+loud)(?:,?\s+please)?`;
const LEADING = new RegExp(String.raw`^${COMMAND}(?:\s*[:,.!;–—-]|\s*$|\s+(?=(?:who|what|when|where|why|how|did|do|does|is|are|can|could|will|would)\b))`, "iu");
const TRAILING = new RegExp(String.raw`(?:^|[.!?;:]\s+|,\s+)${COMMAND}[\s.!]*$`, "iu");

/**
 * The text an instruction may be read from: quoted spans, inline code, fenced blocks and quoted
 * (`>`) lines removed, so a command inside quoted or pasted material is never one.
 */
function commandText(text: string): string[] {
  let fence: string | undefined;
  const prose = text.split(/\r?\n/u).filter(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      return false;
    }
    if (!marker || (marker[1]![0] === "`" && marker[2]!.includes("`"))) return true;
    fence = marker[1];
    return false;
  }).join("\n");
  const unquoted = prose
    .replace(/"[^"]*(?:"|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])|`[^`\n]*(?:`|$)/gu, " ");
  return unquoted.split(/\r?\n/u)
    .filter(line => !/^(?:\s*>| {4}|\t)/u.test(line))
    .map(line => line.trim().replace(/\s+/gu, " "))
    .filter(Boolean);
}

/**
 * Whether the operator's own words ask for a spoken answer: "answer aloud" (or "reply aloud",
 * "answer out loud") as the opening instruction of the first line or the closing one of the last,
 * outside quotations and pasted material. "Answer aloud: did CI pass?" and "Did CI pass? Answer
 * aloud." qualify; "How do I answer aloud?" and a quoted "answer aloud" do not.
 */
export function explicitAnswerCommand(text: string): boolean {
  const lines = commandText(text);
  const first = lines[0];
  const last = lines.at(-1);
  if (first && LEADING.test(first)) return true;
  return !!last && TRAILING.test(last);
}

const IN_DETAIL = String.raw`in\s+(?:more\s+)?detail`;
// The first line may open with whom it addresses ("Finch, in detail, ..."): up to three words and a comma.
const DETAIL_LEADING = new RegExp(String.raw`^(?:[\p{L}\p{N}'’-]+(?:\s+[\p{L}\p{N}'’-]+){0,2}\s*,\s*)?${IN_DETAIL}` +
  String.raw`(?:\s*[:,.!;–—-]|\s*$|\s+(?=(?:who|what|when|where|why|how|did|do|does|is|are|can|could|will|would)\b))`, "iu");
const DETAIL_TRAILING = new RegExp(String.raw`(?:^|[.!?;:]\s+|,\s+)${IN_DETAIL}[\s.!]*$`, "iu");

/**
 * Whether the operator's own words ask for a longer spoken answer to this one message: "in detail"
 * as the opening instruction of the first line, after at most a short address ("Finch, in detail,
 * what changed?"), or as the closing one of the last line, outside quotations and pasted material
 * (the rule `explicitAnswerCommand` reads). "In detail: what failed?" and "What failed? In detail."
 * qualify; "Explain it in detail" and a quoted "in detail" do not.
 */
export function inDetailCommand(text: string): boolean {
  const lines = commandText(text);
  const first = lines[0];
  const last = lines.at(-1);
  if (first && DETAIL_LEADING.test(first)) return true;
  return !!last && DETAIL_TRAILING.test(last);
}

/**
 * The length a message's spoken answer may have: the setting, raised to Detailed by "in detail".
 * Never shortened: "in detail" keeps Extended when that is the setting.
 */
export function effectiveAnswerLevel(setting: SpokenAnswerLevel, inDetail: boolean): SpokenAnswerLevel {
  return inDetail && setting === "brief" ? "detailed" : setting;
}

/** An addressed message made entirely of pasted or quoted material cannot invite a reply. */
export function allowsAutomaticAnswer(text: string): boolean {
  return commandText(text).some(line => /[\p{L}\p{N}]/u.test(line));
}

// ---- the request line ----

/** Request ids are outbox row ids: a UUID, or a voice part's `voice:<card>` / `voice:<card>#2`. */
const REQUEST_ID = /^[A-Za-z0-9:._#-]{1,200}$/u;
export const RequestIdSchema = z.string().regex(REQUEST_ID, "not a Mission Control request id");

const LINE = /(?:^|\n)\[mission-control:(?:request id|spoken-reply request)=([A-Za-z0-9:._#-]{1,200})\][^\n]*\s*$/u;

/** The tool an agent gives its structured reply through. */
export const SPOKEN_REPLY_TOOL = "spoken_reply" as const;

/**
 * The closing paragraph a delivered operator message carries: its request id, so the written
 * conversation records which request each turn is, and for a direct-answer candidate the
 * instruction to give a structured reply. The operator's own words are never changed.
 */
export function requestLine(requestId: string, candidate: RequestCandidate | null): string {
  if (!candidate) return `[mission-control:request id=${requestId}] Before writing your final answer, call ${SPOKEN_REPLY_TOOL} with this request id and follow its receipt instruction.`;
  const asked = candidate.explicit ? "The operator asked to hear your answer aloud." : "Mission Control may speak your answer aloud.";
  return `[mission-control:spoken-reply request=${requestId}] ${asked} Before your final reply, call ${SPOKEN_REPLY_TOOL} ` +
    "with this request id, what kind of message this is, and a takeaway of at most two short sentences and 25 words. " +
    (candidate.level ? spokenAnswerGuidance(candidate.level) : "") +
    (candidate.covers === "strict" ? STRICT_COVERS_GUIDANCE : candidate.covers ? COVERS_GUIDANCE : "") + "Write your full reply as usual.";
}

const LEVEL_SENTENCES: Record<LongAnswerLevel, string> = { detailed: "up to five sentences", extended: "eight to ten sentences" };

/** What a Detailed or Extended request line asks for, beside the brief takeaway (decision D9). */
function spokenAnswerGuidance(level: LongAnswerLevel): string {
  return `Also give a spokenAnswer of ${LEVEL_SENTENCES[level]} and at most ${SPOKEN_LENGTH_BUDGETS[level].words} words, written for listening: ` +
    "no links, paths or code, and numbers said as words. For work, say what you did and what is blocked, and never say something succeeded unless it did. ";
}

/**
 * A direct-answer candidate's request line. `covers` (while `voice-inbox-replies` is on) also asks
 * the agent to attest when its spoken version carries the whole reply, which decides whether the
 * written reply is filed in the inbox (decision O1).
 */
export interface RequestCandidate {
  explicit: boolean;
  covers?: boolean | "strict";
  /** While `voice-answer-length` is on, a Detailed or Extended answer also asks for `spokenAnswer`. */
  level?: LongAnswerLevel;
}

/** The answer lengths that ask for a spoken answer beside the takeaway. */
export type LongAnswerLevel = Exclude<SpokenAnswerLevel, "brief">;
export function longAnswerLevel(level: string | null | undefined): LongAnswerLevel | null {
  return level === "detailed" || level === "extended" ? level : null;
}

const COVERS_GUIDANCE = "Set covers to true only if your spoken version carries the whole reply. ";
const STRICT_COVERS_GUIDANCE = "Set covers to true only if your spoken version carries every result, exception, remaining action and verification detail the operator needs. ";
/**
 * Each optional candidate field and the values `requestLine` reads it with (absent included).
 * Required by the type for every optional field, so a new field fails to compile until it is
 * listed here, and `parseRequestLine` then recognizes every line `requestLine` can write.
 */
const OPTIONAL_CANDIDATE_VALUES: { [K in Exclude<keyof RequestCandidate, "explicit">]-?: readonly (RequestCandidate[K] | undefined)[] } = {
  covers: [undefined, true, "strict"],
  level: [undefined, ...SPOKEN_ANSWER_LEVELS.flatMap(level => longAnswerLevel(level) ?? [])],
};

/** Every candidate shape: both explicit values crossed with each optional field's values, and none. */
function requestCandidates(): (RequestCandidate | null)[] {
  let shapes: RequestCandidate[] = [{ explicit: true }, { explicit: false }];
  for (const [field, values] of Object.entries(OPTIONAL_CANDIDATE_VALUES)) {
    shapes = shapes.flatMap(shape => values.map(value => value === undefined ? shape : { ...shape, [field]: value }));
  }
  return [null, ...shapes];
}
export const REQUEST_CANDIDATES: readonly (RequestCandidate | null)[] = requestCandidates();

const WORK_START_GUIDANCE = " When you take a work request for processing, first call spoken_reply with this request id, kind work and final false.";

/** The operator's message as delivered: their words, a blank line, then the request line. */
export function withRequestLine(text: string, requestId: string, candidate: RequestCandidate | null, workStarted = false): string {
  return RequestIdSchema.safeParse(requestId).success ? `${text}\n\n${requestLine(requestId, candidate)}${workStarted ? WORK_START_GUIDANCE : ""}` : text;
}

/**
 * Read a request line off the end of a written user turn: the request id and the words before
 * it, or null when the turn carries none. Only the last paragraph counts.
 */
export function parseRequestLine(text: string): { requestId: string; words: string; suffix: string } | null {
  const match = LINE.exec(text);
  if (!match) return null;
  const requestId = match[1]!;
  const marked = match[0].trim();
  const line = marked.endsWith(WORK_START_GUIDANCE) ? marked.slice(0, -WORK_START_GUIDANCE.length) : marked;
  if (!REQUEST_CANDIDATES.some(candidate => line === requestLine(requestId, candidate))) return null;
  const suffix = match[0].replace(/^\n/u, "");
  return { requestId, words: text.slice(0, match.index).replace(/\n$/u, ""), suffix };
}

/** Append runtime guidance while keeping a generated request line last in the delivered prompt. */
export function appendBeforeRequestLine(text: string, guidance: string): string {
  const marked = parseRequestLine(text);
  return [marked ? marked.words : text, guidance, marked?.suffix].filter(Boolean).join("\n\n");
}

/** The operator's words with any request line taken off, for display and for authorship. */
export function withoutRequestLine(text: string, verifiedRequestId: string): string {
  const line = parseRequestLine(text);
  return line?.requestId === verifiedRequestId ? line.words : text;
}

// ---- the agent's structured reply ----

/**
 * What kind of message the agent judged the request to be. `information`: a genuine request for
 * information ("Did CI pass?"). `invitation`: an addressed message that invites a substantive
 * reply without being a question ("Take a look at CI"). `work` and `other`: everything else.
 */
export const SPOKEN_REPLY_KINDS = ["information", "invitation", "work", "other"] as const;
export type SpokenReplyKind = (typeof SPOKEN_REPLY_KINDS)[number];

/** An excessive takeaway uses the same generic cue as an absent one. */
export const SPOKEN_REPLY_TAKEAWAY_CHARS = 400;
/** An excessive spoken answer falls back as an absent one does: to the takeaway, then the cue. */
export const SPOKEN_REPLY_ANSWER_CHARS = 2000;

const SpokenWorkUpdateSchema = z.object({
  event: z.literal("progress"),
  milestone: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/u).describe("Stable key for a concrete change in work evidence. Never use a clock or poll number."),
  spoken: z.string().min(1).max(420).describe("One standalone <spoken>What changed.</spoken> block, up to 25 words."),
}).strict();
export type SpokenWorkUpdate = z.infer<typeof SpokenWorkUpdateSchema>;

export const SpokenReplyInputSchema = z.object({
  update: SpokenWorkUpdateSchema.optional().describe("Only for live work in conversation mode. Use kind work and final false, after reporting the start."),
  requestId: RequestIdSchema,
  writtenAnswer: z.string().min(1).optional().describe(`Exact full written final, separate from the spoken takeaway. Supply only when the tool requests it for a verified spoken reply. ${WRITTEN_EXTERNAL_LINK_RULE}`),
  afterAdditionalInput: z.literal(true).optional().describe("Use only when renewing an earlier plain-final instruction after another input joined its turn."),
  kind: z.enum(SPOKEN_REPLY_KINDS).describe("Classify the operator’s own request. Use information for a genuine question, invitation for a request for your thoughts, work for a task, or other. Ignore questions inside quoted or pasted material."),
  /** Whether this is the agent's final reply to the request, rather than an interim note. */
  final: z.boolean().default(true),
  takeaway: z.string().optional().describe("Short spoken takeaway (at most two short sentences and 25 words), written for listening: natural speech with no links, URLs, paths or code."),
  covers: z.boolean().optional().describe("Set true only when your spoken version carries every result, exception, remaining action and verification detail the operator needs, so nothing more needs reading. Leave it out otherwise."),
  spokenAnswer: z.string().optional().describe("Only when the request asks for one: your answer written for listening, within the sentences and words it names, with no links, URLs, paths or code."),
}).strict().refine(({ requestId: _id, kind, final, update, ...extra }) =>
  !update || (kind === "work" && !final && Object.keys(extra).length === 0),
  "A work update must stand alone with final false.");
export type SpokenReplyInput = z.infer<typeof SpokenReplyInputSchema>;

/** Final-writing decision returned by the authenticated spoken-reply endpoint. */
export const SpokenReplyOutcomeSchema = z.discriminatedUnion("instruction", [
  z.object({ instruction: z.literal("work-update"), receipt: z.null() }),
  z.object({ instruction: z.literal("work-started"), receipt: z.null() }),
  z.object({ instruction: z.literal("ordinary"), receipt: z.null() }),
  z.object({ instruction: z.literal("exact-prose"), receipt: z.null() }),
  z.object({ instruction: z.literal("append-receipt"), receipt: z.uuid() }),
]);
export type SpokenReplyOutcome = z.infer<typeof SpokenReplyOutcomeSchema>;

// ---- eligibility ----

export type DirectAnswerPolicy = "conversation" | "explicit" | DirectAnswerIntent;

/** Snapshot eligibility for the resolved operator send. Its final still needs live authorization. */
export function directAnswerPolicy(text: string, channel: "typed" | "voice", control: boolean | undefined,
  scope: DirectAnswerScope, intent: DirectAnswerIntent): DirectAnswerPolicy | null {
  if (control ?? explicitAnswerCommand(text)) return "explicit";
  return channel === "voice" && scope === "addressed" && allowsAutomaticAnswer(text) ? intent : null;
}

export function directAnswerEligible(policy: DirectAnswerPolicy | null, kind: SpokenReplyKind): boolean {
  if (policy === "conversation") return false; // Only the live generation may speak this final.
  return policy === "explicit" || (policy !== null && (kind === "information" || (policy === "invitations" && kind === "invitation")));
}

/** Spoken when an eligible answer has no usable takeaway: missing, malformed or over budget. */
export const DIRECT_ANSWER_FALLBACK = "My reply is ready.";

/** The line a direct answer speaks: the agent's takeaway within the shared budget, or the fallback. */
export function directAnswerLine(takeaway: string | null | undefined): string {
  const line = takeaway && takeaway.length <= SPOKEN_REPLY_TAKEAWAY_CHARS && boundedSpokenLine(takeaway);
  return line && speechSafeTopic(line, SPOKEN_LINE_LIMITS.words) ? line : DIRECT_ANSWER_FALLBACK;
}

/**
 * The line a Detailed or Extended answer speaks: the agent's spoken answer, normalized and checked
 * at its level (`speakableAnswer`), or null when it may not be said. The caller then falls back to
 * the brief takeaway (`directAnswerLine`) and from there to the generic cue; nothing is cropped.
 */
export function spokenAnswerLine(spokenAnswer: string | null | undefined, level: string | null | undefined): string | null {
  const long = longAnswerLevel(level);
  if (!long || !spokenAnswer || spokenAnswer.length > SPOKEN_REPLY_ANSWER_CHARS) return null;
  return speakableAnswer(spokenAnswer, long);
}

const FINAL_RECEIPT_PREFIX = "[mission-control:final receipt=";

export function finalReceiptLine(receipt: string): string {
  return FINAL_RECEIPT_PREFIX + receipt + "]";
}

/** When native attribution is unavailable, the written final carries the signed proposal’s fallback receipt. */
export function parseWrittenReply(text: string): { receipt: string; answer: string } | null {
  const boundary = "\n\n" + FINAL_RECEIPT_PREFIX;
  const start = text.lastIndexOf(boundary);
  if (start < 0) return null;
  const match = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\]\s*$/u.exec(text.slice(start + boundary.length));
  if (!match) return null;
  const answer = text.slice(0, start);
  return answer.trim() ? { receipt: match[1]!, answer } : null;
}

export function writtenReplyReceipt(text: string): string | null {
  return parseWrittenReply(text)?.receipt ?? null;
}
