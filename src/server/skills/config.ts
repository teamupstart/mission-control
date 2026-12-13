import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { persistConfigPatch } from "../config-patch-storage.ts";
import { SkillsConfigSchema } from "@shared/skills-config.ts";
import type { SkillsConfig, SkillsConfigPatch } from "@shared/skills-config.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { SKILL_DIR_PREFIXES, skillEnabled } from "@shared/skills.ts";
import type { PullRequestWritingUpdate } from "@shared/pull-request-writing-source.ts";
import { appConfigRevision, openDb, setAppConfig } from "../db.ts";
import { readCatalog, type Catalog } from "./catalog.ts";
import { heldSkillsDirs, reconcileSkillLinks, retireSkillLinks, skillBlockers, uninstallSkillLinks } from "./reconcile.ts";
import type { ReconcileResult } from "./reconcile.ts";
import {
  clearRetiringSkillFolders,
  markRetiringSkillFolders,
  sessionsOnlyOnGlobalLinks,
  updateLiveBundles,
} from "./session-bundle.ts";
import { refreshSessionSkillOverlays } from "./session-overlays.ts";
import { globalSkillFolders } from "./global-delivery.ts";
import { recordGlobalSkillLinkCleanup, type GlobalSkillLinkRemoval } from "./cleanup-notice.ts";

// The skills config, mirroring foreman/config.ts: a schema-validated blob over the
// `app_config` KV, so a new key needs no migration.
//
// What this file adds over that mirror is the TRANSACTION - reconcile the disk, then
// persist, and move the watermark only if the symlink set actually moved. It lives in
// one place so a caller cannot perform two of the three, and so the invariant the
// whole coalescing story rests on ("the generation moves only when the disk moves")
// has exactly one enforcement point.

const CONFIG_ENTRY = APP_CONFIG_ENTRIES.skills;

const UNCONFIGURED = SkillsConfigSchema.parse({ enabled: true, defaultSkillEnabled: true });
const INVALID = SkillsConfigSchema.parse({});
const INVALID_PROBLEM = "Stored Skills settings are invalid; skill links were left unchanged.";
const SkillsDeliveryConfigSchema = SkillsConfigSchema.omit({ pullRequestSkillMarkdown: true, alwaysDraftPr: true });
const LivePullRequestPolicySchema = SkillsConfigSchema.pick({ alwaysDraftPr: true });
const INVALID_DELIVERY = SkillsDeliveryConfigSchema.parse({});
export type SkillsDeliveryConfig = z.infer<typeof SkillsDeliveryConfigSchema>;
const SkillEligibilityConfigSchema = SkillsConfigSchema.pick({
  enabled: true, defaultSkillEnabled: true, skills: true,
  generation: true, generationAt: true,
});
const PullRequestWritingConfigSchema = SkillEligibilityConfigSchema.extend({
  pullRequestSkillMarkdown: SkillsConfigSchema.shape.pullRequestSkillMarkdown,
});
export type SkillEligibilityConfig = z.infer<typeof SkillEligibilityConfigSchema>;
export type PullRequestWritingConfig = z.infer<typeof PullRequestWritingConfigSchema>;

function readSkillsConfigValue(): { value: unknown; missing: boolean } {
  const row = openDb().prepare("SELECT value FROM app_config WHERE key = ?").get(CONFIG_ENTRY.key) as
    | { value: string }
    | undefined;
  if (!row) return { value: UNCONFIGURED, missing: true };
  try {
    return { value: JSON.parse(row.value), missing: false };
  } catch {
    return { value: null, missing: false };
  }
}

function readSkillsConfig(): { config: SkillsConfig; missing: boolean; problem: string | null } {
  const { value, missing } = readSkillsConfigValue();
  const parsed = SkillsConfigSchema.safeParse(value);
  return parsed.success ? { config: parsed.data, missing, problem: null }
    : { config: INVALID, missing, problem: INVALID_PROBLEM };
}

/** Creation only needs the current draft preference. */
export function readLivePullRequestPolicy(): { alwaysDraftPr: boolean } | { error: string } {
  const parsed = LivePullRequestPolicySchema.safeParse(readSkillsConfigValue().value);
  return parsed.success ? parsed.data : { error: INVALID_PROBLEM };
}

export function readPullRequestWritingConfig(): { config: PullRequestWritingConfig } | { error: string } {
  const parsed = PullRequestWritingConfigSchema.safeParse(readSkillsConfigValue().value);
  return parsed.success ? { config: parsed.data } : { error: INVALID_PROBLEM };
}

