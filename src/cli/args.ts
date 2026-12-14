/**
 * The one argument reader the data commands share. A command declares its flags, and an unknown
 * flag, a missing value, a repeated single-value flag or a stray positional is a usage error the
 * command reports with exit code 2. `--flag value` and `--flag=value` both work; `-o` is the one
 * short flag. Nothing here reads the environment or the terminal.
 */

import { nearest } from "./present/suggest.ts";

export interface FlagSpec {
  /** The long name without dashes, such as `repo`. */
  name: string;
  /** A one-letter alias, such as `o`. */
  short?: string;
  /** A boolean flag takes no value. */
  takesValue: boolean;
  /** A value flag that may appear more than once. */
  repeatable?: boolean;
}

export interface ParsedArgs {
  /** Boolean flags present, by long name. */
  flags: ReadonlySet<string>;
  /** Value flags, by long name, in the order given. */
  values: ReadonlyMap<string, readonly string[]>;
  /** Arguments that are not flags. */
  positionals: readonly string[];
}

export type ArgsResult = { ok: true; args: ParsedArgs } | { ok: false; message: string };

export function parseArgs(argv: readonly string[], specs: readonly FlagSpec[]): ArgsResult {
  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const given = equals === -1 ? arg : arg.slice(0, equals);
    const spec = specs.find((s) => given === "--" + s.name || (s.short !== undefined && given === "-" + s.short));
    if (!spec) {
      // Only the long names are suggested, and only to be read: a suggestion is never taken.
      const close = given.startsWith("--") ? nearest(given.slice(2), specs, (s) => [s.name]) : null;
      return { ok: false, message: "unknown flag " + given + (close ? ". Did you mean --" + close.name + "?" : "") };
    }
    if (!spec.takesValue) {
      if (equals !== -1) return { ok: false, message: given + " takes no value" };
      flags.add(spec.name);
      continue;
    }
    const value = equals === -1 ? argv[++i] : arg.slice(equals + 1);
    if (value === undefined || value === "" || (equals === -1 && value.startsWith("-") && value !== "-")) {
      return { ok: false, message: given + " needs a value" };
    }
    const seen = values.get(spec.name) ?? [];
    if (seen.length > 0 && !spec.repeatable) return { ok: false, message: given + " may be given only once" };
    values.set(spec.name, [...seen, value]);
  }
  return { ok: true, args: { flags, values, positionals } };
}
