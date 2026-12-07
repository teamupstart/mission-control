import { readFile } from "node:fs/promises";
import { daemonBaseUrl, readDaemonToken } from "../../mod/daemon-link.ts";
import { HomeDispatchGlobalSchema, type HomeDispatchGlobal } from "../../shared/home-dispatch.ts";
import { statusLine, statusLines } from "../../shared/home-dispatch-status.ts";
import type { CommandSpec } from "./types.ts";

// Owner: P10. One global read of the daemon's inbox: what is in flight across Mission Control.

/** Short on purpose: a statusline script runs this on every redraw and must never hang. */
export const STATUS_TIMEOUT_MS = 1500;

const FLAGS = new Set(["--json", "--line"]);

/** The global block from the daemon, or why there is none, in words a person can act on. */
type GlobalReading = { global: HomeDispatchGlobal } | { problem: string };

async function readGlobal(io: Parameters<CommandSpec["run"]>[1]): Promise<GlobalReading> {
  const base = daemonBaseUrl(io.env);
  let response: Response;
  try {
    const token = await readDaemonToken(io.env, (path) => readFile(path, "utf8"));
    const call = io.fetch ?? ((url, init) => fetch(url, init));
    response = await call(`${base}/dispatch/inbox?repo=${encodeURIComponent("*")}`, {
      headers: { "x-harness-token": token, "x-harness-surface": "cli" },
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      redirect: "error",
    });
  } catch {
    return { problem: `the Mission Control daemon did not answer at ${base} (is the app running?)` };
  }
  if (response.status === 401) return { problem: "the daemon refused the token (run `mctl doctor`)" };
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { feature?: unknown } | null;
    if (response.status === 404 && body?.feature === "headless-mode") return { problem: "headless mode is off (run `mctl setup`, or turn on the headless-mode preview in Mission Control)" };
    return { problem: `the daemon answered HTTP ${response.status} (run \`mctl doctor\`)` };
  }
  const body = (await response.json().catch(() => null)) as { global?: unknown } | null;
  const parsed = HomeDispatchGlobalSchema.safeParse(body?.global);
  return parsed.success ? { global: parsed.data } : { problem: "the daemon's answer is not one this mctl reads (run `mctl doctor`)" };
}

export const command: CommandSpec = {
  name: "status",
  summary: "Counts by state and slots, across Mission Control",
  usage: "mctl status [--json | --line]",
  owner: "P10",
  implemented: true,
  run: async (args, io) => {
    const unknown = args.find((a) => !FLAGS.has(a));
    if (unknown !== undefined || (args.includes("--json") && args.includes("--line"))) {
      io.stderr(`mctl status: ${unknown !== undefined ? `unexpected argument ${unknown}` : "--json and --line cannot be combined"}\nusage: ${command.usage}\n`);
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
    if (args.includes("--json")) io.stdout(`${JSON.stringify(global)}\n`);
    else if (args.includes("--line")) io.stdout(`${statusLine(global)}\n`);
    else io.stdout(`${statusLines(global).join("\n")}\n`);
    return 0;
  },
};
