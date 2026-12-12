import { join } from "node:path";
import type { MissionMcpDescriptor, MissionMcpTool } from "../mission-mcp.ts";

export interface ResumeToolsContext {
  descriptor: MissionMcpDescriptor | null;
  stateHome: string;
  /** The resumed session's checkout. */
  cwd: string;
  requiredTools: readonly MissionMcpTool[];
  /** The launch's out-of-band standing instructions, as `standingInstructionsForResume` reads them. */
  standingInstructions: string;
  /**
   * The resume's session skill folder, for a harness that carries it in its private home
   * (`prepareSessionSkills`'s `directory`). Absent or null carries none.
   */
  sessionSkillsDir?: string | null;
}
export interface ResumeToolsRender {
  args: string[];
  instrumented: boolean;
  /** Environment the resumed agent needs for this registration, when argv cannot carry it. */
  env?: Record<string, string>;
}

export async function claudeResumeTools(context: ResumeToolsContext): Promise<ResumeToolsRender> {
  if (!context.descriptor) throw new Error("Claude resume requires Mission MCP");
  // The harness registry is also used before daemon state is configured. Resolve launch
  // dependencies only during preparation, not when importing capability predicates.
  const { claudeMissionMcpArgs, missionMcpToolName } = await import("../mission-mcp.ts");
  return { args: [
    ...claudeMissionMcpArgs(context.descriptor, join(context.stateHome, "mission-mcp.json")),
    ...(context.requiredTools.length ? ["--allowed-tools", context.requiredTools.map(missionMcpToolName).join(",")] : []),
  ], instrumented: false };
}

export async function codexResumeTools(context: ResumeToolsContext): Promise<ResumeToolsRender> {
  if (!context.descriptor) throw new Error("Codex resume requires Mission MCP");
  const { codexMissionMcpArgs } = await import("../mission-mcp.ts");
  const { codexLaunchHooks } = await import("./codex/launch.ts");
  const hooks = codexLaunchHooks();
  return { args: [...codexMissionMcpArgs(context.descriptor), ...hooks.args], instrumented: hooks.instrumented };
}

export async function piResumeTools(): Promise<ResumeToolsRender> {
  // Availability is established by the installed extension's bridge, never MCP flags.
  return { args: [], instrumented: true };
}

export async function geminiResumeTools(context: ResumeToolsContext): Promise<ResumeToolsRender> {
  // Gemini CLI has no flag for an MCP server: the registration travels in the launch's private
  // `GEMINI_CLI_HOME` (`gemini/home-overlay.ts`), with the trust it starts under and the policy
  // its operator-input tools run under as argv.
  if (!context.descriptor && !context.standingInstructions.trim() && !context.sessionSkillsDir) return { args: [], instrumented: false };
  const { geminiTerminalMissionLaunch } = await import("./gemini/launch.ts");
  const launch = geminiTerminalMissionLaunch({
    cwd: context.cwd,
    stateHome: context.stateHome,
    descriptor: context.descriptor,
    // The snapshot this conversation launched with, so a resume neither drops the rules nor
    // swaps in an edit the session was never sent.
    standingInstructions: context.standingInstructions,
    // A fresh folder for this resume, so it carries the skills enabled now.
    sessionSkills: context.sessionSkillsDir ?? null,
  });
  return { args: launch.args, env: launch.env, instrumented: false };
}

/**
 * A Gemini resume with no Mission tools that still has its launch's standing instructions, or a
 * session skill folder, to put in its private home: the memory file and the skills alone, no
 * server, no trust and no policy.
 */
export async function geminiResumeStandingInstructions(
  context: Pick<ResumeToolsContext, "stateHome" | "cwd" | "standingInstructions" | "sessionSkillsDir">,
): Promise<ResumeToolsRender> {
  return geminiResumeTools({ ...context, descriptor: null, requiredTools: [] });
}
