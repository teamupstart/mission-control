// The Career track's model: the daemon's achievements view folded against the catalogue into
// what the page draws. Pure, so the counts, dates, gates and tick positions are tested without a
// DOM (`test/achievements-page-model.test.ts`), and so Phase 5's dialogs can draw the same track
// from the same numbers.

import {
  ACHIEVEMENTS,
  LADDERS,
  LEVELS,
  MAX_LEVEL,
  achievementAvailable,
  ladderById,
  parseTierKey,
  unlockKey,
  type AchievementDef,
  type AchievementGroup,
  type AchievementUnlockView,
  type AchievementsView,
  type LadderDef,
  type LevelDef,
} from "@shared/achievements.ts";
import type { FeatureFlagsConfig } from "@shared/feature-flags.ts";

/** What the page needs beyond the view: which gated achievements are offered, and the clock. */
export interface AchievementsModelContext {
  flags: FeatureFlagsConfig;
  /** Whether the pipeline integration is offered (`CONDUCTOR_INTEGRATION_ENABLED`). */
  pipelineIntegration: boolean;
  /** Whether the `voice` preview is on, which picks the voice achievements' how-to. */
  voice: boolean;
  now: number;
}

export interface AchievementItemModel {
  def: AchievementDef;
  unlock: AchievementUnlockView | null;
  /** What you did, once unlocked; how to unlock it, while locked. */
  text: string;
  /** The small date line: a day, "Before 28 Nov", "Just now" or "Locked". */
  when: string;
  /** A tag naming the feature an availability rule gates it on, e.g. "Pipeline integration". */
  featureTag: string | null;
}

export interface AchievementGroupModel {
  id: AchievementGroup;
  title: string;
  blurb: string;
  items: AchievementItemModel[];
  earned: number;
}

export interface LadderTickModel {
  threshold: number;
  label: string;
  /** Percent along the rail, log-spaced so 1 and 1,000 both have room. */
  at: number;
  reached: boolean;
  /** The level this tier gates, if any. */
  gatesLevel: number | null;
}

export interface LadderModel {
  def: LadderDef;
  value: number;
  /** The next tier above the value, or null once every tier is reached. */
  next: number | null;
  reachedTiers: number;
  /** Percent of the rail the value fills. */
  fill: number;
  ticks: LadderTickModel[];
}

export interface GateModel {
  key: string;
  label: string;
  done: boolean;
  /** A ladder gate's progress toward its tier; null for a one-off gate. */
  progress: { value: number; tier: number } | null;
  /** How to meet it, shown on a Next stop card. */
  how: string;
  /** The achievement or ladder this gate belongs to, for its emblem. */
  achievement: AchievementDef | null;
  ladder: LadderDef | null;
}

export type StationState = "done" | "current" | "next" | "future";

export interface StationModel {
  level: LevelDef;
  state: StationState;
  gates: GateModel[];
}

export interface AchievementsModel {
  level: number;
  /** Earned and total over the unlocks currently offered: available one-offs and every tier. */
  earned: number;
  total: number;
  groups: AchievementGroupModel[];
  ladders: LadderModel[];
  /** Tiers reached across every ladder, and how many tiers there are. */
  tiersEarned: number;
  tiersTotal: number;
  stations: StationModel[];
  /** Percent of the track's rail that is filled: whole levels, plus progress toward the next. */
  railFill: number;
  /** The level after the current one and its gates, or null at the top level. */
  next: StationModel | null;
}

const GROUP_COPY: Record<AchievementGroup, { title: string; blurb: string }> = {
  "first-time": {
    title: "First time per task kind",
    blurb: "One for each task kind. Outcomes count, however the task was dispatched.",
  },
  discovery: {
    title: "Discovery",
    blurb: "Each one teaches a feature. Some count only your own action; the how-to says which.",
  },
  craft: {
    title: "Craft",
    blurb: "Good practice. None of these penalise an agent for asking a question.",
  },
};

