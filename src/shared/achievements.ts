// The built-in achievements catalogue: every one-off achievement, every ladder and its tiers, and
// the five Mission Control levels with the achievements that gate them.
//
// Browser-safe, like everything in `shared/`: the daemon's tracker and the dashboard both read
// this one catalogue. See `docs/achievements.md` for the rules it encodes.
//
// PERSISTED AND APPEND-ONLY. An achievement id, a ladder id and every unlock key built from them
// (`unlockKey`) are written to `achievement_unlocks` on operators' machines. Never rename one,
// never reuse a retired one, and never change a ladder's existing thresholds: a stored key that
// no longer names its achievement would show the wrong thing as earned.

import { resolveFeatureFlag, type FeatureFlagId, type FeatureFlagsConfig } from "./feature-flags.ts";
import type { TaskKind } from "./types.ts";

/** The catalogue's groups. Ladders are their own group, listed in `LADDERS`. */
export const ACHIEVEMENT_GROUPS = ["first-time", "discovery", "craft"] as const;
export type AchievementGroup = (typeof ACHIEVEMENT_GROUPS)[number];

/**
 * Whether an achievement can unlock from records that already exist when achievements are first
 * turned on (`backfill`), or counts only from that day (`live`).
 */
export type AchievementStart = "backfill" | "live";

/**
 * A monochrome emblem drawn from skin tokens: a task kind's own icon for the first-time group and
 * the task-kind ladders, or a single glyph for everything else.
 */
export type AchievementEmblem = { kind: "task"; task: TaskKind } | { kind: "glyph"; glyph: string };

/**
 * When an achievement is shown. An achievement whose feature is behind a preview flag, or behind
 * an integration that is not offered, is hidden while unavailable, and no level depends on one.
 */
export interface AchievementAvailability {
  /** Shown only while this preview flag is on. */
  flag?: FeatureFlagId;
  /** Shown only while the pipeline integration is offered (`CONDUCTOR_INTEGRATION_ENABLED`). */
  pipelineIntegration?: true;
}

export interface AchievementDef {
  /** Persisted unlock key. Kebab-case, never renamed or reused. */
  readonly id: string;
  readonly group: AchievementGroup;
  readonly name: string;
  /** What to do to unlock it, shown while it is locked. Every locked achievement says how. */
  readonly how: string;
  /**
   * The how-to shown instead of `how` while the `voice` flag is off. Voice achievements are always
   * shown, untagged, and tell the operator to turn Voice on first.
   */
  readonly howWithoutVoice?: string;
  /** What happened, shown once it is unlocked. */
  readonly did: string;
  readonly emblem: AchievementEmblem;
  readonly start: AchievementStart;
  /** The level this achievement gates, derived from `LEVELS`. */
  readonly gatesLevel?: number;
  /**
   * True when the unlock is the operator's own action rather than an outcome. While a guided tour
   * is in progress no hands-on achievement unlocks.
   */
  readonly handsOn: boolean;
  readonly availability?: AchievementAvailability;
}

export interface LadderDef {
  /** Persisted ladder id. A tier's unlock key is `<id>:<threshold>`. */
  readonly id: string;
  readonly name: string;
  /** What the ladder counts. */
  readonly counts: string;
  readonly emblem: AchievementEmblem;
  /** Ascending thresholds. Append-only: a new tier may only be added above the last. */
  readonly tiers: readonly number[];
  /** The tiers that gate a level, threshold to level, derived from `LEVELS`. */
  readonly gateTiers: Readonly<Record<number, number>>;
}

export interface LevelDef {
  readonly level: number;
  readonly name: string;
  /** The Yegge level this one lines up with, null for level 0. */
  readonly yegge: number | null;
  /** Yegge's own description of that level. */
  readonly yeggeLine: string;
  /** Unlock keys, every one of which must be unlocked to earn the level. */
  readonly gates: readonly string[];
}

/** A one-off's key is its id; a ladder tier's is `<ladderId>:<threshold>`. */
export function unlockKey(id: string, threshold?: number): string {
  return threshold === undefined ? id : `${id}:${threshold}`;
}

