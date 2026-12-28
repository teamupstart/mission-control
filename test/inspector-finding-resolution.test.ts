import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Registry } from "../src/server/registry.ts";
import type { InspectorComment } from "../src/shared/types.ts";
import type { GrantInspectorReviews } from "../src/shared/protocol.ts";
import type { InspectorStartOptions } from "../src/server/inspector/worker.ts";
import type { RouteDeps } from "../src/server/routes.ts";
import { tempDir } from "./temp-root.mjs";

// Drive the real Inspector loop through fake `gh` and Claude binaries. Environment
// overrides must be installed before importing the worker: its runner and poll interval
// are resolved at module load.
const temp = tempDir("mission-inspector-resolution-");
const binDir = join(temp, "bin");
const statePath = join(temp, "github-state.json");
const reviewCountPath = join(temp, "review-count.txt");
const claudePath = join(binDir, "claude");
const ghPath = join(binDir, "gh");
const project = fileURLToPath(new URL("..", import.meta.url));

mkdirSync(binDir, { recursive: true });
process.env.MISSION_HOME = join(temp, "state");
process.env.MISSION_CLAUDE_BIN = claudePath;
process.env.MISSION_INSPECTOR_POLL_MS = "25";
process.env.FAKE_GITHUB_STATE = statePath;
process.env.FAKE_REVIEW_COUNT_PATH = reviewCountPath;
process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
// The executable locator ranks per-user tool shims (asdf, mise, volta, ~/.local/bin) ahead of the
// inherited PATH, so a machine with a real `gh` there would win over the fake above. Name it.
process.env.MISSION_GH_BIN = ghPath;

// One fake for both jobs. The reply prompt ends with a line the review prompt never
// carries, which is what tells the two apart without the test reaching into either.
writeFileSync(
  claudePath,
  `#!/usr/bin/env node
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", async () => {
  const prompt = Buffer.concat(chunks).toString("utf8");
  if (prompt.includes('"resolved": true | false')) {
    const answer = {
      reply: process.env.FAKE_REPLY || "Dropping the finding.",
      resolved: process.env.FAKE_REPLY_RESOLVED === "1",
    };
    process.stdout.write(JSON.stringify({ result: JSON.stringify(answer) }));
    return;
  }
  const fs = require("node:fs");
  const countPath = process.env.FAKE_REVIEW_COUNT_PATH;
  const count = Number(fs.readFileSync(countPath, "utf8")) + 1;
  fs.writeFileSync(countPath, String(count));
  const releasePath = process.env.FAKE_RELEASE_REVIEW_PATH;
  while (releasePath && !fs.existsSync(releasePath)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (process.env.FAKE_MOVE_DURING_REVIEW) {
    const statePath = process.env.FAKE_GITHUB_STATE;
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    Object.assign(state, JSON.parse(process.env.FAKE_MOVE_DURING_REVIEW));
    fs.writeFileSync(statePath + ".move", JSON.stringify(state));
    fs.renameSync(statePath + ".move", statePath);
  }
  const verdict = {
    summary: "Nothing else to flag.",
    findings: count === 1 ? JSON.parse(process.env.FAKE_FIRST_FINDINGS || "[]") : [],
    resolved: JSON.parse(process.env.FAKE_RESOLVED || "[]"),
  };
  process.stdout.write(JSON.stringify({ result: JSON.stringify(verdict) }));
});
`,
);
chmodSync(claudePath, 0o755);

const { configureClaudeRunnerTransport } = await import("../src/server/llm/claude.ts");
const restoreTransport = configureClaudeRunnerTransport(() => "print");

writeFileSync(
  ghPath,
  `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const statePath = process.env.FAKE_GITHUB_STATE;
const load = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
// Written through a temp file in the same directory and renamed, never in place.
// The test polls this file every 20ms while this process is writing it, and a plain
// writeFileSync truncates before it writes - so a poll landing in that window reads
// "" and dies on JSON.parse. A rename is atomic: a reader sees the whole old file or
// the whole new one. Observed as a node 26 CI failure on an unrelated pull request.
const save = (state) => {
  const tmp = statePath + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
};

if (args[0] === "api" && args[1] === "user") {
  if (load().unknownLogin) process.exit(1);
  process.stdout.write("operator\\n");
} else if (args.includes("graphql")) {
  const query = args.find((arg) => arg.startsWith("query=")) || "";
  const state = load();
  if (query.includes("resolveReviewThread")) {
    if (state.failResolves > 0) {
      state.failResolves -= 1;
      state.actions.push("resolve failed");
      save(state);
      process.stderr.write("transient resolution failure");
      process.exit(1);
    }
    state.threadResolved = true;
    state.actions.push("resolved thread T_1");
    save(state);
    const releasePath = process.env.FAKE_RELEASE_RESOLUTION_PATH;
    if (releasePath) {
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(releasePath)) Atomics.wait(pause, 0, 0, 10);
    }
    process.stdout.write(JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } }));
  } else {
    if (query.includes("reviewThreads")) {
      state.sweeps += 1;
      save(state);
    } else if (state.unknownRefs) process.exit(1);
    const threads = state.threadBody ? [{
      id: "T_1",
      isResolved: state.threadResolved,
      path: "src/example.ts",
      comments: { nodes: state.threadComments }
    }] : [];
    process.stdout.write(JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            state: state.prState,
            headRefOid: state.headSha,
            headRefName: "feature",
            baseRefName: state.baseRefName,
            baseRefOid: state.baseSha,
            repository: { defaultBranchRef: { name: "main" } },
            isDraft: false,
            title: "Inspector finding resolution",
            body: "Exercise the route out of an open finding.",
            createdAt: "2020-01-01T00:00:00Z",
            mergeable: "MERGEABLE",
            reviewDecision: null,
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
            reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false, endCursor: null } },
            reviews: {
              nodes: state.reviews,
              pageInfo: { hasPreviousPage: false, startCursor: null }
            }
          }
        }
      }
    }));
  }
} else if (args.includes("--method") && args.includes("POST") && args.some((a) => /replies$/.test(a))) {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    const state = load();
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    state.replies.push(payload.body);
    state.actions.push("posted reply");
    save(state);
    process.stdout.write("{}");
  });
} else if (args.includes("--method") && args.includes("POST") && args.some((a) => /\\/reviews$/.test(a))) {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    const state = load();
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    state.posts.push(payload);
    state.reviews.push({ body: payload.body, author: { login: "operator" }, commit: { oid: payload.commit_id } });
    state.actions.push("accepted review for " + payload.commit_id);
    const lostResponse = state.loseReviewResponse;
    state.loseReviewResponse = false;
    save(state);
    if (lostResponse) process.exit(1);
    process.stdout.write("{}");
  });
} else if (args.some((a) => /\\/merge$/.test(a))) {
  const state = load();
  state.actions.push("MERGED");
  state.merged = true;
  save(state);
  process.stdout.write("{}");
} else if (args.some((arg) => /repos\\/mission\\/control\\/pulls\\/\\d+$/.test(arg))) {
  if (process.env.FAKE_EMPTY_DIFF === "1") process.exit(0);
  process.stdout.write([
    "diff --git a/src/example.ts b/src/example.ts",
    "--- a/src/example.ts",
    "+++ b/src/example.ts",
    "@@ -1 +1 @@",
    "-export const value = 1;",
    "+export const value = 2;",
    ""
  ].join("\\n"));
} else {
  process.stderr.write("unexpected fake gh invocation: " + JSON.stringify(args));
  process.exit(2);
}
`,
);
chmodSync(ghPath, 0o755);