/** The groups in the order the page draws them in its right-hand column. */
const GROUP_ORDER: readonly AchievementGroup[] = ["first-time", "discovery", "craft"];

export const LADDERS_BLURB = "Counts of real outcomes. Automation counts here. Every tier is its own unlock.";

export const TRACK_CAPTION =
  "Levels 1 to 4 follow Steve Yegge's levels 5 to 8, the levels about coding agents, and level 5 goes beyond them. A level needs every achievement listed under it.";

export const TOP_LEVEL_CAPTION = "The highest level for now; more may come in a later release.";

/** How recent a live unlock reads as "Just now" rather than its day. */
export const JUST_NOW_MS = 10 * 60_000;

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const DAY_AND_YEAR = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

function day(at: number, now: number): string {
  return new Date(at).getFullYear() === new Date(now).getFullYear() ? DAY.format(at) : DAY_AND_YEAR.format(at);
}

/**
 * The date line of one unlock. A backfilled unlock happened some time before achievements were
 * turned on, so it says "Before" that day rather than claiming the day the backfill ran.
 */
export function unlockWhen(unlock: AchievementUnlockView | null, firstEnabledAt: number | null, now: number): string {
  if (!unlock) return "Locked";
  if (unlock.source === "backfill") return `Before ${day(firstEnabledAt ?? unlock.unlockedAt, now)}`;
  if (now - unlock.unlockedAt < JUST_NOW_MS) return "Just now";
  return day(unlock.unlockedAt, now);
}

function featureTag(def: AchievementDef): string | null {
  if (def.availability?.pipelineIntegration) return "Pipeline integration";
  return null;
}

/** A ladder's rail position for a value: log-spaced against its top tier. */
export function ladderPosition(value: number, top: number): number {
  if (value <= 0) return 0;
  return Math.min(100, (Math.log10(value + 1) / Math.log10(top + 1)) * 100);
}

/** A tier's short label on the rail: "50", "1k", "2.5k". */
export function tierLabel(threshold: number): string {
  return threshold >= 1000 ? `${threshold / 1000}k` : String(threshold);
}

function gateLevelOf(ladder: LadderDef, threshold: number): number | null {
  return ladder.gateTiers[threshold] ?? null;
}

