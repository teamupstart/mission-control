import { binaryOffer, binaryStaged, binaryReceipt, binaryRenamePlan } from "./helpers/binary-update.ts";
import { dirname, join } from "node:path";
import type { BinaryStageOutcome } from "../src/main/update-binary.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { CANONICAL_REPO } from "../src/shared/install-receipt-schema.mjs";
import type { InstallReceipt } from "../src/shared/install-receipt-schema.mjs";
import type { UpdateApplyOutcome } from "../src/shared/update.ts";
import { GRAPHQL_SSO_STDERR, REST_SSO_STDERR, SSO_AUTHORIZE_URL } from "./helpers/github-sso-stderr.ts";
import {
  detachedUpdateHelperEnvironment,
  ghFailure,
  latestStableRelease,
  latestMainCommit,
  ALPHA_RECHECK_MS,
  sanitizeLogLine,
  sanitizeReleaseNotes,
  surfacesFromBackgroundCheck,
  UpdateController,
  UPDATE_GH_ARGS,
  type HelperHandoff,
  type ReleaseInfo,
  type UpdaterPort,
  type UpdateStageRequest,
} from "../src/main/updater.ts";
import type { UpdatePrepareStage } from "../src/shared/update.ts";

const STAGED_BUNDLE = "/tmp/mission-source/release/mac-arm64/Mission Control.app";

/**
 * Let the controller's own promise chain settle.
 *
 * An accepted update is now several awaits deep - build, then the restart question, then the
 * handoff - where it used to be one, so a single `setImmediate` no longer reaches the end of
 * it.
 */
async function flush(turns = 8): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("main lookup pins the canonical repository and rejects invalid commit responses", async () => {
  const sha = "a".repeat(40);
  const result = await latestMainCommit(async (args) => {
    assert.deepEqual(args, ["api", "repos/teamupstart/mission-control/commits/main"]);
    return { code: 0, stderr: "", stdout: JSON.stringify({ sha, commit: { message: "New work", committer: { date: "2026-09-14T00:00:00Z" } } }) };
  });
  assert.equal(result.sha, sha);
  for (const stdout of ["not json", "null", "{}", JSON.stringify({ sha: "main", commit: {} })]) {
    await assert.rejects(latestMainCommit(async () => ({ code: 0, stderr: "", stdout })), /invalid main commit/);
  }
  await assert.rejects(latestMainCommit(async () => ({ code: 1, stderr: "HTTP 401", stdout: "" })), /not authenticated/);
});

test("alpha offers each main commit at the same version, retains release news, and pins the accepted build", async (t) => {
  let head = "b".repeat(40);
  let now = Date.now();
  const f = fixture({
    readAlpha: () => true,
    currentCommit: () => "a".repeat(40),
    now: () => now,
    latestMainCommit: async () => ({ sha: head, message: "Main work", committedAt: new Date(now).toISOString() }),
    stagedBundleIdentity: () => ({ version: "1.2.4", revision: "staged-1", commit: "c".repeat(40) }),
  });
  t.after(() => f.controller.stop());
  await f.controller.start();
  const first = await f.controller.check(false);
  assert.equal(first.phase, "available");
  if (first.phase !== "available") return;
  assert.equal(first.newVersion, "alpha bbbbbbb");
  assert.equal(first.commitSha, head);
  assert.match(first.releaseNotes, /Stable release v1.2.4 is also available/);
  assert.match(first.releaseNotes, /Safer updates/);
  f.controller.defer();
  head = "c".repeat(40);
  now += ALPHA_RECHECK_MS;
  f.controller.onActivate();
  await flush();
  const next = f.controller.getSnapshot();
  assert.equal(next.phase, "available");
  if (next.phase !== "available") return;
  assert.equal(next.releaseTag, head);
  head = "d".repeat(40);
  assert.equal(await f.controller.apply(), true);
  assert.equal(f.stageRequests[0]?.targetTag, "c".repeat(40));
  assert.equal(await f.controller.install(), true);
  assert.equal(f.handoffs[0]?.targetTag, "c".repeat(40));
});

test("alpha manual checks report the installed main commit as up to date and still offer unknown legacy identity", async (t) => {
  const f = fixture({ readAlpha: () => true, currentCommit: () => "b".repeat(40), latestRelease: async () => null });
  t.after(() => f.controller.stop());
  await f.controller.start();
  assert.equal((await f.controller.checkForUpdates()).phase, "up-to-date");
  assert.ok(f.events.includes("up-to-date-dialog"));
  f.port.currentCommit = () => null;
  assert.equal((await f.controller.check(true)).phase, "available");
});

test("switching alpha persists, clears old offers, and restores stable-only checks", async (t) => {
  const writes: boolean[] = [];
  let mainQueries = 0;
  const f = fixture({
    writeAlpha: (alpha) => { writes.push(alpha); },
    latestMainCommit: async () => { mainQueries++; return { sha: "b".repeat(40), message: "Main work", committedAt: "2026-09-14T00:00:00Z" }; },
  });
  t.after(() => f.controller.stop());
  await f.controller.start();
  assert.equal(f.controller.getSnapshot().alpha, false);
  await f.controller.check(false);
  assert.equal(mainQueries, 0);
  assert.equal(f.controller.setAlpha(true).phase, "idle");
  const alpha = await f.controller.check(true);
  assert.equal(alpha.phase, "available");
  assert.equal(alpha.alpha, true);
  assert.equal(f.controller.setAlpha(false).phase, "idle");
  const stable = await f.controller.check(true);
  assert.equal(stable.phase, "available");
  if (stable.phase === "available") assert.equal(stable.releaseTag, "v1.2.4");
  assert.deepEqual(writes, [true, false]);
  assert.equal(mainQueries, 1);
});

test("alpha never silently falls back to a stable install and release news failures do not block main", async (t) => {
  const f = fixture({ readAlpha: () => true, latestMainCommit: async () => { throw new Error("offline"); } });
  t.after(() => f.controller.stop());
  await f.controller.start();
  assert.equal((await f.controller.check(true)).phase, "error");
  assert.equal(await f.controller.apply(), false);
  f.port.latestMainCommit = async () => ({ sha: "b".repeat(40), message: "New work", committedAt: "2026-09-14T00:00:00Z" });
  f.port.latestRelease = async () => { throw new Error("release news unavailable"); };
  assert.equal((await f.controller.check(false)).phase, "available");
});

test("alpha refuses a staged bundle from another commit with the same version", async (t) => {
  const f = fixture({ readAlpha: () => true, stagedBundleIdentity: () => ({ version: "1.2.4", revision: "staged-1", commit: "c".repeat(40) }) });
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(true);
  assert.equal(await f.controller.apply(), false);
  const snapshot = f.controller.getSnapshot();
  assert.equal(snapshot.phase, "error");
  if (snapshot.phase === "error") assert.match(snapshot.message, /requested source commit/);
  assert.equal(f.handoffs.length, 0);
});

test("alpha cannot change while a check or prepared update awaits completion", async (t) => {
  let settle!: (value: ReleaseInfo) => void;
  const f = fixture({ latestRelease: () => new Promise((resolve) => { settle = resolve; }) });
  t.after(() => f.controller.stop());
  await f.controller.start();
  const checking = f.controller.check(true);
  assert.throws(() => f.controller.setAlpha(true), /Finish or defer/);
  settle(release());
  await checking;
  await f.controller.apply();
  assert.throws(() => f.controller.setAlpha(true), /Finish or defer/);
  f.controller.defer();
  assert.equal(f.controller.setAlpha(true).alpha, true);
});

const receipt: InstallReceipt = {
  schema: 1,
  repo: CANONICAL_REPO,
  releaseTag: "v1.2.3",
  installedVersion: "1.2.3",
  sourceClone: "/tmp/mission-source",
  appPath: "/Applications/Mission Control.app",
  installedAt: "2026-08-19T12:00:00.000Z",
};

const release = (over: Partial<ReleaseInfo> = {}): ReleaseInfo => ({
  tagName: "v1.2.4",
  name: "Mission Control 1.2.4",
  publishedAt: "2026-08-19T13:00:00.000Z",
  isDraft: false,
  isPrerelease: false,
  body: "## Fixed\n\n- Safer updates",
  binary: binaryOffer("b".repeat(40), "stable", (over.tagName ?? "v1.2.4").slice(1)),
  ...over,
});

