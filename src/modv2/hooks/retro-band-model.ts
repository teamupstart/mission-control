import type { HomeDispatchDecisionForm } from "@shared/home-dispatch.ts";
import { memoryTitleOf, sectionFor } from "@shared/decision-form-text.ts";
import {
  RETRO_BAND_HISTORY_DEFAULT,
  RETRO_BAND_HISTORY_MAX,
  type HomeDispatchRetroBand,
  type HomeDispatchRetroBandRetro,
  type HomeDispatchRetroBandTask,
  type RetroBandStage,
  type RetroMemoryDecision,
} from "@shared/home-dispatch-retro-band.ts";
import { RETRO_ADD_OPTION, RETRO_SKIP_OPTION, retroMemoryFile } from "@shared/retro-task.ts";
import type { HomeDispatchRetroResult } from "@shared/home-dispatch-retro.ts";
import { plain, plainBlock } from "../../mod/pane/text.ts";
import type { FormAnswer } from "./inbox-form.ts";

/**
 * The retro band's view model (`/mission-control-retros`): which tabs show in which order, the list
 * cursor, what each memory has been decided as so far, and what a key does. Decided without the engine,
 * so it is tested under node. The daemon reads every stage from what it already knows
 * (`src/server/home-dispatch/retro-band.ts`); this file decides only what is shown and what a key means.
 * Every string the daemon sent goes through `plain` before it is drawn.
 */

export type Decision = RetroMemoryDecision;

/** What the person has decided about one memory, held here until Submit sends every answer at once. */
export interface MemoryAnswer {
  decision: Decision;
  /** The person's words, for `rewrite` only. */
  text: string | null;
  /** Where the words were written: `here`, or the editor's name. */
  via: string | null;
}

/** What the person has chosen in the band. The fetched retros live apart: a reload fetches them again. */
export interface RetroBandChoice {
  isOpen: boolean;
  /** The tab's id: a retro's task, or `ANY_TAB`. Null follows the first tab. */
  selected: string | null;
  /** The list cursor of each retro under review: a memory's index, then `n` for Submit and `n + 1` for Dismiss. */
  memoryAt: Record<string, number>;
  /** `+ Any task`'s filter and cursor. */
  filter: string;
  anyAt: number;
  /** How many finished retros follow the others, for this open of the band (`history N`). */
  history: number;
  /** Decisions held per review version (`answerKey`), so a revised review drops them. */
  answers: Record<string, Record<string, MemoryAnswer>>;
}

export const CLOSED_CHOICE: RetroBandChoice = {
  isOpen: false,
  selected: null,
  memoryAt: {},
  filter: "",
  anyAt: 0,
  history: RETRO_BAND_HISTORY_DEFAULT,
  answers: {},
};

export const EMPTY_BAND: HomeDispatchRetroBand = { retros: [], history: [], others: [] };

export const ANY_TAB = "+any";

/** The loop's steps as the band names them. `offered` comes before the first. */
export const STEPS: readonly { stage: Exclude<RetroBandStage, "offered">; words: string }[] = [
  { stage: "started", words: "Started" },
  { stage: "drafting", words: "Drafting" },
  { stage: "review", words: "Needs your review" },
  { stage: "committing", words: "Committing" },
  { stage: "done", words: "Done" },
];

/** Tab order: what needs you first, then work in flight, then offers. History follows a divider. */
const URGENCY: Record<RetroBandStage, number> = { review: 0, committing: 1, drafting: 2, started: 2, offered: 3, done: 4 };

export const GLYPH = { needs: "●", running: "◐", offered: "◇", done: "✓", none: "○", now: "◉" } as const;

/** A theme colour for a mark. The glyph and the words carry each meaning too. */
export type Role = "warning" | "suggestion" | "success" | "claude" | "inactive" | "permission";

export function markOf(stage: RetroBandStage): { glyph: string; role: Role } {
  if (stage === "review") return { glyph: GLYPH.needs, role: "warning" };
  if (stage === "offered") return { glyph: GLYPH.offered, role: "suggestion" };
  if (stage === "done") return { glyph: GLYPH.done, role: "success" };
  return { glyph: GLYPH.running, role: "claude" };
}

