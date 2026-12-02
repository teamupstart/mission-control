import type { BoxProps, Color, ElementConstructor, LinkProps, RenderElement, TextProps } from "claude-code";
import { TASK_KIND_INFO } from "@shared/task.ts";
import { type CountedKind, type DaemonHealth, type ForemanState, type KindCounts, type MissionStatus } from "./status.ts";

/**
 * The banner above the prompt, three rows in a bordered card, a blank row under the title:
 *
 *   ╭──────────────────────────────────────────────────────────────────────────────╮
 *   │ ▀▀ Mission Control                                    3 running · 1 needs you │
 *   │                                                                                │
 *   │ ■ ship 2   ■ scout 2   ■ plan 0   ■ bugfix 0   ■ backlog 2   ◆ residents 2    │
 *   │ ●  Daemon http://127.0.0.1:7317  ·  ● Foreman                                  │
 *   ╰──────────────────────────────────────────────────────────────────────────────╯
 *
 * Who it is with the two counts that want a glance beside it, the open work by kind (the backlog
 * among them), then the machinery beneath it. Each kind's square is its dashboard accent
 * (`TASK_KIND_INFO`), so a kind reads the same color in both; the backlog's gray square and the
 * residents' purple diamond are the exceptions.
 * The logo is the dashboard's mark (src/web/public/favicon.svg) in two half-block cells: each `▀`
 * draws its top tile in its color and its bottom tile in its background. It is the brand, so it
 * never changes; the daemon's health has its own dot and border.
 *
 * The border is the theme's quiet gray while all is well and turns amber or red when it is not.
 *
 * `bannerModel` is pure (status, width and height in, what to draw out) and `bannerTree` only
 * arranges it, so both are tested without the engine.
 */
export const BRAND = {
  blue: "#4a9eff",
  green: "#35c08a",
  amber: "#f6a733",
  gray: "#707a88",
  red: "#e5484d",
  purple: "#bc8cff",
} as const;

/** The favicon's tiles: top-left blue, top-right green, bottom-left amber, bottom-right gray. */
export const LOGO = [
  { top: BRAND.blue, bottom: BRAND.amber },
  { top: BRAND.green, bottom: BRAND.gray },
] as const;

/** Below this many columns the daemon line keeps the address and drops the sentence around it. */
export const COMPACT_DAEMON_BELOW = 90;
/**
 * Rows the bordered card takes: its three rows, one blank row under the title, and the border.
 * With fewer the banner is drawn bare, its rows touching, so it still fits a short terminal.
 */
export const ROWS_CARD = 6;

export type BannerHealth = Exclude<DaemonHealth, "off">;
export type StatGroup = "running" | "needsYou";
export type Frame = "card" | "bare";

export interface Stat {
  group: StatGroup;
  count: number;
  label: string;
  color: string;
}

/** The totals beside the title. */
export interface Totals {
  stats: readonly Stat[];
  /** Squares in place of words, when the words do not fit beside the title. */
  compact: boolean;
}

/** What the second row counts: the open tasks of each kind, and the backlog, which is not a kind. */
export type RowKind = CountedKind | "backlog";

export interface KindStat {
  kind: RowKind;
  label: string;
  count: number;
  /** The glyph before the name, and its color. */
  mark: string;
  color: string;
}

/** The second row: open tasks by kind, or why there are no counts to show. */
export type WorkRow =
  | { show: "kinds"; kinds: readonly KindStat[]; compact: boolean }
  | { show: "unavailable"; text: string };

/** The daemon's sentence around its address, which is a link while the daemon answers. */
export interface DaemonLine {
  before: string;
  url: string;
  isLink: boolean;
  after: string;
}

export interface ForemanBadge {
  word: string;
  color: string;
}

export interface BannerModel {
  /** Absent while there are no current counts; the work row then says why. */
  totals: Totals | null;
  work: WorkRow;
  health: BannerHealth;
  healthColor: string;
  daemon: DaemonLine;
  /** Absent while the daemon is not healthy, or from a daemon too old to say. */
  foreman: ForemanBadge | null;
  frame: Frame;
  borderColor: Color;
}

