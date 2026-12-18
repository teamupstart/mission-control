import {
  HomeDispatchLaunchContextCandidatesSchema,
  HomeDispatchLaunchContextRefusalSchema,
  HomeDispatchTaskLaunchContextSchema,
  LAUNCH_CONTEXT_PARTS,
  parseLaunchContextParts,
  type HomeDispatchTaskLaunchContext,
} from "../../shared/home-dispatch.ts";
import { renderCandidatesText, renderLaunchContextText, type TextStyle } from "../../shared/launch-context-view.ts";
import { MISSION_SESSION_ID_ENV } from "../../shared/harness-runtime.mjs";
import { parseArgs, type FlagSpec } from "../args.ts";
import { readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { emitJson, usageError } from "../present/output.ts";
import { bold, colorFor, dim } from "../present/style.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// `mctl describe [<task>]`: what Mission Control injected into a task at launch, as named parts
// (standing instructions, the task skill, the contract, the task context summary, the shapers that
// ran, the routed skills, the After work and the delivered text). One read of
// `GET /dispatch/launch-context`, which resolves the name and composes the parts. With no task it
// prints the candidates. The words come from `@shared/launch-context-view.ts`, the same ones the
// MCP tool and Claude Code's row use; this file adds none about a part.

const USAGE = `mctl describe [<task>] [--part <name>[,<name>]] [--shaper <name>] [--json] [--no-color]\n  parts: ${LAUNCH_CONTEXT_PARTS.join(", ")} (none named: every part)`;

const SPECS: readonly FlagSpec[] = [
  { name: "part", takesValue: true, repeatable: true },
  { name: "shaper", takesValue: true },
  { name: "json", takesValue: false },
  { name: "no-color", takesValue: false },
];

/** A launch read is a few database rows and one transcript read. */
export const DESCRIBE_TIMEOUT_MS = 10_000;

/** The route's path for `task` (none: the candidates), naming this process so the daemon can refuse a worker. */
export function launchContextPath(task: string, io: Pick<CliIo, "env" | "cwd">, options: { part?: string; shaper?: string } = {}): string {
  const query = new URLSearchParams();
  if (task !== "") query.set("task", task);
  query.set("cwd", io.cwd);
  if (options.part) query.set("part", options.part);
  if (options.shaper) query.set("shaper", options.shaper);
  const session = io.env[MISSION_SESSION_ID_ENV]?.trim();
  if (session) query.set("session", session);
  return `/dispatch/launch-context?${query.toString()}`;
}

/** The parts as text: a header line per part, then its lines exactly as stored. */
export function renderLaunchContext(read: HomeDispatchTaskLaunchContext, color: boolean): string[] {
  return renderLaunchContextText(read, styleFor(color));
}

const styleFor = (color: boolean): TextStyle => (color ? { strong: bold, quiet: dim } : { strong: (t) => t, quiet: (t) => t });

export const command: CommandSpec = {
  name: "describe",
  summary: "Show what Mission Control injected into a task at launch",
  usage: USAGE,
  details: "Name the task by call sign, part of its title or id; with none, the running tasks are listed. --part picks parts (several with commas); --shaper narrows shapers and skills. Any task in any repository is readable, but not from inside a Mission Control worker.",
  completion: { flags: SPECS },
  owner: "P10",
  implemented: true,
  run: async (argv, io: CliIo) => {
    const parsed = parseArgs(argv, SPECS);
    if (!parsed.ok) return usageError(io, "describe", parsed.message, USAGE);
    const { flags, values, positionals } = parsed.args;
    const name = positionals.join(" ").trim();
    const part = (values.get("part") ?? []).join(",");
    const parts = parseLaunchContextParts(part);
    if (!parts.ok) return usageError(io, "describe", `unknown part ${parts.unknown.join(", ")}`, USAGE);
    const shaper = values.get("shaper")?.[0]?.trim() ?? "";

    const reading = await readDaemon(io, launchContextPath(name, io, { part, shaper }), DESCRIBE_TIMEOUT_MS);
    if (!reading.ok) {
      const refusal = HomeDispatchLaunchContextRefusalSchema.safeParse(reading.body);
      if (!refusal.success || !refusal.data.code) {
        io.stderr(`mctl describe: ${reading.problem}\n`);
        return 1;
      }
      io.stderr(`mctl describe: ${refusal.data.error}\n`);
      return 1;
    }
    const color = colorFor(io, flags.has("no-color"));
    // No name, or one that fits several tasks: the candidates, never a guess.
    const candidates = HomeDispatchLaunchContextCandidatesSchema.safeParse(reading.body);
    if (candidates.success) {
      if (flags.has("json")) {
        emitJson(io, reading.body);
      } else {
        io.stdout(`${renderCandidatesText(candidates.data, styleFor(color)).join("\n")}\n`);
      }
      // A listing is an answer; an ambiguous name is not, so a script can tell them apart.
      return candidates.data.reason === "ambiguous" ? 2 : 0;
    }
    const read = HomeDispatchTaskLaunchContextSchema.safeParse(reading.body);
    if (!read.success) {
      io.stderr(`mctl describe: ${UNREADABLE_ANSWER_PROBLEM}\n`);
      return 1;
    }
    if (flags.has("json")) {
      // The raw answer, unparsed by zod's defaults, so a newer daemon's extra fields still show.
      emitJson(io, reading.body);
      return 0;
    }
    io.stdout(`${renderLaunchContext(read.data, color).join("\n")}\n`);
    return 0;
  },
};
