import type { HomeDispatchInboxItem, HomeDispatchProgressTone, HomeDispatchResident, HomeDispatchStage } from "@shared/home-dispatch.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { TASK_KIND_INFO } from "@shared/task.ts";
import { STATE_GLYPH, span, spansText, type PaneRole, type PaneSpan } from "../../mod/pane/roles.ts";
import { clip, plain } from "../../mod/pane/text.ts";
import { PENDING_LABEL, autopilotOn, dotted, durationLabel, hasRunnableFix } from "./inbox-model.ts";

/**
 * One inbox row as a bordered card: a heading the person presses to follow it, then a few lines of
 * facts. Pure data in v1's colour model (a span carries a role, never a colour), so a test reads a
 * card as text and `inbox-draw.ts` is the one place it becomes elements.
 *
 * A session card, four lines, and a fifth when it has a pull request or a failed reviewer or check:
 *
 *   ● fix-auth-bug
 *   ship · Opus 4.8 · 12m
 *   general-review  ████ ▓▓▓▓ ╳░░░  Review 2/3
 *   rounds ●●○ R2/3
 *   #482 · checks failing · ╳ security, lint
 */
export interface InboxCard {
  /** The heading's press key, `session:{taskId}` and the like; tests and the engine press it. */
  key: string;
  /** What a screen reader announces for the heading. */
  label: string;
  heading: PaneSpan[];
  lines: PaneSpan[][];
  /** A card that waits on the person draws its border in the warning colour. */
  attention: boolean;
  /**
   * The heading's first span is the working glyph of an agent at work: the drawing turns it where
   * the surface can run a module (`working-glyph.ts`) and keeps the still glyph where it cannot.
   */
  working?: true;
  follow: { taskId: string; title: string };
}

/**
 * The columns a card's text has: the pane body less the card's border and its one column of padding
 * on each side.
 */
export const CARD_CHROME_COLUMNS = 4;

export function cardColumns(paneColumns: number): number {
  return Math.max(16, paneColumns - CARD_CHROME_COLUMNS);
}

/** `text` cut to `columns` or fewer, ending in `…` when cut. v1's `clip` never goes below 8. */
function fit(text: string, columns: number): string {
  if (text.length <= columns) return text;
  return columns <= 0 ? "" : text.slice(0, columns - 1) + "…";
}

// ── The stage bar ───────────────────────────────────────────────────────────

/**
 * Each stage tone as a segment: a glyph that carries the meaning on a monochrome terminal, and a role
 * for its colour. The tones are the dashboard's stage meter's; `stopped` is a stage cancelled where it
 * stood and `skipped` one carried from an earlier round or resolved without running; both draw alike
 * until the stage display is redrawn.
 */
const STAGE_SEGMENT: Readonly<Record<HomeDispatchProgressTone, { glyph: string; role: PaneRole }>> = {
  passed: { glyph: "█", role: "ready" },
  running: { glyph: "▓", role: "running" },
  waiting: { glyph: "░", role: "meta" },
  stopped: { glyph: "▒", role: "meta" },
  failed: { glyph: "╳", role: "blocked" },
  skipped: { glyph: "▒", role: "meta" },
};

/** The fewest columns one segment is drawn with, and the most, so a short ladder does not sprawl. */
const SEGMENT_MIN = 1;
const SEGMENT_MAX = 8;

/**
 * The stage the bar names: the one the run is on, else (every stage settled) the last. A failed one
 * is marked so the line still says so where colour does not reach.
 */
function stageCaption(stages: readonly HomeDispatchStage[], index: number | null): PaneSpan[] {
  const at = index ?? stages.length - 1;
  const stage = stages[at];
  if (!stage) return [];
  const failed = stage.tone === "failed";
  return [
    span(plain(stage.name), failed ? "blocked" : index === null ? "ready" : "plain"),
    ...(failed ? [span(" ✗", "blocked")] : []),
    span(` ${at + 1}/${stages.length}`, "meta"),
  ];
}

/**
 * A workflow run's stages as one segment each, stretched to fill `columns` after its caption, with a
 * one-column gap between segments so adjacent stages of one tone still read as two.
 */
