import type { HomeDispatchInbox, HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { plain, plainLines } from "../../mod/pane/text.ts";

/**
 * What Claude Code's own question dialog (`$.ui.ask`) shows for a worker's question, and what the
 * person's pick in it means. Pure: every page, label and line is tested without the engine, and
 * `answer-dialog-controller.ts` drives the dialog with what comes out.
 *
 * The dialog takes 2 to 4 options and always offers its own "Other" for free text. A question with
 * more options than that is paged: three of them and "More options (N more)", the last page up to
 * four. Ten are reachable; past ten, the last page names how many more are in the dashboard.
 */

/** The most options one dialog shows (the engine's AskUserQuestion cap). */
export const DIALOG_OPTIONS = 4;
/** The worker's options on a page that also offers "More options". */
export const PAGED_OPTIONS = 3;
/** The most options the dialog pages through; the rest are the dashboard's. */
export const DIALOG_REACH = 10;
/** The dialog's chip beside the question: 12 characters at most. */
export const HEADER_CELLS = 12;

/** Appended to the worker's recommended option, and taken off again before the answer is matched. */
export const RECOMMENDED_SUFFIX = " (Recommended)";
/** Leaves the question waiting in the inbox, as dismissing the dialog does. */
export const SKIP_LABEL = "Skip for now";
/** Sends the person to the dashboard for the question, sending nothing. */
export const DASHBOARD_LABEL = "Open in dashboard";

export const moreLabel = (remaining: number): string => `More options (${remaining} more)`;

/** A worker's question as the dialog asks it. */
export interface DialogQuestion {
  taskId: string;
  reviewId: string;
  /** The task's title, as written. */
  title: string;
  /** The worker as the status line names it: the task's title, then its call sign quoted. */
  worker: string;
  header: string;
  /** The task's title, then the worker's question as written. */
  prompt: string;
  /** The worker's own labels, the recommended one first. */
  options: readonly string[];
  /** The label the worker recommended, one of `options`. */
  recommended?: string;
  multiSelect: boolean;
  /** How many options are past the dialog's reach, in the dashboard only. */
  beyondReach: number;
  /** Where the dashboard shows it, when the daemon said where the dashboard is. */
  link: string | null;
}

/** What the inbox's item asks of the dialog: open it, or point at the dashboard in one line. */
export type DialogRoute =
  | { kind: "ask"; question: DialogQuestion }
  | { kind: "dashboard"; reviewId: string; title: string; link: string | null };

/** Request kinds the dialog answers; plans, diffs and decision forms are the dashboard's. */
const ASKED_KINDS: ReadonlySet<string> = new Set(["question", "resident-request"]);

/** The worker named as the inbox pane names one: the title, then its call sign quoted. */
export function workerName(item: Pick<HomeDispatchInboxItem, "title" | "callSign">): string {
  const title = plain(item.title);
  return item.callSign ? `${title} "${plain(item.callSign)}"` : title;
}

/** The dialog's chip: the call sign, else the task's title, cut to 12 characters. */
export function headerOf(item: Pick<HomeDispatchInboxItem, "title" | "callSign">): string {
  const text = plain(item.callSign || item.title) || "Mission";
  return text.length > HEADER_CELLS ? `${text.slice(0, HEADER_CELLS - 1)}…` : text;
}

/** The dashboard's address for an item: its own deep link (a plan's) on the dashboard, else the dashboard. */
export function dashboardLink(pending: { link?: string }, dashboardUrl: string | null): string | null {
  if (!dashboardUrl) return null;
  if (!pending.link) return dashboardUrl;
  try {
    return new URL(pending.link, dashboardUrl).toString();
  } catch {
    return dashboardUrl;
  }
}

/**
 * How the dialog meets an item, or null for one that waits on nothing. A multi-select question is
 * marked `dashboardOnly` for an older mod, so `multiSelect` with options is what says it is ours.
 */
export function routeOf(item: HomeDispatchInboxItem, dashboardUrl: string | null): DialogRoute | null {
  const pending = item.pending;
  if (!pending) return null;
  const link = dashboardLink(pending, dashboardUrl);
  const options = pending.options ?? [];
  const asked = ASKED_KINDS.has(pending.kind) && (!pending.dashboardOnly || (pending.multiSelect === true && options.length > 0));
  if (!asked) return { kind: "dashboard", reviewId: pending.reviewId, title: plain(item.title), link };
  const recommended = pending.recommended !== undefined && options.includes(pending.recommended) ? pending.recommended : undefined;
  const multiSelect = pending.multiSelect === true;
  if (!repliesReadable(options, recommended, multiSelect)) return { kind: "dashboard", reviewId: pending.reviewId, title: plain(item.title), link };
  const ordered = recommended === undefined ? options : [recommended, ...options.filter((option) => option !== recommended)];
  const question = plainLines(pending.question ?? "").join("\n");
  const title = plain(item.title);
  return {
    kind: "ask",
    question: {
      taskId: item.taskId,
      reviewId: pending.reviewId,
      title,
      worker: workerName(item),
      header: headerOf(item),
      prompt: question && question !== title ? `${title}\n\n${question}` : title || question,
      options: ordered,
      ...(recommended !== undefined ? { recommended } : {}),
      multiSelect,
      beyondReach: Math.max(0, ordered.length - DIALOG_REACH),
      link,
    },
  };
}

const MORE_LABEL = /^More options \(\d+ more\)$/;

/**
 * Whether the dialog's reply names exactly the options the person chose. The dialog answers with the
 * label shown, and a multi-select's picks joined by commas, so the question goes to the dashboard
 * when two options would show the same label, one would show as the mod's own Skip, Open in
 * dashboard or More options, or a multi-select label holds a comma, which could read as two picks.
 */
export function repliesReadable(options: readonly string[], recommended: string | undefined, multiSelect: boolean): boolean {
  const shown = options.map((label) => shownLabel(label, recommended));
  if (new Set(shown).size !== shown.length) return false;
  if (shown.some((label) => label === SKIP_LABEL || label === DASHBOARD_LABEL || MORE_LABEL.test(label))) return false;
  return !multiSelect || shown.every((label) => !label.includes(","));
}

/** The items waiting on the person, oldest first, that have a request. Ties keep the daemon's order. */
function waitingOnPerson(inbox: Pick<HomeDispatchInbox, "items" | "needsYou">): HomeDispatchInboxItem[] {
  const waiting = new Set(inbox.needsYou);
  return inbox.items
    .filter((item) => waiting.has(item.taskId) && item.pending !== undefined)
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.changedAt - b.item.changedAt || a.index - b.index)
    .map(({ item }) => item);
}

