// The words a celebration says, and the "While you were away" card's achievement lines.
//
// Browser-safe, like everything in `shared/`: the dashboard draws the ribbon and the two dialogs
// from these, and the daemon builds the digest's achievement lines from the same sentences, so a
// level reached reads the same in a dialog and in the card. Pure, so every sentence is tested
// without a DOM (`test/achievements-celebrations.test.ts`). See `docs/achievements.md`.

import { z } from "zod";
import {
  ACHIEVEMENTS,
  LEVELS,
  achievementById,
  ladderById,
  parseTierKey,
  yeggePhrase,
  type AchievementBatchView,
  type AchievementEmblem,
  type AchievementGroup,
} from "./achievements.ts";

/** "A", "A and B", "A, B and C". */
export function listJoin(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** "1 achievement", "2 achievements". */
export function counted(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
}

/** "1st", "2nd", "50th", "1,000th". */
export function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n.toLocaleString("en")}${suffix}`;
}

/** What reaching a ladder tier means, in a sentence: "Your 50th pull request merged." */
const TIER_DID: Record<string, (nth: string, n: number) => string> = {
  "prs-shipped": (nth) => `Your ${nth} pull request merged.`,
  "tasks-completed": (nth) => `Your ${nth} task reached done.`,
  "plans-approved": (nth) => `You approved your ${nth} plan.`,
  "questions-answered": (nth) => `Your ${nth} question card was answered.`,
  "ensembles-run": (nth) => `Your ${nth} ensemble run completed.`,
  "repositories-shipped": (nth, n) => (n === 1 ? "You shipped to your first repository." : `You have shipped to ${n.toLocaleString("en")} different repositories.`),
};

/** An unlock's name: the one-off's, or "PRs shipped · 50" for a ladder tier. */
export function unlockName(key: string): string {
  const tier = parseTierKey(key);
  const ladder = tier ? ladderById(tier.ladderId) : undefined;
  if (tier && ladder) return `${ladder.name} · ${tier.threshold.toLocaleString("en")}`;
  return achievementById(key)?.name ?? key;
}

/** What happened: the one-off's did text, or a tier's sentence. */
export function unlockDid(key: string): string {
  const tier = parseTierKey(key);
  const ladder = tier ? ladderById(tier.ladderId) : undefined;
  if (tier && ladder) {
    const nth = tier.threshold === 1 ? "first" : ordinal(tier.threshold);
    return TIER_DID[ladder.id]?.(nth, tier.threshold) ?? `${ladder.name} reached ${tier.threshold.toLocaleString("en")}.`;
  }
  return achievementById(key)?.did ?? "";
}

/** An unlock's emblem, or the ✦ mark for a key the catalogue does not define. */
export function unlockEmblem(key: string): AchievementEmblem {
  const tier = parseTierKey(key);
  const ladder = tier ? ladderById(tier.ladderId) : undefined;
  if (ladder) return ladder.emblem;
  return achievementById(key)?.emblem ?? { kind: "glyph", glyph: "✦" };
}

/** Whether a key is a ladder tier rather than a one-off. */
export function isTierKey(key: string): boolean {
  const tier = parseTierKey(key);
  return tier !== null && ladderById(tier.ladderId) !== undefined;
}

/** The level `key` gates, or null. */
export function gatedLevelOf(key: string): number | null {
  return LEVELS.find((level) => level.gates.includes(key))?.level ?? null;
}

const GROUP_LABEL: Record<AchievementGroup, string> = {
  "first-time": "First time",
  discovery: "Discovery",
  craft: "Craft",
};

/** The ribbon's eyebrow: "Achievement unlocked · Discovery", "Ladder tier · gates level 3". */
export function ribbonEyebrow(key: string): string {
  const gates = gatedLevelOf(key);
  if (isTierKey(key)) return gates === null ? "Ladder tier" : `Ladder tier · gates level ${gates}`;
  const def = achievementById(key);
  const group = def ? GROUP_LABEL[def.group] : "Achievement";
  return gates === null ? `Achievement unlocked · ${group}` : `Achievement unlocked · ${group} · gates level ${gates}`;
}

/**
 * For an unlock that gates a level not yet reached: how far that level is now, and what it still
 * needs. "That's 1 of 3 for Fleet; Ten at once and Standing orders are still needed." Null for a
 * key that gates nothing, or a level already reached.
 */
export function gatingProgress(key: string, unlocked: ReadonlySet<string>, level: number): string | null {
  const gates = gatedLevelOf(key);
  if (gates === null || gates <= level) return null;
  const def = LEVELS[gates]!;
  const done = def.gates.filter((gate) => gate === key || unlocked.has(gate));
  const remaining = def.gates.filter((gate) => !done.includes(gate)).map(unlockName);
  if (remaining.length === 0) {
    // Every gate is in, but levels are earned in order: an earlier one is still open.
    return `That's all ${def.gates.length} for ${def.name}; ${LEVELS[level + 1]!.name} comes first.`;
  }
  return `That's ${done.length} of ${def.gates.length} for ${def.name}; ${listJoin(remaining)} ${remaining.length === 1 ? "is" : "are"} still needed.`;
}

