import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

// Phase 6 of Remote Control: a profile resident's first start turns it on through Phase 3's
// launch option, the row records it before the driver's first report, and a replacement run
// (Restart on new profile, a fallback move) reattaches the replaced run's remote session, which
// the replaced session then lets go of without closing it. No model tokens: the driver is scripted.

ensureNativeStateLockAddon();
const home = tempDir("mission-resident-rc-");
// Set before importing anything that resolves the state dir (see db-isolation.test.ts).
process.env.HARNESS_HOME = join(home, "state");

const { closeDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { getSdkSessionRemoteControl } = await import("../src/server/sdk/store.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { REMOTE_CONTROL_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { REMOTE_CONTROL_TIMEOUT_MESSAGE } = await import("../src/shared/remote-control.ts");
const store = await import("../src/server/residents/store.ts");
const { ResidentProfileRevisionSchema, residentLaunchInput, residentRestartRequestId } = await import("../src/shared/residents.ts");
type Handle = import("../src/server/harness/types.ts").LaunchedSdkSession;
type LaunchOptions = import("../src/server/harness/types.ts").SdkLaunchOptions;
type SdkEvent = import("../src/server/harness/types.ts").SdkEvent;

after(() => closeDb());

type FakeHandle = Handle & {
  push: (event: SdkEvent) => void;
  remoteCalls: boolean[];
  released: number;
};

/** A driver whose events the test pushes, answering Remote Control as the Claude driver does. */
function fakeHandle(bridgeId: string): FakeHandle {
  const queued: SdkEvent[] = [];
  let waiting: ((r: IteratorResult<SdkEvent>) => void) | null = null;
  const push = (event: SdkEvent): void => {
    const w = waiting;
    if (w) {
      waiting = null;
      w({ value: event, done: false });
    } else queued.push(event);
  };
  const handle: FakeHandle = {
    acceptedPromptFingerprint: null,
    push,
    remoteCalls: [],
    released: 0,
    events: {
      async *[Symbol.asyncIterator](): AsyncGenerator<SdkEvent> {
        for (;;) {
          const next = queued.shift();
          if (next) {
            yield next;
            if (next.kind === "exited") return;
            continue;
          }
          const m = await new Promise<IteratorResult<SdkEvent>>((r) => (waiting = r));
          if (m.done) return;
          yield m.value;
          if (m.value.kind === "exited") return;
        }
      },
    },
    async send() { return "started" as const; },
    async sendIfIdle() { return "started" as const; },
    async interrupt() {},
    async answer() {},
    setPermissionMode: null,
    setEffort: null,
    setModel: null,
    clearContext: null,
    remoteControlAvailable: true,
    async setRemoteControl(enabled: boolean) {
      handle.remoteCalls.push(enabled);
      return enabled ? { state: "on" as const, url: `https://claude.ai/code/${bridgeId}`, bridgeId } : { state: "off" as const };
    },
    releaseRemoteControl() {
      handle.released += 1;
    },
    async stop() {
      push({ kind: "exited", reason: "stopped", resumable: true });
    },
  } as unknown as FakeHandle;
  return handle;
}

function withFakeDriver(handles: FakeHandle[]): { restore: () => void; calls: LaunchOptions[] } {
  const calls: LaunchOptions[] = [];
  const real = HARNESSES.claude.sdk;
  HARNESSES.claude.sdk = {
    answersRequests: true,
    launch: async (opts) => {
      calls.push(opts);
      return handles.shift()!;
    },
  };
  return { restore: () => (HARNESSES.claude.sdk = real), calls };
}

async function drain(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
}

function remoteControlFlag(t: TestContext): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled: true }).ok, true);
  t.after(() => assert.equal(applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled: false }).ok, true));
}

let clock = 1;
function residentRun(profileId: string, name: string, runId: string, taskId: string, opts: { on?: boolean; launchRequestId?: string } = {}): void {
  if (!store.getResidentProfile(profileId)) {
    const settings = ResidentProfileRevisionSchema.parse({
      identity: { name }, persona: { personaId: "p" }, remoteControl: { onWhileRunning: opts.on ?? false },
    });
    store.createResidentProfile({ id: profileId, settings, at: clock++ });
  }
  assert.deepEqual(store.reserveResidentRun({
    id: runId, profileId, profileRevision: store.getResidentProfile(profileId)!.revision, taskId,
    launchRequestId: opts.launchRequestId ?? `launch:${runId}`, launchInput: residentLaunchInput("/repo", ""), repoSpelling: "/repo",
    persona: { personaId: "p", name: "P", guidanceMarkdown: "" }, runInstructions: "", at: clock++,
  }), { reserved: true });
}

