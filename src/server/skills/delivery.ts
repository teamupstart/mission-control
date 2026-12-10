import { realpathSync } from "node:fs";
import { SESSION_SCOPED_SKILLS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { HARNESS_CAPABILITIES } from "@shared/harness-capabilities.ts";
import type { SessionSkillsDelivery } from "@shared/harness-capabilities.ts";
import type { AgentType, SessionRuntime } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { trustClaudeSessionSkillsRoot } from "../harness/claude/session-skills-trust.ts";
import { getSkillsConfig } from "./config.ts";
import { materializeSessionBundle, sessionSkillsRoot, type SessionBundleOwner } from "./session-bundle.ts";

// The two delivery predicates, shared by launch, the required-skill gate, and (in a later phase)
// the reconciler and Settings. One owner, so "does this harness get session skills" and "does it
// get machine-wide links" can never be answered two ways.

export interface DeliveryDeps {
  /** The `session-scoped-skills` preview flag. */
  flag: () => boolean;
  /**
   * The global install switch ("Also install for sessions Mission Control didn't start"). Read
   * by `globalDelivery` ONLY. Off until the setting exists (a later phase supplies it).
   */
  globalInstall: () => boolean;
}

export const defaultDeliveryDeps: DeliveryDeps = {
  flag: () => featureEnabled(SESSION_SCOPED_SKILLS_FLAG_ID),
  globalInstall: () => false,
};

/**
 * Whether sessions of this harness that Mission Control launches get a private skill bundle:
 * the preview flag is on and the harness declares `sessionSkills`. Never reads the global
 * switch, so Mission Control sessions keep their bundles whether or not it is on.
 */
export function sessionDelivery(agent: AgentType, deps: DeliveryDeps = defaultDeliveryDeps): boolean {
  return HARNESS_CAPABILITIES[agent].sessionSkills !== null && deps.flag();
}

/**
 * Whether this harness's machine-wide skills folder gets our links: for a harness that loads
 * skills at all, when the flag is off, the global switch is on, or the harness has no
 * per-session mechanism yet. Both predicates can hold at once; the duplicate rule keeps a
 * session from loading a skill twice. Nothing consults this to write links yet; the reconciler
 * adopts it when global cleanup ships.
 */
export function globalDelivery(agent: AgentType, deps: DeliveryDeps = defaultDeliveryDeps): boolean {
  const caps = HARNESS_CAPABILITIES[agent];
  if (!caps.skills) return false;
  return !deps.flag() || deps.globalInstall() || caps.sessionSkills === null;
}

/** What one launch carries to deliver its bundle. Empty when nothing is delivered. */
export interface SessionSkillsLaunch {
  /** Argv for a `launch-args` runtime. */
  args: readonly string[];
  /** The bundle root, for a runtime that passes it through its SDK. Null otherwise. */
  directory: string | null;
  /** Things the operator should know about; a launch never fails over them. */
  problems: string[];
}

const NOTHING: SessionSkillsLaunch = { args: [], directory: null, problems: [] };

function runFolderTrust(delivery: SessionSkillsDelivery): string | null {
  if (delivery.kind !== "launch-args" || delivery.folderTrust === null) return null;
  // One mechanism today. A second one becomes a case here, named by its harness's capability.
  return trustClaudeSessionSkillsRoot(sessionSkillsRoot());
}

/**
 * Materialize this launch's bundle and say how the launch carries it, or carry nothing when
 * `sessionDelivery` does not hold. Called on every fresh launch, resume and restore, before the
 * agent starts.
 *
 * Fails OPEN: a bundle that cannot be written, or a folder-trust record a delivery needs and
 * cannot get, is logged and the launch goes on without the folder. While
 * the machine-wide links remain, the session still has every skill they deliver, and the
 * required-skill gate refuses an instruction whose skill neither source provides.
 */
export function prepareSessionSkills(
  agent: AgentType,
  runtime: SessionRuntime,
  owner: SessionBundleOwner,
  deps: DeliveryDeps = defaultDeliveryDeps,
): SessionSkillsLaunch {
  if (!sessionDelivery(agent, deps)) return NOTHING;
  const delivery = HARNESS_CAPABILITIES[agent].sessionSkills?.delivery[runtime];
  if (!delivery) return NOTHING;
  try {
    const bundle = materializeSessionBundle({ agent, owner, config: getSkillsConfig() });
    if (!bundle) return NOTHING;
    const problems = [...bundle.problems];
    const trustProblem = runFolderTrust(delivery);
    if (trustProblem) {
      // A folder the harness has not been told to trust stops an interactive launch on its
      // trust question, with "start without it" preselected, and an unattended session waits
      // there. Hand nothing over instead: the session keeps what the global links deliver.
      const problem = `${trustProblem}; this launch starts without its session skill folder`;
      for (const each of [...problems, problem]) console.warn("[skills] session bundle:", each);
      return { ...NOTHING, problems: [...problems, problem] };
    }
    for (const problem of problems) console.warn("[skills] session bundle:", problem);
    // The real path: the harness compares the folder it is handed with the trust record above.
    const root = realpathSync(bundle.root);
    if (delivery.kind === "launch-args") return { args: delivery.args(root), directory: null, problems };
    if (delivery.kind === "sdk-option") return { args: [], directory: root, problems };
    return { args: [], directory: null, problems };
  } catch (err) {
    const problem = `couldn't prepare session skills for this ${agent} launch: ${err instanceof Error ? err.message : String(err)}`;
    console.error("[skills]", problem);
    return { ...NOTHING, problems: [problem] };
  }
}