/**
 * What earned a level, named from its gates in `LEVELS`, so a changed gate or threshold changes
 * this too: "You earned Ten at once, PRs shipped · 250 and Standing orders". For the level-up
 * dialog's sentence and the digest's level line. Empty for level 0, which has no gates.
 */
export function levelEarned(level: number): string {
  const gates = LEVELS[level]?.gates ?? [];
  return gates.length === 0 ? "" : `You earned ${listJoin(gates.map(unlockName))}`;
}

/** The level-up dialog's sentence: what earned it, and Yegge's description of the level. */
export function levelSentence(level: number): string {
  const def = LEVELS[level];
  if (!def || level === 0) return "";
  return `${levelEarned(level)}: ${def.yeggeLine.charAt(0).toLowerCase()}${def.yeggeLine.slice(1)}.`;
}

/** "Level 3 · Yegge level 7", "Level 5 · Beyond Yegge 8"; level 0, which nobody reaches, is "Level 0". */
export function levelEyebrow(level: number): string {
  const def = LEVELS[level];
  return def && def.yegge.relation !== "below" ? `Level ${level} · ${yeggePhrase(def.yegge)}` : `Level ${level}`;
}

/** The digest's lead line for a level: "Level 3 reached: Fleet." */
export function levelReachedTitle(level: number): string {
  return `Level ${level} reached: ${LEVELS[level]?.name ?? level}.`;
}

/** The backfill summary's headline. It says nothing about the level cap. */
export function backfillHeadline(count: number, level: number): string {
  const earned = `You've already earned ${counted(count, "achievement")}`;
  return level > 0 ? `${earned} and reached level ${level}, ${LEVELS[level]!.name}.` : `${earned}.`;
}

/** "From your history: 4 first-time, 3 discovery, 12 ladder tiers and 2 craft." */
export function backfillBreakdown(keys: readonly string[]): string {
  const by = { "first-time": 0, discovery: 0, craft: 0, tiers: 0 };
  for (const key of keys) {
    if (isTierKey(key)) by.tiers += 1;
    else {
      const def = achievementById(key);
      if (def) by[def.group] += 1;
    }
  }
  const parts = [
    by["first-time"] ? `${by["first-time"]} first-time` : "",
    by.discovery ? `${by.discovery} discovery` : "",
    by.tiers ? counted(by.tiers, "ladder tier") : "",
    by.craft ? `${by.craft} craft` : "",
  ].filter(Boolean);
  return parts.length === 0 ? "" : `From your history: ${listJoin(parts)}.`;
}

/** The achievements that count only from the day achievements were first turned on. */
export const LIVE_ONLY_ACHIEVEMENTS = ACHIEVEMENTS.filter((def) => def.start === "live");

/**
 * The backfill summary's line naming what counts only from today: the live-only achievements a
 * level needs by name, and how many others there are.
 */
