import type { FlagSpec } from "../args.ts";

/**
 * What a command tells tab completion about itself. It is optional: a command with none still
 * completes by name, and a flag the command parses is completed by declaring the same `FlagSpec`
 * list the parser reads, so there is one list of flags and not a copy for the shell.
 */

/** A live or built-in list of values: the daemon's catalogs and sessions, or a fixed enumeration. */
export type CompletionSource =
  | "kind"
  | "state"
  | "provider"
  | "priority"
  | "workflow"
  | "model"
  | "effort"
  | "persona"
  | "repo"
  | "profile"
  | "profile-name"
  | "session"
  | "task"
  | "stream"
  | "file";

/** Where a value comes from: a named source, or words the command itself declares. */
export type CompletionValues = CompletionSource | { values: readonly string[] };

/** One position or one flag value: one source, or several whose candidates are joined. */
export type CompletionSpec = CompletionValues | readonly CompletionValues[];

export interface CompletionSubcommand {
  name: string;
  summary: string;
  /** False for a stub, which completion never offers. Absent means implemented. */
  implemented?: boolean;
  flags?: readonly FlagSpec[];
  positionals?: readonly CompletionSpec[];
  /** Per-flag values for flags that only this command's own words list (`--mode loop|on-call`). */
  values?: Readonly<Record<string, CompletionSpec>>;
}

export interface CommandCompletion {
  flags?: readonly FlagSpec[];
  /** What each positional argument takes, by position. */
  positionals?: readonly CompletionSpec[];
  subcommands?: readonly CompletionSubcommand[];
  /** Values for flags whose meaning is this command's own. A flag named here wins over the shared table. */
  values?: Readonly<Record<string, CompletionSpec>>;
}
