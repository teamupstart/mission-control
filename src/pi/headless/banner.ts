import {
  HEALTH_LABEL,
  LOGO,
  OPEN_LABEL,
  STILL_DOT,
  bannerModel,
  type BannerModel,
  type KindStat,
  type Totals,
  type WorkRow,
} from "../../modv2/hooks/banner.ts";
import type { MissionStatus } from "../../modv2/hooks/status.ts";
import { keycap } from "@shared/headless-shortcuts.ts";
import { PI_CLIENT_WORDS } from "./client-words.ts";
import { cells, fit, hex, hexBg, spread, truncate } from "./text.ts";
import type { PiTheme } from "./types.ts";

/**
 * The banner above Pi's prompt. What it says is modv2's (`bannerModel`: the same three rows, words,
 * order and thresholds), so the two clients never disagree; only the drawing is Pi's, as lines a
 * widget returns. Claude's band takes focus and toggles the inbox on a bare `i`; Pi's banner is a widget
 * that never takes focus, so its toggle names the `ctrl+x i` chord instead, in modv2's words.
 */

/** The chord that opens and closes the inbox, modv2's (`HEADLESS_SHORTCUTS`), as its keycap reads. */
export const INBOX_CHORD = "ctrl+x i";
export const PI_TOGGLE_OPEN = keycap(INBOX_CHORD) + " Open inbox";
export const PI_TOGGLE_CLOSE = keycap(INBOX_CHORD) + " Close inbox";

/** Rows a widget may take above the prompt: enough for the card, as modv2's `ROWS_CARD`. */
const WIDGET_ROWS = 6;

/** Claude's border colours by name, in Pi's theme tokens. */
const BORDER_TOKEN: Record<string, string> = { inactive: "borderMuted", warning: "warning", error: "error" };

const TITLE = "Mission Control";
const SEPARATOR = { full: " · ", compact: "  " } as const;
const KINDS_GAP = { full: 3, compact: 2 } as const;

function logo(): string {
  // Each `▀` draws its top tile in the foreground and its bottom tile in the background.
  return LOGO.map((cell) => hexBg(cell.bottom, hex(cell.top, "▀"))).join("");
}

function totalsText(totals: Totals, theme: PiTheme): string {
  return totals.stats
    .map((s) => (totals.compact ? `${hex(s.color, "■ ")}${theme.bold(String(s.count))}` : `${theme.bold(String(s.count))}${theme.fg("dim", ` ${s.label}`)}`))
    .join(theme.fg("dim", totals.compact ? SEPARATOR.compact : SEPARATOR.full));
}

function kindText(k: KindStat, compact: boolean, theme: PiTheme): string {
  const idle = k.count === 0;
  const count = idle ? theme.fg("dim", String(k.count)) : theme.bold(String(k.count));
  const accent = (text: string) => (idle ? theme.fg("dim", text) : hex(k.color, text));
  return compact ? `${accent(`${k.label} `)}${count}` : `${accent(`${k.mark} `)}${theme.fg("dim", `${k.label} `)}${count}`;
}

function workText(work: WorkRow, theme: PiTheme): string {
  if (work.show === "unavailable") return theme.fg("dim", work.text);
  const gap = " ".repeat(work.compact ? KINDS_GAP.compact : KINDS_GAP.full);
  return work.kinds.map((k) => kindText(k, work.compact, theme)).join(gap);
}

function healthText(model: BannerModel, theme: PiTheme): string {
  const { before, url, after } = model.daemon;
  const parts = [theme.fg("dim", HEALTH_LABEL)];
  parts.push(`${hex(model.healthColor, STILL_DOT[model.health])} ${theme.fg("dim", before)}${url ? theme.fg(model.daemon.isLink ? "accent" : "dim", url) : ""}${theme.fg("dim", after)}`);
  if (model.foreman) parts.push(`${hex(model.foreman.color, "●")} ${model.foreman.word === "Foreman off" ? theme.fg("dim", model.foreman.word) : model.foreman.word}`);
  if (model.open) parts.push(theme.fg("accent", OPEN_LABEL));
  return parts.join("  ");
}

/**
 * The banner's lines for `status` at `width`, or none when modv2's model draws nothing (the flag is
 * off). `inboxOpen` is the toggle's state, or null where the inbox is not available.
 */
export function bannerLines(status: MissionStatus, width: number, theme: PiTheme, inboxOpen: boolean | null): string[] {
  const model = bannerModel(status, width, WIDGET_ROWS, PI_CLIENT_WORDS);
  if (!model) return [];
  const card = model.frame === "card";
  const inner = width - (card ? 4 : 2);
  const brand = `${logo()} ${theme.bold(TITLE)}`;
  const toggle = inboxOpen === null ? "" : theme.fg("dim", inboxOpen ? PI_TOGGLE_CLOSE : PI_TOGGLE_OPEN);
  const rows = [
    spread(brand, model.totals ? totalsText(model.totals, theme) : "", inner),
    ...(card ? [""] : []),
    truncate(workText(model.work, theme), inner),
    toggle ? spread(truncate(healthText(model, theme), inner - cells(toggle) - 1), toggle, inner) : truncate(healthText(model, theme), inner),
  ];
  if (!card) return rows.map((row) => ` ${fit(row, inner)} `);
  const border = (text: string) => theme.fg(BORDER_TOKEN[model.borderColor] ?? "borderMuted", text);
  return [
    border(`╭${"─".repeat(width - 2)}╮`),
    ...rows.map((row) => `${border("│")} ${fit(row, inner)} ${border("│")}`),
    border(`╰${"─".repeat(width - 2)}╯`),
  ];
}