/**
 * The items the dialog can line up: what the inbox lists under Needs you, each with the request it
 * waits on, except a retro's memory review, which the retro band answers (`retroReviewItems`).
 */
export function waitingItems(inbox: Pick<HomeDispatchInbox, "items" | "needsYou">): HomeDispatchInboxItem[] {
  return waitingOnPerson(inbox).filter((item) => item.pending?.retroReview !== true);
}

/** The retro memory reviews waiting on the person, oldest first: answered in the retro band, never lined up here. */
export function retroReviewItems(inbox: Pick<HomeDispatchInbox, "items" | "needsYou">): HomeDispatchInboxItem[] {
  return waitingOnPerson(inbox).filter((item) => item.pending?.retroReview === true);
}

/** Where the person is in a paged question: the page shown, and what a multi-select has picked on earlier pages. */
export interface PageState {
  page: number;
  /** Bare labels picked on earlier pages, a multi-select's only. */
  picks: readonly string[];
  /** Text typed under Other on an earlier page, a multi-select's only. */
  text?: string;
}

export const FIRST_PAGE: PageState = { page: 0, picks: [] };

/** The `[start, end)` of each page's options among the first ten. */
export function pageRanges(count: number): Array<readonly [number, number]> {
  const reach = Math.min(count, DIALOG_REACH);
  const ranges: Array<readonly [number, number]> = [];
  let start = 0;
  while (reach - start > DIALOG_OPTIONS) {
    ranges.push([start, start + PAGED_OPTIONS]);
    start += PAGED_OPTIONS;
  }
  ranges.push([start, reach]);
  return ranges;
}

