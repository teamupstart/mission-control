import { lstatSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { PersonaWorkloadResultSchema, repositoryResultContract } from "@shared/repository-access.ts";
import { WORKFLOW_EXECUTION_LIMITS } from "@shared/workflow.ts";
import { ProviderFailure } from "../../llm/provider-failure.ts";
import { liveRun, LiveRunDraining } from "../../live-run.ts";
import { terminateCheckGroup, unwatchCheckGroup } from "../check-group.ts";
import { spawnCheckProcess, TailRing } from "../check-spawn.ts";
import type { CheckExecutionResult } from "../checks.ts";
import { workflowLog } from "../log.ts";
import type { WorkflowStore } from "../store.ts";
import type { WorkflowRepositoryArtifactService } from "../repository-artifact/service.ts";
import { ProviderTelemetryError, RepositoryCapabilityError, type RepositoryProviderLaunch } from "./providers.ts";
import { stderrErrorLine, type RepositoryNodeRuntime } from "./node-runtime.ts";
import { FIXED_OS_EXECUTABLES } from "../../executables/catalog.ts";

const WORKER_STDERR_BYTES = 8 * 1024;
const WORKER_REPLY_ISSUES = 5;
/** Launch variables that carry no credential. Every other value is redacted from diagnostics. */
const PUBLIC_LAUNCH_KEYS = new Set(["PATH", "HOME", "MISSION_AGY_GEMINI_DIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "ELECTRON_RUN_AS_NODE"]);

/**
 * The retained stderr tail with whole lines only. A tail that was cut can begin inside a
 * credential, whose surviving suffix no redaction can recognize, so its first line is dropped.
 */
export function wholeStderrLines(captured: { text: string; truncatedBytes: number }) {
  if (!captured.truncatedBytes) return captured.text;
  const newline = captured.text.indexOf("\n");
  return newline < 0 ? "" : captured.text.slice(newline + 1);
}

export function redactLaunchValues(text: string, env: Record<string, string | undefined>) {
  let out = text;
  for (const [key, value] of Object.entries(env))
    if (!PUBLIC_LAUNCH_KEYS.has(key) && value && value.length >= 4) out = out.split(value).join("[redacted]");
  return out;
}

/**
 * Why a clean exit's reply cannot be read. Names whether it was JSON and, when it was, the
 * failing field paths and issue codes of the result contract - never the values, which can
 * carry model output. A daemon and `provider.mjs` built from different contracts show up here.
 */
export function repositoryWorkerReplyIssue(text: string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return "the reply is not JSON"; }
  const reported = PersonaWorkloadResultSchema.safeParse(parsed);
  if (reported.success) return null;
  const issues = reported.error.issues;
  const listed = issues.slice(0, WORKER_REPLY_ISSUES).map(i => `${i.path.map(String).join(".") || "(root)"} (${i.code})`);
  const more = issues.length > WORKER_REPLY_ISSUES ? ` and ${issues.length - WORKER_REPLY_ISSUES} more` : "";
  return `the reply does not match the worker result contract at ${listed.join(", ")}${more}`;
}

/**
 * Why the worker produced no usable reply, or null when it exited cleanly with a whole reply.
 * Each cause is named separately so an operator can tell a runtime that never started from a
 * crash, a kill, an oversized reply and an unreadable one.
 */
export function repositoryWorkerFailure(result: CheckExecutionResult, reply: { text: string; truncatedBytes: number },
  stderr: string, limitBytes: number): string | null {
  const detail = stderrErrorLine(stderr);
  const withDetail = (message: string) => detail ? `${message}: ${detail}` : message;
  if (result.kind === "unavailable") return "Repository provider worker could not start: its Node.js runtime was not found";
  if (result.kind !== "exited") {
    const reason = "reason" in result && typeof result.reason === "string" ? result.reason.replace(/^the check (command|supervisor)/, "the worker") : result.kind;
    return withDetail(`Repository provider worker did not finish (${reason})`);
  }
  if (result.exitCode !== 0) return withDetail(`Repository provider worker exited with code ${result.exitCode} before returning a result`);
  if (reply.truncatedBytes) return `Repository provider worker reply exceeded the ${limitBytes}-byte limit`;
  if (!reply.text.trim()) return withDetail("Repository provider worker exited without returning a result");
  return null;
}

export class LocalRepositoryWorkloadOwnership {
  constructor(private readonly store: WorkflowStore, private readonly authorized: (id: string) => boolean) {}

  recordHome(workloadId: string, path: string) {
    const stat = lstatSync(path, { bigint: true });
    if (dirname(resolve(path)) !== resolve(tmpdir()) || !stat.isDirectory() || !/^mission-repository-workload-[a-zA-Z0-9]+$/.test(basename(path)))
      throw new Error("Unexpected repository workload home");
    const changed = this.store.transact(db => db.prepare(`UPDATE workflow_repository_local_owners
      SET home_path=?, home_dev=?, home_ino=? WHERE workload_id=? AND home_path IS NULL`)
      .run(realpathSync(path), String(stat.dev), String(stat.ino), workloadId));
    if (!changed.changes) throw new Error("Missing repository workload owner");
  }

  /**
   * The check supervisor removes `ELECTRON_RUN_AS_NODE` from what it starts, so operator
   * commands never run Electron as Node.js by accident. The worker is ours and needs it, so the
   * runtime's variables go on its own argv through `env`, where nothing between here and the
   * worker can drop them; the worker passes them on to the provider and its MCP child.
   */
  async runProvider(launch: RepositoryProviderLaunch, node: RepositoryNodeRuntime, bundle: string) {
    liveRun.assertCanStart();
    const variables = Object.entries(node.env).map(([key, value]) => `${key}=${value}`);
    const command = variables.length ? [FIXED_OS_EXECUTABLES.env, ...variables, node.command, bundle] : [node.command, bundle];
    const id = launch.request.workloadId;
    const replyLimit = WORKFLOW_EXECUTION_LIMITS.verdictJsonBytes + 64 * 1024;
    const reply = new TailRing(replyLimit);
    const errors = new TailRing(WORKER_STDERR_BYTES);
    let drainRefusal: LiveRunDraining | undefined;
    const outcome = await spawnCheckProcess({
      purpose: "repository-provider",
      attemptId: id, command, cwd: launch.cwd, env: launch.env, signal: launch.signal,
      interruptionReason: "Repository reviewer was cancelled",
      timeoutMs: Math.max(1, launch.request.deadline - Date.now()),
      input: JSON.stringify({ request: launch.request, binary: launch.binary, mcp: launch.mcp }),
      maxOutputBytes: 0, capture: { push: (kind, chunk) => (kind === "stdout" ? reply : errors).push(chunk) },
      onSupervisorReady: ({ pid, identity }) => {
        if (!liveRun.allowsStart()) {
          drainRefusal = new LiveRunDraining();
          throw drainRefusal;
        }
        this.store.transact(db => {
          if (!this.authorized(id) || Date.now() >= launch.request.deadline) throw new Error("Repository provider launch authorization expired");
          const changed = db.prepare(`UPDATE workflow_repository_local_owners SET group_pid=?, group_identity=?
            WHERE workload_id=? AND group_pid IS NULL AND lease_id IS NOT NULL
              AND lease_cleanup_claimed=0 AND lease_deleted=0`).run(pid, identity, id);
          if (!changed.changes) throw new Error("Repository workload lost ownership before provider launch");
        });
      },
    });
    if (outcome.emptiness !== "empty") throw new Error("Repository provider group cleanup is unconfirmed");
    if (drainRefusal) throw drainRefusal;
    const supervisor = outcome.supervisor;
    if (supervisor) this.clearEmptyGroup(id, supervisor.pid, supervisor.identity);
    const replied = reply.read();
    const stderr = redactLaunchValues(wholeStderrLines(errors.read()), launch.env);
    const fail = (message: string): never => {
      workflowLog("warn", { event: "repository_provider_worker_failed", call: id, message });
      throw new Error(message);
    };
    const failure = repositoryWorkerFailure(outcome.result, replied, stderr, replyLimit);
    if (failure) fail(failure);
    const unreadable = repositoryWorkerReplyIssue(replied.text);
    if (unreadable) fail(`Repository provider worker returned an unreadable result: ${unreadable}`);
    const result = PersonaWorkloadResultSchema.parse(JSON.parse(replied.text));
    const accounting = {
      usage: result.usage ?? {},
      providerRunId: result.providerRunId,
      ...(result.actualModel ? { actualModel: result.actualModel } : {}),
      ...(result.billing ? { billing: result.billing } : {}),
    };
    if (result.status === "completed") {
      const expected = repositoryResultContract(launch.request).kind;
      return { verdict: result.result.kind === expected ? result.result.verdict : null, ...accounting };
    }
    if (result.code === "invalid_verdict") return { verdict: null, ...accounting, ...(result.unverifiedObligations && { unverifiedObligations: true as const }) };
    const telemetry = result.usage || result.actualModel || result.billing || result.providerAuthFailure
      ? {
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.actualModel ? { actualModel: result.actualModel } : {}),
          ...(result.billing ? { billing: result.billing } : {}),
          ...(result.providerAuthFailure ? { authFailureKind: result.providerAuthFailure } : {}),
        }
      : undefined;
    if (result.providerFailure) {
      throw new ProviderFailure(result.diagnostic ?? result.code, null, result.providerFailure, result.resetAt, telemetry);
    }
    if (result.capabilityReason) throw new RepositoryCapabilityError(result.capabilityReason);
    if (telemetry) throw new ProviderTelemetryError(result.diagnostic ?? result.code, telemetry);
    throw new Error(result.diagnostic ?? result.code);
  }

  private clearEmptyGroup(id: string, pid: number, identity: string) {
    this.store.transact(db => db.prepare(`UPDATE workflow_repository_local_owners
      SET group_pid=NULL, group_identity=NULL WHERE workload_id=? AND group_pid=? AND group_identity=?`)
      .run(id, pid, identity));
  }

  /** A gated but never launched provider has no PID. Unknown identities and foreign directories stay held. */
  async confirmClosed(id: string, service: WorkflowRepositoryArtifactService) {
    const row = this.store.repositoryLocalOwner(id);
    if (!row) throw new Error("Missing repository workload cleanup record");
    if (row.group_pid !== null || row.group_identity !== null) {
      const pid = Number(row.group_pid);
      if (!Number.isSafeInteger(pid) || pid <= 1 || typeof row.group_identity !== "string" || !row.group_identity
          || await terminateCheckGroup(pid, row.group_identity) !== "empty")
        throw new Error("Repository provider group cleanup is unconfirmed");
      this.clearEmptyGroup(id, pid, row.group_identity);
      unwatchCheckGroup(pid);
    }
    if (row.lease_id !== null) await service.releaseLocalLease(String(row.lease_id), String(row.lease_nonce));
    if (row.home_path !== null) {
      const path = row.home_path;
      if (typeof path !== "string" || dirname(path) !== realpathSync(tmpdir()) || !/^mission-repository-workload-[a-zA-Z0-9]+$/.test(basename(path)))
        throw new Error("Invalid repository workload home");
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (stat) {
        if (!stat.isDirectory() || String(stat.dev) !== row.home_dev || String(stat.ino) !== row.home_ino)
          throw new Error("Repository workload home ownership changed");
        rmSync(path, { recursive: true });
      }
    }
  }
}
