import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/**
 * The two prompts a command draws on a terminal besides the picker: one line of text, and a
 * document written in the editor the person already uses. Both answer `null` when cancelled, and
 * a command opens either only when stdin and stdout are terminals, so neither can hang a script.
 * The question and the editor draw on stderr and the terminal; stdout stays data.
 */

/** What the line prompt reads and writes. A test passes fakes. */
export interface AskStreams {
  stdin: NodeJS.ReadableStream;
  stderr: NodeJS.WritableStream;
}

/** Asks one line. Ctrl-C and end of input (Ctrl-D) both cancel. */
export function terminalAsk(streams: AskStreams): (question: string) => Promise<string | null> {
  return (question) =>
    new Promise<string | null>((resolve) => {
      const lines = createInterface({ input: streams.stdin, output: streams.stderr, terminal: true });
      let answered = false;
      lines.on("close", () => {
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
 * Opens `initial` in the editor on a private temporary file and answers what was saved. A failure
 * to start the editor, or an editor that exits non-zero, answers `null`. The editor command may
 * carry arguments (`code --wait`): it is split on spaces and run directly, with the file as its last argument.
 */
export async function editInEditor(env: Env, initial: string): Promise<string | null> {
  const editor = editorCommand(env);
  if (editor === null) return null;
  const dir = await mkdtemp(join(tmpdir(), "mctl-edit-"));
  const file = join(dir, "instructions.md");
  try {
    await writeFile(file, initial, { mode: 0o600 });
    const status = await new Promise<number | null>((resolve) => {
      const [executable = editor, ...args] = editor.split(/\s+/);
      const child = spawn(executable, [...args, file], { stdio: "inherit" });
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code));
    });
    return status === 0 ? await readFile(file, "utf8") : null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
