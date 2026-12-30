import { withoutQuotedText, type StartTiming } from "./home-dispatch.ts";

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
export const RUN_UNPREVIEWED_LINE =
  "Nothing was created: that is not a task the operator approved in a preview. Call run_task with the values you previewed, or preview it again with dryRun true and wait for their go-ahead.";

export const RUN_PREVIEW_LINE = "The operator asked for a preview first, so nothing was created: call run_task with dryRun true, show it, and wait for their reply.";
/** What Claude's shell call to the `run` subcommand of `mctl` is answered with, dry run or not. */
export const RUN_BASH_LINE = "Start Mission Control tasks with the run_task tool.";

/** A heredoc opener, with its delimiter. `<<<` is a here-string, not one. */
const HEREDOC = /(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/g;
/** A command word that runs its input or a string argument as shell. */
const SHELL_WORD = /(?:^|[;&|(]|\b(?:then|do|else)\b)\s*(?:\S*\/)?(?:ba|z|da|k)?sh\b|\beval\b|\bsource\b|\bxargs\b/;

/** The substitutions a shell runs inside a line of an unquoted heredoc, and how many `$(` it leaves open. */
function substitutions(line: string, open: number): { run: string; open: number } {
  let depth = open;
  let run = "";
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "\\") i += 1;
    else if (line.startsWith("$(", i)) {
      depth += 1;
      run += "$(";
      i += 1;
    } else if (depth > 0) {
      run += line[i];
      if (line[i] === "(") depth += 1;
      else if (line[i] === ")") depth -= 1;
    } else if (line[i] === "`") {
      const end = line.indexOf("`", i + 1);
      const to = end < 0 ? line.length : end + 1;
      run += line.slice(i, to);
      i = to - 1;
    }
  }
  return { run, open: depth };
}

/** A quoted path to the `mctl` executable, which may hold spaces. */
const QUOTED_MCTL = /(?:^|\/)mctl(?:\.mjs)?$/;

/**
 * The command without the text a shell only carries: heredoc bodies (unless a shell reads them; the
 * substitutions of an unquoted one stay) and the contents of quoted strings that are more than one
 * word. A quoted single word stays, since the shell joins it (`"mctl" r"u"n`), as do a string handed
 * to `bash -c` or `eval` and a quoted path to `mctl`.
 */
