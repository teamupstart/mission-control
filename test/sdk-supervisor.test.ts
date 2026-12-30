import { writeMcpFixture } from "./helpers/mcp-fixture.ts";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { deferred } from "./helpers/deferred.ts";
import { reserveWorktreeCleanup } from "../src/server/worktrees/use-reservation.ts";
import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// What is at stake: the supervisor is the only thing that knows an embedded session's
// harness-native id, its checkout and its task belong together. Terminal discovery
// deliberately excludes the daemon-owned subprocess, so every question this file asks is
// about a card or a task that would otherwise be stranded:
//
//  - a launch that starts a driver and then cannot take ownership must not leak it;
//  - a restart must RESUME rather than restart the conversation, or the agent redoes work;
//  - a resume nothing can honour must still produce a card that goes away, because the
//    task it was running is settled by `session_remove` and by nothing else;
//  - a session WE stopped on the way down is `suspended`, not `exited`, or every clean
//    restart reclaims the worktree of work that was merely interrupted.

ensureNativeStateLockAddon();

const home = tempDir("mission-sdk-sup-");
// Set before importing anything that resolves the state dir (see db-isolation.test.ts).
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb, workCycleFor, openTaskSessionClosure, getTaskSessionClosure, clearTaskSessionClosure, getTask } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const {
  MAX_RESUME_DEFERRALS,
  RESTART_CONTINUATION_PROMPT,
  SDK_LOOPBACK_TOKEN_CHECK_INTERVAL_MS,
  SdkSupervisor,
  startSdkLoopbackTokenMaintenance,
} = await import("../src/server/sdk/supervisor.ts");
const { CAPACITY_CONTINUATION_PROMPT, CAPACITY_RETRY_MAX_ATTEMPTS, capacityRetryPlan } = await import(
  "../src/server/sdk/capacity-retry.ts"
);
const { getSdkSession, listSdkSessions, upsertSdkSession, getSdkSessionProcess, recordSdkSessionContextFixed, setSdkSessionTurnInProgress } = await import(
  "../src/server/sdk/store.ts"
);
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { capabilitiesFor } = await import("../src/shared/harness-capabilities.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { claimHumanEcho, claimInjectionEcho, originOf, reserveInjection } = await import("../src/server/injections.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { PIPELINE_CALLER_CREDENTIAL_FILE_ENV } = await import("../src/shared/pipeline.ts");
const { pipelineCredentialFromDescriptor } = await import("./helpers/pipeline-credential.ts");
const { reportBucket } = await import("../src/shared/session.ts");
const { stateDisplay } = await import("../src/web/lib/format.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { TOUR_DEMO_LABEL } = await import("../src/shared/protocol.ts");
const { VOICE_PRACTICE_LABEL, VOICE_PRACTICE_TITLES, voicePracticeIntent } = await import("../src/shared/voice-practice.ts");

type Handle = import("../src/server/harness/types.ts").LaunchedSdkSession;
type SdkEvent = import("../src/server/harness/types.ts").SdkEvent;
type SdkTurn = import("../src/server/harness/types.ts").SdkTurn;
type LaunchOptions = import("../src/server/harness/types.ts").SdkLaunchOptions;
type MissionMcpDescriptor = NonNullable<LaunchOptions["mcp"]>;
type ServerEvent = import("../src/shared/types.ts").ServerEvent;

test("a retired mission's failed SDK stop stays owed and rejects follow-up until the driver leaves", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const handle = fakeHandle();
  const normalStop = handle.stop;
  handle.stop = async () => { throw new Error("driver refused stop"); };
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const tasks = new TaskManager(registry, undefined, supervisor);
  t.after(() => tasks.stopMissionSessionClosures());
  const session = await supervisor.start(START);
  const taskId = "retired-sdk-mission";
  t.after(() => clearTaskSessionClosure(taskId));
  registry.upsertTask(mkTask({
    id: taskId, sessionId: session.id, status: "done", completedAt: Date.now() - 180_000,
  }));
  openTaskSessionClosure(taskId, session.id, Date.now() - 180_000, Date.now() + 60_000);
  registry.applyDiscovery([]);
  const removed: number[] = [];
  registry.subscribe((event) => {
    if (event.type === "session_remove" && event.id === session.id) removed.push(Date.now());
  });
  await tasks.sweepMissionSessionClosures();
  handle.push({ kind: "state", state: "working", activity: "late driver event" });
  await drain();
  assert.equal(registry.getSession(session.id)?.state, "exited", "driver events cannot undo retirement");
  t.mock.timers.tick(9_000);
  await drain();
  await tasks.sweepMissionSessionClosures();
  assert.equal(removed.length, 1);
  assert.ok(removed[0]! - registry.getTask(taskId)!.completedAt! <= 240_000);
  assert.equal(registry.getSession(session.id), undefined);
  assert.equal(supervisor.handleFor(session.id), handle, "a rejected stop still has a real runtime");
  assert.ok(getTaskSessionClosure(taskId), "card removal cannot discard an unconfirmed SDK cleanup");
  assert.match(registry.getTask(taskId)?.automaticCleanup?.detail ?? "", /cleanup is still unconfirmed/);
  await assert.rejects(supervisor.send(session.id, { text: "late follow-up" }), /no live driver/);
  assert.equal(handle.sent.length, 0);

  handle.stop = normalStop;
  await tasks.sweepMissionSessionClosures();
  await drain();
  await tasks.sweepMissionSessionClosures();
  assert.equal(handle.stopped, true, "cleanup retries the driver after its card was removed");
  assert.equal(supervisor.handleFor(session.id), null);
  assert.equal(getTaskSessionClosure(taskId), null);
  assert.equal(registry.getTask(taskId)?.status, "done");
});

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  openDb().exec("DELETE FROM sdk_sessions; DELETE FROM tasks;");
});

type FakeHandle = Handle & {
  push: (e: SdkEvent) => void;
  end: () => void;
  stopped: boolean;
  sent: SdkTurn[];
};

/** A driver whose events the test pushes by hand. */
function fakeHandle(): FakeHandle {
  const queued: SdkEvent[] = [];
  const sent: SdkTurn[] = [];
  let waiting: ((r: IteratorResult<SdkEvent>) => void) | null = null;
  let ended = false;
  const push = (e: SdkEvent): void => {
    const w = waiting;
    if (w) {
      waiting = null;
      w({ value: e, done: false });
      return;
    }
    queued.push(e);
  };
  const end = (): void => {
    ended = true;
    const w = waiting;
    if (w) {
      waiting = null;
      w({ value: undefined as never, done: true });
    }
  };
  const handle = {
    acceptedPromptFingerprint: null,
    push,
    end,
    sent,
    stopped: false,
    events: {
      async *[Symbol.asyncIterator](): AsyncGenerator<SdkEvent> {
        for (;;) {
          const next = queued.shift();
          if (next) {
            yield next;
            continue;
          }
          if (ended) return;
          const m = await new Promise<IteratorResult<SdkEvent>>((r) => (waiting = r));
          if (m.done) return;
          yield m.value;
        }
      },
    },
    async send(turn: SdkTurn) {
      sent.push(turn);
      return "started" as const;
    },
    async sendIfIdle(turn: SdkTurn) {
      sent.push(turn);
      return "started" as const;
    },
    async interrupt() {},
    async answer() {},
    setPermissionMode: null,
    setEffort: null,
    setModel: null,
    clearContext: null,
    async stop() {
      handle.stopped = true;
      push({ kind: "exited", reason: "stopped", resumable: true });
    },
  };
  return handle;
}

/** Point Claude's harness slot at a scripted driver for the duration of one test. */
function withFakeDriver(
  launch: (opts: LaunchOptions) => Promise<Handle>,
): { restore: () => void; calls: LaunchOptions[] } {
  const calls: LaunchOptions[] = [];
  const real = HARNESSES.claude.sdk;
  HARNESSES.claude.sdk = {
    answersRequests: true,
    launch: (opts) => {
      calls.push(opts);
      return launch(opts);
    },
  };
  return { restore: () => (HARNESSES.claude.sdk = real), calls };
}

function withFakeCodexDriver(
  launch: (opts: LaunchOptions) => Promise<Handle>,
): { restore: () => void; calls: LaunchOptions[] } {
  const calls: LaunchOptions[] = [];
  const real = HARNESSES.codex.sdk;
  HARNESSES.codex.sdk = {
    answersRequests: true,
    launch: (opts) => {
      calls.push(opts);
      return launch(opts);
    },
  };
  return { restore: () => (HARNESSES.codex.sdk = real), calls };
}

const START = {
  agent: "claude" as const,
  name: "Add a toggle",
  cwd: "/wt/one",
  prompt: "add a toggle",
  model: null,
  effort: null,
  permissionMode: null,
  mcp: null,
  taskId: null,
};

test("SDK start refuses an attached checkout reserved by cleanup before launching", async (t) => {
  const fake = withFakeDriver(async () => fakeHandle());
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  using cleanup = reserveWorktreeCleanup(["/wt/held-by-cleanup"]);
  assert.ok(cleanup);
  await assert.rejects(supervisor.start({ ...START, extraDirs: ["/wt/held-by-cleanup/subdir"] }),
    /automatic cleanup currently owns this checkout/);
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(listSdkSessions(), []);
});

test("SDK restore defers while cleanup owns a saved additional checkout", async (t) => {
  const id = "sdk:cleanup-reserved-restore";
  const extraDirs = ["/wt/held-by-cleanup/subdir"];
  upsertSdkSession({
    ...START, id, extraDirs, agentSessionId: "saved-thread", status: "suspended", turnInProgress: false,
  });
  const fake = withFakeDriver(async () => fakeHandle());
  t.after(fake.restore);
  const warn = t.mock.method(console, "warn", () => {});
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  using cleanup = reserveWorktreeCleanup(["/wt/held-by-cleanup"]);
  assert.ok(cleanup);
  await supervisor.restore();
  assert.equal(fake.calls.length, 0);
  assert.equal(registry.getSession(id), undefined);
  assert.equal(getSdkSession(id)?.status, "suspended");
  assert.deepEqual(getSdkSession(id)?.extraDirs, extraDirs);
  assert.ok(warn.mock.calls.some(({ arguments: [message] }) =>
    typeof message === "string" && /automatic cleanup currently owns this checkout/.test(message)));
});

test("a taskless SDK session persists and replays additional checkout grants", async (t) => {
  const first = fakeHandle();
  const second = fakeHandle();
  const handles = [first, second];
  const fake = withFakeDriver(async () => handles.shift()!);
  t.after(fake.restore);
  const original = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => original.stopAll());
  const extraDirs = ["/fixture/additional-checkout"];
  const session = await original.start({ ...START, taskId: null, extraDirs });
  first.push({ kind: "bound", agentSessionId: "additional-checkout-thread", transcriptPath: null, modelId: null, pid: null });
  await drain();
  assert.deepEqual(getSdkSession(session.id)?.extraDirs, extraDirs);
  assert.deepEqual(fake.calls[0]?.extraDirs, extraDirs);
  await original.stopAll();

  const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => restored.stopAll());
  await restored.restore();
  assert.equal(fake.calls[1]?.resume, "additional-checkout-thread");
  assert.deepEqual(fake.calls[1]?.extraDirs, extraDirs);
});

test("shutdown sweeps what the sessions' agents left running, once, in every checkout a session ran in", async (t) => {
  const handles = [fakeHandle(), fakeHandle()];
  const fake = withFakeDriver(async () => handles.shift()!);
  t.after(fake.restore);
  const sweeps: string[][] = [];
  const supervisor = new SdkSupervisor(new Registry(), {
    ...MISSION_TEST_MCP_DEPS,
    reapLeftovers: async (roots) => { sweeps.push([...roots].sort()); return { skipped: null, signalled: 0, remaining: 0 }; },
  });
  const ended = await supervisor.start({ ...START, cwd: "/wt/sweep-ended" });
  await supervisor.start({ ...START, cwd: "/wt/sweep-live" });
  // Closing one session is not the daemon going down: what its agent started is left as it was.
  await supervisor.stop(ended.id);
  assert.deepEqual(sweeps, [], "ending one session swept the machine");
  await supervisor.stopAll();
  await supervisor.leftoversStopped;
  // The ended session's checkout still counts: what its agent started can outlive its handle.
  assert.deepEqual(sweeps, [["/wt/sweep-ended", "/wt/sweep-live"]]);
});

test("shutdown stops what an agent left running, and what runs beneath an agent that missed the drain; only macOS is faked", { timeout: 90_000 }, async (t) => {
  const { spawn } = await import("node:child_process");
  const { reapSessionLeftovers } = await import("../src/server/sdk/session-leftovers.ts");
  const root = tempDir("mission-sdk-sweep-");
  const checkout = join(root, "checkout");
  mkdirSync(checkout, { recursive: true });
  const pids: number[] = [];
  t.after(() => {
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ } }
    rmSync(root, { recursive: true, force: true });
  });
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const until = async (condition: () => boolean) => {
    for (let waited = 0; !condition() && waited < 20_000; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
    return condition();
  };
  const read = (name: string) => Number(fs.readFileSync(join(root, name), "utf8").trim());
  // What a finished agent left: a dev server in an orphaned tool shell, reparented to launchd.
  spawn("/bin/sh", ["-c", `( sleep 620 & echo $! > '${join(root, "orphan.pid")}' )`], { cwd: checkout, detached: true, stdio: "ignore" }).unref();
  // A second agent that never answers the stop: our child, with its tool shell beneath it.
  const wedged = spawn("/bin/sh", ["-c", `sleep 621 & echo $! > '${join(root, "under.pid")}'; wait`], { cwd: checkout, stdio: "ignore" });
  pids.push(wedged.pid!);
  assert.ok(await until(() => existsSync(join(root, "orphan.pid")) && existsSync(join(root, "under.pid"))
    && fs.readFileSync(join(root, "orphan.pid"), "utf8").trim() !== "" && fs.readFileSync(join(root, "under.pid"), "utf8").trim() !== ""));
  const orphan = read("orphan.pid");
  const under = read("under.pid");
  pids.push(orphan, under);
  const members = new Set([orphan, under, wedged.pid!]);

  const handles = [fakeHandle(), fakeHandle()];
  const stuck = handles[1]!;
  let release: () => void = () => {};
  stuck.stop = () => new Promise<void>((resolve) => { release = resolve; });
  Object.assign(stuck, { recoveryProcessId: wedged.pid! });
  const fake = withFakeDriver(async () => handles.shift()!);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), {
    ...MISSION_TEST_MCP_DEPS,
    // The real sweep over the real processes; only what macOS says about coalitions is supplied.
    reapLeftovers: (roots, options) => reapSessionLeftovers(roots, options, {
      platform: "darwin", appOwned: () => true, pid: process.pid, parentPid: process.ppid, home: join(root, "home"), log: () => {},
      readCoalition: async () => ({ kind: "app", coalition: 1, bundlePath: "/Applications/Fixture.app" }),
      coalitionOf: (pid) => (members.has(pid) ? 1 : null), deadlineMs: 60_000,
    }),
  });
  await supervisor.start({ ...START, cwd: checkout });
  await supervisor.start({ ...START, cwd: checkout, name: "wedged" });
  await supervisor.stopAll(300);
  await supervisor.leftoversStopped;
  release();
  assert.ok(await until(() => !alive(orphan) && !alive(under) && !alive(wedged.pid!)), "what the agents left running outlived the shutdown");
});

test("an SDK session's skill folder is keyed by its id at start and rebuilt under the same id on restore", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { readFileSync, realpathSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const setFlag = (enabled: boolean) =>
    assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled }).ok, true);
  const savedSkills = process.env.CLAUDE_SKILLS_DIR;
  process.env.CLAUDE_SKILLS_DIR = tempDir("sdk-sup-claude-skills-");
  t.after(() => {
    setFlag(false);
    if (savedSkills === undefined) delete process.env.CLAUDE_SKILLS_DIR; else process.env.CLAUDE_SKILLS_DIR = savedSkills;
  });

  // Flag off: the driver is handed no folder.
  setFlag(false);
  const offHandle = fakeHandle();
  const offFake = withFakeDriver(async () => offHandle);
  const off = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  try {
    await off.start({ ...START, taskId: null });
    assert.equal(offFake.calls[0]?.sessionSkillsDir ?? null, null);
  } finally { await off.stopAll(); offFake.restore(); }

  setFlag(true);
  const handles = [fakeHandle(), fakeHandle()];
  const first = handles[0]!;
  const fake = withFakeDriver(async () => handles.shift()!);
  t.after(fake.restore);
  const original = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => original.stopAll());
  const session = await original.start({ ...START, taskId: null });
  first.push({ kind: "bound", agentSessionId: "skills-thread", transcriptPath: null, modelId: null, pid: null });
  await drain();
  const started = fake.calls[0]?.sessionSkillsDir;
  assert.ok(started, "the started driver gets a skill folder");
  assert.equal(started, realpathSync(started));
  const owner = (dir: string) => JSON.parse(readFileSync(join(dirname(dir), "manifest.json"), "utf8")).owner;
  assert.deepEqual(owner(started), { kind: "session", sessionId: session.id });
  await original.stopAll();

  const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => restored.stopAll());
  await restored.restore();
  assert.equal(fake.calls[1]?.resume, "skills-thread");
  assert.equal(fake.calls[1]?.sessionSkillsDir, started, "restore rebuilds the same session's folder");
  assert.deepEqual(owner(started), { kind: "session", sessionId: session.id });
});

test("an SDK start that requires a skill its folder could not deliver is refused before the driver starts", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { sessionSkillsRoot } = await import("../src/server/skills/session-bundle.ts");
  const { mkdirSync: mkdir } = await import("node:fs");
  const setFlag = (enabled: boolean) =>
    assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled }).ok, true);
  const savedSkills = process.env.CLAUDE_SKILLS_DIR;
  // No global links at all, so nothing but the session folder could deliver a skill.
  process.env.CLAUDE_SKILLS_DIR = tempDir("sdk-sup-no-links-");
  // A file where the folder root belongs: every session folder fails to materialize.
  const root = sessionSkillsRoot();
  rmSync(root, { recursive: true, force: true });
  mkdir(join(root, ".."), { recursive: true });
  writeFileSync(root, "not a folder");
  t.after(() => {
    rmSync(root, { force: true });
    setFlag(false);
    if (savedSkills === undefined) delete process.env.CLAUDE_SKILLS_DIR; else process.env.CLAUDE_SKILLS_DIR = savedSkills;
  });
  t.mock.method(console, "error", () => {});
  setFlag(true);
  const fake = withFakeDriver(async () => fakeHandle());
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());

  await assert.rejects(supervisor.start({ ...START, taskId: null, requiredSkills: ["pull-request"] }),
    /requires the pull-request skill, but its session skill folder could not be delivered .* and no global link provides it/);
  assert.equal(fake.calls.length, 0, "no driver starts for turn one that names a skill it cannot load");

  // A launch that requires nothing still fails open and starts without a folder.
  await supervisor.start({ ...START, taskId: null });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.sessionSkillsDir ?? null, null);
});

test("restore defers an unreadable persisted SDK checkout grant", async (t) => {
  const id = "sdk:unreadable-restore-grant";
  upsertSdkSession({
    id, agent: "claude", cwd: START.cwd, taskId: null, agentSessionId: "saved-thread",
    model: null, effort: null, permissionMode: null, status: "suspended", turnInProgress: false,
  });
  openDb().prepare("UPDATE sdk_sessions SET extra_dirs_json = ? WHERE id = ?").run("{", id);
  const fake = withFakeDriver(async () => assert.fail("an unreadable grant must prevent launch"));
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  await supervisor.restore();
  assert.equal(fake.calls.length, 0);
  assert.equal(registry.getSession(id), undefined);
  assert.equal(getSdkSession(id)?.status, "suspended");
  assert.equal(getSdkSession(id)?.extraDirs, null);
  assert.deepEqual({ ...openDb().prepare("SELECT resume_deferrals, extra_dirs_json FROM sdk_sessions WHERE id = ?").get(id) },
    { resume_deferrals: 1, extra_dirs_json: "{" });
});

test("a system resident launches and resumes with only tool search among its built-ins; other tasks keep the default set", async t => {
  const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
  // With Workflows V2 on, other sessions get `submit_work` approved. A system resident never does.
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { WORKFLOWS_V2_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: false }); });
  seedResidentRun("copilot-builtins-task");
  const first = fakeHandle();
  const handles = [first, fakeHandle(), fakeHandle()];
  const fake = withFakeDriver(async () => handles.shift()!);
  t.after(fake.restore);
  const registry = new Registry();
  registry.upsertTask(mkTask({ id: "copilot-builtins-task", kind: "resident", status: "running", agent: "claude" }));
  const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const { MISSION_MCP_ALLOWED_CALLS_ENV } = await import("../src/shared/mission-mcp-calls.ts");
  const { COPILOT_MISSION_MCP_TOOLS, copilotRequirementTools } = await import("../src/server/mission-mcp.ts");
  const descriptor = { serverName: "mission-control", command: "node", args: [], env: {} };
  const session = await original.start({ ...START, mcp: descriptor, taskId: "copilot-builtins-task" });
  first.push({ kind: "bound", agentSessionId: "copilot-thread", transcriptPath: null, modelId: null, pid: null });
  await drain();
  // Tool search is its only built-in, so its connectors' definitions load on demand.
  assert.deepEqual(fake.calls[0]?.builtinTools, ["ToolSearch"]);
  // Its Mission MCP server is held to Copilot's calls, so it fails closed without its credential.
  assert.equal(fake.calls[0]?.mcp?.env[MISSION_MCP_ALLOWED_CALLS_ENV], COPILOT_MISSION_MCP_TOOLS.join(","));
  // Its own Mission tools are pre-approved, so none waits on a permission answer when automatic
  // dispatch permissions are off (START carries no permission mode).
  assert.deepEqual(fake.calls[0]?.preapprovedMissionTools, copilotRequirementTools());
  // No connector is pre-approved, so one that tool search loads still takes the normal permission
  // path. The first-use grant asks and records through its own always-loaded Mission tools.
  const preapproved: readonly string[] = copilotRequirementTools();
  assert.ok(preapproved.every((tool) => !tool.startsWith("mcp__") && tool !== "ToolSearch"), preapproved.join(","));
  for (const tool of ["request_input", "copilot_record_learning", "copilot_get_learner"]) {
    assert.ok(preapproved.includes(tool), tool);
  }
  assert.ok(!preapproved.includes("submit_work"));
  // Its connectors are refused on a wake turn, read at call time; Mission Control's own tools are the gate's.
  const refuse = fake.calls[0]?.refuseToolCall;
  assert.ok(refuse);
  const { claimResidentWake, humanResidentTurn } = await import("../src/server/residents/loop-store.ts");
  const runId = (openDb().prepare("SELECT id FROM resident_runs WHERE task_id = ?").get("copilot-builtins-task") as { id: string }).id;
  assert.ok(claimResidentWake(runId, "loop", null, Date.now()));
  assert.match(refuse("mcp__github__create_issue") ?? "", /may not call mcp__github__create_issue on a wake turn/);
  assert.equal(refuse("mcp__mission-control__list_tasks"), null);
  assert.match(refuse("mcp__mission-control__external__write") ?? "", /wake turn/);
  // Tool search is refused on a wake too: a wake reaches only its own, always-loaded Mission tools.
  assert.match(refuse("ToolSearch") ?? "", /may not call ToolSearch on a wake turn/);
  humanResidentTurn(runId);
  assert.equal(refuse("mcp__github__create_issue"), null);
  assert.equal(refuse("ToolSearch"), null);
  await original.stopAll();
  // A restore re-derives the list from the run, so a resumed Copilot is no less limited.
  const verified: string[][] = [];
  const restored = new SdkSupervisor(new Registry(), {
    ...MISSION_TEST_MCP_DEPS,
    verifyMissionMcpTools: async (tools: readonly string[]) => { verified.push([...tools]); return { ok: true as const }; },
  });
  t.after(() => restored.stopAll());
  await restored.restore();
  const resumed = fake.calls.find((call) => call.resume === "copilot-thread");
  assert.ok(resumed, `expected ${session.id} to resume`);
  assert.deepEqual(resumed.builtinTools, ["ToolSearch"]);
  assert.equal(resumed.mcp?.env[MISSION_MCP_ALLOWED_CALLS_ENV], COPILOT_MISSION_MCP_TOOLS.join(","));
  assert.deepEqual(resumed.preapprovedMissionTools, copilotRequirementTools());
  assert.equal(typeof resumed.refuseToolCall, "function");
  // Its resume checks the bundle publishes Copilot's own tools too, not only the input tools.
  assert.ok(verified.some((tools) => copilotRequirementTools().every((tool) => tools.includes(tool))), JSON.stringify(verified));
  await restored.stopAll();

  const before = fake.calls.length;
  const plain = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => plain.stopAll());
  await plain.start({ ...START, mcp: descriptor, taskId: null });
  assert.equal("builtinTools" in fake.calls[before]!, false);
  assert.equal(MISSION_MCP_ALLOWED_CALLS_ENV in (fake.calls[before]!.mcp?.env ?? {}), false);
  assert.equal("preapprovedMissionTools" in fake.calls[before]!, false);
  assert.equal("refuseToolCall" in fake.calls[before]!, false);
});

test("a resident's start preflight is re-derived on every restore: Copilot falls back to Mission Control only, another resident is refused, other tasks have none", async t => {
  const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
  const { builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
  const { endResidentRun, liveSystemResidentRunId } = await import("../src/server/residents/store.ts");
  // One live Copilot run at a time: end the one an earlier test in this file left live.
  const { COPILOT_PROFILE_ID } = await import("../src/server/copilot/supervisor.ts");
  const earlier = liveSystemResidentRunId(COPILOT_PROFILE_ID);
  if (earlier) endResidentRun(earlier, Date.now());
  seedResidentRun("copilot-preflight-task");
  seedResidentRun("sidekick-preflight-task", builtinResidentProfileId("sidekick"));
  // The Sidekick restore is refused the way the Claude driver refuses an overflowing start.
  const refusal = "Sidekick did not start: its first request would not fit in the context window (about 1,357,000 tokens against Sonnet 5.5's limit of 1,000,000). Then launch it again.";
  const fake = withFakeDriver(async (opts) => {
    if (opts.resume === "sidekick-thread") throw new Error(refusal);
    return fakeHandle();
  });
  t.after(fake.restore);
  const warn = t.mock.method(console, "error", () => {});
  const registry = new Registry();
  for (const id of ["copilot-preflight-task", "sidekick-preflight-task"]) {
    registry.upsertTask(mkTask({ id, kind: "resident", status: "running", agent: "claude" }));
  }
  const descriptor = { serverName: "mission-control", command: "node", args: [], env: {} };
  const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const copilot = await original.start({ ...START, mcp: descriptor, taskId: "copilot-preflight-task" });
  const sidekick = await original.start({ ...START, mcp: descriptor, taskId: "sidekick-preflight-task" });
  await original.start({ ...START, mcp: descriptor, taskId: null });
  assert.equal(fake.calls[0]?.contextPreflight?.onOverflow, "mission-only");
  assert.equal(fake.calls[0]?.contextPreflight?.place.mcpCard, "Residents → Copilot → MCP servers");
  assert.equal(fake.calls[1]?.contextPreflight?.onOverflow, "refuse");
  assert.equal(fake.calls[1]?.contextPreflight?.place.relaunch, "launch it again");
  assert.equal("contextPreflight" in fake.calls[2]!, false, "only a resident's start is measured");
  upsertSdkSession({ ...START, id: copilot.id, taskId: "copilot-preflight-task", agentSessionId: "copilot-thread", status: "suspended", turnInProgress: false });
  upsertSdkSession({ ...START, id: sidekick.id, taskId: "sidekick-preflight-task", agentSessionId: "sidekick-thread", status: "suspended", turnInProgress: false });
  await original.stopAll();

  const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => restored.stopAll());
  await restored.restore();
  const resumedCopilot = fake.calls.find((call) => call.resume === "copilot-thread");
  const resumedSidekick = fake.calls.find((call) => call.resume === "sidekick-thread");
  assert.equal(resumedCopilot?.contextPreflight?.onOverflow, "mission-only", "a resumed Copilot is measured again");
  assert.equal(resumedSidekick?.contextPreflight?.onOverflow, "refuse", "a resumed resident is measured again");
  // The refused resident is not resumed into the loop, and its reason is what was reported.
  assert.notEqual(getSdkSession(sidekick.id)?.status, "running");
  assert.ok(warn.mock.calls.some((call) => call.arguments.some((arg) => String(arg instanceof Error ? arg.message : arg).includes("Sidekick did not start"))),
    "the refusal names the same facts");
});