const START = {
  agent: "claude" as const,
  name: "Resident",
  cwd: "/wt/resident",
  prompt: "",
  model: null,
  effort: null,
  permissionMode: null,
  mcp: null,
};

async function supervisor(t: TestContext): Promise<InstanceType<typeof SdkSupervisor>> {
  const sup = new SdkSupervisor(new Registry(), MISSION_TEST_MCP_DEPS);
  t.after(() => sup.stopAll());
  return sup;
}

test("a resident whose revision has it on starts with Remote Control, recorded before the driver reports", async (t) => {
  remoteControlFlag(t);
  residentRun("p-launch-on", "Watcher", "run-launch-on", "task-launch-on", { on: true });
  residentRun("p-launch-off", "Idler", "run-launch-off", "task-launch-off");
  const on = fakeHandle("cse_launch");
  const off = fakeHandle("cse_unused");
  const fake = withFakeDriver([on, off]);
  t.after(fake.restore);
  const sup = await supervisor(t);

  const session = await sup.start({ ...START, taskId: "task-launch-on" });
  assert.deepEqual(fake.calls[0]?.remoteControl, { wanted: true, name: "Watcher" }, "no confirmation: the profile save asked (D18)");
  assert.equal(getSdkSessionRemoteControl(session.id)?.wanted, true);
  // The driver's own enable reports the remote session; the row keeps it for the next relaunch.
  on.push({ kind: "remote_control", state: "on", url: "https://claude.ai/code/cse_launch", bridgeId: "cse_launch" });
  await drain();
  assert.equal(getSdkSessionRemoteControl(session.id)?.bridgeId, "cse_launch");
  assert.deepEqual(on.remoteCalls, [], "Phase 3's launch option is the one enable path");

  const plain = await sup.start({ ...START, cwd: "/wt/idler", taskId: "task-launch-off" });
  assert.equal(fake.calls[1]?.remoteControl, undefined);
  assert.equal(getSdkSessionRemoteControl(plain.id)?.wanted, false);
});

/** A replaced run with Remote Control on through its per-run toggle, and its Restart on new profile. */
async function restartPair(t: TestContext, prefix: string) {
  remoteControlFlag(t);
  const profile = `p-${prefix}`;
  residentRun(profile, `Restarter ${prefix}`, `${prefix}-old`, `${prefix}-old-task`);
  const oldHandle = fakeHandle(`cse_${prefix}`);
  const newHandle = fakeHandle(`cse_${prefix}_new`);
  const fake = withFakeDriver([oldHandle, newHandle]);
  t.after(fake.restore);
  const sup = await supervisor(t);
  const old = await sup.start({ ...START, cwd: `/wt/${prefix}-old`, taskId: `${prefix}-old-task` });
  await sup.setRemoteControl(old.id, true);
  assert.equal(getSdkSessionRemoteControl(old.id)?.bridgeId, `cse_${prefix}`);
  residentRun(profile, `Restarter ${prefix}`, `${prefix}-new`, `${prefix}-new-task`, { launchRequestId: residentRestartRequestId(`${prefix}-old`) });
  const replacement = await sup.start({ ...START, cwd: `/wt/${prefix}-new`, taskId: `${prefix}-new-task` });
  // The replaced run's state was read before it ended: the new run reattaches its remote session,
  // though the profile itself is off (source plan 5.2).
  assert.deepEqual(fake.calls[1]?.remoteControl, { wanted: true, bridgeId: `cse_${prefix}`, name: `Restarter ${prefix}` });
  assert.deepEqual(getSdkSessionRemoteControl(replacement.id), {
    ...getSdkSessionRemoteControl(replacement.id)!, wanted: true, bridgeId: `cse_${prefix}`,
  });
  return { sup, old, oldHandle, replacement, newHandle };
}

test("a restart reattaches the replaced run's remote session, which the replaced session lets go of without closing", async (t) => {
  const { sup, old, oldHandle, newHandle } = await restartPair(t, "kept");
  newHandle.push({ kind: "remote_control", state: "on", url: "https://claude.ai/code/cse_kept", bridgeId: "cse_kept" });
  await drain();
  assert.equal(oldHandle.released, 1, "the replaced driver forgot it, with no call to the CLI");
  assert.deepEqual(oldHandle.remoteCalls, [true]);
  assert.equal(getSdkSessionRemoteControl(old.id)?.wanted, false);
  assert.equal(getSdkSessionRemoteControl(old.id)?.bridgeId, null);
  // Completing the replaced task later is a session end (D17), and it no longer closes anything.
  await sup.stop(old.id, { endRemoteControl: true });
  assert.deepEqual(oldHandle.remoteCalls, [true], "the replacement's remote session stayed open");
});

