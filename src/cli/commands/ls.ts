import { isAbsolute, resolve } from "node:path";
import { AGENT_IDENTITY } from "../../shared/agent.ts";
import {
  NOT_IN_REPOSITORY_CODE,
  SESSION_ROW_STATES,
  SessionListSchema,
  repoFilterIsPath,
  type SessionRow,
} from "../../shared/home-dispatch-sessions.ts";
import { AGENT_TYPES, type AgentType } from "../../shared/types.ts";
import { parseArgs, type FlagSpec } from "../args.ts";
import { readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { matchChoice, type Choice } from "../present/choices.ts";
import { emitJson, usageError } from "../present/output.ts";
import { bold, colorFor, needsYouAccent, stateStyle } from "../present/style.ts";
import { layoutTable, type TableColumn, type TableRow } from "../present/table.ts";
import { clockTime, relativeTime } from "../present/time.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// `mctl ls`: every live session Mission Control knows, one row each. The daemon shapes, filters and
// orders the rows (`GET /dispatch/sessions`); this file parses flags and draws them with the shared
// presentation layer in `../present/`.

/** Long enough for a loaded machine, short enough that a stopped daemon is reported, not waited on. */
export const LS_TIMEOUT_MS = 5000;

const USAGE = "mctl ls [-o wide] [--json] [--all] [--here] [--repo <name|path>] [--state <state>] [--provider <provider>] [--no-color]";

const SPECS: readonly FlagSpec[] = [
  { name: "output", short: "o", takesValue: true },
  { name: "json", takesValue: false },
  { name: "all", takesValue: false },
  { name: "here", takesValue: false },
  { name: "no-color", takesValue: false },
  { name: "repo", takesValue: true, repeatable: true },
  { name: "state", takesValue: true, repeatable: true },
  { name: "provider", takesValue: true, repeatable: true },
];

const STATE_CHOICES: readonly Choice[] = SESSION_ROW_STATES.map((slug) => ({ slug, label: slug.replace(/_/g, " ") }));
const PROVIDER_CHOICES: readonly Choice<AgentType>[] = AGENT_TYPES.map((slug) => ({ slug, label: AGENT_IDENTITY[slug].label }));

const NONE = "-";

const stateLabel = (row: SessionRow): string => row.state.replace(/_/g, " ");

function repoAtBranch(row: SessionRow): string {
  if (!row.repoName) return NONE;
  return row.branch ? `${row.repoName}@${row.branch}` : row.repoName;
}

const COLUMNS: readonly TableColumn[] = [
  { header: "NAME", flexible: true, minWidth: 8 },
  { header: "STATE" },
  { header: "PROVIDER" },
  { header: "MODEL", flexible: true, minWidth: 6 },
  { header: "TASK", flexible: true, minWidth: 8 },
  { header: "REPO@BRANCH", flexible: true, minWidth: 10 },
  { header: "ACTIVE" },
];
const WIDE_COLUMNS: readonly TableColumn[] = [
  { header: "RUNTIME", droppable: true },
  { header: "EFFORT", droppable: true },
  { header: "COST", droppable: true },
  { header: "CONTEXT", droppable: true },
  { header: "STARTED", droppable: true },
];
/** The marker column: `needs you` on a row with an open attention-inbox item, blank otherwise. */
const MARKER_COLUMN: TableColumn = { header: "ASK", keep: true };
const PATH_COLUMN: TableColumn = { header: "REPO PATH", flexible: true, minWidth: 12, droppable: true };

function tableRow(row: SessionRow, now: number, wide: boolean, color: boolean): TableRow {
  const style = (apply: (text: string) => string) => (color ? { style: apply } : {});
  const base: TableRow = [
    { text: row.name, ...(color && row.needsYou ? style(bold) : {}) },
    { text: stateLabel(row), ...style(stateStyle(row.state)) },
    row.provider,
    row.model ?? NONE,
    row.task ?? NONE,
    repoAtBranch(row),
    row.lastActivityAt !== undefined ? relativeTime(row.lastActivityAt, now) : NONE,
  ];
  const marker = { text: row.needsYou ? "needs you" : "", ...(row.needsYou ? style(needsYouAccent) : {}) };
  if (!wide) return [...base, marker];
  return [
    ...base,
    row.runtime,
    row.effort ?? NONE,
    row.costUsd !== undefined ? `$${row.costUsd.toFixed(2)}` : NONE,
    row.contextPct !== undefined ? `${row.contextPct}%` : NONE,
    row.startedAt !== undefined ? clockTime(row.startedAt) : NONE,
    marker,
    row.repoRoot ?? NONE,
  ];
}

/**
 * A `--repo` value as the daemon should read it. A name goes as written. A path is made absolute
 * against the caller's working directory (and `~` against its home), because the daemon runs
 * somewhere else and would resolve `./packages/app` against its own directory.
 */
function repoFilterValue(value: string, io: Pick<CliIo, "cwd" | "env">): string {
  if (!repoFilterIsPath(value)) return value;
  const home = io.env.HOME ?? io.env.USERPROFILE;
  const expanded = home && (value === "~" || value.startsWith("~/")) ? home + value.slice(1) : value;
  return isAbsolute(expanded) ? expanded : resolve(io.cwd, expanded);
}

/** Where to start a session: the command the series is building, and the dashboard that works today. */
const START_HINT = "Start one with `mctl run`, or from Dispatch in Mission Control.";

/** The one line for an empty list: what to do next, named for the filters that emptied it. */
function emptyLine(filters: readonly string[], all: boolean): string {
  if (filters.length > 0) return `No sessions match ${filters.join(" ")}. Drop a filter to see more${all ? "" : ", or add --all to include ended sessions"}.`;
  return all ? `No sessions. ${START_HINT}` : `No live sessions. ${START_HINT}`;
}

export const command: CommandSpec = {
  name: "ls",
  summary: "List the live sessions Mission Control knows",
  usage: USAGE,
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
    const all = flags.has("all");

    const query = new URLSearchParams();
    if (all) query.set("all", "1");
    if (flags.has("here")) query.set("here", io.cwd);
    for (const repo of repos) query.append("repo", repoFilterValue(repo, io));
    for (const state of states) query.append("state", state);
    for (const provider of providers) query.append("provider", provider);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";

    const reading = await readDaemon(io, `/dispatch/sessions${suffix}`, LS_TIMEOUT_MS);
    if (!reading.ok) {
      const code = typeof reading.body === "object" && reading.body !== null ? (reading.body as { code?: unknown }).code : undefined;
      if (reading.status === 400 && code === NOT_IN_REPOSITORY_CODE) {
        return usageError(io, "ls", `--here needs a repository, and ${io.cwd} is not inside one. Run it from a repository, or use --repo <name|path>`, USAGE);
      }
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
      const filters = [
        ...(flags.has("here") ? ["--here"] : []),
        ...repos.map((r) => `--repo ${r}`),
        ...states.map((s) => `--state ${s}`),
        ...providers.map((p) => `--provider ${p}`),
      ];
      io.stdout(`${emptyLine(filters, all)}\n`);
      return 0;
    }
    const now = (io.now ?? Date.now)();
    const color = colorFor(io, flags.has("no-color"));
    const columns = wide ? [...COLUMNS, ...WIDE_COLUMNS, MARKER_COLUMN, PATH_COLUMN] : [...COLUMNS, MARKER_COLUMN];
    const { lines, dropped } = layoutTable(columns, rows.map((row) => tableRow(row, now, wide, color)), {
      maxWidth: io.columns,
      headerStyle: color ? bold : undefined,
    });
    io.stdout(`${lines.join("\n")}\n`);
    if (dropped.length > 0) io.stderr(`mctl ls: ${io.columns} columns is too narrow for -o wide; left out ${dropped.join(", ")}. Widen the terminal or use --json.\n`);
    return 0;
  },
};