export function readSkillEligibilityConfig(): { config: SkillEligibilityConfig } | { error: string } {
  const parsed = SkillEligibilityConfigSchema.safeParse(readSkillsConfigValue().value);
  return parsed.success ? { config: parsed.data } : { error: INVALID_PROBLEM };
}

/** Keep generic skill delivery usable when only the personal writing override is invalid. */
export function readSkillsDeliveryConfig(): { config: SkillsDeliveryConfig; problem: string | null } {
  const parsed = SkillsDeliveryConfigSchema.safeParse(readSkillsConfigValue().value);
  return parsed.success ? { config: parsed.data, problem: null }
    : { config: INVALID_DELIVERY, problem: INVALID_PROBLEM };
}

export function getSkillsDeliveryConfig(): SkillsDeliveryConfig {
  return readSkillsDeliveryConfig().config;
}

export function getSkillsConfig(): SkillsConfig {
  return readSkillsConfig().config;
}

export function skillsConfigProblem(): string | null {
  return readSkillsConfig().problem;
}

/**
 * Merge a patch over a config. `skills` merges PER KEY - it does not replace the map -
 * which is the one place this parts from `setForemanConfig`'s plain spread.
 *
 * Replacement would make `{skills: {"html-plans": true}}` mean "html-plans on, and
 * everything else off", so the panel would have to round-trip the whole map on every
 * click. Which sounds survivable until two dashboards are open: the second tab's
 * toggle carries a map from its last 4-second poll, and silently switches off a skill
 * the first tab just enabled across every session. A per-key merge makes concurrent
 * toggles of different skills commute. A stored `false` is an explicit opt-out when
 * the catalog default is on, so patches must never drop another row's override.
 */
function merge(before: SkillsConfig, patch: SkillsConfigPatch): SkillsConfig {
  return SkillsConfigSchema.parse({
    ...before,
    ...patch,
    skills: { ...before.skills, ...patch.skills },
  });
}

/**
 * Merge a patch over the current config and persist it, WITHOUT reconciling. Not for
 * the route - `applySkillsConfig` is - but the tests need a way to set up a state
 * without a filesystem in the way.
 */
export function setSkillsConfig(patch: SkillsConfigPatch): SkillsConfig {
  const next = merge(readSkillsConfig().config, patch);
  setAppConfig(CONFIG_ENTRY, next);
  return next;
}

/** The ids whose desired state a patch actually moves. */
function touchedBy(before: SkillsConfig, asked: SkillsConfig, catalog: Catalog): Set<string> {
  const ids = new Set<string>();
  const candidates = new Set([...catalog.skills.map((skill) => skill.id), ...Object.keys(asked.skills)]);
  // A master-switch flip also owns default-on rows with no explicit override.
  if (before.enabled !== asked.enabled) {
    for (const id of candidates) if (skillEnabled(asked, id)) ids.add(id);
  }
  for (const id of candidates) {
    if (skillEnabled(before, id) !== skillEnabled(asked, id)) ids.add(id);
  }
  return ids;
}

/** A reconcile pass and the config in force after it. */
export interface SkillsSyncResult extends ReconcileResult {
  config: SkillsConfig;
  /**
   * Why THIS patch was refused, or empty when it went through. The one thing a caller
   * needs and `problems` cannot tell it.
   *
   * A reconcile pass reports on every enabled skill, not only the ones a patch moved, so
   * `problems` is routinely non-empty for reasons that have nothing to do with the
   * caller: one skill deleted from the catalog by a `git pull` makes every pass say so,
   * forever. The route used to answer 409 on any problem, which turned a toggle that had
   * fully applied - links written, generation bumped, sessions notified - into "nothing
   * changed" in the panel, reverted the switch, and then let the next poll flip it back
   * on. Every subsequent toggle wedged the same way. So refusal is its own answer, and
   * `problems` stays what it is: things the operator should know about, none of which
   * are necessarily about what they just clicked.
   */
  refused: string[];
}

/** Persist a config, bumping the watermark iff `changed` says the disk moved. */
function persist(cfg: SkillsConfig, changed: boolean, now: number): SkillsConfig {
  const next = changed ? { ...cfg, generation: cfg.generation + 1, generationAt: now } : cfg;
  setAppConfig(CONFIG_ENTRY, next);
  return next;
}

