import { isRepoSetupTask } from "../../repo-setup/state.ts";
import type { MissionMcpRequirement, MissionMcpTool } from "../../mission-mcp.ts";
import { guidanceMatchingFlagsOn } from "./selector.ts";

/**
 * The two Mission tools the setup skill calls, pre-approved for a setup task and for no other.
 * The skill asks the read tool on every run, even when the feature is off, so a launch that did
 * not approve it would stop on a permission prompt and setup would no longer behave as it did.
 * The save tool is approved only while both switches are on, the one case that calls it.
 * Any other task's requirement comes back unchanged, as the same object.
 */
export function guidanceSetupLaunchTools(taskId: string): readonly MissionMcpTool[] {
  if (!isRepoSetupTask(taskId)) return [];
  return guidanceMatchingFlagsOn() ? ["guidance_setup_read", "guidance_setup_save"] : ["guidance_setup_read"];
}

export function withGuidanceSetupTools(requirement: MissionMcpRequirement | null, taskId: string): MissionMcpRequirement | null {
  const tools = guidanceSetupLaunchTools(taskId);
  if (tools.length === 0) return requirement;
  return { tools: [...new Set([...(requirement?.tools ?? []), ...tools])] };
}