export function stageBar(stages: readonly HomeDispatchStage[], index: number | null, columns: number): PaneSpan[] {
  if (stages.length === 0) return [];
  const caption = stageCaption(stages, index);
  const captionText = spansText(caption);
  // A ladder longer than the line drops its gaps before it drops a stage.
  const gap = 2 * stages.length - 1 <= columns ? " " : "";
  const gaps = gap.length * (stages.length - 1);
  const room = columns - captionText.length - 2;
  const width = Math.min(SEGMENT_MAX, Math.max(SEGMENT_MIN, Math.floor((room - gaps) / stages.length)));
  const bar = stages.flatMap((stage, i) => {
    const { glyph, role } = STAGE_SEGMENT[stage.progress ?? stage.tone];
    return [...(i > 0 && gap ? [span(gap)] : []), span(glyph.repeat(width), role)];
  });
  // Too narrow for both: the bar keeps one column a stage and the caption is cut to what is left.
  const left = columns - (width * stages.length + gaps) - 2;
  if (left >= captionText.length) return [...bar, span("  "), ...caption];
  return left >= 2 ? [...bar, span("  "), span(fit(captionText, left), "meta")] : bar;
}

/** A budget longer than this is drawn as a number: a dot a round would be wider than it is useful. */
export const ROUND_DOTS_MAX = 8;

/**
 * The repair rounds a run has used against the most it may: one dot a round, filled as each is
 * spent, as the dashboard's round meter counts them, or a number for a long budget. Null when the
 * run allows none.
 *
 * With the daemon's `rounds` (headless mode on) the line only draws them: the figures are the
 * dashboard's own, a spent run reads as spent (`R16/15`) and the warning shows only when the daemon
 * says there is a fix to run. Without them (the flag off, or an older daemon) the line is what it
 * always was.
 */
export function roundsLine(run: Pick<NonNullable<HomeDispatchInboxItem["run"]>, "step" | "of"> & Partial<Pick<NonNullable<HomeDispatchInboxItem["run"]>, "fixes" | "status" | "rounds">>, fixAware = false): PaneSpan[] | null {
  if (run.rounds) return figuresLine(run.rounds, run.status);
  if (!run.of || run.of <= 0) return null;
  const used = Math.min(run.of, Math.max(0, run.step ?? 0));
  const spent = used >= run.of;
  // A spent budget asks for attention only when the card offers a fix to run. A run that has ended
  // says how it ended instead, and a run with nothing to run here has nothing to warn about.
  // Without the headless-mode flag's fixes (`fixAware` false) the line is what it always was: a spent
  // budget is always the warning, and no result is named.
  const warn = spent && (fixAware ? hasRunnableFix(run) : true);
  const ended = fixAware && spent && run.status !== undefined ? ENDED_RUN[run.status] : undefined;
  return [
    span("rounds ", "meta"),
    span("●".repeat(used), warn ? "waiting" : spent ? "meta" : "running"),
    span("○".repeat(run.of - used), "meta"),
    span(` R${used}/${run.of}`, warn ? "waiting" : "meta"),
    ...(warn ? [span(" · no repairs left", "waiting")] : []),
    ...(ended ? [span(` · ${ended.word}`, ended.role)] : []),
  ];
}

/** The rounds line drawn from the daemon's figures, with no counting of its own. */
function figuresLine(rounds: NonNullable<NonNullable<HomeDispatchInboxItem["run"]>["rounds"]>, status: NonNullable<HomeDispatchInboxItem["run"]>["status"] | undefined): PaneSpan[] | null {
  if (rounds.allowed <= 0) return null;
  const warn = rounds.actionable;
  const ended = rounds.spent && status !== undefined ? ENDED_RUN[status] : undefined;
  const dots = rounds.allowed <= ROUND_DOTS_MAX;
  const filled = Math.min(rounds.used, rounds.allowed);
  return [
    span("rounds ", "meta"),
    ...(dots
      ? [span("●".repeat(filled), warn ? "waiting" : rounds.spent ? "meta" : "running"), span("○".repeat(rounds.allowed - filled), "meta"), span(" ")]
      : []),
    span(`R${rounds.used}/${rounds.allowed}`, warn ? "waiting" : "meta"),
    ...(warn ? [span(" · no repairs left", "waiting")] : []),
    ...(ended ? [span(` · ${ended.word}`, ended.role)] : []),
  ];
}

