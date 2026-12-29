// A review's copied login token can be revoked mid-review by another process's refresh. Drives the
// real engine and executor with a fake provider and a scripted login reader; synthetic tokens only.
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-local-inspector-credential-retry-");
process.env.MISSION_HOME = home;

const { settleRepositoryArtifacts } = await import("./helpers/repository-artifacts.ts");
const { DEFAULT_WORKFLOW_POLICY } = await import("../src/shared/workflow.ts");
const { WorkflowEngine } = await import("../src/server/workflows/engine.ts");
const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
const { LocalPersonaWorkloadExecutor } = await import("../src/server/workflows/persona-workload/executor.ts");
const { repositoryProviderEnvironment } = await import("../src/server/workflows/persona-workload/credentials.ts");
const { claudeProviderFailure } = await import("../src/server/llm/provider-failure.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { InspectorConfigPatchSchema } = await import("../src/shared/protocol.ts");
const { seed, repository, capture, audit, clean, usage, DEFAULT_GIT_BINARY } = await import("./helpers/local-inspector-accounting-fixture.ts");
type ProviderLaunch = import("./helpers/local-inspector-accounting-fixture.ts").ProviderLaunch;

const prior = InspectorConfigPatchSchema.parse(getInspectorConfig());
applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: true });
setInspectorConfig({ enabled: true, localReview: true, runner: "claude", model: "claude-sonnet-4-6" });
after(() => {
  setInspectorConfig(prior);
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: false });
});
const { closeDb } = await import("../src/server/db.ts");
after(async () => {
  await settleRepositoryArtifacts();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const FIRST = "fixture-access-token-first-0001";
const SECOND = "fixture-access-token-second-0002";
const REFRESH = "fixture-refresh-token-private-0003";
const REVOKED = { type: "result", subtype: "success", is_error: true, terminal_reason: "api_error",
  result: "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator." };

const graph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "inspect", kind: "check", slot: "inspector", position: { x: 200, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 400, y: 0 } },
  ],
  edges: [
    { id: "inspect", source: "session", sourcePort: "submitted", target: "inspect", targetPort: "activate" },
    { id: "repair", source: "inspect", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    { id: "end", source: "inspect", sourcePort: "pass", target: "end", targetPort: "terminal" },
  ],
} as const;

type Login = { token: string; expiresAt?: number } | null;

type Engine = InstanceType<typeof WorkflowEngine>;

