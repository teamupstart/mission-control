import { existsSync } from "node:fs";
import type { Task } from "@shared/types.ts";
import { isVoicePracticeTask } from "@shared/voice-practice.ts";
import { voicePracticeAgentPath } from "../config.ts";
import type { ScriptedAgentLaunch } from "../harness/types.ts";
import { resolveMissionMcpRuntime } from "../mission-mcp.ts";

/**
 * The scripted player a practice task runs instead of `claude`, or undefined for every other
 * task. It runs on the binary this daemon runs on (Electron as node inside the app), never a
 * `node` found on PATH, for the reason `resolveMissionMcpRuntime` gives.
 */
export function voicePracticeLaunch(task: Pick<Task, "labels" | "title" | "intent"> | null | undefined): ScriptedAgentLaunch | undefined {
  if (!isVoicePracticeTask(task)) return undefined;
  const script = voicePracticeAgentPath();
  if (!existsSync(script)) throw new Error("the voice practice agent is not built - rebuild with: npm run build");
  const runtime = resolveMissionMcpRuntime();
  return { script, runtime: { command: runtime.command, env: runtime.env } };
}
