import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import type { RateLimitSource } from "../src/shared/types.ts";
import { deferred } from "./helpers/deferred.ts";
import { tempDir } from "./temp-root.mjs";

// Gemini's per-turn tokens on `agy acp` (D14): the driver reads `PromptResponse.usage` and
// writes one `usage_ledger` row per agy reply, keyed by that reply's id, through the same
// driver writer Claude, Codex and Pi use. There is no second, file-reading writer: the chat-file
// reader went with the Gemini CLI. agy's counts do not overlap (`spike-findings.md` answer 14):
// `inputTokens` excludes cached tokens, and `totalTokens = input + cachedRead + cachedWrite +
// output`. A turn with no `usage`, such as a quota refusal, records no row.

const home = tempDir("mission-gemini-usage-");
process.env.HOME = home;
process.env.MISSION_HOME = home;
process.env.MISSION_AGY_BIN = fileURLToPath(new URL("../e2e/fixtures/fake-agy.mjs", import.meta.url));
process.env.MC_E2E_RECORD_DIR = home;

const { closeDb, fleetEstimatedCostSince, fleetTokensSince, openDb, sessionCostFor, usageLedgerHasRows } = await import("../src/server/db.ts");
const { Registry, SDK_SESSION_ID_PREFIX } = await import("../src/server/registry.ts");
const { agyQuotaWindows, startAgyQuota } = await import("../src/server/harness/gemini/quota.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { agyBilling, agyLoginBilling } = await import("../src/server/harness/gemini/pricing.ts");
const { geminiSdk, usageFrom } = await import("../src/server/harness/gemini/sdk.ts");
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
  const usage = usageFrom(AGY_RESPONSE as never, "gemini-4-neon-high", "agy-session:reply-1", "api");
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
  const usage = usageFrom(AGY_RESPONSE as never, "claude-sonnet-5-5-medium", "agy-session:reply-2", "api");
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
  const usage = usageFrom(AGY_RESPONSE as never, "gemini-4-neon-high", `${agentSessionId}:reply-1`, "api");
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

test("paid and quota-only turns on one session retain all tokens but have no dollar total", () => {
  const registry = new Registry();
  const key = "agy-mixed-billing";
  const id = SDK_SESSION_ID_PREFIX + key;
  const model = "gemini-4-neon-high";
  registry.registerSdkSession({ id, agent: "gemini", name: "gemini", cwd: "/repo" });
  registry.applyDriverEvent(id, { kind: "bound", agentSessionId: key, transcriptPath: null, modelId: model, pid: null });
  const paid = usageFrom(AGY_RESPONSE, model, `${key}:paid`, "api");
  registry.applyDriverEvent(id, { kind: "turn_done", usage: paid });
  assert.equal(sessionCostFor(key)?.costUsd, 0.0165);

  const quota = usageFrom({ stopReason: "end_turn", usage: {
    inputTokens: 17, outputTokens: 9, thoughtTokens: 3, cachedReadTokens: 20, cachedWriteTokens: 5,
  } }, model, `${key}:quota`, "quota-only");
  registry.applyDriverEvent(id, { kind: "turn_done", usage: quota });
  const cost = sessionCostFor(key);
  assert.ok(cost);
  assert.equal(cost.basis, "unpriced");
  assert.equal(cost.costUsd, null);
  assert.equal(cost.input, 1217);
  assert.equal(cost.output, 809);
  assert.equal(cost.reasoningOutput, 33);
  assert.equal(cost.cacheRead, 4020);
  assert.equal(cost.cacheWrite, 105);
});

test("agy quota keeps valid windows across malformed groups and skips disabled buckets and out-of-range fractions", () => {
  const fixture = readFileSync(new URL("./fixtures/antigravity/acp/probe-1.5.28.jsonl", import.meta.url), "utf8");
  const body = JSON.parse(fixture.split("\n").find(line => line.includes('"step":"usage-json"'))!).frame.stdout;
  const windows = agyQuotaWindows(body);
  assert.deepEqual(windows.map(w => [w.id, Math.round(w.usedPercentage), w.durationMinutes]), [
    ["gemini-weekly", 100, 10080], ["3p-weekly", 4, 10080], ["3p-5h", 9, 300],
  ]);
  assert.equal(windows[0]?.resetsAt, Date.parse("2026-12-13T20:07:43Z") / 1000);
  assert.deepEqual(agyQuotaWindows({ ...body, status: "ERROR" }), []);
  body.command.data.groups[0].buckets = [
    { id: "negative", window: "weekly", remaining_fraction: -0.01 },
    { id: "full", window: "5h", remaining_fraction: 1 },
    { id: "broken", window: "weekly", remaining_fraction: 2 },
    { id: "bad-date", window: "5h", remaining_fraction: 0.5, reset_time: "yesterday" },
  ];
  body.command.data.groups.splice(1, 0, {
    name: "   ",
    buckets: [{ id: "unnamed-group", window: "5h", remaining_fraction: 0.5 }],
  });
  assert.deepEqual(agyQuotaWindows(body), [
    { id: "full", label: "Gemini Models · 5-hr", durationMinutes: 300, usedPercentage: 0, resetsAt: null },
    ...windows.slice(1),
  ]);
});

test("duplicate agy quota bucket IDs produce one window with the later remaining fraction", () => {
  const buckets = [
    { id: "shared", window: "weekly", remaining_fraction: 0.25 },
    { id: "shared", window: "weekly", remaining_fraction: 0.75 },
  ];
  const groups = [{ name: "Gemini Models", buckets }];
  const windows = agyQuotaWindows({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
  assert.deepEqual(windows.map(w => [w.id, w.usedPercentage]), [["shared", 25]]);
});

test("agy clears stale quota and recovers after both a failed command and exit-zero malformed JSON without toggling the preview", async () => {
  const readings: RateLimitSource[] = [];
  // Start with a valid reading and follow each failure with a normal response.
  const nextStates = [{ signedIn: false }, {}, { malformedUsage: true }, {}];
  const done = deferred();
  // Keep the unref'd poller alive until the final publication or the assertion deadline.
  const timeout = setTimeout(done.resolve, 15_000);
  applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: true });
  const stop = startAgyQuota({
    applyPassiveRateLimits(read) {
      if (!read) return;
      readings.push(read);
      const next = nextStates[readings.length - 1];
      if (!next) return done.resolve();
      writeFileSync(join(home, "fake-agy-state.json"), JSON.stringify(next));
    },
  }, 10);
  try {
    await done.promise;
    const ids = ["gemini-weekly", "gemini-5h", "3p-weekly", "3p-5h"];
    assert.deepEqual(readings.map(r => [r.source, r.windows.map(w => w.id)]), [
      ["gemini", ids], ["gemini", []], ["gemini", ids], ["gemini", []], ["gemini", ids],
    ]);
  } finally {
    clearTimeout(timeout);
    stop();
    applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: false });
  }
});

