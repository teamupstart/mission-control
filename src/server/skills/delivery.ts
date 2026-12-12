import { realpathSync } from "node:fs";
import { join } from "node:path";
import { SESSION_SCOPED_SKILLS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { HARNESS_CAPABILITIES } from "@shared/harness-capabilities.ts";
import type { SessionSkillsDelivery } from "@shared/harness-capabilities.ts";
import type { AgentType, SessionRuntime } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { claudeLaunchConfigPath, trustClaudeSessionSkillsRoot } from "../harness/claude/session-skills-trust.ts";
import { prepareCodexSessionHome } from "../harness/codex/session-home.ts";
import { getSkillsConfig } from "./config.ts";
import {
  discardEmbeddedSessionBundle,
  discardSessionBundle,
  globalLinkDelivers,
  materializeSessionBundle,
  sessionSkillsRoot,
  type SessionBundleOwner,
} from "./session-bundle.ts";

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
  /**
   * The folder an embedded runtime or a launch's private home is handed: the bundle root for an
   * `sdk-option` runtime or the `gemini-cli-home` overlay, which links its skills into the
   * launch's private home; the bundle's skills folder for an `app-server-roots` one. Null
   * otherwise.
   */
  directory: string | null;
  /** Environment for a `home-overlay` runtime: the private home it runs with. Absent: none. */
  env?: Readonly<Record<string, string>>;
  /** The skill ids the delivered bundle holds. Empty when nothing is delivered. */
  skills: readonly string[];
  /** Things the operator should know about; a launch never fails over them. */
  problems: string[];
}

const NOTHING: SessionSkillsLaunch = { args: [], directory: null, skills: [], problems: [] };

/**
 * Where a launch's folder-trust record must go, settled before the launch prepares its folder:
 * the config the launched agent will READ, which can differ from the daemon's own when the
 * operator forwards the config location through the agent environment. `{ configPath }` to
 * record it there, `{ problem }` when that location cannot be known, null when this delivery
 * needs no record. Asked by the launch paths that can await; `prepareSessionSkills` takes it.
 */
export type FolderTrustTarget = { configPath: string } | { problem: string };

export async function sessionSkillsTrustTarget(
  agent: AgentType,
  runtime: SessionRuntime,
  options: {
    /**
     * Whether this launch hands the agent the saved agent environment, the same decision its
     * environment is built from (`terminalLaunchEnvironment`). A launch that does not forward
     * it runs with the pane's own environment, so a forwarded config location is not the one
     * its agent reads.
     */
    forwardsAgentEnvironment: boolean;
    deps?: DeliveryDeps;
  },
): Promise<FolderTrustTarget | null> {
  if (!sessionDelivery(agent, options.deps ?? defaultDeliveryDeps)) return null;
  const delivery = HARNESS_CAPABILITIES[agent].sessionSkills?.delivery[runtime];
  if (!delivery || delivery.kind !== "launch-args" || delivery.folderTrust === null) return null;
  // One mechanism today. A second one becomes a case here, named by its harness's capability.
  return claudeLaunchConfigPath(options.forwardsAgentEnvironment ? undefined : async () => ({ saved: false }));
}

function runFolderTrust(delivery: SessionSkillsDelivery, target: FolderTrustTarget | null | undefined): string | null {
  if (delivery.kind !== "launch-args" || delivery.folderTrust === null) return null;
  if (target && "problem" in target) return target.problem;
  // One mechanism today. A second one becomes a case here, named by its harness's capability.
  return trustClaudeSessionSkillsRoot(sessionSkillsRoot(), target?.configPath);
}

/**
 * Materialize this launch's bundle and say how the launch carries it, or carry nothing when
 * `sessionDelivery` does not hold. Called on every fresh launch, resume and restore, before the
 * agent starts.
 *
 * Fails OPEN: a bundle that cannot be written, a folder-trust record a delivery needs and
 * cannot get, or a private home that cannot be built (a Codex home or `sessions` folder that
 * cannot be made), is logged and the launch goes on without the folder. While the machine-wide links
 * remain, the session still has every skill they deliver. A launch that REQUIRES a skill asks
 * `undeliveredSkillProblem` next, so it is refused rather than started without that skill.
 *
 * A bundle exists on disk only when its launch carries it. Trust is settled before anything is
 * written, and a bundle made for a launch that then fails is discarded: discovery binds a
 * terminal session to whatever bundle its launch home owns, and the live required-skill gate
 * reads that manifest as what the session holds.
 */