/** The ladder id and threshold of a tier's unlock key, or null for a one-off's key. */
export function parseTierKey(key: string): { ladderId: string; threshold: number } | null {
  const at = key.lastIndexOf(":");
  if (at <= 0) return null;
  const threshold = Number(key.slice(at + 1));
  return Number.isSafeInteger(threshold) && threshold > 0 ? { ladderId: key.slice(0, at), threshold } : null;
}

const task = (kind: TaskKind): AchievementEmblem => ({ kind: "task", task: kind });
const glyph = (value: string): AchievementEmblem => ({ kind: "glyph", glyph: value });
const VOICE_FIRST = "Turn on Voice addressing in Settings > Feature flags first.";

/**
 * The five levels. Level 0 is everyone's start; levels 1 to 4 line up with Steve Yegge's levels 5
 * to 8, the four about coding agents. A level is earned when every gate is unlocked, in order.
 * No gate may depend on a preview flag or an integration.
 */
export const LEVELS: readonly LevelDef[] = [
  { level: 0, name: "Newcomer", yegge: null, yeggeLine: "Everyone starts here.", gates: [] },
  { level: 1, name: "Solo", yegge: 5, yeggeLine: "One CLI agent, YOLO", gates: ["first-ship"] },
  {
    level: 2, name: "Squad", yegge: 6, yeggeLine: "About 3 to 5 agents in parallel",
    gates: ["three-at-once", unlockKey("prs-shipped", 50), "on-the-calendar"],
  },
  {
    level: 3, name: "Fleet", yegge: 7, yeggeLine: "10 or more agents, managed by hand",
    gates: ["ten-at-once", unlockKey("prs-shipped", 250), "standing-orders"],
  },
  {
    level: 4, name: "Orchestrator", yegge: 8, yeggeLine: "Building your own orchestrator",
    gates: ["command-deck", "your-own-resident", "workflow-author"],
  },
];

export const MAX_LEVEL = LEVELS.length - 1;

function gatedLevel(key: string): number | undefined {
  return LEVELS.find((level) => level.gates.includes(key))?.level;
}

type RawAchievement = Omit<AchievementDef, "gatesLevel">;

