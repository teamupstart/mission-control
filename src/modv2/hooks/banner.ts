import type { BoxProps, ButtonProps, ClientProps, Color, ElementConstructor, LinkProps, RenderElement, TextProps } from "claude-code";
import { TASK_KIND_INFO } from "@shared/task.ts";
import { figureLabel, SESSION_ROW_SHOWN, sessionEntries, sessionsNoun } from "@shared/session-figures.ts";
import { type CountedKind, type DaemonHealth, type DegradedBy, type ForemanState, type HealthyStatus, type KindCounts, type MissionStatus } from "./status.ts";
import { BUILD_COMMAND } from "./version.ts";

/**
 * The banner above the prompt, three rows in a bordered card, a blank row under the title:
 *
 *   ╭────────────────────────────────────────────────────────────────────────────────────╮
 *   │ ▀▀ Mission Control                                        7 sessions · 1 needs you │
 *   │                                                                                    │
 *   │ ■ ship 2   ■ scout 2   ■ plan 0   ■ bugfix 0   ◆ residents 1   ■ other 2 │ ■ backlog 2 │
 *   │ Health  ● Daemon  ● Foreman  Open app ↗  i Open inbox  l Open launcher  a Answer 2 │
 *   ╰────────────────────────────────────────────────────────────────────────────────────╯
 *
 * Who it is with the two counts that want a glance beside it, then the live sessions by kind, then
 * the machinery beneath it. The first count is every live session the daemon knows (its `sessions`
 * block): task-backed or not, residents, Copilot and idle ones included. The kinds on the second row
 * add up to it; `copilot`, `chat` and `other` are drawn only while non-zero, and the backlog follows a
 * rule because it counts tasks, not sessions, and is not part of the sum. Against an older daemon with
 * no `sessions` block the first count is `N running` and the row is the open tasks by kind, backlog
 * among them, as before. Each kind's square is its dashboard accent
 * (`TASK_KIND_INFO`), so a kind reads the same color in both; the backlog's gray square and the
 * residents' purple diamond are the exceptions.
 * The logo is the dashboard's mark (src/web/public/favicon.svg) in two half-block cells: each `▀`
 * draws its top tile in its color and its bottom tile in its background. It is the brand, so it
 * never changes; the daemon's health has its own dot and border. The third row labels itself
 * Health: a dot for the daemon and one for Foreman, which breathes while the service is well and
 * is still otherwise, then the link that opens the dashboard, then the inbox toggle and the common
 * commands as buttons (`CommandButton`), in the order given: with Headless mode on, the launcher
 * toggle, Answer with how many questions it would open, Workflows and Retros with how many reviews and
 * offers wait. While the
 * daemon is not well the row names its address and the reason instead, and Foreman and the link are
 * left out. A narrow band shortens or leaves out the commands, each below its own width, before
 * anything the row had before them.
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
 * Where the common commands give way, each by its own width so the one added last can go first.
 * In a card, with the longest words (`Foreman stopped`, `Close inbox`, a two-digit count), the row
 * takes 123 columns with every button whole, 110 without Retros, 97 without Workflows, 91 with the
 * launcher shortened to `l Launcher`, 79 without the launcher and 66 without Answer too.
 */
export const RETROS_HIDE_BELOW = 124;
export const WORKFLOWS_HIDE_BELOW = 111;
export const LAUNCHER_SHORT_BELOW = 100;
export const LAUNCHER_HIDE_BELOW = 92;
export const ANSWER_HIDE_BELOW = 80;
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
export type RowKind = CountedKind | "backlog" | "copilot" | "chat" | "other";

export interface KindStat {
  kind: RowKind;
  label: string;
  count: number;
  /** The glyph before the name, and its color. */
  mark: string;
  color: string;
  /**
   * Set apart from the entries before it, because it counts tasks, not sessions, and is not part of
   * the row's sum. Only the backlog, and only beside the daemon's session figures.
   */
  apart?: true;
}

/** The second row: open tasks by kind, or why there are no counts to show. */
export type WorkRow =
  | { show: "kinds"; kinds: readonly KindStat[]; compact: boolean; wrap: boolean; lines: number }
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
  /** Where the dashboard opens, present only while the daemon is healthy: the one state it surely answers. */
  open: { url: string } | null;
  frame: Frame;
  borderColor: Color;
  /** The band's width, which decides which common commands fit (`fittedCommands`). */
  columns: number;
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