export function prepareSessionSkills(
  agent: AgentType,
  runtime: SessionRuntime,
  owner: SessionBundleOwner,
  options: {
    deps?: DeliveryDeps;
    /** From `sessionSkillsTrustTarget`. Omitted: the daemon's own config location. */
    trustTarget?: FolderTrustTarget | null;
  } = {},
): SessionSkillsLaunch {
  const deps = options.deps ?? defaultDeliveryDeps;
  if (!sessionDelivery(agent, deps)) return NOTHING;
  const delivery = HARNESS_CAPABILITIES[agent].sessionSkills?.delivery[runtime];
  if (!delivery) return NOTHING;
  let made: { key: string } | null = null;
  try {
    const trustProblem = runFolderTrust(delivery, options.trustTarget);
    if (trustProblem) {
      // A folder the harness has not been told to trust stops an interactive launch on its
      // trust question, with "start without it" preselected, and an unattended session waits
      // there. Hand nothing over instead: the session keeps what the global links deliver.
      const problem = `${trustProblem}; this launch starts without its session skill folder`;
      console.warn("[skills] session bundle:", problem);
      return { ...NOTHING, problems: [problem] };
    }
    const bundle = materializeSessionBundle({ agent, owner, config: getSkillsConfig() });
    if (!bundle) return NOTHING;
    made = bundle;
    const problems = [...bundle.problems];
    for (const problem of problems) console.warn("[skills] session bundle:", problem);
    // The real path: the harness compares the folder it is handed with the trust record above.
    const root = realpathSync(bundle.root);
    const skills = bundle.manifest.skills;
    const spec = HARNESS_CAPABILITIES[agent].sessionSkills!;
    switch (delivery.kind) {
      case "launch-args":
        return { ...NOTHING, args: delivery.args(root), skills, problems };
      case "sdk-option":
        return { ...NOTHING, directory: root, skills, problems };
      case "app-server-roots":
        return { ...NOTHING, directory: join(root, ...spec.layout.skills), skills, problems };
      case "home-overlay":
        // Named by the harness's capability: Codex's private home is built here, from the bundle
        // root itself; Gemini CLI's is built by its launch, which is handed the bundle root.
        switch (delivery.overlay) {
          case "codex-home":
            return { ...NOTHING, env: prepareCodexSessionHome(root), skills, problems };
          case "gemini-cli-home":
            return { ...NOTHING, directory: root, skills, problems };
        }
    }
    // A runtime shape this phase does not launch: nothing carries the folder, so it must not stay.
    discardSessionBundle(bundle.key);
    return { ...NOTHING, problems };
  } catch (err) {
    const problem = `couldn't prepare session skills for this ${agent} launch: ${err instanceof Error ? err.message : String(err)}`;
    console.error("[skills]", problem);
    if (made) {
      try {
        discardSessionBundle(made.key);
      } catch (discardErr) {
        console.error("[skills] couldn't discard the undelivered session skill folder:", discardErr);
      }
    }
    return { ...NOTHING, problems: [problem] };
  }
}

/**
 * Why a launch that REQUIRES these skills (a plan's skills, Grill me first's) must not start, or
 * null when every one reaches the session: its delivered bundle holds it, or one of our global
 * links delivers it. Asked after `prepareSessionSkills`, because the launch gate before it could
 * only ask whether the catalog has the skill, and a launch that failed open carries no folder.
 *
 * Null without session delivery: the launch gate already required the machine-wide link.
 */
export function undeliveredSkillProblem(
  agent: AgentType,
  launch: SessionSkillsLaunch,
  required: readonly string[],
  deps: DeliveryDeps = defaultDeliveryDeps,
): string | null {
  if (required.length === 0 || !sessionDelivery(agent, deps)) return null;
  return missingSkillsProblem(agent, launch, required);
}

/** The refusal itself, once session delivery is known to hold for this launch. */
function missingSkillsProblem(agent: AgentType, launch: SessionSkillsLaunch, required: readonly string[]): string | null {
  const missing = required.filter((id) => !launch.skills.includes(id) && !globalLinkDelivers(agent, id));
  if (missing.length === 0) return null;
  const why = launch.problems.length > 0 ? ` (${launch.problems.join("; ")})` : "";
  return `This ${agent} launch requires the ${missing.join(", ")} skill${missing.length === 1 ? "" : "s"}, `
    + `but its session skill folder could not be delivered${why} and no global link provides `
    + `${missing.length === 1 ? "it" : "them"}.`;
}

/**
 * An embedded runtime refused the folder `prepareSessionSkills` handed it, so the session starts
 * without it. Discards that bundle, so neither the live required-skill gate nor a later toggle
 * treats its skills as delivered, and answers what `undeliveredSkillProblem` would have answered
 * had the launch carried no folder: why a launch that requires one of those skills must not
 * start, or null when it may.
 *
 * Not asked again whether session delivery holds: a folder was handed over, so it held when this
 * launch passed its gate, and turning the preview off since must not let the launch start
 * without a skill it requires.
 */
export function refusedSessionSkills(
  agent: AgentType,
  sessionId: string,
  reason: string,
  required: readonly string[],
): string | null {
  try {
    discardEmbeddedSessionBundle(sessionId);
  } catch (err) {
    console.error("[skills] couldn't discard the refused session skill folder:", err);
  }
  if (required.length === 0) return null;
  return missingSkillsProblem(agent, { ...NOTHING, problems: [reason] }, required);
}
