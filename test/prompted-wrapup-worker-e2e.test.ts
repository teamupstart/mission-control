import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { VERIFY_FAILURE_CAP } from "../src/server/foreman/queue-machine.ts";
import { LIVE_RUN_DRAINING_CODE } from "../src/shared/daemon-protocol.ts";
import { GOAL_OPERATOR_HANDOFF_ONLY } from "../src/shared/goal.ts";
import { FOREMAN_LIVE_REMAINING_MS_HEADER, INTENT_MAX } from "../src/shared/protocol.ts";
import { isWrapupPayload } from "../src/shared/queue.ts";
import type { Session, SessionDiff, SessionQueue, WorkItem } from "../src/shared/types.ts";
import type { WorkflowStagedEvidenceList } from "../src/shared/workflow.ts";
import { mkMuxHandle, mkTaskSummary } from "./helpers/session-fixture.ts";
import { waitForWorkerObservation } from "./helpers/worker-observation.ts";
import { tempDir } from "./temp-root.mjs";

// The `prompted` wrap-up trigger, driven END TO END: the real worker binary, a stub
// daemon, and a fake `claude`.
//
// WHY THIS EXISTS ALONGSIDE prompted-wrapup.test.ts, which is a much cheaper table
// test. That one covers `decidePromptedWrapup` / `planPromptedWrapup` - the pure
// policy - and it cannot reach any of the properties below, for two reasons:
//
//   1. `processPromptedWrapup` and `processTarget` are unexported, and exporting them
//      to test them would still leave (2).
//   2. The properties at stake are LOOP behaviours, not decisions. "A failed read must
//      not fire twice", "a broken verifier must not spin", "give up after N strikes"
//      are all statements about what a running worker does over WALL-CLOCK TIME across
//      several ticks. A pure function called once cannot be wrong about any of them.
//
// Each of these three regressions shipped and had to be found by hand. What makes them
// catchable here is timing: the worker sleeps IDLE_MS (4s) after a pass that advanced
// nothing and only BETWEEN_MS (400ms) after one that did, so "did this tick honestly
// report getting nowhere" is directly observable as elapsed time.

const WORKER = fileURLToPath(new URL("../src/server/foreman/worker.ts", import.meta.url));
const PROJECT = fileURLToPath(new URL("..", import.meta.url));

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = tempDir(prefix);
  temps.push(dir);
  return dir;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * How long to keep the worker alive after the behaviour under test has been observed,
 * before concluding it did not ALSO do something it shouldn't.
 *
 * One full idle cadence plus margin: the worker's loop is `IDLE_MS = 4000`
 * (`src/server/foreman/worker.ts`), so a tick that should not happen would land inside
 * this window. Anything shorter proves only that the next tick had not arrived yet.
 */
const IDLE_SETTLE_MS = 5_500;

/**
 * A stand-in for `claude -p` that records every invocation with a timestamp.
 *
 * The timestamps are the point: the strike-cap test asserts on the GAP between calls,
 * which is the only thing that distinguishes "three unhurried ticks gave up" from "a
 * hot loop burned three model calls in a second".
 *
 * It drains stdin before answering because `runClaudeText` writes the whole prompt
 * there and ends it - a child that exits without reading leaves the parent writing to
 * a closed pipe.
 */
function mkFakeClaude(opts: { fail: boolean; completions?: boolean[]; requiredCompletionText?: string }): { bin: string; log: string } {
  const dir = tmp("fake-claude-");
  const log = join(dir, "calls.log");
  const bin = join(dir, "claude");
  const body = opts.fail
    ? `process.stderr.write("the model is broken"); process.exit(1);`
    : opts.completions
      ? `
  const call = fs.readFileSync(process.env.FAKE_CLAUDE_LOG, "utf8").split("\\n").filter(Boolean).length;
  const completions = ${JSON.stringify(opts.completions)};
  const requiredText = ${JSON.stringify(opts.requiredCompletionText ?? "")};
  const complete = completions[Math.min(call - 1, completions.length - 1)] && Buffer.concat(chunks).toString("utf8").includes(requiredText);
  process.stdout.write(JSON.stringify({ result: JSON.stringify({ complete, summary: complete ? "the ask was satisfied" : "background work is still pending", gaps: [] }) }));`
      : `process.stdout.write(JSON.stringify({ result: JSON.stringify({ complete: true, summary: "the ask was satisfied", gaps: [] }) }));`;
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, Date.now() + "\\n");
  ${body}
});
`,
  );
  chmodSync(bin, 0o755);
  writeFileSync(log, "");
  return { bin, log };
}

/** Invocation timestamps, oldest first. */
function claudeCalls(log: string): number[] {
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(Number);
}

// ---- the stub daemon ----

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

interface Stub {
  port: number;
  calls: Recorded[];
  requestTrail: string[];
  close: () => Promise<void>;
  /** Every recorded call to one route, by `METHOD /path` prefix match. */
  to: (method: string, path: string) => Recorded[];
}

/**
 * The daemon surface the worker actually reaches on this path, and nothing else.
 *
 * `route` gets first refusal on every request, which is how a test injects the one
 * failure it is about (a 500 on the queue read) without having to model the rest.
 */
async function startStub(
  route: (req: IncomingMessage, url: URL, body: string) =>
    { status: number; json: unknown } | ((req: IncomingMessage, res: ServerResponse) => void) | null,
  traceRoutes?: ReadonlyMap<string, string>,
): Promise<Stub> {
  const calls: Recorded[] = [];
  const requestTrail: string[] = [];
  let tracedRequests = 0;
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const operation = req.method === "POST" ? traceRoutes?.get(url.pathname) : undefined;
    if (operation && tracedRequests < 12) {
      const request = `${operation} #${++tracedRequests}`;
      requestTrail.push(`${request} started`);
      req.once("end", () => requestTrail.push(`${request} body completed`));
      req.once("close", () => {
        if (!req.complete) requestTrail.push(`${request} body aborted`);
      });
      res.once("finish", () => requestTrail.push(`${request} response finished (HTTP ${res.statusCode})`));
      res.once("close", () => {
        if (req.complete && !res.writableFinished) requestTrail.push(`${request} response aborted`);
      });
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let parsed: unknown = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = raw;
      }
      calls.push({ method: req.method ?? "GET", path: url.pathname, body: parsed });
      const routed = route(req, url, raw);
      if (typeof routed === "function") return routed(req, res);
      // Existing fixture routes use a generic 200/null for unmodelled reads.
      let answer = routed;
      if (!routed || (routed.status === 200 && routed.json === null)) {
        if (url.pathname === "/api/health") answer = { status: 200, json: { ok: true } };
        if (url.pathname.endsWith("/workflow-input-decisions")) answer = { status: 200, json: [] };
      }
      const status = answer?.status ?? 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer ? answer.json : null));
    });
  };
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    calls,
    requestTrail,
    to: (method, path) => calls.filter((c) => c.method === method && c.path === path),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** A session the prompted trigger would fire on: Claude, hooked, fresh, settled, with a goal. */
function mkSession(cwd: string, over: Partial<Session> = {}): Session {
  const now = Date.now();
  return {
    blocker: null,
    awaiting: null,
    id: "s1",
    agent: "claude",
    name: "work",
    runtime: "terminal",
    // A dispatched worktree session, as participate-always semantics modeled it.
    foremanInvite: "dispatch",
    nameSource: "tmux",
    state: "idle",
    cwd,
    gitBranch: "feature",
    gitRoot: cwd,
    repoRoot: cwd,
    pid: 1,
    tty: "ttys001",
    permissionMode: null,
    terminals: [mkMuxHandle({ session: "work", windowName: "w", windowIndex: 0, paneId: "%1" })],
    agentSessionId: "agent-1",
    transcriptPath: null,
    instrumented: true,
    stateConfirmed: true,
    hooksSeen: true,
    activity: "idle",
    startedAt: now - 600_000,
    firstSeen: now - 600_000,
    lastSeen: now,
    // Settled well past SETTLE_MS, and re-stamped on every read below so it stays that
    // way however long a test runs.
    lastActivity: now - 120_000,
    workCycle: {
      logicalKey: "agent-1",
      generation: 1,
      active: false,
      completedAt: now - 120_000,
      updatedAt: now - 120_000,
    },
    pendingReviews: 0, openQuestions: 0,
    task: null,
    prUrl: null,
    prNumber: null,
    prState: null,
    prChecks: null,
    meta: null,
    effortBaselineReady: false,
    pendingEffort: null,
    note: null,
    cost: null,
    goal: { text: "Add retry handling.", source: "model", updatedAt: now },
    queue: null,
    pendingTurns: [],
    orphanedQueue: null,
    inspector: null,
    pipeline: null,
    paneDialog: null,
    ...over,
  };
}

function mkQueue(cwd: string, over: Partial<SessionQueue> = {}): SessionQueue {
  return {
    noteKey: "agent-1",
    cwd,
    branch: "feature",
    wrapupAskedAt: null,
    wrapupAnswer: null,
    promptedGoal: null,
    promptedEvidence: null,
    promptedActivityAt: null,
    promptedLegacyCutoverGeneration: null,
    promptedConsumedGeneration: null,
    promptedDirectHandoff: null,
    promptedDecision: null,
    updatedAt: 0,
    items: [],
    ...over,
  };
}

const GOAL = "make the uploader retry on a 500";
const goalRecord = {
  noteKey: "agent-1",
  text: GOAL,
  source: "model",
  objective: GOAL,
  prompt: GOAL,
  focus: GOAL,
  relationship: "initial",
  rationale: "This is the session's initial objective.",
  objectiveVersion: 1,
  promptRevision: 1,
  resolvedPromptRevision: 1,
  pendingPrompts: [],
  updatedAt: 0,
};

/** The worker's own first log line, from `worker.ts`. Its stdout, never stderr. */
const WORKER_READY = "Foreman worker started";

/** How long the worker may take to announce itself before the action budget starts. */
const BOOT_MS = 30_000;

/**
 * Boot the real worker against a stub daemon, let it run, then stop it.
 *
 * SIGTERM rather than SIGKILL: the worker's shutdown handler kills the headless
 * children it spawned, and a leaked `claude` writing to a log this test then reads
 * would make the assertions flaky rather than just slow.
 */
async function runWorker(
  opts: {
    port: number;
    claudeBin: string;
    claudeLog: string;
    ms: number;
    until?: (output: string) => boolean;
    /** The worker's state directory, when a test reads what it wrote there. */
    home?: string;
  },
): Promise<string> {
  let out = "";
  const child: ChildProcess = spawn(
    process.execPath,
    ["--import", "tsx", WORKER],
    {
      cwd: PROJECT,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        MISSION_PORT: String(opts.port),
        MISSION_HOME: opts.home ?? tmp("mission-pw-e2e-"),
        MISSION_CLAUDE_BIN: opts.claudeBin,
        MISSION_CLAUDE_TRANSPORT: "print",
        FAKE_CLAUDE_LOG: opts.claudeLog,
        // A standalone Foreman now initializes the login-shell contract. Keep this fixture
        // independent of an operator's startup files: Node refuses `-ilc` immediately, so
        // the worker exercises deterministic inherited-PATH degradation instead.
        SHELL: process.execPath,
        // The trigger requires a settled idle session; the fixtures above are two
        // minutes idle, so this only keeps the test honest about which gate it passed.
        FOREMAN_QUEUE_SETTLE_MS: "1000",
        FOREMAN_EVAL_DEBOUNCE_MS: "60000",
      },
    },
  );
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  /**
   * The worker announcing itself on stdout. It is the boundary between BOOTING and WORKING,
   * and the two need separate budgets: spawning `node --import tsx` over this repository
   * compiles the worker's whole import graph, and on a loaded machine that alone can outlast
   * the action budget a caller passed. Counting boot against that budget is what turns "the
   * machine was busy" into "the worker never acted".
   */
  let stdout = "";
  child.stdout?.on("data", (d: string) => { stdout += d; out += d; });
  // Stderr is RECORDED but never counts as booted. Node prints `ExperimentalWarning` and
  // friends to stderr before a line of the worker's own output exists, so treating any
  // stderr byte as the start signal hands the action budget away to a warning and quietly
  // reinstates the defect this split exists to fix.
  child.stderr?.on("data", (d: string) => { out += d; });
  // Matched against the ACCUMULATED stdout rather than one chunk: a pipe may split the line.
  const booted = (): boolean => stdout.includes(WORKER_READY);
  const bootDeadline = Date.now() + BOOT_MS;
  while (!booted() && Date.now() < bootDeadline && !opts.until?.(out)) await sleep(25);

  await waitForWorkerObservation(() => opts.until?.(out) ?? false, opts.ms);
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const hard = setTimeout(() => child.kill("SIGKILL"), 3000);
    hard.unref?.();
    child.on("close", () => {
      clearTimeout(hard);
      resolve();
    });
  });
  return out;
}

/** The config every test runs under; `over` picks the trigger and the action. */
function cfg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    mode: "dry-run",
    repoAllowlist: [],
    autoApproveAccess: true,
    // `off`, so a triage path that does run spawns exactly one reviewer rather than
    // the two `shadow` would - the claude call count is an assertion here.
    triage: "off",
    maxFixAttempts: 3,
    maxFixRounds: 10,
    wrapupTriggers: ["prompted"],
    wrapup: "ask",
    keepShipTasksMoving: true,
    shipRecoveryMinutes: 20,
    autoBacklog: false,
    ...over,
  };
}

// Every case owns its temp homes, fake-agent log, worker process, and loopback port. Running
// four at a time preserves the real wall-clock cadence assertions without serializing their
// independent idle windows. The bound matches the E2E per-host ceiling and avoids a process
// burst when this file runs beside the rest of the unit suite.
describe("prompted wrap-up worker", { concurrency: 4 }, () => {

test("a queued Foreman send holds daemon admission through its drain refund without invoking a model", async t => {
  const repo = tmp("foreman-drain-queue-");
  const fake = mkFakeClaude({ fail: false });
  const item: WorkItem = {
    id: "queued-item", noteKey: "agent-1", seq: 0, intent: "Add retry handling.", state: "queued",
    round: 1, baseSha: null, transcriptAnchor: null, gaps: [], sendAttempts: 2, verifyFailures: 0,
    escalationReason: null, lastVerdict: null, approvedAt: null, proposedPayload: null,
    recoveredAt: null, revision: 0, createdAt: 0, updatedAt: 0, sentAt: null, completedAt: null,
  };
  const session = mkSession(repo, { queue: {
    openCount: 1, totalCount: 1, inFlightState: null, inFlightIntent: null, round: 1,
    blockingGaps: 0, verifiedCount: 0, escalatedCount: 0, drained: false,
    wrapupAskedAt: null, wrapupAnswered: false, updatedAt: 0,
  } });
  const queue = mkQueue(repo, { items: [item] });
  const order: string[] = [];
  let grant: ServerResponse | null = null;
  let grantedId: string | undefined;
  let drained = false;
  let released = false;
  const stub = await startStub((_req, url, raw) => {
    const path = url.pathname;
    if (path === "/api/foreman/config") return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo] }) };
    if (path === "/api/foreman/heartbeat") {
      const request = JSON.parse(raw) as { liveWork?: { kind: string; id: string } };
      if (!request.liveWork) return { status: 200, json: { leader: true, liveRun: drained ? "draining" : "live" } };
      if (request.liveWork.kind === "acquire") {
        if (drained) return { status: 409, json: { code: LIVE_RUN_DRAINING_CODE } };
        order.push("acquire");
        grantedId = request.liveWork.id;
        return (_incoming, res) => {
          grant = res;
          res.once("close", () => {
            if (grant !== res) return;
            grant = null;
            order.push("grant disconnected before release");
          });
          res.writeHead(200, { [FOREMAN_LIVE_REMAINING_MS_HEADER]: "10000" });
          res.write("\n");
        };
      }
      if (request.liveWork.id === grantedId && grant && !grant.destroyed) {
        const response = grant;
        grant = null;
        order.push("release");
        response.end();
      } else order.push("unowned release");
      released = true;
      return { status: 204, json: null };
    }
    if (path === "/api/sessions") return { status: 200, json: [session] };
    if (path === "/api/reviews" || path === "/api/queues") return { status: 200, json: [] };
    if (path.endsWith("/goal")) return { status: 200, json: goalRecord };
    if (path.endsWith("/queue")) return { status: 200, json: queue };
    if (path.endsWith("/state")) {
      const patch = JSON.parse(raw) as { state: WorkItem["state"]; sendAttempts: number };
      order.push(`${patch.state}:${patch.sendAttempts}:${grant && !grant.destroyed ? "owned" : "unowned"}`);
      item.state = patch.state;
      item.sendAttempts = patch.sendAttempts;
      return { status: 200, json: item };
    }
    if (path.endsWith("/inject")) {
      order.push("inject");
      drained = true;
      return { status: 409, json: { error: "timed drain", code: LIVE_RUN_DRAINING_CODE, pasted: false } };
    }
    if (path.endsWith("/diff")) return { status: 200, json: { ok: true, headSha: "head", patch: "", truncated: false } };
    if (path.endsWith("/transcript")) return { status: 200, json: { messages: [], truncated: false } };
    return { status: 200, json: null };
  });
  t.after(stub.close);
  const output = await runWorker({ port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 15_000, until: () => released });
  assert.deepEqual(order, ["acquire", "sending:3:owned", "inject", "queued:2:owned", "release"], output);
  assert.equal(readFileSync(fake.log, "utf8"), "", output);
});

test("automatic queue wrap-up holds daemon admission until its answer is saved", async t => {
  const repo = tmp("foreman-drain-wrapup-");
  const fake = mkFakeClaude({ fail: false });
  const item: WorkItem = {
    id: "completed-item", noteKey: "agent-1", seq: 0, intent: "Add retry handling.", state: "verified",
    round: 1, baseSha: null, transcriptAnchor: null, gaps: [], sendAttempts: 1, verifyFailures: 0,
    escalationReason: null, lastVerdict: null, approvedAt: null, proposedPayload: null,
    recoveredAt: null, revision: 0, createdAt: 0, updatedAt: 0, sentAt: 0, completedAt: 1,
  };
  const queue = mkQueue(repo, { items: [item] });
  const session = mkSession(repo, { queue: {
    openCount: 0, totalCount: 1, inFlightState: null, inFlightIntent: null, round: 1,
    blockingGaps: 0, verifiedCount: 1, escalatedCount: 0, drained: true,
    wrapupAskedAt: null, wrapupAnswered: false, updatedAt: 0,
  } });
  const order: string[] = [];
  let grant: ServerResponse | undefined;
  let grantedId: string | undefined;
  let expired = false;
  let sentText: string | undefined;
  const stub = await startStub((req, url, raw) => {
    const path = url.pathname;
    if (path === "/api/foreman/config") return { status: 200, json: cfg({
      mode: "live", repoAllowlist: [repo], wrapupTriggers: ["drain"], wrapup: "pr",
    }) };
    if (path === "/api/foreman/heartbeat") {
      const { liveWork } = JSON.parse(raw) as { liveWork?: { kind: string; id: string } };
      if (!liveWork) return { status: 200, json: { leader: true, liveRun: expired ? "draining" : "live" } };
      if (liveWork.kind === "acquire") {
        if (expired) return { status: 409, json: { code: LIVE_RUN_DRAINING_CODE } };
        order.push("acquire");
        grantedId = liveWork.id;
        return (_incoming, res) => {
          grant = res;
          res.once("close", () => {
            if (grant !== res) return;
            grant = undefined;
            order.push("grant disconnected before release");
          });
          res.writeHead(200, { [FOREMAN_LIVE_REMAINING_MS_HEADER]: "10000" });
          res.write("\n");
        };
      }
      if (liveWork.id === grantedId && grant && !grant.destroyed) {
        const response = grant;
        grant = undefined;
        order.push("release");
        response.end();
      } else order.push("unowned release");
      return { status: 204, json: null };
    }
    if (path === "/api/sessions") return { status: 200, json: [session] };
    if (path === "/api/reviews" || path === "/api/queues") return { status: 200, json: [] };
    if (path.endsWith("/goal")) return { status: 200, json: goalRecord };
    if (path.endsWith("/queue") && req.method === "GET") return { status: 200, json: queue };
    if (path.endsWith("/workflow-completion")) return { status: 200, json: { claimed: false, reason: "no_binding" } };
    if (path.endsWith("/queue/wrapup/drain")) {
      order.push("mark");
      queue.wrapupAskedAt = Date.now();
    }
    if (path.endsWith("/inject")) {
      order.push("inject");
      sentText = (JSON.parse(raw) as { text: string }).text;
      expired = true;
    }
    if (path.endsWith("/queue/wrapup") && req.method === "PUT") {
      order.push(grant && !grant.destroyed ? "owned answer" : "unowned answer");
      queue.wrapupAnswer = (JSON.parse(raw) as { answer: string }).answer;
    }
    return { status: 200, json: null };
  });
  t.after(stub.close);
  const output = await runWorker({ port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 15_000,
    until: () => order.some(event => ["release", "unowned release", "unowned answer", "grant disconnected before release"].includes(event)) });
  assert.deepEqual(order, ["acquire", "mark", "inject", "owned answer", "release"], output);
  assert.ok(sentText, "the worker submitted a nonempty wrap-up");
  assert.equal(queue.wrapupAnswer, sentText);
  assert.equal(readFileSync(fake.log, "utf8"), "", output);
});

