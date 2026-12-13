import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { resolveOwnedRuntime } from "@shared/owned-runtime.mjs";
import type { OwnedRuntimeContext } from "@shared/owned-runtime.ts";
import { currentOwnedRuntime } from "../../owned-runtime.ts";
import { REPOSITORY_CONFINED_PATH } from "./executor.ts";

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_BUFFER = 16 * 1024;
const DETAIL_CHARS = 300;

/** The runtime the reviewer's worker and repository MCP run on, and the variables it needs. */
export interface RepositoryNodeRuntime {
  command: string;
  env: Readonly<Record<string, string>>;
}

export interface NodeProbeResult {
  stderr: string;
  /** Null when the probe was killed or could not be started. */
  code: number | null;
  error?: string;
}

export type NodeProbe = (
  runtime: RepositoryNodeRuntime, args: readonly string[], options: { env: NodeJS.ProcessEnv; cwd: string },
) => Promise<NodeProbeResult>;

const execProbe: NodeProbe = (runtime, args, { env, cwd }) => new Promise(resolve => {
  execFile(runtime.command, [...args], { env, cwd, timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BUFFER, encoding: "utf8" },
    (error, _stdout, stderr) => {
      if (!error) return resolve({ stderr, code: 0 });
      const code = typeof error.code === "number" ? error.code : null;
      resolve({ stderr, code, error: code === null ? (error.signal ? `killed by ${error.signal}` : String(error.code ?? error.message)) : undefined });
    });
});

/**
 * The line of a launcher's or runtime's stderr that names its failure: the first line that
 * mentions an error, else the first non-empty line, bounded. One rule for every reviewer
 * process, so the runtime probe and the provider worker summarize the same output the same way.
 */
export function stderrErrorLine(stderr: string): string {
  const lines = stderr.split("\n").map(l => l.trim()).filter(Boolean);
  const line = lines.find(l => /\berror\b/i.test(l)) ?? lines[0] ?? "";
  return line.length > DETAIL_CHARS ? `${line.slice(0, DETAIL_CHARS)}…` : line;
}

/**
 * The repository reviewer runs on Mission Control's own runtime, never on a Node.js the
 * operator installed: inside the application that is the bundled Electron helper, which runs
 * as Node.js only with `ELECTRON_RUN_AS_NODE=1`; in development it is the daemon's own Node.
 * The bundles are built for that runtime, so no local install, version manager or PATH order
 * can change which Node.js reviews a change.
 *
 * Without its variable the Electron helper starts as an application and waits rather than
 * exiting, so the runtime is started once exactly as the confined launch starts it - only the
 * confined PATH and the runtime's own variables - before any checkout is leased. A runtime
 * that cannot start there fails with its own message instead of a worker that never replies.
 */
export async function repositoryNodeRuntime(
  context: OwnedRuntimeContext = currentOwnedRuntime(), probe: NodeProbe = execProbe,
): Promise<RepositoryNodeRuntime> {
  const runtime = resolveOwnedRuntime(context);
  const result = await probe(runtime, ["-e", ""], { env: { PATH: REPOSITORY_CONFINED_PATH, ...runtime.env }, cwd: homedir() });
  if (result.code !== 0) {
    const cause = result.code === null ? (result.error ?? "it did not exit") : `it exited with code ${result.code}`;
    const detail = stderrErrorLine(result.stderr);
    throw new Error(`Repository reviewer could not start Mission Control's Node.js runtime ${runtime.command} confined: ${detail ? `${cause}: ${detail}` : cause}`);
  }
  return runtime;
}
