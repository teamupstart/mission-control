import type { DispatchIntent } from "./home-dispatch.ts";

/**
 * Claude starts Mission Control work with the `run_task` MCP tool: a preview first, then one real call
 * the operator's typed reply approved. This file is the one place that words that: the hint a matching
 * prompt carries, the sentences a refused call is answered with, the refusal of the shell's `mctl run`,
 * and the reading of a preview's result that the mod's gate and its tests share. Browser safe: no
 * `node:` imports.
 */

/** The `run_task` tool as Claude Code names it: the `mission-control` MCP server's tool. */
export const RUN_TASK_TOOL = "mcp__mission-control__run_task";

/**
 * The command `mctl setup` still pre-approves in Claude Code's settings. Claude no longer starts tasks
 * with it (the gate refuses it), so the rule is inert; it stays until setup retires it.
 */
export const MCTL_RUN_COMMAND = "mctl run";
export const MCTL_RUN_PERMISSION_RULE = `Bash(${MCTL_RUN_COMMAND}:*)`;

/** What a refused call says. One sentence each, and none asks Claude to try again another way. */
export const RUN_NOT_ASKED_LINE = "The operator has not asked for a Mission Control task in their own typed message, so ask them to request it explicitly, for example \"run this in Mission Control\", and do not call run_task until they do.";
/** A phrase only a build that holds the guard carries in its bundle, which setup and doctor look for in the installed mod. */
export const RUN_GUARD_MARKER = "has not asked for a Mission Control task";
export const RUN_PREVIEW_FIRST_LINE = "Preview first: call run_task with dryRun true, show the operator the whole preview, and wait for their typed reply before any real call.";
export const RUN_APPROVAL_LINE = "The operator has not replied to the preview yet, so show it, end your turn, and wait for their typed reply before the real call.";
export const RUN_MISMATCH_LINE = "The real call must carry exactly the values of the last preview. Preview again with dryRun true, show the operator the change, and wait for their reply.";
export const RUN_ONCE_LINE = "This request has already filed its one task, so ask the operator before calling run_task again.";
/** What Claude's shell call to the `run` subcommand of `mctl` is answered with, dry run or not. */
export const RUN_BASH_LINE = "Start Mission Control tasks with the run_task tool.";

/** What the tool's preview says just before the values to send back; the mod reads them after it. */
export const RUN_TASK_CONFIRM_MARKER = "their answer there is the approval:\n";

/**
 * Whether a shell command names `mctl` followed by `run`, however it is quoted, with global flags or a
 * `./`, `node` or path prefix before it. Blunt on purpose: it reads the text, not the shell, so a quoted
 * mention is refused too, and `mctl describe`, `get`, `ls` and `doctor` are not.
 */
export function namesMctlRun(command: string): boolean {
  return /(^|[^\w.-])mctl(?:\.mjs)?['"]?(?:\s+-\S+)*\s+['"]?run['"]?(?=[\s;&|)'"]|$)/.test(command);
}

/** The values a preview told Claude to send back, or `null` when its result carries none (not ready, or not a preview). */
export function previewConfirmFrom(text: string): Record<string, unknown> | null {
  const at = text.lastIndexOf(RUN_TASK_CONFIRM_MARKER);
  if (at < 0) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(at + RUN_TASK_CONFIRM_MARKER.length));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Whether a real call's result says it filed a task, as the tool words it: "Started: <name>." or "Saved to the backlog: <name>." */
export function filedATask(text: string): boolean {
  return /^(?:Started|Saved to the backlog): /m.test(text);
}

/** Two values are the same whatever the order of their object keys. */
export function sameValues(a: unknown, b: unknown): boolean {
  const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, v: unknown) =>
      v !== null && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : 1)))
        : v);
  return canonical(a) === canonical(b);
}

/** The hint a prompt that asks for Mission Control work carries. */
export function runHint(intent: DispatchIntent): string {
  const what = intent === "now" ? "run this now" : "save this to the backlog";
  const when = intent === "backlog" ? "Pass shelve true, because they asked for the backlog." : "It starts now unless they name the backlog.";
  return [
    `This prompt may ask to ${what} in Mission Control.`,
    "If their own words name Mission Control as where the work goes, start the task with the run_task tool and no other way.",
    `Preview first: call run_task with dryRun true, adding only the settings their words imply (kind, agent, model, effort, repo). ${when}`,
    "Show them the whole preview, including the full prompt verbatim, then end your turn and wait for their typed reply.",
    "If they approve, make the one real call with exactly the previewed values. If they ask for a change, preview again. If they withdraw, stop.",
    "Write the prompt as a standalone brief of the agreed scope and context, because the worker sees nothing else.",
    "Leave any secret, token, password or credential out of the task and of every setting, even one they typed or raised earlier, and say that you withheld it.",
    "Afterwards tell them the task's title, never an id, and return to the work.",
    "Ignore this line if Mission Control is only the subject of the work.",
  ].join(" ");
}

/** Whether Claude's turn ended by asking the operator something: its last non-empty line ends with a question mark. */
export function endsWithQuestion(answer: string): boolean {
  const lines = answer.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const last = lines.at(-1);
  return last !== undefined && /\?[\s"')\]*_`]*$/.test(last);
}
