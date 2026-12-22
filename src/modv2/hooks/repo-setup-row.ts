import { displayWidth, terminalSafe } from "@shared/display-width.ts";
import type { HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import {
  HOME_REPO_SETUP_CHOICES,
  HomeRepoSetupAnswerSchema,
  REPO_SETUP_QUIET_MS,
  RepoSetupRefusalSchema,
  repoSetupCopy,
  type RepoSetupRegistrationBlock,
} from "@shared/repo-setup.ts";

/**
 * The agent setup row above the prompt (`docs/repo-setup.md`, plan
 * `docs/plans/repo-setup-detection-and-nudge`, section 4.5): the repository's name and what is
 * missing, with Start agent setup, Not now and Never for this repository. Pure: no engine, no
 * daemon, no clock. `repo-setup.ts` keeps the one state and carries out the posts and toasts.
 *
 * The daemon decides whether the row may appear, by sending the registration answer's
 * `repoSetup` block, or, when its setup view was still running at the registration's deadline,
 * `repoSetupPending` and then the block from one read (`POST /dispatch/repo-setup/pending`); this
 * only draws it. The row has one life per process:
 *
 * - `none`: no block has arrived.
 * - `pending`: the registration answered `repoSetupPending`; the one read is on its way. Nothing is
 *   drawn yet.
 * - `waiting`: a block arrived, and the row has not been drawn yet (the start dialog is open).
 * - `shown`: drawn, and drawn again on every render until it leaves.
 * - `gone`: the first prompt, a choice the daemon answered, or a conversation swap, whether or
 *   not a block had arrived by then. Never left in the process, so neither a registration answered
 *   after the first prompt nor a `/clear`, which registers a new session id and may earn a new
 *   block, ever draws it.
 */

export type RepoSetupHomeChoice = (typeof HOME_REPO_SETUP_CHOICES)[number];

export type RepoSetupRowState =
  | { phase: "none" }
  | { phase: "pending" }
  | { phase: "waiting"; block: RepoSetupRegistrationBlock }
  /** `posting` is the choice on its way to the daemon: a second press waits for its answer. */
  | { phase: "shown"; block: RepoSetupRegistrationBlock; posting: RepoSetupHomeChoice | null }
  | { phase: "gone" };

export const ROW_NONE: RepoSetupRowState = { phase: "none" };
export const ROW_GONE: RepoSetupRowState = { phase: "gone" };

/**
 * The keys. The start menu holds `1` to `6`; the banner holds `i`, `l` (the launcher toggle), `a`,
 * `w` and `r`, and two Buttons of one plugin on one hotkey press only the later one, so Not now
 * takes `h`, for its hint "Hide for 7 days", rather than `l`.
 */
export const REPO_SETUP_HOTKEYS: Readonly<Record<RepoSetupHomeChoice, string>> = { start: "s", later: "h", never: "n" };

/** The band keys, stable across redraws. */
export const ROW_KEY = "repo-setup";
export const buttonKey = (choice: RepoSetupHomeChoice): string => `${ROW_KEY}:${choice}`;

export interface RepoSetupRowButton {
  key: string;
  choice: RepoSetupHomeChoice;
  hotkey: string;
  /** The shared copy's label, unchanged, after its key letter; Not now also says how long it lasts. */
  label: string;
}

/** How many days Not now keeps the repository quiet, from the shared contract's quiet period. */
export const QUIET_DAYS = Math.round(REPO_SETUP_QUIET_MS / (24 * 60 * 60 * 1000));

/**
 * Where the three buttons sit: `beside` the line when the band holds the line and all three on one
 * row, else `under` it, all three together. Never some beside and some under, and never a clipped
 * line or a shortened label.
 */
export type RepoSetupRowLayout = "beside" | "under";

export interface RepoSetupRow {
  /** The daemon's line, whole: on a band narrower than it, it wraps rather than being clipped. */
  line: string;
  buttons: RepoSetupRowButton[];
  layout: RepoSetupRowLayout;
  /**
   * The buttons by the flex line they sit on, left to right: one line holding all three wherever
   * they fit side by side, and each new line where the next would not fit beside the last. The row
   * stays one wrapping flex row; the drawing puts a full-width break before each new line, so it
   * wraps exactly here.
   */
  buttonLines: RepoSetupRowButton[][];
}

/** The columns the row's padding takes, one at each side. */
export const ROW_INDENT = 2;
/** The columns between the line and the first button, and between two buttons. */
export const ROW_GAP = 2;
/** The columns a terminal Button draws around its label: `[ label ]`. */
export const BUTTON_CHROME = 4;

/** The columns one button takes on the terminal. */
export const buttonColumns = (label: string): number => displayWidth(label) + BUTTON_CHROME;

/**
 * The buttons packed into lines `width` columns wide, as a wrapping flex row packs them: each one
 * on the current line while it fits beside the last with a gap, else on a new line. A button wider
 * than the band takes a line of its own.
 */
export function packButtons(buttons: readonly RepoSetupRowButton[], width: number): RepoSetupRowButton[][] {
  const lines: RepoSetupRowButton[][] = [];
  let used = 0;
  for (const button of buttons) {
    const need = buttonColumns(button.label);
    const current = lines.at(-1);
    if (current && used + ROW_GAP + need <= width) {
      current.push(button);
      used += ROW_GAP + need;
    } else {
      lines.push([button]);
      used = need;
    }
  }
  return lines;
}

/** The fewest band columns that hold the line and every button side by side. */
export function besideColumns(line: string, labels: readonly string[]): number {
  return ROW_INDENT + displayWidth(line) + labels.reduce((sum, label) => sum + ROW_GAP + buttonColumns(label), 0);
}

/**
 * A registration answer passes here. Only the first block in the process counts: one that arrives
 * after the row was drawn or left (a later registration, a `/clear`) changes nothing. An answer
 * that says `repoSetupPending` instead starts the one read (`rowPendingRead` takes its answer).
 */
export function rowRegistered(state: RepoSetupRowState, answer: Pick<HomeSessionRegistrationAnswer, "repoSetup" | "repoSetupPending">): RepoSetupRowState {
  if (state.phase !== "none") return state;
  if (answer.repoSetup) return { phase: "waiting", block: answer.repoSetup };
  return answer.repoSetupPending === true ? { phase: "pending" } : state;
}

/**
 * The pending read settled: its block draws the row as a registration's would; no block (the view
 * says hide, has not finished, the result is gone, the preview is off, or the read got no answer)
 * ends the row's life, since the read is made once. A row that left meanwhile (the first prompt, a
 * conversation swap) stays gone.
 *
 * Known limitation: a view still running after the read's wait (about 3.5 s from registration in
 * all) also answers no block, which this cannot tell from hide, so that session shows no row. The
 * daemon-side fix (the read waits for the view to finish) needs no change here.
 */
export function rowPendingRead(state: RepoSetupRowState, block: RepoSetupRegistrationBlock | null): RepoSetupRowState {
  if (state.phase !== "pending") return state;
  return block ? { phase: "waiting", block } : ROW_GONE;
}

/**
 * A render: the row to draw, or `null`, and the state after it. Nothing is drawn while the start
 * dialog is open; the first render after it closes draws the row and marks it shown, and every
 * later one draws it again until it leaves.
 */
export function rowOnRender(state: RepoSetupRowState, view: { dialogOpen: boolean; columns: number }): { state: RepoSetupRowState; row: RepoSetupRow | null } {
  if (state.phase !== "waiting" && state.phase !== "shown") return { state, row: null };
  if (view.dialogOpen) return { state, row: null };
  const next: RepoSetupRowState = state.phase === "waiting" ? { phase: "shown", block: state.block, posting: null } : state;
  return { state: next, row: repoSetupRowModel(state.block, view.columns) };
}

/** The row for a block on a band `columns` wide: the line whole, and the buttons beside or under it. */
export function repoSetupRowModel(block: RepoSetupRegistrationBlock, columns: number): RepoSetupRow {
  const copy = repoSetupCopy({ repoName: block.repoName, reasons: block.reasons });
  // The dashboard puts the quiet period in Not now's tooltip (`laterHint`); a terminal row has no
  // tooltip, so it rides on the label.
  const labels: Record<RepoSetupHomeChoice, string> = { start: copy.start, later: `${copy.later} (${QUIET_DAYS} days)`, never: copy.never };
  const line = safeLine(block.line);
  const buttons = HOME_REPO_SETUP_CHOICES.map((choice) => ({
    key: buttonKey(choice),
    choice,
    hotkey: REPO_SETUP_HOTKEYS[choice],
    label: `${REPO_SETUP_HOTKEYS[choice]} ${labels[choice]}`,
  }));
  const layout: RepoSetupRowLayout = columns >= besideColumns(line, buttons.map((b) => b.label)) ? "beside" : "under";
  const buttonLines = layout === "beside" ? [buttons] : packButtons(buttons, columns - ROW_INDENT);
  return { line, buttons, layout, buttonLines };
}

/**
 * The daemon's line as drawn. It arrives over the wire, so anything a terminal would act on is
 * written out visibly first, as the daemon already does, and it measures what it draws. Nothing is
 * clipped: the daemon already keeps it within 72 columns, and a narrower band wraps it.
 */
export function safeLine(line: string): string {
  return terminalSafe(line);
}

/**
 * The person sent a prompt, or the conversation was swapped: the row leaves for the process. With
 * no block yet (the registration still on its way), it is gone before it came, because the block
 * is an offer for before the first prompt.
 */
export function rowEnded(_state: RepoSetupRowState): RepoSetupRowState {
  return ROW_GONE;
}

/** A key pressed on the row: the choice to post, or `null` when nothing is drawn or a post is under way. */
export function rowPressed(state: RepoSetupRowState, choice: RepoSetupHomeChoice): { state: RepoSetupRowState; post: RepoSetupHomeChoice | null } {
  if (state.phase !== "shown" || state.posting !== null) return { state, post: null };
  return { state: { ...state, posting: choice }, post: choice };
}

/**
 * How a post ended, as `readRepoSetupReply` reads it. `answered` (200, or a 409 or 503 refusal,
 * each with its receipt) and `off` (the preview was turned off) end the row; `failed` leaves it for
 * another press.
 */
export type RepoSetupReply =
  | { kind: "answered"; receipt: string }
  | { kind: "off"; line: string }
  | { kind: "failed"; line: string };

/** A post settled: the row leaves on an answer, and stays for another press on a failure. */
export function rowSettled(state: RepoSetupRowState, reply: RepoSetupReply): RepoSetupRowState {
  if (reply.kind !== "failed") return state.phase === "none" ? state : ROW_GONE;
  return state.phase === "shown" ? { ...state, posting: null } : state;
}

/** The line when the preview is off by the time a key is pressed: the daemon answered, so the row leaves. */
export const REPO_SETUP_OFF_LINE = "Agent setup prompts are turned off in Mission Control (Settings > Feature flags), so nothing was changed.";

/**
 * The toast for a choice the daemon refused without a receipt (a 4xx: a refused token, a session it
 * does not know): it was refused before anything was recorded, so nothing changed. The row stays.
 */
export function failedLine(repoName: string, why: string): string {
  return `Agent setup for ${terminalSafe(repoName)} was not changed: ${why}. Press the key again to retry.`;
}

/**
 * The toast for a choice whose outcome is unknown: no answer, a timeout, or a reply with no receipt
 * after the daemon may have acted (a 200 it could not read, a 5xx). The request may have been
 * recorded with its answer lost, so this never says nothing changed. Pressing again is safe: the
 * daemon keeps the first Not now or Never, and a second Start is answered with the task the first
 * filed. The row stays.
 */
export function uncertainLine(repoName: string, why: string): string {
  return `Agent setup for ${terminalSafe(repoName)}: ${why}, so the choice may or may not have been recorded. Press the key again to find out; a choice already recorded is not recorded twice.`;
}

/** What went wrong, in words, for `failedLine` and `uncertainLine`. */
export const NO_ANSWER = "Mission Control did not answer";
export const TOKEN_REFUSED = "Mission Control refused this session's token";
export const noReceipt = (status: number): string => `Mission Control answered HTTP ${status} with no receipt`;

/** The 404 every gated route answers with its flag off: `repo-setup`, or `headless-mode` for the whole `/dispatch` group. */
function flagOff(status: number, body: unknown): boolean {
  if (status !== 404 || body === null || typeof body !== "object") return false;
  const feature = (body as { feature?: unknown }).feature;
  return feature === "repo-setup" || feature === "headless-mode";
}

/**
 * Reads the daemon's reply to `POST /dispatch/repo-setup`. `reply` is `null` when nothing answered
 * (the daemon is down, or the request timed out). Every answer carries a receipt, which is shown as
 * the daemon wrote it; an answer without one is a failure, not an answer, and says it is unknown
 * whether the choice was recorded unless the daemon refused it first.
 */
export function readRepoSetupReply(repoName: string, reply: { status: number; text: string } | null): RepoSetupReply {
  if (reply === null) return { kind: "failed", line: uncertainLine(repoName, NO_ANSWER) };
  let body: unknown;
  try {
    body = JSON.parse(reply.text);
  } catch {
    body = undefined;
  }
  if (reply.status === 200) {
    const answer = HomeRepoSetupAnswerSchema.safeParse(body);
    if (answer.success) return { kind: "answered", receipt: terminalSafe(answer.data.receipt) };
  }
  if (reply.status === 409 || reply.status === 503) {
    const refusal = RepoSetupRefusalSchema.safeParse(body);
    if (refusal.success) return { kind: "answered", receipt: terminalSafe(refusal.data.receipt) };
  }
  if (flagOff(reply.status, body)) return { kind: "off", line: REPO_SETUP_OFF_LINE };
  if (reply.status === 401) return { kind: "failed", line: failedLine(repoName, TOKEN_REFUSED) };
  // A refusal (4xx) comes before anything is recorded; a 200 or a server error may come after.
  const refusedFirst = reply.status >= 400 && reply.status < 500;
  return { kind: "failed", line: (refusedFirst ? failedLine : uncertainLine)(repoName, noReceipt(reply.status)) };
}

/** The repository the row names, for a failure's toast. */
export function rowRepoName(state: RepoSetupRowState): string | null {
  return state.phase === "waiting" || state.phase === "shown" ? state.block.repoName : null;
}
