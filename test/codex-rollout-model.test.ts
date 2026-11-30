// A bounded tail must never turn an older model in the rollout head into the current one.
import assert from "node:assert/strict";
import fs, { appendFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { readRolloutMeta, retainRolloutMeta } from "../src/server/harness/codex/rollout.ts";
import { codexTranscript } from "../src/server/harness/codex/transcript.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const turn = (model: string, effort: string, timestamp: string) =>
  JSON.stringify({ type: "turn_context", timestamp, payload: { model, effort } }) + "\n";
const output = JSON.stringify({ type: "response_item", payload: { text: "x".repeat(300_000) } }) + "\n";
const tokens = JSON.stringify({ type: "event_msg", payload: {
  type: "token_count", info: { last_token_usage: { total_tokens: 100 }, model_context_window: 1000 },
} }) + "\n";

for (const [older, newer] of [
  ["gpt-5.6-sol", "gpt-6.1-sol"],
  ["gpt-5.6-terra", "gpt-6.1-terra"],
  ["custom-model-old", "custom-model-new"],
]) {
  for (const warm of [false, true]) {
    test(`${warm ? "warm" : "cold"} rollout reads keep ${newer} when its turn leaves the tail`, (t) => {
      const dir = tempDir("codex-model-");
      t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
      const path = join(dir, "rollout.jsonl");
      writeFileSync(path, turn(older!, "medium", "2026-10-28T10:00:00Z") + output);
      if (warm) assert.equal(readRolloutMeta(path)?.modelId, older);
      // The change and a large tool result arrive between polls. Neither the bounded
      // head nor the bounded tail contains the newest turn_context.
      appendFileSync(path, turn(newer!, "high", "2026-10-28T11:00:00Z") + output + tokens);
      const meta = readRolloutMeta(path);
      assert.equal(meta?.modelId, newer);
      assert.equal(meta?.thinkingLevel, "high");
      assert.equal(meta?.effortRevision, "2026-10-28T11:00:00Z");
      assert.equal(meta?.contextPct, 10);
    });
  }
}

test("bound rollout paths keep verified model evidence through the poller's retention pass", (t) => {
  const dir = tempDir("codex-bound-model-");
  t.after(() => { codexTranscript.retain!(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  const session = mkSession({ id: "sdk:bound-model", agent: "codex", runtime: "sdk",
    cwd: dir, agentSessionId: "bound-thread", transcriptPath: path });
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id: "bound-thread", cwd: dir } }) + "\n" +
    turn("gpt-6.1-sol", "high", "latest"));
  // Grow past the cold-read budget in small, fully observed increments. The SDK
  // binding must retain its cache just as a discovered terminal binding does.
  for (let i = 0; i < 30; i++) {
    expectBound();
    appendFileSync(path, output + output + tokens);
  }
  expectBound();
  function expectBound(): void {
    assert.equal(codexTranscript.locate(session), path);
    assert.equal(codexTranscript.passiveRead(path).meta?.modelId, "gpt-6.1-sol");
    codexTranscript.retain!(new Set([session.id]));
  }
});