const {
  closeDb,
  openDb,
  getInspectorPr,
  loadInspectorComments,
  resolveInspectorFindings,
  updateInspectorPr,
  upsertInspectorComment,
  upgradeDatabaseToCurrentSchema,
} = await import("../src/server/db.ts");
const { applyFeatureFlagIntent, reloadFeatureFlags } = await import("../src/server/feature-flags/index.ts");
const { INSPECTOR_REVIEW_RECOVERY_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { setShippingConfig } = await import("../src/server/shipping/config.ts");
const { adoptPr, finalInspectionObservation, startInspector } = await import("../src/server/inspector/worker.ts");
const { fingerprint, formatMarker } = await import("../src/server/inspector/marker.ts");
const { findingPublication } = await import("../src/shared/inspector-findings.ts");
const { resetAuthenticatedLogin } = await import("../src/server/inspector/github.ts");
const { INSPECTOR_LIMITS } = await import("../src/shared/inspector.ts");

interface FakeComment {
  databaseId: number;
  body: string;
  createdAt: string;
  author: { login: string };
}

interface FakeGithubState {
  headSha: string;
  prState: "OPEN" | "CLOSED" | "MERGED";
  baseRefName: string;
  baseSha: string;
  unknownLogin?: boolean;
  unknownRefs?: boolean;
  loseReviewResponse?: boolean;
  threadBody: string | null;
  threadComments: FakeComment[];
  threadResolved: boolean;
  failResolves?: number;
  merged: boolean;
  sweeps: number;
  reviews: { body: string; author: { login: string }; commit: { oid: string } }[];
  posts: { commit_id: string; body: string }[];
  replies: string[];
  actions: string[];
}

function writeGithubState(state: Partial<FakeGithubState>): void {
  const full: FakeGithubState = {
    headSha: "head-fixed",
    prState: "OPEN",
    baseRefName: "main",
    baseSha: "a".repeat(40),
    threadBody: null,
    threadComments: [],
    threadResolved: false,
    merged: false,
    sweeps: 0,
    reviews: [],
    posts: [],
    replies: [],
    actions: [],
    ...state,
  };
  // Atomic for the same reason the fake's own writer is: the Inspector loop may already be
  // running and reading this file when a case re-seeds it.
  const tmp = `${statePath}.seed.tmp`;
  writeFileSync(tmp, JSON.stringify(full, null, 2));
  renameSync(tmp, statePath);
}

function readGithubState(): FakeGithubState {
  return JSON.parse(readFileSync(statePath, "utf8")) as FakeGithubState;
}

let stopAtSweepEnd: (() => void) | null = null;
function registryStub(inspectionUpdated?: Registry["inspectionUpdated"]): Registry {
  return {
    onPrOpened: () => () => {},
    onPipelineRun: () => () => {},
    inspectionUpdated,
    refreshInspections: () => { stopAtSweepEnd?.(); },
    snapshot: () => ({ sessions: [] }),
  } as unknown as Registry;
}

async function waitFor(description: string, predicate: () => boolean): Promise<void> {
  // This is a hang ceiling, not a performance assertion. Every sweep spawns fake `gh` and model
  // processes, and the retry scenarios need several sweeps: on a host running more than one full
  // suite (load averages above 50 were measured) 30 s was reached by a loop that was still
  // progressing. A genuine hang still fails here, just later.
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${description}`);
}

/**
 * Stop the loop and wait for any tick already in flight to finish.
 *
 * `startInspector`'s stop clears the timer; it does not await a tick that is mid-`gh`.
 * Without this the next test's `beforeEach` wipes the tables under that tick, which sees
 * an empty ledger, counts zero open findings, and MERGES - a false green produced by the
 * harness rather than by the code under test.
 */
async function stopAndSettle(stop: () => void): Promise<void> {
  await new Promise<void>((resolve) => {
    stopAtSweepEnd = () => { stop(); stopAtSweepEnd = null; resolve(); };
  });
}

async function runOneSweep(options?: InspectorStartOptions, inspectionUpdated?: Registry["inspectionUpdated"]): Promise<void> {
  let stop = () => {};
  const finished = new Promise<void>((resolve) => {
    stopAtSweepEnd = () => { stop(); stopAtSweepEnd = null; resolve(); };
  });
  stop = startInspector(registryStub(inspectionUpdated), options);
  await finished;
}

function adopt(number: number): string {
  const key = `mission/control#${number}`;
  assert.equal(
    adoptPr(
      `https://github.com/mission/control/pull/${number}`,
      { sessionId: null, cwd: project, repoRoot: project },
      "hook",
      Date.now(),
    ),
    true,
  );
  return key;
}

/** A PR whose head has ALREADY been reviewed live, carrying one open finding. */
function seedReviewedPr(key: string, fingerprint: string, over: Partial<InspectorComment> = {}): void {
  updateInspectorPr(
    key,
    { headSha: "head-fixed", reviewPosture: "live", round: 5, lastReviewedAt: Date.now() },
    Date.now(),
  );
  upsertInspectorComment({
    id: "finding-1",
    prKey: key,
    fingerprint,
    path: "src/example.ts",
    line: 1,
    title: "Prior issue",
    body: "The finding the author has since fixed.",
    severity: "major",
    round: 4,
    status: "open",
    replies: 0,
    answeredCommentId: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  });
}

function armConsent(): void {
  setInspectorConfig({
    enabled: true,
    mode: "live",
    repoAllowlist: [project],
    maxCommentsPerRound: 8,
  });
  setShippingConfig({
    autoMerge: true,
    codeRabbitAutoResolve: false,
    soakMinutes: 0,
    repoAllowlist: [project],
  });
}

beforeEach(() => {
  openDb().exec("DELETE FROM inspector_review_grants; DELETE FROM inspector_prs; DELETE FROM inspector_comments; DELETE FROM app_config");
  reloadFeatureFlags();
  resetAuthenticatedLogin();
  delete process.env.FAKE_RESOLVED;
  delete process.env.FAKE_REPLY;
  delete process.env.FAKE_FIRST_FINDINGS;
  delete process.env.FAKE_EMPTY_DIFF;
  delete process.env.FAKE_MOVE_DURING_REVIEW;
  writeFileSync(reviewCountPath, "0");
});

for (const reason of ["over-cap", "off-diff"] as const) {
  test(`an incomplete ${reason} review recovers on the same commit after its retained findings resolve`, async () => {
    const finding = { path: "src/example.ts", line: 1, title: "Retained finding", body: "Needs attention", severity: "major" };
    process.env.FAKE_FIRST_FINDINGS = JSON.stringify(reason === "over-cap"
      ? [finding, { ...finding, title: "Finding over the cap" }]
      : [{ ...finding, path: "outside-the-diff.ts" }]);
    writeGithubState({});
    setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: [project], maxCommentsPerRound: 1 });
    setShippingConfig({ autoMerge: false, codeRabbitAutoResolve: false });
    const key = adopt(601);
    await runOneSweep();
    assert.equal(getInspectorPr(key)?.reviewComplete, false, "the first verdict really loses a finding");
    assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
    const retained = loadInspectorComments(key);
    assert.equal(retained.length, reason === "over-cap" ? 1 : 0);
    for (const row of retained) upsertInspectorComment({ ...row, status: "resolved" });

    // A stopped/restarted loop sees persisted incomplete provenance on an unchanged head.
    await runOneSweep();
    assert.equal(getInspectorPr(key)?.reviewComplete, true);
    assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, "head-fixed");
    assert.equal(getInspectorPr(key)?.round, 2);
    assert.equal(readFileSync(reviewCountPath, "utf8"), "2");
    const published = readGithubState().posts.length;
    assert.equal(published, reason === "over-cap" ? 2 : 1);
    await runOneSweep();
    assert.equal(readFileSync(reviewCountPath, "utf8"), "2", "completed provenance reuses the review");
    assert.equal(readGithubState().posts.length, published, "publication stays idempotent");
  });
}

