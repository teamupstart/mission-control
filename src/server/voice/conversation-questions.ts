import { createHash, randomUUID } from "node:crypto";
import { isRequestInputQuestion } from "@shared/async-input.ts";
import { REQUEST_INPUT_DECISION_ID, resolveInputReviewQuestion, structuredInputContext } from "@shared/request-input.ts";
import { selectedOptions } from "@shared/review-item.ts";
import type { PlanDecisionOption, ReviewItem } from "@shared/types.ts";
import type { ConversationCancellation, VoiceConversation } from "@shared/voice.ts";
import { announcementKey, speechSafeTopic } from "@shared/voice-announcements.ts";
import { optionLetter, type VoiceAnswer } from "@shared/voice-answers.ts";
import { recoveryKeysIn } from "@shared/workflow-recovery-moves.ts";
import { conversationLine } from "./conversation-answer.ts";
import type { ConversationTurn } from "./conversation-listener.ts";
import type { PlaybackObservation } from "./conversation.ts";
import { explicitAnswerText, matchAnswer, type VoiceQuestions } from "./questions.ts";

export type SpokenChoice = Pick<VoiceAnswer, "reviewId" | "text" | "selections">;
export interface QuestionOwner extends Pick<VoiceQuestions, "forSession"> {
  commit(answer: SpokenChoice): boolean;
  privateAnnouncements(): boolean;
}

interface Binding {
  sessionId: string;
  generation: string;
  identity: string;
  name: string;
  member?: number;
}

export type ExchangeOutcome = {
  generation: string;
  sessionId: string;
  reviewId: string;
  result: "submitted" | "dismissed" | "expired" | "invalidated" | "failed";
};

interface ExchangePorts {
  owner: QuestionOwner;
  target(): Binding | undefined;
  nowUs(): number;
  say(line: string, key: string, valid: () => boolean): boolean;
  changed(): void;
  terminal(event: ExchangeOutcome): void;
}

export const fingerprint = (review: ReviewItem) => createHash("sha256").update(JSON.stringify(review)).digest("hex");
const clean = (words: string) => words.trim().replace(/[.!?]+$/u, "").toLowerCase();
const sentence = (words: string) => /[.!?]$/u.test(words) ? words : words + ".";
const manual = "Please answer in your inbox.";
const confirmation = /^yes[.!]?$/iu;
const exchangeLifetimeMs = 90_000;
// request_input has no separate approval kind. Treat the action itself as
// protected regardless of the lead-in, including in context and option details.
const protectedAction = /\b(?:merg(?:e|ing)|push(?:ing)?|publish(?:ing)?|deploy(?:ing|ment)?|releas(?:e|ing)|proceed(?:ing)?)\b/iu;
const destructiveActions = [
  /\b(?:re-?initiali[sz](?:e|es|ed|ing|ation)|shred(?:s|ded|ding)?)\b/iu,
  /\b(?:delet|wip|eras|purg|remov|truncat|nuk|revok|disabl|deactivat|terminat|retir|dismantl)(?:e|es|ed|ing)\b/iu,
  /\b(?:(?:destroy|clear|discard|decommission)(?:s|ed|ing)?|shut(?:s|ting)?[ -]?down)\b/iu,
  /\b(?:drop(?:s|ped|ping)?|deletion|reset(?:s|ting)?|empt(?:y|ies|ied|ying)|overwrit(?:e|es|ing|ten)|overwrote)\b/iu,
  /\b(?:reformat(?:s|ted|ting)?|format(?:ted|ting)|formats? (?:(?:the|a|this|that) )?(?:selected )?(?:disk|drive|volume|partition|database|device|storage))\b/iu,
];
const permissionRequest = /\b(?:approv(?:e|al|ing)|authori[sz](?:e|ation|ing)|grant|permission|consent|confirm (?:a |the )?(?:plan|action)|manual[ -]only|repair rounds?|sign[ -]?off|go ahead|ok(?:ay)? (?:to|if)|allow (?:me|us) to)\b/iu;
// A request for permission need not name a known operation. Keep ordinary
// questions such as "Which color should I use?" distinct from "Should I ...?".
const asksToAct = /\b(?:(?:may|can|could|might) (?:i|we)|(?:do you want|would you like) (?:me|us) to|(?:change|modify|update) (?:the )?access (?:rules|controls|policy))\b|(?:^|[.!?:;,]\s*)(?:shall|should) (?:i|we)\b/iu;