/** The result an ended run shows in place of a repairs warning. */
const ENDED_RUN: Readonly<Partial<Record<NonNullable<HomeDispatchInboxItem["run"]>["status"], { word: string; role: PaneRole }>>> = {
  completed: { word: "completed", role: "ready" },
  failed: { word: "failed", role: "blocked" },
  cancelled: { word: "cancelled", role: "meta" },
};

/**
 * The workflow line when there is no stage list to draw (an older daemon, an Inspector-only round, a
 * finished run): the workflow and where it is, in words.
 */
function workflowWords(run: NonNullable<HomeDispatchInboxItem["run"]>, columns: number): PaneSpan[] {
  // `blockedReason` is set only while a person owes the run something, so a self-clearing wait is not drawn as stuck.
  const stuck = run.blockedReason !== null || run.status === "failed";
  const where = run.blockedReason ?? run.phase ?? run.status;
  return [span(clip(dotted([plain(run.slug), plain(where)]), columns), stuck ? "blocked" : "workflow")];
}

function workflowLine(item: HomeDispatchInboxItem, columns: number): PaneSpan[] | null {
  const run = item.run;
  if (run) {
    if (!run.stages || run.stages.length === 0) return workflowWords(run, columns);
    const name = fit(plain(run.slug), Math.max(6, Math.floor(columns / 4)));
    return [span(name, "workflow"), span("  "), ...stageBar(run.stages, run.stageIndex ?? null, columns - name.length - 2)];
  }
  return item.workflow ? waitingLine(item.workflow, columns) : null;
}

/** The workflow bound to the task that has no run yet: named, and said to be waiting to start. */
function waitingLine(workflow: NonNullable<HomeDispatchInboxItem["workflow"]>, columns: number): PaneSpan[] {
  const note = " · waiting to start";
  return [span(fit(plain(workflow.slug), Math.max(6, columns - note.length)), "workflow"), span(note, "meta")];
}

const HISTORY_WORDS: Readonly<Record<NonNullable<HomeDispatchInboxItem["history"]>["outcome"], { verb: string; when: string }>> = {
  completed: { verb: "Completed", when: "after" },
  failed: { verb: "Failed", when: "in" },
  cancelled: { verb: "Cancelled", when: "in" },
  replaced: { verb: "Replaced", when: "after" },
};

/**
 * What became of the workflow the task had before, in one dim line: `Replaced no-mistakes-review after
 * round 15 · checks 3 passed, 1 failed`. Each ending has its own verb, so a replaced run is never
 * mistaken for one the operator cancelled or one that failed.
 */
export function historyLine(history: NonNullable<HomeDispatchInboxItem["history"]>, columns: number): PaneSpan[] {
  const { verb, when } = HISTORY_WORDS[history.outcome];
  const passed = history.checks.filter((check) => check.state === "passed").length;
  const failed = history.checks.filter((check) => check.state === "failed").length;
  const round = history.round !== null ? ` ${when} round ${history.round}` : "";
  // The check totals are what a person acts on, so a long line gives up other words first: the
  // workflow name is cut to a few characters, then the totals are said more briefly. Wording that fits
  // is kept as it is.
  const totals = history.checks.length > 0
    ? [
        ` · checks ${passed} passed${failed > 0 ? `, ${failed} failed` : ""}`,
        ` · ${passed} passed${failed > 0 ? `, ${failed} failed` : ""}`,
        ` · ✓${passed}${failed > 0 ? ` ╳${failed}` : ""}`,
      ]
    : [""];
  const MIN_NAME = 8;
  const fits = (tail: string): boolean => verb.length + 1 + Math.min(plain(history.slug).length, MIN_NAME) + round.length + tail.length <= columns;
  const tail = totals.find(fits) ?? totals[totals.length - 1]!;
  const room = Math.max(1, columns - verb.length - 1 - round.length - tail.length);
  return [span(fit(`${verb} ${fit(plain(history.slug), room)}${round}${tail}`, columns), "meta")];
}

// ── The pull request and failures line ──────────────────────────────────────

type PrChecks = NonNullable<NonNullable<HomeDispatchInboxItem["pr"]>["checks"]>;

/** A pull request's checks in the colour of what they mean. */
const PR_CHECKS_ROLE: Readonly<Record<PrChecks, PaneRole>> = {
  passing: "ready",
  failing: "blocked",
  pending: "running",
};

