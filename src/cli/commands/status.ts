import { readFile } from "node:fs/promises";
import { daemonBaseUrl, readDaemonToken } from "../../mod/daemon-link.ts";
import { HomeDispatchGlobalSchema, type HomeDispatchGlobal } from "../../shared/home-dispatch.ts";
import { statusLine, statusLines } from "../../shared/home-dispatch-status.ts";
import type { CommandSpec } from "./types.ts";

// Owner: P10. One global read of the daemon's inbox: what is in flight across Mission Control.

/** Short on purpose: a statusline script runs this on every redraw and must never hang. */
export const STATUS_TIMEOUT_MS = 1500;

const FLAGS = new Set(["--json", "--line"]);

/** The global block from the daemon, or null when it is down, refuses, or answers something else. */
async function readGlobal(io: Parameters<CommandSpec["run"]>[1]): Promise<HomeDispatchGlobal | null> {
  try {
    const token = await readDaemonToken(io.env, (path) => readFile(path, "utf8"));
    const call = io.fetch ?? ((url, init) => fetch(url, init));
    const response = await call(`${daemonBaseUrl(io.env)}/dispatch/inbox?repo=${encodeURIComponent("*")}`, {
      headers: { "x-harness-token": token, "x-harness-surface": "cli" },
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      redirect: "error",
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { global?: unknown };
    const parsed = HomeDispatchGlobalSchema.safeParse(body.global);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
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
    const global = await readGlobal(io);
    const quiet = args.length > 0;
    if (!global) {
      // `--line` and `--json` feed other programs: say nothing, fail fast.
      if (!quiet) io.stderr("mctl status: the Mission Control daemon did not answer (is the app running, and headless mode on?)\n");
      return 1;
    }
    if (args.includes("--json")) io.stdout(`${JSON.stringify(global)}\n`);
    else if (args.includes("--line")) io.stdout(`${statusLine(global)}\n`);
    else io.stdout(`${statusLines(global).join("\n")}\n`);
    return 0;
  },
};