/**
 * The second row, left to right, and whether each entry is drawn even at zero (so the row keeps its
 * shape) or only while it has work. The backlog takes the place `document` held. A record, so a kind
 * the registry adds fails to compile here until it is placed.
 */
// The session kinds' rule is shared with `mctl status` (`SESSION_ROW_SHOWN`); only the order the older
// daemon's task row draws them in, with the backlog after bugfix, is the banner's own.
const { ship, scout, plan, bugfix, ...laterKinds } = SESSION_ROW_SHOWN;
const ROW_SHOWN: Record<RowKind, "always" | "when open"> = { ship, scout, plan, bugfix, backlog: "always", ...laterKinds };
const ROW_ORDER = Object.keys(ROW_SHOWN) as RowKind[];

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
const ROW_LOOK_OVERRIDES: Partial<Record<RowKind, Omit<RowLook, "label">>> = {
  backlog: { mark: "■", color: BRAND.gray },
  resident: { mark: "◆", color: BRAND.purple },
  copilot: { mark: "◆", color: BRAND.blue },
  chat: { mark: "■", color: BRAND.gray },
  other: { mark: "■", color: BRAND.gray },
};

/** The words come from the shared figures (`figureLabel`), so `mctl status` names a kind as the banner does; the mark and color are the banner's. */
const rowLook = (kind: RowKind): RowLook => ({
  label: figureLabel(kind),
  ...(ROW_LOOK_OVERRIDES[kind] ?? { mark: "■", color: TASK_KIND_INFO[kind as CountedKind].accent }),
});

const TITLE = "Mission Control";
/** Cells between the label, each service and the link on the third row. */
const DAEMON_GAP = 2;
/** What marks an entry set apart from the sum before it, drawn dim in front of it. */
const APART_MARK = "│ ";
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

/** How many lines `entries` take when they flow left to right and wrap at `room` cells, as the row's `flexWrap` does. */
function linesOf(entries: readonly string[], gap: number, room: number): number {
  let lines = 1;
  let used = 0;
  for (const entry of entries) {
    const needs = (used === 0 ? 0 : gap) + entry.length;
    if (used > 0 && used + needs > room) {
      lines += 1;
      used = entry.length;
    } else {
      used += needs;
    }
  }
  return lines;
}

/**
 * Both counts are always drawn, even at zero, so the row neither jumps nor reads as a verdict:
 * "0 needs you" says it all.
 */
function totalsOf(status: MissionStatus, room: number): Totals | null {
  if (status.health !== "healthy") return null;
  const { counts, sessions } = status;
  // The daemon's own session total when it sends one, else the running tasks as before.
  const first = sessions ? { ...stat("running", sessions.total), label: sessionsNoun(sessions.total) } : stat("running", counts.running);
  const stats = [first, stat("needsYou", counts.needsYou)];
  const compact = widthOf(stats.map((s) => `${s.count} ${s.label}`), TOTALS_SEPARATOR.full.length) > room;
  return { stats, compact };
}

function kindStats(status: HealthyStatus, kinds: KindCounts | null): KindStat[] {
  const { sessions } = status;
  const backlog = status.counts.backlog;
  if (sessions) {
    // Sessions by kind, summing to the total beside the title, then the backlog set apart.
    const shown = sessionEntries(sessions.kinds).map(({ kind, count }): KindStat => ({ kind, count, ...rowLook(kind) }));
    return [...shown, { kind: "backlog", count: backlog, ...rowLook("backlog"), apart: true }];
  }
  const open = kinds!;
  const countOf = (kind: RowKind): number => (kind === "backlog" ? backlog : kind in open ? open[kind as CountedKind] : 0);
  return ROW_ORDER
    .filter((kind) => kind !== "copilot" && kind !== "chat" && kind !== "other")
    .filter((kind) => ROW_SHOWN[kind] === "always" || countOf(kind) > 0)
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
  const { kinds, sessions } = status;
  if (!kinds && !sessions) return { show: "unavailable", text: NO_KINDS_TEXT.olderDaemon };
  const stats = kindStats(status, kinds);
  const lead = (k: KindStat): string => (k.apart ? APART_MARK : "");
  const full = stats.map((k) => `${lead(k)}${k.mark} ${k.label} ${k.count}`);
  const compact = widthOf(full, KINDS_GAP.full) > room;
  // Even without their marks the entries can outrun a narrow split: they then flow onto more lines
  // instead of running past the edge.
  const lines = compact ? linesOf(stats.map((k) => `${lead(k)}${k.label} ${k.count}`), KINDS_GAP.compact, room) : 1;
  return { show: "kinds", kinds: stats, compact, wrap: lines > 1, lines };
}