test("the detached updater carries the login-shell PATH into the installer", () => {
  assert.deepEqual(
    detachedUpdateHelperEnvironment(
      { PATH: "/usr/bin:/bin", MISSION_HOME: "/state" },
      "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    ),
    {
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      MISSION_HOME: "/state",
    },
  );
});

function fixture(over: Partial<UpdaterPort> = {}) {
  const events: string[] = [];
  const handoffs: HelperHandoff[] = [];
  const stageRequests: UpdateStageRequest[] = [];
  let outcome: UpdateApplyOutcome | null = null;
  // One source of truth for what is on disk, because in the real thing there is one: the
  // install script reads the bundle's identity when it verifies it and reports that with the
  // marker, so a fake whose marker and whose stat disagree is modelling a race, not a bundle.
  // The tests that want that race override both deliberately.
  const identity: UpdaterPort["stagedBundleIdentity"] =
    over.stagedBundleIdentity ?? (() => ({ version: "1.2.4", revision: "staged-1", commit: "b".repeat(40) }));
  const port: UpdaterPort = {
    packaged: true,
    arch: "arm64",
    currentVersion: () => "1.2.3",
    currentCommit: () => null,
    installSnapshot: () => ({ receipt, problem: null }),
    readAlpha: () => false,
    writeAlpha: () => {},
    readSnoozes: () => ({}), writeSnoozes: () => {},
    latestMainCommit: async () => ({ sha: "b".repeat(40), message: "New main commit", committedAt: "2026-08-19T13:00:00.000Z" }),
    latestRelease: async () => release(),
    binaryForCommit: async (commit) => binaryOffer(commit, "alpha"),
    helperSource: () => "/Applications/Mission Control.app/Contents/Resources/scripts/apply-update.mjs",
    stateDirectory: () => "/tmp/mission-state",
    launchPreflight: async () => {},
    handoff: async (args) => {
      handoffs.push(args);
      events.push("handoff");
    },
    stage: async (request) => {
      stageRequests.push(request);
      // The stages a real build reports, thinned to the ones that change the reading: the
      // first, the long one, and the last before the bundle exists.
      for (const stage of ["prerequisites", "dependencies", "build"] as UpdatePrepareStage[]) {
        request.onStage(stage);
      }
      // The revision comes from the marker the install script printed when it verified the
      // bundle, which is what the controller must pin - not whatever it reads afterwards. Here
      // that is whatever this fixture's disk currently says, which is the consistent case.
      let revision = "staged-1";
      try { revision = identity(STAGED_BUNDLE).revision ?? revision; } catch { /* unreadable fixture */ }
      return binaryStaged(request, STAGED_BUNDLE, revision);
    },
    // The bundle the fake build leaves behind: the version it reported, and a revision that
    // only changes when something rebuilds it.
    stagedBundleIdentity: (path) => ({commit: "b".repeat(40), ...identity(path)}),
    requestQuit: () => events.push("quit"),
    readOutcome: () => {
      return outcome;
    },
    clearOutcome: () => {
      outcome = null;
      return true;
    },
    now: () => Date.parse("2026-08-19T14:00:00.000Z"),
    random: () => 0,
    log: (line) => events.push(`log:${line}`),
    dialogs: {
      available: async () => "defer",
      upToDate: async (_version, pendingVersion) => {
        events.push(pendingVersion ? `up-to-date-dialog:${pendingVersion}` : "up-to-date-dialog");
      },
      preparing: async (version, stage) => {
        events.push(`preparing-dialog:${version}:${stage}`);
      },
      // The default answer to "ready to install?" is yes, so every test that accepts an
      // update reaches the handoff it used to reach in one step.
      ready: async () => "install",
      applying: async (version) => {
        events.push(`applying-dialog:${version}`);
      },
      error: async (message) => {
        events.push(`error-dialog:${message}`);
      },
      outcome: async (value, delivery) => {
        events.push(`outcome:${value.result}`);
        delivery.delivered();
        delivery.acknowledged();
      },
    },
    ...over,
    ...(over.stagedBundleIdentity ? {stagedBundleIdentity: (path: string) => ({commit: "b".repeat(40), ...over.stagedBundleIdentity!(path)})} : {}),
  };
  const controller = new UpdateController(port);
  return {
    controller,
    events,
    handoffs,
    stageRequests,
    port,
    setOutcome: (value: UpdateApplyOutcome) => (outcome = value),
  };
}

test("ineligible installations disable before any release query", async () => {
  const cases: Array<[Partial<UpdaterPort>, RegExp]> = [
    [{ packaged: false }, /packaged app/],
    [{ arch: "x64" }, /Apple silicon/],
    [{ installSnapshot: () => ({ receipt: null, problem: null }) }, /managed install/],
    [
      { installSnapshot: () => ({ receipt: { ...receipt, repo: "someone/fork" }, problem: null }) },
      /someone\/fork/,
    ],
    // A running bundle that is not the one the receipt describes. Personal installs make two
    // Mission Controls on one Mac ordinary, and the only bundle this app could update is not
    // itself - so it stands down rather than swapping somebody else's app.
    [
      {
        installSnapshot: () => ({
          receipt,
          problem: "Updates are disabled because this copy of Mission Control is at /Applications/Mission Control.app.",
        }),
      },
      /this copy of Mission Control is at/,
    ],
  ];
  for (const [over, reason] of cases) {
    let queries = 0;
    const f = fixture({ ...over, latestRelease: async () => (queries += 1, release()) });
    await f.controller.start();
    assert.equal(f.controller.getSnapshot().phase, "disabled");
    assert.match((f.controller.getSnapshot() as { reason: string }).reason, reason);
    assert.equal(queries, 0);
    f.controller.stop();
  }
});

test("a receipt that stops describing this app stops the install that was already prepared", async () => {
  // Startup is not the last word. An update can sit ready for hours, and the helper it hands
  // off to swaps whatever the receipt names - so another install rewriting that receipt in
  // between would otherwise send this app off to replace a bundle it is not.
  let problem: string | null = null;
  const f = fixture({ installSnapshot: () => ({ receipt, problem }) });
  await f.controller.start();
  await f.controller.check(false);
  assert.equal((await f.controller.apply()), true);
  assert.equal(f.controller.getSnapshot().phase, "ready");

  problem = "Updates are disabled because the managed installation is at /Users/someone/Applications/Mission Control.app.";
  assert.equal(await f.controller.install(), false);
  const snapshot = f.controller.getSnapshot();
  assert.equal(snapshot.phase, "error");
  assert.match((snapshot as { message: string }).message, /managed installation is at/);
  // Nothing was handed to a helper, which is the whole point: no bundle was swapped anywhere.
  assert.deepEqual(f.handoffs, []);
  f.controller.stop();
});

test("the receipt handed to the helper is the one that was just validated", async () => {
  // The incoherence this seam exists to remove. Identity and the receipt used to be two port
  // calls, so a receipt rewritten between them meant one installation was checked and a
  // different one acted on. One snapshot per read makes that impossible: whatever `install()`
  // validates is what the handoff carries, even when the receipt moves after startup.
  const moved: InstallReceipt = {
    ...receipt,
    sourceClone: "/tmp/relocated-clone",
    appPath: receipt.appPath,
  };
  let current = receipt;
  const f = fixture({ installSnapshot: () => ({ receipt: current, problem: null }) });
  await f.controller.start();
  await f.controller.check(false);
  assert.equal(await f.controller.apply(), true);
  assert.equal(f.controller.getSnapshot().phase, "ready");

  // Another install rewrites the receipt while the update sits prepared.
  current = moved;
  assert.equal(await f.controller.install(), true);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.handoffs[0]!.appPath, moved.appPath);
  assert.equal(f.handoffs[0]!.receipt?.appPath, moved.appPath);
});

test("a receipt that becomes untrusted after startup stops the prepared install", async () => {
  // Trust used to be checked only at startup while `install()` re-checked only identity, so a
  // receipt rewritten to a fork after launch was never refused at the moment it mattered.
  let current = receipt;
  const f = fixture({ installSnapshot: () => ({ receipt: current, problem: null }) });
  await f.controller.start();
  await f.controller.check(false);
  assert.equal(await f.controller.apply(), true);

  current = { ...receipt, repo: "someone/fork" };
  assert.equal(await f.controller.install(), false);
  assert.deepEqual(f.handoffs, []);
  assert.match((f.controller.getSnapshot() as { message: string }).message, /someone\/fork/);
});

test("canonical legacy and binary receipts update without any external runtime port", async () => {
  for (const installed of [receipt, binaryReceipt(binaryOffer("a".repeat(40), "stable", "1.2.3"), receipt)]) {
    const f = fixture({installSnapshot: () => ({receipt: installed, problem: null})});
    await f.controller.start();
    const offer = await f.controller.check(true);
    assert.equal(offer.phase, "available");
    assert.equal(await f.controller.apply(), true);
    assert.equal(await f.controller.install(), true);
    assert.equal(f.handoffs[0]?.descriptor?.receipt.kind, "binary");
    assert.equal(f.handoffs[0]?.sourceClone, undefined);
    assert.equal(f.handoffs[0]?.node, undefined);
    f.controller.stop();
  }
});

test("pending alpha assets block apply and retry refreshes the same exact identity", async () => {
  let ready = false;
  const commits: string[] = [];
  const f = fixture({readAlpha: () => true, binaryForCommit: async commit => {commits.push(commit); return ready ? binaryOffer(commit, "alpha") : null;}});
  await f.controller.start();
  const pending = await f.controller.check(true);
  assert.equal(pending.phase, "available");
  if (pending.phase === "available") assert.match(pending.blocker!, /pending or unavailable/);
  assert.equal(await f.controller.apply(), false);
  assert.equal(f.stageRequests.length, 0);
  ready = true;
  await f.controller.check(true);
  assert.equal(await f.controller.apply(), true);
  assert.deepEqual(commits, ["b".repeat(40), "b".repeat(40)]);
  f.controller.stop();
});

for (const alpha of [false, true]) {
  const channel = alpha ? "alpha" : "stable";

  // Every merge to main, and every release tag, starts a signed build that takes a while.
  const pendingVersion = alpha ? "alpha bbbbbbb" : "1.2.4";

  test(`${channel} scheduled checks report up to date while the newer binary is still being signed`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-10-31T12:00:00Z") });
    let ready = false;
    let queries = 0;
    const f = fixture({
      readAlpha: () => alpha, now: Date.now, currentCommit: () => "a".repeat(40),
      latestRelease: async () => { queries++; return release(ready ? {} : { binary: undefined, building: true }); },
      binaryForCommit: async commit => ready ? binaryOffer(commit, "alpha") : null,
      latestReadyAlpha: async () => ({ result: "none" }),
    });
    t.after(() => f.controller.stop());
    await f.controller.start();
    const phases: string[] = [];
    f.controller.subscribe(snapshot => phases.push(snapshot.phase));
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(queries, 1);
    const pending = f.controller.getSnapshot();
    assert.equal(pending.phase, "up-to-date");
    if (pending.phase === "up-to-date") {
      assert.equal(pending.checkedAt, Date.now());
      assert.equal(pending.pendingVersion, pendingVersion);
    }
    assert.equal(phases.includes("available"), false, "never publishes a blocked offer, even transiently");
    assert.equal(phases.includes("error"), false);
    assert.deepEqual(f.events, []);
    assert.equal(await f.controller.apply(), false);
    assert.equal(f.stageRequests.length, 0);

    const interval = alpha ? ALPHA_RECHECK_MS : 6 * 60 * 60 * 1000;
    t.mock.timers.tick(interval);
    await flush();
    assert.equal(queries, 2);
    assert.equal(f.controller.getSnapshot().phase, "up-to-date");
    ready = true;
    t.mock.timers.tick(interval);
    await flush();
    assert.equal(queries, 3);
    const available = f.controller.getSnapshot();
    assert.equal(available.phase, "available");
    if (available.phase === "available") assert.equal(available.blocker, undefined);
  });

  test(`${channel} manual checks report up to date instead of an error while the newer binary is signed`, async (t) => {
    const f = fixture({
      readAlpha: () => alpha, currentCommit: () => "a".repeat(40),
      latestRelease: async () => release({ binary: undefined, building: true, unavailable: "The signed binary for this exact build is pending or unavailable." }),
      binaryForCommit: async () => null,
      latestReadyAlpha: async () => ({ result: "none" }),
    });
    t.after(() => f.controller.stop());
    await f.controller.start();
    const pending = await f.controller.checkForUpdates();
    assert.equal(pending.phase, "up-to-date");
    if (pending.phase === "up-to-date") assert.equal(pending.pendingVersion, pendingVersion);
    assert.deepEqual(f.events, [`up-to-date-dialog:${pendingVersion}`]);
    assert.equal(await f.controller.apply(), false);
    assert.equal(f.stageRequests.length, 0);
    f.port.latestRelease = async () => release();
    f.port.binaryForCommit = async commit => binaryOffer(commit, "alpha");
    const ready = await f.controller.check(true);
    assert.equal(ready.phase, "available");
    if (ready.phase === "available") assert.equal(ready.blocker, undefined);
  });

  test(`${channel} manual checks joining background discovery name the build still being signed`, async (t) => {
    let finish!: () => void;
    const discovery = new Promise<void>(resolve => { finish = resolve; });
    const f = fixture({
      readAlpha: () => alpha, currentCommit: () => "a".repeat(40),
      latestRelease: async () => { if (!alpha) await discovery; return release({ binary: undefined, building: true }); },
      binaryForCommit: async () => { await discovery; return null; },
      latestReadyAlpha: async () => ({ result: "none" }),
    });
    t.after(() => f.controller.stop());
    await f.controller.start();
    const background = f.controller.check(false);
    await flush();
    const manual = f.controller.checkForUpdates();
    finish();
    assert.equal((await background).phase, "up-to-date");
    const pending = await manual;
    assert.equal(pending.phase, "up-to-date");
    if (pending.phase === "up-to-date") assert.equal(pending.pendingVersion, pendingVersion);
    assert.deepEqual(f.events, [`up-to-date-dialog:${pendingVersion}`]);
  });
}

for (const alpha of [false, true]) {
  for (const blockedBy of ["legacy-layout", "release-blocker"] as const) {
    if (alpha && blockedBy === "release-blocker") continue;
    test(`${alpha ? "alpha" : "stable"} blocked descriptor (${blockedBy}) stays quiet automatically and explains manual retry`, async (t) => {
      const offer = binaryOffer("b".repeat(40), alpha ? "alpha" : "stable");
      if (blockedBy === "legacy-layout") delete offer.manifest.appBundleName;
      const unavailable = blockedBy === "release-blocker" ? "This binary is not available yet. Check again later." : undefined;
      const f = fixture({
        readAlpha: () => alpha,
        latestRelease: async () => release({ binary: offer, unavailable }),
        binaryForCommit: async () => offer,
      });
      t.after(() => f.controller.stop());
      await f.controller.start();
      const phases: string[] = [];
      f.controller.subscribe(snapshot => phases.push(snapshot.phase));
      assert.equal((await f.controller.check(false)).phase, "idle");
      assert.equal(phases.includes("available"), false);
      assert.deepEqual(f.events, []);
      const manual = await f.controller.checkForUpdates();
      assert.equal(manual.phase, "available");
      if (manual.phase === "available") {
        assert.match(manual.blocker!, /not available|pending or unavailable/);
        if (unavailable) assert.equal(manual.blocker, unavailable);
      }
      assert.match(f.events[0]!, /error-dialog:/);
      assert.equal(await f.controller.apply(), false);
      assert.equal(f.stageRequests.length, 0);
      f.port.latestRelease = async () => release();
      f.port.binaryForCommit = async commit => binaryOffer(commit, "alpha");
      const ready = await f.controller.check(false);
      assert.equal(ready.phase, "available");
      if (ready.phase === "available") assert.equal(ready.blocker, undefined);
    });
  }
}

