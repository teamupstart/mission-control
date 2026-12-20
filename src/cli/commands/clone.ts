import { parseArgs, type FlagSpec } from "../args.ts";
import { realExec } from "../claude-cli.ts";
import { cloneRepository, type CloneRuntime } from "../repo-clone.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// Owner: P14. Clones a GitHub repository through the daemon's clone service (the `repository-clone` flag).

/** The one list of flags `clone` accepts: parsing and tab completion both read it. */
const FLAGS: readonly FlagSpec[] = [
  { name: "into", takesValue: true },
  { name: "trust", takesValue: false },
  { name: "json", takesValue: false },
];

const realSleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** What a clone run needs from this process. A prompt needs both a terminal on stdin and a way to ask. */
export function cloneRuntimeOf(io: CliIo): CloneRuntime {
  return {
    env: io.env,
    fetch: io.fetch ?? ((url, init) => fetch(url, init)),
    exec: realExec,
    stdout: io.stdout,
    stderr: io.stderr,
    ...(io.stdinIsTty && io.ask ? { ask: io.ask } : {}),
    progressInPlace: io.stderrIsTty === true,
    ...(io.onInterrupt ? { onInterrupt: io.onInterrupt } : {}),
    sleep: io.sleep ?? realSleep,
  };
}

export const command: CommandSpec = {
  name: "clone",
  summary: "Clone a GitHub repository through Mission Control",
  usage: "mctl clone <owner/name | url> [--into <folder>] [--trust] [--json]",
  details: [
    "Clones the repository with your gh into the clone folder, adds it to the index and shows progress.",
    "Ctrl-C asks the daemon to cancel. Once the daemon has stopped the job and it has settled, the partial clone is removed and the exit code is 130; a second Ctrl-C while following the clone stops waiting and exits 1 (the daemon finishes the cleanup if it confirmed the cancel). Two presses before the daemon has answered the start request cancel the request by its id instead: exit 130 once cancelled, 0 if the clone had already finished (1 if an explicit --trust is then refused), 1 if it had failed or could not be cancelled. A clone already finishing, or whose cancel was refused or unconfirmed, is not stopped: the command keeps following it, and it may leave a checkout, which the command says. See Ctrl-C in docs/headless-mode.md.",
    "The folder is --into, else the one saved in Settings > Setup > Repositories, else a suggestion. The CLI never saves it.",
    "A clone grants no trust. --trust (or answering y at the prompt on a terminal) trusts the checkout for Workflows, as `mctl trust grant --repo-only` does.",
    "Cloning is on by default; if it was switched off, turn \"Clone repositories from GitHub\" back on under Settings > Feature flags > Advanced.",
    "--json prints the finished clone job as JSON and asks nothing.",
  ].join("\n"),
  completion: { flags: FLAGS, positionals: [], values: { into: "file" } },
  owner: "P14",
  implemented: true,
  run: async (args, io) => {
    const parsed = parseArgs(args, FLAGS);
    if (!parsed.ok) {
      io.stderr(`mctl clone: ${parsed.message}\nusage: ${command.usage}\n`);
      return 2;
    }
    const { flags, values, positionals } = parsed.args;
    if (positionals.length !== 1) {
      io.stderr(`mctl clone: ${positionals.length === 0 ? "name a repository as owner/name or a GitHub URL" : "give one repository"}\nusage: ${command.usage}\n`);
      return 2;
    }
    const into = values.get("into")?.[0];
    const outcome = await cloneRepository(cloneRuntimeOf(io), {
      reference: positionals[0]!,
      ...(into === undefined ? {} : { into }),
      trust: flags.has("trust"),
      json: flags.has("json"),
      cwd: io.cwd,
    });
    return outcome.exitCode;
  },
};