test("on Codex the supervisor applies the estimate: Copilot starts with an empty pinned MCP set and its notice, another resident is refused before its driver starts", async t => {
  const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
  const { builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
  const { endResidentRun, liveSystemResidentRunId } = await import("../src/server/residents/store.ts");
  const { COPILOT_PROFILE_ID } = await import("../src/server/copilot/supervisor.ts");
  const { defaultWindowForModel } = await import("../src/shared/model.ts");
  const earlier = liveSystemResidentRunId(COPILOT_PROFILE_ID);
  if (earlier) endResidentRun(earlier, Date.now());
  // Copilot on its Codex fallback, the one Codex slot a system resident may run in.
  seedResidentRun("copilot-codex-estimate");
  openDb().prepare("UPDATE resident_runs SET execution_slot = 'fallback' WHERE task_id = ?").run("copilot-codex-estimate");
  seedResidentRun("sidekick-codex-estimate", builtinResidentProfileId("sidekick"));
  const fake = withFakeCodexDriver(async () => fakeHandle());
  t.after(fake.restore);
  const registry = new Registry();
  for (const id of ["copilot-codex-estimate", "sidekick-codex-estimate"]) {
    registry.upsertTask(mkTask({ id, kind: "resident", status: "running", agent: "codex" }));
  }
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  // Codex's base, these instructions and Mission Control's entry fit; ten more servers do not.
  const model = "gpt-6.1-terra";
  const text = "x".repeat((defaultWindowForModel(model) - 8_000 - 500) * 3);
  const servers = Array.from({ length: 10 }, (_, index) => "server-" + index);
  const residentMcp = {
    nativeSources: "all" as const, names: servers, privateDir: "/runs/codex/mcp",
    forStart: () => assert.fail("the run's own servers never start"),
    prepareStart: () => assert.fail("the run's own servers never start"),
    preview: () => [],
  };
  const launch = (taskId: string) => supervisor.start({
    ...START, agent: "codex", model, taskId, residentMcp,
    mcp: { serverName: "mission-control", command: "node", args: [], env: {} },
    standingInstructions: { delivery: { text, mechanism: "codex-developer-instructions", sources: [] }, fallbackPrompt: "" },
  });

  const copilot = await launch("copilot-codex-estimate");
  assert.equal(fake.calls.length, 1);
  const passed = fake.calls[0]!.residentMcp;
  assert.equal(passed?.nativeSources, "pinned", "Codex reads none of its own configuration");
  assert.deepEqual(passed?.names, []);
  assert.deepEqual(passed?.forStart(), []);
  assert.equal(passed?.privateDir, "/runs/codex/mcp");
  const notice = registry.getSession(copilot.id)?.connectorsNotice;
  assert.equal(registry.getSession(copilot.id)?.contextNotice, undefined, "a start notice, not a turn notice");
  assert.equal(notice?.kind, "connectors_dropped");
  assert.match(notice?.message ?? "", /^Copilot started with Mission Control's tools only: its connectors would not fit/);

  await assert.rejects(launch("sidekick-codex-estimate"), /^Error: Sidekick did not start: its first request would not fit/);
  assert.equal(fake.calls.length, 1, "refused before the driver started");
});

/** The usage of a turn the provider answered, which proves its request was recorded. */
const ANSWERED = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, modelId: null, costUsd: null };

/** Point Gemini's harness slot at a scripted driver for the duration of one test. */
function withFakeGeminiDriver(
  launch: (opts: LaunchOptions) => Promise<Handle>,
): { restore: () => void; calls: LaunchOptions[] } {
  const calls: LaunchOptions[] = [];
  const real = HARNESSES.gemini.sdk;
  HARNESSES.gemini.sdk = {
    answersRequests: true,
    launch: (opts) => {
      calls.push(opts);
      return launch(opts);
    },
  };
  return { restore: () => (HARNESSES.gemini.sdk = real), calls };
}

for (const harness of [
  {
    agent: "codex" as const,
    model: "gpt-6.1-terra",
    driver: withFakeCodexDriver,
    /** A Codex rollout recording its last request, under `CODEX_HOME` as Codex writes it. */
    record(home: string, thread: string, tokens: number): void {
      const dir = join(home, "sessions", "2026", "12", "15");
      mkdirSync(dir, { recursive: true });
      const at = "2026-12-15T10:00:00.000Z";
      writeFileSync(join(dir, "rollout-2026-12-15T10-00-00-" + thread + ".jsonl"), [
        JSON.stringify({ timestamp: at, type: "session_meta", payload: { id: thread, timestamp: at, cwd: START.cwd, cli_version: "1", source: "cli", thread_source: "user" } }),
        JSON.stringify({ timestamp: at, type: "turn_context", payload: { model: "gpt-6.1-terra", effort: "medium" } }),
        JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: tokens }, last_token_usage: { total_tokens: tokens }, model_context_window: 1_000_000 } } }),
      ].join("\n") + "\n");
    },
    env: "CODEX_HOME",
  },
  {
    agent: "gemini" as const,
    model: "gemini-3.1-pro",
    driver: withFakeGeminiDriver,
    /** An agy transcript recording its last request, under `HOME/.gemini` as agy writes it. */
    record(home: string, thread: string, tokens: number): void {
      const dir = join(home, ".gemini", "antigravity-cli", "brain", thread, ".system_generated", "logs");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "transcript_full.jsonl"), JSON.stringify({
        type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", created_at: "2026-12-15T10:00:00.000Z",
        model: "gemini-3.1-pro", input_tokens: tokens - 1_000, cache_read_tokens: 1_000,
      }) + "\n");
    },
    env: "HOME",
  },
]) {
  test(`a ${harness.agent} resident's resume is estimated from its own transcript: over the window or answered but unreadable it is refused, inside it or never answered it resumes`, async t => {
    const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
    const { builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
    const { defaultWindowForModel } = await import("../src/shared/model.ts");
    const window = defaultWindowForModel(harness.model);
    const home = tempDir(`${harness.agent}-resume-estimate-`);
    const tasks = {
      over: `${harness.agent}-resume-over`, under: `${harness.agent}-resume-under`, unrecorded: `${harness.agent}-resume-unrecorded`,
      grown: `${harness.agent}-resume-grown`, unanswered: `${harness.agent}-resume-unanswered`,
    };
    for (const task of Object.values(tasks)) seedResidentRun(task, builtinResidentProfileId("sidekick"));
    harness.record(home, `${harness.agent}-thread-over`, window + 200_000);
    harness.record(home, `${harness.agent}-thread-under`, Math.round(window / 3));
    // Just inside the window if today's fixed part is taken off it; past it once the fixed part it
    // was really sent with (recorded below as none) is: the conversation is nearly all of it.
    harness.record(home, `${harness.agent}-thread-grown`, window - 3_000);
    const handles: FakeHandle[] = [];
    const fake = harness.driver(async () => {
      const handle = fakeHandle();
      handles.push(handle);
      return handle;
    });
    t.after(fake.restore);
    const errors = t.mock.method(console, "error", () => {});
    const registry = new Registry();
    for (const task of Object.values(tasks)) registry.upsertTask(mkTask({ id: task, kind: "resident", status: "running", agent: harness.agent }));
    const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const started: Record<string, string> = {};
    for (const [name, task] of Object.entries(tasks)) {
      const session = await original.start({ ...START, agent: harness.agent, model: harness.model, taskId: task });
      started[name] = session.id;
      upsertSdkSession({ ...START, id: session.id, agent: harness.agent, model: harness.model, taskId: task, agentSessionId: `${harness.agent}-thread-${name}`, status: "suspended", turnInProgress: false });
      // A start leaves an unknown figure unknown (a fresh row has none), and sets it exactly once a
      // turn it sent is answered. A turn refused for its size, or one that ended with no usage,
      // proves nothing and changes nothing.
      const base = capabilitiesFor(harness.agent).contextReport?.baseTokens;
      assert.equal(getSdkSession(session.id)?.contextFixedTokens, undefined, name);
      assert.equal(getSdkSession(session.id)?.contextRequestRecorded, undefined, name);
      // Never answered: no request on record anywhere.
      if (name === "unanswered") continue;
      recordSdkSessionContextFixed(session.id, 1);
      handles.at(-1)!.push({ kind: "turn_done", usage: null, failure: { kind: "context_overflow", message: "too long" } });
      handles.at(-1)!.push({ kind: "turn_done", usage: null });
      await drain();
      assert.equal(getSdkSession(session.id)?.contextFixedTokens, 1, name);
      handles.at(-1)!.push({ kind: "turn_done", usage: ANSWERED });
      await drain();
      assert.equal(getSdkSession(session.id)?.contextFixedTokens, base, name);
      assert.equal(getSdkSession(session.id)?.contextRequestRecorded, true, name);
    }
    recordSdkSessionContextFixed(started.grown!, 0);
    await original.stopAll();
    const before = fake.calls.length;

    const previous = process.env[harness.env];
    process.env[harness.env] = home;
    t.after(() => { if (previous === undefined) delete process.env[harness.env]; else process.env[harness.env] = previous; });
    const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    t.after(() => restored.stopAll());
    await restored.restore();
    const resumed = fake.calls.slice(before).map((call) => call.resume);
    // Its recorded request was past the window: refused before its driver started, with the reason.
    assert.ok(!resumed.includes(`${harness.agent}-thread-over`), JSON.stringify(resumed));
    assert.notEqual(getSdkSession(started.over!)?.status, "running");
    assert.ok(errors.mock.calls.some((call) => call.arguments.some((arg) => /Sidekick did not start: .*The conversation itself is the largest part/.test(String(arg instanceof Error ? arg.message : arg)))),
      "the refusal names the conversation as what is large");
    // Inside the window it resumes.
    assert.ok(resumed.includes(`${harness.agent}-thread-under`), JSON.stringify(resumed));
    // Answered, so its transcript must record a request, but none can be read: its size is
    // unknown, not empty. Refused before its driver started, saying so and how to move on.
    assert.ok(!resumed.includes(`${harness.agent}-thread-unrecorded`), JSON.stringify(resumed));
    assert.ok(errors.mock.calls.some((call) => call.arguments.some((arg) => /Sidekick did not start\. It resumes a conversation that has answered turns, but the harness's transcript of it could not be found or read, .* End this run and launch it again to start a new conversation\./.test(String(arg instanceof Error ? arg.message : arg)))),
      "the refusal says the conversation's size is unknown");
    // Never answered and no record: an empty conversation, which resumes.
    assert.ok(resumed.includes(`${harness.agent}-thread-unanswered`), JSON.stringify(resumed));
    // Its fixed part has grown since its last request: refused, though the old reckoning admitted it.
    assert.ok(!resumed.includes(`${harness.agent}-thread-grown`), JSON.stringify(resumed));
  });

  test(`a ${harness.agent} restore that sends no turn keeps the fixed part the transcript's last request was sent with: a later, larger start is still measured against it`, async t => {
    const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
    const { builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
    const { defaultWindowForModel } = await import("../src/shared/model.ts");
    const window = defaultWindowForModel(harness.model);
    const base = capabilitiesFor(harness.agent).contextReport!.baseTokens;
    const perServer = capabilitiesFor(harness.agent).contextReport!.perServerTokens;
    const home = tempDir(`${harness.agent}-idle-restore-`);
    const task = `${harness.agent}-idle-restore`;
    const thread = `${harness.agent}-thread-idle`;
    seedResidentRun(task, builtinResidentProfileId("sidekick"));
    // The last request was sent with the start's own base and no servers. Each restore below
    // names more servers, growing its fixed part by `perServer` a server: 30 at the first, 60 at
    // the second. The first fits; the second does not, once the first's growth is not taken off.
    harness.record(home, thread, window - 30 * perServer - 1_500);
    const handles: FakeHandle[] = [];
    const fake = harness.driver(async () => {
      const handle = fakeHandle();
      handles.push(handle);
      return handle;
    });
    t.after(fake.restore);
    const errors = t.mock.method(console, "error", () => {});
    const servers = (count: number) => ({
      nativeSources: "pinned" as const, names: Array.from({ length: count }, (_, index) => "server-" + index), privateDir: "/runs/idle/mcp",
      forStart: () => [], prepareStart: () => ({ entries: [], issue: () => {}, revoke: () => {} }), preview: () => [],
    });
    const registry = new Registry();
    registry.upsertTask(mkTask({ id: task, kind: "resident", status: "running", agent: harness.agent }));
    const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await original.start({ ...START, agent: harness.agent, model: harness.model, taskId: task });
    handles.at(-1)!.push({ kind: "turn_done", usage: ANSWERED });
    await drain();
    assert.equal(getSdkSession(session.id)?.contextFixedTokens, base);
    await original.stopAll();
    const suspend = () => upsertSdkSession({ ...START, id: session.id, agent: harness.agent, model: harness.model, taskId: task, agentSessionId: thread, status: "suspended", turnInProgress: false });
    suspend();

    const previous = process.env[harness.env];
    process.env[harness.env] = home;
    t.after(() => { if (previous === undefined) delete process.env[harness.env]; else process.env[harness.env] = previous; });
    const restoreWith = async (count: number) => {
      const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
      supervisor.registerResidentMcp(() => servers(count));
      const before = fake.calls.length;
      await supervisor.restore();
      const resumed = fake.calls.slice(before).some((call) => call.resume === thread);
      await supervisor.stopAll();
      return resumed;
    };
    // An idle restore with 30 servers fits and sends no turn: the row keeps the base the last
    // request was sent with, not the larger figure this start counted.
    assert.equal(await restoreWith(30), true, "the first restore fits");
    assert.equal(getSdkSession(session.id)?.contextFixedTokens, base, "an idle restore records nothing");
    suspend();
    // With 60 servers the request is the whole conversation plus today's fixed part: past the
    // window. Taking the idle restore's figure off instead would have admitted it.
    assert.equal(await restoreWith(60), false, "the larger restore is refused");
    assert.ok(errors.mock.calls.some((call) => call.arguments.some((arg) => /Sidekick did not start: its first request would not fit/.test(String(arg instanceof Error ? arg.message : arg)))),
      "the refusal names the same facts");
  });

  test(`a ${harness.agent} restore whose fixed part shrank lowers the row before it sends anything: a request recorded before a crash is never taken off by the larger, earlier figure`, async t => {
    const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
    const { builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
    const { defaultWindowForModel } = await import("../src/shared/model.ts");
    const window = defaultWindowForModel(harness.model);
    const base = capabilitiesFor(harness.agent).contextReport!.baseTokens;
    const perServer = capabilitiesFor(harness.agent).contextReport!.perServerTokens;
    const home = tempDir(`${harness.agent}-crash-restore-`);
    const task = `${harness.agent}-crash-restore`;
    const thread = `${harness.agent}-thread-crash`;
    seedResidentRun(task, builtinResidentProfileId("sidekick"));
    const fake = harness.driver(async () => fakeHandle());
    t.after(fake.restore);
    const errors = t.mock.method(console, "error", () => {});
    const servers = (count: number) => ({
      nativeSources: "pinned" as const, names: Array.from({ length: count }, (_, index) => "server-" + index), privateDir: "/runs/crash/mcp",
      forStart: () => [], prepareStart: () => ({ entries: [], issue: () => {}, revoke: () => {} }), preview: () => [],
    });
    const registry = new Registry();
    registry.upsertTask(mkTask({ id: task, kind: "resident", status: "running", agent: harness.agent }));
    const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await original.start({ ...START, agent: harness.agent, model: harness.model, taskId: task });
    await original.stopAll();
    const suspend = () => upsertSdkSession({ ...START, id: session.id, agent: harness.agent, model: harness.model, taskId: task, agentSessionId: thread, status: "suspended", turnInProgress: false });
    suspend();
    // An earlier start's last answered turn was sent with 60 servers, and its transcript records it.
    recordSdkSessionContextFixed(session.id, base + 60 * perServer);
    harness.record(home, thread, base + 60 * perServer + 1_000);

    const previous = process.env[harness.env];
    process.env[harness.env] = home;
    t.after(() => { if (previous === undefined) delete process.env[harness.env]; else process.env[harness.env] = previous; });
    const restoreWith = async (count: number, whileRunning?: () => void) => {
      const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
      supervisor.registerResidentMcp(() => servers(count));
      const before = fake.calls.length;
      await supervisor.restore();
      const resumed = fake.calls.slice(before).some((call) => call.resume === thread);
      whileRunning?.();
      // The daemon stops with no turn ended: nothing commits.
      await supervisor.stopAll();
      return resumed;
    };
    // Restored with no servers, it fits and lowers the row to its own figure before sending.
    // It then sends a request, which the transcript records, and the daemon dies before the turn
    // ends: the recorded request carries this start's fixed part, not the earlier one.
    assert.equal(await restoreWith(0, () => {
      // Its own figure: the base and Mission Control's entry, well under the earlier one.
      assert.ok((getSdkSession(session.id)?.contextFixedTokens ?? Infinity) <= base + perServer, "lowered before any turn");
      harness.record(home, thread, window - 3_000);
    }), true, "the smaller restore fits");
    suspend();
    // With 60 servers again, the conversation is that request less this start's base: past the
    // window. Taking the earlier 60-server figure off instead would have admitted it.
    assert.equal(await restoreWith(60), false, "the larger restore is refused");
    assert.ok(errors.mock.calls.some((call) => call.arguments.some((arg) => /Sidekick did not start: its first request would not fit/.test(String(arg instanceof Error ? arg.message : arg)))),
      "the refusal names the same facts");
  });

  test(`a ${harness.agent} restore of a session with no recorded fixed part keeps it unknown until a turn is answered, so a crash cannot leave a figure the old request was never sent with`, async t => {
    const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
    const { builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
    const { defaultWindowForModel } = await import("../src/shared/model.ts");
    const window = defaultWindowForModel(harness.model);
    const perServer = capabilitiesFor(harness.agent).contextReport!.perServerTokens;
    const home = tempDir(`${harness.agent}-legacy-restore-`);
    const task = `${harness.agent}-legacy-restore`;
    const thread = `${harness.agent}-thread-legacy`;
    seedResidentRun(task, builtinResidentProfileId("sidekick"));
    const fake = harness.driver(async () => fakeHandle());
    t.after(fake.restore);
    const errors = t.mock.method(console, "error", () => {});
    const servers = (count: number) => ({
      nativeSources: "pinned" as const, names: Array.from({ length: count }, (_, index) => "server-" + index), privateDir: "/runs/legacy/mcp",
      forStart: () => [], prepareStart: () => ({ entries: [], issue: () => {}, revoke: () => {} }), preview: () => [],
    });
    const registry = new Registry();
    registry.upsertTask(mkTask({ id: task, kind: "resident", status: "running", agent: harness.agent }));
    const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await original.start({ ...START, agent: harness.agent, model: harness.model, taskId: task });
    await original.stopAll();
    const suspend = () => upsertSdkSession({ ...START, id: session.id, agent: harness.agent, model: harness.model, taskId: task, agentSessionId: thread, status: "suspended", turnInProgress: false });
    suspend();
    // A session from before the figure was kept: no fixed part on record, and a last request whose
    // own fixed part is unknown and may have been much smaller than today's.
    assert.equal(getSdkSession(session.id)?.contextFixedTokens, undefined);
    const base = capabilitiesFor(harness.agent).contextReport!.baseTokens;
    // Today's fixed part with no servers is the base and Mission Control's entry; 2,000 to spare.
    harness.record(home, thread, window - base - perServer - 2_000);
    const previous = process.env[harness.env];
    process.env[harness.env] = home;
    t.after(() => { if (previous === undefined) delete process.env[harness.env]; else process.env[harness.env] = previous; });
    const restoreWith = async (count: number) => {
      const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
      supervisor.registerResidentMcp(() => servers(count));
      const before = fake.calls.length;
      await supervisor.restore();
      const resumed = fake.calls.slice(before).some((call) => call.resume === thread);
      // The daemon stops with no turn answered.
      await supervisor.stopAll();
      return resumed;
    };
    // The whole old request counts, and today's small fixed part still fits beside it.
    assert.equal(await restoreWith(0), true, "the first restore fits");
    assert.equal(getSdkSession(session.id)?.contextFixedTokens, undefined, "nothing answered: still unknown, not this start's figure");
    suspend();
    // With 60 more servers the whole old request beside today's larger fixed part is past the
    // window. Had the first restore written its figure, it would have been taken off and admitted.
    assert.equal(await restoreWith(60), false, "the larger restore is refused");
    assert.ok(errors.mock.calls.some((call) => call.arguments.some((arg) => /Sidekick did not start: its first request would not fit/.test(String(arg instanceof Error ? arg.message : arg)))),
      "the refusal names the same facts");
  });

  test(`a ${harness.agent} restore of an interrupted turn budgets the continuation it will send; an idle restore budgets none`, async t => {
    const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
    const { builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
    const { RESTART_CONTINUATION_PROMPT } = await import("../src/server/sdk/supervisor.ts");
    const home = tempDir(`${harness.agent}-continuation-`);
    const tasks = { idle: `${harness.agent}-continuation-idle`, interrupted: `${harness.agent}-continuation-interrupted` };
    for (const task of Object.values(tasks)) seedResidentRun(task, builtinResidentProfileId("sidekick"));
    const fake = harness.driver(async () => fakeHandle());
    t.after(fake.restore);
    t.mock.method(console, "error", () => {});
    const registry = new Registry();
    for (const task of Object.values(tasks)) registry.upsertTask(mkTask({ id: task, kind: "resident", status: "running", agent: harness.agent }));
    const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    for (const [name, task] of Object.entries(tasks)) {
      const session = await original.start({ ...START, agent: harness.agent, model: harness.model, taskId: task });
      upsertSdkSession({ ...START, id: session.id, agent: harness.agent, model: harness.model, taskId: task, agentSessionId: `${harness.agent}-thread-cont-${name}`, status: "suspended", turnInProgress: name === "interrupted" });
      harness.record(home, `${harness.agent}-thread-cont-${name}`, 50_000);
    }
    await original.stopAll();
    const previous = process.env[harness.env];
    process.env[harness.env] = home;
    t.after(() => { if (previous === undefined) delete process.env[harness.env]; else process.env[harness.env] = previous; });
    const before = fake.calls.length;
    const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    t.after(() => restored.stopAll());
    await restored.restore();
    const byThread = new Map(fake.calls.slice(before).map((call) => [call.resume, call.contextPreflight]));
    assert.equal(byThread.get(`${harness.agent}-thread-cont-interrupted`)?.continuationPrompt, RESTART_CONTINUATION_PROMPT, "the continuation is part of its first request");
    assert.equal(byThread.get(`${harness.agent}-thread-cont-idle`)?.continuationPrompt, undefined, "an idle restore sends none");
  });

  test(`a ${harness.agent} restore whose launch fails puts the fixed part it lowered back, since it sent nothing`, async t => {
    const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
    const { builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
    const base = capabilitiesFor(harness.agent).contextReport!.baseTokens;
    const home = tempDir(`${harness.agent}-failed-restore-`);
    const task = `${harness.agent}-failed-restore`;
    const thread = `${harness.agent}-thread-failed`;
    seedResidentRun(task, builtinResidentProfileId("sidekick"));
    let failing = false;
    const fake = harness.driver(async () => {
      if (failing) throw new Error("the harness could not start");
      return fakeHandle();
    });
    t.after(fake.restore);
    t.mock.method(console, "error", () => {});
    const registry = new Registry();
    registry.upsertTask(mkTask({ id: task, kind: "resident", status: "running", agent: harness.agent }));
    const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await original.start({ ...START, agent: harness.agent, model: harness.model, taskId: task });
    await original.stopAll();
    upsertSdkSession({ ...START, id: session.id, agent: harness.agent, model: harness.model, taskId: task, agentSessionId: thread, status: "suspended", turnInProgress: false });
    // The last answered request was sent with a larger fixed part than this restore counts.
    const earlier = base + 50_000;
    recordSdkSessionContextFixed(session.id, earlier);
    harness.record(home, thread, earlier + 1_000);
    const previous = process.env[harness.env];
    process.env[harness.env] = home;
    t.after(() => { if (previous === undefined) delete process.env[harness.env]; else process.env[harness.env] = previous; });
    failing = true;
    const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    t.after(() => restored.stopAll());
    await restored.restore();
    // Lowered before the launch, then put back when it failed: the transcript's last request is
    // still the one the earlier figure was recorded for.
    assert.equal(getSdkSession(session.id)?.contextFixedTokens, earlier);
  });
}

test("a resident's measured native limit is persisted and replayed by a fresh supervisor", async t => {
  const { ResidentProfileRevisionSchema, residentLaunchInput } = await import("../src/shared/residents.ts");
  const residents = await import("../src/server/residents/store.ts");
  const settings = ResidentProfileRevisionSchema.parse({ identity: { name: "Native backstop" }, persona: { personaId: "p" }, execution: { agent: "codex", model: "test-model" } });
  residents.createResidentProfile({ id: "native-profile", settings, at: 1 });
  residents.reserveResidentRun({ id: "native-run", profileId: "native-profile", profileRevision: 1, taskId: "native-task", launchRequestId: "native-request", launchInput: residentLaunchInput("/repo", ""), repoSpelling: "/repo", persona: { personaId: "p", name: "P", guidanceMarkdown: "" }, runInstructions: "", at: 1 });
  const first = Object.assign(fakeHandle(), { residentCompactionTokenLimit: 180880 });
  const second = Object.assign(fakeHandle(), { residentCompactionTokenLimit: 180880 });
  const handles = [first, second];
  const fake = withFakeCodexDriver(async () => handles.shift()!);
  t.after(fake.restore);
  const registry = new Registry();
  registry.upsertTask(mkTask({ id: "native-task", kind: "resident", status: "running", agent: "codex" }));
  const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const session = await original.start({ ...START, agent: "codex", model: "test-model", taskId: "native-task" });
  first.push({ kind: "bound", agentSessionId: "native-thread", transcriptPath: null, modelId: "test-model", pid: null });
  await drain();
  assert.equal(fake.calls[0]?.residentCompaction?.tokenLimit, undefined);
  const stateDirectory = fake.calls[0]?.residentStateDir;
  assert.ok(stateDirectory);
  assert.ok(stateDirectory.endsWith("/residents/profiles/native-profile/state"));
  assert.ok(existsSync(stateDirectory));
  assert.equal(getSdkSession(session.id)?.residentCompactionTokenLimit, 180880);
  residents.markResidentRunLaunched("native-run", null);
  await original.stopAll();
  const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => restored.stopAll());
  await restored.restore();
  assert.equal(fake.calls[1]?.resume, "native-thread");
  assert.equal(fake.calls[1]?.residentStateDir, stateDirectory);
  assert.deepEqual(fake.calls[1]?.residentCompaction, { threshold: 70, tokenLimit: 180880 });
  assert.equal(getSdkSession(session.id)?.residentCompactionTokenLimit, 180880);
  assert.equal(residents.getResidentRun("native-run")?.run.endedAt, null);
});

test("a restart restores residents with the Foreman invite each one had", async t => {
  // One resident Foreman was never invited into, and one the operator invited explicitly.
  // Across a daemon restart the first must not regain the implicit SDK grant - on any frame -
  // and the second must keep its persisted operator invite.
  const launched = [fakeHandle(), fakeHandle(), fakeHandle(), fakeHandle()];
  const queue = [...launched];
  const fake = withFakeDriver(async () => queue.shift()!);
  t.after(fake.restore);
  const registry = new Registry();
  const ids = { quiet: "restart-resident-quiet", invited: "restart-resident-invited" };
  for (const id of Object.values(ids)) {
    registry.upsertTask(mkTask({ id, kind: "resident", workspaceKind: "resident-workspace", status: "running",
      repoRoot: `/residents/runs/${id}/workspace`, worktreePath: null, provider: null, homeName: null }));
  }
  const original = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const quiet = await original.start({ ...START, cwd: `/residents/runs/${ids.quiet}/workspace`, taskId: ids.quiet });
  const invited = await original.start({ ...START, cwd: `/residents/runs/${ids.invited}/workspace`, taskId: ids.invited });
  registry.upsertTask({ ...registry.getTask(ids.quiet)!, sessionId: quiet.id });
  registry.upsertTask({ ...registry.getTask(ids.invited)!, sessionId: invited.id });
  launched[0]!.push({ kind: "bound", agentSessionId: "restart-quiet-thread", transcriptPath: null, modelId: null, pid: null });
  launched[1]!.push({ kind: "bound", agentSessionId: "restart-invited-thread", transcriptPath: null, modelId: null, pid: null });
  await drain();
  assert.equal(registry.getSession(quiet.id)?.foremanInvite, null);
  assert.equal(registry.inviteForeman(invited.id), "operator");
  await original.stopAll();

  // The restart: a fresh registry over the same database, and a fresh supervisor restoring
  // every live row through `resume`.
  const after = new Registry();
  const frames = new Map<string, (string | null)[]>();
  after.subscribe((event: ServerEvent) => {
    if (event.type !== "session_upsert") return;
    frames.set(event.session.id, [...(frames.get(event.session.id) ?? []), event.session.foremanInvite]);
  });
  const restored = new SdkSupervisor(after, MISSION_TEST_MCP_DEPS);
  t.after(() => restored.stopAll());
  await restored.restore();
  await drain();
  assert.ok(after.getSession(quiet.id), "the uninvited resident was restored");
  assert.ok(after.getSession(invited.id), "the invited resident was restored");
  assert.equal(after.getSession(quiet.id)?.foremanInvite, null, "no stored invite: still uninvited");
  assert.equal(after.getSession(invited.id)?.foremanInvite, "operator", "the persisted operator invite survives");
  assert.ok((frames.get(quiet.id) ?? []).length > 0, "the restored resident was published");
  assert.deepEqual((frames.get(quiet.id) ?? []).filter((v) => v !== null), [], "no restored frame carried an invite");
  assert.deepEqual([...new Set(frames.get(invited.id))], ["operator"], "and the invited one never lost it");
});

test("a task's advisor pin is kept on the driver row and replayed by a restore", async t => {
  const first = fakeHandle();
  const handles = [first, fakeHandle()];
  const fake = withFakeDriver(async () => handles.shift()!);
  t.after(fake.restore);
  const original = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  const session = await original.start({ ...START, cwd: "/wt/advisor-pin", advisorModel: "opus" });
  assert.equal(fake.calls[0]?.advisorModel, "opus");
  first.push({ kind: "bound", agentSessionId: "advisor-pin-thread", transcriptPath: null, modelId: null, pid: null });
  await drain();
  assert.equal(getSdkSession(session.id)?.advisorModel, "opus");
  await original.stopAll();

  const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => restored.stopAll());
  await restored.restore();
  const relaunch = fake.calls.slice(1).find((call) => call.resume === "advisor-pin-thread");
  assert.ok(relaunch, "the suspended row should have been resumed");
  assert.equal(relaunch.advisorModel, "opus", "a restart renders the flag layer the first launch did");
  assert.equal(getSdkSession(session.id)?.advisorModel, "opus");

  // An omitted pin writes NULL, which is Inherit - every row from before the column existed.
  const inheritHandle = fakeHandle();
  const inherit = withFakeDriver(async () => inheritHandle);
  t.after(inherit.restore);
  const plainSupervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => plainSupervisor.stopAll());
  const plain = await plainSupervisor.start({ ...START, cwd: "/wt/advisor-inherit" });
  assert.equal(getSdkSession(plain.id)?.advisorModel, null);
});

test("the supervisor persists the observed child lifetime after the stream ends and clears it on replacement", async (t) => {
  const handle = fakeHandle();
  let pid: number | null = 41001;
  Object.defineProperty(handle, "recoveryProcessId", { get: () => pid });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  let scans = 0;
  const supervisor = new SdkSupervisor(registry, { ...MISSION_TEST_MCP_DEPS,  processSnapshot: async () => {
    scans++;
    return { processes: [{ pid: pid!, ppid: 1, tty: null, startRaw: "fixture", startMs: pid! * 100,
      command: "fixture", agent: null, agentNative: false }], unknownReason: null, cwdScopePids: [], completedCollectorPids: [] };
  } });
  const session = await supervisor.start(START);
  await drain();
  assert.deepEqual(getSdkSessionProcess(session.id), { pid: 41001, startMs: 4100100 });
  const initialScans = scans;
  for (let i = 0; i < 10; i++) handle.push({ kind: "state", state: "working", activity: "token" });
  await drain();
  assert.equal(scans, initialScans, "activity does not scan the process fleet per event");
  pid = null;
  handle.push({ kind: "state", state: "idle", activity: null });
  await drain();
  assert.equal(getSdkSessionProcess(session.id), null, "an unknown replacement cannot use stale absence proof");
  pid = 41002;
  handle.push({ kind: "bound", agentSessionId: "replacement", transcriptPath: null, modelId: null, pid });
  await drain();
  handle.end();
  await drain();
  assert.equal(supervisor.handleFor(session.id), null);
  assert.equal(getSdkSession(session.id)?.status, "exited");
  assert.deepEqual(getSdkSessionProcess(session.id), { pid: 41002, startMs: 4100200 });
  upsertSdkSession({ id: session.id, agent: "claude", agentSessionId: "replacement", cwd: START.cwd,
    taskId: null, model: null, effort: null, permissionMode: null, status: "starting", turnInProgress: false });
  assert.equal(getSdkSessionProcess(session.id), null, "a restored handle must establish its own lifetime");
});

test("a slow process scan never holds the agent's identity back from the registry", async (t) => {
  // The scan records crash-recovery absence proof and takes seconds on a loaded machine. An
  // agent can call Mission Control in that window, and a scout report attributed before its
  // session bound belonged to no work episode, so completing the scout refused it.
  const handle = fakeHandle();
  let pid: number | null = null;
  Object.defineProperty(handle, "recoveryProcessId", { get: () => pid });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  let releaseScan!: () => void;
  const scanHeld = new Promise<void>((resolve) => { releaseScan = resolve; });
  const supervisor = new SdkSupervisor(registry, { processSnapshot: async () => {
    await scanHeld;
    return { processes: [{ pid: 41101, ppid: 1, tty: null, startRaw: "fixture", startMs: 4110100,
      command: "fixture", agent: null, agentNative: false }], unknownReason: null, cwdScopePids: [], completedCollectorPids: [] };
  } });
  const session = await supervisor.start(START);
  pid = 41101;
  handle.push({ kind: "bound", agentSessionId: "agent-bound-early", transcriptPath: null, modelId: null, pid });
  await drain();
  assert.equal(registry.getSession(session.id)?.agentSessionId, "agent-bound-early",
    "the binding is published while the scan is still running");
  assert.equal(getSdkSessionProcess(session.id), null, "no lifetime is claimed before the scan answers");

  // Teardown does not wait on the scan, and the scan still records the observed lifetime.
  handle.end();
  await drain();
  assert.equal(supervisor.handleFor(session.id), null, "the handle is released while the scan runs");
  assert.equal(getSdkSession(session.id)?.status, "exited");
  releaseScan();
  await drain();
  assert.deepEqual(getSdkSessionProcess(session.id), { pid: 41101, startMs: 4110100 });
});

test("a late scan never records a process that took the driver's pid after the scan was asked for", async (t) => {
  const handle = fakeHandle();
  let pid: number | null = null;
  Object.defineProperty(handle, "recoveryProcessId", { get: () => pid });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  let releaseScan!: () => void;
  const scanHeld = new Promise<void>((resolve) => { releaseScan = resolve; });
  const supervisor = new SdkSupervisor(registry, { processSnapshot: async () => {
    await scanHeld;
    return { processes: [{ pid: 41501, ppid: 1, tty: null, startRaw: "fixture", startMs: Date.now() + 60_000,
      command: "unrelated", agent: null, agentNative: false }], unknownReason: null, cwdScopePids: [], completedCollectorPids: [] };
  } });
  const session = await supervisor.start(START);
  pid = 41501;
  handle.push({ kind: "bound", agentSessionId: "agent-reused-pid", transcriptPath: null, modelId: null, pid });
  await drain();
  handle.end();
  await drain();
  releaseScan();
  await drain();
  assert.equal(getSdkSessionProcess(session.id), null, "a reused pid's process is not this driver's lifetime");
});

test("a driver whose whole-second start time reads after the scan was asked for still records its lifetime", async (t) => {
  const handle = fakeHandle();
  let pid: number | null = null;
  Object.defineProperty(handle, "recoveryProcessId", { get: () => pid });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  let startMs = 0;
  const supervisor = new SdkSupervisor(registry, { processSnapshot: async () => {
    startMs = Math.ceil((Date.now() + 1) / 1000) * 1000;
    return { processes: [{ pid: 41601, ppid: 1, tty: null, startRaw: "fixture", startMs,
      command: "fixture", agent: null, agentNative: false }], unknownReason: null, cwdScopePids: [], completedCollectorPids: [] };
  } });
  const session = await supervisor.start(START);
  pid = 41601;
  handle.push({ kind: "bound", agentSessionId: "agent-late-lstart", transcriptPath: null, modelId: null, pid });
  await drain();
  assert.deepEqual(getSdkSessionProcess(session.id), { pid: 41601, startMs });
  handle.end();
  await drain();
});

test("a session adopted under the same id never inherits its predecessor's late scan", async (t) => {
  // Teardown no longer waits on a scan, so once the old card's linger evicts it, a new handle
  // can be adopted under that id while the old driver's scan is still outstanding.
  const first = fakeHandle();
  let firstPid: number | null = null;
  Object.defineProperty(first, "recoveryProcessId", { get: () => firstPid });
  const fake = withFakeDriver(async () => first);
  t.after(fake.restore);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registry = new Registry();
  let releaseScan!: () => void;
  const scanHeld = new Promise<void>((resolve) => { releaseScan = resolve; });
  const supervisor = new SdkSupervisor(registry, { processSnapshot: async () => {
    await scanHeld;
    return { processes: [{ pid: 41401, ppid: 1, tty: null, startRaw: "fixture", startMs: 4140100,
      command: "fixture", agent: null, agentNative: false }], unknownReason: null, cwdScopePids: [], completedCollectorPids: [] };
  } });
  const session = await supervisor.start(START);
  firstPid = 41401;
  first.push({ kind: "bound", agentSessionId: "agent-first", transcriptPath: null, modelId: null, pid: firstPid });
  await drain();
  first.push({ kind: "exited", reason: "done", resumable: false });
  first.end();
  await drain();
  t.mock.timers.tick(9_000);
  assert.equal(registry.getSession(session.id), undefined, "the old card has been evicted");

  const second = fakeHandle();
  supervisor.adopt({
    registration: { id: session.id, agent: "claude", name: "replacement", cwd: START.cwd },
    handle: second,
    durable: { taskId: null, model: null, effort: null, turnInProgress: false },
  });
  releaseScan();
  await drain();
  assert.ok(supervisor.handleFor(session.id), "the old pump did not tear the replacement down");
  assert.equal(getSdkSessionProcess(session.id), null, "the replacement establishes its own lifetime");
  second.end();
  await drain();
});

test("a predecessor's scan that answers after a replacement never becomes the replacement's absence proof", async (t) => {
  // Scans run off the event path, so one for pid A can still be outstanding when the driver
  // reports pid B. A's answer must be discarded rather than recorded under B.
  const handle = fakeHandle();
  let pid: number | null = null;
  Object.defineProperty(handle, "recoveryProcessId", { get: () => pid });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const held: Array<() => void> = [];
  const supervisor = new SdkSupervisor(registry, { processSnapshot: async () => {
    await new Promise<void>((resolve) => held.push(resolve));
    return { processes: [41201, 41202].map((p) => ({ pid: p, ppid: 1, tty: null, startRaw: "fixture",
      startMs: p * 100, command: "fixture", agent: null, agentNative: false })),
    unknownReason: null, cwdScopePids: [], completedCollectorPids: [] };
  } });
  const session = await supervisor.start(START);
  pid = 41201;
  handle.push({ kind: "bound", agentSessionId: "agent-a", transcriptPath: null, modelId: null, pid });
  await drain();
  assert.equal(held.length, 1, "pid A's scan is outstanding");
  pid = 41202;
  handle.push({ kind: "state", state: "working", activity: null });
  await drain();

  held[0]!();
  await drain();
  assert.equal(getSdkSessionProcess(session.id), null, "A's lifetime is never recorded for B");
  assert.equal(held.length, 2, "B's own scan runs after A's");
  held[1]!();
  await drain();
  assert.deepEqual(getSdkSessionProcess(session.id), { pid: 41202, startMs: 4120200 });
  handle.end();
  await drain();
});

test("a scan that fails or cannot answer after the stream ends leaves the lifetime unknown and never holds teardown", async (t) => {
  for (const failure of ["throws", "unknown"] as const) {
    const handle = fakeHandle();
    let pid: number | null = null;
    Object.defineProperty(handle, "recoveryProcessId", { get: () => pid });
    const fake = withFakeDriver(async () => handle);
    t.after(fake.restore);
    const registry = new Registry();
    let releaseScan!: () => void;
    const scanHeld = new Promise<void>((resolve) => { releaseScan = resolve; });
    const supervisor = new SdkSupervisor(registry, { processSnapshot: async () => {
      await scanHeld;
      if (failure === "throws") throw new Error("process inventory unavailable");
      return { processes: [{ pid: 41301, ppid: 1, tty: null, startRaw: "fixture", startMs: 4130100,
        command: "fixture", agent: null, agentNative: false }], unknownReason: "fixture inventory incomplete",
      cwdScopePids: [], completedCollectorPids: [] };
    } });
    const session = await supervisor.start(START);
    pid = 41301;
    handle.push({ kind: "bound", agentSessionId: `agent-${failure}`, transcriptPath: null, modelId: null, pid });
    await drain();
    handle.end();
    await drain();
    assert.equal(supervisor.handleFor(session.id), null, `${failure}: the handle does not wait for its scan`);
    assert.equal(getSdkSession(session.id)?.status, "exited", `${failure}: the session settles`);
    releaseScan();
    await drain();
    assert.equal(getSdkSessionProcess(session.id), null, `${failure}: the lifetime stays unknown`);
    fake.restore();
  }
});

test("the SDK supervisor persists macOS start and command identity without retaining secret argv", {skip: process.platform !== 'darwin'}, async (t) => {
  const {darwinCheckIdentity} = await import('../scripts/darwin-process-identity.mjs');
  const handle = fakeHandle();
  const pid = 41003;
  Object.defineProperty(handle, 'recoveryProcessId', {get: () => pid});
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const startRaw = 'Tue Nov 3 10:00:00 2026';
  const command = '/fixture/sdk-driver --private SECRET';
  const supervisor = new SdkSupervisor(new Registry(), { ...MISSION_TEST_MCP_DEPS, processSnapshot: async () => ({
    processes: [{pid, ppid: 1, tty: null, startRaw, startMs: Date.parse(startRaw), command, agent: null, agentNative: false}],
    unknownReason: null, cwdScopePids: [], completedCollectorPids: [],
  })});
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start(START);
  await drain();
  handle.end();
  await drain();
  const saved = getSdkSessionProcess(session.id);
  assert.deepEqual(saved, {pid, startMs: Date.parse(startRaw), darwinIdentity: darwinCheckIdentity(`${startRaw} ${command}`)});
  assert.doesNotMatch(JSON.stringify(saved), /SECRET|sdk-driver/);
});

test("Codex SDK sessions carry their synthetic identity into Mission MCP", async () => {
  const firstHandle = fakeHandle();
  const secondHandle = fakeHandle();
  const handles = [firstHandle, secondHandle];
  const fake = withFakeCodexDriver(async () => handles.shift()!);
  const sharedCwd = "/wt/shared-codex";
  const descriptor: MissionMcpDescriptor = {
    serverName: "mission-control",
    command: "/usr/bin/node",
    args: ["/mission/mcp.mjs"],
    env: { MISSION_CONTROL_URL: "http://127.0.0.1:7317" },
  };
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  try {
    const first = await supervisor.start({
      ...START,
      agent: "codex",
      cwd: sharedCwd,
      mcp: descriptor,
    });
    const second = await supervisor.start({
      ...START,
      agent: "codex",
      cwd: sharedCwd,
      mcp: descriptor,
    });
    const firstIdentity = fake.calls[0]?.mcp?.env.MISSION_SESSION_ID;
    const secondIdentity = fake.calls[1]?.mcp?.env.MISSION_SESSION_ID;
    const firstLocator = fake.calls[0]?.mcp?.env.MISSION_SCOUT_SESSION_LOCATOR;
    const secondLocator = fake.calls[1]?.mcp?.env.MISSION_SCOUT_SESSION_LOCATOR;
    assert.equal(firstLocator, sessionScoutCredentialLocator(first.id));
    assert.equal(secondLocator, sessionScoutCredentialLocator(second.id));
    assert.notEqual(firstLocator, secondLocator, "same-checkout launches get separate private locators");

    assert.deepEqual(
      {
        driverIdentities: [firstIdentity, secondIdentity],
        resolvedSecond: registry.findSessionByEnv({}, secondIdentity, sharedCwd)?.id,
      },
      {
        driverIdentities: [first.id, second.id],
        resolvedSecond: second.id,
      },
    );
  } finally {
    await supervisor.stopAll(50);
    firstHandle.end();
    secondHandle.end();
    fake.restore();
  }
});

// A voice practice task runs the scripted player instead of `claude` (docs/voice.md, "The practice
// agents"), on a fresh start and on a restart's resume alike; every other task launches as before.
test("start and restore hand a practice task's launch the scripted player, and no other task's", async (t) => {
  const script = join(home, "voice-practice-agent.mjs");
  writeFileSync(script, "// fixture: the driver is faked, so this never runs\n");
  process.env.MISSION_VOICE_PRACTICE_AGENT = script;
  t.after(() => { delete process.env.MISSION_VOICE_PRACTICE_AGENT; });
  const fake = withFakeDriver(async () => fakeHandle());
  t.after(fake.restore);
  const registry = new Registry();
  const practice = (id: string, over: Partial<import("../src/shared/types.ts").Task> = {}) => mkTask({
    id, kind: "chat", title: VOICE_PRACTICE_TITLES.agent, intent: voicePracticeIntent("agent", "Echo"),
    labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], callSign: "Echo", ...over,
  });
  registry.upsertTask(practice("task-practice"));
  registry.upsertTask(mkTask({ id: "task-ordinary", kind: "chat" }));
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());

  await supervisor.start({ ...START, taskId: "task-practice" });
  await supervisor.start({ ...START, cwd: "/wt/two", taskId: "task-ordinary" });
  assert.equal(fake.calls[0]?.scriptedAgent?.script, script);
  assert.equal(fake.calls[0]?.scriptedAgent?.runtime.command, process.execPath);
  assert.equal(fake.calls[1]?.scriptedAgent, undefined);

  registry.upsertTask(practice("task-practice-restored", { status: "running", sessionId: "sdk:practice-restored" }));
  upsertSdkSession({
    id: "sdk:practice-restored", agent: "claude", agentSessionId: "practice-conversation",
    cwd: "/wt/practice-restored", taskId: "task-practice-restored", model: null,
    effort: null, permissionMode: null, status: "suspended", turnInProgress: false,
  });
  await supervisor.restore();
  const resumed = fake.calls.find((call) => call.resume === "practice-conversation");
  assert.ok(resumed, "the restart resumed the practice agent");
  assert.equal(resumed.scriptedAgent?.script, script);
});

test("start persists a row, registers the card, and records the binding", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const driverPrompt = `${START.prompt}\n\nserver-owned launch context`;
    const session = await supervisor.start({
      ...START,
      prompt: driverPrompt,
      acceptedGoalPrompt: START.prompt,
      taskId: "task-1",
    });

    assert.ok(session.id.startsWith("sdk:"), "ids are minted, never derived from a pid");
    assert.equal(fake.calls[0]?.prompt, driverPrompt, "the driver still receives its full context");
    assert.equal(session.runtime, "sdk");
    assert.equal(session.name, "Add a toggle");
    // The row is what a restart is cut from, and it exists before the pump can say anything.
    const row = getSdkSession(session.id)!;
    assert.equal(row.status, "starting");
    assert.equal(row.taskId, "task-1");
    assert.equal(row.model, null, "the launch followed Claude's default");
    assert.equal(row.agentSessionId, null);
    assert.equal(row.turnInProgress, true, "turn one is durable before the pump catches up");
    assert.equal(registry.getGoal(session.id), null, "the synthetic key never owns turn one");

    handle.push({
      kind: "bound",
      agentSessionId: "agent-7",
      transcriptPath: null,
      modelId: "actual-model",
      pid: null,
    });
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "agent-7");
    await waitFor(() => registry.getGoal(session.id)?.prompt === START.prompt);
    assert.equal(getSdkSession(session.id)?.status, "running");
    assert.equal(getSdkSession(session.id)?.model, "actual-model");
    // And the card learned the identity the whole file-based read path keys on.
    assert.equal(registry.getSession(session.id)?.agentSessionId, "agent-7");
    assert.equal(registry.getSession(session.id)?.meta?.modelId, "actual-model");
    assert.equal(registry.getSession(session.id)?.hooksSeen, true);
    assert.equal(registry.getGoal(session.id)?.noteKey, "agent-7");
    assert.equal(registry.getSession(session.id)?.goal?.text, "add a toggle");
    const boundFresh = registry.getSession(session.id)!;
    assert.equal(boundFresh.state, "starting", "a fresh launch remains active after binding");
    assert.equal(reportBucket(boundFresh), "working");
    assert.deepEqual(stateDisplay(boundFresh), { label: "starting", tone: "working" });

    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
    await supervisor.send(session.id, { text: "one more thing" });
    assert.equal(getSdkSession(session.id)?.turnInProgress, true);
    assert.deepEqual(handle.sent, [{ text: "one more thing" }]);
    assert.equal(
      registry.getGoal(session.id)?.prompt,
      START.prompt,
      "an untagged automated send does not replace the human Goal",
    );
  } finally {
    fake.restore();
  }
});