const RAW_ACHIEVEMENTS: readonly RawAchievement[] = [
  // ---- First time per task kind. Outcomes: automation-dispatched tasks count. ----
  {
    id: "first-ship", group: "first-time", name: "First ship", emblem: task("ship"), start: "backfill", handsOn: false,
    how: "Merge a pull request from a ship task.", did: "A pull request from a ship task merged.",
  },
  {
    id: "first-fix", group: "first-time", name: "First fix", emblem: task("bugfix"), start: "backfill", handsOn: false,
    how: "Merge a pull request from a bugfix task.", did: "A pull request from a bugfix task merged.",
  },
  {
    id: "first-plan", group: "first-time", name: "First plan", emblem: task("plan"), start: "backfill", handsOn: false,
    how: "Get a plan task's plan approved.", did: "A plan task's plan was approved.",
  },
  {
    id: "first-scout", group: "first-time", name: "First scout", emblem: task("scout"), start: "backfill", handsOn: false,
    how: "Finish a scout task so its report lands in the archive.", did: "A scout task finished and its report is in the archive.",
  },
  {
    id: "first-chat", group: "first-time", name: "First chat", emblem: task("chat"), start: "backfill", handsOn: false,
    how: "Complete a chat task.", did: "A chat task was completed.",
  },
  {
    id: "first-document", group: "first-time", name: "First document", emblem: task("document"), start: "backfill", handsOn: false,
    how: "Merge a pull request from a document task.", did: "A pull request from a document task merged.",
  },
  {
    id: "first-resident", group: "first-time", name: "First resident", emblem: task("resident"), start: "backfill", handsOn: false,
    how: "Launch a resident from a resident profile.", did: "A resident launched from a resident profile.",
  },
  {
    id: "first-pipeline", group: "first-time", name: "First pipeline", emblem: task("pipeline"), start: "backfill", handsOn: false,
    how: "Finish a pipeline task.", did: "A pipeline task finished.", availability: { pipelineIntegration: true },
  },

  // ---- Discovery. Each one teaches a feature; its locked text says how to try it. ----
  {
    id: "tour-guide", group: "discovery", name: "Tour guide", emblem: glyph("⟡"), start: "live", handsOn: false,
    how: "Finish any guided tour, right to its last step.", did: "You finished a guided tour.",
  },
  {
    id: "three-at-once", group: "discovery", name: "Three at once", emblem: glyph("⁂"), start: "live", handsOn: false,
    how: "Have three sessions working at the same moment.", did: "Three sessions were working at the same moment.",
  },
  {
    id: "ten-at-once", group: "discovery", name: "Ten at once", emblem: glyph("⣿"), start: "live", handsOn: false,
    how: "Have ten sessions working at the same moment.", did: "Ten sessions were working at the same moment.",
  },
  {
    id: "command-deck", group: "discovery", name: "Command deck", emblem: glyph("◈"), start: "live", handsOn: false,
    how: "At one moment, have ten sessions working, a session holding an approved control grant over other sessions, and a resident running.",
    did: "Ten sessions were working while one directed others and a resident ran.",
  },
  {
    id: "shelved-for-later", group: "discovery", name: "Shelved for later", emblem: glyph("⊟"), start: "live", handsOn: false,
    how: "Put a task in the backlog, then dispatch it later.", did: "A task that waited in the backlog was dispatched.",
  },
  {
    id: "bring-your-own-work", group: "discovery", name: "Bring your own work", emblem: glyph("⇲"), start: "backfill", handsOn: false,
    how: "Set up a task source and let it file its first backlog item.", did: "A task source filed its first backlog item.",
  },
  {
    id: "reviewer", group: "discovery", name: "Reviewer", emblem: glyph("⊜"), start: "backfill", handsOn: true,
    how: "Approve, or request changes on, a diff or plan an agent pushed for review.", did: "You reviewed work an agent pushed for review.",
  },
  {
    id: "answered", group: "discovery", name: "Answered", emblem: glyph("⁇"), start: "backfill", handsOn: true,
    how: "Answer an agent's question card yourself.", did: "You answered an agent's question card.",
  },
  {
    id: "read-the-report", group: "discovery", name: "Read the report", emblem: glyph("▤"), start: "backfill", handsOn: true,
    how: "Mark an agent report read, or reply to it.", did: "You read an agent's report.",
  },
  {
    id: "unstuck", group: "discovery", name: "Unstuck", emblem: glyph("⤴"), start: "live", handsOn: true,
    how: "Act on a Stuck row in the inbox.", did: "You acted on a Stuck row in the inbox.",
  },
  {
    id: "call-sign", group: "discovery", name: "Call sign", emblem: glyph("@"), start: "live", handsOn: true,
    how: "Give a session a call sign yourself.", howWithoutVoice: `${VOICE_FIRST} Then give a session a call sign yourself.`,
    did: "You gave a session a call sign.",
  },
  {
    id: "speak-up", group: "discovery", name: "Speak up", emblem: glyph("◉"), start: "backfill", handsOn: true,
    how: "Speak a message that gets routed to an agent.", howWithoutVoice: `${VOICE_FIRST} Then speak a message that gets routed to an agent.`,
    did: "A message you spoke was routed to an agent.",
  },
  {
    id: "line-by-line", group: "discovery", name: "Line by line", emblem: glyph("¶"), start: "live", handsOn: true,
    how: "Send a line comment from the files viewer.", did: "You sent a line comment from the files viewer.",
  },
  {
    id: "second-opinion", group: "discovery", name: "Second opinion", emblem: glyph("⚖"), start: "live", handsOn: true,
    how: "Turn Foreman on and send one of its drafted answers.", did: "You sent one of Foreman's drafted answers.",
  },
  {
    id: "workflow-author", group: "discovery", name: "Workflow author", emblem: glyph("⌗"), start: "backfill", handsOn: true,
    how: "Publish a workflow you made, then let a run of it complete.", did: "A workflow you made was published and a run of it completed.",
  },
  {
    id: "ensemble-conductor", group: "discovery", name: "Ensemble conductor", emblem: glyph("⋈"), start: "backfill", handsOn: false,
    how: "Run an ensemble to completion.", did: "An ensemble run completed.",
  },
  {
    id: "on-the-calendar", group: "discovery", name: "On the calendar", emblem: glyph("▦"), start: "backfill", handsOn: true,
    how: "Create a recurring mission.", did: "You created a recurring mission.",
  },
  {
    id: "standing-orders", group: "discovery", name: "Standing orders", emblem: glyph("↻"), start: "backfill", handsOn: false,
    how: "Set up a recurring mission or backlog autopilot, and have a task it dispatches merge its pull request.",
    did: "Work you set to run on its own shipped a pull request.",
  },
  {
    id: "your-own-resident", group: "discovery", name: "Your own resident", emblem: glyph("⌂"), start: "backfill", handsOn: true,
    how: "Create a resident profile of your own.", did: "You created a resident profile of your own.",
  },
  {
    id: "trusted-hands", group: "discovery", name: "Trusted hands", emblem: glyph("◆"), start: "backfill", handsOn: false,
    how: "Trust a repository for YOLO, and have it merge a pull request.", did: "A repository you trusted for YOLO merged a pull request.",
  },
  {
    id: "away-and-back", group: "discovery", name: "Away and back", emblem: glyph("☾"), start: "live", handsOn: true,
    how: "Come back from Away mode and open the digest.", did: "You came back from Away mode and opened the digest.",
  },
  {
    id: "equipped", group: "discovery", name: "Equipped", emblem: glyph("⌬"), start: "live", handsOn: true,
    how: "Switch on a skill in Settings.", did: "You switched on a skill in Settings.",
  },
  {
    id: "archivist", group: "discovery", name: "Archivist", emblem: glyph("⌖"), start: "backfill", handsOn: true,
    how: "Publish an inbox report as a scout.", did: "You published an inbox report as a scout.",
  },

  // ---- Craft. Good practice; none penalises an agent for asking. ----
  {
    id: "clean-bill", group: "craft", name: "Clean bill", emblem: glyph("✓"), start: "live", handsOn: false,
    how: "Have the GitHub Inspector pass a pull request on its first review.", did: "The Inspector passed a pull request on its first review.",
  },
  {
    id: "green-first-time", group: "craft", name: "Green first time", emblem: glyph("●"), start: "live", handsOn: false,
    how: "Have CI pass on a pull request's first push.", did: "CI passed on a pull request's first push.",
  },
  {
    id: "right-first-time", group: "craft", name: "Right first time", emblem: glyph("◎"), start: "backfill", handsOn: false,
    how: "Get a plan approved with no revisions.", did: "A plan was approved with no revisions.",
  },
  {
    id: "stack-landed", group: "craft", name: "Stack landed", emblem: glyph("≣"), start: "backfill", handsOn: false,
    how: "Merge every pull request in a stacked chain.", did: "Every pull request in a stacked chain merged.",
  },
  {
    id: "plan-to-production", group: "craft", name: "Plan to production", emblem: glyph("⇶"), start: "backfill", handsOn: false,
    how: "Merge every phase task of a phased plan.", did: "Every phase task of a phased plan merged.",
  },
  {
    id: "lesson-learned", group: "craft", name: "Lesson learned", emblem: glyph("✎"), start: "live", handsOn: true,
    how: "Approve a memory from a retro.", did: "You approved a memory from a retro.",
  },
  {
    id: "back-to-green", group: "craft", name: "Back to green", emblem: glyph("↺"), start: "live", handsOn: false,
    how: "Have an agent fix a pull request whose CI failed, then merge it.", did: "A pull request came back to green after failing CI, and merged.",
  },
  {
    id: "not-a-nit", group: "craft", name: "Not a nit", emblem: glyph("∅"), start: "live", handsOn: false,
    how: "Have the Inspector finish reviewing a pull request without a single comment.", did: "The Inspector reviewed a pull request without a single comment.",
  },
];

