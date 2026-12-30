import { WorkflowLedgerEvidenceStateSchema, WorkflowStageLedgerSchema } from "./workflow-stage-ledger.ts";
import { z } from "zod";
import { HEADLESS_MODE_FLAG_ID } from "./feature-flag-registry.ts";
import { PLAN_DECISION_LIMITS } from "./plan-decision-limits.ts";
import { INTENT_CHANGE_ORIGINS, INTENT_NOTICE_STATUSES } from "./intent.ts";
import { RepoSetupRegistrationBlockSchema } from "./repo-setup.ts";
import { ShapingShaperSummarySchema, ShapingSkillSummarySchema, TaskSkillPromptSchema } from "./shaping.ts";
import { AGENT_TYPES, SESSION_RUNTIMES, TASK_KINDS } from "./types.ts";
import { WORKFLOW_RUN_STATUSES } from "./workflow.ts";
import type { ResidentLoopState } from "./residents.ts";
import type { PipelineStatusTone } from "./workflow-stage-status.ts";

/**
 * Wire contracts for headless mode (FR-05), spec version 18, sections 2.3, 7.2, 7.5 to 7.8,
 * 7.23 to 7.25. Every `/dispatch/*` route is declared here, so the daemon, `mctl` and the
 * Claude Code mod parse the same shapes.
 *
 * Later phases fill the route stubs and never change a shape. A contract change is additive,
 * optional, and lands in its own `contract:` commit. Browser safe: no `node:` imports.
 */

/** The preview flag that gates every surface in this file; `feature-flag-registry.ts` owns its id. */
export { HEADLESS_MODE_FLAG_ID };

/** Largest chat message `POST /dispatch/tasks/{taskId}/send` accepts (7.23). */
export const HOME_DISPATCH_SEND_MAX_CHARS = 8000;

/** Where a task came from (2.4). NULL in the database for dashboard tasks. */
export const HOME_DISPATCH_ORIGIN_SURFACES = ["home-session", "mctl"] as const;
export type HomeDispatchOriginSurface = (typeof HOME_DISPATCH_ORIGIN_SURFACES)[number];

/** Who is calling: the mod (a registered home session) or the CLI (7.2). */
export const HOME_DISPATCH_CALLER_SURFACES = ["home-session", "cli"] as const;

const Text = z.string().min(1);
const Count = z.number().int().nonnegative();

/**
 * Caller fields shared by every route that acts for an already registered home session: answers
 * (7.8, through `AnswerCaller`), drafts (7.6) and resident actions (7.24). Registration (7.2)
 * declares its own `sessionId` and `cwd` because it requires `cwd`.
 */
export const HomeDispatchCallerSchema = z.object({
  sessionId: Text,
  cwd: z.string().optional(),
});

/* ---------------------------------------------------------------- registration (7.2) */

export const HOME_SESSION_START_SOURCES = ["startup", "resume", "clear", "compact"] as const;

export const HomeSessionRegistrationSchema = z.object({
  sessionId: Text,
  harness: z.literal("claude"),
  cwd: Text,
  clientVersion: Text,
  source: z.enum(HOME_SESSION_START_SOURCES),
  entrypoint: z.string().nullable(),
  interactive: z.boolean(),
  beforeFirstPrompt: z.boolean(),
  launcherDisabled: z.boolean(),
  /**
   * The client draws the modv2 launcher (one menu) instead of v1's Start dialog, so the daemon
   * offers it only while the Headless mode flag is on. Optional so an older mod still parses.
   */
  launcherMenu: z.boolean().optional(),
});
export type HomeSessionRegistration = z.infer<typeof HomeSessionRegistrationSchema>;

/**
 * What is in flight across the whole of Mission Control, whoever started it. The home-scoped
 * fields of the inbox answer only for the caller's own tasks; this block counts every task with
 * the same state rules (`inboxStateFor`) and takes the slots from Foreman's own count, so it
 * agrees with the Electron app. Optional so an older daemon's answer still parses.
 */
export const HomeDispatchGlobalSchema = z.object({
  running: Count,
  waiting: Count,
  blocked: Count,
  queued: Count,
  ready: Count,
  slots: z.object({ used: Count, ceiling: Count }),
});
export type HomeDispatchGlobal = z.infer<typeof HomeDispatchGlobalSchema>;

/**
 * Where the session's repository stands for workflows after registration. `autoTrusted` is true
 * only on the registration that added it to the allowlist, so the mod announces it once.
 */
export const HomeSessionTrustSchema = z.object({
  repoTrusted: z.boolean(),
  autoTrusted: z.boolean(),
  liveEnabled: z.boolean(),
});
export type HomeSessionTrust = z.infer<typeof HomeSessionTrustSchema>;

export const HomeSessionRegistrationAnswerSchema = z.object({
  sessionId: Text,
  repoRoot: z.string().nullable(),
  created: z.boolean(),
  offerLauncher: z.boolean(),
  counts: z.object({ running: Count, waiting: Count }),
  /** Mission Control's global counts, which the one-line banner words (7.21). Optional so an older daemon's answer still parses. */
  global: HomeDispatchGlobalSchema.optional(),
  daemonVersion: Text,
  minModApi: Count,
  dashboardUrl: z.string(),
  /**
   * Whether the Headless mode flag is on: the modv2 plugin starts its launcher only then.
   * Optional so an older daemon's answer still parses; absent means off.
   */
  launcherMenu: z.boolean().optional(),
  /**
   * Whether the Headless mode flag is on: the modv2 plugin's keyboard shortcuts answer, and the pane
   * numbers its cards, only then. Optional so an older daemon's answer still parses; absent means off.
   */
  keyboardShortcuts: z.boolean().optional(),
  /**
   * Whether the `one-press-shortcuts` preview is on as well as Headless mode: each screen then has one
   * combination and the right pane is Sessions. Optional so an older daemon's answer still parses; absent means off.
   */
  onePressShortcuts: z.boolean().optional(),
  /** The start-up banner as plain lines (7.21), present only for a `startup` registration. Additive. */
  banner: z.array(z.string()).optional(),
  /** The repository's workflow trust (`src/server/home-dispatch/trust.ts`); absent outside a repository or from an older daemon. */
  trust: HomeSessionTrustSchema.optional(),
  /**
   * The repository's agent setup nudge (`docs/repo-setup.md`), present only while the `repo-setup`
   * flag is on, the setup view says `show`, and this registration created the session's row from
   * an interactive `startup` before its first prompt. Additive: an older mod ignores it.
   */
  repoSetup: RepoSetupRegistrationBlockSchema.optional(),
  /**
   * True instead of `repoSetup` when the setup view was still running at the registration's
   * 500 ms deadline for a registration that would carry the block. The daemon lets the view
   * finish and keeps its result briefly, so a mod that draws the row reads it once from
   * `POST /dispatch/repo-setup/pending`. Additive: an older mod ignores it and draws no row.
   */
  repoSetupPending: z.literal(true).optional(),
});
export type HomeSessionRegistrationAnswer = z.infer<typeof HomeSessionRegistrationAnswerSchema>;

/**
 * The oldest mod API this daemon serves; the registration answer's `minModApi` (7.2). 2 because an
 * open run's stages may now carry the `skipped` tone, which a mod built for 1 rejects or cannot draw.
 */
export const HOME_DISPATCH_MIN_MOD_API = 2;

/* ------------------------------------------------- dispatch intent detector (7.20) */

export type DispatchIntent = "now" | "backlog";

const NAMES_MISSION_CONTROL = /\bmission[ -]control\b|\bmc\b/gi;
/**
 * Verbs that hand work over by themselves: with Mission Control named as the destination, any of them
 * asks for a task. `schedule` is one of them: it is a backlog request only with a time word after it.
 */
const WORK_VERB = /\b(?:run|start|kick\s+off|spin\s+up|launch|fire\s+off|send|dispatch|hand|delegate|schedule|assign|submit|offload)\b/i;
/** Verbs that only ask for a task when the sentence names one: "create a task", "file a ticket", never "add a button". */
const CREATE_VERB = /\b(?:create|add|file|open|make|raise|log|set\s+up)\b/i;
/** The task noun a creation verb needs, unless it is the start of a screen ("a task view") and not a task. */
const TASK_NOUN = /\b(?:tasks?|tickets?|jobs?|to-?dos?|sub-?agents?)\b(?!\s+(?:view|list|page|tab|column|card|panel|filter|detail|row|menu|field|button|table|board|sidebar|drawer|modal))/i;
/** `ship` and `scout` also ask for a task, but only said as an order: "Ship this in Mission Control", never a question about shipping. */
const ORDER_VERB = /\b(?:ship|scout)\b/i;
/** A filing verb that points at work already on the table: "add this", "create them". */
const FILES_THAT = /\b(?:create|add|file|log|raise|put)\s+(?:this|that|these|those|it|them)\b/i;
/**
 * Where an order can begin: the start of a sentence or clause, after a word that joins orders, or after
 * asking for it. "to run this month's reports" is none of these: it describes the task's work.
 */