test("an embedded session releases its disposable state home when its driver ends", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    await supervisor.start(START);
    const stateHome = fake.calls[0]?.stateHome;
    assert.ok(stateHome);
    assert.equal(existsSync(stateHome), true);

    handle.end();
    await waitFor(() => !existsSync(stateHome));
  } finally {
    fake.restore();
  }
});

test("restoreLiveLoopbackTokens heals a deleted token for a live embedded session and never recreates ended homes", async (t) => {
  const tokenPath = join(home, "state", "token");
  mkdirSync(join(home, "state"), { recursive: true });
  const daemonToken = "sdk-live-restore-token-abc";
  writeFileSync(tokenPath, `${daemonToken}\n`, { mode: 0o600 });
  t.after(() => rmSync(tokenPath, { force: true }));

  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);

  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  await supervisor.start(START);
  const stateHome = fake.calls[0]?.stateHome;
  assert.ok(stateHome);
  const tokenFile = join(stateHome, "loopback-token");

  // Delete loopback-token while the SDK session is live, then verify restoreLiveLoopbackTokens heals it.
  rmSync(tokenFile, { force: true });
  assert.equal(existsSync(tokenFile), false);
  assert.equal(supervisor.restoreLiveLoopbackTokens(), 1);
  assert.equal(existsSync(tokenFile), true);
  assert.equal(fs.readFileSync(tokenFile, "utf8").trim(), daemonToken);
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(supervisor.restoreLiveLoopbackTokens(), 0, "present token needs no rewrite");

  // Once the driver ends, the home is removed and restoreLiveLoopbackTokens leaves it gone.
  handle.end();
  await waitFor(() => !existsSync(stateHome));
  assert.equal(supervisor.restoreLiveLoopbackTokens(), 0);
  assert.equal(existsSync(stateHome), false);
});

test("startSdkLoopbackTokenMaintenance restores deleted embedded session tokens on its 30s interval and survives tick errors", async (t) => {
  const tokenPath = join(home, "state", "token");
  mkdirSync(join(home, "state"), { recursive: true });
  const daemonToken = "sdk-interval-restore-token-xyz";
  writeFileSync(tokenPath, `${daemonToken}\n`, { mode: 0o600 });
  t.after(() => rmSync(tokenPath, { force: true }));

  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);

  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  await supervisor.start(START);
  const stateHome = fake.calls[0]?.stateHome;
  assert.ok(stateHome);
  const tokenFile = join(stateHome, "loopback-token");
  rmSync(tokenFile, { force: true });

  t.mock.timers.enable({ apis: ["setInterval"] });
  let ticks = 0;
  const originalError = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => { errors.push(args); };
  const stop = startSdkLoopbackTokenMaintenance({
    restoreLiveLoopbackTokens() {
      ticks += 1;
      if (ticks === 1) throw new Error("transient failure");
      return supervisor.restoreLiveLoopbackTokens();
    },
  });
  t.after(() => {
    stop();
    console.error = originalError;
    handle.end();
  });

  // First tick throws, gets caught and logged without stopping the interval.
  t.mock.timers.tick(SDK_LOOPBACK_TOKEN_CHECK_INTERVAL_MS);
  assert.equal(ticks, 1);
  assert.equal(errors.length, 1);
  assert.equal(existsSync(tokenFile), false);

  // Second tick runs restoreLiveLoopbackTokens and recreates the missing token file.
  t.mock.timers.tick(SDK_LOOPBACK_TOKEN_CHECK_INTERVAL_MS);
  assert.equal(ticks, 2);
  assert.equal(existsSync(tokenFile), true);
  assert.equal(fs.readFileSync(tokenFile, "utf8").trim(), daemonToken);

  // Stopping the interval prevents further ticks.
  stop();
  rmSync(tokenFile, { force: true });
  t.mock.timers.tick(SDK_LOOPBACK_TOKEN_CHECK_INTERVAL_MS);
  assert.equal(ticks, 2);
  assert.equal(existsSync(tokenFile), false);
});

test("an acknowledged human follow-up updates Goal only for its original conversation", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({
      kind: "bound",
      agentSessionId: "agent-goal-follow-up",
      transcriptPath: null,
      modelId: null,
      pid: null,
    });
    await waitFor(() => registry.getGoal(session.id)?.prompt === START.prompt);
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);

    assert.equal(
      await supervisor.send(
        session.id,
        { text: "also cover the ownership race" },
        undefined,
        { prompt: "also cover the ownership race", noteKey: "agent-goal-follow-up" },
      ),
      "started",
    );
    assert.equal(registry.getGoal(session.id)?.prompt, "also cover the ownership race");
    assert.equal(registry.getGoal(session.id)?.promptRevision, 2);

    handle.push({
      kind: "bound",
      agentSessionId: "agent-goal-replacement",
      transcriptPath: null,
      modelId: null,
      pid: null,
      cleared: true,
    });
    await waitFor(
      () => registry.getSession(session.id)?.agentSessionId === "agent-goal-replacement",
    );
    await supervisor.send(
      session.id,
      { text: "stale acknowledged text" },
      undefined,
      { prompt: "stale acknowledged text", noteKey: "agent-goal-follow-up" },
    );
    assert.equal(registry.getGoal(session.id), null, "the replacement key rejected stale text");
  } finally {
    fake.restore();
  }
});

// ---- one Goal revision per human follow-up through `send` ----
//
// The launch is revision one. A follow-up reaches the Goal by the acknowledgement and by the
// prompt hook's echo of the same text, and exactly one of them may open revision two.

type HookEvent = Parameters<InstanceType<typeof Registry>["applyHook"]>[0];

async function boundFollowUpSession(conversation: string) {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start(START);
  handle.push({ kind: "bound", agentSessionId: conversation, transcriptPath: null, modelId: null, pid: null });
  await waitFor(() => registry.getGoal(session.id)?.prompt === START.prompt);
  handle.push({ kind: "turn_done", usage: null });
  await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
  const echo = (prompt: string) => registry.applyHook({
    agent: "claude",
    event: "UserPromptSubmit",
    sessionId: conversation,
    cwd: START.cwd,
    transcriptPath: null,
    env: {},
    prompt,
  } as HookEvent);
  const follow = (text: string) => supervisor.send(session.id, { text }, undefined, { prompt: text, noteKey: conversation });
  return { handle, fake, registry, supervisor, session, echo, follow };
}

for (const order of ["before", "after"] as const) {
  test(`a human follow-up echoed ${order} its acknowledgement opens one revision`, async (t) => {
    const f = await boundFollowUpSession(`agent-follow-up-echo-${order}`);
    t.after(f.fake.restore);
    const text = `cover the echo ${order} the acknowledgement`;
    if (order === "before") {
      f.handle.send = async (turn) => {
        f.handle.sent.push(turn);
        f.echo(turn.text);
        return "started";
      };
    }
    const capture = t.mock.method(f.registry, "captureAcceptedPrompt");
    assert.equal(await f.follow(text), "started");
    if (order === "after") f.echo(text);
    assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2);
    assert.equal(f.registry.getGoal(f.session.id)?.prompt, text);
    assert.equal(capture.mock.callCount(), 1, "one door captured, the other was skipped");
  });
}

for (const order of ["before", "after"] as const) {
  test(`a reshaped echo matched only by its reshaped prompt is absorbed ${order} the acknowledgement`, async (t) => {
    const f = await boundFollowUpSession(`agent-follow-up-reshaped-${order}`);
    t.after(f.fake.restore);
    const text = `cover the reshaped echo ${order} the acknowledgement`;
    // What the hook reports is the sent text with its spaces turned into line breaks and runs.
    // The submitted text is only trimmed, so it fingerprints differently from what was sent;
    // Claude's grammar collapses whitespace, so the reshaped prompt is the one that matches.
    const reported = text.split(" ").join("\n   ");
    assert.notEqual(reported.trim(), text, "the submitted text alone cannot match");
    if (order === "before") {
      f.handle.send = async (turn) => {
        f.handle.sent.push(turn);
        f.echo(reported);
        return "started";
      };
    }
    const capture = t.mock.method(f.registry, "captureAcceptedPrompt");
    assert.equal(await f.follow(text), "started");
    if (order === "after") f.echo(reported);
    assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2, "no second revision");
    assert.equal(capture.mock.callCount(), 1, "one door captured, the other was skipped");
  });
}

test("an early echo whose turn completes before the acknowledgement opens one revision", async (t) => {
  const f = await boundFollowUpSession("agent-follow-up-turn-ends-first");
  t.after(f.fake.restore);
  const text = "a quick follow-up the agent finishes before the ack";
  f.handle.send = async (turn) => {
    f.handle.sent.push(turn);
    f.echo(turn.text);
    // The pump delivers the whole turn, start to Stop, before `send` resolves.
    f.registry.applyDriverEvent(f.session.id, { kind: "state", state: "working", activity: null });
    f.registry.applyDriverEvent(f.session.id, { kind: "turn_done", usage: null });
    return "started";
  };
  const before = f.registry.getSession(f.session.id)?.workCycle?.generation ?? 0;
  const capture = t.mock.method(f.registry, "captureAcceptedPrompt");
  assert.equal(await f.follow(text), "started");
  assert.equal(f.registry.getSession(f.session.id)?.workCycle?.generation, before + 1, "the turn completed");
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2);
  assert.equal(capture.mock.callCount(), 1, "the acknowledgement did not capture it again");
});

test("an early echo whose capture throws is recorded by the acknowledgement, once", async (t) => {
  const f = await boundFollowUpSession("agent-follow-up-capture-throws");
  t.after(f.fake.restore);
  const text = "the hook's Goal write fails";
  const original = Registry.prototype.captureAcceptedPrompt;
  let threw = false;
  t.mock.method(f.registry, "captureAcceptedPrompt", function (
    this: InstanceType<typeof Registry>,
    ...args: Parameters<typeof original>
  ) {
    if (!threw) {
      threw = true;
      throw new Error("goal write failed");
    }
    return original.apply(this, args);
  });
  f.handle.send = async (turn) => {
    f.handle.sent.push(turn);
    assert.throws(() => f.echo(turn.text), /goal write failed/);
    return "started";
  };
  assert.equal(await f.follow(text), "started");
  assert.ok(threw);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2);
  assert.equal(f.registry.getGoal(f.session.id)?.prompt, text);
});

for (const failure of ["throws", "returns null"] as const) {
  test(`an acknowledgement whose capture ${failure} leaves the turn for its echo, once`, async (t) => {
    const f = await boundFollowUpSession(`agent-follow-up-ack-${failure === "throws" ? "throws" : "null"}`);
    t.after(f.fake.restore);
    const text = `the acknowledgement's Goal capture ${failure}`;
    const original = Registry.prototype.captureAcceptedPrompt;
    let failed = false;
    t.mock.method(f.registry, "captureAcceptedPrompt", function (
      this: InstanceType<typeof Registry>,
      ...args: Parameters<typeof original>
    ) {
      if (!failed) {
        failed = true;
        // A throw is a failed write; null is the registry refusing the prompt. Either way
        // `captureGoalBestEffort` answers false, and the entry must stay for the echo.
        if (failure === "throws") throw new Error("goal write failed");
        return null;
      }
      return original.apply(this, args);
    });
    assert.equal(await f.follow(text), "started", "a failed Goal capture never fails the send");
    assert.ok(failed, "the acknowledgement's capture was the one that failed");
    assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 1, "nothing recorded yet");
    f.echo(text);
    assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2);
    assert.equal(f.registry.getGoal(f.session.id)?.prompt, text);
  });
}

test("a steered follow-up echoed after the running turn ends opens one revision", async (t) => {
  const f = await boundFollowUpSession("agent-follow-up-steered");
  t.after(f.fake.restore);
  const text = "fold this into the next turn";
  // The registry has not seen the turn start yet, so the send is stamped as an idle one; the
  // driver knows better and queues it. Only its `steered` answer keeps the expectation alive
  // past the running turn, and Claude echoes a queued turn only after that turn's Stop.
  assert.equal(f.registry.getSession(f.session.id)?.workCycle?.active ?? false, false);
  f.handle.send = async (turn) => {
    f.handle.sent.push(turn);
    return "steered";
  };
  const capture = t.mock.method(f.registry, "captureAcceptedPrompt");
  assert.equal(await f.follow(text), "steered");
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2, "the acknowledgement captured it");
  const before = f.registry.getSession(f.session.id)?.workCycle?.generation ?? 0;
  f.handle.push({ kind: "state", state: "working", activity: null });
  f.handle.push({ kind: "turn_done", usage: null });
  await waitFor(() => (f.registry.getSession(f.session.id)?.workCycle?.generation ?? 0) === before + 1);

  f.echo(text);
  assert.equal(capture.mock.callCount(), 1, "the dequeued echo answered skip");
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2);
});

test("a steered follow-up whose running turn completes before the acknowledgement opens one revision", async (t) => {
  const f = await boundFollowUpSession("agent-follow-up-steered-late-ack");
  t.after(f.fake.restore);
  const text = "queued behind a turn that ends before the ack";
  assert.equal(f.registry.getSession(f.session.id)?.workCycle?.active ?? false, false,
    "the registry has not seen the running turn, so the send is stamped as idle");
  f.handle.send = async (turn) => {
    f.handle.sent.push(turn);
    // The driver queues the follow-up, and the turn ahead of it completes before `send`
    // resolves with that answer.
    f.registry.applyDriverEvent(f.session.id, { kind: "state", state: "working", activity: null });
    f.registry.applyDriverEvent(f.session.id, { kind: "turn_done", usage: null });
    return "steered";
  };
  const capture = t.mock.method(f.registry, "captureAcceptedPrompt");
  assert.equal(await f.follow(text), "steered");
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2, "the acknowledgement captured it");

  // Claude dequeues it and its hook reports it.
  f.echo(text);
  assert.equal(capture.mock.callCount(), 1, "the echo answered skip");
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2);
});

test("a retype after a failed early hook capture is still recorded when its own acknowledgement fails", async (t) => {
  const f = await boundFollowUpSession("agent-follow-up-spent-echo");
  t.after(f.fake.restore);
  const text = "say it once, then again";
  const original = Registry.prototype.captureAcceptedPrompt;
  let calls = 0;
  // Call 1 is the first send's early hook capture and call 3 the retype's acknowledgement:
  // both return null. Calls 2 and 4 are real.
  t.mock.method(f.registry, "captureAcceptedPrompt", function (
    this: InstanceType<typeof Registry>,
    ...args: Parameters<typeof original>
  ) {
    calls++;
    if (calls === 1 || calls === 3) return null;
    return original.apply(this, args);
  });
  f.handle.send = async (turn) => {
    f.handle.sent.push(turn);
    if (calls === 0) f.echo(turn.text);
    return "started";
  };
  await f.follow(text);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2, "the acknowledgement recorded the first send");

  // The person sends the same words again, before the first send's turn has ended.
  await f.follow(text);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2, "the retype's acknowledgement failed to record it");
  f.echo(text);
  assert.equal(calls, 4, "the retype's echo was not mistaken for the first send's");
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 3, "the retype is heard");
});

test("a daemon packet with a pending follow-up's text is checked for authorship first", async (t) => {
  const f = await boundFollowUpSession("agent-follow-up-daemon-same-text");
  t.after(f.fake.restore);
  const text = "rerun the failing check";
  const original = Registry.prototype.captureAcceptedPrompt;
  let failed = false;
  t.mock.method(f.registry, "captureAcceptedPrompt", function (
    this: InstanceType<typeof Registry>,
    ...args: Parameters<typeof original>
  ) {
    if (!failed) {
      failed = true;
      return null; // the follow-up's acknowledgement could not record it
    }
    return original.apply(this, args);
  });
  await f.follow(text);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 1, "the follow-up is waiting for its echo");

  // Mission Control types the same words into the session, and that delivery echoes first.
  reserveInjection(f.session.id, text, "workflow");
  f.echo(text);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 1, "the daemon's packet never opens the human revision");

  // The human follow-up's own echo still finds its entry and records it.
  f.echo(text);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2);
});

test("a retype is recorded by its echo when the first send's echo never arrived", async (t) => {
  const f = await boundFollowUpSession("agent-follow-up-lost-first-echo");
  t.after(f.fake.restore);
  const text = "the same words, twice";
  await f.follow(text);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2, "the first send's acknowledgement recorded it");
  // Its echo never arrives. The retype's acknowledgement cannot record it.
  const original = Registry.prototype.captureAcceptedPrompt;
  let failed = false;
  t.mock.method(f.registry, "captureAcceptedPrompt", function (
    this: InstanceType<typeof Registry>,
    ...args: Parameters<typeof original>
  ) {
    if (!failed) {
      failed = true;
      return null;
    }
    return original.apply(this, args);
  });
  await f.follow(text);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2);
  f.echo(text);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 3, "the retype is heard");
});

test("a driver refusal releases the follow-up's expectation", async (t) => {
  const f = await boundFollowUpSession("agent-follow-up-refused");
  t.after(f.fake.restore);
  const text = "the driver says no";
  f.handle.send = async () => {
    throw new Error("driver refused");
  };
  await assert.rejects(f.follow(text), /driver refused/);
  assert.equal(claimHumanEcho(f.session.id, "agent-follow-up-refused", text).kind, "none");
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 1);
});

test("an early echo followed by a driver refusal opens one revision", async (t) => {
  const f = await boundFollowUpSession("agent-follow-up-echo-refused");
  t.after(f.fake.restore);
  const text = "echoed, then refused";
  f.handle.send = async (turn) => {
    f.echo(turn.text);
    throw new Error("driver refused");
  };
  await assert.rejects(f.follow(text), /driver refused/);
  assert.equal(f.registry.getGoal(f.session.id)?.promptRevision, 2);
  assert.equal(f.registry.getGoal(f.session.id)?.prompt, text);
});

test("accepted launch-window follow-ups wait for the native Goal key in order", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);

    await supervisor.send(
      session.id,
      { text: "an early human follow-up" },
      undefined,
      { prompt: "an early human follow-up", noteKey: session.id },
    );
    assert.equal(registry.getGoal(session.id), null, "the synthetic key never receives a Goal");

    handle.push({
      kind: "bound",
      agentSessionId: "agent-launch-window",
      transcriptPath: null,
      modelId: null,
      pid: null,
    });
    await waitFor(() => registry.getGoal(session.id)?.promptRevision === 2);
    const goal = registry.getGoal(session.id);
    assert.equal(goal?.noteKey, "agent-launch-window");
    assert.equal(goal?.objective, START.prompt);
    assert.equal(goal?.prompt, "an early human follow-up");
    assert.deepEqual(goal?.pendingPrompts.map(({ revision, prompt }) => ({ revision, prompt })), [
      { revision: 1, prompt: START.prompt },
      { revision: 2, prompt: "an early human follow-up" },
    ]);
  } finally {
    fake.restore();
  }
});

for (const when of ["before", "after"] as const) {
  test(`a launch-window follow-up acknowledged ${when} the bind opens one revision with its echo`, async (t) => {
    const handle = fakeHandle();
    const fake = withFakeDriver(async () => handle);
    t.after(fake.restore);
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    const conversation = `agent-launch-window-echo-${when}`;
    const text = `a launch-window follow-up acknowledged ${when} the bind`;
    const bind = async () => {
      handle.push({ kind: "bound", agentSessionId: conversation, transcriptPath: null, modelId: null, pid: null });
      await waitFor(() => registry.getSession(session.id)?.agentSessionId === conversation);
    };
    // The caller computed its key before the bind, so it names the launch generation.
    const follow = () => supervisor.send(session.id, { text }, undefined, { prompt: text, noteKey: session.id });
    if (when === "after") await bind();
    await follow();
    if (when === "before") await bind();
    await waitFor(() => registry.getGoal(session.id)?.promptRevision === 2);
    const capture = t.mock.method(registry, "captureAcceptedPrompt");

    registry.applyHook({
      agent: "claude", event: "UserPromptSubmit", sessionId: conversation, cwd: START.cwd,
      transcriptPath: null, env: {}, prompt: text,
    } as HookEvent);
    assert.equal(capture.mock.callCount(), 0, "the follow-up's echo answered skip");
    assert.equal(registry.getGoal(session.id)?.promptRevision, 2);
    assert.equal(registry.getGoal(session.id)?.prompt, text);
  });
}