export function ladderModel(def: LadderDef, value: number): LadderModel {
  const top = def.tiers[def.tiers.length - 1]!;
  return {
    def,
    value,
    next: def.tiers.find((threshold) => threshold > value) ?? null,
    reachedTiers: def.tiers.filter((threshold) => value >= threshold).length,
    fill: ladderPosition(value, top),
    ticks: def.tiers.map((threshold) => ({
      threshold,
      label: tierLabel(threshold),
      at: ladderPosition(threshold, top),
      reached: value >= threshold,
      gatesLevel: gateLevelOf(def, threshold),
    })),
  };
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** How to unlock a one-off: its voice-first how-to while the `voice` preview is off, when it has one. */
export function achievementHow(def: AchievementDef, voice: boolean): string {
  return !voice && def.howWithoutVoice ? def.howWithoutVoice : def.how;
}

/**
 * One gate of a level, read against what is unlocked and each ladder's value. `voice` is whether
 * the `voice` preview is on, which picks a voice gate's how-to.
 */
export function gateModel(
  key: string,
  unlocked: ReadonlySet<string>,
  ladders: Readonly<Record<string, number>>,
  voice: boolean,
): GateModel {
  const tier = parseTierKey(key);
  const ladder = tier ? ladderById(tier.ladderId) ?? null : null;
  if (tier && ladder) {
    const value = ladders[ladder.id] ?? 0;
    const remaining = Math.max(0, tier.threshold - value);
    return {
      key,
      label: `${ladder.name} · ${tier.threshold.toLocaleString("en")}`,
      done: unlocked.has(key),
      progress: { value, tier: tier.threshold },
      how: `${remaining.toLocaleString("en")} more to reach ${tier.threshold.toLocaleString("en")}: ${lowerFirst(ladder.counts)}.`,
      achievement: null,
      ladder,
    };
  }
  const def = ACHIEVEMENTS.find((candidate) => candidate.id === key) ?? null;
  return {
    key,
    label: def?.name ?? key,
    done: unlocked.has(key),
    progress: null,
    how: def ? achievementHow(def, voice) : "",
    achievement: def,
    ladder: null,
  };
}

/** One station per level, each with its gates, against the current level. */
export function stationModels(
  level: number,
  unlocked: ReadonlySet<string>,
  ladders: Readonly<Record<string, number>>,
  voice: boolean,
): StationModel[] {
  return LEVELS.map((def) => ({
    level: def,
    state: def.level < level ? "done" : def.level === level ? "current" : def.level === level + 1 ? "next" : "future",
    gates: def.gates.map((key) => gateModel(key, unlocked, ladders, voice)),
  }));
}

/**
 * How far the track's rail is filled, as a percent between the first and last station: each
 * level earned is an equal share, plus the share of the next level's gates already met, a ladder gate
 * counting its partial progress toward its tier.
 */
export function railFill(level: number, stations: readonly StationModel[]): number {
  if (level >= MAX_LEVEL) return 100;
  const next = stations[level + 1];
  const gates = next?.gates ?? [];
  const share = gates.length === 0
    ? 0
    : gates.reduce((sum, gate) => sum + (gate.done ? 1 : gate.progress ? Math.min(1, gate.progress.value / gate.progress.tier) : 0), 0) / gates.length;
  return ((level + share) / MAX_LEVEL) * 100;
}

/** The whole page, from the daemon's view. */
export function achievementsModel(view: AchievementsView, context: AchievementsModelContext): AchievementsModel {
  const unlocks = new Map(view.unlocks.map((unlock) => [unlock.key, unlock]));
  const unlocked = new Set(unlocks.keys());
  const available = ACHIEVEMENTS.filter((def) => achievementAvailable(def, context));

  const groups = GROUP_ORDER.map((id): AchievementGroupModel => {
    const items = available.filter((def) => def.group === id).map((def): AchievementItemModel => {
      const unlock = unlocks.get(def.id) ?? null;
      return {
        def,
        unlock,
        text: unlock ? def.did : achievementHow(def, context.voice),
        when: unlockWhen(unlock, view.firstEnabledAt, context.now),
        featureTag: featureTag(def),
      };
    });
    return { id, ...GROUP_COPY[id], items, earned: items.filter((item) => item.unlock).length };
  });

  const ladders = LADDERS.map((def) => {
    const model = ladderModel(def, view.ladders[def.id] ?? 0);
    // A tier counts as reached when it is unlocked even if the reported value lags behind it.
    const reachedTiers = def.tiers.filter((threshold) => unlocked.has(unlockKey(def.id, threshold))).length;
    return { ...model, reachedTiers: Math.max(model.reachedTiers, reachedTiers) };
  });
  const tiersTotal = LADDERS.reduce((sum, ladder) => sum + ladder.tiers.length, 0);
  const tiersEarned = LADDERS.reduce(
    (sum, ladder) => sum + ladder.tiers.filter((threshold) => unlocked.has(unlockKey(ladder.id, threshold))).length, 0);

  const stations = stationModels(view.level, unlocked, view.ladders, context.voice);
  const oneOffsEarned = groups.reduce((sum, group) => sum + group.earned, 0);
  return {
    level: view.level,
    earned: oneOffsEarned + tiersEarned,
    total: available.length + tiersTotal,
    groups,
    ladders,
    tiersEarned,
    tiersTotal,
    stations,
    railFill: railFill(view.level, stations),
    next: view.level < MAX_LEVEL ? stations[view.level + 1]! : null,
  };
}

/** The element id an item or ladder card carries, so `?item=` can scroll to it. */
export function achievementAnchorId(key: string): string {
  const tier = parseTierKey(key);
  return tier ? `achievement-ladder-${tier.ladderId}` : `achievement-${key}`;
}