const ORDER_AT = String.raw`(?:^\W*|[.!?;:,\n\u2013\u2014]\s*|\s-\s+|\b(?:and|then|but|so|also|please|just|actually|now|go ahead and|(?:can|could|will|would) you|i (?:want|need|would like) (?:you )?to)\s+)(?:(?:and|then|also|please|just|actually|now|immediately|go ahead and)\s+)*`;
const RUN_VERBS = String.raw`(?:run|start|launch|kick\s+off|fire\s+off|dispatch|spin\s+up)`;
/** An order to run the work already named, not only to file it: "and start it", "run these". With a start-now order, it outranks a filing verb. */
// "start the task" names what to run; "start the task runner" names something in the brief.
const NAMED_TASK = String.raw`(?:the|these|those|both)\s+(?:new\s+)?(?:tasks?|tickets?)(?=\s*(?:$|[.!?,;:]|now\b|immediately\b|too\b|as well\b|please\b))`;
const RUNS_THAT = new RegExp(String.raw`${ORDER_AT}${RUN_VERBS}\s+(?:(?:it|this|that|these|those|them)\b|${NAMED_TASK})`, "i");
/** An order to run something: "Run the docs task in Mission Control". */
/** An order to start at once: "start the fix now". */
const ORDERS_NOW = new RegExp(String.raw`${ORDER_AT}(?:run|start|launch)\b[^.!?]*\b(?:now|immediately)\b`, "i");
/** An order, after a save, that hands the work over: every verb that would start it in a fresh request. */
const ORDERS_HANDOVER = new RegExp(String.raw`${ORDER_AT}(?:${RUN_VERBS}|send|hand|delegate|submit|offload)\b`, "i");
/** A request to see the plan before anything is filed. */
const PREVIEW_FIRST = /\b(?:(?:show|give)\s+me\s+(?:a\s+|the\s+)?preview|preview\s+(?:(?:it|this|that|them)\s+)?(?:first|before)|with\s+a\s+preview\s+first|dry[- ]run\s+(?:it|this|that|them|first))\b/i;
/** Words that hand over more work beside the request already standing. */
const SEPARATE_WORK = /\b(?:also|another|separately|as well|in addition)\b/i;
/** A sentence that is nothing but the order to run it, which may follow the sentence that filed it: "Run it now." */
const ONLY_A_RUN_ORDER = /^\W*(?:(?:and|then|please|also)\s+)*(?:run|start|launch)\s+(?:it|this|that|these|those|them)(?:\s+(?:now|immediately|please))*\W*$/i;
/** A sentence that asks or wonders rather than orders: a question mark, an opening question word or auxiliary, or a "when I ship". */
const ASKS = /\?\s*$|^\W*(?:what|when|where|why|how|which|who|does|do|did|is|are|was|were|can|could|will|would|should|if|whether|explain|tell me|describe)\b|\b(?:when|if|whether|what happens)\b/i;
const WORD = /[\p{L}\p{N}_'-]+/gu;

/** The operator names the backlog: a destination ("to the Mission Control backlog"), a backlog task, `shelve`, or `queue` or `park` with an object. */
const BACKLOG_NAMED = new RegExp(
  // A preposition after a state word is a report, not a destination: "nothing is in the backlog".
  String.raw`(?<!\b(?:is|are|was|were|nothing|not|already)\s)\b(?:to|in|into|on|onto)\s+(?:(?:the|my|our)\s+)?(?:(?:mission[ -]control|mc)(?:['\u2019]s)?\s+)?backlog\b(?!\s+(?:view|page|tab|column|ui|screen|code|logic|bugs?|issues?|filters?|list|panel))` +
    String.raw`|\bbacklog\s+(?:tasks?|items?|tickets?|it|this|that)\b|\bsave\b[^.!?]*\bfor\s+later\b|\bshelv(?:e|es|ed|ing)\b|\b(?:queue|park)\s+(?:it|this|that|these|them|up|a|an|the|my)\b` +
    String.raw`|(?<!\b(?:not|don'?t|never)\s+)\bsave\s+(?:it|this|that|these|them)\b`,
  "i",
);
/** "Add this but don't start it": the operator ruled the start out. */
const NOT_STARTED = /\b(?:don'?t|do not)\s+(?:start|run|launch)\s+(?:it|this|that|these|them|anything)\b/i;
/** A backlog phrase the operator rules out: "instead of saving it to the backlog", "not the backlog", "don't shelve it". */
const NEGATED_BACKLOG = /\b(?:instead of|rather than)\b[^.!?,;]*\bbacklog\b|\bnot\s+(?:(?:to|in|into|on|onto)\s+)?(?:the|my|our)\s+(?:(?:mission[ -]control|mc)(?:['\u2019]s)?\s+)?backlog\b|\b(?:don'?t|do not)\s+(?:shelve|save|queue|park)\b(?![^.!?]*\b(?:yet|for now)\b)/i;
/** A reply that asks to start now, or to leave the backlog. "No need to start it now" declines the start, so a negation before the verb does not count. */
const START_NOW = new RegExp(String.raw`${NEGATED_BACKLOG.source}|(?<!\b(?:no need to|need not|not|don'?t|do not|never|without)\s+)\b(?:start|run|launch)\b[^.!?]*\b(?:now|immediately)\b`, "i");

/** Whether the text asks for the backlog and does not rule it out. */
const asksBacklog = (text: string): boolean => BACKLOG_NAMED.test(text) && !NEGATED_BACKLOG.test(text);

/** The start mode a typed reply asks for: starting now, the backlog (the same words the matcher reads, and a timed `schedule`), or neither. */
export function startModeIn(text: string): DispatchIntent | null {
  if (START_NOW.test(text)) return "now";
  return asksBacklog(text) || scheduledForLater(text) || /\blater\W*$/i.test(text.trimEnd()) ? "backlog" : null;
}

/** A clock time: "3 pm", "3:30", "noon". It sits apart from the word list because "p.m." ends in a dot. */
const CLOCK_TIME = /\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)(?!\w)|\b\d{1,2}:\d{2}\b|\b(?:noon|midnight)\b/i;
/** A sentence that asks how, whether or where instead of handing work over: "How do I create a task in Mission Control?". "Could you create a task ..." is a request and stays eligible. */
const INSTRUCTION_QUESTION = /^\W*(?:(?:how|what|where|why|which|who|when|does|did|is|are|was|were|explain|describe|if|whether)\b|do\s+(?:i|we|you|they|one|people|users)\b|tell me (?:how|what|where|why|whether)\b|(?:can|could|would|will|should|may|might)\s+(?:i|we|one|someone|anyone|it)\b)/i;
/** A time word: it makes "schedule" a request for later, and "later" itself is one. */
const TIME_WORD = /\b(?:later|tomorrow|tonight|next\s+(?:week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|this\s+(?:evening|afternoon|weekend)|(?:mon|tues|wednes|thurs|fri|satur|sun)day|mon|tue|wed|thu|fri|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{1,2}\.\d{1,2}\.\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}|\d{1,2}(?:st|nd|rd|th)|in\s+\d+\s+(?:minutes?|hours?|days?|weeks?))\b/i;
/** Whether `schedule` is followed, in its own clause, by a time or a clock time: "schedule it for tomorrow". */
function scheduledForLater(text: string): boolean {
  const scheduled = /\bschedule\b/i.exec(text);
  if (scheduled === null) return false;
  const rest = text.slice(scheduled.index);
  const stop = rest.search(new RegExp(CLAUSE_BREAK.source, "i"));
  const own = stop < 0 ? rest : rest.slice(0, stop);
  return TIME_WORD.test(own) || CLOCK_TIME.test(own);
}
/** Where one clause of a sentence ends and the next begins. */
const CLAUSE_BREAK = /[,;\u2013\u2014]|:(?=\s|$)|\s+-\s+|\s+(?:then|and then|after that|afterwards|but|so)\s+/gi;
/** Words that make "Mission Control" the name of an app being worked on ("the Mission Control Electron app") and not a place to send work. */
const APP_PART = /^\s+(?:app|application|dashboard|ui|daemon|server|code|codebase|repo|repository|view|page|tab|mod|plugin|poller|settings|window|electron|extension|cli|api|docs|documentation|project|source|frontend|backend)\b/i;

/** Drops text that quotes or mentions things instead of asking: fenced code, inline code and `>` quoted lines. */
export function withoutQuotedText(prompt: string): string {
  // Fences are block-level: an opener starts a line (up to three spaces in), and only a line of the
  // same marker, at least as long, followed by nothing but whitespace closes it. An unclosed fence
  // runs to the end. A backtick opener cannot carry a backtick in its info string, so ```a``` is inline.
  const kept: string[] = [];
  let fence: { marker: string; length: number } | null = null;
  for (const line of prompt.split("\n")) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fence.marker && close[1]!.length >= fence.length) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
      fence = { marker: open[1]![0]!, length: open[1]!.length };
      continue;
    }
    if (!/^\s*>/.test(line)) kept.push(line);
  }
  // Pasted blocks are not the operator's words.
  const own = kept.join("\n").replace(/<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content\b[^>]*>|$)/g, " ");
  // Inline code opens and closes with backtick runs of equal length; an unmatched run stays as text.
  return own.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ");
}

/** Whether the person's own words mention Mission Control at all, quoted, fenced and pasted text aside. */
export const mentionsMissionControl = (prompt: string): boolean => new RegExp(NAMES_MISSION_CONTROL.source, "i").test(withoutQuotedText(prompt));