test("an incomplete same-commit review still respects the review-round limit", async () => {
  writeGithubState({});
  armConsent();
  const key = adopt(602);
  updateInspectorPr(key, { headSha: "head-fixed", reviewPosture: "live", reviewComplete: false,
    round: INSPECTOR_LIMITS.maxRounds }, Date.now());
  await runOneSweep();
  assert.match(getInspectorPr(key)?.lastError ?? "", /stopped after .* rounds/);
  assert.equal(readFileSync(reviewCountPath, "utf8"), "0");
  assert.equal(readGithubState().posts.length, 0);
  assert.equal(readGithubState().merged, false, "incomplete provenance cannot ship before recovery");
});

const recoveryPath = "/api/inspector/review-allowance";
const operatorHeaders = { host: "127.0.0.1:7317", "content-type": "application/json" };
const recoveryApp = buildApp({ registry: registryStub(), reviews: {}, tasks: {}, queues: {} } as RouteDeps);
const headA = "1".repeat(40);
const headB = "2".repeat(40);
const headC = "3".repeat(40);
const headD = "4".repeat(40);

function requestFor(prKey: string, expectedHeadSha = headA): GrantInspectorReviews {
  return { prKey, expectedHeadSha, requestId: randomUUID(), additionalReviews: 2, reason: "Review the repair" };
}

async function grantReviews(body: GrantInspectorReviews, headers: Record<string, string> = {}): Promise<Response> {
  return recoveryApp.request(recoveryPath, { method: "POST", headers: { ...operatorHeaders, ...headers }, body: JSON.stringify(body) });
}

async function allowance(prKey: string) {
  const res = await recoveryApp.request(`${recoveryPath}?pr=${encodeURIComponent(prKey)}`, { headers: operatorHeaders });
  assert.equal(res.status, 200);
  return res.json() as Promise<NonNullable<ReturnType<typeof import("../src/server/inspector/review-allowance.ts").inspectorReviewAllowance>>>;
}

function enableRecovery(enabled = true): void {
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: INSPECTOR_REVIEW_RECOVERY_FLAG_ID, enabled }).ok);
}

function seedExhausted(key: string): void {
  updateInspectorPr(key, { round: 100, headSha: "prior-head", reviewPosture: "live", reviewComplete: true }, Date.now());
}

test("the real worker stops at 100, spends only the granted reviews on fresh heads, then stops at 102", async (t) => {
  writeGithubState({ headSha: headA });
  armConsent();
  enableRecovery();
  const options: InspectorStartOptions = { workflowGate: () => "spent" };
  const key = adopt(610);
  const other = adopt(611);
  seedExhausted(other);
  updateInspectorPr(key, { round: 99, headSha: "prior-head", reviewPosture: "live" }, Date.now());
  const db = openDb();
  db.exec("DROP TABLE inspector_review_grants; PRAGMA user_version = 71");
  upgradeDatabaseToCurrentSchema(db);
  assert.equal((await allowance(key)).completedReviews, 99, "upgrading legacy state preserves its cumulative count");
  assert.equal((await grantReviews(requestFor(key))).status, 409);
  await runOneSweep(options);
  assert.equal(getInspectorPr(key)?.round, 100);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, headA);
  assert.equal(readFileSync(reviewCountPath, "utf8"), "1");

  writeGithubState({ ...readGithubState(), headSha: headB });
  await runOneSweep(options);
  assert.equal(getInspectorPr(key)?.observedHeadSha, headB);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, headA);
  assert.match(getInspectorPr(key)?.lastError ?? "", /stopped after 100 rounds/);
  assert.equal(readFileSync(reviewCountPath, "utf8"), "1");
  assert.equal(readGithubState().posts.length, 1);
  assert.equal((await allowance(key)).exhausted, true);
  t.diagnostic(`exhausted before the grant: ${JSON.stringify(await allowance(key))}`);

  const input = requestFor(key, headB);
  t.diagnostic(`operator request: POST ${recoveryPath} ${JSON.stringify(input)}`);
  // Lose the first response and retry concurrently. The only winner owns the same durable receipt.
  const before = getInspectorPr(key);
  const [first, second] = await Promise.all([grantReviews(input), grantReviews(input)]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const receipts = [await first.json(), await second.json()];
  assert.deepEqual(receipts.map(r => r.idempotent).sort(), [false, true]);
  assert.deepEqual(receipts[0].grant, receipts[1].grant);
  assert.equal(receipts[0].grant.grantedBy, "operator");
  t.diagnostic(`operator response: ${first.status} ${JSON.stringify(receipts[0])}`);
  assert.equal(getInspectorPr(key)?.headSha, before?.headSha);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, before?.cleanReviewHeadSha);
  assert.equal(getInspectorPr(key)?.mergeBlock, before?.mergeBlock);
  assert.equal((await allowance(key)).remainingReviews, 2);
  t.diagnostic(`allowance after the grant: ${JSON.stringify(await allowance(key))}`);
  assert.equal((await allowance(other)).limit, 100);
  assert.equal(readFileSync(reviewCountPath, "utf8"), "1", "a grant never runs the worker");
  assert.equal((await grantReviews({ ...input, additionalReviews: 1 })).status, 409);
  assert.equal((await grantReviews({ ...input, prKey: other })).status, 409);

  closeDb();
  assert.deepEqual((await allowance(key)).grant, receipts[0].grant);
  writeGithubState({ ...readGithubState(), headSha: headC });
  let duringSweep: Promise<Response> | undefined;
  await runOneSweep(options, (prKey, observed) => {
    if (prKey === key && observed === headC) duringSweep ??= grantReviews(input);
  });
  assert.ok(duringSweep);
  assert.deepEqual(await (await duringSweep).json(), { grant: receipts[0].grant, idempotent: true });
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, headC);
  assert.equal(getInspectorPr(key)?.round, 101);
  assert.equal((await allowance(key)).remainingReviews, 1);
  t.diagnostic(`the real worker spent one granted review on a fresh head: round ${getInspectorPr(key)?.round}, remaining ${(await allowance(key)).remainingReviews}`);
  assert.equal((await grantReviews(requestFor(key, headC))).status, 409);

  await runOneSweep(options);
  assert.equal(getInspectorPr(key)?.mergeBlock, "workflow-gate-spent");
  assert.equal(getInspectorPr(key)?.round, 101, "the same completed head does not use another slot");
  assert.equal(readGithubState().merged, false);
  writeGithubState({ ...readGithubState(), headSha: headD, loseReviewResponse: true });
  await runOneSweep(options);
  assert.equal(getInspectorPr(key)?.round, 102);
  assert.equal((await allowance(key)).remainingReviews, 0);
  t.diagnostic(`the real worker spent the second granted review: round ${getInspectorPr(key)?.round}, remaining ${(await allowance(key)).remainingReviews}`);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null, "GitHub's lost response is still unconfirmed");
  assert.ok(getInspectorPr(key)?.nextAttemptAt);
  // Make the pending retry due in the fixture. The real worker must reconcile the marker.
  updateInspectorPr(key, { nextAttemptAt: null }, Date.now());
  await runOneSweep(options);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, headD);
  assert.equal(getInspectorPr(key)?.round, 102);

  const nextHead = "5".repeat(40);
  writeGithubState({ ...readGithubState(), headSha: nextHead });
  await runOneSweep(options);
  assert.equal(getInspectorPr(key)?.observedHeadSha, nextHead);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, headD);
  assert.match(getInspectorPr(key)?.lastError ?? "", /stopped after 102 rounds/);
  assert.equal(getInspectorPr(other)?.round, 100);
  assert.equal(getInspectorPr(other)?.cleanReviewHeadSha, null);
  assert.equal(readFileSync(reviewCountPath, "utf8"), "3");
  assert.deepEqual(readGithubState().posts.map(post => post.commit_id), [headA, headC, headD]);
  assert.match(readGithubState().posts[2]!.body, /round 102/i);
  assert.equal(readGithubState().merged, false);
  assert.equal((await grantReviews(requestFor(key, nextHead))).status, 409);
});

