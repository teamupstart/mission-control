import type { CliIo } from "../commands/types.ts";

/**
 * The one way a command writes its data as JSON. With `--json`, stdout carries this and nothing
 * else (progress and errors go to stderr), one line, so a script pipes it straight to `jq`.
 */
export function emitJson(io: Pick<CliIo, "stdout">, value: unknown): void {
  io.stdout(JSON.stringify(value) + "\n");
}

/** Append a sentence, reusing any punctuation that already ends the message. */
export function appendSentence(message: string, sentence: string): string {
  const text = message.trimEnd();
  return text + (/[.!?]$/.test(text) ? " " : ". ") + sentence;
}

/** A usage error: says what was wrong and how to ask for help, on stderr, and returns exit code 2. */
export function usageError(io: Pick<CliIo, "stderr">, command: string, message: string, usage: string): number {
  io.stderr("mctl " + command + ": " + message + "\nusage: " + usage + "\n");
  return 2;
}
