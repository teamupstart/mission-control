import { atom, read, update } from "claude-code";
import type { EngineInterface, RenderElement, UiFocusOrigin } from "claude-code";
import type { HomeDispatchInbox, HomeDispatchReceipt, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { HOME_DISPATCH_ALREADY_SETTLED } from "@shared/home-dispatch-inbox.ts";
import { RETRO_BAND_HISTORY_DEFAULT, type HomeDispatchRetroBand, type HomeDispatchRetroBandRetro } from "@shared/home-dispatch-retro-band.ts";
import { fetchRetroBand, postRetro, type DaemonResult } from "../../mod/client.ts";
import { refusalText } from "../../mod/pane/controller.ts";
import { plain } from "../../mod/pane/text.ts";
import { exclusively } from "./band-lock.ts";
import { sentLine, settledLine } from "./answer-dialog-model.ts";
import { onePressOn } from "./inbox-pane.ts";
import type { DaemonFetcher } from "./daemon.ts";
import { answersToSend } from "./inbox-form.ts";
import type { InboxAnswerRequest } from "./inbox-controller.ts";
import { registrationFailedLine } from "./launcher-command.ts";
import { RETRO_BAND_KEY, drawRetroBand, focusKeyFor, type RetroBandActions, type RetroBandElements } from "./retro-band-draw.ts";
import {
  CLOSED_CHOICE,
  EMPTY_BAND,
  NOT_LOOKED_UP,
  RETRO_COMMAND_USAGE,
  RETRO_DAEMON_OLDER,
  anyBlocked,
  answerKey,
  canStart,
  decide,
  decidedCount,
  editorFile,
  editorName,
  editorOffer,
  editorText,
  forgetReview,
  formAnswersOf,
  heldFor,
  isTerminalRefusal,
  keyChange,
  memoriesOf,
  parseRetroCommand,
  pickMemory,
  promptLends,
  pickTab,
  resolveEditor,
  rewrite,
  ringKeyAction,
  startLine,
  textOf,
  type BandKey,
  type Effect,
  type PromptKeyLike,
  type RetroBandChoice,
  type StartNote,
} from "./retro-band-model.ts";
import { RETRO_READER_PANE, drawRetroReader, type RetroReaderElements } from "./retro-reader-draw.ts";

/**
 * The retro band (`/mission-control-retros [history N]`): an on-demand band above the prompt that gives
 * each retro worth running, under way or lately finished a tab, shows the loop it is in (Started,
 * Drafting, Needs your review, Committing, Done), and answers a memory review in place: Enter on a memory
 * opens it in a reader pane beside the chat, and Submit sends every decision as one answer. It is part
 * of Headless mode and rides its preview flag, and it polls the daemon only while it is open. Nothing
 * opens by itself.
 *
 * Its own row of keys: ←/→ retro, ↑/↓ and Enter in the list, Esc close, on the band once the ring is on it
 * (Claude Code's `abovePrompt:focus` chord or a click), and the arrows and Enter at an empty prompt, where
 * the band takes a key only when it does something.
 *
 * Everything a drawing reads lives in `$.state`, so a hot reload keeps it; the module holds only the
 * session's wiring and what is in flight. What is drawn is `retro-band-draw.ts` and `retro-reader-draw.ts`,
 * what a key means `retro-band-model.ts`.
 */

export const RETRO_BAND_COMMAND = {
  name: "mission-control-retros",
  description: "Show or hide Mission Control's retros above the prompt",
  argumentHint: "[history N]",
} as const;

/** `/mission-retro` opens the same band, so what was typed for the old pane picker still works. */
export const RETRO_ALIAS_COMMAND = {
  name: "mission-retro",
  description: "Open Mission Control's retro band above the prompt",
  // The pane this command used to draw was the terminal's; the alias keeps its place.
  isTerminalOnly: true,
} as const;

export const RETRO_BAND_FLAG_OFF = "Mission Control's retro band is part of Headless mode, a preview that is turned off. Turn on Headless mode in Mission Control under Settings > Feature flags, then try again.";
export const RETRO_BAND_UNAVAILABLE = "Mission Control's retro band needs an interactive session.";
export const retroBandOpened = (history: number): string =>
  `Retro band open${history === RETRO_BAND_HISTORY_DEFAULT ? "" : `, with the last ${history} finished retro${history === 1 ? "" : "s"}`}. ←/→ retro · ↑/↓ choose · ⏎ read or start at an empty prompt.`;
export const RETRO_BAND_CLOSED = "Retro band closed.";

const POLL_MS = 3_000;

const choiceAtom = atom({ plugin: "mission-controller", key: "retro-band" } as const, CLOSED_CHOICE, { shape: "retro-band-1" });

interface RetroData {
  band: HomeDispatchRetroBand;
  loaded: boolean;
  problem: string | null;
  now: number;
  notes: Record<string, StartNote>;
}
const NO_DATA: RetroData = { band: EMPTY_BAND, loaded: false, problem: null, now: 0, notes: {} };
const dataAtom = atom({ plugin: "mission-controller", key: "retro-band-data" } as const, NO_DATA, { shape: "retro-band-data-1" });

interface ReaderState {
  retroId: string;
  memoryId: string;
  editing: boolean;
  note: string | null;
}
const readerAtom = atom({ plugin: "mission-controller", key: "retro-reader" } as const, null as ReaderState | null, { shape: "retro-reader-1" });
const editorAtom = atom({ plugin: "mission-controller", key: "retro-editor" } as const, NOT_LOOKED_UP, { shape: "retro-editor-1" });

interface RetroBandSession {
  fetcher: DaemonFetcher;
  sessionId: string;
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
  /** `POST /dispatch/answers` for this session, the one answer client the pane and the answer dialog share. */
  answer: (request: InboxAnswerRequest) => Promise<DaemonResult<HomeDispatchReceipt>>;
}

let session: RetroBandSession | null = null;
let poller: { cancel(): void } | null = null;
let ticker: { cancel(): void } | null = null;
let inFlight = false;
/** A choice changed while a poll was out: one more poll follows it, so the choice is not drawn stale until the next tick. */
let again = false;
/** Whether the band's ring is on one of the band's own rows, which `ui.focus` reports and a key on the band reads. */
let ringOnBand = false;
/** What was typed in the reader's editor and not used yet, by retro and memory, under one-press shortcuts. */
const rewriteDrafts = new Map<string, string>();
/** Scoped to the review's revision, as held answers are: a revised memory never opens on the old one's words. */
const draftKey = (retro: HomeDispatchRetroBandRetro, memoryId: string): string =>
  `${retro.review ? answerKey(retro.review.reviewId, retro.review.form.revisionHash) : retro.id}:${memoryId}`;
/** Whether this surface can hand a child the terminal: only the terminal can, and not every terminal session. */
let surfaceHasTerminal = false;
/** The retros and tasks a start is on its way for, and the reviews being sent: a second press is not a second send. */
const sending = new Set<string>();
/** What the banner's `r Retros N` counts, read from the inbox the banner already polls, so it needs no poll of its own. */
let waiting = 0;

/**
 * Binds the band to the session being registered, and nothing more: it calls the daemon only once that
 * session is registered (`retroBandRegistered`). A band left open by a hot reload or a `/clear` resumes then.
 */
export function startRetroBand(next: RetroBandSession): void {
  session = next;
}

export function stopRetroBand(): void {
  poller?.cancel();
  ticker?.cancel();
  poller = null;
  ticker = null;
  session = null;
  ringOnBand = false;
  again = false;
  waiting = 0;
  sending.clear();
}

/** Every registration answer: Headless mode turned off while the band is open closes it; an answer of ok with the band open and not polling resumes it. */
export async function retroBandRegistered($: EngineInterface, answer: DaemonResult<HomeSessionRegistrationAnswer>): Promise<void> {
  if (answer.kind === "off") {
    if ((await read($, choiceAtom)).isOpen) await setOpen($, false);
    return;
  }
  if (answer.kind !== "ok" || poller || !session || !(await read($, choiceAtom)).isOpen) return;
  startTimers($);
  void refresh($);
}

/** An inbox the banner's poll read: retro reviews waiting plus retros worth running, which the banner's button counts. */
export function retroBandRead(inbox: HomeDispatchInbox): void {
  waiting = inbox.items.filter((item) => item.pending?.retroReview === true || item.retro !== undefined).length;
}

/** What the banner's `r Retros N` shows. */
export const retroBandCount = (): number => waiting;

/** Whether the band can open in this session: Headless mode registered it, so the banner offers Retros. */
export const retroBandAvailable = (): boolean => session !== null;

function problemOf(result: Exclude<DaemonResult<unknown>, { kind: "ok" }>): string {
  switch (result.kind) {
    case "off": return RETRO_BAND_FLAG_OFF;
    case "down": return "Mission Control is not answering.";
    case "unauthorized": return "Mission Control refused this session's token.";
    case "error": return plain(result.message ?? `Mission Control answered ${result.status}.`);
  }
}

async function refresh($: EngineInterface): Promise<void> {
  const current = session;
  if (!current) return;
  if (inFlight) {
    again = true;
    return;
  }
  inFlight = true;
  try {
    const { isOpen, history } = await read($, choiceAtom);
    if (session !== current || !isOpen) return;
    const listed = await fetchRetroBand(current.fetcher, { repoRoot: null, sessionId: current.sessionId, history });
    // The band may have moved to another session, or closed, while the daemon answered: that answer is not this band's.
    if (session !== current || !(await read($, choiceAtom)).isOpen) return;
    if (listed.kind !== "ok") {
      await update($, dataAtom, (data) => ({ ...data, problem: problemOf(listed) }));
      if (listed.kind === "off") await setOpen($, false);
      return;
    }
    const now = await $.clock.now();
    await update($, dataAtom, (data) => ({ ...data, band: listed.value, loaded: true, problem: null, now }));
    // A review no longer waiting takes its held decisions with it, so nothing held outlives the version it was made against.
    const live = new Set(listed.value.retros.flatMap((retro) => (retro.review ? [answerKey(retro.review.reviewId, retro.review.form.revisionHash)] : [])));
    await update($, choiceAtom, (choice) => {
      const kept = Object.entries(choice.answers).filter(([key]) => live.has(key));
      return kept.length === Object.keys(choice.answers).length ? choice : { ...choice, answers: Object.fromEntries(kept) };
    });
  } finally {
    inFlight = false;
    $.ui.invalidate("ui.render");
    if (again) {
      again = false;
      void refresh($);
    }
  }
}

async function setOpen($: EngineInterface, isOpen: boolean, history?: number): Promise<void> {
  await update($, choiceAtom, (choice) => (isOpen ? { ...choice, isOpen, history: history ?? choice.history } : { ...CLOSED_CHOICE, answers: choice.answers, ...(onePressOn() ? { filter: choice.filter } : {}) }));
  poller?.cancel();
  ticker?.cancel();
  poller = null;
  ticker = null;
  ringOnBand = false;
  if (!isOpen) {
    await closeReader($);
    $.ui.invalidate("ui.render");
    return;
  }
  const editor = await resolveEditorNow($).catch(() => NOT_LOOKED_UP);
  await update($, editorAtom, () => editor);
  startTimers($);
  await refresh($);
}

/** Polls every few seconds while the band is open, and ticks each second so the time spent in a step moves. The caller fetches the first time. */
function startTimers($: EngineInterface): void {
  poller?.cancel();
  ticker?.cancel();
  poller = $.clock.every(POLL_MS, () => void refresh($));
  ticker = $.clock.every(1_000, () => void tick($));
}

async function tick($: EngineInterface): Promise<void> {
  const { band } = await read($, dataAtom);
  if (!band.retros.some((retro) => retro.stage === "started" || retro.stage === "drafting" || retro.stage === "committing")) return;
  const now = await $.clock.now();
  await update($, dataAtom, (data) => ({ ...data, now }));
  $.ui.invalidate("ui.render");
}

export async function retroBandOpen($: EngineInterface): Promise<boolean> {
  return (await read($, choiceAtom)).isOpen;
}

/** Closes the band, as `/mission-control-workflows` does before it opens: one band is above the prompt at a time. */
export async function closeRetroBand($: EngineInterface): Promise<void> {
  if ((await read($, choiceAtom)).isOpen) await setOpen($, false);
}

/**
 * `/mission-control-retros [history N]`: alone it shows or hides the band, with the default history; with
 * `history N` it opens the band, or keeps it open, listing that many finished retros for this open.
 * Headless mode is read fresh from a registration, because flags apply live; turned off, it says so
 * plainly and opens nothing. `beforeOpen` closes the workflow band, which shares the space above the prompt.
 */
export function toggleRetroBand($: EngineInterface, args: string, beforeOpen: () => Promise<void>): Promise<{ text: string; exitCode?: number }> {
  return exclusively(() => toggleRetroBandNow($, args, beforeOpen));
}

async function toggleRetroBandNow($: EngineInterface, args: string, beforeOpen: () => Promise<void>): Promise<{ text: string; exitCode?: number }> {
  const command = parseRetroCommand(args);
  if (command.kind === "invalid") return { text: RETRO_COMMAND_USAGE, exitCode: 2 };
  const current = session;
  if (!current) return { text: RETRO_BAND_UNAVAILABLE, exitCode: 1 };
  if (command.kind === "toggle" && (await read($, choiceAtom)).isOpen) {
    await setOpen($, false);
    return { text: RETRO_BAND_CLOSED };
  }
  const answer = await current.register();
  if (answer.kind !== "ok") return { text: answer.kind === "off" ? RETRO_BAND_FLAG_OFF : registrationFailedLine(answer), exitCode: 1 };
  await beforeOpen();
  const history = command.kind === "history" ? command.count : RETRO_BAND_HISTORY_DEFAULT;
  await setOpen($, true, history);
  return { text: retroBandOpened(history) };
}

/** `/mission-retro`: opens the band (never closes it), so the old command still lands on the retros. */
export async function openRetroBand($: EngineInterface, beforeOpen: () => Promise<void>): Promise<{ text: string; exitCode?: number }> {
  return exclusively(async () => {
    if (!session) return { text: RETRO_BAND_UNAVAILABLE, exitCode: 1 };
    const choice = await read($, choiceAtom);
    if (choice.isOpen) return { text: retroBandOpened(choice.history) };
    return toggleRetroBandNow($, "", beforeOpen);
  });
}

// ── the editor ─────────────────────────────────────────────────────────────

/** The editor ctrl+g would open. Each name is a literal so `claude plugin validate` can list the environment the mod reads. */
async function resolveEditorNow($: EngineInterface) {
  const [visual, editor, path] = await Promise.all([$.env.get("VISUAL"), $.env.get("EDITOR"), $.env.get("PATH")]);
  return resolveEditor({ visual, editor, path }, async (candidate) => (await $.fs.stat(candidate).catch(() => null)) !== null);
}

/** Where the memory file goes: this mod's own data folder, else the temp folder. */
async function scratchFolder($: EngineInterface): Promise<string> {
  const data = await $.process.hookEnv().then((env) => env.CLAUDE_PLUGIN_DATA).catch(() => undefined);
  return (data ?? (await $.env.get("TMPDIR")) ?? "/tmp").replace(/\/$/, "");
}

async function noteOnReader($: EngineInterface, note: string): Promise<void> {
  await update($, readerAtom, (reader) => (reader ? { ...reader, note } : reader));
}

const safeName = (text: string): string => text.replace(/[^\w.-]/g, "_");
/** Counts the editor opens of this mod, so a scratch file is never shared by two opens of the same memory. */
let editorRuns = 0;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The retro and memory the reader has open, or null. */
async function readerSubject($: EngineInterface) {
  const [reader, data, choice] = await Promise.all([read($, readerAtom), read($, dataAtom), read($, choiceAtom)]);
  const retro = reader ? data.band.retros.find((candidate) => candidate.id === reader.retroId) : undefined;
  if (!reader || !retro?.review) return null;
  const memories = memoriesOf(retro.review.form, heldFor(choice, retro));
  const index = memories.findIndex((memory) => memory.id === reader.memoryId);
  return index < 0 ? null : { reader, retro, memories, index, memory: memories[index]! };
}

/** Opens the reader's memory in the editor, over the whole screen as ctrl+g does; text saved above the footer becomes the rewrite. */
async function openInEditor($: EngineInterface): Promise<void> {
  const subject = await readerSubject($);
  const status = await read($, editorAtom);
  if (!subject || !status.command) return;
  const { retro, memory } = subject;
  const name = editorName(status.command)!;
  let path = "";
  try {
    // Named for this session as well, so two sessions rewriting the same memory never share a file.
    path = `${await scratchFolder($)}/retro-memory-${safeName(session?.sessionId ?? "session")}-${safeName(memory.id)}-${(editorRuns += 1)}.md`;
    await $.fs.write(path, editorFile({ task: retro.title, worker: retro.worker }, memory));
  } catch (error) {
    return noteOnReader($, `Could not write the memory file for ${name}: ${messageOf(error)}`);
  }
  const removeFile = () => $.fs.remove(path).catch(() => undefined);
  let run;
  try {
    run = await $.process.run([...status.command, path], { terminal: true });
  } catch (error) {
    await removeFile();
    const reason = messageOf(error);
    // A session with no terminal of its own (a daemon-hosted one, the desktop app) cannot lend it: stop offering the editor.
    if (isTerminalRefusal(reason)) {
      const line = `${name} cannot take over this session's terminal, so memories read here. Edit here instead.`;
      await update($, editorAtom, (current) => ({ ...current, noHandoff: line }));
      return noteOnReader($, line);
    }
    return noteOnReader($, `Opening ${name} was refused: ${reason}`);
  }
  if (run.exitCode !== 0) {
    await removeFile();
    return noteOnReader($, `${name} exited with ${run.exitCode}. The memory is unchanged.`);
  }
  // Read once, then the file goes: the scratch folder keeps no copy of a memory the person did not commit.
  // A file that cannot be read is kept, and named, so what was typed in the editor is not lost.
  let saved: string;
  try {
    saved = await $.fs.read(path);
  } catch (error) {
    return noteOnReader($, `Could not read what you saved in ${name}: ${messageOf(error)}. The file is kept at ${path}.`);
  }
  const words = editorText(saved);
  await removeFile();
  if (!words || words === textOf(memory).trim()) return noteOnReader($, `Closed ${name} without changes.`);
  rewriteDrafts.delete(draftKey(retro, memory.id));
  await update($, choiceAtom, (choice) => rewrite(choice, retro, memory.id, words, name));
  $.ui.toast(`Rewritten from ${name}: "${memory.title}"`);
  await closeReader($);
}

// ── the reader pane ────────────────────────────────────────────────────────

/** Opens a memory in the reader beside the chat, and selects its row in the band's list. */
async function openReader($: EngineInterface, retroId: string, memoryId: string): Promise<void> {
  const [data, choice] = await Promise.all([read($, dataAtom), read($, choiceAtom)]);
  const retro = data.band.retros.find((candidate) => candidate.id === retroId);
  if (!retro?.review) return;
  const at = memoriesOf(retro.review.form, heldFor(choice, retro)).findIndex((memory) => memory.id === memoryId);
  if (at < 0) return;
  await update($, choiceAtom, (current) => pickMemory(current, retroId, at));
  await update($, readerAtom, () => ({ retroId, memoryId, editing: false, note: null }));
  const opened = await $.ui.open({ id: RETRO_READER_PANE, title: "Retro memory", focus: true, closeOnEscape: true });
  if (!opened.isPlaced) $.ui.log(`mission-controller retro band: the reader is waiting to be placed (${opened.reason})`, { to: "debug" });
  $.ui.invalidate("ui.render");
}

async function closeReader($: EngineInterface): Promise<void> {
  if ((await read($, readerAtom)) === null) return;
  await update($, readerAtom, () => null);
  await $.ui.close({ id: RETRO_READER_PANE }).catch(() => undefined);
  $.ui.invalidate("ui.render");
}

/** Whether a memory is open in the reader. */
export async function retroReaderUp($: EngineInterface): Promise<boolean> {
  return (await read($, readerAtom)) !== null;
}

/** Esc under one-press shortcuts: out of the editor, keeping what was typed, and then out of the reader. */
export async function retroReaderStepBack($: EngineInterface): Promise<void> {
  const reader = await read($, readerAtom);
  if (!reader) return;
  if (!reader.editing) return closeReader($);
  await update($, readerAtom, (current) => (current ? { ...current, editing: false } : current));
  $.ui.invalidate("ui.render");
}

/** Esc or the pane's own close empties the reader, so the band stops marking the row. */
export async function retroReaderClosed($: EngineInterface): Promise<void> {
  await update($, readerAtom, () => null).catch(() => undefined);
  $.ui.invalidate("ui.render");
}

// ── what a press does ──────────────────────────────────────────────────────

async function setNote($: EngineInterface, id: string, note: StartNote | null): Promise<void> {
  await update($, dataAtom, (data) => {
    const notes = { ...data.notes };
    if (note) notes[id] = note;
    else delete notes[id];
    return { ...data, notes };
  });
  $.ui.invalidate("ui.render");
}

/**
 * Starts a retro now: for a retro the daemon offered, or for any finished task. The daemon decides what
 * happens (typed into a live worker, or a new retro session at once, `startNow`); a refusal says why, and
 * one that left the text in the worker's prompt box offers no second start.
 */
async function startRetro($: EngineInterface, taskId: string, title: string): Promise<void> {
  const current = session;
  if (!current || sending.has(taskId)) return;
  sending.add(taskId);
  try {
    await setNote($, taskId, null);
    const result = await postRetro(current.fetcher, taskId, { startNow: true });
    if (session !== current) return;
    if (result.kind === "off") {
      $.ui.toast(RETRO_BAND_FLAG_OFF);
      return await setOpen($, false);
    }
    if (result.kind !== "ok") {
      const text = result.kind === "error" && result.status === 404 ? RETRO_DAEMON_OLDER : refusalText(result, [taskId]);
      return await setNote($, taskId, { tone: "error", text, sticky: false });
    }
    if (!result.value.ok) return await setNote($, taskId, { tone: "error", text: plain(result.value.message), sticky: result.value.pasted === true });
    await setNote($, taskId, { tone: "ok", text: startLine(title, result.value), sticky: false });
    // The retro is a tab of its own now: follow it, and read the daemon again so its stage shows without waiting for the poll.
    await update($, choiceAtom, (choice) => pickTab(choice, taskId));
    void refresh($);
  } finally {
    sending.delete(taskId);
  }
}

/**
 * Sends every decision of a review as ONE answer, or dismisses the review, after reading it again: a
 * review answered elsewhere, withdrawn or revised since it was read is refused, with the band saying so
 * and nothing sent.
 */
async function answerReview($: EngineInterface, retroId: string, action: "submit" | "dismiss"): Promise<void> {
  const current = session;
  if (!current || sending.has(`review:${retroId}`)) return;
  const before = (await read($, dataAtom)).band.retros.find((candidate) => candidate.id === retroId);
  const read_ = before?.review;
  if (!before || !read_) return;
  sending.add(`review:${retroId}`);
  try {
    const choice = await read($, choiceAtom);
    const memories = memoriesOf(read_.form, heldFor(choice, before));
    if (action === "submit" && decidedCount(memories) !== memories.length) {
      return await setNote($, retroId, { tone: "error", text: `Decide every memory first: ${memories.length - decidedCount(memories)} left. Nothing was sent.`, sticky: false });
    }
    // The review is read again now, so one answered elsewhere or revised while it was being read sends nothing.
    // When it cannot be read again, the cached answers are not sent: they may no longer match the review.
    if (!(await refreshNow($))) {
      if (session !== current) return;
      return await setNote($, retroId, { tone: "error", text: "Could not read the review again, so nothing was sent. Try again.", sticky: false });
    }
    const live = (await read($, dataAtom)).band.retros.find((candidate) => candidate.id === retroId)?.review;
    const title = plain(before.title);
    if (!live || live.reviewId !== read_.reviewId) {
      await update($, choiceAtom, (c) => forgetReview(c, read_.reviewId));
      return await setNote($, retroId, { tone: "error", text: settledLine(title), sticky: false });
    }
    if (live.form.revisionHash !== read_.form.revisionHash) {
      await closeReader($);
      return await setNote($, retroId, { tone: "error", text: "This review is no longer waiting as you read it. Read it again, then submit. Nothing was sent.", sticky: false });
    }
    const request: InboxAnswerRequest = action === "submit"
      ? { action: "answer_decisions", taskId: live.taskId, reviewId: live.reviewId, revisionHash: live.form.revisionHash, answers: answersToSend(live.form, formAnswersOf(memories)) }
      : { action: "dismiss_decisions", taskId: live.taskId, reviewId: live.reviewId, revisionHash: live.form.revisionHash };
    const result = await current.answer(request);
    if (session !== current) return;
    if (result.kind === "ok") {
      await update($, choiceAtom, (c) => forgetReview(c, live.reviewId));
      await closeReader($);
      await setNote($, retroId, { tone: "ok", text: action === "submit" ? sentLine(plain(before.worker), result.value.sent) : "Review dismissed. Nothing was written.", sticky: false });
      return void refresh($);
    }
    if (result.kind === "error" && result.status === 409 && result.message === HOME_DISPATCH_ALREADY_SETTLED) {
      await update($, choiceAtom, (c) => forgetReview(c, live.reviewId));
      await setNote($, retroId, { tone: "error", text: settledLine(title), sticky: false });
      return void refresh($);
    }
    await setNote($, retroId, { tone: "error", text: refusalText(result, [live.taskId]), sticky: false });
  } finally {
    sending.delete(`review:${retroId}`);
  }
}

/** Reads the daemon now and waits for it, so a decision is checked against the review as it stands. */
async function refreshNow($: EngineInterface): Promise<boolean> {
  const current = session;
  if (!current) return false;
  const { history } = await read($, choiceAtom);
  const listed = await fetchRetroBand(current.fetcher, { repoRoot: null, sessionId: current.sessionId, history });
  if (session !== current || listed.kind !== "ok") return false;
  const now = await $.clock.now();
  await update($, dataAtom, (data) => ({ ...data, band: listed.value, loaded: true, problem: null, now }));
  return true;
}

async function runEffect($: EngineInterface, effect: Effect): Promise<void> {
  const { band, notes } = await read($, dataAtom);
  switch (effect.kind) {
    case "read":
      return openReader($, effect.retroId, effect.memoryId);
    case "start": {
      const retro = band.retros.find((candidate) => candidate.id === effect.retroId);
      // A retro whose text sits unsent in the worker's prompt box is never started a second time, by key or by click.
      if (retro && canStart(retro, notes)) await startRetro($, retro.id, retro.title);
      return;
    }
    case "startAny": {
      const task = band.others.find((candidate) => candidate.taskId === effect.taskId);
      if (task && anyBlocked(task, notes) === null) await startRetro($, task.taskId, task.title);
      return;
    }
    case "submit":
      return answerReview($, effect.retroId, "submit");
    case "dismiss":
      return answerReview($, effect.retroId, "dismiss");
  }
}

function actionsFor($: EngineInterface): RetroBandActions {
  return {
    pickTab: (id) => void update($, choiceAtom, (choice) => pickTab(choice, id)),
    read: (retroId, memoryId) => void runEffect($, { kind: "read", retroId, memoryId }),
    submit: (retroId) => void runEffect($, { kind: "submit", retroId }),
    dismiss: (retroId) => void runEffect($, { kind: "dismiss", retroId }),
    start: (retroId) => void runEffect($, { kind: "start", retroId }),
    filter: (text) => void update($, choiceAtom, (choice) => ({ ...choice, filter: text, anyAt: 0 })),
    startAny: (taskId) => void runEffect($, { kind: "startAny", taskId }),
    clearNote: (id) => void setNote($, id, null),
  };
}

// ── keys ───────────────────────────────────────────────────────────────────

/** Applies a key: the change of choice, then its effect. The change, or null when the key does nothing in the band. */
async function takeKey($: EngineInterface, key: BandKey): Promise<{ choice: RetroBandChoice } | null> {
  const [choice, data] = await Promise.all([read($, choiceAtom), read($, dataAtom)]);
  const result = keyChange(choice, data.band, data.notes, key);
  if (!result) return null;
  await update($, choiceAtom, () => result.choice);
  if (result.effect) void runEffect($, result.effect);
  return { choice: result.choice };
}

/**
 * The band cannot take the keyboard by itself, so while it is open the prompt lends it the keys that do
 * nothing in an empty prompt box: the arrows and Enter. It takes one only when the key does something (a
 * tab, a row, a start, a read); otherwise the key stays the prompt's, so ↑ still recalls history and Enter
 * still submits. Letters and Esc stay the prompt's. True when the band took the key.
 */
export async function retroBandPromptKey($: EngineInterface, e: PromptKeyLike): Promise<boolean> {
  // Not a key a band could take at all: no state is read for it.
  if (promptLends(e, "") === null) return false;
  if (!(await read($, choiceAtom)).isOpen) return false;
  const key = promptLends(e, (await $.prompt.read()).text);
  return key !== null && (await takeKey($, key)) !== null;
}

/** The band's keys while its ring is on one of its rows. Esc closes it; the arrows move, and the ring follows the cursor. True when the band took the key. */
export async function retroBandKey($: EngineInterface, e: { key: string; requestId: string }): Promise<boolean> {
  if (!ringOnBand || !(await read($, choiceAtom)).isOpen) return false;
  // Enter on a focused Button presses it already; the band takes only Esc and the arrows here.
  const action = ringKeyAction(e.key);
  if (!action) return false;
  if (action.kind === "close") {
    await setOpen($, false);
    return true;
  }
  const taken = await takeKey($, action.key);
  if (!taken) return false;
  const data = await read($, dataAtom);
  const target = focusKeyFor(taken.choice, data.band, data.notes);
  if (target) await $.ui.focus({ requestId: e.requestId, key: target }).catch(() => undefined);
  return true;
}

/** Where the ring is, so the band's own keys answer only while it is on the band. */
export function retroBandFocus(element: string | undefined, _origin: UiFocusOrigin): void {
  ringOnBand = element?.startsWith(`${RETRO_BAND_KEY}:`) === true;
}

// ── drawing ────────────────────────────────────────────────────────────────

/** The band, or null while it is closed. */
export async function renderRetroBand($: EngineInterface, ui: RetroBandElements, columns: number, hasTerminal: boolean, chord?: string): Promise<RenderElement | null> {
  surfaceHasTerminal = hasTerminal;
  const choice = await read($, choiceAtom);
  if (!choice.isOpen || !session) return null;
  const [data, reader] = await Promise.all([read($, dataAtom), read($, readerAtom)]);
  const reading = reader ? `${reader.retroId}:${reader.memoryId}` : null;
  // The draw is pure and its elements are the engine's, so what it builds is the engine's element.
  return drawRetroBand(ui, { columns, isFocused: ringOnBand, reading, now: data.now, ...(chord ? { chord } : {}) }, { band: data.band, choice, notes: data.notes, problem: data.problem, loaded: data.loaded }, actionsFor($)) as RenderElement;
}

/** The reader pane beside the chat. A decision or the person's words close it, and the band selects the next undecided memory. */
export async function renderRetroReader($: EngineInterface, ui: RetroReaderElements, rows: number): Promise<RenderElement> {
  const subject = await readerSubject($);
  if (!subject) return ui.Text({ key: "retro-reader:none", dimColor: true, children: "No memory is open. Press ⏎ on one in the retro band." }) as RenderElement;
  const { reader, retro, memory, index, memories } = subject;
  const offer = editorOffer(await read($, editorAtom), surfaceHasTerminal);
  const decided = (change: (choice: RetroBandChoice) => RetroBandChoice) => {
    rewriteDrafts.delete(draftKey(retro, memory.id));
    void update($, choiceAtom, change).then(() => closeReader($));
  };
  const draft = rewriteDrafts.get(draftKey(retro, memory.id));
  return drawRetroReader(ui, { rows, editing: reader.editing, ...(draft === undefined ? {} : { draft }), editor: offer.editor, note: reader.note ?? (offer.editor ? null : offer.why) }, { task: retro.title, index, count: memories.length, memory }, {
    commit: () => decided((choice) => decide(choice, retro, memory.id, "commit")),
    skip: () => decided((choice) => decide(choice, retro, memory.id, "skip")),
    edit: () => void update($, readerAtom, (current) => (current ? { ...current, editing: true, note: null } : current)),
    stopEditing: () => {
      rewriteDrafts.delete(draftKey(retro, memory.id));
      void update($, readerAtom, (current) => (current ? { ...current, editing: false } : current));
    },
    ...(onePressOn() ? { draft: (text: string) => void rewriteDrafts.set(draftKey(retro, memory.id), text) } : {}),
    rewrite: (words) => decided((choice) => rewrite(choice, retro, memory.id, words, "here")),
    openEditor: () => void openInEditor($),
  }) as RenderElement;
}