test("the operator route refuses invalid, unauthorized, unconsented and stale grants without mutation", async (t) => {
  writeGithubState({ headSha: headA });
  armConsent();
  const key = adopt(612);
  seedExhausted(key);
  const input = requestFor(key);
  const before = getInspectorPr(key);
  // Default-on: only an operator's explicit off refuses the route.
  enableRecovery(false);
  const refused = await grantReviews(input);
  assert.equal(refused.status, 404, "an explicit off refuses the grant");
  t.diagnostic(`explicit off: POST ${recoveryPath} answered ${refused.status} ${await refused.text()}`);
  enableRecovery();
  for (const additionalReviews of [-1, 0, 1.5, 11]) {
    assert.equal((await grantReviews({ ...input, additionalReviews })).status, 400);
  }
  assert.equal((await grantReviews({ ...input, prKey: "mission/control#999" })).status, 404);
  assert.equal((await grantReviews({ ...input, expectedHeadSha: headB })).status, 409);
  for (const [header, value] of [
    ["x-harness-token", "machine-token"], ["x-mission-operation-actor", "agent"],
    ["origin", "https://foreign.example"], ["host", "foreign.example"], ["content-type", "text/plain"],
  ] as const) {
    assert.equal((await grantReviews(input, { [header]: value })).status, 403);
  }
  for (const cfg of [{ enabled: false }, { enabled: true, mode: "dry-run" as const }, { mode: "live" as const, repoAllowlist: [] }]) {
    setInspectorConfig(cfg);
    assert.equal((await grantReviews(input)).status, 409);
  }
  armConsent();
  writeGithubState({ headSha: headA, unknownRefs: true });
  assert.equal((await grantReviews(input)).status, 502);
  for (const prState of ["CLOSED", "MERGED"] as const) {
    writeGithubState({ headSha: headA, prState });
    assert.equal((await grantReviews(input)).status, 409);
  }
  resetAuthenticatedLogin();
  writeGithubState({ headSha: headA, unknownLogin: true });
  assert.equal((await grantReviews(input)).status, 502);
  assert.equal((await allowance(key)).grant, null);
  assert.deepEqual(getInspectorPr(key), before);
  assert.equal(readFileSync(reviewCountPath, "utf8"), "0");
  assert.deepEqual(readGithubState().posts, []);
  writeGithubState({ headSha: headA, prState: "CLOSED" });
  await runOneSweep();
  assert.equal(getInspectorPr(key)?.state, "closed");
  assert.equal((await grantReviews(input)).status, 409, "the worker-retired row stays closed");
});

test("a granted slot waits for live consent and survives head or base movement during the real review", async () => {
  writeGithubState({ headSha: headA });
  armConsent();
  enableRecovery();
  const key = adopt(613);
  seedReviewedPr(key, "dc436b4e2f", { round: 97, replies: 2 });
  seedExhausted(key);
  const findings = loadInspectorComments(key);
  const input = { ...requestFor(key), additionalReviews: 1 };
  assert.equal((await grantReviews(input)).status, 200);
  assert.deepEqual(loadInspectorComments(key), findings);
  enableRecovery(false);
  await runOneSweep();
  enableRecovery();
  setInspectorConfig({ mode: "dry-run" });
  await runOneSweep();
  assert.equal(readFileSync(reviewCountPath, "utf8"), "0");
  assert.equal(getInspectorPr(key)?.round, 100);

  armConsent();
  for (const move of [{ headSha: headB }, { baseSha: "b".repeat(40) }]) {
    process.env.FAKE_MOVE_DURING_REVIEW = JSON.stringify(move);
    await runOneSweep();
    assert.equal(getInspectorPr(key)?.round, 100);
    assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
    assert.deepEqual(loadInspectorComments(key), findings);
  }
  delete process.env.FAKE_MOVE_DURING_REVIEW;
  await runOneSweep();
  assert.equal(readFileSync(reviewCountPath, "utf8"), "3");
  assert.equal(getInspectorPr(key)?.headSha, headB);
  assert.equal(getInspectorPr(key)?.reviewedBaseSha, "b".repeat(40));
  assert.equal(getInspectorPr(key)?.round, 101);
  assert.deepEqual(loadInspectorComments(key), findings, "an empty verdict does not adjudicate the earlier finding");
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
  assert.deepEqual(readGithubState().posts, []);
});

test("the real worker discards a recovered verdict when Live consent is withdrawn during the model call", async () => {
  writeGithubState({ headSha: headA });
  armConsent();
  enableRecovery();
  const key = adopt(615);
  seedExhausted(key);
  assert.equal((await grantReviews({ ...requestFor(key), additionalReviews: 1 })).status, 200);
  const releasePath = join(temp, "release-consent-review");
  process.env.FAKE_RELEASE_REVIEW_PATH = releasePath;
  const sweep = runOneSweep();
  try {
    await waitFor("the recovered review model call to start", () => readFileSync(reviewCountPath, "utf8") === "1");
    setInspectorConfig({ mode: "dry-run" });
  } finally {
    writeFileSync(releasePath, "");
    delete process.env.FAKE_RELEASE_REVIEW_PATH;
    await sweep;
  }
  assert.equal(getInspectorPr(key)?.observedHeadSha, headA);
  assert.equal(getInspectorPr(key)?.headSha, "prior-head");
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
  assert.equal((await allowance(key)).remainingReviews, 1);
  assert.deepEqual(loadInspectorComments(key), []);
  assert.deepEqual(readGithubState().posts, []);
});