test("an in-flight launch-window follow-up echoed before its acknowledgement opens one revision", async (t) => {
  const handle = fakeHandle();
  let acknowledge!: () => void;
  const held = new Promise<void>((resolve) => (acknowledge = resolve));
  handle.send = async (turn) => {
    handle.sent.push(turn);
    await held;
    return "started";
  };
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start(START);
  const conversation = "agent-launch-window-early-echo";
  const text = "a launch-window follow-up whose echo beats its acknowledgement";
  // Registered under the session id, because the conversation has not bound yet.
  const sending = supervisor.send(session.id, { text }, undefined, { prompt: text, noteKey: session.id });
  await waitFor(() => handle.sent.length === 1);

  // The conversation binds while the send is still in flight, which re-keys the follow-up
  // and records the launch prompt as revision one.
  handle.push({ kind: "bound", agentSessionId: conversation, transcriptPath: null, modelId: null, pid: null });
  await waitFor(() => registry.getGoal(session.id)?.promptRevision === 1);
  const capture = t.mock.method(registry, "captureAcceptedPrompt");

  // The agent reports the follow-up before the driver's acknowledgement resolves.
  registry.applyHook({
    agent: "claude", event: "UserPromptSubmit", sessionId: conversation, cwd: START.cwd,
    transcriptPath: null, env: {}, prompt: text,
  } as HookEvent);
  assert.equal(registry.getGoal(session.id)?.promptRevision, 2, "the hook door captured it");

  acknowledge();
  await sending;
  assert.equal(capture.mock.callCount(), 1, "the acknowledgement saw the hook's capture and did not repeat it");
  assert.equal(registry.getGoal(session.id)?.promptRevision, 2);
  assert.equal(registry.getGoal(session.id)?.prompt, text);
});

test("a launch-window acknowledgement survives the first binding race", async () => {
  const handle = fakeHandle();
  let acknowledge!: () => void;
  const held = new Promise<void>((resolve) => (acknowledge = resolve));
  handle.send = async (turn) => {
    handle.sent.push(turn);
    await held;
    return "started";
  };
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    const sending = supervisor.send(
      session.id,
      { text: "accepted across the binding race" },
      undefined,
      { prompt: "accepted across the binding race", noteKey: session.id },
    );
    await waitFor(() => handle.sent.length === 1);

    handle.push({
      kind: "bound",
      agentSessionId: "agent-bound-during-acknowledgement",
      transcriptPath: null,
      modelId: null,
      pid: null,
    });
    await waitFor(
      () => registry.getSession(session.id)?.agentSessionId
        === "agent-bound-during-acknowledgement",
    );
    acknowledge();
    await sending;

    assert.equal(registry.getGoal(session.id)?.prompt, "accepted across the binding race");
    assert.equal(registry.getGoal(session.id)?.promptRevision, 2);
    assert.equal(registry.getGoal(session.id)?.noteKey, "agent-bound-during-acknowledgement");
  } finally {
    fake.restore();
  }
});

test("a clear before the first binding discards the replaced conversation's Goal", async () => {
  const handle = fakeHandle();
  handle.clearContext = async () => {
    handle.push({
      kind: "bound",
      agentSessionId: "agent-cleared-before-first-bind",
      transcriptPath: null,
      modelId: null,
      pid: null,
      cleared: true,
    });
  };
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);

    assert.equal(await supervisor.clearContext(session.id), true);
    await waitFor(
      () => registry.getSession(session.id)?.agentSessionId === "agent-cleared-before-first-bind",
    );
    assert.equal(registry.getGoal(session.id), null, "the discarded launch prompt stayed discarded");

    await supervisor.send(
      session.id,
      { text: "objective for the replacement" },
      undefined,
      {
        prompt: "objective for the replacement",
        noteKey: "agent-cleared-before-first-bind",
      },
    );
    assert.equal(registry.getGoal(session.id)?.prompt, "objective for the replacement");
    assert.equal(registry.getGoal(session.id)?.promptRevision, 1);
  } finally {
    fake.restore();
  }
});

test("a completed turn preserves durability while an accepted follow-up remains", async () => {
  const handle = fakeHandle();
  const intermediateUsage = {
    input: 12,
    output: 3,
    cacheRead: 4,
    cacheWrite: 0,
    modelId: "claude-test",
    costUsd: null,
  };
  handle.send = async (turn) => {
    handle.sent.push(turn);
    return "queued";
  };
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const observedCompletions: SdkEvent[] = [];
    const applyDriverEvent = registry.applyDriverEvent.bind(registry);
    registry.applyDriverEvent = (id, event, options) => {
      if (event.kind === "turn_done") observedCompletions.push(event);
      applyDriverEvent(id, event, options);
    };
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);

    handle.push({ kind: "state", state: "working", activity: null });
    await waitFor(() => registry.getSession(session.id)?.state === "working");
    assert.equal(await supervisor.send(session.id, { text: "follow up" }), "queued");
    handle.push({ kind: "turn_done", usage: intermediateUsage });
    await drain();
    assert.equal(getSdkSession(session.id)?.turnInProgress, true);
    assert.equal(registry.getSession(session.id)?.state, "working");
    assert.deepEqual(
      observedCompletions.map((event) => event.kind === "turn_done" && event.usage),
      [intermediateUsage],
      "the intermediate completion reaches every non-idle registry projection",
    );

    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
    assert.equal(registry.getSession(session.id)?.state, "idle");
  } finally {
    fake.restore();
  }
});

test("a follow-up is durably recoverable before the driver can accept it", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);

    handle.send = async (turn) => {
      assert.equal(supervisor.hasOutstandingTurn(session.id), true, "acceptance is still pending");
      handle.sent.push(turn);
      assert.equal(
        getSdkSession(session.id)?.turnInProgress,
        true,
        "SQLite is marked before the vendor boundary",
      );
      return "started";
    };

    assert.equal(await supervisor.send(session.id, { text: "follow up" }), "started");
    assert.equal(supervisor.hasOutstandingTurn(session.id), true, "accepted before the working event");
    assert.deepEqual(handle.sent, [{ text: "follow up" }]);
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => !supervisor.hasOutstandingTurn(session.id));
  } finally {
    fake.restore();
  }
});

async function pendingSend(t: import("node:test").TestContext) {
  const handle = fakeHandle();
  t.after(withFakeDriver(async () => handle).restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  const { id } = await supervisor.start(START);
  handle.push({ kind: "turn_done", usage: null });
  await waitFor(() => !supervisor.hasOutstandingTurn(id));

  const accepting = deferred();
  const acknowledge = deferred();
  handle.send = async () => {
    accepting.resolve();
    await acknowledge.promise;
    return "started";
  };
  const sending = supervisor.send(id, { text: "follow up" });
  await accepting.promise;
  assert.equal(getSdkSession(id)?.turnInProgress, true);
  return { handle, supervisor, id, sending, acknowledge };
}

test("acceptance alone holds the SDK reservation and queues checkout after an early turn_done", async t => {
  const { handle, supervisor, id, sending, acknowledge } = await pendingSend(t);
  // The clean completion clears both the unfinished count and any capacity retry.
  handle.push({ kind: "turn_done", usage: null });
  await waitFor(() => getSdkSession(id)?.turnInProgress === false);
  assert.equal(supervisor.hasOutstandingTurn(id), true);
  const restore = t.mock.fn(async () => "restored");
  const checkout = supervisor.withIdleCheckout(id, restore);
  await drain();
  assert.equal(restore.mock.callCount(), 0);
  acknowledge.resolve();
  await sending;
  assert.equal(supervisor.hasOutstandingTurn(id), false);
  assert.equal(await checkout, "restored");
  assert.equal(restore.mock.callCount(), 1);
});

test("withIdleCheckout requested during SDK turn acceptance refuses restore until the turn finishes", async t => {
  const { handle, supervisor, id, sending, acknowledge } = await pendingSend(t);
  const restore = t.mock.fn(async () => "restored");
  const refused = assert.rejects(supervisor.withIdleCheckout(id, restore), {
    message: "Wait for the winning SDK turn to finish before retrying.",
  });
  // Checkout serializes behind the send and checks the reservation at its turn.
  await drain();
  assert.equal(restore.mock.callCount(), 0);
  acknowledge.resolve();
  await Promise.all([sending, refused]);
  assert.equal(restore.mock.callCount(), 0);

  handle.push({ kind: "turn_done", usage: null });
  await waitFor(() => getSdkSession(id)?.turnInProgress === false);
  assert.equal(await supervisor.withIdleCheckout(id, restore), "restored");
  assert.equal(restore.mock.callCount(), 1);
});

test("a queued send rechecks its target inside session serialization", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);

    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    handle.send = async (turn) => {
      handle.sent.push(turn);
      await firstHeld;
      return "started";
    };

    const first = supervisor.send(session.id, { text: "first" });
    await waitFor(() => handle.sent.length === 1);
    let targetChanged = false;
    const second = supervisor.send(
      session.id,
      { text: "stale workflow feedback" },
      () => targetChanged ? "conversation_changed" : null,
    );
    targetChanged = true;
    releaseFirst();

    assert.equal(await first, "started");
    await assert.rejects(second, /conversation_changed/);
    assert.deepEqual(handle.sent, [{ text: "first" }]);
  } finally {
    fake.restore();
  }
});

test("a prompt queued before mission completion cannot reach the concluded SDK driver", async (t) => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start(START);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  handle.send = async (turn) => { handle.sent.push(turn); await held; return "started"; };
  const first = supervisor.send(session.id, { text: "accepted work" });
  await waitFor(() => handle.sent.length === 1);
  const queued = supervisor.send(session.id, { text: "queued follow-up" });
  const rejected = assert.rejects(queued, /no live driver/);
  openTaskSessionClosure("queued-mission", session.id, Date.now(), Date.now() + 240_000);
  t.after(() => clearTaskSessionClosure("queued-mission"));
  release();
  await first;
  await rejected;
  assert.deepEqual(handle.sent, [{ text: "accepted work" }]);
  await supervisor.stop(session.id);
});

test("SDK startup releases drain ownership even when refused launch cleanup throws", async (t) => {
  const { LiveRunDraining } = await import("../src/server/live-run.ts");
  const refusal = new LiveRunDraining();
  let stateHome: string | undefined;
  const fake = withFakeDriver(async (options) => { stateHome = options.stateHome; throw refusal; });
  t.after(fake.restore);
  const originalRm = fs.rmSync;
  let cleanupThrew = false;
  const rm = t.mock.method(fs, "rmSync", (...args: Parameters<typeof originalRm>) => {
    if (args[0] === stateHome) {
      cleanupThrew = true;
      throw new Error("state home cleanup unavailable");
    }
    originalRm(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    rm.mock.restore();
    syncBuiltinESMExports();
    if (stateHome) originalRm(stateHome, { recursive: true, force: true });
  });
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  await assert.rejects(supervisor.start(START), error => error === refusal);
  assert.equal(cleanupThrew, true, "the refusal survived a real cleanup exception");
  assert.equal(supervisor.hasInFlightWork(), false);
});

test("idle-only delivery rolls back its durable reservation when the driver became busy", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
    handle.sendIfIdle = async () => {
      assert.equal(
        getSdkSession(session.id)?.turnInProgress,
        true,
        "the crash-recovery reservation crosses before the adapter check",
      );
      return null;
    };

    assert.equal(
      await supervisor.sendWhenIdle(session.id, { text: "do not steer" }),
      null,
    );
    assert.equal(getSdkSession(session.id)?.turnInProgress, false);
    assert.deepEqual(handle.sent, [], "the driver did not accept an idle-only turn");
  } finally {
    fake.restore();
  }
});

test("a busy idle-only send preserves driver work observed while it checks acceptance", async (t) => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start(START);
  t.after(() => supervisor.stop(session.id));
  handle.push({ kind: "turn_done", usage: null });
  await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
  handle.sendIfIdle = async () => {
    handle.push({ kind: "state", state: "working", activity: "turn already started" });
    await waitFor(() => registry.getSession(session.id)?.activity === "turn already started");
    return null;
  };

  assert.equal(await supervisor.sendWhenIdle(session.id, { text: "do not steer" }), null);
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  assert.equal(supervisor.hasInFlightWork(), true);
  handle.push({ kind: "turn_done", usage: null });
  await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
  assert.equal(supervisor.hasInFlightWork(), false);
});

// The other half of the contract the Claude driver broke. A driver that folds a follow-up
// into the running turn owes ONE completion for both messages, and says so by answering
// `steered`. If the supervisor kept its pessimistic reservation anyway, the single
// `turn_done` that ends that turn would leave a completion outstanding for ever: the card
// would never take a driver-sourced idle again (`deferIdle` stays true), the durable row
// would claim a restart owes this conversation a continuation it does not, and every human
// message would be released from the outbox with "the agent became busy before delivery"
// against a session that has been sitting idle for hours. That is exactly what shipped.
test("a steered follow-up leaves no completion outstanding once the turn ends", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.send = async (turn) => {
      handle.sent.push(turn);
      // Activity from the original turn during acceptance must not add a slot.
      handle.push({ kind: "state", state: "working", activity: "still on the original turn" });
      await drain();
      return "steered" as const;
    };

    assert.equal(
      await supervisor.send(session.id, { text: "and open a PR when it passes" }),
      "steered",
    );
    // One turn absorbed two messages, so one result ends it.
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);

    // The door the outbox knocks on. Before the fix this stayed shut for the session's life.
    assert.equal(
      await supervisor.sendWhenIdle(session.id, { text: "now that you are free" }),
      "started",
    );
    assert.deepEqual(handle.sent.map((t) => t.text), [
      "and open a PR when it passes",
      "now that you are free",
    ]);
  } finally {
    fake.restore();
  }
});

for (const observed of [true, false]) {
  test(`drain finishes when a ${observed ? "tracked" : "newly observed"} turn ends before its steer acknowledgement`, async (t) => {
    const handle = fakeHandle();
    const fake = withFakeDriver(async () => handle);
    t.after(fake.restore);
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    t.after(() => supervisor.stopAll());
    const session = await supervisor.start({ ...START, prompt: "" });
    const id = session.id;
    const signalWorking = async () => {
      handle.push({ kind: "state", state: "working", activity: null });
      await waitFor(() => registry.getSession(id)?.workCycle?.active === true);
    };
    if (observed) await signalWorking();
    handle.send = async () => {
      if (!observed) await signalWorking();
      handle.push({ kind: "turn_done", usage: null });
      await waitFor(() => registry.getSession(id)?.workCycle?.generation === 1);
      assert.equal(supervisor.hasInFlightWork(), true, "drain waits for the pending acknowledgement");
      return "steered";
    };

    assert.equal(await supervisor.send(id, { text: "add a follow-up" }), "steered");
    assert.equal(supervisor.hasInFlightWork(), false, "the acknowledgement does not resurrect the completed turn");
    assert.equal(getSdkSession(id)?.turnInProgress, false);
    assert.equal(registry.getSession(id)?.state, "idle");
    assert.equal(registry.getSession(id)?.workCycle?.generation, 1, "the idle projection does not count a second completion");
  });
}

// The durable half of the race above: an idle-only delivery accepted in the gap between a
// `result` and the first frame of a turn the CLI started for itself, which then absorbs it.
//
// The reservation this send makes is retired by that turn's single completion, because the
// turn was never counted separately - the pump only adopts an unobserved turn when nothing is
// outstanding and no send is in flight (`unfinishedTurns === 0 && !acceptingTurns.has(id)`),
// and this send has already made both false. So the sequence ends at zero rather than one,
// and the row does not claim a restart owes this conversation a continuation.
test("a delivery absorbed by a vendor-started turn is retired by that turn's completion", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);

    // Accepted: the CLI has begun a follow-up of its own but has not spoken, so the driver
    // has nothing to refuse on.
    assert.equal(
      await supervisor.sendWhenIdle(session.id, { text: "sent into the gap" }),
      "started",
    );
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === true);

    // That turn speaks - and must not be adopted as a SECOND outstanding turn on top of the
    // send's own reservation, or its one completion would leave the count at one for ever.
    handle.push({ kind: "state", state: "working", activity: null });
    handle.push({ kind: "turn_done", usage: null });

    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
    assert.equal(
      await supervisor.sendWhenIdle(session.id, { text: "still reachable" }),
      "started",
    );
  } finally {
    fake.restore();
  }
});

test("a rejected follow-up releases only its recovery reservation", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.send = async () => {
      assert.equal(
        getSdkSession(session.id)?.turnInProgress,
        true,
        "the attempted follow-up is durable while acceptance is pending",
      );
      throw new Error("driver rejected");
    };

    await assert.rejects(
      () => supervisor.send(session.id, { text: "follow up" }),
      /driver rejected/,
    );
    assert.equal(
      getSdkSession(session.id)?.turnInProgress,
      true,
      "the original accepted turn remains recoverable",
    );

    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);

    await assert.rejects(
      () => supervisor.send(session.id, { text: "try once more" }),
      /driver rejected/,
    );
    assert.equal(
      getSdkSession(session.id)?.turnInProgress,
      false,
      "a rejected send with no older work does not leave a false recovery latch",
    );
    assert.equal(supervisor.hasOutstandingTurn(session.id), false);
  } finally {
    fake.restore();
  }
});

test("a failed recovery write prevents the driver from accepting the turn", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
    openDb().exec(`
      CREATE TRIGGER reject_sdk_turn_reservation
      BEFORE UPDATE OF turn_in_progress ON sdk_sessions
      WHEN OLD.id = '${session.id}'
      BEGIN
        SELECT RAISE(FAIL, 'reservation refused');
      END;
    `);

    await assert.rejects(
      () => supervisor.send(session.id, { text: "must not be accepted" }),
      /reservation refused/,
    );
    assert.deepEqual(handle.sent, [], "the driver boundary is never crossed");
  } finally {
    openDb().exec("DROP TRIGGER IF EXISTS reject_sdk_turn_reservation");
    fake.restore();
  }
});


test("a driver we cannot take ownership of is stopped, not leaked", async () => {
  const first = fakeHandle();
  const second = fakeHandle();
  const handles = [first, second];
  const fake = withFakeDriver(async () => handles.shift()!);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    // A duplicate id is the only way `adopt` refuses, and it is the one that matters: two
    // handles believing they own one card would leave the loser pumping into a session it
    // does not drive.
    assert.throws(
      () =>
        supervisor.adopt({
          registration: { id: session.id, agent: "claude", name: "dup", cwd: "/wt/one" },
          handle: second,
          durable: { taskId: null, model: null, effort: null, turnInProgress: false },
        }),
      /already registered/,
    );
    await waitFor(() => second.stopped);
  } finally {
    fake.restore();
  }
});

test("an exit evicts the card through the ordinary sequence", async (t) => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  // Only `setTimeout`, so the eviction's 8s linger can be ticked rather than waited out.
  // `setImmediate` stays real, which is what `drain` below rides on - the event pump is
  // detached and none of this is synchronous.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const registry = new Registry();
    const removed: string[] = [];
    registry.subscribe((e: ServerEvent) => {
      if (e.type === "session_remove") removed.push(e.id);
    });
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({ kind: "exited", reason: "done", resumable: false });
    handle.end();
    await drain();

    assert.equal(registry.getSession(session.id)?.state, "exited");
    assert.equal(getSdkSession(session.id)?.status, "exited");
    // `session_remove` is the durable signal two subscribers settle state on, and it comes
    // from the shared eviction after a linger - never from a teardown of this class's own.
    assert.deepEqual(removed, []);
    t.mock.timers.tick(9_000);
    assert.deepEqual(removed, [session.id]);
    // Delivery to a session whose driver is gone REJECTS. "Delivered to nobody" is the
    // failure the acked send exists to remove.
    await assert.rejects(() => supervisor.send(session.id, { text: "hi" }), /no live driver/);
  } finally {
    fake.restore();
  }
});

test("restore preparation publishes only readable live rows with stable display identity", () => {
  const registry = new Registry();
  registry.upsertTask(mkTask({
    id: "task-prepared",
    title: "Current durable task title",
    repoRoot: "/repo/main",
    worktreePath: "/repo/main/.worktrees/task-prepared",
    sessionId: "sdk:prepared-live",
    status: "running",
  }));
  upsertSdkSession({
    id: "sdk:prepared-live",
    agent: "claude",
    agentSessionId: "agent-prepared-live",
    cwd: "/repo/main/.worktrees/task-prepared",
    taskId: "task-prepared",
    model: null,
    effort: null,
    permissionMode: null,
    status: "suspended",
    turnInProgress: false,
  }, 100);
  upsertSdkSession({
    id: "sdk:prepared-exited",
    agent: "claude",
    agentSessionId: "agent-prepared-exited",
    cwd: "/repo/main",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "exited",
    turnInProgress: false,
  }, 200);
  openDb().prepare(
    `INSERT INTO sdk_sessions (
       id, agent, agent_session_id, cwd, task_id, model, effort, permission_mode,
       status, turn_in_progress, display_name, created_at, updated_at
     ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, 0, NULL, ?, ?)`,
  ).run("sdk:prepared-future", "claude", "agent-future", "/repo/future", "paused-v2", 300, 300);

  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  assert.equal(supervisor.prepareRestore(), 1);
  assert.equal(supervisor.prepareRestore(), 1, "preparation is idempotent and does not republish");
  assert.deepEqual(registry.snapshot().restoringSessions, [{
    id: "sdk:prepared-live",
    agent: "claude",
    name: "Current durable task title",
    cwd: "/repo/main/.worktrees/task-prepared",
    repoRoot: "/repo/main",
    taskId: "task-prepared",
    taskTitle: "Current durable task title",
    createdAt: 100,
  }]);
});

test("shutdown joins an in-flight restore and never launches the next prepared row", async () => {
  for (const [id, createdAt] of [["sdk:shutdown-one", 100], ["sdk:shutdown-two", 200]] as const) {
    upsertSdkSession({
      id,
      agent: "claude",
      agentSessionId: `agent-${id}`,
      cwd: `/wt/${id}`,
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    }, createdAt);
  }
  const handle = fakeHandle();
  let releaseLaunch: ((value: Handle) => void) | null = null;
  const launchHeld = new Promise<Handle>((resolve) => {
    releaseLaunch = resolve;
  });
  const fake = withFakeDriver(() => launchHeld);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    assert.equal(supervisor.prepareRestore(), 2);
    const restoring = supervisor.restore();
    await waitFor(() => fake.calls.length === 1);

    const stopping = supervisor.stopAll(50);
    assert.equal(fake.calls.length, 1, "row two cannot launch after shutdown begins");
    releaseLaunch!(handle);
    await stopping;
    await restoring;

    assert.equal(fake.calls.length, 1);
    assert.equal(handle.stopped, true, "the in-flight handle is stopped before adoption");
    assert.deepEqual(registry.snapshot().restoringSessions, []);
    assert.equal(registry.getSession("sdk:shutdown-one"), undefined);
    assert.equal(registry.getSession("sdk:shutdown-two"), undefined);
  } finally {
    fake.restore();
  }
});

test("shutdown stays bounded while an in-flight restore owns late handle cleanup", async () => {
  upsertSdkSession(
    {
      id: "sdk:shutdown-deadline",
      agent: "claude",
      agentSessionId: "agent-shutdown-deadline",
      cwd: "/wt/shutdown-deadline",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    },
    100,
  );
  const handle = fakeHandle();
  let releaseLaunch: ((value: Handle) => void) | null = null;
  const launchHeld = new Promise<Handle>((resolve) => {
    releaseLaunch = resolve;
  });
  const fake = withFakeDriver(() => launchHeld);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    supervisor.prepareRestore();
    const restoring = supervisor.restore();
    await waitFor(() => fake.calls.length === 1);

    const stopping = supervisor.stopAll(20);
    const outcome = await Promise.race([
      stopping.then(() => "stopped" as const),
      new Promise<"deadline-missed">((resolve) =>
        setTimeout(() => resolve("deadline-missed"), 200),
      ),
    ]);
    releaseLaunch!(handle);
    await Promise.all([stopping, restoring]);

    assert.equal(outcome, "stopped", "a hung provider handshake cannot hold daemon shutdown");
    assert.equal(handle.stopped, true, "a handle arriving after the deadline is still cleaned");
    assert.deepEqual(registry.snapshot().restoringSessions, []);
    assert.equal(registry.getSession("sdk:shutdown-deadline"), undefined);
  } finally {
    fake.restore();
  }
});

for (const opening of ["accepted", "accepted past deadline", "empty", "deferred"] as const)
test("shutdown owns a fresh SDK launch already waiting on its provider: " + opening, async t => {
  const deadline = opening !== "accepted";
  const { LiveRun, liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  const run = new LiveRun();
  if (deadline) {
    t.mock.method(liveRun, "track", () => run.track());
    t.mock.method(liveRun, "assertCanStart", () => run.assertCanStart());
  }
  const id = "sdk:11111111-2222-4333-8444-555555555555";
  const handle = fakeHandle();
  let releaseLaunch: ((value: Handle) => void) | null = null;
  const launchHeld = new Promise<Handle>((resolve) => {
    releaseLaunch = resolve;
  });
  const fake = withFakeDriver(() => launchHeld);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const taskId = opening === "deferred" ? "deferred-shutdown" : null;
    if (taskId) {
      const { ResidentProfileRevisionSchema, residentLaunchInput } = await import("../src/shared/residents.ts");
      const residents = await import("../src/server/residents/store.ts");
      const settings = ResidentProfileRevisionSchema.parse({
        identity: { name: "Deferred shutdown" }, persona: { personaId: "p" }, execution: { agent: START.agent, model: "test-model" },
      });
      residents.createResidentProfile({ id: taskId, settings, at: 1 });
      residents.reserveResidentRun({ id: taskId, profileId: taskId, profileRevision: 1, taskId,
        launchRequestId: taskId, launchInput: residentLaunchInput("/repo", ""), repoSpelling: "/repo",
        persona: { personaId: "p", name: "P", guidanceMarkdown: "" }, runInstructions: "", at: 1 });
      openDb().prepare("UPDATE resident_runs SET handoff = ? WHERE id = ?").run(JSON.stringify({ scope: "replacement" }), taskId);
      registry.upsertTask(mkTask({ id: taskId, kind: "resident", status: "running", agent: START.agent }));
    }
    const starting = supervisor.start({ ...START, taskId, sessionId: id, prompt: opening === "empty" ? "" : START.prompt });
    await waitFor(() => fake.calls.length === 1);
    if (taskId) {
      assert.ok(fake.calls[0]?.deferResidentOpening);
      fake.calls[0].deferResidentOpening(START.prompt);
    }

    if (deadline) {
      await run.drainForShutdown(0);
      assert.ok(run.inFlight > 0);
      assert.throws(() => run.assertCanStart(), LiveRunDraining);
    }
    const stopping = supervisor.stopAll(200);
    releaseLaunch!(handle);
    await assert.rejects(starting, error => {
      if (opening === "empty" || opening === "deferred") return error instanceof LiveRunDraining;
      assert.ok(error instanceof Error && !(error instanceof LiveRunDraining), "accepted turn must not requeue");
      assert.match(error.message, /shutting down/);
      return true;
    });
    await stopping;

    assert.equal(handle.stopped, true);
    assert.equal(registry.getSession(id), undefined);
    assert.equal(getSdkSession(id), null);
  } finally {
    fake.restore();
  }
});

test("restore carries durable task attribution through session telemetry", async (t) => {
  const { setTelemetryConfig } = await import("../src/server/telemetry/config.ts");
  const { registerBuiltinTelemetry } = await import("../src/server/telemetry/service.ts");
  const { attachSessionTelemetry, observeUsageRecorded, resetSessionTelemetryForTesting } =
    await import("../src/server/telemetry/sessions.ts");
  registerBuiltinTelemetry();
  resetSessionTelemetryForTesting();
  assert.equal(setTelemetryConfig({ enabled: true }).ok, true);
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  const registry = new Registry();
  registry.upsertTask(mkTask({
    id: "task-restore-telemetry", kind: "ship", status: "running",
    sessionId: "sdk:restore-telemetry", extraRepos: [{
      repoRoot: "/repo/secondary", worktreePath: null, branch: null, provider: null,
      worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null,
    }],
  }));
  const detach = attachSessionTelemetry(registry);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    upsertSdkSession({
      id: "sdk:restore-telemetry", agent: "claude", agentSessionId: "restored-conversation",
      cwd: "/wt/restore-telemetry", taskId: "task-restore-telemetry", model: null,
      effort: null, permissionMode: null, status: "suspended", turnInProgress: false,
    });
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    await supervisor.restore();
    handle.push({ kind: "state", state: "working", activity: null });
    handle.push({ kind: "turn_done", usage: null });
    await drain();
    observeUsageRecorded({
      identity: "restored-usage", usageOrigin: "authoring", costBasis: "reported",
      modelId: "claude-sonnet-4-6", input: 1, output: 2, reasoningOutput: 0,
      cacheRead: 0, cacheWrite: 0, costUsd: 0.01, sessionId: "sdk:restore-telemetry",
    });
    handle.push({ kind: "exited", reason: "done", resumable: false });
    handle.end();
    await drain();
    t.mock.timers.tick(9_000);
    const rows = openDb().prepare("SELECT name, facts_json, refs_json FROM telemetry_journal").all();
    const events = rows.map((row) => ({
      name: row.name, facts: JSON.parse(String(row.facts_json)), refs: JSON.parse(String(row.refs_json)),
    })).filter((row) => row.refs.session_id === "sdk:restore-telemetry");
    for (const name of ["mission.session.started", "mission.session.segment.opened",
      "mission.session.turn.finished", "mission.usage.recorded", "mission.session.ended"]) {
      const found = events.filter((row) => row.name === name);
      assert.ok(found.length > 0, `${name} was captured`);
      assert.ok(found.every((row) => row.refs.task_id === "task-restore-telemetry"), `${name} retains the durable task`);
    }
    const started = events.find((row) => row.name === "mission.session.started")!;
    assert.equal(started.facts.origin, "restored");
    assert.equal(started.facts.task_kind, "ship");
    assert.equal(started.facts.repo_count, 2);
    assert.equal(events.find((row) => row.name === "mission.session.ended")?.facts.ended_while_work_open, true);
  } finally {
    handle.end();
    detach();
    fake.restore();
    setTelemetryConfig({ enabled: false });
    resetSessionTelemetryForTesting();
  }
});

test("restore reads the branch from the checkout, not the one the task started on", async () => {
  const fake = withFakeDriver(async () => fakeHandle());
  const registry = new Registry();
  const own = tempDir("restore-own-branch-");
  execFileSync("git", ["init", "-b", "fix/own-branch"], { cwd: own, stdio: "ignore" });
  const cases = { "own-branch": own, "gone-tree": "/wt/restore-branch-gone" };
  for (const [name, cwd] of Object.entries(cases)) {
    registry.upsertTask(mkTask({ id: name, status: "running", sessionId: `sdk:${name}`, repoRoot: cwd,
      worktreePath: cwd, branch: `harness/work-${name}` }));
    upsertSdkSession({ id: `sdk:${name}`, agent: "claude", agentSessionId: `conversation-${name}`, cwd, taskId: name,
      model: null, effort: null, permissionMode: null, status: "suspended", turnInProgress: false });
  }
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  try {
    await supervisor.restore();
    assert.equal(registry.getSession("sdk:own-branch")?.gitBranch, "fix/own-branch");
    assert.equal(registry.getSession("sdk:gone-tree")?.gitBranch, "harness/work-gone-tree", "nothing to read falls back to the record");
  } finally {
    await supervisor.stopAll();
    fake.restore();
  }
});