test("disabling the Gemini preview discards a successful quota refresh already in flight", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const release = deferred();
  const signals: AbortSignal[] = [];
  const published: RateLimitSource["windows"][] = [];
  const first = [{ id: "gemini-weekly", usedPercentage: 20, resetsAt: null }];
  const late = [{ id: "gemini-weekly", usedPercentage: 80, resetsAt: null }];
  const flag = { kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID } as const;
  applyFeatureFlagIntent({ ...flag, enabled: true });
  const stop = startAgyQuota({
    applyPassiveRateLimits(read) {
      if (read) published.push(read.windows);
    },
  }, 1000, async signal => {
    signals.push(signal);
    if (signals.length === 1) return first;
    // Simulate a successful read that finishes despite cancellation.
    await release.promise;
    return late;
  });
  try {
    await setImmediate();
    assert.deepEqual(published, [first]);
    t.mock.timers.tick(1000);
    assert.equal(signals.length, 2);
    assert.equal(signals[1]?.aborted, false);
    applyFeatureFlagIntent({ ...flag, enabled: false });
    assert.equal(signals[1]?.aborted, true);
    assert.deepEqual(published, [first, []]);

    release.resolve();
    await setImmediate();
    t.mock.timers.tick(1000);
    assert.equal(signals.length, 2, "the late success must not restart polling");
    assert.deepEqual(published, [first, []], "the cleared windows must stay empty");
  } finally {
    stop();
    release.resolve();
    applyFeatureFlagIntent({ ...flag, enabled: false });
  }
});

// Measured with agy 1.5.30 in isolated homes. Neither paid session returned _meta.
const apiKey = "Signed in via Gemini API key (GEMINI_API_KEY).";
const vertex = "Signed in (Application Default Credentials (ADC), project: offline-test).";
const google = "Signed in as user@example.com (Google OAuth).";
const login = (stdout: string) => ({ stdout, code: 0, stderr: "", overflowed: false, outcomeUnknown: false });