test("a blocked stable release does not suppress an independent ready alpha binary", async (t) => {
  const f = fixture({ readAlpha: () => true, latestRelease: async () => release({ unavailable: "Stable binary pending" }) });
  t.after(() => f.controller.stop());
  await f.controller.start();
  const ready = await f.controller.check(false);
  assert.equal(ready.phase, "available");
  if (ready.phase === "available") assert.equal(ready.blocker, undefined);
});

test("an empty availability message cannot make a missing binary actionable", async (t) => {
  const f = fixture({ latestRelease: async () => release({ binary: undefined, unavailable: "" }) });
  t.after(() => f.controller.stop());
  await f.controller.start();
  assert.equal((await f.controller.check(false)).phase, "idle");
  const manual = await f.controller.check(true);
  assert.equal(manual.phase, "available");
  if (manual.phase === "available") assert.match(manual.blocker!, /pending or unavailable/);
  assert.equal(await f.controller.apply(), false);
});

// A release that is published and complete, but for an app layout this installation cannot
// become, is not a build in progress. Reporting it as "up to date, still being signed" would
// hide it for good, so it keeps the blocked offer and its manual retry.
for (const alpha of [false, true]) {
  test(`${alpha ? "alpha" : "stable"} keeps the blocked offer for a published release this installation cannot take`, async (t) => {
    let lookups = 0;
    const f = fixture({
      readAlpha: () => alpha, currentCommit: () => "a".repeat(40),
      latestRelease: async () => release({ binary: undefined, unavailable: "The signed binary for this exact build is pending or unavailable." }),
      binaryForCommit: async () => ({ unavailable: "The signed binary for this exact build is pending or unavailable." }),
      latestReadyAlpha: async () => { lookups++; return { result: "none" }; },
    });
    t.after(() => f.controller.stop());
    await f.controller.start();
    const phases: string[] = [];
    f.controller.subscribe(snapshot => phases.push(snapshot.phase));
    assert.equal((await f.controller.check(false)).phase, "idle");
    const manual = await f.controller.checkForUpdates();
    assert.equal(manual.phase, "available");
    if (manual.phase === "available") {
      assert.equal(manual.newVersion, alpha ? "alpha bbbbbbb" : "1.2.4");
      assert.match(manual.blocker!, /pending or unavailable/);
    }
    assert.equal(phases.includes("up-to-date"), false, "never reported as up to date");
    assert.match(f.events[0]!, /error-dialog:.*pending or unavailable/);
    assert.equal(lookups, 0, "only a build still publishing looks for an earlier one");
    assert.equal(await f.controller.apply(), false);
    assert.equal(f.stageRequests.length, 0);
  });
}

test("a stable offer of an older complete release names the newer one still being signed", async (t) => {
  const f = fixture({ latestRelease: async () => release({ pending: "v1.2.5" }) });
  t.after(() => f.controller.stop());
  await f.controller.start();
  const offer = await f.controller.check(true);
  assert.equal(offer.phase, "available");
  if (offer.phase !== "available") return;
  assert.equal(offer.newVersion, "1.2.4");
  assert.equal(offer.blocker, undefined);
  assert.match(offer.releaseNotes, /^Mission Control 1\.2\.5 is still being built and signed\./);
  assert.match(offer.releaseNotes, /Safer updates/);
});

test("alpha offers the newest complete build when main's tip is still being signed, and pins it", async (t) => {
  const installed = "a".repeat(40);
  const head = "d".repeat(40);
  const prior = "c".repeat(40);
  const lookups: [string, string][] = [];
  const f = fixture({
    readAlpha: () => true,
    currentCommit: () => installed,
    latestRelease: async () => null,
    latestMainCommit: async () => ({ sha: head, message: "Still building", committedAt: "2026-11-07T12:00:00Z" }),
    binaryForCommit: async () => null,
    latestReadyAlpha: async (from, to) => {
      lookups.push([from, to]);
      return { result: "upgrade", prior: { commit: { sha: prior, message: "Signed work", committedAt: "2026-11-07T11:00:00Z" }, binary: binaryOffer(prior, "alpha", "1.2.3") } };
    },
    stagedBundleIdentity: () => ({ version: "1.2.3", revision: "staged-1", commit: prior }),
  });
  t.after(() => f.controller.stop());
  await f.controller.start();
  const background = await f.controller.check(false);
  assert.equal(background.phase, "available", "a real upgrade reaches the banner without a manual check");
  if (background.phase !== "available") return;
  assert.deepEqual(lookups, [[installed, head]]);
  assert.equal(background.newVersion, "alpha ccccccc");
  assert.equal(background.releaseTag, prior);
  assert.equal(background.commitSha, prior);
  assert.equal(background.publishedAt, "2026-11-07T11:00:00Z");
  assert.equal(background.blocker, undefined);
  assert.match(background.releaseNotes, /^Main commit ccccccc is the newest signed build\. Mission Control alpha ddddddd is still being built and signed\./);
  assert.match(background.releaseNotes, /Signed work/);
  assert.equal(await f.controller.apply(), true);
  assert.equal(f.stageRequests[0]?.targetTag, prior);
  assert.equal(f.stageRequests[0]?.offer.manifest.commit, prior);
  assert.equal(await f.controller.install(), true);
  assert.equal(f.handoffs[0]?.targetTag, prior);
});

test("alpha never reports an installed commit it could not verify as up to date", async (t) => {
  // The comparison could not place the installed commit on main - for example, the canonical
  // repository answers 404 for it - so nothing established that the app is current.
  for (const port of [{ latestReadyAlpha: async () => ({ result: "unverified" as const }) }, {}]) {
    const f = fixture({
      readAlpha: () => true,
      currentCommit: () => "f".repeat(40),
      latestMainCommit: async () => ({ sha: "d".repeat(40), message: "Still building", committedAt: "2026-11-07T12:00:00Z" }),
      binaryForCommit: async () => null,
      ...port,
    });
    t.after(() => f.controller.stop());
    await f.controller.start();
    const phases: string[] = [];
    f.controller.subscribe(snapshot => phases.push(snapshot.phase));
    assert.equal((await f.controller.check(false)).phase, "idle");
    const manual = await f.controller.checkForUpdates();
    assert.equal(manual.phase, "available");
    if (manual.phase === "available") {
      assert.equal(manual.newVersion, "alpha ddddddd");
      assert.match(manual.blocker!, /pending or unavailable/);
    }
    assert.equal(phases.includes("up-to-date"), false);
    assert.ok(!f.events.some(event => event.startsWith("up-to-date-dialog")));
    assert.equal(await f.controller.apply(), false);
  }
});

test("alpha reports up to date, not an error, when no complete build is newer than the installation", async (t) => {
  const f = fixture({
    readAlpha: () => true,
    currentCommit: () => "c".repeat(40),
    latestMainCommit: async () => ({ sha: "d".repeat(40), message: "Still building", committedAt: "2026-11-07T12:00:00Z" }),
    binaryForCommit: async () => null,
    latestReadyAlpha: async () => ({ result: "none" }),
  });
  t.after(() => f.controller.stop());
  await f.controller.start();
  const result = await f.controller.checkForUpdates();
  assert.equal(result.phase, "up-to-date");
  if (result.phase === "up-to-date") assert.equal(result.pendingVersion, "alpha ddddddd");
  assert.deepEqual(f.events, ["up-to-date-dialog:alpha ddddddd"]);
  assert.ok(!f.events.some(event => event.startsWith("error-dialog")));
});

test("an intact deferred alpha remains usable after its remote asset expires", async () => {
  const f = fixture({readAlpha: () => true});
  await f.controller.start(); await f.controller.check(true); await f.controller.apply(); f.controller.defer();
  f.port.binaryForCommit = async () => {throw new Error("expired");};
  await f.controller.check(true);
  assert.equal(await f.controller.apply(), true);
  assert.equal(await f.controller.install(), true);
  assert.equal(f.stageRequests.length, 1);
  f.controller.stop();
});

test("an existing managed install remains eligible during the repository migration", async () => {
  const f = fixture({
    installSnapshot: () => ({ receipt: { ...receipt, repo: "mancej-cyc/ai-harness" }, problem: null }),
  });
  await f.controller.start();
  assert.equal(f.controller.getSnapshot().phase, "idle");
  f.controller.stop();
});

test("a check is deduplicated and offers the newest stable release", async () => {
  let finish!: (value: ReleaseInfo) => void;
  let queries = 0;
  const pending = new Promise<ReleaseInfo>((resolve) => (finish = resolve));
  const f = fixture({ latestRelease: () => (queries += 1, pending) });
  await f.controller.start();

  const first = f.controller.check(true);
  const second = f.controller.check(true);
  assert.equal(first, second);
  assert.equal(f.controller.getSnapshot().phase, "checking");
  finish(release());
  const snapshot = await first;

  assert.equal(queries, 1);
  assert.equal(snapshot.phase, "available");
  if (snapshot.phase === "available") {
    assert.equal(snapshot.newVersion, "1.2.4");
    assert.equal(snapshot.releaseNotes, "Fixed\nSafer updates");
  }
  f.controller.stop();
});

test("equal and lower remote versions are never offered, including v-prefixed tags", async () => {
  for (const tagName of ["v1.2.3", "v1.2.2", "1.2.2"]) {
    const f = fixture({ latestRelease: async () => release({ tagName }) });
    await f.controller.start();
    assert.equal((await f.controller.check(true)).phase, "up-to-date", tagName);
    f.controller.stop();
  }
});

test("release lookup filters before selection and pins every release call to the canonical repo", async () => {
  const calls: string[][] = [];
  const found = await latestStableRelease(async (args) => {
    calls.push(args);
    return calls.length === 1
      ? {
          code: 0,
          stdout: JSON.stringify([
            {
              tagName: "v1.2.4",
              name: "Stable",
              publishedAt: "2026-08-19T13:00:00.000Z",
              isDraft: false,
              isPrerelease: false,
            },
          ]),
          stderr: "",
        }
      : { code: 0, stdout: JSON.stringify({ body: "notes" }), stderr: "" };
  });

  assert.equal(found?.tagName, "v1.2.4");
  assert.deepEqual(calls[0], UPDATE_GH_ARGS.releaseList());
  assert.ok(calls[0]?.includes("--exclude-drafts"));
  assert.ok(calls[0]?.includes("--exclude-pre-releases"));
  for (const args of calls) {
    assert.deepEqual(args.slice(args.indexOf("--repo"), args.indexOf("--repo") + 2), [
      "--repo",
      "teamupstart/mission-control",
    ]);
  }
});

test("newer prereleases and drafts cannot strand the newest stable release", async () => {
  for (const hidden of [
    release({ tagName: "v2.0.0", isPrerelease: true }),
    release({ tagName: "v3.0.0", isDraft: true }),
  ]) {
    let call = 0;
    const found = await latestStableRelease(async (args) => {
      call += 1;
      if (call === 1) {
        const filtersStable =
          args.includes("--exclude-drafts") && args.includes("--exclude-pre-releases");
        return {
          code: 0,
          stdout: JSON.stringify([
            filtersStable
              ? release({ tagName: "v1.2.4" })
              : hidden,
          ]),
          stderr: "",
        };
      }
      return { code: 0, stdout: JSON.stringify({ body: "stable notes" }), stderr: "" };
    });
    assert.equal(found?.tagName, "v1.2.4");
  }
});

test("a draft or prerelease returned despite the gh filter is refused", async () => {
  for (const flags of [{ isDraft: true }, { isPrerelease: true }]) {
    await assert.rejects(
      latestStableRelease(async () => ({
        code: 0,
        stdout: JSON.stringify([release(flags)]),
        stderr: "",
      })),
      /ineligible draft or prerelease/,
    );
  }
});