export const HEALTH_COLOR: Record<BannerHealth, string> = {
  healthy: BRAND.green,
  degraded: BRAND.amber,
  unreachable: BRAND.red,
  connecting: BRAND.gray,
};

const BORDER: Record<BannerHealth, Color> = {
  healthy: "inactive",
  connecting: "inactive",
  degraded: "warning",
  unreachable: "error",
};

const FOREMAN: Record<ForemanState, ForemanBadge> = {
  running: { word: "Foreman", color: BRAND.green },
  stopped: { word: "Foreman stopped", color: BRAND.red },
  off: { word: "Foreman off", color: BRAND.gray },
};

const STAT_STYLE: Record<StatGroup, { label: string; color: string }> = {
  running: { label: "running", color: BRAND.blue },
  needsYou: { label: "needs you", color: BRAND.amber },
};

const stat = (group: StatGroup, count: number): Stat => ({ group, count, ...STAT_STYLE[group] });

/** The second row, left to right. The backlog takes the place `document` held, which now shows only while it has work. */
const ROW_ORDER: readonly RowKind[] = ["ship", "scout", "plan", "bugfix", "backlog", "document", "resident", "pipeline"];

/** Entries drawn even at zero, so the row keeps its shape; any other appears only while it has work. */
const ALWAYS_SHOWN: ReadonlySet<RowKind> = new Set<RowKind>(["ship", "scout", "plan", "bugfix", "backlog", "resident"]);

interface RowLook {
  label: string;
  mark: string;
  color: string;
}

/**
 * Each kind is a square in its dashboard accent, except a resident: a standing loop rather than a
 * one-off task, marked apart with a purple diamond and counted in the plural, since the loops run
 * side by side.
 */
const ROW_LOOK_OVERRIDES: Partial<Record<RowKind, RowLook>> = {
  backlog: { label: "backlog", mark: "■", color: BRAND.gray },
  resident: { label: "residents", mark: "◆", color: BRAND.purple },
};

const rowLook = (kind: RowKind): RowLook =>
  ROW_LOOK_OVERRIDES[kind] ?? { label: TASK_KIND_INFO[kind as CountedKind].label, mark: "■", color: TASK_KIND_INFO[kind as CountedKind].accent };

const TITLE = "Mission Control";
/** The logo's two cells, and the dot under them. */
const GUTTER = 2;
/** The least space kept between the title and the totals. */
const TITLE_GAP = 2;
/** What the totals draw between entries, full and compact. */
const TOTALS_SEPARATOR = { full: " · ", compact: "  " } as const;
/** Cells between the kinds' entries, full and compact. */
const KINDS_GAP = { full: 3, compact: 2 } as const;
/** Columns the frame takes from each row: border and padding for the card, padding alone bare. */
const FRAME_COLUMNS: Record<Frame, number> = { card: 4, bare: 2 };

/** The cells a row of entries takes, gaps included. Every glyph the banner draws is one cell wide. */
const widthOf = (entries: readonly string[], gap: number): number =>
  entries.reduce((n, e) => n + e.length, 0) + gap * Math.max(0, entries.length - 1);

/**
 * Both counts are always drawn, even at zero, so the row neither jumps nor reads as a verdict:
 * "0 needs you" says it all.
 */
function totalsOf(status: MissionStatus, room: number): Totals | null {
  const counts = status.health === "healthy" ? status.counts : null;
  if (!counts) return null;
  const stats = [stat("running", counts.running), stat("needsYou", counts.needsYou)];
  const compact = widthOf(stats.map((s) => `${s.count} ${s.label}`), TOTALS_SEPARATOR.full.length) > room;
  return { stats, compact };
}

function kindStats(kinds: KindCounts, backlog: number): KindStat[] {
  const countOf = (kind: RowKind): number => (kind === "backlog" ? backlog : kinds[kind]);
  return ROW_ORDER
    .filter((kind) => ALWAYS_SHOWN.has(kind) || countOf(kind) > 0)
    .map((kind) => ({ kind, count: countOf(kind), ...rowLook(kind) }));
}

