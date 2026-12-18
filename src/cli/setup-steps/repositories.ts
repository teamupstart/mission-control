import { daemonCall } from "../daemon-call.ts";
import { cloneRepository, cloneUnavailableReason, type CloneRuntime } from "../repo-clone.ts";
import { resolveDeps } from "./context.ts";
import type { SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "repositories" as const;
export const owner = "P14" as const;
export const implemented = true;

const CLONE_LATER = "clone one with `mctl clone owner/name`";

/**
 * Reports whether Mission Control has any repository indexed, and, in a terminal with none, offers
 * to clone the first one through the same flow as `mctl clone` (a clone with no trust, then the
 * same Workflows trust prompt). Anything else only reports: the dashboard's setup run has no one
 * to ask, and a machine that already has repositories is left alone.
 *
 * Behind the `repository-clone` preview: with it off the step is hidden and does nothing. A step
 * that cannot read the index is skipped, never failed: the daemon step already reports a daemon that
 * is down, and a missing repository is not a setup failure.
 */
export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  const deps = resolveDeps(options.deps);
  // The daemon's own state directory decides which token and port apply, as the other steps do.
  const env = { ...deps.env, MISSION_HOME: deps.stateDir };
  const prompt = options.prompt;
  const runtime: CloneRuntime = {
    env,
    fetch: deps.fetch,
    exec: deps.exec,
    stdout: prompt?.writeOut ?? (() => undefined),
    stderr: prompt?.write ?? (() => undefined),
    ...(prompt ? { ask: prompt.ask, ...(prompt.onInterrupt ? { onInterrupt: prompt.onInterrupt } : {}) } : {}),
    progressInPlace: prompt?.progressInPlace ?? false,
    sleep: prompt?.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
  };

  // The whole step is part of the clone preview: with cloning off (or a daemon that has no clone
  // routes, or none to ask) it is not there, so `mctl setup` reads and prints exactly what it did before.
  const unavailable = await cloneUnavailableReason(runtime);
  if (unavailable) return { id, status: "skipped", hidden: true, message: unavailable };

  let repos: unknown;
  try {
    const response = await daemonCall({ env, fetch: deps.fetch, path: "/api/repos", timeoutMs: 15_000 });
    if (!response.ok) return { id, status: "skipped", message: `could not read the repository index (HTTP ${response.status}); ${CLONE_LATER}` };
    repos = await response.json();
  } catch (error) {
    return { id, status: "skipped", message: `could not read the repository index: ${error instanceof Error ? error.message : String(error)}` };
  }
  const count = Array.isArray(repos) ? repos.length : 0;
  if (count > 0) return { id, status: "ok", message: `${count} ${count === 1 ? "repository is" : "repositories are"} indexed` };
  if (!prompt) return { id, status: "ok", message: `no repository is indexed; ${CLONE_LATER}` };

  const answer = await prompt.ask("No repository is indexed. Clone one now? Enter owner/name, or press Enter to skip: ");
  const reference = answer?.trim() ?? "";
  if (reference === "") return { id, status: "ok", message: `no repository is indexed; ${CLONE_LATER}` };
  const outcome = await cloneRepository(runtime, { reference, trust: false, json: false, cwd: options.cwd ?? process.cwd() });
  if (outcome.status === "failed") return { id, status: "failed", message: `could not clone ${reference}: ${outcome.message.split("\n")[0]}` };
  if (outcome.status === "cancelled") return { id, status: "skipped", message: `the clone of ${reference} was cancelled; ${CLONE_LATER}` };
  return { id, status: "ok", message: outcome.message };
}
