import type { HomeDispatchLaunchContext } from "@shared/home-dispatch.ts";
import type { DaemonResult } from "../../mod/client.ts";
import { LAUNCH_HEADING, budgeted, summaryTokens } from "./inbox-launch.ts";

/**
 * "Added by Mission Control" in the home conversation: what a task dispatched from this session was
 * given at launch, under the receipt that says it started. The inbox pane draws the same sections as
 * a card under the task's first turn (`inbox-launch.ts`); this is its one-line form, worded from the
 * same tokens in the same order, problems first.
 *
 * Two places carry it, because the conversation offers no card a person can open:
 *
 * - Claude's confirmed `start_dispatch` call: its tool row shows the line, and Claude Code's ctrl+o
 *   transcript shows every section's text under it.
 * - A task filed from the chip, which makes no tool call: one dim line under the receipt, saying
 *   where to read the sections.
 *
 * The daemon composes the sections from the worker's first turn, which exists a moment after the
 * task starts, so the line waits up to `LAUNCH_WAIT_MS` for it and is then given up: a task saved to
 * the backlog, or slow to start, gets nothing here, and the pane still has its card.
 *
 * Pure apart from the reads and the clock handed in, so a test drives it without the engine.
 */

/** How long a started task's summary waits for the worker's first turn. */
export const LAUNCH_WAIT_MS = 30_000;
/** How often it asks while it waits. */
export const LAUNCH_POLL_MS = 2_000;

/** A launch summary as the tool row draws it: still being read, given up, or the sections. */
export type LaunchSummary = "waiting" | "none" | HomeDispatchLaunchContext;

/** One phrase of the line. `problem` is a section that was skipped or degraded. */
export interface SummaryPhrase {
  text: string;
  problem: boolean;
}

/** The line's phrases: the pane's collapsed-card tokens, problems first, without their separators. */
export function summaryPhrases(context: HomeDispatchLaunchContext): SummaryPhrase[] {
  return summaryTokens(context.sections).map((token) => ({
    text: token.text.replace(/^ · /, ""),
    problem: token.role === "waiting",
  }));
}

/** What follows the heading: the phrases, a problem marked `!` so it reads without colour. */
export function summaryBody(context: HomeDispatchLaunchContext): string {
  const phrases = summaryPhrases(context);
  if (phrases.length === 0) return "nothing beyond your words";
  return phrases.map((phrase) => (phrase.problem ? `! ${phrase.text}` : phrase.text)).join(", ");
}

/** The chip's line under its receipt: `Added by Mission Control: …, … (ctrl+x 3 to read it in the pane)`. */
export function homeSummaryLine(context: HomeDispatchLaunchContext, hint: string): string {
  return `${LAUNCH_HEADING}: ${summaryBody(context)} (${hint})`;
}

/** The chords the person has bound, for the hint. Either is null when unbound or the shortcuts are off. */
export interface HintChords {
  /** The chord that opens the task's running-session slot now, like `ctrl+x 3`. */
  slot: string | null;
  /** The chord that opens the inbox pane, like `ctrl+x i`. */
  pane: string | null;
}

/**
 * Where to read the sections. The slot's chord names the task itself, but only as the pane numbers
 * it now: a session that ends before it moves it up. The pane's chord and the typed command always
 * hold.
 */
export function readHint(chords: HintChords): string {
  if (chords.slot) return `${chords.slot} to read it in the pane`;
  if (chords.pane) return `${chords.pane}, then the task, to read it in the pane`;
  return "/mission-control-inbox, then the task, to read it in the pane";
}

export interface LaunchWait {
  /** Resolves after `ms`; the engine's clock in the mod, a fake one in a test. */
  sleep: (ms: number) => Promise<void>;
  /** False once the session ended or swapped: the wait stops and nothing is drawn. */
  current: () => boolean;
  waitMs?: number;
  pollMs?: number;
}