/** Row 2's words while it has no kinds to draw. */
export const NO_KINDS_TEXT = {
  connecting: "loading counts",
  unhealthy: "counts unavailable",
  // A healthy daemon that sends the totals but not the kinds was started before it learned them.
  olderDaemon: "restart Mission Control to see tasks by kind",
} as const;

function workRow(status: MissionStatus, room: number): WorkRow {
  if (status.health !== "healthy") return { show: "unavailable", text: status.health === "connecting" ? NO_KINDS_TEXT.connecting : NO_KINDS_TEXT.unhealthy };
  const { kinds } = status;
  if (!kinds) return { show: "unavailable", text: NO_KINDS_TEXT.olderDaemon };
  const stats = kindStats(kinds, status.counts?.backlog ?? 0);
  const full = stats.map((k) => `${k.mark} ${k.label} ${k.count}`);
  return { show: "kinds", kinds: stats, compact: widthOf(full, KINDS_GAP.full) > room };
}

function daemonLine(status: MissionStatus, compact: boolean): DaemonLine {
  const url = status.daemonUrl;
  if (url === "") return { before: "Reaching Mission Control", url: "", isLink: false, after: "" };
  const line = (before: string, isLink: boolean, after: string) =>
    compact ? { before: "", url, isLink, after: after === "" ? "" : ` · ${after}` } : { before, url, isLink, after: after === "" ? "" : ` ${after}` };
  switch (status.health) {
    case "healthy":
      return line("Daemon ", true, "");
    case "degraded":
      return status.degradedBy === "token" ? line("Daemon ", true, compact ? "token refused" : "refused the token") : line("Daemon ", true, compact ? "errors" : "is answering with errors");
    case "unreachable":
      // Nothing answers there, so the address is not offered as a link.
      return compact ? { before: "", url, isLink: false, after: " · retrying" } : { before: "No daemon at ", url, isLink: false, after: " · retrying" };
    case "connecting":
    case "off":
      return { before: compact ? "" : "Reaching ", url, isLink: false, after: "" };
  }
}

/** What the banner draws for `status` in a `columns` by `maxRows` box, or null when it should draw nothing. */
export function bannerModel(status: MissionStatus, columns: number, maxRows: number): BannerModel | null {
  if (status.health === "off") return null;
  const health = status.health;
  const frame: Frame = maxRows >= ROWS_CARD ? "card" : "bare";
  // What each row has left once the frame, and the logo and title or the gutter before it, are taken.
  const inner = columns - FRAME_COLUMNS[frame];
  return {
    totals: totalsOf(status, inner - (LOGO.length + 1 + TITLE.length + TITLE_GAP)),
    work: workRow(status, inner),
    health,
    healthColor: HEALTH_COLOR[health],
    daemon: daemonLine(status, columns < COMPACT_DAEMON_BELOW),
    foreman: health === "healthy" && status.foreman ? FOREMAN[status.foreman] : null,
    frame,
    borderColor: BORDER[health],
  };
}

export interface BannerElements {
  Box: ElementConstructor<BoxProps>;
  Text: ElementConstructor<TextProps>;
  /** Absent on a surface without links: the daemon's address is then plain text. */
  Link?: ElementConstructor<LinkProps>;
}

/**
 * The dot before the daemon, still like Foreman's: its color says how the daemon is, and a ring
 * says it has not answered yet.
 */
export const STILL_DOT: Record<BannerHealth, string> = {
  healthy: "●",
  degraded: "●",
  unreachable: "●",
  connecting: "○",
};

function daemonDot(els: BannerElements, health: BannerHealth): RenderElement {
  return els.Text({ color: HEALTH_COLOR[health], children: STILL_DOT[health] });
}

function totalsCells(els: BannerElements, totals: Totals): RenderElement[] {
  const parts: RenderElement[] = [];
  for (const s of totals.stats) {
    if (parts.length > 0) parts.push(els.Text({ dimColor: true, children: totals.compact ? TOTALS_SEPARATOR.compact : TOTALS_SEPARATOR.full }));
    parts.push(
      totals.compact
        ? els.Text({ children: [els.Text({ color: s.color, children: "■ " }), els.Text({ bold: true, children: String(s.count) })] })
        : els.Text({ children: [els.Text({ bold: true, children: String(s.count) }), els.Text({ dimColor: true, children: ` ${s.label}` })] }),
    );
  }
  return parts;
}