test("missing and unauthenticated gh failures have specific safe messages", async () => {
  await assert.rejects(
    latestStableRelease(async () => ({ code: 127, stdout: "", stderr: "", errorCode: "ENOENT" })),
    /not installed/,
  );
  await assert.rejects(
    latestStableRelease(async () => ({ code: 1, stdout: "", stderr: "authentication required" })),
    /not authenticated/,
  );
});

test("an SSO refusal names the canonical repository and the authorize link, as a standing auth problem", async () => {
  // Classified on the full stderr: the authorize link is on the line after the one the
  // generic classes read.
  for (const stderr of [GRAPHQL_SSO_STDERR, REST_SSO_STDERR]) {
    await assert.rejects(
      latestStableRelease(async () => ({ code: 1, stdout: "", stderr })),
      (error: Error & { kind?: string }) => {
        assert.equal(
          error.message,
          `GitHub refused ${CANONICAL_REPO}: the teamupstart organization requires SAML SSO and this ` +
            `gh token is not authorized for it. Authorize: ${SSO_AUTHORIZE_URL}. ` +
            `Updates come from ${CANONICAL_REPO}; authorize to check for them.`,
        );
        assert.equal(error.kind, "gh-auth");
        return true;
      },
    );
  }
});

test("rate limiting reads as rate limiting, and does not read as a lapsed credential", async () => {
  // GitHub's own 403 body advertises that "higher rate limits apply to authenticated requests",
  // so the auth test has to run second or a working credential is reported as lapsed.
  await assert.rejects(
    latestStableRelease(async () => ({
      code: 1,
      stdout: "",
      stderr:
        "HTTP 403: API rate limit exceeded for user ID 1; higher rate limits apply to authenticated requests",
    })),
    /rate limit is reached/,
  );
  await assert.rejects(
    latestStableRelease(async () => ({ code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" })),
    /not authenticated/,
  );
  // And a URL that merely contains "login" is not an auth failure.
  await assert.rejects(
    latestStableRelease(async () => ({
      code: 1,
      stdout: "",
      stderr: "could not resolve host github.com/login-service",
    })),
    /cannot check updates here/,
  );
});

test("GitHub quota controls the updater message without hiding an ordinary 403", () => {
  const forbidden = { code: 1, stdout: "", stderr: "HTTP 403: Forbidden" };
  const limited = ghFailure({ ...forbidden, transient: { kind: "primary", retryAt: Date.now() + 60_000, skipped: false } });
  assert.equal(limited.kind, "gh-rate-limited");
  assert.match(limited.message, /rate limit is reached/);
  for (const stderr of [forbidden.stderr, "gh: Could not resolve to a Repository with the name 'acme/rate-limit-svc'"]) {
    const error = ghFailure({ ...forbidden, stderr });
    assert.equal(error.kind, "gh-failed");
    assert.doesNotMatch(error.message, /rate limit/i);
  }
});

test("a 403 that is not a rate limit is not reported as one", async () => {
  // 403 is also how GitHub refuses authorization outright. Reporting that as a rate limit tells
  // someone to wait an hour for a permission they will never be granted - and this class is
  // deliberately suppressed during background checks, so the wait would be silent too.
  for (const stderr of [
    "HTTP 403: Resource not accessible by integration",
    "HTTP 403: Must have admin rights to Repository",
  ]) {
    await assert.rejects(
      latestStableRelease(async () => ({ code: 1, stdout: "", stderr })),
      (error: unknown) => {
        assert.doesNotMatch(String((error as Error).message), /rate limit/i);
        return true;
      },
    );
  }
  // 429 is used for nothing else, so it still counts on the code alone.
  await assert.rejects(
    latestStableRelease(async () => ({ code: 1, stdout: "", stderr: "HTTP 429: Too Many Requests" })),
    /rate limit is reached/,
  );
});

test("only a standing, user-actionable failure may interrupt a background check", () => {
  assert.equal(surfacesFromBackgroundCheck("gh-auth"), true);
  assert.equal(surfacesFromBackgroundCheck("gh-missing"), true);
  // These clear themselves; a banner for them trains people to dismiss the one that matters.
  assert.equal(surfacesFromBackgroundCheck("gh-rate-limited"), false);
  assert.equal(surfacesFromBackgroundCheck("gh-failed"), false);
});

test("a lapsed gh credential becomes visible without anyone running a manual check", async () => {
  const f = fixture({
    latestRelease: async () => {
      throw await latestStableRelease(async () => ({
        code: 1,
        stdout: "",
        stderr: "HTTP 401: Bad credentials",
      })).catch((error: unknown) => error);
    },
  });
  await f.controller.start();

  const background = await f.controller.check(false);

  assert.equal(background.phase, "error");
  if (background.phase === "error") {
    assert.match(background.message, /gh auth login/);
    // Reached the banner, not a modal: a background check never interrupts with a dialog.
    assert.equal(background.manual, false);
    assert.equal(background.retryable, true);
  }
  assert.equal(f.events.filter((event) => event.startsWith("error-dialog")).length, 0);
  f.controller.stop();
});

test("a rate-limited background check still returns quietly to idle", async () => {
  const f = fixture({
    latestRelease: async () => {
      throw await latestStableRelease(async () => ({
        code: 1,
        stdout: "",
        stderr: "HTTP 403: API rate limit exceeded",
      })).catch((error: unknown) => error);
    },
  });
  await f.controller.start();

  assert.equal((await f.controller.check(false)).phase, "idle");
  const manual = await f.controller.check(true);
  assert.equal(manual.phase, "error");
  if (manual.phase === "error") assert.match(manual.message, /rate limit is reached/);
  f.controller.stop();
});

test("background failures return quietly to idle while manual failures are actionable", async () => {
  const f = fixture({ latestRelease: async () => { throw new Error("boom"); } });
  await f.controller.start();
  assert.equal((await f.controller.check(false)).phase, "idle");
  const manual = await f.controller.check(true);
  assert.equal(manual.phase, "error");
  if (manual.phase === "error") {
    assert.match(manual.message, /failed unexpectedly/);
    assert.equal(manual.retryable, true);
  }
  assert.equal(f.events.filter((event) => event.startsWith("error-dialog")).length, 0);
  f.controller.stop();
});

test("a manual command joining a failing background check still shows the failure", async () => {
  let fail!: (error: Error) => void;
  const pending = new Promise<ReleaseInfo>((_resolve, reject) => (fail = reject));
  const f = fixture({ latestRelease: () => pending });
  await f.controller.start();

  const background = f.controller.check(false);
  const manual = f.controller.checkForUpdates();
  fail(new Error("boom"));

  assert.equal((await background).phase, "error");
  assert.equal((await manual).phase, "error");
  assert.equal(
    f.events.filter((event) => event.startsWith("error-dialog:")).length,
    1,
  );
  f.controller.stop();
});

test("menu and tray can share one deduplicated command that applies only after acceptance", async () => {
  let choose!: (choice: "apply" | "defer") => void;
  let prompts = 0;
  const f = fixture({
    dialogs: {
      ...fixture().port.dialogs,
      available: () => {
        prompts += 1;
        return new Promise((resolve) => (choose = resolve));
      },
    },
  });
  await f.controller.start();
  const menu = f.controller.checkForUpdates();
  const tray = f.controller.checkForUpdates();
  assert.equal(menu, tray);
  await flush();
  choose("apply");
  await menu;
  assert.equal(prompts, 1);
  assert.deepEqual(f.events, ["handoff", "quit"]);
  f.controller.stop();
});

test("a background recheck cannot invalidate an update dialog awaiting acceptance", async () => {
  let choose!: (choice: "apply" | "defer") => void;
  let queries = 0;
  let now = Date.parse("2026-08-19T14:00:00.000Z");
  const f = fixture({
    now: () => now,
    latestRelease: async () => {
      queries += 1;
      if (queries > 1) throw new Error("transient background failure");
      return release();
    },
    dialogs: {
      ...fixture().port.dialogs,
      available: () => new Promise((resolve) => (choose = resolve)),
    },
  });
  await f.controller.start();

  const command = f.controller.checkForUpdates();
  await flush();
  assert.equal(f.controller.getSnapshot().phase, "available");
  now += 6 * 60 * 60 * 1000;
  f.controller.onActivate();
  await flush();
  const background = await f.controller.check(false);
  choose("apply");
  const completed = await command;

  assert.equal(queries, 1);
  assert.equal(background.phase, "available");
  assert.equal(completed.phase, "applying");
  assert.deepEqual(f.events, ["handoff", "quit"]);
  f.controller.stop();
});

test("declining an available update hands off nothing", async () => {
  const f = fixture();
  await f.controller.start();
  assert.equal((await f.controller.checkForUpdates()).phase, "idle");
  assert.deepEqual(f.events, []);
  f.controller.stop();
});

test("a manual current-version check reports it while a background check stays silent", async () => {
  const f = fixture({ latestRelease: async () => release({ tagName: "v1.2.3" }) });
  await f.controller.start();
  await f.controller.check(false);
  assert.deepEqual(f.events, []);
  await f.controller.checkForUpdates();
  assert.deepEqual(f.events, ["up-to-date-dialog"]);
  f.controller.stop();
});

test("activation preserves the startup delay and checks only after a long sleep", async () => {
  let now = Date.parse("2026-08-19T14:00:00.000Z");
  let queries = 0;
  const f = fixture({
    now: () => now,
    latestRelease: async () => {
      queries += 1;
      return release({ tagName: "v1.2.3" });
    },
  });
  await f.controller.start();

  f.controller.onActivate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queries, 0);

  now += 6 * 60 * 60 * 1000;
  f.controller.onActivate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queries, 1);
  f.controller.stop();
});

test("a build already in flight cannot start a second one", async () => {
  let finish!: (outcome: BinaryStageOutcome) => void;
  const f = fixture({
    stage: () => new Promise((resolve) => (finish = resolve)),
  });
  await f.controller.start();
  await f.controller.check(true);
  const first = f.controller.apply();
  const second = f.controller.apply();
  assert.equal(first, second);
  assert.equal(f.controller.getSnapshot().phase, "preparing");
  await flush();
  finish(binaryStaged({offer: binaryOffer(), receipt}, STAGED_BUNDLE));
  assert.equal(await first, true);
  assert.equal(f.controller.getSnapshot().phase, "ready");
  f.controller.stop();
});

test("an install already in flight cannot spawn a second helper", async () => {
  let finish!: () => void;
  const f = fixture({ handoff: () => new Promise<void>((resolve) => (finish = resolve)) });
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  const first = f.controller.install();
  const second = f.controller.install();
  assert.equal(first, second);
  await flush();
  finish();
  assert.equal(await first, true);
  // This fixture replaces `handoff` outright, so only the quit it triggers is recorded.
  assert.deepEqual(f.events, ["quit"]);
  f.controller.stop();
});

test("a manual command reports when an update is already being applied", async () => {
  let finish!: () => void;
  const applyingVersions: string[] = [];
  const f = fixture({
    handoff: () => new Promise<void>((resolve) => (finish = resolve)),
    dialogs: {
      ...fixture().port.dialogs,
      available: async () => "apply",
      applying: async (version) => {
        applyingVersions.push(version);
      },
    },
  });
  await f.controller.start();

  const acceptedUpdateCommand = f.controller.checkForUpdates();
  await flush();
  assert.equal(f.controller.getSnapshot().phase, "applying");
  const repeatedCommand = f.controller.checkForUpdates();
  assert.notEqual(repeatedCommand, acceptedUpdateCommand);
  assert.equal((await repeatedCommand).phase, "applying");
  assert.deepEqual(applyingVersions, ["1.2.4"]);

  finish();
  assert.equal((await acceptedUpdateCommand).phase, "applying");
  f.controller.stop();
});

test("an acknowledged outcome is retired from the live snapshot as well as disk", async () => {
  const f = fixture();
  f.setOutcome({
    result: "failure",
    targetVersion: "1.2.4",
    recordedAt: "2026-08-19T13:30:00.000Z",
    message: "build failed",
  });
  await f.controller.start();
  assert.equal(f.controller.getSnapshot().lastOutcome, null);
  assert.deepEqual(f.events, ["outcome:failure", "log:update outcome delivered; awaiting operator acknowledgment"]);
  assert.equal(await f.port.readOutcome(), null);
  f.controller.stop();
});

test("release notes and diagnostics leave only bounded plain safe text", () => {
  const notes = sanitizeReleaseNotes(`# Title\n<script>bad()</script>\n[link](https://secret)\n${"x".repeat(5000)}`);
  assert.doesNotMatch(notes, /<script>|https:\/\//);
  assert.ok(notes.length <= 4000);
  const log = sanitizeLogLine(
    "Authorization: Bearer abc gho_secret /Users/person/private token=hush at file:///private/tmp/install-app.mjs:13",
  );
  assert.doesNotMatch(log, /abc|gho_secret|\/Users\/person|\/private\/tmp|hush/);
});

test("the release-please signature is cut from the notes, but a real horizontal rule is not", () => {
  // Every body release-please writes ends this way, so without this the banner and the native
  // dialog both told the person that their update "was generated with Release Please" as
  // though it were one of the changes. Verified against the real v1.0.1 release body.
  const generated = sanitizeReleaseNotes(
    [
      "## [1.0.1](https://github.com/o/r/compare/v1.0.0...v1.0.1) (2026-08-22)",
      "",
      "### Bug Fixes",
      "",
      "* **release:** unpin release-as ([#732](https://github.com/o/r/issues/732))",
      "",
      "---",
      "This PR was generated with [Release Please](https://github.com/googleapis/release-please)." +
        " See [documentation](https://github.com/googleapis/release-please).",
      "",
      "<!-- codesmith:footer -->",
      "",
    ].join("\n"),
  );
  assert.doesNotMatch(generated, /Release Please|codesmith|---/);
  assert.match(generated, /unpin release-as/);

  // A rule that separates real content is content, and stays.
  const authored = sanitizeReleaseNotes("### Features\n\n* a thing\n\n---\n\nUpgrade notes: migrate first.");
  assert.match(authored, /---/);
  assert.match(authored, /Upgrade notes: migrate first\./);
});


test("an update is built while the app stays open, and only installs when asked", async () => {
  const stages: string[] = [];
  const f = fixture();
  f.controller.subscribe((snapshot) => {
    if (snapshot.phase === "preparing") stages.push(snapshot.stage);
  });
  await f.controller.start();
  await f.controller.check(true);

  assert.equal(await f.controller.apply(), true);
  // The whole point: the minutes of building happen with the app running, so nothing has been
  // handed off and nothing has quit by the time the person is told it is ready.
  assert.deepEqual(f.events, []);
  const ready = f.controller.getSnapshot();
  assert.equal(ready.phase, "ready");
  if (ready.phase === "ready") assert.equal(ready.newVersion, "1.2.4");
  assert.deepEqual(stages, ["download", "prerequisites", "dependencies", "build"]);
  assert.deepEqual(
    f.stageRequests.map((request) => [request.receipt.appPath, request.targetTag]),
    [[receipt.appPath, "v1.2.4"]],
  );

  assert.equal(await f.controller.install(), true);
  assert.deepEqual(f.events, ["handoff", "quit"]);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.handoffs[0]?.stagedBundle, STAGED_BUNDLE);
  assert.equal(f.handoffs[0]?.targetTag, "v1.2.4");
  // The pin travels with the path: this app's check happened before it quit, and the install
  // script is the last reader that can refuse a bundle replaced in between.
  assert.equal(f.handoffs[0]?.stagedRevision, "staged-1");
  assert.equal(f.controller.getSnapshot().phase, "applying");
  f.controller.stop();
});

test("cancelling a build returns to the offer and installs nothing", async () => {
  let signal!: AbortSignal;
  const f = fixture({
    stage: (request) =>
      new Promise((resolve) => {
        signal = request.signal;
        request.signal.addEventListener("abort", () =>
          resolve({ ok: false, reason: "cancelled", message: "The update was cancelled." }),
        );
      }),
  });
  await f.controller.start();
  await f.controller.check(true);
  const preparing = f.controller.apply();
  assert.equal(f.controller.getSnapshot().phase, "preparing");

  await flush();
  f.controller.cancel();
  assert.equal(signal.aborted, true);
  assert.equal(await preparing, false);
  assert.equal(f.controller.getSnapshot().phase, "available");
  assert.deepEqual(f.events, []);

  // And the offer is still live: accepting it again starts a new build.
  void f.controller.apply();
  assert.equal(f.controller.getSnapshot().phase, "preparing");
  f.controller.stop();
});

test("quitting the app cancels a build rather than leaving it in the clone", async () => {
  let signal!: AbortSignal;
  const f = fixture({
    stage: (request) =>
      new Promise((resolve) => {
        signal = request.signal;
        request.signal.addEventListener("abort", () =>
          resolve({ ok: false, reason: "cancelled", message: "The update was cancelled." }),
        );
      }),
  });
  await f.controller.start();
  await f.controller.check(true);
  const preparing = f.controller.apply();
  await flush();
  f.controller.stop();
  assert.equal(signal.aborted, true);
  assert.equal(await preparing, false);
});

test("a prepared update that was deferred installs without building again", async () => {
  const f = fixture();
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  f.controller.defer();
  assert.equal(f.controller.getSnapshot().phase, "idle");

  await f.controller.check(true);
  assert.equal(await f.controller.apply(), true);
  assert.equal(f.controller.getSnapshot().phase, "ready");
  assert.equal(f.stageRequests.length, 1);

  assert.equal(await f.controller.install(), true);
  assert.equal(f.handoffs[0]?.stagedBundle, STAGED_BUNDLE);
  f.controller.stop();
});

test("Later snoozes each release for 48 hours without blocking manual checks or a different release", async (t) => {
  let now = Date.parse("2026-10-28T12:00:00Z");
  let target = "v1.2.4";
  const f = fixture({ now: () => now, latestRelease: async () => release({ tagName: target }) });
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(false);
  f.controller.defer();
  const expires = now + 48 * 60 * 60 * 1000;
  now += 6 * 60 * 60 * 1000;
  assert.equal((await f.controller.check(false)).phase, "idle");
  assert.equal((await f.controller.check(true)).phase, "available");
  assert.equal((await f.controller.check(false)).phase, "idle", "a manual check does not erase the snooze");
  target = "v1.2.5";
  assert.equal((await f.controller.check(false)).phase, "available");
  f.controller.defer();
  target = "v1.2.4";
  now = expires - 1;
  assert.equal((await f.controller.check(false)).phase, "idle", "each version keeps its own deadline");
  now = expires;
  assert.equal((await f.controller.check(false)).phase, "available");
  target = "v1.2.5";
  assert.equal((await f.controller.check(false)).phase, "idle");
});

test("Later on a ready update snoozes reminders while keeping the prepared candidate", async (t) => {
  const f = fixture();
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  f.controller.defer();
  assert.equal((await f.controller.check(false)).phase, "idle");
  await f.controller.check(true);
  assert.equal(await f.controller.apply(), true);
  assert.equal(f.controller.getSnapshot().phase, "ready");
  assert.equal(f.stageRequests.length, 1);
});

test("a manual check joining an automatic check can still reveal a snoozed release", async (t) => {
  const f = fixture();
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(false);
  f.controller.defer();
  let settle!: (release: ReleaseInfo) => void;
  f.port.latestRelease = () => new Promise(resolve => { settle = resolve; });
  const background = f.controller.check(false);
  const manual = f.controller.check(true);
  settle(release());
  assert.equal((await background).phase, "available");
  assert.equal((await manual).phase, "available");
});

test("alpha snoozes use the full commit even when two offers have the same short label", async (t) => {
  let commit = "b".repeat(40);
  const f = fixture({ readAlpha: () => true, latestMainCommit: async () => ({ sha: commit, message: "Main", committedAt: "2026-10-28T00:00:00Z" }) });
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(false);
  f.controller.defer();
  assert.equal((await f.controller.check(false)).phase, "idle");
  commit = "b".repeat(7) + "c".repeat(33);
  assert.equal((await f.controller.check(false)).phase, "available");
});

test("Later prunes expired snoozes, preserves active versions, and stays effective if saving fails", async (t) => {
  const now = Date.parse("2026-10-28T12:00:00Z");
  let saved: Record<string, number> = {};
  const f = fixture({ now: () => now,
    readSnoozes: () => ({ "v1.2.0": now - 1, "v1.2.5": now + 1 }),
    writeSnoozes: value => { saved = value; throw new Error("disk full"); },
  });
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(false);
  f.controller.defer();
  assert.deepEqual(saved, { "v1.2.4": now + 48 * 60 * 60 * 1000, "v1.2.5": now + 1 });
  assert.equal((await f.controller.check(false)).phase, "idle");
  assert.ok(f.events.some(event => event.includes("could not save update snooze")));
});

test("a prepared bundle that is gone is reported instead of handed off", async () => {
  let identity = { version: "1.2.4", revision: "staged-1" } as {
    version: string | null;
    revision: string | null;
  };
  const f = fixture({ stagedBundleIdentity: () => identity });
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  identity = { version: null, revision: null };

  assert.equal(await f.controller.install(), false);
  const snapshot = f.controller.getSnapshot();
  assert.equal(snapshot.phase, "error");
  if (snapshot.phase === "error") {
    assert.match(snapshot.message, /no longer there to install/);
    assert.equal(snapshot.retryable, true);
  }
  // Nothing quit, so the person still has a working app and a retry.
  assert.deepEqual(f.events, []);

  // And that emptiness means something: the same fixture records both events as soon as an
  // install does happen. Retry rebuilds - the vanished bundle was forgotten, not reused - and
  // this time the handoff goes through.
  identity = { version: "1.2.4", revision: "staged-2" };
  await f.controller.check(true);
  assert.equal(await f.controller.apply(), true);
  assert.equal(f.stageRequests.length, 2);
  assert.equal(await f.controller.install(), true);
  assert.deepEqual(f.events, ["handoff", "quit"]);
  f.controller.stop();
});

test("a binary preparation failure never falls back to detached source compilation", async () => {
  const f = fixture({stage: async () => ({ok: false, reason: "failed", message: "Binary is unavailable"})});
  await f.controller.start(); await f.controller.check(true);
  assert.equal(await f.controller.apply(), false);
  assert.equal(f.controller.getSnapshot().phase, "error");
  assert.deepEqual(f.handoffs, []);
  assert.ok(!f.events.includes("quit"));
  f.controller.stop();
});

test("a failed build reports itself and leaves the app running", async () => {
  const message = [
    "The update build failed (exit 1).",
    "Reason: Permission denied (publickey).",
    "",
    "Check the update log for more detail and try again.",
  ].join("\n");
  const f = fixture({
    stage: async () => ({
      ok: false,
      reason: "failed",
      message,
    }),
  });
  await f.controller.start();
  await f.controller.check(true);

  assert.equal(await f.controller.apply(), false);
  const snapshot = f.controller.getSnapshot();
  assert.equal(snapshot.phase, "error");
  if (snapshot.phase === "error") {
    assert.equal(snapshot.message, message);
    assert.equal(snapshot.retryable, true);
  }
  assert.ok(f.events.includes(`error-dialog:${message}`));
  assert.ok(!f.events.includes("quit"));
  f.controller.stop();
});

test("a failed handoff is reported exactly as a failed build is, and nothing quits", async () => {
  // The second caller of the one failure-reporting path. Both halves of an accepted update can
  // fail - the build while the app is open, and the handoff after the person accepts the
  // restart - and a person must get the same treatment either way: the real reason in the log,
  // a retryable error in the banner, a dialog for whoever started this from the menu bar, and
  // an app still running. Pinned on both callers so the shared helper cannot be right in one
  // place and wrong in the other.
  const f = fixture({
    handoff: async () => {
      throw new Error("EACCES /Applications/Mission Control.app");
    },
  });
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  assert.equal(f.controller.getSnapshot().phase, "ready");

  assert.equal(await f.controller.install(), false);
  const snapshot = f.controller.getSnapshot();
  assert.equal(snapshot.phase, "error");
  if (snapshot.phase === "error") {
    assert.equal(snapshot.currentVersion, "1.2.3");
    assert.equal(snapshot.manual, true);
    assert.equal(snapshot.retryable, true);
  }
  // The person sees a dialog, the log keeps the real reason under the handoff prefix, and the
  // app is still there.
  assert.ok(f.events.some((event) => event.startsWith("error-dialog:")));
  assert.ok(
    f.events.some((event) => event.startsWith("log:update handoff failed: EACCES")),
    f.events.join("\n"),
  );
  assert.ok(!f.events.includes("quit"));

  // And the same protocol from the build half: same shaped snapshot, same dialog, only the
  // log prefix differs. That is the whole of what the two callers are allowed to vary.
  const build = fixture({
    stage: async () => ({ ok: false, reason: "failed", message: "The update build failed (exit 1)." }),
  });
  await build.controller.start();
  await build.controller.check(true);
  assert.equal(await build.controller.apply(), false);
  const buildSnapshot = build.controller.getSnapshot();
  assert.equal(buildSnapshot.phase, "error");
  if (buildSnapshot.phase === "error" && snapshot.phase === "error") {
    assert.deepEqual(Object.keys(buildSnapshot).sort(), Object.keys(snapshot).sort());
    assert.equal(buildSnapshot.manual, snapshot.manual);
    assert.equal(buildSnapshot.currentVersion, snapshot.currentVersion);
  }
  assert.ok(build.events.some((event) => event.startsWith("log:binary update preparation failed: ")));
  assert.ok(!build.events.includes("quit"));

  f.controller.stop();
  build.controller.stop();
});

test("neither a build nor a prepared update can be overwritten by a check", async () => {
  let signal!: AbortSignal;
  const f = fixture({
    stage: (request) =>
      new Promise((resolve) => {
        signal = request.signal;
        request.signal.addEventListener("abort", () =>
          resolve({ ok: false, reason: "cancelled", message: "The update was cancelled." }),
        );
      }),
  });
  await f.controller.start();
  await f.controller.check(true);
  const preparing = f.controller.apply();

  assert.equal((await f.controller.check(true)).phase, "preparing");
  assert.equal((await f.controller.check(false)).phase, "preparing");
  f.controller.onActivate();
  await flush(2);
  assert.equal(f.controller.getSnapshot().phase, "preparing");

  f.controller.cancel();
  assert.equal(signal.aborted, true);
  await preparing;

  const ready = fixture();
  await ready.controller.start();
  await ready.controller.check(true);
  await ready.controller.apply();
  assert.equal((await ready.controller.check(true)).phase, "ready");
  f.controller.stop();
  ready.controller.stop();
});

test("a manual command reports the stage a build has reached", async () => {
  const f = fixture({
    stage: (request) =>
      new Promise((resolve) => {
        request.onStage("dependencies");
        request.signal.addEventListener("abort", () =>
          resolve({ ok: false, reason: "cancelled", message: "The update was cancelled." }),
        );
      }),
  });
  await f.controller.start();
  await f.controller.check(true);
  void f.controller.apply();
  await flush();

  assert.equal((await f.controller.checkForUpdates()).phase, "preparing");
  assert.deepEqual(f.events, ["preparing-dialog:1.2.4:Installing dependencies · step 6 of 8"]);
  f.controller.stop();
});

test("the native path can decline the restart and keep the prepared build", async () => {
  const f = fixture({
    dialogs: {
      ...fixture().port.dialogs,
      available: async () => "apply",
      ready: async () => "defer",
    },
  });
  await f.controller.start();

  assert.equal((await f.controller.checkForUpdates()).phase, "idle");
  assert.deepEqual(f.events, []);
  assert.equal(f.stageRequests.length, 1);

  // Coming back to it installs the bundle already built, with no second build.
  await f.controller.check(true);
  await f.controller.apply();
  assert.equal(await f.controller.install(), true);
  assert.equal(f.stageRequests.length, 1);
  assert.deepEqual(f.events, ["handoff", "quit"]);
  f.controller.stop();
});


test("a bundle that is not the one prepared is refused, however it changed", async () => {
  // The updater-owned clone is shared. Anything that rebuilds it between preparation and the
  // restart leaves a perfectly valid app at the staged path, and installing that would put a
  // version nobody accepted into place under a receipt naming the tag they did accept. Version
  // and revision both have to match, and a port that cannot answer fails closed.
  const cases: Array<[string, { version: string | null; revision: string | null }]> = [
    ["nothing there at all", { version: null, revision: null }],
    ["a different version at the same path", { version: "1.5.0", revision: "rebuilt" }],
    ["the same version, rebuilt", { version: "1.2.4", revision: "rebuilt" }],
    ["a version but no readable revision", { version: "1.2.4", revision: null }],
  ];

  for (const [label, changed] of cases) {
    let identity = { version: "1.2.4", revision: "staged-1" } as {
      version: string | null;
      revision: string | null;
    };
    const f = fixture({ stagedBundleIdentity: () => identity });
    await f.controller.start();
    await f.controller.check(true);
    await f.controller.apply();
    assert.equal(f.controller.getSnapshot().phase, "ready", label);

    identity = changed;
    assert.equal(await f.controller.install(), false, label);
    const snapshot = f.controller.getSnapshot();
    assert.equal(snapshot.phase, "error", label);
    if (snapshot.phase === "error") {
      assert.match(snapshot.message, /no longer there to install/, label);
      assert.equal(snapshot.retryable, true, label);
    }
    // Nothing was handed off and nothing quit, so the working app is still the working app.
    assert.deepEqual(f.events, [], label);
    f.controller.stop();
  }
});

test("a rebuilt clone is not reused as a prepared update, it is built again", async () => {
  let identity = { version: "1.2.4", revision: "staged-1" } as {
    version: string | null;
    revision: string | null;
  };
  const f = fixture({ stagedBundleIdentity: () => identity });
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  f.controller.defer();
  assert.equal(f.stageRequests.length, 1);

  // Something rebuilt the shared clone while the update sat deferred. Coming back to it must
  // not take that bundle on trust, even though its version happens to match.
  identity = { version: "1.2.4", revision: "rebuilt-by-someone-else" };
  await f.controller.check(true);
  assert.equal(await f.controller.apply(), true);
  assert.equal(f.controller.getSnapshot().phase, "ready");
  assert.equal(f.stageRequests.length, 2, "the offer should have been rebuilt, not reused");

  // Whereas the untouched bundle from that second build is reused, which is the whole point of
  // keeping it: no third build.
  f.controller.defer();
  await f.controller.check(true);
  assert.equal(await f.controller.apply(), true);
  assert.equal(f.stageRequests.length, 2);
  f.controller.stop();
});


test("a bundle whose identity cannot be read is refused, not thrown at the caller", async () => {
  // `statSync` suppresses only ENOENT with `throwIfNoEntry: false`; EACCES on a parent and
  // ELOOP on a replaced symlink still throw. Both callers evaluate the identity check OUTSIDE
  // a try - the reuse shortcut before `apply()`'s async body exists, and `install()` before
  // its promise is assigned - so an escape would reject the IPC call with the snapshot still
  // reading `ready`: no dialog, no banner error, nothing for the person to act on.
  let identity: () => { version: string | null; revision: string | null } = () => ({
    version: "1.2.4",
    revision: "staged-1",
  });
  const f = fixture({ stagedBundleIdentity: () => identity() });
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  assert.equal(f.controller.getSnapshot().phase, "ready");

  // Readable while the build ran, unreadable now - a directory whose permissions changed under
  // a prepared update, which is the case `install()`'s own guard exists for.
  identity = () => {
    throw Object.assign(new Error("EACCES: permission denied, stat"), { code: "EACCES" });
  };

  // Resolves false rather than rejecting, and the person gets the error and the retry.
  assert.equal(await f.controller.install(), false);
  const snapshot = f.controller.getSnapshot();
  assert.equal(snapshot.phase, "error");
  if (snapshot.phase === "error") assert.equal(snapshot.retryable, true);
  assert.deepEqual(f.events.filter((event) => event === "quit"), []);
  assert.ok(
    f.events.some((event) => event.startsWith("log:could not identify the prepared update: EACCES")),
    f.events.join("\n"),
  );
  f.controller.stop();

  // And when it is unreadable from the start, the build itself refuses rather than promising a
  // restart it cannot honour.
  const fromTheStart = fixture({
    stagedBundleIdentity: () => {
      throw Object.assign(new Error("ELOOP: too many symbolic links"), { code: "ELOOP" });
    },
  });
  await fromTheStart.controller.start();
  await fromTheStart.controller.check(true);
  assert.equal(await fromTheStart.controller.apply(), false);
  assert.equal(fromTheStart.controller.getSnapshot().phase, "error");
  assert.deepEqual(
    fromTheStart.events.filter((event) => event === "handoff" || event === "quit"),
    [],
  );
  fromTheStart.controller.stop();

  // The reuse shortcut takes the same route rather than throwing out of apply(): a bundle that
  // became unreadable while it sat deferred is rebuilt, not reused.
  let readable = true;
  const reuse = fixture({
    stagedBundleIdentity: () => {
      if (!readable) throw new Error("ELOOP: too many symbolic links");
      return { version: "1.2.4", revision: "staged-1" };
    },
  });
  await reuse.controller.start();
  await reuse.controller.check(true);
  assert.equal(await reuse.controller.apply(), true);
  assert.equal(reuse.controller.getSnapshot().phase, "ready");
  reuse.controller.defer();

  readable = false;
  await reuse.controller.check(true);
  assert.equal(await reuse.controller.apply(), false, "an unreadable bundle cannot be reused");
  assert.equal(reuse.controller.getSnapshot().phase, "error");
  readable = true;
  await reuse.controller.check(true);
  assert.equal(await reuse.controller.apply(), true);
  // Three builds for three acceptances: the deferred bundle was never reused, not once, which
  // is the property here - the unreadable attempt spent a build and then refused rather than
  // installing something it could not identify.
  assert.equal(reuse.stageRequests.length, 3);
  reuse.controller.stop();
});


test("post-preparation failures discard the candidate before retrying", async (t) => {
  for (const failure of ["unreadable alpha identity", "changed revision", "migration preflight", "cancelled"] as const) {
    await t.test(failure, async (t) => {
      let failing = true;
      const prepared: ReturnType<typeof binaryStaged>["descriptor"][] = [];
      const discarded: typeof prepared = [];
      const f = fixture({
        readAlpha: () => failure === "unreadable alpha identity",
        stage: async (request) => {
          const outcome = binaryStaged(request, STAGED_BUNDLE,
            failing && failure === "changed revision" ? "changed" : "staged-1");
          prepared.push(outcome.descriptor);
          if (failing && failure === "cancelled") f.controller.cancel();
          return outcome;
        },
        stagedBundleIdentity: () => {
          if (failing && failure === "unreadable alpha identity") throw new Error("ENOENT: candidate removed");
          return {version: "1.2.4", revision: "staged-1", commit: "b".repeat(40)};
        },
        migrationPlan: () => {
          if (failing && failure === "migration preflight") throw new Error("migration preflight failed");
          return null;
        },
        discard: async (descriptor) => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          discarded.push(descriptor);
        },
      });
      t.after(() => f.controller.stop());
      await f.controller.start();
      await f.controller.check(true);
      assert.equal(await f.controller.apply(), false);
      assert.equal(f.controller.getSnapshot().phase, failure === "cancelled" ? "available" : "error");
      assert.equal(discarded.length, 1);
      assert.equal(discarded[0], prepared[0], "discard the exact descriptor returned by staging");
      assert.deepEqual(f.handoffs, []);
      assert.ok(!f.events.includes("quit"));

      failing = false;
      await f.controller.check(true);
      assert.equal(await f.controller.apply(), true);
      assert.equal(prepared.length, 2, "retry stages a fresh candidate");
      assert.equal(discarded.length, 1, "the failed candidate was cleared and the successful retry is retained");
      assert.equal(f.controller.getSnapshot().phase, "ready");
    });
  }
});

