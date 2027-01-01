import type { StartTiming } from "./home-dispatch.ts";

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
export const RUN_UNKNOWN_LINE = "The last real call ended without a result, so a task may already exist. Check the backlog with the operator, then preview again and wait for their reply before any new real call.";
export const RUN_BACKLOG_LINE = "The operator asked to save this, not run it, so save it with create_task, or preview again with shelve true. Do not start it unless they say so.";
export const RUN_NOW_LINE = "The operator did not ask for the backlog, so preview again without shelve. Do not save it for later unless they say so.";
export const RUN_ONCE_LINE = "This request has already filed its one task, so ask the operator before calling run_task again.";
/** What Claude's shell call to the `run` subcommand of `mctl` is answered with, dry run or not. */
export const RUN_BASH_LINE = "Start Mission Control tasks with the run_task tool.";

/** What the tool's preview says just before the values to send back; the mod reads them after it. */
export const RUN_TASK_CONFIRM_MARKER = "their answer there is the approval:\n";

/** What may stand before the command a line really runs: `sudo -u root`, `env -i A=1`, `nohup`. */
const COMMAND_PREFIX = String.raw`(?:(?:sudo|env|nohup|time|command|exec|nice)(?:\s+(?:-[ugnC]\s+[^\s-]\S*|-\S+))*\s+|[A-Za-z_]\w*=\S*\s+)*`;
/** A command word that runs its input or a string argument as shell. */
const SHELL_NAME = String.raw`(?:\S*\/)?(?:(?:ba|z|da|k)?sh|eval|source|xargs)(?=$|[\s;&|)<])`;
const SHELL_WORD = new RegExp(String.raw`(?:^|[;&|(]|\b(?:then|do|else)\b)\s*${COMMAND_PREFIX}${SHELL_NAME}`);
/** What precedes a quoted string that a shell goes on to run: `bash -c`, `sh -lc`, `eval`. */
const RUNS_NEXT_STRING = /(?:\b(?:ba|z|da|k)?sh\b[^;&|\n]*\s['"]?-\w*c['"]?|\beval['"]?)\s*$/;

/**
 * A shell that reads what the command builds: a pipe target (`| sh`, `| sudo bash`, `| xargs`), a here-string
 * (`sh <<< "..."`) or a process substitution (`bash <(...)`, `source <(...)`).
 */
const SHELL_READS_TEXT = new RegExp(
  String.raw`\|&?\s*${COMMAND_PREFIX}${SHELL_NAME}|(?:\b(?:(?:ba|z|da|k)?sh|source)|(?:^|[;&|]\s*)\.)(?=[\s<])[^;&|\n]*<(?:<<|\()`,
  "m",
);

/**
 * A command that runs text held elsewhere in it: a variable in command position (`c='...'; $c`), `eval` or
 * `-c` given a variable, `watch` and `tmux send-keys`.
 */