test("a daemon blip on the queue read never double-fires a wrap-up, and never stalls triage", async () => {
  // The bug this pins: `client.queue()` used to coerce a throw to `null`, and `null` is
  // ALSO the honest answer for "this session has no queue". So a 500 on that one route
  // read as "no queue here", which disarms BOTH of the trigger's double-fire guards -
  // the overlap rule and the once-per-generation consume - and the worker fired a
  // fresh wrap-up every pass. Reverting the fix produced ten shipping actions
  // in nine seconds against a session that had already been shipped once.
  //
  // The second half is the fix's OWN regression: the bail was first written above the
  // needs-you branch, so the same flaky route stalled every human-blocking session on
  // the box, not just the wrap-ups. Triage never needed the queue for anything but
  // optional context, so it must still run.
  const repo = tmp("pw-repo-");
  const fake = mkFakeClaude({ fail: false });
  const sessions = [
    mkSession(repo),
    mkSession(repo, {
      id: "s2",
      agentSessionId: "agent-2",
      name: "asking",
      state: "awaiting_input",
      activity: "May I write to config.json?",
      lastActivity: Date.now() - 5_000,
    }),
    mkSession(repo, {
      id: "s3",
      agent: "codex",
      agentSessionId: null,
      name: "operator-codex",
      state: "awaiting_input",
      activity: "Run this command?",
      instrumented: false,
      hooksSeen: false,
      lastActivity: Date.now() - 5_000,
      queue: {
        openCount: 1,
        totalCount: 1,
        inFlightState: null,
        inFlightIntent: null,
        round: 0,
        blockingGaps: 0,
        verifiedCount: 0,
        escalatedCount: 0,
        drained: false,
        wrapupAskedAt: null,
        wrapupAnswered: false,
        updatedAt: 0,
      },
    }),
  ];

  const stub = await startStub((req, url) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") return { status: 200, json: cfg() };
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      // Re-stamped per read so "settled idle" stays true for the whole run.
      const now = Date.now();
      return {
        status: 200,
        json: sessions.map((s) => ({
          ...s,
          lastSeen: now,
          lastActivity: s.id === "s1" ? now - 120_000 : now - 5_000,
        })),
      };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    // THE BLIP: the one route under test, broken for the whole run.
    if (p.endsWith("/queue")) return { status: 500, json: { error: "down" } };
    if (p.endsWith("/note")) return { status: 200, json: null };
    if (p.endsWith("/pane")) return { status: 200, json: { text: null } };
    if (p.endsWith("/goal")) return { status: 200, json: { prompt: GOAL, text: GOAL, updatedAt: 0 } };
    // EVERY OTHER PIECE OF EVIDENCE IS HEALTHY, deliberately. The broken queue read has
    // to be the only reason nothing fires - serve a null diff here and the wrap-up dies
    // one step later on missing evidence, which passes this test for the wrong reason
    // and lets the regression back in unnoticed.
    if (p.endsWith("/transcript")) {
      return {
        status: 200,
        json: { messages: [{ role: "user", text: GOAL, tools: [] }], truncated: false },
      };
    }
    if (p.endsWith("/diff")) {
      return {
        status: 200,
        json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc" },
      };
    }
    if (p.endsWith("/standards")) return { status: 200, json: { docs: [], truncated: false } };
    return { status: 200, json: null };
  });

  const out = await runWorker({ port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 9000 });
  await stub.close();

  // Nothing typed, nothing retired: an unread queue decided nothing at all.
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/inject")).length, 0, out);
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/wrapup/prompted")).length, 0, out);
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/wrapup/asked")).length, 0, out);
  // ...and it did not decide it over and over. Ten fires in nine seconds was the
  // pre-fix signature; a correctly-bailing tick reports "nothing here" and sleeps
  // IDLE_MS, so nine seconds is a handful of passes at most.
  assert.ok(
    stub.calls.filter((c) => c.path.endsWith("/queue")).length <= 12,
    `queue read spun: ${stub.calls.filter((c) => c.path.endsWith("/queue")).length}\n${out}`,
  );

  // The session with an unanswered question was still triaged. `GET .../note` is
  // `processSession`'s idempotency read and nothing else on this path makes it, so it
  // is the honest witness that triage ran despite the broken queue route.
  assert.ok(
    stub.calls.some((c) => c.method === "GET" && c.path === "/api/sessions/s2/note"),
    `triage stalled behind the queue read\n${out}`,
  );
  assert.equal(
    stub.calls.some((c) => c.path === "/api/sessions/s3/note"),
    false,
    `operator-started Codex crossed the hook boundary\n${out}`,
  );
});

test("a changed-file chat retires before verification or shipping", async () => {
  const repo = tmp("pw-chat-repo-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo, {
    task: mkTaskSummary({ kind: "chat", workflowId: null }),
  });
  let queue = mkQueue(repo);
  let retired = false;

  const stub = await startStub((_req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      return {
        status: 200,
        json: [{ ...session, lastSeen: now, lastActivity: now - 120_000 }],
      };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goalRecord };
    // No binding: the daemon's ownership answer for an unbound session.
    if (p === "/api/sessions/s1/plan-publication") return { status: 200, json: { owner: "skill" } };
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: {
          ok: true,
          patch: "diff --git a/notes.txt b/notes.txt\n+conversation note\n",
          truncated: false,
          headSha: "chat-head",
        },
      };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as {
        goal: string;
        evidenceMarker: string;
        activityAt: number;
      };
      queue = {
        ...queue,
        promptedGoal: body.goal,
        promptedEvidence: body.evidenceMarker,
        promptedActivityAt: body.activityAt,
        updatedAt: Date.now(),
      };
      retired = true;
      return { status: 200, json: { ok: true } };
    }
    return { status: 200, json: null };
  });

  const out = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    // `until` ends this the moment the retire lands, so the ceiling only decides how long a
    // real hang takes to report. At 5s it was 1.3s of headroom over a run that takes 2.7 to
    // 3.7s on an idle machine, and it duly failed on a loaded one - reporting "the chat was
    // never retired" for a worker that simply had not got there yet. Every sibling case in
    // this file already sits at 20s or more.
    ms: 20_000,
    until: () => retired,
  });
  await stub.close();

  assert.equal(retired, true, out);
  assert.ok(stub.to("GET", "/api/sessions/s1/plan-publication").length > 0, `retired without reading the binding\n${out}`);
  assert.equal(stub.to("GET", "/api/sessions/s1/diff").length, 0, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, out);
  assert.equal(claudeCalls(fake.log).length, 0, out);
});

/**
 * A chat whose binding answer the worker cannot read. Retiring it as human-ended would consume
 * a completion its Foreman Complete binding may own, so the worker holds and asks again.
 */
test("an unreadable binding holds a chat completion instead of retiring it", async () => {
  const repo = tmp("pw-chat-unreadable-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo, { task: mkTaskSummary({ kind: "chat", workflowId: null }) });
  const queue = mkQueue(repo);

  const stub = await startStub((_req, url) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      return { status: 200, json: [{ ...session, lastSeen: now, lastActivity: now - 120_000 }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goalRecord };
    if (p === "/api/sessions/s1/plan-publication") {
      return { status: 200, json: { owner: "unavailable", reason: "The workflow binding is paused or orphaned; resolve its ownership before publication" } };
    }
    return { status: 200, json: null };
  });

  // No `until`: the property is that nothing happens, so the worker runs two idle cadences.
  const out = await runWorker({ port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 2 * IDLE_SETTLE_MS });
  await stub.close();

  assert.ok(stub.to("GET", "/api/sessions/s1/plan-publication").length >= 2, `the binding was never re-read\n${out}`);
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/wrapup/prompted")).length, 0, `retired on an unreadable binding\n${out}`);
  assert.equal(stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, out);
  assert.equal(claudeCalls(fake.log).length, 0, out);
  assert.equal(
    out.split("the workflow binding's ownership could not be read").length - 1,
    1,
    `the held binding was not logged exactly once for its generation\n${out}`,
  );
});

/**
 * The console bind chip attaches a Foreman Complete binding and never writes
 * `task.workflowId`. That binding is the chat's explicit Workflow: the completion reaches the
 * verifier and claims the bound run, through the session whose hooks lapsed and whose idle
 * only the transcript poller observed.
 */
test("a chip-bound chat with a lapsed hook reaches verification and claims its binding", async () => {
  const repo = tmp("pw-chat-chip-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo, {
    task: mkTaskSummary({ kind: "chat", workflowId: null }),
    instrumented: false,
    stateConfirmed: true,
  });
  const stopAt = Date.now() - 120_000;
  let queue = mkQueue(repo);

  const stub = await startStub((_req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      return { status: 200, json: [{ ...session, lastSeen: Date.now(), lastActivity: stopAt }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goalRecord };
    if (p === "/api/sessions/s1/plan-publication") {
      return {
        status: 200,
        json: { owner: "workflow", bindingId: "binding-chip", workflowVersionId: "wfv-1", triggerMode: "foreman_complete" },
      };
    }
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc123" },
      };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: {
          messages: [{ role: "user", text: GOAL, tools: [] }, { role: "assistant", text: "Added a retry.", tools: [] }],
          truncated: false,
        },
      };
    }
    if (p === "/api/sessions/s1/workflow-completion") {
      const body = JSON.parse(raw) as { expectedWorkCycle: { generation: number } };
      queue = { ...queue, promptedConsumedGeneration: body.expectedWorkCycle.generation, updatedAt: Date.now() };
      return { status: 200, json: { claimed: true, runId: "run-chip", submissionId: "sub-1", state: "started" } };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/queue/wrapup/prompted") return { status: 200, json: { ok: true } };
    if (p === "/api/sessions/s1/inject") return { status: 200, json: { ok: true } };
    return { status: 200, json: null };
  });

  const out = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 20_000,
    until: () => stub.to("POST", "/api/sessions/s1/workflow-completion").length > 0,
  });
  await stub.close();

  const claims = stub.to("POST", "/api/sessions/s1/workflow-completion");
  assert.equal(claims.length, 1, `expected exactly one workflow claim\n${out}`);
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/wrapup/prompted")).length, 0, `retired as human-ended\n${out}`);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, `Straight to PR ran beside the binding\n${out}`);
  assert.equal(claudeCalls(fake.log).length, 1, out);
  assert.match(out, /workflow claimed prompted completion for run run-chip/);
});

const CHIP_BINDING = { owner: "workflow", bindingId: "binding-chip", workflowVersionId: "wfv-1", triggerMode: "foreman_complete" };

/**
 * A chip-bound chat whose one work-queue item is verified, so its queue has drained and the drain
 * trigger owns the wrap-up. `planPublication` answers the binding read; `completion` answers the
 * Workflow claim. Every write the drain could make is recorded by the stub.
 */
async function drainedChatStub(
  repo: string,
  opts: { planPublication: () => { status: number; json: unknown }; completion?: { status: number; json: unknown } },
): Promise<Stub> {
  const now = Date.now();
  const session = mkSession(repo, {
    task: mkTaskSummary({ kind: "chat", workflowId: null }),
    queue: {
      openCount: 0, totalCount: 1, inFlightState: null, inFlightIntent: null, round: 0, blockingGaps: 0,
      verifiedCount: 1, escalatedCount: 0, drained: true, wrapupAskedAt: null, wrapupAnswered: false, updatedAt: now,
    },
  });
  const queue = mkQueue(repo, {
    items: [{
      id: "item-1", noteKey: "agent-1", seq: 0, intent: "Add retry handling to the uploader.", state: "verified",
      round: 0, baseSha: null, transcriptAnchor: null, gaps: [], sendAttempts: 1, verifyFailures: 0,
      escalationReason: null, lastVerdict: "done", approvedAt: null, proposedPayload: null, recoveredAt: null,
      revision: 1, createdAt: now - 300_000, updatedAt: now - 200_000, sentAt: now - 300_000, completedAt: now - 200_000,
    }],
  });
  return startStub((_req, url) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapupTriggers: ["drain"], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      return { status: 200, json: [{ ...session, lastSeen: Date.now(), lastActivity: Date.now() - 120_000 }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goalRecord };
    if (p === "/api/sessions/s1/plan-publication") return opts.planPublication();
    if (p === "/api/sessions/s1/diff") {
      return { status: 200, json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc123" } };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/workflow-completion") return opts.completion ?? { status: 200, json: null };
    if (p.startsWith("/api/sessions/s1/queue/wrapup")) return { status: 200, json: { ok: true } };
    if (p === "/api/sessions/s1/inject") return { status: 200, json: { ok: true } };
    return { status: 200, json: null };
  });
}

/**
 * An `until` that is met only after `cond` has held for `windowMs` more, so the worker stays alive
 * through a further idle cadence and a hold that lapses on its next tick is still observed.
 */
function andThenObserve(cond: (out: string) => boolean, windowMs: number): (out: string) => boolean {
  let seenAt = 0;
  return (out) => {
    if (seenAt === 0 && cond(out)) seenAt = Date.now();
    return seenAt > 0 && Date.now() - seenAt >= windowMs;
  };
}

/** Every write by which a drained queue's wrap-up could act. */
function drainWrites(stub: Stub): Recorded[] {
  return stub.calls.filter((c) => c.method === "POST" && (c.path.startsWith("/api/sessions/s1/queue/wrapup") || c.path === "/api/sessions/s1/inject"));
}

test("a drained chat whose binding cannot be read holds its wrap-up and names why", async () => {
  const repo = tmp("pw-drain-unreadable-");
  const fake = mkFakeClaude({ fail: false });
  const stub = await drainedChatStub(repo, { planPublication: () => ({ status: 503, json: { error: "Workflow manager unavailable" } }) });
  // Two idle cadences, so a hold that lapsed into a skip or an ask on a later tick would show.
  const out = await runWorker({ port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 2 * IDLE_SETTLE_MS });
  await stub.close();

  assert.ok(stub.to("GET", "/api/sessions/s1/plan-publication").length >= 2, `the binding was not re-read\n${out}`);
  assert.deepEqual(drainWrites(stub), [], `the drain retired, asked or shipped on an unreadable binding\n${out}`);
  assert.equal(stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, out);
  assert.match(out, /automatic wrap-up held - the workflow binding's ownership could not be read: the ownership read failed/);
});

test("a drained chip-bound chat whose claim finds no binding holds instead of shipping", async () => {
  const repo = tmp("pw-drain-nobinding-");
  const fake = mkFakeClaude({ fail: false });
  const stub = await drainedChatStub(repo, {
    planPublication: () => ({ status: 200, json: CHIP_BINDING }),
    completion: { status: 200, json: { claimed: false, reason: "no_binding" } },
  });
  const out = await runWorker({
    port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 20_000 + IDLE_SETTLE_MS,
    until: andThenObserve((o) => o.includes("binding was removed before its claim"), IDLE_SETTLE_MS),
  });
  await stub.close();

  assert.ok(stub.to("POST", "/api/sessions/s1/workflow-completion").length >= 1, `the bound drain never claimed\n${out}`);
  assert.deepEqual(drainWrites(stub), [], `a chat with a detached binding was retired or shipped\n${out}`);
  assert.match(out, /automatic wrap-up held - the workflow binding was removed before its claim/);
});

/** A chip-bound prompted chat whose stub answers the binding read through `planPublication`. */
async function promptedChipChatStub(
  repo: string,
  opts: { planPublication: (stub: { transcriptRead: boolean }) => unknown; completion: unknown; consume: { status: number; json: unknown } },
): Promise<Stub & { consumes: () => Recorded[] }> {
  const session = mkSession(repo, { task: mkTaskSummary({ kind: "chat", workflowId: null }) });
  const state = { transcriptRead: false };
  const stub = await startStub((_req, url) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") return { status: 200, json: [{ ...session, lastSeen: Date.now(), lastActivity: Date.now() - 120_000 }] };
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: mkQueue(repo) };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goalRecord };
    if (p === "/api/sessions/s1/plan-publication") return { status: 200, json: opts.planPublication(state) };
    if (p === "/api/sessions/s1/diff") {
      return { status: 200, json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc123" } };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      state.transcriptRead = true;
      return {
        status: 200,
        json: { messages: [{ role: "user", text: GOAL, tools: [] }, { role: "assistant", text: "Added a retry.", tools: [] }], truncated: false },
      };
    }
    if (p === "/api/sessions/s1/workflow-completion") return { status: 200, json: opts.completion };
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/queue/wrapup/prompted") return opts.consume;
    if (p === "/api/sessions/s1/inject") return { status: 200, json: { ok: true } };
    return { status: 200, json: null };
  });
  return { ...stub, consumes: () => stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted") };
}

test("a binding detached while the verifier runs turns a chip-bound chat back into a human-ended one", async () => {
  const repo = tmp("pw-chat-detach-");
  const fake = mkFakeClaude({ fail: false });
  // Bound for the decision; detached from the moment the verifier's evidence was gathered.
  const stub = await promptedChipChatStub(repo, {
    planPublication: (s) => s.transcriptRead ? { owner: "skill" } : CHIP_BINDING,
    completion: { claimed: false, reason: "no_binding" },
    consume: { status: 200, json: { ok: true } },
  });
  const out = await runWorker({
    port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 30_000,
    until: () => stub.consumes().length > 0,
  });
  await stub.close();

  assert.equal(claudeCalls(fake.log).length, 1, `expected one verification before the detach\n${out}`);
  assert.equal(stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, `claimed after the binding detached\n${out}`);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, `shipped a chat with no Workflow\n${out}`);
  const [retire] = stub.consumes();
  const body = retire?.body as { directHandoff?: string; decision?: { outcome?: string; summary?: string } } | undefined;
  assert.equal(body?.directHandoff ?? null, null, out);
  assert.equal(body?.decision?.outcome, "retired", out);
  assert.match(body?.decision?.summary ?? "", /linked chat task has no explicit Workflow/, out);
});

test("a chip-bound chat's direct-ship latch asks the daemon to prove no binding owns it", async () => {
  const repo = tmp("pw-chat-latch-guard-");
  const fake = mkFakeClaude({ fail: false });
  // The claim saw no binding, but one is attached again by the time the latch is written. The
  // daemon's consume refuses an `owner: "skill"` latch while a binding exists (409 here), and a
  // refused latch must type nothing.
  const stub = await promptedChipChatStub(repo, {
    planPublication: () => CHIP_BINDING,
    completion: { claimed: false, reason: "no_binding" },
    consume: { status: 409, json: { error: "prompted work-cycle generation is no longer current" } },
  });
  const out = await runWorker({
    port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 30_000 + IDLE_SETTLE_MS,
    until: andThenObserve(() => stub.consumes().length > 0, IDLE_SETTLE_MS),
  });
  await stub.close();

  const latch = stub.consumes()[0]?.body as { directHandoff?: string; expectedPlanPublication?: unknown } | undefined;
  assert.equal(latch?.directHandoff, "direct-ship", out);
  assert.deepEqual(latch?.expectedPlanPublication, { owner: "skill" }, `the latch carried no unbound-owner guard\n${out}`);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, `typed the direct-ship instruction beside a binding\n${out}`);
});

