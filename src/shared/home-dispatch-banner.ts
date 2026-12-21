import { STATUS_LABEL, STATUS_LEAD, STATUS_SEPARATOR, statusSegments, type StatusSegmentKind } from "./home-dispatch-status.ts";
import type { HomeDispatchGlobal } from "./home-dispatch.ts";
import type { AgentType } from "./types.ts";

/**
 * The start-up banner of headless mode (spec 7.21): one plain line, written in one place.
 *
 * `dispatchBanner` is pure. It returns the line as plain text plus the spans a surface may
 * colour, so a future consumer can colour them through its own text styles without writing an
 * escape code, and Codex and Pi can print the same line. The counts are Mission Control's global
 * counts, worded by the shared status formatter (`statusSegments`), never formatted a second
 * way. Today the daemon calls `dispatchBannerPlain` for the registration answer's `banner` lines
 * and the mod builds the same text from the same function. Browser safe: no `node:` imports.
 */

/** The widest a banner line may be (columns). Nothing wraps or pads to the window. */
export const BANNER_MAX_COLUMNS = 72;

/** A single-width mark, so colour never shifts the layout and a terminal without colour reads the same. */
export const MISSION_CONTROL_MARK = "◆";

/** The largest count the banner spells out; a bigger one reads `999+` so the line keeps its width. */
export const BANNER_COUNT_CAP = 999;

/** What a span is, so a surface can pick a text style for it: the mark takes the accent, a running count success, a waiting count warning. */
export const BANNER_SPAN_ROLES = ["mission-mark", "running", "waiting"] as const;
export type BannerSpanRole = (typeof BANNER_SPAN_ROLES)[number];

export interface BannerSpan {
  /** Offset of the first character in the line's text. */
  start: number;
  /** Offset after the last character. */
  end: number;
  role: BannerSpanRole;
}

export interface BannerLine {
  text: string;
  spans: BannerSpan[];
}

/**
 * The pane key as the engine can deliver it (spec 7.22). A mod cannot receive a chord such as
 * `ctrl+x p` (no `ui.key` for chords, and a Button `action` only names an existing engine binding),
 * so the key is the band button's hotkey `1`, which the band takes after `ctrl+x tab`. The hint names
 * that and nothing else, and says what the key does now.
 */
export const PANE_KEY_HINT = { closed: "ctrl+x tab 1 pane", open: "ctrl+x tab 1 close" } as const;
export type BannerPaneState = keyof typeof PANE_KEY_HINT;

export interface DispatchBannerInput {
  /** Kept so Codex and Pi call the builder the same way; the line shows no harness label. */
  harness: AgentType;
  /** Mission Control's global counts (the inbox's `global` block). */
  global: HomeDispatchGlobal;
  /** True when the launcher will open (7.4); false adds the `/mission-control-dispatch` command hint. */
  menuOffered: boolean;
  /** True when the mod's version differs from the daemon's. */
  versionMismatch: boolean;
  /** Whether the pane is open now; absent reads as closed. */
  pane?: BannerPaneState;
}

/** The one launcher command: the mod registers it under this name and every hint that points at it reads it from here. */
export const LAUNCHER_COMMAND_NAME = "mission-control-dispatch";
const COMMAND_HINT = `/${LAUNCHER_COMMAND_NAME}`;
const MISMATCH = "mod and daemon versions differ | run mctl doctor";
const IDLE = "idle";

const SEGMENT_ROLE: Partial<Record<StatusSegmentKind, BannerSpanRole>> = { running: "running", waiting: "waiting" };

class LineBuilder {
  text = "";
  spans: BannerSpan[] = [];
  add(text: string, role?: BannerSpanRole): this {
    if (role) this.spans.push({ start: this.text.length, end: this.text.length + text.length, role });
    this.text += text;
    return this;
  }
  done(): BannerLine {
    return { text: this.text, spans: this.spans };
  }
}

function isIdle(global: HomeDispatchGlobal): boolean {
  return global.running + global.waiting + global.blocked + global.ready + global.queued <= 0;
}

/** The count pieces from the shared formatter, without the slots (the banner is a glance, not the status line). */
function countSegments(global: HomeDispatchGlobal) {
  return statusSegments(global, { cap: BANNER_COUNT_CAP }).filter((segment) => segment.kind !== "slots");
}

/**
 * Why the mod cannot do its job (spec 7.21): one visible line above the prompt, drawn in the
 * banner's row after any banner lines, so a person who installed the mod can tell why something
 * did not work. With the daemon unreachable or headless mode off no banner is drawn, so the line
 * stands alone; a launcher failure happens after registration, so it shows beneath the banner.
 * A daemon that answered but chose not to offer the launcher (a resume, a non-interactive run,
 * `dispatch.launcher.prompt` off) is a correct outcome and has no reason. A version mismatch is not here: it keeps the
 * banner's own `MISMATCH` line.
 */
export const BANNER_REASONS = ["daemon-down", "headless-off", "launcher-failed"] as const;
export type BannerReason = (typeof BANNER_REASONS)[number];

const REASON_TEXT: Record<BannerReason, string> = {
  "daemon-down": `Mission Control isn't running. Open the app, then run ${COMMAND_HINT}.`,
  "headless-off": "Headless mode is off. Turn it on in Settings › Feature flags.",
  "launcher-failed": `The Mission Control start menu could not open. Run ${COMMAND_HINT}.`,
};

/** The one visible line for a reason, marked with the Mission Control mark like the banner's first line. */
export function bannerReasonLine(reason: BannerReason): string {
  return `${MISSION_CONTROL_MARK} ${REASON_TEXT[reason]}`;
}

/** The one banner line. Parts drop in a fixed order when 72 columns cannot hold them: the command hint, then the pane key, never the counts. */
export function dispatchBanner(input: DispatchBannerInput): BannerLine[] {
  if (input.versionMismatch) {
    return [new LineBuilder().add(MISSION_CONTROL_MARK, "mission-mark").add(` ${MISMATCH}`).done()];
  }
  const tails: string[] = [PANE_KEY_HINT[input.pane ?? "closed"]];
  if (!input.menuOffered) tails.push(COMMAND_HINT);
  // Widest first: everything, then without the command hint, then without the pane key.
  for (let keep = tails.length; keep >= 0; keep -= 1) {
    const line = compose(input.global, tails.slice(0, keep), `${STATUS_LABEL}${STATUS_LEAD}`);
    if (line.text.length <= BANNER_MAX_COLUMNS) return [line];
  }
  // Even the counts alone are too wide with the label (several counts past 999): the mark stands for it.
  return [compose(input.global, [], "")];
}

function compose(global: HomeDispatchGlobal, tails: readonly string[], label: string): BannerLine {
  const line = new LineBuilder().add(MISSION_CONTROL_MARK, "mission-mark").add(` ${label}`);
  if (isIdle(global)) {
    line.add(IDLE);
  } else {
    countSegments(global).forEach((segment, i) => {
      if (i > 0) line.add(STATUS_SEPARATOR);
      line.add(segment.text, SEGMENT_ROLE[segment.kind]);
    });
  }
  for (const part of tails) line.add(STATUS_SEPARATOR).add(part);
  return line.done();
}

/** The banner with no styling: one string per line. */
export function dispatchBannerPlain(input: DispatchBannerInput): string[] {
  return dispatchBanner(input).map((line) => line.text);
}