const RUNS_HELD_TEXT = /(?:^|[;&|({]|\b(?:then|do|else|exec|sudo|nohup|time|command|env)\b)\s*(?:"?\$[({A-Za-z_@*]|(?:watch|tmux\s+send(?:-keys)?)(?=\s))|(?:\beval['"]?|\b(?:ba|z|da|k)?sh\b[^;&|\n]*\s['"]?-\w*c['"]?)\s+"?(?:\$[({A-Za-z_@*]|`)/m;

/** The `$(...)` and backtick substitutions a shell runs inside double quotes or an unquoted heredoc. An escaped one is text. */
function substitutionsIn(text: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === "`" || text.startsWith("$(", i)) {
      const tick = text[i] === "`";
      let end = i + (tick ? 1 : 2);
      for (let depth = 1; end < text.length; end += 1) {
        if (text[end] === "\\") end += 1;
        else if (tick ? text[end] === "`" : text[end] === ")" && (depth -= 1) === 0) break;
        else if (!tick && text[end] === "(") depth += 1;
      }
      found.push(text.slice(i, end + 1));
      i = end;
    }
  }
  return found;
}

/** A heredoc opener and its whole delimiter word, quoted or escaped in part or not at all. `<<<` is a here-string. */
const HEREDOC = /(?<!<)<<(-?)[ \t]*((?=[A-Za-z_'"\\])(?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"\\])+)/g;

/**
 * Drops heredoc bodies, which are data unless the line that opens one hands it to a shell. An unquoted
 * delimiter still expands substitutions, so those stay. A heredoc that never closes drops nothing.
 */
function withoutHeredocBodies(command: string): string {
  const open: Array<{ end: string; tabs: boolean; runs: boolean; expands: boolean; body: string[] }> = [];
  const kept: string[] = [];
  for (const line of command.split("\n")) {
    const heredoc = open[0];
    if (heredoc) {
      // Bash closes on the delimiter alone (`<<-` allows leading tabs), or before the `)` of a substitution.
      const bare = heredoc.tabs ? line.replace(/^\t+/, "") : line;
      if (bare === heredoc.end || bare.startsWith(`${heredoc.end})`)) {
        if (!heredoc.runs && heredoc.expands) kept.push(...substitutionsIn(heredoc.body.join("\n")));
        open.shift();
        kept.push(bare.slice(heredoc.end.length));
      } else if (heredoc.runs) kept.push(line);
      else heredoc.body.push(line);
      continue;
    }
    kept.push(line);
    for (const match of line.matchAll(HEREDOC)) {
      // A `<<` inside quotes or a comment opens nothing. Inside `"$( ... )"` quoting starts afresh.
      const before = line.slice(0, match.index).split("$(").at(-1)!.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, "_");
      if (/['"]|(?:^|\s)#/.test(before)) continue;
      const word = match[2]!;
      open.push({ end: word.replace(/\\(.)|['"]/g, "$1"), tabs: match[1] === "-", runs: SHELL_WORD.test(line), expands: !/['"\\]/.test(word), body: [] });
    }
  }
  return open.length > 0 ? command : kept.join("\n");
}

/**
 * The command without the text a shell only carries: comments, heredoc bodies and quoted strings of more
 * than one word. A quoted single word stays, since the shell joins it (`r"u"n`), as do a string handed to
 * `bash -c` or `eval`, the substitutions inside double quotes and a quoted path to `mctl`. When a shell
 * reads the command's own output or input, or the command runs text it holds, every quoted string and
 * heredoc body stays.
 */
function executableText(command: string): string {
  // One pass, so a quote inside a comment and a `#` inside quotes are each read for what they are.
  const carried = /\\.|(?<=^|[\s;&|()])#[^\n]*|'[^']*'|"(?:\\.|[^"\\])*"/gm;
  const source = withoutHeredocBodies(command);
  const stripped = source.replace(carried, (found: string, at: number, whole: string) => {
    if (found.startsWith("\\")) return found;
    if (found.startsWith("#")) return "";
    const inner = found.slice(1, -1);
    if (!/\s/.test(inner) || RUNS_NEXT_STRING.test(whole.slice(0, at))) return found;
    const substitutions = found.startsWith('"') ? substitutionsIn(inner) : [];
    if (substitutions.length > 0) return substitutions.join(" ");
    return /\/mctl(?:\.mjs)?$/.test(inner) ? "mctl" : " ";
  });
  // Looked for with the quoted text gone, so a `| sh` or `$cmd` that is only mentioned does not count.
  if (!SHELL_READS_TEXT.test(stripped) && !RUNS_HELD_TEXT.test(stripped)) return stripped;
  // Every quoted string and heredoc body stays, since either may be the text that runs. Comments still go.
  return command.replace(carried, (found: string) => (found.startsWith("#") ? "" : found));
}

/**
 * Whether a shell command runs `mctl` followed by `run`, with global flags or a `./`, `node` or path
 * prefix before it, or holds `mctl` and the word `run` together with a form the shell resolves first (a
 * variable or substitution, `bash -c`, `eval`, a loop). Text the shell only carries, such as a heredoc body
 * or a commit message, does not count. It reads the text rather than parsing the shell.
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

/** Whether a real call's result says it filed a task, as the tool words it: "Started: <name>.", "Saved to the backlog: <name>." or "Saved as waiting (not started yet): <name>." */
export function filedATask(text: string): boolean {
  return /^(?:Started|Saved to the backlog|Saved as waiting \(not started yet\)): /m.test(text);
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

/** Words that open a reply which approves the preview: it must lead with one, and carry no revision or question. */
const AFFIRMS = /^\W*(?:yes|yep|yeah|yup|sure|ok|okay|approve[ds]?|approved|go|go ahead|go for it|do it|proceed|ship it|start it|run it|looks good|looks great|sounds good|lgtm|that works|that'?s fine|perfect|confirmed?)\b/i;
const REVISES = /\?|\b(?:but|instead|rather|except|however|actually|change|switch|swap|use|make it|with|without|different|unless|also|why|which|what|how|wait|hold|after|once|when|if|until|before|later|first)\b/i;

/** Whether a typed reply to a preview approves it. A revision ("use opus instead") or a question ("which repository is that?") does not. */
export function approvesPreview(text: string): boolean {
  return AFFIRMS.test(text) && !REVISES.test(text);
}

/** How to start a task: a preview, the operator's typed reply, then one real call. */
const START_STEPS = [
  "Preview first: call run_task with dryRun true, adding only the settings their words imply (kind, agent, model, effort, repo, workStream when they name a work stream, and workflowId: null for no After work, or the workflow they name).",
  "Show them the whole preview, including the full prompt verbatim, then end your turn and wait for their typed reply.",
  "If they approve, make the one real call with exactly the previewed values (the ids the preview lists, not natural names); for a session Mission Control tracks it then files an approval card in their attention inbox and waits for them to answer it there; for one it does not track the preview says so and the call starts the task. If they ask for a change, preview again. If they withdraw, stop.",
];

/** How to save a task: `create_task`, with no preview. */
const SAVE_STEPS = "Call create_task, which saves it to the backlog without starting it, with no preview: give it a title and the brief as its intent, and only the settings their words imply. If they said not to start it, to shelve or park it, or named a later time for it (\"tomorrow\", \"at 3 pm\", \"later\"), also pass enabled false so backlog autopilot does not start it.";

/** The hint a prompt that asks for Mission Control work carries. */
export function runHint(timing: StartTiming): string {
  const what = timing === "now" ? "run this now" : timing === "backlog" ? "save this to the backlog" : "run some tasks and save others";
  const how = {
    now: ["start the task with the run_task tool and no other way.", ...START_STEPS, "It starts now unless they name the backlog."],
    backlog: ["save the task and do not start it.", SAVE_STEPS, "Do not call run_task unless they order it run."],
    each: [
      "go task by task: start only the ones they ordered run, and save the rest, including any you are unsure about.",
      "To save one:", SAVE_STEPS,
      "To start one, use the run_task tool and no other way.", ...START_STEPS,
    ],
  }[timing];
  return [
    `This prompt may ask to ${what} in Mission Control.`,
    `If their own words name Mission Control as where the work goes, ${how[0]}`,
    ...how.slice(1),
    "Write a standalone brief of the agreed scope and context, because the worker sees nothing else.",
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
