import { z } from "zod";

// The Copilot console (Phase 3 of `docs/plans/copilot/`): its persisted UI state (`ui.copilot`),
// and the static first-run greeting. Browser-safe: no `node:` imports, and nothing that imports the
// protocol, which imports this. See `docs/copilot.md#the-console`.

// ---- persisted console state (`ui.copilot`) ----

/** Peek is a bar with the composer, Half is 40% of the window and Tall is 85%. Persisted: append only. */
export const COPILOT_CONSOLE_SIZES = ["peek", "half", "tall"] as const;
export type CopilotConsoleSize = (typeof COPILOT_CONSOLE_SIZES)[number];

/** Where the console docks: along the bottom edge, or full height on the left. */
export const COPILOT_CONSOLE_DOCKS = ["bottom", "left"] as const;
export type CopilotConsoleDock = (typeof COPILOT_CONSOLE_DOCKS)[number];

/** The left dock's width bounds and default, in pixels. */
export const COPILOT_LEFT_WIDTH_MIN = 300;
export const COPILOT_LEFT_WIDTH_MAX = 600;
export const COPILOT_LEFT_WIDTH_DEFAULT = 380;

/** The bottom dock's height as a percentage of the window, per size that is one. */
export const COPILOT_SIZE_PERCENT: Readonly<Record<Exclude<CopilotConsoleSize, "peek">, number>> = { half: 40, tall: 85 };

/** The bounds a dragged bottom dock keeps, in percent of the window, and one arrow-key step. */
export const COPILOT_HEIGHT_MIN_PERCENT = 20;
export const COPILOT_HEIGHT_MAX_PERCENT = 85;
export const COPILOT_HEIGHT_STEP_PERCENT = 5;

export const COPILOT_CONSOLE_DEFAULTS = Object.freeze({
  dock: "bottom" as CopilotConsoleDock,
  size: "half" as CopilotConsoleSize,
  open: false,
  leftWidth: COPILOT_LEFT_WIDTH_DEFAULT,
  /** A dragged bottom-dock height in percent, or null for the size's own. A size button clears it. */
  heightPercent: null as number | null,
});

/** A width inside the left dock's bounds, rounded to a whole pixel. */
export function clampCopilotLeftWidth(width: number): number {
  if (!Number.isFinite(width)) return COPILOT_LEFT_WIDTH_DEFAULT;
  return Math.round(Math.min(COPILOT_LEFT_WIDTH_MAX, Math.max(COPILOT_LEFT_WIDTH_MIN, width)));
}

/**
 * `ui.copilot` as stored. Every field reads leniently, like `skin`: a value a newer build adds
 * reads as the default after a downgrade instead of failing the whole `ui` record, and a record
 * stored before the console existed reads every default.
 */
export const CopilotConsoleConfigSchema = z.object({
  dock: z.enum(COPILOT_CONSOLE_DOCKS).default(COPILOT_CONSOLE_DEFAULTS.dock).catch(COPILOT_CONSOLE_DEFAULTS.dock),
  size: z.enum(COPILOT_CONSOLE_SIZES).default(COPILOT_CONSOLE_DEFAULTS.size).catch(COPILOT_CONSOLE_DEFAULTS.size),
  open: z.boolean().default(COPILOT_CONSOLE_DEFAULTS.open).catch(COPILOT_CONSOLE_DEFAULTS.open),
  leftWidth: z.number().default(COPILOT_CONSOLE_DEFAULTS.leftWidth).transform(clampCopilotLeftWidth)
    .catch(COPILOT_CONSOLE_DEFAULTS.leftWidth),
  heightPercent: z.number().int().min(COPILOT_HEIGHT_MIN_PERCENT).max(COPILOT_HEIGHT_MAX_PERCENT).nullable()
    .default(COPILOT_CONSOLE_DEFAULTS.heightPercent).catch(COPILOT_CONSOLE_DEFAULTS.heightPercent),
}).prefault({});
export type CopilotConsoleConfig = z.infer<typeof CopilotConsoleConfigSchema>;

/** The strict write form: the whole object, and an unknown size or side is a 400. */
export const CopilotConsoleConfigPatchSchema = z.object({
  dock: z.enum(COPILOT_CONSOLE_DOCKS),
  size: z.enum(COPILOT_CONSOLE_SIZES),
  open: z.boolean(),
  leftWidth: z.number().int().min(COPILOT_LEFT_WIDTH_MIN).max(COPILOT_LEFT_WIDTH_MAX),
  heightPercent: z.number().int().min(COPILOT_HEIGHT_MIN_PERCENT).max(COPILOT_HEIGHT_MAX_PERCENT).nullable(),
}).strict();

// ---- the first run ----

/** The static greeting the console shows while Copilot's conversation has no turns. */
export const COPILOT_GREETING = "Hi, I'm Copilot. I know how Mission Control works and I can do things in it for you.";

/**
 * The one-line privacy and spend note under the greeting. Copilot starts with Mission Control and,
 * while **Daily wake** is on, wakes once a day within its loop's rolling spend cap
 * (`docs/copilot.md#on-by-default`), so it does spend before you ask. Built from the live run's
 * own values, so an override of the cap or a wake switched off reads true here too. `dailyWake`
 * is null while neither the learner view nor the run has said, and the note then names no cadence.
 */
export function copilotPrivacyNote(settings: { dailyWake: boolean | null; spendCapUsd: number | null }): string {
  const reads = "Copilot reads Mission Control's own records, never the content of your sessions.";
  if (settings.dailyWake === null) return `${reads} It starts with Mission Control.`;
  if (!settings.dailyWake) return `${reads} It starts with Mission Control, then waits for you.`;
  const cap = settings.spendCapUsd;
  const within = cap === null ? "" : `, within a ${Number.isInteger(cap) ? `$${cap}` : `$${cap.toFixed(2)}`} cap per rolling 24 hours`;
  return `${reads} It starts with Mission Control and checks in once a day${within}.`;
}

/** The starter chips. Choosing one sends its text as your first message. */
export const COPILOT_STARTERS = ["What should I set up first?", "How do I dispatch a task?", "What can you do?"] as const;