test("the real worker abandons a recovered review when Live consent is withdrawn during thread resolution", async () => {
  const fingerprint = "dc436b4e2f";
  const marker = formatMarker({ id: "finding-1", fingerprint, round: 4 });
  writeGithubState({
    headSha: headA, threadBody: marker,
    threadComments: [{ databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z", author: { login: "operator" } }],
  });
  armConsent();
  enableRecovery();
  const key = adopt(619);
  seedReviewedPr(key, fingerprint);
  seedExhausted(key);
  assert.equal((await grantReviews({ ...requestFor(key), additionalReviews: 1 })).status, 200);
  process.env.FAKE_RESOLVED = JSON.stringify([fingerprint]);
  process.env.FAKE_FIRST_FINDINGS = JSON.stringify([
    { path: "src/example.ts", line: 1, title: "New finding", body: "Needs attention", severity: "major" },
  ]);
  const releasePath = join(temp, "release-consent-resolution");
  process.env.FAKE_RELEASE_RESOLUTION_PATH = releasePath;
  const sweep = runOneSweep();
  try {
    await waitFor("GitHub to accept the resolution while its reply is held", () => readGithubState().threadResolved);
    assert.equal(loadInspectorComments(key)[0]?.resolutionPending, true);
    setInspectorConfig({ mode: "dry-run" });
  } finally {
    writeFileSync(releasePath, "");
    delete process.env.FAKE_RELEASE_RESOLUTION_PATH;
    await sweep;
  }

  assert.deepEqual(readGithubState().posts, [], "the new finding must not be sent to GitHub");
  assert.deepEqual(readGithubState().actions, ["resolved thread T_1"]);
  assert.deepEqual(loadInspectorComments(key).map(row => [row.fingerprint, row.status, row.resolutionPending ?? false]),
    [[fingerprint, "resolved", false]]);
  assert.equal(getInspectorPr(key)?.headSha, "prior-head");
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
  assert.equal((await allowance(key)).completedReviews, 100);
  assert.equal((await allowance(key)).remainingReviews, 1);
});

test("a live Inspector sweep owns thread publication and its ledger through drain", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const prior = "dc436b4e2f";
  const marker = formatMarker({ id: "finding-1", fingerprint: prior, round: 4 });
  writeGithubState({
    headSha: headA, threadBody: marker,
    threadComments: [{ databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z", author: { login: "operator" } }],
  });
  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: [project], maxCommentsPerRound: 8 });
  setShippingConfig({ autoMerge: false, codeRabbitAutoResolve: false });
  const key = adopt(620);
  seedReviewedPr(key, prior);
  process.env.FAKE_RESOLVED = JSON.stringify([prior]);
  process.env.FAKE_FIRST_FINDINGS = JSON.stringify([
    { path: "src/example.ts", line: 1, title: "New finding", body: "Needs attention", severity: "major" },
  ]);
  const releasePath = join(temp, "release-timed-resolution");
  process.env.FAKE_RELEASE_RESOLUTION_PATH = releasePath;
  const sweep = runOneSweep();
  try {
    await waitFor("a post-model thread resolution awaiting GitHub", () => readGithubState().threadResolved);
    admitting = false;
    assert.equal(liveRun.inFlight, 1, "the sweep still owns the review after its model call ended");
    assert.equal(getInspectorPr(key)?.round, 5);
    assert.deepEqual(readGithubState().posts, []);
  } finally {
    writeFileSync(releasePath, "");
    delete process.env.FAKE_RELEASE_RESOLUTION_PATH;
    await sweep;
  }
  assert.equal(getInspectorPr(key)?.round, 6);
  assert.equal(getInspectorPr(key)?.headSha, headA);
  assert.deepEqual(readGithubState().actions, ["resolved thread T_1", `accepted review for ${headA}`]);
  assert.equal(liveRun.inFlight, 0, "publication and durable settlement released the sweep");
});

test("the real worker reports a post-model GitHub ref lookup failure and preserves the recovery slot", async () => {
  writeGithubState({ headSha: headA });
  armConsent();
  enableRecovery();
  const key = adopt(616);
  seedExhausted(key);
  assert.equal((await grantReviews({ ...requestFor(key), additionalReviews: 1 })).status, 200);
  // The fake model makes only the lightweight ref query fail as it returns its verdict.
  process.env.FAKE_MOVE_DURING_REVIEW = JSON.stringify({ unknownRefs: true });
  await runOneSweep();
  const pr = getInspectorPr(key);
  assert.ok(pr);
  assert.equal(readFileSync(reviewCountPath, "utf8"), "1");
  assert.equal(pr.observedHeadSha, headA);
  assert.equal(pr.lastError, "could not confirm the recovery review's current head and base");
  assert.ok((pr.nextAttemptAt ?? 0) > pr.updatedAt);
  assert.equal(pr.headSha, "prior-head");
  assert.equal(pr.cleanReviewHeadSha, null);
  assert.equal((await allowance(key)).remainingReviews, 1);
  assert.deepEqual(readGithubState().posts, []);
});

test("the maximum grant permits exactly ten more completed reviews and the real worker stops at 110", async () => {
  writeGithubState({ headSha: headA });
  armConsent();
  setShippingConfig({ autoMerge: false });
  enableRecovery();
  const key = adopt(617);
  seedExhausted(key);
  assert.equal((await grantReviews({ ...requestFor(key), additionalReviews: 10 })).status, 200);
  const granted = await allowance(key);
  assert.equal(granted.limit, 110);
  assert.equal(granted.remainingReviews, 10);

  const reviewedHeads = Array.from({ length: 10 }, (_, index) => (index + 1).toString(16).padStart(40, "0"));
  for (const [index, headSha] of reviewedHeads.entries()) {
    writeGithubState({ ...readGithubState(), headSha });
    await runOneSweep();
    assert.equal(getInspectorPr(key)?.round, 101 + index);
    assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, headSha);
  }

  writeGithubState({ ...readGithubState(), headSha: headB });
  await runOneSweep();
  const stopped = await allowance(key);
  assert.equal(stopped.observedHeadSha, headB);
  assert.equal(stopped.completedReviews, 110);
  assert.equal(stopped.remainingReviews, 0);
  assert.equal(stopped.exhausted, true);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, reviewedHeads.at(-1));
  assert.equal(getInspectorPr(key)?.lastError, "stopped after 110 rounds");
  assert.equal(readFileSync(reviewCountPath, "utf8"), "10");
  assert.deepEqual(readGithubState().posts.map(post => post.commit_id), reviewedHeads);
});

test("the real worker discards a recovered verdict when the PR closes during the model call", async () => {
  writeGithubState({ headSha: headA });
  armConsent();
  enableRecovery();
  const key = adopt(618);
  seedExhausted(key);
  assert.equal((await grantReviews({ ...requestFor(key), additionalReviews: 1 })).status, 200);
  // The fake model closes the PR before handing its verdict back to the worker.
  process.env.FAKE_MOVE_DURING_REVIEW = JSON.stringify({ prState: "CLOSED" });
  await runOneSweep();
  assert.equal(readGithubState().prState, "CLOSED");
  assert.equal(readFileSync(reviewCountPath, "utf8"), "1");
  assert.equal(getInspectorPr(key)?.observedState, "OPEN", "the sweep started while the PR was still open");
  assert.equal(getInspectorPr(key)?.headSha, "prior-head");
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
  assert.equal((await allowance(key)).remainingReviews, 1);
  assert.deepEqual(readGithubState().posts, []);
});

test("competing grant IDs commit one receipt and the real worker retires a closed PR with unused reviews", async () => {
  writeGithubState({ headSha: headA });
  armConsent();
  enableRecovery();
  const key = adopt(614);
  seedExhausted(key);
  const retryAt = Date.now() + 300_000;
  updateInspectorPr(key, { lastError: "temporary GitHub failure", nextAttemptAt: retryAt }, Date.now());
  const requests = [requestFor(key), { ...requestFor(key), additionalReviews: 10 }];
  const results = await Promise.all(requests.map(input => grantReviews(input)));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = requests[results.findIndex(result => result.ok)]!;
  assert.equal(getInspectorPr(key)?.nextAttemptAt, retryAt, "a grant preserves backoff unrelated to the cap");
  assert.equal((await allowance(key)).remainingReviews, winner.additionalReviews);

  writeGithubState({ headSha: headA, prState: "CLOSED" });
  await runOneSweep();
  assert.equal(getInspectorPr(key)?.state, "closed");
  assert.equal(getInspectorPr(key)?.round, 100);
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
  assert.equal(readFileSync(reviewCountPath, "utf8"), "0");
  assert.equal((await grantReviews(winner)).status, 200, "the receipt can be recovered after the PR closes");
});

test("an unreviewable live diff reports a bounded recovery wait instead of pending clean publication", async () => {
  writeGithubState({});
  process.env.FAKE_EMPTY_DIFF = "1";
  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: [project] });
  setShippingConfig({ autoMerge: false, codeRabbitAutoResolve: false });
  const key = adopt(603);
  await runOneSweep();
  assert.match(getInspectorPr(key)?.lastError ?? "", /no reviewable.*diff/i);
  assert.ok((getInspectorPr(key)?.nextAttemptAt ?? 0) > Date.now());
  assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null);
  await runOneSweep();
  assert.equal(readFileSync(reviewCountPath, "utf8"), "0");
  assert.equal(readGithubState().posts.length, 0);
});

after(() => {
  restoreTransport();
  closeDb();
  rmSync(temp, { recursive: true, force: true });
});