/** Every one-off achievement, in display order within each group. */
export const ACHIEVEMENTS: readonly AchievementDef[] = RAW_ACHIEVEMENTS.map((def) => {
  const level = gatedLevel(def.id);
  return level === undefined ? def : { ...def, gatesLevel: level };
});

type RawLadder = Omit<LadderDef, "gateTiers">;

const RAW_LADDERS: readonly RawLadder[] = [
  {
    id: "prs-shipped", name: "PRs shipped", emblem: task("ship"),
    counts: "Merged pull requests opened from Mission Control sessions",
    tiers: [1, 10, 50, 100, 250, 500, 1_000, 2_500, 5_000],
  },
  {
    id: "tasks-completed", name: "Tasks completed", emblem: glyph("☑"),
    counts: "Tasks of any kind that reach done", tiers: [1, 10, 50, 100, 500, 1_000],
  },
  {
    id: "plans-approved", name: "Plans approved", emblem: task("plan"),
    counts: "Plans you approved", tiers: [1, 10, 50, 100, 500],
  },
  {
    id: "questions-answered", name: "Questions answered", emblem: glyph("⁇"),
    counts: "Question cards answered, by hand, voice or Foreman", tiers: [1, 10, 50, 100, 500, 1_000],
  },
  {
    id: "ensembles-run", name: "Ensembles run", emblem: glyph("⋈"),
    counts: "Ensemble runs that complete", tiers: [1, 5, 10, 25, 50],
  },
  {
    id: "repositories-shipped", name: "Repositories shipped to", emblem: glyph("⑂"),
    counts: "Different repositories with at least one shipped pull request", tiers: [1, 3, 5, 10, 25],
  },
];

