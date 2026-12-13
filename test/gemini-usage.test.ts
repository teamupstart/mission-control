import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

// Gemini's per-turn tokens on `agy acp` (D14): the driver reads `PromptResponse.usage` and
// writes one `usage_ledger` row per agy reply, keyed by that reply's id, through the same
// driver writer Claude, Codex and Pi use. There is no second, file-reading writer: the chat-file
// reader went with the Gemini CLI. agy's counts do not overlap (`spike-findings.md` answer 14):
// `inputTokens` excludes cached tokens, and `totalTokens = input + cachedRead + cachedWrite +
// output`. A turn with no `usage`, such as a quota refusal, records no row.

const home = tempDir("mission-gemini-usage-");
process.env.MISSION_HOME = home;

const { closeDb, openDb, sessionCostFor, usageLedgerHasRows } = await import("../src/server/db.ts");
const { Registry, SDK_SESSION_ID_PREFIX } = await import("../src/server/registry.ts");
const { usageFrom } = await import("../src/server/harness/gemini/sdk.ts");
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { GEMINI_PRICE_VERSION, estimateGeminiCostUsd } = await import("../src/shared/gemini-pricing.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
openDb();

// The usage agy 1.5.28 sent for one model turn (`probe-1.5.28.jsonl`), as a `PromptResponse`.
const AGY_RESPONSE = {
  stopReason: "end_turn",
  usage: { inputTokens: 1200, cachedReadTokens: 4000, cachedWriteTokens: 100, outputTokens: 800, thoughtTokens: 30, totalTokens: 6100 },
} as const;

test("agy's counts are kept as sent: input excludes cached reads and writes", () => {
  const usage = usageFrom(AGY_RESPONSE as never, "gemini-4-neon-high");
  assert.ok(usage);
  assert.deepEqual(
    { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, reasoningOutput: usage.reasoningOutput },
    { input: 1200, cacheRead: 4000, cacheWrite: 100, output: 800, reasoningOutput: 30 },
  );
  assert.equal(usage.input + usage.cacheRead + usage.cacheWrite + usage.output, AGY_RESPONSE.usage.totalTokens);
});

test("a turn with a reply id carries a ledger row valued at Google's published rate for its model", () => {
  const usage = usageFrom(AGY_RESPONSE as never, "gemini-4-neon-high", "agy-session:reply-1");
  assert.ok(usage);
  assert.equal(usage.turnId, "agy-session:reply-1");
  // Gemini 4 Neon, Standard tier: $3.00 input, $0.15 cached input, $15.00 output per 1M tokens.
  // Cache writes are billed as input until Google's cache-write charge starts.
  const costUsd = ((1200 + 100) * 3 + 4000 * 0.15 + 800 * 15) / 1_000_000;
  assert.ok(Math.abs(usage.costUsd! - costUsd) < 1e-12);
  assert.equal(usage.costUsd, estimateGeminiCostUsd("gemini-4-neon-high", { input: 1300, cacheRead: 4000, output: 800 }));
  assert.deepEqual(usage.models, [{
    modelId: "gemini-4-neon-high",
    input: 1200,
    output: 800,
    reasoningOutput: 30,
    cacheRead: 4000,
    cacheWrite: 100,
    reportedCostUsd: null,
    apiEquivalent: { costUsd: usage.costUsd, pricingVersion: GEMINI_PRICE_VERSION },
  }]);
});

test("a model with no published Google rate, such as Claude through agy, stays unpriced", () => {
  const usage = usageFrom(AGY_RESPONSE as never, "claude-sonnet-5-5-medium", "agy-session:reply-2");
  assert.ok(usage);
  assert.equal(usage.costUsd, null);
  assert.equal(usage.models?.[0]?.apiEquivalent, undefined);
  assert.equal(usage.models?.[0]?.reportedCostUsd, null);
});

test("a turn with no usage, such as a quota refusal, has nothing to record", () => {
  assert.equal(usageFrom({ stopReason: "end_turn" } as never, "gemini-4-neon-high", "t"), null);
  assert.equal(usageFrom({ stopReason: "end_turn", usage: null } as never, "gemini-4-neon-high", "t"), null);
  assert.equal(usageFrom({ stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } } as never, null, "t"), null);
});

test("the driver is the one Gemini ledger writer: no chat-file usage reader remains", () => {
  assert.equal(HARNESSES.gemini.usage, null);
});

test("a Gemini turn reaches usage_ledger once, even when the reply is reported again", () => {
  const id = `${SDK_SESSION_ID_PREFIX}55555555-5555-4555-8555-555555555555`;
  const agentSessionId = "agy-usage-session";
  const registry = new Registry();
  registry.registerSdkSession({ id, agent: "gemini", name: "gemini", cwd: "/repo" });
  registry.applyDriverEvent(id, { kind: "bound", agentSessionId, transcriptPath: null, modelId: "gemini-4-neon-high", pid: null });
  assert.equal(usageLedgerHasRows(), false);
  const usage = usageFrom(AGY_RESPONSE as never, "gemini-4-neon-high", `${agentSessionId}:reply-1`);
  registry.applyDriverEvent(id, { kind: "turn_done", usage });
  registry.applyDriverEvent(id, { kind: "turn_done", usage });
  const cost = sessionCostFor(agentSessionId);
  assert.ok(cost, "the turn reached the ledger");
  assert.equal(cost.input, 1200, "re-reporting one reply does not double its tokens");
  assert.equal(cost.output, 800);
  const row = openDb()
    .prepare("SELECT agent, cost_basis, cost_known, cost_usd, pricing_version, cache_read, cache_write, writer FROM usage_ledger WHERE window_end_ns = ?")
    .get(`${agentSessionId}:reply-1`) as Record<string, unknown> | undefined;
  assert.deepEqual({ ...row }, {
    agent: "gemini",
    cost_basis: "api-equivalent",
    cost_known: 1,
    cost_usd: usage!.costUsd,
    pricing_version: GEMINI_PRICE_VERSION,
    cache_read: 4000,
    cache_write: 100,
    writer: "driver",
  });
});