function executableText(command: string): string {
  const kept: string[] = [];
  const pending: Array<{ tag: string; runs: boolean; expands: boolean }> = [];
  let open = 0;
  for (const line of command.split("\n")) {
    const heredoc = pending[0];
    if (heredoc) {
      if (line.trim() === heredoc.tag) {
        pending.shift();
        open = 0;
      } else if (heredoc.runs) kept.push(line);
      else if (heredoc.expands) {
        const found = substitutions(line, open);
        open = found.open;
        if (found.run !== "") kept.push(found.run);
      }
      continue;
    }
    kept.push(line);
    for (const match of line.matchAll(HEREDOC)) {
      // `<<EOF` inside a quoted argument or a comment opens nothing.
      const before = line.slice(0, match.index).replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, "_");
      if (/['"]|(?:^|[\s;&|()])#/.test(before)) continue;
      pending.push({ tag: match[2]!, runs: SHELL_WORD.test(line), expands: match[1] === "" });
    }
  }
  return kept
    .join("\n")
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, (quoted: string, at: number, whole: string) => {
      const inner = quoted.slice(1, -1);
      if (!/\s/.test(inner) || /\$\(|`/.test(inner)) return quoted;
      if (QUOTED_MCTL.test(inner)) return "mctl";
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

/** Where the order to trust ends and another begins: "trust backend and run the frontend task". */
const NEXT_ORDER = /\b(?:and|then|but)\s+(?:(?:also|please|then)\s+)*(?:run|start|launch|dispatch|kick|spin|fire|send|hand|file|add|create|save|put|open|make|queue|fix)\b/i;

/** A reply that holds the work back agrees to nothing, whatever else it says. */
const HOLDS_BACK = /\b(?:don'?t|do not|stop|cancel|abort|never\s*mind|hold off|not yet)\b/i;
/** A condition or delay on an order to trust: "trust it after I inspect it" grants nothing yet. */
const CONDITIONAL = /\b(?:if|when|once|after|until|unless|before|later|provided|as long as)\b/i;

/** A question that offers to grant trust: "Should I trust backend?". */
const OFFERS_TRUST = /(?:^|[,;:]\s*)(?:(?:should|shall|can|may) (?:i|we)|(?:do you )?want me to|would you like me to|is it (?:ok|okay) (?:to|if i)|(?:ok|okay) to|do you)\s+(?:(?:go ahead and|also|now)\s+)?trust\b/i;

/** Whether a sentence asks to grant trust now. One that offers to wait, refuse or choose is answered by no bare yes. */
function asksToGrantTrust(sentence: string): boolean {
  const offer = OFFERS_TRUST.exec(sentence);
  if (offer === null) return false;
  const rest = sentence.slice(offer.index + offer[0].length);
  return !/\b(?:or|not|never|without)\b/i.test(rest) && !CONDITIONAL.test(rest);
}

/**
 * Whether a typed message is an explicit yes to trusting `repoName`: an order to trust with no condition
 * on it, or an agreement that answers `asked`, the question Claude put just before it, when that question
 * was about trusting that repository. `otherRepos` are the other names it could have meant. Quoted and
 * pasted words are not the operator's.
 */
export function approvesTrust(message: string, asked: string | null = null, repoName = "", otherRepos: readonly string[] = []): boolean {
  const text = withoutQuotedText(message).trim();
  if (text === "" || text.includes("?") || HOLDS_BACK.test(text) || /\b(?:never|not|no)\b[^.!?]*\btrust/i.test(text)) return false;
  // The sentence that asks must be the one about trust: "It is not trusted. Should I use Codex?" asks something else.
  const asking = asked?.trim().split(/(?<=[.!?])\s+|\n+/).at(-1) ?? "";
  const question = asked !== null && endsWithQuestion(asked) && asksToGrantTrust(asking);
  const names = (text: string, name: string) =>
    name !== "" && new RegExp(String.raw`(?<![\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\w-])`, "i").test(text);
  // Another repository mentioned in the text, not counting a name that is only part of this one's path.
  const another = (said: string) => otherRepos.some((other) => names(repoName === "" ? said : said.split(repoName).join(" "), other));
  // The question asks about this repository alone, or says "it" where this is the only one mentioned.
  const named = question && !another(asking) && (names(asking, repoName) || (names(asked!, repoName) && !another(asked!)));
  // A trust question about another repository is what this reply answers.
  if (question && !named) return false;
  if (TRUST_ORDER.test(text)) {
    // What an order names as its object, up to the end of its clause or the next order.
    const objects = [...text.matchAll(/\btrust\b([^,;.!\n]*)/gi)].map((match) => match[1]!.split(NEXT_ORDER)[0]!);
    if (objects.some((object) => another(object) && !names(object, repoName))) return false;
    return !text.split(/(?<=[.!])\s+|\n+/).some((sentence) => /\btrust/i.test(sentence) && CONDITIONAL.test(sentence));
  }
  return named && AFFIRMS.test(text) && !REVISES.test(text);
}

/** The hint a prompt that asks for Mission Control work carries. */
export function runHint(intent: StartTiming, preview = false): string {
  const what = intent === "now" ? "run this now" : intent === "backlog" ? "save this to the backlog" : "run some tasks and save others";
  const when = intent === "backlog"
    ? "Pass shelve true, because they asked for the backlog or did not clearly ask to run it."
    : intent === "now"
      ? "It starts now with autopilot on; do not pass shelve."
      : "Leave shelve out for the tasks they asked to run, and pass shelve true for the ones they asked to file or save; when unsure about a task, save it.";
  return [
    `This prompt may ask to ${what} in Mission Control.`,
    preview
      ? "They asked for a preview first: call run_task with dryRun true for each task, show the previews and wait for their reply before any real call."
      : "If their own words name Mission Control as where the work goes, call run_task once for each task they named, with no preview and without asking them to approve.",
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

/** A question that only offers something further, once the work is filed. */
const CLOSING_OFFER = /\b(?:anything else|something else|what else|anything more|what(?:'s| is)? next|what should i (?:do|work on) next)\b/i;
/** What a question still needs before the rest of a request can be filed. */
const STILL_NEEDED = /\b(?:which|what|where|who|how|trust|repo(?:sitory)?|depend\w*|wait|remaining|rest|second|third|other)\b/i;

/**
 * Whether a turn's closing question is needed to finish the request, so the operator's reply continues it.
 * Once the turn has filed something, only a question about what is still missing does.
 */
export function asksToFinish(answer: string, filed: boolean): boolean {
  if (!endsWithQuestion(answer)) return false;
  const question = answer.split("\n").map((line) => line.trim()).filter((line) => line !== "").at(-1)!;
  if (CLOSING_OFFER.test(question)) return false;
  return !filed || STILL_NEEDED.test(question);
}
