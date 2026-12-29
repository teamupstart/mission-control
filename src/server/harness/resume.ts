import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdvisorChoice, Session } from "@shared/types.ts";
import { agentSubprocessEnv, dropPaneIdentityEnv } from "../agent-subprocess-env.ts";
import { workUnitEnv } from "../agent-work-unit.ts";
import { STATE_DIR, resumeGuardPath } from "../config.ts";
import { missionToolsAvailability } from "../mission-tools.ts";
import { missionMcpDescriptor, missionMcpVocabulary, resolveMissionMcpRuntime, verifyMissionMcpTools,
  type MissionMcpDescriptor, type MissionMcpTool } from "../mission-mcp.ts";
import { FIXED_OS_EXECUTABLES } from "../executables/catalog.ts";
import type { NamedAgentEnvironment } from "../executables/named-variable.ts";
import { shellCommand } from "../terminal/shell.ts";
import { run } from "../util/exec.ts";
import { LAUNCH_SCRIPT_FILE } from "../terminal/launch-process.ts";
import { beginResumeLaunch, createResumeLease, legacyResumeLeaseRootPath, reconcileResumeLeases, resumeLeaseRoot,
  revokeResumeLease, writeResumeRecord, type ResumeLease } from "../terminal/resume-lease.ts";
import { harnessFor, resumeArgvFor } from "./index.ts";
import { EDITABLE_INTENT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { standingInstructionsForResume } from "../instructions/resume.ts";
import { prepareSessionSkills, sessionSkillsTrustTarget } from "../skills/delivery.ts";

export interface ResumeContext {
  managed: boolean;
  directoryGrants?: readonly import("../terminal/directory-grant.ts").DirectoryGrant[];
  resolveNamedEnvironment?: (launchHome: string) => Promise<NamedAgentEnvironment | undefined>;
  /**
   * Whether `resolveNamedEnvironment` hands the agent the saved agent environment: a managed
   * resume that is not a resident's. Omitted: whenever a resolver is given.
   */
  forwardsAgentEnvironment?: boolean;
  requiredTools: readonly MissionMcpTool[];
  extraDirs: readonly string[];
  /**
   * The advisor the owning task resolves to for the model this conversation runs on - the
   * Settings -> Harnesses choice, or a pin the task saved before that move - rendered the way
   * a terminal dispatch renders it. Omitted or null inherits.
   */
  advisorModel?: AdvisorChoice | null;
  /**
   * This resume's one work unit decision (`launchWorkUnitId`), made by the owner that resolved
   * the task. The resumed agent gets it as `WORK_UNIT_ID`, and the registry records it when the
   * agent appears. Omitted or null resumes with none.
   */
  workUnitId?: string | null;
  /**
   * Why this conversation may not reopen in a terminal at all, decided by the owner that resolved
   * the task. A system resident's: its built-in tools are withheld only by its Agent SDK launch
   * (`builtinTools`), and a terminal would hand them back. Omitted or null allows the resume.
   */
  terminalRefusal?: string | null;
}
/**
 * What a managed terminal resume reads of the conversation it reopens - and nothing else, so
 * a caller with no live session (a hibernated task's saved conversation) is checked by the
 * compiler rather than cast. A live `Session` is one.
 */
export type ResumeSource = Pick<Session, "id" | "agent" | "agentSessionId" | "cwd" | "permissionMode" | "runtime">
  & { meta?: { modelId?: string | null } | null };

export interface PreparedResume extends Pick<ResumeContext, "resolveNamedEnvironment"> {
  cwd: string;
  argv: string[];
  wrappedArgv: string[];
  extraDirs?: readonly string[];
  stateHome: string;
  lease: ResumeLease;
  requiredTools: readonly MissionMcpTool[];
  descriptor: MissionMcpDescriptor | null;
  instrumented: boolean;
  /** The work unit the prepared environment carries, or null: the resume's one decision. */
  workUnitId: string | null;
  /** The note key the resumed agent binds to: the conversation's native id. */
  conversationKey: string;
  beginLaunch(startedAt?: number): void;
  dispose(): boolean;
}
const preparing = new Set<string>();

export function managedResumeRoot(): string {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  return resumeLeaseRoot(STATE_DIR);
}

export function recheckManagedResumes() {
  const current = reconcileResumeLeases(managedResumeRoot(), Date.now(), preparing);
  try {
    const legacy = legacyResumeLeaseRootPath(STATE_DIR);
    if (existsSync(legacy)) reconcileResumeLeases(legacy, Date.now(), preparing);
  } catch {
    // Legacy temp-dir leases are best-effort cleanup after upgrade and never block current resumes.
  }
  return current;
}

export function resumeConversation(session: Pick<Session, "agent" | "agentSessionId">): string {
  return `${session.agent}:${session.agentSessionId}`;
}

/**
 * How long the resume guard's `--check` may take. A bound on a hung guard, not a guess at a
 * healthy one: at 5s a loaded Mac's Node startup ran past it and a sound guard was reported as
 * unusable, refusing the resume with a false "run: npm run build". Matches the MCP handshake
 * bound in `mission-mcp.ts`.
 */
export const RESUME_GUARD_CHECK_TIMEOUT_MS = 15_000;

/**
 * The command a managed resume wrapper `exec`s: the guard, which claims the lease and then
 * spawns the agent as its own child, so it stays that agent's ancestor for as long as the
 * agent runs. One owner for this shape, because discovery recognizes Mission Control's own
 * resumes by it (`isMissionLaunchProcess`), and a launch path that built it a second way
 * would be hidden whenever outside sessions are.
 */
export function resumeGuardArgv(runtimeCommand: string, guard: string, lease: Pick<ResumeLease, "root" | "id">): string[] {
  return [runtimeCommand, guard, lease.root, lease.id];
}

/** All fallible provisioning, including the final wrapper, precedes SDK stop. */
export async function prepareTerminalResume(session: ResumeSource, context: ResumeContext): Promise<PreparedResume> {
  if (context.terminalRefusal) throw new Error(context.terminalRefusal);
  if (!session.cwd || !session.agentSessionId) throw new Error("this conversation has no checkout or native identity to resume");
  const argv = await resumeArgvFor(session.agent, session.agentSessionId, session.permissionMode);
  if (!argv) throw new Error(`${session.agent} cannot reopen a conversation`);
  const guard = resumeGuardPath();
  if (!existsSync(guard)) throw new Error("Mission Control's managed resume guard is not built - run: npm run build");
  const runtime = resolveMissionMcpRuntime();
  const guardCheck = await run(runtime.command, [guard, "--check"], { env: runtime.env, timeoutMs: RESUME_GUARD_CHECK_TIMEOUT_MS });
  if (guardCheck.code !== 0 || guardCheck.stdout.trim() !== "mission-resume-guard-v1") {
    throw new Error("Mission Control's managed resume guard is unusable - run: npm run build");
  }
  const lease = createResumeLease(
    managedResumeRoot(),
    resumeConversation(session),
    preparing,
    session.id,
    [legacyResumeLeaseRootPath(STATE_DIR)],
  );
  const dispose = () => { preparing.delete(lease.id); return revokeResumeLease(lease); };
  try {
    const harness = harnessFor(session.agent);
    // SDK launch history has no durable subset ledger. Preserve the complete vocabulary - for a
    // harness that has one. A harness with no Mission tools integration (`missionTools: null`)
    // launched this conversation without tools on either runtime, so being managed asks it to
    // carry nothing; tools the task itself requires still refuse below, exactly as dispatch does.
    const carriesTools = harness.missionTools !== null;
    const vocabulary = missionMcpVocabulary(featureEnabled(EDITABLE_INTENT_FLAG_ID));
    const requiredTools = [...new Set([...context.requiredTools,
      ...(session.runtime === "sdk" && carriesTools ? vocabulary : [])])];
    const needsTools = (carriesTools && context.managed) || requiredTools.length > 0;
    if (needsTools && requiredTools.length === 0) requiredTools.push(...vocabulary);
    let descriptor: MissionMcpDescriptor | null = null;
    let instrumented = false;
    let toolsEnv: Record<string, string> = {};
    // The launch's snapshot, carried whether or not this resume is managed: a conversation whose
    // task is gone resumes unmanaged and still has the rules it launched with.
    const standingInstructions = standingInstructionsForResume(session.agentSessionId ?? session.id);
    // A resumed terminal agent gets a fresh private skill folder, owned by this lease's home,
    // which its guard holds for as long as the agent runs. Nothing unless session delivery holds.
    // Prepared first, so a harness that carries it in its private home builds that home with it.
    const sessionSkills = prepareSessionSkills(session.agent, "terminal", { kind: "launch-home", path: lease.home }, {
      trustTarget: await sessionSkillsTrustTarget(session.agent, "terminal", {
        forwardsAgentEnvironment: context.forwardsAgentEnvironment ?? context.resolveNamedEnvironment !== undefined,
      }),
    });
    const sessionSkillsDir = sessionSkills.directory;
    if (needsTools) {
      const available = await missionToolsAvailability(session.agent);
      if (!available.available) throw new Error(available.reason ?? "Mission tools are unavailable");
      if (harness.missionTools?.mechanism === "mcp-client") {
        descriptor = await missionMcpDescriptor(session.cwd, lease.home);
        if (!descriptor) throw new Error("Mission Control's MCP server is not built - run: npm run build");
        dropPaneIdentityEnv(descriptor.env);
        delete descriptor.env.MISSION_SESSION_ID;
        delete descriptor.env.FLEET_SESSION_ID;
        delete descriptor.env.HARNESS_SESSION_ID;
        descriptor.env.MISSION_AGENT_SESSION_ID = session.agentSessionId;
        const checked = await verifyMissionMcpTools(requiredTools, descriptor);
        if (!checked.ok) throw new Error(checked.reason);
      }
      const rendered = await harness.resumeTools({ descriptor, stateHome: lease.home, cwd: session.cwd,
        requiredTools, standingInstructions, sessionSkillsDir });
      argv.push(...rendered.args);
      toolsEnv = rendered.env ?? {};
      instrumented = rendered.instrumented;
    } else if ((standingInstructions || sessionSkillsDir) && harness.resumeStandingInstructions) {
      const rendered = await harness.resumeStandingInstructions({ stateHome: lease.home, cwd: session.cwd, standingInstructions,
        sessionSkillsDir });
      argv.push(...rendered.args);
      toolsEnv = rendered.env ?? {};
    }
    const scope = harness.multiRepoDispatch;
    if (context.extraDirs.length && scope?.kind === "flags") argv.push(...scope.launchArgs([...context.extraDirs]));
    argv.push(...sessionSkills.args);
    const advisor = context.advisorModel && harness.advisor
      ? { args: harness.advisor.launchArgs(context.advisorModel), env: harness.advisor.launchEnv(context.advisorModel) }
      : { args: [], env: {} };
    argv.push(...advisor.args);
    const workUnitId = context.workUnitId ?? null;
    const env = agentSubprocessEnv({}, { stateHome: lease.home, loopbackAccess: true, cwd: session.cwd,
      extraEnv: { ...advisor.env, ...toolsEnv, ...sessionSkills.env, ...workUnitEnv(workUnitId) } });
    dropPaneIdentityEnv(env);
    delete env.MISSION_SESSION_ID;
    env.MISSION_AGENT_SESSION_ID = session.agentSessionId;
    writeResumeRecord(join(lease.home, "launch.json"), { argv, env, cwd: session.cwd, directoryGrants: context.directoryGrants });
    const wrapper = join(lease.home, LAUNCH_SCRIPT_FILE);
    // This tiny shell holds no config or credential. The guard claims before reading either.
    const command = resumeGuardArgv(runtime.command, guard, lease);
    writeFileSync(wrapper, `#!/bin/sh\n${runtime.env.ELECTRON_RUN_AS_NODE ? "export ELECTRON_RUN_AS_NODE=1\n" : ""}exec ${shellCommand(command)}\n`, { mode: 0o700 });
    return { cwd: session.cwd, argv, extraDirs: context.extraDirs, wrappedArgv: [FIXED_OS_EXECUTABLES.sh, wrapper],
      resolveNamedEnvironment: context.resolveNamedEnvironment, stateHome: lease.home,
      lease, descriptor, requiredTools, instrumented, workUnitId, conversationKey: session.agentSessionId, dispose,
      beginLaunch: (startedAt) => { beginResumeLaunch(lease, startedAt); preparing.delete(lease.id); } };
  } catch (error) {
    dispose();
    throw error;
  }
}