test("rollout replacement, truncation, and disappearance cannot reuse another file's model", (t) => {
  const dir = tempDir("codex-replaced-model-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  writeFileSync(path, turn("gpt-6.1-sol", "high", "old") + output);
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-6.1-sol");
  writeFileSync(join(dir, "replacement"), turn("gpt-6.1-terra", "low", "new") + output + output + tokens);
  renameSync(join(dir, "replacement"), path);
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-6.1-terra");
  writeFileSync(path, tokens);
  assert.equal(readRolloutMeta(path)?.modelId, null);
  rmSync(path);
  assert.equal(readRolloutMeta(path), null);
});

test("a split turn record is retried, and an explicit move to an older model is respected", (t) => {
  const dir = tempDir("codex-split-model-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  const next = turn("gpt-5.6-sol", "low", "new");
  writeFileSync(path, turn("gpt-6.1-sol", "high", "old") + next.slice(0, -5));
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-6.1-sol");
  appendFileSync(path, next.slice(-5) + output + tokens);
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-5.6-sol");
});

test("an in-place rewrite with unchanged size invalidates the cached model", (t) => {
  const dir = tempDir("codex-rewritten-model-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  writeFileSync(path, turn("gpt-5.6-sol", "high", "old") + output + tokens);
  utimesSync(path, 1, 1);
  const before = statSync(path);
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-5.6-sol");
  // Keep the new turn outside the initial tail, so a stale cache would hide it.
  writeFileSync(path, turn("gpt-6.1-sol", "high", "new") + output + tokens);
  utimesSync(path, 2, 2);
  const after = statSync(path);
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  assert.notEqual(after.mtimeMs, before.mtimeMs);
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-6.1-sol");
});

test("a growing in-place rewrite invalidates a cached turn even when the head and old tail match", (t) => {
  const dir = tempDir("codex-growing-rewrite-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  // Preserve both end windows; only the previously observed turn in the middle changes.
  const prefix = output;
  writeFileSync(path, prefix + turn("gpt-5.6-sol", "high", "old") + output + tokens);
  utimesSync(path, 1, 1);
  const before = statSync(path);
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-5.6-sol");
  writeFileSync(path, prefix + turn("gpt-6.1-sol", "high", "new") + output + tokens + tokens);
  utimesSync(path, 2, 2);
  const after = statSync(path);
  assert.equal(after.ino, before.ino);
  assert.ok(after.size > before.size);
  const meta = readRolloutMeta(path);
  assert.equal(meta?.modelId, "gpt-6.1-sol");
  assert.equal(meta?.effortRevision, "new");
  assert.equal(meta?.contextPct, 10);
  const reads = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  try {
    appendFileSync(path, tokens);
    assert.equal(readRolloutMeta(path)?.modelId, "gpt-6.1-sol");
    const bytesRead = reads.mock.calls.reduce((sum, call) => sum + call.result!, 0);
    const limit = 128 * 1024 + Buffer.byteLength(turn("gpt-6.1-sol", "high", "new")) + 1;
    t.diagnostic(`Verified model append: ${bytesRead} bytes read`);
    assert.ok(bytesRead > 0 && bytesRead <= limit, "an ordinary append reads only the tail and retained turn record");
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test("the latest turn is confirmed only while its record boundary fits within the 16 MiB scan ceiling", (t) => {
  const dir = tempDir("codex-scan-boundary-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const scanBytes = 16 * 1024 * 1024;
  const prefix = turn("gpt-5.6-sol", "medium", "old") + output;
  const latest = turn("gpt-6.1-sol", "high", "new");
  const emptyOutput = JSON.stringify({ type: "response_item", payload: { text: "" } }) + "\n";
  for (const offset of [-1, 0, 1]) {
    const path = join(dir, `rollout-${offset}.jsonl`);
    // Include the preceding newline in the budget: without it, even valid JSON
    // at the window's first byte cannot prove that it starts a complete record.
    const padding = scanBytes + offset - Buffer.byteLength("\n" + latest + emptyOutput + tokens);
    const paddedOutput = JSON.stringify({ type: "response_item", payload: { text: "x".repeat(padding) } }) + "\n";
    writeFileSync(path, prefix + latest + paddedOutput + tokens);
    const boundaryDistance = statSync(path).size - (Buffer.byteLength(prefix) - 1);
    assert.equal(boundaryDistance, scanBytes + offset, "fixture places the leading newline at the exact byte boundary");
    const meta = readRolloutMeta(path);
    assert.equal(meta?.modelId, offset <= 0 ? "gpt-6.1-sol" : null, `record boundary ${boundaryDistance} bytes from EOF`);
    assert.equal(meta?.thinkingLevel, offset <= 0 ? "high" : null);
    assert.equal(meta?.effortRevision, offset <= 0 ? "new" : null);
    assert.equal(meta?.contextPct, 10, "tail counters remain readable even when the model is unconfirmed");
    t.diagnostic(`Record boundary ${boundaryDistance} bytes from EOF: ${meta?.modelId ?? "unconfirmed"}`);
  }
});

test("an unobserved gap beyond the scan budget stays unknown without rescanning history on each append", (t) => {
  const dir = tempDir("codex-bounded-model-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  writeFileSync(path, turn("gpt-5.6-sol", "medium", "old"));
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-5.6-sol");
  appendFileSync(path, turn("gpt-6.1-sol", "high", "new") + output.repeat(60) + tokens);
  assert.equal(readRolloutMeta(path)?.modelId, null);
  assert.equal(readRolloutMeta(path)?.modelId, null, "unchanged unreadable history stays unknown");
  // Observe actual file I/O rather than elapsed time: small appends should only
  // read the live tail, even when the cached model is unknown.
  const reads = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 3; i++) {
      reads.mock.resetCalls();
      appendFileSync(path, tokens);
      assert.equal(readRolloutMeta(path)?.modelId, null);
      const bytesRead = reads.mock.calls.reduce((sum, call) => sum + call.result!, 0);
      t.diagnostic(`Unknown-model append ${i + 1}: ${bytesRead} bytes read`);
      assert.ok(bytesRead > 0 && bytesRead <= 128 * 1024, `small append read ${bytesRead} bytes`);
    }
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  const next = turn("gpt-6.1-terra", "medium", "newest");
  appendFileSync(path, next.slice(0, -5));
  assert.equal(readRolloutMeta(path)?.modelId, null);
  appendFileSync(path, next.slice(-5) + output + tokens);
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-6.1-terra");
});

test("an unfinished record beyond the scan budget retains progress across chunked appends", (t) => {
  const dir = tempDir("codex-unfinished-model-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  writeFileSync(path, turn("gpt-5.6-sol", "medium", "old"));
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-5.6-sol");
  appendFileSync(path, '{"type":"response_item","payload":{"text":"' + "x".repeat(17 * 1024 * 1024));
  assert.equal(readRolloutMeta(path), null);
  const reads = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  try {
    // Grow past one whole tail to prove each poll advances, rather than merely
    // retaining the boundary from the first over-budget scan.
    for (let i = 0; i < 4; i++) {
      reads.mock.resetCalls();
      appendFileSync(path, "x".repeat(64 * 1024));
      assert.equal(readRolloutMeta(path), null);
      const bytesRead = reads.mock.calls.reduce((sum, call) => sum + call.result!, 0);
      t.diagnostic(`Unfinished oversized record append ${i + 1}: ${bytesRead} bytes read`);
      assert.ok(bytesRead > 0 && bytesRead <= 128 * 1024, `unfinished append read ${bytesRead} bytes`);
    }
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  appendFileSync(path, '"}}\n' + turn("gpt-6.1-sol", "high", "new") + output + tokens);
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-6.1-sol");
});

test("a newline outside the tail preserves a split turn's retry boundary", (t) => {
  const dir = tempDir("codex-large-split-model-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  // The initial scan cannot establish a model, but it can locate the start of
  // this incomplete turn. Its padding pushes that newline outside the live tail.
  writeFileSync(path, output.repeat(60) + '{"type":"turn_context","payload":{"padding":"' + "x".repeat(300_000));
  assert.equal(readRolloutMeta(path), null);
  assert.equal(readRolloutMeta(path), null, "unchanged reads retain the pending turn boundary");
  const reads = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  try {
    appendFileSync(path, "x");
    assert.equal(readRolloutMeta(path), null);
    const bytesRead = reads.mock.calls.reduce((sum, call) => sum + call.result!, 0);
    t.diagnostic(`Unfinished turn within scan budget: ${bytesRead} bytes read`);
    assert.ok(bytesRead > 0 && bytesRead <= 1024 * 1024, `split turn append read ${bytesRead} bytes`);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  // A valid final record without a newline must still be parsed on completion.
  appendFileSync(path, '","model":"gpt-6.1-terra","effort":"high"}}');
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-6.1-terra");
  appendFileSync(path, "\n" + output + tokens);
  assert.equal(readRolloutMeta(path)?.modelId, "gpt-6.1-terra");
});

// Issue #1841: a resident's last iteration ended in large tool results, so the 128 KiB
// tail holds no `token_count`. Nothing writes a fresh one until another turn runs, and a
// resident that cannot read its context will not start that turn.
const reading = (tokensUsed: number, window: number) => JSON.stringify({ type: "event_msg", payload: {
  type: "token_count", info: { last_token_usage: { total_tokens: tokensUsed }, model_context_window: window },
} }) + "\n";
const toolResult = (kb: number) =>
  JSON.stringify({ type: "event_msg", payload: { type: "item_completed", text: "r".repeat(kb * 1024) } }) + "\n";

for (const warm of [false, true]) {
  test(`${warm ? "warm" : "cold"} reads keep the context reading when tool results push it out of the tail`, (t) => {
    const dir = tempDir("codex-context-tail-");
    t.after(() => { codexTranscript.retain!(new Set()); rmSync(dir, { recursive: true, force: true }); });
    const path = join(dir, "rollout.jsonl");
    writeFileSync(path, turn("gpt-6.1-sol", "high", "latest") + toolResult(10) + reading(167_000, 475_000));
    if (warm) assert.equal(readRolloutMeta(path)?.contextPct, 35);
    appendFileSync(path, toolResult(46) + toolResult(66) + toolResult(40));
    assert.ok(statSync(path).size - Buffer.byteLength(turn("gpt-6.1-sol", "high", "latest") + toolResult(10)) > 128 * 1024,
      "fixture keeps every token_count outside the tail");
    const passive = codexTranscript.passiveRead(path);
    assert.equal(passive.meta?.modelId, "gpt-6.1-sol");
    assert.equal(passive.meta?.contextTokens, 167_000);
    assert.equal(passive.meta?.contextWindow, 475_000);
    assert.equal(passive.meta?.contextPct, 35);
  });
}

test("a retained context reading is reused across appends by reading only the tail and its source records", (t) => {
  const dir = tempDir("codex-context-retained-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  const latest = turn("gpt-6.1-sol", "high", "latest");
  const record = reading(167_000, 475_000);
  writeFileSync(path, latest + record + toolResult(200));
  assert.equal(readRolloutMeta(path)?.contextPct, 35);
  const reads = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 3; i++) {
      reads.mock.resetCalls();
      appendFileSync(path, toolResult(60));
      assert.equal(readRolloutMeta(path)?.contextPct, 35);
      const bytesRead = reads.mock.calls.reduce((sum, call) => sum + call.result!, 0);
      const limit = 128 * 1024 + Buffer.byteLength(latest) + Buffer.byteLength(record) + 2;
      t.diagnostic(`Retained reading append ${i + 1}: ${bytesRead} bytes read`);
      assert.ok(bytesRead > 0 && bytesRead <= limit, `append read ${bytesRead} bytes`);
    }
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  // A newer reading, in or out of the tail, replaces the retained one.
  appendFileSync(path, reading(47_500, 475_000) + toolResult(200));
  assert.equal(readRolloutMeta(path)?.contextPct, 10);
  appendFileSync(path, reading(95_000, 475_000));
  assert.equal(readRolloutMeta(path)?.contextPct, 20);
});

test("an in-place rewrite of the retained token_count invalidates the cached context reading", (t) => {
  const dir = tempDir("codex-context-rewrite-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  const prefix = turn("gpt-6.1-sol", "high", "latest");
  writeFileSync(path, prefix + reading(167_000, 475_000) + toolResult(200));
  utimesSync(path, 1, 1);
  const before = statSync(path);
  assert.equal(readRolloutMeta(path)?.contextPct, 35);
  // Same-length record, so every other byte offset and both end windows still match.
  writeFileSync(path, prefix + reading(237_500, 475_000) + toolResult(200) + toolResult(1));
  utimesSync(path, 2, 2);
  const after = statSync(path);
  assert.equal(after.ino, before.ino);
  assert.ok(after.size > before.size);
  assert.equal(readRolloutMeta(path)?.contextPct, 50);
});

test("a token_count beyond the 16 MiB scan ceiling leaves the context reading unknown", (t) => {
  const dir = tempDir("codex-context-ceiling-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, "rollout.jsonl");
  const latest = turn("gpt-6.1-sol", "high", "latest");
  writeFileSync(path, reading(167_000, 475_000) + latest + toolResult(17 * 1024));
  const meta = readRolloutMeta(path);
  assert.equal(meta?.contextPct ?? null, null);
  assert.equal(meta?.contextTokens ?? null, null);
  // The unknown result is retained: a small append does not rescan history.
  const reads = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  try {
    appendFileSync(path, toolResult(1));
    assert.equal(readRolloutMeta(path)?.contextPct ?? null, null);
    const bytesRead = reads.mock.calls.reduce((sum, call) => sum + call.result!, 0);
    t.diagnostic(`Unknown reading append: ${bytesRead} bytes read`);
    assert.ok(bytesRead > 0 && bytesRead <= 128 * 1024, `append read ${bytesRead} bytes`);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  appendFileSync(path, reading(47_500, 475_000));
  assert.equal(readRolloutMeta(path)?.contextPct, 10);
});

for (const warm of [false, true]) {
  test(`${warm ? "warm" : "cold"} reads find the newest token_count several megabytes behind the tail`, (t) => {
    const dir = tempDir("codex-context-megabytes-");
    t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
    const path = join(dir, "rollout.jsonl");
    // Like the reported rollout: many populated readings, the newest at about 35%,
    // then an iteration of list payloads that leaves megabytes without one.
    let history = turn("gpt-6.1-sol", "high", "latest");
    for (let i = 1; i <= 100; i++) history += toolResult(4) + reading(1_500 * i, 475_000);
    writeFileSync(path, history + reading(167_000, 475_000));
    if (warm) assert.equal(readRolloutMeta(path)?.contextPct, 35);
    const gap = toolResult(66).repeat(60);
    appendFileSync(path, gap);
    t.diagnostic(`Newest token_count is ${Buffer.byteLength(gap)} bytes before EOF`);
    assert.ok(Buffer.byteLength(gap) > 3 * 1024 * 1024, "fixture places the reading several megabytes back");
    const meta = readRolloutMeta(path);
    assert.equal(meta?.contextTokens, 167_000);
    assert.equal(meta?.contextWindow, 475_000);
    assert.equal(meta?.contextPct, 35);
  });
}

test("the newest token_count is read only while its record boundary fits within the 16 MiB scan ceiling", (t) => {
  const dir = tempDir("codex-context-boundary-");
  t.after(() => { retainRolloutMeta(new Set()); rmSync(dir, { recursive: true, force: true }); });
  const scanBytes = 16 * 1024 * 1024;
  // An older reading sits beyond the ceiling in every case; it must never stand in for the newest.
  const prefix = reading(237_500, 475_000) + toolResult(1);
  const record = reading(167_000, 475_000);
  const latest = turn("gpt-6.1-sol", "high", "latest");
  const emptyOutput = JSON.stringify({ type: "response_item", payload: { text: "" } }) + "\n";
  for (const offset of [-1, 0, 1]) {
    const path = join(dir, `rollout-${offset}.jsonl`);
    // Include the preceding newline in the budget, as the model boundary test does.
    const padding = scanBytes + offset - Buffer.byteLength("\n" + record + emptyOutput + latest);
    const paddedOutput = JSON.stringify({ type: "response_item", payload: { text: "x".repeat(padding) } }) + "\n";
    writeFileSync(path, prefix + record + paddedOutput + latest);
    const boundaryDistance = statSync(path).size - (Buffer.byteLength(prefix) - 1);
    assert.equal(boundaryDistance, scanBytes + offset, "fixture places the leading newline at the exact byte boundary");
    const meta = readRolloutMeta(path);
    assert.equal(meta?.modelId, "gpt-6.1-sol", "the turn in the tail stays readable either way");
    assert.equal(meta?.contextPct, offset <= 0 ? 35 : null, `record boundary ${boundaryDistance} bytes from EOF`);
    assert.equal(meta?.contextTokens, offset <= 0 ? 167_000 : null);
    t.diagnostic(`token_count boundary ${boundaryDistance} bytes from EOF: ${meta?.contextPct ?? "unknown"}`);
  }
});
