import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Registry } from "../src/server/registry.ts";
import { tempDir } from "./temp-root.mjs";

// One diff subprocess per tick, and zero on the steady-state tick.
//
// A tick that both answers a follow-up and reviews used to call `fetchDiff` twice for
// the same PR at the same head - two `gh api` subprocesses, each buffering up to 16MB,
// to fetch bytes that cannot differ. This drives the REAL worker loop through fake `gh`
// and Claude binaries and counts diff fetches in the shared state file, because the
// thing under test is which subprocesses a tick spawns, not what any one helper returns.
//
// The count must stay honest in both directions: the busy tick at exactly ONE (shared,
// not doubled), and the steady-state tick at ZERO (lazy, not hoisted). And the shared
// result must not flatten the two consumers' failure semantics - the reply degrades to
// an empty diff while the review books `tooLarge` as a push-fixable park.
//
// Environment overrides must be installed before importing the worker: its runner and
// poll interval are resolved at module load.
const temp = tempDir("mission-inspector-diff-once-");
const binDir = join(temp, "bin");
const statePath = join(temp, "github-state.json");
const claudePath = join(binDir, "claude");
const promptLogPath = join(temp, "review-prompts.jsonl");
const ghPath = join(binDir, "gh");
const project = fileURLToPath(new URL("..", import.meta.url));
const pollMs = 25;

await import("node:fs").then(({ mkdirSync }) => mkdirSync(binDir, { recursive: true }));
process.env.MISSION_HOME = join(temp, "state");
process.env.MISSION_CLAUDE_BIN = claudePath;
process.env.MISSION_GH_BIN = ghPath;
process.env.MISSION_INSPECTOR_POLL_MS = String(pollMs);
process.env.FAKE_GITHUB_STATE = statePath;
process.env.FAKE_REVIEW_PROMPT_LOG = promptLogPath;

// Both jobs answer with JSON, and they answer with DIFFERENT json - a review returns a
// verdict, a follow-up returns `{reply, resolved}`. The reply prompt's output contract is
// what tells them apart here, so this fake cannot answer a review in the reply's shape and
// quietly stop exercising either path.
writeFileSync(
  claudePath,
  `#!/usr/bin/env node
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const prompt = Buffer.concat(chunks).toString("utf8");
  if (!prompt.includes('"resolved": true | false')) {
    // Record what each review was handed, so a test can see where the diff was cut.
    require("node:fs").appendFileSync(process.env.FAKE_REVIEW_PROMPT_LOG,
      JSON.stringify({ tail: prompt.includes("+// DIFF_TAIL_MARKER"), bytes: Buffer.byteLength(prompt) }) + "\\n");
  }
  const answer = prompt.includes('"resolved": true | false')
    ? { reply: "Still stands - see the guard above.", resolved: false }
    : { summary: "Nothing else to flag.", findings: [], resolved: [] };
  process.stdout.write(JSON.stringify({ result: JSON.stringify(answer) }));
});
`,
);
chmodSync(claudePath, 0o755);

const { claudeRunner, configureClaudeRunnerTransport } = await import("../src/server/llm/claude.ts");
const restoreTransport = configureClaudeRunnerTransport(() => "print");

// The fake `gh` records every snapshot read and every diff read in the state file.
//
// A busy tick runs several `gh` subprocesses at once, so updates must serialize: atomic
// rename prevents a torn read but not a lost update. Each writer takes an exclusive lock
// around read-mutate-publish, and stages through a pid-scoped temp file so two stagers
// cannot collide.
writeFileSync(
  ghPath,
  `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const statePath = process.env.FAKE_GITHUB_STATE;
const load = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const lockPath = statePath + ".lock";
const napper = new Int32Array(new SharedArrayBuffer(4));
// Read, mutate and publish under one lock, so concurrent subprocesses cannot lose an
// update. Returns the mutated state for callers that keep reading it afterwards.
const withState = (mutate) => {
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch {
      Atomics.wait(napper, 0, 0, 2);
      continue;
    }
    try {
      const state = load();
      mutate(state);
      const staged = statePath + "." + process.pid + ".tmp";
      fs.writeFileSync(staged, JSON.stringify(state, null, 2));
      fs.renameSync(staged, statePath);
      return state;
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lockPath);
    }
  }
};

if (args[0] === "api" && args[1] === "user") {
  process.stdout.write("operator\\n");
} else if (args.some((arg) => arg.startsWith("query=mutation") && arg.includes("resolveReviewThread"))) {
  const thread = args.find((arg) => arg.startsWith("threadId=")).slice("threadId=".length);
  const state = withState((draft) => {
    draft.actions.push((draft.resolutionSucceeds ? "resolved " : "failed to resolve ") + thread);
  });
  process.stdout.write(JSON.stringify(state.resolutionSucceeds
    ? { data: { resolveReviewThread: { thread: { isResolved: true } } } }
    : { errors: [{ message: "fake thread resolution failure" }] }));
} else if (args.includes("graphql")) {
  const state = withState((draft) => { draft.snapshots += 1; });
  const number = args.find((arg) => arg.startsWith("number=")).slice("number=".length);
  const threads = state.threadsByPr[number].map(({ id, marker, question }) => ({
    id: "T_" + id,
    isResolved: state.resolvedThread === id,
    path: "src/example.ts",
    comments: { nodes: [
      { databaseId: 101 + id, body: marker, createdAt: "2026-07-30T12:00:00Z", author: { login: "operator" } },
      { databaseId: 202 + id, body: question, createdAt: "2026-07-30T13:00:00Z", author: { login: "reviewer" } }
    ] }
  }));
  process.stdout.write(JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: Number(number) === state.closedPr ? "CLOSED" : "OPEN",
          headRefOid: state.pushedHead && state.diffCalls ? state.pushedHead : state.headSha,
          baseRefName: "main",
          repository: { defaultBranchRef: { name: "main" } },
          isDraft: false,
          title: "Inspector diff sharing",
          body: "Exercise the once-per-tick diff fetch.",
          createdAt: "2026-07-30T12:00:00Z",
          mergeable: "MERGEABLE",
          reviewDecision: null,
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
          reviewThreads: { nodes: threads },
          reviews: {
            nodes: [],
            pageInfo: { hasPreviousPage: false, startCursor: null }
          }
        }
      }
    }
  }));
} else if (args.some((arg) => /\\/comments\\/\\d+\\/replies$/.test(arg))) {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    const target = args.find((arg) => /\\/comments\\/\\d+\\/replies$/.test(arg));
    withState((draft) => {
      draft.actions.push("replied to comment " + target.match(/comments\\/(\\d+)\\/replies$/)[1]);
    });
    process.stdout.write("{}");
  });
} else if (args.some((arg) => /repos\\/mission\\/control\\/pulls\\/\\d+\\/reviews$/.test(arg))) {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    const state = load();
    if (!state.acceptReviews) {
      process.stderr.write("unexpected fake gh invocation: " + JSON.stringify(args));
      process.exit(2);
    }
    withState((draft) => {
      draft.actions.push("posted review");
    });
    process.stdout.write("{}");
  });
} else if (args.some((arg) => /repos\\/mission\\/control\\/pulls\\/\\d+$/.test(arg))) {
  const state = withState((draft) => { draft.diffCalls += 1; });
  if (state.diffBytes) {
    // A diff of about diffBytes, whose last line shows whether the review saw all of it.
    const line = "+export const pad = 1;\\n";
    process.stdout.write("diff --git a/src/example.ts b/src/example.ts\\n--- a/src/example.ts\\n+++ b/src/example.ts\\n@@ -0,0 +1 @@\\n"
      + line.repeat(Math.ceil(state.diffBytes / line.length)) + "+// DIFF_TAIL_MARKER\\n");
  } else if (state.diffTooLarge) {
    // Past run()'s 16MB maxBuffer, so fetchDiff reports this read as tooLarge.
    process.stdout.write("x".repeat(17 * 1024 * 1024));
  } else {
    process.stdout.write([
      "diff --git a/src/example.ts b/src/example.ts",
      "--- a/src/example.ts",
      "+++ b/src/example.ts",
      "@@ -1 +1 @@",
      "-export const value = 1;",
      "+export const value = 2;",
      ""
    ].join("\\n"));
  }
} else {
  process.stderr.write("unexpected fake gh invocation: " + JSON.stringify(args));
  process.exit(2);
}
`,
);
chmodSync(ghPath, 0o755);