test("an operator can resolve a finding no review round is left to close", async () => {
  const fingerprint = "dc436b4e2f";
  const marker = formatMarker({ id: "finding-1", fingerprint, round: 4 });
  writeGithubState({
    headSha: "head-fixed",
    threadBody: marker,
    // Resolved on GitHub by hand. That alone never helped: the daemon counts its own
    // ledger, not GitHub's thread state, which is why this needed an affordance at all.
    threadResolved: true,
    threadComments: [
      { databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z", author: { login: "operator" } },
    ],
  });
  armConsent();
  const key = adopt(494);
  seedReviewedPr(key, fingerprint);

  // FIRST, the dead end itself: the head has already been reviewed, so no later round can
  // ever list this fingerprint as resolved, and the block survives every sweep.
  const stop = startInspector(registryStub());
  // Stopped on every exit: a loop left running after a failed wait keeps sweeping into
  // the next test's tables and turns one timeout into a cascade of unrelated failures.
  try {
    await waitFor("the merge gate to record a block", () => getInspectorPr(key)?.mergeBlock !== null);
    const firstSweep = readGithubState().sweeps;
    await waitFor("three more sweeps", () => readGithubState().sweeps >= firstSweep + 3);

    assert.equal(getInspectorPr(key)!.mergeBlock, "findings", "stuck on the open finding");
    assert.equal(loadInspectorComments(key)[0]!.status, "open", "and no round closes the row");
    assert.equal(readGithubState().merged, false, "so it never lands on its own");
    assert.equal(getInspectorPr(key)!.round, 5, "no further round ran - the head was reviewed");

    // THEN the operator resolves it - the same writer `/api/inspector/resolve-findings`
    // calls - while the loop keeps running, and the next sweep lands the pull request.
    assert.equal(resolveInspectorFindings(key, Date.now()), 1, "one finding closed");
    await waitFor(
      "the pull request and its durable ledger record to merge on the next sweep",
      () => readGithubState().merged && getInspectorPr(key)?.mergedAt !== null,
    );
  } finally {
    await stopAndSettle(stop);
  }

  assert.equal(loadInspectorComments(key)[0]!.status, "resolved");
  assert.notEqual(getInspectorPr(key)!.mergedAt, null, "and it merged rather than needing a human");
});

test("resolving findings does not merge over a review thread GitHub still has open", async () => {
  const fingerprint = "dc436b4e2f";
  const marker = formatMarker({ id: "finding-1", fingerprint, round: 4 });
  writeGithubState({
    headSha: "head-fixed",
    threadBody: marker,
    // The one difference from the test above: nobody resolved it on GitHub.
    threadResolved: false,
    threadComments: [
      { databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z", author: { login: "operator" } },
    ],
  });
  armConsent();
  const key = adopt(497);
  seedReviewedPr(key, fingerprint);

  const stop = startInspector(registryStub());
  // Stopped on every exit: a loop left running after a failed wait keeps sweeping into
  // the next test's tables and turns one timeout into a cascade of unrelated failures.
  try {
    await waitFor("the merge gate to record a block", () => getInspectorPr(key)?.mergeBlock !== null);
    assert.equal(resolveInspectorFindings(key, Date.now()), 1);
    const firstSweep = readGithubState().sweeps;
    await waitFor("three more sweeps", () => readGithubState().sweeps >= firstSweep + 3);
  } finally {
    await stopAndSettle(stop);
  }

  // The operator's word closes OUR ledger and nothing else. `threads` counts GitHub's own
  // unresolved review threads, so clearing findings moves the PR from one block to the
  // next rather than to merged - which is what keeps this affordance from being a bypass.
  assert.equal(loadInspectorComments(key)[0]!.status, "resolved");
  assert.equal(getInspectorPr(key)!.mergeBlock, "threads");
  assert.equal(readGithubState().merged, false, "an unresolved thread still stops the merge");
});

test("a finding the Inspector drops in conversation closes its thread, its row, and the block", async () => {
  const fingerprint = "dc436b4e2f";
  const marker = formatMarker({ id: "finding-1", fingerprint, round: 4 });
  process.env.FAKE_REPLY = "You are right - the fix covers it. Dropping the finding.";
  process.env.FAKE_REPLY_RESOLVED = "1";
  writeGithubState({
    headSha: "head-fixed",
    threadBody: marker,
    threadResolved: false,
    threadComments: [
      { databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z", author: { login: "operator" } },
      {
        databaseId: 202,
        body: "This is handled by the guard three lines up.",
        createdAt: "2026-07-23T13:00:00Z",
        author: { login: "author" },
      },
    ],
  });
  armConsent();
  const key = adopt(495);
  seedReviewedPr(key, fingerprint);

  const stop = startInspector(registryStub());
  // Stopped on every exit: a loop left running after a failed wait keeps sweeping into
  // the next test's tables and turns one timeout into a cascade of unrelated failures.
  try {
    // Every other gate in this fixture is green, so the finding was the only thing left. The
    // pull request landing on its own is the end-to-end proof the dead end is gone: this is
    // the PR that previously had to be merged by hand.
    await waitFor(
      "the pull request to merge itself and record that merge",
      () => readGithubState().merged && getInspectorPr(key)?.mergedAt !== null,
    );
  } finally {
    await stopAndSettle(stop);
  }

  const state = readGithubState();
  const row = loadInspectorComments(key)[0]!;

  // The prose is still posted verbatim - the JSON contract carries the comment, it does
  // not summarize it.
  assert.match(state.replies[0]!, /You are right - the fix covers it\. Dropping the finding\./);
  assert.equal(row.replies, 1, "the reply is stamped so the question is never answered twice");
  assert.equal(row.answeredCommentId, 202);

  // The judgment reaches the ledger, which is the whole fix.
  assert.equal(row.status, "resolved", "the finding the Inspector dropped is closed");
  assert.equal(state.threadResolved, true, "and its GitHub thread is closed too");
  // Reply first, then the thread it belongs to, and only then the merge - never a thread
  // closed without an answer, and never a merge over a thread still open.
  assert.deepEqual(state.actions, ["posted reply", "resolved thread T_1", "accepted review for head-fixed", "MERGED"]);
  assert.notEqual(getInspectorPr(key)!.mergedAt, null, "the ledger records that WE merged it");
});

test("a reply that only answers a question leaves the finding blocking the merge", async () => {
  const fingerprint = "dc436b4e2f";
  const marker = formatMarker({ id: "finding-1", fingerprint, round: 4 });
  process.env.FAKE_REPLY = "It still stands: the guard runs only on the happy path.";
  // The model did not drop it, so `resolved` is false - the fail-closed default.
  delete process.env.FAKE_REPLY_RESOLVED;
  writeGithubState({
    headSha: "head-fixed",
    threadBody: marker,
    threadResolved: false,
    threadComments: [
      { databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z", author: { login: "operator" } },
      {
        databaseId: 202,
        body: "Is this really reachable?",
        createdAt: "2026-07-23T13:00:00Z",
        author: { login: "author" },
      },
    ],
  });
  armConsent();
  const key = adopt(496);
  seedReviewedPr(key, fingerprint);

  const stop = startInspector(registryStub());
  // Stopped on every exit: a loop left running after a failed wait keeps sweeping into
  // the next test's tables and turns one timeout into a cascade of unrelated failures.
  try {
    await waitFor("the Inspector to answer the follow-up", () => readGithubState().replies.length > 0);
    const firstSweep = readGithubState().sweeps;
    await waitFor("three more sweeps", () => readGithubState().sweeps >= firstSweep + 3);
  } finally {
    await stopAndSettle(stop);
  }

  const state = readGithubState();
  const row = loadInspectorComments(key)[0]!;
  assert.equal(row.status, "open", "answering a question is not dropping the finding");
  assert.equal(state.threadResolved, false, "and the thread stays open on GitHub");
  assert.equal(getInspectorPr(key)!.mergeBlock, "findings", "so the gate still holds");
  assert.equal(state.merged, false, "an answered question must never land the pull request");
});

for (const scenario of ["reply-on-new-head", "reply-on-reviewed-head", "reply-on-author-resolved-thread", "resolution-in-review", "reply-resolution-retry", "resolution-retry"] as const) {
  test(`final clean review after finding resolution: ${scenario}`, async () => {
    const viaReview = scenario === "resolution-in-review" || scenario === "resolution-retry";
    const authorResolved = scenario === "reply-on-author-resolved-thread";
    const sameHead = scenario === "reply-on-reviewed-head" || authorResolved;
    const fingerprint = "dc436b4e2f";
    const marker = formatMarker({ id: "finding-1", fingerprint, round: 4 });
    process.env.FAKE_REPLY_RESOLVED = "1";
    process.env.FAKE_RESOLVED = JSON.stringify(viaReview ? [fingerprint] : []);
    const comments: FakeComment[] = [
      { databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z", author: { login: "operator" } },
    ];
    if (!viaReview) comments.push({
      databaseId: 202, body: "The latest push fixes this issue.",
      createdAt: "2026-07-23T13:00:00Z", author: { login: "author" },
    });
    writeGithubState({ headSha: "head-fixed", threadBody: marker, threadResolved: authorResolved, threadComments: comments,
      failResolves: scenario.endsWith("retry") ? 1 : 0 });
    setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: [project], maxCommentsPerRound: 8 });
    setShippingConfig({ autoMerge: false, codeRabbitAutoResolve: false });
    const key = adopt(501);
    seedReviewedPr(key, fingerprint);
    updateInspectorPr(key, { reviewComplete: true }, Date.now());
    if (!sameHead) updateInspectorPr(key, { headSha: "head-before-fix" }, Date.now());
    const stop = startInspector(registryStub());
    try {
      await waitFor("finding to resolve and head to be recorded", () =>
        loadInspectorComments(key)[0]?.status === "resolved" && getInspectorPr(key)?.headSha === "head-fixed");
      const firstSweep = readGithubState().sweeps;
      await waitFor("three subsequent polls", () => readGithubState().sweeps >= firstSweep + 3);
    } finally { await stopAndSettle(stop); }
    const state = readGithubState();
    const ledger = getInspectorPr(key)!;
    console.log(JSON.stringify({ scenario, threadResolved: state.threadResolved,
      findingStatus: loadInspectorComments(key)[0]?.status, reviewedHead: ledger.headSha,
      reviewRound: ledger.round, lastError: ledger.lastError,
      replies: state.replies.length, cleanReviewPosts: state.posts.length, actions: state.actions,
      pollCount: state.sweeps }));
    assert.equal(state.threadResolved, true);
    assert.equal(ledger.lastError, null);
    assert.equal(state.posts.length, 1, "every resolution path publishes exactly one final clean review");
    assert.equal(ledger.cleanReviewHeadSha, "head-fixed");
    assert.equal(ledger.round, sameHead ? 5 : 6);
    if (authorResolved) assert.deepEqual(state.actions, ["posted reply", "accepted review for head-fixed"],
      "evaluate the author reply without requiring a push or resolving the closed thread again");
    assert.equal(state.replies.length, viaReview ? 0 : 1);
    assert.equal(loadInspectorComments(key)[0]?.resolutionPending ?? false, false);
  });
}

// GitHub resolution is context, never proof that Inspector withdrew its finding.
for (const scenario of ["disagrees", "no-reply", "already-answered", "already-resolved", "reply-cap", "foreign-thread", "dry-run"] as const) {
  test(`author-resolved threads retain reply safeguards: ${scenario}`, async () => {
    const fingerprint = "dc436b4e2f";
    const marker = formatMarker({ id: "finding-1", fingerprint, round: 4 });
    process.env.FAKE_REPLY_RESOLVED = scenario === "disagrees" ? "0" : "1";
    const comments: FakeComment[] = [{
      databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z",
      author: { login: scenario === "foreign-thread" ? "someone-else" : "operator" },
    }];
    if (scenario !== "no-reply") comments.push({
      databaseId: 202, body: "This is already handled by the guard.",
      createdAt: "2026-07-23T13:00:00Z", author: { login: "author" },
    });
    writeGithubState({ threadBody: marker, threadResolved: true, threadComments: comments });
    setInspectorConfig({ enabled: true, mode: scenario === "dry-run" ? "dry-run" : "live", repoAllowlist: [project] });
    setShippingConfig({ autoMerge: false, codeRabbitAutoResolve: false });
    const key = adopt(502);
    seedReviewedPr(key, fingerprint, {
      status: scenario === "already-resolved" ? "resolved" : "open",
      answeredCommentId: scenario === "already-answered" ? 202 : null,
      replies: scenario === "reply-cap" ? 6 : 0,
    });
    updateInspectorPr(key, { reviewComplete: true }, Date.now());
    await runOneSweep();
    await runOneSweep();
    const state = readGithubState();
    assert.equal(state.replies.length, scenario === "disagrees" ? 1 : 0,
      "only a new, eligible reply on a still-open Inspector finding is evaluated, once");
    assert.equal(loadInspectorComments(key)[0]?.status, scenario === "already-resolved" ? "resolved" : "open");
    assert.equal(state.actions.includes("resolved thread T_1"), false);
    if (scenario !== "already-resolved") {
      assert.equal(getInspectorPr(key)?.cleanReviewHeadSha, null, "GitHub resolution alone cannot certify a clean review");
      assert.equal(state.posts.length, 0);
    }
  });
}
// ---- Posting state: when GitHub confirmed a finding ----
//
// `posted_at` is stamped at the two points where this build learns a finding is on GitHub,
// and carried, never cleared, everywhere else. These drive the real loop so the stamp is
// pinned at the worker's confirmation points rather than at the upsert alone.

test("an accepted live review stamps posted_at on every row it carried", async () => {
  // Three findings in one review, so a promotion loop that stamped only its first row
  // cannot pass.
  process.env.FAKE_FIRST_FINDINGS = JSON.stringify([
    { path: "src/example.ts", line: 1, title: "Posted finding", body: "Needs attention", severity: "major" },
    { path: "src/example.ts", line: 1, title: "Second posted finding", body: "Also this", severity: "minor" },
    { path: "src/example.ts", line: 1, title: "Third posted finding", body: "And this", severity: "nit" },
  ]);
  writeGithubState({});
  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: [project], maxCommentsPerRound: 8 });
  setShippingConfig({ autoMerge: false, codeRabbitAutoResolve: false });
  const key = adopt(610);
  const before = Date.now();
  await runOneSweep();
  const after = Date.now();

  assert.equal(readGithubState().posts.length, 1, "one review carried every finding and was accepted");
  const rows = loadInspectorComments(key);
  assert.deepEqual(
    rows.map((r) => r.title).sort(),
    ["Posted finding", "Second posted finding", "Third posted finding"],
  );
  for (const row of rows) {
    assert.equal(row.status, "open", `${row.title} was promoted`);
    assert.ok(row.postedAt != null && row.postedAt >= before && row.postedAt <= after,
      `${row.title}: posted_at ${row.postedAt} is the confirmation time`);
    assert.equal(row.githubUrl, null, "posted after this tick read its snapshot, so the link lands on the next tick");
    assert.equal(row.legacyPosted, null);
    assert.equal(findingPublication(row).state, "posted");
  }

  // Resolution carries it, so a posted finding still reads posted once it is closed.
  assert.equal(resolveInspectorFindings(key, Date.now()), rows.length);
  const stamped = new Map(rows.map((r) => [r.fingerprint, r.postedAt]));
  for (const resolved of loadInspectorComments(key)) {
    assert.equal(resolved.status, "resolved");
    assert.equal(resolved.postedAt, stamped.get(resolved.fingerprint));
    assert.equal(findingPublication(resolved).state, "posted");
  }
});

test("posting reconciliation stamps a row it finds published, and only that row", async () => {
  const publishedFp = "aaaaaaaaaaaa";
  const lostFp = "bbbbbbbbbbbb";
  const marker = formatMarker({ id: "finding-1", fingerprint: publishedFp, round: 1 });
  writeGithubState({
    headSha: "head-fixed",
    threadBody: marker,
    threadComments: [
      { databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z", author: { login: "operator" } },
    ],
  });
  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: [project], maxCommentsPerRound: 8 });
  setShippingConfig({ autoMerge: false, codeRabbitAutoResolve: false });
  const key = adopt(611);
  // A round whose response was lost: both rows were written in `posting` ahead of a POST,
  // on a head the next push has moved past.
  updateInspectorPr(key, { headSha: "head-old", reviewPosture: "live", round: 1, lastReviewedAt: 1 }, Date.now());
  //
  // The lost row is about a file the new head no longer changes. Reconciliation turns it back
  // into a draft, and a live round would otherwise carry that draft and post it at once (see
  // `test/inspector-drafts-after-live.test.ts`), which would hide what reconciliation alone did.
  for (const [id, fp, path, line] of [
    ["finding-1", publishedFp, "src/example.ts", 1],
    ["finding-2", lostFp, "src/no-longer-in-the-diff.ts", 3],
  ] as const) {
    upsertInspectorComment({
      id, prKey: key, fingerprint: fp, path, line, title: `Issue ${fp}`,
      body: "detail", severity: "major", round: 1, status: "posting", replies: 0,
      answeredCommentId: null, postedAt: null, createdAt: 1, updatedAt: 1,
    });
  }
  const before = Date.now();
  await runOneSweep();

  assert.equal(readFileSync(reviewCountPath, "utf8"), "1", "the new head was reviewed");
  const rows = new Map(loadInspectorComments(key).map((r) => [r.fingerprint, r]));
  const published = rows.get(publishedFp)!;
  assert.equal(published.status, "open", "its marker thread is on the pull request");
  assert.ok(published.postedAt != null && published.postedAt >= before);
  const lost = rows.get(lostFp)!;
  assert.equal(lost.status, "drafted", "no thread carries its marker, so it never posted");
  assert.equal(lost.postedAt, null);
});

