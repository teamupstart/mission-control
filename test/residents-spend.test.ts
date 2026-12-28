import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mkTask } from "./helpers/session-fixture.ts";
import { ResidentProfileRevisionSchema, residentLaunchInput } from "../src/shared/residents.ts";
import { Registry } from "../src/server/registry.ts";
import { openDb, sessionSpendSince } from "../src/server/db.ts";
import { upsertSdkSession } from "../src/server/sdk/store.ts";
import * as store from "../src/server/residents/store.ts";
import { residentGuardrail, RESIDENT_DAY_MS } from "../src/server/residents/loop-store.ts";
import { residentSpendProblem } from "../src/server/residents/spend.ts";
import { usageFrom as geminiUsageFrom } from "../src/server/harness/gemini/sdk.ts";
import { estimateGeminiCostUsd } from "../src/shared/gemini-pricing.ts";

process.env.MISSION_USAGE_POLL_MS = "10";
const { startUsagePoller } = await import("../src/server/usage.ts");

for (const [codexModel, expectedSpend, claudeModel, reportedSpend] of [
  ["gpt-6-luna", 0.000107, "claude-haiku-4-5", 0.25],
  // Standard API price for 1,000 input and 50 output tokens, as reported by the harness.
  ["gpt-6.2-sol", 0.00212, "claude-opus-5-6", 0.005],
  ["gpt-6.2-astra", 0.00848, "claude-sonnet-5-6", 0.0025],
] as const) {
  test(`Registry accounts resident spend and enforces caps for ${codexModel} and ${claudeModel}`, async () => {
    const registry = new Registry();
    const nativeId = (agent: string): string => `native-${codexModel}-${agent}`;
    const runId = (agent: string): string => `${codexModel}-${agent}`;
    const at = Date.now();
    for (const agent of ["claude", "codex"] as const) {
      const model = agent === "claude" ? claudeModel : codexModel;
      const settings = ResidentProfileRevisionSchema.parse({ identity: { name: runId(agent) }, persona: { personaId: "p" }, execution: { agent, model }, loop: { spendCapUsd: 0.000001 } });
      store.createResidentProfile({ id: runId(agent), settings, at });
      store.reserveResidentRun({ id: runId(agent), profileId: runId(agent), profileRevision: 1, taskId: runId(agent), launchRequestId: runId(agent),
        launchInput: residentLaunchInput("/repo", ""), repoSpelling: "/repo", persona: { personaId: "p", name: "Observer", guidanceMarkdown: "" }, runInstructions: "", at });
      store.markResidentRunLaunched(runId(agent), null, at);
      const id = `sdk:${runId(agent)}`; const native = nativeId(agent);
      registry.upsertTask(mkTask({ id: runId(agent), kind: "resident", agent, model, sessionId: id }));
      upsertSdkSession({ id, agent, agentSessionId: native, cwd: "/repo", taskId: runId(agent), model, effort: null, permissionMode: null, status: "running", turnInProgress: false });
      registry.registerSdkSession({ id, agent, agentSessionId: native, cwd: "/repo", name: agent });
      let path: string | null = null;
      if (agent === "codex") {
        path = join(process.env.HARNESS_HOME!, `${codexModel}-rollout.jsonl`);
        writeFileSync(path, [
          { type: "session_meta", timestamp: new Date(at).toISOString(), payload: { id: native, cwd: "/repo", source: "cli" } },
          { type: "turn_context", payload: { model } },
          { type: "event_msg", timestamp: new Date(at).toISOString(), payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 0, cache_write_input_tokens: 0 } } } },
        ].map(r => JSON.stringify(r)).join("\n") + "\n");
      }
      registry.applyDriverEvent(id, { kind: "bound", agentSessionId: native, transcriptPath: path, modelId: model, pid: null });
      registry.applyDriverEvent(id, { kind: "turn_done", usage: agent === "claude" ? {
        modelId: model, costUsd: reportedSpend, input: 1000, output: 50, cacheRead: 0, cacheWrite: 0, reasoningOutput: 0, turnId: "result-1",
        models: [{ modelId: model, input: 1000, output: 50, cacheRead: 0, cacheWrite: 0, reasoningOutput: 0, reportedCostUsd: reportedSpend }],
      } : null });
    }
    const stop = startUsagePoller(registry);
    try {
      for (let i = 0; i < 100 && sessionSpendSince([nativeId("codex")], 0).costUsd === 0; i++) await delay(10);
      assert.equal(sessionSpendSince([nativeId("claude")], 0).costUsd, reportedSpend);
      const codex = sessionSpendSince([nativeId("codex")], 0);
      assert.equal(codex.costUsd, expectedSpend);
      await delay(30);
      assert.deepEqual(sessionSpendSince([nativeId("codex")], 0), codex, "poller replay cannot double-count");
      for (const agent of ["claude", "codex"] as const) {
        const run = store.getResidentRun(runId(agent))!.run;
        const spend = sessionSpendSince([nativeId(agent)], 0);
        const recordedAt = spend.entries[0]!.at;
        assert.match(residentGuardrail(run, recordedAt + RESIDENT_DAY_MS - 1)!, /Spend guardrail.*Resume after/);
        assert.equal(residentGuardrail(run, recordedAt + RESIDENT_DAY_MS), null);
        assert.equal(sessionSpendSince([nativeId(agent)], recordedAt).costUsd, 0);
      }
      openDb().prepare("UPDATE usage_ledger SET cost_known = 0 WHERE note_key = ?").run(nativeId("codex"));
      assert.equal(sessionSpendSince([nativeId("codex")], 0).costUsd, null);
      assert.match(residentGuardrail(store.getResidentRun(runId("codex"))!.run, at + 1000)!, /cannot be measured/);
    } finally { stop(); }
  });
}

