import { AGENT_IDENTITY } from "@shared/agent.ts";
import {
  HARNESS_CAPABILITIES,
  skillCommand,
  skillLoadsAtLaunchOnly,
  skillReloadCommand,
} from "@shared/harness-capabilities.ts";
import type { SkillsConfig } from "@shared/skills-config.ts";
import { PULL_REQUEST_SKILL, skillEnabled } from "@shared/skills.ts";
import type { AgentType, Session } from "@shared/types.ts";
import { getSkillsAcks } from "../db.ts";
import { noteKeyFor } from "../registry.ts";
import { readCatalog, type Catalog } from "./catalog.ts";
import { getSkillsDeliveryConfig, readSkillEligibilityConfig, type SkillEligibilityConfig } from "./config.ts";
import {
  skillInstallProblem,
  skillsDirFor,
} from "./reconcile.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { skillSourceDir } from "./catalog.ts";
import { sessionDelivery } from "./delivery.ts";
import { globalLinkDelivers, sessionBundleFor, sessionSkillCopyIsCurrent } from "./session-bundle.ts";

/**
 * Why a skill cannot be used, for the two causes a caller words differently. Absent for every other
 * cause, which keeps only its `message`.
 *  - `skills-off`: Skills, or this skill, is switched off.
 *  - `worker-predates`: the skill is on, but this live session started before the current skills
 *    generation and either has not acknowledged the reload command (reload-capable runtimes) or
 *    loads skills only at launch and must be restarted (launch-only runtimes). Only that case: an
 *    install problem (a missing link, a bundle without the skill) keeps its own message.
 */
export type SkillRefusalReason = "skills-off" | "worker-predates";

export type RequiredSkillCommand =
  | { ok: true; command: string }
  | { ok: false; message: string; reason?: SkillRefusalReason };

export interface RequiredSkillCommandDeps {
  config: () => Pick<SkillsConfig, "enabled" | "skills" | "defaultSkillEnabled" | "generation" | "generationAt">;
  catalog: () => Catalog;
  acks: () => Map<string, number>;
  /** Whether a session of this kind that is about to LAUNCH could be given the skill. */
  installProblem: (agent: AgentType, id: string) => string | null;
  /**
   * Whether THIS live session has the skill. Optional so a caller that injects only
   * `installProblem` keeps its single answer for both questions.
   */
  sessionInstallProblem?: (session: Pick<Session, "id" | "agent">, id: string) => string | null;
  command: (agent: AgentType, name: string) => string | null;
}

/** The machine-wide link check: the skill's link in this harness's own folder is ours and live. */
function globalInstallProblem(agent: AgentType, id: string): string | null {
  const spec = HARNESS_CAPABILITIES[agent].skills;
  return spec
    ? skillInstallProblem(id, skillsDirFor(spec))
    : `${AGENT_IDENTITY[agent].label} does not load Mission Control skills`;
}

/**
 * Launch-time: under session delivery a new session receives the skill from its own bundle,
 * which is copied from the catalog, so the question is whether the catalog can provide it. A
 * global link is not required, and during the rollout it would not be enough to ask about.
 */
export function launchInstallProblem(agent: AgentType, id: string): string | null {
  if (!sessionDelivery(agent)) return globalInstallProblem(agent, id);
  return existsSync(join(skillSourceDir(id), "SKILL.md"))
    ? null
    : `The required ${id} skill is unavailable in this build.`;
}

/**
 * Live-session: the skill reaches this session from EITHER source - its bundle holds it, or one
 * of our global links delivers it to a folder this harness reads (the duplicate rule's own
 * check, so the gate and the bundle cannot disagree). Refused only when neither does.
 *
 * A session with no bundle that is not under session delivery keeps the machine-wide check it
 * always had, so with the flag off this is exactly the gate that shipped before.
 */
export function liveSessionInstallProblem(session: Pick<Session, "id" | "agent">, id: string): string | null {
  const bundle = sessionBundleFor(session);
  if (bundle?.skills.includes(id)) return null;
  if (!bundle && !sessionDelivery(session.agent)) return globalInstallProblem(session.agent, id);
  if (globalLinkDelivers(session.agent, id)) return null;
  return `${id} is switched on but this session has it neither in its own skill folder nor from a global link - start a new session to load it`;
}

const defaultDeps: RequiredSkillCommandDeps = {
  config: getSkillsDeliveryConfig,
  catalog: readCatalog,
  acks: getSkillsAcks,
  installProblem: launchInstallProblem,
  sessionInstallProblem: liveSessionInstallProblem,
  command: skillCommand,
};