/**
 * Make the disk match the stored config, and move the watermark iff the disk moved.
 *
 * Safe (and intended) to call on daemon startup. The DB says which skills are on, but
 * `~/.claude/skills` is the operator's own directory and drifts under us: a link
 * deleted by hand, an app bundle that moved, a DB restored onto a fresh machine.
 * Because reconciling is idempotent the healthy case writes nothing and reloads
 * nobody, while the drifted case bumps once and every session is correctly told.
 *
 * It also closes the one crash window `applySkillsConfig` leaves open - see there.
 */
export function reconcileSkills(now = Date.now()): SkillsSyncResult {
  const stored = readSkillsConfig();
  const catalog = readCatalog();
  if (stored.problem) {
    return { changed: false, linked: [], unlinked: [], blocked: [], problems: [stored.problem], config: stored.config, refused: [] };
  }
  if (stored.missing && !catalog.readable) {
    return { changed: false, linked: [], unlinked: [], blocked: [], problems: catalog.problems, config: stored.config, refused: [] };
  }
  // Persist the default intent before linking. A partial filesystem failure is healed
  // on the next startup, without reinterpreting this as a fresh installation.
  if (stored.missing) setAppConfig(CONFIG_ENTRY, stored.config);
  // A preview harness whose flag is off keeps none of our links: one written while the flag
  // was on is taken back, so turning the preview off leaves its directory as we found it.
  // The folders an older build filled inside the operator's own state home are cleared the
  // same way. Neither set's removals are this fleet's generation: no session reads them.
  const held = heldSkillsDirs();
  const cleared = held.length > 0 ? uninstallSkillLinks(held).problems : [];
  const { result, bundles } = reconcileLinksAndBundles(stored.config, catalog, now);
  if (cleared.length > 0) result.problems = [...result.problems, ...cleared];
  if (!result.changed && !bundles) return { ...result, config: stored.config, refused: [] };
  return { ...result, config: persist(stored.config, true, now), refused: [] };
}

/** Known restore blockers, computed without touching the filesystem. */
export function preflightSkillsReconcile(config: SkillsConfig): string[] {
  return [...skillBlockers(config, readCatalog(), globalSkillFolders(config).write).values()];
}

/**
 * The machine-wide folders the config fills: the ones `globalDelivery` writes. The drift check
 * and the Setup read ask only about these, because a folder being retired holds none of our
 * links on purpose.
 */
export function installedSkillsDirs(config: SkillsDeliveryConfig = getSkillsDeliveryConfig()): string[] {
  return globalSkillFolders(config).write;
}

/**
 * Whether the last pass kept a folder's links for a running session that has no folder of its
 * own. The daemon reconciles again whenever a session leaves while this holds, so the links go
 * once the last such session ends rather than at the next unrelated toggle.
 */
let retirementWaitsOnSessions = false;

export function globalSkillRetirementWaitsOnSessions(): boolean {
  return retirementWaitsOnSessions;
}

/** Whether `folder` holds any `mission-`/`fleet-` symbolic link: something a retirement could remove. */
function holdsOurLinks(folder: string): boolean {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return false;
  }
  return names.some((name) => {
    if (!SKILL_DIR_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
    try {
      return lstatSync(join(folder, name)).isSymbolicLink();
    } catch {
      return false;
    }
  });
}

/**
 * One pass over the machine-wide links and the live session folders, in the order that keeps
 * every running session's skills (the session-scoped-skills cleanup):
 *
 * 1. Fill the folders `globalDelivery` writes, exactly as before.
 * 2. Mark the folders being retired, so the duplicate rule stops counting their links.
 * 3. Update every live session folder: a skill whose link is about to go is copied in now, and
 *    the generation that change bumps owes those sessions a reload.
 * 4. Remove our links from the retired folders (`retireSkillLinks`): the reconciler's own removal
 *    walk, so only `mission-`/`fleet-` symlinks go, narrowed to those whose target is a catalog
 *    folder for their skill, so a hand-written skill stays. Only when step 3 brought every live
 *    folder up to date: with the catalog unreadable or a folder left behind, a session that
 *    counted on a link could lose the skill, so the links stay and the next pass tries again.
 *    A folder a running Mission Control session reads with no folder of its own (launched before
 *    the preview was on) keeps its links too, until that session ends (`sessionsOnlyOnGlobalLinks`):
 *    step 3 has nothing of that session's to copy into, and it cannot be handed a folder now.
 * 5. Clear the mark, then note the first removal for the one-time notice.
 *
 * With the preview off every folder is written and nothing is retired, which is the pass this
 * replaced. Synchronous throughout, so no launch can read a bundle between steps 2 and 5.
 */
