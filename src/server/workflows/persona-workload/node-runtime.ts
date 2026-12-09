import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { ResolvedExecutable } from "../../executables/locator.ts";

/** The environment every repository reviewer process starts with: nothing the operator set. */
export const REPOSITORY_SCRUBBED_PATH = "/usr/bin:/bin";

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_BUFFER = 16 * 1024;

export interface NodeProbeResult {
  stdout: string;
  stderr: string;
  /** Null when the probe was killed or could not be started. */
  code: number | null;
  error?: string;
}

export type NodeProbe = (
  command: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; cwd: string },
) => Promise<NodeProbeResult>;

const execProbe: NodeProbe = (command, args, { env, cwd }) => new Promise(resolve => {
  execFile(command, [...args], { env, cwd, timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BUFFER, encoding: "utf8" },
    (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, stderr, code: 0 });
      const code = typeof error.code === "number" ? error.code : null;
      resolve({ stdout, stderr, code, error: code === null ? (error.signal ? `killed by ${error.signal}` : String(error.code ?? error.message)) : undefined });
    });
});

/** The first line of a probe's stderr, bounded. It comes from a launcher, not from a provider. */
function firstLine(text: string) {
  const line = text.split("\n").map(l => l.trim()).find(Boolean) ?? "";
  return line.length > 240 ? `${line.slice(0, 240)}…` : line;
}

function describe(result: NodeProbeResult) {
  const cause = result.code === null ? (result.error ?? "it did not exit") : `it exited with code ${result.code}`;
  const detail = firstLine(result.stderr);
  return detail ? `${cause}: ${detail}` : cause;
}

/**
 * The Node.js executable the repository reviewer's worker and MCP server run on.
 *
 * The located `node` is often a version-manager shim (mise, asdf, Volta, nodenv). A shim
 * chooses its version from the operator's HOME, configuration and PATH, and the reviewer
 * deliberately starts with none of them: its HOME is the private workspace and its PATH is
 * `/usr/bin:/bin`. So the shim is asked, with the operator's environment, which binary it
 * runs, and that binary - resolved through symlinks - is what the reviewer launches. It is
 * then started once with an empty environment, exactly as the MCP child is, so a runtime that
 * cannot start confined fails here with its own message rather than as an unexplained worker
 * exit after the checkout has been leased.
 */
export async function repositoryNodeRuntime(located: ResolvedExecutable, probe: NodeProbe = execProbe): Promise<string> {
  const cwd = homedir();
  const reported = await probe(located.path, ["-p", "process.execPath"], { env: located.env, cwd });
  const candidate = reported.code === 0 ? reported.stdout.trim() : "";
  if (!candidate || !isAbsolute(candidate) || candidate.includes("\n"))
    throw new Error(`Repository reviewer could not resolve the Node.js runtime behind ${located.path}: ${reported.code === 0 ? "it did not report an absolute executable path" : describe(reported)}`);
  const runtime = await realpath(candidate);
  const confined = await probe(runtime, ["-e", ""], { env: { PATH: REPOSITORY_SCRUBBED_PATH }, cwd });
  if (confined.code !== 0)
    throw new Error(`Repository reviewer requires a Node.js runtime that starts without the operator's environment; ${runtime} did not start because ${describe(confined)}`);
  return runtime;
}