test("a build replaced before it could be pinned is refused, and never called ready", async () => {
  // The install script reads the bundle's identity in the same breath as it verifies it and
  // reports it with the marker. Anything this app read afterwards could already be a
  // replacement, which would then pass every later check while never having been verified.
  //
  // And the refusal belongs here, at the end of the build: calling it ready and refusing at
  // the restart would spend the person's minutes, promise them a version, and only then send
  // them back to rebuild.
  const f = fixture({
    stage: async (request) => binaryStaged(request, STAGED_BUNDLE, "verified-at-build"),
    // What is on disk NOW disagrees, which is exactly the race: something rebuilt the clone
    // between the script's verification and this app looking.
    stagedBundleIdentity: () => ({ version: "1.2.4", revision: "rebuilt-since" }),
  });
  await f.controller.start();
  await f.controller.check(true);

  assert.equal(await f.controller.apply(), false);
  const snapshot = f.controller.getSnapshot();
  assert.equal(snapshot.phase, "error");
  if (snapshot.phase === "error") {
    assert.match(snapshot.message, /no longer matches the accepted build/);
    assert.equal(snapshot.retryable, true);
  }
  // Nothing handed off, nothing quit, and no "ready" ever published.
  assert.deepEqual(f.events.filter((event) => event === "handoff" || event === "quit"), []);
  f.controller.stop();
});