function reconcileLinksAndBundles(
  cfg: SkillsConfig,
  catalog: Catalog,
  now: number,
): { result: ReconcileResult; bundles: boolean } {
  const { write, retire } = globalSkillFolders(cfg);
  const result = reconcileSkillLinks(cfg, catalog, write);
  retirementWaitsOnSessions = false;
  if (retire.length === 0) return { result, bundles: syncLiveBundles(cfg, catalog, result, now).changed };
  const removals: GlobalSkillLinkRemoval[] = [];
  markRetiringSkillFolders(retire);
  let bundles: boolean;
  try {
    const synced = syncLiveBundles(cfg, catalog, result, now);
    bundles = synced.changed;
    if (!synced.complete) {
      result.problems.push(
        `kept Mission Control's skill links in ${retire.join(", ")}: the live session skill folders couldn't all be brought up to date first, so removing the links now could take a skill from a running session. The next reconcile tries again.`,
      );
    }
    let waiting = false;
    // Asked even when the pass is incomplete, so links a session holds are still waited on: the
    // daemon then reconciles again when it leaves, rather than at the next unrelated trigger.
    for (const folder of retire) {
      const holding = cfg.enabled && holdsOurLinks(folder) ? sessionsOnlyOnGlobalLinks(folder) : [];
      if (holding === null) {
        waiting = true;
        result.problems.push(
          `kept Mission Control's skill links in ${folder}: the running sessions aren't known until discovery's first pass, and one Mission Control started may still load the skills from there. The pass after it decides.`,
        );
        continue;
      }
      if (holding.length > 0) {
        waiting = true;
        result.problems.push(
          `kept Mission Control's skill links in ${folder}: ${holding.length === 1 ? "a running session" : `${holding.length} running sessions`} Mission Control started without a session skill folder (before the session-scoped-skills preview was on) still load${holding.length === 1 ? "s" : ""} the skills from there. They are removed once ${holding.length === 1 ? "it ends" : "those sessions end"}.`,
        );
        continue;
      }
      if (!synced.complete) continue;
      const removed = retireSkillLinks([folder]);
      if (removed.unlinked.length > 0) {
        removals.push({ folder, skills: removed.unlinked });
        result.changed = true;
        for (const id of removed.unlinked) if (!result.unlinked.includes(id)) result.unlinked.push(id);
      }
      for (const problem of removed.problems) if (!result.problems.includes(problem)) result.problems.push(problem);
    }
    retirementWaitsOnSessions = waiting;
  } finally {
    clearRetiringSkillFolders(retire);
  }
  if (removals.length > 0) {
    try {
      recordGlobalSkillLinkCleanup(removals, now);
    } catch (err) {
      console.error("[skills] couldn't record the global skill cleanup notice:", err);
    }
  }
  return { result, bundles };
}

/**
 * The dashboard's write: refuse what can't work, then reconcile the disk, then persist.
 *
 * **Decide, then write.** A patch that cannot work is refused before anything is
 * touched, rather than written and undone. The reconcile-then-roll-back shape this
 * replaces was wrong twice over, and both ways were invisible: its undo pass also HEALED
 * unrelated drift, so the disk genuinely moved while the caller reported `changed:
 * false` and bumped nothing - leaving a skill installed that no live session would ever
 * be told to load, with no drift left for the panel to report. And after the fact
 * nothing could tell the healing apart from the undoing, so there was no fixing it in
 * place. Deciding first has no write to take back.
 *
 * **Refusal is scoped to THIS PATCH**, and the scoping is load-bearing at both layers.
 * A reconcile pass reports on every enabled skill, not just the ones that moved, so a
 * single stuck row (a skill a `git pull` deleted, someone's own `mission-beta` directory)
 * would otherwise refuse every unrelated toggle in the panel - naming a skill the
 * operator never touched. Which is why `refused` is separate from `problems`: the route
 * answers 409 on the former only. One stuck row must not wedge the whole control.
 *
 * **Reconcile before persist.** Persisting first would let a partly-applied patch leave
 * the config claiming a skill that isn't on disk, and every way of rendering that lies.
 * That leaves one crash window and it is the harmless direction - die between them and
 * the DISK is ahead of the config, which startup's `reconcileSkills` removes. The
 * opposite window is the one nothing heals, and this order does not have it.
 *
 * What is NOT pretended at is an I/O failure mid-write: it can't be predicted, so the
 * config records the operator's intent and `skillDrift` tells the panel, on every poll,
 * that the disk doesn't have it yet.
 */