test("only complete, successful agy login replies establish billing when ACP has no tier", async () => {
  for (const status of [apiKey, vertex, google]) {
    const result = login(status + "\n");
    assert.equal(agyLoginBilling(result), status === google ? "quota-only" : "api");
    for (const failure of [{ code: 1 }, { overflowed: true }, { outcomeUnknown: true }]) {
      assert.equal(agyLoginBilling({ ...result, ...failure }), "unknown");
    }
  }
  for (const text of ["", "Signed in as (Google OAuth).", "GEMINI_API_KEY", vertex + "\n" + apiKey, google + "\n" + apiKey]) {
    assert.equal(agyLoginBilling(login(text)), "unknown");
  }
  for (const id of ["g1-pro-tier", "gemini-api-key", "agent-platform", "new-tier"]) {
    let calls = 0;
    const billing = await agyBilling({ id }, async () => { calls++; return "api"; });
    assert.equal(calls, 0, "a reported tier takes precedence");
    assert.equal(billing, id === "g1-pro-tier" ? "quota-only" : "unknown");
  }
  const paid = await agyBilling(undefined, async () => agyLoginBilling(login(apiKey)));
  for (const level of ["low", "high"]) {
    const usage = usageFrom(AGY_RESPONSE, `gemini-3.1-pro-${level}`, "turn", paid);
    assert.equal(usage?.costUsd, estimateGeminiCostUsd("gemini-3.1-pro-preview", { input: 1300, cacheRead: 4000, output: 800 }));
  }
});

test("the Gemini driver probes fake-agy login --status for tierless Vertex ADC and writes a priced turn", { timeout: 15_000 }, async t => {
  const state = join(home, "fake-agy-state.json");
  writeFileSync(state, JSON.stringify({ vertex: true }));
  t.after(() => rmSync(state, { force: true }));
  const cwd = realpathSync(tempDir("gemini-vertex-"));
  const id = SDK_SESSION_ID_PREFIX + "agy-vertex";
  const registry = new Registry();
  registry.registerSdkSession({ id, agent: "gemini", name: "Gemini", cwd });
  const handle = await geminiSdk.launch({
    cwd, stateHome: home, prompt: "hello", model: "gemini-4-neon-high", effort: null,
    permissionMode: null, mcp: null, extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null,
  });
  t.after(() => handle.stop());
  for await (const event of handle.events) {
    registry.applyDriverEvent(id, event);
    if (event.kind === "turn_done") {
      assert.equal(event.failure, undefined);
      assert.ok(event.usage);
      break;
    }
  }
  const invocations = join(home, "agy");
  const commands = readdirSync(invocations).map(file => JSON.parse(readFileSync(join(invocations, file), "utf8")));
  assert.deepEqual(commands.filter(c => c.cwd === cwd && c.argv[0] === "login").map(c => c.argv), [["login", "--status"]]);
  const key = registry.getSession(id)?.agentSessionId;
  assert.ok(key);
  const rows = openDb().prepare("SELECT writer, cost_basis, cost_known, cost_usd FROM usage_ledger WHERE note_key = ?").all(key);
  // fake-agy reports 1,200 input, 200 cached and 40 output tokens at Neon's standard rates.
  const expected = (1200 * 3 + 200 * 0.15 + 40 * 15) / 1_000_000;
  assert.deepEqual(rows.map(row => ({ ...row })), [{
    writer: "driver", cost_basis: "api-equivalent", cost_known: 1, cost_usd: expected,
  }]);
});

test("Google quota, API key, Vertex and unknown logins preserve driver attribution and tokens", async () => {
  for (const [index, [tier, status, basis]] of ([
    ["g1-pro-tier", "", "quota-only"], ["oauth-personal", "", "quota-only"], ["oauth-business", "", "quota-only"],
    [undefined, google, "quota-only"], [undefined, apiKey, "api-equivalent"], [undefined, vertex, "api-equivalent"],
    ["unexpected", "", "unpriced"], [undefined, "", "unpriced"],
  ] as const).entries()) {
    const registry = new Registry();
    const key = `agy-${tier ?? index}`;
    const id = SDK_SESSION_ID_PREFIX + key;
    const modelId = "gemini-4-neon-high";
    registry.registerSdkSession({ id, agent: "gemini", name: "gemini", cwd: "/repo" });
    registry.applyDriverEvent(id, { kind: "bound", agentSessionId: key, transcriptPath: null, modelId, pid: null });
    const billing = await agyBilling(tier ? { id: tier } : undefined, async () => agyLoginBilling(login(status)));
    const usage = usageFrom(AGY_RESPONSE, modelId, `${key}:step-3`, billing);
    registry.applyDriverEvent(id, { kind: "turn_done", usage });
    registry.applyDriverEvent(id, { kind: "turn_done", usage });
    const cost = sessionCostFor(key)!;
    const priced = basis === "api-equivalent";
    assert.equal(cost.basis, basis, key);
    assert.equal(cost.costUsd, priced ? 0.0165 : null);
    assert.equal(cost.input + cost.output + cost.cacheRead + cost.cacheWrite, 6100);
    const rows = openDb().prepare("SELECT writer, cost_known, cost_usd, cost_basis, pricing_version FROM usage_ledger WHERE note_key = ?").all(key);
    assert.deepEqual(rows.map(row => ({ ...row })), [{
      writer: "driver", cost_known: Number(priced), cost_usd: priced ? 0.0165 : 0,
      cost_basis: basis, pricing_version: priced ? GEMINI_PRICE_VERSION : "",
    }]);
  }
});