test("an explicit chat Workflow reaches ordinary verification and claims that Workflow", async () => {
  const repo = tmp("pw-repo-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo, {
    task: mkTaskSummary({ kind: "chat", workflowId: "workflow-review" }),
  });
  const stopAt = Date.now() - 120_000;
  // The row the worker's generation consume writes into. Serving it back proves the
  // durable lifecycle guard, rather than a short run, prevents a duplicate claim.
  let queue = mkQueue(repo);

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      return { status: 200, json: [{ ...session, lastSeen: now, lastActivity: stopAt }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") {
      return { status: 200, json: goalRecord };
    }
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: {
          ok: true,
          patch: "diff --git a/up.ts b/up.ts\n+retry();\n",
          truncated: false,
          headSha: "abc123",
        },
      };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: {
          messages: [{ role: "user", text: GOAL, tools: [] }, { role: "assistant", text: "Added a retry.", tools: [] }],
          truncated: false,
        },
      };
    }
    if (p === "/api/sessions/s1/workflow-completion") {
      // The real daemon consumes the work-cycle generation in the same transaction that
      // claims completion. Mirror that durable effect for later worker ticks.
      const body = JSON.parse(raw) as { expectedWorkCycle: { generation: number } };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.expectedWorkCycle.generation,
        promptedDirectHandoff: null,
        promptedDecision: null,
        updatedAt: Date.now(),
      };
      return {
        status: 200,
        json: { claimed: true, runId: "run-review", submissionId: "sub-1", state: "started" },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDirectHandoff: null,
        promptedDecision: null,
        updatedAt: Date.now(),
      };
      return { status: 200, json: { ok: true } };
    }
    if (p === "/api/sessions/s1/queue/wrapup") return { status: 200, json: { ok: true } };
    if (p === "/api/sessions/s1/inject") return { status: 200, json: { ok: true } };
    return { status: 200, json: null };
  });

  const home = tmp("mission-pw-claimed-");
  const out = await runWorker({ port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 12000, home });
  await stub.close();

  const injects = stub.calls.filter((c) => c.path.endsWith("/inject"));
  const retires = stub.calls.filter((c) => c.path.endsWith("/wrapup/prompted"));
  const claims = stub.calls.filter((c) => c.path.endsWith("/workflow-completion"));
  assert.equal(claims.length, 1, `expected exactly one workflow claim\n${out}`);
  assert.equal(injects.length, 0, `Straight to PR ran beside the claimed Workflow\n${out}`);
  assert.equal(retires.length, 0, `retired outside the daemon's claim transaction\n${out}`);
  assert.equal(
    (claims[0]?.body as { fallbackWorkflow?: string } | undefined)?.fallbackWorkflow,
    undefined,
    `the worker named a workflow on its completion claim\n${out}`,
  );

  // The claim is downstream of Foreman's proof reads and verifier. It is not an eager
  // setting-side effect fired on every idle conversation.
  const transcript = stub.calls.find((c) => c.path === "/api/sessions/s1/transcript");
  assert.ok(transcript);
  assert.ok(
    stub.calls.indexOf(transcript) < stub.calls.indexOf(claims[0]!),
    `claimed before gathering completion evidence\n${out}`,
  );

  // The claimed path raises no Ship it? recovery card: the workflow owns this completion.
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/wrapup/asked")).length, 0, out);
  assert.equal(claudeCalls(fake.log).length, 1, `verified more than once\n${out}`);
  assert.equal(
    stub.to("GET", "/api/sessions/s1/diff").length,
    1,
    `the retired Stop kept gathering a full diff on idle ticks\n${out}`,
  );
  assert.equal(
    stub.to("GET", "/api/sessions/s1/transcript/size").length,
    1,
    `the retired Stop kept gathering transcript evidence on idle ticks\n${out}`,
  );

  // A claim is consumed by the daemon's transaction, not by the worker's consume route, so it
  // is recorded at the claim itself: one line naming the run Foreman started.
  const decisions = readFileSync(join(home, "foreman.log"), "utf8").trim().split("\n");
  assert.equal(decisions.length, 1, decisions.join("\n"));
  assert.match(decisions[0]!, /\[foreman\] completion outcome=workflow_claimed session=s1 .* task=chat generation=1 /);
  assert.match(decisions[0]!, / run=run-review( |$)/);
});

test("a session skipped for unresolved intent claims its bound workflow on the tick after acceptance", async () => {
  // The stuck-goal exit (docs/plans/foreman-stuck-goal-recovery, phase 3). While the latest
  // instruction is unresolved Foreman skips at step 8 every tick and nothing is gathered or
  // claimed. Once a person accepts the objective as is, the goal route answers with the
  // shape `Registry.acceptGoalObjective` writes - same objective and version, the pending
  // revision resolved as steering - and the very next tick verifies, consumes and claims.
  const repo = tmp("pw-accept-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo);
  const paused = {
    ...goalRecord,
    prompt: "B",
    focus: "B",
    relationship: "unclear",
    rationale: "The proposed amendment did not explicitly preserve the current objective.",
    promptRevision: 2,
    resolvedPromptRevision: 1,
    pendingPrompts: [{ revision: 2, prompt: "B" }],
  };
  const accepted = {
    ...paused,
    relationship: "steer",
    rationale: "Accepted by you: the current objective is the completion contract. 1 instruction was recorded as steering.",
    resolvedPromptRevision: 2,
    pendingPrompts: [],
  };
  let queue = mkQueue(repo);
  let pausedReads = 0;
  let acceptedAt = 0;
  let claimedAt = 0;

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      return { status: 200, json: [{ ...session, lastSeen: Date.now() }] };
    }
    if (p === "/api/reviews" || p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") {
      if (acceptedAt) return { status: 200, json: accepted };
      // Two skipped ticks, then the person presses Accept objective as is.
      if (++pausedReads >= 2) acceptedAt = Date.now();
      return { status: 200, json: paused };
    }
    if (p === "/api/sessions/s1/diff") {
      return { status: 200, json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc123" } };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: {
          messages: [{ role: "user", text: GOAL, tools: [] }, { role: "assistant", text: "Added a retry.", tools: [] }],
          truncated: false,
        },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/workflow-completion") {
      const body = JSON.parse(raw) as { expectedWorkCycle: { generation: number } };
      queue = { ...queue, promptedConsumedGeneration: body.expectedWorkCycle.generation, updatedAt: Date.now() };
      claimedAt = Date.now();
      return { status: 200, json: { claimed: true, runId: "run-review", submissionId: "sub-1", state: "started" } };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number };
      queue = { ...queue, promptedConsumedGeneration: body.generation, updatedAt: Date.now() };
      return { status: 200, json: { ok: true } };
    }
    return { status: 200, json: null };
  });

  let out: string;
  try {
    out = await runWorker({
      port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 30_000,
      until: () => claimedAt !== 0 && Date.now() - claimedAt >= IDLE_SETTLE_MS,
    });
  } finally {
    await stub.close();
  }

  const goalReads = stub.to("GET", "/api/sessions/s1/goal");
  const firstAcceptedRead = stub.calls.indexOf(goalReads[2]!);
  assert.ok(pausedReads >= 2 && acceptedAt > 0, `the worker never reached the paused goal twice\n${out}`);
  // Nothing was gathered or verified while the instruction was unresolved.
  const diffs = stub.to("GET", "/api/sessions/s1/diff");
  assert.ok(diffs.length >= 1, `the accepted goal was never verified\n${out}`);
  assert.ok(
    stub.calls.indexOf(diffs[0]!) > firstAcceptedRead,
    `evidence was gathered while the intent was unresolved\n${out}`,
  );
  const claims = stub.to("POST", "/api/sessions/s1/workflow-completion");
  assert.equal(claims.length, 1, `expected exactly one workflow claim after acceptance\n${out}`);
  const claim = claims[0]!.body as {
    expectedWorkCycle: { generation: number };
    expectedIntent: { objective: string; objectiveVersion: number; promptRevision: number; episodeKey: string };
  };
  assert.equal(claim.expectedWorkCycle.generation, 1, "the skipped generation is the one consumed");
  assert.deepEqual(claim.expectedIntent, {
    objective: GOAL,
    objectiveVersion: 1,
    promptRevision: 2,
    episodeKey: "intent:1:2",
  }, "the claim is guarded by the accepted, unchanged objective");
  assert.equal(claudeCalls(fake.log).length, 1, `verified more than once\n${out}`);
  assert.equal(queue.promptedConsumedGeneration, 1, out);
});

// Local bundles have no Git patch. Exercise the real worker through verification and
// the claim boundary; the daemon's exact approval/publication gates have their own tests.
for (const { triggerMode, blocked } of [
  { triggerMode: "foreman_complete", blocked: false },
  { triggerMode: "manual", blocked: false },
  { triggerMode: "foreman_complete", blocked: true },
] as const) test(`a local plan with an empty diff reaches its ${triggerMode} workflow${blocked ? " after an aggregate refusal" : ""}`, async () => {
  const repo = tmp("pw-local-plan-");
  const fake = mkFixedVerdictClaude({ complete: true, summary: "The approved local bundle is ready for validation", gaps: [] }, true);
  const session = mkSession(repo, {
    task: mkTaskSummary({ kind: "plan", workflowId: "local-plan-validation",
      planPolicy: { version: 2, storage: "local", commitPlanHtml: false } }),
  });
  const publication = { owner: "workflow", bindingId: "local-binding", workflowVersionId: "local-version", triggerMode };
  const objective = "Prepare and approve the local implementation plan";
  let queue = mkQueue(repo);
  let settledAt = 0;
  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/pipelines/foreman") return { status: 200, json: { enabled: false, items: [] } };
    if (p === "/api/foreman/config") return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") return { status: 200, json: [{ ...session, lastSeen: Date.now() }] };
    if (p === "/api/reviews" || p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: { ...goalRecord, objective, prompt: objective, focus: objective } };
    if (p === "/api/sessions/s1/plan-publication") return { status: 200, json: publication };
    if (p === "/api/sessions/s1/diff") return { status: 200, json: { ok: true, patch: "", truncated: false, headSha: "abc" } };
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") return { status: 200, json: {
      messages: [{ role: "assistant", text: blocked ? "Saved the approved local plan revision. The evidence tray is full."
        : "Saved and approved the exact local plan revision; registered its complete Markdown evidence.", tools: [] }], truncated: false,
    } };
    if (p === "/api/sessions/s1/workflow-evidence") return { status: 200, json: {
      ...(blocked ? { images: [], artifacts: [], generation: 8, artifactAggregateBlocked: true } : registeredCommandEvidence()),
      registrationEligible: true,
    } };
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/workflow-completion") {
      if (triggerMode === "manual") return { status: 200, json: { claimed: false, reason: "manual_trigger" } };
      const body = JSON.parse(raw) as { expectedWorkCycle: { generation: number } };
      queue = { ...queue, promptedConsumedGeneration: body.expectedWorkCycle.generation };
      settledAt = Date.now();
      return { status: 200, json: { claimed: true, runId: "local-validation", submissionId: "local-submission", state: "started" } };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number };
      queue = { ...queue, promptedConsumedGeneration: body.generation };
      settledAt = Date.now();
      return { status: 200, json: { ok: true } };
    }
    return { status: 200, json: null };
  });
  let out: string;
  try {
    out = await runWorker({ port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 20_000,
      until: () => settledAt > 0 && Date.now() - settledAt >= IDLE_SETTLE_MS });
  } finally {
    await stub.close();
  }
  const claims = stub.to("POST", "/api/sessions/s1/workflow-completion");
  assert.equal(claims.length, 1, `the empty checkout must not suppress local plan validation\n${out}`);
  assert.deepEqual((claims[0]!.body as { expectedPlanPublication: unknown }).expectedPlanPublication, publication);
  assert.equal(claudeCalls(fake.log).length, 1, out);
  assert.match(readFileSync(fake.prompt, "utf8"), /the local plan publication handoff/);
  if (blocked) assert.match(readFileSync(fake.prompt, "utf8"), /known external blocker/);
  assert.equal(queue.promptedConsumedGeneration, 1, out);
  const consumes = stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted");
  if (triggerMode === "manual") {
    assert.equal(consumes.length, 1, out);
    assert.equal((consumes[0]!.body as { decision: { outcome: string } }).decision.outcome, "asked");
  } else {
    assert.equal(consumes.length, 0, "only the workflow claim may consume automatic completion");
  }
  assert.equal(stub.to("GET", "/api/sessions/s1/diff").length, 1, "later ticks cannot claim the same generation again");
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, "local plans never receive a direct PR handoff");
});

for (const mode of ["personal", "repository plan", "unbound local plan"] as const) test(`an empty diff consumes its generation without calling the verifier (${mode})`, async () => {
  const repo = tmp("pw-repo-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo, {
    task: mode === "personal" ? null : mkTaskSummary({ kind: "plan",
      workflowId: mode === "repository plan" ? "plan-validation" : null,
      planPolicy: mode === "repository plan" ? { storage: "repository", commitPlanHtml: false }
        : { version: 2, storage: "local", commitPlanHtml: false } }),
  });
  let queue = mkQueue(repo);
  let consumedAt = 0;

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") return { status: 200, json: cfg() };
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      return { status: 200, json: [{ ...session, lastSeen: Date.now() }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goalRecord };
    if (p === "/api/sessions/s1/plan-publication") return { status: 200, json: mode === "repository plan"
      ? { owner: "workflow", bindingId: "repository-binding", workflowVersionId: "repository-version", triggerMode: "foreman_complete" }
      : { owner: "skill" } };
    if (p === "/api/sessions/s1/workflow-evidence") return { status: 200, json: {
      generation: 0, images: [], artifacts: [], registrationEligible: mode === "repository plan",
    } };
    if (p === "/api/sessions/s1/diff") {
      return { status: 200, json: { ok: true, patch: "", truncated: false, headSha: "abc" } };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number };
      queue = { ...queue, promptedConsumedGeneration: body.generation, promptedDirectHandoff: null, promptedDecision: null, updatedAt: Date.now() };
      consumedAt = Date.now();
      return { status: 200, json: queue };
    }
    return { status: 200, json: null };
  });

  const out = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 20_000,
    until: () => consumedAt !== 0 && Date.now() - consumedAt >= IDLE_SETTLE_MS,
  });
  await stub.close();

  assert.equal(queue.promptedConsumedGeneration, 1, out);
  assert.equal(claudeCalls(fake.log).length, 0, `empty work spent a verifier call\n${out}`);
  assert.equal(stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 1, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, out);
});

for (const [receiptStatus, attempts] of [[200, 1], [503, 2], [409, 1]] as const) test(
  `direct wrap-up consumes before injecting with initial receipt status ${receiptStatus}`, async (t) => {
  const repo = tmp("pw-repo-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo);
  let queue = mkQueue(repo);
  let injectedAt = 0;
  let receiptAttempts = 0;

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      return { status: 200, json: [{ ...session, lastSeen: Date.now() }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goalRecord };
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc" },
      };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: { messages: [{ role: "user", text: GOAL, tools: [] }], truncated: false },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/workflow-completion") {
      return { status: 200, json: { claimed: false, reason: "no_binding" } };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number };
      queue = { ...queue, promptedConsumedGeneration: body.generation, promptedDirectHandoff: null, promptedDecision: null, updatedAt: Date.now() };
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/inject") {
      injectedAt = Date.now();
      return { status: 200, json: { ok: true } };
    }
    if (p === "/api/sessions/s1/queue/wrapup") {
      receiptAttempts += 1;
      return { status: receiptAttempts === 1 ? receiptStatus : 200, json: queue };
    }
    return { status: 200, json: null };
  });
  t.after(stub.close);

  const out = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 20_000,
    until: () => injectedAt !== 0 && Date.now() - injectedAt >= IDLE_SETTLE_MS,
  });
  const consume = stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted");
  const inject = stub.to("POST", "/api/sessions/s1/inject");
  const receipts = stub.to("PUT", "/api/sessions/s1/queue/wrapup");
  assert.equal(consume.length, 1, out);
  assert.equal(inject.length, 1, out);
  assert.equal(receipts.length, attempts, out);
  assert.ok(stub.calls.indexOf(consume[0]!) < stub.calls.indexOf(inject[0]!), "injected before consume");
  assert.ok(stub.calls.indexOf(inject[0]!) < stub.calls.indexOf(receipts[0]!), "recorded receipt before inject");
  assert.deepEqual((receipts[0]!.body as { expectedDirectHandoff: unknown }).expectedDirectHandoff, {
    logicalKey: session.workCycle?.logicalKey,
    generation: 1,
  });
  for (const receipt of receipts) assert.deepEqual(receipt.body, receipts[0]!.body);
  if (receiptStatus !== 200) assert.match(out, /could not record the prompted wrap-up receipt/);
  assert.equal(queue.promptedConsumedGeneration, 1);
  assert.equal(claudeCalls(fake.log).length, 1, out);
});

const HANDOFF_RECOVERY_ROUTES = new Map([
  ["/api/sessions/s1/inject", "inject"],
  ["/api/sessions/s1/queue/wrapup/asked", "recovery ask"],
  ["/api/sessions/s1/queue/wrapup/prompted/undelivered", "handoff correction"],
]);

async function runFailedDirectHandoff(failures?: {
  ask: "http" | "transport";
  correction: "http" | "transport";
}) {
  const repo = tmp("pw-repo-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo);
  let queue = mkQueue(repo);
  let injectAttempts = 0;
  const undelivered: { logicalKey: string; generation: number }[] = [];

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      return { status: 200, json: [{ ...session, lastSeen: Date.now() }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goalRecord };
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc" },
      };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: { messages: [{ role: "user", text: GOAL, tools: [] }], truncated: false },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/workflow-completion") {
      return { status: 200, json: { claimed: false, reason: "no_binding" } };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number; decision: { outcome: string } | null };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDirectHandoff: null,
        promptedDecision: body.decision
          ? {
            logicalKey: queue.noteKey,
            generation: body.generation,
            outcome: body.decision.outcome as never,
            summary: "",
            gaps: [],
            decidedAt: Date.now(),
          }
          : null,
        updatedAt: Date.now(),
      };
      return { status: 200, json: queue };
    }
    // The failure this is all about. A daemon that cannot type into the session.
    if (p === "/api/sessions/s1/inject") {
      injectAttempts += 1;
      return { status: 500, json: { error: "the session went away" } };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted/undelivered") {
      const body = JSON.parse(raw) as { logicalKey: string; generation: number };
      undelivered.push(body);
      if (failures?.correction === "transport") return (_req, res) => { res.destroy(); };
      if (failures?.correction === "http") return { status: 409, json: { error: "private correction response" } };
      queue = {
        ...queue,
        promptedDecision: queue.promptedDecision
          ? { ...queue.promptedDecision, outcome: "direct_handoff_undelivered" }
          : null,
        updatedAt: Date.now(),
      };
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/queue/wrapup/asked") {
      if (failures?.ask === "transport") return (_req, res) => { res.destroy(); };
      if (failures?.ask === "http") return { status: 503, json: { error: "private ask response" } };
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/queue/wrapup") return { status: 200, json: queue };
    return { status: 200, json: null };
  }, HANDOFF_RECOVERY_ROUTES);

  const workerOutput = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 20_000,
    until: (output) => failures
      ? output.includes("direct handoff correction failed (")
      : undelivered.length > 0,
  });
  await stub.close();
  const out = `${workerOutput}\nRequest lifecycle\n${stub.requestTrail.join("\n") || "No matching requests started"}`;
  return { stub, out, workerOutput, queue, injectAttempts, undelivered };
}

test("a direct handoff whose instruction never lands stops claiming it did", async () => {
  // The stored decision has to stop claiming delivery while the operator has the Ship it? card.
  const { stub, out, queue, injectAttempts, undelivered } = await runFailedDirectHandoff();
  const consume = stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted");
  assert.equal(consume.length, 1, out);
  assert.equal(
    (consume[0]!.body as { decision: { outcome: string } }).decision.outcome,
    "direct_handoff",
    `the handoff was not recorded before the instruction was typed\n${out}`,
  );
  // Never retried. A retry IS the double push, and that is true whether or not the first
  // attempt actually reached the agent - which is exactly what a 500 leaves unknown.
  assert.equal(injectAttempts, 1, `the failed injection was retried\n${out}`);
  // The card, which is the actual recovery: the same text, one click away.
  assert.equal(stub.to("POST", "/api/sessions/s1/queue/wrapup/asked").length, 1, out);
  // And the correction, naming the generation it corrects.
  assert.deepEqual(undelivered, [{ logicalKey: queue.noteKey, generation: 1 }], out);
  assert.equal(queue.promptedDecision?.outcome, "direct_handoff_undelivered", out);
  // The generation stays consumed. Correcting the reason must never re-arm the trigger,
  // or the next tick types the instruction the failure was ambiguous about.
  assert.equal(queue.promptedConsumedGeneration, 1, out);
});