test("unpriced model validation never silently disables a configured spend cap", () => {
  for (const agent of ["claude", "codex"] as const) {
    const settings = ResidentProfileRevisionSchema.parse({ identity: { name: agent }, persona: { personaId: "p" }, execution: { agent, model: "unknown-new-model" } });
    assert.match(residentSpendProblem(settings)!, /cannot be priced/);
    assert.equal(residentSpendProblem({ ...settings, loop: { ...settings.loop, spendCapUsd: null } }), null);
  }
});

test("an on-call profile launches on an unpriced model: it runs no guardrails, so its stored cap blocks nothing", () => {
  const settings = ResidentProfileRevisionSchema.parse({ identity: { name: "on call" }, execution: { agent: "codex", model: "unknown-new-model" }, loop: { enabled: false } });
  assert.equal(settings.loop.spendCapUsd, 20);
  assert.equal(residentSpendProblem(settings), null);
});

for (const model of ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra"]) {
  test(`${model} can retain the default resident spend cap`, () => {
    const settings = ResidentProfileRevisionSchema.parse({ identity: { name: "Agent Wrangler" }, execution: { agent: "codex", model } });
    assert.equal(settings.loop.spendCapUsd, 20);
    assert.equal(residentSpendProblem(settings), null);
  });
}

test("all published Claude spend models accept caps without substituting estimated rates", async () => {
  const { CLAUDE_REPORTED_SPEND_MODELS } = await import("../src/shared/resident-spend.ts");
  const { claudeRunner } = await import("../src/server/llm/claude.ts");
  for (const model of CLAUDE_REPORTED_SPEND_MODELS) {
    const settings = ResidentProfileRevisionSchema.parse({ identity: { name: model }, execution: { agent: "claude", model } });
    assert.equal(residentSpendProblem(settings), null, model);
    assert.deepEqual(claudeRunner.price({ modelId: model, reportedCostUsd: 0.37, input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000, reasoningOutput: 0 }), {
      costUsd: 0.37, basis: "reported", pricingVersion: "",
    });
    assert.equal(claudeRunner.price({ modelId: model, reportedCostUsd: null, input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000, reasoningOutput: 0 }), null);
  }
});

