import type { HomeDispatchInboxItem, HomeDispatchStage, HomeDispatchStageMember } from "@shared/home-dispatch.ts";
import { span, spansText, type PaneRole, type PaneSpan } from "./roles.ts";
import { clip, dotted, plain } from "./text.ts";

/**
 * How a workflow run is drawn as lines of spans: the stage bar, the stage block and the words line.
 * Both surfaces draw from here, the v2 inbox card and the v1 pane's Workflows and Tasks tabs, so one
 * run reads the same on each. A surface supplies only its own running glyph (`spinner`).
 */

/** `text` cut to `columns` or fewer, ending in `…` when cut. v1's `clip` never goes below 8. */
export function fit(text: string, columns: number): string {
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
const STAGE_SEGMENT: Readonly<Record<HomeDispatchStage["tone"], { glyph: string; role: PaneRole }>> = {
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
    const { glyph, role } = STAGE_SEGMENT[stage.tone];
    return [...(i > 0 && gap ? [span(gap)] : []), span(glyph.repeat(width), role)];
  });
  // Too narrow for both: the bar keeps one column a stage and the caption is cut to what is left.
  const left = columns - (width * stages.length + gaps) - 2;
  if (left >= captionText.length) return [...bar, span("  "), ...caption];
  return left >= 2 ? [...bar, span("  "), span(fit(captionText, left), "meta")] : bar;
}

// ── The workflow block ──────────────────────────────────────────────────────

/**
 * The glyph a stage or member shows for each tone, one shape per tone so the block reads without
 * colour. A running one is the surface's own glyph, passed in as `spinner` by whoever draws: the card
 * passes `RUNNING_GLYPH` (its draw swaps that for `RUNNING_STILL` where it cannot run a module), and
 * the static pane passes `RUNNING_STILL`. `stopped` draws as `skipped`: neither is a failure.
 */
export const RUNNING_GLYPH = "⠹";
export const RUNNING_STILL = "●";
const toneGlyph = (tone: HomeDispatchStage["tone"], spinner: string): { glyph: string; role: PaneRole } => {
  switch (tone) {
    case "passed": return { glyph: "✓", role: "ready" };
    case "running": return { glyph: spinner, role: "running" };
    case "failed": return { glyph: "✗", role: "blocked" };
    case "skipped":
    case "stopped": return { glyph: "–", role: "meta" };
    case "waiting": return { glyph: "○", role: "meta" };
  }
};

/** The most member rows a stage stacks; a longer stack shows one fewer and a `+N more` row. */
export const MEMBER_ROWS_MAX = 4;
/** Pane columns under which the stage columns collapse to one strip. */
export const NARROW_PANE_COLUMNS = 60;
/** The narrowest a stage column is drawn; under it the block uses the narrow layout. */
const COLUMN_MIN = 8;

type Members = readonly HomeDispatchStageMember[];

/** Whether any stage carries members: the block needs them, and an older daemon sends none. */
export function hasMembers(stages: readonly HomeDispatchStage[]): boolean {
  return stages.some((stage) => (stage.members?.length ?? 0) > 0);
}

/**
 * The stage the block is about: the run's own reported index when it names a stage, else (absent or
 * out of range) the first failed or running one, else the last.
 */
export function currentStageIndex(stages: readonly HomeDispatchStage[], reported?: number | null): number {
  if (typeof reported === "number" && Number.isInteger(reported) && reported >= 0 && reported < stages.length) return reported;
  const at = stages.findIndex((stage) => stage.tone === "failed" || stage.tone === "running");
  return at >= 0 ? at : stages.length - 1;
}

/**
 * The members a stage stacks and how many it hides. Up to `MEMBER_ROWS_MAX` all show. A longer list
 * keeps `MEMBER_ROWS_MAX - 1` of them, chosen running and failed first so neither is ever the hidden
 * one, and shows them in their own order so a stack does not reshuffle as it grows.
 */