/**
 * One kind: its mark, its name and its open tasks, or, compact, its name in its color. A kind with
 * nothing open is drawn dim, so the kinds with work stand out and the row keeps its shape.
 */
function kindEntry(els: BannerElements, k: KindStat, compact: boolean): RenderElement {
  const idle = k.count === 0;
  const count = els.Text({ bold: !idle, dimColor: idle, children: String(k.count) });
  return compact
    ? els.Text({ children: [els.Text({ color: k.color, dimColor: idle, children: `${k.label} ` }), count] })
    : els.Text({ children: [els.Text({ color: k.color, dimColor: idle, children: `${k.mark} ` }), els.Text({ dimColor: true, children: `${k.label} ` }), count] });
}

function workCells(els: BannerElements, work: WorkRow): RenderElement {
  if (work.show === "unavailable") return els.Text({ dimColor: true, children: work.text });
  return els.Box({
    key: "kinds",
    flexDirection: "row",
    gap: work.compact ? KINDS_GAP.compact : KINDS_GAP.full,
    children: work.kinds.map((k) => kindEntry(els, k, work.compact)),
  });
}

function daemonRow(model: BannerModel, els: BannerElements): RenderElement[] {
  const { before, url, isLink, after } = model.daemon;
  const address = isLink && els.Link ? els.Link({ href: url, label: url }) : els.Text({ dimColor: true, children: url });
  const parts: RenderElement[] = [
    els.Box({
      key: "daemon-line",
      flexDirection: "row",
      flexShrink: 1,
      children: [
        ...(before ? [els.Text({ dimColor: true, children: before })] : []),
        ...(url ? [address] : []),
        ...(after ? [els.Text({ dimColor: true, wrap: "truncate-end", children: after })] : []),
      ],
    }),
  ];
  if (model.foreman) {
    parts.push(
      els.Text({ dimColor: true, children: " · " }),
      els.Text({ children: [els.Text({ color: model.foreman.color, children: "● " }), els.Text({ dimColor: model.foreman.word === FOREMAN.off.word, children: model.foreman.word })] }),
    );
  }
  return parts;
}

function rows(model: BannerModel, els: BannerElements, spaced: boolean): RenderElement[] {
  const logo = els.Text({ children: LOGO.map((cell) => els.Text({ color: cell.top, backgroundColor: cell.bottom, children: "▀" })) });
  return [
    els.Box({
      key: "identity",
      flexDirection: "row",
      // The brand holds the left edge and the totals the right, however wide the band.
      justifyContent: "space-between",
      gap: TITLE_GAP,
      children: [
        els.Box({ key: "brand", flexDirection: "row", gap: 1, children: [logo, els.Text({ bold: true, children: TITLE })] }),
        ...(model.totals ? [els.Box({ key: "totals", flexDirection: "row", children: totalsCells(els, model.totals) })] : []),
      ],
    }),
    // The one blank row sets the title apart from the rows below it, which read together.
    els.Box({ key: "work", flexDirection: "row", ...(spaced ? { marginTop: 1 } : {}), children: [workCells(els, model.work)] }),
    els.Box({
      key: "daemon",
      flexDirection: "row",
      gap: 1,
      // The dot sits in the gutter, under the logo.
      children: [els.Box({ key: "dot", width: GUTTER, children: [daemonDot(els, model.health)] }), ...daemonRow(model, els)],
    }),
  ];
}

export function bannerTree(model: BannerModel, els: BannerElements): RenderElement {
  if (model.frame === "bare") {
    return els.Box({ key: "banner", flexDirection: "column", paddingX: 1, children: rows(model, els, false) });
  }
  return els.Box({
    key: "banner",
    flexDirection: "column",
    borderStyle: "round",
    borderColor: model.borderColor,
    paddingX: 1,
    children: rows(model, els, true),
  });
}