/**
 * A reviewer's or check's name as short as a card line can carry it: the last part of a slash path
 * (`ci / lint` is `lint`), less a trailing `review` or `reviewer` word (`security-review` is
 * `security`). A name that is only that word is kept as it is.
 */
export function shortFailureName(name: string): string {
  const leaf = (name.split("/").pop() ?? "").trim();
  const bare = leaf.replace(/[\s_-]+review(?:er)?$/i, "");
  return bare || leaf || name.trim();
}

/** `spans` cut to `columns` or fewer, the span at the edge ending in `…`, as `fit` cuts one string. */
function fitSpans(spans: readonly PaneSpan[], columns: number): PaneSpan[] {
  if (spansText(spans).length <= columns) return [...spans];
  const out: PaneSpan[] = [];
  let left = columns;
  for (const part of spans) {
    if (part.text.length < left) {
      out.push(part);
      left -= part.text.length;
      continue;
    }
    // The line is longer than the card and this span reaches the edge: `…` takes the last column.
    if (left > 0) out.push(span(part.text.slice(0, left - 1) + "…", part.role));
    break;
  }
  return out;
}

/**
 * A session's pull request and what failed, only when there is something to say: `#482` and its
 * checks in their colour, then after `╳` the short names of the reviewers and checks that failed.
 * Passing ones are not named, because the stage bar already shows progress. Null when there is no
 * pull request and nothing has failed, so the card keeps four lines.
 */
export function prFailuresLine(item: Pick<HomeDispatchInboxItem, "pr" | "run">, columns: number): PaneSpan[] | null {
  const { pr, run } = item;
  const failed = [
    ...(run?.reviewers ?? []).filter((reviewer) => reviewer.state === "failed"),
    ...(run?.checks ?? []).filter((check) => check.state === "failed"),
  ].map((row) => shortFailureName(plain(row.name)));
  const prPart = pr ? [span(dotted([`#${pr.number}`, pr.checks ? `checks ${pr.checks}` : null]), pr.checks ? PR_CHECKS_ROLE[pr.checks] : "meta")] : [];
  const failedPart = failed.length > 0 ? [span(`╳ ${failed.join(", ")}`, "blocked")] : [];
  if (prPart.length === 0 && failedPart.length === 0) return null;
  const joint = prPart.length > 0 && failedPart.length > 0 ? [span(" · ", "meta")] : [];
  return fitSpans([...prPart, ...joint, ...failedPart], columns);
}

// ── Cards ───────────────────────────────────────────────────────────────────

const glyphFor = (state: HomeDispatchInboxItem["state"]): PaneSpan => {
  const { glyph, role } = STATE_GLYPH[state];
  return span(glyph, role);
};

/** The heading: a glyph, then the name, truncated to the card (the title is the one long field). */
function heading(glyph: PaneSpan, name: string, columns: number): PaneSpan[] {
  return [glyph, span(" "), span(clip(plain(name), columns - 2), "strong")];
}

/**
 * The card with the chord that opens it drawn dim after its title (`● fix-auth-bug  ⌃x 2`), the
 * title cut to make room so the keycap always shows. The heading's first span stays the glyph, so
 * the working glyph still turns.
 */
export function withKeycap(card: InboxCard, cap: string, paneColumns: number): InboxCard {
  const columns = cardColumns(paneColumns);
  const glyph = card.heading[0] ?? span(" ");
  const room = Math.max(4, columns - 2 - cap.length - 2);
  return { ...card, heading: [glyph, span(" "), span(clip(card.label, room), "strong"), span(`  ${cap}`, "meta")] };
}

/** The repository, named only when it is not the calling session's own. */
const elsewhere = (row: { inThisRepo?: boolean; repoName?: string | null }): string | null =>
  row.inThisRepo === false && row.repoName ? plain(row.repoName) : null;

/**
 * An active session: task type, model and time running, then its workflow's stages and rounds, then
 * its pull request and what failed.
 */