test("restore resumes the same conversation rather than starting a new one", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  const descriptor = {
    serverName: "mission-control",
    command: "/usr/bin/node",
    args: ["/mission/mcp.mjs"],
    env: { MISSION_CONTROL_URL: "http://127.0.0.1:7317" },
  };
  try {
    upsertSdkSession({
      id: "sdk:restore-1",
      agent: "claude",
      agentSessionId: "agent-42",
      cwd: "/wt/one",
      taskId: null,
      model: "m",
      effort: "high",
      permissionMode: "auto",
      status: "running",
      turnInProgress: false,
    });
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, { ...MISSION_TEST_MCP_DEPS,
      missionMcpDescriptor: async () => descriptor,
    });
    await supervisor.restore();

    assert.equal(fake.calls.length, 1);
    // The identity is what makes this a continuation: the note, queue, goal and work
    // episode are all keyed on it, and a fresh id would strand every one of them.
    assert.equal(fake.calls[0]!.resume, "agent-42");
    // And no prompt, or the agent starts its task over on top of what it already did.
    assert.equal(fake.calls[0]!.prompt, "");
    assert.equal(fake.calls[0]!.model, "m");
    assert.equal(fake.calls[0]!.effort, "high");
    assert.deepEqual(fake.calls[0]!.mcp, {
      ...descriptor,
      env: {
        ...descriptor.env,
        MISSION_SESSION_ID: "sdk:restore-1",
        MISSION_SCOUT_SESSION_LOCATOR: sessionScoutCredentialLocator("sdk:restore-1"),
      },
    });
    assert.ok(registry.getSession("sdk:restore-1"), "the card is back before the first sweep");
    assert.deepEqual(
      registry.snapshot().restoringSessions,
      [],
      "the real stable id retires its provisional projection after registration",
    );
    assert.equal(
      registry.getSession("sdk:restore-1")?.agentSessionId,
      "agent-42",
      "the first restored frame keeps the durable note key instead of publishing a false conversation change",
    );
    // The row keeps the id it is being picked up from - it must not be blanked to `null`
    // and then re-learned, or a crash in that window loses the only thing a resume needs.
    assert.equal(getSdkSession("sdk:restore-1")?.agentSessionId, "agent-42");
    assert.deepEqual(handle.sent, [], "an idle restored session receives no unsolicited turn");

    handle.push({
      kind: "bound",
      agentSessionId: "agent-42",
      transcriptPath: null,
      modelId: "m",
      pid: null,
    });
    await waitFor(() => registry.getSession("sdk:restore-1")?.stateConfirmed === true);
    const restored = registry.getSession("sdk:restore-1")!;
    assert.equal(restored.state, "idle", "binding confirms the durable idle projection");
    assert.equal(reportBucket(restored), "idle");
    assert.deepEqual(stateDisplay(restored), { label: "idle", tone: "idle" });
    assert.deepEqual(handle.sent, [], "binding an idle restore still sends no turn");
  } finally {
    fake.restore();
  }
});

test("restore preserves a managed Pipeline task's launch-scoped MCP identity", async (t) => {
  const handle = fakeHandle();
  const registry = new Registry();
  let launchAuthorityObserved = false;
  let callerCredential = "";
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = withFakeDriver(async () => {
    assert.deepEqual(registry.managedPipelineLaunch("sdk:restore-pipeline"), {
      taskId: "task-restore-pipeline",
      sessionId: "sdk:restore-pipeline",
      cwd: "/repo/restore-pipeline",
    });
    launchAuthorityObserved = true;
    return handle;
  });
  const descriptor = {
    serverName: "mission-control",
    command: "/usr/bin/node",
    args: ["/mission/mcp.mjs"],
    env: { MISSION_CONTROL_URL: "http://127.0.0.1:7317" },
  };
  try {
    upsertSdkSession({
      id: "sdk:restore-pipeline",
      agent: "claude",
      agentSessionId: "agent-restore-pipeline",
      cwd: "/repo/restore-pipeline",
      taskId: "task-restore-pipeline",
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    });
    registry.upsertTask(mkTask({
      id: "task-restore-pipeline",
      kind: "pipeline",
      status: "running",
      repoRoot: "/repo/restore-pipeline",
      sessionId: "sdk:restore-pipeline",
      pipelineRun: {
        provider: "ai-conductor",
        repoRoot: "/repo/restore-pipeline",
        slug: "restore-pipeline",
      },
    }));
    const supervisor = new SdkSupervisor(registry, { ...MISSION_TEST_MCP_DEPS,
      missionMcpDescriptor: async () => descriptor,
      verifyMissionMcpTools: async (tools, scoped) => {
        // The operator input check is separate from the Pipeline reporting check.
        if (tools.includes("request_input")) {
          assert.deepEqual(tools, ["request_input", "request_plan_decisions"]);
          return { ok: true };
        }
        assert.deepEqual(tools, ["adopt_pipeline_run", "report_pipeline_workspace"]);
        callerCredential = pipelineCredentialFromDescriptor(scoped);
        assert.match(callerCredential, /^[A-Za-z0-9_-]{43}$/);
        return { ok: true };
      },
    });

    await supervisor.restore();

    assert.deepEqual(fake.calls[0]?.mcp, {
      ...descriptor,
      args: [...descriptor.args],
      env: {
        ...descriptor.env,
        [PIPELINE_CALLER_CREDENTIAL_FILE_ENV]:
          fake.calls[0]!.mcp!.env[PIPELINE_CALLER_CREDENTIAL_FILE_ENV]!,
        MISSION_SESSION_ID: "sdk:restore-pipeline",
        MISSION_SCOUT_SESSION_LOCATOR: sessionScoutCredentialLocator("sdk:restore-pipeline"),
      },
    });
    assert.equal(launchAuthorityObserved, true);
    assert.equal(registry.getSession("sdk:restore-pipeline")?.pipeline, null);
    assert.equal(registry.managedPipelineLaunch("sdk:restore-pipeline"), null);
    assert.deepEqual(registry.managedPipelineCaller(callerCredential), {
      taskId: "task-restore-pipeline",
      sessionId: "sdk:restore-pipeline",
      cwd: "/repo/restore-pipeline",
      expiresAt: registry.managedPipelineCaller(callerCredential)!.expiresAt,
    });
    handle.push({ kind: "exited", reason: "done", resumable: false });
    handle.end();
    await drain();
    t.mock.timers.tick(9_000);
    assert.equal(registry.managedPipelineCaller(callerCredential), null);
  } finally {
    fake.restore();
  }
});

test("a failed managed Pipeline restore revokes its launch capability", async () => {
  const registry = new Registry();
  let callerCredential = "";
  const fake = withFakeDriver(async (options) => {
    callerCredential = pipelineCredentialFromDescriptor(options.mcp);
    assert.match(callerCredential, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(registry.managedPipelineCaller(callerCredential), {
      taskId: "task-restore-pipeline-failed",
      sessionId: "sdk:restore-pipeline-failed",
      cwd: "/repo/restore-pipeline-failed",
      expiresAt: registry.managedPipelineCaller(callerCredential)!.expiresAt,
    });
    throw new Error("the managed Pipeline resume failed");
  });
  try {
    upsertSdkSession({
      id: "sdk:restore-pipeline-failed",
      agent: "claude",
      agentSessionId: "agent-restore-pipeline-failed",
      cwd: "/repo/restore-pipeline-failed",
      taskId: "task-restore-pipeline-failed",
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    });
    registry.upsertTask(mkTask({
      id: "task-restore-pipeline-failed",
      kind: "pipeline",
      status: "running",
      repoRoot: "/repo/restore-pipeline-failed",
      sessionId: "sdk:restore-pipeline-failed",
      pipelineRun: {
        provider: "ai-conductor",
        repoRoot: "/repo/restore-pipeline-failed",
        slug: "restore-pipeline-failed",
      },
    }));
    const supervisor = new SdkSupervisor(registry, { ...MISSION_TEST_MCP_DEPS,
      missionMcpDescriptor: async () => ({
        serverName: "mission-control",
        command: "/usr/bin/node",
        args: ["/mission/mcp.mjs"],
        env: {},
      }),
      verifyMissionMcpTools: async () => ({ ok: true }),
    });

    await supervisor.restore();

    assert.equal(registry.managedPipelineCaller(callerCredential), null);
  } finally {
    fake.restore();
  }
});

/** One Claude row to resume, and what the restore made of it. */
async function restoreDecisionRow(
  t: import("node:test").TestContext,
  mode: string,
  deps: ConstructorParameters<typeof SdkSupervisor>[1],
) {
  const id = `sdk:resume-decisions-${mode}`;
  upsertSdkSession({
    id,
    agent: "claude",
    agentSessionId: `agent-decisions-${mode}`,
    cwd: `/repo/resume-decisions-${mode}`,
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  let stateHome: string | undefined;
  const logged: string[] = [];
  const log = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  const error = t.mock.method(console, "error", log);
  const warn = t.mock.method(console, "warn", log);
  const fake = withFakeDriver(async () => assert.fail("the driver must not launch"));
  const registry = new Registry();
  const descriptor = deps?.missionMcpDescriptor;
  try {
    await new SdkSupervisor(registry, {
      ...deps,
      missionMcpDescriptor: async (cwd?: string, home?: string) => {
        stateHome = home;
        return descriptor ? descriptor(cwd, home) : null;
      },
    }).restore();
  } finally {
    fake.restore();
    error.mock.restore();
    warn.mock.restore();
  }
  assert.equal(fake.calls.length, 0, `${mode}: no session was launched`);
  assert.ok(stateHome, `${mode}: the resume minted a state home for the check`);
  assert.equal(existsSync(stateHome!), false, `${mode}: and removed it`);
  return { id, registry, logged };
}

const MISSION_DESCRIPTOR = { serverName: "mission-control", command: "/usr/bin/node", args: ["/m.mjs"], env: {} };

for (const [published, missing] of [
  ["request_input", "request_plan_decisions"],
  ["request_plan_decisions", "request_input"],
] as const) {
  test(`SDK restore fails when the bundle publishes only ${published} and misses ${missing}`, async (t) => {
    const path = writeMcpFixture(join(home, `restore-only-${published}.mjs`), [published]);
    const { id, registry, logged } = await restoreDecisionRow(t, missing, {
      missionMcpDescriptor: async () => ({ ...MISSION_DESCRIPTOR, command: process.execPath, args: [path] }),
    });
    assert.equal(getSdkSession(id)?.status, "failed");
    assert.equal(registry.getSession(id)?.state, "exited");
    const refusal = logged.find((line) => line.includes(`could not resume ${id}`));
    assert.match(refusal ?? "", new RegExp(`does not publish ${missing}`));
  });
}

test("SDK restore defers when the operator input tools cannot be confirmed", async (t) => {
  // Not a verdict on the session, so not terminal: a bundle mid-rebuild, a handshake that
  // timed out under a loaded boot, or no server resolved yet. Failing the row would lose a
  // conversation a later restore could resume, so it stays live (`suspended`), unregistered,
  // and the reason is reported.
  const cases: { mode: string; deps: ConstructorParameters<typeof SdkSupervisor>[1]; reason: RegExp }[] = [
    { mode: "no-server", deps: {}, reason: /its MCP server could not be resolved for the resume - rebuild with: npm run build/ },
    {
      mode: "unbuilt",
      deps: {
        missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
        verifyMissionMcpTools: async () => ({ ok: false as const, cause: "unbuilt" as const, reason: "the MCP server is not built" }),
      },
      reason: /the MCP server is not built/,
    },
    {
      mode: "unreachable",
      deps: {
        missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
        verifyMissionMcpTools: async () => ({ ok: false as const, cause: "unreachable" as const, reason: "the handshake timed out" }),
      },
      reason: /the handshake timed out/,
    },
    {
      mode: "throws",
      deps: {
        missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
        verifyMissionMcpTools: async () => {
          throw new Error("the MCP handshake crashed");
        },
      },
      reason: /its MCP server could not be checked: the MCP handshake crashed/,
    },
  ];
  for (const { mode, deps, reason } of cases) {
    const { id, registry, logged } = await restoreDecisionRow(t, mode, deps);
    assert.equal(getSdkSession(id)?.status, "suspended", `${mode}: kept live for the next restore`);
    assert.equal(registry.getSession(id), undefined, `${mode}: not registered, so not evicted`);
    const deferred = logged.find((line) => line.includes(`left ${id} suspended for the next restore`));
    assert.ok(deferred, `${mode}: the deferral is reported`);
    assert.match(deferred!, reason, mode);
  }
});

test("Codex restore preserves the saved session when effective configuration cannot be read", async (t) => {
  const { ScriptedServer } = await import("./helpers/resident-sdk-fakes.ts");
  const { codexSdkSpec } = await import("../src/server/harness/codex/sdk.ts");
  const server = new ScriptedServer({ initialize: () => ({}) });
  const driver = codexSdkSpec({ connect: async () => server });
  const previous = HARNESSES.codex.sdk;
  HARNESSES.codex.sdk = driver;
  t.after(() => { HARNESSES.codex.sdk = previous; });

  const id = "sdk:codex-config-deferred";
  upsertSdkSession({
    id, agent: "codex", agentSessionId: "codex-config-deferred", cwd: "/repo/config-deferred",
    taskId: null, model: null, effort: null, permissionMode: null, status: "running", turnInProgress: false,
  });
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, {
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpTools: async () => ({ ok: true }),
  });
  await supervisor.restore();
  assert.equal(server.calls("config/read").length, 1);
  assert.equal(server.calls("thread/resume").length, 0);
  assert.equal(getSdkSession(id)?.status, "suspended");
  assert.deepEqual({ ...openDb().prepare("SELECT resume_deferrals FROM sdk_sessions WHERE id = ?").get(id) }, { resume_deferrals: 1 });
  assert.equal(registry.getSession(id), undefined);
});

test("a deferral that never clears is refused visibly after a bounded number of restores", async (t) => {
  // A bundle that is never built would otherwise defer the row on every restart, with no card
  // and no reason anywhere but a log. Past the bound it takes the ordinary refusal: the row is
  // failed, a card is registered and evicted with the reason, and the task can settle.
  const id = "sdk:resume-decisions-bounded";
  upsertSdkSession({
    id,
    agent: "claude",
    agentSessionId: "agent-decisions-bounded",
    cwd: "/repo/resume-decisions-bounded",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  const deps = {
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpTools: async () => ({ ok: false as const, cause: "unbuilt" as const, reason: "the MCP server is not built" }),
  };
  const logged: string[] = [];
  const log = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  const error = t.mock.method(console, "error", log);
  const warn = t.mock.method(console, "warn", log);
  const fake = withFakeDriver(async () => assert.fail("the driver must not launch"));
  let last = new Registry();
  try {
    for (let restore = 1; restore <= MAX_RESUME_DEFERRALS; restore++) {
      last = new Registry();
      await new SdkSupervisor(last, deps).restore();
      if (restore < MAX_RESUME_DEFERRALS) {
        assert.equal(getSdkSession(id)?.status, "suspended", `restore ${restore} defers`);
        assert.equal(last.getSession(id), undefined, `restore ${restore} registers nothing`);
      }
    }
  } finally {
    fake.restore();
    error.mock.restore();
    warn.mock.restore();
  }
  assert.equal(fake.calls.length, 0, "nothing was ever launched");
  assert.equal(getSdkSession(id)?.status, "failed", "the bounded restore is refused, not deferred again");
  assert.equal(last.getSession(id)?.state, "exited", "with a card, evicted the ordinary way");
  assert.ok(logged.some((line) => line.includes(`left ${id} suspended for the next restore (1 of ${MAX_RESUME_DEFERRALS})`)));
  const refusal = logged.find((line) => line.includes(`could not resume ${id}`) && line.includes(`after ${MAX_RESUME_DEFERRALS} restores`));
  assert.ok(refusal, "the refusal says why, and how long it waited");
  assert.match(refusal!, /the MCP server is not built/);
});

test("a deferral interrupted by shutdown is not counted toward the bound", async () => {
  // A daemon restarted again and again during boot is exactly when a handshake is slow or the
  // bundle is mid-rebuild. Those interrupted restores must not spend the bound: after any number
  // of them, the row still gets its full allowance of calm deferrals.
  const id = "sdk:resume-decisions-shutdown";
  upsertSdkSession({
    id,
    agent: "claude",
    agentSessionId: "agent-decisions-shutdown",
    cwd: "/repo/resume-decisions-shutdown",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  const fake = withFakeDriver(async () => assert.fail("a deferred restore must not launch"));
  try {
    for (let restore = 0; restore < MAX_RESUME_DEFERRALS; restore++) {
      let supervisor: InstanceType<typeof SdkSupervisor> | null = null;
      supervisor = new SdkSupervisor(new Registry(), {
        missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
        // The daemon is told to stop while the check is still running, and the check then
        // comes back without an answer - a handshake cut short by the shutdown.
        verifyMissionMcpTools: async () => {
          // Not awaited: stopAll waits for the restore this very check is part of.
          void supervisor!.stopAll(50);
          return { ok: false as const, cause: "unreachable" as const, reason: "the handshake was cut short" };
        },
      });
      await supervisor.restore();
      assert.equal(getSdkSession(id)?.status, "suspended", `interrupted restore ${restore + 1} leaves the row live`);
    }
    // Every calm deferral short of the bound still defers: none of the allowance was spent.
    for (let restore = 1; restore < MAX_RESUME_DEFERRALS; restore++) {
      await new SdkSupervisor(new Registry(), {
        missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
        verifyMissionMcpTools: async () => ({ ok: false as const, cause: "unreachable" as const, reason: "the handshake timed out" }),
      }).restore();
      assert.equal(getSdkSession(id)?.status, "suspended", `calm deferral ${restore} still defers`);
    }
  } finally {
    fake.restore();
  }
});

test("live expiry before a restore launches does not spend its last allowed deferral", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const id = "sdk:resume-live-drain";
  upsertSdkSession({
    id, agent: "claude", agentSessionId: "agent-live-drain", cwd: "/repo/live-drain", taskId: null,
    model: null, effort: null, permissionMode: null, status: "suspended", turnInProgress: true,
  });
  openDb().prepare("UPDATE sdk_sessions SET resume_deferrals = ? WHERE id = ?").run(MAX_RESUME_DEFERRALS - 1, id);
  const fake = withFakeDriver(async () => assert.fail("the restore must not launch during drain"));
  t.after(fake.restore);
  const registry = new Registry();
  await new SdkSupervisor(registry, {
    ...MISSION_TEST_MCP_DEPS,
    verifyMissionMcpTools: async () => {
      admitting = false;
      return MISSION_TEST_MCP_DEPS.verifyMissionMcpTools();
    },
  }).restore();
  assert.equal(admitting, false, "the restore reached its asynchronous preparation");
  assert.equal(fake.calls.length, 0);
  assert.equal(getSdkSession(id)?.status, "suspended");
  assert.equal(getSdkSession(id)?.turnInProgress, true);
  assert.equal(openDb().prepare("SELECT resume_deferrals FROM sdk_sessions WHERE id = ?").get(id)?.resume_deferrals,
    MAX_RESUME_DEFERRALS - 1);
});

test("a driver that resumes an active turn keeps drain open before its first working event", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const id = "sdk:resume-active-at-drain";
  upsertSdkSession({
    id, agent: "claude", agentSessionId: "native-active-at-drain", cwd: "/repo/active-at-drain", taskId: null,
    model: null, effort: null, permissionMode: null, status: "suspended", turnInProgress: true,
  });
  const handle = Object.assign(fakeHandle(), { hasActiveTurn: true });
  const fake = withFakeDriver(async () => {
    admitting = false;
    return handle;
  });
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  await supervisor.restore();
  assert.equal(supervisor.handleFor(id), handle);
  assert.equal(supervisor.hasInFlightWork(), true);
  assert.deepEqual(handle.sent, []);
  handle.push({ kind: "state", state: "working", activity: null });
  handle.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(getSdkSession(id)?.turnInProgress, false);
  assert.equal(supervisor.hasInFlightWork(), false, "one completion settles the adopted turn");
});

test("a resume that goes through starts the count of deferrals over", async (t) => {
  // Deferral counting for an ordinary SDK session. With `managed-session-completion` on (the
  // default), the confirmed resume enrolls the session, and the simulated restart below would
  // leave it in Session history instead of deferring it, which sdk-unexpected-end.test.ts covers.
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  overrideFeatureFlag(t, "managed-session-completion", false);
  const id = "sdk:resume-decisions-reset";
  upsertSdkSession({
    id,
    agent: "claude",
    agentSessionId: "agent-decisions-reset",
    cwd: "/repo/resume-decisions-reset",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  const defer = {
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpTools: async () => ({ ok: false as const, cause: "unreachable" as const, reason: "the handshake timed out" }),
  };
  const refused = withFakeDriver(async () => assert.fail("a deferred restore must not launch"));
  try {
    for (let restore = 1; restore < MAX_RESUME_DEFERRALS; restore++) await new SdkSupervisor(new Registry(), defer).restore();
  } finally {
    refused.restore();
  }
  assert.equal(getSdkSession(id)?.status, "suspended", "one deferral short of the bound");

  const handle = fakeHandle();
  const launched = withFakeDriver(async () => handle);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  try {
    await supervisor.restore();
    assert.ok(launched.calls.some((call) => call.resume === "agent-decisions-reset"), "the confirmed restore resumes it");
  } finally {
    launched.restore();
    await supervisor.stopAll();
  }
  upsertSdkSession({
    id,
    agent: "claude",
    agentSessionId: "agent-decisions-reset",
    cwd: "/repo/resume-decisions-reset",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });

  // A fresh run of trouble gets the full bound again, not the remainder of the last one.
  const again = withFakeDriver(async () => assert.fail("a deferred restore must not launch"));
  try {
    await new SdkSupervisor(new Registry(), defer).restore();
  } finally {
    again.restore();
  }
  assert.equal(getSdkSession(id)?.status, "suspended", "deferred, not refused: the count started over");
});

test("a deferred session is resumed by the next restore once its decision tool is confirmed", async () => {
  const id = "sdk:resume-decisions-deferred-then-ok";
  upsertSdkSession({
    id,
    agent: "claude",
    agentSessionId: "agent-decisions-deferred-then-ok",
    cwd: "/repo/resume-decisions-deferred-then-ok",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  const first = withFakeDriver(async () => assert.fail("the first restore must not launch"));
  try {
    await new SdkSupervisor(new Registry(), {
      missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
      verifyMissionMcpTools: async () => ({ ok: false as const, cause: "unreachable" as const, reason: "the handshake timed out" }),
    }).restore();
  } finally {
    first.restore();
  }
  assert.equal(getSdkSession(id)?.status, "suspended");

  const handle = fakeHandle();
  const second = withFakeDriver(async () => handle);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  try {
    await supervisor.restore();
    const relaunch = second.calls.find((call) => call.resume === "agent-decisions-deferred-then-ok");
    assert.ok(relaunch, "the next restore resumed the same conversation");
  } finally {
    second.restore();
    await supervisor.stopAll();
  }
});

test("restore refuses a managed Pipeline host without a current adoption tool", async () => {
  for (const mode of ["missing", "stale"] as const) {
    const id = `sdk:restore-pipeline-${mode}`;
    const taskId = `task-restore-pipeline-${mode}`;
    upsertSdkSession({
      id,
      agent: "claude",
      agentSessionId: `agent-${mode}`,
      cwd: `/repo/restore-pipeline-${mode}`,
      taskId,
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    });
    const registry = new Registry();
    registry.upsertTask(mkTask({
      id: taskId,
      kind: "pipeline",
      status: "running",
      repoRoot: `/repo/restore-pipeline-${mode}`,
      sessionId: id,
      pipelineRun: {
        provider: "ai-conductor",
        repoRoot: `/repo/restore-pipeline-${mode}`,
        slug: `restore-pipeline-${mode}`,
      },
    }));
    const fake = withFakeDriver(async () => assert.fail("the driver must not launch"));
    try {
      const supervisor = new SdkSupervisor(registry, { ...MISSION_TEST_MCP_DEPS,
        missionMcpDescriptor: async () => mode === "missing"
          ? null
          : {
              serverName: "mission-control",
              command: "/usr/bin/node",
              args: ["/mission/mcp.mjs"],
              env: {},
            },
        verifyMissionMcpTools: async () => ({
          ok: false,
          reason: "the built bundle does not publish adopt_pipeline_run",
        }),
      });

      await supervisor.restore();

      assert.equal(fake.calls.length, 0, mode);
      assert.equal(getSdkSession(id)?.status, "failed", mode);
      assert.equal(registry.getSession(id)?.state, "exited", mode);
    } finally {
      fake.restore();
    }
  }
});

test("restore automatically continues an interrupted turn without replaying its intent", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    upsertSdkSession({
      id: "sdk:continue-1",
      agent: "claude",
      agentSessionId: "agent-interrupted",
      cwd: "/wt/continue",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "suspended",
      turnInProgress: true,
    });

    const registry = new Registry();
    await new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS).restore();

    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.resume, "agent-interrupted");
    assert.equal(fake.calls[0]?.prompt, "", "the original task prompt is never replayed");
    assert.equal(handle.sent.length, 1);
    assert.match(handle.sent[0]?.text ?? "", /previous turn was still in progress/i);
    assert.match(handle.sent[0]?.text ?? "", /do not repeat completed work/i);
    assert.equal(getSdkSession("sdk:continue-1")?.turnInProgress, true);
    // Authorship, written down at delivery. This send passes no `acceptedGoal`, so the send
    // door itself never seeds a Goal from it - but the agent echoes the text back through its
    // prompt hook moments later, and the only thing that can tell that echo from something
    // the operator typed is this record. Unrecorded, the continuation became the session's
    // ask and was frozen onto the next workflow run as "Original user goal".
    assert.equal(
      originOf("sdk:continue-1", handle.sent[0]?.text ?? ""),
      "harness",
      "the restart continuation must be recorded as the daemon's own turn",
    );
    assert.equal(
      registry.getGoal("sdk:continue-1"),
      null,
      "and it must not have seeded a Goal on the way through",
    );

    handle.push({
      kind: "bound",
      agentSessionId: "agent-interrupted",
      transcriptPath: null,
      modelId: null,
      pid: null,
    });
    await waitFor(() => registry.getSession("sdk:continue-1")?.stateConfirmed === true);
    const restored = registry.getSession("sdk:continue-1")!;
    assert.equal(restored.state, "starting", "an interrupted restore remains active at bind");
    assert.equal(reportBucket(restored), "working");
    assert.deepEqual(stateDisplay(restored), { label: "starting", tone: "working" });

    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession("sdk:continue-1")?.turnInProgress === false);
  } finally {
    fake.restore();
  }
});

test("the continuation's authorship is on file before the send resolves", async () => {
  // The race the reviewer found, pinned at the one place it can be observed. The driver takes
  // the turn and the agent submits it while `send` is still unresolved, so the prompt hook can
  // reach the daemon first. Authorship written after the await is therefore absent exactly
  // when the echo needs it, and the continuation is captured as the human's Goal - the
  // substitution the record was added to prevent, still reachable through its own path.
  //
  // Asserted from INSIDE the pending send, which is the only vantage point where "too late"
  // and "in time" look different. `test/prompt-authorship.test.ts` carries the other half:
  // that a reserved-but-unconfirmed record does suppress the echo it was bought for.
  const handle = fakeHandle();
  let releaseSend: (() => void) | null = null;
  let originDuringSend: string | undefined = "unobserved";
  handle.send = async (turn: SdkTurn) => {
    handle.sent.push(turn);
    // The driver has the turn. Anything the agent does now races the caller's await.
    originDuringSend = originOf("sdk:continue-inflight", RESTART_CONTINUATION_PROMPT);
    await new Promise<void>((resolve) => (releaseSend = resolve));
    return "started" as const;
  };
  const fake = withFakeDriver(async () => handle);
  try {
    upsertSdkSession({
      id: "sdk:continue-inflight",
      agent: "claude",
      agentSessionId: "agent-inflight",
      cwd: "/wt/inflight",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "suspended",
      turnInProgress: true,
    });

    const restoring = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS).restore();
    await waitFor(() => releaseSend !== null);
    assert.equal(
      originDuringSend,
      "harness",
      "the echo's authorship must already be on file while the send is in flight",
    );
    releaseSend!();
    await restoring;

    // And settling the send leaves one delivery owing one echo, not two. A surplus claim
    // would be spent silencing whatever the operator typed next that repeated the text.
    assert.equal(claimInjectionEcho("sdk:continue-inflight", RESTART_CONTINUATION_PROMPT), "harness");
    assert.equal(claimInjectionEcho("sdk:continue-inflight", RESTART_CONTINUATION_PROMPT), undefined);
    // The label outlives the claim: the conversation log still credits the daemon.
    assert.equal(originOf("sdk:continue-inflight", RESTART_CONTINUATION_PROMPT), "harness");
  } finally {
    fake.restore();
  }
});

test("a refused continuation records no authorship, so a later turn keeps its own", async () => {
  // The other half of "only once it landed". A driver that rejects the turn produces nothing
  // anybody will read, and claiming it would leave a fingerprint sitting in the injection
  // registry with nothing behind it - which the goal path reads as "Mission Control typed
  // this". The turn it would then suppress is a LATER one carrying the same text, and the
  // only author who can send that text now is the operator.
  const handle = fakeHandle();
  handle.send = async () => {
    throw new Error("the driver refused the continuation");
  };
  const fake = withFakeDriver(async () => handle);
  try {
    upsertSdkSession({
      id: "sdk:continue-refused",
      agent: "claude",
      agentSessionId: "agent-refused",
      cwd: "/wt/refused",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "suspended",
      turnInProgress: true,
    });

    const registry = new Registry();
    // Resume swallows the rejection on purpose: the conversation itself DID resume, so this
    // must not take the unresumable eviction path.
    await new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS).restore();

    assert.equal(handle.sent.length, 0, "the driver took nothing");
    assert.equal(
      originOf("sdk:continue-refused", RESTART_CONTINUATION_PROMPT),
      undefined,
      "a refused delivery must leave no authorship record",
    );
    assert.equal(registry.getGoal("sdk:continue-refused"), null);
    // The refused send owns no new turn or authorship, but the earlier interrupted turn
    // remains owed. The next startup can retry without attributing this refused delivery.
    assert.equal(getSdkSession("sdk:continue-refused")?.turnInProgress, true);
  } finally {
    fake.restore();
  }
});

test("a second restart retries unfinished recovery, but completion disarms the next one", async () => {
  upsertSdkSession({
    id: "sdk:continue-again",
    agent: "claude",
    agentSessionId: "agent-retry",
    cwd: "/wt/retry",
    taskId: null,
    model: null,
    effort: null,
    permissionMode: null,
    status: "suspended",
    turnInProgress: true,
  });
  const first = fakeHandle();
  const second = fakeHandle();
  const third = fakeHandle();
  const handles = [first, second, third];
  const fake = withFakeDriver(async () => handles.shift()!);
  try {
    const firstSupervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    await firstSupervisor.restore();
    assert.equal(first.sent.length, 1);
    await firstSupervisor.stopAll();
    assert.equal(getSdkSession("sdk:continue-again")?.turnInProgress, true);

    const secondSupervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    await secondSupervisor.restore();
    assert.equal(second.sent.length, 1, "unfinished recovery is attempted in the new daemon");
    second.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession("sdk:continue-again")?.turnInProgress === false);
    await secondSupervisor.stopAll();

    const thirdSupervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    await thirdSupervisor.restore();
    assert.deepEqual(third.sent, [], "a completed turn does not receive another continuation");
    await thirdSupervisor.stopAll();
  } finally {
    fake.restore();
  }
});

test("a resume that fails still shows a card and takes it away, so the task settles", async (t) => {
  const fake = withFakeDriver(async () => {
    throw new Error("the CLI refused");
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    upsertSdkSession({
      id: "sdk:restore-2",
      agent: "claude",
      agentSessionId: "agent-9",
      cwd: "/wt/two",
      taskId: null,
      model: null,
      effort: null,
      permissionMode: null,
      status: "running",
      turnInProgress: false,
    });
    const registry = new Registry();
    const removed: string[] = [];
    registry.subscribe((e: ServerEvent) => {
      if (e.type === "session_remove") removed.push(e.id);
    });
    await new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS).restore();

    assert.equal(getSdkSession("sdk:restore-2")?.status, "failed");
    // Registered, then evicted: a row failed quietly in the database leaves the task it was
    // running `running` for ever, because `reconcileTasksBoundTo` fires on `session_remove`
    // and on nothing else.
    assert.equal(registry.getSession("sdk:restore-2")?.state, "exited");
    t.mock.timers.tick(9_000);
    assert.deepEqual(removed, ["sdk:restore-2"]);
  } finally {
    fake.restore();
  }
});

test("a shutdown suspends rather than exits, and a suspended row is resumed", async () => {
  const handle = fakeHandle();
  handle.stop = async () => {
    handle.stopped = true;
    handle.push({ kind: "turn_done", usage: null });
    handle.push({ kind: "exited", reason: "interrupted", resumable: true });
  };
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const removed: string[] = [];
    registry.subscribe((event: ServerEvent) => {
      if (event.type === "session_remove") removed.push(event.id);
    });
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({
      kind: "bound",
      agentSessionId: "agent-5",
      transcriptPath: null,
      modelId: null,
      pid: null,
    });
    await waitFor(() => getSdkSession(session.id)?.status === "running");

    await supervisor.stopAll();
    // The distinction IS resume-on-restart. Recorded as `exited`, a clean restart would be
    // indistinguishable from an agent that finished, and `reconcileOnStartup` would run
    // `git worktree remove --force` over work that was merely interrupted.
    assert.equal(getSdkSession(session.id)?.status, "suspended");
    assert.equal(
      getSdkSession(session.id)?.turnInProgress,
      true,
      "shutdown preserves the unfinished turn for startup recovery",
    );
    assert.equal(supervisor.handleFor(session.id), null);
    assert.notEqual(registry.getSession(session.id)?.state, "exited");
    assert.deepEqual(removed, []);

    const resumed = fakeHandle();
    const again = withFakeDriver(async () => resumed);
    try {
      await new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS).restore();
      assert.equal(again.calls.length, 1, "a suspended session is picked back up");
      assert.equal(again.calls[0]!.resume, "agent-5");
    } finally {
      again.restore();
    }
  } finally {
    fake.restore();
  }
});