test("a finding raised again carries its earlier post until a new one is confirmed", async () => {
  const title = "Retained finding";
  const fp = fingerprint("src/example.ts", title);
  const url = "https://github.com/mission/control/pull/612#discussion_r9";
  process.env.FAKE_FIRST_FINDINGS = JSON.stringify([
    { path: "src/example.ts", line: 1, title, body: "Back again", severity: "major" },
  ]);
  writeGithubState({});
  // Dry run, so the re-raise is drafted rather than posted, and nothing re-stamps it.
  setInspectorConfig({ enabled: true, mode: "dry-run", repoAllowlist: [project], maxCommentsPerRound: 8 });
  setShippingConfig({ autoMerge: false, codeRabbitAutoResolve: false });
  const key = adopt(612);
  upsertInspectorComment({
    id: "finding-1", prKey: key, fingerprint: fp, path: "src/example.ts", line: 1, title,
    body: "First time", severity: "major", round: 1, status: "resolved", replies: 1,
    answeredCommentId: 7, postedAt: 1_234, githubUrl: url, createdAt: 1, updatedAt: 1,
  });
  await runOneSweep();

  assert.equal(readGithubState().posts.length, 0, "dry run posts nothing");
  const row = loadInspectorComments(key)[0]!;
  assert.equal(row.status, "drafted");
  assert.equal(row.body, "Back again", "the row really was raised again");
  assert.equal(row.postedAt, 1_234);
  assert.equal(row.githubUrl, url);
  assert.deepEqual(findingPublication(row), {
    state: "not-posted",
    url,
    postedAt: 1_234,
    earlierPost: true,
    refusals: 0,
    reason: null,
  });
});