/** What follows the daemon's address while it is degraded, full and compact. A refused mod names its fix. */
export const DEGRADED_WORDS: Record<DegradedBy, { full: string; compact: string }> = {
  token: { full: "refused the token", compact: "token refused" },
  error: { full: "is answering with errors", compact: "errors" },
  modApi: { full: `needs a newer mod · run ${BUILD_COMMAND}`, compact: BUILD_COMMAND },
};

function daemonLine(status: MissionStatus, compact: boolean): DaemonLine {
  const url = status.daemonUrl;
  if (url === "") return { before: "Reaching Mission Control", url: "", isLink: false, after: "" };
  const line = (before: string, isLink: boolean, after: string) =>
    compact ? { before: "", url, isLink, after: after === "" ? "" : ` · ${after}` } : { before, url, isLink, after: after === "" ? "" : ` ${after}` };
  switch (status.health) {
    case "healthy":
      // The address is the "Open app" link beside it, so it is not written out while all is well.
      return { before: "Daemon", url: "", isLink: false, after: "" };
    case "degraded":
      return line("Daemon ", true, DEGRADED_WORDS[status.degradedBy][compact ? "compact" : "full"]);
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
  let frame: Frame = maxRows >= ROWS_CARD ? "card" : "bare";
  // What each row has left once the frame, and the logo and title or the gutter before it, are taken.
  let inner = columns - FRAME_COLUMNS[frame];
  let work = workRow(status, inner);
  // Kind counts that wrap add rows. The card needs those on top of its own six, so a band too short for
  // them is drawn bare, which spends fewer rows, and the counts are fitted to its wider interior.
  if (frame === "card" && work.show === "kinds" && maxRows < ROWS_CARD + work.lines - 1) {
    frame = "bare";
    inner = columns - FRAME_COLUMNS.bare;
    work = workRow(status, inner);
  }
  return {
    totals: totalsOf(status, inner - (LOGO.length + 1 + TITLE.length + TITLE_GAP)),
    work,
    health,
    healthColor: HEALTH_COLOR[health],
    daemon: daemonLine(status, columns < COMPACT_DAEMON_BELOW),
    foreman: status.health === "healthy" && status.foreman ? FOREMAN[status.foreman] : null,
    open: status.health === "healthy" && status.daemonUrl !== "" ? { url: status.daemonUrl } : null,
    frame,
    borderColor: BORDER[health],
    columns,
  };
}

export interface BannerElements {
  Box: ElementConstructor<BoxProps>;
  Text: ElementConstructor<TextProps>;
  /** Absent on a surface without links: the daemon's address is then plain text. */
  Link?: ElementConstructor<LinkProps>;
  /** Absent on a surface without surface modules: a green dot is then drawn still. */
  Client?: ElementConstructor<ClientProps>;
  /** Absent on a surface without buttons: the inbox toggle is then left out. */
  Button?: ElementConstructor<ButtonProps>;
  /**
   * Whether a link here can be opened. The desktop app draws a loopback link as its plain label, so
   * there the dashboard's address is written out beside it. Taken as true when the surface does not say.
   */
  opensLinks?: boolean;
}

/**
 * The banner's inbox toggle, as v1's band button is: one key that opens the pane while it is closed
 * and closes it while it is open, so the key stays on screen. Not `1` as in v1: the launcher's menu
 * shares the band and holds the digits.
 */
export const PANE_TOGGLE_HOTKEY = "i";
export const PANE_TOGGLE_OPEN = `${PANE_TOGGLE_HOTKEY} Open inbox`;
export const PANE_TOGGLE_CLOSE = `${PANE_TOGGLE_HOTKEY} Close inbox`;

/** The pane the toggle drives: whether it is open now, and what a press does. */
export interface PaneToggle {
  open: boolean;
  onToggle: () => void;
  /** The pane is called Sessions, under one-press shortcuts. */
  sessions?: true;
}

/** The toggle's label: the band's own hotkey and what a press does. */
export function paneToggleLabel(pane: Pick<PaneToggle, "open" | "sessions">): string {
  const label = pane.open ? PANE_TOGGLE_CLOSE : PANE_TOGGLE_OPEN;
  return pane.sessions ? label.replace("inbox", "sessions") : label;
}

/**
 * A common command the Health row offers as a button after the inbox toggle. The row draws them in
 * the order given; a press runs the command's own path, so the button and the command never differ.
 */
export interface CommandButton {
  key: string;
  hotkey: string;
  label: string;
  /** A shorter label for a band narrower than `below` columns. */
  short?: { label: string; below: number };
  /** Left out of a band narrower than this many columns; the one to go first has the highest. */
  hideBelow: number;
  /** Drawn quiet: nothing to do now, though the button stays where the person looks for it. */
  quiet?: boolean;
  onPress: () => void;
}

/** The commands a band `columns` wide has room for, each with the label it fits. */
export function fittedCommands(columns: number, commands: readonly CommandButton[]): CommandButton[] {
  return commands
    .filter((command) => columns >= command.hideBelow)
    .map((command) => (command.short && columns < command.short.below ? { ...command, label: command.short.label } : command));
}

/** The launcher's toggle, what `/mission-control-dispatch` opens. Not a digit: the menu holds those. */
export const LAUNCHER_TOGGLE_HOTKEY = "l";

export function launcherButton(launcher: { open: boolean; onToggle: () => void }): CommandButton {
  return {
    key: "launcher-toggle",
    hotkey: LAUNCHER_TOGGLE_HOTKEY,
    label: `${LAUNCHER_TOGGLE_HOTKEY} ${launcher.open ? "Close" : "Open"} launcher`,
    short: { label: `${LAUNCHER_TOGGLE_HOTKEY} Launcher`, below: LAUNCHER_SHORT_BELOW },
    hideBelow: LAUNCHER_HIDE_BELOW,
    onPress: launcher.onToggle,
  };
}

/** Answer, what `/mission-control-answer` opens. */
export const ANSWER_HOTKEY = "a";

/** `waiting` is how many questions a press would open. */
export function answerButton(answer: { waiting: number; onPress: () => void }): CommandButton {
  return {
    key: "answer",
    hotkey: ANSWER_HOTKEY,
    label: answer.waiting > 0 ? `${ANSWER_HOTKEY} Answer ${answer.waiting}` : `${ANSWER_HOTKEY} Answer`,
    hideBelow: ANSWER_HIDE_BELOW,
    quiet: answer.waiting === 0,
    onPress: answer.onPress,
  };
}

/** Workflows, what `/mission-control-workflows` opens and closes. */
export const WORKFLOWS_HOTKEY = "w";

export function workflowsButton(workflows: { onPress: () => void }): CommandButton {
  return {
    key: "workflows",
    hotkey: WORKFLOWS_HOTKEY,
    label: `${WORKFLOWS_HOTKEY} Workflows`,
    hideBelow: WORKFLOWS_HIDE_BELOW,
    onPress: workflows.onPress,
  };
}

/** Retros, what `/mission-control-retros` opens and closes. */
export const RETROS_HOTKEY = "r";

/** `count` is the reviews waiting plus the retros worth running; the button is drawn quiet while it is 0. */
export function retrosButton(retros: { count: number; onPress: () => void }): CommandButton {
  return {
    key: "retros",
    hotkey: RETROS_HOTKEY,
    label: `${RETROS_HOTKEY} Retros ${retros.count}`,
    hideBelow: RETROS_HIDE_BELOW,
    quiet: retros.count === 0,
    onPress: retros.onPress,
  };
}

/** The Health row's buttons: the inbox toggle, then the common commands in order. */
export interface BannerActions {
  pane?: PaneToggle;
  commands?: readonly CommandButton[];
}

/** The dot before the daemon: its color says how the daemon is, and a ring says it has not answered yet. */
export const STILL_DOT: Record<BannerHealth, string> = {
  healthy: "●",
  degraded: "●",
  unreachable: "●",
  connecting: "○",
};

/**
 * A service's dot. A well one, green, breathes where the surface can run a module; every other
 * state is still, so only the healthy dots move and a problem reads as a color, not an animation.
 */
function dot(els: BannerElements, key: string, color: string, glyph: string, breathes: boolean): RenderElement {
  // The engine reads `module` off this source as a literal, relative to the bundled hooks module.
  if (breathes && els.Client) return els.Client({ key, module: "./pulse-dot.js", props: {} });
  return els.Text({ color, children: glyph });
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
  const apart = k.apart ? [els.Text({ dimColor: true, children: APART_MARK })] : [];
  return compact
    ? els.Text({ children: [...apart, els.Text({ color: k.color, dimColor: idle, children: `${k.label} ` }), count] })
    : els.Text({ children: [...apart, els.Text({ color: k.color, dimColor: idle, children: `${k.mark} ` }), els.Text({ dimColor: true, children: `${k.label} ` }), count] });
}

function workCells(els: BannerElements, work: WorkRow): RenderElement {
  if (work.show === "unavailable") return els.Text({ dimColor: true, children: work.text });
  return els.Box({
    key: "kinds",
    flexDirection: "row",
    ...(work.wrap ? { flexWrap: "wrap" as const } : {}),
    gap: work.compact ? KINDS_GAP.compact : KINDS_GAP.full,
    children: work.kinds.map((k) => kindEntry(els, k, work.compact)),
  });
}

/** The third row's label, so the dots read as the state of the services rather than decoration. */
export const HEALTH_LABEL = "Health";
/** The link that opens the dashboard in the browser, after the services. */
export const OPEN_LABEL = "Open app ↗";

function daemonRow(model: BannerModel, els: BannerElements, actions: BannerActions): RenderElement[] {
  const { before, url, isLink, after } = model.daemon;
  const address = isLink && els.Link ? els.Link({ href: url, label: url }) : els.Text({ dimColor: true, children: url });
  const parts: RenderElement[] = [
    els.Text({ dimColor: true, children: HEALTH_LABEL }),
    els.Box({
      key: "daemon-line",
      flexDirection: "row",
      flexShrink: 1,
      gap: 1,
      children: [
        dot(els, "daemon-dot", model.healthColor, STILL_DOT[model.health], model.health === "healthy"),
        els.Box({
          key: "daemon-text",
          flexDirection: "row",
          flexShrink: 1,
          children: [
            ...(before ? [els.Text({ dimColor: true, children: before })] : []),
            ...(url ? [address] : []),
            ...(after ? [els.Text({ dimColor: true, wrap: "truncate-end", children: after })] : []),
          ],
        }),
      ],
    }),
  ];
  if (model.foreman) {
    const { color, word } = model.foreman;
    parts.push(
      els.Box({
        key: "foreman",
        flexDirection: "row",
        gap: 1,
        children: [dot(els, "foreman-dot", color, "●", word === FOREMAN.running.word), els.Text({ dimColor: word === FOREMAN.off.word, children: word })],
      }),
    );
  }
  if (model.open) {
    parts.push(els.Link ? els.Link({ href: model.open.url, label: OPEN_LABEL }) : els.Text({ dimColor: true, children: model.open.url }));
    // A label that cannot be pressed leaves the person no way to the app, so the address is shown too.
    if (els.Link && els.opensLinks === false) parts.push(els.Text({ dimColor: true, children: model.open.url }));
  }
  const { pane, commands = [] } = actions;
  if (!els.Button) return parts;
  if (pane) {
    parts.push(els.Button({ key: "inbox-toggle", label: paneToggleLabel(pane), hotkey: PANE_TOGGLE_HOTKEY, onPress: pane.onToggle }));
  }
  for (const command of fittedCommands(model.columns, commands)) {
    parts.push(els.Button({ key: command.key, label: command.label, hotkey: command.hotkey, onPress: command.onPress, ...(command.quiet ? { dimColor: true } : {}) }));
  }
  return parts;
}

function rows(model: BannerModel, els: BannerElements, spaced: boolean, actions: BannerActions): RenderElement[] {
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
    els.Box({ key: "daemon", flexDirection: "row", gap: DAEMON_GAP, children: daemonRow(model, els, actions) }),
  ];
}

/** `actions`, when given, adds its buttons to the Health row: the inbox toggle and the common commands. */
export function bannerTree(model: BannerModel, els: BannerElements, actions: BannerActions = {}): RenderElement {
  if (model.frame === "bare") {
    return els.Box({ key: "banner", flexDirection: "column", paddingX: 1, children: rows(model, els, false, actions) });
  }
  return els.Box({
    key: "banner",
    flexDirection: "column",
    borderStyle: "round",
    borderColor: model.borderColor,
    paddingX: 1,
    children: rows(model, els, true, actions),
  });
}