test("task liveness answers true or false for an embedded task, and null for any other", async () => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    // Null is not uncertainty here - it is "this task has no embedded session", so the
    // caller goes on to ask the terminal axis. `homeAlive`'s null (nobody could tell us) is
    // a question this supervisor never has to pose.
    assert.equal(supervisor.taskLiveness("nope"), null);

    const session = await supervisor.start({ ...START, taskId: "task-9" });
    assert.equal(supervisor.taskLiveness("task-9"), true);
    handle.push({ kind: "exited", reason: "done", resumable: false });
    handle.end();
    await waitFor(() => getSdkSession(session.id)?.status === "exited");
    assert.equal(supervisor.taskLiveness("task-9"), false);
  } finally {
    fake.restore();
  }
});

test("a task re-dispatched after a failure is answered by its newest row", async () => {
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  upsertSdkSession(
    { id: "sdk:old", agent: "claude", agentSessionId: null, cwd: "/wt", taskId: "t", model: null, effort: null, permissionMode: null, status: "failed", turnInProgress: false },
    1_000,
  );
  upsertSdkSession(
    { id: "sdk:new", agent: "claude", agentSessionId: null, cwd: "/wt", taskId: "t", model: null, effort: null, permissionMode: null, status: "running", turnInProgress: false },
    2_000,
  );
  assert.equal(listSdkSessions().length, 2);
  assert.equal(supervisor.taskLiveness("t"), true);
});

test("live controls reach the handle and persist what restart will reuse", async () => {
  const handle = fakeHandle();
  const modes: string[] = [];
  const efforts: string[] = [];
  handle.setPermissionMode = async (mode) => void modes.push(mode);
  handle.setEffort = async (effort) => void efforts.push(effort);
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    await supervisor.setPermissionMode(session.id, "acceptEdits");
    await supervisor.setEffort(session.id, "xhigh");
    assert.deepEqual(modes, ["acceptEdits"]);
    assert.deepEqual(efforts, ["xhigh"]);
    assert.equal(getSdkSession(session.id)?.permissionMode, "acceptEdits");
    assert.equal(getSdkSession(session.id)?.effort, "xhigh");
  } finally {
    fake.restore();
  }
});

test("an interrupt reaches the driver, and says so when there is no driver to reach", async () => {
  const handle = fakeHandle();
  let interrupts = 0;
  handle.interrupt = async () => void (interrupts += 1);
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    assert.equal(await supervisor.interrupt(session.id), "interrupted");
    assert.equal(interrupts, 1);
    // The refusal is a NULL rather than a throw, because "there is nothing driving this
    // session" is a fact the route reports as a 500 with a sentence, not an exception - and
    // it is a third answer, distinct from both "stopped a turn" and "found none".
    assert.equal(await supervisor.interrupt("sdk:not-a-session"), null);
    assert.equal(interrupts, 1);
  } finally {
    fake.restore();
  }
});

test("an interrupt that arrives after the turn ended reports finding nothing", async () => {
  // The race the whole gesture has to survive, and the reason this returns an outcome rather
  // than a boolean. A card renders `working` from an SSE frame, so it is always slightly
  // behind; a turn that finishes in the window between the operator's keypress and the
  // request landing leaves the control live and the request legitimate, while there is no
  // longer anything to stop. Both drivers accept a late interrupt without complaint, so the
  // call succeeding says nothing - and the caller's next act (dropping this session's queued
  // messages) is destructive, so it must not run on the strength of it.
  const handle = fakeHandle();
  let interrupts = 0;
  handle.interrupt = async () => void (interrupts += 1);
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    assert.equal(await supervisor.interrupt(session.id), "interrupted");

    // The launch turn completes on its own.
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);

    assert.equal(await supervisor.interrupt(session.id), "idle");
    // The driver was still asked. It is idempotent, both adapters document tolerating a late
    // interrupt, and asking covers the opposite race - a turn begun in a gap the daemon's own
    // accounting has not caught up with.
    assert.equal(interrupts, 2, "a late interrupt is still delivered, just not claimed");

    // And a new turn makes it a real stop again.
    await supervisor.send(session.id, { text: "another go" });
    assert.equal(await supervisor.interrupt(session.id), "interrupted");
  } finally {
    fake.restore();
  }
});

test("bound winner restore waits for an SDK send and keeps later turns out of the Git reset", async t => {
  const { createFinalizeDeps } = await import("../src/server/ensembles/finalize-deps.ts");
  const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
  const cwd = tempDir("sdk-winner-");
  const snapshotSha = seedGitRepo(cwd);
  writeFileSync(join(cwd, "drift.txt"), "mismatch");
  const handle = fakeHandle();
  t.after(withFakeDriver(async () => handle).restore);
  const registry = new Registry();
  const sdk = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const { id } = await sdk.start({ ...START, cwd });
  const pendingTurns = new PendingTurnManager(registry, sdk);
  t.after(() => pendingTurns.stop());
  const finishTurn = async () => {
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(id)?.turnInProgress === false);
  };
  await finishTurn();
  const release = deferred();
  const started = deferred();
  let nextTurn: Promise<unknown> | undefined;
  handle.send = async turn => {
    if (turn.text === "first") {
      started.resolve();
      await release.promise;
    } else {
      assert.equal(gitIn(cwd, "status", "--porcelain"), "");
    }
    return "started";
  };
  const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
  const deps = createFinalizeDeps({
    registry, sdk, pendingTurns, tasks: new TaskManager(registry, undefined, sdk),
    workflows: createTestWorkflowRouter({
      externalHandoff: {
        acceptedExternalReceipt: () => null,
        skipExternalHandoff: () => ({ ok: true, value: null }),
        ensureExternalBinding: () => ({ ok: false, reason: "not_found", message: "unused" }),
        submitExternal: async () => ({ ok: false, reason: "not_found", message: "unused" }),
        externalRestoreIssue: () => {
          nextTurn = sdk.send(id, { text: "next" });
          return null;
        },
        version: () => null,
        externalBindingIssue: () => null,
        workflowName: () => null,
      },
    }),
  });
  const restore = () => deps.restoreWinner({ sessionId: id, retryBindingId: "winner", snapshotSha, ref: "HEAD" });
  const first = sdk.send(id, { text: "first" });
  await started.promise;
  const attempt = restore();
  release.resolve();
  await first;
  const busy = await attempt;
  assert.ok(!busy.ok && /turn to finish/.test(busy.detail));
  assert.equal(nextTurn, undefined);
  assert.match(gitIn(cwd, "status", "--porcelain"), /drift.txt/);
  await finishTurn();
  const restored = await restore();
  assert.ok(restored.ok, JSON.stringify(restored));
  assert.ok(nextTurn);
  await nextTurn;
});

test("an interrupt is not queued behind the send it exists to cancel", async () => {
  // The whole point, and the thing a `serialize()` here would silently undo: an interrupt
  // that waits for the in-flight delivery to finish arrives after the turn it was meant to
  // stop has already started. `send` is held open below, and the interrupt must land while
  // it is still held - not after.
  const handle = fakeHandle();
  let releaseSend!: () => void;
  const held = new Promise<void>((resolve) => (releaseSend = resolve));
  const order: string[] = [];
  handle.send = async (turn) => {
    order.push("send:start");
    handle.sent.push(turn);
    await held;
    order.push("send:done");
    return "started" as const;
  };
  handle.interrupt = async () => void order.push("interrupt");
  const fake = withFakeDriver(async () => handle);
  try {
    const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    const sending = supervisor.send(session.id, { text: "go down the wrong path" });
    await waitFor(() => order.includes("send:start"));

    assert.equal(await supervisor.interrupt(session.id), "interrupted");
    assert.deepEqual(order, ["send:start", "interrupt"], "the interrupt overtook the send");

    releaseSend();
    await sending;
    assert.deepEqual(order, ["send:start", "interrupt", "send:done"]);
  } finally {
    fake.restore();
  }
});

test("the driver's own turn_done reconciles an interrupted turn, with no help from the control", async () => {
  // The finding this phase is built on, pinned. `unfinishedTurns` and `turn_in_progress`
  // look like state the interrupt should clear, and clearing them would double-count: the
  // event pump already retires the turn when the driver reports it finished, which both
  // drivers do after an interrupt. A restart reads exactly these two values, so a
  // hand-reconciled interrupt would have the daemon re-drive the cancelled turn.
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({ kind: "state", state: "working", activity: null });
    await waitFor(() => registry.getSession(session.id)?.state === "working");
    assert.equal(getSdkSession(session.id)?.turnInProgress, true);

    assert.equal(await supervisor.interrupt(session.id), "interrupted");
    // Nothing yet: the interrupt has been accepted, the driver has not reported back, and
    // the row still honestly says a turn is outstanding.
    assert.equal(getSdkSession(session.id)?.turnInProgress, true);

    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
    await waitFor(() => registry.getSession(session.id)?.state === "idle");

    // And exactly once. A second completion arriving on top of a hand-decremented counter
    // is what would have gone negative; this asserts the counter was only ever the pump's.
    await supervisor.send(session.id, { text: "do the right thing instead" });
    assert.equal(getSdkSession(session.id)?.turnInProgress, true);
    handle.push({ kind: "turn_done", usage: null });
    await waitFor(() => getSdkSession(session.id)?.turnInProgress === false);
  } finally {
    fake.restore();
  }
});

test("a cleared Codex replacement conversation survives its old task cancellation and stays durably idle", async () => {
  const handle = fakeHandle();
  handle.clearContext = async () => {
    handle.push({
      kind: "bound",
      agentSessionId: "agent-cleared",
      transcriptPath: null,
      modelId: null,
      pid: null,
      cleared: true,
    });
    handle.push({ kind: "state", state: "idle", activity: null });
  };
  const restored = fakeHandle();
  const handles = [handle, restored];
  const fake = withFakeCodexDriver(async () => handles.shift()!);
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const taskId = "task-before-clear";
    registry.upsertTask(mkTask({ id: taskId, status: "running", sessionId: null }));
    const session = await supervisor.start({ ...START, agent: "codex", taskId });
    registry.upsertTask({ ...getTask(taskId)!, sessionId: session.id });
    handle.push({
      kind: "bound",
      agentSessionId: "agent-original",
      transcriptPath: null,
      modelId: null,
      pid: null,
    });
    handle.push({ kind: "state", state: "working", activity: null });
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "agent-original");

    assert.equal(await supervisor.clearContext(session.id), true);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "agent-cleared");
    assert.equal(getSdkSession(session.id)?.turnInProgress, false);
    assert.equal(getTask(taskId)?.status, "cancelled");
    assert.equal(getTask(taskId)?.sessionId, null);

    await supervisor.stopAll();
    const next = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
    await next.restore();
    assert.equal(next.handleFor(session.id), restored, "the replacement conversation remains available after the old task was cancelled");
    assert.deepEqual(restored.sent, []);
    await next.stopAll();
  } finally {
    fake.restore();
  }
});

/** Poll until `check` holds. The event pump is detached, so nothing here is synchronous. */
async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error("timed out waiting for the supervisor");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Let the detached pump run, without a clock.
 *
 * `setImmediate` rather than `setTimeout`, so this works in the tests that mock timers to
 * tick the eviction linger: a few macrotask turns is all the pump needs to consume a queued
 * event, and waiting on a mocked `setTimeout` would simply never resolve.
 */
async function drain(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
}

test("a dispatch interrupted mid-launch is COMPLETED on restart, not failed", async () => {
  // The window is real and narrow: `start()` persists the row and registers the card, and
  // `dispatchEmbedded` records `running` plus the session id only after that returns. A
  // daemon that died between the two comes back to a `dispatching` task whose conversation
  // exists on disk and whose driver `restore()` is about to resume - so failing it would
  // leave a live agent working under a failed row nothing can settle.
  //
  // The terminal path's reason for failing a `dispatching` task does not apply here: the
  // intent is turn ONE, delivered by the launch itself, so there is no pasted prompt whose
  // landing a restart cannot confirm.
  upsertSdkSession({
    id: "sdk:midflight",
    agent: "claude",
    agentSessionId: "agent-mid",
    cwd: "/wt/mid",
    taskId: "task-mid",
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({
      id: "task-mid",
      status: "dispatching",
      repoRoot: "/repo",
      worktreePath: "/wt/mid",
      sessionId: null,
    }),
  );
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  assert.equal(supervisor.taskLiveness("task-mid"), true);
  // The id is what finishes the dispatch - liveness alone cannot bind anything.
  assert.equal(supervisor.liveSessionForTask("task-mid"), "sdk:midflight");

  new TaskManager(registry, undefined, supervisor);
  await waitFor(() => registry.getTask("task-mid")?.status !== "dispatching");
  const t = registry.getTask("task-mid")!;
  assert.equal(t.status, "running");
  // Bound to the session `restore()` is about to bring back, so `applyDriverBinding` finds
  // the task when the resumed driver reports its identity.
  assert.equal(t.sessionId, "sdk:midflight");
  assert.equal(t.error, null);
});

test("a prebound pipeline SDK host restores without a Mission Control worktree", async () => {
  upsertSdkSession({
    id: "sdk:pipeline-midflight",
    agent: "claude",
    agentSessionId: "agent-pipeline-mid",
    cwd: "/repo/pipeline-mid",
    taskId: "task-pipeline-mid",
    model: null,
    effort: null,
    permissionMode: null,
    status: "running",
    turnInProgress: false,
  });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({
      id: "task-pipeline-mid",
      kind: "pipeline",
      status: "dispatching",
      repoRoot: "/repo/pipeline-mid",
      worktreePath: null,
      homeName: null,
      sessionId: null,
      pipelineRun: {
        provider: "ai-conductor",
        repoRoot: "/repo/pipeline-mid",
        slug: "pipeline-midflight",
      },
    }),
  );
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);

  new TaskManager(registry, undefined, supervisor);
  await waitFor(() => registry.getTask("task-pipeline-mid")?.status !== "dispatching");

  const task = registry.getTask("task-pipeline-mid");
  assert.equal(task?.status, "running");
  assert.equal(task?.sessionId, "sdk:pipeline-midflight");
  assert.equal(task?.worktreePath, null);
  assert.equal(task?.homeName, null);
});

test("a dead embedded row still fails an interrupted dispatch", async () => {
  // The other half: liveness false means no agent is coming back, so the honest outcome is
  // the ordinary interrupted-dispatch failure rather than a `running` task with nothing
  // behind it.
  upsertSdkSession({
    id: "sdk:deadmid",
    agent: "claude",
    agentSessionId: "agent-dead",
    cwd: "/wt/dead",
    taskId: "task-dead",
    model: null,
    effort: null,
    permissionMode: null,
    status: "exited",
    turnInProgress: false,
  });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({ id: "task-dead", status: "dispatching", repoRoot: "/repo", worktreePath: "/wt/dead" }),
  );
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  assert.equal(supervisor.liveSessionForTask("task-dead"), null);
  assert.equal(supervisor.taskLiveness("task-dead"), false);
});

test("a control accepted while idle is re-asserted after a restart", async () => {
  // Inspector findings r2/r4 on #260 read the driver in isolation and concluded that a
  // same-sandbox mode change lives only in the handle's in-memory config, so a restart
  // before the next turn silently reverts it. It does not, and this is the guard that says
  // so in the repository rather than in a reply: the CARD's observed value is deliberately
  // left alone until the harness confirms the change, but the DURABLE ROW is written on a
  // different path, and `resume` relaunches from that row.
  //
  // Both halves are asserted, because either alone would pass while the feature was broken:
  // the column has to move, AND the relaunched driver has to be handed what the column says.
  const first = fakeHandle();
  const accepted: string[] = [];
  first.setPermissionMode = async (mode) => void accepted.push(`mode:${mode}`);
  first.setEffort = async (effort) => void accepted.push(`effort:${effort}`);
  first.setModel = async (model) => void accepted.push(`model:${model}`);

  const second = fakeHandle();
  const fake = withFakeDriver(async () => (accepted.length ? second : first));
  try {
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start({ ...START, model: "old-model", effort: "low" });
    assert.equal(session.configuredModel, "old-model");
    // A binding is what makes the row resumable at all.
    first.push({
      kind: "bound",
      agentSessionId: "agent-x",
      transcriptPath: null,
      modelId: "old-model",
      pid: null,
    });
    await new Promise((r) => setTimeout(r, 5));

    await supervisor.setPermissionMode(session.id, "acceptEdits");
    await supervisor.setEffort(session.id, "xhigh");
    await supervisor.setModel(session.id, "new-model");
    assert.deepEqual(accepted, ["mode:acceptEdits", "effort:xhigh", "model:new-model"]);

    // A late binding still describes the old turn, not the configured restart model.
    first.push({ kind: "bound", agentSessionId: "agent-rebound", transcriptPath: null, modelId: "old-model", pid: null });
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "agent-rebound");

    // The driver accepted first, and only then was the row written - so a change the live
    // session refused (Codex refuses a sandbox its thread cannot move to) never becomes a
    // promise a restart would keep.
    const row = getSdkSession(session.id)!;
    assert.equal(row.permissionMode, "acceptEdits");
    assert.equal(row.effort, "xhigh");
    assert.equal(row.model, "new-model");
    assert.equal(registry.getSession(session.id)?.configuredModel, "new-model");
    assert.equal(registry.getSession(session.id)?.meta?.modelId, "old-model", "selection does not rewrite the running turn");
    first.setModel = async () => { throw new Error("model unavailable"); };
    await assert.rejects(supervisor.setModel(session.id, "refused-model"), /model unavailable/);
    assert.equal(getSdkSession(session.id)?.model, "new-model");
    assert.equal(registry.getSession(session.id)?.configuredModel, "new-model");
    await assert.rejects(supervisor.setModel(session.id, "gpt-6-astra"), /not available/);

    // Now the restart, for real: a new process is a fresh supervisor AND a fresh registry
    // over the same store, which is the only thing that survives. Reusing the old registry
    // would hit the duplicate-registration refusal and prove nothing about restore.
    await supervisor.stopAll(50);
    const restoredRegistry = new Registry();
    await new SdkSupervisor(restoredRegistry, MISSION_TEST_MCP_DEPS).restore();
    assert.equal(restoredRegistry.getSession(session.id)?.configuredModel, "new-model");
    const relaunch = fake.calls.at(-1)!;
    assert.equal(relaunch.resume, "agent-rebound", "the latest conversation binding");
    assert.equal(relaunch.permissionMode, "acceptEdits");
    assert.equal(relaunch.effort, "xhigh");
    assert.equal(relaunch.model, "new-model");
  } finally {
    fake.restore();
  }
});

for (const scenario of ["restored", "rollback refused", "previous unknown"] as const) {
  test(`a model persistence failure is compensated or disclosed: ${scenario}`, async () => {
    const previous = scenario === "previous unknown" ? null : "old-model";
    let rollbackUnavailable = scenario === "rollback refused";
    let liveModel = previous;
    const changes: string[] = [];
    const first = fakeHandle();
    first.setModel = async (model) => {
      changes.push(model);
      if (rollbackUnavailable && model === previous) throw new Error("rollback unavailable");
      liveModel = model;
    };
    const handles = [first, fakeHandle()];
    const fake = withFakeDriver(async () => handles.shift()!);
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    try {
      const session = await supervisor.start({ ...START, model: previous });
      first.push({ kind: "bound", agentSessionId: "model-write-failure", transcriptPath: null, modelId: previous, pid: null });
      await waitFor(() => getSdkSession(session.id)?.agentSessionId === "model-write-failure");
      const published: string[] = [];
      registry.subscribe((event) => {
        if (event.type === "session_upsert" && event.session.configuredModel) published.push(event.session.configuredModel);
      });
      openDb().exec(`CREATE TEMP TRIGGER reject_model_write BEFORE UPDATE OF model ON sdk_sessions
        WHEN NEW.model = 'new-model' BEGIN SELECT RAISE(FAIL, 'disk full'); END;`);
      await assert.rejects(supervisor.setModel(session.id, "new-model"), scenario === "restored"
        ? /could not be saved.*previous model was restored/i
        : /changed.*could not be saved.*restart/i);
      assert.equal(getSdkSession(session.id)?.model, previous, "the failed write leaves the restart model intact");
      const expected = scenario === "restored" ? previous : "new-model";
      assert.equal(liveModel, expected, "driver and visible selection must agree after the failed write");
      assert.equal(registry.getSession(session.id)?.configuredModel, expected);
      assert.deepEqual(changes, previous ? ["new-model", previous] : ["new-model"]);
      assert.equal(published.includes("new-model"), scenario !== "restored", "only a partial acceptance publishes the new model");
      // A retry must still compensate to what restart will load, even though the
      // published runtime selection now contains the unsaved model.
      await assert.rejects(supervisor.setModel(session.id, "new-model"), scenario === "restored"
        ? /could not be saved.*previous model was restored/i
        : /changed.*could not be saved.*restart/i);
      assert.equal(getSdkSession(session.id)?.model, previous);
      assert.equal(liveModel, expected);
      assert.equal(registry.getSession(session.id)?.configuredModel, expected);
      assert.deepEqual(changes, previous ? ["new-model", previous, "new-model", previous] : ["new-model", "new-model"]);
      if (scenario === "rollback refused") {
        rollbackUnavailable = false;
        await assert.rejects(supervisor.setModel(session.id, "new-model"), /previous model was restored/i);
        assert.equal(liveModel, previous);
        assert.equal(registry.getSession(session.id)?.configuredModel, previous, "successful recovery replaces the previously published unsaved choice");
      }
      openDb().exec("DROP TRIGGER reject_model_write");
      await supervisor.stopAll(50);
      await new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS).restore();
      assert.equal(fake.calls.at(-1)?.model, previous, "restart matches compensation, or the explicit partial-acceptance warning");
    } finally {
      openDb().exec("DROP TRIGGER IF EXISTS reject_model_write");
      fake.restore();
    }
  });
}

test("Gemini publishes low effort on Carbon after failed restoration and on Neon after successful restoration when saving fails", async (t) => {
  const neon = "gemini-4-neon-high";
  const carbon = "gemini-4-carbon-medium";
  const changes: string[] = [];
  let neonAvailable = false;
  const handle = fakeHandle();
  handle.setModel = async (model) => {
    changes.push(model);
    if (model === neon && !neonAvailable) throw new Error("Neon unavailable");
    return { modelId: model, effort: "low" };
  };
  t.mock.method(HARNESSES.gemini.sdk!, "launch", async () => handle);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const { id } = await supervisor.start({ ...START, agent: "gemini", model: neon, effort: "low" });
  handle.push({ kind: "bound", agentSessionId: "agy-model-write", transcriptPath: null, modelId: neon, effort: "low", pid: null });
  await waitFor(() => registry.getSession(id)?.meta?.thinkingLevel === "low");

  const published: ServerEvent[] = [];
  registry.subscribe((event) => {
    if (event.type === "session_upsert" && event.session.id === id) published.push(event);
  });
  openDb().exec(`CREATE TEMP TRIGGER reject_carbon_write BEFORE UPDATE OF model ON sdk_sessions
    WHEN NEW.model = 'gemini-4-carbon-medium' BEGIN SELECT RAISE(FAIL, 'disk full'); END;`);
  t.after(() => { openDb().exec("DROP TRIGGER IF EXISTS reject_carbon_write"); });
  await assert.rejects(supervisor.setModel(id, carbon), /could not be saved.*previous model could not be restored/i);
  assert.deepEqual(changes, [carbon, neon]);
  assert.equal(getSdkSession(id)?.model, neon, "restart still uses the saved model");

  const update = published.at(-1);
  assert.ok(update?.type === "session_upsert");
  assert.equal(update.session.configuredModel, carbon);
  assert.equal(update.session.meta?.modelId, carbon);
  assert.equal(update.session.meta?.thinkingLevel, "low", "the confirmed override survives Carbon's medium default");

  // Retry while Carbon is published so restoring Neon must emit a fresh session update.
  neonAvailable = true;
  published.length = 0;
  await assert.rejects(supervisor.setModel(id, carbon), /could not be saved.*previous model was restored/i);
  assert.deepEqual(changes, [carbon, neon, carbon, neon]);
  assert.equal(getSdkSession(id)?.model, neon);
  const restored = published.at(-1);
  assert.ok(restored?.type === "session_upsert");
  assert.equal(restored.session.configuredModel, neon);
  assert.equal(restored.session.meta?.modelId, neon);
  assert.equal(restored.session.meta?.thinkingLevel, "low", "the confirmed override survives Neon's high default");
});

test("a matching nonterminal hook cannot revive an SDK card while stop is in progress", async (t) => {
  const handle = fakeHandle();
  const normalStop = handle.stop;
  let releaseStop!: () => void;
  const heldStop = new Promise<void>((resolve) => { releaseStop = resolve; });
  handle.stop = async () => { await heldStop; await normalStop(); };
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start(START);
  t.after(async () => { releaseStop(); await supervisor.stop(session.id); });
  handle.push({ kind: "bound", agentSessionId: "native-stopping", transcriptPath: null, modelId: null, pid: null });
  handle.push({ kind: "turn_done", usage: null });
  await drain();

  assert.equal(supervisor.requestStop(session.id), true);
  assert.equal(registry.getSession(session.id)?.state, "stopping");
  registry.applyHook({ agent: "claude", event: "Stop", sessionId: "native-stopping",
    transcriptPath: null, cwd: START.cwd, env: {} });
  assert.equal(registry.getSession(session.id)?.state, "stopping", "a matching idle hook cannot undo an accepted stop");
  assert.equal(supervisor.handleFor(session.id), handle, "the driver has not finished closing");
  assert.equal(getSdkSession(session.id)?.status, "running", "final closure has not been persisted yet");

  releaseStop();
  await supervisor.stop(session.id);
  assert.equal(registry.getSession(session.id)?.state, "exited");
  assert.equal(getSdkSession(session.id)?.status, "exited");
  assert.equal(supervisor.handleFor(session.id), null);
});

for (const ending of ["driver exit", "explicit stop"] as const) {
  test(`matching SessionEnd preserves the SDK owner; ${ending} stays closed across restarts`, async (t) => {
    const handle = fakeHandle();
    const fake = withFakeDriver(async () => handle);
    t.after(fake.restore);
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
    const session = await supervisor.start(START);
    handle.push({ kind: "bound", agentSessionId: "native-closure", transcriptPath: null, modelId: null, pid: null });
    handle.push({ kind: "turn_done", usage: null });
    await drain();
    const hook = { agent: "claude" as const, event: "SessionEnd", sessionId: "native-closure", transcriptPath: null, cwd: START.cwd, env: {}, reason: "clear" };
    registry.applyHook(hook);
    assert.equal(registry.getSession(session.id)?.state, "idle", "a query/context hook cannot close the reusable driver");
    assert.equal(getSdkSession(session.id)?.status, "running");
    await supervisor.send(session.id, { text: "follow-up after context end" });
    assert.equal(handle.sent.at(-1)?.text, "follow-up after context end");
    if (ending === "explicit stop") await supervisor.stop(session.id);
    else {
      handle.push({ kind: "exited", reason: "final exit", resumable: true });
      handle.end();
    }
    await drain();
    assert.equal(getSdkSession(session.id)?.status, "exited");
    registry.applyHook({ ...hook, event: "Stop" });
    assert.equal(registry.getSession(session.id)?.state, "exited", "late hooks cannot revive a closing card");
    for (let restart = 0; restart < 2; restart++) {
      const next = new Registry();
      await new SdkSupervisor(next, MISSION_TEST_MCP_DEPS).restore();
      assert.equal(next.getSession(session.id), undefined);
    }
    assert.equal(fake.calls.length, 1, "closed drivers are never relaunched");
  });
}

for (const { scenario, status, pointer, reused, retire, turnInProgress } of [
  { scenario: "cancelled detached idle", status: "cancelled", pointer: null, retire: true, turnInProgress: false },
  { scenario: "cancelled detached interrupted", status: "cancelled", pointer: null, retire: true, turnInProgress: true },
  { scenario: "cancelled replaced", status: "cancelled", pointer: "sdk:replacement", retire: true, turnInProgress: false },
  { scenario: "cancelled reused", status: "cancelled", pointer: null, reused: true, turnInProgress: false },
  { scenario: "cancelled attached", status: "cancelled", pointer: "sdk:ownership-restore", turnInProgress: false },
  { scenario: "done detached", status: "done", pointer: null, turnInProgress: false },
  { scenario: "done retained", status: "done", pointer: "sdk:ownership-restore", turnInProgress: false },
] satisfies Array<{ scenario: string; status: "cancelled" | "done"; pointer: string | null;
  reused?: boolean; retire?: boolean; turnInProgress: boolean }>) {
  test(`restore reconciles ownership: ${scenario}`, async (t) => {
    const fake = withFakeDriver(async () => fakeHandle());
    t.after(fake.restore);
    const id = "sdk:ownership-restore";
    const taskId = "original-owner";
    const registry = new Registry();
    registry.upsertTask(mkTask({ id: taskId, kind: "chat", status, sessionId: pointer }));
    if (reused) registry.upsertTask(mkTask({ id: "new-owner", status: "running", sessionId: id }));
    upsertSdkSession({ id, agent: "claude", agentSessionId: "native-ownership", cwd: START.cwd, taskId,
      model: null, effort: null, permissionMode: null, status: "suspended", turnInProgress });
    for (let restart = 0; restart < 2; restart++) {
      // Deliberately use a fresh Registry: durable ownership must not depend on cached tasks.
      const next = new Registry();
      const supervisor = new SdkSupervisor(next, MISSION_TEST_MCP_DEPS);
      await supervisor.restore();
      await supervisor.restore();
      if (retire) {
        assert.equal(fake.calls.length, 0);
        assert.equal(getSdkSession(id)?.status, "exited");
        assert.equal(getSdkSession(id)?.turnInProgress, false);
        assert.equal(next.getSession(id)?.state, restart === 0 ? "exited" : undefined);
      } else {
        assert.equal(fake.calls.length, restart + 1);
        assert.ok(supervisor.handleFor(id));
        await supervisor.stopAll();
      }
    }
    const task = getTask(taskId)!;
    assert.equal(task.status, status);
    assert.equal(task.sessionId, pointer);
  });
}

// A provider at capacity ends the turn with the work half done. Reporting that as a completed
// turn is what sent a workflow review after an unfinished Codex turn and then a repair round
// straight into the same outage. The supervisor holds the turn open and retries instead.
const CAPACITY = { kind: "capacity" as const, message: "Selected model is at capacity. Please try a different model." };

async function startWorking(t: import("node:test").TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start(START);
  handle.push({ kind: "state", state: "working", activity: null });
  await drain();
  const sentBefore = handle.sent.length;
  const continuations = () =>
    handle.sent.slice(sentBefore).filter((turn) => turn.text === CAPACITY_CONTINUATION_PROMPT).length;
  return { handle, registry, supervisor, session, continuations };
}

test("a confirmed drain retires surplus work without synthesizing a second completion", async t => {
  const { handle, registry, supervisor, session: { id } } = await startWorking(t);
  const done = { kind: "turn_done" as const, usage: null };
  handle.isDrainedAfter = event => event === done;
  // An earlier working frame left a reservation but the driver started a fresh turn.
  await supervisor.send(id, { text: "repair" });
  const generation = registry.getSession(id)!.workCycle!.generation;
  handle.push(done);
  await drain();
  assert.equal(registry.getSession(id)?.state, "idle");
  assert.equal(registry.getSession(id)?.workCycle?.generation, generation + 1);
  assert.equal(supervisor.hasOutstandingTurn(id), false);
  assert.equal(supervisor.hasInFlightWork(), false);
  assert.equal(getSdkSession(id)?.turnInProgress, false);
});

for (const path of ["send", "sendWhenIdle"] as const) {
  for (const earlyFinish of [true, false]) {
    test(`a confirmed drain during acceptance protects ${path} until acknowledgement (finished early: ${earlyFinish})`, async t => {
      const { handle, registry, supervisor, session: { id } } = await startWorking(t);
      t.after(() => supervisor.stopAll());
      const done = { kind: "turn_done" as const, usage: null };
      let drained = true;
      handle.isDrainedAfter = event => drained && event === done;
      const start = async () => {
        handle.push(done);
        await drain();
        assert.equal(supervisor.hasOutstandingTurn(id), true);
        assert.equal(getSdkSession(id)?.turnInProgress, true);
        assert.equal(registry.getSession(id)?.state, "working");
        // A turn started since the drain invalidates it before acknowledgement.
        drained = earlyFinish;
        return "started" as const;
      };
      if (path === "send") handle.send = start;
      else handle.sendIfIdle = start;
      assert.equal(await supervisor[path](id, { text: "repair" }), "started");
      await drain();
      assert.equal(supervisor.hasOutstandingTurn(id), !earlyFinish);
      assert.equal(supervisor.hasInFlightWork(), !earlyFinish);
      assert.equal(getSdkSession(id)?.turnInProgress, !earlyFinish);
      assert.equal(registry.getSession(id)?.state, earlyFinish ? "idle" : "working");
    });
  }
}