test("a binary without a pinned revision is refused without quitting or source fallback", async () => {
  const f = fixture({stage: async request => binaryStaged(request, STAGED_BUNDLE, "")});
  await f.controller.start(); await f.controller.check(true);
  assert.equal(await f.controller.apply(), false);
  assert.equal(f.controller.getSnapshot().phase, "error");
  assert.deepEqual(f.handoffs, []);
  assert.ok(!f.events.includes("quit"));
  f.controller.stop();
});

test("cancelling says so, refuses a second build, and comes back only when the build is gone", async () => {
  // Resolving on the signal let the offer return while npm and electron-builder were still
  // shutting down, and one click on Update Now then started a fresh checkout and install in
  // the directory they were still writing to.
  let release!: () => void;
  let aborted = false;
  let started = 0;
  const dying: { report: ((stage: UpdatePrepareStage) => void) | null } = { report: null };
  const f = fixture({
    stage: (request) =>
      new Promise((resolve) => {
        started += 1;
        dying.report = request.onStage;
        request.signal.addEventListener("abort", () => {
          aborted = true;
          // The group is still shutting down: nothing resolves until it is gone.
          release = () =>
            resolve({ ok: false, reason: "cancelled", message: "The update was cancelled." });
        });
      }),
  });
  await f.controller.start();
  await f.controller.check(true);
  const preparing = f.controller.apply();

  await flush();
  f.controller.cancel();
  assert.equal(aborted, true);
  const cancelling = f.controller.getSnapshot();
  assert.equal(cancelling.phase, "preparing");
  if (cancelling.phase === "preparing") assert.equal(cancelling.cancelling, true);

  // While it is going: no second build, and pressing Cancel again changes nothing.
  assert.equal(f.controller.apply(), preparing);
  f.controller.cancel();
  assert.equal(started, 1);
  assert.equal(f.controller.getSnapshot().phase, "preparing");

  // A stage report arriving from the dying build must not undo the cancelling state.
  dying.report?.("build");
  const during = f.controller.getSnapshot();
  if (during.phase === "preparing") assert.equal(during.cancelling, true);

  release();
  assert.equal(await preparing, false);
  assert.equal(f.controller.getSnapshot().phase, "available");
  assert.deepEqual(f.events, []);

  // And now a new build may start.
  void f.controller.apply();
  await flush();
  assert.equal(started, 2);
  f.controller.stop();
});

