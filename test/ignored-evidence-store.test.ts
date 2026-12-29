import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { tempDir } from "./temp-root.mjs";
import type { EvidencePurgeInput } from "../src/server/worktrees/ignored-evidence-store.ts";

process.env.MISSION_HOME = tempDir("mission-evidence-store-");
const { IGNORED_EVIDENCE_MANIFEST } = await import("../src/server/worktrees/disposable-ignored.ts");
const { IgnoredEvidenceStore, parseLegacyBatchTimestamp } = await import("../src/server/worktrees/ignored-evidence-store.ts");
const { removeTree } = await import("../src/server/util/remove-tree.ts");

// The end date of the copies of ignored files that removed worktrees leave: what is due, what
// protects one, and a purge that finishes after a crash and never leaves the copy's own folder.

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_900_000_000_000;
const HOLD = 3 * DAY;
const UUID = "8a554c9e-077e-46ab-a0ca-8b866275c39f";

function area(t: TestContext, over: { mountPoints?: () => Promise<string[]>; remove?: (path: string) => Promise<void> } = {}) {
  const dir = realpathSync(tempDir("evidence-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  const root = join(dir, "worktree-ignored-evidence");
  const store = new IgnoredEvidenceStore({ root, now: () => NOW, remove: removeTree, measure: async () => 1000, ...over });
  const purge = (input: Partial<EvidencePurgeInput> = {}) => store.purgeDue({
    holdMs: HOLD, origins: async () => [], allowed: () => true, approvedLegacy: () => null, legacyRemaining: () => {}, ...input,
  });
  return { dir, root, store, purge, scan: (origins: string[] | null = []) => store.scan({ holdMs: HOLD, origins }) };
}

/** One copy. With `state` it has a manifest, as new copies do; without, it is a legacy one. */
function copy(root: string, checkout: string, createdAt: number, state?: "held" | "purging", name = `${createdAt}-${UUID}`): string {
  const batch = join(root, checkout, name);
  mkdirSync(join(batch, "notes", "deep"), { recursive: true });
  writeFileSync(join(batch, "notes", "deep", "scratch.md"), "scratch");
  writeFileSync(join(batch, ".env.local"), "local");
  if (state) {
    writeFileSync(join(batch, IGNORED_EVIDENCE_MANIFEST), JSON.stringify({
      version: 1, createdAt, checkoutName: checkout, originalCheckoutPath: `/state/worktrees/${checkout}`, state,
    }));
  }
  return batch;
}

test("a copy is due the millisecond its hold ends, by its manifest or by its folder's name", async (t) => {
  const { root, scan, purge } = area(t);
  const kept = [copy(root, "new-early", NOW - HOLD + 1, "held"), copy(root, "old-early", NOW - HOLD + 1)];
  copy(root, "new-due", NOW - HOLD, "held");
  copy(root, "old-due", NOW - HOLD);
  const seen = await scan();
  assert.deepEqual(seen.due.map((entry) => [entry.checkoutName, entry.purgeAt, entry.legacy]), [["new-due", NOW, false], ["old-due", NOW, true]]);
  assert.deepEqual(seen.legacyDue.map((entry) => entry.checkoutName), ["old-due"]);
  assert.equal(seen.nextPurgeAt, NOW + 1);
  assert.equal(seen.totalCount, 4);
  const result = await purge({ approvedLegacy: () => seen.listingFingerprint });
  assert.deepEqual([result.count, result.bytes, result.failed], [2, 2000, 0]);
  assert.deepEqual(readdirSync(root).sort(), ["new-early", "old-early"], "the emptied checkout folders go too");
  for (const batch of kept) assert.ok(existsSync(join(batch, "notes/deep/scratch.md")));
});

test("a folder name that carries no usable date is aged by the folder's own time", async (t) => {
  assert.equal(parseLegacyBatchTimestamp(`${NOW}-${UUID}`), NOW);
  for (const name of ["notes", UUID, `-${UUID}`, `${NOW}`, `1797574039-${UUID}`, `${NOW}-../../x`, `99999999999999999-${UUID}`]) {
    assert.equal(parseLegacyBatchTimestamp(name), null, name);
  }
  const { root, scan } = area(t);
  const fromFolder = NOW - 10 * DAY;
  for (const name of ["by-hand", `${NOW + 400 * DAY}-${UUID}`]) {
    const batch = copy(root, "task", NOW, undefined, name);
    utimesSync(batch, fromFolder / 1000, fromFolder / 1000);
  }
  assert.deepEqual((await scan()).due.map((entry) => [entry.legacy, entry.createdAt]), [[true, fromFolder], [true, fromFolder]]);
});

test("a copy whose worktree is in the holding area is kept, and an unreadable holding area keeps every copy", async (t) => {
  const { root, scan, purge } = area(t);
  const named = copy(root, "task-a", 1_700_000_000_000);
  const recorded = copy(root, "renamed", 1_700_000_000_000);
  writeFileSync(join(recorded, IGNORED_EVIDENCE_MANIFEST), JSON.stringify({
    version: 1, createdAt: 1_700_000_000_000, checkoutName: "task-b", originalCheckoutPath: "/state/worktrees/task-b", state: "held",
  }));
  const origins = ["/state/worktrees/task-a", "/state/worktrees/task-b"];
  const seen = await scan(origins);
  assert.deepEqual([seen.protectedCount, seen.due.length, seen.listingFingerprint], [2, 0, null]);
  assert.equal((await purge({ origins: async () => origins })).count, 0);

  assert.deepEqual([(await scan(null)).protectedCount, (await scan(null)).due.length], [2, 0]);
  const blind = await purge({ origins: async () => { throw new Error("EACCES"); } });
  assert.deepEqual([blind.count, blind.holdingUnread], [0, true]);

  // A worktree that is held only once the purge has started protects its copy too.
  let reads = 0;
  assert.equal((await purge({ origins: async () => (reads++ ? origins : []) })).count, 0);
  assert.ok(existsSync(join(named, ".env.local")) && existsSync(join(recorded, ".env.local")));

  assert.equal((await purge()).count, 1);
  assert.deepEqual([existsSync(recorded), existsSync(named)], [false, true], "the legacy one still waits for approval");
});

test("legacy copies go only for the exact list approved, and the approval follows what is left", async (t) => {
  const { root, scan, purge } = area(t);
  for (const name of ["a", "b", "c"]) copy(root, name, NOW - 10 * DAY);
  const { listingFingerprint } = await scan();
  assert.match(listingFingerprint!, /^[0-9a-f]{64}$/);
  assert.deepEqual([(await purge()).skippedLegacy, readdirSync(root).length], [3, 3]);
  copy(root, "d", NOW - 9 * DAY);
  assert.equal((await purge({ approvedLegacy: () => listingFingerprint })).skippedLegacy, 4, "one more due copy voids the approval");

  // Stopped after the first: the approval now names the other three, so the next purge carries on.
  let approval = (await scan()).listingFingerprint;
  const input = { approvedLegacy: () => approval, legacyRemaining: (next: string | null) => { approval = next; } };
  const first = await purge({ ...input, allowed: () => readdirSync(root).length === 4 });
  assert.deepEqual([first.count, readdirSync(root)], [1, ["b", "c", "d"]]);
  assert.equal(approval, (await scan()).listingFingerprint);
  assert.equal((await purge(input)).count, 3);
  assert.deepEqual([approval, existsSync(root) && readdirSync(root).length], [null, 0]);
});

const noOrigins = async () => [];

test("an interrupted purge waits while its worktree is held, or the holding area cannot be read", async (t) => {
  const { root, store, scan } = area(t);
  const batch = copy(root, "task", NOW - 10 * DAY, "purging");
  const origins = ["/state/worktrees/task"];
  for (const known of [origins, null]) {
    const seen = await scan(known);
    assert.deepEqual([seen.due.length, seen.protectedCount], [0, 1]);
  }
  const waits = { count: 0, bytes: 0, unpurged: 0 };
  assert.deepEqual(await store.reconcile(() => true, async () => origins), waits);
  assert.deepEqual(await store.reconcile(() => true, async () => { throw new Error("EACCES"); }), waits);
  assert.match(String((console.error as unknown as { mock: { calls: { arguments: unknown[] }[] } }).mock.calls.at(-1)?.arguments), /holding area could not be read.*EACCES/);
  assert.ok(existsSync(join(batch, "notes/deep/scratch.md")));
  assert.deepEqual(await store.reconcile(() => true, noOrigins), { count: 1, bytes: 1000, unpurged: 0 });
  assert.deepEqual(readdirSync(root), []);
});

test("recovery asks again once its checks are done, and leaves the copy when purging was turned off", async (t) => {
  let on = true;
  const { root, store } = area(t, { mountPoints: async () => { on = false; return ["/"]; } });
  const batch = copy(root, "task", NOW - 10 * DAY, "purging");
  assert.deepEqual(await store.reconcile(() => on, noOrigins), { count: 0, bytes: 0, unpurged: 1 });
  assert.ok(existsSync(join(batch, "notes/deep/scratch.md")));
  assert.equal(JSON.parse(readFileSync(join(batch, IGNORED_EVIDENCE_MANIFEST), "utf8")).state, "purging");
});

test("a worktree held while its copy is being checked keeps the copy, exactly as it was", async (t) => {
  let held: string[] = [];
  const { root, scan, purge } = area(t, { mountPoints: async () => { held = ["/state/worktrees/new", "/state/worktrees/old"]; return ["/"]; } });
  for (const [name, state] of [["new", "held"], ["old", undefined]] as const) {
    held = [];
    const batch = copy(root, name, NOW - 10 * DAY, state);
    const before = await scan();
    const result = await purge({ origins: async () => held, approvedLegacy: () => before.listingFingerprint });
    assert.deepEqual([result.count, result.failed, result.holdingUnread], [0, 0, false], name);
    assert.ok(existsSync(join(batch, "notes/deep/scratch.md")));
    assert.equal((await scan()).listingFingerprint, before.listingFingerprint, "a legacy copy gains no manifest");
    if (state) assert.equal(JSON.parse(readFileSync(join(batch, IGNORED_EVIDENCE_MANIFEST), "utf8")).state, "held");
  }
});

test("a holding area that stops answering before a deletion keeps the copy", async (t) => {
  let checked = false;
  const { root, purge } = area(t, { mountPoints: async () => { checked = true; return ["/"]; } });
  const batch = copy(root, "task", NOW - 10 * DAY, "held");
  const result = await purge({ origins: async () => { if (checked) throw new Error("EACCES"); return []; } });
  assert.deepEqual([result.count, result.failed, result.holdingUnread], [0, 0, true]);
  assert.equal(JSON.parse(readFileSync(join(batch, IGNORED_EVIDENCE_MANIFEST), "utf8")).state, "held");
});

test("a purge that stops part-way is finished only when allowed", async (t) => {
  let crash = true;
  const { root, store, purge, scan } = area(t, {
    remove: async (path) => {
      if (crash) throw new Error("the daemon stopped");
      await removeTree(path);
    },
  });
  const batch = copy(root, "task", NOW - 10 * DAY, "held");
  assert.deepEqual([(await purge()).failed, (await purge()).count], [1, 0]);
  assert.equal(JSON.parse(readFileSync(join(batch, IGNORED_EVIDENCE_MANIFEST), "utf8")).state, "purging");
  assert.equal((await scan()).due[0]?.interruptedPurge, true);

  assert.deepEqual(await store.reconcile(() => false, noOrigins), { count: 0, bytes: 0, unpurged: 1 });
  assert.ok(existsSync(join(batch, "notes/deep/scratch.md")));
  assert.deepEqual(await store.reconcile(() => true, noOrigins), { count: 0, bytes: 0, unpurged: 1 }, "still failing, still there to retry");
  crash = false;
  assert.deepEqual(await store.reconcile(() => true, noOrigins), { count: 1, bytes: 1000, unpurged: 0 });
  assert.deepEqual(readdirSync(root), []);
});

test("a stop after the intent is written puts the copy back exactly as it was", async (t) => {
  const { root, scan, purge } = area(t);
  const batches = [copy(root, "new", NOW - 10 * DAY, "held"), copy(root, "old", NOW - 9 * DAY, undefined, "by-hand")];
  utimesSync(batches[1]!, (NOW - 9 * DAY) / 1000, (NOW - 9 * DAY) / 1000);
  const before = await scan();
  for (const batch of batches) {
    let asked = 0;
    const allowed = () => batch === batches[1] ? !existsSync(join(batch, IGNORED_EVIDENCE_MANIFEST)) : ++asked === 1;
    const result = await purge({ allowed, approvedLegacy: () => before.listingFingerprint, legacyRemaining: () => assert.fail("nothing went") });
    assert.equal(result.count, batch === batches[1] ? 1 : 0);
  }
  assert.equal(existsSync(batches[0]!), false);
  const after = await scan();
  assert.deepEqual(readdirSync(batches[1]!).sort(), [".env.local", "notes"], "a legacy copy does not gain a manifest");
  assert.equal(after.listingFingerprint, before.listingFingerprint, "so its approval still stands");
});

test("a purge removes links, never what they point at, and never crosses into another volume", async (t) => {
  let mounts: string[] = [];
  const { dir, root, purge } = area(t, { mountPoints: async () => mounts });
  const outside = join(dir, "main-checkout");
  mkdirSync(outside);
  writeFileSync(join(outside, "package"), "installed");
  const batch = copy(root, "task", NOW - 10 * DAY, "held");
  symlinkSync(outside, join(batch, "node_modules"));
  symlinkSync(outside, join(batch, "notes", "link"));
  mounts = [join(batch, "notes")];
  assert.equal((await purge()).failed, 1);
  assert.ok(existsSync(join(batch, "notes/deep/scratch.md")), "a mounted volume stops it before anything goes");
  mounts = [];
  assert.equal((await purge()).count, 1);
  assert.equal(existsSync(batch), false);
  assert.deepEqual(readdirSync(outside), ["package"]);
});

test("links, files and unreadable manifests are counted and left alone", async (t) => {
  const { dir, root, scan, purge } = area(t);
  const outside = join(dir, "outside");
  copy(outside, "elsewhere", NOW - 10 * DAY, "held");
  copy(root, "task", NOW - 10 * DAY, "held");
  symlinkSync(outside, join(root, "linked-checkout"));
  symlinkSync(join(outside, "elsewhere"), join(root, "task", `${NOW - 10 * DAY}-aaaaaaaa`));
  writeFileSync(join(root, "stray.txt"), "stray");
  writeFileSync(join(root, ".DS_Store"), "");
  const broken = copy(root, "broken", NOW - 10 * DAY);
  writeFileSync(join(broken, IGNORED_EVIDENCE_MANIFEST), "{ not json");
  const linked = copy(root, "linked-manifest", NOW - 10 * DAY);
  symlinkSync(join(outside, "elsewhere", `${NOW - 10 * DAY}-${UUID}`, IGNORED_EVIDENCE_MANIFEST), join(linked, IGNORED_EVIDENCE_MANIFEST));
  assert.equal((await scan()).unrecognizedCount, 5);
  const result = await purge();
  assert.deepEqual([result.count, result.unrecognizedCount], [1, 5]);
  assert.deepEqual(readdirSync(root).sort(), [".DS_Store", "broken", "linked-checkout", "linked-manifest", "stray.txt", "task"]);
  assert.ok(existsSync(join(outside, "elsewhere", `${NOW - 10 * DAY}-${UUID}`, ".env.local")));
  assert.ok(existsSync(join(broken, ".env.local")) && existsSync(join(linked, ".env.local")));
});

test("a link in place of the whole folder is refused, and a missing folder is empty", async (t) => {
  const { dir, root, scan, purge } = area(t);
  assert.equal((await scan()).totalCount, 0);
  const batch = copy(join(dir, "real"), "task", NOW - 10 * DAY, "held");
  symlinkSync(join(dir, "real"), root);
  await assert.rejects(scan(), /not a plain folder/);
  await assert.rejects(purge(), /not a plain folder/);
  assert.ok(existsSync(join(batch, ".env.local")));
});

test("folders emptied by hand are tidied once old, without an approval, and new ones are left for the copy being made", async (t) => {
  const { root, scan, purge } = area(t);
  mkdirSync(join(root, "old", `${NOW - 10 * DAY}-${UUID}`), { recursive: true });
  const fresh = join(root, "fresh", `${NOW}-${UUID}`);
  mkdirSync(fresh, { recursive: true });
  const aged = join(root, "aged");
  mkdirSync(aged);
  utimesSync(aged, (NOW - 10 * DAY) / 1000, (NOW - 10 * DAY) / 1000);
  assert.deepEqual([(await scan()).totalCount, (await scan()).due], [0, []]);
  assert.equal((await purge({ allowed: () => false })).count, 0);
  assert.equal(readdirSync(root).length, 3);
  const result = await purge();
  assert.deepEqual([result.count, result.skippedLegacy, readdirSync(root)], [0, 0, ["fresh"]]);
  assert.ok(existsSync(fresh));
});

test("a copy that cannot be deleted is reported as failed and retried", { skip: process.getuid?.() === 0 }, async (t) => {
  const { root, store, purge } = area(t);
  const batch = copy(root, "task", NOW - 10 * DAY, "held");
  const locked = join(batch, "notes", "deep");
  chmodSync(locked, 0o500);
  t.after(() => { if (existsSync(locked)) chmodSync(locked, 0o700); });
  assert.equal((await purge()).failed, 1);
  assert.ok(existsSync(join(locked, "scratch.md")));
  chmodSync(locked, 0o700);
  assert.equal((await store.reconcile(() => true, noOrigins)).count, 1);
  assert.equal(existsSync(dirname(batch)), false);
});

test("sizes are measured once per copy and dropped with it", async (t) => {
  const { root, store, scan } = area(t);
  copy(root, "task", NOW - 10 * DAY, "held");
  assert.deepEqual([(await scan()).unmeasured, (await scan()).due[0]!.bytes, (await scan()).totalBytes], [true, null, 0]);
  await Promise.all([store.measureMissing(), store.measureMissing()]);
  assert.deepEqual([(await scan()).unmeasured, (await scan()).due[0]!.bytes, (await scan()).totalBytes], [false, 1000, 1000]);
});
