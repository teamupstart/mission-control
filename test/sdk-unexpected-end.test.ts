import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// What is at stake: automatic resident recovery acts only on sessions the supervisor saw end
// without anybody asking. A Kill or a hibernation that recovery mistook for a crash would be
// undone behind the operator's back, so the distinction is pinned here through the real
// supervisor, registry and SQLite rows, over a scripted Pi that spends no tokens.

const home = tempDir("sdk-unexpected-end-");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb, replaceSessionWorkEpisode } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
const { getSdkSession, upsertSdkSession, setSdkSessionStatus } = await import("../src/server/sdk/store.ts");
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { piSdkSpec } = await import("../src/server/harness/pi/sdk.ts");
const { FakePiSdk, fakePiSdkDeps } = await import("./helpers/pi-sdk-fake.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { claimEpisodeInPlaceReopen, managedEpisode, observeManagedEpisode } = await import("../src/server/managed-episodes.ts");
const { mkSession } = await import("./helpers/session-fixture.ts");

type LaunchOptions = import("../src/server/harness/types.ts").SdkLaunchOptions;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  openDb().exec("DELETE FROM sdk_sessions; DELETE FROM tasks; DELETE FROM managed_episodes;");
});

function withScriptedPi(sdk: InstanceType<typeof FakePiSdk>) {
  const calls: LaunchOptions[] = [];
  const real = HARNESSES.pi.sdk;
  const spec = piSdkSpec(fakePiSdkDeps(sdk));
  HARNESSES.pi.sdk = {
    answersRequests: spec.answersRequests,
    launch: (opts) => {
      calls.push(opts);
      return spec.launch(opts);
    },
  };
  return { restore: () => (HARNESSES.pi.sdk = real), calls };
}

const START = {
  agent: "pi" as const,
  name: "Resident",
  cwd: "/wt/pi",
  prompt: "begin your standing task",
  model: null,
  effort: null,
  permissionMode: null,
  mcp: null,
  taskId: null,
};

async function waitFor(check: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error("timed out waiting for the supervisor");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A managed SDK episode whose row a daemon that died left marked `running`. */
function interruptedManagedSession(id: string, cwd: string) {
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: true });
  const conversation = "pi-session-1";
  const session = mkSession({ id, agent: "pi", runtime: "sdk", cwd, agentSessionId: conversation });
  upsertSdkSession({ id, agent: "pi", agentSessionId: conversation, cwd, taskId: null, extraDirs: [],
    model: null, effort: null, permissionMode: null, status: "running", turnInProgress: false });
  const now = Date.now();
  replaceSessionWorkEpisode({ episodeId: id + "-episode", sessionId: id, agentSessionId: conversation, branch: null,
    prUrl: null, prHeadSha: null, mergedAt: null, updatedAt: now, startedAt: now, promptedAt: null,
    awaitingAgentRebind: false, rebindFromTranscriptPath: null });
  const episode = observeManagedEpisode(session, undefined)!;
  assert.equal(episode.state, "live");
  return episode;
}

test("a requested stop is not an unexpected end; a driver that ends by itself is", async () => {
  for (const ask of [true, false]) {
    const sdk = new FakePiSdk();
    const scripted = withScriptedPi(sdk);
    const registry = new Registry();
    const supervisor = new SdkSupervisor(registry);
    try {
      const session = await supervisor.start(START);
      await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");
      // Through the supervisor, as Kill and Complete do; or straight on the driver, which is
      // what the supervisor sees when a runtime goes away under it.
      if (ask) assert.equal(supervisor.requestStop(session.id), true);
      else void supervisor.handleFor(session.id)!.stop();
      await waitFor(() => supervisor.handleFor(session.id) === null);
      assert.equal(getSdkSession(session.id)?.status, "exited");
      assert.equal(supervisor.endedUnexpectedly(session.id), !ask, ask ? "a requested stop" : "an unrequested end");
      supervisor.settleUnexpectedEnd(session.id);
      assert.equal(supervisor.endedUnexpectedly(session.id), false);
    } finally {
      scripted.restore();
    }
  }
});

test("a clean shutdown is not an unexpected end", async () => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const supervisor = new SdkSupervisor(new Registry());
  try {
    const session = await supervisor.start(START);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");
    await supervisor.stopAll(2_000);
    assert.equal(getSdkSession(session.id)?.status, "suspended");
    assert.equal(supervisor.endedUnexpectedly(session.id), false);
  } finally {
    scripted.restore();
  }
});