/** Each read of the login returns the next scripted value; the last one repeats. */
async function harness(t: TestContext, id: string, logins: Login[], rejected: (token: string) => boolean,
  /** Runs as the engine records the refused first call, just before it decides whether to retry. */
  atFirstRefusal?: (engine: Engine) => void, refresh?: () => Promise<void>) {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const store = seed(id, source.repo, graph as never);
  const submissionId = `submission-${id}`, runId = `run-${id}`;
  await capture(store, submissionId, source);
  let reads = 0;
  const tokens: string[] = [], deadlines: number[] = [];
  const readClaudeLogin = async () => {
    const login = logins[Math.min(reads++, logins.length - 1)] ?? null;
    return login && JSON.stringify({ claudeAiOauth: {
      accessToken: login.token, refreshToken: REFRESH, expiresAt: login.expiresAt ?? Date.now() + 3_600_000,
    } });
  };
  const claude = async (launch: ProviderLaunch) => {
    const token = launch.env.CLAUDE_CODE_OAUTH_TOKEN!;
    tokens.push(token);
    deadlines.push(launch.request.deadline);
    // Mid-review: the provider has already queried the repository when its copy is refused.
    await audit(launch);
    if (rejected(token)) throw claudeProviderFailure(REVOKED)!;
    return { verdict: clean, usage };
  };
  const executor = new LocalPersonaWorkloadExecutor({
    materializer: WorkflowRepositoryArtifactService.forRoot(store),
    repositoryMcpBundle: "/fixture/repository-mcp.mjs", nodeBinary: process.execPath, gitBinary: DEFAULT_GIT_BINARY,
    providerBinary: async () => "/fixture/claude",
    providerEnvironment: (provider, privateHome, review) => repositoryProviderEnvironment(provider, privateHome, review, {
      env: {}, readClaudeLogin, readCodexLogin: async () => assert.fail("Codex login read"),
    }),
    providers: { claude, codex: async () => assert.fail("Codex launched") },
  });
  const engine = new WorkflowEngine(store, undefined, {
    claudeLogin: refresh && { readClaudeLogin, refresh },
    workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, checksEnabled: true, repoAllowlist: [source.repo] }),
    repositoryExecutor: executor,
  });
  const finishLlmCall = store.finishLlmCall.bind(store);
  let refused = false;
  store.finishLlmCall = (...args: Parameters<typeof finishLlmCall>) => {
    finishLlmCall(...args);
    if (args[1] === "failed" && !refused) {
      refused = true;
      atFirstRefusal?.(engine);
    }
  };
  const logged: string[] = [];
  const info = console.info, warn = console.warn;
  console.info = (...args: unknown[]) => { logged.push(args.join(" ")); };
  console.warn = (...args: unknown[]) => { logged.push(args.join(" ")); };
  t.after(async () => {
    console.info = info;
    console.warn = warn;
    await engine.stop();
  });
  engine.start();
  engine.activateSubmission(submissionId);
  // Real time: a case may move Date.now past the review deadline.
  const started = performance.now();
  const reviewCalls = () => (store.runDetail(runId)?.llmCalls ?? []).filter(call => call.purpose === "inspector_review");
  for (;;) {
    const latest = store.latestAttemptForNode(submissionId, "inspect");
    if (latest?.state === "error" && latest.retryAt && refresh && !engine.hasInFlightWork()) {
      assert.match(latest.error!, /waiting for Claude Code/);
      assert.equal(store.getRun(runId)?.status, "blocked");
      await engine.reconcileInspectorWaits(latest.retryAt);
    } else if (latest?.state === "completed" || (latest?.state === "error" && !latest.retryAt)) break;
    if (atFirstRefusal && refused && reviewCalls().every(call => call.state !== "running")) {
      await new Promise(resolve => setTimeout(resolve, 300));
      if (reviewCalls().every(call => call.state !== "running")) break;
    }
    if (performance.now() - started > 15_000) throw new Error("timed out waiting for the Local Inspector gate");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const detail = store.runDetail(runId)!;
  const calls = (detail.llmCalls ?? []).filter(call => call.purpose === "inspector_review");
  const latest = store.latestAttemptForNode(submissionId, "inspect")!;
  const recorded = JSON.stringify({ attempts: detail.attempts, events: detail.events, calls, logged });
  for (const secret of [FIRST, SECOND, REFRESH]) assert.ok(!recorded.includes(secret), "no token text is recorded or logged");
  // The Command allowance: spent only once a provider returns, so a refused launch spends nothing.
  return { reads, tokens, deadlines, calls, latest, detail, logged, spent: store.checkRunsSpent(runId, "inspector", null) };
}

test("the original Inspector resumes on a new login without logging CLI errors or private data", async t => {
  let refreshes = 0;
  const stale = { token: FIRST, expiresAt: 1 };
  const h = await harness(t, "lapsed-then-renewed", [stale, stale, { token: SECOND }], () => false,
    undefined, async () => { refreshes++; throw Error("private CLI failure"); });
  assert.equal(refreshes, 1);
  assert.equal(h.latest.state, "completed");
  assert.equal(h.spent, 1);
  assert.equal(h.tokens.length, 1);
  assert.deepEqual(h.calls.map(c => [c.attempt, c.state]), [[1, "failed"], [2, "succeeded"]]);
  assert.doesNotMatch(JSON.stringify([h.detail, h.logged]), /private CLI failure/);
});

test("a revoked copy is retried once with a fresh read of the login, and the review completes", async t => {
  const h = await harness(t, "revoked-then-good", [{ token: FIRST }, { token: SECOND }], token => token === FIRST);
  assert.equal(h.latest.state, "completed", h.latest.error ?? "");
  assert.equal(h.reads, 2, "the login is read again after the provider refused the copy");
  assert.deepEqual(h.tokens, [FIRST, SECOND]);
  assert.equal(h.deadlines[0], h.deadlines[1], "the retry runs inside the same attempt deadline");
  assert.deepEqual(h.calls.map(call => [call.attempt, call.state, call.errorCode]),
    [[1, "failed", "provider_authentication_required"], [2, "succeeded", null]]);
  const note = h.detail.events.find(event => event.kind === "local_inspector_login_refreshed");
  assert.ok(note, "a timeline note records the refreshed login");
  assert.match(JSON.stringify(note.payload), /read the login again and completed/);
  assert.equal(h.detail.run.status === "blocked", false, "no operator card for a recovered review");
  assert.ok(h.logged.some(line => line.includes("event=local_inspector_login_refreshed")));
  assert.equal(h.spent, 1, "the recovered review spends the allowance once");
});

