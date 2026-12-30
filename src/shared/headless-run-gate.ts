import type { DispatchIntent } from "./home-dispatch.ts";

/**
 * Claude starts Mission Control work with the `run_task` MCP tool, straight away: the operator's own
 * typed request is the authority, so there is no preview round and no approval card. This file is the
 * one place that words that: the hint a matching prompt carries, the sentences a refused call is
 * answered with, and the refusal of the shell's `mctl run`. Browser safe: no `node:` imports.
 */

/** The tools that start work, as Claude Code names the `mission-control` MCP server's tools. */
export const RUN_TASK_TOOL = "mcp__mission-control__run_task";
export const DISPATCH_TASK_TOOL = "mcp__mission-control__dispatch_task";

/**
 * The command `mctl setup` still pre-approves in Claude Code's settings. Claude no longer starts tasks
 * with it (the gate refuses it), so the rule is inert; it stays until setup retires it.
 */
export const MCTL_RUN_COMMAND = "mctl run";
export const MCTL_RUN_PERMISSION_RULE = `Bash(${MCTL_RUN_COMMAND}:*)`;

/** What a refused call says. One sentence each, and none asks Claude to try again another way. */
export const RUN_NOT_ASKED_LINE = "The operator has not asked for a Mission Control task in their own typed message, so nothing was created: tell them in one line to add \"in Mission Control\" to their request.";
/** A phrase only a build that holds the guard carries in its bundle, which setup and doctor look for in the installed mod. */
export const RUN_GUARD_MARKER = "has not asked for a Mission Control task";
export const RUN_BACKLOG_LINE = "The operator asked for the backlog, or did not clearly ask to run it, so nothing was created: call run_task with shelve true.";
export const RUN_NOW_LINE = "The operator asked to run it, so nothing was created: call run_task without shelve.";
export const DISPATCH_BACKLOG_LINE = "The operator asked for the backlog, or did not clearly ask to run it, so nothing was started.";
/** What Claude's shell call to the `run` subcommand of `mctl` is answered with, dry run or not. */
export const RUN_BASH_LINE = "Start Mission Control tasks with the run_task tool.";

