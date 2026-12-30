import { randomUUID } from "node:crypto";
import type { LlmImageInput, LlmRunner, LlmRunnerId, LlmToolGrant } from "@shared/llm.ts";
import type { LlmSpendContext } from "@shared/llm-spend.ts";
import type { ThinkingLevel } from "@shared/types.ts";
import { envVar } from "@shared/harness-runtime.mjs";
import type { PersonaExecutionView } from "@shared/workflow.ts";
import { setSpendVerdict } from "../../db.ts";
import { featureEnabled } from "../../feature-flags/index.ts";
import { llmRunner } from "../../llm/index.ts";
import { isPromptOverflow, isUsageExhaustion, usageFallbackRunner } from "../../llm/provider-failure.ts";
import type { ReviewScheduler } from "../../llm/review-scheduler.ts";
import { runStructured, type ModelReplyMiss } from "../../llm/structured.ts";
import { resolvePersonaExecution } from "../library.ts";
import { providerAnswered, providerFailed, retryAt } from "../outage.ts";
import type { ResultRow, V2Store } from "../store.ts";
import type { MemberOutcome, RoundContext } from "./member.ts";

// One question to a model, and everything that can stop the answer: a provider that fails, one that
// is out of usage, a prompt that is too long, and Mission Control stopping. Judges and Local
// Inspector both ask here, so a provider's failures are counted once for all of them.

const TIMEOUT_MS = Number(envVar("WORKFLOW_PERSONA_TIMEOUT_MS") ?? 600_000);
export const READ_TOOLS = ["Read", "Grep", "Glob"];
/** How often a prompt that is too long for the model is cut in half. */
const MOST_HALVED = 2;

export interface Execution { runner: { id: LlmRunnerId }; model: { id: string }; effort: ThinkingLevel | null }

export interface AskDeps {
  store: V2Store;
  schedule: ReviewScheduler;
  runner?: (id: LlmRunnerId) => LlmRunner;
  /** Who reviews when Claude is out of usage, or null when nobody does. */
  fallback?: (runner: LlmRunnerId) => PersonaExecutionView | null;
  now?: () => number;
}

/** What one try sends. It is made again for every provider and every length. */
export interface Question { prompt: string; images: LlmImageInput[]; grant: LlmToolGrant | null; note: string | null }

export interface Ask<T> {
  row: ResultRow;
  round: RoundContext;
  signal: AbortSignal;
  /** Who reviews, as notes and the call's label name it. */
  name: string;
  execution: Execution;
  gather: (runner: LlmRunner, halved: number, model: string) => Promise<Question>;
  read: (raw: string) => T | ModelReplyMiss;
  verdict: (answer: T) => "pass" | "fail";
  /** Under which judge its cost is counted. */
  judgeKey: string;
}

/** The answer and what to say about how it came about, an outcome without one, or null when stopped. */
export type Asked<T> = { answer: T; notes: string[] } | { outcome: MemberOutcome } | null;

/** Codex, while its setting is on. The same switch V1's judges follow. */
function usageFallback(runner: LlmRunnerId): PersonaExecutionView | null {
  const other = featureEnabled("workflow-persona-model-fallback") ? usageFallbackRunner(runner) : null;
  return other && resolvePersonaExecution({ runner: other, model: null });
}

/** Whether this provider can be given a folder to read files in. */
export const opensFiles = (runner: LlmRunner): boolean =>
  runner.sandbox !== null && READ_TOOLS.every((tool) => runner.sandbox!.tools.includes(tool));

/** Leave to read these checkouts and nothing else. Secret files and the operator's own folders are out. */
export function readGrant(roots: readonly string[]): LlmToolGrant | null {
  if (roots.length === 0) return null;
  const secrets = [
    ".env", ".env.*", "credentials*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_ed25519*", "id_ecdsa*",
    ".npmrc", ".netrc", ".git/config", "secrets.json", "secrets.y*ml", "auth.json",
  ];
  return {
    tools: READ_TOOLS, cwd: roots[0]!, additionalDirs: roots.slice(1),
    denyPaths: [
      ...roots.flatMap((root) => secrets.map((name) => `/${root}/**/${name}`)),
      ...[".ssh", ".aws", ".claude", ".codex"].map((folder) => `//Users/*/${folder}/**`),
    ],
  };
}