const { closeDb, openDb, getInspectorPr, loadInspectorComments, updateInspectorPr, upsertInspectorComment } = await import(
  "../src/server/db.ts"
);
const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { adoptPr, startInspector } = await import("../src/server/inspector/worker.ts");
const { formatMarker } = await import("../src/server/inspector/marker.ts");
const { resetAuthenticatedLogin } = await import("../src/server/inspector/github.ts");
const { setShippingConfig } = await import("../src/server/shipping/config.ts");

interface FakeThread {
  id: number;
  marker: string;
  question: string;
}

interface FakeGithubState {
  headSha: string;
  pushedHead?: string;
  threadsByPr: Record<number, FakeThread[]>;
  closedPr?: number;
  resolutionSucceeds?: boolean;
  resolvedThread?: number;
  diffTooLarge: boolean;
  /** Serve a diff of about this many bytes instead of the one-line default. */
  diffBytes?: number;
  acceptReviews?: boolean;
  snapshots: number;
  diffCalls: number;
  actions: string[];
}

function writeGithubState(state: FakeGithubState): void {
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function readGithubState(): FakeGithubState {
  return JSON.parse(readFileSync(statePath, "utf8")) as FakeGithubState;
}

function registryStub(refreshInspections = () => {}): Registry {
  return {
    onPrOpened: () => () => {},
    onPipelineRun: () => () => {},
    refreshInspections,
    snapshot: () => ({ sessions: [] }),
  } as unknown as Registry;
}

/**
 * Poll until `predicate` holds. The bound exists only to turn a real hang into a readable
 * failure: a healthy run returns on the first tick that satisfies it, so a generous bound costs
 * nothing, while ten seconds was routinely exceeded under the full suite's concurrency.
 */
async function waitFor(description: string, predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${description}`);
}

function adopt(number: number, adoptedAt = Date.now()): string {
  const key = `mission/control#${number}`;
  assert.equal(
    adoptPr(
      `https://github.com/mission/control/pull/${number}`,
      { sessionId: null, cwd: project, repoRoot: project },
      "hook",
      adoptedAt,
    ),
    true,
  );
  return key;
}

/** Pair the fake GitHub thread with its owned finding in the ledger. */
function seedThread(key: string, id: number, question: string): FakeThread {
  const fingerprint = `prior-finding-${id}`;
  const marker = formatMarker({ id: `prior-${id}`, fingerprint, round: 1 });
  upsertInspectorComment({
    id: `prior-${id}`,
    prKey: key,
    fingerprint,
    path: "src/example.ts",
    line: 1,
    title: "Prior issue",
    body: "Already scrubbed prior finding detail.",
    severity: "major",
    round: 1,
    status: "open",
    replies: 0,
    answeredCommentId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  return { id, marker, question };
}

beforeEach(() => {
  openDb().exec("DELETE FROM inspector_prs; DELETE FROM inspector_comments; DELETE FROM app_config");
  resetAuthenticatedLogin();
  setShippingConfig({ codeRabbitAutoResolve: false });
  setInspectorConfig({
    enabled: true,
    mode: "live",
    runner: "claude",
    repoAllowlist: [project],
    maxCommentsPerRound: 8,
  });
});

after(() => {
  restoreTransport();
  closeDb();
  rmSync(temp, { recursive: true, force: true });
});

test("a healthy tick answers multiple replies and reviews with one diff; steady state fetches none", async (t) => {
  const key = adopt(7);
  writeGithubState({
    headSha: "head-1",
    threadsByPr: { 7: [0, 1, 2].map((id) => seedThread(key, id, "Why is this change safe?")) },
    diffTooLarge: false,
    snapshots: 0,
    diffCalls: 0,
    actions: [],
  });

  // Stopped on every exit path. A failed wait used to skip the `stop()` below and leave this
  // worker polling into the next test, where its extra diff fetch read as a second failure.
  let firstSweep: FakeGithubState | undefined;
  const stop = startInspector(registryStub(() => { firstSweep ??= readGithubState(); }));
  t.after(stop);
  await waitFor(
    "the combined reply-and-review tick to finish the head",
    () => firstSweep !== undefined,
  );

  const active = firstSweep!;
  assert.deepEqual(active.actions, ["replied to comment 202", "replied to comment 203", "replied to comment 204"]);
  assert.equal(active.snapshots, 1, "all healthy replies and the review completed in one pass");
  assert.equal(getInspectorPr(key)?.headSha, "head-1");
  assert.equal(getInspectorPr(key)?.round, 1, "the review round completed in the same tick");
  assert.equal(
    active.diffCalls,
    1,
    "answering a follow-up and reviewing in one tick must share a single diff fetch",
  );
  assert.deepEqual(loadInspectorComments(key).map((c) => c.answeredCommentId).sort(), [202, 203, 204]);

  // Steady state: nothing pushed and nobody waiting. Wait for the SNAPSHOT count to
  // prove two more full sweeps genuinely ran, rather than sleeping and hoping, then
  // check they fetched nothing - the laziness half of the memo.
  const sweeps = active.snapshots;
  await waitFor(
    "two more steady-state sweeps to run",
    () => readGithubState().snapshots >= sweeps + 2,
  );
  stop();
  assert.equal(readGithubState().diffCalls, 1, "a steady-state tick must fetch zero diffs");
  assert.deepEqual(readGithubState().actions, active.actions, "answered replies were not reposted");
});

test("a tooLarge shared fetch still parks push-fixable while the reply carries on", async (t) => {
  const key = adopt(8);
  writeGithubState({
    headSha: "head-big",
    threadsByPr: { 8: [seedThread(key, 0, "Can you double-check this?")] },
    diffTooLarge: true,
    snapshots: 0,
    diffCalls: 0,
    actions: [],
  });

  const stop = startInspector(registryStub());
  t.after(stop);
  await waitFor(
    "the failing review to book its backoff",
    () => getInspectorPr(key)?.lastFailKind === "push-fixable",
  );
  stop();

  const state = readGithubState();
  assert.equal(state.diffCalls, 1, "the failing fetch is shared too, not retried by the review");
  assert.deepEqual(
    state.actions,
    ["replied to comment 202"],
    "the reply degraded to an empty diff instead of inheriting the review's failure",
  );
  const row = getInspectorPr(key);
  assert.match(row?.lastError ?? "", /too large/);
  assert.equal(row?.headSha, null, "a failed round never advances the head");
});

test("a failed reply yields to the next PR and retries pending replies from the failure deadline", async (t) => {
  const startedAt = Date.now();
  const modelDuration = 500;
  let now = startedAt;
  t.mock.method(Date, "now", () => now);

  const failing = adopt(9, startedAt - 2);
  const later = adopt(10, startedAt - 1);
  writeGithubState({
    headSha: "head-reply-batch",
    threadsByPr: {
      9: [0, 1, 2].map((id) => seedThread(failing, id, `Blocked question ${id}`)),
      10: [seedThread(later, 3, "Healthy question")],
    },
    diffTooLarge: false,
    snapshots: 0,
    diffCalls: 0,
    actions: [],
  });

  const calls: string[] = [];
  const firstOutcomeAt = startedAt + modelDuration;
  const firstDeadline = firstOutcomeAt + pollMs;
  const secondOutcomeAt = firstDeadline + modelDuration;
  const secondDeadline = secondOutcomeAt + 2 * pollMs;
  // Move the clock at the transport outcome. The duration exceeds the initial backoff
  // without relying on how fast a test worker or subprocess is scheduled.
  t.mock.method(claudeRunner, "run", async (prompt: string) => {
    const blocked = prompt.match(/Blocked question \d/);
    if (blocked) {
      calls.push(blocked[0]);
      if (blocked[0] === "Blocked question 1" || now >= secondDeadline) {
        return JSON.stringify({ reply: "The guard still applies.", resolved: false });
      }
      now += modelDuration;
      throw new Error("fake reply timeout");
    }
    if (prompt.includes("Healthy question")) {
      calls.push("healthy reply");
      return JSON.stringify({ reply: "The guard still applies.", resolved: false });
    }
    calls.push("review");
    return JSON.stringify({ summary: "No additional findings.", findings: [], resolved: [] });
  });

  type LedgerRow = NonNullable<ReturnType<typeof getInspectorPr>>;
  let pendingAfterFailures: ReturnType<typeof loadInspectorComments> = [];
  const sweeps: { failed: LedgerRow; later: LedgerRow; calls: string[] }[] = [];
  const stop = startInspector(registryStub(() => {
    const observed = getInspectorPr(later)!;
    // The closed-stack pass can also refresh the registry after this same sweep.
    if (observed.observedAt === sweeps.at(-1)?.later.observedAt) return;
    sweeps.push({ failed: getInspectorPr(failing)!, later: observed, calls: calls.splice(0) });
    if (sweeps.length === 1) now = firstDeadline - 1;
    if (sweeps.length === 2) now = firstDeadline;
    if (sweeps.length === 3) {
      pendingAfterFailures = loadInspectorComments(failing);
      // Return the remaining threads in the opposite order to their failures.
      const github = readGithubState();
      github.threadsByPr[9]!.reverse();
      writeGithubState(github);
      now = secondDeadline;
    }
    if (sweeps.length === 4) stop();
  }));
  t.after(stop);
  await waitFor("the sweep that retries both deferred replies", () => sweeps.length === 4);

  const [initial, backedOff, retry] = sweeps;
  assert.ok(initial && backedOff && retry);
  assert.deepEqual(sweeps.map(({ calls }) => calls), [
    ["Blocked question 0", "healthy reply", "review"],
    [],
    ["Blocked question 1", "Blocked question 2"],
    ["Blocked question 0", "Blocked question 2", "review"],
  ], "untried replies go first, then deferred replies retry in failure order");
  assert.deepEqual(
    sweeps.slice(0, 3).map(({ failed }) => [failed.failCount, failed.updatedAt, failed.nextAttemptAt]),
    [
      [1, firstOutcomeAt, firstDeadline],
      [1, firstDeadline - 1, firstDeadline],
      [2, secondOutcomeAt, secondDeadline],
    ],
    "failure timestamps and the doubling retry wait start at the outcome",
  );
  assert.equal(initial.failed.observedAt, startedAt);
  assert.equal(backedOff.failed.observedAt, firstDeadline - 1, "backoff still allows observations");
  assert.equal(initial.later.observedAt, firstOutcomeAt);
  assert.equal(initial.later.observedHeadSha, "head-reply-batch");
  assert.equal(initial.later.headSha, "head-reply-batch", "the later PR completed its review in the first sweep");
  assert.equal(retry.failed.lastFailKind, "persistent");
  assert.match(retry.failed.lastError ?? "", /fake reply timeout/);
  assert.equal(retry.failed.headSha, null, "reply failure never certifies a review");
  assert.equal(pendingAfterFailures.length, 3);
  for (const finding of pendingAfterFailures) {
    const answered = finding.id === "prior-1";
    assert.equal(finding.answeredCommentId, answered ? 203 : null);
    assert.equal(finding.replies, answered ? 1 : 0);
    assert.equal(finding.status, "open");
  }
  assert.deepEqual(readGithubState().actions, [
    "replied to comment 205", "replied to comment 203", "replied to comment 202", "replied to comment 204",
  ]);
  assert.deepEqual(loadInspectorComments(failing).map((row) => row.answeredCommentId).sort(), [202, 203, 204]);
});

test("waiting replies and failed resolutions both get a turn on eligible sweeps", async (t) => {
  const adoptedAt = Date.now();
  let now = adoptedAt;
  t.mock.method(Date, "now", () => now);
  const failing = adopt(11, adoptedAt);
  const later = adopt(12, adoptedAt + 1);
  writeGithubState({
    headSha: "head-resolution-failure",
    threadsByPr: {
      11: [
        seedThread(failing, 0, "First question"),
        seedThread(failing, 1, "Second question"),
        seedThread(failing, 2, "Third question"),
      ],
      12: [],
    },
    closedPr: 12,
    diffTooLarge: false,
    snapshots: 0,
    diffCalls: 0,
    actions: [],
  });

  const model = t.mock.method(claudeRunner, "run", async (prompt: string) => {
    if (prompt.includes("Third question")) throw new Error("fake reply timeout");
    return JSON.stringify({ reply: "I checked the guard.", resolved: prompt.includes("First question") });
  });
  const sweeps: { calls: number; actions: string[]; resolutionPending: boolean | undefined }[] = [];
  const stop = startInspector(registryStub(() => {
    if (getInspectorPr(failing)?.observedAt !== now) return;
    const github = readGithubState();
    const first = loadInspectorComments(failing).find((row) => row.id === "prior-0");
    sweeps.push({ calls: model.mock.callCount(), actions: [...github.actions], resolutionPending: first?.resolutionPending });
    if (sweeps.length === 2) {
      github.resolutionSucceeds = true;
      writeGithubState(github);
    }
    if (sweeps.length === 3) stop();
    now += sweeps.length * pollMs;
  }));
  t.after(stop);
  await waitFor("three eligible sweeps through resolution recovery", () => sweeps.length === 3);

  assert.deepEqual(sweeps[0], {
    calls: 1,
    actions: ["replied to comment 202", "failed to resolve T_0"],
    resolutionPending: true,
  });
  assert.deepEqual(sweeps[1], {
    calls: 3,
    actions: ["replied to comment 202", "failed to resolve T_0", "replied to comment 203"],
    resolutionPending: true,
  });
  assert.deepEqual(sweeps[2], {
    calls: 4,
    actions: ["replied to comment 202", "failed to resolve T_0", "replied to comment 203", "resolved T_0"],
    resolutionPending: undefined,
  });
  assert.deepEqual(model.mock.calls.map((call) => call.arguments[0].match(/\b(First|Second|Third) question/)?.[0]),
    ["First question", "Second question", "Third question", "Third question"]);

  const findings = loadInspectorComments(failing);
  const answered = findings.find((row) => row.id === "prior-0");
  const second = findings.find((row) => row.id === "prior-1");
  assert.equal(answered?.answeredCommentId, 202, "the posted reply stays recorded");
  assert.equal(answered?.status, "resolved", "resolution retries despite the other failing reply");
  assert.equal(second?.answeredCommentId, 203);
  assert.equal(second?.replies, 1);
  assert.equal(getInspectorPr(failing)?.failCount, 3);
  assert.match(getInspectorPr(failing)?.lastError ?? "", /fake reply timeout/);
  assert.equal(getInspectorPr(later)?.observedHeadSha, "head-resolution-failure");
  assert.equal(getInspectorPr(later)?.observedState, "CLOSED", "the later PR was observed in the same sweep");
});

test("a newly arrived question gets its turn behind a repeatedly refused resolution", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const key = adopt(13, now);
  const newThread = seedThread(key, 1, "New question");
  writeGithubState({
    headSha: "head-repeated-resolution-failure",
    threadsByPr: { 13: [seedThread(key, 0, "Original question")] },
    diffTooLarge: false,
    snapshots: 0,
    diffCalls: 0,
    actions: [],
  });

  const failureCountsAtReply: number[] = [];
  const model = t.mock.method(claudeRunner, "run", async (prompt: string) => {
    failureCountsAtReply.push(getInspectorPr(key)!.failCount);
    return JSON.stringify({ reply: "I checked the guard.", resolved: prompt.includes("Original question") });
  });
  const sweeps: string[][] = [];
  const stop = startInspector(registryStub(() => {
    const row = getInspectorPr(key);
    if (row?.observedAt !== now) return;
    const github = readGithubState();
    sweeps.push(github.actions);
    if (sweeps.length === 1) {
      github.threadsByPr[13]!.push(newThread);
      writeGithubState(github);
    }
    if (sweeps.length === 3) stop();
    now = row.nextAttemptAt ?? now + pollMs;
  }));
  t.after(stop);
  await waitFor("the late question to get a turn after resolution refusals",
    () => sweeps.length === 3);

  assert.deepEqual(sweeps, [
    ["replied to comment 202", "failed to resolve T_0"],
    ["replied to comment 202", "failed to resolve T_0", "failed to resolve T_0"],
    ["replied to comment 202", "failed to resolve T_0", "failed to resolve T_0",
      "replied to comment 203", "failed to resolve T_0"],
  ]);
  assert.equal(model.mock.callCount(), 2);
  assert.match(model.mock.calls[1]!.arguments[0], /New question/);
  assert.deepEqual(failureCountsAtReply, [0, 2], "the new reply starts before the persistent failure cap");
  const findings = loadInspectorComments(key);
  const original = findings.find((row) => row.id === "prior-0");
  const answered = findings.find((row) => row.id === "prior-1");
  assert.equal(original?.answeredCommentId, 202);
  assert.equal(original?.resolutionPending, true);
  assert.equal(answered?.answeredCommentId, 203);
  assert.equal(answered?.replies, 1);
  assert.equal(getInspectorPr(key)?.failCount, 3);
});

test("revoking live consent during a reply pauses the pending resolution without backoff", async (t) => {
  const key = adopt(14);
  const threads = [seedThread(key, 0, "Answered question"), seedThread(key, 1, "Waiting question")];
  const answered = loadInspectorComments(key).find((row) => row.id === "prior-0")!;
  upsertInspectorComment({ ...answered, answeredCommentId: 202, replies: 1, resolutionPending: true });
  writeGithubState({
    headSha: "head-pause-resolution",
    threadsByPr: { 14: threads },
    resolutionSucceeds: true,
    diffTooLarge: false,
    snapshots: 0,
    diffCalls: 0,
    actions: [],
  });
  const model = t.mock.method(claudeRunner, "run", async () => {
    setInspectorConfig({ enabled: false });
    return JSON.stringify({ reply: "I checked the guard.", resolved: false });
  });

  let done = false;
  const stop = startInspector(registryStub(() => {
    stop();
    done = true;
  }));
  t.after(stop);
  await waitFor("the paused reply queue", () => done);

  assert.equal(model.mock.callCount(), 1);
  assert.deepEqual(readGithubState().actions, [], "no reply or resolution is sent after revocation");
  assert.equal(loadInspectorComments(key).find((row) => row.id === "prior-0")?.resolutionPending, true);
  assert.equal(loadInspectorComments(key).find((row) => row.id === "prior-1")?.answeredCommentId, null);
  assert.equal(getInspectorPr(key)?.nextAttemptAt, null);
  assert.equal(getInspectorPr(key)?.failCount, 0);
});

test("a thread reopened while a reply runs stays pending until the next GitHub snapshot", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const key = adopt(15, now);
  const headSha = "head-reopened-thread";
  updateInspectorPr(key, { headSha, reviewedBaseRef: "main", reviewPosture: "live", reviewComplete: true }, now);
  seedThread(key, 1, "Another open finding");
  writeGithubState({
    headSha,
    threadsByPr: { 15: [seedThread(key, 0, "Check the fix")] },
    resolvedThread: 0,
    resolutionSucceeds: true,
    diffTooLarge: false,
    snapshots: 0,
    diffCalls: 0,
    actions: [],
  });
  const model = t.mock.method(claudeRunner, "run", async () => {
    const github = readGithubState();
    delete github.resolvedThread;
    writeGithubState(github);
    return JSON.stringify({ reply: "The guard is fixed.", resolved: true });
  });

  const finding = () => loadInspectorComments(key).find((row) => row.id === "prior-0");
  const sweeps: { status: string | undefined; pending: boolean | undefined; actions: string[] }[] = [];
  const stop = startInspector(registryStub(() => {
    if (getInspectorPr(key)?.observedAt !== now) return;
    const row = finding();
    sweeps.push({ status: row?.status, pending: row?.resolutionPending, actions: readGithubState().actions });
    if (sweeps.length === 2) stop();
    now += pollMs;
  }));
  t.after(stop);
  await waitFor("the next snapshot and confirmed resolution", () => sweeps.length === 2);

  assert.deepEqual(sweeps, [
    { status: "open", pending: true, actions: ["replied to comment 202"] },
    { status: "resolved", pending: undefined, actions: ["replied to comment 202", "resolved T_0"] },
  ]);
  assert.equal(model.mock.callCount(), 1);
  assert.equal(finding()?.answeredCommentId, 202);
});

// The GitHub Inspector sizes its diff cap from the model the tick's review runs on. The same
// ~600 KB diff is cut for a 200k-window model (400,000 bytes) and reaches a 1M-window model
// whole (1,000,000 bytes). A worker that stopped passing its configured model would cut both.
for (const { model, whole } of [
  { model: "custom-model", whole: false },
  { model: "claude-sonnet-4-5", whole: true },
]) {
  test(`a ${model} review is handed the diff ${whole ? "whole" : "cut at the 400,000-byte cap"}`, async (t) => {
    const saved = ["INSPECTOR_MAX_DIFF_BYTES", "MISSION_INSPECTOR_MAX_DIFF_BYTES", "FLEET_INSPECTOR_MAX_DIFF_BYTES",
      "HARNESS_INSPECTOR_MAX_DIFF_BYTES", "MISSION_INSPECTOR_MODEL"].map((key) => [key, process.env[key]] as const);
    t.after(() => { for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
    for (const [key] of saved) delete process.env[key];
    setInspectorConfig({ model });
    rmSync(promptLogPath, { force: true });
    const key = adopt(whole ? 41 : 42);
    writeGithubState({
      headSha: "head-cap",
      threadsByPr: { 41: [], 42: [] },
      diffTooLarge: false,
      diffBytes: 600_000,
      snapshots: 0,
      diffCalls: 0,
      actions: [],
    });

    let swept = false;
    const stop = startInspector(registryStub(() => { swept = true; }));
    t.after(stop);
    await waitFor("the review of the large diff", () => swept && getInspectorPr(key)?.round === 1);
    stop();

    const reviews = readFileSync(promptLogPath, "utf8").trim().split("\n").map((row) => JSON.parse(row) as { tail: boolean; bytes: number });
    assert.equal(reviews.length, 1, "one review ran");
    assert.equal(reviews[0]!.tail, whole, `the ${model} review ${whole ? "sees" : "does not see"} the diff's last line`);
    if (whole) assert.ok(reviews[0]!.bytes > 600_000, "the whole diff is in the prompt");
    else assert.ok(reviews[0]!.bytes < 600_000, "the prompt carries the 400,000-byte cut, not the whole diff");
  });
}

test("a push releases legacy empty Gemini reviews and follow-ups but keeps other persistent waits", async () => {
  const { pushEndsTheWait } = await import("../src/server/inspector/worker.ts");
  const releases = (lastError: string) => pushEndsTheWait({ failCount: 10, lastFailKind: "persistent", lastError });
  const empty = "The inspector failed: Error: gemini returned an empty response";
  assert.ok(releases(empty));
  assert.ok(releases(`reply failed: ${empty}`));
  assert.equal(releases("reply failed: The inspector failed: Error: gh access revoked"), false);
  assert.equal(releases(`other failure: ${empty}`), false);
});

test("empty Inspector replies retry once per attempt, count once, log safely and release on push", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
  process.env.MISSION_AGY_BIN = fileURLToPath(new URL("../e2e/fixtures/fake-agy.mjs", import.meta.url));
  process.env.MC_E2E_RECORD_DIR = temp;
  writeFileSync(join(temp, "fake-agy-state.json"), JSON.stringify({ inspectorEmptyTurns: 5 }));
  const sessions = () => {
    const dir = join(temp, "agy-acp");
    return readdirSync(dir).filter(name => name.startsWith("session_prompt-")).map(name => {
      const { params } = JSON.parse(readFileSync(join(dir, name), "utf8"));
      assert.match(params.prompt[0].text, /Do not call tools or read files/);
      return params.sessionId;
    });
  };
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  setInspectorConfig({ mode: "dry-run", runner: "gemini", model: "gemini-4-neon", effort: "medium" });
  const key = adopt(51);
  writeGithubState({ headSha: "first", threadsByPr: { 51: [] }, diffTooLarge: false, snapshots: 0, diffCalls: 0, actions: [] });
  const errors = t.mock.method(console, "error", () => {});
  const sweep = async () => {
    let finished = false;
    const stop = startInspector(registryStub(() => { finished = true; }));
    try { await waitFor("the Inspector sweep", () => finished); } finally { stop(); }
    return getInspectorPr(key)!;
  };
  const failed = await sweep();
  assert.equal(new Set(sessions()).size, 2);
  assert.equal(failed.failCount, 1);
  assert.equal(failed.lastFailKind, "empty-response");
  assert.equal(failed.nextAttemptAt, now + pollMs);
  assert.equal(failed.round, 0);
  assert.match(failed.lastError!, /denied tool request.*stopReason=end_turn.*thought=false tool=true.*model=gemini-4-neon effort=medium/);
  const logs = errors.mock.calls.map(call => call.arguments.join(" ")).filter(line => line.includes(key));
  assert.equal(logs.length, 1);
  assert.ok(logs[0]!.includes(new Date(failed.nextAttemptAt!).toISOString()));
  assert.match(logs[0]!, /failCount=1.*denied tool request/);
  await sweep();
  assert.equal(sessions().length, 2, "the same head waits");
  updateInspectorPr(key, { failCount: 20, nextAttemptAt: now }, now);
  const capped = await sweep();
  assert.equal(capped.failCount, 21);
  assert.equal(capped.nextAttemptAt, now + 15 * 60_000);
  assert.equal(sessions().length, 4);
  writeGithubState({ ...readGithubState(), headSha: "second" });
  const success = await sweep();
  assert.equal(new Set(sessions()).size, 6, "the new head skips the wait and the one empty response recovers");
  assert.equal(success.headSha, "second");
  assert.equal(success.failCount, 0);
  assert.equal(success.lastError, null);
  assert.equal(success.round, 1);
});

for (const scenario of ["review all chunks and reuse serial mode after restart and pushes", "block failed synthesis", "back off on quota and retry only serial review"]) {
  test(`large Gemini review after three empty attempts: ${scenario}`, async t => {
    const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
    applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
    process.env.MISSION_AGY_BIN = fileURLToPath(new URL("../e2e/fixtures/fake-agy.mjs", import.meta.url));
    const record = join(temp, scenario);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(record);
    process.env.MC_E2E_RECORD_DIR = record;
    const failSynthesis = scenario === "block failed synthesis";
    const quotaDuringSynthesis = scenario === "back off on quota and retry only serial review";
    const state = join(record, "fake-agy-state.json");
    writeFileSync(state, JSON.stringify({ inspectorEmptyAboveBytes: 150000, failSynthesis, quotaDuringSynthesis }));
    const prompts = () => readdirSync(join(record, "agy-acp")).filter(name => name.startsWith("session_prompt-"))
      .map(name => JSON.parse(readFileSync(join(record, "agy-acp", name), "utf8")).params.prompt[0].text as string);
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    setInspectorConfig({ mode: "dry-run", runner: "gemini", model: "gemini-4-neon", effort: "medium" });
    const key = adopt(52);
    // A different prompt size on this same head must start its own streak.
    updateInspectorPr(key, { lastAttemptSha: "large", emptyReviewBytes: 1, emptyReviewCount: 2 }, now);
    writeGithubState({ headSha: "large", threadsByPr: { 52: [] }, diffBytes: 275000, diffTooLarge: false, snapshots: 0, diffCalls: 0, actions: [] });
    const logs = t.mock.method(console, "info", () => {});
    const sweep = async () => {
      let finished = false;
      const stop = startInspector(registryStub(() => { finished = true; }));
      try { await waitFor("the Inspector sweep", () => finished); } finally { stop(); }
      return getInspectorPr(key)!;
    };
    for (const n of [1, 2]) {
      const failed = await sweep();
      assert.equal(failed.failCount, n);
      assert.equal(failed.emptyReviewCount, n);
      assert.equal(failed.emptyReviewBytes, Buffer.byteLength(prompts()[0]!));
      assert.equal(prompts().length, 2 * n);
      updateInspectorPr(key, { nextAttemptAt: now }, now);
    }
    const result = await sweep();
    const all = prompts();
    assert.equal(all.filter(p => Buffer.byteLength(p) > 150000).length, 6);
    assert.ok(all.filter(p => Buffer.byteLength(p) <= 150000).every(p => Buffer.byteLength(p) <= 128000));
    const parts = all.filter(p => p.includes("## Diff section"));
    assert.ok(parts.length >= 2);
    assert.equal(parts.filter(p => p.includes("DIFF_TAIL_MARKER")).length, 1);
    assert.ok(all.some(p => p.includes("## Cross-file synthesis")));
    const decision = logs.mock.calls.map(c => c.arguments.join(" ")).find(line => line.includes(key) && line.includes("serial Gemini review"))!;
    assert.ok(decision.includes(`promptBytes=${Buffer.byteLength(all.find(p => Buffer.byteLength(p) > 150000)!)} chunks=${parts.length}`));
    assert.doesNotMatch(decision, /DIFF_TAIL_MARKER|NOTES.md|summary/);
    if (quotaDuringSynthesis) {
      assert.equal(result.lastFailKind, "persistent");
      assert.match(result.lastError!, /quota/i);
      assert.ok(result.nextAttemptAt! > now);
      assert.equal(result.emptyReviewCount, 3);
      assert.equal(result.headSha, null);
      assert.equal(result.round, 0);
      await sweep();
      assert.equal(prompts().length, all.length, "the retry waits for backoff");
      writeFileSync(state, JSON.stringify({ inspectorEmptyAboveBytes: 150000 }));
      updateInspectorPr(key, { nextAttemptAt: now }, now);
      const recovered = await sweep();
      assert.equal(recovered.headSha, "large");
      assert.equal(recovered.round, 1);
      assert.equal(recovered.lastFailKind, null);
      assert.equal(prompts().filter(p => Buffer.byteLength(p) > 150000).length, 6);
    } else if (failSynthesis) {
      assert.equal(result.lastFailKind, "too-large");
      assert.match(result.lastError!, /too large for the Inspector/);
      assert.equal(result.nextAttemptAt, null);
      assert.equal(result.headSha, null);
      assert.equal(result.round, 0);
      await sweep();
      assert.equal(prompts().length, all.length);
      writeGithubState({ ...readGithubState(), headSha: "small", diffBytes: 0 });
      assert.equal((await sweep()).headSha, "small");
      assert.equal(prompts().length, all.length + 1);
      const cap = process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES;
      t.after(() => {
        if (cap === undefined) delete process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES;
        else process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = cap;
      });
      process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = "10000";
      writeGithubState({ ...readGithubState(), headSha: "truncated", diffBytes: 275000 });
      const truncated = await sweep();
      assert.equal(truncated.lastFailKind, "too-large");
      assert.equal(truncated.headSha, "small");
      assert.equal(prompts().length, all.length + 1, "no partial review is sent");
    } else {
      assert.equal(result.headSha, "large");
      assert.equal(result.reviewComplete, true);
      assert.equal(result.round, 1);
      closeDb();
      openDb();
      writeGithubState({ ...readGithubState(), headSha: "second", diffBytes: 280000 });
      const second = await sweep();
      assert.equal(second.headSha, "second");
      assert.equal(second.round, 2);
      assert.equal(prompts().filter(p => Buffer.byteLength(p) > 150000).length, 6);
      setInspectorConfig({ mode: "live" });
      writeGithubState({ ...readGithubState(), headSha: "third", threadsByPr: { 52: [seedThread(key, 0, "Why?")] } });
      assert.equal((await sweep()).headSha, "third");
      assert.deepEqual(readGithubState().actions, ["replied to comment 202"]);
      assert.equal(prompts().filter(p => Buffer.byteLength(p) > 128000).length, 6);
    }
  });
}

for (const scenario of ["empty", "parse", "review parse", "failed section", "failed draft", "push during reply", "small", "quota", "truncated"]) {
  test(`Gemini diff recovery: ${scenario}`, async t => {
    const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
    applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
    process.env.MISSION_AGY_BIN = fileURLToPath(new URL("../e2e/fixtures/fake-agy.mjs", import.meta.url));
    const record = tempDir("agy-reply-");
    process.env.MC_E2E_RECORD_DIR = record;
    const state = join(record, "fake-agy-state.json");
    writeFileSync(state, JSON.stringify({ inspectorEmptyAboveBytes: 128000,
      inspectorMalformedLarge: scenario.includes("parse"), failReplySection: scenario === "failed section",
      failSynthesis: scenario === "failed draft", quotaDuringSynthesis: scenario === "quota" }));
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    const logs = t.mock.method(console, "info", () => {});
    const reviewOnly = scenario === "review parse";
    setInspectorConfig({ mode: reviewOnly ? "dry-run" : "live", runner: "gemini", model: "gemini-4-neon", effort: "medium" });
    const key = adopt(53);
    writeGithubState({ headSha: "first", threadsByPr: { 53: reviewOnly ? [] : [seedThread(key, 0, "Private question")] },
      pushedHead: scenario === "push during reply" ? "second" : undefined,
      diffBytes: scenario === "small" ? 0 : scenario === "truncated" ? 1200000 : 275000,
      diffTooLarge: false, snapshots: 0, diffCalls: 0, actions: [] });
    const sweep = async () => {
      let finished = false;
      const stop = startInspector(registryStub(() => { finished = true; }));
      try { await waitFor("the Inspector sweep", () => finished); } finally { stop(); }
      return getInspectorPr(key)!;
    };
    const result = await sweep();
    assert.equal(readGithubState().diffCalls, 1);
    const dir = join(record, "agy-acp");
    const decisions = logs.mock.calls.map(c => c.arguments.join(" ")).filter(line => line.includes(key));
    assert.doesNotMatch(decisions.join(" "), /Private question|DIFF_TAIL_MARKER|NOTES.md|guard still applies/);
    if (scenario === "truncated") {
      assert.equal(result.lastFailKind, "too-large");
      assert.match(decisions.join(" "), /reply.*promptBytes=0 chunks=0/);
      assert.deepEqual(readGithubState().actions, []);
      return;
    }
    const prompts = () => readdirSync(dir).filter(name => name.startsWith("session_prompt-"))
      .map(name => JSON.parse(readFileSync(join(dir, name), "utf8")).params.prompt[0].text as string);
    const all = prompts();
    const oversized = () => prompts().filter(p => Buffer.byteLength(p) > 128000);
    const drafts = all.filter(p => Buffer.byteLength(p) <= 128000 && p.includes('"resolved": true | false'));
    const sections = all.filter(p => p.includes("## Reply evidence") && p.includes("## Diff section"));
    if (scenario === "small") {
      assert.equal(all.length, 2);
      assert.equal(drafts.length, 1);
      assert.equal(sections.length, 0);
    } else {
      assert.equal(oversized().length, scenario.includes("parse") ? 1 : 2, "only the discovery attempt can exceed the window");
      assert.ok(oversized().every(p => p.includes("Private question") === !reviewOnly));
      if (!reviewOnly) {
        assert.ok(sections.length >= 2);
        assert.ok(sections.every(p => p.includes("Private question") && p.includes("src/example.ts")));
        assert.match(decisions.join(" "), /reply.*promptBytes=\d+ chunks=[2-9]/);
      }
    }
    if (scenario.startsWith("failed") || scenario === "quota" || scenario === "push during reply") {
      assert.equal(drafts.length, scenario === "failed section" ? 0 : scenario === "failed draft" ? 2 : 1);
      assert.deepEqual(readGithubState().actions, []);
      assert.equal(loadInspectorComments(key)[0]!.answeredCommentId, null);
      assert.equal(result.headSha, null);
      assert.equal(result.round, 0);
      if (scenario === "push during reply") {
        assert.equal(result.lastError, null);
      } else if (scenario.startsWith("failed")) {
        assert.equal(result.lastFailKind, "too-large");
        assert.match(result.lastError!, /reply/i);
        assert.equal(result.nextAttemptAt, null);
        await sweep();
        assert.equal(prompts().length, all.length);
        writeFileSync(state, JSON.stringify({ inspectorEmptyAboveBytes: 128000 }));
        writeGithubState({ ...readGithubState(), headSha: "second" });
        assert.equal((await sweep()).headSha, "second");
        assert.equal(oversized().length, 2);
        assert.deepEqual(readGithubState().actions, ["replied to comment 202"]);
      } else {
        assert.equal(result.lastFailKind, "persistent");
        assert.match(result.lastError!, /quota/i);
        writeFileSync(state, JSON.stringify({ inspectorEmptyAboveBytes: 128000 }));
        updateInspectorPr(key, { nextAttemptAt: now }, now);
        assert.equal((await sweep()).headSha, "first");
        assert.equal(oversized().length, 2);
      }
      return;
    }
    assert.equal(result.headSha, "first");
    assert.equal(result.round, 1);
    assert.equal(result.lastFailKind, null);
    if (scenario !== "small") assert.ok(all.some(p => p.includes("## Diff section") && !p.includes("Private question")));
    if (reviewOnly) return;
    assert.deepEqual(readGithubState().actions, ["replied to comment 202"]);
    assert.equal(loadInspectorComments(key)[0]!.answeredCommentId, 202);
    assert.equal(drafts.length, 1);
    if (scenario !== "small") {
      assert.match(drafts[0]!, /Guard examined/);
      assert.match(drafts[0]!, /Tail examined/);
      assert.equal(sections.filter(p => p.includes("DIFF_TAIL_MARKER")).length, 1);
    }
  });
}

test("large Gemini reply on a resolved thread recovers per-step empty chunks, closes the finding and reviews the new head", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
  process.env.MISSION_AGY_BIN = fileURLToPath(new URL("../e2e/fixtures/fake-agy.mjs", import.meta.url));
  const record = tempDir("agy-pr2820-");
  process.env.MC_E2E_RECORD_DIR = record;
  writeFileSync(join(record, "fake-agy-state.json"), JSON.stringify({
    inspectorEmptyAboveBytes: 128000,
    inspectorEmptyOnceMatch: "## Diff section 2 of",
    inspectorReplyResolved: true,
  }));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  setInspectorConfig({ mode: "live", runner: "gemini", model: "gemini-4-neon", effort: "medium" });
  const key = adopt(54, now);
  // Mirror an upgraded PR stuck at 30 empty-response reply failures on an already-resolved
  // GitHub thread with an unreviewed newer commit waiting behind it.
  updateInspectorPr(key, {
    headSha: "daaefaa",
    reviewedBaseRef: "main",
    reviewPosture: "live",
    reviewComplete: true,
    round: 2,
    lastAttemptSha: "a3c2e9a",
    failCount: 30,
    lastFailKind: "empty-response",
    nextAttemptAt: now,
    lastError: "reply failed: The inspector failed: Error: Gemini returned no text after a denied tool request.",
  }, now);
  writeGithubState({
    headSha: "a3c2e9a",
    threadsByPr: { 54: [seedThread(key, 0, "Confirmed and fixed in 02ae66d.")] },
    resolvedThread: 0,
    resolutionSucceeds: true,
    acceptReviews: true,
    diffBytes: 275000,
    diffTooLarge: false,
    snapshots: 0,
    diffCalls: 0,
    actions: [],
  });
  const sweep = async () => {
    let finished = false;
    const stop = startInspector(registryStub(() => { finished = true; }));
    try { await waitFor("the Inspector sweep", () => finished); } finally { stop(); }
    return getInspectorPr(key)!;
  };

  // Sweep 1: whole-prompt discovery exhausts its fresh-session retry and falls back to
  // chunkedReply, section 2 recovers on its own fresh-session retry, the reply posts,
  // and reviewRound immediately reviews the newer commit serially in the same sweep.
  const first = await sweep();
  assert.equal(first.lastFailKind, null);
  assert.equal(first.failCount, 0);
  assert.equal(first.lastError, null);
  assert.equal(first.geminiSerial, true);
  assert.equal(first.headSha, "a3c2e9a");
  assert.equal(first.round, 3);
  assert.equal(loadInspectorComments(key)[0]!.answeredCommentId, 202);
  assert.equal(loadInspectorComments(key)[0]!.resolutionPending, true);
  assert.deepEqual(readGithubState().actions, ["replied to comment 202"]);

  // Every whole-diff Gemini reply prompt also states the no-tools rule.
  const prompts = readdirSync(join(record, "agy-acp"))
    .filter(name => name.startsWith("session_prompt-"))
    .map(name => JSON.parse(readFileSync(join(record, "agy-acp", name), "utf8")).params.prompt[0].text as string);
  const discoveryReplies = prompts.filter(p => Buffer.byteLength(p) > 128000 && p.includes("Confirmed and fixed in 02ae66d."));
  assert.equal(discoveryReplies.length, 2);
  assert.ok(discoveryReplies.every(p => p.includes("Do not call tools or read files")));

  // Sweep 2: the next GitHub snapshot confirms the resolved thread did not reopen,
  // closes the ledger finding without calling resolveThread again, and publishes clean review.
  now += pollMs;
  const second = await sweep();
  assert.equal(second.lastFailKind, null);
  assert.equal(second.cleanReviewHeadSha, "a3c2e9a");
  assert.equal(loadInspectorComments(key)[0]!.status, "resolved");
  assert.equal(loadInspectorComments(key)[0]!.resolutionPending, undefined);
  assert.deepEqual(readGithubState().actions, ["replied to comment 202", "posted review"]);
});