for (const later of ["absent", "running", "finished"] as const) {
  test(`a steer acknowledgement after a confirmed drain accounts for later work (${later})`, async t => {
    const { handle, registry, supervisor, session: { id } } = await startWorking(t);
    t.after(() => supervisor.stopAll());
    // The repair and a surplus slot are both counted before the steer reserves a third.
    await supervisor.send(id, { text: "repair" });
    const done = { kind: "turn_done" as const, usage: null };
    let drained = true;
    handle.isDrainedAfter = event => drained && event === done;
    handle.send = async () => {
      handle.push({ kind: "state", state: "working", activity: "finishing the repair" });
      handle.push(done);
      await drain();
      assert.equal(registry.getSession(id)?.workCycle?.active, false);
      assert.equal(getSdkSession(id)?.turnInProgress, true);
      if (later !== "absent") {
        drained = false;
        handle.push({ kind: "state", state: "working", activity: "independent work" });
        if (later === "finished") handle.push({ kind: "turn_done", usage: null });
        await drain();
      }
      return "steered";
    };

    assert.equal(await supervisor.send(id, { text: "follow-up" }), "steered");
    const running = later === "running";
    assert.equal(supervisor.hasOutstandingTurn(id), running);
    assert.equal(supervisor.hasInFlightWork(), running);
    assert.equal(getSdkSession(id)?.turnInProgress, running);
    assert.equal(registry.getSession(id)?.state, running ? "working" : "idle");
    if (running) {
      handle.push({ kind: "turn_done", usage: null });
      await drain();
      assert.equal(supervisor.hasOutstandingTurn(id), false);
      assert.equal(supervisor.hasInFlightWork(), false);
      assert.equal(getSdkSession(id)?.turnInProgress, false);
      assert.equal(registry.getSession(id)?.state, "idle");
    }
  });
}

test("a confirmed drain during a clear preserves retiring slots and the pending replacement", async t => {
  const { handle, supervisor, session: { id } } = await startWorking(t);
  t.after(() => supervisor.stopAll());
  handle.clearContext = async () => {};
  const done = { kind: "turn_done" as const, usage: null };
  handle.isDrainedAfter = event => event === done;
  // Two slots belong to the retiring conversation. Its result spends one and
  // the delayed binding must retire exactly the other, leaving the new send.
  await supervisor.send(id, { text: "old follow-up" });
  assert.equal(await supervisor.clearContext(id), true);
  handle.send = async () => {
    handle.push(done);
    await drain();
    assert.equal(getSdkSession(id)?.turnInProgress, true);
    handle.push({ kind: "bound", cleared: true, agentSessionId: "replacement-after-drain",
      transcriptPath: null, modelId: null, pid: null });
    await drain();
    assert.equal(getSdkSession(id)?.agentSessionId, "replacement-after-drain");
    assert.equal(getSdkSession(id)?.turnInProgress, true, "binding must leave the provisional slot");
    return "started";
  };
  await supervisor.send(id, { text: "replacement" });
  assert.equal(supervisor.hasOutstandingTurn(id), true);
  assert.equal(getSdkSession(id)?.turnInProgress, true);
  handle.push({ kind: "state", state: "working", activity: null });
  handle.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(supervisor.hasOutstandingTurn(id), false, "no retiring slots leaked");
  assert.equal(getSdkSession(id)?.turnInProgress, false);
});

for (const path of ["send", "sendWhenIdle"] as const) {
  for (const newWork of [false, true]) {
    test(`${path} refusal after a deferred drain ${newWork ? "preserves new driver work" : "restores idle"}`, async t => {
      const { handle, registry, supervisor, session: { id } } = await startWorking(t);
      t.after(() => supervisor.stopAll());
      const done = { kind: "turn_done" as const, usage: null };
      handle.isDrainedAfter = event => event === done;
      // Leave a surplus reservation so ordinary one-for-one retirement would
      // still count unfinished work after the provisional send is refused.
      await supervisor.send(id, { text: "repair" });
      const finishDuringSend = async () => {
        handle.push(done);
        await drain();
        assert.equal(supervisor.hasOutstandingTurn(id), true);
        assert.equal(getSdkSession(id)?.turnInProgress, true);
        assert.equal(registry.getSession(id)?.state, "working");
        if (newWork) {
          handle.push({ kind: "state", state: "working", activity: "independent work" });
          await drain();
        }
      };
      if (path === "send") {
        handle.send = async () => { await finishDuringSend(); throw new Error("driver refused"); };
        await assert.rejects(supervisor.send(id, { text: "refused" }), /driver refused/);
      } else {
        handle.sendIfIdle = async () => { await finishDuringSend(); return null; };
        assert.equal(await supervisor.sendWhenIdle(id, { text: "refused" }), null);
      }
      assert.equal(supervisor.hasOutstandingTurn(id), newWork);
      assert.equal(supervisor.hasInFlightWork(), newWork);
      assert.equal(getSdkSession(id)?.turnInProgress, newWork);
      assert.equal(registry.getSession(id)?.state, newWork ? "working" : "idle");
      if (newWork) {
        handle.push({ kind: "turn_done", usage: null });
        await drain();
        assert.equal(supervisor.hasOutstandingTurn(id), false);
        assert.equal(getSdkSession(id)?.turnInProgress, false);
        assert.equal(registry.getSession(id)?.state, "idle");
      }
    });
  }
}

test("a confirmed drain with surplus work schedules the capacity retry and holds the cycle", async t => {
  const { handle, registry, supervisor, session: { id }, continuations } = await startWorking(t);
  handle.isDrainedAfter = () => true;
  await supervisor.sendWhenIdle(id, { text: "repair" });
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  assert.equal(registry.getSession(id)?.state, "working");
  assert.equal(registry.getSession(id)?.workCycle?.active, true);
  assert.equal(getSdkSession(id)?.turnInProgress, true);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 1);
});

for (const confirmation of ["unsupported", "explicit false"] as const) {
  test(`a completed cycle with real queued work stays busy without a confirmed drain (${confirmation})`, async t => {
    const { handle, registry, supervisor, session: { id } } = await startWorking(t);
    t.after(() => supervisor.stopAll());
    handle.send = async () => "queued";
    Object.assign(handle, { hasActiveTurn: false });
    const done = { kind: "turn_done" as const, usage: null };
    let checked: SdkEvent | undefined;
    if (confirmation === "explicit false") {
      handle.isDrainedAfter = event => {
        checked = event;
        return false;
      };
    }
    assert.equal(await supervisor.send(id, { text: "queued" }), "queued");
    handle.push(done);
    await drain();
    if (confirmation === "explicit false") assert.equal(checked, done);
    assert.equal(registry.getSession(id)?.workCycle?.active, false);
    assert.equal(registry.getSession(id)?.state, "working");
    assert.equal(supervisor.hasOutstandingTurn(id), true);
    assert.equal(supervisor.hasInFlightWork(), true);
    assert.equal(getSdkSession(id)?.turnInProgress, true);
    handle.push({ kind: "turn_done", usage: null });
    await drain();
    assert.equal(registry.getSession(id)?.state, "idle");
    assert.equal(supervisor.hasOutstandingTurn(id), false);
    assert.equal(supervisor.hasInFlightWork(), false);
    assert.equal(getSdkSession(id)?.turnInProgress, false);
  });
}

test("a capacity failure holds the turn open and retries with progressive backoff", async (t) => {
  const { handle, registry, supervisor, session, continuations } = await startWorking(t);
  const generation = registry.getSession(session.id)?.workCycle?.generation;

  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  let card = registry.getSession(session.id);
  assert.equal(card?.state, "working", "the card does not go idle on unfinished work");
  assert.equal(card?.activity, "Model at capacity - retrying in 15s (attempt 1 of 8)");
  assert.equal(card?.workCycle?.active, true, "the work cycle is not completed");
  assert.equal(card?.workCycle?.generation, generation);
  assert.equal(getSdkSession(session.id)?.turnInProgress, true, "a restart would continue the work");

  t.mock.timers.tick(14_999);
  await drain();
  assert.equal(continuations(), 0, "nothing is sent before the backoff elapses");
  const restore = t.mock.fn(async () => {});
  await assert.rejects(supervisor.withIdleCheckout(session.id, restore), /turn to finish/);
  assert.equal(restore.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await drain();
  assert.equal(continuations(), 1, "the continuation is sent after 15 seconds");
  assert.equal(originOf(session.id, CAPACITY_CONTINUATION_PROMPT), "harness", "the retry is not the operator's words");

  handle.push({ kind: "state", state: "working", activity: null });
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  assert.equal(registry.getSession(session.id)?.activity, "Model at capacity - retrying in 30s (attempt 2 of 8)");
  t.mock.timers.tick(29_999);
  await drain();
  assert.equal(continuations(), 1);
  t.mock.timers.tick(1);
  await drain();
  assert.equal(continuations(), 2, "the second wait is twice the first");

  handle.push({ kind: "state", state: "working", activity: null });
  handle.push({ kind: "turn_done", usage: null });
  await drain();
  card = registry.getSession(session.id);
  assert.equal(card?.state, "idle", "a turn that finishes settles the card as usual");
  assert.equal(card?.workCycle?.active, false);
  assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  await supervisor.withIdleCheckout(session.id, restore);
  assert.equal(restore.mock.callCount(), 1);

  handle.push({ kind: "state", state: "working", activity: null });
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  assert.equal(
    registry.getSession(session.id)?.activity,
    "Model at capacity - retrying in 15s (attempt 1 of 8)",
    "a successful turn resets the backoff",
  );
});

test("a queued capacity retry still blocks checkout restore after the timer fires", async t => {
  const { handle, supervisor, session, continuations } = await startWorking(t);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  const release = deferred();
  handle.setEffort = () => release.promise;
  const control = supervisor.setEffort(session.id, "xhigh");
  const restore = t.mock.fn(async () => {});
  const refused = assert.rejects(supervisor.withIdleCheckout(session.id, restore), /turn to finish/);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0);
  release.resolve();
  await Promise.all([control, refused]);
  await drain();
  assert.equal(restore.mock.callCount(), 0);
  assert.equal(continuations(), 1);
});

test("a pause that lands while the capacity retry waits its turn keeps the retry instead of settling the turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const HOLD = "this session is paused - resume it before sending it anything";
  let gateReads = 0;
  let freezeAtRead = Number.POSITIVE_INFINITY;
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, {
    ...MISSION_TEST_MCP_DEPS,
    pause: { releaseNow: () => null, frozenRefusal: () => (++gateReads >= freezeAtRead ? HOLD : null) },
  });
  const session = await supervisor.start(START);
  handle.push({ kind: "state", state: "working", activity: null });
  await drain();
  const sentBefore = handle.sent.length;
  const continuations = () =>
    handle.sent.slice(sentBefore).filter((turn) => turn.text === CAPACITY_CONTINUATION_PROMPT).length;
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();

  // The retry's own check and the send's first one pass; the freeze lands while the send
  // waits its turn on the session's chain, so the execution-time gate refuses it.
  freezeAtRead = gateReads + 3;
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0, "nothing reached the frozen child");
  const card = registry.getSession(session.id);
  assert.equal(card?.state, "working", "the turn the pause interrupted is not reported finished");
  assert.equal(card?.workCycle?.active, true);

  // Thawed: the retry that was kept fires and continues the work.
  freezeAtRead = Number.POSITIVE_INFINITY;
  t.mock.timers.tick(15_000);
  await drain();
  assert.equal(continuations(), 1, "the kept retry continues the work after the thaw");
});

test("a capacity retry waits out a pause that holds the session without freezing it (an in-process agent)", async (t) => {
  // Pi's driver runs inside the daemon: its pause holds the session but stops no process, so
  // `frozenRefusal` never answers. The automated retry must wait for the resume all the same.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, {
    ...MISSION_TEST_MCP_DEPS,
    pause: { releaseNow: () => null, frozenRefusal: () => null },
  });
  const session = await supervisor.start(START);
  handle.push({ kind: "state", state: "working", activity: null });
  await drain();
  const sentBefore = handle.sent.length;
  const continuations = () =>
    handle.sent.slice(sentBefore).filter((turn) => turn.text === CAPACITY_CONTINUATION_PROMPT).length;
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();

  registry.setSessionPause(session.id, { reason: "operator", phase: "frozen", since: Date.now(), interrupted: null, stopped: false });
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0, "no automated turn while the session is held");
  assert.equal(registry.getSession(session.id)?.workCycle?.active, true, "the interrupted turn is not reported finished");

  registry.setSessionPause(session.id, null);
  t.mock.timers.tick(15_000);
  await drain();
  assert.equal(continuations(), 1, "the kept retry continues the work after the resume");
});

test("a message delivered during the backoff replaces the retry", async (t) => {
  const { handle, registry, supervisor, session, continuations } = await startWorking(t);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();

  assert.equal(await supervisor.send(session.id, { text: "carry on with the tests" }), "started");
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0, "the delivered message already resumed the work");
  handle.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(registry.getSession(session.id)?.state, "idle");
});

test("an interrupt during the backoff cancels the retry and settles the turn", async (t) => {
  const { handle, registry, supervisor, session, continuations } = await startWorking(t);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();

  assert.equal(await supervisor.interrupt(session.id), "interrupted", "the waiting retry was the running work");
  assert.equal(registry.getSession(session.id)?.state, "idle");
  assert.equal(registry.getSession(session.id)?.workCycle?.active, false);
  assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0);
});

test("a model that stays at capacity is reported as a finished turn once the attempts run out", async (t) => {
  const { handle, registry, session, continuations } = await startWorking(t);
  for (let attempt = 1; attempt <= CAPACITY_RETRY_MAX_ATTEMPTS; attempt++) {
    handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
    await drain();
    assert.equal(registry.getSession(session.id)?.state, "working");
    t.mock.timers.tick(capacityRetryPlan(attempt)!.delayMs);
    await drain();
    assert.equal(continuations(), attempt);
    handle.push({ kind: "state", state: "working", activity: null });
  }
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  assert.equal(registry.getSession(session.id)?.state, "idle", "the session is not held busy for ever");
  assert.equal(registry.getSession(session.id)?.workCycle?.active, false);
  assert.equal(getSdkSession(session.id)?.turnInProgress, false);
});

test("a retry that finds the driver already busy leaves that turn to settle the card", async (t) => {
  const { handle, registry, session, continuations } = await startWorking(t);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  handle.sendIfIdle = async () => null;

  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0);
  assert.equal(originOf(session.id, CAPACITY_CONTINUATION_PROMPT), undefined, "the unsent retry claims no authorship");
  assert.equal(registry.getSession(session.id)?.state, "working", "the running turn still owns the card");

  handle.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(registry.getSession(session.id)?.state, "idle");
  assert.equal(getSdkSession(session.id)?.turnInProgress, false);
});

test("a retry the driver refuses settles the card and claims no authorship", async (t) => {
  const { handle, registry, session, continuations } = await startWorking(t);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  handle.sendIfIdle = async () => {
    throw new Error("driver refused the turn");
  };

  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0);
  assert.equal(originOf(session.id, CAPACITY_CONTINUATION_PROMPT), undefined, "the refused retry claims no authorship");
  const card = registry.getSession(session.id);
  assert.equal(card?.state, "idle", "nothing will finish the turn, so it is reported finished");
  assert.equal(card?.workCycle?.active, false);
  assert.equal(getSdkSession(session.id)?.turnInProgress, false, "a restart owes no continuation");
});

/** Every state and work cycle the card was published with, from now on. */
function watchCard(registry: InstanceType<typeof Registry>, id: string) {
  const seen: Array<{ state: string; active?: boolean; generation?: number }> = [];
  registry.subscribe((event: ServerEvent) => {
    if (event.type !== "session_upsert" || event.session.id !== id) return;
    seen.push({
      state: event.session.state,
      active: event.session.workCycle?.active,
      generation: event.session.workCycle?.generation,
    });
  });
  return seen;
}

for (const rebind of ["after", "before"] as const) {
  test(`clearing context during the backoff completes the old turn only once the clear lands (rebind ${rebind} it resolves)`, async (t) => {
    const { handle, registry, supervisor, session, continuations } = await startWorking(t);
    handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
    await drain();
    const oldConversation = registry.getSession(session.id)!.agentSessionId ?? session.id;
    const before = workCycleFor(oldConversation)!;
    assert.equal(before.active, true);
    const duringClear: Array<{ state?: string; active?: boolean }> = [];
    handle.clearContext = async () => {
      duringClear.push({
        state: registry.getSession(session.id)?.state,
        active: workCycleFor(oldConversation)?.active,
      });
      if (rebind === "before") {
        // The replacement's identity reaches the card before the clear call resolves.
        handle.push({
          kind: "bound",
          agentSessionId: "replacement-conversation",
          transcriptPath: null,
          modelId: null,
          pid: null,
          cleared: true,
        });
        await drain();
      }
    };

    assert.equal(await supervisor.clearContext(session.id), true);
    assert.deepEqual(duringClear, [{ state: "working", active: true }], "nothing is reported finished before the clear lands");
    if (rebind === "after") {
      handle.push({
        kind: "bound",
        agentSessionId: "replacement-conversation",
        transcriptPath: null,
        modelId: null,
        pid: null,
        cleared: true,
      });
      await drain();
    }
    const after = workCycleFor(oldConversation)!;
    assert.equal(after.active, false, "the old conversation's turn is completed");
    assert.equal(after.generation, before.generation + 1);
    assert.equal(workCycleFor("replacement-conversation")?.active ?? false, false, "the replacement has no work to complete");
    assert.equal(registry.getSession(session.id)?.state, "idle");
    assert.equal(getSdkSession(session.id)?.turnInProgress, false);
    t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
    await drain();
    assert.equal(continuations(), 0, "the wiped conversation is not continued");
  });
}

test("stopping the session during the backoff sends no retry, even while the stop drains", async (t) => {
  const { handle, registry, supervisor, session, continuations } = await startWorking(t);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  const generation = registry.getSession(session.id)?.workCycle?.generation;
  // A driver that takes longer to exit than the backoff: teardown has not run yet when the
  // timer is due, so only the stop itself can have cancelled the retry.
  let finishStop = (): void => {};
  handle.stop = () => new Promise<void>((resolve) => {
    finishStop = () => {
      handle.stopped = true;
      handle.push({ kind: "exited", reason: "stopped", resumable: true });
      resolve();
    };
  });

  assert.equal(supervisor.requestStop(session.id), true);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0, "a stopping session is not continued");
  const card = registry.getSession(session.id);
  assert.equal(card?.workCycle?.active, true, "the unfinished turn is not reported complete by a stop");
  assert.equal(card?.workCycle?.generation, generation);

  finishStop();
  await drain();
  assert.equal(handle.stopped, true);
  assert.equal(supervisor.handleFor(session.id), null);
});

// A control that set the retry aside and then failed leaves the session live with its work
// unfinished. Without the retry nothing would ever continue or settle that turn.
test("a refused clear during the backoff never reports the turn finished, and keeps the retry", async (t) => {
  const { handle, registry, supervisor, session, continuations } = await startWorking(t);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  const generation = registry.getSession(session.id)?.workCycle?.generation;
  const published = watchCard(registry, session.id);
  handle.clearContext = async () => {
    throw new Error("driver refused the clear");
  };

  await assert.rejects(supervisor.clearContext(session.id), /driver refused the clear/);
  assert.deepEqual(
    published.filter((card) => card.state === "idle" || card.active === false || card.generation !== generation),
    [],
    "no idle card or completed cycle was ever published for a listener to act on",
  );
  const card = registry.getSession(session.id);
  assert.equal(card?.state, "working");
  assert.equal(card?.workCycle?.active, true);
  assert.equal(card?.workCycle?.generation, generation);
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 1, "the unfinished work is still continued");
});

test("a refused stop during the backoff puts the retry back", async (t) => {
  const { handle, registry, supervisor, session, continuations } = await startWorking(t);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  handle.stop = async () => {
    throw new Error("driver refused stop");
  };

  assert.equal(supervisor.requestStop(session.id), true);
  await drain();
  assert.equal(supervisor.handleFor(session.id), handle, "the driver is still live");
  assert.equal(registry.getSession(session.id)?.state, "working");
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 1, "the live session still continues its work");
});

for (const order of ["acknowledgement first", "interrupt refusal first", "turn completion first"] as const) {
  test(`a refused interrupt cannot repeat an accepted capacity continuation (${order})`, async t => {
    const { handle, registry, supervisor, session, continuations } = await startWorking(t);
    const sending = deferred();
    const acknowledge = deferred();
    const refuse = deferred();
    const send = handle.sendIfIdle.bind(handle);
    handle.sendIfIdle = async turn => {
      sending.resolve();
      await acknowledge.promise;
      return send(turn);
    };
    handle.interrupt = async () => {
      await refuse.promise;
      throw new Error("interrupt refused");
    };
    handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
    await drain();
    const delay = capacityRetryPlan(1)!.delayMs;
    t.mock.timers.tick(delay);
    await sending.promise;
    assert.equal(continuations(), 0);
    const interrupted = assert.rejects(supervisor.interrupt(session.id), /interrupt refused/);
    const rejectInterrupt = async () => {
      refuse.resolve();
      await interrupted;
    };
    if (order === "interrupt refusal first") await rejectInterrupt();
    acknowledge.resolve();
    await drain();
    assert.equal(continuations(), 1);
    if (order === "acknowledgement first") await rejectInterrupt();
    handle.push({ kind: "turn_done", usage: null });
    await drain();
    if (order === "turn completion first") await rejectInterrupt();
    t.mock.timers.tick(delay);
    await drain();
    assert.equal(continuations(), 1);
    assert.equal(registry.getSession(session.id)?.state, "idle");
    assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  });
}

test("a refused interrupt during the backoff puts the retry back", async (t) => {
  const { handle, registry, supervisor, session, continuations } = await startWorking(t);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  handle.interrupt = async () => {
    throw new Error("driver refused the interrupt");
  };

  await assert.rejects(supervisor.interrupt(session.id), /driver refused the interrupt/);
  assert.equal(registry.getSession(session.id)?.state, "working");
  assert.equal(registry.getSession(session.id)?.workCycle?.active, true);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 1);
});

test("a capacity failure with a queued turn keeps the cycle open until that turn ends", async (t) => {
  const { handle, registry, supervisor, session, continuations } = await startWorking(t);
  handle.send = async (turn) => {
    handle.sent.push(turn);
    return "queued";
  };
  assert.equal(await supervisor.send(session.id, { text: "and then run the tests" }), "queued");
  const generation = registry.getSession(session.id)?.workCycle?.generation;
  const published = watchCard(registry, session.id);
  const usage = { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, modelId: "claude-test", costUsd: null };

  handle.push({ kind: "turn_done", usage, failure: CAPACITY });
  await drain();
  assert.deepEqual(
    published.filter((card) => card.state === "idle" || card.active === false || card.generation !== generation),
    [],
    "no completion is published while the queued turn still has the unfinished work",
  );
  assert.equal(registry.getSession(session.id)?.state, "working");
  assert.equal(registry.getSession(session.id)?.workCycle?.active, true);
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0, "the queued turn is the retry");

  handle.push({ kind: "turn_done", usage: null });
  await drain();
  const card = registry.getSession(session.id);
  assert.equal(card?.state, "idle", "the queued turn's completion settles the card");
  assert.equal(card?.workCycle?.active, false);
  assert.equal(card?.workCycle?.generation, generation! + 1);
});

for (const continuing of [true, false]) {
  test(`a capacity result before a steer acknowledgement preserves ${continuing ? "the observed continuation" : "durable retry ownership"}`, async (t) => {
    const { handle, registry, supervisor, session, continuations } = await startWorking(t);
    t.after(() => supervisor.stopAll());
    const id = session.id;
    const generation = registry.getSession(id)?.workCycle?.generation;
    handle.send = async (turn) => {
      handle.sent.push(turn);
      handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
      await drain();
      assert.equal(getSdkSession(id)?.turnInProgress, true, "the provisional send still owns the pending work");
      if (continuing) {
        handle.push({ kind: "state", state: "working", activity: "reading the follow-up" });
        await drain();
        assert.equal(registry.getSession(id)?.activity, "reading the follow-up");
      }
      return "steered";
    };

    assert.equal(await supervisor.send(id, { text: "then run the tests" }), "steered");
    assert.equal(getSdkSession(id)?.turnInProgress, true, "the acknowledgement keeps the work recoverable");
    assert.equal(registry.getSession(id)?.workCycle?.generation, generation);
    assert.equal(supervisor.hasInFlightWork(), continuing);
    t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
    await drain();
    assert.equal(continuations(), continuing ? 0 : 1, "only a steer folded into the failed turn needs a retry");
    assert.equal(supervisor.hasInFlightWork(), true);

    handle.push({ kind: "turn_done", usage: null });
    await drain();
    assert.equal(registry.getSession(id)?.workCycle?.generation, generation! + 1);
    assert.equal(getSdkSession(id)?.turnInProgress, false);
    assert.equal(supervisor.hasInFlightWork(), false);
  });
}

for (const expiry of ["during preparation", "before the timer"] as const) test(`drain retains a capacity retry when expiry is ${expiry}`, async (t) => {
  const expiresWhilePreparing = expiry === "during preparation";
  const { liveRun } = await import("../src/server/live-run.ts");
  t.mock.timers.enable({ apis: ["setTimeout"], now: 1_000_000 });
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start(START);
  assert.equal(supervisor.hasInFlightWork(), true);
  admitting = false;
  await assert.rejects(supervisor.send(session.id, { text: "must remain unsent" }), /draining/);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  assert.equal(supervisor.hasInFlightWork(), false, "a pending retry is not an active call");
  assert.equal(getSdkSession(session.id)?.turnInProgress, true, "unfinished retry is durable across shutdown");
  const sends = handle.sent.length;
  let prepared = false;
  if (expiresWhilePreparing) {
    admitting = true;
    handle.sendIfIdle = async (_turn, assertCanSubmit) => {
      prepared = true;
      admitting = false;
      assertCanSubmit?.();
      return "started";
    };
  }
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(prepared, expiresWhilePreparing);
  assert.equal(handle.sent.length, sends, "deadline blocks the retry's send");
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  assert.equal(supervisor.hasInFlightWork(), false, "deferred retry does not block daemon shutdown");
  await assert.rejects(supervisor.withIdleCheckout(session.id, async () => assert.fail("checkout is still owned")), /turn to finish/);
});

test("expiry during driver preparation refuses a serialized send and rolls back its durable reservation", async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const handle = fakeHandle();
  const handoff = async (turn: SdkTurn, assertCanSubmit?: () => void) => {
    await Promise.resolve();
    admitting = false;
    assertCanSubmit?.();
    handle.sent.push(turn);
    return "started" as const;
  };
  handle.send = handoff;
  handle.sendIfIdle = handoff;
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start({ ...START, prompt: "" });
  for (const method of ["send", "sendWhenIdle"] as const) {
    admitting = true;
    await assert.rejects(supervisor[method](session.id, { text: "wait for next startup" }), LiveRunDraining);
    assert.equal(getSdkSession(session.id)?.turnInProgress, false);
    assert.equal(supervisor.hasInFlightWork(), false);
    assert.equal(handle.sent.length, 0);
  }
});

test("SDK expiry during driver preparation declines turn one before adopting a session", async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  const id = "sdk:expired-during-driver-start";
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const fake = withFakeDriver(async (opts) => {
    await Promise.resolve();
    admitting = false;
    opts.assertCanStart?.();
    return fakeHandle();
  });
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  await assert.rejects(supervisor.start({ ...START, sessionId: id }), LiveRunDraining);
  assert.equal(fake.calls.length, 1);
  assert.equal(supervisor.hasInFlightWork(), false);
  assert.equal(registry.getSession(id), undefined);
  assert.equal(getSdkSession(id), null);
});

test("live expiry at the serialized capacity retry send leaves the original turn unfinished", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start(START);
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  let checks = 0;
  t.mock.method(liveRun, "allowsStart", () => ++checks === 1);
  const sends = handle.sent.length;
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.ok(checks >= 2, "the retry reached the serialized admission gate");
  assert.equal(handle.sent.length, sends);
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
});

test("a capacity retry refused at the final admission gate remains unfinished until restart", async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const { handle, supervisor, session, continuations } = await startWorking(t);
  t.after(() => supervisor.stopAll());
  handle.push({ kind: "bound", agentSessionId: "native-late-capacity-retry", transcriptPath: null, modelId: null, pid: null });
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  let driverRefusals = 0;
  handle.sendIfIdle = async (turn, assertCanSubmit) => {
    assert.equal(turn.text, CAPACITY_CONTINUATION_PROMPT);
    await Promise.resolve();
    admitting = false;
    try {
      assertCanSubmit?.();
    } catch (error) {
      if (error instanceof LiveRunDraining) driverRefusals++;
      throw error;
    }
    handle.sent.push(turn);
    return "started";
  };
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(driverRefusals, 1);
  assert.equal(continuations(), 0);
  assert.equal(supervisor.hasInFlightWork(), false, "deferred recovery leaves shutdown free to proceed");
  assert.equal(getSdkSession(session.id)?.turnInProgress, true, "the refused retry did not finish the earlier turn");
  await supervisor.stopAll();
  assert.equal(getSdkSession(session.id)?.status, "suspended");
  const restoredHandle = fakeHandle();
  const replacement = withFakeDriver(async () => restoredHandle);
  const restarted = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  try {
    admitting = true;
    await restarted.restore();
    assert.deepEqual(restoredHandle.sent.map(turn => turn.text), [RESTART_CONTINUATION_PROMPT]);
  } finally {
    await restarted.stopAll();
    replacement.restore();
  }
});

test("an ordinary refused send keeps a pending capacity retry durable", async t => {
  const { handle, supervisor, session, continuations } = await startWorking(t);
  t.after(() => supervisor.stopAll());
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  handle.send = async () => { throw new Error("driver refused"); };
  await assert.rejects(supervisor.send(session.id, { text: "Try a smaller task" }), /driver refused/);
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 1);
});

test("a refused human send preserves an existing capacity recovery marker", async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const { handle, supervisor, session } = await startWorking(t);
  t.after(() => supervisor.stopAll());
  handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
  await drain();
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  handle.send = async (_turn, assertCanSubmit) => {
    admitting = false;
    assertCanSubmit?.();
    return "started";
  };
  await assert.rejects(supervisor.send(session.id, { text: "Try a smaller task" }), LiveRunDraining);
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  assert.equal(supervisor.hasInFlightWork(), false);
});

for (const path of ["send", "sendWhenIdle"] as const) {
  test(`${path}: a drain-refused replacement keeps the interrupted turn's checkout intact`, async t => {
    const { LiveRun, liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
    let now = 0;
    const run = new LiveRun(100, () => now);
    t.mock.method(liveRun, "allowsStart", () => run.allowsStart());
    const { handle, supervisor, session } = await startWorking(t);
    t.after(() => supervisor.stopAll());
    const refuse = async (_turn: SdkTurn, assertCanSubmit?: () => void) => {
      // The older turn fails while the new turn owns a provisional slot. The pump does not
      // schedule a retry because it expects that slot to replace the failed turn.
      handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
      await drain();
      now = 100;
      assertCanSubmit?.();
      return "started" as const;
    };
    handle.send = refuse;
    handle.sendIfIdle = refuse;
    await assert.rejects(supervisor[path](session.id, { text: "Replacement" }), LiveRunDraining);
    assert.equal(getSdkSession(session.id)?.turnInProgress, true);
    assert.equal(supervisor.hasInFlightWork(), false, "owed recovery must not block timed shutdown");
    await assert.rejects(supervisor.withIdleCheckout(session.id, async () => {
      assert.fail("the recovery turn still owns the checkout");
    }), /turn to finish/);
  });

  test(`${path}: a capacity completion before the new turn acknowledgement keeps its retry`, async t => {
    const { handle, supervisor, session, continuations } = await startWorking(t);
    t.after(() => supervisor.stopAll());
    handle.push({ kind: "turn_done", usage: null });
    await drain();
    const send = async () => {
      handle.push({ kind: "state", state: "working", activity: null });
      handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
      await drain();
      return "started" as const;
    };
    const original = handle.sendIfIdle;
    handle.send = send;
    handle.sendIfIdle = send;
    assert.equal(await supervisor[path](session.id, { text: "Start a fast turn" }), "started");
    assert.equal(getSdkSession(session.id)?.turnInProgress, true);
    handle.sendIfIdle = original;
    t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
    await drain();
    assert.equal(continuations(), 1);
  });

  test(`${path}: a refused send restores the older turn's deferred idle`, async t => {
    const { handle, registry, supervisor, session } = await startWorking(t);
    t.after(() => supervisor.stopAll());
    const refuse = async () => {
      handle.push({ kind: "turn_done", usage: null });
      await drain();
      assert.equal(registry.getSession(session.id)?.state, "working");
      throw new Error("driver refused");
    };
    handle.send = refuse;
    handle.sendIfIdle = refuse;
    await assert.rejects(supervisor[path](session.id, { text: "Not accepted" }), /driver refused/);
    assert.equal(registry.getSession(session.id)?.state, "idle");
    assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  });
}

for (const path of ["send", "sendWhenIdle"] as const) test(`${path}: late refusal cannot resurrect a driver whose event stream ended`, async t => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start({ ...START, prompt: "" });
  const refuse = async () => {
    handle.push({ kind: "state", state: "working", activity: null });
    await drain();
    handle.end();
    await drain();
    assert.equal(supervisor.handleFor(session.id), null);
    assert.equal(supervisor.hasInFlightWork(), false);
    throw new Error("ended driver refused");
  };
  handle.send = refuse;
  handle.sendIfIdle = refuse;
  await assert.rejects(supervisor[path](session.id, { text: "not accepted" }), /ended driver refused/);
  assert.equal(supervisor.hasInFlightWork(), false, "an ended handle cannot reacquire live drain ownership");
  assert.equal(getSdkSession(session.id)?.turnInProgress, true, "the observed turn remains recoverable");
});

