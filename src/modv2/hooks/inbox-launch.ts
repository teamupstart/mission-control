import { formatBytes } from "@shared/format-bytes.ts";
import type { HomeDispatchLaunchContext, HomeDispatchLaunchContextSection } from "@shared/home-dispatch.ts";
import { span, type PaneRole, type PaneSpan } from "../../mod/pane/roles.ts";
import { clip, plain } from "../../mod/pane/text.ts";
import type { PaneButton, PaneNode } from "../../mod/pane/types.ts";

/**
 * "Added by Mission Control": the card under a followed task's first turn, as plain data. Pure, so a
 * test reads it without the engine; `inbox-draw.ts` draws it on a neutral rail, because the person
 * did not write it and the agent did not say it.
 *
 * It unfolds in two levels. Collapsed, one line names what was added. Opened, one row per section.
 * A row that has something to show is a button, and Enter opens that one section in place; a row
 * with nothing to open is a dim line Tab skips. One section is open at a time, so an opened card
 * never costs more than one section's text.
 */

/** What the pane has read of a task's launch context: under way, refused, or the answer. */
export type LaunchRead = "loading" | "failed" | HomeDispatchLaunchContext;

/** One followed task's card: what was read, whether it is open, and which section is. */
export interface LaunchCardState {
  read: LaunchRead;
  open: boolean;
  section: string | null;
}

export interface LaunchActions {
  toggleLaunch: (taskId: string) => void;
  toggleLaunchSection: (taskId: string, sectionId: string) => void;
}

/** An opened section's text, drawn under its row. */
export interface LaunchBody {
  key: string;
  text: string;
  format: HomeDispatchLaunchContextSection["format"];
  /** A dim line under the text: where it went, why it is cut, or why it is not there. */
  note: string | null;
}

export interface LaunchCard {
  key: string;
  /** The first line, the card's own button: it opens and closes the card. */
  summary: PaneButton;
  /** Opened: each section's row, each followed by its text when it is the open one. Collapsed: empty. */
  parts: ({ kind: "row"; node: PaneNode } | { kind: "body"; body: LaunchBody })[];
}

/**
 * Characters of one opened section the card draws at most. The engine draws 100,000 characters of
 * markdown in one drawing and the conversation already takes up to 60,000 (`TRANSCRIPT_CHAR_BUDGET`).
 */
export const LAUNCH_SECTION_CHAR_BUDGET = 24_000;

export const LAUNCH_HEADING = "Added by Mission Control";

/** The rail and the row's left edge take this many columns before any text. */
const INSET = 4;

/**
 * The collapsed card's line after "Added by Mission Control": which sections it names, in what
 * order, and how a section that went wrong stands out. `section.token` is the daemon's short phrase
 * for each ("standing instructions", "bugfix skill", "2 context entries", "contract"); the line is
 * cut to the pane's width after this, so the earlier a token, the likelier it is read.
 *
 * A section that went wrong comes first, in amber, so a narrow dock still shows it; then what was
 * sent, in the card's order. An absent section is not named: its dim row says why once opened.
 */
export function summaryTokens(sections: readonly HomeDispatchLaunchContextSection[]): PaneSpan[] {
  const problems = sections.filter((section) => section.state === "skipped" || section.state === "degraded");
  const sent = sections.filter((section) => section.state === "sent");
  return [
    ...problems.map((section) => span(` · ${section.token}`, "waiting")),
    ...sent.map((section) => span(` · ${section.token}`, "meta")),
  ];
}

/** `spans` cut to `width` characters, the last one ending in "…" when anything was dropped. */
export function clipSpans(spans: readonly PaneSpan[], width: number): PaneSpan[] {
  const out: PaneSpan[] = [];
  let left = Math.max(8, width);
  for (const part of spans) {
    if (left <= 0) break;
    if (part.text.length <= left) {
      out.push(part);
      left -= part.text.length;
      continue;
    }
    out.push(span(`${part.text.slice(0, Math.max(0, left - 1))}…`, part.role));
    break;
  }
  return out;
}