export function visibleMembers(members: Members): { shown: Members; more: number; hidden: Members } {
  if (members.length <= MEMBER_ROWS_MAX) return { shown: members, more: 0, hidden: [] };
  const keep = MEMBER_ROWS_MAX - 1;
  const urgent = (m: HomeDispatchStageMember): boolean => m.tone === "running" || m.tone === "failed";
  const chosen = new Set([...members.filter(urgent), ...members.filter((m) => !urgent(m))].slice(0, keep));
  return { shown: members.filter((m) => chosen.has(m)), more: members.length - keep, hidden: members.filter((m) => !chosen.has(m)) };
}

/** One progress segment a stage, stretched to fill `columns`, a one-column gap between them while it fits. */
export function progressBar(stages: readonly HomeDispatchStage[], columns: number): PaneSpan[] {
  if (stages.length === 0) return [];
  const gap = 2 * stages.length - 1 <= columns ? " " : "";
  const width = Math.max(1, Math.floor((columns - gap.length * (stages.length - 1)) / stages.length));
  return fitSpans(
    stages.flatMap((stage, i) => {
      const { glyph, role } = STAGE_SEGMENT[stage.tone];
      return [...(i > 0 && gap ? [span(gap)] : []), span(glyph.repeat(width), role)];
    }),
    columns,
  );
}

/** The terminal cells one code point takes: 2 for East Asian wide and emoji ranges, 0 for combining marks. */
function pointWidth(code: number): number {
  if (code >= 0x300 && code <= 0x36f) return 0;
  const wide =
    (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1f64f) || (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd);
  return wide ? 2 : 1;
}

/** Terminal cells `text` occupies. `.length` counts code units, which is wrong for a wide character. */
export function cellWidth(text: string): number {
  let total = 0;
  for (const ch of text) total += pointWidth(ch.codePointAt(0)!);
  return total;
}

/** `text` cut to `cells` terminal cells, ending in `…` when cut. */
export function fitCells(text: string, cells: number): string {
  if (cellWidth(text) <= cells) return text;
  if (cells <= 0) return "";
  let out = "";
  let used = 0;
  for (const ch of text) {
    const w = pointWidth(ch.codePointAt(0)!);
    if (used + w > cells - 1) break;
    out += ch;
    used += w;
  }
  return out + "…";
}

/** Spaces that fill `text` out to `width` cells. */
const padTo = (text: string, width: number): PaneSpan[] => (cellWidth(text) < width ? [span(" ".repeat(width - cellWidth(text)))] : []);

/** A glyph, a space and a label cut to `width`, padded out to it. */
function cell(tone: HomeDispatchStage["tone"], label: PaneSpan[], width: number, spinner: string): PaneSpan[] {
  const { glyph, role } = toneGlyph(tone, spinner);
  return [span(glyph, role), span(" "), ...label, ...padTo(`  ${spansText(label)}`, width)];
}

/** A member's row: its glyph and short name, the name in the tone's weight. */
function memberCell(member: HomeDispatchStageMember, width: number, spinner: string): PaneSpan[] {
  const role: PaneRole = member.tone === "failed" ? "blocked" : member.tone === "passed" || member.tone === "running" ? "plain" : "meta";
  return cell(member.tone, [span(fitCells(shortFailureName(plain(member.name)), Math.max(1, width - 2)), role)], width, spinner);
}

/**
 * The overflow row as spans, its running mark a span of its own in the running role, so a surface can
 * turn it and a still draw is the same cell. Only the mark the builder put there is split out.
 */
function overflowSpans(row: string, spinner: string): PaneSpan[] {
  const at = row.indexOf(spinner);
  if (at < 0 || spinner.length === 0) return [span(row, "meta")];
  return [...(at > 0 ? [span(row.slice(0, at), "meta")] : []), span(spinner, "running"), span(row.slice(at + spinner.length), "meta")];
}