/** Whether a name is handed work: it follows in/into/to/via/through (and an article), an ask-style verb, or it opens the sentence as an address. */
function addressed(sentence: string, start: number, end: number): boolean {
  const before = sentence.slice(0, start);
  if (/\b(?:in|into|to|via|through|ask|tell|have|let)\s+(?:(?:the|my|our|your|a)\s+)?$/i.test(before)) return true;
  // "Put this on the Mission Control backlog": a filing verb, then on, then the backlog as the destination.
  if (/\b(?:put|add|file|save|park|queue|move|place|list)\b.*\bon\s+(?:(?:the|my|our|your)\s+)?$/i.test(before) && /^(?:['’]s)?\s*backlog\b/i.test(sentence.slice(end))) return true;
  // "Schedule this as a Mission Control task": the task-filing phrase.
  if (/\bas\s+(?:(?:a|an|the|my|our|your)\s+)?$/i.test(before) && /^\s+(?:task|ticket|job|item|todo)\b/i.test(sentence.slice(end))) return true;
  // "Use Mission Control to run this": an explicit hand-off.
  if (/\buse\s+(?:(?:the|my|our|your)\s+)?$/i.test(before) && /^\s*to\b/i.test(sentence.slice(end))) return true;
  return before.trim() === "" && /^\s*,/.test(sentence.slice(end));
}

/** The clause of a sentence that holds a name, or the whole sentence when the name opens it ("In Mission Control, create a task ..."). */
function clauseOf(sentence: string, start: number, end: number): string {
  if ((sentence.slice(0, start).match(WORD)?.length ?? 0) <= 2) return sentence;
  let from = 0;
  let to = sentence.length;
  for (const m of sentence.matchAll(CLAUSE_BREAK)) {
    if (m.index + m[0].length <= start) from = m.index + m[0].length;
    else if (m.index >= end) {
      to = m.index;
      break;
    }
  }
  return sentence.slice(from, to);
}

/** Where one action in a sentence can give way to the next: "and file ...", ", then run ...". */
const NEXT_ACTION = /\s*(?:,\s*)?\b(?:and\s+then|and|then)\s+(?=(?:(?:also|please)\s+)*(?:create|add|file|open|make|raise|log|put|set\s+up|run|start|launch|dispatch|send|queue)\b)/gi;

/**
 * The action that names Mission Control at `at`: its own words and any that follow without naming it
 * again ("add this to Mission Control and run it" is one; "... and file a task in Mission Control" is two).
 */
function actionAt(sentence: string, at: number): { text: string; from: number } {
  const names = new RegExp(NAMES_MISSION_CONTROL.source, "i");
  const starts = [0, ...[...sentence.matchAll(NEXT_ACTION)].map((match) => match.index + match[0].length)];
  // An action begins at the first words, at one that names Mission Control, and after words that did not.
  const opens = starts.filter((from, i) => i === 0 || names.test(sentence.slice(from, starts[i + 1])) || !names.test(sentence.slice(0, from)));
  const from = opens.findLast((open) => open <= at) ?? 0;
  return { text: sentence.slice(from, opens.find((open) => open > at)), from };
}

/**
 * Whether the action's first request is to file work ("add this", "create a task") with no words that
 * say to run it. That could mean start or save, so the task is saved.
 */
function onlyFiles(sentence: string, start: number, end: number): boolean {
  // "Run the tests locally and add a task to Mission Control": only the action that names it says what it is to do.
  const action = actionAt(sentence, start);
  const clause = clauseOf(action.text, start - action.from, end - action.from);
  const at = (pattern: RegExp) => pattern.exec(clause)?.index ?? Infinity;
  const filing = Math.min(at(FILES_THAT), TASK_NOUN.test(clause) ? at(CREATE_VERB) : Infinity);
  // What follows a colon is the task's brief: its words are the worker's instructions, not the operator's order.
  const order = action.text.split(/:(?=\s|$)/).find((part) => new RegExp(NAMES_MISSION_CONTROL.source, "i").test(part)) ?? action.text;
  return filing < Math.min(at(WORK_VERB), at(ORDER_VERB)) && !RUNS_THAT.test(order) && !ORDERS_NOW.test(order) && !NEGATED_BACKLOG.test(sentence);
}

/** A condition on the start: right after the destination or the thing to run, or opening the sentence. A bare "until" says when to stop. */
const WHEN = String.raw`(?:(?:but|and)\s+)?(?:only\s+)?(?:after(?!\s+all\b)|once(?!\s+(?:more|again)\b)|when|not\s+until)\b`;
const DEFERRED_AFTER_NAME = new RegExp(String.raw`^\s*,?\s*${WHEN}`, "i");
const DEFERRED_ORDER = new RegExp(String.raw`\b(?:run|start|launch|dispatch)\s+(?:it|this|that|these|those|them)\s+${WHEN}`, "i");
const DEFERRED_OPENING = /^\W*(?:after|once|when)\b[^,:]*,/i;

/** Whether a sentence asks to run or to save for later: the first name that is a destination decides, whatever its distance from the verb. */
function sentenceIntent(sentence: string, ordersARun: boolean): StartTiming | null {
  const found = new Set<DispatchIntent>();
  let read: number | null = null;
  for (const name of sentence.matchAll(NAMES_MISSION_CONTROL)) {
    const start = name.index;
    // After a colon comes the task's brief, which hands nothing more over.
    if (read !== null && /:(?=\s|$)/.test(sentence.slice(read, start))) break;
    const end = start + name[0].length;
    const after = sentence.slice(end);
    if (!addressed(sentence, start, end) || APP_PART.test(after) || /^['\u2019]s\s+(?!backlog)/i.test(after)) continue;
    const clause = clauseOf(sentence, start, end);
    if (INSTRUCTION_QUESTION.test(clause)) continue;
    // A colon after the name opens the task's brief: "don't run it against production" there is for the worker.
    const brief = after.search(/:(?=\s|$)/);
    const instruction = brief < 0 ? sentence : sentence.slice(0, end + brief);
    // "but don't start it" sits in its own clause, so the whole instruction is read for it.
    if (asksBacklog(clause) || NOT_STARTED.test(instruction)) {
      found.add("backlog");
      read = end;
      continue;
    }
    // "after CI passes" puts the start off, so the task is saved.
    const deferred = DEFERRED_AFTER_NAME.test(after) || DEFERRED_OPENING.test(instruction) || DEFERRED_ORDER.test(clause);
    const asks = WORK_VERB.test(clause) || FILES_THAT.test(clause) || (CREATE_VERB.test(clause) && TASK_NOUN.test(clause)) || (!ASKS.test(sentence) && ORDER_VERB.test(clause));
    if (!asks) continue;
    read = end;
    if (!ordersARun && onlyFiles(sentence, start, end)) {
      found.add("backlog");
      continue;
    }
    // `schedule` alone starts the task now; a time word after it puts it off. So does "later" that ends the dispatch
    // instruction. Both are read in the clause that names Mission Control, so the task's own description
    // ("fix the error shown when the client reconnects later") cannot change when it starts.
    found.add(deferred || scheduledForLater(clause) || /\blater\W*$/i.test(clause.trimEnd()) ? "backlog" : "now");
  }
  if (found.size > 1) return "each";
  return [...found][0] ?? null;
}

/**
 * Whether a prompt asks to run a task in Mission Control now or to save it for later (7.20).
 *
 * Pure and case-insensitive. Fenced code, inline code and `>` quoted lines are ignored. The rest is
 * split into sentences after `.`, `!` or `?` followed by whitespace, and on newlines (so periods in
 * file names and versions stay inside a sentence). The destination is the requirement: a sentence
 * matches only when it names Mission Control (`mission control`, `mission-control`, or `MC` as a whole
 * word) as the place the work goes (after in, into, to, via, through, ask, tell, have or let, or as an
 * opening address such as "Mission Control, run this"), and the sentence's clause asks for work with any
 * task verb: run, start, kick off, spin up, launch, send, dispatch, hand, delegate, schedule, or
 * create, add, file, open or make with a task noun. How far the verb is from the name does not matter,
 * so a long request still matches. A bare "create a task" or "spin up a subagent" never matches.
 * A named backlog (backlog, shelve, queue or park an object), "later" ending the dispatch clause, or `schedule` followed by a
 * time word or clock time in its clause gives `backlog`; otherwise a match is `now`. Work that merely concerns
 * Mission Control, such as building it, does not match. It lives here, in browser-safe shared code,
 * because the mod runs it on the prompt as typed and sends nothing to the daemon. P3 owns it; the
 * home-session rules in `src/server/home-dispatch/sessions.ts` re-export it.
 */
export function dispatchIntentFor(prompt: string): DispatchIntent | null {
  const timing = startTimingFor(prompt);
  return timing === "each" ? "backlog" : timing;
}

/** When a request's tasks start. `each` asks for some to run and others to be saved, so each task keeps its own. */
export type StartTiming = DispatchIntent | "each";

/** `dispatchIntentFor`, telling a prompt that both runs and saves apart from one that only saves. */
export function startTimingFor(prompt: string): StartTiming | null {
  const sentences = withoutQuotedText(prompt).split(/(?<=[.!?])(?=\s)|\n+/);
  // A sentence that is only a run order belongs to the request before it, not to one filed after it.
  const ordered = (from: number): boolean => {
    for (const later of sentences.slice(from + 1)) {
      if (ONLY_A_RUN_ORDER.test(later)) return true;
      if (mentionsMissionControl(later)) return false;
    }
    return false;
  };
  const found = sentences.map((sentence, at) => sentenceIntent(sentence, ordered(at)));
  if (found.includes("each") || (found.includes("backlog") && found.includes("now"))) return "each";
  if (found.includes("backlog")) return "backlog";
  return found.includes("now") ? "now" : null;
}

/** A reply's run order with a condition on it ("run it after CI passes"). A bare "yes, after CI passes" only holds a preview (`releasesStart`). */
const DEFERRED_REPLY = new RegExp(
  String.raw`\b(?:run|start|launch|dispatch|kick|fire|spin)\s+(?:it|this|that|these|those|them|the\s+tasks?)(?:\s+(?:off|up|in\s+(?:mission[\s-]control|mc)))?\s+${WHEN}|(?:^|[.!?\n])\s*(?:after|once|when)\b[^,.!?\n]*,\s*(?:(?:please|then)\s+)?(?:run|start|launch|dispatch)\b`,
  "i",
);

/**
 * The timing of a standing request after the operator's next typed reply. It stays as it was unless the
 * reply changes it in so many words or hands over separate work. Naming Mission Control again is not a
 * change: "use backend when you run it in Mission Control" answers a question about a save.
 */
export function followUpTiming(previous: StartTiming, reply: string): StartTiming {
  const own = withoutQuotedText(reply);
  const matched = startTimingFor(reply);
  if (matched === "each") return "each";
  if (matched !== null && matched !== previous && SEPARATE_WORK.test(own)) return "each";
  if (matched === "backlog" || DEFERRED_REPLY.test(own)) return "backlog";
  if (matched === "now") return previous === "now" || ORDERS_HANDOVER.test(own) || ORDERS_NOW.test(own) ? "now" : previous;
  return startModeIn(own) ?? (RUNS_THAT.test(own) ? "now" : previous);
}

/** Whether the person asked to see a preview before anything starts. */
export function asksPreview(message: string): boolean {
  return PREVIEW_FIRST.test(withoutQuotedText(message));
}

/** A reply that changes what was previewed, so what was shown is no longer what would start. */
const REVISION = /\b(?:instead|change|switch|swap|use|make (?:it|them|that)|without|except|rather|different|add(?! (?:it|this|them|these)\b)|remove|drop|updated|revised)\b/i;

export function revisesPlan(reply: string): boolean {
  return REVISION.test(withoutQuotedText(reply));
}

/** Where a reply can give a go-ahead: its start, or after punctuation or a joining word. */
const GO_AHEAD = /(?:^\W*|[.!,;:]\s*|\b(?:and|so|then|now|please)\s+)(?:yes|yep|yeah|yup|sure|ok|okay|approved?|go|go ahead|go for it|do it|proceed|ship it|send it|start|run|launch|file|looks good|looks great|sounds good|lgtm|that works|perfect|confirmed?)\b/i;

/** A reply that asks for a task of its own: its "run" is not a go-ahead for what was previewed. */
const NEW_TASK = /\b(?:separate(?:ly)?|another|a\s+(?:new\s+|second\s+)?(?:[\w-]+\s+)?task)\b/i;

/** Any "no" in the reply. A preview waits for a plain yes, so this outranks whatever agrees beside it. */
const WITHHOLDS = /\b(?:not?|never|stop|cancel|abort|cannot)\b|n['\u2019]t\b/i;

/** Whether a reply clearly lets a held start go: a go-ahead that is no question, asks for nothing new and puts nothing off. */
export function releasesStart(reply: string): boolean {
  const own = withoutQuotedText(reply);
  return !own.includes("?") && !defersStart(reply) && !REVISION.test(own) && !NEW_TASK.test(own) && !WITHHOLDS.test(own) && GO_AHEAD.test(own);
}

/** Whether a reply puts the start off: "yes, after CI passes", "not yet". */
export function defersStart(reply: string): boolean {
  return /\b(?:after|once|when|until|unless|before|if|later|tomorrow|tonight|wait|hold (?:off|on)|not yet)\b/i.test(withoutQuotedText(reply));
}

/** A reply that calls a request off. A substantive answer that also declines an option ("No, use backend", "don't run a review") is not one. */
const OFF_WORDS = String.raw`cancel|never\s*mind|nevermind|forget (?:it|that)|abort|scrap (?:it|that)|call it off`;
const NEGATED_RUN = String.raw`(?:don'?t|do not|never)\s+(?:run|start|file|dispatch|launch|send|do)\s+(?:it|that|this|these|them|anything|the task|a task)\b`;
/** What opens a prompt that cancels: it holds for a first prompt as well as for a reply. */
const OPENS_OFF = String.raw`^\W*(?:actually|ok|okay|no|wait)?\W*(?:${OFF_WORDS}|${NEGATED_RUN})`;
/** A reply to a standing request may also cancel further in ("use backend, but don't run it"). */
const CALLS_OFF = new RegExp(String.raw`${OPENS_OFF}|\b${NEGATED_RUN}`, "i");
/** What opens a first prompt that withdraws the dispatch itself; a task that merely starts with "cancel" or "abort" is a request. */
const FIRST_OFF = new RegExp(String.raw`^\W*(?:actually|ok|okay|no|wait)?\W*(?:cancel (?:it|that|this|the (?:task|request|dispatch))\b|never\s*mind|nevermind|forget (?:it|that)|abort (?:it|that|this)\b|scrap (?:it|that)|call it off|${NEGATED_RUN})`, "i");
const BARE_NO = /^\W*(no|nope|nah|stop|cancel|no thanks)\W*$/i;

/** A declined start, and the filing order that can come with it: "don't start it, just add it" saves. */
const DECLINED_START = /\b(?:don'?t|do not|never)\s+(?:run|start|dispatch|launch)\s+(?:it|that|this|these|them|anything|the task|a task)\b/gi;
const FILES_INSTEAD = /\b(?:add|file|save|put|create|queue|shelve|park|log)\b/i;

/** Whether a typed message withdraws the request: by any wording while one stands, else only when it opens with the cancellation. */
export function callsOff(message: string, standing: boolean): boolean {
  const said = withoutQuotedText(message);
  const rest = said.replace(DECLINED_START, " ");
  const own = rest !== said && FILES_INSTEAD.test(rest) && startTimingFor(message) === "backlog" ? rest : said;
  return standing ? CALLS_OFF.test(own) || BARE_NO.test(own) : FIRST_OFF.test(own);
}

/**
 * The request the typed messages, oldest first, leave standing: one that named Mission Control as where
 * the work goes and was not withdrawn since, with its timing as later replies left it. `null` when
 * there is none. The daemon reads this, so a session with no mod is held to the same request.
 */
export function standingRequest(messages: readonly string[]): StartTiming | null {
  let timing: StartTiming | null = null;
  for (const message of messages) {
    if (callsOff(message, timing !== null)) timing = null;
    else timing = timing === null ? startTimingFor(message) : followUpTiming(timing, message);
  }
  return timing;
}

/* -------------------------------------------------------------------- inbox (7.7) */

export const INBOX_STATES = ["waiting", "blocked", "ready", "running", "queued", "shelved", "failed"] as const;
export const InboxStateSchema = z.enum(INBOX_STATES);
export type InboxState = z.infer<typeof InboxStateSchema>;

export const REVIEWER_FAILURE_CLASSES = [
  "not-installed", "signed-out", "model-unavailable", "timeout", "provider", "other",
] as const;
export const ReviewerFailureClassSchema = z.enum(REVIEWER_FAILURE_CLASSES);
export type ReviewerFailureClass = z.infer<typeof ReviewerFailureClassSchema>;

export const HomeDispatchReviewerSchema = z.object({
  name: Text,
  runner: Text,
  model: z.string().nullable(),
  state: z.enum(["queued", "running", "retrying", "passed", "failed"]),
  attempt: Count,
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  failure: z.object({ class: ReviewerFailureClassSchema, fix: z.string().nullable() }).nullable(),
});
export type HomeDispatchReviewer = z.infer<typeof HomeDispatchReviewerSchema>;

export const HOME_DISPATCH_PENDING_KINDS = [
  "question", "plan", "plan-decisions", "diff", "plan-review", "resident-request",
] as const;

/** Subagent counts on an inbox item (7.17). The transcript response carries per-subagent lines. */
export const HomeDispatchSubagentCountsSchema = z.object({ running: Count, finished: Count });
export type HomeDispatchSubagentCounts = z.infer<typeof HomeDispatchSubagentCountsSchema>;

/**
 * A workflow stage's tone, the colour vocabulary the dashboard's stage meter draws: `stopped` is a
 * stage that was cancelled where it stood, `skipped` one carried from an earlier round or resolved
 * without running, and neither is a failure. Mirrors `PipelineStatusTone`, imported as a
 * type only so the mod's bundle does not carry the stage fold: `satisfies` fails if a value here is
 * not a tone, and `HomeDispatchStageTonesComplete` fails if a tone is missing here.
 */
export const HOME_DISPATCH_STAGE_TONES = ["passed", "running", "waiting", "stopped", "failed", "skipped"] as const satisfies readonly PipelineStatusTone[];
export type HomeDispatchStageTonesComplete = AssertNever<Exclude<PipelineStatusTone, (typeof HOME_DISPATCH_STAGE_TONES)[number]>>;

/** The outcome of a check displayed on a compact Inbox card. */
const HomeDispatchWorkflowCheckSchema = z.object({
  name: z.string(),
  state: z.enum(["passed", "running", "failed", "pending"]),
  changesRequested: z.literal(true).optional(),
  codeRabbitError: z.object({ cause: z.string().nullable() }).optional(),
});
export type HomeDispatchWorkflowCheck = z.infer<typeof HomeDispatchWorkflowCheckSchema>;

/** One reviewer, check or session action of a stage. */
export const HomeDispatchStageMemberSchema = z.object({
  name: z.string(),
  kind: z.enum(["reviewer", "check", "action"]),
  tone: z.enum(HOME_DISPATCH_STAGE_TONES),
});
export type HomeDispatchStageMember = z.infer<typeof HomeDispatchStageMemberSchema>;

/**
 * One stage of a workflow run's current round, as the dashboard's stage meter shows it. `members`
 * is optional so a payload from an older daemon still parses.
 */
export const HomeDispatchStageSchema = z.object({
  name: z.string(),
  tone: z.enum(HOME_DISPATCH_STAGE_TONES),
  members: z.array(HomeDispatchStageMemberSchema).optional(),
});
export type HomeDispatchStage = z.infer<typeof HomeDispatchStageSchema>;

/**
 * A `request_plan_decisions` review whose decisions are all single-choice, as the pane walks it:
 * the review's whole body (its proposed text and evidence, never a summary), and each decision with
 * the options' own ids and labels. `revisionHash` names exactly this version of it, and an answer
 * for any other version is refused.
 */
export const HomeDispatchDecisionFormSchema = z.object({
  revisionHash: z.string(),
  body: z.string(),
  decisions: z.array(z.object({
    id: Text,
    question: z.string(),
    options: z.array(z.object({ id: Text, label: z.string(), detail: z.string().optional() })),
    /** The decision takes the person's own words, alone or beside an option. */
    allowsText: z.boolean(),
  })),
});
export type HomeDispatchDecisionForm = z.infer<typeof HomeDispatchDecisionFormSchema>;

export const SCOPED_STAGE_FIX_CONTRACT = "scoped-stage-v1";
export const SCOPED_STAGE_FIX_UPDATE = "Update the session client to choose this scoped workflow fix.";
export const scopedStageFixNode = (id: string): string | undefined => /^(?:skip-stage|retry-stage):([\s\S]+)$/.exec(id)?.[1];
export const isScopedStageFix = (id: string): boolean => scopedStageFixNode(id) !== undefined;

/**
 * One recovery fix in the order and words of the shared move builder. The daemon identifies
 * runnable fixes by the offered `id` and `requestId`. Read-only offers carry a plain reason.
 */
export const HomeDispatchFixSchema = z.object({
  id: Text,
  /** Absent when this client cannot run the fix. */
  requestId: Text.optional(),
  role: z.enum(["primary", "alternative"]),
  input: z.enum(["grant-count", "evidence-packet"]).nullable().optional(),
  link: Text.optional(),
  label: Text,
  explanation: z.string(),
  confirmation: z.object({
    title: z.string(),
    body: z.string(),
    confirmLabel: z.string(),
    confirmHint: z.string(),
    danger: z.boolean().optional(),
    /** The exact phrase the person must type before the fix runs. */
    requirePhrase: z.string().optional(),
  }).nullable(),
  runnable: z.boolean(),
  /** Echo this version when choosing a scoped fix that the client can disclose in full. */
  contract: z.string().optional(),
  reason: z.string().optional(),
  /** A grant fix only: the rounds it adds by default, and the range a client may ask for. */
  grant: z.object({ suggested: Count, min: Count, max: Count }).optional(),
});
export type HomeDispatchFix = z.infer<typeof HomeDispatchFixSchema>;

/**
 * Why a fix request was refused. `stale` is its own code on purpose: the run moved on since the
 * offer was read (another stop, or it was fixed elsewhere), so a client re-reads the inbox
 * instead of reporting a failure.
 */
export const HOME_DISPATCH_FIX_REFUSALS = [
  "stale", "not_offered", "dashboard_only", "outside_repository", "bad_count", "phrase_required", "client_update_required", "refused",
] as const;
export type HomeDispatchFixRefusal = (typeof HOME_DISPATCH_FIX_REFUSALS)[number];

/** `POST /dispatch/workflow-fixes`: run one fix the inbox offered. The count is a grant's only option. */
export const HomeDispatchFixRequestSchema = z.object({
  ...HomeDispatchCallerSchema.shape,
  taskId: Text,
  runId: Text,
  fixId: Text,
  requestId: Text,
  contract: z.string().optional(),
  /** Read as a count only for a grant. Validated by the route so a bad one gets a plain reason. */
  rounds: z.unknown().optional(),
  confirmPhrase: z.string().optional(),
});
export type HomeDispatchFixRequest = z.infer<typeof HomeDispatchFixRequestSchema>;

export const HomeDispatchFixResultSchema = z.object({
  ok: z.literal(true),
  fixId: Text,
  runId: Text,
  /** True when this request had already run: nothing was applied a second time. */
  idempotent: z.boolean(),
  receipt: Text.optional(),
  /** The rounds a grant added, as recorded by the first request. */
  rounds: Count.optional(),
  status: z.enum(WORKFLOW_RUN_STATUSES),
  phase: z.string().nullable(),
});
export type HomeDispatchFixResult = z.infer<typeof HomeDispatchFixResultSchema>;

export const HomeDispatchInboxItemSchema = z.object({
  taskId: Text,
  title: z.string(),
  /**
   * The name the operator says to address this worker (`Task.callSign`), present only while the
   * `voice` flag is on and the task kind takes one. The pane names a worker with `agentNamePair`:
   * the title, then this call sign quoted. Never the task id.
   */
  callSign: z.string().optional(),
  kind: z.enum(TASK_KINDS),
  state: InboxStateSchema,
  /** What started the task. `dashboard` covers the dashboard and the Electron app (no home origin recorded). */
  origin: z.enum(["home-session", "mctl", "resident", "dashboard"]),
  /**
   * The repository the item belongs to (spec 7.7). `repoRoot` is the task's primary repository, or the
   * repository its question was asked in; null for work with no repository. `repoName` is its short
   * name (the last path segment). `inThisRepo` is computed by the daemon relative to the calling
   * session's repository, so the rule for "this repo" lives in one place and the pane never recomputes
   * it. Optional so an older daemon's answer still parses.
   */
  repoRoot: z.string().nullable().optional(),
  repoName: z.string().nullable().optional(),
  inThisRepo: z.boolean().optional(),
  changedAt: z.number(),
  /**
   * When the task was dispatched (its creation time when it never was), present for every item that
   * has left the backlog. The plugin numbers sessions in this order, so a number holds while the
   * session works. Optional and additive.
   */
  startedAt: z.number().optional(),
  queuePosition: Count.optional(),
  elapsedMs: z.number().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  subagents: HomeDispatchSubagentCountsSchema.optional(),
  canMessage: z.boolean(),
  agent: z.enum(AGENT_TYPES),
  runtime: z.enum(SESSION_RUNTIMES).nullable(),
  /**
   * The model the task's live session runs, by its friendly name ("Opus 4.8"), the name the
   * dashboard's card shows. Absent when no live session has reported one. Optional and additive.
   */
  model: z.string().optional(),
  pr: z.object({
    number: Count,
    url: z.string(),
    checks: z.enum(["pending", "passing", "failing"]).nullable(),
  }).optional(),
  run: z.object({
    workflowId: Text,
    slug: z.string(),
    version: Count,
    status: z.enum(WORKFLOW_RUN_STATUSES),
    phase: z.string().nullable(),
    /** The repair round, null at round 0. */
    step: Count.nullable(),
    /** The most repair rounds the run allows, so `step` reads as "round 2 of 3". */
    of: Count.nullable(),
    /**
     * The current round's stages in order, with the tones the dashboard's stage meter draws.
     * Absent when the run has no stage list (an Inspector-only round, or a version with no
     * stage-shaped graph). Optional and additive.
     */
    stages: z.array(HomeDispatchStageSchema).optional(),
    /** Index into `stages` of the stage the run is on; null when every stage has settled. */
    stageIndex: Count.nullable().optional(),
    stageLedger: WorkflowStageLedgerSchema.optional(),
    coverageNotice: Text.optional(),
    coverageCounts: z.object({ earned: Count, carried: Count, failed: Count, skipped: Count, unrun: Count }).optional(),
    stageLedgerState: WorkflowLedgerEvidenceStateSchema.optional(),
    checks: z.array(HomeDispatchWorkflowCheckSchema),
    blockedReason: z.string().nullable(),
    attention: z.object({
      need: z.enum(["hard", "owed", "stall", "failed"]),
      since: z.number(), cause: Text, stopKey: Text,
    }).optional(),
    /**
     * The run's repair rounds, counted as the dashboard counts them. Present only while headless mode
     * is on. The pane draws these and does no round arithmetic of its own. `actionable` is true when
     * the budget is spent and the card has a fix the operator can run.
     */
    rounds: z.object({
      used: Count,
      allowed: Count,
      left: Count,
      spent: z.boolean(),
      actionable: z.boolean(),
    }).optional(),
    reviewers: z.array(HomeDispatchReviewerSchema),
    /**
     * The run's id and the fixes it offers, present only while headless mode is on and the run is
     * blocked on the operator with something to run or to read. Optional and additive.
     */
    runId: Text.optional(),
    fixes: z.array(HomeDispatchFixSchema).optional(),
  }).optional(),
  /**
   * The workflow bound to the task now, while it has no run of its own yet (headless mode only). It
   * is what the card describes in place of `run`, and it is not something the operator owes.
   */
  workflow: z.object({
    workflowId: Text,
    slug: z.string(),
    version: Count,
    state: z.literal("waiting"),
  }).optional(),
  /**
   * What became of the workflow this task had before its current one: one level, only while the
   * current workflow waits or runs and the task is unfinished (headless mode only). `outcome` is
   * `replaced` only for a run a rebind cancelled; a run that ended before that was recorded keeps its
   * plain status. `checks` are the run's final check results.
   */
  history: z.object({
    slug: z.string(),
    version: Count,
    outcome: z.enum(["completed", "failed", "cancelled", "replaced"]),
    round: Count.nullable(),
    checks: z.array(HomeDispatchWorkflowCheckSchema),
  }).optional(),
  pending: z.object({
    reviewId: Text,
    kind: z.enum(HOME_DISPATCH_PENDING_KINDS),
    question: z.string().optional(),
    options: z.array(z.string()).optional(),
    /**
     * The label of the option the worker recommended, one of `options`. Optional and additive, so an
     * older mod's parse ignores it; absent when the worker recommended none.
     */
    recommended: z.string().optional(),
    /**
     * True for a question that takes several of its `options` (`answer` with `options`). Such a
     * question keeps `dashboardOnly` true beside it, so a mod that predates this field keeps showing
     * the link to the dashboard rather than offering one pick; a mod that reads it answers here.
     * Optional and additive; absent for a single-choice question.
     */
    multiSelect: z.literal(true).optional(),
    allowsText: z.boolean(),
    revisionHash: z.string().optional(),
    summary: z.string().optional(),
    link: z.string().optional(),
    dashboardOnly: z.boolean(),
    decisions: Count.optional(),
    /**
     * A multi-decision form the pane can answer in place, one decision at a time (`answer_decisions`).
     * `dashboardOnly` stays true beside it, so a mod that predates this field keeps showing the link
     * to the dashboard; a mod that reads it answers here instead. Absent for every other request.
     */
    form: HomeDispatchDecisionFormSchema.optional(),
    /**
     * True when this is the memory review of a retro (`request_plan_decisions` filed by a retro the
     * daemon started, with the retro skill's add or skip decisions). The retro band above the Claude Code
     * prompt answers it, so the pane leaves it out of Needs you; the dashboard still answers it.
     * Optional and additive, so an older mod's parse ignores it.
     */
    retroReview: z.literal(true).optional(),
  }).optional(),
  resident: z.object({ runId: Text, name: z.string() }).optional(),
  /**
   * Task shaping's state for the task (spec v20, D60): the "Shaping context" wait and the "Context
   * degraded" marker the dashboard shows. Optional and additive, so an item with nothing to say
   * carries no field. Built from `currentShaping(task)` in `src/shared/shaping.ts`.
   */
  shaping: z.object({ state: z.string(), summary: z.string() }).optional(),
  /**
   * A retro worth running for this task, present only when the daemon's offer rule says so
   * (`retroOfferReasons`, the rule behind the dashboard's Run retro button): the pull request is
   * clean and the work was steered or resolved Inspector findings. `reasons` are the daemon's
   * names; `because` the same reasons in plain words ("you steered it"). Absent otherwise, and
   * once a retro has started. Optional and additive, so an older mod's parse ignores it.
   */
  retro: z.object({ reasons: z.array(z.string()), because: z.array(z.string()) }).optional(),
});
export type HomeDispatchInboxItem = z.infer<typeof HomeDispatchInboxItemSchema>;

/**
 * Foreman, the daemon's autopilot worker: switched on (`enabled`), and led by a live worker now
 * (`running`). Enabled but not running is the case worth seeing: autopilot is meant to be on and
 * nothing is doing it.
 */
export const HomeDispatchForemanSchema = z.object({ enabled: z.boolean(), running: z.boolean() });
export type HomeDispatchForeman = z.infer<typeof HomeDispatchForemanSchema>;

/**
 * What a live session is counted under in the inbox's `sessions` block: a task kind (`resident` is
 * the operator's residents, the ones the dashboard's Residents dock lists; `chat` a chat task's
 * session), `copilot` for the system resident, and `other` for a session no task owns.
 */
export const SESSION_FIGURE_KINDS = [...TASK_KINDS, "copilot", "other"] as const;
export type SessionFigureKind = (typeof SESSION_FIGURE_KINDS)[number];

/**
 * Every live session Mission Control knows, counted by the dashboard's own rules. `total` is the top
 * bar's `sessions` segment less the sessions that have exited but are not removed yet. `kinds` splits
 * it and always sums to it: every key is present, so a reader never invents a zero.
 */
export const HomeDispatchSessionFiguresSchema = z.object({
  total: Count,
  kinds: z.record(z.enum(SESSION_FIGURE_KINDS), Count),
});
export type HomeDispatchSessionFigures = z.infer<typeof HomeDispatchSessionFiguresSchema>;

export const HomeDispatchInboxSchema = z.object({
  items: z.array(HomeDispatchInboxItemSchema),
  needsYou: z.array(Text),
  counts: z.record(InboxStateSchema, Count),
  /**
   * `counts` split by task kind: each kind's tasks in each state, counted as `counts` is, before the
   * items are filtered, so a resident with no request open is counted though it is not an item.
   * Optional so an older daemon's answer still parses.
   */
  kindCounts: z.record(z.enum(TASK_KINDS), z.record(InboxStateSchema, Count)).optional(),
  slots: z.object({ used: Count, ceiling: Count }),
  dashboardOnly: Count,
  global: HomeDispatchGlobalSchema.optional(),
  /**
   * The live sessions by kind, which the banner's `N sessions` and its second row read. Optional and
   * additive, so an older daemon's answer still parses and a mod falls back to `counts` and `kindCounts`.
   */
  sessions: HomeDispatchSessionFiguresSchema.optional(),
  /** The person's own settings the mod follows, sent with the inbox it already polls. Optional so an older daemon's answer still parses. */
  prefs: z.object({ idleBandHidden: z.boolean() }).optional(),
  /**
   * Whether the Headless mode flag is on, as the registration answer's `keyboardShortcuts` says, sent
   * with every inbox so the pane's keycaps and order follow the flag at the next poll. Optional so an
   * older daemon's answer still parses; absent leaves the registration's answer standing. Turning
   * Headless mode off does not send `false`: every `/dispatch/*` route answers 404 instead, and the
   * pane treats that 404 as the shortcuts being off, clearing its keycaps, launch order and sheet.
   */
  keyboardShortcuts: z.boolean().optional(),
  /** The registration answer's `onePressShortcuts`, sent with every inbox so the pane follows the flag at the next poll. */
  onePressShortcuts: z.boolean().optional(),
  /** Foreman's presence, sent with the inbox the mod already polls. Optional so an older daemon's answer still parses. */
  foreman: HomeDispatchForemanSchema.optional(),
});
export type HomeDispatchInbox = z.infer<typeof HomeDispatchInboxSchema>;

/** `GET /dispatch/inbox`: `repo` is a path, or `*` for a `cli` caller (`mctl get tasks --all`). */
export const HomeDispatchInboxQuerySchema = z.object({
  fixContract: z.string().optional(),
  repo: z.string().optional(),
  session: z.string().optional(),
});

/* -------------------------------------------------------------- answers (7.8) */

export const HOME_DISPATCH_ANSWER_ACTIONS = [
  "answer", "approve_plan", "request_changes", "approve_review", "reject_review", "chat_first",
  "answer_decisions", "dismiss_decisions",
] as const;

/** One decision's answer inside `answer_decisions`: an option's id, the person's own words, or both. */
const HomeDispatchDecisionAnswerSchema = z.object({
  decisionId: Text,
  option: z.string().optional(),
  text: z.string().optional(),
});
export type HomeDispatchDecisionAnswer = z.infer<typeof HomeDispatchDecisionAnswerSchema>;

/** The most labels one multi-select `answer` may name. A question offers far fewer. */
export const HOME_DISPATCH_ANSWER_OPTIONS_MAX = 64;

const AnswerTarget = { taskId: Text, reviewId: Text } as const;
const AnswerCaller = { ...HomeDispatchCallerSchema.shape, fromForm: z.boolean().optional() } as const;

/**
 * `taskId` and `reviewId` name the item answered, so a question replaced since the person
 * read it is refused rather than answered by mistake. The spec's table lists only the
 * per-action fields; the target is added here (recorded in the pull request).
 */
export const HomeDispatchAnswerRequestSchema = z.discriminatedUnion("action", [
  // `options` names several labels of a question that takes several (`pending.multiSelect`); it is
  // refused on a single-choice question and beside `option`.
  z.object({ action: z.literal("answer"), ...AnswerTarget, ...AnswerCaller,
    option: z.string().optional(), options: z.array(z.string()).min(1).max(HOME_DISPATCH_ANSWER_OPTIONS_MAX).optional(),
    text: z.string().optional() }),
  z.object({ action: z.literal("approve_plan"), ...AnswerTarget, ...AnswerCaller, revisionHash: Text }),
  z.object({ action: z.literal("request_changes"), ...AnswerTarget, ...AnswerCaller, text: Text }),
  z.object({ action: z.literal("approve_review"), ...AnswerTarget, ...AnswerCaller,
    revisionHash: Text, text: z.string().optional() }),
  z.object({ action: z.literal("reject_review"), ...AnswerTarget, ...AnswerCaller, text: z.string().optional() }),
  z.object({ action: z.literal("chat_first"), ...AnswerTarget, ...AnswerCaller }),
  // Every decision of a form at once, for the version the person read (`pending.form.revisionHash`).
  z.object({ action: z.literal("answer_decisions"), ...AnswerTarget, ...AnswerCaller,
    revisionHash: Text, answers: z.array(HomeDispatchDecisionAnswerSchema).min(1).max(PLAN_DECISION_LIMITS.decisions) }),
  z.object({ action: z.literal("dismiss_decisions"), ...AnswerTarget, ...AnswerCaller, revisionHash: Text }),
]);
export type HomeDispatchAnswerRequest = z.infer<typeof HomeDispatchAnswerRequestSchema>;

export const HomeDispatchReceiptSchema = z.object({
  reviewId: Text,
  taskId: Text,
  sent: z.string(),
  at: z.number(),
});
export type HomeDispatchReceipt = z.infer<typeof HomeDispatchReceiptSchema>;

/* ------------------------------------------------- dispatch options and drafts (7.5, 7.6) */

export const HOME_DISPATCH_ENTRIES = ["command", "first-message", "conversation"] as const;

export const HomeDispatchOptionsRequestSchema = z.object({
  ...AnswerCaller,
  cwd: Text,
  kind: z.enum(TASK_KINDS).optional(),
  brief: z.string().optional(),
  entry: z.enum(HOME_DISPATCH_ENTRIES),
});
export type HomeDispatchOptionsRequest = z.infer<typeof HomeDispatchOptionsRequestSchema>;

export const HomeDispatchQuestionSchema = z.object({
  id: z.enum(["start", "kind", "after-work", "repo"]),
  header: z.string(),
  question: z.string(),
  options: z.array(z.object({ value: Text, label: z.string(), description: z.string().optional() })),
});
/**
 * An agent the launcher chip may run a task on now. `defaultModel` is the friendly name of the model
 * it would run on when none is picked (`null` when the harness decides). The kind's own agent is first.
 */
export const HomeDispatchAgentChoiceSchema = z.object({
  value: z.enum(AGENT_TYPES),
  label: z.string(),
  defaultModel: z.string().nullable(),
});
export type HomeDispatchAgentChoice = z.infer<typeof HomeDispatchAgentChoiceSchema>;

/** `agents` is additive: absent from a daemon that predates the chip's Agent and Model slots. */
export const HomeDispatchOptionsResponseSchema = z.object({
  questions: z.array(HomeDispatchQuestionSchema),
  agents: z.array(HomeDispatchAgentChoiceSchema).optional(),
  /** The agent the kind runs on when none is picked. It may be one the chip does not offer (Pi). */
  kindAgent: z.enum(AGENT_TYPES).optional(),
});
export type HomeDispatchOptionsResponse = z.infer<typeof HomeDispatchOptionsResponseSchema>;

export const HomeDispatchDraftCreateSchema = z.object({
  ...HomeDispatchCallerSchema.shape,
  kind: z.enum(TASK_KINDS),
  workflowId: z.string().optional(),
  repo: z.string().optional(),
  /** Optional work stream (`"default"`, `null`, an open stream id, or an open stream name). */
  workStream: z.string().min(1).nullable().optional(),
  words: z.string().optional(),
  context: z.string().optional(),
  /** The agent to run on; omitted follows the kind's configured agent. */
  agent: z.enum(AGENT_TYPES).optional(),
  /** A model of that agent; omitted follows the agent's default. */
  model: z.string().optional(),
  intent: z.enum(["now", "backlog"]).optional(),
});
export type HomeDispatchDraftCreate = z.infer<typeof HomeDispatchDraftCreateSchema>;

export const HomeDispatchDraftUpdateSchema = z.object({
  ...HomeDispatchCallerSchema.shape,
  kind: z.enum(TASK_KINDS).optional(),
  workflowId: z.string().optional(),
  repo: z.string().optional(),
  workStream: z.string().min(1).nullable().optional(),
  words: z.string().optional(),
  context: z.string().optional(),
  agent: z.enum(AGENT_TYPES).optional(),
  model: z.string().optional(),
});
export type HomeDispatchDraftUpdate = z.infer<typeof HomeDispatchDraftUpdateSchema>;

export const HOME_DISPATCH_CONFIRM_CHOICES = ["start", "backlog", "cancel"] as const;
export const HomeDispatchDraftConfirmSchema = z.object({
  ...HomeDispatchCallerSchema.shape,
  choice: z.enum(HOME_DISPATCH_CONFIRM_CHOICES),
});
export type HomeDispatchDraftConfirm = z.infer<typeof HomeDispatchDraftConfirmSchema>;

export const HomeDispatchDraftSummarySchema = z.object({
  draftId: Text,
  repoRoot: z.string(),
  kind: z.enum(TASK_KINDS),
  kindLabel: z.string(),
  afterWork: z.string(),
  afterWorkApplies: z.boolean(),
  words: z.string(),
  context: z.string().nullable(),
  needs: z.array(z.string()),
  brief: z.string(),
  text: z.string(),
  /** The agent and model the draft will run on, when the draft names them. */
  agent: z.enum(AGENT_TYPES).optional(),
  model: z.string().optional(),
  /** Present when Work streams is enabled: the selected stream id (`null` for Default) and display name/colour. */
  workStreamId: z.string().nullable().optional(),
  workStreamName: z.string().optional(),
  workStreamColor: z.string().nullable().optional(),
});
export type HomeDispatchDraftSummary = z.infer<typeof HomeDispatchDraftSummarySchema>;

export const HomeDispatchConfirmResultSchema = z.object({
  choice: z.enum(HOME_DISPATCH_CONFIRM_CHOICES),
  taskId: z.string().nullable(),
  started: z.boolean(),
  /**
   * The worker's session id, set only when the task started and its launch has bound a session (the confirm waits briefly for it). It is what
   * `GET /dispatch/workers/{workerSessionId}/launch-context` is read by, and the one place a home
   * session learns it. Absent for a backlog or refused start, and from an older daemon.
   */
  workerSessionId: z.string().min(1).optional(),
});
export type HomeDispatchConfirmResult = z.infer<typeof HomeDispatchConfirmResultSchema>;

/* ------------------------------------------------------------ residents (7.24) */

/** Mirrors `ResidentLoopState` in `residents.ts`: `satisfies` fails if a value here is not a state, and `ResidentLoopStatesComplete` below fails if a state is missing here. */
export const RESIDENT_LOOP_STATE_VALUES = ["working", "waiting", "compacting", "paused", "ended"] as const satisfies readonly ResidentLoopState[];
type AssertNever<T extends never> = T;
export type ResidentLoopStatesComplete = AssertNever<Exclude<ResidentLoopState, (typeof RESIDENT_LOOP_STATE_VALUES)[number]>>;
export const HomeDispatchResidentSchema = z.object({
  runId: Text,
  taskId: Text,
  name: z.string(),
  builtIn: z.boolean(),
  repos: Count,
  /** The resident's primary repository and its short name; null for one with no repository (7.24). */
  repoRoot: z.string().nullable().optional(),
  repoName: z.string().nullable().optional(),
  /** The daemon's answer to "is this the calling session's repository", the same rule the inbox uses (7.7). */
  inThisRepo: z.boolean().optional(),
  loopState: z.enum(RESIDENT_LOOP_STATE_VALUES),
  needsYou: z.boolean(),
  iteration: Count,
  nextWakeAt: z.number().nullable(),
  pauseReason: z.string().nullable(),
  wakeReason: z.string().nullable(),
  runRequestedAt: z.number().nullable(),
  contextPercent: z.number().nullable(),
  costUsd: z.number().nullable(),
  /** The model the resident's live session runs, by its friendly name. Optional and additive. */
  model: z.string().optional(),
});
export type HomeDispatchResident = z.infer<typeof HomeDispatchResidentSchema>;

export const HomeDispatchResidentsSchema = z.object({ residents: z.array(HomeDispatchResidentSchema) });
export type HomeDispatchResidents = z.infer<typeof HomeDispatchResidentsSchema>;

/** `restart` and `cancel-run-now` are not offered from the terminal (7.24). */
export const HOME_DISPATCH_RESIDENT_ACTIONS = ["run-now", "pause", "resume"] as const;
export const HomeDispatchResidentActionRequestSchema = HomeDispatchCallerSchema;
/** The result of the residents' existing route, passed through. */
export const HomeDispatchResidentActionResultSchema = z.looseObject({});

/* ---------------------------------------------------- transcript and send (7.23) */

/** One line per subagent (7.17). `subagentLines` in `subagent-lines.ts` (P15) formats them. */
export const HomeDispatchSubagentLineSchema = z.object({
  type: z.string(),
  state: z.enum(["running", "finished"]),
  elapsedMs: z.number().nonnegative(),
  description: z.string().nullable(),
  tokens: z.number().nullable().optional(),
  toolUses: z.number().nullable().optional(),
});
export type HomeDispatchSubagentLine = z.infer<typeof HomeDispatchSubagentLineSchema>;

/** `?session=` for the mod, `?repo=` for `mctl logs`; `since` is the offset to read after. */
export const HomeDispatchTranscriptQuerySchema = z.object({
  session: z.string().optional(),
  repo: z.string().optional(),
  since: z.coerce.number().int().nonnegative().optional(),
});

export const HomeDispatchStreamQuerySchema = z.object({
  repo: z.string().optional(),
  from: z.coerce.number().int().nonnegative().optional(),
});

/**
 * One transcript turn as `TranscriptMessage` (types.ts) defines it. The five native fields are
 * required; the advisory ones (`origin`, `presentation`, `advisor`, ...) pass through untouched,
 * so a field added to the turn later never makes a valid response fail to parse.
 */
export const HomeDispatchTranscriptMessageSchema = z.looseObject({
  id: Text,
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  tools: z.array(z.looseObject({ name: z.string(), input: z.string().optional(), id: z.string().optional() })),
  ts: z.number().nonnegative(),
});

export const HomeDispatchTranscriptSchema = z.object({
  sessionId: Text,
  messages: z.array(HomeDispatchTranscriptMessageSchema),
  next: Count,
  canMessage: z.boolean(),
  state: z.string(),
  elapsedMs: z.number().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
  subagents: z.array(HomeDispatchSubagentLineSchema),
});
export type HomeDispatchTranscript = z.infer<typeof HomeDispatchTranscriptSchema>;

/**
 * What a section of the launch card says happened to it. `sent` reached the worker; `absent` had
 * nothing to send; `skipped` was found and refused (a task skill too large, say); `degraded` was
 * sent in part, or not at all, because a shaper failed.
 */
export const LAUNCH_CONTEXT_STATES = ["sent", "absent", "skipped", "degraded"] as const;
export type LaunchContextState = (typeof LAUNCH_CONTEXT_STATES)[number];

/**
 * One section of "Added by Mission Control": what one channel put in front of the worker at
 * launch. The daemon writes every sentence; the pane only chooses a glyph and colour by `state`
 * and draws `text` as `format` says, so it never branches on `id`.
 *
 * - `label`: the row's name ("Task skill"). `token`: the same thing as a short phrase for the
 *   collapsed summary line ("bugfix skill").
 * - `detail`: where it came from, or why there is none ("none · add .claude/skills/bugfix/SKILL.md").
 * - `bytes`: what was delivered, or null when nothing was.
 * - `text`: the section as the worker received it, or null when there is nothing to open or it
 *   could not be separated from turn one (then `note` says so).
 */
export const HomeDispatchLaunchContextSectionSchema = z.object({
  id: Text,
  label: Text,
  token: Text,
  state: z.enum(LAUNCH_CONTEXT_STATES),
  detail: z.string(),
  bytes: Count.nullable(),
  text: z.string().nullable(),
  format: z.enum(["markdown", "text"]),
  note: z.string().nullable(),
});
export type HomeDispatchLaunchContextSection = z.infer<typeof HomeDispatchLaunchContextSectionSchema>;

/** `GET /dispatch/tasks/{taskId}/launch-context`: every section, in the card's order, and their total. */
export const HomeDispatchLaunchContextSchema = z.object({
  sessionId: Text,
  bytes: Count,
  sections: z.array(HomeDispatchLaunchContextSectionSchema),
});
export type HomeDispatchLaunchContext = z.infer<typeof HomeDispatchLaunchContextSchema>;

/**
 * The named parts of a launch-context answer, in the order they are drawn. Each can be asked for
 * alone or with others; naming none returns every part. The first four are the card's sections; the
 * rest come from the task's stored shaping record, the same one the dashboard's task context card
 * reads (`GET /api/tasks/:id/shaping`).
 */
export const LAUNCH_CONTEXT_PARTS = ["standing", "skill", "contract", "context", "shapers", "skills", "after-work", "text"] as const;
export type LaunchContextPart = (typeof LAUNCH_CONTEXT_PARTS)[number];

/** The parts that are card sections (`launch.sections`); every other part is read from the shaping record. */
export const LAUNCH_SECTION_PARTS: readonly LaunchContextPart[] = ["standing", "skill", "contract", "context"];
/** The parts read from the task's stored shaping record, derived so the two lists cannot drift. */
export const LAUNCH_SHAPING_PARTS: readonly LaunchContextPart[] = LAUNCH_CONTEXT_PARTS.filter((part) => !LAUNCH_SECTION_PARTS.includes(part));

/**
 * `GET /dispatch/launch-context?task=&part=&shaper=&session=&cwd=`: the operator's read of what
 * Mission Control injected into any task at launch, named by call sign, title or id. `task` may be
 * left out: the answer is then the candidates. `part` is one or more part names, comma separated or
 * repeated; none means every part. `shaper` narrows `shapers` and `skills` to one shaper.
 */
export const HomeDispatchTaskLaunchContextQuerySchema = z.object({
  task: Text.optional(),
  /** Part names, comma separated. Validated against `LAUNCH_CONTEXT_PARTS` by `parseLaunchContextParts`. */
  part: z.string().max(200).optional(),
  /** A shaper's id or label, or part of its label. */
  shaper: Text.optional(),
  /** The asking session's id, when it has one: a Mission Control worker is refused. */
  session: Text.optional(),
  /** The asking process's working directory: a task's worktree is refused. */
  cwd: Text.optional(),
});
export type HomeDispatchTaskLaunchContextQuery = z.infer<typeof HomeDispatchTaskLaunchContextQuerySchema>;

/** The parts a `part` value names, in drawing order and without repeats, or the names that are not parts. */
export function parseLaunchContextParts(raw: string | undefined): { ok: true; parts: LaunchContextPart[] } | { ok: false; unknown: string[] } {
  const named = (raw ?? "").split(",").map((word) => word.trim().toLowerCase()).filter((word) => word !== "");
  if (named.length === 0) return { ok: true, parts: [...LAUNCH_CONTEXT_PARTS] };
  const unknown = named.filter((word) => !(LAUNCH_CONTEXT_PARTS as readonly string[]).includes(word));
  if (unknown.length > 0) return { ok: false, unknown };
  return { ok: true, parts: LAUNCH_CONTEXT_PARTS.filter((part) => named.includes(part)) };
}

/** One task as the operator's read names it, enough to tell two of the same name apart. */
export const HomeDispatchLaunchContextTaskSchema = z.object({
  id: Text,
  title: z.string(),
  callSign: z.string().nullable(),
  kind: z.string(),
  status: z.string(),
  repoName: z.string().nullable(),
});
export type HomeDispatchLaunchContextTask = z.infer<typeof HomeDispatchLaunchContextTaskSchema>;

/** The stored shaping record's totals, as the dashboard's viewer words them. */
export const LaunchContextShapingRecordSchema = z.object({
  state: z.enum(["ok", "degraded"]),
  at: Count,
  entries: Count,
  bytes: Count,
  durationMs: Count,
  truncated: z.boolean(),
  /** Why the section had less room than the configured total, when it did. */
  limit: z.object({ bytes: Count, reason: z.string() }).nullable(),
});
export type LaunchContextShapingRecord = z.infer<typeof LaunchContextShapingRecordSchema>;

/** Why a shaping part has nothing to show, in the daemon's words. Null when it has. */
const Unavailable = { available: z.boolean(), reason: z.string().nullable() };

/** `shapers`: every shaper that ran, exactly as `TaskShaping.shapers` stores it. */
export const LaunchContextShapersPartSchema = z.object({
  ...Unavailable,
  record: LaunchContextShapingRecordSchema.nullable(),
  shapers: z.array(ShapingShaperSummarySchema),
});
export type LaunchContextShapersPart = z.infer<typeof LaunchContextShapersPartSchema>;

/** `skills`: every routed skill as `TaskShaping.skills` stores it, with the label of the shaper that routed it. */
export const LaunchContextSkillsPartSchema = z.object({
  ...Unavailable,
  skills: z.array(ShapingSkillSummarySchema.extend({ routedBy: z.string() })),
});
export type LaunchContextSkillsPart = z.infer<typeof LaunchContextSkillsPartSchema>;

/** `after-work`: the announced skills that chose the After work, and the launch's After work prompt row. */
export const LaunchContextAfterWorkPartSchema = z.object({
  ...Unavailable,
  skills: z.array(z.string()),
  prompt: TaskSkillPromptSchema.nullable(),
});
export type LaunchContextAfterWorkPart = z.infer<typeof LaunchContextAfterWorkPartSchema>;

/**
 * `text`: the delivered task context, as the one stored section turn one carried. Never split by
 * shaper: a shaper's body is untrusted and may hold any heading.
 */
export const LaunchContextTextPartSchema = z.object({
  ...Unavailable,
  text: z.string().nullable(),
  bytes: Count.nullable(),
  note: z.string().nullable(),
});
export type LaunchContextTextPart = z.infer<typeof LaunchContextTextPartSchema>;

export const HomeDispatchTaskLaunchContextSchema = z.object({
  task: HomeDispatchLaunchContextTaskSchema,
  /** Whether the task's worker session was still live, so the transcript could be read. */
  liveSession: z.boolean(),
  /** Set when parts of the record were not kept, in the daemon's words. */
  notice: z.string().nullable(),
  /** The parts this answer carries, in drawing order. */
  parts: z.array(z.enum(LAUNCH_CONTEXT_PARTS)),
  /** The card's sections among `parts` (standing, skill, contract, context). `context` carries no text: `text` does. */
  launch: HomeDispatchLaunchContextSchema,
  shapers: LaunchContextShapersPartSchema.optional(),
  skills: LaunchContextSkillsPartSchema.optional(),
  afterWork: LaunchContextAfterWorkPartSchema.optional(),
  text: LaunchContextTextPartSchema.optional(),
});
export type HomeDispatchTaskLaunchContext = z.infer<typeof HomeDispatchTaskLaunchContextSchema>;

/** A task the operator may mean: running tasks, newest launch first, or the latest finished ones. */
export const HomeDispatchLaunchCandidateSchema = HomeDispatchLaunchContextTaskSchema.extend({
  /** When the task launched (epoch ms), or null when it has no launch time. */
  launchedAt: Count.nullable(),
  /** True for a task that is no longer running; only shown when nothing is running. */
  finished: z.boolean(),
});
export type HomeDispatchLaunchCandidate = z.infer<typeof HomeDispatchLaunchCandidateSchema>;

/** The answer to a read that named no task, or a name that fits several: who it may be, never a guess. */
export const HomeDispatchLaunchContextCandidatesSchema = z.object({
  reason: z.enum(["missing", "ambiguous"]),
  /** True when nothing is running and these are the most recently finished tasks. */
  finished: z.boolean(),
  notice: z.string(),
  candidates: z.array(HomeDispatchLaunchCandidateSchema),
});
export type HomeDispatchLaunchContextCandidates = z.infer<typeof HomeDispatchLaunchContextCandidatesSchema>;

/** How many candidates one answer lists. A caller offers the first few of them. */
export const LAUNCH_CONTEXT_CANDIDATE_LIMIT = 8;

/**
 * Why `GET /dispatch/launch-context` refused: 403 `worker_refused`, 404 `no_such_task`, 409 `not_launched`.
 * A missing or ambiguous name is not a refusal: it answers 200 with the candidates.
 */
export const TASK_LAUNCH_CONTEXT_CODES = {
  workerRefused: "worker_refused",
  noSuchTask: "no_such_task",
  notLaunched: "not_launched",
} as const;
export type TaskLaunchContextCode = (typeof TASK_LAUNCH_CONTEXT_CODES)[keyof typeof TASK_LAUNCH_CONTEXT_CODES];

export const HomeDispatchLaunchContextRefusalSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  candidates: z.array(HomeDispatchLaunchContextTaskSchema).optional(),
});
export type HomeDispatchLaunchContextRefusal = z.infer<typeof HomeDispatchLaunchContextRefusalSchema>;

export const HomeDispatchSendRequestSchema = z.object({
  sessionId: Text,
  text: z.string().min(1).max(HOME_DISPATCH_SEND_MAX_CHARS),
});
export type HomeDispatchSendRequest = z.infer<typeof HomeDispatchSendRequestSchema>;
export const HomeDispatchSendResultSchema = z.object({ ok: z.literal(true), at: z.number() });

/* ------------------------------------------------------------ readiness (7.25) */

export const CODEX_TRANSPORTS = ["exec", "sdk"] as const;
const ReviewerPair = z.object({ model: z.string().nullable(), transport: z.enum(CODEX_TRANSPORTS) });

export const CODEX_READINESS_CHECK_IDS = [
  "codex-cli", "codex-version", "codex-auth", "codex-headless", "codex-review-models", "codex-live",
] as const;

export const CodexReadinessSchema = z.object({
  checkedAt: z.number().nullable(),
  stale: z.boolean(),
  accountChangeVisible: z.boolean(),
  accountVerified: z.boolean(),
  observed: z.object({
    codexPath: z.string().nullable(),
    binarySize: z.number().nullable(),
    binaryMtime: z.number().nullable(),
    authMtime: z.number().nullable(),
    codexVersion: z.string().nullable(),
    account: z.string().nullable(),
  }),
  required: z.boolean(),
  canStart: z.boolean(),
  reviewPath: z.object({
    ok: z.boolean(),
    verifiedAt: z.number(),
    codexVersion: z.string(),
    account: z.string(),
    reviewerSetKey: z.string(),
    covered: z.array(ReviewerPair.extend({ ok: z.boolean(), error: z.string().nullable() })),
  }).nullable(),
  reviewsReady: z.boolean(),
  workflows: z.array(z.object({
    workflowId: Text,
    slug: z.string(),
    label: z.string(),
    reviewers: z.array(ReviewerPair.extend({ name: z.string() })),
  })),
  reviewerSet: z.array(ReviewerPair),
  checks: z.array(z.object({
    id: z.enum(CODEX_READINESS_CHECK_IDS),
    level: z.enum(["prerequisite", "review-path"]),
    ok: z.boolean().nullable(),
    required: z.boolean(),
    detail: z.string(),
    fix: z.string().nullable(),
  })),
});
export type CodexReadiness = z.infer<typeof CodexReadinessSchema>;

/** `live=1` is for a `cli` caller only; from the mod it is 400. */
export const HomeDispatchReadinessQuerySchema = z.object({
  session: z.string().optional(),
  live: z.enum(["1"]).optional(),
});

/* -------------------------------------------------------------------- config */

/** `GET /dispatch/config`: the dispatch settings `mctl config` shows (2.3). */
export const HomeDispatchConfigSchema = z.object({
  launcher: z.object({ prompt: z.boolean() }),
});
export type HomeDispatchConfig = z.infer<typeof HomeDispatchConfigSchema>;

/* -------------------------------------------------------------------- intent */

/** The Goal fields an intent answer must carry; the rest of `SessionGoal` passes through. */
const HomeDispatchIntentGoalSchema = z.looseObject({
  noteKey: z.string(),
  objective: z.string().nullable(),
  objectiveVersion: z.number().int().nonnegative(),
});

/** One change-log row (`SessionIntentChange`), checked on the fields `mctl` prints. */
const HomeDispatchIntentChangeSchema = z.looseObject({
  id: z.number().int().positive(),
  objectiveVersion: z.number().int().nonnegative(),
  objective: z.string(),
  origin: z.enum(INTENT_CHANGE_ORIGINS),
  actor: z.string(),
  clicked: z.boolean(),
  createdAt: z.number(),
});

/** `GET /dispatch/tasks/{taskId}/intent`: the same read as `GET /api/sessions/:id/intent`. */
/**
 * One live workflow run of the task's conversation in the intent read (phase 3): the intent version
 * it reviews, the conversation's current version, whether it is behind, and whether
 * `POST /dispatch/tasks/{taskId}/adopt-intent` can apply the current intent to it.
 */
export const HomeDispatchIntentRunSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
  status: z.enum(WORKFLOW_RUN_STATUSES),
  repoRoot: z.string().nullable(),
  frozen: z.boolean(),
  intentState: z.enum(["frozen", "never_frozen", "unreadable"]),
  reviewingVersion: z.number().int().nonnegative().nullable(),
  liveVersion: z.number().int().nonnegative().nullable(),
  behind: z.boolean(),
  canApply: z.boolean(),
  adoptions: z.number().int().nonnegative(),
});

export const HomeDispatchIntentReadSchema = z.object({
  goal: HomeDispatchIntentGoalSchema,
  history: z.array(HomeDispatchIntentChangeSchema),
  opening: z.string().nullable(),
  steering: z.array(z.unknown()),
  runs: z.array(HomeDispatchIntentRunSchema),
});

/**
 * `POST /dispatch/tasks/{taskId}/intent`: the Goal after the edit, its change-log row, and whether
 * the session was sent the intent notice (`skipped` when it cannot take messages).
 */
export const HomeDispatchIntentEditResultSchema = z.object({
  goal: HomeDispatchIntentGoalSchema,
  change: HomeDispatchIntentChangeSchema.nullable(),
  notice: z.enum(INTENT_NOTICE_STATUSES),
});

/** `POST /dispatch/tasks/{taskId}/intent-stop-asking`: the grant after the switch, and its change-log row. */
export const HomeDispatchIntentStopAskingResultSchema = z.object({
  stopAsking: z.object({ taskId: z.string().nullable(), enabled: z.boolean(), grantedAt: z.number().nullable() }),
  change: HomeDispatchIntentChangeSchema.nullable(),
});

/**
 * `POST /dispatch/tasks/{taskId}/adopt-intent`: each run in progress the current intent was applied
 * to (phase 3), with its adoption's sequence, intent version and the round it follows.
 */
export const HomeDispatchIntentAdoptResultSchema = z.object({
  adoptions: z.array(z.object({
    runId: z.string(),
    adoption: z.looseObject({
      sequence: z.number().int().positive(),
      objectiveVersion: z.number().int().nonnegative(),
      afterRound: z.number().int().nonnegative(),
    }),
  })),
});

/* ------------------------------------------------------------------ route table */

/**
 * The inventory of every `/dispatch/*` route, with the phase that fills it. It registers
 * nothing: `src/server/home-dispatch/routes.ts` lists each `app.get` and `app.post` itself.
 * `test/home-dispatch-routes.test.ts` compares the two, so a route added in one place and not
 * the other fails that test. A new route needs an entry here and a registration there.
 */
export const HOME_DISPATCH_ROUTES = [
  { method: "POST", path: "/dispatch/sessions", owner: "P3" },
  // `mctl ls`: the sessions the daemon holds, one row each (`src/shared/home-dispatch-sessions.ts`).
  { method: "GET", path: "/dispatch/sessions", owner: "P10" },
  // `mctl ls --watch`: the same rows as server-sent events (`SessionStreamEventSchema`).
  { method: "GET", path: "/dispatch/sessions/stream", owner: "P10" },
  // `mctl get`: the named values each option accepts, read from the registry that owns them
  // (`src/shared/home-dispatch-catalog.ts`).
  { method: "GET", path: "/dispatch/catalog/:name", owner: "P10" },
  // `mctl open`: the sessions, tasks and resident profiles a link can open (`src/shared/home-dispatch-open.ts`).
  { method: "GET", path: "/dispatch/open-targets", owner: "P10" },
  // `mctl open`: whether the desktop app followed a link, by the one-time word it carried.
  { method: "GET", path: "/dispatch/open-acks/:nonce", owner: "P10" },
  // `mctl run`: create and start a task through the dashboard's checks, and read where it stands
  // (`src/shared/home-dispatch-run.ts`).
  { method: "POST", path: "/dispatch/run", owner: "P13" },
  { method: "POST", path: "/dispatch/run-task", owner: "P13" },
  { method: "GET", path: "/dispatch/runs/:taskId", owner: "P13" },
  // `mctl run --watch`: the task's timeline as server-sent events (`src/shared/home-dispatch-run-watch.ts`).
  { method: "GET", path: "/dispatch/runs/:taskId/events", owner: "P13" },
  // `mctl complete` and `mctl kill`: the facts the Kill and Complete dialogs state, and the one
  // action that runs the dashboard's own routes (`src/shared/home-dispatch-end.ts`).
  { method: "GET", path: "/dispatch/sessions/:id/end-plan", owner: "P10" },
  { method: "POST", path: "/dispatch/sessions/:id/end", owner: "P10" },
  { method: "GET", path: "/dispatch/inbox", owner: "P4" },
  { method: "POST", path: "/dispatch/answers", owner: "P4" },
  { method: "GET", path: "/dispatch/config", owner: "P4" },
  { method: "POST", path: "/dispatch/dispatch-options", owner: "P5" },
  { method: "POST", path: "/dispatch/launcher/repos", owner: "P5" },
  { method: "POST", path: "/dispatch/launcher/choices", owner: "P5" },
  { method: "POST", path: "/dispatch/launcher/trust", owner: "P5" },
  { method: "POST", path: "/dispatch/drafts", owner: "P5" },
  { method: "POST", path: "/dispatch/drafts/:id", owner: "P5" },
  { method: "POST", path: "/dispatch/drafts/:id/confirm", owner: "P5" },
  { method: "GET", path: "/dispatch/readiness", owner: "P7" },
  { method: "GET", path: "/dispatch/residents", owner: "P9" },
  { method: "POST", path: "/dispatch/residents/:runId/:action", owner: "P9" },
  // `mctl resident create`: the defaults a new profile takes, and the dashboard's own create
  // (`src/shared/home-dispatch-resident-profiles.ts`).
  { method: "GET", path: "/dispatch/residents/profile-defaults", owner: "P10" },
  { method: "POST", path: "/dispatch/residents/profiles", owner: "P10" },
  // `mctl resident ls` and `mctl resident start`: the roster with live status, and the dashboard's launch.
  { method: "GET", path: "/dispatch/residents/profiles", owner: "P10" },
  { method: "POST", path: "/dispatch/residents/profiles/:id/launch", owner: "P10" },
  { method: "GET", path: "/dispatch/tasks/:taskId/transcript", owner: "P9" },
  { method: "GET", path: "/dispatch/tasks/:taskId/transcript/stream", owner: "P9" },
  { method: "GET", path: "/dispatch/tasks/:taskId/launch-context", owner: "P9" },
  // The operator's read for `mctl describe` and `get_launch_context`: any task, named by call sign, title or id.
  { method: "GET", path: "/dispatch/launch-context", owner: "P9" },
  // The same sections, for a worker named by its session id (what a headless dispatcher holds).
  { method: "GET", path: "/dispatch/workers/:workerSessionId/launch-context", owner: "P9" },
  { method: "POST", path: "/dispatch/tasks/:taskId/send", owner: "P9" },
  // Start the task's retro: finds its worker and does what the dashboard's retro route does.
  { method: "POST", path: "/dispatch/tasks/:taskId/retro", owner: "retro-in-headless" },
  // The editable intent's `mctl` door (docs/plans/editable-intent, phase 1).
  { method: "GET", path: "/dispatch/tasks/:taskId/intent", owner: "editable-intent" },
  { method: "POST", path: "/dispatch/tasks/:taskId/intent", owner: "editable-intent" },
  // Phase 2: the task's stop-asking grant. An intent card is answered through `/dispatch/answers`.
  { method: "POST", path: "/dispatch/tasks/:taskId/intent-stop-asking", owner: "editable-intent" },
  // Phase 3: Apply to this run, for every run in progress of the task's conversation that is behind.
  { method: "POST", path: "/dispatch/tasks/:taskId/adopt-intent", owner: "editable-intent" },
  // Run one fix a workflow run offered in the inbox (`run.fixes`).
  { method: "POST", path: "/dispatch/workflow-fixes", owner: "workflow-fixes" },
  // The workflow band above the Claude Code prompt: the runs it tabs, and one run's stages at one round
  // (`src/shared/home-dispatch-workflow-band.ts`).
  { method: "GET", path: "/dispatch/workflow-runs", owner: "workflow-band" },
  { method: "GET", path: "/dispatch/workflow-runs/:id", owner: "workflow-band" },
  // The retro band above the Claude Code prompt: the retros it tabs, from offer to history
  // (`src/shared/home-dispatch-retro-band.ts`).
  { method: "GET", path: "/dispatch/retros", owner: "retro-band" },
  // A choice pressed on the Claude Code agent setup row (docs/repo-setup.md); `start` by phase 2.
  { method: "POST", path: "/dispatch/repo-setup", owner: "repo-setup" },
  // The one read after a registration answered `repoSetupPending` (docs/repo-setup.md).
  { method: "POST", path: "/dispatch/repo-setup/pending", owner: "repo-setup" },
] as const;

/* ---------------------------------------------------------------- step launcher facts */

/**
 * What the step launcher draws from, and checks trust with. The Repo step lists nearby
 * repositories, the After work and Model/Effort steps list the kind's choices, and the trust
 * route grants a repository or Live delivery. All three are read against the policy as it
 * stands and never create a task: `POST /dispatch/run` still decides what a run accepts.
 */

export const HomeDispatchLauncherReposRequestSchema = z.object({ sessionId: Text, cwd: Text });
export type HomeDispatchLauncherReposRequest = z.infer<typeof HomeDispatchLauncherReposRequestSchema>;

/** One checkout the Repo step may offer. `refusal` is why the trusted-folders guard would never trust it. */
export const HomeDispatchLauncherRepoSchema = z.object({
  name: z.string(),
  path: z.string(),
  /** Covered by the Workflows allowlist now. */
  trusted: z.boolean(),
  /** The guard's sentence when the folder can never be trusted, else null. A refused folder is never trusted. */
  refusal: z.string().nullable(),
});
export type HomeDispatchLauncherRepo = z.infer<typeof HomeDispatchLauncherRepoSchema>;

export const HomeDispatchLauncherReposResponseSchema = z.object({
  /** The repository holding the working directory, listed first and preselected; null outside one. */
  current: HomeDispatchLauncherRepoSchema.nullable(),
  /** Sibling checkouts of the current repository's parent folder, or the repositories directly inside the folder. */
  nearby: z.array(HomeDispatchLauncherRepoSchema),
  /** True when more checkouts exist than the cap lists. */
  truncated: z.boolean(),
});
export type HomeDispatchLauncherReposResponse = z.infer<typeof HomeDispatchLauncherReposResponseSchema>;

export const HomeDispatchLauncherChoicesRequestSchema = z.object({ sessionId: Text, kind: z.enum(TASK_KINDS) });
export type HomeDispatchLauncherChoicesRequest = z.infer<typeof HomeDispatchLauncherChoicesRequestSchema>;

export const HomeDispatchLauncherModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** The Effort levels `POST /dispatch/run` accepts with this model, in picker order. Empty: none. */
  efforts: z.array(z.string()),
  /** The level a run uses when none is named, or null when the harness decides. */
  defaultEffort: z.string().nullable(),
});

export const HomeDispatchLauncherAgentSchema = z.object({
  value: z.enum(AGENT_TYPES),
  label: z.string(),
  /** The catalog id this agent launches on when no model is named, or null when the harness decides. */
  defaultModel: z.string().nullable(),
  /** Levels for the harness's own default model, when `defaultModel` is not one of `models`. */
  defaultEfforts: z.array(z.string()),
  defaultEffort: z.string().nullable(),
  models: z.array(HomeDispatchLauncherModelSchema),
});

export const HomeDispatchLauncherAfterWorkSchema = z.object({
  /** The workflow id to send as `workflowId`; null is None. */
  value: z.string().nullable(),
  label: z.string(),
  default: z.boolean(),
  /** The workflow delivers Live, so the run needs Live delivery on and the repository trusted. */
  needsLive: z.boolean(),
});

export const HomeDispatchLauncherWorkStreamSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  color: z.string().min(1),
  colorName: z.string().min(1),
  active: z.number().int().nonnegative(),
  needsYou: z.number().int().nonnegative(),
});
export type HomeDispatchLauncherWorkStream = z.infer<typeof HomeDispatchLauncherWorkStreamSchema>;