export function applySkillsConfig(patch: SkillsConfigPatch, now = Date.now()): SkillsSyncResult {
  const stored = readSkillsConfig();
  const before = stored.config;
  if (stored.problem) {
    return { changed: false, linked: [], unlinked: [], blocked: [], problems: [stored.problem], config: before, refused: [stored.problem] };
  }
  const asked = merge(before, patch);
  // Live preferences do not reconcile links or advance the reload watermark.
  if (Object.keys(patch).every((key) => key === "commitPlanHtml" || key === "planStorage" || key === "grillFirstKinds" || key === "alwaysDraftPr")) {
    persistConfigPatch(CONFIG_ENTRY, before, asked, patch);
    return { changed: false, linked: [], unlinked: [], blocked: [], problems: [], config: asked, refused: [] };
  }
  const catalog = readCatalog();

  // Only what the patch actually moves. Everything else is somebody else's problem -
  // reported by `skillDrift` on the panel, not thrown at whoever clicked next.
  const touched = touchedBy(before, asked, catalog);
  if (asked.enabled && !catalog.readable && (touched.size > 0 || before.enabled !== asked.enabled)) {
    const problem = catalog.problems[0] ?? "the skills catalog can't be read";
    return { changed: false, linked: [], unlinked: [], blocked: [...touched], problems: catalog.problems, config: before, refused: [problem] };
  }
  const blockers = skillBlockers(asked, catalog, globalSkillFolders(asked).write);
  const refused = [...touched].filter((id) => blockers.has(id)).map((id) => blockers.get(id) ?? id);
  if (refused.length > 0) {
    return { changed: false, linked: [], unlinked: [], blocked: [...touched], problems: [], config: before, refused };
  }

  const { result, bundles } = reconcileLinksAndBundles(asked, catalog, now);
  return { ...result, config: persist(asked, result.changed || bundles, now), refused: [] };
}

/**
 * Bring every live session skill bundle in line with `cfg`, AFTER the links are reconciled so
 * the duplicate rule sees them as they now stand. A bundle whose contents moved is stamped with
 * the generation `persist` is about to write, and its move bumps that generation, which is what
 * owes the sessions reading it a reload - the same watermark the links use. Returns whether any
 * bundle moved, and whether every live folder is now up to date (`complete`): false when the
 * catalog couldn't be read, which leaves every folder as it was, when any folder reported a
 * problem, or when a recent folder had no readable manifest to update it from. Best-effort: a bundle problem is reported and never refuses the toggle.
 */
function syncLiveBundles(
  cfg: SkillsConfig,
  catalog: Catalog,
  result: ReconcileResult,
  now: number,
): { changed: boolean; complete: boolean } {
  try {
    const bundles = updateLiveBundles(cfg, catalog, cfg.generation + 1, now);
    // A session whose harness links its copies into a private home sees them only once that
    // home is refreshed. Its reload is owed by the generation either change already bumps.
    const overlays = refreshSessionSkillOverlays(now);
    const problems = [...bundles.problems, ...overlays];
    if (problems.length > 0) result.problems = [...result.problems, ...problems];
    const skipped = cfg.enabled && !catalog.readable;
    return { changed: bundles.changed, complete: !skipped && !bundles.unsettled && problems.length === 0 };
  } catch (err) {
    result.problems = [...result.problems, `couldn't update session skill folders: ${err instanceof Error ? err.message : String(err)}`];
    return { changed: false, complete: false };
  }
}

/** The operator compare-and-save token is independent of the durable writing digest. */
export function updatePullRequestWriting(update: PullRequestWritingUpdate): boolean {
  if (appConfigRevision(CONFIG_ENTRY) !== update.expectedRevision) return false;
  const { value } = readSkillsConfigValue();
  const other = SkillsConfigSchema.omit({ pullRequestSkillMarkdown: true }).safeParse(value);
  if (!other.success) return false;
  const { markdown, format } = update;
  const patch = { pullRequestSkillMarkdown: markdown !== null && format === "body" ? { format, markdown } : markdown };
  const next = SkillsConfigSchema.safeParse({ ...other.data, ...patch });
  if (!next.success) return false;
  persistConfigPatch(CONFIG_ENTRY, other.data, next.data, patch);
  return true;
}

export function pullRequestWritingSetting() {
  const writing = readPullRequestWritingConfig();
  const revision = appConfigRevision(CONFIG_ENTRY);
  if ("error" in writing) return { revision, error: writing.error };
  const override = writing.config.pullRequestSkillMarkdown;
  return { revision, override: override && typeof override === "object" ? override.markdown : override };
}