function questionWords(text: string) {
  return text.normalize("NFKC").replace(/[*_~]/gu, "").replace(/\s+/gu, " ").trim();
}

function requiresManualDecision(text: string) {
  const words = questionWords(text);
  // Background can turn a value into the target of an operation, even if
  // the question never names it. Keep unknown consequences manual.
  const consequence = /\b(?:will|shall|must|going to|would(?! you\b)|(?:i|we|it)['’]ll) (.+)$/iu.exec(words);
  if (consequence && !/^be (?:displayed|shown|listed|read aloud)$/u.test(clean(consequence[1]!))) return true;
  return protectedAction.test(words) || destructiveActions.some(pattern => pattern.test(words)) ||
    permissionRequest.test(words) || asksToAct.test(words);
}

// request_input labels have no value/action tag. Generic questions require
// self-contained values. Only a direct request for a name can supply its type.
const valueForms = [
  /^(?:yes|no|true|false|none|other|first|second|third|last|default)$/u,
  /^(?:(?:color|colour|option|choice|version|variant|group) )?(?:[a-z]|\d+)$/u,
  /^\d+(?:\.\d+)?(?:%| (?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|px|ms|kb|mb|gb))$/u,
  /^(?:today|tomorrow|morning|afternoon|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/u,
  /^(?:light|dark|system)(?: mode| theme)?$/u,
  /^(?:(?:light|dark|deep|bright|pale) )?(?:red|orange|yellow|green|blue|purple|violet|pink|teal|cyan|magenta|black|white|gr[ae]y|brown|navy|indigo|gold|silver)$/u,
  /^(?:small|medium|large|compact|standard|wide|short|long|low|normal|high|left|right|center|top|bottom)$/u,
  /^(?:local|development|test|staging|production|preview|sandbox)$/u,
  /^(?:sqlite|postgres(?:ql)?|mysql|mariadb|redis|mongodb)$/u,
];

// Intl exposes region names by two-letter code. Build the reverse lookup
// once on demand, without treating arbitrary title-cased phrases as names.
function regionNames() {
  const names = new Set<string>();
  const regions = new Intl.DisplayNames("en", { type: "region", fallback: "none" });
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const first of letters) {
    for (const second of letters) {
      const code = first + second;
      const name = regions.of(code);
      if (name && code !== "ZZ") names.add(clean(questionWords(name)));
    }
  }
  return names;
}

let knownRegions: Set<string> | undefined;
function isValue(words: string) {
  return valueForms.some(form => form.test(words)) || (knownRegions ??= regionNames()).has(words);
}

function questionContext(review: ReviewItem, question: string) {
  if (review.decisions?.length) return structuredInputContext(review);
  return review.body.startsWith(question) ? review.body.slice(question.length).trim() : review.body.trim();
}

// Check the whole background independently of the labels. An imperative
// can specify what happens to a choice without naming any known operation.
function ordinaryDescription(text?: string) {
  if (!text?.trim()) return true;
  const description = clean(questionWords(text));
  return isValue(description) ||
    /^(?:matches|fits) (?:the |your |our )?[\p{L}\p{N}-]+(?: [\p{L}\p{N}-]+)?$/u.test(description) ||
    /^the (?:selected |chosen )?[\p{L}-]+ (?:is|will be) (?:displayed|shown|listed|read aloud)$/u.test(description);
}

// Recognize the whole request. A purpose can make even a bare choice a
// protected decision. Only remove a complete, known presentation purpose.
const presentationPurpose = / for (?:display|comparison|preview|reference|room \d+|(?:the |our )?(?:dashboard|report|chart|screen|page|header|footer|logo|app|project))$/u;
const fieldRequest = /^(?:which|what|(?:choose|pick|select|tell me) (?:a|the)) ([\p{L}-]+(?: [\p{L}-]+){0,2}?)(?: (?:should|shall|could|can) (?:i|we|you) (?:use|pick|choose|select|display|show|list|read|compare)| (?:do|would) you (?:prefer|like|want|choose|pick))?$/u;
const valueField = /^(?:backup|database|version|file|table|workspace|country|region|size|format|layout|style|mode|option|choice|one|date|day|time|duration|number|priority|order|direction|position|title|label|description|summary|message|text)$/u;
const namedField = /^(?:city|town|location|name|font|colou?r|theme)$/iu;
const softwareField = /^(?:(?:front-?end|back-?end|web|ui|css|test|testing|build|programming) )?(?:framework|library|language|tool|runtime|compiler|bundler|package manager|test runner|database|editor|formatter|linter|parser|engine)$/iu;
const simpleName = /^(?:(?:new|san|los|north|south|east|west) )?\p{L}+(?:['’-]\p{L}+)*$/iu;

// Dotted text normally fails the link guard. Give only complete, known
// package labels a spoken spelling and keep their stored labels untouched.
const jsPackage = /^(Next|Nuxt|Vue|Node|Express|Nest|Angular|Ember|Three|Chart|D3)\.js$/iu;
function spokenLabel(label: string) {
  return label.replace(jsPackage, "$1 dot J S");
}

// A short noun phrase can describe a package without instructing the
// operator to do anything. Match the entire detail, including its suffix.
function softwareDescription(text: string) {
  const description = clean(questionWords(text));
  const phrase = description.replace(/^(?:an? |the )/u, "")
    .replace(/^(?:(?:progressive|lightweight|fast|modern|reactive|open-source|full-stack|server-side|client-side|javascript|typescript|react|vue) ){1,3}/u, "")
    .replace(/ with (?:server-side rendering|static generation|file-based routing|type checking)$/u, "");
  return softwareField.test(phrase);
}

function ordinaryOption({ label, detail }: PlanDecisionOption, field: string) {
  const words = clean(questionWords(label));
  const software = softwareField.test(field);
  const named = (software || namedField.test(field)) && simpleName.test(words);
  if (!named && !(software && jsPackage.test(label)) && !isValue(words)) return false;
  return ordinaryDescription(detail) || (software && !!detail && softwareDescription(detail));
}

function requestedField(words: string) {
  const request = words.replace(presentationPurpose, "");
  const field = fieldRequest.exec(request)?.[1];
  if (field && (valueField.test(field) || namedField.test(field) || softwareField.test(field))) return field;
  if (/^what (?:should|shall) (?:i|we) (?:call|name|label) (?:the |our |this )?(?:build|project|app|file|folder|branch|report|version|workspace|session)$/u.test(request)) return "name";
  if (/^(?:what|which) (?:do|would) you (?:prefer|like|want|choose|pick)$/u.test(request)) return "choice";
}

function ordinaryQuestion(text: string, options: readonly PlanDecisionOption[]) {
  const words = clean(questionWords(text));
  const preference = /^(?:do you (?:prefer|like|want)|would you (?:prefer|like)) (.+)$/u.exec(words);
  const field = preference ? "choice" : requestedField(words);
  // Never omit an unsafe option and change the meaning of the remaining choices.
  if (!field || !options.every(o => ordinaryOption(o, field))) return false;
  // Only direct preferences about recognized values can ask for assent.
  if (preference) {
    const subject = preference[1]!;
    return isValue(subject) || /^(?:larger|smaller|bold|plain) text$/u.test(subject);
  }
  // A lone option called Yes can be a value in a non-binary choice.
  const choices = options.map(o => clean(o.label));
  return !(choices.includes("yes") && choices.includes("no"));
}

/** Snoozable identifies request_input. Other input rows can perform writes on selection.
 * Workflow recovery grants also use request_input and carry the run marker in context. */
function prompt(review: ReviewItem, target: Pick<Binding, "sessionId" | "name" | "member">): string[] | undefined {
  if (review.status !== "pending" || !isRequestInputQuestion(review) || review.sessionId !== target.sessionId ||
      review.goalAmendment || review.intentProposal || review.revision || review.standingApprovalEligible ||
      review.workflowDecisionVerified || recoveryKeysIn(review.body).length || (review.decisions?.length ?? 0) > 1) return;
  const decision = review.decisions?.[0];
  const options = decision?.options ?? [];
  if (decision && (decision.id !== REQUEST_INPUT_DECISION_ID || !options.length || options.length > 12 ||
      new Set(options.map(o => o.id)).size !== options.length ||
      new Set(options.map(o => clean(o.label))).size !== options.length)) return;
  const question = resolveInputReviewQuestion(review);
  if (!question.linkable || !question.text.trim() || /\?.+\?/u.test(question.text) ||
      !ordinaryQuestion(question.text, options) || !ordinaryDescription(questionContext(review, question.text)) ||
      [question.text, review.title, review.body, ...options.flatMap(o => [o.label, o.detail ?? ""])].some(requiresManualDecision)) return;
  const name = speechSafeTopic(target.name, 5) ?? "Your session";
  const source = target.member === undefined ? name : name + ", ensemble member " + target.member;
  const lines = [sentence(source + " asks, " + question.text.trim())];
  // Keep each group short enough for the same speech guard used by the player.
  for (let i = 0; i < options.length; i += 3) {
    const group = options.slice(i, i + 3).map(o => spokenLabel(o.label));
    if (group.some(label => !speechSafeTopic(label))) return;
    lines.push(sentence("Options, " + group.map((label, j) => optionLetter(i + j) + ", " + label).join(". ")));
  }
  return lines.every(conversationLine) ? lines : undefined;
}

/** Admission uses the very same whole-question policy as playback and confirmation. */
export function ordinaryGuestQuestion(review: ReviewItem, sessionId: string, name: string) {
  return !!prompt(review, { sessionId, name });
}

interface Pending extends Binding {
  reviewId: string;
  guest: boolean;
  version: string;
}

interface Line {
  key: string;
  words: string;
  job?: string;
  start?: number;
  finish?: number;
  overlapOnsetUs?: number;
  stopped?: boolean;
}

interface Exchange {
  pending: Pending;
  id: string;
  questions: string[];
  remaining: string[];
  line?: Line;
  proposal?: SpokenChoice;
  deadlineUs: number;
  timer?: NodeJS.Timeout;
  interruptions: number;
  through: number;
  committing?: boolean;
}

async function interpret(review: ReviewItem, words: string) {
  const explicit = explicitAnswerText(words);
  const decision = review.decisions?.[0];
  const exact = decision?.options.some(o => clean(o.label) === clean(words));
  const value = explicit ?? (!decision || exact ? words : words
    .replace(/^(?:i(?:'d|’d| would)? (?:like|prefer|choose)|(?:let['’]?s )?(?:go with|use|pick|choose))\s+/iu, "")
    .replace(/,?\s+please[.!]?$/iu, ""));
  // Translate dictation only for an offered label, never for a custom answer.
  const spelling = clean(value).replace(/ (?:dot )?j ?s$/u, ".js");
  const offered = decision?.options.find(o => jsPackage.test(o.label) && clean(o.label) === spelling);
  if (!value || !speechSafeTopic(offered ? spokenLabel(offered.label) : value, 17) || value.includes("?") ||
      /^(?:maybe|not sure|i don['’]t know|i am not sure|unsure|never mind|cancel|skip|no thanks)\b/iu.test(value)) return;
  // Never guess between labels or turn a failed option match into an implicit Other.
  return matchAnswer(review, offered?.label ?? value, !decision || explicit !== undefined, null, null, new AbortController().signal);
}

/** One transient exchange. Event keys are single-use proposal revisions, even for identical words.
 * Only physical times can advance the question and confirmation boundaries. */
export class ConversationQuestions {
  private active?: Exchange;
  private readonly pending: Pending[] = [];
  private retiredThrough = -1;

  constructor(private readonly ports: ExchangePorts) {}

  get projection(): VoiceConversation["question"] {
    const e = this.active;
    if (!e) return;
    return { id: e.id, reviewId: e.pending.reviewId, phase: e.proposal
      ? e.line?.start === undefined ? "queued" : "confirming"
      : e.line?.finish === undefined ? "asking" : "listening" };
  }

  private live(p: Pending) {
    const target = this.ports.target();
    if (!target || target.generation !== p.generation || target.sessionId !== p.sessionId ||
        target.identity !== p.identity || this.ports.owner.privateAnnouncements()) return;
    const review = this.ports.owner.forSession(p.sessionId).find(r => r.id === p.reviewId);
    if (review && fingerprint(review) === p.version && review.status === "pending") return review;
  }

  offer(review: ReviewItem, guest = false) {
    const target = this.ports.target();
    if (!target || this.ports.owner.privateAnnouncements() || !prompt(review, target)) return false;
    const pending = { ...target, guest, reviewId: review.id, version: fingerprint(review) };
    if (!this.live(pending)) return false;
    if (this.active?.pending.reviewId === review.id || this.pending.some(p => p.reviewId === review.id)) return true;
    if (this.pending.length >= 10) return false;
    this.pending.push(pending);
    this.next();
    return true;
  }

  private next() {
    while (!this.active && this.pending.length) {
      const pending = this.pending.shift()!;
      const review = this.live(pending);
      const questions = review && prompt(review, pending);
      if (!questions) continue;
      const e: Exchange = { pending, questions, remaining: questions.slice(1), id: randomUUID(), interruptions: 0,
        through: this.retiredThrough, deadlineUs: this.ports.nowUs() + exchangeLifetimeMs * 1000 };
      this.active = e;
      e.timer = setTimeout(() => this.end(e, "expired", manual), exchangeLifetimeMs).unref();
      // A guest's original announcement already owns the inbox claim.
      this.play(e, questions[0]!, pending.guest ? undefined : announcementKey.question(pending.reviewId));
    }
  }

  private play(e: Exchange, words: string, key = "conversation:" + randomUUID()) {
    const line = { key, words };
    e.line = line;
    const valid = () => this.active === e && e.line === line && !!this.live(e.pending);
    if (!this.ports.say(words, key, valid)) this.end(e, "failed", manual);
    else this.ports.changed();
  }

  playback(event: PlaybackObservation) {
    const e = this.active;
    const line = e?.line;
    if (!e || !line || e.pending.generation !== event.generation) return;
    if (line.key !== event.eventKey) {
      // A later reply from the agent cannot ask for assent on behalf of this proposal.
      if (event.outcome === "started" && line.finish !== undefined) this.end(e, "invalidated");
      return;
    }
    if (line.job && line.job !== event.jobId) return;
    if (event.outcome === "started") {
      line.job = event.jobId;
      line.start ??= event.atUs;
    } else if (event.outcome === "finished" && line.start !== undefined && event.atUs >= line.start) {
      line.finish = event.atUs;
      const next = e.remaining.shift();
      if (next) return this.play(e, next);
      e.interruptions = 0;
    } else if (event.outcome === "stopped") {
      // The stop may precede decoding by seconds. Only the matching physical interruption
      // may still confirm. An interrupted question always needs a fresh complete playback.
      line.stopped = true;
      if (!e.proposal || line.start === undefined) {
        if (++e.interruptions > 2) return this.end(e, "dismissed", manual);
        return this.repeat(e);
      }
    } else return this.end(e, "failed");
    this.ports.changed();
  }

  private repeat(e: Exchange, discussion?: ReviewItem) {
    e.proposal = undefined;
    const lines = [...e.questions];
    if (discussion) {
      const decision = discussion.decisions?.[0];
      const question = resolveInputReviewQuestion(discussion).text;
      const context = questionContext(discussion, question);
      const details = decision?.options.flatMap(o => o.detail ? [spokenLabel(o.label) + ", " + o.detail] : []) ?? [];
      const extra = [context, ...details].filter(Boolean).map(sentence);
      if (extra.length && extra.every(conversationLine)) lines.splice(1, 0, ...extra);
      else lines.unshift("We can keep this open. Say cancel to return to your inbox.");
    }
    e.remaining = lines.slice(1);
    this.play(e, lines[0]!);
  }

  // Always-on can recognize speech over the last frames after playback
  // finishes naturally. Bind that verified onset only to this readback.
  readbackOverlap(onsetUs: number, job: string) {
    const line = this.active?.line;
    if (this.active?.proposal && line?.job === job && line.start !== undefined &&
        line.finish !== undefined && onsetUs >= line.start && onsetUs < line.finish) {
      line.overlapOnsetUs = onsetUs;
    }
  }

  accept(turn: ConversationTurn): boolean {
    const at = turn.pressedAtUs;
    if (at <= this.retiredThrough) return true;
    const e = this.active;
    if (!e) return false;
    const { pending, line } = e;
    if (turn.generation !== pending.generation || turn.sessionId !== pending.sessionId ||
        turn.identity !== pending.identity || !line || e.committing || at <= e.through) return true;
    const review = this.live(pending);
    if (!review) {
      this.end(e, "invalidated");
      return true;
    }
    const words = turn.utterance.text.trim();
    const normalized = clean(words);
    if (e.proposal && line.start !== undefined && at < line.start) return true;
    if (/^(?:cancel|skip|dismiss|never mind|leave it in the inbox)$/u.test(normalized)) {
      this.end(e, "dismissed", manual);
      return true;
    }
    if (e.proposal && /^(?:no|no thanks|do not send|don['’]t send)$/u.test(normalized)) {
      this.end(e, "dismissed", manual);
      return true;
    }
    const after = line.finish !== undefined && at > line.finish;
    const interrupt = line.start !== undefined && at >= line.start && turn.interruptedJob === line.job &&
      (line.stopped || line.finish !== undefined) && line.job !== undefined;
    if (!after && !(e.proposal && (interrupt || line.overlapOnsetUs === at))) {
      // A stop with no matching capture cannot leave a later, unrelated yes armed.
      if (line.stopped && !turn.interruptedJob) this.repeat(e);
      return true;
    }
    if (turn.interruptedJob && turn.interruptedJob !== line.job) return true;
    e.through = at;
    if (e.proposal && confirmation.test(words)) {
      // Timers can be delayed by a busy event loop. A timely onset alone
      // cannot authorize a write after the exchange deadline.
      if (this.ports.nowUs() >= e.deadlineUs) {
        this.end(e, "expired", manual);
        return true;
      }
      // resolveReview synchronously publishes review_upsert. Do not mistake our own commit
      // for an external resolution, or let a second final spend this proposal.
      e.committing = true;
      let committed = false;
      try { committed = this.ports.owner.commit(e.proposal); }
      catch { /* A refused or failed write never earns a success cue. */ }
      this.end(e, committed ? "submitted" : "failed", committed ? "Answer sent." : manual);
      return true;
    }
    const correcting = !!e.proposal;
    e.proposal = undefined;
    e.line = undefined;
    if (/^(?:let['’]?s discuss|discuss|clarify|tell me more|explain)\b/u.test(normalized)) {
      this.repeat(e, review);
      return true;
    }
    if (/^(?:repeat|say that again|what are (?:my |the )?(?:options|choices))$/u.test(normalized) ||
        words.includes("?") || clean(line.words) === normalized) {
      this.repeat(e);
      return true;
    }
    const correction = /^(?:no[, ]+|actually[, ]+)(?:use\s+)?(.+)$/iu.exec(words);
    if (correcting && !correction && !/^(?:use|choose|pick|option|my answer is)\s/iu.test(words)) {
      this.repeat(e);
      return true;
    }
    void interpret(review, correction?.[1] ?? words).then(choice => {
      if (this.active !== e || e.through !== at) return;
      if (!this.live(pending)) return this.end(e, "invalidated");
      if (!choice || choice === "matcher-failed") return this.repeat(e);
      const decision = review.decisions?.[0];
      const selected = decision && selectedOptions(decision, choice.selections?.[0]);
      const spoken = selected?.length ? selected.map(o => spokenLabel(o.label)).join(", ") : choice.text;
      const readback = conversationLine("Your answer is " + sentence(spoken) + " Say yes to send.");
      if (!readback) return this.end(e, "failed", manual);
      e.proposal = { reviewId: review.id, selections: choice.selections, text: choice.text };
      this.play(e, readback);
    }).catch(() => this.end(e, "failed", manual));
    return true;
  }

  revalidate() {
    const e = this.active;
    if (e && !e.committing && !this.live(e.pending)) this.end(e, "invalidated");
  }

  cancel(request: ConversationCancellation) {
    const e = this.active;
    if (request.scope === "review") {
      const queued = this.pending.findIndex(p => p.generation === request.generation && p.reviewId === request.reviewId);
      if (queued >= 0) {
        this.pending.splice(queued, 1);
        return true;
      }
      if (e?.pending.generation !== request.generation) return false;
    } else if (e?.id !== request.exchangeId) {
      return false;
    }
    if (!e || e.committing || e.pending.reviewId !== request.reviewId) return false;
    this.end(e, "dismissed");
    return true;
  }

  retire() {
    this.pending.length = 0;
    if (this.active) this.end(this.active, "invalidated");
  }

  private end(e: Exchange, result: ExchangeOutcome["result"], line?: string) {
    if (this.active !== e) return;
    this.active = undefined;
    this.retiredThrough = this.ports.nowUs();
    clearTimeout(e.timer);
    const { sessionId, generation, reviewId } = e.pending;
    this.ports.changed();
    if (line && !e.pending.guest) this.ports.say(line, "conversation:" + randomUUID(), () => this.ports.target()?.generation === generation);
    this.ports.terminal({ sessionId, generation, reviewId, result });
    this.next();
  }
}
