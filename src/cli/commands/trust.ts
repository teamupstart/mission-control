import type { FlagSpec } from "../args.ts";
import { realExec } from "../claude-cli.ts";
import { DaemonAnswerError } from "../daemon-call.ts";
import { grantWorkflowTrust, readWorkflowTrust, repoRootOf, revokeWorkflowTrust, type TrustDeps } from "../trust.ts";
import { repoAllowlisted } from "../../shared/allowlist.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// Owner: P14. Workflow trust from the command line. `grant` is the explicit act that also turns Live delivery on (`--repo-only` trusts the repository and leaves Live delivery as it is); `mctl setup` trusts the repository only.

/** The one list of flags `trust` accepts: parsing and tab completion both read it. */
const FLAGS: readonly FlagSpec[] = [{ name: "json", takesValue: false }, { name: "repo-only", takesValue: false }];
const JSON_FLAG = "--" + FLAGS[0]!.name;
const REPO_ONLY_FLAG = "--" + FLAGS[1]!.name;

const ACTIONS = ["status", "grant", "revoke"] as const;
type Action = (typeof ACTIONS)[number];

const isAction = (value: string): value is Action => (ACTIONS as readonly string[]).includes(value);

function depsOf(io: CliIo): TrustDeps {
  return { env: io.env, fetch: io.fetch ?? ((url, init) => fetch(url, init)), exec: realExec };
}

/** A revoke lasts only until the next Claude Code session in the repository while auto-trust is on. */
const AUTO_TRUST_RETURNS =
  "auto-trust is on, so the next Claude Code session here trusts it again; turn it off in Settings > Workflows\n";

function usageError(io: CliIo, message: string): number {
  io.stderr(`mctl trust: ${message}\nusage: ${command.usage}\n`);
  return 2;
}

export const command: CommandSpec = {
  name: "trust",
  summary: "Show, grant or revoke workflow trust for a repository",
  usage: "mctl trust [status [--json] | grant [--repo-only] | revoke] [path]",
  completion: { flags: FLAGS, positionals: [[{ values: ACTIONS }, "file"], "file"] },
  owner: "P14",
  implemented: true,
  run: async (args, io) => {
    const [first, ...rest] = args;
    const named = first !== undefined && isAction(first);
    const action: Action = named ? first : "status";
    const operands = named ? rest : args;
    const json = operands.includes(JSON_FLAG);
    const repoOnly = operands.includes(REPO_ONLY_FLAG);
    const paths = operands.filter((a) => a !== JSON_FLAG && a !== REPO_ONLY_FLAG);
    const unknown = paths.find((a) => a.startsWith("-"));
    if (unknown !== undefined) return usageError(io, `unexpected argument ${unknown}`);
    if (paths.length > 1) return usageError(io, "give at most one path");
    if (json && action !== "status") return usageError(io, "--json applies to status only");
    if (repoOnly && action !== "grant") return usageError(io, `${REPO_ONLY_FLAG} applies to grant only`);

    const deps = depsOf(io);
    const repoRoot = await repoRootOf(deps.exec, paths[0] ?? ".", io.cwd);
    if (action !== "status" && !repoRoot) {
      io.stderr(`mctl trust: ${paths[0] ?? io.cwd} is not in a git repository\n`);
      return 1;
    }

    try {
      if (action === "grant" && repoRoot) {
        const { changes } = await grantWorkflowTrust(deps, repoRoot, { enableLive: !repoOnly });
        io.stdout(changes.length > 0 ? `${changes.join(" and ")}\n` : `${repoRoot} is already trusted for workflows\n`);
        return 0;
      }
      if (action === "revoke" && repoRoot) {
        const { removed, stillCovered, trust } = await revokeWorkflowTrust(deps, repoRoot);
        if (!removed) io.stdout(stillCovered ? `${repoRoot} has no entry of its own; a broader grant still covers it\n` : `${repoRoot} was not trusted\n`);
        else io.stdout(stillCovered ? `removed ${repoRoot}; a broader grant still covers it\n` : `${repoRoot} is no longer trusted for workflows\n`);
        if (!stillCovered && trust.autoTrustRepos === true) io.stdout(AUTO_TRUST_RETURNS);
        return 0;
      }
      const trust = await readWorkflowTrust(deps);
      const here = repoRoot ? repoAllowlisted(repoRoot, repoRoot, trust.repoAllowlist) : null;
      if (json) {
        io.stdout(`${JSON.stringify({ liveEnabled: trust.liveEnabled, autoTrustRepos: trust.autoTrustRepos === true, repoAllowlist: trust.repoAllowlist, repoRoot, trusted: here })}\n`);
        return 0;
      }
      io.stdout(`Live delivery: ${trust.liveEnabled ? "on" : "off"}\n`);
      io.stdout(`Auto-trust: ${trust.autoTrustRepos === true ? "on, repositories Claude Code starts in are trusted" : "off"}\n`);
      if (repoRoot) io.stdout(`${repoRoot}: ${here ? "trusted" : "not trusted"} for workflows\n`);
      // A named path that is no repository (often a misspelled action) is said, never silently dropped.
      else if (paths[0] !== undefined) io.stdout(`${paths[0]}: not in a git repository\n`);
      io.stdout(trust.repoAllowlist.length > 0 ? `Trusted for workflows:\n${trust.repoAllowlist.map((entry) => `  ${entry}`).join("\n")}\n` : "No repository is trusted for workflows\n");
      return 0;
    } catch (error) {
      // Only a call that never got an answer points at a stopped daemon; a refusal or a bad answer means it is running.
      const message = error instanceof Error ? error.message : String(error);
      io.stderr(`mctl trust: ${message}${error instanceof DaemonAnswerError ? "" : " (is the Mission Control daemon running?)"}\n`);
      return 1;
    }
  },
};