export function sessionCard(item: HomeDispatchInboxItem, paneColumns: number, fixAware = false): InboxCard {
  const columns = cardColumns(paneColumns);
  const facts = dotted([
    TASK_KIND_INFO[item.kind].label,
    item.model ? plain(item.model) : AGENT_IDENTITY[item.agent].label,
    item.elapsedMs !== undefined ? durationLabel(item.elapsedMs) : null,
    elsewhere(item),
  ]);
  const workflow = workflowLine(item, columns);
  const rounds = item.run ? roundsLine(item.run, fixAware) : null;
  const prFailures = prFailuresLine(item, columns);
  const history = item.history ? historyLine(item.history, columns) : null;
  return {
    key: `session:${item.taskId}`,
    label: plain(item.title),
    heading: heading(glyphFor(item.state), item.title, columns),
    lines: [[span(clip(facts, columns), "meta")], ...(workflow ? [workflow] : []), ...(rounds ? [rounds] : []), ...(history ? [history] : []), ...(prFailures ? [prFailures] : [])],
    attention: false,
    follow: { taskId: item.taskId, title: item.title },
  };
}

/**
 * A task waiting in the backlog: task type and agent, then whether autopilot will start it. The
 * words carry the meaning on a monochrome terminal; the colour only adds to them. It has no session,
 * so there is no conversation to follow.
 */
export function backlogCard(item: HomeDispatchInboxItem, paneColumns: number): InboxCard {
  const columns = cardColumns(paneColumns);
  const on = autopilotOn(item);
  const facts = dotted([TASK_KIND_INFO[item.kind].label, item.model ? plain(item.model) : AGENT_IDENTITY[item.agent].label, elsewhere(item)]);
  const autopilot = dotted([on ? "autopilot on" : "autopilot off", on && item.queuePosition !== undefined ? `#${item.queuePosition}` : null]);
  return {
    key: `backlog:${item.taskId}`,
    label: `${plain(item.title)}, ${autopilot}`,
    heading: heading(glyphFor(item.state), item.title, columns),
    lines: [[span(clip(facts, columns), "meta")], [span(clip(autopilot, columns), on ? "ready" : "meta")]],
    attention: false,
    follow: { taskId: item.taskId, title: item.title },
  };
}

/** What a Needs you card says it waits on: the pending request, else the run's block, else its state. */
export function waitingOn(item: HomeDispatchInboxItem): PaneSpan {
  if (item.pending) {
    const label = PENDING_LABEL[item.pending.kind] ?? item.pending.kind;
    // A form the pane walks in place is dashboard-only to an older mod, not to this one.
    return span(item.pending.dashboardOnly && !item.pending.form ? `${label} ↗` : label, "waiting");
  }
  if (item.run?.blockedReason) return span(`blocked · ${plain(item.run.blockedReason)}`, "blocked");
  return span(item.state, item.state === "blocked" || item.state === "failed" ? "blocked" : "waiting");
}

/** Lines of the question a Needs you card quotes, at most. The whole of it is one press away. */
export const QUESTION_LINES = 2;

/** Something that waits on the person: how long it has waited, on what, and the question itself. */
export function needsYouCard(item: HomeDispatchInboxItem, paneColumns: number, now: number, fixAware = false): InboxCard {
  const columns = cardColumns(paneColumns);
  const waited = now > item.changedAt ? `waited ${durationLabel(now - item.changedAt)}` : null;
  const question = item.pending?.question ?? item.pending?.summary ?? null;
  const facts = [span(dotted([waited, elsewhere(item)]), "meta"), ...(waited || elsewhere(item) ? [span(" · ", "meta")] : []), waitingOn(item)];
  // A run blocked on its budget shows its rounds, so the fixes under the card read against them.
  const rounds = fixAware && item.run ? roundsLine(item.run, true) : null;
  return {
    key: `needs:${item.taskId}`,
    label: `${plain(item.title)}, needs you`,
    heading: heading(glyphFor("waiting"), item.title, columns),
    lines: [facts, ...(rounds ? [rounds] : []), ...(item.history ? [historyLine(item.history, columns)] : []), ...(question ? [[span(clip(plain(question), columns * QUESTION_LINES), "plain")]] : [])],
    attention: true,
    follow: { taskId: item.taskId, title: item.title },
  };
}

/**
 * The glyph of an agent at work right now: Claude Code's own working mark, still. `working-glyph.ts`
 * turns it where the surface can run a module; this is its rest frame and every other surface's.
 */