/** Every ladder. Each tier is its own unlock. */
export const LADDERS: readonly LadderDef[] = RAW_LADDERS.map((ladder) => ({
  ...ladder,
  gateTiers: Object.fromEntries(ladder.tiers.flatMap((threshold) => {
    const level = gatedLevel(unlockKey(ladder.id, threshold));
    return level === undefined ? [] : [[threshold, level]];
  })),
}));

export type LadderValues = Readonly<Record<string, number>>;

/** Every unlock key the catalogue defines: each one-off, then each ladder tier. */
export const ALL_UNLOCK_KEYS: readonly string[] = [
  ...ACHIEVEMENTS.map((def) => def.id),
  ...LADDERS.flatMap((ladder) => ladder.tiers.map((threshold) => unlockKey(ladder.id, threshold))),
];

const KNOWN_KEYS = new Set(ALL_UNLOCK_KEYS);

/** Whether `key` names a one-off or ladder tier this catalogue defines. */
export function isKnownUnlockKey(key: string): boolean {
  return KNOWN_KEYS.has(key);
}

export function achievementById(id: string): AchievementDef | undefined {
  return ACHIEVEMENTS.find((def) => def.id === id);
}

export function ladderById(id: string): LadderDef | undefined {
  return LADDERS.find((ladder) => ladder.id === id);
}

/** The unlock keys of every tier of `ladderId` at or below `value`. */
export function tierKeysReached(ladderId: string, value: number): string[] {
  const ladder = ladderById(ladderId);
  if (!ladder) return [];
  return ladder.tiers.filter((threshold) => value >= threshold).map((threshold) => unlockKey(ladder.id, threshold));
}

/**
 * The highest level whose gates, and every lower level's gates, are all unlocked. Gates are never
 * subject to availability, so this needs no flags.
 */
export function computeLevel(unlocked: ReadonlySet<string> | readonly string[]): number {
  const has = unlocked instanceof Set ? unlocked : new Set(unlocked);
  let reached = 0;
  for (const level of LEVELS) {
    if (!level.gates.every((key) => has.has(key))) break;
    reached = level.level;
  }
  return reached;
}