test("a direct handoff reports failed recovery writes without replaying them", async () => {
  const { stub, out, workerOutput, queue, injectAttempts, undelivered } =
    await runFailedDirectHandoff({ ask: "transport", correction: "http" });
  assert.match(workerOutput, /direct handoff recovery ask failed \(transport UND_ERR_SOCKET\)$/m, out);
  assert.match(workerOutput, /direct handoff correction failed \(HTTP 409\)$/m, out);
  assert.doesNotMatch(workerOutput, /private correction response|127\.0\.0\.1/, out);
  assert.equal(injectAttempts, 1, out);
  assert.deepEqual(undelivered, [{ logicalKey: queue.noteKey, generation: 1 }], out);
  assert.deepEqual(stub.requestTrail.filter((event) => event.endsWith(" started")), [
    "inject #1 started",
    "recovery ask #2 started",
    "handoff correction #3 started",
  ], out);
  assert.deepEqual([...stub.requestTrail].sort(), [
    "inject #1 started",
    "inject #1 body completed",
    "inject #1 response finished (HTTP 500)",
    "recovery ask #2 started",
    "recovery ask #2 body completed",
    "recovery ask #2 response aborted",
    "handoff correction #3 started",
    "handoff correction #3 body completed",
    "handoff correction #3 response finished (HTTP 409)",
  ].sort(), out);
  assert.equal(queue.promptedConsumedGeneration, 1, out);
  assert.equal(queue.promptedDecision?.outcome, "direct_handoff", out);
});

test("a direct handoff attempts the correction once after an HTTP refusal of the ask", async () => {
  const { stub, out, workerOutput, queue, injectAttempts, undelivered } =
    await runFailedDirectHandoff({ ask: "http", correction: "transport" });

  assert.match(workerOutput, /direct handoff recovery ask failed \(HTTP 503\)$/m, out);
  assert.match(workerOutput, /direct handoff correction failed \(transport UND_ERR_SOCKET\)$/m, out);
  assert.doesNotMatch(workerOutput, /private ask response|127\.0\.0\.1/, out);
  assert.equal(injectAttempts, 1, out);
  assert.deepEqual(undelivered, [{ logicalKey: queue.noteKey, generation: 1 }], out);
  assert.deepEqual(stub.requestTrail.filter((event) => event.endsWith(" started")), [
    "inject #1 started",
    "recovery ask #2 started",
    "handoff correction #3 started",
  ], out);
  assert.equal(queue.promptedConsumedGeneration, 1, out);
  assert.equal(queue.promptedDecision?.outcome, "direct_handoff", out);
});

test("an oversized staged draft merge reaches verification and one direct shipping handoff per human episode through the daemon diff endpoint", async (t) => {
  // THE REPORTED LOOP, end to end and across every real boundary it crossed.
  //
  // Human episode `intent:1:1` completes generation 1. Foreman verifies, consumes that
  // generation, records the direct handoff and types the Straight-to-PR instruction. The
  // agent then commits, pushes, opens a PR and follows CI - and PARKS, which completes
  // generation 2 under COMPLETELY UNCHANGED human intent, because the injected payload
  // arrives with origin `foreman` and is correctly excluded from the human-owned Goal.
  //
  // Every guard that existed before this fix is honestly re-armed at that point: the
  // generation moved, the intent did not, and the Goal text is the human's ask rather
  // than Foreman's payload, so the exact-payload loop guard finds nothing to match. The
  // trigger fired again and pushed a second time. The latch is what stops it, and the
  // last phase here proves it stops only THIS episode: a later accepted human prompt
  // resolving to `intent:2:2` must ship again.
  const repo = tmp("pw-repo-");
  // Recreate a draft whose checkout includes incoming mainline changes during a merge.
  const base = seedGitRepo(repo, { branch: "main", files: { "up.ts": "upload();\n" } });
  gitIn(repo, "checkout", "-qb", "feature");
  writeFileSync(join(repo, "up.ts"), "retry();\n");
  gitIn(repo, "commit", "-qam", "retry upload");
  gitIn(repo, "checkout", "-q", "main");
  writeFileSync(join(repo, "vendor.txt"), "x".repeat(9 * 1024 * 1024) + "\n");
  gitIn(repo, "add", "vendor.txt");
  gitIn(repo, "commit", "-qm", "main advanced");
  gitIn(repo, "checkout", "-q", "feature");
  gitIn(repo, "merge", "--no-commit", "main");
  const comparison = spawnSync("git", ["-C", repo, "diff", base], { maxBuffer: 12 * 1024 * 1024 });
  assert.equal(comparison.status, 0, comparison.stderr?.toString());
  assert.ok(comparison.stdout.length > 8 * 1024 * 1024);
  const fake = mkFixedVerdictClaude({ complete: true, summary: "retry verified", gaps: [] });
  const session = mkSession(repo);
  const { Registry } = await import("../src/server/registry.ts");
  const { buildApp } = await import("../src/server/routes.ts");
  const registry = new Registry();
  registry.applyDiscovery([{
    ...session,
    syntheticId: session.id,
    startedAt: session.startedAt ?? 0,
    permissionMode: session.permissionMode ?? undefined,
  }]);
  const app = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never });
  // Observe the response to the worker's own GET and deliver it unchanged over loopback.
  const diffPath = `/api/sessions/${session.id}/diff`;
  const served: { status: number; diff: SessionDiff }[] = [];
  const serveDiff = getRequestListener(async (request) => {
    const response = await app.fetch(request);
    served.push({ status: response.status, diff: await response.clone().json() });
    return response;
  }, { overrideGlobalObjects: false });
  let queue = mkQueue(repo);
  // `intent:1:1` until the human types again, at which point `intent:2:2`.
  let episode: 1 | 2 = 1;
  // The durable work-cycle generation. The injected instruction advances it, exactly as
  // the agent's shipping turn does in production.
  let generation = 1;
  let completedAt = Date.now() - 120_000;
  const injectedPayloads: string[] = [];
  let firstInjectAt = 0;
  let secondInjectAt = 0;

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      return {
        status: 200,
        json: [{
          ...session,
          lastSeen: Date.now(),
          lastActivity: completedAt,
          workCycle: {
            logicalKey: "agent-1",
            generation,
            active: false,
            completedAt,
            updatedAt: completedAt,
          },
        }],
      };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") {
      // THE POINT OF #660, preserved: the Goal is the HUMAN's, in both episodes. The
      // Foreman payload injected below never becomes the objective, so nothing here can
      // be recognised by comparing Goal text against the wrap-up payload.
      return {
        status: 200,
        json: episode === 1
          ? goalRecord
          : {
              ...goalRecord,
              prompt: "now also add a metrics counter",
              focus: "Add a metrics counter",
              objective: `${GOAL} and add a metrics counter`,
              relationship: "amend",
              objectiveVersion: 2,
              promptRevision: 2,
              resolvedPromptRevision: 2,
            },
      };
    }
    if (req.method === "GET" && p === diffPath) return serveDiff;
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: generation * 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: { messages: [{ role: "user", text: GOAL, tools: [] }], truncated: false },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/workflow-completion") {
      return { status: 200, json: { claimed: false, reason: "no_binding" } };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number; directHandoff?: string | null };
      // The daemon's compare-and-consume boundary, modeled faithfully: the handoff is
      // stamped in the SAME write that consumes the generation, and a later consumption
      // never erases it.
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDirectHandoff: body.directHandoff === "direct-ship"
          ? {
              kind: "direct-ship",
              episodeKey: `intent:${episode}:${episode}`,
              generation: body.generation,
            }
          : queue.promptedDirectHandoff,
        updatedAt: Date.now(),
      };
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/inject") {
      injectedPayloads.push((JSON.parse(raw) as { text?: string }).text ?? "");
      if (injectedPayloads.length === 1) firstInjectAt = Date.now();
      else secondInjectAt = Date.now();
      // The instruction commits, pushes, opens the PR and follows CI, then the session
      // parks: a NEW completed generation, under unchanged human intent. This is the
      // turn every generation-keyed guard legitimately re-arms on.
      completedAt = Date.now();
      generation += 1;
      return { status: 200, json: { ok: true } };
    }
    if (p === "/api/sessions/s1/queue/wrapup") return { status: 200, json: queue };
    return { status: 200, json: null };
  });

  // Phase one: ship once, then hold the worker open for a full idle cadence with the
  // shipping response's completed generation sitting there, armed as far as every other
  // guard is concerned. A second inject in this window is the bug.
  t.after(stub.close);
  const first = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 25_000,
    until: () => firstInjectAt !== 0 && Date.now() - firstInjectAt >= IDLE_SETTLE_MS,
  });

  assert.equal(served.length, 1, first);
  const { status, diff } = served[0]!;
  assert.equal(status, 200);
  assert.equal(diff.ok, true, diff.error ?? "");
  assert.equal(diff.truncated, true);
  assert.deepEqual([diff.filesChanged, diff.insertions, diff.deletions], [2, 2, 1]);
  assert.ok(Buffer.from(diff.patch).equals(comparison.stdout.subarray(0, 1_200_000)), "endpoint must return the exact Git prefix");
  const prompt = readFileSync(fake.prompt, "utf8");
  assert.match(prompt, /The diff for this item \(TRUNCATED for length\)/);
  assert.match(prompt, /\+retry\(\);/);
  assert.ok(Buffer.byteLength(prompt) < 200_000, "the verifier receives bounded evidence");
  assert.equal(injectedPayloads.length, 1, `the direct instruction was typed twice\n${first}`);
  assert.equal(isWrapupPayload(injectedPayloads[0]!.trim()), true, first);
  assert.equal(generation, 2, "the injected instruction must complete a later generation");
  assert.deepEqual(
    queue.promptedDirectHandoff,
    { kind: "direct-ship", episodeKey: "intent:1:1", generation: 1 },
    "the handoff must be recorded against the intent episode that authorized it",
  );

  const consume = stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted");
  assert.equal(consume.length, 1, first);
  assert.equal(
    (consume[0]!.body as { directHandoff?: string }).directHandoff,
    "direct-ship",
    "the shipping consume must ask for the handoff stamp",
  );
  assert.ok(
    stub.calls.indexOf(consume[0]!) <
      stub.calls.indexOf(stub.to("POST", "/api/sessions/s1/inject")[0]!),
    "the handoff must be durable BEFORE anything types",
  );
  // The expensive half of the loop, and the one an operator actually pays for: the
  // second tick must not re-verify either. The latch is read in the pure decision,
  // above every evidence read and the model call.
  assert.equal(claudeCalls(fake.log).length, 1, `the shipping turn re-entered the verifier\n${first}`);
  assert.equal(stub.to("GET", diffPath).length, 1, first);
  t.diagnostic([
    `Git produced ${comparison.stdout.length} bytes. GET ${diffPath} returned HTTP ${status},`,
    `${Buffer.byteLength(diff.patch)} patch bytes, truncated=${diff.truncated}, ${diff.filesChanged} files, +${diff.insertions}/-${diff.deletions}.`,
    `The verifier received ${Buffer.byteLength(prompt)} bytes and the isolated sink recorded ${injectedPayloads.length} handoff for the first human episode.`,
  ].join(" "));

  // Phase two: the human types again. That advances promptRevision, so the resolved
  // episode becomes `intent:2:2` - and completion re-arms with nothing clearing the
  // stored handoff. A restart is folded in here on purpose: the worker below is a fresh
  // process reading the same durable row, which is the only state that carries over.
  episode = 2;
  completedAt = Date.now();
  generation += 1;
  const second = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 25_000,
    until: () => secondInjectAt !== 0 && Date.now() - secondInjectAt >= IDLE_SETTLE_MS,
  });
  assert.equal(
    injectedPayloads.length,
    2,
    `a new human episode did not re-arm direct shipping\n${second}`,
  );
  assert.deepEqual(
    queue.promptedDirectHandoff,
    { kind: "direct-ship", episodeKey: "intent:2:2", generation: 3 },
    "the second handoff must latch its own episode",
  );
});

test("an incomplete prompted hold re-arms on a later turn and Foreman verifies the operator's hand-back decision", async () => {
  const repo = tmp("pw-repo-");
  const answer = "Accept manual recovery only for pre-upgrade non-empty remnants.";
  const fake = mkFakeClaude({ fail: false, completions: [false, true], requiredCompletionText: answer });
  const session = mkSession(repo);
  let queue = mkQueue(repo);
  let phase: "first-stop" | "task-notification" | "later-stop" = "first-stop";
  const firstStopAt = Date.now() - 120_000;
  let laterStopAt = 0;
  let claimedAt = 0;

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      if (phase === "task-notification") {
        // Claude reports the background result through UserPromptSubmit, so lifecycle
        // state resumes even though scaffolding.ts correctly rejects it as a human goal.
        phase = "later-stop";
        laterStopAt = now;
        return {
          status: 200,
          json: [{
            ...session,
            state: "working",
            activity: "<task-notification><status>completed</status></task-notification>",
            lastSeen: now,
            lastActivity: now,
            workCycle: {
              logicalKey: "agent-1",
              generation: 2,
              active: true,
              completedAt: firstStopAt,
              updatedAt: now,
            },
          }],
        };
      }
      return {
        status: 200,
        json: [{
          ...session,
          state: "idle",
          activity: "idle",
          lastSeen: now,
          // Hook activity is a durable event timestamp, not a sliding clock. Keeping the
          // later Stop fixed proves the claimed boundary stays quiet on subsequent ticks.
          lastActivity: phase === "first-stop" ? firstStopAt : laterStopAt,
          workCycle: {
            logicalKey: "agent-1",
            generation: phase === "first-stop" ? 1 : 2,
            active: false,
            completedAt: phase === "first-stop" ? firstStopAt : laterStopAt,
            updatedAt: phase === "first-stop" ? firstStopAt : laterStopAt,
          },
        }],
      };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") {
      // The intent never advances. That is the production behavior under test: the
      // task-notification is automation, not a replacement objective from the human.
      return { status: 200, json: goalRecord };
    }
    if (p === "/api/sessions/s1/workflow-input-decisions") {
      return { status: 200, json: phase === "first-stop" ? [] : [{
        reviewId: "hand-back", answeredAt: laterStopAt, answer,
        question: "How should hand-back handle existing remnants while new leases still recover automatically?",
      }] };
    }
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: {
          ok: true,
          patch: "diff --git a/up.ts b/up.ts\n+retry();\n",
          truncated: false,
          headSha: "abc123",
        },
      };
    }
    if (p === "/api/sessions/s1/transcript/size") {
      return { status: 200, json: { size: phase === "first-stop" ? 100 : 200 } };
    }
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: {
          messages: phase === "first-stop"
            ? [{ role: "user", text: GOAL, tools: [] }, { role: "assistant", text: "Started the change.", tools: [] }]
            : [
                { role: "user", text: GOAL, tools: [] },
                { role: "assistant", text: "Started the change.", tools: [] },
                { role: "assistant", text: "The background work finished; the retry is complete.", tools: [] },
              ],
          truncated: false,
        },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDirectHandoff: null,
        promptedDecision: null,
        updatedAt: Date.now(),
      };
      phase = "task-notification";
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/workflow-completion") {
      const body = JSON.parse(raw) as { expectedWorkCycle: { generation: number } };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.expectedWorkCycle.generation,
        promptedDirectHandoff: null,
        promptedDecision: null,
        updatedAt: Date.now(),
      };
      claimedAt = Date.now();
      return {
        status: 200,
        json: { claimed: true, runId: "run-review", submissionId: "sub-1", state: "started" },
      };
    }
    if (p === "/api/sessions/s1/inject") return { status: 200, json: { ok: true } };
    return { status: 200, json: null };
  });

  const out = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 30_000,
    until: () => claimedAt !== 0 && Date.now() - claimedAt >= IDLE_SETTLE_MS,
  });
  await stub.close();

  const holds = stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted");
  const claims = stub.to("POST", "/api/sessions/s1/workflow-completion");
  assert.equal(holds.length, 1, `the incomplete Stop was not retired exactly once\n${out}`);
  assert.equal(claims.length, 1, `the later Stop did not claim exactly one binding\n${out}`);
  assert.equal(
    (holds[0]!.body as { generation?: number }).generation,
    1,
    "the held guard must consume the completed generation it examined",
  );
  assert.equal(
    (claims[0]!.body as { expectedWorkCycle?: { generation: number } }).expectedWorkCycle?.generation,
    2,
    "the workflow claim must consume the later completed generation",
  );
  assert.equal(claudeCalls(fake.log).length, 2, `unchanged evidence re-entered the verifier\n${out}`);
  assert.equal(
    stub.to("GET", "/api/sessions/s1/diff").length,
    2,
    `idle ticks gathered more than the two settled completion boundaries\n${out}`,
  );
  assert.equal(
    stub.to("GET", "/api/sessions/s1/transcript/size").length,
    2,
    `idle ticks gathered extra transcript anchors\n${out}`,
  );
  assert.equal(queue.promptedConsumedGeneration, 2, "the later generation is durably consumed");
  assert.equal(
    stub.calls.filter((call) => call.path.endsWith("/inject")).length,
    0,
    `Straight to PR raced the existing Foreman-complete binding\n${out}`,
  );
});

test("work restarting during verification discards the verdict without consuming either generation", async () => {
  const repo = tmp("pw-repo-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo);
  const completedAt = Date.now() - 120_000;
  let restarted = false;
  const queue = mkQueue(repo);

  const stub = await startStub((req, url) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") return { status: 200, json: cfg() };
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      return {
        status: 200,
        json: [{
          ...session,
          state: restarted ? "working" : "idle",
          activity: restarted ? "running Bash" : "idle",
          lastSeen: now,
          lastActivity: restarted ? now : completedAt,
          workCycle: restarted
            ? { logicalKey: "agent-1", generation: 2, active: true, completedAt, updatedAt: now }
            : session.workCycle,
        }],
      };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goalRecord };
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc" },
      };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: { messages: [{ role: "user", text: GOAL, tools: [] }], truncated: false },
      };
    }
    if (p === "/api/sessions/s1/standards") {
      // This read is immediately before the verifier call. Model a hook that starts
      // generation 2 while the verifier is evaluating generation 1.
      restarted = true;
      return { status: 200, json: { docs: [], truncated: false } };
    }
    return { status: 200, json: null };
  });

  const out = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 20_000,
    // Settle from the verifier's OWN recorded call, not from the `/standards` read before it.
    // That read precedes spawning `claude -p`, and on a loaded host the spawn alone can outlast
    // the settle window - the worker was then shut down mid-verify (`claude exited null`) and
    // the call this test counts was never made. The fake logs once it has read the prompt, so
    // this waits for the verdict to be in flight and then a full idle cadence past it.
    until: () => {
      const calls = claudeCalls(fake.log);
      return calls.length > 0 && Date.now() - calls[0]! >= IDLE_SETTLE_MS;
    },
  });
  await stub.close();

  assert.equal(claudeCalls(fake.log).length, 1, `the stale generation was re-verified\n${out}`);
  assert.equal(stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 0, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, out);
  assert.equal(queue.promptedConsumedGeneration, null, "neither generation was consumed");
});