test("a refused reattach leaves the replaced session its own remote session, closed when it ends (D16)", async (t) => {
  const { sup, old, oldHandle, newHandle } = await restartPair(t, "moved");
  newHandle.push({ kind: "remote_control", state: "on", url: "https://claude.ai/code/cse_moved_new", bridgeId: "cse_moved_new", moved: true });
  await drain();
  assert.equal(oldHandle.released, 0);
  assert.equal(getSdkSessionRemoteControl(old.id)?.wanted, true);
  await sup.stop(old.id, { endRemoteControl: true });
  assert.deepEqual(oldHandle.remoteCalls, [true, false], "its own remote session is closed with it (D17)");
});

test("a replaced session that ends before its replacement's enable answers leaves the remote session open for it", async (t) => {
  const { sup, old, oldHandle, newHandle } = await restartPair(t, "early");
  await sup.stop(old.id, { endRemoteControl: true });
  assert.deepEqual(oldHandle.remoteCalls, [true], "not closed under the replacement reattaching it");
  const stored = getSdkSessionRemoteControl(old.id);
  assert.equal(stored?.wanted, false, "nothing re-enables it on the replaced session");
  assert.equal(stored?.bridgeId, "cse_early", "kept as the record of a remote session that may still be open");
  newHandle.push({ kind: "remote_control", state: "on", url: "https://claude.ai/code/cse_early", bridgeId: "cse_early" });
  await drain();
  assert.equal(oldHandle.released, 0, "the replaced driver is gone; nothing to release");
});

test("an enable that times out keeps the handover, so a late on still takes the remote session over", async (t) => {
  const { sup, old, oldHandle, newHandle } = await restartPair(t, "late");
  newHandle.push({ kind: "remote_control", state: "error", error: REMOTE_CONTROL_TIMEOUT_MESSAGE });
  await drain();
  assert.equal(oldHandle.released, 0);
  // The enable may still answer on the replaced run's remote session: the replaced run must not close it.
  newHandle.push({ kind: "remote_control", state: "on", url: "https://claude.ai/code/cse_late", bridgeId: "cse_late" });
  await drain();
  assert.equal(oldHandle.released, 1, "the late on took it over");
  assert.equal(getSdkSessionRemoteControl(old.id)?.wanted, false);
  await sup.stop(old.id, { endRemoteControl: true });
  assert.deepEqual(oldHandle.remoteCalls, [true], "the replacement's remote session stayed open");
});

test("a replaced session that ends after its replacement's enable timed out leaves the remote session open", async (t) => {
  const { sup, old, oldHandle, newHandle } = await restartPair(t, "timeout-end");
  newHandle.push({ kind: "remote_control", state: "error", error: REMOTE_CONTROL_TIMEOUT_MESSAGE });
  await drain();
  await sup.stop(old.id, { endRemoteControl: true });
  assert.deepEqual(oldHandle.remoteCalls, [true], "not closed while the replacement's enable may still answer");
  assert.equal(getSdkSessionRemoteControl(old.id)?.bridgeId, "cse_timeout-end", "kept as the record of an open remote session");
});

test("an enable the CLI refuses settles the handover: the replaced session closes its own remote session when it ends", async (t) => {
  const { sup, old, oldHandle, newHandle } = await restartPair(t, "refused");
  newHandle.push({ kind: "remote_control", state: "error", error: "Remote Control is disabled by your organization's policy." });
  await drain();
  await sup.stop(old.id, { endRemoteControl: true });
  assert.deepEqual(oldHandle.remoteCalls, [true, false], "nothing was taken over, so it is closed with it (D17)");
});