test("a managed session a dead daemon left live reopens in place under the same conversation", async (t) => {
  const sdk = new FakePiSdk();
  sdk.sessions.set("pi-session-1", "/fake/.pi/agent/sessions/--wt--/ts_pi-session-1.jsonl");
  const scripted = withScriptedPi(sdk);
  const cwd = tempDir("sdk-unexpected-end-cwd-");
  const id = "sdk:interrupted-resident";
  const episode = interruptedManagedSession(id, cwd);
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry, { missionMcpDescriptor: async () => null });
  try {
    await supervisor.restore();
    // Restore keeps the guarded behavior: no automatic resume of a managed episode...
    assert.equal(scripted.calls.length, 0);
    assert.equal(getSdkSession(id)?.status, "exited");
    assert.equal(managedEpisode(episode.id)?.state, "recoverable");
    // ...but it records that nobody asked this session to end.
    assert.equal(supervisor.endedUnexpectedly(id), true);
    // Durably: a resident a previous daemon run left stranded is still recognised by the next.
    assert.equal(new SdkSupervisor(new Registry()).endedUnexpectedly(id), true);

    assert.equal(claimEpisodeInPlaceReopen(episode.id), true);
    assert.equal(claimEpisodeInPlaceReopen(episode.id), false, "one claim per episode");
    const { liveRun } = await import("../src/server/live-run.ts");
    const launch = HARNESSES.pi.sdk!.launch;
    t.mock.method(HARNESSES.pi.sdk!, "launch", async (options: LaunchOptions) => {
      assert.ok(liveRun.inFlight > 0, "the reopen handshake has a timed drain owner");
      return launch(options);
    });
    const reopened = await supervisor.reopenAfterExit(id);
    assert.equal(liveRun.inFlight, 0, "reopen ownership is released after adoption");
    assert.equal(reopened.id, id);
    assert.equal(scripted.calls.length, 1);
    assert.equal(scripted.calls[0]!.resume, "pi-session-1", "the exact conversation, not a new one");
    assert.equal(registry.getSession(id)?.agentSessionId, "pi-session-1");
    assert.equal(managedEpisode(episode.id)?.state, "live");
    assert.equal(supervisor.endedUnexpectedly(id), false, "reopened, so the unexpected end is settled");
    await assert.rejects(supervisor.reopenAfterExit(id), /already running/);
    await supervisor.stopAll(2_000);
  } finally {
    scripted.restore();
  }
});

test("a clean restart that is refused is an unexpected end; one that is only deferred is still owed a resume", async () => {
  const sdk = new FakePiSdk();
  sdk.sessions.set("pi-session-1", "/fake/.pi/agent/sessions/--wt--/ts_pi-session-1.jsonl");
  const scripted = withScriptedPi(sdk);
  const cwd = tempDir("sdk-unexpected-end-cwd-");
  const row = { agent: "pi" as const, cwd, taskId: null, model: null, effort: null, permissionMode: null, status: "suspended" as const, turnInProgress: false };
  // Pi no longer holds this conversation, so its resume is refused.
  upsertSdkSession({ ...row, id: "sdk:refused", agentSessionId: "pi-session-gone", extraDirs: [] });
  // Its extra checkout grants cannot be read this time, so its resume waits for a later restore.
  upsertSdkSession({ ...row, id: "sdk:deferred", agentSessionId: "pi-session-1", extraDirs: [] });
  openDb().prepare("UPDATE sdk_sessions SET extra_dirs_json='unreadable' WHERE id='sdk:deferred'").run();
  const supervisor = new SdkSupervisor(new Registry(), { missionMcpDescriptor: async () => null });
  try {
    await supervisor.restore();
    assert.equal(getSdkSession("sdk:refused")?.status, "failed");
    assert.equal(supervisor.endedUnexpectedly("sdk:refused"), true);
    assert.equal(supervisor.resumeDeferred("sdk:refused"), false);
    assert.equal(getSdkSession("sdk:deferred")?.status, "suspended");
    assert.equal(supervisor.endedUnexpectedly("sdk:deferred"), false);
    assert.equal(supervisor.resumeDeferred("sdk:deferred"), true);

    // Still refused: the row stays deferred. Readable again: the same conversation reopens.
    for (let i = 0; i < 5; i++) await assert.rejects(supervisor.reopenAfterExit("sdk:deferred", { keepDeferred: true }), /grants could not be read/);
    assert.equal(supervisor.resumeDeferred("sdk:deferred"), true, "retries in one daemon count once");
    openDb().prepare("UPDATE sdk_sessions SET extra_dirs_json='[]' WHERE id='sdk:deferred'").run();
    assert.equal((await supervisor.reopenAfterExit("sdk:deferred")).id, "sdk:deferred");
    assert.equal(supervisor.resumeDeferred("sdk:deferred"), false);
    await supervisor.stopAll(2_000);
  } finally {
    scripted.restore();
  }
});