/** Whether a section has anything to open: its text, or a note saying why there is none. */
function openable(section: HomeDispatchLaunchContextSection): boolean {
  return section.text !== null || (section.state !== "absent" && section.note !== null);
}

/** A section's glyph. It carries the meaning alone, so the card reads the same without colour. */
function glyph(section: HomeDispatchLaunchContextSection, open: boolean): string {
  if (section.state === "skipped" || section.state === "degraded") return "!";
  if (!openable(section)) return "·";
  return open ? "▾" : "▸";
}

function tone(section: HomeDispatchLaunchContextSection): PaneRole | null {
  if (section.state === "skipped" || section.state === "degraded") return "waiting";
  if (section.state === "absent") return "meta";
  return null;
}

/** Long text cut at its last line break inside the budget, saying where the rest is. */
export function budgeted(text: string, budget: number = LAUNCH_SECTION_CHAR_BUDGET): string {
  if (text.length <= budget) return text;
  const head = text.slice(0, budget);
  const at = head.lastIndexOf("\n");
  return `${at > budget / 2 ? head.slice(0, at) : head}\n\n… (cut here; the rest is in Mission Control)`;
}

function sectionRow(taskId: string, section: HomeDispatchLaunchContextSection, open: boolean, labelWidth: number, columns: number, actions: LaunchActions): PaneNode {
  const role = tone(section);
  const right = section.bytes === null ? [] : [span(formatBytes(section.bytes), "meta")];
  const rightWidth = right.reduce((sum, part) => sum + part.text.length, 0);
  const label = section.label.padEnd(labelWidth);
  const detailWidth = columns - INSET - 2 - labelWidth - 2 - rightWidth - 1;
  const spans = [
    span(`${glyph(section, open)} `, role ?? "meta"),
    span(label, role ?? (open ? "strong" : "plain")),
    span(`  ${clip(plain(section.detail), detailWidth)}`, role ?? "meta"),
  ];
  const sized = right.length > 0 ? { right } : {};
  if (!openable(section)) return { kind: "text", line: { spans, ...sized } };
  return {
    kind: "button",
    button: { key: `launch:${taskId}:${section.id}`, label: section.label, group: "row", plain: true, spans, ...sized, press: () => actions.toggleLaunchSection(taskId, section.id) },
  };
}

/** The card for a followed task, collapsed or open, from what has been read of its launch context. */
export function launchCard(taskId: string, state: LaunchCardState, columns: number, actions: LaunchActions): LaunchCard {
  const key = `launch:${taskId}`;
  const open = state.open;
  const read = state.read;
  const head = [span(`${open ? "▾" : "▸"} `, "meta"), span(LAUNCH_HEADING, open ? "strong" : "meta")];
  const tail: PaneSpan[] =
    read === "loading" ? [span(" · reading…", "meta")]
    : read === "failed" ? [span(" · couldn't load, press to try again", "waiting")]
    : open ? [] : summaryTokens(read.sections);
  const right = typeof read === "object" && read.bytes > 0 ? [span(formatBytes(read.bytes), "meta")] : [];
  const rightWidth = right.reduce((sum, part) => sum + part.text.length, 0);
  const summary: PaneButton = {
    key,
    label: LAUNCH_HEADING,
    group: "row",
    plain: true,
    spans: clipSpans([...head, ...tail], columns - INSET - rightWidth - 1),
    ...(right.length > 0 ? { right } : {}),
    press: () => actions.toggleLaunch(taskId),
  };
  if (!open || typeof read !== "object") return { key, summary, parts: [] };

  const labelWidth = Math.max(...read.sections.map((section) => section.label.length));
  const parts: LaunchCard["parts"] = [];
  for (const section of read.sections) {
    const isOpen = state.section === section.id && openable(section);
    parts.push({ kind: "row", node: sectionRow(taskId, section, isOpen, labelWidth, columns, actions) });
    if (!isOpen) continue;
    parts.push({
      kind: "body",
      body: { key: `${key}:${section.id}:body`, text: section.text === null ? "" : budgeted(section.text), format: section.format, note: section.note },
    });
  }
  return { key, summary, parts };
}
