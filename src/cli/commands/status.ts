import type { FlagSpec } from "../args.ts";
import { readDaemon, UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { HomeDispatchGlobalSchema, HomeDispatchInboxSchema, HomeDispatchSessionFiguresSchema, type HomeDispatchGlobal } from "../../shared/home-dispatch.ts";
import { statusLine, statusLines } from "../../shared/home-dispatch-status.ts";
import { sessionFigures, type SessionFigures } from "../../shared/session-figures.ts";
import { nearest } from "../present/suggest.ts";
import type { CommandSpec } from "./types.ts";

// Owner: P10. One global read of the daemon's inbox: what is in flight across Mission Control.

/** Short on purpose: a statusline script runs this on every redraw and must never hang. */
export const STATUS_TIMEOUT_MS = 1500;

/** The one list of flags `status` accepts: parsing and tab completion both read it. */
const FLAG_SPECS: readonly FlagSpec[] = [{ name: "json", takesValue: false }, { name: "line", takesValue: false }];
const FLAGS = new Set(FLAG_SPECS.map((f) => "--" + f.name));

/**
 * What one read of the daemon's inbox gives `status`: the global block (`ready`, `queued`, `slots`) and,
 * from a daemon that sends them, the session figures the banner shows. `figures` is null from an older
 * daemon, or one whose block or counts do not parse, and the output is then what it has always been.
 */
type StatusReading = { global: HomeDispatchGlobal; figures: SessionFigures | null } | { problem: string };

async function readStatus(io: Parameters<CommandSpec["run"]>[1]): Promise<StatusReading> {
  const reading = await readDaemon(io, `/dispatch/inbox?repo=${encodeURIComponent("*")}`, STATUS_TIMEOUT_MS);
  if (!reading.ok) return { problem: reading.problem };
  const body = (reading.body ?? {}) as { global?: unknown; sessions?: unknown; counts?: unknown };
  const parsed = HomeDispatchGlobalSchema.safeParse(body.global);
  if (!parsed.success) return { problem: UNREADABLE_ANSWER_PROBLEM };
  const sessions = HomeDispatchSessionFiguresSchema.safeParse(body.sessions);
  const counts = HomeDispatchInboxSchema.shape.counts.safeParse(body.counts);
  return { global: parsed.data, figures: sessions.success && counts.success ? sessionFigures(sessions.data, counts.data) : null };
}

export const command: CommandSpec = {
  name: "status",
  summary: "Sessions, needs you and slots, across Mission Control",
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
    const reading = await readStatus(io);
    const quiet = args.length > 0;
    if ("problem" in reading) {
      // `--line` and `--json` feed other programs: say nothing, fail fast.
      if (!quiet) io.stderr(`mctl status: ${reading.problem}\n`);
      return 1;
    }
    const { global, figures } = reading;
    if (args.includes("--json")) io.stdout(`${JSON.stringify(global)}\n`);
    else if (args.includes("--line")) io.stdout(`${statusLine(global, figures)}\n`);
    else io.stdout(`${statusLines(global, figures).join("\n")}\n`);
    return 0;
  },
};
