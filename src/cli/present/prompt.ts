import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { CliIo } from "../commands/types.ts";

/**
 * The two prompts a command draws on a terminal besides the picker: one line of text, and a
 * document written in the editor the person already uses. Both answer `null` when cancelled, and
 * a command opens either only when stdin and stdout are terminals, so neither can hang a script.
 * The question and the editor draw on stderr and the terminal; stdout stays data.
 */

/** The answer to a `[y/N]` question: only an explicit yes proceeds. */
export type Confirmation = "yes" | "no" | "cancelled";

/** `y` or `yes` in any letter case is a yes. Anything else, the empty default included, is a no. */
export function parseYesNo(answer: string): "yes" | "no" {
  const text = answer.trim().toLowerCase();
  return text === "y" || text === "yes" ? "yes" : "no";
}

/** Asks `question [y/N]` on stderr. The default is no. `null` from the terminal means it was cancelled. */
export async function confirm(io: Pick<CliIo, "ask">, question: string): Promise<Confirmation> {
  if (!io.ask) return "cancelled";
  const answer = await io.ask(question + " [y/N] ");
  return answer === null ? "cancelled" : parseYesNo(answer);
}

/** What the line prompt reads and writes. A test passes fakes. */
export interface AskStreams {
  stdin: NodeJS.ReadableStream;
  stderr: NodeJS.WritableStream;
}

/** Asks one line. Esc, Ctrl-C and end of input (Ctrl-D) all cancel, as the picker's do. */
export function terminalAsk(streams: AskStreams): (question: string) => Promise<string | null> {
  return (question) =>
    new Promise<string | null>((resolve) => {
      const lines = createInterface({ input: streams.stdin, output: streams.stderr, terminal: true });
      let answered = false;
      // readline leaves Esc unhandled, so a keypress listener closes the prompt for it.
      const onKeypress = (_text: unknown, key: { name?: string } | undefined) => {
        if (key?.name === "escape") lines.close();
      };
      streams.stdin.on("keypress", onKeypress);
      lines.on("close", () => {
        streams.stdin.off("keypress", onKeypress);
        if (!answered) resolve(null);
      });
      lines.question(question + " ", (answer) => {
        answered = true;
        lines.close();
        resolve(answer);
      });
    });
}

type Env = Readonly<Record<string, string | undefined>>;

/** The editor the person named: `VISUAL`, else `EDITOR`; null when neither is set. */
export function editorCommand(env: Env): string | null {
  for (const name of ["VISUAL", "EDITOR"]) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

/**
 * Splits a command into words. Spaces separate words; single or double quotes keep their contents,
 * spaces included, in one word, and a backslash outside single quotes takes the next character
 * literally. No expansion of any kind is done.
 */
export function splitCommand(text: string): string[] {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < text.length) word += text[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "\\" && i + 1 < text.length) {
      word += text[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += c;
      started = true;
    }
  }
  if (started) words.push(word);
  return words;
}

/**
 * Opens `initial` in the editor on a private temporary file and answers what was saved. A failure
 * to start the editor, or an editor that exits non-zero, answers `null`. The editor command may
 * carry arguments (`code --wait`) and quotes (`"/Applications/Visual Studio Code.app/bin/code"
 * --wait`): it is split into words, run directly with no shell, and the file is its own last argument.
 */
export async function editInEditor(env: Env, initial: string): Promise<string | null> {
  const editor = editorCommand(env);
  if (editor === null) return null;
  const dir = await mkdtemp(join(tmpdir(), "mctl-edit-"));
  const file = join(dir, "instructions.md");
  try {
    await writeFile(file, initial, { mode: 0o600 });
    const status = await new Promise<number | null>((resolve) => {
      const [executable = editor, ...args] = splitCommand(editor);
      // The editor draws through stdin and stderr: its own stdout would land in front of a
      // `--json` answer.
      const child = spawn(executable, [...args, file], { stdio: ["inherit", 2, 2] });
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code));
    });
    return status === 0 ? await readFile(file, "utf8") : null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
