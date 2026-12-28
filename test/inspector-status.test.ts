import assert from "node:assert/strict";
import test from "node:test";
import { inspectorChipView } from "../src/web/components/session-bits.tsx";
import type { InspectorSummary } from "../src/shared/types.ts";

const reviewed: InspectorSummary = {
  prKey: "owner/repo#1", url: "https://github.com/owner/repo/pull/1", mode: "live",
  open: 0, postedOpen: 0, round: 1, lastReviewedAt: 1, failed: false,
  reviewedHeadSha: "a".repeat(40), observedHeadSha: "a".repeat(40), cleanReviewHeadSha: null,
};

test("zero open findings is pending until a clean review is confirmed for the observed head", () => {
  const pending = inspectorChipView(reviewed)!;
  assert.equal(pending.mark, "…");
  assert.match(pending.title, /no open findings at aaaaaaaa.*Final clean review pending/);
  const published = inspectorChipView({ ...reviewed, cleanReviewHeadSha: reviewed.reviewedHeadSha })!;
  assert.equal(published.mark, "✓");
  assert.match(published.title, /Workflow completion is separate/);
  const stale = inspectorChipView({ ...reviewed, cleanReviewHeadSha: reviewed.reviewedHeadSha, observedHeadSha: "b".repeat(40) })!;
  assert.equal(stale.mark, "…");
  assert.match(stale.title, /current PR commit/);
});

test("a dry-run conclusion never claims publication", () => {
  const dry = inspectorChipView({ ...reviewed, mode: "dry-run" })!;
  assert.equal(dry.mark, "✓");
  assert.equal(dry.tone, "insp-clean");
  assert.equal(dry.dry, true);
  assert.match(dry.title, /dry run - nothing was posted/);
  assert.doesNotMatch(dry.title, /Final clean review published/);
});

for (const [name, heads] of [
  ["stale", { observedHeadSha: "b".repeat(40) }],
  ["missing reviewed head", { reviewedHeadSha: null }],
  ["missing observed head", { observedHeadSha: null }],
] as const) {
  test(`a dry-run review with ${name} evidence stays pending`, () => {
    const view = inspectorChipView({ ...reviewed, mode: "dry-run", ...heads })!;
    assert.equal(view.mark, "…");
    assert.equal(view.tone, "insp-queued");
    assert.equal(view.dry, true);
    assert.match(view.title, /dry run - nothing was posted/);
    assert.match(view.title, /Waiting for the current PR commit to be reviewed/);
    assert.doesNotMatch(view.title, /Final clean review published/);
  });
}

test("a head matched to a passed local review reads as reviewed locally, in either posture", () => {
  const head = "c".repeat(40);
  for (const mode of ["live", "dry-run"] as const) {
    const view = inspectorChipView({ ...reviewed, mode, round: 0, reviewedHeadSha: head, observedHeadSha: head,
      localReviewHeadSha: head })!;
    assert.equal(view.mark, "✓");
    assert.equal(view.tone, "insp-clean");
    assert.match(view.title, /^GitHub Inspector: reviewed locally before the pull request opened, at cccccccc\./);
    assert.match(view.title, /No GitHub review ran and nothing was posted/);
  }
  // A later head is not the reviewed one: the chip falls back to the GitHub state.
  const moved = inspectorChipView({ ...reviewed, round: 0, observedHeadSha: "e".repeat(40), localReviewHeadSha: head })!;
  assert.doesNotMatch(moved.title, /reviewed locally/);
  assert.equal(moved.tone, "insp-queued");
});

