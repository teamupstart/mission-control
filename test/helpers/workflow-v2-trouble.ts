import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LlmRunner, LlmRunnerId } from "../../src/shared/llm.ts";
import type { TaskStatus } from "../../src/shared/types.ts";
import type { PersonaExecutionView } from "../../src/shared/workflow.ts";
import { mkTask } from "./session-fixture.ts";
import { createV2Fixture, type V2Fixture, type V2FixtureOptions } from "./workflow-v2.ts";

// What goes wrong around a V2 run: its session is gone, or its judges' provider is.

/** A session that changed something, bound to a workflow with one judge. */
export async function boundV2(options: V2FixtureOptions = {}): Promise<V2Fixture> {
  const f = await createV2Fixture({ stages: [["Ann"]], ...options });
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  f.bind();
  return f;
}

export const taskOfV2 = (f: V2Fixture, sessionId: string | null, status: TaskStatus = "running") =>
  mkTask({ id: "task-1", status, sessionId, repoRoot: f.repo, worktreePath: f.repo, agent: "claude" });

/** The session's process went away for good. */
export async function sessionGone(f: V2Fixture): Promise<void> {
  const { id } = f.session();
  f.registry.applyDiscovery([]);
  f.v2.bound.left(id);
  await f.settled();
}

/** The task goes on in a new session, which has nothing to do yet. */
export function nextSession(f: V2Fixture): void {
  f.registry.applyDiscovery([f.discovered({ syntheticId: "next", agentSessionId: "native-next", tty: "ttys-next", pid: 9, name: "next" })]);
  f.registry.upsertTask(taskOfV2(f, "next"));
  f.registry.applyHook({
    agent: "claude", event: "Stop", sessionId: "native-next", cwd: f.repo, transcriptPath: null, env: {},
  } as Parameters<typeof f.registry.applyHook>[0]);
}

export const USAGE_LIMIT = "You've hit your usage limit. Resets later.";
export const PASSES = JSON.stringify({ verdict: "pass", summary: "Fine." });

type Reply = string | Error;

/** Real judges, over providers that answer from the test. `say` gets the provider, the judge and what cancels the call. */
export async function withProviders(stages: string[][], say: (provider: LlmRunnerId, judge: string, signal: AbortSignal) => Reply | Promise<Reply>) {
  const { createReviewScheduler } = await import("../../src/server/llm/review-scheduler.ts");
  const { V2Evidence } = await import("../../src/server/workflows-v2/evidence.ts");
  const { createJudge } = await import("../../src/server/workflows-v2/members/judge.ts");
  const calls: LlmRunnerId[] = [];
  const runner = (id: LlmRunnerId): LlmRunner => ({
    id, label: id === "claude" ? "Claude" : "Codex", sandbox: null,
    run: async (prompt: string, { signal }: { signal: AbortSignal }) => {
      calls.push(id);
      const reply = await say(id, /Guidance of (\w+)\./.exec(prompt)?.[1] ?? "", signal);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  }) as unknown as LlmRunner;
  let judge: ReturnType<typeof createJudge>;
  const f = await boundV2({
    stages,
    realJudge: ({ store, files }) => judge = createJudge({
      store, files, evidence: new V2Evidence(store, files), schedule: createReviewScheduler(), runner,
      fallback: (id) => (id === "claude" ? { runner: { id: "codex" }, model: { id: "gpt" }, effort: null } as unknown as PersonaExecutionView : null),
    }),
  });
  const settle = async () => { await judge.settled(); await f.settled(); await judge.settled(); };
  return {
    f, calls, settle,
    pass: async (ms: number) => { await f.pass(ms); await settle(); },
    submit: async () => { await f.submit(); await settle(); },
  };
}
