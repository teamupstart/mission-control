import type { DispatchIntent } from "./home-dispatch.ts";

/**
 * Claude starts Mission Control work by running `mctl run` itself. This file is the one place that
 * words that: the hint a matching prompt carries, the Claude Code permission rule `mctl setup` adds
 * for exactly the command the hint names, the sentences a refused call is answered with, and the
 * reading of a shell command that the mod's gate and its tests share. Browser safe: no `node:` imports.
 */

/** The command the hint tells Claude to run, as it begins. The permission rule below covers exactly this form. */
export const MCTL_RUN_COMMAND = "mctl run";

/** The Claude Code permission rule `mctl setup` adds, and `mctl setup --off` and `mctl doctor` look for. */
export const MCTL_RUN_PERMISSION_RULE = `Bash(${MCTL_RUN_COMMAND}:*)`;

/** What a refused call says. One sentence each, and none asks Claude to try again another way. */
export const RUN_NOT_ASKED_LINE = "The operator has not asked for a Mission Control task in their own typed message, so ask them to request it explicitly, for example \"run this in Mission Control\", and do not run mctl run until they do.";
/** A phrase only a build that holds the guard carries in its bundle, which setup and doctor look for in the installed mod. */
export const RUN_GUARD_MARKER = "has not asked for a Mission Control task";
export const RUN_SHELVE_LINE = "The operator asked for the backlog, so run mctl run again with --shelve and do not start the task now.";
export const RUN_ONCE_LINE = "One request starts one task and this one is already started, so ask the operator before running mctl run again.";
export const RUN_NESTED_LINE = "Run mctl run directly as its own shell command, with no wrapper shell, eval, substitution, loop or function around it.";
export function runSessionLine(sessionId: string): string {
  return `Run mctl run with --session ${sessionId} (this session) exactly once and no other session id.`;
}

/**
 * The line a prompt that asks for Mission Control work carries. `sessionId` is the calling home
 * session, which the run names so the task returns to it.
 */