test("Gemini resident spend-cap accounting enforces exact api-equivalent spend across turns and compaction", () => {
  const registry = new Registry();
  const model = "gemini-4-hydrogen-xhigh";
  const at = Date.now();
  const runId = "gemini-hydrogen-api";
  const sessionId = `sdk:${runId}`;
  const firstConv = "agy-conv-before-compact";
  const secondConv = "agy-conv-after-compact";

  const settings = ResidentProfileRevisionSchema.parse({
    identity: { name: "Agent Shepherd" },
    persona: { personaId: "p" },
    execution: { agent: "gemini", model },
    loop: { spendCapUsd: 1.0 },
  });
  assert.equal(residentSpendProblem(settings), null);
  store.createResidentProfile({ id: runId, settings, at });
  store.reserveResidentRun({
    id: runId, profileId: runId, profileRevision: 1, taskId: runId, launchRequestId: runId,
    launchInput: residentLaunchInput("/repo", ""), repoSpelling: "/repo",
    persona: { personaId: "p", name: "Shepherd", guidanceMarkdown: "" }, runInstructions: "", at,
  });
  store.markResidentRunLaunched(runId, null, at);
  registry.upsertTask(mkTask({ id: runId, kind: "resident", agent: "gemini", model, sessionId }));
  upsertSdkSession({
    id: sessionId, agent: "gemini", agentSessionId: firstConv, cwd: "/repo", taskId: runId,
    model, effort: null, permissionMode: null, status: "running", turnInProgress: false,
  });
  registry.registerSdkSession({ id: sessionId, agent: "gemini", agentSessionId: firstConv, cwd: "/repo", name: "Shepherd" });
  registry.applyDriverEvent(sessionId, { kind: "bound", agentSessionId: firstConv, transcriptPath: null, modelId: model, pid: null });

  // Turn 1: heavy cached reads (2M cached) + 200k uncached input + 20k output.
  // Hydrogen rate: 200k*$1.50/M ($0.30) + 2M*$0.075/M ($0.15) + 20k*$7.50/M ($0.15) = $0.60.
  const turn1Response = {
    stopReason: "end_turn" as const,
    usage: { inputTokens: 200_000, cachedReadTokens: 2_000_000, cachedWriteTokens: 0, outputTokens: 20_000, thoughtTokens: 15_000, totalTokens: 2_220_000 },
  };
  const turn1Usage = geminiUsageFrom(turn1Response, model, `${firstConv}:step-3`, "api");
  assert.ok(turn1Usage);
  const expectedTurn1 = estimateGeminiCostUsd(model, { input: 200_000, cacheRead: 2_000_000, output: 20_000 })!;
  assert.ok(Math.abs(turn1Usage.costUsd! - 0.6) < 1e-12);
  assert.equal(turn1Usage.costUsd, expectedTurn1);

  registry.applyDriverEvent(sessionId, { kind: "turn_done", usage: turn1Usage });
  // Re-emitting the same turn id must never double-count.
  registry.applyDriverEvent(sessionId, { kind: "turn_done", usage: turn1Usage });

  const run = store.getResidentRun(runId)!.run;
  const afterTurn1 = sessionSpendSince([sessionId, firstConv], 0, [sessionId]);
  assert.equal(afterTurn1.entries.length, 1);
  assert.ok(Math.abs(afterTurn1.costUsd! - 0.6) < 1e-12);
  assert.equal(residentGuardrail(run, afterTurn1.entries[0]!.at + 1000), null, "below $1.00 cap");

  // Compaction moves the session to a new native conversation id; spend continues to accumulate.
  upsertSdkSession({
    id: sessionId, agent: "gemini", agentSessionId: secondConv, cwd: "/repo", taskId: runId,
    model, effort: null, permissionMode: null, status: "running", turnInProgress: false,
  });
  registry.applyDriverEvent(sessionId, { kind: "bound", agentSessionId: secondConv, transcriptPath: null, modelId: model, pid: null });

  // Turn 2: 200k input + 20k output = $0.30 + $0.15 = $0.45 -> total $1.05 >= $1.00 cap.
  const turn2Usage = geminiUsageFrom(
    { stopReason: "end_turn", usage: { inputTokens: 200_000, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 20_000, thoughtTokens: 5_000, totalTokens: 220_000 } },
    model,
    `${secondConv}:step-5`,
    "api",
  );
  registry.applyDriverEvent(sessionId, { kind: "turn_done", usage: turn2Usage });

  const afterTurn2 = sessionSpendSince([sessionId, secondConv], 0, [sessionId]);
  assert.equal(afterTurn2.entries.length, 2);
  assert.ok(Math.abs(afterTurn2.costUsd! - 1.05) < 1e-12);
  const latestAt = afterTurn2.entries[1]!.at;
  assert.match(residentGuardrail(run, latestAt + 1000)!, /Spend guardrail reached\. Resume after/);
  // Once turn 1 ages out of the 24-hour window, $0.45 remains and the resident can resume.
  assert.equal(residentGuardrail(run, afterTurn2.entries[0]!.at + RESIDENT_DAY_MS), null);
});

