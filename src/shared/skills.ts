// The skills feature's shared vocabulary: the marker that scopes what the
// reconciler may touch, and the rungs a skill's enforcement can sit on.
//
// It lives on the shared surface because both cross the server/web boundary: the panel
// draws the rung, the catalog parses it, and the reconciler and the reload loop must
// agree on the prefix or the reconciler would either miss its own links or reach for
// someone else's.
//
// What is NOT here is anything that varies BY HARNESS - the reload command, the
// directory. Those are `SkillsSpec` (`@shared/harness-capabilities.ts`), so that "this
// agent has no skills" is one declaration every reader sees rather than an
// `agent !== "claude"` in each of them.

import { AGENT_IDENTITY } from "./agent.ts";
import { skillLoadingAgents } from "./harness-capabilities.ts";
export interface SkillSelection {
  enabled: boolean;
  defaultSkillEnabled: boolean;
  skills: Readonly<Record<string, boolean>>;
}

/** An explicit row choice wins over the catalog-wide default. */
export function skillEnabled(config: Pick<SkillSelection, "skills" | "defaultSkillEnabled">, id: string): boolean {
  return config.skills[id] ?? config.defaultSkillEnabled;
}

/**
 * Every prefix the reconciler has ever created a `~/.claude/skills` directory under,
 * newest first: the head is what it WRITES today, and the whole list is what it
 * RECOGNISES as ours - i.e. the only things it will ever remove.
 *
 * That directory is the operator's, not ours. Hand-authored skills live there.
 * The prefix makes them untouchable by
 * construction rather than by care.
 *
 * It costs almost nothing legible: a skill's directory name and its frontmatter `name`
 * are independent, so `mission-html-plans/` containing `name: html-plans` presents in
 * the slash menu as `/html-plans`. The harness owns the namespace; the user types a
 * clean name.
 *
 * A LIST rather than one string because a directory name outlives a rename. The
 * `fleet-<id>` dirs are still sitting in `~/.claude/skills`
 * on every machine that enabled a skill before the rename, and they are still the links
 * Claude loads. A recogniser that knew only the current prefix would stop seeing them as
 * ours - never reconciled, never removed by the master switch, and a `mission-` duplicate
 * installed beside each one. They were us; answering the real question ("did WE put this
 * here?") means asking about all of them. Append on any future rename; never remove.
 *
 * One caveat, observed rather than assumed (claude 2.1.211): the MODEL's own skill
 * registry uses the DIRECTORY name, so it sees `mission-html-plans` where the human sees
 * `/html-plans`. Harmless - the description is what decides whether it reaches for the
 * skill, and that is untouched - but it means the prefix is not quite invisible, and
 * anything that ever matches on a skill's model-facing name has to expect it.
 */
export const SKILL_DIR_PREFIXES = ["mission-", "fleet-"] as const;

/** The prefix new directories are created under - the head of `SKILL_DIR_PREFIXES`. */
export const SKILL_DIR_PREFIX = SKILL_DIR_PREFIXES[0];

/** The shipping skill an Inspector-gated workflow requires for its PR handoff. */
export const PULL_REQUEST_SKILL = "pull-request";

/**
 * The skill the retro session action requires: the retrospective procedure itself.
 *
 * The id is the SKILL DIRECTORY name (`skills/retro`), which is what the catalog keys on
 * and what the reconciler links as `mission-retro`. Durable for the same reason
 * `PULL_REQUEST_SKILL` is: a required-skill id reaches the session-action contract table
 * and gates delivery, so renaming the directory silently stops the action from ever
 * sending.
 */
export const RETRO_SKILL = "retro";

/**
 * The interview skill the Grill session action requires, and so every Grill me first task.
 * Durable like `RETRO_SKILL`: the dispatch gate and both delivery seams resolve it by this id.
 */
export const GRILL_SKILL = "grill";

/** The directory name a catalog id gets when we install it fresh. */
export function missionSkillDirName(id: string): string {
  return `${SKILL_DIR_PREFIX}${id}`;
}

/**
 * The catalog id behind one of our directory names, or null when it isn't ours -
 * which doubles as the answer to "is this ours to remove?", and is the ONLY place the
 * prefix list is matched against a name. One encoding: a second one could drift from
 * this on the next rename, which is the very thing the list above exists to prevent.
 */
export function skillIdFromDirName(name: string): string | null {
  const prefix = SKILL_DIR_PREFIXES.find((p) => name.startsWith(p));
  return prefix ? name.slice(prefix.length) : null;
}

/**
 * How firmly a skill actually binds - and the reason the catalog carries it at all.
 *
 * Native skills are MODEL-INVOKED: enabling one loads its description into context
 * and nothing more. A reload command fixes *delivery*, not *activation*, and a
 * reloaded skill is loaded, not obeyed. The rung is what stops the panel's "the agent
 * will use this when relevant" from masquerading as a guarantee.
 *
 *  - `opportunistic` - the agent may reach for it when it judges it relevant.
 *  - `triggered`     - the description names concrete triggers, so it fires reliably
 *                      on those and not otherwise.
 *  - `intercepted`   - the skill installs something (a hook, a gate) that runs
 *                      whether or not the model chooses to.
 *  - `always-on`     - in context for every turn, no invocation involved.
 *
 * v1 ships nothing above `triggered`: the rungs above need hooks or an output style,
 * which the global-scope decision deliberately kept out (see the plan).
 */
export const SKILL_ENFORCEMENTS = ["opportunistic", "triggered", "intercepted", "always-on"] as const;
export type SkillEnforcement = (typeof SKILL_ENFORCEMENTS)[number];

/** The short label the panel's badge shows for each rung. */
export const ENFORCEMENT_LABEL: Record<SkillEnforcement, string> = {
  opportunistic: "when relevant",
  triggered: "on triggers",
  intercepted: "enforced",
  "always-on": "always on",
};

/**
 * What the badge's tooltip says the rung actually promises, with `{agent}` standing in
 * for whoever would actually be reaching for the skill.
 *
 * A placeholder rather than "Claude" because this panel describes ONE harness's feature
 * and which harness that is, is a capability question - see `enforcementHint`. Hardcoding
 * the vendor is how a second skill-loading harness ends up with a tooltip naming a
 * product it is not.
 */
const ENFORCEMENT_HINT: Record<SkillEnforcement, string> = {
  opportunistic: "{agent} reaches for this when it judges it relevant. Loaded, not guaranteed.",
  triggered: "Fires on the triggers named in its description, and not otherwise.",
  intercepted: "Runs whether or not the model chooses to.",
  "always-on": "In context on every turn - no invocation involved.",
};

/**
 * The tooltip for a rung, naming the harnesses that can actually load a skill.
 *
 * Total: with no skill-loading harness at all the sentence still reads, because the
 * panel that renders it is itself gated on there being one and the fallback must not be
 * a blank where a subject should be.
 */
export function enforcementHint(rung: SkillEnforcement): string {
  const who = skillLoadingAgents().map((a) => AGENT_IDENTITY[a].label).join(" / ");
  return ENFORCEMENT_HINT[rung].replace("{agent}", who || "The agent");
}