test('migration deferral does not save policy, acceptance carries both paths, and system opt-out stays in place', async (t) => {
  const { migrationPlanFixture } = await import('./helpers/migration-plan.ts');
  const plan = migrationPlanFixture(receipt);
  let current = receipt;
  let writes = 0;
  const f = fixture({
    installSnapshot: () => ({receipt: current, problem: null}),
    migrationPlan: () => current.installScope ? null : plan,
    migrationInventory: () => ({schema: 1, hooks: [], mcp: [], login: false}),
    keepSystem: async () => {writes++; current = {...current, installScope: 'system'}; return current;},
  });
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  assert.equal(f.controller.getSnapshot().migration?.target, plan.target);
  f.controller.defer();
  assert.equal(writes, 0);
  assert.equal(f.handoffs.length, 0);
  await f.controller.check(true);
  await f.controller.apply();
  assert.equal(await f.controller.keepSystem(), true);
  assert.equal(writes, 1);
  assert.equal(f.handoffs[0]?.appPath, receipt.appPath);
  assert.equal(f.handoffs[0]?.migration, undefined);
});

test('a failed system preference write cannot quit or relocate, and accepted migration carries its inventory', async (t) => {
  const { migrationPlanFixture } = await import('./helpers/migration-plan.ts');
  const plan = migrationPlanFixture(receipt);
  const failure = 'receipt write failed at /Users/Private/.mission-control token=private-fixture-secret';
  const f = fixture({migrationPlan: () => plan, keepSystem: async () => {throw new Error(failure);}, migrationInventory: () => ({login: false})});
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  assert.equal(await f.controller.keepSystem(), false);
  assert.equal(f.handoffs.length, 0);
  assert.equal(f.events.includes('quit'), false);
  const failed = f.controller.getSnapshot();
  assert.equal(failed.phase, 'error');
  const safeMessage = 'The installation change could not finish. Check the update log and try again.';
  if (failed.phase === 'error') assert.equal(failed.message, safeMessage);
  assert.deepEqual(f.events.filter((event) => event.startsWith('error-dialog:')), [`error-dialog:${safeMessage}`]);
  assert.ok(f.events.includes(`log:system installation preference failed: ${failure}`));
  await f.controller.check(true);
  await f.controller.apply();
  assert.equal(await f.controller.install(), true);
  assert.equal(f.handoffs[0]?.migration?.source, plan.source);
  assert.equal(f.handoffs[0]?.migration?.target, plan.target);
  assert.deepEqual(f.handoffs[0]?.migrationInventory, {login: false});
});

test('a successful migration repair retry clears the prior failure and publishes completion', async (t) => {
  let complete = false;
  let fail = true;
  const f = fixture({
    migrationStatus: () => ({source: receipt.appPath, target: '/Users/Fixture/Applications/Mission Control.app', status: complete ? 'complete' : 'repair-required', repairs: []}),
    repairMigration: async () => {if (fail) throw new Error('temporary failure'); complete = true;},
  });
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.retryMigrationRepair();
  assert.equal(f.controller.getSnapshot().phase, 'error');
  fail = false;
  await f.controller.retryMigrationRepair();
  assert.equal(f.controller.getSnapshot().phase, 'idle');
  assert.equal(f.controller.getSnapshot().migration?.status, 'complete');
});

test('a finishing repair retry does not discard an update offer published while it waited', async (t) => {
  let finish!: () => void;
  const f = fixture({repairMigration: () => new Promise<void>((resolve) => {finish = resolve;})});
  t.after(() => f.controller.stop());
  await f.controller.start();
  const retry = f.controller.retryMigrationRepair();
  await f.controller.check(true);
  assert.equal(f.controller.getSnapshot().phase, 'available');
  finish();
  await retry;
  assert.equal(f.controller.getSnapshot().phase, 'available');
});

for (const operation of ['migration preflight', 'integration repair'] as const) {
  test(`${operation} keeps raw failure details out of the snapshot and dialog`, async (t) => {
    const { migrationPlanFixture } = await import('./helpers/migration-plan.ts');
    const failure = 'cannot read /Users/Private/.config/agent.json token=private-fixture-secret';
    const f = fixture({migrationPlan: () => migrationPlanFixture(receipt)});
    t.after(() => f.controller.stop());
    await f.controller.start();
    if (operation === 'migration preflight') {
      await f.controller.check(true);
      await f.controller.apply();
      f.port.migrationPlan = () => {throw new Error(failure);};
      assert.equal(await f.controller.install(), false);
    } else {
      // Non-Error rejections must cross the same safe boundary.
      f.port.repairMigration = async () => {throw failure;};
      await f.controller.retryMigrationRepair();
    }
    const snapshot = f.controller.getSnapshot();
    assert.equal(snapshot.phase, 'error');
    const safeMessage = 'The installation change could not finish. Check the update log and try again.';
    if (snapshot.phase === 'error') {
      assert.equal(snapshot.message, safeMessage);
      assert.equal(snapshot.retryable, true);
    }
    assert.deepEqual(f.events.filter((event) => event.startsWith('error-dialog:')), [`error-dialog:${safeMessage}`]);
    assert.ok(f.events.includes(`log:${operation} failed: ${failure}`));
    assert.equal(f.handoffs.length, 0);
    assert.equal(f.events.includes('quit'), false);
  });
}

test('Later cannot dismiss an accepted system choice while its receipt write is pending', async (t) => {
  const { migrationPlanFixture } = await import('./helpers/migration-plan.ts');
  let save!: () => void;
  const pending = new Promise<void>((resolve) => { save = resolve; });
  let current = receipt;
  const f = fixture({installSnapshot: () => ({receipt: current, problem: null}),
    migrationPlan: () => current.installScope ? null : migrationPlanFixture(receipt), keepSystem: async () => {
      await pending;
      current = {...receipt, installScope: 'system'};
      return current;
    }});
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(true);
  await f.controller.apply();
  const accepted = f.controller.keepSystem();
  f.controller.defer();
  assert.equal(f.controller.getSnapshot().phase, 'ready');
  assert.equal(f.handoffs.length, 0);
  save();
  assert.equal(await accepted, true);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.handoffs[0]?.migration, undefined);
});

test('completed migration does not hide the next ordinary update offer or ready action', async (t) => {
  const f = fixture({migrationStatus: () => ({source: '/Applications/Mission Control.app', target: '/Users/Fixture/Applications/Mission Control.app', status: 'complete', repairs: []})});
  t.after(() => f.controller.stop());
  await f.controller.start();
  assert.equal(f.controller.getSnapshot().migration?.status, 'complete');
  await f.controller.check(true);
  assert.equal(f.controller.getSnapshot().phase, 'available');
  assert.equal(f.controller.getSnapshot().migration, undefined);
  await f.controller.apply();
  assert.equal(f.controller.getSnapshot().phase, 'ready');
  assert.equal(f.controller.getSnapshot().migration, undefined);
  assert.equal(await f.controller.install(), true);
  assert.equal(f.handoffs[0]?.migration, undefined);
});

test("launch preflight prevents a helper handoff and quit and surfaces the exact remediation", async () => {
  const message = "Launchd job com.mission-control.recovery-20260918: launchctl bootout 'gui/501/com.mission-control.recovery-20260918'";
  const f = fixture({launchPreflight: async () => { throw new Error(message); }});
  await f.controller.start();
  await f.controller.check(false);
  assert.equal(await f.controller.apply(), true);
  assert.equal(await f.controller.install(), false);
  assert.equal(f.handoffs.length, 0);
  assert.ok(!f.events.includes("quit"));
  assert.ok(f.events.includes(`error-dialog:${message}`));
  f.controller.stop();
});