test("a late steer acknowledgement cannot change a replacement driver", async t => {
  const old = fakeHandle();
  const fake = withFakeDriver(async () => old);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start(START);
  const entered = deferred();
  const release = deferred();
  t.after(release.resolve);
  old.send = async () => { entered.resolve(); await release.promise; return "steered"; };
  const pending = supervisor.send(session.id, { text: "old steer" });
  await entered.promise;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  old.end();
  await drain();
  t.mock.timers.tick(9_000);
  assert.equal(registry.getSession(session.id), undefined);
  const replacement = fakeHandle();
  supervisor.adopt({ registration: { id: session.id, agent: "claude", name: "replacement", cwd: START.cwd },
    handle: replacement, durable: { taskId: null, model: null, effort: null, turnInProgress: true } });
  assert.equal(supervisor.hasInFlightWork(), true);
  release.resolve();
  assert.equal(await pending, "steered");
  assert.equal(supervisor.handleFor(session.id), replacement);
  assert.equal(supervisor.hasInFlightWork(), true);
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  replacement.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(supervisor.hasInFlightWork(), false);
});

test("a refused send cannot revive recovery already completed by a driver turn", async t => {
  const { handle, supervisor, session } = await startWorking(t);
  t.after(() => supervisor.stopAll());
  const id = session.id;
  const finishDriverTurn = async () => {
    // A driver can start its own follow-up while the caller is awaiting acceptance.
    handle.push({ kind: "state", state: "working", activity: null });
    handle.push({ kind: "turn_done", usage: null });
    await drain();
    assert.equal(getSdkSession(id)?.turnInProgress, false, "the driver completed the older work");
  };
  for (const path of ["send", "sendWhenIdle"] as const) {
    handle.push({ kind: "state", state: "working", activity: null });
    handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
    await drain();
    assert.equal(getSdkSession(id)?.turnInProgress, true);
    assert.equal(supervisor.hasInFlightWork(), false);
    handle.send = async () => { await finishDriverTurn(); throw new Error("driver refused"); };
    handle.sendIfIdle = async () => { await finishDriverTurn(); return null; };
    if (path === "send") await assert.rejects(supervisor.send(id, { text: "Follow-up" }), /driver refused/);
    else assert.equal(await supervisor.sendWhenIdle(id, { text: "Follow-up" }), null);
    assert.equal(getSdkSession(id)?.turnInProgress, false, path);
    const restore = t.mock.fn(async () => {});
    await supervisor.withIdleCheckout(id, restore);
    assert.equal(restore.mock.callCount(), 1);
  }
});

test("recovery owed by a resumed SDK session survives errors and idle-only refusal", async t => {
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start({ ...START, prompt: "" });
  t.after(() => supervisor.stopAll());
  setSdkSessionTurnInProgress(session.id, true);
  assert.equal(supervisor.hasInFlightWork(), false);
  const refuse = async () => { throw new Error("driver refused"); };
  handle.send = refuse;
  handle.sendIfIdle = refuse;
  for (const path of ["send", "sendWhenIdle"] as const) {
    await assert.rejects(supervisor[path](session.id, { text: "Continue" }), /driver refused/);
    assert.equal(getSdkSession(session.id)?.turnInProgress, true, path);
  }
  handle.sendIfIdle = async () => null;
  assert.equal(await supervisor.sendWhenIdle(session.id, { text: "Continue" }), null);
  assert.equal(getSdkSession(session.id)?.turnInProgress, true);
  assert.equal(supervisor.hasInFlightWork(), false);
});

for (const path of ["send", "sendWhenIdle"] as const) test(`${path}: a refusal cannot revive recovery from a cleared conversation`, async t => {
  // Claude can accept /clear before the CLI reports the new conversation identity.
  const clearContext = t.mock.fn(async () => {});
  const handle = Object.assign(fakeHandle(), { clearContext });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start({ ...START, prompt: "" });
  t.after(() => supervisor.stopAll());
  const id = session.id;
  handle.push({ kind: "bound", agentSessionId: "before-clear", transcriptPath: null, modelId: null, pid: null });
  await drain();
  // A resumed session whose continuation was refused owes durable recovery but has no live turn.
  setSdkSessionTurnInProgress(id, true);
  assert.equal(supervisor.hasInFlightWork(), false);
  assert.equal(await supervisor.clearContext(id), true);
  assert.equal(clearContext.mock.callCount(), 1);
  assert.equal(getSdkSession(id)?.turnInProgress, true, "clear has not bound its replacement yet");

  const consumeClear = async () => {
    handle.push({ kind: "bound", cleared: true, agentSessionId: "after-clear", transcriptPath: null, modelId: null, pid: null });
    await drain();
    assert.equal(getSdkSession(id)?.agentSessionId, "after-clear");
    assert.equal(getSdkSession(id)?.turnInProgress, true, "the pending send still owns its provisional slot");
  };
  const replacement = "not accepted in the replacement conversation";
  if (path === "send") {
    t.mock.method(handle, "send", async () => { await consumeClear(); throw new Error("driver refused"); });
    await assert.rejects(supervisor.send(id, { text: replacement }), /driver refused/);
  } else {
    t.mock.method(handle, "sendIfIdle", async () => { await consumeClear(); return null; });
    assert.equal(await supervisor.sendWhenIdle(id, { text: replacement }), null);
  }
  assert.equal(getSdkSession(id)?.turnInProgress, false, "rollback must not revive the older conversation's recovery");
});

for (const path of ["send", "sendWhenIdle"] as const) test(`${path}: a cleared binding cannot restore the older capacity failure`, async t => {
  const { handle, supervisor, session, continuations } = await startWorking(t);
  t.after(() => supervisor.stopAll());
  const refuse = async () => {
    handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
    await drain();
    handle.push({ kind: "bound", cleared: true, agentSessionId: "cleared-after-capacity", transcriptPath: null, modelId: null, pid: null });
    await drain();
    throw new Error("new conversation send refused");
  };
  handle.send = refuse;
  handle.sendIfIdle = refuse;
  await assert.rejects(supervisor[path](session.id, { text: "not accepted after clear" }), /new conversation send refused/);
  assert.equal(getSdkSession(session.id)?.agentSessionId, "cleared-after-capacity");
  assert.equal(getSdkSession(session.id)?.turnInProgress, false, "the old failed turn is not recovery for the new context");
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0, "no old continuation enters the replacement conversation");
  assert.equal(supervisor.hasInFlightWork(), false);
});

for (const path of ["send", "sendWhenIdle"] as const) test(`${path}: a delayed clear binding keeps the new accepted turn owned`, async t => {
  const handle = Object.assign(fakeHandle(), { clearContext: async () => {} });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start({ ...START, prompt: "" });
  t.after(() => supervisor.stopAll());
  const id = session.id;
  handle.push({ kind: "bound", agentSessionId: "accepted-before-clear", transcriptPath: null, modelId: null, pid: null });
  await drain();
  setSdkSessionTurnInProgress(id, true);
  assert.equal(await supervisor.clearContext(id), true);
  const accept = async () => {
    handle.push({ kind: "bound", cleared: true, agentSessionId: "accepted-after-clear", transcriptPath: null, modelId: null, pid: null });
    await drain();
    assert.equal(getSdkSession(id)?.turnInProgress, true, "the new send retains its durable provisional slot");
    return "started" as const;
  };
  handle.send = accept;
  handle.sendIfIdle = accept;
  assert.equal(await supervisor[path](id, { text: "accepted in the new conversation" }), "started");
  assert.equal(supervisor.hasInFlightWork(), true, "drain cannot exit between acceptance and the first driver frame");
  handle.push({ kind: "state", state: "working", activity: null });
  handle.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(getSdkSession(id)?.turnInProgress, false);
  assert.equal(supervisor.hasInFlightWork(), false);
});

for (const [path, retireWithResults] of [
  ["send", false], ["sendWhenIdle", false], ["send", true], ["sendWhenIdle", true],
] as const) test(`${path}: an acknowledged replacement survives a delayed clear (${retireWithResults ? "old results" : "no old results"})`, async t => {
  const handle = Object.assign(fakeHandle(), { clearContext: async () => {} });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start({ ...START, prompt: "" });
  t.after(() => supervisor.stopAll());
  const id = session.id;
  const oldKey = `${path}-${retireWithResults}-before-late-clear`;
  const newKey = `${path}-${retireWithResults}-after-late-clear`;
  handle.push({ kind: "bound", agentSessionId: oldKey, transcriptPath: null, modelId: null, pid: null });
  handle.push({ kind: "state", state: "working", activity: null });
  await drain();
  const oldCycle = workCycleFor(oldKey)!;
  assert.equal(oldCycle.active, true);

  assert.equal(await supervisor.clearContext(id), true);
  assert.equal(await supervisor[path](id, { text: "Accepted before the clear binding was observed" }), "started");
  assert.equal(getSdkSession(id)?.agentSessionId, oldKey, "the replacement send settled first");
  if (retireWithResults) {
    // The driver can already be idle when it accepts the new turn while the supervisor
    // has not processed the preceding result yet.
    handle.push({ kind: "turn_done", usage: null });
    await drain();
    assert.equal(getSdkSession(id)?.turnInProgress, true, "the old result spends only its own slot");
    assert.equal(supervisor.hasInFlightWork(), true);
  }
  handle.push({ kind: "bound", cleared: true, agentSessionId: newKey, transcriptPath: null, modelId: null, pid: null });
  await drain();

  assert.equal(getSdkSession(id)?.agentSessionId, newKey);
  assert.equal(getSdkSession(id)?.turnInProgress, true, "restart still owes the accepted turn");
  assert.equal(supervisor.hasOutstandingTurn(id), true);
  assert.equal(supervisor.hasInFlightWork(), true, "drain still owns the accepted turn");
  await assert.rejects(supervisor.withIdleCheckout(id, async () => {}), /Wait for the winning SDK turn/);
  assert.equal(workCycleFor(oldKey)?.generation, oldCycle.generation + 1);
  assert.equal(workCycleFor(oldKey)?.active, false);
  assert.equal(workCycleFor(newKey)?.active ?? false, false, "binding does not invent a work cycle");

  handle.push({ kind: "state", state: "working", activity: null });
  await drain();
  const newCycle = workCycleFor(newKey)!;
  assert.equal(newCycle.active, true);
  assert.equal(getSdkSession(id)?.turnInProgress, true);
  assert.equal(supervisor.hasInFlightWork(), true);
  handle.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(getSdkSession(id)?.turnInProgress, false);
  assert.equal(supervisor.hasOutstandingTurn(id), false);
  assert.equal(supervisor.hasInFlightWork(), false);
  assert.equal(workCycleFor(newKey)?.generation, newCycle.generation + 1);
  assert.equal(workCycleFor(newKey)?.active, false);
  assert.equal(workCycleFor(oldKey)?.generation, oldCycle.generation + 1, "only the replacement completes now");
});

test("a completed send does not keep drain open when an acknowledged clear never binds", async t => {
  const handle = Object.assign(fakeHandle(), { clearContext: async () => {} });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start({ ...START, prompt: "" });
  t.after(() => supervisor.stopAll());
  assert.equal(await supervisor.clearContext(session.id), true);
  assert.equal(await supervisor.send(session.id, { text: "Accepted without a reported rotation" }), "started");
  handle.push({ kind: "state", state: "working", activity: null });
  handle.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  assert.equal(supervisor.hasInFlightWork(), false, "an unreported clear is not itself live work");
  handle.push({ kind: "bound", cleared: true, agentSessionId: "clear-after-completion", transcriptPath: null, modelId: null, pid: null });
  await drain();
  assert.equal(getSdkSession(session.id)?.turnInProgress, false, "binding cannot resurrect a completed turn");
  assert.equal(supervisor.hasOutstandingTurn(session.id), false);
});

test("a retiring capacity failure cannot retry after an acknowledged clear, even if the next send is refused before binding", async t => {
  const { handle, supervisor, session, continuations } = await startWorking(t);
  t.after(() => supervisor.stopAll());
  handle.clearContext = async () => {};
  assert.equal(await supervisor.clearContext(session.id), true);
  const refuse = async () => {
    handle.push({ kind: "turn_done", usage: null, failure: CAPACITY });
    await drain();
    throw new Error("replacement send refused");
  };
  handle.send = refuse;
  await assert.rejects(supervisor.send(session.id, { text: "Not accepted" }), /replacement send refused/);
  assert.equal(supervisor.hasOutstandingTurn(session.id), false);
  assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  t.mock.timers.tick(capacityRetryPlan(1)!.delayMs);
  await drain();
  assert.equal(continuations(), 0, "no retry of the retired work while the reported binding is delayed");
});

test("a steer before a delayed clear consumes only the retiring turn's result", async t => {
  const handle = Object.assign(fakeHandle(), { clearContext: async () => {} });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start({ ...START, prompt: "" });
  t.after(() => supervisor.stopAll());
  assert.equal(await supervisor.clearContext(session.id), true);
  handle.send = async () => {
    handle.push({ kind: "state", state: "working", activity: null });
    handle.push({ kind: "turn_done", usage: null });
    await drain();
    return "steered" as const;
  };
  assert.equal(await supervisor.send(session.id, { text: "Added to the retiring turn" }), "steered");
  assert.equal(supervisor.hasInFlightWork(), false, "a steer that already completed never starts a second turn");
  handle.push({ kind: "bound", cleared: true, agentSessionId: "after-steering-clear", transcriptPath: null, modelId: null, pid: null });
  await drain();
  assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  assert.equal(supervisor.hasOutstandingTurn(session.id), false);
});

test("a late clear acknowledgement cannot carry retiring work over to a replacement driver", async t => {
  const old = fakeHandle();
  const entered = deferred();
  const release = deferred();
  t.after(release.resolve);
  old.clearContext = async () => { entered.resolve(); await release.promise; };
  const fake = withFakeDriver(async () => old);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const { id } = await supervisor.start(START);
  const clearing = supervisor.clearContext(id);
  await entered.promise;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  old.end();
  await drain();
  t.mock.timers.tick(9_000);
  assert.equal(registry.getSession(id), undefined);

  const replacement = Object.assign(fakeHandle(), { clearContext: async () => {} });
  supervisor.adopt({ registration: { id, agent: "claude", name: "replacement", cwd: START.cwd },
    handle: replacement, durable: { taskId: null, model: null, effort: null, turnInProgress: false } });
  assert.equal(await supervisor.clearContext(id), true);
  assert.equal(await supervisor.send(id, { text: "Accepted by the replacement handle" }), "started");
  release.resolve();
  assert.equal(await clearing, true);
  replacement.push({ kind: "bound", cleared: true, agentSessionId: "replacement-handle-clear", transcriptPath: null, modelId: null, pid: null });
  await drain();
  assert.equal(supervisor.handleFor(id), replacement);
  assert.equal(getSdkSession(id)?.turnInProgress, true);
  assert.equal(supervisor.hasInFlightWork(), true);
  replacement.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(supervisor.hasInFlightWork(), false);
});

test("a successful active SDK turn persists completion after live expiry before shutdown", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  const handle = fakeHandle();
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const session = await supervisor.start(START);
  t.after(() => supervisor.stopAll());
  t.mock.method(liveRun, "allowsStart", () => false);
  assert.equal(supervisor.hasInFlightWork(), true);
  handle.push({ kind: "turn_done", usage: null });
  await drain();
  assert.equal(handle.stopped, false, "expiry cannot cancel the active handle");
  assert.equal(supervisor.hasInFlightWork(), false);
  assert.equal(getSdkSession(session.id)?.turnInProgress, false);
  await supervisor.stopAll();
  assert.equal(getSdkSession(session.id)?.status, "suspended");
});

test("a pidless SDK shutdown stays pending after a failed stop until the driver confirms closure", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2_000_000 });
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { endManagedEpisode, managedEpisode } = await import("../src/server/managed-episodes.ts");
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  t.after(() => { applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: false}); });
  let confirmClose!: () => void;
  const handle = Object.assign(fakeHandle(), {runtimeClosed: new Promise<void>(resolve => {confirmClose = resolve;})});
  handle.stop = async () => { throw new Error("fixture driver refused stop"); };
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, MISSION_TEST_MCP_DEPS);
  const tasks = new TaskManager(registry, undefined, supervisor);
  t.after(() => tasks.stopMissionSessionClosures());
  const session = await supervisor.start({...START, cwd: tempDir("pidless-shutdown-")});
  handle.push({kind: "bound", agentSessionId: "pidless-native", transcriptPath: null, modelId: null, pid: null});
  await drain();
  registry.applyDiscovery([]);
  const episode = registry.getSession(session.id)!.managedEpisode!;
  assert.ok(episode);
  const shutdown = () => openDb().prepare("SELECT shutdown_at, shutdown_session_id FROM managed_episodes WHERE id=?").get(episode.id)!;
  endManagedEpisode(episode.id);
  await tasks.sweepMissionSessionClosures();
  assert.match(managedEpisode(episode.id)?.holdReason ?? "", /fixture driver refused stop/);
  assert.equal(shutdown().shutdown_at, null);
  handle.end();
  await drain();
  t.mock.timers.tick(9_000);
  await drain();
  assert.equal(registry.getSession(session.id), undefined);
  assert.equal(supervisor.handleFor(session.id), null);
  assert.equal(getSdkSessionProcess(session.id), null);
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ending");
  assert.equal(managedEpisode(episode.id)?.holdReason, "Runtime departure has not been verified");
  assert.equal(shutdown().shutdown_at, null);
  confirmClose();
  await drain();
  await tasks.sweepMissionSessionClosures();
  assert.equal(managedEpisode(episode.id)?.state, "ended");
  assert.equal(managedEpisode(episode.id)?.holdReason, null);
  assert.ok(shutdown().shutdown_at);
  assert.equal(shutdown().shutdown_session_id, session.id);
});

test("a late runtime closure cannot confirm a replacement SDK driver", async () => {
  const {recordSdkRuntimeClosed, sdkRuntimeClosed} = await import("../src/server/sdk/store.ts");
  const row = {...START, id: "sdk:late-closure", agentSessionId: "same-native", status: "running" as const, turnInProgress: false};
  const original = upsertSdkSession(row);
  const successor = upsertSdkSession(row);
  recordSdkRuntimeClosed(row.id, original);
  assert.equal(sdkRuntimeClosed(row.id), false);
  recordSdkRuntimeClosed(row.id, successor);
  assert.equal(sdkRuntimeClosed(row.id), true);
  upsertSdkSession(row);
  assert.equal(sdkRuntimeClosed(row.id), false);
});

/** A fake driver that answers Remote Control as the Claude driver does, recording each call. */
function remoteHandle(calls: boolean[], enable?: () => Promise<void>): FakeHandle {
  const handle = fakeHandle() as FakeHandle & { setRemoteControl: unknown; remoteControlAvailable: boolean };
  handle.remoteControlAvailable = true;
  handle.setRemoteControl = async (enabled: boolean) => {
    calls.push(enabled);
    if (!enabled) return { state: "off" as const };
    await enable?.();
    return calls.at(-1) === false
      ? { state: "off" as const }
      : { state: "on" as const, url: "https://claude.ai/code/session_sup", bridgeId: "cse_sup" };
  };
  return handle;
}

test("Remote Control survives a restart and ends only with the session (D17)", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { REMOTE_CONTROL_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
  const setFlag = (enabled: boolean) =>
    assert.equal(applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled }).ok, true);
  setFlag(true);
  t.after(() => setFlag(false));
  const calls: boolean[] = [];
  const handles = [remoteHandle(calls), remoteHandle(calls), remoteHandle(calls)];
  const first = handles[0]!;
  const fake = withFakeDriver(async () => handles.shift()!);
  t.after(fake.restore);

  const original = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => original.stopAll());
  const session = await original.start({ ...START, taskId: null });
  first.push({ kind: "bound", agentSessionId: "remote-thread", transcriptPath: null, modelId: null, pid: null });
  await drain();
  assert.equal(original.offersRemoteControl(session.id), true);
  assert.deepEqual(await original.setRemoteControl(session.id, true), { state: "on", url: "https://claude.ai/code/session_sup", bridgeId: "cse_sup" });
  assert.equal(getSdkSessionRemoteControl(session.id)?.wanted, true);

  // A daemon restart keeps it: the relaunch is handed the remote session to reattach.
  await original.stopAll();
  assert.equal(getSdkSessionRemoteControl(session.id)?.wanted, true);
  const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => restored.stopAll());
  await restored.restore();
  assert.equal(fake.calls[1]?.resume, "remote-thread");
  // Named as the restored card is named (`restoredName`): a session with no task and no stored
  // name by its checkout's folder.
  assert.deepEqual(fake.calls[1]?.remoteControl, { wanted: true, bridgeId: "cse_sup", name: "one" });

  // An ending stop (Kill, a settled task, Continue in terminal) forgets the remote session and
  // tells the CLI. A plain stop (hibernate, a dispatch cleanup, a resident relaunch) never does.
  const before = calls.length;
  await restored.stop(session.id, { endRemoteControl: true });
  assert.deepEqual(calls.slice(before), [false], "the ending stop turned Remote Control off");
  const ended = getSdkSessionRemoteControl(session.id);
  assert.equal(ended?.wanted, false);
  assert.equal(ended?.bridgeId, null);
  assert.equal(ended?.url, null);
});

test("with the flag off a stored Remote Control is inert on relaunch", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { REMOTE_CONTROL_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const setFlag = (enabled: boolean) =>
    assert.equal(applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled }).ok, true);
  setFlag(true);
  t.after(() => setFlag(false));
  const calls: boolean[] = [];
  const handles = [remoteHandle(calls), remoteHandle(calls)];
  const first = handles[0]!;
  const fake = withFakeDriver(async () => handles.shift()!);
  t.after(fake.restore);
  const original = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => original.stopAll());
  const session = await original.start({ ...START, taskId: null });
  first.push({ kind: "bound", agentSessionId: "inert-thread", transcriptPath: null, modelId: null, pid: null });
  await drain();
  await original.setRemoteControl(session.id, true);
  await original.stopAll();

  setFlag(false);
  const restored = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => restored.stopAll());
  await restored.restore();
  assert.equal(fake.calls[1]?.resume, "inert-thread");
  assert.equal(fake.calls[1]?.remoteControl, undefined);
});

test("turning Remote Control off does not wait behind an enable still connecting", async (t) => {
  const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
  const calls: boolean[] = [];
  const connecting = deferred();
  const handle = remoteHandle(calls, () => connecting.promise);
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start({ ...START, taskId: null });
  await drain();

  const enabling = supervisor.setRemoteControl(session.id, true);
  await drain();
  assert.deepEqual(await supervisor.setRemoteControl(session.id, false), { state: "off" });
  assert.deepEqual(calls, [true, false]);
  connecting.resolve();
  assert.deepEqual(await enabling, { state: "off" }, "the overtaken enable answers off");
  assert.equal(getSdkSessionRemoteControl(session.id)?.wanted, false);
});

test("a stop that does not end the session keeps Remote Control for the next launch (D17)", async (t) => {
  const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
  const calls: boolean[] = [];
  const handle = remoteHandle(calls);
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start({ ...START, taskId: null });
  await drain();
  await supervisor.setRemoteControl(session.id, true);
  // Hibernation is a real keep caller: it stops through a plain `stop`, as a dispatch cleanup does.
  await supervisor.hibernate(session.id);
  assert.deepEqual(calls, [true], "hibernating never tells the CLI to turn it off");
  const kept = getSdkSessionRemoteControl(session.id);
  assert.equal(kept?.wanted, true);
  assert.equal(kept?.bridgeId, "cse_sup");
});

/** `remoteHandle`, with its disable answered by `disable` instead of at once. */
function closingHandle(calls: boolean[], disable: () => Promise<void>): FakeHandle {
  const handle = remoteHandle(calls);
  const enable = handle.setRemoteControl!.bind(handle);
  handle.setRemoteControl = async (enabled: boolean, name: string) => {
    if (enabled) return enable(true, name);
    calls.push(false);
    await disable();
    return { state: "off" as const };
  };
  return handle;
}

test("a second ending stop waits for the close in flight, and the row clears only once the CLI confirms (D17)", async (t) => {
  const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
  const calls: boolean[] = [];
  const closed = deferred();
  const handle = closingHandle(calls, () => closed.promise);
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start({ ...START, taskId: null });
  await drain();
  await supervisor.setRemoteControl(session.id, true);

  // The settled-task closure asks for the stop and then waits for it, both as a session end.
  const requested = supervisor.requestStop(session.id, { endRemoteControl: true });
  const first = supervisor.stop(session.id, { endRemoteControl: true });
  const second = supervisor.stop(session.id, { endRemoteControl: true });
  await drain();
  assert.ok(requested);
  assert.deepEqual(calls, [true, false], "the CLI is asked to close once");
  assert.equal(getSdkSessionRemoteControl(session.id)?.wanted, true, "nothing is forgotten before the CLI answers");
  let secondDone = false;
  void second.then(() => { secondDone = true; });
  await drain();
  assert.equal(secondDone, false, "the second stop does not cut the close off");
  closed.resolve();
  await Promise.all([first, second]);
  const ended = getSdkSessionRemoteControl(session.id);
  assert.deepEqual([ended?.wanted, ended?.bridgeId, ended?.url], [false, null, null]);
});

test("a close the CLI refuses as the session ends keeps the remote session id and never reads as on again (D17)", async (t) => {
  const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
  const calls: boolean[] = [];
  const handle = closingHandle(calls, async () => { throw new Error("The bridge did not answer"); });
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start({ ...START, taskId: null });
  await drain();
  await supervisor.setRemoteControl(session.id, true);
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn };
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  console.warn = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    await supervisor.stop(session.id, { endRemoteControl: true });
  } finally {
    Object.assign(console, saved);
  }
  const ended = getSdkSessionRemoteControl(session.id);
  assert.deepEqual([ended?.wanted, ended?.bridgeId, ended?.url], [false, "cse_sup", null]);
  assert.ok(lines.some((line) => line.includes("could not be turned off")), lines.join(" | "));
  assert.ok(lines.every((line) => !line.includes("Remote Control off for")), "off is logged only on a confirmed close");
});

/** A handle whose every Remote Control call waits for its own gate and then answers as asked. */
function gatedHandle(calls: boolean[]) {
  const gates: Array<{ enabled: boolean; answer: (result: "on" | "off") => void }> = [];
  const handle = remoteHandle(calls);
  handle.setRemoteControl = (enabled: boolean) => {
    calls.push(enabled);
    return new Promise((resolve) => {
      gates.push({
        enabled,
        answer: (state) => resolve(state === "on"
          ? { state: "on", url: "https://claude.ai/code/session_gate", bridgeId: `cse_gate_${gates.length}` }
          : { state: "off" }),
      });
    });
  };
  return { handle, gates };
}

async function remoteSupervisor(t: { after: (fn: () => unknown) => void }, handle: FakeHandle) {
  const fake = withFakeDriver(async () => handle);
  t.after(fake.restore);
  const supervisor = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => supervisor.stopAll());
  const session = await supervisor.start({ ...START, taskId: null });
  await drain();
  return { supervisor, id: session.id };
}

test("an enable queued behind a later disable never turns Remote Control back on", async (t) => {
  const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
  const calls: boolean[] = [];
  const { handle, gates } = gatedHandle(calls);
  const { supervisor, id } = await remoteSupervisor(t, handle);
  const first = supervisor.setRemoteControl(id, true);
  const queued = supervisor.setRemoteControl(id, true);
  await drain();
  const off = supervisor.setRemoteControl(id, false);
  await drain();
  gates[1]!.answer("off");
  assert.deepEqual(await off, { state: "off" });
  gates[0]!.answer("off");
  await first;
  assert.deepEqual(await queued, { state: "off" }, "the queued enable answers off");
  assert.deepEqual(calls, [true, false], "and never reaches the driver");
  assert.equal(getSdkSessionRemoteControl(id)?.wanted, false);
});

test("a disable that answers after a later enable was stored does not overwrite it", async (t) => {
  const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
  const calls: boolean[] = [];
  const { handle, gates } = gatedHandle(calls);
  const { supervisor, id } = await remoteSupervisor(t, handle);
  const first = supervisor.setRemoteControl(id, true);
  await drain();
  const slowOff = supervisor.setRemoteControl(id, false);
  const again = supervisor.setRemoteControl(id, true);
  await drain();
  gates[0]!.answer("off");
  await first;
  await drain();
  gates[2]!.answer("on");
  assert.equal((await again).state, "on");
  assert.equal(getSdkSessionRemoteControl(id)?.wanted, true);
  gates[1]!.answer("off");
  await slowOff;
  const kept = getSdkSessionRemoteControl(id);
  assert.deepEqual([kept?.wanted, kept?.bridgeId], [true, "cse_gate_3"], "the overtaken disable writes nothing");
});

test("a session end with an enable still waiting turns it off and never stores the late answer (D17)", async (t) => {
  const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
  const calls: boolean[] = [];
  const { handle, gates } = gatedHandle(calls);
  const { supervisor, id } = await remoteSupervisor(t, handle);
  const enabling = supervisor.setRemoteControl(id, true);
  await drain();
  const stopping = supervisor.stop(id, { endRemoteControl: true });
  await drain();
  assert.deepEqual(calls, [true, false], "the end asks the driver to close even though the row still says off");
  gates[1]!.answer("off");
  await stopping;
  gates[0]!.answer("on");
  await enabling;
  const ended = getSdkSessionRemoteControl(id);
  assert.deepEqual([ended?.wanted, ended?.bridgeId], [false, null], "the late enable is not stored");
});

test("a remote session an earlier run left unclosed keeps its id through a reopened driver's off and end (D17)", async (t) => {
  const { getSdkSessionRemoteControl, setSdkSessionRemoteControl, markSdkSessionRemoteControlUnclosed } = await import("../src/server/sdk/store.ts");
  const calls: boolean[] = [];
  const { supervisor, id } = await remoteSupervisor(t, remoteHandle(calls));
  // What an ending stop whose close never confirmed leaves behind.
  setSdkSessionRemoteControl(id, { wanted: true, bridgeId: "cse_old", url: "https://claude.ai/code/session_old" });
  markSdkSessionRemoteControlUnclosed(id);
  // This driver never held cse_old: its off is not a confirmed close of it.
  assert.deepEqual(await supervisor.setRemoteControl(id, false), { state: "off" });
  const afterOff = getSdkSessionRemoteControl(id);
  assert.deepEqual([afterOff?.wanted, afterOff?.bridgeId, afterOff?.url], [false, "cse_old", null]);
  await supervisor.stop(id, { endRemoteControl: true });
  const ended = getSdkSessionRemoteControl(id);
  assert.deepEqual([ended?.wanted, ended?.bridgeId], [false, "cse_old"], "the record of the open remote session survives");
  assert.deepEqual(calls, [false], "the end asks this driver nothing about a remote session it never held");
});

test("a session-end close that answers after a newer enable was stored does not write over it (D17)", async (t) => {
  const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
  const calls: boolean[] = [];
  const { handle, gates } = gatedHandle(calls);
  const { supervisor, id } = await remoteSupervisor(t, handle);
  const first = supervisor.setRemoteControl(id, true);
  await drain();
  gates[0]!.answer("on");
  await first;
  const stopping = supervisor.stop(id, { endRemoteControl: true });
  await drain();
  // The operator turns it on again while the end's close is still unanswered.
  const again = supervisor.setRemoteControl(id, true);
  await drain();
  assert.deepEqual(calls, [true, false, true]);
  gates[2]!.answer("on");
  await again;
  const stored = getSdkSessionRemoteControl(id);
  assert.deepEqual([stored?.wanted, stored?.bridgeId], [true, "cse_gate_3"]);
  gates[1]!.answer("off");
  await stopping;
  const after = getSdkSessionRemoteControl(id);
  assert.deepEqual([after?.wanted, after?.bridgeId], [true, "cse_gate_3"], "the older close writes nothing over the newer enable");
});