/** A heredoc opener, with its delimiter. `<<<` is a here-string, not one. */
const HEREDOC = /(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/g;
/** A command word that runs its input or a string argument as shell. */
const SHELL_WORD = /(?:^|[;&|(]|\b(?:then|do|else)\b)\s*(?:\S*\/)?(?:ba|z|da|k)?sh\b|\beval\b|\bsource\b|\bxargs\b/;

/**
 * The command without the text a shell only carries: heredoc bodies (unless a shell reads them) and
 * the contents of quoted strings that are more than one word. A quoted single word stays, since the
 * shell joins it (`"mctl" r"u"n`), and so does a string handed to `bash -c` or `eval`.
 */
function executableText(command: string): string {
  const kept: string[] = [];
  const pending: Array<{ tag: string; shell: boolean }> = [];
  for (const line of command.split("\n")) {
    const open = pending[0];
    if (open) {
      if (line.trim() === open.tag) pending.shift();
      else if (open.shell) kept.push(line);
      continue;
    }
    kept.push(line);
    for (const match of line.matchAll(HEREDOC)) pending.push({ tag: match[2]!, shell: SHELL_WORD.test(line) });
  }
  return kept
    .join("\n")
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, (quoted: string, at: number, whole: string) => {
      const inner = quoted.slice(1, -1);
      if (!/\s/.test(inner) || /\$\(|`/.test(inner)) return quoted;
      return /(?:\b(?:ba|z|da|k)?sh\b[^;&|\n]*\s-\w*c|\beval)\s*$/.test(whole.slice(0, at)) ? quoted : " ";
    });
}

/**
 * Whether a shell command runs `mctl` followed by `run`, with global flags or a `./`, `node` or path
 * prefix before it, or holds `mctl` and the word `run` together with a form the shell resolves first (a
 * variable or substitution, `bash -c`, `eval`, a loop). Text the shell only carries, such as a heredoc
 * body or a commit message, does not count.
 */
export function namesMctlRun(command: string): boolean {
  // The shell removes a backslash-newline and joins what it splits (`ru\<newline>n` is `run`).
  const text = executableText(command.replace(/\\\r?\n/g, ""));
  const direct = /(^|[^\w.-])mctl(?:\.mjs)?['"]?(?:\s+-\S+)*\s+['"]?run['"]?(?=[\s;&|)'"]|$)/;
  // The shell joins quoted fragments into one word ("r"un is run), so read the text with its quotes and backslashes gone as well.
  if (direct.test(text) || direct.test(text.replace(/["'\\]/g, ""))) return true;
  // Forms the shell resolves before it runs anything: a command word that is a variable or a substitution, a string
  // handed to a shell or evaluator, a here-string, a loop. With `mctl` and the word `run` in the same command, none of them is let through.
  return /mctl/i.test(text) && /(^|[^\w-])run(?![\w-])/.test(text) && /\$\{?\w+\}?['"]?\s+['"]?run\b|\$\(|`|\beval\b|\b(?:ba|z|da|k)?sh\b|\bsource\b|\bxargs\b|<<|\b(?:for|while|until)\b|\bfunction\b|\(\s*\)/.test(text);
}

/** Words that open a reply which agrees: it must lead with one, and carry no revision or question. */
const AFFIRMS = /^\W*(?:yes|yep|yeah|yup|sure|ok|okay|approve[ds]?|approved|go|go ahead|go for it|do it|proceed|ship it|start it|run it|looks good|looks great|sounds good|lgtm|that works|that'?s fine|perfect|confirmed?)\b/i;
const REVISES = /\?|\b(?:but|instead|rather|except|however|actually|change|switch|swap|use|make it|with|without|different|unless|also|why|which|what|how|wait|hold|after|once|when|if|until|before|later|first)\b/i;

/** An order to trust, opening a clause: "trust it", "and trust the repo". "If I trust it" and "can you trust this" are not one. */
const TRUST_ORDER = /(?:^|[,.;:!]|\band\b|\bthen\b)\s*(?:(?:please|also|go ahead and)\s+)*trust\s+(?:it|this|that|the|my|our)\b/i;

/** Whether a typed message is an explicit yes to trusting a repository: an agreement, or an order to trust. A question is neither. */
export function approvesTrust(text: string): boolean {
  if (text.includes("?") || /\b(?:don'?t|do not|never|not|no)\b[^.!?]*\btrust/i.test(text)) return false;
  return TRUST_ORDER.test(text) || (AFFIRMS.test(text) && !REVISES.test(text));
}

/** The hint a prompt that asks for Mission Control work carries. */
export function runHint(intent: DispatchIntent): string {
  const what = intent === "now" ? "run this now" : "save this to the backlog";
  const when = intent === "backlog" ? "Pass shelve true, because they asked for the backlog or did not clearly ask to run it." : "It starts now with autopilot on; do not pass shelve.";
  return [
    `This prompt may ask to ${what} in Mission Control.`,
    "If their own words name Mission Control as where the work goes, call run_task once for each task they named, with no preview and without asking them to approve.",
    `Add only the settings their words imply (kind, agent, model, effort, repo, workStream when they name a work stream, and workflowId: null for no After work, or the workflow they name). ${when}`,
    "Start prerequisites first and pass their titles in dependsOn.",
    "If the repository is not trusted, ask them, and only after they say yes call again with trustRepo true.",
    "Write each prompt as a standalone brief of the agreed scope and context, because the worker sees nothing else.",
    "Leave any secret, token, password or credential out of the task and of every setting, even one they typed or raised earlier, and say that you withheld it.",
    "Afterwards report each task's title, repository, agent and dependencies, never an id, and return to the work.",
    "Ignore this line if Mission Control is only the subject of the work.",
  ].join(" ");
}

/** Whether Claude's turn ended by asking the operator something: its last non-empty line ends with a question mark. */
export function endsWithQuestion(answer: string): boolean {
  const lines = answer.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const last = lines.at(-1);
  return last !== undefined && /\?[\s"')\]*_`]*$/.test(last);
}