/**
 * It couldn't run. It is tried again until the retries are used up, and then it is skipped with a
 * note. `provider` is null when the call never reached one.
 */
export function tryLater(
  deps: AskDeps, row: ResultRow, round: RoundContext, provider: LlmRunnerId | null, startedAt: number, error: string,
): MemberOutcome {
  const now = (deps.now ?? Date.now)();
  const own = (deps.store.results.get(row.id)?.tries ?? row.tries) + 1;
  deps.store.results.update(row.id, { tries: own });
  const at = provider === null ? retryAt(own, now) : providerFailed(deps.store, round.run.id, provider, { startedAt, own }, now);
  return at === null ? { is: "skipped", unavailable: true, note: `It couldn't run: ${error}` } : { is: "retry", at, error };
}

export async function askModel<T>(deps: AskDeps, ask: Ask<T>): Promise<Asked<T>> {
  const { store } = deps;
  const { row, round, signal, name } = ask;
  const now = deps.now ?? Date.now;
  let { execution } = ask;
  let halved = 0;
  const notes: string[] = [];
  for (;;) {
    // Another try asks for a slot again, so until it has one this waits.
    round.atWork(row, false);
    const provider = execution.runner.id;
    const runner = (deps.runner ?? llmRunner)(provider);
    store.results.update(row.id, { state: "running", nextAt: null, runner: provider, model: execution.model.id, updatedAt: now() });
    const { prompt, images, grant, note } = await ask.gather(runner, halved, execution.model.id);
    if (signal.aborted) return null;
    const startedAt = now();
    const { model, effort } = execution;
    let callId = "";
    const call = () => runStructured(
      (request) => {
        callId = randomUUID();
        return runner.run(request, {
          signal,
          role: "workflow:persona",
          model: model.id,
          ...(effort ? { effort } : {}),
          timeoutMs: TIMEOUT_MS,
          images,
          ...(grant ? { grant } : {}),
          spendContext: spend(ask, callId),
        });
      },
      prompt, ask.read, name, undefined, { deferOnDrain: true },
    );
    const result = await deps.schedule(() => {
      round.atWork(row, true);
      return call();
    }, undefined, { signal });

    if (result.kind === "ok") {
      providerAnswered(store, round.run.id, provider);
      setSpendVerdict(callId, ask.verdict(result.value));
      if (halved > 0) notes.push(`The work was too long for ${name}'s model, so it reviewed a shortened version.`);
      if (note) notes.push(note);
      return { answer: result.value, notes };
    }
    if (result.cause === "cancelled") return null;
    if (isPromptOverflow(result.reason)) {
      halved += 1;
      if (halved <= MOST_HALVED) continue;
      // The same prompt would be refused again, so there is nothing to wait for.
      return { outcome: { is: "skipped", unavailable: true, note: "The work is too long for its model, even shortened." } };
    }
    const other = isUsageExhaustion(result.reason) ? (deps.fallback ?? usageFallback)(provider) : null;
    if (!other || other.runner.id === provider) {
      return { outcome: tryLater(deps, row, round, provider, startedAt, result.reason.replace(`${name} failed: `, "")) };
    }
    notes.push(`${name} ran on ${(deps.runner ?? llmRunner)(other.runner.id).label}, because ${runner.label} is out of usage.`);
    execution = { runner: other.runner, model: other.model, effort: other.effort?.level ?? null };
  }
}

function spend({ round, row, name, judgeKey }: Pick<Ask<unknown>, "round" | "row" | "name" | "judgeKey">, callId: string): LlmSpendContext {
  return {
    conversationKey: round.binding.noteKey,
    ...(round.binding.taskId ? { taskId: round.binding.taskId } : {}),
    ...(round.session?.prUrl ? { prUrl: round.session.prUrl } : {}),
    workflowId: round.version.workflowId,
    workflowName: round.workflowName,
    workflowRunId: round.run.id,
    round: round.round.round,
    attemptId: row.id,
    judgeKey,
    judgeName: name,
    callId,
  };
}