test("Google OAuth quota-only Gemini resident does not trip spend-unmeasurable guardrail, while unknown billing fails closed", () => {
  const registry = new Registry();
  const model = "gemini-4-hydrogen-xhigh";
  const at = Date.now();
  for (const billing of ["quota-only", "unknown"] as const) {
    const runId = `gemini-hydrogen-${billing}`;
    const sessionId = `sdk:${runId}`;
    const nativeId = `agy-${billing}-conv`;
    const settings = ResidentProfileRevisionSchema.parse({
      identity: { name: runId },
      persona: { personaId: "p" },
      execution: { agent: "gemini", model },
      loop: { spendCapUsd: 40 },
    });
    store.createResidentProfile({ id: runId, settings, at });
    store.reserveResidentRun({
      id: runId, profileId: runId, profileRevision: 1, taskId: runId, launchRequestId: runId,
      launchInput: residentLaunchInput("/repo", ""), repoSpelling: "/repo",
      persona: { personaId: "p", name: "Shepherd", guidanceMarkdown: "" }, runInstructions: "", at,
    });
    store.markResidentRunLaunched(runId, null, at);
    registry.upsertTask(mkTask({ id: runId, kind: "resident", agent: "gemini", model, sessionId }));
    upsertSdkSession({
      id: sessionId, agent: "gemini", agentSessionId: nativeId, cwd: "/repo", taskId: runId,
      model, effort: null, permissionMode: null, status: "running", turnInProgress: false,
    });
    registry.registerSdkSession({ id: sessionId, agent: "gemini", agentSessionId: nativeId, cwd: "/repo", name: runId });
    registry.applyDriverEvent(sessionId, { kind: "bound", agentSessionId: nativeId, transcriptPath: null, modelId: model, pid: null });

    const usage = geminiUsageFrom(
      { stopReason: "end_turn", usage: { inputTokens: 15_000, cachedReadTokens: 200_000, cachedWriteTokens: 0, outputTokens: 2_000, thoughtTokens: 1_000, totalTokens: 217_000 } },
      model,
      `${nativeId}:step-3`,
      billing,
    );
    registry.applyDriverEvent(sessionId, { kind: "turn_done", usage });

    const run = store.getResidentRun(runId)!.run;
    const spend = sessionSpendSince([sessionId, nativeId], 0, [sessionId]);
    if (billing === "quota-only") {
      assert.equal(spend.costUsd, 0);
      assert.equal(residentGuardrail(run, at + 1000), null, "quota-only turns spend plan quota, not unpriced API dollars");
    } else {
      assert.equal(spend.costUsd, null);
      assert.match(residentGuardrail(run, at + 1000)!, /Spend cannot be measured/);
    }
  }
});

test("Claude family aliases keep spend caps and cost tracking working when a newer model version appears", () => {
  const registry = new Registry();
  const at = Date.now();
  for (const [family, resolvedNewer] of [
    ["sonnet", "claude-sonnet-5-7"],
    ["opus", "claude-opus-5-7"],
    ["haiku", "claude-haiku-5-6"],
    ["fable", "claude-fable-5-2"],
  ] as const) {
    const runId = `family-${family}`;
    const sessionId = `sdk:${runId}`;
    const nativeId = `native-${runId}`;
    const settings = ResidentProfileRevisionSchema.parse({
      identity: { name: `Resident ${family}` },
      persona: { personaId: "p" },
      execution: { agent: "claude", model: family },
      loop: { spendCapUsd: 0.5 },
    });
    assert.equal(residentSpendProblem(settings), null, `${family} allows spend cap`);
    assert.equal(
      residentSpendProblem({ ...settings, execution: { ...settings.execution, model: resolvedNewer } }),
      null,
      `${resolvedNewer} allows spend cap`,
    );
    store.createResidentProfile({ id: runId, settings, at });
    store.reserveResidentRun({
      id: runId, profileId: runId, profileRevision: 1, taskId: runId, launchRequestId: runId,
      launchInput: residentLaunchInput("/repo", ""), repoSpelling: "/repo",
      persona: { personaId: "p", name: "Watcher", guidanceMarkdown: "" }, runInstructions: "", at,
    });
    store.markResidentRunLaunched(runId, null, at);
    registry.upsertTask(mkTask({ id: runId, kind: "resident", agent: "claude", model: family, sessionId }));
    upsertSdkSession({
      id: sessionId, agent: "claude", agentSessionId: nativeId, cwd: "/repo", taskId: runId,
      model: family, effort: null, permissionMode: null, status: "running", turnInProgress: false,
    });
    registry.registerSdkSession({ id: sessionId, agent: "claude", agentSessionId: nativeId, cwd: "/repo", name: family });
    // Launch resolves the family alias to the newer wire id and reports its cost.
    registry.applyDriverEvent(sessionId, { kind: "bound", agentSessionId: nativeId, transcriptPath: null, modelId: resolvedNewer, pid: null });
    registry.applyDriverEvent(sessionId, {
      kind: "turn_done",
      usage: {
        modelId: resolvedNewer, costUsd: 0.6, input: 10_000, output: 2_000, cacheRead: 0, cacheWrite: 0, reasoningOutput: 0, turnId: `turn-${family}`,
        models: [{ modelId: resolvedNewer, input: 10_000, output: 2_000, cacheRead: 0, cacheWrite: 0, reasoningOutput: 0, reportedCostUsd: 0.6 }],
      },
    });
    const run = store.getResidentRun(runId)!.run;
    const spend = sessionSpendSince([nativeId], 0);
    assert.equal(spend.costUsd, 0.6, `${resolvedNewer} cost is recorded`);
    assert.match(residentGuardrail(run, spend.entries[0]!.at + 1000)!, /Spend guardrail reached/, `${resolvedNewer} enforces spend cap`);
  }
});