test("a fresh read that returns the same rejected login fails without relaunching and says so", async t => {
  const h = await harness(t, "revoked-then-same", [{ token: FIRST }], () => true);
  assert.equal(h.latest.state, "error");
  assert.equal(h.reads, 2);
  assert.deepEqual(h.tokens, [FIRST], "the refused copy is never sent again");
  assert.match(h.latest.error ?? "", /Claude rejected the login this review copied, and a fresh read of the Claude login returned the same rejected credential/);
  assert.match(h.latest.error ?? "", /sign in again with \/login/);
  assert.match(h.latest.error ?? "", /OAuth token revoked/);
  assert.deepEqual(h.calls.map(call => call.errorCode), ["provider_authentication_required", "provider_authentication_required"]);
  assert.equal(h.detail.summary.recovery?.primary, null, "the operator must repair the login before retrying");
  assert.equal(h.spent, 0, "a refused launch never returned, so it spends nothing");
});

test("a fresh copy that is also refused fails after one retry and names both refusals", async t => {
  const h = await harness(t, "revoked-twice", [{ token: FIRST }, { token: SECOND }], () => true);
  assert.equal(h.latest.state, "error");
  assert.equal(h.reads, 2);
  assert.deepEqual(h.tokens, [FIRST, SECOND], "exactly one retry");
  assert.match(h.latest.error ?? "", /also rejected a fresh copy of its credential/);
  assert.match(h.latest.error ?? "", /Sign in to Claude/);
  assert.equal(h.spent, 0, "neither refused launch returned, so the allowance is untouched");
});

test("a login that lapses before the 20-minute review deadline is not copied, and the message says it expired", async t => {
  // 8 minutes left: enough to start, not enough to outlast the review, so the provider never runs.
  const h = await harness(t, "expires-before-deadline", [{ token: FIRST, expiresAt: Date.now() + 8 * 60_000 }], () => false);
  assert.equal(h.latest.state, "error");
  assert.equal(h.reads, 1);
  assert.deepEqual(h.tokens, [], "a soon-to-expire copy is never launched");
  assert.match(h.latest.error ?? "", /The Claude login has expired or expires before this review's deadline/);
  assert.match(h.latest.error ?? "", /Open Claude Code so it refreshes the login/);
  assert.doesNotMatch(h.latest.error ?? "", /Sign in to Claude or configure/);
  assert.equal(h.spent, 0);
});

test("a revoked copy whose fresh read finds a login lapsing before the deadline says the login expired", async t => {
  const h = await harness(t, "revoked-then-expiring", [{ token: FIRST }, { token: SECOND, expiresAt: Date.now() + 8 * 60_000 }],
    token => token === FIRST);
  assert.equal(h.latest.state, "error");
  assert.equal(h.reads, 2);
  assert.deepEqual(h.tokens, [FIRST]);
  assert.match(h.latest.error ?? "", /The Claude login has expired or expires before this review's deadline/);
  assert.doesNotMatch(h.latest.error ?? "", /Sign in to Claude or configure/);
  assert.equal(h.spent, 0);
});

for (const [label, second] of [["missing", null]] as const) {
  test(`a fresh read that finds the login ${label} asks the operator to sign in`, async t => {
    const h = await harness(t, `revoked-then-${label}`, [{ token: FIRST }, second], token => token === FIRST);
    assert.equal(h.latest.state, "error");
    assert.equal(h.reads, 2);
    assert.deepEqual(h.tokens, [FIRST]);
    assert.match(h.latest.error ?? "", /Sign in to Claude or configure CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY/);
    assert.equal(h.spent, 0);
  });
}

test("a login missing before the first launch is not retried", async t => {
  const h = await harness(t, "missing-first", [null], () => false);
  assert.equal(h.latest.state, "error");
  assert.equal(h.reads, 1);
  assert.deepEqual(h.tokens, []);
  assert.equal(h.calls.length, 1);
  assert.equal(h.spent, 0);
});

test("a refusal that arrives as the attempt deadline passes is not retried", async t => {
  const now = Date.now;
  t.after(() => { Date.now = now; });
  const h = await harness(t, "revoked-at-deadline", [{ token: FIRST }, { token: SECOND }], token => token === FIRST, () => {
    const late = now() + 60 * 60_000;
    Date.now = () => late;
  });
  assert.equal(h.reads, 1, "the login is not read again");
  assert.deepEqual(h.tokens, [FIRST], "a single launch");
  assert.deepEqual(h.calls.map(call => call.errorCode), ["provider_authentication_required"], "no retry call is started");
});

test("a refusal that arrives as the daemon shuts down is not retried", async t => {
  const h = await harness(t, "revoked-at-shutdown", [{ token: FIRST }, { token: SECOND }], token => token === FIRST,
    engine => { void engine.stop(); });
  assert.equal(h.reads, 1, "the login is not read again");
  assert.deepEqual(h.tokens, [FIRST], "a single launch");
  assert.deepEqual(h.calls.map(call => call.errorCode), ["provider_authentication_required"], "no retry call is started");
});