export const HomeDispatchLauncherChoicesResponseSchema = z.object({
  kind: z.enum(TASK_KINDS),
  kindLabel: z.string(),
  /** False for a kind with no diff: it takes no After work and a run naming one is refused. */
  afterWorkApplies: z.boolean(),
  /** The choices with the default first. Empty when After work does not apply. */
  afterWork: z.array(HomeDispatchLauncherAfterWorkSchema),
  /** Agents that can run now, the kind's own first. */
  agents: z.array(HomeDispatchLauncherAgentSchema),
  /** Live delivery is on for the machine now. */
  liveEnabled: z.boolean(),
  /** Present when Work streams is enabled: every open stream across pages (Default is prepended in the step). */
  workStreams: z.array(HomeDispatchLauncherWorkStreamSchema).optional(),
});
export type HomeDispatchLauncherChoicesResponse = z.infer<typeof HomeDispatchLauncherChoicesResponseSchema>;

/**
 * One trust change. `grant-repo` adds the repository to the allowlist and never touches Live
 * delivery; `enable-live` turns Live delivery on and changes nothing else. They are separate
 * requests so a repository grant can never switch on a machine-wide setting.
 */
export const HomeDispatchLauncherTrustRequestSchema = z.discriminatedUnion("op", [
  z.object({ ...HomeDispatchCallerSchema.shape, op: z.literal("grant-repo"), repo: Text }),
  z.object({ ...HomeDispatchCallerSchema.shape, op: z.literal("enable-live") }),
]);
export type HomeDispatchLauncherTrustRequest = z.infer<typeof HomeDispatchLauncherTrustRequestSchema>;

export const HomeDispatchLauncherTrustResponseSchema = z.object({
  liveEnabled: z.boolean(),
  repoTrusted: z.boolean().nullable(),
  repoChanged: z.boolean(),
  liveChanged: z.boolean(),
});
export type HomeDispatchLauncherTrustResponse = z.infer<typeof HomeDispatchLauncherTrustResponseSchema>;