export function runHint(intent: DispatchIntent, sessionId: string): string {
  const what = intent === "now" ? "run this now" : "save this to the backlog";
  const shelve = intent === "backlog" ? " Add --shelve, because they asked for the backlog." : "";
  return [
    `This prompt may ask to ${what} in Mission Control.`,
    `If it does, start the task yourself by running ${MCTL_RUN_COMMAND} "<the task, in the operator's own words>" --session ${sessionId} once, adding only the flags their words imply: --kind (ship, bugfix, plan, scout or document), --after-work <workflow|none>, --agent, --model, --effort, --repo <name>.${shelve}`,
    "When the words only say to go ahead (\"run this in Mission Control\") and the work was agreed earlier in the conversation, write a standalone brief of the agreed scope and context in the task, because the worker sees nothing else.",
    "Leave any secret, token, password or credential out of the task and of every flag, even one they typed or raised earlier, and say that you withheld it.",
    "Do not ask them to confirm first, never use --dry-run unless they ask for a preview, and never start the task any other way.",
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

interface Token {
  text: string;
  /** Any part of it was quoted or escaped, so it is words and never a flag. */
  quoted: boolean;
  /** Bash would run a command substitution inside it: `$(` or a backtick outside single quotes. */
  subst?: boolean;
  /** First word of a command that a single `|` feeds from the one before it. */
  piped?: boolean;
}

/**
 * Takes the bodies of here-documents out of a shell command. A body is input for the command that
 * reads it, never a command of its own, so a documentation example or a PR body that holds a line
 * beginning `mctl run` is text. A body whose delimiter is unquoted still expands substitutions, so
 * `substitutes` says when one holds `$(` or a backtick. A body handed to a shell or another interpreter on
 * the same line is a script that runs, so it stays in the command to be read. The operator is only recognised outside quotes
 * and comments, so a quoted `<<EOF` cannot hide the lines after it.
 */
function withoutHeredocs(command: string): { text: string; substitutes: boolean } {
  let out = "";
  let substitutes = false;
  let quote: "'" | '"' | null = null;
  const pending: { delim: string; indented: boolean; literal: boolean }[] = [];
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        out += command[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      out += ch + command[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(command[i - 1]!))) {
      while (i < command.length && command[i] !== "\n") {
        out += command[i]!;
        i += 1;
      }
      continue;
    }
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<" && command[i - 1] !== "<") {
      const operator = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?)([^\s;&|()<>]+))/.exec(command.slice(i));
      if (operator) {
        pending.push({ delim: operator[2] ?? operator[3] ?? operator[5]!, indented: operator[1] === "-", literal: operator[2] !== undefined || operator[3] !== undefined || operator[4] === "\\" });
        out += operator[0];
        i += operator[0].length;
        continue;
      }
    }
    if (ch === "\n" && pending.length > 0) {
      out += ch;
      i += 1;
      const onLine = out.slice(out.lastIndexOf("\n", out.length - 2) + 1);
      const runs = /(^|[\s;&|(])(bash|sh|zsh|dash|ksh|fish|eval|source|python3?|node|perl|ruby|php|deno|bun)(?=[\s;&|)]|$)/.test(onLine);
      for (const heredoc of pending.splice(0)) {
        const body: string[] = [];
        while (i < command.length) {
          const end = command.indexOf("\n", i);
          const line = end < 0 ? command.slice(i) : command.slice(i, end);
          i = end < 0 ? command.length : end + 1;
          if ((heredoc.indented ? line.replace(/^\t+/, "") : line) === heredoc.delim) break;
          body.push(line);
        }
        if (runs) out += body.map((line) => line + "\n").join("");
        else if (!heredoc.literal && /\$\(|`/.test(body.join("\n"))) substitutes = true;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return { text: out, substitutes };
}

/** Splits a shell command into segments of tokens at `;`, `&`, `|`, newlines and subshell parentheses. Quotes group, a backslash escapes. */
function segmentsOf(command: string): { segments: Token[][]; defines: boolean } {
  const segments: Token[][] = [[]];
  /** A function definition, `name()`, written as shell syntax and not inside a quoted word. */
  let defines = false;
  let current: Token | null = null;
  let quote: "'" | '"' | null = null;
  /** The last separator was a single `|`, so the next command reads the previous one's output. */
  let joinNext = false;
  const endToken = () => {
    if (current) {
      if (segments.at(-1)!.length === 0 && joinNext) current.piped = true;
      segments.at(-1)!.push(current);
    }
    current = null;
  };
  const endSegment = () => {
    endToken();
    if (segments.at(-1)!.length > 0) segments.push([]);
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (quote === '"' && (ch === "`" || (ch === "$" && command[i + 1] === "("))) current!.subst = true;
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && command[i + 1] === "\n") i += 1;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i += 1;
        current!.text += command[i]!;
      } else current!.text += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      current ??= { text: "", quoted: false };
      current.quoted = true;
      quote = ch;
    } else if (ch === "\\" && command[i + 1] === "\n") {
      // A backslash-newline is removed before the shell reads the words, so it joins what it splits.
      i += 1;
    } else if (ch === "\\" && i + 1 < command.length) {
      current ??= { text: "", quoted: false };
      current.quoted = true;
      i += 1;
      current.text += command[i]!;
    } else if (ch === "`") {
      // A backtick runs its inside as a command of its own: read it as one, and mark the words around it.
      const last = current ?? segments.at(-1)!.at(-1);
      if (last) last.subst = true;
      endSegment();
    } else if (ch === "#" && current === null) {
      // A comment runs to the end of the line, and only at the start of a word.
      while (i + 1 < command.length && command[i + 1] !== "\n") i += 1;
    } else if (ch === "(" && current?.text.endsWith("$")) {
      current.subst = true;
      endSegment();
    } else if (ch === "(" && /^\s*\)/.test(command.slice(i + 1)) && (current ?? (segments.at(-1)!.length === 1 ? segments.at(-1)![0] : null)) !== null && !(current ?? segments.at(-1)![0]!).quoted && /^[\w.-]+$/.test((current ?? segments.at(-1)![0]!).text)) {
      defines = true;
      endSegment();
    } else if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "(" || ch === ")") {
      endSegment();
      joinNext = ch === "|" && command[i + 1] !== "|" && command[i - 1] !== "|";
    }
    else if (/\s/.test(ch)) endToken();
    else {
      current ??= { text: "", quoted: false };
      current.text += ch;
    }
  }
  endToken();
  return { segments: segments.filter((segment) => segment.length > 0), defines };
}