/** A stage's stacked rows, as unpadded-to-the-line cells: members, then `+N more` when some are hidden. */
function stackCells(stage: HomeDispatchStage, width: number, spinner: string): PaneSpan[][] {
  const { shown, more, hidden } = visibleMembers(stage.members ?? []);
  // The overflow row keeps what it hides in view: `+2 more ⠹1 ✗1` counts the hidden running and failed members.
  const count = (tone: HomeDispatchStage["tone"]): number => hidden.filter((m) => m.tone === tone).length;
  const running = count("running");
  const failed = count("failed");
  const status = `${running > 0 ? ` ${spinner}${running}` : ""}${failed > 0 ? ` ✗${failed}` : ""}`;
  // The wording shortens before the counts go: `+2 more ⠹1 ✗1`, then `+2 ⠹1 ✗1`, then `+2⠹1✗1`.
  const row = fitNames([`  +${more} more${status}`, `  +${more}${status}`, `+${more}${status.replaceAll(" ", "")}`], width);
  return [...shown.map((member) => memberCell(member, width, spinner)), ...(more > 0 ? [[...overflowSpans(row, spinner), ...padTo(row, width)]] : [])];
}

/** `spans` less trailing blanks, so a padded last column never counts against the line. */
function trimEndSpans(spans: PaneSpan[]): PaneSpan[] {
  const out = [...spans];
  while (out.length > 0) {
    const last = out[out.length - 1]!;
    const text = last.text.trimEnd();
    if (text.length > 0) {
      out[out.length - 1] = span(text, last.role);
      break;
    }
    out.pop();
  }
  return out;
}

const joinCells = (cells: readonly PaneSpan[][]): PaneSpan[] => trimEndSpans(cells.flatMap((c, i) => (i > 0 ? [span(" "), ...c] : c)));

/** `1 of 3 reviewers in`, per kind, in the order the kinds first appear. */
function kindCounts(members: Members): string {
  const kinds = [...new Set(members.map((m) => m.kind))];
  return kinds
    .map((kind) => {
      const of = members.filter((m) => m.kind === kind);
      const done = of.filter((m) => m.tone === "passed" || m.tone === "skipped").length;
      const noun = kind === "reviewer" ? "reviewers" : kind === "check" ? "checks" : "actions";
      return `${done} of ${of.length} ${noun} ${kind === "reviewer" ? "in" : "passed"}`;
    })
    .join(", ");
}

/**
 * The first of `candidates` (fullest first) that fits `columns`, else the last one cut to fit. The
 * counts go before the names do, so a stage with many running members still says who they are.
 */
function fitNames(candidates: readonly string[], columns: number): string {
  return candidates.find((text) => cellWidth(text) <= columns) ?? fitCells(candidates[candidates.length - 1]!, columns);
}

/**
 * The line about the current stage. Healthy: how many of its members are done and who is still
 * running (`stage 3 · 2 of 3 reviewers in · waiting on design`). With a failure it names the failed
 * ones in the blocked role (`stage 1 · ╳ lint · 2 of 3 checks passed`).
 */
export function stageDetailLine(stages: readonly HomeDispatchStage[], columns: number, reported?: number | null): PaneSpan[] {
  const at = currentStageIndex(stages, reported);
  const stage = stages[at];
  if (!stage) return [];
  const members = stage.members ?? [];
  const failed = members.filter((m) => m.tone === "failed").map((m) => shortFailureName(plain(m.name)));
  const running = members.filter((m) => m.tone === "running").map((m) => shortFailureName(plain(m.name)));
  const counts = members.length > 0 ? kindCounts(members) : null;
  if (failed.length > 0 || stage.tone === "failed") {
    const who = failed.length > 0 ? `╳ ${failed.join(", ")}` : "╳ failed";
    const still = running.length > 0 ? `waiting on ${running.join(", ")}` : null;
    const head = `stage ${at + 1}`;
    return [span(fitNames([dotted([head, who, counts, still]), dotted([head, who, still]), dotted([head, who])], columns), "blocked")];
  }
  const waiting = running.length > 0 ? `waiting on ${running.join(", ")}` : members.some((m) => m.tone === "waiting") ? "waiting to start" : null;
  return [span(fitNames([dotted([`stage ${at + 1}`, counts, waiting]), dotted([`stage ${at + 1}`, waiting])], columns), "meta")];
}

