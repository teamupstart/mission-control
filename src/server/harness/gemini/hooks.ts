import type { HookIngest } from "@shared/protocol.ts";
import type { HookSubagentSignal } from "../hook-subagents.ts";
import type { HookReading, HookSpec, WorkCycleSignal } from "../types.ts";

export const GEMINI_HOOK_EVENTS = [
  "SessionStart",
  "BeforeAgent",
  "BeforeTool",
  "AfterTool",
  "AfterAgent",
  "Notification",
  "SessionEnd",
] as const;

export type GeminiHookEvent = (typeof GEMINI_HOOK_EVENTS)[number];

/**
 * Gemini CLI lifecycle hook vocabulary mapped onto Mission Control's session states.
 *
 * Every event declared in `GEMINI_HOOK_EVENTS` is explicitly modelled so none falls
 * through to the generic `{ state: "working", activity: null }` fallback.
 */
function toState(evt: HookIngest): HookReading {
  switch (evt.event) {
    case "SessionStart":
      return { state: "idle", activity: "Session started" };
    case "BeforeAgent":
      return { state: "working", activity: evt.prompt?.trim() || "Thinking" };
    case "BeforeTool":
      return { state: "working", activity: evt.toolName ? `Using ${evt.toolName}` : "Using a tool" };
    case "AfterTool":
      return { state: "working", activity: evt.toolName ? `Finished ${evt.toolName}` : "Tool finished" };
    case "AfterAgent":
      return { state: "idle", activity: null };
    case "Notification": {
      const detail = evt.message?.trim() || (evt.source ? `Notification: ${evt.source}` : "Needs attention");
      return { state: "awaiting_input", activity: detail };
    }
    case "SessionEnd":
      return { state: "exited", activity: evt.reason ? `Session ended (${evt.reason})` : "Session ended" };
    default:
      return { state: "working", activity: null };
  }
}

/** Map Gemini hook events onto Mission Control's work-cycle transitions. */
function workCycleSignal(evt: HookIngest): WorkCycleSignal | null {
  switch (evt.event) {
    case "BeforeAgent":
    case "BeforeTool":
    case "AfterTool":
      return "work_started";
    case "AfterAgent":
      return "turn_completed";
    default:
      return null;
  }
}

const geminiPromptText = (evt: HookIngest): string | null =>
  evt.event === "BeforeAgent" && evt.prompt?.trim() ? evt.prompt.trim() : null;

function subagentSignals(evt: HookIngest): HookSubagentSignal[] {
  if (evt.event === "SessionStart" && (evt.source === "startup" || evt.source === "resume")) {
    return [{ kind: "reset" }];
  }
  return [];
}

export const geminiHooks: HookSpec = {
  scope: "launch",
  events: GEMINI_HOOK_EVENTS,
  matcherEvents: ["BeforeTool", "AfterTool", "Notification", "SessionStart", "SessionEnd"],
  toState,
  workCycleSignal,
  promptText: geminiPromptText,
  submittedPromptText: geminiPromptText,
  // Gemini CLI injects no scaffolding into a prompt, so no prompt is scaffolding only.
  isScaffoldingOnlyPrompt: () => false,
  subagentSignals,
};