test("usageFrom reconciles GenAI-inclusive cached input on gemini-4-hydrogen-xhigh without 20x cost inflation", () => {
  // 200k prompt with 190k cached + 1k visible output + 4k thoughts = 205k totalTokens.
  const usage = usageFrom(
    {
      stopReason: "end_turn",
      usage: {
        inputTokens: 200_000,
        cachedReadTokens: 190_000,
        cachedWriteTokens: 0,
        outputTokens: 1_000,
        thoughtTokens: 4_000,
        totalTokens: 205_000,
      },
    },
    "gemini-4-hydrogen-xhigh",
    "agy-hydrogen:step-1",
    "api",
  );
  assert.ok(usage);
  assert.equal(usage.input, 10_000);
  assert.equal(usage.cacheRead, 190_000);
  assert.equal(usage.output, 5_000);
  assert.equal(usage.reasoningOutput, 4_000);
  // 10k * $1.50/M + 190k * $0.075/M + 5k * $7.50/M = $0.015 + $0.01425 + $0.0375 = $0.06675.
  const expected = (10_000 * 1.5 + 190_000 * 0.075 + 5_000 * 7.5) / 1_000_000;
  assert.ok(Math.abs(usage.costUsd! - expected) < 1e-12);
});

test("quota-only Gemini turns retain fleet tokens without poisoning fleet dollar totals, while unpriced rows still do", () => {
  const registry = new Registry();
  const baseTs = Date.now() + 10_000_000;
  const paidKey = "agy-fleet-paid";
  const quotaKey = "agy-fleet-quota";
  const unpricedKey = "agy-fleet-unpriced";
  for (const key of [paidKey, quotaKey, unpricedKey]) {
    const id = SDK_SESSION_ID_PREFIX + key;
    registry.registerSdkSession({ id, agent: "gemini", name: key, cwd: "/repo" });
    registry.applyDriverEvent(id, { kind: "bound", agentSessionId: key, transcriptPath: null, modelId: "gemini-4-hydrogen-xhigh", pid: null });
  }
  const beforeQuota = Date.now() + 1;
  // Insert rows cleanly inside a dedicated timestamp window after prior tests.
  const db = openDb();
  const quotaTurn = usageFrom(AGY_RESPONSE, "gemini-4-hydrogen-xhigh", `${quotaKey}:1`, "quota-only");
  registry.applyDriverEvent(SDK_SESSION_ID_PREFIX + quotaKey, { kind: "turn_done", usage: quotaTurn });
  // Move the real driver-recorded quota-only row into the isolated window to verify end-to-end persistence.
  db.prepare("UPDATE usage_ledger SET ts = ? WHERE note_key = ?").run(baseTs, quotaKey);
  assert.ok(baseTs > beforeQuota);
  assert.equal(fleetEstimatedCostSince(baseTs), 0);
  assert.equal(fleetTokensSince(baseTs), 6100);

  // Add a priced API-key Gemini turn in the same window -> fleet reports the exact API dollar total.
  const paidTurn = usageFrom(
    { stopReason: "end_turn", usage: { inputTokens: 100_000, cachedReadTokens: 200_000, cachedWriteTokens: 0, outputTokens: 10_000, thoughtTokens: 0, totalTokens: 310_000 } },
    "gemini-4-hydrogen-xhigh",
    `${paidKey}:1`,
    "api",
  );
  registry.applyDriverEvent(SDK_SESSION_ID_PREFIX + paidKey, { kind: "turn_done", usage: paidTurn });
  db.prepare("UPDATE usage_ledger SET ts = ? WHERE note_key = ?").run(baseTs + 10, paidKey);
  const paidCost = estimateGeminiCostUsd("gemini-4-hydrogen-xhigh", { input: 100_000, cacheRead: 200_000, output: 10_000 })!;
  assert.ok(Math.abs(fleetEstimatedCostSince(baseTs)! - paidCost) < 1e-9);
  assert.equal(fleetTokensSince(baseTs), 316_100);

  // Adding a genuinely unpriced row in the same window still marks fleet cost unknown (null).
  const unpricedTurn = usageFrom(
    { stopReason: "end_turn", usage: { inputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 50, thoughtTokens: 0, totalTokens: 150 } },
    "claude-sonnet-5-5-medium",
    `${unpricedKey}:1`,
    "api",
  );
  registry.applyDriverEvent(SDK_SESSION_ID_PREFIX + unpricedKey, { kind: "turn_done", usage: unpricedTurn });
  db.prepare("UPDATE usage_ledger SET ts = ? WHERE note_key = ?").run(baseTs + 20, unpricedKey);
  assert.equal(fleetEstimatedCostSince(baseTs), null);
  assert.equal(fleetTokensSince(baseTs), 316_250);
});