/**
 * Whether an AGENT OF THIS KIND could run this skill, and the line that would invoke it.
 *
 * Everything `requiredSkillCommand` checks except the one rung that is about a conversation
 * that already exists - the reload watermark. Split out because two callers ask genuinely
 * different questions of the same config: "may I type this into that session now" is the
 * whole ladder, while "would an agent I am about to LAUNCH be able to follow this" cannot
 * involve a watermark, because the session it would be measured against does not exist yet
 * and will, by construction, start after the current generation.
 *
 * Answering the second question with the first is not a conservative approximation, it is a
 * wrong answer in both directions: it would refuse a launch because some unrelated dead
 * session never acked a reload, and it would report a Pi session's inability to load skills
 * as though it settled what a Claude task could do.
 */
export function skillInvocationForAgent(
  agent: AgentType,
  id: string,
  deps: RequiredSkillCommandDeps = defaultDeps,
): RequiredSkillCommand {
  const config = deps.config();
  if (!config.enabled || !skillEnabled(config, id)) {
    return {
      ok: false,
      // "this instruction", not "this pull request". This function gates every skill-backed
      // thing the daemon types into a session - the PR handoff was merely the first - and a
      // retro refused because its skill is off would otherwise tell an operator to enable it
      // "before preparing this pull request", which names work nobody asked for.
      message: `Enable Skills and the ${id} skill before sending this instruction.`,
      reason: "skills-off",
    };
  }

  const catalog = deps.catalog();
  const entry = catalog.skills.find((skill) => skill.id === id);
  if (!catalog.readable || !entry) {
    return {
      ok: false,
      message: `The required ${id} skill is unavailable in this build.`,
    };
  }

  const skills = HARNESS_CAPABILITIES[agent].skills;
  const command = deps.command(agent, entry.name);
  if (!skills || !command) {
    return {
      ok: false,
      message: `${AGENT_IDENTITY[agent].label} cannot invoke the required ${entry.name} skill.`,
    };
  }

  const installProblem = deps.installProblem(agent, id);
  if (installProblem) return { ok: false, message: installProblem };

  return { ok: true, command };
}

/**
 * Resolve a skill invocation only when the bound session can actually run it.
 *
 * A configured toggle is not enough: the link may have drifted, and a reload-capable
 * session that predates the current generation may still hold the previous skill set.
 * Failing closed here is what makes a workflow's required skill a guarantee rather than
 * prose that merely asks the model to behave as if it had loaded one.
 */
export function requiredSkillCommand(
  session: Session,
  id: string,
  deps: RequiredSkillCommandDeps = defaultDeps,
): RequiredSkillCommand {
  const live = deps.sessionInstallProblem;
  const resolved = skillInvocationForAgent(
    session.agent,
    id,
    live ? { ...deps, installProblem: () => live(session, id) } : deps,
  );
  // An install problem keeps its own diagnostic: a missing link is not a worker that is too old,
  // and ending the worker would not fix it.
  if (!resolved.ok) return resolved;

  // How a live session picks up a skills generation change depends on its runtime:
  // - Reload-command runtimes (Claude/Pi terminal) carry a generation watermark until they ack
  //   the reload or started at/after `generationAt`.
  // - Launch-only runtimes (Pi SDK; Gemini SDK) cannot reload in place and must be restarted if
  //   skills changed after they started.
  // - Live-watching runtimes (Codex; Claude Code SDK) pick up folder changes automatically and
  //   neither wait on a reload command nor require a restart.
  const config = deps.config();
  if (config.generation > 0) {
    const startedCurrent =
      session.startedAt !== null
      && session.startedAt >= config.generationAt;
    if (skillReloadCommand(session.agent, session.runtime)) {
      const ack = deps.acks().get(noteKeyFor(session)) ?? 0;
      if (ack < config.generation && !startedCurrent) {
        return {
          ok: false,
          message: `Wait for ${AGENT_IDENTITY[session.agent].label} to reload its skills before sending this instruction.`,
          reason: "worker-predates",
        };
      }
    } else if (skillLoadsAtLaunchOnly(session.agent, session.runtime) && !startedCurrent) {
      return {
        ok: false,
        message: `Restart this ${AGENT_IDENTITY[session.agent].label} session to load its updated skills before sending this instruction.`,
        reason: "worker-predates",
      };
    }
  }

  return resolved;
}

export const PULL_REQUEST_WRAPPER_REFRESH = "Refresh or restart this session to load the version 1 Pull Request skill and Mission Control tools.";

/** Personal guidance requires the native wrapper this daemon knows how to serve. */
export function pullRequestWrapperProblem(session: Session, config?: SkillEligibilityConfig): string | null {
  if (!config) {
    const eligibility = readSkillEligibilityConfig();
    if ("error" in eligibility) return eligibility.error;
    config = eligibility.config;
  }
  const required = requiredSkillCommand(session, PULL_REQUEST_SKILL, { ...defaultDeps, config: () => config });
  if (!required.ok) return required.message;
  if (!sessionSkillCopyIsCurrent(session, PULL_REQUEST_SKILL)) {
    return PULL_REQUEST_WRAPPER_REFRESH;
  }
  return null;
}