test("a database backup that would not fit stops the update while this version keeps running, and it can be retried", async (t) => {
  const shortage = "There is not enough free disk space. Mission Control needs 12.8 GiB to back up its database before upgrading, but only 11.0 GiB is available. Free up at least 1.8 GiB.";
  const asked: string[] = [];
  let problem: string | null = shortage;
  const f = fixture({databaseProblem: async (bundle) => { asked.push(bundle); return problem; }});
  t.after(() => f.controller.stop());
  await f.controller.start();
  await f.controller.check(false);
  assert.equal(await f.controller.apply(), true);
  assert.equal(await f.controller.install(), false);
  assert.equal(asked.length, 1, "the prepared build is asked");
  assert.equal(f.handoffs.length, 0);
  assert.ok(!f.events.includes("quit"));
  assert.ok(f.events.includes(`error-dialog:${shortage} Then install the update again. Your current version is still running.`), f.events.join("\n"));
  assert.equal(f.controller.getSnapshot().phase, "error");
  problem = null;
  await f.controller.check(true);
  assert.equal(await f.controller.apply(), true);
  assert.equal(await f.controller.install(), true, "the same update installs once space is free");
  assert.equal(f.handoffs.length, 1);
});

test("verified success survives renderer delivery and an unanswered relaunch until acknowledged", async () => {
  const f = fixture();
  f.setOutcome({result: "success", targetVersion: "1.2.4", recordedAt: "2026-08-19T13:30:00.000Z", launchVerified: true});
  let finish!: () => void;
  f.port.dialogs.outcome = async (_outcome, delivery) => {
    delivery.delivered();
    await new Promise<void>((resolve) => { finish = resolve; });
  };
  const starting = f.controller.start();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((await f.port.readOutcome())?.result, "success");
  assert.equal(f.controller.getSnapshot().lastOutcome?.result, "success");
  finish();
  await starting;
  f.controller.stop();
  // A renderer detach or process exit is not an answer. The next controller must
  // read the same durable outcome and show it again, even after verified delivery.
  const successor = new UpdateController(f.port);
  let replayed = false;
  f.port.dialogs.outcome = async (outcome, delivery) => {
    replayed = true;
    assert.equal(outcome.result, "success");
    delivery.delivered();
    assert.equal((await f.port.readOutcome())?.result, "success");
    delivery.acknowledged();
  };
  await successor.start();
  assert.equal(replayed, true);
  assert.equal(await f.port.readOutcome(), null);
  successor.stop();
});

test("a failed, undelivered or legacy unverified outcome survives timeout and renderer loss until acknowledged", async () => {
  for (const result of ["failure", "success"] as const) {
    const f = fixture();
    f.setOutcome(result === "failure"
      ? {result, targetVersion: "1.2.4", recordedAt: "2026-08-19T13:30:00.000Z", message: "failed"}
      : {result, targetVersion: "1.2.4", recordedAt: "2026-08-19T13:30:00.000Z"});
    f.port.dialogs.outcome = async (_outcome, delivery) => { delivery.delivered(); };
    await f.controller.start();
    assert.equal((await f.port.readOutcome())?.result, result);
    f.port.dialogs.outcome = async (_outcome, delivery) => { delivery.acknowledged(); };
    await f.controller.start();
    assert.equal(await f.port.readOutcome(), null);
    f.controller.stop();
  }
});

test("a changed destination or explicit scope cannot retarget a prepared binary", async () => {
  for (const change of [{appPath: "/tmp/other/Mission Control.app"}, {installScope: "system" as const}]) {
    let current = receipt;
    const f = fixture({installSnapshot: () => ({receipt: current, problem: null})});
    await f.controller.start(); await f.controller.check(true); await f.controller.apply();
    current = {...receipt, ...change};
    assert.equal(await f.controller.install(), false);
    assert.deepEqual(f.handoffs, []);
    assert.match((f.controller.getSnapshot() as {message: string}).message, /destination or scope changed/);
    f.controller.stop();
  }
});

for (const kind of ["source", "binary"] as const) {
  for (const installScope of [undefined, "user", "system", "custom"] as const) {
    test(`install hands off the planned same-folder rename for ${kind} receipt with ${installScope ?? "legacy"} scope`, async t => {
      const directory = installScope === "user" ? "/Users/Fixture/Applications" : installScope === "custom" ? "/custom/apps" : "/Applications";
      const prior = {...receipt, appPath: join(directory, "Mission Control.app"), ...(installScope ? {installScope} : {})};
      const current = kind === "binary" ? binaryReceipt(binaryOffer("a".repeat(40), "stable", "1.2.3"), prior) : prior;
      const candidate = binaryStaged({offer: binaryOffer(), receipt: {...current, appPath: join(directory, "Agent Mission Control.app")}}, STAGED_BUNDLE);
      const plan = binaryRenamePlan(current, candidate);
      const f = fixture({installSnapshot: () => ({receipt: current, problem: null}), stage: async () => candidate, migrationPlan: () => plan});
      t.after(() => f.controller.stop());
      await f.controller.start(); await f.controller.check(true);
      assert.equal(await f.controller.apply(), true);
      assert.equal(await f.controller.install(), true);
      assert.equal(f.handoffs.length, 1);
      assert.deepEqual(f.handoffs[0]?.receipt, current);
      assert.equal(f.handoffs[0]?.migration?.target, join(directory, "Agent Mission Control.app"));
      assert.deepEqual(f.handoffs[0]?.descriptor, candidate.descriptor);
      assert.equal(f.events.filter(event => event === "quit").length, 1);
    });
  }
}

for (const changed of ["no plan", "source", "directory", "name", "scope", "receipt"] as const) {
  test(`rename install refuses a changed ${changed} before shutdown`, async t => {
    let current = receipt;
    const target = join(dirname(receipt.appPath), "Agent Mission Control.app");
    const candidate = binaryStaged({offer: binaryOffer(), receipt: {...receipt, appPath: target}}, STAGED_BUNDLE);
    const plan = binaryRenamePlan(receipt, candidate);
    const f = fixture({installSnapshot: () => ({receipt: current, problem: null}), stage: async () => candidate,
      migrationPlan: () => changed === "no plan" ? null : plan});
    t.after(() => f.controller.stop());
    await f.controller.start(); await f.controller.check(true); await f.controller.apply();
    if (changed === "source") current = {...receipt, appPath: "/other/Mission Control.app"};
    if (changed === "scope") current = {...receipt, installScope: "system"};
    if (changed === "receipt") current = {...receipt, installedAt: "2026-10-26T00:00:00Z"};
    if (changed === "directory" || changed === "name") {
      plan.target = changed === "directory" ? "/other/Agent Mission Control.app" : "/Applications/Unrelated.app";
      candidate.descriptor.receipt.appPath = plan.target;
    }
    assert.equal(await f.controller.install(), false);
    assert.deepEqual(f.handoffs, []);
    assert.equal(f.events.includes("quit"), false);
    assert.match((f.controller.getSnapshot() as {message: string}).message,
      changed === "receipt" ? /installation change could not finish/ : /destination or scope changed/);
    if (changed === "receipt") assert.ok(f.events.some(event => event.includes("policy changed")));
  });
}

test("outcome acknowledgement cannot be undone by an in-flight background check", async () => {
  const f = fixture();
  const outcome: UpdateApplyOutcome = {result: "success", targetVersion: "1.2.4", recordedAt: "2026-11-03T14:27:34.000Z"};
  f.setOutcome(outcome);
  let acknowledge!: () => void;
  f.port.dialogs.outcome = async (_outcome, delivery) => { acknowledge = delivery.acknowledged; };
  await f.controller.start();
  let reject!: (error: Error) => void;
  f.port.latestRelease = () => new Promise((_resolve, fail) => { reject = fail; });
  const check = f.controller.check(false);
  acknowledge();
  assert.equal(f.controller.getSnapshot().lastOutcome, null);
  reject(new Error("Temporary network failure"));
  await check;
  assert.equal(f.controller.getSnapshot().phase, "idle");
  assert.equal(f.controller.getSnapshot().lastOutcome, null);
  f.controller.stop();
});

test("banner dismissal retires the matching stored marker, including interrupted updates", async () => {
  for (const result of ["success", "failure", "in-progress"] as const) {
    const f = fixture();
    const stored: UpdateApplyOutcome = {result, targetVersion: "1.2.4", recordedAt: "2026-11-03T14:27:34.000Z", message: "failed"};
    f.setOutcome(stored);
    const clear = f.port.clearOutcome;
    f.port.clearOutcome = expected => { assert.deepEqual(expected, stored); return clear(expected); };
    f.port.dialogs.outcome = async () => {};
    await f.controller.start();
    const notice = f.controller.getSnapshot().lastOutcome!;
    assert.equal(f.controller.dismissOutcome({...notice, recordedAt: "2026-11-02T14:27:34.000Z"}), false);
    assert.notEqual(await f.port.readOutcome(), null);
    assert.equal(f.controller.dismissOutcome(notice), true);
    assert.equal(await f.port.readOutcome(), null);
    assert.equal(f.controller.getSnapshot().lastOutcome, null);
    f.controller.stop();
  }
});

test("banner dismissal rejects mismatched outcome fields even when recorded times match", async (t) => {
  const f = fixture();
  t.after(() => f.controller.stop());
  const stored: UpdateApplyOutcome = {
    result: "failure", targetVersion: "1.2.4", recordedAt: "2026-11-03T14:27:34.000Z", message: "failed",
  };
  f.setOutcome(stored);
  f.port.dialogs.outcome = async () => {};
  await f.controller.start();

  const mismatches: Array<[string, UpdateApplyOutcome]> = [
    ["result", { ...stored, result: "success" }],
    ["target version", { ...stored, targetVersion: "1.2.5" }],
    ["failure message", { ...stored, message: "a different failure" }],
  ];
  for (const [field, expected] of mismatches) {
    assert.equal(f.controller.dismissOutcome(expected), false, `reject mismatched ${field}`);
    assert.deepEqual(await f.port.readOutcome(), stored, `retain stored notice after mismatched ${field}`);
    assert.deepEqual(f.controller.getSnapshot().lastOutcome, stored, `retain live notice after mismatched ${field}`);
  }
});

test("failed marker retirement keeps the notice available for another acknowledgement", async () => {
  const f = fixture();
  f.setOutcome({result: "failure", targetVersion: "1.2.4", recordedAt: "2026-11-03T14:27:34.000Z", message: "failed"});
  f.port.dialogs.outcome = async () => {};
  await f.controller.start();
  const notice = f.controller.getSnapshot().lastOutcome!;
  const clear = f.port.clearOutcome;
  f.port.clearOutcome = () => { throw new Error("Access denied"); };
  assert.equal(f.controller.dismissOutcome(notice), false);
  assert.deepEqual(f.controller.getSnapshot().lastOutcome, notice);
  assert.notEqual(await f.port.readOutcome(), null);
  f.port.clearOutcome = clear;
  assert.equal(f.controller.dismissOutcome(notice), true);
  assert.equal(f.controller.getSnapshot().lastOutcome, null);
  f.controller.stop();
});


test("a refused compare-and-clear retains the live outcome for acknowledgement", async (t) => {
  const f = fixture();
  t.after(() => f.controller.stop());
  const stored: UpdateApplyOutcome = {result: "success", targetVersion: "1.2.4", recordedAt: "2026-11-03T14:27:34.000Z"};
  f.setOutcome(stored);
  f.port.dialogs.outcome = async () => {};
  await f.controller.start();
  const replacement: UpdateApplyOutcome = {result: "failure", targetVersion: "1.2.5", recordedAt: "2026-11-03T15:27:34.000Z", message: "failed"};
  f.setOutcome(replacement);
  f.port.clearOutcome = expected => {
    assert.deepEqual(expected, stored);
    return false;
  };
  assert.equal(f.controller.dismissOutcome(stored), false);
  assert.deepEqual(f.controller.getSnapshot().lastOutcome, stored);
  assert.deepEqual(await f.port.readOutcome(), replacement);
});