/** One label the dialog shows, and the worker's option it stands for (null for the mod's own). */
export interface Choice {
  shown: string;
  /** The worker's label, or which of the mod's own labels this is. */
  means: { option: string } | { more: true } | { skip: true } | { dashboard: true };
}

/** One dialog: the question as it reads on this page, and its 2 to 4 labels. */
export interface DialogPage {
  prompt: string;
  header: string;
  choices: Choice[];
  multiSelect: boolean;
}

/** What one `$.ui.ask` takes for the page. */
export function askOptionsOf(page: DialogPage): { options: string[]; header: string; multiSelect?: true } {
  return {
    options: page.choices.map((choice) => choice.shown),
    header: page.header,
    ...(page.multiSelect ? { multiSelect: true as const } : {}),
  };
}

/** The label the dialog shows for an option: its plain text, the recommended one marked. */
function shownLabel(label: string, recommended: string | undefined): string {
  const shown = plain(label) || label;
  return label === recommended ? `${shown}${RECOMMENDED_SUFFIX}` : shown;
}

function optionChoice(question: DialogQuestion, label: string): Choice {
  return { shown: shownLabel(label, question.recommended), means: { option: label } };
}

/**
 * The dialog for `state`'s page of `question`. A question with no options asks for the person's own
 * words under Other, beside "Skip for now" and "Open in dashboard"; one with a single option adds
 * "Skip for now", so the dialog is never padded with a Yes and No the worker did not offer.
 */
export function pageOf(question: DialogQuestion, state: PageState): DialogPage {
  const base = { header: question.header, multiSelect: question.multiSelect };
  if (question.options.length === 0) {
    return {
      ...base,
      multiSelect: false,
      prompt: `${question.prompt}\n\nAnswer in your own words.`,
      choices: [{ shown: SKIP_LABEL, means: { skip: true } }, { shown: DASHBOARD_LABEL, means: { dashboard: true } }],
    };
  }
  const ranges = pageRanges(question.options.length);
  const index = Math.min(Math.max(state.page, 0), ranges.length - 1);
  const [start, end] = ranges[index]!;
  const choices = question.options.slice(start, end).map((label) => optionChoice(question, label));
  const last = index === ranges.length - 1;
  if (!last) choices.push({ shown: moreLabel(Math.min(question.options.length, DIALOG_REACH) - end), means: { more: true } });
  if (choices.length < 2) choices.push({ shown: SKIP_LABEL, means: { skip: true } });
  const lines = [question.prompt];
  const notes: string[] = [];
  if (ranges.length > 1) notes.push(`Page ${index + 1} of ${ranges.length}.`);
  if (state.picks.length > 0) notes.push(`Picked so far: ${state.picks.map((pick) => plain(pick)).join(", ")}.`);
  if (last && question.beyondReach > 0) {
    notes.push(`${question.beyondReach} more ${question.beyondReach === 1 ? "option is" : "options are"} in the dashboard.`);
  }
  if (notes.length > 0) lines.push(notes.join(" "));
  return { ...base, prompt: lines.join("\n\n"), choices };
}

/**
 * The labels a multi-select answer names, read left to right, and what is left once no label
 * matches: the text typed under Other. The dialog joins picks with commas; a multi-select whose
 * labels hold one never reaches the dialog (`repliesReadable`). The longest label that ends at a
 * comma or the end is taken first, so a label that starts another is not cut short.
 */
export function splitPicks(raw: string, shown: readonly string[]): { picks: string[]; rest: string } {
  const byLength = [...new Set(shown)].sort((a, b) => b.length - a.length);
  const picks: string[] = [];
  let at = 0;
  while (at < raw.length) {
    const found = byLength.find((label) => raw.startsWith(label, at) && (at + label.length === raw.length || raw[at + label.length] === ","));
    if (!found) break;
    picks.push(found);
    at += found.length;
    const separator = /^,\s*/.exec(raw.slice(at));
    at += separator ? separator[0].length : 0;
  }
  return { picks, rest: raw.slice(at).trim() };
}

/** What sending takes: one option, several, or the person's own words, beside picks or alone. */
export type DialogAnswer = { option: string } | { options: string[]; text?: string } | { text: string };

