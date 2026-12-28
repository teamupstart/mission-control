import { AGENT_IDENTITY } from "../../shared/agent.ts";
import {
  INVALID_WORK_STREAM_CODE,
  NOT_IN_REPOSITORY_CODE,
  SESSION_ROW_STATES,
  SessionListSchema,
  type SessionRowKind,
  repoFilterIsPath,
} from "../../shared/home-dispatch-sessions.ts";
import { AGENT_TYPES, type AgentType } from "../../shared/types.ts";
import { parseArgs, type FlagSpec } from "../args.ts";
import { readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { matchChoice, type Choice } from "../present/choices.ts";
import { absolutePath } from "../resolve/named.ts";
import { emitJson, usageError } from "../present/output.ts";
import { colorFor } from "../present/style.ts";
import { sessionTable } from "./ls-table.ts";
import { watchSessions } from "./ls-watch.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// `mctl ls`: the live work Mission Control knows, one row each, by kind. The daemon shapes, filters and
// orders the rows (`GET /dispatch/sessions`); this file parses flags and draws them with the shared
// presentation layer in `../present/`.

/** Long enough for a loaded machine, short enough that a stopped daemon is reported, not waited on. */
export const LS_TIMEOUT_MS = 5000;

const USAGE = "mctl ls [-w|--watch] [-o wide] [--json] [--tasks] [--residents] [--copilot] [--all] [--here] [--repo <name|path>] [--stream <name|id|default>] [--state <state>] [--provider <provider>] [--no-color]";

const SPECS: readonly FlagSpec[] = [
  { name: "output", short: "o", takesValue: true },
  { name: "json", takesValue: false },
  { name: "watch", short: "w", takesValue: false },
  { name: "tasks", takesValue: false },
  { name: "residents", takesValue: false },
  { name: "copilot", takesValue: false },
  { name: "all", takesValue: false },
  { name: "here", takesValue: false },
  { name: "no-color", takesValue: false },
  { name: "repo", takesValue: true, repeatable: true },
  { name: "stream", takesValue: true, repeatable: true },
  { name: "state", takesValue: true, repeatable: true },
  { name: "provider", takesValue: true, repeatable: true },
];

const STATE_CHOICES: readonly Choice[] = SESSION_ROW_STATES.map((slug) => ({ slug, label: slug.replace(/_/g, " ") }));
const PROVIDER_CHOICES: readonly Choice<AgentType>[] = AGENT_TYPES.map((slug) => ({ slug, label: AGENT_IDENTITY[slug].label }));

/**
 * The kind flags, in the order the kinds are listed. They select, never add: a bare `mctl ls`
 * is `--tasks`, and `--all` is all three. `ad-hoc` is never asked for.
 */
const KIND_FLAGS: readonly { flag: string; kind: SessionRowKind }[] = [
  { flag: "tasks", kind: "task" },
  { flag: "residents", kind: "resident" },
  { flag: "copilot", kind: "copilot" },
];

/** The daemon refused `--here` because the working directory is not inside a repository (a usage error, exit 2). */
function isNotInRepository(status: number | null, body: unknown): boolean {
  const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
  return status === 400 && code === NOT_IN_REPOSITORY_CODE;
}

/** The daemon refused `--stream` because the selector is invalid, unknown, ambiguous, or disabled (exit 2). */
function invalidWorkStreamMessage(status: number | null, body: unknown): string | null {
  if (status !== 400 || typeof body !== "object" || body === null) return null;
  const record = body as { code?: unknown; error?: unknown };
  if (record.code !== INVALID_WORK_STREAM_CODE) return null;
  return typeof record.error === "string" && record.error.trim() !== "" ? record.error : "invalid --stream filter";
}

const notInRepositoryMessage = (cwd: string): string =>
  `--here needs a repository, and ${cwd} is not inside one. Run it from a repository, or use --repo <name|path>`;

/**
 * A `--repo` value as the daemon should read it. A name goes as written. A path is made absolute
 * against the caller's working directory (and `~` against its home), because the daemon runs
 * somewhere else and would resolve `./packages/app` against its own directory.
 */
function repoFilterValue(value: string, io: Pick<CliIo, "cwd" | "env">): string {
  return repoFilterIsPath(value) ? absolutePath(value, io) : value;
}

/** Where to start a session: the command the series is building, and the dashboard that works today. */
const START_HINT = "Start one with `mctl run`, or from Dispatch in Mission Control.";

/** The one line for an empty list: what to do next, named for the filters that emptied it. */
function emptyLine(filters: readonly string[], namesEnded: boolean): string {
  if (filters.length > 0) return `No sessions match ${filters.join(" ")}. Drop a filter to see more${namesEnded ? "" : ", or use --state ended to include ended sessions"}.`;
  return `No live sessions. ${START_HINT}`;
}

export const command: CommandSpec = {
  name: "ls",
  summary: "List the live sessions Mission Control knows",
  usage: USAGE,
  completion: { flags: SPECS, values: { output: { values: ["wide"] } } },
  owner: "P10",
  implemented: true,
  run: async (argv, io: CliIo) => {
    const parsed = parseArgs(argv, SPECS);
    if (!parsed.ok) return usageError(io, "ls", parsed.message, USAGE);
    const { flags, values, positionals } = parsed.args;
    if (positionals.length > 0) return usageError(io, "ls", `unexpected argument ${positionals[0]}`, USAGE);

    const output = values.get("output")?.[0]?.toLowerCase();
    if (output !== undefined && output !== "wide" && output !== "json") {
      return usageError(io, "ls", `unknown output ${values.get("output")![0]}. Valid outputs: wide, json`, USAGE);
    }
    const json = flags.has("json") || output === "json";
    const wide = output === "wide";

    const states: string[] = [];
    for (const input of values.get("state") ?? []) {
      const match = matchChoice("state", input, STATE_CHOICES);
      if (!match.ok) return usageError(io, "ls", match.message, USAGE);
      states.push(match.slug);
    }
    const providers: AgentType[] = [];
    for (const input of values.get("provider") ?? []) {
      const match = matchChoice("provider", input, PROVIDER_CHOICES);
      if (!match.ok) return usageError(io, "ls", match.message, USAGE);
      providers.push(match.slug);
    }
    const repos = values.get("repo") ?? [];
    const streams = values.get("stream") ?? [];
    for (const s of streams) {
      if (s.trim() === "") return usageError(io, "ls", "--stream needs a work stream name, id, or default", USAGE);
    }
    const all = flags.has("all");
    const named = KIND_FLAGS.filter(({ flag }) => flags.has(flag));
    if (all && named.length > 0) {
      return usageError(io, "ls", `--all already lists every kind; drop --${named[0]!.flag}`, USAGE);
    }
    // Always explicit, so the daemon never has to guess what a bare request means.
    const kinds = all ? KIND_FLAGS : named.length > 0 ? named : KIND_FLAGS.slice(0, 1);

    const query = new URLSearchParams();
    for (const { kind } of kinds) query.append("kind", kind);
    if (flags.has("here")) query.set("here", io.cwd);
    for (const repo of repos) query.append("repo", repoFilterValue(repo, io));
    for (const stream of streams) query.append("stream", stream.trim());
    for (const state of states) query.append("state", state);
    for (const provider of providers) query.append("provider", provider);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";

    const filterWords = [
      ...(all ? ["--all"] : named.map(({ flag }) => `--${flag}`)),
      ...(flags.has("here") ? ["--here"] : []),
      ...repos.map((r) => `--repo ${r}`),
      ...streams.map((s) => `stream=${s.trim()}`),
      ...states.map((s) => `--state ${s}`),
      ...providers.map((p) => `--provider ${p}`),
    ];
    const color = colorFor(io, flags.has("no-color"));

    if (flags.has("watch")) {
      // A screen redraw needs a terminal on both ends; a script gets one JSON object per change.
      const terminal = io.stdinIsTty && io.stdoutIsTty === true;
      if (!terminal && !json) {
        return usageError(io, "ls", "--watch needs a terminal. Add --json to write one JSON object per change", USAGE);
      }
      return watchSessions(io, {
        path: `/dispatch/sessions/stream${suffix}`, filters: filterWords, wide, json, color,
        onRefused: (status, body) => {
          if (isNotInRepository(status, body)) return () => usageError(io, "ls", notInRepositoryMessage(io.cwd), USAGE);
          const streamErr = invalidWorkStreamMessage(status, body);
          if (streamErr !== null) return () => usageError(io, "ls", streamErr, USAGE);
          return null;
        },
      });
    }

    const reading = await readDaemon(io, `/dispatch/sessions${suffix}`, LS_TIMEOUT_MS);
    if (!reading.ok) {
      if (isNotInRepository(reading.status, reading.body)) return usageError(io, "ls", notInRepositoryMessage(io.cwd), USAGE);
      const streamErr = invalidWorkStreamMessage(reading.status, reading.body);
      if (streamErr !== null) return usageError(io, "ls", streamErr, USAGE);
      io.stderr(`mctl ls: ${reading.problem}\n`);
      return 1;
    }
    const list = SessionListSchema.safeParse(reading.body);
    if (!list.success) {
      io.stderr(`mctl ls: ${UNREADABLE_ANSWER_PROBLEM}\n`);
      return 1;
    }

    if (json) {
      emitJson(io, list.data);
      return 0;
    }
    const rows = list.data.sessions;
    if (rows.length === 0) {
      io.stdout(`${emptyLine(filterWords, states.some((s) => s === "ended" || s === "recoverable"))}\n`);
      return 0;
    }
    const { lines, dropped } = sessionTable(rows, {
      wide, color, now: (io.now ?? Date.now)(), maxWidth: io.columns,
    });
    io.stdout(`${lines.join("\n")}\n`);
    const waiting = rows.filter((row) => row.needsYou);
    if (waiting.length > 0 && io.stdoutIsTty === true) {
      // The inbox is answered in Mission Control, so the marker points at the hand-off.
      // The id, quoted for a shell: a name can hold spaces and can be shared, an id is neither.
      const first = waiting[0]!;
      const quoted = "'" + first.sessionId.replace(/'/g, "'\\''") + "'";
      io.stderr(waiting.length + (waiting.length === 1 ? " session needs" : " sessions need") + " you, starting with " + first.name + ". Run `mctl open " + quoted + "` to answer in Mission Control.\n");
    }
    if (dropped.length > 0) io.stderr(`mctl ls: ${io.columns} columns is too narrow for -o wide; left out ${dropped.join(", ")}. Widen the terminal or use --json.\n`);
    return 0;
  },
};
