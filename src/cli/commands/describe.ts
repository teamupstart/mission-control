import {
  HomeDispatchLaunchContextRefusalSchema,
  HomeDispatchTaskLaunchContextSchema,
  TASK_LAUNCH_CONTEXT_CODES,
  type HomeDispatchTaskLaunchContext,
} from "../../shared/home-dispatch.ts";
import { MISSION_SESSION_ID_ENV } from "../../shared/harness-runtime.mjs";
import { parseArgs, type FlagSpec } from "../args.ts";
import { readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { emitJson, usageError } from "../present/output.ts";
import { bold, colorFor, dim } from "../present/style.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// `mctl describe <task>`: what Mission Control injected into a task at launch (standing
// instructions, the task skill, task context from shaping, and Mission Control's own contract).
// One read of `GET /dispatch/launch-context`, which resolves the name and composes the sections.
// This file prints each section as the daemon stored it and writes no text of its own about one.

const USAGE = "mctl describe <task> [--json] [--no-color]";

const SPECS: readonly FlagSpec[] = [
  { name: "json", takesValue: false },
  { name: "no-color", takesValue: false },
];

/** A launch read is a few database rows and one transcript read. */
export const DESCRIBE_TIMEOUT_MS = 10_000;

/** The route's path for `task`, naming this process so the daemon can refuse a worker. */
export function launchContextPath(task: string, io: Pick<CliIo, "env" | "cwd">): string {
  const query = new URLSearchParams({ task, cwd: io.cwd });
  const session = io.env[MISSION_SESSION_ID_ENV]?.trim();
  if (session) query.set("session", session);
  return `/dispatch/launch-context?${query.toString()}`;
}

/** `1.2 KB`, for a section's size. The daemon's byte count is exact in `--json`. */
function size(bytes: number | null): string | null {
  if (bytes === null) return null;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

/** The sections as text: a heading line per section, then its note and its text exactly as stored. */
export function renderLaunchContext(read: HomeDispatchTaskLaunchContext, color: boolean): string[] {
  const strong = (text: string) => (color ? bold(text) : text);
  const quiet = (text: string) => (color ? dim(text) : text);
  const { task } = read;
  const lines = [
    `${strong(task.title)}${task.callSign ? ` "${task.callSign}"` : ""}  ${quiet([task.kind, task.status, task.repoName].filter((p) => p).join(" · "))}`,
  ];
  if (read.notice) lines.push(read.notice);
  for (const section of read.launch.sections) {
    lines.push("", `${strong(section.label)}  [${section.state}]  ${[section.detail, size(section.bytes)].filter((p) => p).join(" · ")}`);
    if (section.note) lines.push(quiet(section.note));
    if (section.text !== null) lines.push("", section.text);
  }
  lines.push("", quiet(`${size(read.launch.bytes) ?? "0 B"} in all. What Mission Control composed into the launch; it does not claim the agent received it.`));
  return lines;
}

export const command: CommandSpec = {
  name: "describe",
  summary: "Show what Mission Control injected into a task at launch",
  usage: USAGE,
  details: "Name the task by call sign, title or id. Any task in any repository is readable, but not from inside a Mission Control worker.",
  completion: { flags: SPECS },
  owner: "P10",
  implemented: true,
  run: async (argv, io: CliIo) => {
    const parsed = parseArgs(argv, SPECS);
    if (!parsed.ok) return usageError(io, "describe", parsed.message, USAGE);
    const { flags, positionals } = parsed.args;
    const name = positionals.join(" ").trim();
    if (name === "") return usageError(io, "describe", "missing the task to describe: a call sign, a title or an id", USAGE);

    const reading = await readDaemon(io, launchContextPath(name, io), DESCRIBE_TIMEOUT_MS);
    if (!reading.ok) {
      const refusal = HomeDispatchLaunchContextRefusalSchema.safeParse(reading.body);
      if (!refusal.success || !refusal.data.code) {
        io.stderr(`mctl describe: ${reading.problem}\n`);
        return 1;
      }
      if (refusal.data.code === TASK_LAUNCH_CONTEXT_CODES.ambiguousTask) {
        const rows = (refusal.data.candidates ?? []).map(
          (t) => `  ${t.title}${t.callSign ? ` "${t.callSign}"` : ""}  ${[t.kind, t.status, t.repoName].filter((p) => p).join(", ")}  id ${t.id}`,
        );
        io.stderr(`mctl describe: ${refusal.data.error}\n${rows.join("\n")}\n`);
        return 2;
      }
      io.stderr(`mctl describe: ${refusal.data.error}\n`);
      return 1;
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
    io.stdout(`${renderLaunchContext(read.data, colorFor(io, flags.has("no-color"))).join("\n")}\n`);
    return 0;
  },
};