test("a Manual binding blocks Straight to PR and a failed card write stays retryable", async () => {
  const repo = tmp("pw-repo-");
  const fake = mkFakeClaude({ fail: false });
  const session = mkSession(repo);
  const stopAt = Date.now() - 120_000;
  let queue = mkQueue(repo);
  let promptedWrites = 0;
  /** When the retry landed, so the worker can be given a full idle cadence past it. */
  let retriedAt = 0;

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      return { status: 200, json: [{ ...session, lastSeen: now, lastActivity: stopAt }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") {
      return { status: 200, json: goalRecord };
    }
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: {
          ok: true,
          patch: "diff --git a/up.ts b/up.ts\n+retry();\n",
          truncated: false,
          headSha: "abc123",
        },
      };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: {
          messages: [{ role: "user", text: GOAL, tools: [] }, { role: "assistant", text: "Added a retry.", tools: [] }],
          truncated: false,
        },
      };
    }
    if (p === "/api/sessions/s1/workflow-completion") {
      return { status: 200, json: { claimed: false, reason: "manual_trigger" } };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      promptedWrites += 1;
      if (promptedWrites === 1) return { status: 500, json: { error: "temporary write failure" } };
      if (promptedWrites === 2) retriedAt = Date.now();
      const body = JSON.parse(raw) as {
        generation: number;
        ask?: boolean;
      };
      assert.equal(body.ask, true, "the guard and Ship it? card must share one write");
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDirectHandoff: null,
        promptedDecision: null,
        updatedAt: Date.now(),
        wrapupAskedAt: Date.now(),
        wrapupAnswer: null,
      };
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/queue/wrapup/asked") {
      return { status: 500, json: { error: "the split card endpoint must not be used" } };
    }
    return { status: 200, json: null };
  });

  // Waits FOR the retry rather than for a stopwatch. The old 9s budget had to cover a Node
  // + tsx boot, the lease, one tick to fail the write, a full `IDLE_MS` (4s) sleep, and then
  // the retry - roughly two seconds of slack on an idle machine and none on a busy one, so a
  // retry that was merely LATE was reported as a retry that never happened. The deadline is
  // now a backstop, and the run still outlives the retry by a full idle cadence, which is the
  // window a third write would have to appear in for `=== 2` to mean "exactly once".
  const out = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 30_000,
    until: () => retriedAt !== 0 && Date.now() - retriedAt >= IDLE_SETTLE_MS,
  });
  await stub.close();

  assert.equal(promptedWrites, 2, `the failed atomic handoff was not retried once\n${out}`);
  assert.equal(
    stub.calls.filter((call) => call.path.endsWith("/wrapup/asked")).length,
    0,
    `used the non-atomic card endpoint\n${out}`,
  );
  assert.equal(queue.promptedConsumedGeneration, 1, `the successful retry did not consume the generation\n${out}`);
  assert.ok(queue.wrapupAskedAt, `the successful retry did not raise the Ship it? card\n${out}`);
  assert.equal(
    stub.calls.filter((call) => call.path.endsWith("/inject")).length,
    0,
    `Straight to PR ran beside a bound Workflow\n${out}`,
  );
  assert.equal(claudeCalls(fake.log).length, 2, `the failed handoff did not retry exactly once\n${out}`);
});

test("a broken verifier gives up after the strike cap, at one strike per unhurried tick", async () => {
  // Two regressions in one run, because they are the same mistake seen from both ends:
  //
  //  - A failed verify used to return `advanced: true`. The loop reads that as "there
  //    is work here", skips its IDLE_MS sleep and comes straight back after BETWEEN_MS
  //    - so a broken verifier burned a `claude -p` every 400ms. The elapsed-time
  //    assertion is what catches it: pre-fix, the cap was reached in 4.6s.
  //  - Without `PromptedFailureTracker` the retries were unbounded, so it never gave up
  //    at all. The exact-count assertion is what catches that one.
  const repo = tmp("pw-repo-");
  const fake = mkFakeClaude({ fail: true });
  const session = mkSession(repo);
  const stopAt = Date.now() - 120_000;
  let queue = mkQueue(repo);

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") return { status: 200, json: cfg() };
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      return { status: 200, json: [{ ...session, lastSeen: now, lastActivity: stopAt }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") {
      return { status: 200, json: goalRecord };
    }
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc" },
      };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: { messages: [{ role: "user", text: GOAL, tools: [] }], truncated: false },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDirectHandoff: null,
        promptedDecision: null,
        updatedAt: Date.now(),
      };
      return { status: 200, json: { ok: true } };
    }
    return { status: 200, json: null };
  });

  // Runs until the retirement lands and one further unhurried tick has passed with
  // nothing else spent, rather than for a fixed 20s.
  //
  // The cap is three ticks IDLE_MS apart, so how long reaching it takes is a property of
  // the machine, not of the feature: under a loaded full-suite run the worker had spent
  // only two of its three strikes when the fixed window closed, and the assertions below
  // then read a half-finished run as a regression. The "no fourth attempt" claim is
  // unchanged - a fourth strike could only arrive within one more idle interval of the
  // third, and `IDLE_SETTLE_MS` is still waited out here - but it is now measured against the
  // worker's own pace instead of against a guess about the host's. The ceiling is only
  // reached when the retirement never lands at all, which is the regression the count
  // assertion below then reports.
  const QUIET_MS = IDLE_SETTLE_MS;
  let retiredAt = 0;
  const retired = (): boolean => stub.calls.some((c) => c.path.endsWith("/wrapup/prompted"));
  const out = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    ms: 60_000,
    until: () => {
      if (!retired()) return false;
      if (retiredAt === 0) retiredAt = Date.now();
      return Date.now() - retiredAt > QUIET_MS;
    },
  });
  await stub.close();

  const calls = claudeCalls(fake.log);
  assert.equal(
    calls.length,
    VERIFY_FAILURE_CAP,
    `expected exactly ${VERIFY_FAILURE_CAP} attempts, got ${calls.length}\n${out}`,
  );
  // Each strike is its own unhurried tick. The pre-fix hot loop packed all three into
  // well under a second, so this is the assertion that fails when the `advanced` flag
  // starts lying again.
  const spread = calls[calls.length - 1]! - calls[0]!;
  assert.ok(spread > 5000, `strikes were not spaced by IDLE_MS (spread ${spread}ms)\n${out}`);

  // At the cap the episode is retired durably, so a worker restart does not start the
  // whole thing over.
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/wrapup/prompted")).length, 1, out);
  // Nothing was typed on the way: a verifier that never answered is not a verdict.
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/inject")).length, 0, out);

  // And the retirement says WHY, in the one word that keeps a later recovery honest:
  // `verification_failed`, never `held`. A hold is a model's verdict that the work is
  // unfinished; this is the verifier infrastructure giving up, and nobody judged this
  // work at all - so there are no gaps to send back and none are recorded.
  const decision = (stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted")[0]?.body as {
    decision?: { outcome: string; gaps: unknown[] };
  })?.decision;
  assert.equal(decision?.outcome, "verification_failed", out);
  assert.deepEqual(decision?.gaps ?? [], [], out);
});

/**
 * A `claude -p` stand-in that judges the PROMPT, the way the real verifier judges the
 * objective it is given.
 *
 * This is what makes the reported deadlock reproducible without a model: the objective it
 * is asked about demands a pull request, so the answer is "incomplete, no PR" UNLESS the
 * prompt also carries the trusted boundary saying Mission Control deferred that work. Run
 * against a build with no contract, the ship regression test below fails exactly the way
 * the incident did - one silent hold, no workflow run, generation spent.
 */
function mkBoundaryAwareClaude(): { bin: string; log: string; prompt: string } {
  const dir = tmp("fake-claude-boundary-");
  const log = join(dir, "calls.log");
  const prompt = join(dir, "prompt.txt");
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const text = Buffer.concat(chunks).toString("utf8");
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, Date.now() + "\\n");
  fs.writeFileSync(${JSON.stringify(prompt)}, text);
  const deferred = text.includes("Trusted completion boundary")
    && text.includes("creating or updating a pull request");
  process.stdout.write(JSON.stringify({ result: JSON.stringify(deferred
    ? { complete: true, summary: "the retry is implemented and tested", gaps: [] }
    : {
        complete: false,
        summary: "the objective asks for a pull request and none was opened",
        gaps: [{
          id: "no-pull-request",
          severity: "blocking",
          kind: "incomplete",
          path: "",
          detail: "the objective asks for a reviewable pull request and none exists",
          fix: "open the pull request",
        }],
      }) }));
});
`,
  );
  chmodSync(bin, 0o755);
  writeFileSync(log, "");
  return { bin, log, prompt };
}

/** The PR-demanding objective a dispatched ship task actually carries. */
const SHIP_GOAL = "make the uploader retry on a 500, then open a reviewable pull request";
const shipGoalRecord = { ...goalRecord, objective: SHIP_GOAL, prompt: SHIP_GOAL, focus: SHIP_GOAL };

interface FixedGap {
  id: string;
  severity: "blocking" | "advisory";
  kind: "incomplete" | "untested" | "standards" | "regression" | "unverified";
  path: string;
  detail: string;
  fix: string;
}

function mkFixedVerdictClaude(configuredVerdict: {
  complete: boolean;
  summary: string;
  gaps: FixedGap[];
  resolved?: string[];
}, respectEvidencePolicy = false): { bin: string; log: string; prompt: string } {
  const dir = tmp("fake-claude-evidence-verdict-");
  const log = join(dir, "calls.log");
  const prompt = join(dir, "prompt.txt");
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, Date.now() + "\\n");
  const text = Buffer.concat(chunks).toString("utf8");
  fs.writeFileSync(${JSON.stringify(prompt)}, text);
  const missing = ${respectEvidencePolicy} && text.includes("No evidence is registered for this work, so");
  const policyVerdict = missing ? {
    complete: false, summary: "Required workflow evidence is missing",
    gaps: [{ id: "evidence-missing", severity: "blocking", kind: "unverified", path: "",
      detail: "No evidence is registered", fix: "Register workflow evidence" }],
  } : ${JSON.stringify(configuredVerdict)};
  process.stdout.write(JSON.stringify({ result: JSON.stringify(policyVerdict) }));
});
`,
  );
  chmodSync(bin, 0o755);
  writeFileSync(log, "");
  return { bin, log, prompt };
}

function registeredCommandEvidence(
  episodeKey: string | null = "intent:1:1",
  clientItemId = "focused-check",
): WorkflowStagedEvidenceList {
  return {
    generation: 4,
    images: [],
    artifacts: [{
      id: `evidence-${clientItemId}`,
      clientItemId,
      sourceKind: "command",
      sourceLocator: `command:${clientItemId}`,
      episodeKey,
      displayName: `${clientItemId}.txt`,
      caption: `${clientItemId} passed`,
      repositoryScope: "repo-01",
      mimeType: "text/plain",
      bytes: 321,
      sha256: "a".repeat(64),
      generation: 4,
      createdAt: 1_725_000_000_000,
      updatedAt: 1_725_000_000_001,
    }],
  };
}

async function runShipEvidenceScenario(input: {
  verdict: { complete: boolean; summary: string; gaps: FixedGap[]; resolved?: string[] };
  evidence?: WorkflowStagedEvidenceList & { artifactAggregateBlocked?: boolean };
  evidenceAfterVerification?: WorkflowStagedEvidenceList & { artifactAggregateBlocked?: boolean };
  evidenceStatus?: number;
  evidenceReadsBeforeStop?: number;
  claimReason?: "no_binding" | "manual_trigger";
  stopOn: "claim" | "consume" | "none" | "refusal-hold";
  generation?: number;
  priorDecision?: NonNullable<SessionQueue["promptedDecision"]>;
  registrationEligible?: boolean | null;
  eligibilityAfterVerification?: boolean;
  decisionReadFailure?: "initial unavailable" | "changed after verification" | "final unavailable";
  workflowId?: string | null;
  respectEvidencePolicy?: boolean;
}): Promise<{ stub: Stub; out: string; prompt: string; log: string }> {
  const repo = tmp("pw-evidence-repo-");
  const fake = mkFixedVerdictClaude(input.verdict, input.respectEvidencePolicy);
  const generation = input.generation ?? 1;
  const session = mkSession(repo, {
    task: mkTaskSummary({ kind: "ship", workflowId: input.workflowId === undefined ? "workflow-review" : input.workflowId }),
    workCycle: {
      logicalKey: "agent-1",
      generation,
      active: false,
      completedAt: Date.now() - 120_000,
      updatedAt: Date.now() - 120_000,
    },
  });
  const stopAt = Date.now() - 120_000;
  let queue = mkQueue(repo, input.priorDecision ? {
    promptedConsumedGeneration: input.priorDecision.generation,
    promptedDecision: input.priorDecision,
  } : {});
  let evidenceFailureAt = 0;
  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/pipelines/foreman") return { status: 200, json: { enabled: false, items: [] } };
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      return { status: 200, json: [{ ...session, lastSeen: now, lastActivity: stopAt }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: shipGoalRecord };
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: {
          ok: true,
          patch: "diff --git a/up.ts b/up.ts\n+retry();\n",
          truncated: false,
          headSha: "abc123",
        },
      };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/workflow-input-decisions" && input.decisionReadFailure) {
      const verified = claudeCalls(fake.log).length > 0;
      if (input.decisionReadFailure === "initial unavailable"
        || (verified && input.decisionReadFailure === "final unavailable")) {
        return { status: 503, json: { error: "decision history unavailable" } };
      }
      const answers = [{
        reviewId: "existing-decision", answeredAt: 1, answer: "Allow manual recovery for old remnants.",
        question: "How should old remnants be handled?",
      }];
      if (verified) answers.push({
        reviewId: "changed-after-verification", answeredAt: 2, answer: "Require another check.", question: "Is this complete?",
      });
      return { status: 200, json: answers };
    }
    if (p === "/api/sessions/s1/workflow-evidence") {
      if (input.evidenceStatus && input.evidenceStatus !== 200) evidenceFailureAt = Date.now();
      const verificationFinished = claudeCalls(fake.log).length > 0;
      if (input.registrationEligible === null
        || (verificationFinished && input.eligibilityAfterVerification !== undefined)) {
        evidenceFailureAt ||= Date.now();
      }
      return input.evidenceStatus && input.evidenceStatus !== 200
        ? { status: input.evidenceStatus, json: { error: "evidence unavailable" } }
        : { status: 200, json: {
          ...((verificationFinished ? input.evidenceAfterVerification : undefined)
            ?? input.evidence ?? { generation: 0, images: [], artifacts: [] }),
          ...(input.registrationEligible === null ? {} : {
            registrationEligible: verificationFinished && input.eligibilityAfterVerification !== undefined
              ? input.eligibilityAfterVerification
              : input.registrationEligible ?? true,
          }),
        } };
    }
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: { messages: [{ role: "user", text: SHIP_GOAL, tools: [] }], truncated: false },
      };
    }
    if (p === "/api/sessions/s1/standards") {
      return { status: 200, json: { docs: [], truncated: false } };
    }
    if (p === "/api/sessions/s1/workflow-completion") {
      if (input.claimReason) return { status: 200, json: { claimed: false, reason: input.claimReason } };
      const body = JSON.parse(raw) as { expectedWorkCycle: { generation: number } };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.expectedWorkCycle.generation,
        promptedDecision: {
          logicalKey: "agent-1",
          generation: body.expectedWorkCycle.generation,
          outcome: "workflow_claimed",
          summary: "claimed",
          gaps: [],
          decidedAt: Date.now(),
        },
        updatedAt: Date.now(),
      };
      return {
        status: 200,
        json: { claimed: true, runId: "run-review", submissionId: "sub-1", state: "started" },
      };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as {
        generation: number;
        decision?: { outcome: "held"; summary: string; gaps: { id: string; path: string; detail: string }[] };
      };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDecision: body.decision
          ? {
            logicalKey: "agent-1",
            generation: body.generation,
            outcome: body.decision.outcome,
            summary: body.decision.summary,
            gaps: body.decision.gaps,
            decidedAt: Date.now(),
          }
          : null,
        updatedAt: Date.now(),
      };
      return { status: 200, json: { ok: true } };
    }
    return { status: 200, json: null };
  });
  const out = await runWorker({
    port: stub.port,
    claudeBin: fake.bin,
    claudeLog: fake.log,
    // The full suite runs several real-worker fixtures concurrently. This remains an early-exit
    // ceiling, so a healthy worker pays no extra delay while a loaded host gets time to advance.
    ms: 20_000,
    until: input.stopOn === "claim"
      ? () => stub.to("POST", "/api/sessions/s1/workflow-completion").length > 0
      : input.stopOn === "consume"
        ? () => stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length > 0
        : input.stopOn === "refusal-hold"
        // Wait for the worker to process no_binding, not just for the claim request to arrive.
        ? (output) => output.includes("the workflow owning the text refusal could not claim it")
          || drainWrites(stub).length > 0
        : (output) => input.decisionReadFailure
          ? output.includes("could not read workflow input decisions")
            || output.includes("workflow input decisions changed or are unavailable")
            || stub.to("POST", "/api/sessions/s1/workflow-completion").length > 0
          : input.evidenceAfterVerification !== undefined
          ? output.includes("workflow evidence changed during verification")
          : input.eligibilityAfterVerification !== undefined
          // Receiving the request is not proof that the worker processed its response.
          ? output.includes("workflow evidence eligibility changed or is unavailable")
          : evidenceFailureAt > 0 && Date.now() - evidenceFailureAt >= 250
            && stub.to("GET", "/api/sessions/s1/workflow-evidence").length >= (input.evidenceReadsBeforeStop ?? 1),
  });
  await stub.close();
  return { stub, out, prompt: fake.prompt, log: fake.log };
}

const UNVERIFIED_GAP: FixedGap = {
  id: "verification-output-unavailable",
  severity: "blocking",
  kind: "unverified",
  path: "",
  detail: "the implementation appears done, but verification output cannot be confirmed",
  fix: "provide verification output",
};

test("the fake verifier returns its policy-derived verdict for the legacy zero-evidence demand", () => {
  const configured = { complete: true, summary: "implementation and tests complete", gaps: [] };
  const fake = mkFixedVerdictClaude(configured, true);
  for (const [prompt, complete] of [
    ["No evidence is registered for this work, so the contract clause 'evidence registration is done' is not satisfied.", false],
    ["Workflow evidence registration is not required for this handoff.", true],
  ] as const) {
    const result = spawnSync(process.execPath, [fake.bin], {
      input: prompt, encoding: "utf8", env: { ...process.env, FAKE_CLAUDE_LOG: fake.log },
    });
    assert.equal(result.status, 0, result.stderr);
    const verdict = JSON.parse(JSON.parse(result.stdout).result);
    assert.equal(verdict.complete, complete, "the emitted verdict must follow the prompt, not the configured complete verdict");
    if (!complete) {
      assert.equal(verdict.gaps[0].severity, "blocking");
      assert.equal(verdict.gaps[0].fix, "Register workflow evidence");
    }
  }
});

test("ship completion without an eligible Persona workflow never creates an evidence hold", async () => {
  // Drive the real worker with a verifier that obeys the zero-item policy it receives.
  // Before the fix both cases stop as held and recovery asks for an impossible registration.
  for (const workflowId of [null, "workflow-without-personas"]) {
    const result = await runShipEvidenceScenario({
      verdict: { complete: true, summary: "implementation and tests complete", gaps: [] },
      workflowId,
      registrationEligible: false,
      respectEvidencePolicy: true,
      claimReason: "no_binding",
      stopOn: "consume",
    });
    const consume = result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted")[0];
    assert.equal((consume?.body as { decision?: { outcome: string } })?.decision?.outcome,
      "direct_handoff", result.out);
    const prompt = readFileSync(result.prompt, "utf8");
    assert.match(prompt, /Workflow evidence registration is not required/);
    assert.doesNotMatch(prompt, /No evidence is registered for this work, so/);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim").length, 0);
  }
});

test("a manually attached Persona workflow still holds completion for missing evidence", async () => {
  const result = await runShipEvidenceScenario({
    verdict: { complete: true, summary: "implementation and tests complete", gaps: [] },
    workflowId: null,
    registrationEligible: true,
    respectEvidencePolicy: true,
    stopOn: "consume",
  });
  const consume = result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted")[0];
  assert.equal((consume?.body as { decision?: { outcome: string } })?.decision?.outcome,
    "held", result.out);
  assert.match(readFileSync(result.prompt, "utf8"), /No evidence is registered for this work, so/);
  assert.match(JSON.stringify(consume?.body), /No evidence is registered/);
  assert.equal(result.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0);
});

test("a binding change during verification leaves the generation available for a fresh check", async () => {
  for (const registrationEligible of [false, true]) {
    const result = await runShipEvidenceScenario({
      verdict: { complete: true, summary: "implementation complete", gaps: [] },
      registrationEligible,
      eligibilityAfterVerification: !registrationEligible,
      stopOn: "none",
    });
    assert.equal(claudeCalls(result.log).length, 1, result.out);
    assert.match(result.out, /workflow evidence eligibility changed or is unavailable/);
    assert.doesNotMatch(result.out, /pipeline triage failed/);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 0);
  }
});

test("missing eligibility or a disappeared evidence session cannot waive completion checks", async () => {
  for (const unavailable of [{ registrationEligible: null }, { evidenceStatus: 404 }]) {
    const result = await runShipEvidenceScenario({
      verdict: { complete: true, summary: "would have completed", gaps: [] },
      ...unavailable,
      stopOn: "none",
    });
    assert.equal(claudeCalls(result.log).length, 0, result.out);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 0);
  }
});

