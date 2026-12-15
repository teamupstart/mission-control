import { COMMANDS, findCommand, type CliIo } from "./commands/index.ts";
import { nearest } from "./present/suggest.ts";

/**
 * The help text: one line per implemented command. A stub is registered but not listed, so a
 * command appears here the moment its owner replaces the stub (`implemented: true`) and there is
 * no second list to keep. Column width covers the listed commands only.
 */
export function usageText(): string {
  const listed = COMMANDS.filter((c) => c.implemented);
  const width = Math.max(0, ...listed.map((c) => c.name.length));
  const rows = listed.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`);
  return `usage: mctl <command> [args]\n\ncommands:\n${rows.join("\n")}\n`;
}

/**
 * Runs `mctl` with the arguments after the program name and returns its exit code. It touches
 * no process global, so tests pass their own `CliIo`. An unknown or missing command is a
 * usage error (exit 2).
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [name, ...rest] = argv;
  if (name === "help" || name === "--help" || name === "-h") {
    io.stdout(usageText());
    return 0;
  }
  if (name === undefined) {
    io.stderr(usageText());
    return 2;
  }
  const command = findCommand(name);
  if (!command) {
    // Only a command that help lists is suggested, and the suggestion is words: it is never run.
    const close = nearest(name, COMMANDS.filter((c) => c.implemented), (c) => [c.name]);
    io.stderr(`mctl: unknown command ${name}${close ? `. Did you mean mctl ${close.name}?` : ""}\n${usageText()}`);
    return 2;
  }
  // `mctl <command> --help` answers for every implemented command here, so none has to parse it.
  // A stub is not advertised: it falls through and reports not implemented. Only a lone help
  // argument counts: anything after the command name otherwise belongs to the command.
  if (command.implemented && rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
    io.stdout(`usage: ${command.usage}\n\n${command.summary}\n${command.details ? `\n${command.details}` : ""}`);
    return 0;
  }
  return command.run(rest, io);
}
