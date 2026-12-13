import { SESSION_SCOPED_SKILLS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { HARNESS_CAPABILITIES } from "@shared/harness-capabilities.ts";
import type { SkillsConfig } from "@shared/skills-config.ts";
import { AGENT_TYPES, type AgentType } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { skillsDirFor, skillsDirs } from "./reconcile.ts";

// The global half of skill delivery: the rule that decides whether a harness's machine-wide
// folder gets our links, and the split of those folders the reconciler acts on. A leaf module,
// so the skills config (`config.ts`) can split the folders without importing `delivery.ts`, which
// itself imports the config. `delivery.ts` owns the defaults and re-exports what launch needs.

export interface DeliveryDeps {
  /** The `session-scoped-skills` preview flag. */
  flag: () => boolean;
  /**
   * The global install switch ("Also install for sessions Mission Control didn't start",
   * `SkillsConfig.globalInstall`). Read by `globalDelivery` ONLY.
   */
  globalInstall: () => boolean;
  /**
   * Whether this harness's runtime refused a session's private folder since the daemon started
   * (`refusedSessionSkills`). Read by `globalDelivery` ONLY: a harness whose sessions cannot take
   * the folder keeps its global links. Absent reads as never refused.
   */
  sessionRefused?: (agent: AgentType) => boolean;
}

/**
 * Harnesses whose runtime refused a session's private folder in this daemon run. Held in memory
 * on purpose: a refusal comes from the agent version installed now, and an update followed by a
 * restart should get per-session delivery back without anyone clearing a stored mark.
 */
const refusedHarnesses = new Set<AgentType>();

/** Record that this harness's runtime refused a session folder. True the first time. */
export function markSessionSkillsRefused(agent: AgentType): boolean {
  if (refusedHarnesses.has(agent)) return false;
  refusedHarnesses.add(agent);
  return true;
}

/** Whether this harness's runtime refused a session folder in this daemon run. */
export function sessionSkillsRefused(agent: AgentType): boolean {
  return refusedHarnesses.has(agent);
}

/**
 * Harnesses whose global links a refusal set out to write back, where that reconcile reported a
 * problem or threw. The refusal mark alone would stop a later refusal from trying again, so the
 * restoration stays owed here until a pass completes cleanly.
 */
const restorationOwed = new Set<AgentType>();

/** Whether an earlier refusal's restoration of this harness's global links did not complete. */
export function owesGlobalLinkRestoration(agent: AgentType): boolean {
  return restorationOwed.has(agent);
}

/** Record how a restoration of this harness's global links went. */
export function settleGlobalLinkRestoration(agent: AgentType, restored: boolean): void {
  if (restored) restorationOwed.delete(agent);
  else restorationOwed.add(agent);
}

/** Forget every refusal, as a restart does. For tests. */
export function forgetSessionSkillRefusals(): void {
  refusedHarnesses.clear();
  restorationOwed.clear();
}

/**
 * The rule behind `globalDelivery` (`delivery.ts`, which supplies the default inputs): for a
 * harness that loads skills at all, its machine-wide folder gets our links when the flag is off,
 * the global switch is on, the harness has no per-session mechanism yet, or its runtime refused a
 * session folder.
 */
export function globalDeliveryFor(agent: AgentType, deps: DeliveryDeps): boolean {
  const caps = HARNESS_CAPABILITIES[agent];
  if (!caps.skills) return false;
  return !deps.flag() || deps.globalInstall() || caps.sessionSkills === null || (deps.sessionRefused?.(agent) ?? false);
}

/**
 * The machine-wide skills folders, split by what the reconciler does with each one.
 *
 * `write`: a folder that gets our links, because `globalDelivery` holds for EVERY harness whose
 * folder it is. `retire`: a folder whose links of ours are to be removed, because some harness
 * that owns it now gets its skills per session and the switch is off. The owner is the harness
 * whose `skills` capability names the folder, so `~/.agents/skills` follows Codex alone even
 * though Pi and Gemini CLI read it too.
 *
 * Takes the config being applied rather than the stored one, so a patch that turns the switch on
 * or off is judged by the value it is about to store. `dirs` defaults to the folders the
 * reconciler fills today (a preview harness whose flag is off is already left out of them).
 */
export function globalSkillFolders(
  cfg: Pick<SkillsConfig, "globalInstall">,
  dirs: readonly string[] = skillsDirs(),
  deps: Pick<DeliveryDeps, "flag" | "sessionRefused"> = {
    flag: () => featureEnabled(SESSION_SCOPED_SKILLS_FLAG_ID),
    sessionRefused: sessionSkillsRefused,
  },
): { write: string[]; retire: string[] } {
  const judged: DeliveryDeps = { flag: deps.flag, globalInstall: () => cfg.globalInstall, sessionRefused: deps.sessionRefused };
  const write: string[] = [];
  const retire: string[] = [];
  for (const dir of dirs) {
    const owners = AGENT_TYPES.filter((agent) => {
      const spec = HARNESS_CAPABILITIES[agent].skills;
      return spec !== null && skillsDirFor(spec) === dir;
    });
    if (owners.every((agent) => globalDeliveryFor(agent, judged))) write.push(dir);
    else retire.push(dir);
  }
  return { write, retire };
}