/**
 * A run's stages as the workflow block: its name, a progress bar, the stage columns with each
 * stage's members stacked under it, then the current stage's detail. The rounds line follows it,
 * drawn by the caller. Under `NARROW_PANE_COLUMNS` (or when a column would be too thin) the columns
 * become one numbered strip with only the current stage stacked beneath. Null when no stage has
 * members, so the caller keeps the older drawing.
 */
export function workflowBlock(run: Pick<NonNullable<HomeDispatchInboxItem["run"]>, "slug"> & { stages?: readonly HomeDispatchStage[]; stageIndex?: number | null }, columns: number, paneColumns: number, spinner: string = RUNNING_GLYPH): PaneSpan[][] | null {
  const stages = run.stages ?? [];
  if (stages.length === 0 || !hasMembers(stages)) return null;
  const n = stages.length;
  const current = currentStageIndex(stages, run.stageIndex);
  const width = Math.floor((columns - (n - 1)) / n);
  const wide = paneColumns >= NARROW_PANE_COLUMNS && width >= COLUMN_MIN;
  const name = [span(fit(plain(run.slug), columns), "workflow")];
  const bar = progressBar(stages, columns);
  const tail = [stageDetailLine(stages, columns, run.stageIndex)];
  if (wide) {
    const stacks = stages.map((stage) => stackCells(stage, width, spinner));
    const rows = Math.max(0, ...stacks.map((stack) => stack.length));
    const headers = stages.map((stage, i) => cell(stage.tone, [span(String(i + 1), i === current ? "strong" : "plain")], width, spinner));
    const body = Array.from({ length: rows }, (_, row) => joinCells(stacks.map((stack) => stack[row] ?? [span(" ".repeat(width))])));
    return [name, bar, joinCells(headers), ...body, ...tail];
  }
  const strip = stages.map((stage, i) => {
    const { glyph, role } = toneGlyph(stage.tone, spinner);
    return [span(glyph, role), span(String(i + 1), i === current ? "strong" : "plain")];
  });
  const loose = joinCells(strip);
  const packed = fitSpans(strip.flat(), columns);
  const stripLine = spansText(loose).length <= columns ? loose : packed;
  const stack = stackCells(stages[current]!, columns, spinner).map((c) => trimEndSpans(c));
  return [name, bar, stripLine, ...stack, ...tail];
}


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
export function fitSpans(spans: readonly PaneSpan[], columns: number): PaneSpan[] {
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


/** The result an ended run shows in place of a repairs warning. */
export const ENDED_RUN: Readonly<Partial<Record<NonNullable<HomeDispatchInboxItem["run"]>["status"], { word: string; role: PaneRole }>>> = {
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

/**
 * The workflow's lines. A live run whose stages carry members is the block; a finished run, or one
 * without members (an older daemon), keeps the old bar; with no stages at all it is the words.
 * The Workflows and Tasks tabs of the pane draw these same lines, so both surfaces agree.
 */
export function workflowLines(item: HomeDispatchInboxItem, columns: number, paneColumns: number, spinner: string = RUNNING_GLYPH): PaneSpan[][] {
  const run = item.run;
  if (run) {
    if (!run.stages || run.stages.length === 0) return [workflowWords(run, columns)];
    // A finished run keeps the bar it always drew; only a live one gets the block.
    const block = ENDED_RUN[run.status] ? null : workflowBlock(run, columns, paneColumns, spinner);
    if (block) return block;
    const name = fit(plain(run.slug), Math.max(6, Math.floor(columns / 4)));
    return [[span(name, "workflow"), span("  "), ...stageBar(run.stages, run.stageIndex ?? null, columns - name.length - 2)]];
  }
  return item.workflow ? [waitingLine(item.workflow, columns)] : [];
}

/** The workflow bound to the task that has no run yet: named, and said to be waiting to start. */
function waitingLine(workflow: NonNullable<HomeDispatchInboxItem["workflow"]>, columns: number): PaneSpan[] {
  const note = " · waiting to start";
  // The slug keeps at least 6 columns, so the whole line is fitted too: the note alone is wider than a narrow pane.
  return fitSpans([span(fit(plain(workflow.slug), Math.max(6, columns - note.length)), "workflow"), span(note, "meta")], columns);
}