/** A replaced run with Remote Control on, and a replacement whose driver launch waits on `launched`. */
async function launchingReplacement(t: TestContext, prefix: string, launched: Promise<FakeHandle>) {
  remoteControlFlag(t);
  const profile = `p-${prefix}`;
  residentRun(profile, `Restarter ${prefix}`, `${prefix}-old`, `${prefix}-old-task`);
  const oldHandle = fakeHandle(`cse_${prefix}`);
  const fake = withFakeDriver([oldHandle, launched as unknown as FakeHandle]);
  t.after(fake.restore);
  const sup = await supervisor(t);
  const old = await sup.start({ ...START, cwd: `/wt/${prefix}-old`, taskId: `${prefix}-old-task` });
  await sup.setRemoteControl(old.id, true);
  residentRun(profile, `Restarter ${prefix}`, `${prefix}-new`, `${prefix}-new-task`, { launchRequestId: residentRestartRequestId(`${prefix}-old`) });
  const starting = sup.start({ ...START, cwd: `/wt/${prefix}-new`, taskId: `${prefix}-new-task` });
  for (let i = 0; i < 50 && fake.calls.length < 2; i++) await drain(1);
  assert.equal(fake.calls[1]?.remoteControl?.bridgeId, `cse_${prefix}`, "the replacement read the remote session before its driver started");
  return { sup, old, oldHandle, starting };
}

test("a replaced session that ends while its replacement is still launching leaves the remote session open for it", async (t) => {
  let launch: (handle: FakeHandle) => void = () => {};
  const { sup, old, oldHandle, starting } = await launchingReplacement(t, "launching", new Promise((resolve) => { launch = resolve; }));
  await sup.stop(old.id, { endRemoteControl: true });
  assert.deepEqual(oldHandle.remoteCalls, [true], "not closed under the replacement about to reattach it");
  assert.equal(getSdkSessionRemoteControl(old.id)?.bridgeId, "cse_launching");
  const newHandle = fakeHandle("cse_launching");
  launch(newHandle);
  const replacement = await starting;
  newHandle.push({ kind: "remote_control", state: "on", url: "https://claude.ai/code/cse_launching", bridgeId: "cse_launching" });
  await drain();
  assert.equal(getSdkSessionRemoteControl(replacement.id)?.bridgeId, "cse_launching");
});

test("a replacement whose launch fails takes nothing over: the replaced session still closes its own", async (t) => {
  let fail: (error: Error) => void = () => {};
  const { sup, old, oldHandle, starting } = await launchingReplacement(t, "failing", new Promise((_, reject) => { fail = reject; }));
  fail(new Error("the driver could not start"));
  await assert.rejects(starting, /could not start/);
  await sup.stop(old.id, { endRemoteControl: true });
  assert.deepEqual(oldHandle.remoteCalls, [true, false], "its own remote session is closed with it (D17)");
});

test("a per-run off lasts through a relaunch of the same run, though its profile has it on", async (t) => {
  remoteControlFlag(t);
  residentRun("p-run-off", "Sleeper", "run-run-off", "task-run-off", { on: true });
  // Every launch gets its own scripted driver: a restore also resumes rows the tests above left.
  const created: FakeHandle[] = [];
  const calls: LaunchOptions[] = [];
  const real = HARNESSES.claude.sdk;
  HARNESSES.claude.sdk = {
    answersRequests: true,
    launch: async (opts) => {
      calls.push(opts);
      const handle = fakeHandle(`cse_run_off_${created.length}`);
      created.push(handle);
      return handle;
    },
  };
  t.after(() => (HARNESSES.claude.sdk = real));

  const first = await supervisor(t);
  const session = await first.start({ ...START, cwd: "/wt/run-off", taskId: "task-run-off" });
  assert.deepEqual(calls[0]?.remoteControl, { wanted: true, name: "Sleeper" }, "the profile turned it on at the first start");
  created[0]!.push({ kind: "bound", agentSessionId: "run-off-thread", transcriptPath: null, modelId: null, pid: null });
  created[0]!.push({ kind: "remote_control", state: "on", url: "https://claude.ai/code/cse_run_off_0", bridgeId: "cse_run_off_0" });
  await drain();
  // The operator turns it off on this run's session.
  assert.deepEqual(await first.setRemoteControl(session.id, false), { state: "off" });
  assert.deepEqual(created[0]!.remoteCalls, [false]);
  assert.equal(getSdkSessionRemoteControl(session.id)?.wanted, false);

  // A daemon restart resumes the same run: the stored off wins over the profile's on.
  await first.stopAll();
  const restored = await supervisor(t);
  await restored.restore();
  const resumed = calls.findIndex((call) => call.resume === "run-off-thread");
  assert.ok(resumed > 0, "the run's session was resumed");
  assert.equal(calls[resumed]?.remoteControl, undefined, "the relaunch is not handed Remote Control");
  await drain();
  assert.deepEqual(created[resumed]!.remoteCalls, [], "and nothing turns it on afterwards");
  assert.equal(getSdkSessionRemoteControl(session.id)?.wanted, false);
  assert.equal(store.getResidentProfile("p-run-off")?.settings.remoteControl.onWhileRunning, true, "the profile keeps it on for the next run");
});