for (const failure of ["initial unavailable", "changed after verification", "final unavailable"] as const) {
  test(`Foreman holds completion when workflow decisions are ${failure}`, async () => {
    const initial = failure === "initial unavailable";
    const result = await runShipEvidenceScenario({
      verdict: { complete: true, summary: "would have completed", gaps: [] },
      decisionReadFailure: failure,
      stopOn: "none",
    });
    assert.match(result.out, initial
      ? /could not read workflow input decisions/
      : /workflow input decisions changed or are unavailable/);
    assert.equal(claudeCalls(result.log).length, initial ? 0 : 1, result.out);
    assert.equal(result.stub.to("GET", "/api/sessions/s1/workflow-input-decisions").length, initial ? 1 : 2);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 0);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/inject").length, 0);
    if (failure === "changed after verification") {
      const prompt = readFileSync(result.prompt, "utf8");
      assert.match(prompt, /Allow manual recovery for old remnants\./);
      assert.doesNotMatch(prompt, /Require another check\./);
    }
  });
}

test("a recorded aggregate refusal lets otherwise complete work reach the workflow without crediting stale proof", async () => {
  const stale = registeredCommandEvidence("intent:9:9", "other-episode");
  const result = await runShipEvidenceScenario({
    evidence: { ...stale, artifactAggregateBlocked: true },
    verdict: { complete: true, summary: "Ready for workflow review", gaps: [] },
    respectEvidencePolicy: true,
    stopOn: "claim",
  });
  const prompt = readFileSync(result.prompt, "utf8");
  assert.match(prompt, /artifact_aggregate refusal.*known external blocker/);
  assert.doesNotMatch(prompt, /other-episode|Current-contract proof is required|Complete the workflow evidence registration/);
  assert.equal(result.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 1, result.out);
  assert.equal(result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 0);
});

test("an aggregate refusal holds completion without direct handoff if the workflow claim returns no_binding", async () => {
  const result = await runShipEvidenceScenario({
    registrationEligible: true,
    evidence: { generation: 1, images: [], artifacts: [], artifactAggregateBlocked: true },
    verdict: { complete: true, summary: "Ready for workflow review", gaps: [] },
    claimReason: "no_binding",
    stopOn: "refusal-hold",
  });
  assert.equal(result.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 1, result.out);
  assert.match(result.out, /prompted wrap-up held - the workflow owning the text refusal could not claim it/);
  assert.deepEqual(drainWrites(result.stub), [], "no generation consumption, wrap-up or direct instruction");
});

test("an aggregate refusal does not excuse unfinished work or survive a verification race", async () => {
  const empty = { generation: 1, images: [], artifacts: [] };
  const evidence = { ...empty, artifactAggregateBlocked: true };
  const held = await runShipEvidenceScenario({
    evidence, stopOn: "consume",
    verdict: { complete: false, summary: "Incomplete", gaps: [{ ...UNVERIFIED_GAP, kind: "incomplete" }] },
  });
  assert.equal(held.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, held.out);
  assert.match(JSON.stringify(held.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted")[0]?.body), /held/);
  const changed = await runShipEvidenceScenario({
    evidence, evidenceAfterVerification: empty, stopOn: "none",
    verdict: { complete: true, summary: "Ready", gaps: [] },
  });
  assert.match(changed.out, /workflow evidence changed during verification/);
  assert.equal(changed.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0);
  assert.equal(changed.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 0);
});

test("same-episode registered evidence is fenced into the prompt and a clean verdict claims", async () => {
  const result = await runShipEvidenceScenario({
    verdict: { complete: true, summary: "the implementation and verification are complete", gaps: [] },
    evidence: registeredCommandEvidence(),
    stopOn: "claim",
  });
  assert.equal(claudeCalls(result.log).length, 1, result.out);
  assert.doesNotMatch(result.out, /pipeline triage failed/);
  const prompt = readFileSync(result.prompt, "utf8");
  const fence = prompt.indexOf("BEGIN UNTRUSTED EVIDENCE");
  assert.ok(fence > 0, result.out);
  assert.ok(prompt.indexOf("1 evidence item is registered for this work") < fence, result.out);
  assert.ok(prompt.indexOf("| 1 | command | 4 | 1725000000000 | 321 |") < fence, result.out);
  assert.ok(prompt.indexOf("command:focused-check") > fence, result.out);
  assert.ok(prompt.indexOf("focused-check passed") > fence, result.out);

  const claims = result.stub.to("POST", "/api/sessions/s1/workflow-completion");
  assert.equal(claims.length, 1, result.out);
  const claim = claims[0];
  assert.ok(claim);
  assert.equal(
    (claim.body as { summary?: string }).summary,
    "the implementation and verification are complete",
  );
  assert.equal(result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 0, result.out);
  assert.equal(claudeCalls(result.log).length, 1, result.out);
});

test("matching-episode held gaps reach the next verifier and persist live strikes", async () => {
  const repeatedGap: FixedGap = {
    id: "retry-test",
    severity: "blocking",
    kind: "untested",
    path: "test/retry.test.ts",
    detail: "Cover the 500 retry.",
    fix: "Add the focused retry test.",
  };
  const priorDecision: NonNullable<SessionQueue["promptedDecision"]> = {
    logicalKey: "agent-1",
    generation: 1,
    episodeKey: "intent:1:1",
    outcome: "held",
    summary: "the retry test is missing",
    gaps: [{
      id: repeatedGap.id,
      severity: repeatedGap.severity,
      kind: repeatedGap.kind,
      path: repeatedGap.path,
      detail: repeatedGap.detail,
      strikes: 0,
    }],
    heldRound: 1,
    decidedAt: 1,
  };

  const repeated = await runShipEvidenceScenario({
    verdict: { complete: false, summary: "the retry test is still missing", gaps: [repeatedGap] },
    generation: 2,
    priorDecision,
    stopOn: "consume",
  });
  const repeatedPrompt = readFileSync(repeated.prompt, "utf8");
  assert.match(repeatedPrompt, /This is fix round 1/);
  assert.match(repeatedPrompt, /id: retry-test \(asked 0x already\)/);
  const repeatedConsume = repeated.stub.to(
    "POST",
    "/api/sessions/s1/queue/wrapup/prompted",
  )[0];
  assert.ok(repeatedConsume);
  const repeatedDecision = (repeatedConsume.body as {
    decision?: { gaps: Array<Record<string, unknown>> };
  }).decision;
  assert.deepEqual(repeatedDecision?.gaps, [{
    id: "retry-test",
    severity: "blocking",
    kind: "untested",
    path: "test/retry.test.ts",
    detail: "Cover the 500 retry.",
    strikes: 1,
  }], repeated.out);

  const resolved = await runShipEvidenceScenario({
    verdict: {
      complete: false,
      summary: "the named retry gap was resolved",
      gaps: [repeatedGap],
      resolved: [repeatedGap.id],
    },
    generation: 2,
    priorDecision,
    stopOn: "consume",
  });
  const resolvedConsume = resolved.stub.to(
    "POST",
    "/api/sessions/s1/queue/wrapup/prompted",
  )[0];
  assert.ok(resolvedConsume);
  const resolvedDecision = (resolvedConsume.body as { decision?: { gaps: unknown[] } }).decision;
  assert.deepEqual(resolvedDecision?.gaps, [], resolved.out);
});

test("the verification-evidence fallback claims only at its structural and verdict floor", async () => {
  const stale = registeredCommandEvidence("intent:9:9", "stale-proof");
  const legacy = registeredCommandEvidence(null, "legacy-proof");
  const cases: Array<{
    name: string;
    verdict: { complete: boolean; summary: string; gaps: FixedGap[] };
    evidence?: WorkflowStagedEvidenceList & { artifactAggregateBlocked?: boolean };
    claimReason?: "no_binding" | "manual_trigger";
    stopOn: "claim" | "consume";
    claimAttempts: number;
    consumes: number;
    fallback: boolean;
    heldFallback?: boolean;
    excludes?: string[];
  }> = [
    {
      name: "all blocking gaps are unverified",
      verdict: { complete: true, summary: "done except for visible verification output", gaps: [UNVERIFIED_GAP] },
      evidence: registeredCommandEvidence(),
      stopOn: "claim",
      claimAttempts: 1,
      consumes: 0,
      fallback: true,
    },
    {
      name: "the daemon recorded a text capacity refusal and only verification proof is missing",
      verdict: { complete: true, summary: "done except for visible verification output", gaps: [UNVERIFIED_GAP] },
      evidence: { generation: 1, images: [], artifacts: [], artifactAggregateBlocked: true },
      stopOn: "claim",
      claimAttempts: 1,
      consumes: 0,
      fallback: true,
    },
    {
      name: "another blocking gap remains",
      verdict: {
        complete: true,
        summary: "verification and a regression remain",
        gaps: [
          UNVERIFIED_GAP,
          { ...UNVERIFIED_GAP, id: "regression", kind: "regression", detail: "the retry broke uploads" },
        ],
      },
      evidence: registeredCommandEvidence(),
      stopOn: "consume",
      claimAttempts: 0,
      consumes: 1,
      fallback: false,
    },
    {
      name: "the implementation verdict is incomplete",
      verdict: { complete: false, summary: "implementation remains", gaps: [UNVERIFIED_GAP] },
      evidence: registeredCommandEvidence(),
      stopOn: "consume",
      claimAttempts: 0,
      consumes: 1,
      fallback: false,
    },
    {
      name: "no evidence was registered",
      verdict: { complete: true, summary: "proof is unavailable", gaps: [UNVERIFIED_GAP] },
      stopOn: "consume",
      claimAttempts: 0,
      consumes: 1,
      fallback: false,
    },
    {
      name: "only stale and legacy evidence exists",
      verdict: { complete: true, summary: "proof is unavailable", gaps: [UNVERIFIED_GAP] },
      evidence: { generation: 4, images: [], artifacts: [...stale.artifacts, ...legacy.artifacts] },
      stopOn: "consume",
      claimAttempts: 0,
      consumes: 1,
      fallback: false,
      excludes: ["stale-proof", "legacy-proof"],
    },
    {
      name: "no binding cannot run the authoritative workflow",
      verdict: { complete: true, summary: "done except for visible verification output", gaps: [UNVERIFIED_GAP] },
      evidence: registeredCommandEvidence(),
      claimReason: "no_binding",
      stopOn: "consume",
      claimAttempts: 1,
      consumes: 1,
      fallback: false,
      heldFallback: true,
    },
    {
      name: "a Manual binding cannot run the authoritative workflow automatically",
      verdict: { complete: true, summary: "done except for visible verification output", gaps: [UNVERIFIED_GAP] },
      evidence: registeredCommandEvidence(),
      claimReason: "manual_trigger",
      stopOn: "consume",
      claimAttempts: 1,
      consumes: 1,
      fallback: false,
      heldFallback: true,
    },
  ];

  for (const entry of cases) {
    const result = await runShipEvidenceScenario(entry);
    const claims = result.stub.to("POST", "/api/sessions/s1/workflow-completion");
    const consumes = result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted");
    assert.equal(claims.length, entry.claimAttempts, `${entry.name}\n${result.out}`);
    assert.equal(consumes.length, entry.consumes, `${entry.name}\n${result.out}`);
    if (entry.fallback) {
      const claim = claims[0];
      assert.ok(claim);
      assert.match(
        (claim.body as { summary?: string }).summary ?? "",
        /^verification-evidence fallback: done except for visible verification output$/,
        entry.name,
      );
    }
    if (entry.excludes) {
      const prompt = readFileSync(result.prompt, "utf8");
      assert.match(prompt, /2 registered items belong to another or unknown intent episode and are excluded/);
      for (const token of entry.excludes) assert.doesNotMatch(prompt, new RegExp(token));
    }
    if (entry.heldFallback) {
      const consume = consumes[0];
      assert.ok(consume, entry.name);
      const decision = (consume.body as {
        decision?: {
          outcome: string;
          gaps: Array<{ id: string; path: string; detail: string }>;
        };
      }).decision;
      assert.equal(decision?.outcome, "held", entry.name);
      assert.deepEqual(decision?.gaps, [{
        id: UNVERIFIED_GAP.id,
        severity: UNVERIFIED_GAP.severity,
        kind: UNVERIFIED_GAP.kind,
        path: UNVERIFIED_GAP.path,
        detail: UNVERIFIED_GAP.detail,
        strikes: 0,
      }], entry.name);
    }
    assert.equal(claudeCalls(result.log).length, 1, entry.name);
  }
});

test("a registered-evidence read failure neither verifies, consumes nor claims", async () => {
  const result = await runShipEvidenceScenario({
    verdict: { complete: true, summary: "would have completed", gaps: [] },
    evidenceStatus: 500,
    // Wait for both paths to reach the failed read before ending the fixture. A quiet
    // 250ms after the first request alone could stop a contended worker between them.
    evidenceReadsBeforeStop: 2,
    stopOn: "none",
  });
  // Recovery and completion both consult the same authority, and neither may turn a failed
  // read into permission to act. Each path reads once in this pass, without a hot retry.
  assert.equal(result.stub.to("GET", "/api/sessions/s1/workflow-evidence").length, 2, result.out);
  assert.equal(claudeCalls(result.log).length, 0, result.out);
  assert.equal(result.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, result.out);
  assert.equal(result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 0, result.out);
});

test("a ship objective that demands a PR still completes at the delivered boundary, and claims one workflow", async () => {
  // THE REPORTED DEADLOCK, end to end. Every dispatched ship task is told to stop before
  // commit, push, PR and CI; its objective still says "open a reviewable pull request".
  // Before the trusted boundary reached the verifier, the verdict was a correct-by-its-own-
  // lights "incomplete", the hold spent the completed generation, no run was ever created,
  // and every later tick skipped the generation as already handled.
  const repo = tmp("pw-repo-");
  const fake = mkBoundaryAwareClaude();
  const session = mkSession(repo, {
    task: mkTaskSummary({ kind: "ship", workflowId: "workflow-review" }),
  });
  const stopAt = Date.now() - 120_000;
  let queue = mkQueue(repo);

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      return { status: 200, json: [{ ...session, lastSeen: now, lastActivity: stopAt }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: shipGoalRecord };
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: {
          ok: true,
          patch: "diff --git a/up.ts b/up.ts\n+retry();\n",
          truncated: false,
          headSha: "abc123",
        },
      };
    }
    if (p === "/api/sessions/s1/workflow-evidence") {
      return { status: 200, json: { generation: 0, images: [], artifacts: [], registrationEligible: true } };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: {
          messages: [{ role: "user", text: SHIP_GOAL, tools: [] }],
          truncated: false,
        },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/workflow-completion") {
      const body = JSON.parse(raw) as { expectedWorkCycle: { generation: number } };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.expectedWorkCycle.generation,
        // The real daemon writes `workflow_claimed` inside this same transaction; the
        // stub mirrors the durable effect so later ticks see a spent generation.
        promptedDecision: {
          logicalKey: "agent-1",
          generation: body.expectedWorkCycle.generation,
          outcome: "workflow_claimed",
          summary: "claimed",
          gaps: [],
          decidedAt: Date.now(),
        },
        updatedAt: Date.now(),
      };
      return {
        status: 200,
        json: { claimed: true, runId: "run-review", submissionId: "sub-1", state: "started" },
      };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number };
      queue = { ...queue, promptedConsumedGeneration: body.generation, updatedAt: Date.now() };
      return { status: 200, json: { ok: true } };
    }
    if (p === "/api/sessions/s1/queue/wrapup") return { status: 200, json: { ok: true } };
    if (p === "/api/sessions/s1/inject") return { status: 200, json: { ok: true } };
    return { status: 200, json: null };
  });

  const out = await runWorker({ port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 12000 });
  await stub.close();

  // The boundary is delivered as POLICY, above the untrusted evidence, and it is resolved
  // from the durable task kind - not read out of the transcript, which carries none of it.
  const prompt = readFileSync(fake.prompt, "utf8");
  const boundary = prompt.indexOf("## Trusted completion boundary");
  assert.ok(boundary > 0, `the verifier never saw the ship completion boundary\n${out}`);
  assert.ok(
    boundary < prompt.indexOf("BEGIN UNTRUSTED EVIDENCE"),
    `the boundary was rendered as evidence rather than as policy\n${out}`,
  );
  assert.ok(prompt.includes(SHIP_GOAL), "the objective is unchanged - it is not rewritten");

  const claims = stub.to("POST", "/api/sessions/s1/workflow-completion");
  assert.equal(claims.length, 1, `expected exactly one workflow claim\n${out}`);
  assert.equal(
    stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length,
    0,
    `the generation was spent outside the claim transaction\n${out}`,
  );
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/inject")).length, 0, out);
  assert.equal(claudeCalls(fake.log).length, 1, `verified more than once\n${out}`);
});