test("a deferred reopen stays owed until three daemons have deferred it; a refused one is lost at once", async () => {
  const cwd = tempDir("sdk-unexpected-end-cwd-");
  const row = { agent: "pi" as const, cwd, taskId: null, model: null, effort: null, permissionMode: null, agentSessionId: "pi-session-1", extraDirs: [], turnInProgress: false };
  // As the next daemon finds a deferred resident: `prepareRestore` has marked it and ended its row.
  upsertSdkSession({ ...row, id: "sdk:owed", status: "exited" });
  openDb().prepare("UPDATE sdk_sessions SET extra_dirs_json='unreadable', ended_unexpectedly_at=1 WHERE id='sdk:owed'").run();
  for (const owed of [true, true, false]) {
    const supervisor = new SdkSupervisor(new Registry(), { missionMcpDescriptor: async () => null });
    await assert.rejects(supervisor.reopenAfterExit("sdk:owed", { keepDeferred: true }), /grants could not be read/);
    assert.equal(supervisor.resumeDeferred("sdk:owed"), owed);
    assert.equal(supervisor.endedUnexpectedly("sdk:owed"), true);
    openDb().prepare("UPDATE sdk_sessions SET status='exited' WHERE id='sdk:owed'").run();
  }

  upsertSdkSession({ ...row, id: "sdk:homeless", cwd: `${cwd}/gone`, status: "suspended" });
  const supervisor = new SdkSupervisor(new Registry(), { missionMcpDescriptor: async () => null });
  await assert.rejects(supervisor.reopenAfterExit("sdk:homeless", { keepDeferred: true }), /no longer exists/);
  assert.equal(getSdkSession("sdk:homeless")?.status, "failed");
  assert.deepEqual([supervisor.resumeDeferred("sdk:homeless"), supervisor.endedUnexpectedly("sdk:homeless")], [false, true]);
});

test("reopening refuses a hibernated session and leaves a failed relaunch's row as it was", async () => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const cwd = tempDir("sdk-unexpected-end-cwd-");
  const supervisor = new SdkSupervisor(new Registry(), { missionMcpDescriptor: async () => null });
  try {
    upsertSdkSession({ id: "sdk:hibernated", agent: "pi", agentSessionId: "pi-session-1", cwd, taskId: null,
      extraDirs: [], model: null, effort: null, permissionMode: null, status: "hibernated", turnInProgress: false });
    await assert.rejects(supervisor.reopenAfterExit("sdk:hibernated"), /hibernated, not exited/);

    // Pi no longer holds the conversation, so the relaunch is refused before adoption.
    upsertSdkSession({ id: "sdk:gone", agent: "pi", agentSessionId: "pi-session-gone", cwd, taskId: null,
      extraDirs: [], model: null, effort: null, permissionMode: null, status: "failed", turnInProgress: false });
    setSdkSessionStatus("sdk:gone", "failed");
    await assert.rejects(supervisor.reopenAfterExit("sdk:gone"));
    assert.equal(getSdkSession("sdk:gone")?.status, "failed");
    assert.equal(supervisor.handleFor("sdk:gone"), null);
    assert.equal(supervisor.reopening("sdk:gone"), false);
  } finally {
    scripted.restore();
  }
});

// Each of the next three ends the driver straight on its handle, as a runtime going away does,
// so `stopping` is never set: only the hibernation or handoff clause keeps it from counting as
// unexpected. The first test above shows the same direct stop counts as unexpected otherwise.

test("a hibernation is not an unexpected end", async () => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const supervisor = new SdkSupervisor(new Registry());
  try {
    const session = await supervisor.start(START);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");
    await supervisor.hibernate(session.id);
    assert.equal(getSdkSession(session.id)?.status, "hibernated");
    assert.equal(supervisor.endedUnexpectedly(session.id), false);
  } finally {
    scripted.restore();
  }
});

test("a woken session that ends before its task takes it back stays hibernated, not unexpectedly ended", async () => {
  const sdk = new FakePiSdk();
  sdk.sessions.set("pi-session-1", "/fake/.pi/agent/sessions/--wt--/ts_pi-session-1.jsonl");
  const scripted = withScriptedPi(sdk);
  const cwd = tempDir("sdk-unexpected-end-cwd-");
  const supervisor = new SdkSupervisor(new Registry(), { missionMcpDescriptor: async () => null });
  try {
    upsertSdkSession({ id: "sdk:woken", agent: "pi", agentSessionId: "pi-session-1", cwd, taskId: null,
      extraDirs: [], model: null, effort: null, permissionMode: null, status: "hibernated", turnInProgress: false });
    await supervisor.wake("sdk:woken", "pi-session-1");
    assert.equal(supervisor.holdsDelivery("sdk:woken"), true, "not yet bound back to its task");
    void supervisor.handleFor("sdk:woken")!.stop();
    await waitFor(() => supervisor.handleFor("sdk:woken") === null);
    assert.equal(getSdkSession("sdk:woken")?.status, "hibernated");
    assert.equal(supervisor.endedUnexpectedly("sdk:woken"), false, "the conversation waits for the operator's Resume");
  } finally {
    scripted.restore();
  }
});

test("a session ending during its terminal handoff is not an unexpected end", async () => {
  const sdk = new FakePiSdk();
  const scripted = withScriptedPi(sdk);
  const supervisor = new SdkSupervisor(new Registry());
  try {
    const session = await supervisor.start(START);
    await waitFor(() => getSdkSession(session.id)?.agentSessionId === "pi-session-1");
    assert.equal(supervisor.beginHandoff(session.id), true);
    void supervisor.handleFor(session.id)!.stop();
    await waitFor(() => supervisor.handleFor(session.id) === null);
    assert.equal(supervisor.endedUnexpectedly(session.id), false, "the conversation continues in a terminal");
    supervisor.endHandoff(session.id);
  } finally {
    scripted.restore();
  }
});