test("GET Inspector status projects cached Local Inspector readiness without prompting or exposing credentials", async t => {
  const { join } = await import("node:path");
  const { writeFileSync } = await import("node:fs");
  const { tempDir } = await import("./temp-root.mjs");
  const { Registry } = await import("../src/server/registry.ts");
  const { ReviewManager } = await import("../src/server/reviews.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { QueueManager } = await import("../src/server/queue.ts");
  const { buildApp } = await import("../src/server/routes.ts");
  const { HarnessModelCatalogService } = await import("../src/server/harness/model-catalog-service.ts");
  const { setLlmConfig } = await import("../src/server/llm/config.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { setInspectorConfig, recordGeminiAuthFailure, recordGeminiAuthVerified, geminiSdkCredentialDigest } =
    await import("../src/server/inspector/config.ts");
  const registry = new Registry();
  const modelCatalogs = new HarnessModelCatalogService();
  const cached = t.mock.method(modelCatalogs, "cachedModelIds", () => [] as string[]);
  const discover = t.mock.method(modelCatalogs, "getCatalogs");
  const app = buildApp({
    registry, modelCatalogs, reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry), queues: new QueueManager(registry),
  });
  const key = "fixture-key-never-exposed";
  const digest = geminiSdkCredentialDigest({ kind: "api-key", apiKey: key });
  const check = async (
    transport: string | null, status: string, authState: string, blocksExecution: boolean, note?: RegExp,
  ) => {
    const res = await app.request("/api/inspector/status", { headers: { host: "127.0.0.1" } });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(!body.includes(key) && !body.includes(digest));
    const c = JSON.parse(body).localReviewCapability;
    assert.deepEqual([c.transport, c.status, c.authState, c.blocksExecution],
      [transport, status, authState, blocksExecution], body);
    if (note) assert.match([c.message, c.detail].join(" "), note);
    else assert.deepEqual([c.message, c.detail], [null, null]);
  };
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
  for (const runner of ["claude", "codex"] as const) {
    setInspectorConfig({ runner });
    await check(null, "ready", "not_applicable", false);
  }

  setInspectorConfig({ runner: "gemini", model: "gemini-2.5-pro" });
  setLlmConfig({ geminiTransport: "sdk" });
  delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
  delete process.env.GOOGLE_API_KEY;
  delete process.env.GEMINI_API_KEY;
  await check("sdk", "unavailable", "missing", true, /GEMINI_API_KEY/);
  process.env.GEMINI_API_KEY = key;
  await check("sdk", "ready", "unverified", false, /first Local Inspector review/);
  recordGeminiAuthFailure("sdk", "authentication", `Credentials rejected: ${key}`, digest);
  await check("sdk", "unavailable", "missing", false, /Retrying a review/);
  recordGeminiAuthVerified("sdk", digest);
  await check("sdk", "ready", "verified", false);

  setLlmConfig({ geminiTransport: "headless" });
  const dir = tempDir("inspector-status-");
  process.env.MISSION_AGY_BIN = join(dir, "missing");
  await check("headless", "unavailable", "missing", true, /requires the Antigravity CLI/);
  for (const version of ["1.5.25", "1.6.1"]) {
    const path = join(dir, version);
    writeFileSync(path, `#!/bin/sh\n[ "$1" = --version ] || exit 1\necho ${version}\n`, { mode: 0o755 });
    process.env.MISSION_AGY_BIN = path;
    if (version === "1.5.25") await check("headless", "unavailable", "not_applicable", true, /agy update/);
  }
  await check("headless", "warning", "unverified", false, /not a shipped/);
  setInspectorConfig({ model: "gemini-4-neon" });
  await check("headless", "warning", "unverified", false, /not yet cached/);
  cached.mock.mockImplementation(() => ["gemini-4-carbon"]);
  await check("headless", "warning", "unverified", false, /does not offer/);
  cached.mock.mockImplementation(() => ["gemini-4-neon"]);
  await check("headless", "ready", "unverified", false, /verify sign-in/);
  recordGeminiAuthFailure("headless", "signed-out", "Signed out");
  await check("headless", "unavailable", "missing", false, /agy acp --login/);
  recordGeminiAuthVerified("headless");
  await check("headless", "ready", "verified", false);
  setLlmConfig({ geminiTransport: "sdk" });
  await check("sdk", "ready", "unverified", false, /first Local Inspector review/);
  assert.equal(discover.mock.callCount(), 0);
});