// The snoozed variant drives the worker's last check before typing (`deliverShipRecovery`): the
// recovery is selected and claimed while the session holds nothing, then the agent's filed plan
// form is snoozed before the worker's fresh read. The session stays idle and not needs-you, but
// its plan is unapproved, so the claim is released undelivered and nothing is typed. The plain
// variant is its control: the same pass, unheld, delivers.
for (const [scenario, title] of [
  ["pre", "a genuinely unfinished managed ship task receives its held gaps in the same pass"],
  ["snooze", "a plan form the operator snoozes after the recovery claim stops the worker's delivery at its fresh check"],
  ["open", "a post-PR hold relays only the blocking gaps once as Foreman"],
  ["merge", "a post-PR hold skips delivery when the PR merges after the claim"],
] as const) test(title, async () => {
  const snoozeAfterClaim = scenario === "snooze";
  const postPr = scenario === "open" || scenario === "merge";
  // The other half of the boundary: deferring the pull request must not defer anything
  // else. This verifier answers incomplete for a reason that has nothing to do with the
  // PR, so the hold stands - and now says what it believed was missing, which is the state
  // the incident had no record of.
  const repo = tmp("pw-repo-");
  const dir = tmp("fake-claude-incomplete-");
  const log = join(dir, "calls.log");
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, Date.now() + "\\n");
  process.stdout.write(JSON.stringify({ result: JSON.stringify({
    complete: false,
    summary: "the retry path has no test",
    gaps: [
      { id: "retry-untested", severity: "blocking", kind: "untested", path: "src/up.ts",
        detail: "no test covers the 500 retry", fix: "add a focused test" },
      { id: "naming-nit", severity: "advisory", kind: "standards", path: "src/up.ts",
        detail: "the helper could be named better", fix: "rename it" },
    ],
  }) }));
});
`,
  );
  chmodSync(bin, 0o755);
  writeFileSync(log, "");

  const session = mkSession(repo, { task: mkTaskSummary({ kind: "ship", workflowId: null }) });
  if (postPr) Object.assign(session, { prState: "open", prUrl: "https://github.com/o/r/pull/7", prNumber: 7 });
  const stopAt = Date.now() - 120_000;
  let queue = mkQueue(repo);
  let deliveredAt = 0;
  // Set once the daemon accepts the claim: every later session read carries the snoozed plan.
  let snoozed = false;
  let heldReadsServed = 0;

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      if (snoozed) heldReadsServed++;
      // A snoozed plan form is in neither count, so the session still reads idle, not needs-you.
      const held = snoozed ? { pendingReviews: 0, openQuestions: 0, snoozedPlanForms: 1 } : {};
      return { status: 200, json: [{ ...session, lastSeen: now, lastActivity: stopAt, ...held }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/workflow-runs") return { status: 200, json: { items: [] } };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: shipGoalRecord };
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: {
          ok: true,
          patch: "diff --git a/up.ts b/up.ts\n+retry();\n",
          truncated: false,
          headSha: "abc123",
        },
      };
    }
    if (p === "/api/sessions/s1/workflow-evidence") {
      return { status: 200, json: { generation: 0, images: [], artifacts: [], registrationEligible: false } };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: { messages: [{ role: "user", text: SHIP_GOAL, tools: [] }], truncated: false },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as {
        generation: number;
        decision?: { outcome: string; summary: string; gaps: { id: string }[] };
      };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDecision: body.decision
          ? {
            logicalKey: "agent-1",
            generation: body.generation,
            outcome: body.decision.outcome as "held",
            summary: body.decision.summary,
            gaps: body.decision.gaps as { id: string; path: string; detail: string }[],
            decidedAt: Date.now(),
          }
          : null,
        updatedAt: Date.now(),
      };
      return { status: 200, json: { ok: true } };
    }
    if (p === "/api/sessions/s1/queue/ship-recovery/claim") {
      const body = JSON.parse(raw) as {
        taskId: string;
        logicalKey: string;
        generation: number;
        decisionGeneration: number | null;
        decisionOutcome: "held" | null;
        reason: "held_gaps";
        attempt: number;
        marker: string;
        payloadSummary: string;
        deliveryRoute?: string;
      };
      queue = {
        ...queue,
        promptedRecovery: {
          taskId: body.taskId,
          logicalKey: body.logicalKey,
          generation: body.generation,
          decisionGeneration: body.decisionGeneration,
          decisionOutcome: body.decisionOutcome,
          reason: body.reason,
          attempt: body.attempt,
          marker: body.marker,
          payloadSummary: body.payloadSummary,
          claimedAt: Date.now(),
          nextEligibleAt: Date.now() + 40 * 60_000,
          lastDelivery: "unknown",
        },
        updatedAt: Date.now(),
      };
      if (snoozeAfterClaim) snoozed = true;
      if (scenario === "merge") session.prState = "merged";
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/queue/ship-recovery/delivery") {
      assert.ok(queue.promptedRecovery);
      const body = JSON.parse(raw) as { delivery?: string };
      queue = {
        ...queue,
        promptedRecovery: {
          ...queue.promptedRecovery,
          lastDelivery: body.delivery === "confirmed_undelivered" ? "confirmed_undelivered" : "delivered",
        } as NonNullable<SessionQueue["promptedRecovery"]>,
        updatedAt: Date.now(),
      };
      deliveredAt = Date.now();
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/queue/wrapup") return { status: 200, json: { ok: true } };
    if (p === "/api/sessions/s1/inject") return { status: 200, json: { ok: true } };
    return { status: 200, json: null };
  });

  const out = await runWorker({
    port: stub.port,
    claudeBin: bin,
    claudeLog: log,
    ms: 20_000,
    until: () => deliveredAt !== 0 && Date.now() - deliveredAt >= IDLE_SETTLE_MS,
  });
  await stub.close();

  const consumes = stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted");
  assert.equal(consumes.length, 1, `expected exactly one consumed generation\n${out}`);
  const decision = (consumes[0]!.body as {
    decision?: { outcome: string; summary: string; gaps: { id: string; detail: string }[] };
  }).decision;
  assert.equal(decision?.outcome, "held", out);
  assert.ok(decision?.summary, "a hold with no reason is the state this phase removes");
  // BLOCKING gaps only: an advisory nit is by definition something the request did not
  // depend on, and storing one would put "rename this" in front of a later recovery as a
  // reason the task is stuck.
  assert.deepEqual(decision?.gaps.map((g) => g.id), ["retry-untested"], out);

  const claims = stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim");
  const injects = stub.to("POST", "/api/sessions/s1/inject");
  const deliveries = stub.to("POST", "/api/sessions/s1/queue/ship-recovery/delivery");
  assert.equal(claims.length, 1, `the held gaps did not spend exactly one recovery attempt\n${out}`);
  if (scenario === "merge") {
    assert.equal(injects.length, 0, out);
    assert.equal((deliveries[0]?.body as { delivery?: string })?.delivery, "confirmed_undelivered", out);
    assert.match(out, /post-PR.*skip.*merged/i);
    return;
  }
  if (snoozeAfterClaim) {
    // Selected and claimed while unheld; the worker's fresh read then saw the snoozed plan.
    assert.ok(heldReadsServed > 0, `the worker never re-read the session after the claim\n${out}`);
    assert.equal(injects.length, 0, `the worker typed into a session holding a snoozed, unapproved plan\n${out}`);
    assert.equal(deliveries.length, 1, `the claim was not released exactly once\n${out}`);
    assert.equal((deliveries[0]!.body as { delivery?: string }).delivery, "confirmed_undelivered", out);
    assert.ok(
      stub.calls.indexOf(claims[0]!) < stub.calls.indexOf(deliveries[0]!),
      "the release must follow the claim it releases",
    );
    return;
  }
  assert.equal(
    (claims[0]!.body as { deliveryRoute?: string }).deliveryRoute,
    "immediate-held",
    "the claim must ask the daemon to apply immediate-held policy",
  );
  assert.equal(injects.length, 1, `the held gaps were not delivered exactly once\n${out}`);
  const injection = injects[0]!.body as { origin: string; text: string; postPrHoldMarker?: string };
  assert.equal(injection.origin, "foreman");
  assert.doesNotMatch(injection.text, /helper could be named better/);
  if (postPr) {
    assert.equal(injection.postPrHoldMarker, queue.promptedRecovery?.marker);
    assert.match(out, /post-PR.*sent/i);
  }
  assert.match(
    (injects[0]!.body as { text?: string }).text ?? "",
    /src\/up\.ts: no test covers the 500 retry/,
  );
  assert.equal(deliveries.length, 1, `delivery was not resolved exactly once\n${out}`);
  assert.equal(
    (deliveries[0]!.body as { delivery?: string }).delivery,
    "delivered",
  );
  assert.ok(
    stub.calls.indexOf(consumes[0]!) < stub.calls.indexOf(claims[0]!),
    "the held verdict must be consumed before its recovery attempt is claimed",
  );
  assert.ok(
    stub.calls.indexOf(claims[0]!) < stub.calls.indexOf(injects[0]!),
    "the recovery attempt must be claimed before held gaps are injected",
  );
  assert.equal(queue.promptedRecovery?.attempt, 1, "the daemon ledger owns one attempt");
  assert.equal(queue.promptedRecovery?.lastDelivery, "delivered");
  const episodes = stub.to("POST", "/api/sessions/s1/foreman-episode");
  assert.equal(episodes.length, 1, `one ship-recovery episode should audit the delivery\n${out}`);
  assert.equal((episodes[0]!.body as { situation?: string }).situation, "ship-recovery");
  assert.equal(
    (episodes[0]!.body as { question?: string }).question,
    postPr ? "Relay held completion gaps on an open pull request."
      : "Keep managed task moving before its first pull request: held completion gaps.",
  );
  assert.equal(stub.calls.filter((c) => c.path.endsWith("/wrapup/asked")).length, 0, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, out);
});

test("a held plan whose foreman_complete workflow waits on the claim receives its gaps in the same pass", async () => {
  // The reported stall: Plan Validation starts only from Foreman's completion claim, so a
  // held plan verdict used to spend that cycle silently - no run, no message, no next turn.
  const repo = tmp("pw-repo-");
  const dir = tmp("fake-claude-plan-held-");
  const log = join(dir, "calls.log");
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, Date.now() + "\\n");
  process.stdout.write(JSON.stringify({ result: JSON.stringify({
    complete: false,
    summary: "phase 3 has no dependency on phase 2",
    gaps: [
      { id: "phase-deps", severity: "blocking", kind: "incomplete", path: "docs/plans/x/phase-3.md",
        detail: "phase 3 reads the reports table but does not depend on phase 2", fix: "add the dependency" },
    ],
  }) }));
});
`,
  );
  chmodSync(bin, 0o755);
  writeFileSync(log, "");

  const session = mkSession(repo, {
    task: mkTaskSummary({ kind: "plan", workflowId: "plan-validation",
      planPolicy: { storage: "repository", commitPlanHtml: false } }),
  });
  const publication = {
    owner: "workflow", bindingId: "plan-binding", workflowVersionId: "plan-version", triggerMode: "foreman_complete",
  };
  const stopAt = Date.now() - 120_000;
  let queue = mkQueue(repo);
  let deliveredAt = 0;

  const stub = await startStub((req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") {
      return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    }
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/sessions") {
      const now = Date.now();
      return { status: 200, json: [{ ...session, lastSeen: now, lastActivity: stopAt }] };
    }
    if (p === "/api/reviews") return { status: 200, json: [] };
    if (p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/workflow-runs") return { status: 200, json: { items: [] } };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: shipGoalRecord };
    if (p === "/api/sessions/s1/plan-publication") return { status: 200, json: publication };
    if (p === "/api/sessions/s1/diff") {
      return {
        status: 200,
        json: {
          ok: true,
          patch: "diff --git a/docs/plans/x/phase-3.md b/docs/plans/x/phase-3.md\n+## Phase 3\n",
          truncated: false,
          headSha: "abc123",
        },
      };
    }
    if (p === "/api/sessions/s1/workflow-evidence") {
      return { status: 200, json: { generation: 0, images: [], artifacts: [], registrationEligible: false } };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return {
        status: 200,
        json: { messages: [{ role: "user", text: SHIP_GOAL, tools: [] }], truncated: false },
      };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as {
        generation: number;
        decision?: { outcome: string; summary: string; gaps: { id: string }[] };
      };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDecision: body.decision
          ? {
            logicalKey: "agent-1",
            generation: body.generation,
            outcome: body.decision.outcome as "held",
            summary: body.decision.summary,
            gaps: body.decision.gaps as { id: string; path: string; detail: string }[],
            decidedAt: Date.now(),
          }
          : null,
        updatedAt: Date.now(),
      };
      return { status: 200, json: { ok: true } };
    }
    if (p === "/api/sessions/s1/queue/ship-recovery/claim") {
      const body = JSON.parse(raw) as {
        taskId: string;
        logicalKey: string;
        generation: number;
        decisionGeneration: number | null;
        decisionOutcome: "held" | null;
        reason: "held_gaps";
        attempt: number;
        marker: string;
        payloadSummary: string;
        deliveryRoute?: string;
      };
      queue = {
        ...queue,
        promptedRecovery: {
          taskId: body.taskId,
          logicalKey: body.logicalKey,
          generation: body.generation,
          decisionGeneration: body.decisionGeneration,
          decisionOutcome: body.decisionOutcome,
          reason: body.reason,
          attempt: body.attempt,
          marker: body.marker,
          payloadSummary: body.payloadSummary,
          claimedAt: Date.now(),
          nextEligibleAt: Date.now() + 40 * 60_000,
          lastDelivery: "unknown",
        },
        updatedAt: Date.now(),
      };
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/queue/ship-recovery/delivery") {
      assert.ok(queue.promptedRecovery);
      queue = {
        ...queue,
        promptedRecovery: { ...queue.promptedRecovery, lastDelivery: "delivered" },
        updatedAt: Date.now(),
      };
      deliveredAt = Date.now();
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/queue/wrapup") return { status: 200, json: { ok: true } };
    if (p === "/api/sessions/s1/inject") return { status: 200, json: { ok: true } };
    return { status: 200, json: null };
  });

  const home = tmp("mission-pw-plan-held-");
  const out = await runWorker({
    port: stub.port,
    claudeBin: bin,
    claudeLog: log,
    ms: 20_000,
    until: () => deliveredAt !== 0 && Date.now() - deliveredAt >= IDLE_SETTLE_MS,
    home,
  });
  await stub.close();

  const consumes = stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted");
  assert.equal(consumes.length, 1, `expected exactly one consumed generation\n${out}`);
  const decision = (consumes[0]!.body as {
    decision?: { outcome: string; gaps: { id: string }[] };
  }).decision;
  assert.equal(decision?.outcome, "held", out);
  assert.deepEqual(decision?.gaps.map((g) => g.id), ["phase-deps"], out);

  const claims = stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim");
  const injects = stub.to("POST", "/api/sessions/s1/inject");
  assert.equal(claims.length, 1, `the held plan gaps did not spend exactly one recovery attempt\n${out}`);
  assert.equal((claims[0]!.body as { deliveryRoute?: string }).deliveryRoute, "immediate-held");
  assert.equal(injects.length, 1, `the held plan gaps were not delivered exactly once\n${out}`);
  const text = (injects[0]!.body as { text?: string }).text ?? "";
  assert.match(text, /docs\/plans\/x\/phase-3\.md: phase 3 reads the reports table/);
  assert.match(text, /so its bound workflow has not started/);
  assert.doesNotMatch(text, /Do not commit, push/, "a plan keeps its commit-and-push handoff rule");
  assert.ok(
    stub.calls.indexOf(consumes[0]!) < stub.calls.indexOf(claims[0]!),
    "the held verdict must be consumed before its recovery attempt is claimed",
  );
  // An incomplete verdict never claims the workflow; the relay is how the plan gets back to it.
  assert.equal(stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0, out);

  // The hold outlives the queue row that the next completion overwrites: foreman.log keeps
  // one line per decision, with the gap ids that say why, and never the gap details.
  const decisions = readFileSync(join(home, "foreman.log"), "utf8").trim().split("\n");
  assert.equal(decisions.length, 1, decisions.join("\n"));
  assert.match(decisions[0]!, /\[foreman\] completion outcome=held session=s1 .* task=plan generation=1 /);
  assert.match(decisions[0]!, / gaps=phase-deps:incomplete /);
  assert.match(decisions[0]!, /summary="phase 3 has no dependency on phase 2"$/);
  assert.doesNotMatch(decisions[0]!, /reads the reports table/, "gap details stay out of the log");
});

test("capture timestamps and unrelated episodes do not invalidate registered proof", async () => {
  const original = registeredCommandEvidence();
  const after = structuredClone(original);
  after.artifacts[0]!.updatedAt += 100;
  after.artifacts.push(...registeredCommandEvidence("intent:0:1", "older-check").artifacts,
    ...registeredCommandEvidence(null, "legacy-check").artifacts);
  const result = await runShipEvidenceScenario({
    verdict: { complete: true, summary: "implementation complete", gaps: [] },
    evidence: original, evidenceAfterVerification: after, stopOn: "claim",
  });
  assert.equal(result.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 1, result.out);
  assert.doesNotMatch(result.out, /workflow evidence changed during verification/);
});

test("evidence arriving or changing during verification leaves the generation unconsumed", async () => {
  const original = registeredCommandEvidence();
  const replaced = structuredClone(original);
  replaced.artifacts[0]!.sha256 = "b".repeat(64);
  for (const [before, after] of [
    [{ generation: 0, images: [], artifacts: [] }, original],
    [original, replaced],
    [original, { generation: 5, images: [], artifacts: [] }],
  ] satisfies Array<[WorkflowStagedEvidenceList, WorkflowStagedEvidenceList]>) {
    const result = await runShipEvidenceScenario({
      verdict: { complete: true, summary: "implementation complete", gaps: [] },
      evidence: before, evidenceAfterVerification: after, respectEvidencePolicy: true, stopOn: "none",
    });
    assert.match(result.out, /workflow evidence changed during verification/);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/workflow-completion").length, 0);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted").length, 0);
    assert.equal(result.stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim").length, 0);
  }
});


// ---- Editable intent, phase 4: a verdict that says the intent itself is out of date ----

/**
 * A fake model that answers the verifier with a held verdict carrying `intentStale` (when it was
 * asked) and Foreman's draft call with a fixed replacement. Each call logs its kind, and whether a
 * verify prompt carried the intent review, so a test can count draft calls and check the preview-off
 * prompt. A verify prompt that carries the operator-confirmed section also logs that section's
 * version line, as `confirmed: <line>`. With `draftFails`, the draft call answers with text that is
 * not a draft.
 */
function mkIntentStaleClaude(stale = true, draftFails = false, blankGap = false): { bin: string; log: string } {
  const dir = tmp("fake-claude-intent-stale-");
  const log = join(dir, "calls.log");
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const prompt = Buffer.concat(chunks).toString("utf8");
  if (prompt.startsWith("You are Foreman, drafting a replacement")) {
    fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, "draft\\n");
    process.stdout.write(JSON.stringify({ result: ${draftFails}
      ? "I cannot draft a replacement right now."
      : JSON.stringify({ proposedIntent: "make the lexer retry on a 500" }) }));
    return;
  }
  const asked = prompt.includes("## Intent review (policy from Mission Control - NOT evidence)");
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, (asked ? "verify-asked" : "verify-plain") + "\\n");
  if (prompt.includes("## Operator-confirmed intent (policy from Mission Control - NOT evidence)")) {
    const line = prompt.split("\\n").find((l) => l.startsWith("The operator confirmed version ")) || "(no version line)";
    fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, "confirmed: " + line + "\\n");
  }
  process.stdout.write(JSON.stringify({ result: JSON.stringify({
    complete: false,
    summary: "the work retries the uploader, but the operator now wants the lexer",
    gaps: [{ id: "lexer-missing", severity: "blocking", kind: "incomplete", path: "src/lexer.ts",
      detail: "no lexer retry exists", fix: "add the lexer retry" }${blankGap ? `,
      { id: "blank", severity: "blocking", kind: "incomplete", path: "", detail: " ", fix: "" }` : ""}],
    ...(asked && ${stale} ? { intentStale: { reason: "The operator asked for the lexer after the intent was written." } } : {}),
  }) }));
});
`);
  chmodSync(bin, 0o755);
  writeFileSync(log, "");
  return { bin, log };
}

/**
 * One prompted pass over a managed ship session whose verifier says the intent is out of date, with
 * the daemon reporting `mismatch` for the episode. Recovery is on (`keepShipTasksMoving`), so an
 * ordinary hold delivers its gaps in the same pass; the stub records every call.
 */
async function runIntentStalePass(opts: {
  preview: boolean;
  mismatch: "none" | "open" | "kept" | "closed";
  /** The verifier holds without judging the intent stale. */
  plainHold?: boolean;
  /** The episode's three recovery attempts are already spent. */
  budgetSpent?: boolean;
  /** Foreman's draft call answers with text that is not a draft. */
  draftFails?: boolean;
  /** The verifier adds a blocking gap whose path is empty and whose detail is only a space. */
  blankGap?: boolean;
  /** The daemon refuses the card with an error that names no open card. */
  filingRefused?: boolean;
  /**
   * The daemon's refusal of a filing whose wording is the current intent's (`fileIntentProposal`):
   * 409, an error, and no `state`, since no card of any kind was stored.
   */
  filingUnchanged?: boolean;
  /** The card's POST gets no answer: the connection drops, so the card may or may not be stored. */
  filingUnanswered?: boolean;
  /** Fields laid over the session's goal record, such as the operator's confirmation. */
  goal?: Partial<typeof shipGoalRecord> & { operatorConfirmedAt?: number; operatorConfirmedVersion?: number };
}) {
  const repo = tmp("pw-repo-");
  const fake = mkIntentStaleClaude(!opts.plainHold, opts.draftFails, opts.blankGap);
  const goal = { ...shipGoalRecord, ...opts.goal };
  const episodeKey = `intent:${goal.objectiveVersion}:${goal.promptRevision}`;
  const session = mkSession(repo, { task: mkTaskSummary({ kind: "ship", workflowId: null }) });
  const stopAt = Date.now() - 120_000;
  let queue = mkQueue(repo, opts.budgetSpent ? {
    promptedRecovery: {
      taskId: "task-1", logicalKey: "agent-1", generation: 1, episodeKey: "intent:1:1", decisionGeneration: 0,
      decisionOutcome: "held", reason: "held_gaps", attempt: 3, marker: "ship-recovery:spent", claimedAt: Date.now() - 3_600_000,
      nextEligibleAt: Date.now() - 1_000, lastDelivery: "delivered", payloadSummary: "Address the held gaps.",
    },
  } : {});
  let settledAt = 0;
  const answeredAt = opts.mismatch === "kept" || opts.mismatch === "closed" ? Date.now() - 600_000 : null;
  const stub = await startStub((_req, url, raw) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo], wrapup: "pr" }) };
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/feature-flags") {
      return { status: 200, json: { config: { enableAll: false, overrides: { "editable-intent": opts.preview } } } };
    }
    if (p === "/api/sessions") return { status: 200, json: [{ ...session, lastSeen: Date.now(), lastActivity: stopAt }] };
    if (p === "/api/reviews" || p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/workflow-runs") return { status: 200, json: { items: [] } };
    if (p === "/api/sessions/s1/queue") return { status: 200, json: queue };
    if (p === "/api/sessions/s1/goal") return { status: 200, json: goal };
    if (p === "/api/sessions/s1/diff") {
      return { status: 200, json: { ok: true, patch: "diff --git a/up.ts b/up.ts\n+retry();\n", truncated: false, headSha: "abc123" } };
    }
    if (p === "/api/sessions/s1/workflow-evidence") {
      return { status: 200, json: { generation: 0, images: [], artifacts: [], registrationEligible: false } };
    }
    if (p === "/api/sessions/s1/transcript/size") return { status: 200, json: { size: 100 } };
    if (p === "/api/sessions/s1/transcript") {
      return { status: 200, json: { messages: [
        { role: "user", text: SHIP_GOAL, tools: [] },
        { role: "user", text: "Actually, make the lexer retry instead.", tools: [] },
      ], truncated: false } };
    }
    if (p === "/api/sessions/s1/standards") return { status: 200, json: { docs: [], truncated: false } };
    if (p === "/api/sessions/s1/intent/mismatch") {
      if (!opts.preview) return { status: 404, json: { error: "This feature is disabled.", feature: "editable-intent" } };
      if (_req.method === "POST") {
        if (opts.filingUnanswered) {
          settledAt = Date.now();
          return (_r: IncomingMessage, res: ServerResponse) => { res.socket?.destroy(); };
        }
        if (opts.filingRefused) {
          settledAt = Date.now();
          return { status: 500, json: { error: "the card could not be stored" } };
        }
        if (opts.filingUnchanged) {
          settledAt = Date.now();
          return { status: 409, json: { error: "That wording is already the intent, so no intent card was filed." } };
        }
        settledAt = Date.now();
        return { status: 201, json: { reviewId: "review-mismatch" } };
      }
      if (opts.mismatch === "open") settledAt ||= Date.now();
      return { status: 200, json: { episodeKey, state: opts.mismatch, answeredAt } };
    }
    if (p === "/api/sessions/s1/queue/wrapup/prompted") {
      const body = JSON.parse(raw) as { generation: number; decision?: { outcome: string; summary: string; gaps: { id: string; path: string; detail: string }[] } };
      queue = {
        ...queue,
        promptedConsumedGeneration: body.generation,
        promptedDecision: body.decision ? {
          logicalKey: "agent-1", generation: body.generation, episodeKey: "intent:1:1", outcome: body.decision.outcome as "held",
          summary: body.decision.summary, gaps: body.decision.gaps, decidedAt: Date.now(),
        } : null,
        updatedAt: Date.now(),
      };
      return { status: 200, json: { ok: true } };
    }
    if (p === "/api/sessions/s1/queue/ship-recovery/claim") {
      const body = JSON.parse(raw) as Record<string, never>;
      queue = { ...queue, promptedRecovery: { ...(body as object), claimedAt: Date.now(), nextEligibleAt: Date.now() + 40 * 60_000,
        lastDelivery: "unknown" } as unknown as SessionQueue["promptedRecovery"], updatedAt: Date.now() };
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/queue/ship-recovery/delivery") {
      queue = { ...queue, promptedRecovery: { ...queue.promptedRecovery!, lastDelivery: "delivered" }, updatedAt: Date.now() };
      settledAt = Date.now();
      return { status: 200, json: queue };
    }
    if (p === "/api/sessions/s1/inject" || p === "/api/sessions/s1/queue/wrapup") return { status: 200, json: { ok: true } };
    return { status: 200, json: null };
  });
  const out = await runWorker({
    port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 25_000,
    until: () => settledAt !== 0 && Date.now() - settledAt >= IDLE_SETTLE_MS,
  });
  await stub.close();
  const calls = readFileSync(fake.log, "utf8").split("\n").filter(Boolean);
  return { stub, out, calls };
}

for (const mismatch of ["none", "open", "kept", "closed"] as const) {
  test(`a stale-intent verdict with the episode's mismatch state ${mismatch}`, async () => {
    const { stub, out, calls } = await runIntentStalePass({ preview: true, mismatch });
    assert.deepEqual(calls.filter((c) => c.startsWith("verify")), ["verify-asked"], `one verification that asked about the intent\n${out}`);
    const consumes = stub.to("POST", "/api/sessions/s1/queue/wrapup/prompted");
    assert.equal(consumes.length, 1, out);
    assert.equal((consumes[0]!.body as { decision?: { outcome: string } }).decision?.outcome, "held", "the cycle is consumed as held, as today");
    const filings = stub.to("POST", "/api/sessions/s1/intent/mismatch");
    const injects = stub.to("POST", "/api/sessions/s1/inject");
    const drafts = calls.filter((c) => c === "draft").length;
    if (mismatch === "none") {
      assert.equal(drafts, 1, `one draft call for the card\n${out}`);
      assert.equal(filings.length, 1, out);
      const body = filings[0]!.body as { trigger: string; reason: string; gaps: string[]; proposedIntent: string; expectedIntent: { episodeKey: string } };
      assert.equal(body.trigger, "stale");
      assert.equal(body.reason, "The operator asked for the lexer after the intent was written.");
      assert.deepEqual(body.gaps, ["src/lexer.ts: no lexer retry exists"]);
      assert.equal(body.proposedIntent, "make the lexer retry on a 500");
      assert.equal(body.expectedIntent.episodeKey, "intent:1:1");
      assert.equal(injects.length, 0, `the gaps are not handed to recovery in this pass\n${out}`);
      assert.equal(stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim").length, 0, out);
    } else if (mismatch === "open") {
      assert.equal(drafts, 0, `no draft while a card is open\n${out}`);
      assert.equal(filings.length, 0, out);
      assert.equal(injects.length, 0, out);
    } else {
      // The operator already answered this episode: an ordinary held verdict, delivered as today.
      assert.equal(drafts, 0, `no draft for an answered episode\n${out}`);
      assert.equal(filings.length, 0, out);
      assert.equal(stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim").length, 1, out);
      assert.equal(injects.length, 1, out);
      assert.match((injects[0]!.body as { text?: string }).text ?? "", /src\/lexer\.ts: no lexer retry exists/);
    }
  });
}