test("the end-of-tick observation follows whichever record is newer, with state and instant from the same side", () => {
  const fetched = { headSha: "head-fetched", state: "OPEN" as const, at: 100 };
  const ledger = (observedState: "OPEN" | "MERGED" | "CLOSED" | null, observedAt: number | null) =>
    ({ observedState, observedAt, observedHeadSha: "head-ledger" });

  // An in-tick Shipping merge: the ledger moved on after the fetched OPEN snapshot.
  assert.deepEqual(
    finalInspectionObservation(ledger("MERGED", 150), fetched, 999),
    { headSha: "head-fetched", state: "MERGED", at: 150 },
  );
  // The ledger row written from this very fetch carries the same instant, and still wins.
  assert.deepEqual(
    finalInspectionObservation(ledger("MERGED", 100), fetched, 999),
    { headSha: "head-fetched", state: "MERGED", at: 100 },
  );
  // A ledger older than the fetch must not pair its stale state with, or stamp over, the fetch.
  assert.deepEqual(
    finalInspectionObservation(ledger("MERGED", 50), fetched, 999),
    { headSha: "head-fetched", state: "OPEN", at: 100 },
  );
  // A ledger that has never recorded a sighting yields to the fetch.
  assert.deepEqual(
    finalInspectionObservation(ledger(null, null), fetched, 999),
    { headSha: "head-fetched", state: "OPEN", at: 100 },
  );
  // A tick that fetched nothing reports the ledger as it stands.
  assert.deepEqual(
    finalInspectionObservation(ledger("CLOSED", 70), null, 999),
    { headSha: "head-ledger", state: "CLOSED", at: 70 },
  );
  // Neither side observed anything: the signal carries no state and the fallback instant.
  assert.deepEqual(finalInspectionObservation(ledger(null, null), null, 999), { headSha: "head-ledger", state: null, at: 999 });
  assert.deepEqual(finalInspectionObservation(null, null, 999), { headSha: null, state: null, at: 999 });
});

test("an in-tick Shipping merge reaches the end-of-tick Inspector signal as MERGED at the ledger's instant", async () => {
  const fingerprint = "dc436b4e2f";
  const marker = formatMarker({ id: "finding-1", fingerprint, round: 4 });
  process.env.FAKE_REPLY = "You are right - the fix covers it. Dropping the finding.";
  process.env.FAKE_REPLY_RESOLVED = "1";
  writeGithubState({
    headSha: "head-fixed",
    threadBody: marker,
    threadResolved: false,
    threadComments: [
      { databaseId: 101, body: marker, createdAt: "2026-07-23T12:00:00Z", author: { login: "operator" } },
      {
        databaseId: 202,
        body: "This is handled by the guard three lines up.",
        createdAt: "2026-07-23T13:00:00Z",
        author: { login: "author" },
      },
    ],
  });
  armConsent();
  const key = adopt(496);
  seedReviewedPr(key, fingerprint);

  const signals: { state: string | null; at: number | undefined }[] = [];
  const stop = startInspector(registryStub((prKey, _head, state, at) => {
    if (prKey === key) signals.push({ state, at });
  }));
  try {
    await waitFor(
      "the pull request to merge itself and record that merge",
      () => readGithubState().merged && getInspectorPr(key)?.mergedAt !== null,
    );
  } finally {
    await stopAndSettle(stop);
  }

  const row = getInspectorPr(key)!;
  assert.equal(row.observedState, "MERGED", "Shipping flipped the ledger's observation when it merged");
  // The fetched snapshot of the merging tick still said OPEN. Only the end-of-tick signal,
  // read back from the ledger, tells subscribers the pull request merged.
  assert.equal(signals.at(-2)?.state, "OPEN", "the immediate signal reports what GitHub said at the fetch");
  assert.equal(signals.at(-1)?.state, "MERGED", "the end-of-tick signal reports the merge");
  assert.equal(signals.at(-1)?.at, row.observedAt, "and stamps it with the ledger's own instant");
});
