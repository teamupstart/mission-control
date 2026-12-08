import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { geminiUsage, geminiUsageEvent } from "../src/server/harness/gemini/usage.ts";
import { estimateGeminiApiUsage } from "../src/server/harness/gemini/pricing.ts";
import { usageFrom } from "../src/server/harness/gemini/sdk.ts";
import { HARNESSES } from "../src/server/harness/index.ts";
import { COST_UNSUPPORTED } from "../src/shared/cost.ts";
import type { UsageCursor } from "../src/server/harness/types.ts";
import { tempDir } from "./temp-root.mjs";

// The Gemini chat recording as `@google/gemini-cli@0.72.1` writes it: line one is the
// conversation's metadata, each model response a `type: "gemini"` record, and a response is
// appended again under the same id whenever it changes. Fixtures only - no `~/.gemini` is read.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HEADER = JSON.stringify({ sessionId: "conv-1", projectHash: "abc", startTime: "2026-12-08T10:00:00.000Z" });

function chat(contents: string): string {
  const dir = tempDir("gemini-usage-");
  dirs.push(dir);
  const path = join(dir, "session-2026-12-08T10-00-conv1.jsonl");
  writeFileSync(path, contents);
  return path;
}

function response(id: string, tokens: Record<string, number>, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id,
    timestamp: "2026-12-08T10:01:00.000Z",
    type: "gemini",
    content: "done",
    model: "gemini-2.5-pro",
    tokens,
    ...over,
  });
}

const FRESH: UsageCursor = { offset: 0, modelId: null, discardPartial: false, fileId: null };
const MB = 1024 * 1024;

test("a response's tokens become one request: cached reads split out, tool prompt billed as input", () => {
  const { event } = geminiUsageEvent(
    response("m1", { input: 1000, output: 100, cached: 200, thoughts: 20, tool: 50, total: 1170 }),
    null,
  );
  assert.deepEqual(event, {
    identity: "m1",
    ts: Date.parse("2026-12-08T10:01:00.000Z"),
    modelId: "gemini-2.5-pro",
    querySource: "main",
    input: 850,
    output: 120,
    cacheRead: 200,
    cacheWrite: 0,
    reasoningOutput: 20,
    vendorCostUsd: null,
  });
  const priced = estimateGeminiApiUsage(event!);
  assert.ok(priced);
  // 850 x $1.25 + 200 x $0.125 + 120 x $10, per million.
  assert.ok(Math.abs(priced.costUsd - 0.0022875) < 1e-12, String(priced.costUsd));
  assert.equal(priced.pricingModel, "gemini-2.5-pro");
});

test("a prompt over 200k tokens is priced at the long-context rate", () => {
  const { event } = geminiUsageEvent(response("m1", { input: 250_000, output: 1000 }), null);
  // 250k x $1.25 x 2 + 1k x $10 x 1.5, per million.
  assert.ok(Math.abs(estimateGeminiApiUsage(event!)!.costUsd - 0.64) < 1e-12);
});

test("an unpriced model is recorded with its tokens and no price", () => {
  const { event } = geminiUsageEvent(response("m1", { input: 10, output: 5 }, { model: "gemini-unknown-9" }), null);
  assert.equal(event?.input, 10);
  assert.equal(estimateGeminiApiUsage(event!), null);
});

test("records that are not a model response, or that cannot be read, are not requests", () => {
  for (const raw of [
    JSON.stringify({ id: "u1", timestamp: "2026-12-08T10:01:00.000Z", type: "user", content: "hi" }),
    JSON.stringify({ $set: { lastUpdated: "2026-12-08T10:02:00.000Z" } }),
    response("m1", { input: -1, output: 5 }),
    response("m1", { input: 10, output: 5, cached: 20 }),
    response("", { input: 10, output: 5 }),
    response("m1", { input: 10, output: 5 }, { timestamp: "not a time" }),
    "{not json",
  ]) {
    assert.equal(geminiUsageEvent(raw, "gemini-2.5-pro").event, null, raw);
  }
});

test("a response appended again under its id is one request, within a read and across reads", () => {
  const path = chat(`${HEADER}\n`);
  appendFileSync(path, `${response("m1", { input: 100, output: 10 })}\n${response("m1", { input: 100, output: 12 })}\n`);
  const first = geminiUsage.read(path, FRESH, MB);
  assert.equal(first.sourceId, "conv-1");
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0]!.output, 12, "the last copy is the most complete");
  // The next copy arrives in a later read under the same identity: the ledger's conflict key
  // (note, model, source, identity) keeps one row for it.
  appendFileSync(path, `${response("m1", { input: 100, output: 12 })}\n`);
  const second = geminiUsage.read(path, first.cursor, MB);
  assert.deepEqual(second.events.map((e) => e.identity), ["m1"]);
});

test("a partial trailing line waits for its newline, and the cursor resumes after it", () => {
  const path = chat(`${HEADER}\n`);
  const line = response("m1", { input: 100, output: 10 });
  appendFileSync(path, line.slice(0, 20));
  const partial = geminiUsage.read(path, FRESH, MB);
  assert.deepEqual(partial.events, []);
  appendFileSync(path, `${line.slice(20)}\n${response("m2", { input: 5, output: 1 })}\n`);
  const whole = geminiUsage.read(path, partial.cursor, MB);
  assert.deepEqual(whole.events.map((e) => e.identity), ["m1", "m2"]);
  assert.deepEqual(geminiUsage.read(path, whole.cursor, MB).events, []);
});

test("a replaced chat file resets the cursor instead of reading from a stale offset", () => {
  const path = chat(`${HEADER}\n${response("m1", { input: 100, output: 10 })}\n`);
  const first = geminiUsage.read(path, FRESH, MB);
  assert.equal(first.events.length, 1);
  const replacement = `${path}.new`;
  writeFileSync(replacement, `${HEADER}\n${response("m9", { input: 1, output: 1 })}\n`);
  renameSync(replacement, path);
  const after = geminiUsage.read(path, first.cursor, MB);
  assert.equal(after.reset, true);
  assert.deepEqual(after.events, []);
  assert.equal(after.cursor.fileId, first.cursor.fileId, "a rejected generation never replaces the durable cursor");
  // The poller answers a reset by reading the new generation from the start.
  const reread = geminiUsage.read(path, FRESH, MB);
  assert.deepEqual(reread.events.map((e) => e.identity), ["m9"]);
});

test("a file whose first line is not a Gemini chat header is not read as one", () => {
  const path = chat(`${response("m1", { input: 100, output: 10 })}\n`);
  const read = geminiUsage.read(path, FRESH, MB);
  assert.equal(read.sourceId, null);
  assert.deepEqual(read.events, []);
});

test("the chat file is the one ledger writer: the SDK chip carries no turn or per-model split", () => {
  assert.equal(HARNESSES.gemini.usage, geminiUsage);
  assert.equal(COST_UNSUPPORTED.gemini, null);
  const chip = usageFrom(
    { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } as never,
    "gemini-2.5-pro",
  );
  assert.ok(chip);
  // `sdk-cost-single-count` routes an SDK usage with a turn id or per-model rows into the
  // ledger. Neither is set here, so the supervisor never writes a second Gemini row.
  assert.equal("turnId" in chip, false);
  assert.equal("models" in chip, false);
});