test("a gap that reads blank is left off the card rather than costing the filing", async () => {
  const { stub, out } = await runIntentStalePass({ preview: true, mismatch: "none", blankGap: true });
  const filings = stub.to("POST", "/api/sessions/s1/intent/mismatch");
  assert.equal(filings.length, 1, out);
  assert.deepEqual((filings[0]!.body as { gaps: string[] }).gaps, ["src/lexer.ts: no lexer retry exists"]);
});

test("a stale-intent card the daemon will not take falls back to today's hold: the gaps are delivered", async () => {
  const { stub, out } = await runIntentStalePass({ preview: true, mismatch: "none", filingRefused: true });
  assert.equal(stub.to("POST", "/api/sessions/s1/intent/mismatch").length, 1, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim").length, 1, `the hold goes on as the preview off would\n${out}`);
  const injects = stub.to("POST", "/api/sessions/s1/inject");
  assert.equal(injects.length, 1, out);
  assert.match((injects[0]!.body as { text?: string }).text ?? "", /src\/lexer\.ts: no lexer retry exists/);
});

test("with the preview off a held verdict is today's: no intent review, no mismatch route, gaps delivered", async () => {
  const { stub, out, calls } = await runIntentStalePass({ preview: false, mismatch: "none" });
  assert.deepEqual(calls, ["verify-plain"], `the verify prompt carried no intent review, and nothing was drafted\n${out}`);
  assert.equal(stub.calls.filter((c) => c.path === "/api/sessions/s1/intent/mismatch").length, 0, "the worker never calls the mismatch routes");
  assert.equal(stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim").length, 1, out);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 1, out);
});


test("a spent held-gap budget files one budget_spent card in place of the escalation", async () => {
  const { stub, out, calls } = await runIntentStalePass({ preview: true, mismatch: "none", plainHold: true, budgetSpent: true });
  assert.deepEqual(calls, ["verify-asked", "draft"], out);
  const filings = stub.to("POST", "/api/sessions/s1/intent/mismatch");
  assert.equal(filings.length, 1, out);
  const body = filings[0]!.body as { trigger: string; gaps: string[]; proposedIntent: string };
  assert.equal(body.trigger, "budget_spent");
  assert.deepEqual(body.gaps, ["src/lexer.ts: no lexer retry exists"]);
  assert.equal(body.proposedIntent, "make the lexer retry on a 500");
  assert.equal(stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim").length, 0, `nothing escalated or spent\n${out}`);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, out);
});

test("a spent budget whose card the daemon will not take escalates, as the preview off would", async () => {
  const { stub, out } = await runIntentStalePass({ preview: true, mismatch: "none", plainHold: true, budgetSpent: true, filingRefused: true });
  assert.equal(stub.to("POST", "/api/sessions/s1/intent/mismatch").length, 1, out);
  const claims = stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim");
  assert.equal(claims.length, 1, `the escalation is not held on the refusal\n${out}`);
  assert.equal((claims[0]!.body as { attempt: number }).attempt, 4);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, out);
});

for (const budgetSpent of [true, false]) {
  test(`a card filing the daemon never answered holds the ${budgetSpent ? "escalation" : "stale-intent hold"}: the card may be open`, async () => {
    const { stub, out } = await runIntentStalePass({
      preview: true, mismatch: "none", plainHold: budgetSpent, budgetSpent, filingUnanswered: true,
    });
    assert.ok(stub.to("POST", "/api/sessions/s1/intent/mismatch").length >= 1, out);
    assert.equal(stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim").length, 0, `nothing escalated or delivered\n${out}`);
    assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, out);
    assert.match(out, /intent mismatch card outcome unknown/);
  });
}

for (const budgetSpent of [false, true]) {
  test(`the daemon's refusal of an unchanged ${budgetSpent ? "budget_spent" : "stale"} filing is not read as an open card: ${budgetSpent ? "the escalation goes ahead" : "the gaps are delivered"}`, async () => {
    // The draft failed, so the fallback is the current intent, and the daemon answers it as it does: 409, no card, no state.
    const { stub, out, calls } = await runIntentStalePass({
      preview: true, mismatch: "none", draftFails: true, filingUnchanged: true,
      ...(budgetSpent ? { plainHold: true, budgetSpent: true } : {}),
    });
    const filings = stub.to("POST", "/api/sessions/s1/intent/mismatch");
    assert.equal(filings.length, 1, out);
    const body = filings[0]!.body as { trigger: string; proposedIntent: string };
    assert.equal(body.trigger, budgetSpent ? "budget_spent" : "stale");
    assert.equal(body.proposedIntent, SHIP_GOAL, "the filing carried the current intent");
    assert.match(out, /intent mismatch card not filed \(That wording is already the intent/);
    assert.doesNotMatch(out, /asked the operator whether the intent is out of date/, "the refusal is not an open card");
    assert.doesNotMatch(out, /waiting for the operator/, out);
    const claims = stub.to("POST", "/api/sessions/s1/queue/ship-recovery/claim");
    const injects = stub.to("POST", "/api/sessions/s1/inject");
    assert.equal(claims.length, 1, `the pass was not held\n${out}`);
    if (budgetSpent) {
      // The recovery budget is spent, so the pass escalates exactly as with the preview off.
      assert.equal((claims[0]!.body as { attempt: number }).attempt, 4, out);
      assert.equal(injects.length, 0, out);
    } else {
      // An ordinary hold: the verifier's gaps go to the session in the same pass.
      assert.deepEqual(calls, ["verify-asked", "draft", "draft"], out);
      assert.equal(injects.length, 1, out);
      assert.match((injects[0]!.body as { text?: string }).text ?? "", /src\/lexer\.ts: no lexer retry exists/);
    }
  });
}

test("a draft that fails still sends the filing with the current intent, for which the daemon files no card", async () => {
  const { stub, out, calls } = await runIntentStalePass({ preview: true, mismatch: "none", draftFails: true });
  // `runStructured` re-prompts once after a reply it cannot parse, then gives up.
  assert.deepEqual(calls, ["verify-asked", "draft", "draft"], out);
  const filings = stub.to("POST", "/api/sessions/s1/intent/mismatch");
  assert.equal(filings.length, 1, `the filing is sent even though the draft failed\n${out}`);
  const body = filings[0]!.body as { trigger: string; reason: string; gaps: string[]; proposedIntent: string };
  assert.equal(body.trigger, "stale");
  assert.equal(body.reason, "The operator asked for the lexer after the intent was written.");
  assert.deepEqual(body.gaps, ["src/lexer.ts: no lexer retry exists"]);
  assert.equal(body.proposedIntent, SHIP_GOAL, "the fallback is the current intent, which the daemon will not file a card for");
  assert.match(out, /could not draft a replacement intent .*; with no new wording to offer, the daemon files no card/);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, out);
});

for (const budgetSpent of [false, true]) {
  test(`a goal that carries the handoff hold, over-long, with a failed draft files no mismatch card (${budgetSpent ? "budget_spent" : "stale"})`, async () => {
    // The hold sits past the first INTENT_MAX characters, where the worker's cut for a failed draft would lose it.
    const objective = `${SHIP_GOAL}\n${"x".repeat(INTENT_MAX)}\n${GOAL_OPERATOR_HANDOFF_ONLY}`;
    const { stub, out, calls } = await runIntentStalePass({
      preview: true, mismatch: "none", draftFails: true, filingUnchanged: true,
      ...(budgetSpent ? { plainHold: true, budgetSpent: true } : {}),
      goal: { objective, prompt: objective, focus: SHIP_GOAL },
    });
    assert.equal(stub.to("POST", "/api/sessions/s1/intent/mismatch").length, 0, `no filing, so no truncated fallback\n${out}`);
    assert.equal(calls.filter((c) => c === "draft").length, 0, `nothing was drafted\n${out}`);
    assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, out);
  });
}

test("a goal the operator confirmed at the current version tells the verifier so", async () => {
  const confirmedAt = Date.now() - 600_000;
  const { out, calls } = await runIntentStalePass({
    preview: true, mismatch: "kept", goal: { operatorConfirmedAt: confirmedAt, operatorConfirmedVersion: 1 },
  });
  assert.deepEqual(calls.filter((c) => c.startsWith("verify") || c.startsWith("confirmed")), [
    "verify-asked",
    `confirmed: The operator confirmed version 1 of the intent above at ${new Date(confirmedAt).toISOString()}.`,
  ], out);
});

test("a confirmation of an older version, or with the preview off, is not given to the verifier", async () => {
  const confirmedAt = Date.now() - 600_000;
  const older = await runIntentStalePass({
    preview: true, mismatch: "none", goal: { objectiveVersion: 2, operatorConfirmedAt: confirmedAt, operatorConfirmedVersion: 1 },
  });
  assert.deepEqual(older.calls.filter((c) => c.startsWith("verify") || c.startsWith("confirmed")), ["verify-asked"],
    `version 2 is current, so the version 1 confirmation stays out of the prompt\n${older.out}`);
  const filings = older.stub.to("POST", "/api/sessions/s1/intent/mismatch");
  assert.equal(filings.length, 1, older.out);
  assert.equal((filings[0]!.body as { expectedIntent: { episodeKey: string } }).expectedIntent.episodeKey, "intent:2:1");

  const off = await runIntentStalePass({
    preview: false, mismatch: "none", goal: { operatorConfirmedAt: confirmedAt, operatorConfirmedVersion: 1 },
  });
  assert.deepEqual(off.calls, ["verify-plain"], `with the preview off the prompt is today's\n${off.out}`);
});


test("the unstarted-workflow due-time pass submits exactly once, including on a replay after a lost response", async () => {
  // Phase 3's countdown ends in the worker, not the daemon: each pass reads the fleet view and
  // claims every armed, due record through the daemon's claim route. The daemon wins only an
  // armed record, so a replay after a lost response answers the run it already started. This
  // pins the loop side over wall-clock time: the first claim's response is lost, the next pass
  // replays it once, and once the view stops showing the record armed nothing claims again.
  const repo = tmp("pw-unstarted-due-");
  const fake = mkFakeClaude({ fail: false });
  const dueAt = Date.now() - 1_000;
  const result = {
    cause: "human_ended", mode: "auto", dueAt, heldAt: null, armed: true,
    bindingId: "bind-1", workflowVersionId: "wfv-1", episodeKey: "intent:1:1", generation: 1,
    workflowName: "Ship", workflowVersion: 3,
  };
  const state = { started: 0, claims: 0, submitted: false };
  const stub = await startStub((_req, url) => {
    const p = url.pathname;
    if (p === "/api/foreman/config") return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo] }) };
    if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
    if (p === "/api/feature-flags") {
      return { status: 200, json: { config: { enableAll: false, overrides: { "foreman-workflow-auto-submit": true } } } };
    }
    if (p === "/api/sessions" || p === "/api/reviews" || p === "/api/queues") return { status: 200, json: [] };
    if (p === "/api/workflow-unstarted") {
      // The daemon's view after its submit: the record left `armed`, so the view stops offering it.
      const view = { sessionId: "s1", autoBound: false, result: state.submitted ? { ...result, armed: false, dueAt: null } : result };
      return { status: 200, json: { items: [view] } };
    }
    if (p === "/api/sessions/s1/workflow-unstarted/claim") {
      state.claims += 1;
      if (state.claims === 1) {
        // The daemon starts the run, and the response never reaches the worker. The view is read
        // again before the record's move is visible, so the next pass replays the claim.
        state.started += 1;
        return (_r: IncomingMessage, res: ServerResponse) => { res.destroy(); };
      }
      state.submitted = true;
      return { status: 200, json: { runId: "run-1", idempotent: true } };
    }
    return { status: 200, json: null };
  });
  const out = await runWorker({
    port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 20_000 + IDLE_SETTLE_MS,
    until: andThenObserve((o) => o.includes("auto-submitted Ship v3"), IDLE_SETTLE_MS),
  });
  await stub.close();

  const claims = stub.to("POST", "/api/sessions/s1/workflow-unstarted/claim");
  assert.equal(claims.length, 2, `one claim, then one replay after the lost response, then none\n${out}`);
  for (const claim of claims) {
    assert.deepEqual(claim.body, {
      expected: { bindingId: "bind-1", workflowVersionId: "wfv-1", episodeKey: "intent:1:1", generation: 1 },
    });
  }
  assert.equal(state.started, 1, "the daemon started one run");
  assert.match(out, /s1: auto-submitted Ship v3 \(human_ended\), run run-1 \(already started\)/);
  assert.equal(stub.to("POST", "/api/sessions/s1/inject").length, 0, `the due-time pass never types into a pane\n${out}`);
  assert.equal(claudeCalls(fake.log).length, 0, "no model call");
});

test("the unstarted-workflow due-time pass claims nothing before the due time, or with the preview off", async () => {
  for (const variant of ["not-due", "preview-off"] as const) {
    const repo = tmp("pw-unstarted-wait-");
    const fake = mkFakeClaude({ fail: false });
    const result = {
      cause: "human_ended", mode: "auto", dueAt: variant === "not-due" ? Date.now() + 600_000 : Date.now() - 1_000,
      heldAt: null, armed: true, bindingId: "bind-1", workflowVersionId: "wfv-1", episodeKey: "intent:1:1",
      generation: 1, workflowName: "Ship", workflowVersion: 3,
    };
    const stub = await startStub((_req, url) => {
      const p = url.pathname;
      if (p === "/api/foreman/config") return { status: 200, json: cfg({ mode: "live", repoAllowlist: [repo] }) };
      if (p === "/api/foreman/heartbeat") return { status: 200, json: { leader: true } };
      if (p === "/api/feature-flags") {
        return { status: 200, json: { config: { enableAll: false, overrides: { "foreman-workflow-auto-submit": variant !== "preview-off" } } } };
      }
      if (p === "/api/sessions" || p === "/api/reviews" || p === "/api/queues") return { status: 200, json: [] };
      if (p === "/api/workflow-unstarted") return { status: 200, json: { items: [{ sessionId: "s1", autoBound: false, result }] } };
      if (p === "/api/sessions/s1/workflow-unstarted/claim") return { status: 202, json: { runId: "run-1", idempotent: false } };
      return { status: 200, json: null };
    });
    const out = await runWorker({
      port: stub.port, claudeBin: fake.bin, claudeLog: fake.log, ms: 20_000 + IDLE_SETTLE_MS,
      until: andThenObserve(() => stub.to("GET", "/api/feature-flags").length >= 2, IDLE_SETTLE_MS),
    });
    await stub.close();
    // The worker reached the gate under test: two flag reads, and with the preview on, the view.
    assert.ok(stub.to("GET", "/api/feature-flags").length >= 2, `${variant}: the worker never reached the flag gate\n${out}`);
    if (variant === "not-due") {
      assert.ok(stub.to("GET", "/api/workflow-unstarted").length >= 1, `the view was never read, so the due gate was not reached\n${out}`);
    }
    assert.equal(stub.to("POST", "/api/sessions/s1/workflow-unstarted/claim").length, 0, `${variant}: nothing claimed\n${out}`);
    if (variant === "preview-off") {
      assert.equal(stub.to("GET", "/api/workflow-unstarted").length, 0, `with the preview off the view is never read\n${out}`);
    }
  }
});

});
