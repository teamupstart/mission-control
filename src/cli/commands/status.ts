import type { FlagSpec } from "../args.ts";
import { readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { HomeDispatchForemanSchema, HomeDispatchGlobalSchema, type HomeDispatchForeman, type HomeDispatchGlobal } from "../../shared/home-dispatch.ts";
import { statusLine, statusLines } from "../../shared/home-dispatch-status.ts";
import { nearest } from "../present/suggest.ts";
import type { CommandSpec } from "./types.ts";

// Owner: P10. One global read of the daemon's inbox: what is in flight across Mission Control.

/** Short on purpose: a statusline script runs this on every redraw and must never hang. */
export const STATUS_TIMEOUT_MS = 1500;

/** The one list of flags `status` accepts: parsing and tab completion both read it. */
const FLAG_SPECS: readonly FlagSpec[] = [{ name: "json", takesValue: false }, { name: "line", takesValue: false }];
const FLAGS = new Set(FLAG_SPECS.map((f) => "--" + f.name));

/** The global block from the daemon, or why there is none, in words a person can act on. */
type GlobalReading = { global: HomeDispatchGlobal; foreman?: HomeDispatchForeman } | { problem: string };

async function readGlobal(io: Parameters<CommandSpec["run"]>[1]): Promise<GlobalReading> {
  const reading = await readDaemon(io, `/dispatch/inbox?repo=${encodeURIComponent("*")}`, STATUS_TIMEOUT_MS);
  if (!reading.ok) return { problem: reading.problem };
  const body = reading.body as { global?: unknown; foreman?: unknown } | null;
  const parsed = HomeDispatchGlobalSchema.safeParse(body?.global);
  const foreman = HomeDispatchForemanSchema.safeParse(body?.foreman);
  return parsed.success ? { global: parsed.data, ...(foreman.success ? { foreman: foreman.data } : {}) } : { problem: UNREADABLE_ANSWER_PROBLEM };
}

/** The standalone Foreman route predates the inbox's Foreman block. */
async function readForeman(io: Parameters<CommandSpec["run"]>[1]): Promise<HomeDispatchForeman | null> {
  const read = await readDaemon(io, "/api/foreman/status", STATUS_TIMEOUT_MS);
  if (!read.ok) return null;
  const parsed = HomeDispatchForemanSchema.safeParse(read.body);
  return parsed.success ? parsed.data : null;
}

export const command: CommandSpec = {
  name: "status",
  summary: "Counts by state and slots, across Mission Control",
  usage: "mctl status [--json | --line]",
  completion: { flags: FLAG_SPECS },
  owner: "P10",
  implemented: true,
  run: async (args, io) => {
    const unknown = args.find((a) => !FLAGS.has(a));
    if (unknown !== undefined || (args.includes("--json") && args.includes("--line"))) {
      const close = unknown?.startsWith("--") ? nearest(unknown.slice(2), [...FLAGS], (f) => [f.slice(2)]) : null;
      const what = unknown !== undefined ? `unexpected argument ${unknown}${close ? `. Did you mean ${close}?` : ""}` : "--json and --line cannot be combined";
      io.stderr(`mctl status: ${what}\nusage: ${command.usage}\n`);
      return 2;
    }
    const reading = await readGlobal(io);
    const quiet = args.length > 0;
    if ("problem" in reading) {
      // `--line` and `--json` feed other programs: say nothing, fail fast.
      if (!quiet) io.stderr(`mctl status: ${reading.problem}\n`);
      return 1;
    }
    const global = reading.global;
    // Foreman rides beside the counts for a program that draws its health (the Herdr app's status bar).
    if (args.includes("--json")) {
      // A daemon that predates the inbox's foreman block still answers `/api/foreman/status`.
      const foreman = reading.foreman ?? (await readForeman(io));
      io.stdout(`${JSON.stringify(foreman ? { ...global, foreman } : global)}\n`);
    }
    else if (args.includes("--line")) io.stdout(`${statusLine(global)}\n`);
    else io.stdout(`${statusLines(global).join("\n")}\n`);
    return 0;
  },
};