export function countsFromTodayLine(): string {
  const named = LIVE_ONLY_ACHIEVEMENTS.filter((def) => def.gatesLevel !== undefined).map((def) => def.name);
  const others = LIVE_ONLY_ACHIEVEMENTS.length - named.length;
  const list = others > 0 ? `${named.join(", ")} and ${others} more` : listJoin(named);
  return `${list} count only from today, because no history of them exists.`;
}

/** The back-on dialog's headline: "3 earned while they were off". */
export function backOnHeadline(count: number): string {
  return `${count.toLocaleString("en")} earned while they were off`;
}

/** Names for a list line, the first few by name and the rest counted: "A, B and 4 more". */
export function namesLine(keys: readonly string[], shown = 4): string {
  const names = keys.map(unlockName);
  if (names.length <= shown) return listJoin(names);
  return `${names.slice(0, shown).join(", ")} and ${names.length - shown} more`;
}

// ---- The "While you were away" card's achievement lines ----

/**
 * One achievement line of the Away digest. Structured, so the card can lead with a level and
 * draw an emblem without parsing a string. Built in the daemon from the batches still waiting in
 * the digest (`achievementDigestLines`).
 */
export interface AwayAchievementLine {
  /** The bold opening: "Level 3 reached: Fleet.", "Ten at once.", or a summary's headline. */
  title: string;
  /** The rest of the line. May be empty. */
  text: string;
  /** The unlock this line names. Absent on a level line and a summary line. */
  key?: string;
  /** True for a level reached: the card's highlighted lead line. */
  level: boolean;
}

/**
 * The digest's achievement lines for these batches, and the rollup's part for them.
 *
 * A `live` batch gives one line per unlock. A `backfill` batch gives its summary (the headline
 * with the breakdown, and the line naming what counts only from today); a `back-on` batch gives
 * "n earned while achievements were off" and the names. Every other level reached is a line of its
 * own, and the level lines lead, highest first; a backfill's level is in its headline.
 */
export function achievementDigestLines(batches: readonly AchievementBatchView[]): {
  lines: AwayAchievementLine[];
  rollup: string;
} {
  const levels: Array<{ level: number; line: AwayAchievementLine }> = [];
  const rest: AwayAchievementLine[] = [];
  let unlocks = 0;
  const reached = new Set<number>();
  for (const batch of batches) {
    unlocks += batch.keys.length;
    if (batch.levelReached !== null && !reached.has(batch.levelReached)) {
      reached.add(batch.levelReached);
      // A backfill's headline already names the level it reached, so it leads the card itself.
      if (batch.kind !== "backfill") levels.push({
        level: batch.levelReached,
        line: { title: levelReachedTitle(batch.levelReached), text: `${levelEarned(batch.levelReached)}.`, level: true },
      });
    }
    if (batch.kind === "live") {
      for (const key of batch.keys) rest.push({ title: `${unlockName(key)}.`, text: unlockDid(key), key, level: false });
    } else if (batch.kind === "backfill") {
      const level = batch.levelReached ?? batch.levelBefore;
      rest.push({ title: backfillHeadline(batch.keys.length, level), text: backfillBreakdown(batch.keys), level: false });
      rest.push({ title: "", text: countsFromTodayLine(), level: false });
    } else {
      rest.push({ title: `${batch.keys.length.toLocaleString("en")} earned while achievements were off.`, text: namesLine(batch.keys), level: false });
    }
  }
  levels.sort((a, b) => b.level - a.level);
  const parts = unlocks > 0 ? [counted(unlocks, "achievement")] : [];
  if (reached.size > 0) parts.push(counted(reached.size, "level"));
  return { lines: [...levels.map((entry) => entry.line), ...rest], rollup: parts.join(" · ") };
}

/**
 * `POST /api/achievements/digest/ack`: the batches whose lines a "While you were away" card has
 * rendered, as `GET /api/away/digest` named them (`AwayDigest.achievementBatchIds`).
 */
export const AchievementDigestReceiptSchema = z
  .object({ batchIds: z.array(z.string().min(1).max(64)).max(500) })
  .strict();
export type AchievementDigestReceipt = z.infer<typeof AchievementDigestReceiptSchema>;