/**
 * The task's launch context once the worker has a first turn, or null when it does not within the
 * wait, or the daemon refuses. The route answers 409 while the task has no live session, which is
 * the one answer worth asking again.
 */
export async function waitForLaunch(read: () => Promise<DaemonResult<HomeDispatchLaunchContext>>, wait: LaunchWait): Promise<HomeDispatchLaunchContext | null> {
  const waitMs = wait.waitMs ?? LAUNCH_WAIT_MS;
  const pollMs = wait.pollMs ?? LAUNCH_POLL_MS;
  for (let waited = 0; wait.current(); waited += pollMs) {
    const reply = await read().catch(() => null);
    if (!wait.current()) return null;
    if (reply?.kind === "ok") return reply.value;
    const notYet = reply?.kind === "error" && reply.status === 409;
    if (!notYet || waited + pollMs > waitMs) return null;
    await wait.sleep(pollMs);
  }
  return null;
}

type Element = (props: Record<string, unknown>) => unknown;
export interface SummaryElements {
  Box: Element;
  Text: Element;
}

const INDENT = "  ";

/** The line under the receipt on the tool row, problems in the warning colour. */
function summaryText(ui: SummaryElements, summary: Exclude<LaunchSummary, "none">): unknown {
  if (summary === "waiting") return ui.Text({ key: "launch:summary", dimColor: true, children: `${INDENT}${LAUNCH_HEADING}: …` });
  const phrases = summaryPhrases(summary);
  const parts: unknown[] = [ui.Text({ key: "launch:heading", children: `${INDENT}${LAUNCH_HEADING}: ` })];
  if (phrases.length === 0) parts.push(ui.Text({ key: "launch:none", children: "nothing beyond your words" }));
  phrases.forEach((phrase, index) => {
    const text = `${phrase.problem ? "! " : ""}${phrase.text}${index < phrases.length - 1 ? ", " : ""}`;
    parts.push(ui.Text({ key: `launch:phrase:${index}`, ...(phrase.problem ? { color: "warning" } : {}), children: text }));
  });
  return ui.Text({ key: "launch:summary", dimColor: true, children: parts });
}

/** Every section in full, as the worker received it, for the ctrl+o transcript. */
function sectionTexts(ui: SummaryElements, context: HomeDispatchLaunchContext): unknown[] {
  return context.sections.flatMap((section) => {
    const problem = section.state === "skipped" || section.state === "degraded";
    const head = ui.Text({
      key: `launch:${section.id}:head`,
      children: [
        ui.Text({ key: `launch:${section.id}:label`, bold: true, ...(problem ? { color: "warning" } : {}), children: `${INDENT}${problem ? "! " : ""}${section.label}` }),
        ui.Text({ key: `launch:${section.id}:detail`, dimColor: true, children: section.detail ? `  ${section.detail}` : "" }),
      ],
    });
    const body = section.text === null
      ? (section.note ? [ui.Text({ key: `launch:${section.id}:note`, dimColor: true, children: `${INDENT}${INDENT}${section.note}` })] : [])
      : [ui.Text({ key: `launch:${section.id}:text`, children: indent(budgeted(section.text)) })];
    return [head, ...body];
  });
}

const indent = (text: string): string => text.split("\n").map((line) => `${INDENT}${INDENT}${line}`).join("\n");

/**
 * Claude's confirmed `start_dispatch` row: the engine's own drawing of the receipt (`receipt`), the
 * summary line under it, and, in the ctrl+o transcript (`expanded`), every section's text.
 */
export function drawLaunchToolRow(ui: SummaryElements, receipt: unknown, summary: LaunchSummary, expanded: boolean): unknown {
  if (summary === "none") return receipt;
  const rows: unknown[] = [receipt, summaryText(ui, summary)];
  if (expanded && summary !== "waiting") rows.push(...sectionTexts(ui, summary));
  return ui.Box({ key: "launch:row", flexDirection: "column", children: rows });
}