const NESTED = /(^|[^\w-])mctl(\.mjs)?['"]?\s+['"]?run(?=[\s'"]|$)/;
/** Bash runs `"mctl" "run"` as `mctl run`, so quoting never hides the command name or the subcommand. */
const isMctl = (token: Token): boolean => /(^|\/)mctl(\.mjs)?$/.test(token.text);
/** Programs that run a string they are given as code, so a quoted `mctl run` near one may be executed. */
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "eval", "source", "."]);
const EVALUATORS = new Set([...SHELLS, "python", "python3", "node", "perl", "ruby", "php", "deno", "bun"]);
/** Commands that only print or search the words after them, so an unquoted `mctl run` there is a mention. */
const MENTIONS = new Set(["echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "man", "which", "type", "whereis", "help", "git"]);
/** The `mctl run` flags that take a value, from the command's own option table. */
const VALUE_FLAGS = new Set(["file", "kind", "after-work", "agent", "model", "effort", "repo", "depends-on", "priority", "label", "persona", "name", "timeout", "session"]);
/** What may stand before `mctl` and still leave it the command that runs. */
const LEADERS = new Set(["command", "exec", "time", "then", "else", "do", "!", "{"]);
/** Words that start a shell construct which can run its body more than once. */
const REPEATERS = new Set(["for", "while", "until", "select", "function", "coproc"]);
const basename = (word: string): string => word.slice(word.lastIndexOf("/") + 1);
const assignment = (token: Token): boolean => !token.quoted && /^[A-Za-z_]\w*=/.test(token.text);

/** One `mctl run` command found in a shell command. */
export interface MctlRun {
  dryRun: boolean;
  /** `--shelve` was given: the task is saved to the backlog and never started. */
  shelve: boolean;
  /** Every `--session` value it names, in order. */
  sessions: string[];
}

/** What a shell command holds of `mctl run`: the runs it starts directly, and whether any is hidden inside a wrapper. */
export interface MctlRunReading {
  runs: MctlRun[];
  /** `mctl run` appears where it could not be read as its own command: `bash -c "..."`, a substitution inside a run. */
  nested: boolean;
}

/** Reads a shell command for `mctl run`. A command that never mentions it reads as no runs and not nested. */
export function readMctlRuns(command: string): MctlRunReading {
  const runs: MctlRun[] = [];
  const stripped = withoutHeredocs(command);
  const { segments, defines } = segmentsOf(stripped.text);
  // A here-document body that substitutes may run anything: it is unreadable when it names the command.
  let nested = stripped.substitutes && command.includes("mctl");
  /** What each segment holds that matters to a quoted or printed `mctl run`: who may evaluate it, and where it goes. */
  const parts: { mention: boolean; printed: boolean; eval: boolean; shell: boolean; writes: boolean; piped: boolean }[] = [];
  let expands = false;
  let repeats = defines;
  for (const segment of segments) {
    const lead = segment.find((token) => !assignment(token) && !(!token.quoted && LEADERS.has(token.text)));
    // A lone `.` sources a file only as the command word; after another command it is the current directory.
    const evaluating = (token: Token): boolean => !token.quoted && (token.text !== "." || token === lead);
    const part = {
      mention: false,
      printed: false,
      eval: segment.some((token) => evaluating(token) && EVALUATORS.has(basename(token.text))),
      shell: segment.some((token) => evaluating(token) && SHELLS.has(basename(token.text))),
      writes: segment.some((token) => !token.quoted && (token.text.startsWith(">") || basename(token.text) === "tee")),
      piped: segment[0]?.piped === true,
    };
    parts.push(part);
    if (lead && !lead.quoted && REPEATERS.has(lead.text)) repeats = true;
    // A command word that is a variable expands to whatever it holds, which may be `mctl run`.
    if (lead && !lead.quoted && lead.text.startsWith("$")) expands = true;
    const at = segment.findIndex((token, i) => isMctl(token) && segment[i + 1]?.text === "run");
    if (at < 0) {
      // Words that name the command but are not one: a wrapper shell's script, an echo's text.
      if (segment.some((token) => token.quoted && NESTED.test(token.text))) part.mention = true;
      continue;
    }
    const before = segment.slice(0, at).filter((token) => !assignment(token));
    if (before.length > 0 && !before.every((token) => !token.quoted && LEADERS.has(token.text))) {
      // Something else stands before `mctl`: a harmless printer is a mention, anything else may be running it.
      if (!(MENTIONS.has(basename(before[0]!.text)) && !before[0]!.quoted)) nested = true;
      else part.printed = true;
      continue;
    }
    const rest = segment.slice(at + 2);
    if (rest.some((token) => token.subst)) nested = true;
    // The words the shell hands `mctl run`, read with its option grammar: a flag that takes a value
    // consumes the next word, and `--` ends the flags. Quoting does not matter once the shell has decoded it.
    const sessions: string[] = [];
    // The CLI answers `mctl run --help` (and `-h`) with usage when it is the only word: nothing starts, so it reads as a dry run.
    let dryRun = rest.length === 1 && (rest[0]!.text === "--help" || rest[0]!.text === "-h");
    let shelve = false;
    for (let i = 0; i < rest.length; i += 1) {
      const text = rest[i]!.text;
      if (text === "--") break;
      if (text === "-f") {
        i += 1;
        continue;
      }
      if (!text.startsWith("--")) continue;
      const equals = text.indexOf("=");
      const name = equals < 0 ? text.slice(2) : text.slice(2, equals);
      if (name === "dry-run") dryRun = true;
      else if (name === "shelve") shelve = true;
      else if (VALUE_FLAGS.has(name)) {
        const value = equals >= 0 ? text.slice(equals + 1) : rest[i + 1]?.text;
        if (equals < 0) i += 1;
        if (name === "session" && value !== undefined) sessions.push(value);
      }
    }
    runs.push({ dryRun, shelve, sessions });
  }
  // A quoted `mctl run`, or words printed unquoted, are run only when they reach something that evaluates them:
  // the same command, the next one in a pipeline, or a file the command writes that a shell then runs.
  const reaches = (at: number, key: "eval" | "shell"): boolean => parts[at]![key] || (parts[at + 1]?.piped === true && parts[at + 1]![key]);
  for (let at = 0; at < parts.length; at += 1) {
    const part = parts[at]!;
    if (part.mention && reaches(at, "eval")) nested = true;
    if (part.printed && reaches(at, "shell")) nested = true;
    if ((part.mention || part.printed) && part.writes && parts.some((other) => other.shell)) nested = true;
  }
  if (expands && stripped.text.includes("mctl")) nested = true;
  if (repeats && runs.length > 0) nested = true;
  return { runs, nested };
}