export interface AchievementAvailabilityContext {
  flags: FeatureFlagsConfig;
  /** Whether the pipeline integration is offered (`CONDUCTOR_INTEGRATION_ENABLED`). */
  pipelineIntegration: boolean;
}

/** Whether `def` is shown. Progress made while it is hidden still counts once it appears. */
export function achievementAvailable(def: AchievementDef, context: AchievementAvailabilityContext): boolean {
  const rule = def.availability;
  if (!rule) return true;
  if (rule.flag && !resolveFeatureFlag(rule.flag, context.flags)) return false;
  if (rule.pipelineIntegration && !context.pipelineIntegration) return false;
  return true;
}

// ---- The achievements view: what `GET /api/achievements` and the `achievements` event carry. ----

/** Who unlocked it: the one-time backfill from existing records, or a live evaluation. */
export type AchievementUnlockSource = "backfill" | "live";

/**
 * The kinds of unlock batch. `live` and `backfill` hold their own unlocks; `back-on` holds the
 * unlocks of the quiet batches merged into it when the off switch was turned back on.
 */
export const ACHIEVEMENT_BATCH_KINDS = ["live", "backfill", "back-on"] as const;
export type AchievementBatchKind = (typeof ACHIEVEMENT_BATCH_KINDS)[number];

/**
 * Persisted in `achievement_batches.status`, so append-only. A batch is undelivered while it is
 * `pending`. `quiet` was created while the off switch was off; `merged` is a quiet batch folded
 * into a `back-on` batch. `celebrated` is a pending batch a dashboard has shown; `digest` was
 * created during Away mode, so its lines wait for the "While you were away" card rather than a
 * celebration; `digest-claimed` is a digest batch whose lines a dashboard has shown. No path
 * turns a `digest` or `digest-claimed` batch back into `pending`.
 */
export const ACHIEVEMENT_BATCH_STATUSES = ["pending", "quiet", "merged", "celebrated", "digest", "digest-claimed"] as const;
export type AchievementBatchStatus = (typeof ACHIEVEMENT_BATCH_STATUSES)[number];

export interface AchievementUnlockView {
  key: string;
  unlockedAt: number;
  source: AchievementUnlockSource;
}

export interface AchievementBatchView {
  id: string;
  kind: AchievementBatchKind;
  createdAt: number;
  /** The keys it unlocked; for a `back-on` batch, the keys of the batches merged into it. */
  keys: string[];
  levelBefore: number;
  /** The level reached, present only when the level rose. */
  levelReached: number | null;
}

export interface AchievementsView {
  /** The off switch (`UiConfig.achievementsEnabled`). Tracking continues while it is off. */
  enabled: boolean;
  level: number;
  unlocks: AchievementUnlockView[];
  /** Each ladder's current value, by ladder id. A ladder never reported is absent. */
  ladders: Record<string, number>;
  /** Undelivered batches, oldest first. */
  batches: AchievementBatchView[];
  /** When achievements were first turned on, the day the Live achievements started counting. */
  firstEnabledAt: number | null;
  /**
   * Whether a guided tour is running in any dashboard window. While it is, no hands-on
   * achievement unlocks (Tour guide excepted) and every window holds its celebrations.
   */
  tourActive: boolean;
  /**
   * True while Away mode is off and a batch created during it is still `digest`: its lines are
   * waiting for a "While you were away" card. A dashboard reads the digest when it sees this,
   * whether or not it saw the return, and the dashboard's receipt turns it false everywhere.
   */
  awayDigestWaiting: boolean;
}

/**
 * Whether achievements are shown: the `achievements` preview flag is on and Settings >
 * Achievements has not turned them off (`UiConfig.achievementsEnabled`). The ✦ glyph, its
 * Display > Title bar row (in the dashboard and in `mission_settings`) and the palette row follow
 * this. The page and the Settings category follow the flag alone: the page shows its off state,
 * and the category keeps the switch.
 */
export function achievementsShown(flagOn: boolean, enabled: boolean): boolean {
  return flagOn && enabled;
}