export const WORKING_GLYPH = "✻";

/**
 * A resident's loop state as a glyph and a word, for its card and its status line. The glyph carries
 * the meaning on a monochrome terminal. "Running" is a turn in progress (`working`) only, and draws
 * the working glyph, so a resident at work never reads like one that is merely alive: a resident
 * between turns is "Waiting" for its next run, and one folding its context is "Compacting".
 */
export const RESIDENT_GLYPH: Readonly<Record<HomeDispatchResident["loopState"], { glyph: string; role: PaneRole; word: string }>> = {
  working: { glyph: WORKING_GLYPH, role: "running", word: "Running" },
  waiting: { glyph: "◌", role: "meta", word: "Waiting" },
  compacting: { glyph: "↻", role: "running", word: "Compacting" },
  paused: { glyph: "‖", role: "waiting", word: "Paused" },
  ended: { glyph: "○", role: "meta", word: "Ended" },
};

/**
 * When a resident runs next, measured from `now`: `next run in 45s` under a minute (rounded up, so it
 * never reads 0s while still ahead), `next run in 5m` or `next run in 2h 5m` beyond, and
 * `next run due now` once the time has come. Null when no run is scheduled.
 */
export function nextRunLabel(nextWakeAt: number | null, now: number): string | null {
  if (nextWakeAt === null) return null;
  const ms = nextWakeAt - now;
  if (ms <= 0) return "next run due now";
  if (ms < 60_000) return `next run in ${Math.ceil(ms / 1_000)}s`;
  return `next run in ${durationLabel(ms)}`;
}

/** When a resident runs next, or why it is not looping, or nothing worth a line. */
export function residentNext(run: HomeDispatchResident, now: number): PaneSpan | null {
  if (run.loopState === "paused") return span(run.pauseReason ? `paused · ${plain(run.pauseReason)}` : "paused", "waiting");
  if (run.runRequestedAt !== null) return span("run requested", "running");
  const next = nextRunLabel(run.nextWakeAt, now);
  return next ? span(next, "meta") : null;
}

/**
 * A resident's status line for its detail view: its state in a word, then why it is paused or when
 * it runs next: `Running · run requested`, `Waiting · next run in 5m`, `Paused · budget`. The card's
 * heading already carries the glyph.
 */
export function residentStatus(run: HomeDispatchResident, now: number, columns: number = Infinity): PaneSpan[] {
  const { role, word } = RESIDENT_GLYPH[run.loopState];
  // A pause reason is the one long field: it is cut to what the line has left after the word.
  const reason = run.pauseReason ? span(fit(plain(run.pauseReason), columns - word.length - 3), "waiting") : null;
  const detail = run.loopState === "paused" ? reason : residentNext(run, now);
  return [span(word, role === "meta" ? "strong" : role), ...(detail ? [span(" · ", "meta"), detail] : [])];
}

/**
 * A resident: its loop state, model and context used, then when it runs next. The state leads in its
 * own role, so `running` is drawn in the running colour beside the working glyph. Its detail view
 * (`"detail"`) leads with the status line instead, so the state is read first and said once.
 */
export function residentCard(run: HomeDispatchResident, paneColumns: number, now: number, view: "list" | "detail" = "list"): InboxCard {
  const columns = cardColumns(paneColumns);
  const { glyph, role, word } = RESIDENT_GLYPH[run.loopState];
  const facts = dotted([
    run.model ? plain(run.model) : null,
    typeof run.contextPercent === "number" ? `ctx ${Math.round(run.contextPercent)}%` : null,
    elsewhere(run),
  ]);
  const state = word.toLowerCase();
  const listLine = [span(state, role), ...(facts ? [span(fit(` · ${facts}`, columns - state.length), "meta")] : [])];
  const next = residentNext(run, now);
  const lines =
    view === "detail"
      ? [residentStatus(run, now, columns), ...(facts ? [[span(clip(facts, columns), "meta")]] : [])]
      : [listLine, ...(next ? [[next]] : [])];
  return {
    key: `resident:${run.runId}`,
    label: plain(run.name),
    heading: heading(span(glyph, role), run.name, columns),
    lines,
    attention: false,
    ...(run.loopState === "working" ? { working: true as const } : {}),
    follow: { taskId: run.taskId, title: run.name },
  };
}