/** What a pick on a page means. */
export type PageOutcome =
  | { kind: "send"; answer: DialogAnswer }
  | { kind: "next"; state: PageState }
  | { kind: "skip" }
  | { kind: "dashboard" };

/** The picks so far and this page's, each once, in the order picked. */
function merged(earlier: readonly string[], now: readonly string[]): string[] {
  return [...new Set([...earlier, ...now])];
}

/**
 * What the person's answer on `state`'s page means. Single select: an option sends it, "More
 * options" opens the next page, anything else is the person's words. Multi select: picks gather
 * across pages, "More options" among them opens the next page keeping them, and a page answered
 * without it sends every pick so far, with the words typed under Other.
 */
export function interpret(question: DialogQuestion, state: PageState, raw: string): PageOutcome {
  const page = pageOf(question, state);
  const answer = raw.trim();
  if (!page.multiSelect) {
    const choice = page.choices.find((candidate) => candidate.shown === answer);
    if (choice) {
      if ("option" in choice.means) return { kind: "send", answer: { option: choice.means.option } };
      if ("more" in choice.means) return { kind: "next", state: { page: state.page + 1, picks: [] } };
      if ("dashboard" in choice.means) return { kind: "dashboard" };
      return { kind: "skip" };
    }
    return answer === "" ? { kind: "skip" } : { kind: "send", answer: { text: answer } };
  }
  const { picks, rest } = splitPicks(answer, page.choices.map((choice) => choice.shown));
  const means = picks.map((shown) => page.choices.find((choice) => choice.shown === shown)!.means);
  const options = merged(state.picks, means.flatMap((meaning) => ("option" in meaning ? [meaning.option] : [])));
  const text = [state.text, rest].filter((part): part is string => Boolean(part)).join("\n") || undefined;
  if (means.some((meaning) => "more" in meaning)) {
    return { kind: "next", state: { page: state.page + 1, picks: options, ...(text ? { text } : {}) } };
  }
  if (options.length === 0 && text === undefined) return means.some((meaning) => "dashboard" in meaning) ? { kind: "dashboard" } : { kind: "skip" };
  if (options.length === 0) return { kind: "send", answer: { text: text! } };
  return { kind: "send", answer: { options, ...(text ? { text } : {}) } };
}

/* ------------------------------------------------------------------ words */

/** The status line once an answer is sent, in the inbox pane's words. */
export const sentLine = (worker: string, sent: string): string => `Sent to ${worker}: ${plain(sent)}`;

/** A question the dialog cannot show, pointed at the dashboard in one line. */
export function dashboardLine(title: string, link: string | null): string {
  return link ? `"${title}" needs you in the dashboard: ${link}` : `"${title}" needs you in the dashboard.`;
}

/** A retro's memory review, which waits in the retro band and not in this dialog. */
export const RETRO_BAND_POINTER = "/mission-control-retros";
export const retroReviewLine = (title: string): string => `"${title}" has a retro review waiting: answer it in ${RETRO_BAND_POINTER}.`;

/**
 * A question settled while its dialog was open: answered in the dashboard or another session, or
 * withdrawn. The inbox cannot tell those apart, so the line names both.
 */
export const settledLine = (title: string): string => `Already answered elsewhere, or withdrawn: "${title}". Nothing was sent.`;

export const NOTHING_WAITING = "Nothing needs you right now.";

/** Headless mode turned off while a question was open or in line: what was picked is not sent. */
export const HEADLESS_OFF = "Mission Control headless mode is turned off. Nothing was sent.";

/** `/mission-control-answer` when the daemon did not answer its read of the inbox. */
export const NOT_READ = "Mission Control did not answer, so nothing opened. Try again in a moment.";

/** The command's answer: how many questions open, and each the dashboard keeps. */
export function openingLine(asked: number, dashboard: readonly string[]): string {
  if (asked === 0 && dashboard.length === 0) return NOTHING_WAITING;
  const lines: string[] = [];
  if (asked > 0) lines.push(asked === 1 ? "Opening 1 question." : `Opening ${asked} questions, oldest first.`);
  lines.push(...dashboard);
  return lines.join("\n");
}