/** The retros as tabs: active ones by urgency, this repository's first within each, then the finished ones as the daemon ordered them. */
export function tabsOf(band: HomeDispatchRetroBand): { active: HomeDispatchRetroBandRetro[]; history: HomeDispatchRetroBandRetro[] } {
  const active = band.retros
    .filter((retro) => retro.stage !== "done")
    .sort((a, b) => URGENCY[a.stage] - URGENCY[b.stage] || Number(b.inThisRepo) - Number(a.inThisRepo) || b.stageAt - a.stageAt);
  return { active, history: [...band.history] };
}

/** Every tab id in the order drawn, `+ Any task` last. */
export function tabIds(band: HomeDispatchRetroBand): string[] {
  const { active, history } = tabsOf(band);
  return [...active, ...history].map((retro) => retro.id).concat(ANY_TAB);
}

export function selectedId(choice: RetroBandChoice, band: HomeDispatchRetroBand): string {
  const ids = tabIds(band);
  return choice.selected && ids.includes(choice.selected) ? choice.selected : ids[0]!;
}

/** The retro on the selected tab, or null on `+ Any task`. */
export function selectedRetro(choice: RetroBandChoice, band: HomeDispatchRetroBand): HomeDispatchRetroBandRetro | null {
  const id = selectedId(choice, band);
  return [...band.retros, ...band.history].find((retro) => retro.id === id) ?? null;
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** `text` cut to `columns`, ending in `…` when cut. */
export function clip(text: string, columns: number): string {
  return text.length <= columns ? text : columns <= 1 ? "…" : `${text.slice(0, columns - 1)}…`;
}

// ── the memories of a review ───────────────────────────────────────────────

/** The option ids the retro skill's memory review uses: one definition, shared with the daemon that recognises the review by them. */
export const ADD_OPTION = RETRO_ADD_OPTION;
export const SKIP_OPTION = RETRO_SKIP_OPTION;

export interface Memory {
  id: string;
  title: string;
  /** The proposal as written, without its heading and its evidence. */
  text: string;
  /** What the retro cites for it; null when the review's text gives none apart from the proposal. */
  evidence: string | null;
  /** Where it would be written. */
  file: string;
  /** The review's own words for the two options. */
  labels: { commit: string; skip: string };
  answer: MemoryAnswer | null;
}

/** Where the review's section for a memory turns from the proposal to its evidence. */
const EVIDENCE_LINE = /^\s*(?:#{1,6}\s*|\*\*|__)?\s*(?:evidence|why|proof)\b[^\n]*$/im;

/** The section's text without its own heading, split into the proposal and the evidence that follows it. */
export function splitSection(section: string): { text: string; evidence: string | null } {
  const lines = section.split("\n");
  const body = /^#{1,6}\s/.test(lines[0] ?? "") ? lines.slice(1).join("\n") : section;
  const found = EVIDENCE_LINE.exec(body);
  if (!found || found.index <= 0) return { text: body.trim(), evidence: null };
  // The label is the reader's own (`EVIDENCE`); words after it on the same line, and the lines below, are the evidence.
  const label = /^\s*(?:#{1,6}\s*|\*\*|__)?\s*(?:evidence|why|proof)\b\s*(?:\*\*|__)?\s*[:：]?\s*(?:\*\*|__)?/i;
  const inline = found[0].replace(label, "").trim();
  const evidence = [inline, body.slice(found.index + found[0].length).trim()].filter(Boolean).join("\n");
  return { text: body.slice(0, found.index).trim(), evidence: evidence === "" ? null : evidence };
}

/** The review's memories: one per decision, titled and split from the review's body, with what has been decided so far. */
export function memoriesOf(form: HomeDispatchDecisionForm, held: Readonly<Record<string, MemoryAnswer>> | undefined): Memory[] {
  return form.decisions.map((decision) => {
    const { text, evidence } = splitSection(plainBlock(sectionFor(form.body, decision)));
    const label = (id: string, fallback: string) => {
      const option = decision.options.find((candidate) => candidate.id === id);
      return option ? plain(option.label) || fallback : fallback;
    };
    return {
      id: decision.id,
      title: plain(memoryTitleOf(form.body, decision)),
      text,
      evidence: evidence === null ? null : plainBlock(evidence),
      file: memoryFileOf(decision.id),
      labels: { commit: label(ADD_OPTION, "Commit"), skip: label(SKIP_OPTION, "Skip") },
      answer: held?.[decision.id] ?? null,
    };
  });
}

/** The memory file a decision writes: the retro skill names each decision by its memory's slug. */
export const memoryFileOf = (id: string): string => retroMemoryFile(plain(id));

/** The key a review's held decisions are kept under: its id and the version of the form the person read. */
export const answerKey = (reviewId: string, revisionHash: string): string => `${reviewId}@${revisionHash}`;

export function heldFor(choice: RetroBandChoice, retro: HomeDispatchRetroBandRetro): Record<string, MemoryAnswer> | undefined {
  return retro.review ? choice.answers[answerKey(retro.review.reviewId, retro.review.form.revisionHash)] : undefined;
}

/** A memory is decided once it has a commit or skip, or a rewrite with words. */
export const isDecided = (memory: Memory): boolean => memory.answer !== null && !(memory.answer.decision === "rewrite" && !(memory.answer.text ?? "").trim());

export const decidedCount = (memories: readonly Memory[]): number => memories.filter(isDecided).length;

/** The text a memory will be written with: the person's words when they rewrote it. */
export const textOf = (memory: Memory): string => (memory.answer?.decision === "rewrite" ? memory.answer.text ?? memory.text : memory.text);

/**
 * The answers `POST /dispatch/answers` takes, in the pane form's own shape so `answersToSend` and
 * `isAnswered` (`inbox-form.ts`) are the only rules of what is sent: a commit is the review's add option, a
 * skip its skip option, and the person's words are the rewrite, which the daemon lets win over an option.
 */
export function formAnswersOf(memories: readonly Memory[]): Map<string, FormAnswer> {
  const answers = new Map<string, FormAnswer>();
  for (const memory of memories) {
    const answer = memory.answer;
    if (!answer) continue;
    if (answer.decision === "commit") answers.set(memory.id, { option: ADD_OPTION });
    else if (answer.decision === "skip") answers.set(memory.id, { option: SKIP_OPTION });
    else if ((answer.text ?? "").trim() !== "") answers.set(memory.id, { text: answer.text! });
  }
  return answers;
}

// ── the list ───────────────────────────────────────────────────────────────

/** The list cursor of a review: a memory's index, then Submit at `n` and Dismiss at `n + 1`. */
export function listAt(choice: RetroBandChoice, retro: HomeDispatchRetroBandRetro, count: number): number {
  return Math.min(Math.max(0, choice.memoryAt[retro.id] ?? 0), count + 1);
}

/** What a key or press asks the wiring to do beyond a change of choice. */
export type Effect =
  | { kind: "read"; retroId: string; memoryId: string }
  | { kind: "start"; retroId: string }
  | { kind: "submit"; retroId: string }
  | { kind: "dismiss"; retroId: string }
  | { kind: "startAny"; taskId: string };

export interface KeyResult {
  choice: RetroBandChoice;
  effect: Effect | null;
}

export type BandKey = "left" | "right" | "up" | "down" | "return";

/** The note under a retro or task the person started: what happened, or what refused. */
export interface StartNote {
  tone: "ok" | "error";
  text: string;
  /**
   * The retro text is in the worker's prompt box but was not sent. Starting it again would type it a
   * second time, so the tab shows the text and `I've submitted it`, and offers no Start.
   */
  sticky: boolean;
}

/** The finished tasks `+ Any task` lists, those the filter matches, this repository's first as the daemon sent them. */
export function anyTasks(band: HomeDispatchRetroBand, filter: string): HomeDispatchRetroBandTask[] {
  const taken = new Set([...band.retros, ...band.history].map((retro) => retro.id));
  const query = filter.trim().toLowerCase();
  return band.others.filter((task) => !taken.has(task.taskId) && (query === "" || plain(task.title).toLowerCase().includes(query)));
}

/** Whether a Start button is offered on this retro: it is offered, and its text is not waiting unsent in a prompt box. */
export function canStart(retro: HomeDispatchRetroBandRetro, notes: Readonly<Record<string, StartNote>>): boolean {
  return retro.stage === "offered" && notes[retro.id]?.sticky !== true;
}

/** Why a `+ Any task` row cannot be picked: the daemon's reason, or a retro text already typed into the worker's prompt box and not submitted. */
export function anyBlocked(task: HomeDispatchRetroBandTask, notes: Readonly<Record<string, StartNote>>): string | null {
  if (task.unavailable !== null) return task.unavailable;
  return notes[task.taskId]?.sticky === true ? "its retro text sits unsent in its prompt box" : null;
}

/**
 * What a key does in the band now, or null when it does nothing, so the prompt keeps it (↑ recalls
 * history, Enter does what it always does). The one place every key's meaning lives.
 */
export function keyChange(
  choice: RetroBandChoice,
  band: HomeDispatchRetroBand,
  notes: Readonly<Record<string, StartNote>>,
  key: BandKey,
): KeyResult | null {
  if (!choice.isOpen) return null;
  const retro = selectedRetro(choice, band);
  const same = (next: RetroBandChoice | null): KeyResult | null => (next ? { choice: next, effect: null } : null);
  if (key === "left" || key === "right") return same(moveTab(choice, band, key === "left" ? -1 : 1));

  if (retro?.stage === "review" && retro.review) {
    const memories = memoriesOf(retro.review.form, heldFor(choice, retro));
    const at = listAt(choice, retro, memories.length);
    const n = memories.length;
    if (key === "up" || key === "down") {
      const to = at + (key === "up" ? -1 : 1);
      return to < 0 || to > n + 1 ? null : same({ ...choice, memoryAt: { ...choice.memoryAt, [retro.id]: to } });
    }
    // Enter: read the memory beside the chat, or press Submit (once ready) or Dismiss.
    if (at < n) return { choice, effect: { kind: "read", retroId: retro.id, memoryId: memories[at]!.id } };
    if (at === n) return decidedCount(memories) === n ? { choice, effect: { kind: "submit", retroId: retro.id } } : null;
    return { choice, effect: { kind: "dismiss", retroId: retro.id } };
  }

  if (retro) return retro.stage === "offered" && key === "return" && canStart(retro, notes) ? { choice, effect: { kind: "start", retroId: retro.id } } : null;

  const tasks = anyTasks(band, choice.filter);
  if (key === "up" || key === "down") {
    const to = Math.min(choice.anyAt, Math.max(0, tasks.length - 1)) + (key === "up" ? -1 : 1);
    return to < 0 || to >= tasks.length ? null : same({ ...choice, anyAt: to });
  }
  const task = tasks[Math.min(choice.anyAt, Math.max(0, tasks.length - 1))];
  return task && anyBlocked(task, notes) === null ? { choice, effect: { kind: "startAny", taskId: task.taskId } } : null;
}

/** The keys a band takes: the arrows, and Enter on its own row. */
const BAND_KEYS: Readonly<Record<string, BandKey>> = { left: "left", right: "right", up: "up", down: "down", return: "return" };

/** A key pressed at the prompt, as `ui.key` carries it. */
export interface PromptKeyLike {
  key: string;
  ctrl?: true;
  shift?: true;
  meta?: true;
}

/**
 * The band key the prompt lends for this press, or null when the prompt keeps it: only a plain arrow or Enter,
 * only while the prompt is empty. Letters, modified keys and Esc are always the prompt's. Whether the band then
 * has a use for the key is `keyChange`'s answer.
 */
export function promptLends(key: PromptKeyLike, promptText: string): BandKey | null {
  if (key.ctrl || key.meta || key.shift || promptText !== "") return null;
  return BAND_KEYS[key.key] ?? null;
}

/** What a key does while the focus ring is on one of the band's rows: Esc closes the band, an arrow moves, Enter is the focused Button's own. */
export function ringKeyAction(key: string): { kind: "close" } | { kind: "move"; key: BandKey } | null {
  if (key === "escape") return { kind: "close" };
  const band = BAND_KEYS[key];
  return band && band !== "return" ? { kind: "move", key: band } : null;
}

export function moveTab(choice: RetroBandChoice, band: HomeDispatchRetroBand, by: -1 | 1): RetroBandChoice | null {
  const ids = tabIds(band);
  const at = ids.indexOf(selectedId(choice, band)) + by;
  if (at < 0 || at >= ids.length) return null;
  return { ...choice, selected: ids[at]! };
}

export const pickTab = (choice: RetroBandChoice, id: string): RetroBandChoice => ({ ...choice, selected: id });

export const pickMemory = (choice: RetroBandChoice, retroId: string, at: number): RetroBandChoice => ({ ...choice, memoryAt: { ...choice.memoryAt, [retroId]: at } });

/** The list cursor after a decision: the next memory still undecided, else Submit. */
function toNextUndecided(choice: RetroBandChoice, retro: HomeDispatchRetroBandRetro): RetroBandChoice {
  if (!retro.review) return choice;
  const memories = memoriesOf(retro.review.form, heldFor(choice, retro));
  const open = memories.findIndex((memory) => !isDecided(memory));
  return pickMemory(choice, retro.id, open < 0 ? memories.length : open);
}

function withAnswer(choice: RetroBandChoice, retro: HomeDispatchRetroBandRetro, memoryId: string, answer: MemoryAnswer | null): RetroBandChoice {
  if (!retro.review) return choice;
  const key = answerKey(retro.review.reviewId, retro.review.form.revisionHash);
  const held = { ...choice.answers[key] };
  if (answer) held[memoryId] = answer;
  else delete held[memoryId];
  // Only this review's version is kept: a version the daemon revised away is not held on.
  const prefix = `${retro.review.reviewId}@`;
  const others = Object.fromEntries(Object.entries(choice.answers).filter(([k]) => !k.startsWith(prefix)));
  return { ...choice, answers: { ...others, [key]: held } };
}

/** Records Commit or Skip and selects the next undecided memory (or Submit). */
export function decide(choice: RetroBandChoice, retro: HomeDispatchRetroBandRetro, memoryId: string, decision: "commit" | "skip"): RetroBandChoice {
  return toNextUndecided(withAnswer(choice, retro, memoryId, { decision, text: null, via: null }), retro);
}

/** The person's words replace the proposal; empty words undo a rewrite. Then the next undecided memory is selected. */
export function rewrite(choice: RetroBandChoice, retro: HomeDispatchRetroBandRetro, memoryId: string, words: string, via: string): RetroBandChoice {
  const text = plainBlock(words);
  return toNextUndecided(withAnswer(choice, retro, memoryId, text ? { decision: "rewrite", text, via } : null), retro);
}

/** Drops what was held for a review once it is sent, dismissed or gone. */
export function forgetReview(choice: RetroBandChoice, reviewId: string): RetroBandChoice {
  const prefix = `${reviewId}@`;
  return { ...choice, answers: Object.fromEntries(Object.entries(choice.answers).filter(([k]) => !k.startsWith(prefix))) };
}

// ── the command ────────────────────────────────────────────────────────────

/** What `/mission-control-retros` was asked: show or hide the band, or open it with `history N` finished retros. */
export type RetroCommand = { kind: "toggle" } | { kind: "history"; count: number } | { kind: "invalid" };

export const RETRO_COMMAND_USAGE = `Usage: /mission-control-retros [history N], N from 0 to ${RETRO_BAND_HISTORY_MAX}`;

export function parseRetroCommand(args: string): RetroCommand {
  const words = args.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { kind: "toggle" };
  if (words.length !== 2 || words[0]!.toLowerCase() !== "history" || !/^\d+$/.test(words[1]!)) return { kind: "invalid" };
  const count = Number(words[1]);
  return count <= RETRO_BAND_HISTORY_MAX ? { kind: "history", count } : { kind: "invalid" };
}

// ── the editor ─────────────────────────────────────────────────────────────

/** Everything after this line in the editor file is for reading only. */
export const EDITOR_FOOTER = "<!-- ── Not written: everything below is for reading only ──";

/** The Markdown a memory opens as in $EDITOR: the title, the text it would write, and a read-only footer. */
export function editorFile(about: { task: string; worker: string }, memory: Memory): string {
  return [
    `# ${memory.title}`,
    "",
    textOf(memory),
    "",
    EDITOR_FOOTER,
    "",
    ...(memory.evidence ? [`Evidence  ${memory.evidence.replace(/\s*\n\s*/g, " ")}`] : []),
    `Writes    ${memory.file}`,
    `Retro     ${plain(about.task)} (${plain(about.worker)})`,
    "",
    "Change the text above this comment and save to make it your rewrite.",
    "Quit without saving to leave the memory as proposed.",
    "-->",
    "",
  ].join("\n");
}

/** The memory text the editor came back with: what sits between the title and the footer. */
export function editorText(file: string): string {
  const above = file.split(EDITOR_FOOTER)[0] ?? "";
  return above.replace(/^\s*#[^\n]*\n/, "").trim();
}

/** The editors looked for on the PATH, in order, when neither $VISUAL nor $EDITOR names one, as ctrl+g falls back. */
export const FALLBACK_EDITORS = ["nvim", "vim", "vi", "nano"] as const;

/** The editor the band would hand the terminal to, and how it was found. */
export interface EditorStatus {
  command: string[] | null;
  via: string;
  /** Set once the terminal refused to be lent: the line pointing at Edit here. */
  noHandoff: string | null;
}

export const NOT_LOOKED_UP: EditorStatus = { command: null, via: "not looked up yet", noHandoff: null };

/**
 * The editor ctrl+g would open: $VISUAL, then $EDITOR, then the first fallback on the PATH. `exists`
 * walks the PATH one file at a time (`$.fs.stat`), so no shell runs just to find it.
 */
export async function resolveEditor(env: { visual: string | undefined; editor: string | undefined; path: string | undefined }, exists: (path: string) => Promise<boolean>): Promise<EditorStatus> {
  const visual = (env.visual ?? "").trim();
  if (visual) return { command: visual.split(/\s+/), via: "$VISUAL", noHandoff: null };
  const editor = (env.editor ?? "").trim();
  if (editor) return { command: editor.split(/\s+/), via: "$EDITOR", noHandoff: null };
  const dirs = (env.path ?? "").split(":").filter(Boolean);
  for (const name of FALLBACK_EDITORS) {
    for (const dir of dirs) {
      const candidate = `${dir.replace(/\/$/, "")}/${name}`;
      if (await exists(candidate)) return { command: [candidate], via: "found on PATH", noHandoff: null };
    }
  }
  return { command: null, via: "No editor found: $VISUAL and $EDITOR are unset and none of nvim, vim, vi or nano is on the PATH.", noHandoff: null };
}

export const editorName = (command: readonly string[] | null): string | null => command?.[0]?.split("/").at(-1) ?? null;

/** The editor the reader offers, or null with the reason it is not offered. */
export function editorOffer(status: EditorStatus, surfaceHasTerminal: boolean): { editor: string | null; why: string | null } {
  if (!status.command) return { editor: null, why: status.via };
  if (!surfaceHasTerminal) return { editor: null, why: "This surface has no terminal to lend an editor, so the memory reads here. Edit here instead." };
  if (status.noHandoff) return { editor: null, why: status.noHandoff };
  return { editor: editorName(status.command), why: null };
}

/** Whether a refusal to run the editor was the terminal declining to be lent. */
export const isTerminalRefusal = (reason: string): boolean => /terminal/i.test(reason);

// ── words ──────────────────────────────────────────────────────────────────

/** What starting a retro did, in plain words for the note under its tab. */
export function startLine(title: string, result: HomeDispatchRetroResult): string {
  const name = plain(title);
  const task = result.task ? plain(result.task.title) : null;
  switch (result.outcome) {
    case "sent":
      return `The retro was typed into ${name}'s session.`;
    case "filed":
      return task ? `The retro was filed as a task: ${task}.` : "The retro was filed as a task.";
    case "started":
      return task ? `A retro session started at once: ${task}.` : "A retro session started at once.";
    case "queued":
      return task ? `The retro is queued: ${task}.` : "The retro is queued.";
    case undefined:
      return plain(result.message);
  }
}

/** Why a retro could not be asked for at all: the daemon is older than this mod. */
export const RETRO_DAEMON_OLDER = "This Mission Control is older than this mod and cannot run a retro. Update Mission Control, then try again.";
