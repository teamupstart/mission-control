import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  readlinkSync,
  statSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { closeDb, openDb } from "../src/server/db.ts";
import { confirmManagedShutdown } from "../src/server/managed-episodes.ts";
import {
  managedCleanupMode,
  managedCleanupPermits,
  REPORT_ONLY_RECOVERY_HOLD,
  type ManagedCleanupMode,
} from "../src/server/managed-cleanup-mode.ts";
import { readSourceState } from "../src/server/recovery/git.ts";
import { recoveryEvidence, recoveryEvidenceMatches, recoveryViews } from "../src/server/recovery/worker.ts";
import {
  openRecoveryReadAccess,
  type RecoveryReadAccess,
  type RecoveryReadRequest,
} from "../src/server/recovery/read-access.ts";
import { getWorktreesConfig, setWorktreesConfig } from "../src/server/worktrees/config.ts";
import {
  dirtyEverything,
  endedEpisode,
  git,
  isolatedReader,
  recoveryRepo,
  separateFilesystem,
  snapshot,
} from "./helpers/recovery-fixture.ts";
import {
  DAY,
  worker,
  inventory,
  treeBytes,
  PERMISSIONS_BIND,
  isolate,
  captures,
  crashAfterReplay,
  replaceWorkspace,
} from "./helpers/recovery-diffs-fixture.ts";

test("the shared managed-cleanup predicate permits configured and enforce and holds report-only", () => {
  assert.equal(managedCleanupMode(""), "configured");
  assert.equal(managedCleanupMode("enforce"), "enforce");
  assert.equal(managedCleanupMode("report-only"), "report-only");
  assert.equal(managedCleanupMode("1"), "report-only");
  assert.deepEqual((["configured", "enforce", "report-only"] as const).map(mode => managedCleanupPermits(mode)), [true, true, false]);
});

for (const mode of ["configured", "enforce"] as const) {
  test(`${mode}: capture publishes a verified item from read-only access and Restore reproduces all three states`, async () => {
    isolate();
    const repo = recoveryRepo(`publish-${mode}`);
    dirtyEverything(repo.checkout);
    // A new working-tree symlink whose target does not exist: Git stores the target text.
    symlinkSync("../missing/target.txt", join(repo.checkout, "dangling-link"));
    const before = snapshot(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const reservation = openDb().prepare("SELECT * FROM managed_episode_checkouts WHERE episode_id=?").get(episode.episodeId);
    const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
    const { w, steps, root } = worker({ readAccess: reader.access, mode: () => mode });
    const started = Date.now();
    await w.tick();
    assert.deepEqual(steps, ["read", "fetch", "pin", "payload", "publish"], JSON.stringify(captures(episode.episodeId)));
    const [view] = recoveryViews(episode.episodeId);
    assert.equal(view!.state, "saved", JSON.stringify(view));
    assert.equal(view!.baseOid, repo.base);
    const days = getWorktreesConfig().recoveryDiffRetentionDays;
    assert.ok(view!.expiresAt! >= started + days * DAY && view!.expiresAt! <= Date.now() + days * DAY);
    // The lease stays held and the source is untouched.
    assert.deepEqual({ ...openDb().prepare("SELECT * FROM managed_episode_checkouts WHERE episode_id=?").get(episode.episodeId) }, { ...reservation, recovery_hold: null });
    assert.deepEqual(snapshot(repo.checkout), before);
    assert.deepEqual(inventory(join(root, "attempts")), []);

    const destination = join(tempDir("recovery-dest-"), "restored");
    const restored = await w.restore(view!.itemId!, destination);
    assert.equal(restored.ok, true, JSON.stringify(restored));
    const after = snapshot(destination);
    assert.deepEqual(after.files, before.files);
    assert.equal(after.headTree, before.headTree);
    assert.equal(after.index, before.index);
    assert.equal(after.status, before.status);
    assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "original\n");
    assert.equal(git(destination, "show", ":tracked.txt"), "staged version");
    assert.equal(git(destination, "rev-parse", "HEAD^"), repo.base);
    assert.equal(existsSync(join(destination, "ignored.log")), false);
    // The symlink comes back as a symlink with its exact, still dangling, target.
    assert.equal(lstatSync(join(destination, "dangling-link")).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(destination, "dangling-link")), "../missing/target.txt");
    assert.equal(existsSync(join(destination, "dangling-link")), false);
    assert.equal(git(destination, "remote", "get-url", "origin"), repo.origin);
    // A retry for the same destination returns the receipt without replaying.
    writeFileSync(join(destination, "operator-edit.txt"), "kept");
    const again = await w.restore(view!.itemId!, destination);
    assert.equal(again.ok && again.restore.id, restored.ok && restored.restore.id);
    assert.equal(readFileSync(join(destination, "operator-edit.txt"), "utf8"), "kept");
    // The original repository gained no worktree registration.
    assert.equal(git(repo.repo, "worktree", "list", "--porcelain").split("\n").filter(l => l.startsWith("worktree ")).length, 2);
    assert.deepEqual(inventory(join(root, "restores")), []);
    // Capture and Restore left the original checkout as it was, its ignored file included.
    assert.deepEqual(snapshot(repo.checkout), before);
    assert.equal(readFileSync(join(repo.checkout, "ignored.log"), "utf8"), "never captured\n");
  });
}

test("report-only performs zero reads, fetches, pins, payloads or publications and shows the pending reason", async () => {
  isolate();
  const repo = recoveryRepo("report-only");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
  let mode: ManagedCleanupMode = "report-only";
  const { w, steps, root } = worker({ readAccess: reader.access, mode: () => mode });
  await w.tick();
  closeDb();
  await w.tick();
  assert.deepEqual(steps, []);
  assert.equal(reader.calls.length, 0);
  assert.deepEqual(captures(episode.episodeId), []);
  assert.deepEqual(inventory(root), []);
  assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.state, v.reason]), [["pending", REPORT_ONLY_RECOVERY_HOLD]]);
  mode = "enforce";
  await w.tick();
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "saved", JSON.stringify(recoveryViews(episode.episodeId)));
});

test("a durable end intent with an unresolved launch receipt captures nothing until the matching verified shutdown", async () => {
  isolate();
  const repo = recoveryRepo("receipt");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout, { receipt: true });
  assert.equal(episode.state(), "ending");
  const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
  const first = worker({ readAccess: reader.access });
  await first.w.tick();
  closeDb();
  const restarted = worker({ readAccess: reader.access, root: first.root });
  await restarted.w.tick();
  assert.deepEqual([...first.steps, ...restarted.steps], []);
  assert.equal(reader.calls.length, 0);
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "waiting-shutdown");
  openDb().prepare("UPDATE managed_episodes SET receipt=NULL,claim_state=NULL WHERE id=?").run(episode.episodeId);
  // A shutdown confirmed by a different session incarnation is not the matching result.
  confirmManagedShutdown(episode.episodeId, "another-session");
  await restarted.w.tick();
  assert.deepEqual(restarted.steps, []);
  confirmManagedShutdown(episode.episodeId, episode.sessionId);
  await restarted.w.tick();
  assert.deepEqual(restarted.steps, ["read", "fetch", "pin", "payload", "publish"], JSON.stringify(recoveryViews(episode.episodeId)));
});

test("an unavailable or mismatched detached-volume grant holds capture with zero Git reads", async () => {
  isolate();
  const repo = recoveryRepo("grant");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const production = worker({ readAccess: openRecoveryReadAccess });
  await production.w.tick();
  assert.deepEqual(production.steps, ["read"]);
  assert.deepEqual(captures(episode.episodeId), []);
  assert.match(recoveryViews(episode.episodeId)[0]!.reason!, /No detached-volume reader/);

  const wrongGeneration = isolatedReader({ volume: repo.checkout, generation: "another generation", repo: repo.repo });
  const wrong = worker({ readAccess: wrongGeneration.access, root: production.root });
  await wrong.w.tick();
  assert.equal(wrongGeneration.calls.length, 1);
  assert.deepEqual(captures(episode.episodeId), []);
  assert.match(recoveryViews(episode.episodeId)[0]!.reason!, /different checkout generation/);

  const wrongMarker = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo, marker: "stale" });
  await worker({ readAccess: wrongMarker.access, root: production.root }).w.tick();
  assert.match(recoveryViews(episode.episodeId)[0]!.reason!, /marker does not match/);
  assert.deepEqual(captures(episode.episodeId), []);

  // One worker on an injected clock: its first grant is denied, then the provider makes a grant
  // available. The worker keeps its own retry deadline, so it neither asks again early nor waits forever.
  const matching = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
  let available = false;
  const requests: RecoveryReadRequest[] = [];
  let now = Date.now();
  const deniedAt = now;
  const { w } = worker({ root: production.root, now: () => now, readAccess: async request => {
    requests.push(request);
    return available ? matching.access(request) : { ok: false, reason: "The provider has not granted read access yet." };
  } });
  await w.tick();
  assert.equal(requests.length, 1);
  assert.match(recoveryViews(episode.episodeId)[0]!.reason!, /has not granted read access yet/);
  available = true;
  // HOLD_RETRY_MS in the worker: five minutes after the denial.
  const deadline = deniedAt + 5 * 60_000;
  now = deadline - 1;
  await w.tick();
  assert.equal(requests.length, 1, "no second grant request before the retry deadline");
  assert.equal(matching.calls.length, 0);
  assert.deepEqual(captures(episode.episodeId), []);
  assert.deepEqual(inventory(join(production.root, "items")), []);
  assert.notEqual(recoveryViews(episode.episodeId)[0]!.state, "saved");
  now = deadline;
  await w.tick();
  assert.equal(requests.length, 2, "the same worker asks for a new grant at the deadline");
  assert.equal(matching.calls.length, 1);
  assert.deepEqual(requests[1], requests[0]);
  const [saved] = captures(episode.episodeId);
  assert.equal(saved!.state, "published");
  assert.equal(inventory(join(production.root, "items")).length, 1);
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "saved", JSON.stringify(recoveryViews(episode.episodeId)));
});

test("a clean checkout at its published base records a metadata-only empty proof, and an index-only change makes it ineligible", async () => {
  isolate();
  const repo = recoveryRepo("empty");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
  const { w, steps, root } = worker({ readAccess: reader.access });
  await w.tick();
  assert.deepEqual(steps, ["read", "fetch"]);
  closeDb();
  await worker({ readAccess: reader.access, root }).w.tick();
  const [row] = captures(episode.episodeId);
  assert.equal(row!.state, "empty");
  assert.equal(row!.expires_at, null);
  assert.equal(row!.digest, null);
  assert.equal(row!.base_oid, repo.base);
  assert.equal(row!.generation, episode.generation);
  assert.deepEqual([...inventory(join(root, "attempts")), ...inventory(join(root, "items"))], []);
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "no-changes");
  assert.ok(openDb().prepare("SELECT 1 FROM managed_episode_checkouts WHERE episode_id=?").get(episode.episodeId), "the lease stays held");
  const evidence = recoveryEvidence(episode.episodeId, repo.repo, episode.generation)!;
  assert.equal(evidence.kind, "empty");
  // A stored clean proof whose HEAD is not its verified base is never evidence, even if its
  // trees, fingerprint and expiry are otherwise intact.
  assert.equal(row!.head_oid, repo.base);
  const elsewhere = git(repo.repo, "commit-tree", `${repo.base}^{tree}`, "-p", repo.base, "-m", "not the base");
  openDb().prepare("UPDATE managed_recovery_captures SET head_oid=? WHERE id=?").run(elsewhere, String(row!.id));
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  openDb().prepare("UPDATE managed_recovery_captures SET head_oid=? WHERE id=?").run(repo.base, String(row!.id));
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation)?.kind, "empty");
  const scratch = tempDir("recovery-proof-");
  assert.equal(recoveryEvidenceMatches(evidence, await readSourceState(repo.checkout, scratch, "a")), true);
  writeFileSync(join(repo.checkout, "tracked.txt"), "staged\n");
  git(repo.checkout, "add", "tracked.txt");
  writeFileSync(join(repo.checkout, "tracked.txt"), "original\n");
  assert.equal(recoveryEvidenceMatches(evidence, await readSourceState(repo.checkout, scratch, "b")), false);
});

test("a second read under the same label replaces a read-only copy of the index", async () => {
  isolate();
  const repo = recoveryRepo("reread-readonly-index");
  const scratch = tempDir("recovery-reread-");
  const first = await readSourceState(repo.checkout, scratch, "recheck");
  // A read grant leaves the source index read-only, and Git keeps a copy whose cache-tree is
  // already complete without rewriting it, so the copy can stay read-only between rechecks.
  chmodSync(join(scratch, "recheck.index"), 0o444);
  const second = await readSourceState(repo.checkout, scratch, "recheck");
  assert.equal(second.fingerprint, first.fingerprint);
});

test("without an upstream the base comes from origin's default branch; unrelated and ambiguous histories hold", async () => {
  isolate();
  const plain = recoveryRepo("no-upstream", { upstream: false });
  dirtyEverything(plain.checkout);
  const episode = endedEpisode(plain.repo, plain.checkout);
  await worker({ readAccess: isolatedReader({ volume: plain.checkout, generation: episode.generation, repo: plain.repo }).access }).w.tick();
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.state, "saved");
  assert.equal(view!.baseOid, plain.base);

  const unrelated = recoveryRepo("unrelated", { upstream: false });
  git(unrelated.checkout, "checkout", "-q", "--orphan", "island");
  writeFileSync(join(unrelated.checkout, "island.txt"), "x");
  git(unrelated.checkout, "add", "-A");
  git(unrelated.checkout, "commit", "-qm", "island");
  const lone = endedEpisode(unrelated.repo, unrelated.checkout);
  await worker({ readAccess: isolatedReader({ volume: unrelated.checkout, generation: lone.generation, repo: unrelated.repo }).access }).w.tick();
  assert.match(recoveryViews(lone.episodeId)[0]!.reason!, /unrelated/);

  const criss = recoveryRepo("ambiguous", { upstream: false });
  // Criss-cross merges give the checkout two merge bases with origin/main.
  git(criss.repo, "checkout", "-q", "-b", "side");
  writeFileSync(join(criss.repo, "side.txt"), "s");
  git(criss.repo, "add", "-A"); git(criss.repo, "commit", "-qm", "side");
  git(criss.repo, "checkout", "-q", "main");
  writeFileSync(join(criss.repo, "main.txt"), "m");
  git(criss.repo, "add", "-A"); git(criss.repo, "commit", "-qm", "main");
  const mainTip = git(criss.repo, "rev-parse", "main");
  const sideTip = git(criss.repo, "rev-parse", "side");
  git(criss.repo, "merge", "-q", "--no-edit", "side");
  git(criss.repo, "push", "-q", "origin", "main");
  git(criss.checkout, "reset", "-q", "--hard", sideTip);
  git(criss.checkout, "merge", "-q", "--no-edit", mainTip);
  const ambiguous = endedEpisode(criss.repo, criss.checkout);
  await worker({ readAccess: isolatedReader({ volume: criss.checkout, generation: ambiguous.generation, repo: criss.repo }).access }).w.tick();
  assert.match(recoveryViews(ambiguous.episodeId)[0]!.reason!, /ambiguous/);
  assert.equal(captures(ambiguous.episodeId).every(row => row.state === "failed" && row.cleanup_pending === 0), true);
});

for (const point of ["capture:read", "capture:built", "capture:promoted"] as const) {
  test(`capture interrupted at ${point} leaves no abandoned bytes or pins after restart and keeps another item usable`, async () => {
    isolate();
    const other = recoveryRepo(`other-${point.replace(":", "-")}`);
    dirtyEverything(other.checkout);
    const kept = endedEpisode(other.repo, other.checkout);
    const root = tempDir("recovery-root-");
    await worker({ root, readAccess: isolatedReader({ volume: other.checkout, generation: kept.generation, repo: other.repo }).access }).w.tick();
    const keptItem = recoveryViews(kept.episodeId)[0]!.itemId!;

    const repo = recoveryRepo(`crash-${point.replace(":", "-")}`);
    dirtyEverything(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
    const crashed = worker({ root, readAccess: reader.access, checkpoint: name => { if (name === point) throw new Error("daemon crash"); } });
    await assert.rejects(crashed.w.tick(), /daemon crash/);
    const [attempt] = captures(episode.episodeId);
    assert.equal(attempt!.state, "capturing");
    assert.ok(existsSync(String(attempt!.staging_path)) || existsSync(String(attempt!.item_path)));
    closeDb();
    // Restart twice: the first retires the attempt, the second must find nothing to retire.
    const restarted = worker({ root, readAccess: async () => ({ ok: false, reason: "volume reattached" }) });
    await restarted.w.tick();
    await restarted.w.tick();
    assert.equal(captures(episode.episodeId)[0]!.state, "abandoned");
    assert.equal(existsSync(String(attempt!.staging_path)), false);
    assert.equal(existsSync(String(attempt!.item_path)), false);
    assert.deepEqual(inventory(join(root, "attempts")), []);
    assert.deepEqual(inventory(join(root, "items")), [`${keptItem}.git`]);
    assert.equal(recoveryViews(episode.episodeId)[0]!.state, "pending");
    assert.ok(openDb().prepare("SELECT 1 FROM managed_episode_checkouts WHERE episode_id=?").get(episode.episodeId));
    const destination = join(tempDir("recovery-dest-"), "kept");
    assert.equal((await restarted.w.restore(keptItem, destination)).ok, true);
  });
}

test("Restore interrupted after unpublished replay, after an empty reservation or after promotion resumes before expiry and aborts after it", async t => {
  isolate();
  const repo = recoveryRepo("restore-crash");
  dirtyEverything(repo.checkout);
  const expected = snapshot(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = tempDir("recovery-dest-");
  // The daemon records the symlink-resolved destination.
  const restoreRow = (destination: string) => openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?")
    .get(join(realpathSync(dirname(destination)), basename(destination)))!;

  const crash = async (point: string, label: string) => {
    const destination = join(parent, label);
    const crashed = worker({ root, now: () => now, checkpoint: name => { if (name === point) throw new Error("crash"); } });
    assert.equal((await crashed.w.restore(item.itemId!, destination)).ok, false);
    const journal = restoreRow(destination);
    assert.equal(journal.state, point === "restore:replayed" ? "restoring" : "promoting");
    // Replay wrote unique unpublished bytes into the attempt's private checkout, never the destination.
    assert.equal(existsSync(join(String(journal.private_path), "checkout", "new-untracked.txt")), point !== "restore:promoted");
    assert.equal(existsSync(join(destination, "new-untracked.txt")), point === "restore:promoted");
    if (point === "restore:reserved") {
      // The reservation is journaled with its identity and is still the empty directory it created.
      const reservation = statSync(join(realpathSync(dirname(destination)), basename(destination)));
      assert.equal(journal.reserved_identity, `${reservation.dev}:${reservation.ino}`);
      assert.deepEqual(readdirSync(destination), []);
    }
    return destination;
  };

  await t.test("before expiry the same attempt resumes and hands off once", async () => {
    const replayed = await crash("restore:replayed", "replayed");
    const reserved = await crash("restore:reserved", "reserved");
    const promoted = await crash("restore:promoted", "promoted");
    const attempts = [replayed, reserved, promoted].map(destination => String(restoreRow(destination).id));
    closeDb();
    await worker({ root, now: () => now }).w.tick();
    for (const [index, destination] of [replayed, reserved, promoted].entries()) {
      const settled = restoreRow(destination);
      // The same journaled attempt completes: one receipt per destination, no new attempt.
      assert.equal(settled.id, attempts[index]);
      assert.equal(settled.state, "completed");
      assert.ok(Number(settled.completed_at) > 0);
      assert.equal(existsSync(String(settled.private_path)), false);
      const restored = snapshot(destination);
      assert.deepEqual(restored.files, expected.files);
      assert.equal(restored.headTree, expected.headTree);
      assert.equal(restored.index, expected.index);
      assert.equal(restored.status, expected.status);
      assert.equal(git(destination, "rev-parse", "HEAD"), git(repo.checkout, "rev-parse", "HEAD"));
    }
    assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores").get()!.n, 3);
    assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 3);
  });

  await t.test("past expiry no handoff occurs and only attempt-owned resources are removed", async () => {
    const replayed = await crash("restore:replayed", "late-replayed");
    const reserved = await crash("restore:reserved", "late-reserved");
    const promoted = await crash("restore:promoted", "late-promoted");
    // Another attempt's own journaled reservation gains an operator file while the daemon is down.
    const occupied = await crash("restore:reserved", "late-reserved-occupied");
    writeFileSync(join(occupied, "operator.txt"), "operator bytes\n");
    const operatorBytes = treeBytes(occupied);
    const occupiedIdentity = String(restoreRow(occupied).reserved_identity);
    const completed = snapshot(join(parent, "replayed"));
    closeDb();
    // Restart exactly at the deadline: the link is no longer valid.
    now = Number(item.expiresAt);
    await worker({ root, now: () => now }).w.tick();
    for (const destination of [replayed, reserved, promoted]) {
      const settled = restoreRow(destination);
      assert.equal(settled.state, "aborted");
      assert.equal(settled.completed_at, null);
      assert.equal(existsSync(destination), false);
      assert.equal(existsSync(String(settled.private_path)), false);
    }
    // The expiry abort never deletes the operator's file: the attempt is blocked, its workspace removed.
    const blocked = restoreRow(occupied);
    assert.equal(blocked.state, "blocked");
    assert.equal(blocked.error, "The reserved destination is no longer empty.");
    assert.equal(blocked.completed_at, null);
    assert.equal(existsSync(String(blocked.private_path)), false);
    const kept = statSync(join(realpathSync(dirname(occupied)), basename(occupied)));
    assert.equal(`${kept.dev}:${kept.ino}`, occupiedIdentity);
    assert.deepEqual(readdirSync(occupied), ["operator.txt"]);
    assert.deepEqual(treeBytes(occupied), operatorBytes);
    assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed' AND destination LIKE '%late-%'").get()!.n, 0);
    assert.deepEqual(inventory(join(root, "restores")), []);
    assert.equal(captures(episode.episodeId)[0]!.state, "expired");
    assert.deepEqual(snapshot(join(parent, "replayed")), completed);
  });
  assert.equal(git(repo.repo, "worktree", "list", "--porcelain").split("\n").filter(l => l.startsWith("worktree ")).length, 2);
});

test("Restore refuses an occupied destination without touching it and leaves a completed restore byte-for-byte", async () => {
  isolate();
  const repo = recoveryRepo("occupied");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  const item = recoveryViews(episode.episodeId)[0]!.itemId!;
  const sourceBefore = snapshot(repo.checkout);
  const parent = tempDir("recovery-dest-");
  const completed = join(parent, "completed");
  assert.equal((await w.restore(item, completed)).ok, true);
  const completedBefore = snapshot(completed);
  const occupied = join(parent, "occupied");
  mkdirSync(occupied);
  writeFileSync(join(occupied, "sentinel"), "operator bytes");
  const refused = await w.restore(item, occupied);
  assert.deepEqual(refused, { ok: false, status: 409, error: "The destination is occupied." });
  assert.equal(readFileSync(join(occupied, "sentinel"), "utf8"), "operator bytes");
  assert.deepEqual(readdirSync(occupied), ["sentinel"]);
  assert.deepEqual(snapshot(completed), completedBefore);
  const intoOriginal = await w.restore(item, join(repo.checkout, "nested"));
  assert.equal(intoOriginal.ok, false);
  assert.equal(existsSync(join(repo.checkout, "nested")), false);
  // An alias whose target is the original checkout, or one of its ancestors, is refused too.
  const aliases = tempDir("recovery-alias-");
  symlinkSync(repo.checkout, join(aliases, "to-checkout"));
  symlinkSync(repo.root, join(aliases, "to-root"));
  for (const destination of [join(aliases, "to-checkout", "nested"), join(aliases, "to-root", "slot", "nested")]) {
    assert.deepEqual(await w.restore(item, destination),
      { ok: false, status: 422, error: "Restore to a separate location, not into a managed checkout." });
  }
  assert.equal(existsSync(join(repo.checkout, "nested")), false);
  // On a case-insensitive volume another capitalization names the same checkout; realpath keeps
  // the spelling it is given, so only the directory's identity shows it is the managed checkout.
  const recased = join(dirname(repo.checkout), basename(repo.checkout).toUpperCase());
  if (existsSync(recased)) {
    assert.deepEqual(await w.restore(item, join(recased, "nested")),
      { ok: false, status: 422, error: "Restore to a separate location, not into a managed checkout." });
    assert.equal(existsSync(join(repo.checkout, "nested")), false);
  }
  assert.deepEqual(snapshot(repo.checkout), sourceBefore, "no refusal changed the source checkout");
  // An alias to a separate location restores at the resolved path.
  const elsewhere = tempDir("recovery-dest-");
  symlinkSync(elsewhere, join(aliases, "to-elsewhere"));
  const viaAlias = await w.restore(item, join(aliases, "to-elsewhere", "restored"));
  assert.equal(viaAlias.ok && viaAlias.restore.destination, join(realpathSync(elsewhere), "restored"));
});

test("dirty work inside a submodule holds capture instead of recording an empty or partial diff", async () => {
  isolate();
  const repo = recoveryRepo("submodule");
  const sub = tempDir("recovery-sub-");
  git(sub, "init", "-q", "-b", "main");
  writeFileSync(join(sub, "lib.txt"), "library\n");
  git(sub, "add", "-A"); git(sub, "commit", "-qm", "lib");
  git(repo.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/lib");
  git(repo.repo, "commit", "-qm", "add submodule");
  git(repo.repo, "push", "-q", "origin", "main");
  git(repo.checkout, "merge", "-q", "--ff-only", "main");
  git(repo.checkout, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
  git(repo.checkout, "push", "-q", "origin", `HEAD:task/submodule`);
  // The only unfinished work is an uncommitted edit inside the submodule; the gitlink is unchanged.
  writeFileSync(join(repo.checkout, "vendor", "lib", "lib.txt"), "edited inside the submodule\n");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
  const { w, steps } = worker({ readAccess: reader.access });
  await w.tick();
  assert.deepEqual(steps, ["read"]);
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.state, "pending");
  assert.equal(view!.reason, "A submodule has uncommitted changes that a recovery diff cannot represent.");
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  assert.equal(readFileSync(join(repo.checkout, "vendor", "lib", "lib.txt"), "utf8"), "edited inside the submodule\n");
  // An unreadable submodule might hold work, so it holds capture rather than passing as uninitialized.
  // Only where mode bits bind: with CAP_DAC_OVERRIDE a mode-000 directory is still readable.
  const submodule = join(repo.checkout, "vendor", "lib");
  git(submodule, "checkout", "-q", "--", "lib.txt");
  if (PERMISSIONS_BIND) {
    chmodSync(submodule, 0o000);
    // The isolated reader cannot make a mode-000 tree read-only, so this grant only checks identity.
    const plain: RecoveryReadAccess = async r => r.generation === episode.generation
      ? { ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => true, release: () => {} }
      : { ok: false, reason: "wrong generation" };
    try {
      await worker({ readAccess: plain }).w.tick();
      assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.state, v.reason]), [["pending", "A submodule's working tree is unreadable."]]);
      assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
    } finally { chmodSync(submodule, 0o755); }
  }
  // A clean initialized submodule still yields a verified empty result.
  git(join(repo.checkout, "vendor", "lib"), "checkout", "-q", "--", "lib.txt");
  await worker({ readAccess: reader.access }).w.tick();
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "no-changes");
});

test("the evidence guard rejects a published item whose bytes are missing or corrupt", async () => {
  isolate();
  const repo = recoveryRepo("guard");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  const held = w.holdEvidence(episode.episodeId, repo.repo, episode.generation);
  assert.equal(held?.evidence.kind, "published");
  held!.release();
  const item = String(captures(episode.episodeId)[0]!.item_path);
  appendFileSync(join(item, "shallow"), "corrupt\n");
  assert.equal(w.holdEvidence(episode.episodeId, repo.repo, episode.generation), null);
  const restored = await w.restore(recoveryViews(episode.episodeId)[0]!.itemId!, join(tempDir("recovery-dest-"), "corrupt"));
  assert.deepEqual(restored, { ok: false, status: 409, error: "The recovery item failed its integrity check." });
  rmSync(item, { recursive: true, force: true });
  assert.equal(w.holdEvidence(episode.episodeId, repo.repo, episode.generation), null);
});

test("expiry denies Restore, removes the item and its pin after restart, and retention edits apply only to future items", async t => {
  isolate();
  const previous = getWorktreesConfig().recoveryDiffRetentionDays;
  t.after(() => { setWorktreesConfig({ recoveryDiffRetentionDays: previous }); });
  setWorktreesConfig({ recoveryDiffRetentionDays: 3 });
  const first = recoveryRepo("expiry-a");
  dirtyEverything(first.checkout);
  const a = endedEpisode(first.repo, first.checkout);
  let now = Date.now();
  const root = tempDir("recovery-root-");
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: first.checkout, generation: a.generation, repo: first.repo }).access }).w.tick();
  const itemA = recoveryViews(a.episodeId, now)[0]!;
  assert.equal(itemA.expiresAt, now + 3 * DAY);
  setWorktreesConfig({ recoveryDiffRetentionDays: 9 });
  const second = recoveryRepo("expiry-b");
  dirtyEverything(second.checkout);
  const b = endedEpisode(second.repo, second.checkout);
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: second.checkout, generation: b.generation, repo: second.repo }).access }).w.tick();
  assert.equal(recoveryViews(a.episodeId, now)[0]!.expiresAt, itemA.expiresAt, "an existing link keeps its promised date");
  assert.equal(recoveryViews(b.episodeId, now)[0]!.expiresAt, now + 9 * DAY);

  const completed = join(tempDir("recovery-dest-"), "kept");
  assert.equal((await worker({ root, now: () => now }).w.restore(itemA.itemId!, completed)).ok, true);
  const kept = snapshot(completed);
  // A held guard keeps the bytes present through a sweep, even past expiry.
  const guard = worker({ root, now: () => now });
  const held = guard.w.holdEvidence(a.episodeId, first.repo, a.generation)!;
  assert.equal(held.evidence.kind, "published");
  now = itemA.expiresAt!;
  assert.equal(guard.w.holdEvidence(a.episodeId, first.repo, a.generation), null, "expired evidence is rejected");
  await guard.w.sweepExpired();
  assert.equal(existsSync(String(captures(a.episodeId)[0]!.item_path)), true);
  held.release();
  // Deny at the boundary, even before the sweep runs.
  assert.deepEqual(await worker({ root, now: () => now }).w.restore(itemA.itemId!, join(tempDir("recovery-dest-"), "late")),
    { ok: false, status: 410, error: "This recovery link has expired." });
  assert.equal(recoveryViews(a.episodeId, now)[0]!.state, "expired");
  closeDb();
  await worker({ root, now: () => now }).w.tick();
  const row = captures(a.episodeId)[0]!;
  assert.equal(row.state, "expired");
  assert.equal(existsSync(String(row.item_path)), false);
  assert.deepEqual(snapshot(completed), kept, "a completed restore is independent of the item");
  assert.equal(git(completed, "fsck", "--connectivity-only", "--no-dangling"), "");
  assert.equal(recoveryViews(b.episodeId, now)[0]!.state, "saved");
  assert.ok(openDb().prepare("SELECT 1 FROM managed_episode_checkouts WHERE episode_id=?").get(a.episodeId), "an expired diff keeps the checkout held");
});

test("Restore promotes atomically to a destination on a different filesystem, including after a crash", async t => {
  isolate();
  const repo = recoveryRepo("cross-device");
  dirtyEverything(repo.checkout);
  const expected = snapshot(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const other = separateFilesystem(root);
  if (!other) { t.skip("no second writable filesystem on this host"); return; }
  try {
    assert.notEqual(statSync(other.dir).dev, statSync(root).dev);
    const parent = realpathSync(other.dir);
    const matches = (destination: string) => {
      const restored = snapshot(destination);
      assert.deepEqual(restored.files, expected.files);
      assert.equal(restored.index, expected.index);
      assert.equal(restored.status, expected.status);
      assert.equal(git(destination, "rev-parse", "HEAD^"), repo.base);
    };
    const direct = await worker({ root }).w.restore(item.itemId!, join(parent, "restored"));
    assert.equal(direct.ok, true, JSON.stringify(direct));
    matches(join(parent, "restored"));
    // A crash between promotion and handoff resumes the same attempt on the destination's filesystem.
    const crashed = await worker({ root, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } })
      .w.restore(item.itemId!, join(parent, "resumed"));
    assert.equal(crashed.ok, false);
    const journal = openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(join(parent, "resumed"))!;
    assert.equal(journal.state, "promoting");
    assert.equal(statSync(dirname(String(journal.private_path))).dev, statSync(parent).dev);
    closeDb();
    await worker({ root }).w.tick();
    assert.equal(openDb().prepare("SELECT state FROM managed_recovery_restores WHERE id=?").get(String(journal.id))!.state, "completed");
    matches(join(parent, "resumed"));
    // Only the two restored checkouts remain: no attempt workspace on either filesystem.
    assert.deepEqual(readdirSync(parent).filter(name => !name.startsWith(".") || name.startsWith(".mission-control")).sort(), ["restored", "resumed"]);
    assert.deepEqual(inventory(join(root, "restores")), []);
  } finally { other.cleanup(); }
});

test("a promoted checkout that fails verification after restart is never handed off and is kept as a visible blocker", async () => {
  isolate();
  const repo = recoveryRepo("resume-unverified");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = realpathSync(tempDir("recovery-dest-"));
  const destination = join(parent, "promoted");
  const crashed = await worker({ root, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } })
    .w.restore(item.itemId!, destination);
  assert.equal(crashed.ok, false);
  const journal = openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)!;
  assert.equal(journal.state, "promoting");
  // The promoted bytes change before the next daemon verifies them.
  writeFileSync(join(destination, "tracked.txt"), "changed after promotion\n");
  const bytes = snapshot(destination);
  closeDb();
  const restarted = worker({ root });
  await restarted.w.tick();
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
  assert.equal(settled.state, "blocked");
  assert.equal(settled.completed_at, null);
  // The change is caught before Git verification runs: the checkout no longer matches what was promoted.
  assert.equal(settled.error, `The restored checkout at ${destination} changed after it was moved into place and was left untouched; review or remove it.`);
  assert.equal(existsSync(String(settled.private_path)), false);
  // The unverified checkout is kept byte-for-byte for the operator, and history shows the blocker.
  assert.deepEqual(snapshot(destination), bytes);
  const [restore] = recoveryViews(episode.episodeId)[0]!.restores;
  assert.deepEqual([restore!.state, restore!.error], ["blocked", settled.error]);
  // The attempt is settled: later ticks leave it alone and a new Restore elsewhere still works.
  await restarted.w.tick();
  assert.equal(openDb().prepare("SELECT state FROM managed_recovery_restores WHERE id=?").get(String(journal.id))!.state, "blocked");
  assert.equal((await restarted.w.restore(item.itemId!, destination)).ok, false);
  assert.equal((await restarted.w.restore(item.itemId!, join(parent, "retry"))).ok, true);
});

test("expiry after a crash keeps a promoted checkout the operator wrote into and reports a blocker", async () => {
  isolate();
  const repo = recoveryRepo("expired-operator-edit");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = realpathSync(tempDir("recovery-dest-"));
  const promote = async (label: string) => {
    const destination = join(parent, label);
    const crashed = await worker({ root, now: () => now, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } })
      .w.restore(item.itemId!, destination);
    assert.equal(crashed.ok, false);
    const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.equal(journal.state, "promoting");
    return { destination, journal };
  };
  // While the daemon is down the operator writes into two promoted checkouts: a new file, and a
  // file Git ignores (so Git verification alone could not see it). A third stays untouched.
  const added = await promote("operator-added");
  writeFileSync(join(added.destination, "operator-notes.txt"), "operator bytes\n");
  const ignored = await promote("operator-ignored");
  writeFileSync(join(ignored.destination, "ignored.log"), "operator log\n");
  const untouched = await promote("untouched");
  const kept = [added, ignored].map(({ destination }) => treeBytes(destination));
  closeDb();
  now = Number(item.expiresAt) + 1;
  await worker({ root, now: () => now }).w.tick();
  for (const [index, { destination, journal }] of [added, ignored].entries()) {
    const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
    assert.equal(settled.state, "blocked");
    assert.equal(settled.completed_at, null);
    assert.equal(settled.error, `The restored checkout at ${destination} changed after it was moved into place and was left untouched; review or remove it.`);
    assert.equal(existsSync(String(settled.private_path)), false);
    assert.deepEqual(treeBytes(destination), kept[index]);
  }
  assert.equal(readFileSync(join(added.destination, "operator-notes.txt"), "utf8"), "operator bytes\n");
  assert.equal(readFileSync(join(ignored.destination, "ignored.log"), "utf8"), "operator log\n");
  // An untouched promoted checkout is still proven attempt-owned and removed at expiry.
  const removed = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(untouched.journal.id))! };
  assert.equal(removed.state, "aborted");
  assert.equal(existsSync(untouched.destination), false);
  assert.equal(captures(episode.episodeId)[0]!.state, "expired");
  assert.deepEqual(recoveryViews(episode.episodeId)[0]!.restores.map(r => r.state).sort(), ["aborted", "blocked", "blocked"]);
});

test("expiry after a crash keeps a promoted checkout whose existing file the operator edited", async () => {
  isolate();
  const repo = recoveryRepo("expired-existing-edit");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = realpathSync(tempDir("recovery-dest-"));
  const promote = async (label: string) => {
    const destination = join(parent, label);
    const crashed = await worker({ root, now: () => now, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } })
      .w.restore(item.itemId!, destination);
    assert.equal(crashed.ok, false);
    const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.equal(journal.state, "promoting");
    return { destination, journal };
  };
  // While the daemon is down the operator rewrites an existing tracked file in place with
  // different bytes of the same length, once plainly and once restoring its modification time
  // afterwards (as `touch -r`, `cp -p` or an editor that preserves times would).
  const edited = await promote("operator-edited");
  const preserved = await promote("operator-edited-times-kept");
  for (const { destination } of [edited, preserved]) {
    assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "original\n");
  }
  const times = join(tempDir("recovery-times-"), "reference");
  writeFileSync(times, "");
  execFileSync("touch", ["-r", join(preserved.destination, "tracked.txt"), times]);
  const before = statSync(join(preserved.destination, "tracked.txt"), { bigint: true });
  for (const { destination } of [edited, preserved]) writeFileSync(join(destination, "tracked.txt"), "OPERATOR\n");
  execFileSync("touch", ["-r", times, join(preserved.destination, "tracked.txt")]);
  const after = statSync(join(preserved.destination, "tracked.txt"), { bigint: true });
  assert.deepEqual([after.ino, after.mode, after.size, after.mtimeNs], [before.ino, before.mode, before.size, before.mtimeNs]);
  // Read bytes without running Git: `git status` would refresh .git/index and itself count as a change.
  const kept = [edited, preserved].map(({ destination }) => treeBytes(destination));
  closeDb();
  now = Number(item.expiresAt) + 1;
  await worker({ root, now: () => now }).w.tick();
  for (const [index, { destination, journal }] of [edited, preserved].entries()) {
    const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
    assert.equal(settled.state, "blocked", destination);
    assert.equal(settled.completed_at, null);
    assert.equal(settled.error, `The restored checkout at ${destination} changed after it was moved into place and was left untouched; review or remove it.`);
    assert.equal(existsSync(String(settled.private_path)), false);
    assert.deepEqual(treeBytes(destination), kept[index]);
    assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "OPERATOR\n");
  }
  assert.equal(captures(episode.episodeId)[0]!.state, "expired");
});

/** A checkout whose published branch has a committed attribute that normalizes .txt line endings. */
function normalizingRepo(name: string) {
  const repo = recoveryRepo(name);
  writeFileSync(join(repo.checkout, ".gitattributes"), "*.txt text eol=lf\n");
  git(repo.checkout, "add", ".gitattributes");
  git(repo.checkout, "commit", "-qm", "normalize text");
  git(repo.checkout, "push", "-q", "origin", `HEAD:task/${name}`);
  // Only line endings change: Git's clean conversion hashes this file to the committed blob.
  writeFileSync(join(repo.checkout, "tracked.txt"), "original\r\n");
  // Git's content view matches the committed blob, though the bytes on disk differ.
  assert.equal(git(repo.checkout, "diff", "--stat"), "");
  assert.equal(git(repo.checkout, "hash-object", "tracked.txt"), git(repo.checkout, "rev-parse", "HEAD:tracked.txt"));
  return repo;
}

test("working-file bytes that Git normalization hides hold capture instead of a clean proof or a lossy diff", async () => {
  isolate();
  // Alone, the CRLF bytes look clean to Git: an empty proof would let Phase 3 discard them.
  const alone = normalizingRepo("normalized-only");
  const aloneEpisode = endedEpisode(alone.repo, alone.checkout);
  // Beside a real change, the item would publish and Restore would write LF bytes.
  const mixed = normalizingRepo("normalized-mixed");
  writeFileSync(join(mixed.checkout, "new-untracked.txt"), "brand new\n");
  const mixedEpisode = endedEpisode(mixed.repo, mixed.checkout);
  const access: RecoveryReadAccess = async r => ({ ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => true, release: () => {} });
  const { w } = worker({ readAccess: access });
  await w.tick();
  for (const [repo, episode] of [[alone, aloneEpisode], [mixed, mixedEpisode]] as const) {
    const [view] = recoveryViews(episode.episodeId);
    assert.deepEqual([view!.state, view!.reason, view!.itemId],
      ["pending", "Git line-ending or filter conversion changes a working file's bytes, so a recovery diff cannot reproduce them exactly.", null], repo.checkout);
    assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
    assert.equal(readFileSync(join(repo.checkout, "tracked.txt"), "utf8"), "original\r\n");
  }
});

test("a checkout Git itself wrote with CRLF line endings still proves clean and restores the exact bytes", async () => {
  isolate();
  const crlf = (name: string) => {
    const repo = recoveryRepo(name);
    writeFileSync(join(repo.checkout, ".gitattributes"), "*.txt text eol=crlf\n");
    git(repo.checkout, "add", ".gitattributes");
    git(repo.checkout, "commit", "-qm", "crlf text");
    git(repo.checkout, "push", "-q", "origin", `HEAD:task/${name}`);
    // Let Git write every text file under the attribute, as any fresh checkout of this branch
    // would. A file left with its older LF bytes would correctly hold: Restore writes CRLF.
    for (const name of ["tracked.txt", "gone.txt"]) {
      rmSync(join(repo.checkout, name));
      git(repo.checkout, "checkout", "--", name);
    }
    assert.equal(readFileSync(join(repo.checkout, "tracked.txt"), "utf8"), "original\r\n");
    return repo;
  };
  const clean = crlf("crlf-clean");
  const cleanEpisode = endedEpisode(clean.repo, clean.checkout);
  const changed = crlf("crlf-changed");
  writeFileSync(join(changed.checkout, "new-untracked.txt"), "brand new\r\n");
  const changedEpisode = endedEpisode(changed.repo, changed.checkout);
  const access: RecoveryReadAccess = async r => ({ ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => true, release: () => {} });
  const { w } = worker({ readAccess: access });
  await w.tick();
  assert.equal(recoveryViews(cleanEpisode.episodeId)[0]!.state, "no-changes", JSON.stringify(recoveryViews(cleanEpisode.episodeId)));
  const proof = recoveryEvidence(cleanEpisode.episodeId, clean.repo, cleanEpisode.generation)!;
  assert.equal(proof.kind, "empty");
  // A later line-ending-only edit leaves Git's tree unchanged but makes the proof ineligible.
  const scratch = tempDir("recovery-recheck-");
  assert.equal(recoveryEvidenceMatches(proof, await readSourceState(clean.checkout, scratch, "same")), true);
  writeFileSync(join(clean.checkout, "tracked.txt"), "original\n");
  assert.equal(recoveryEvidenceMatches(proof, await readSourceState(clean.checkout, scratch, "edited")), false);

  const [view] = recoveryViews(changedEpisode.episodeId);
  assert.equal(view!.state, "saved", JSON.stringify(view));
  const destination = join(realpathSync(tempDir("recovery-dest-")), "restored");
  const restored = await w.restore(view!.itemId!, destination);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  for (const name of ["tracked.txt", "new-untracked.txt"]) {
    assert.deepEqual(readFileSync(join(destination, name)), readFileSync(join(changed.checkout, name)), name);
  }
});

test("an executable-bit-only edit that core.filemode=false hides is preserved, and an unchanged checkout still proves clean", async () => {
  isolate();
  const ignoringModes = (name: string, committedExecutable: boolean) => {
    const repo = recoveryRepo(name);
    if (committedExecutable) {
      chmodSync(join(repo.checkout, "tool.sh"), 0o755);
      git(repo.checkout, "add", "tool.sh");
      git(repo.checkout, "commit", "-qm", "executable tool");
      git(repo.checkout, "push", "-q", "origin", `HEAD:task/${name}`);
    }
    // The repository ignores the executable bit, as on a volume that cannot store it reliably.
    git(repo.repo, "config", "core.filemode", "false");
    return repo;
  };
  const added = ignoringModes("mode-added", false);
  chmodSync(join(added.checkout, "tool.sh"), 0o755);
  const removed = ignoringModes("mode-removed", true);
  chmodSync(join(removed.checkout, "tool.sh"), 0o644);
  const unchanged = ignoringModes("mode-unchanged", true);
  for (const repo of [added, removed, unchanged]) {
    // Git treats every one of these checkouts as clean.
    assert.equal(git(repo.checkout, "status", "--porcelain=v1", "--untracked-files=all"), "", repo.checkout);
  }
  const episodes = [added, removed, unchanged].map(repo => endedEpisode(repo.repo, repo.checkout));
  const access: RecoveryReadAccess = async r => ({ ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => true, release: () => {} });
  const { w } = worker({ readAccess: access });
  await w.tick();
  assert.equal(recoveryViews(episodes[2]!.episodeId)[0]!.state, "no-changes");
  // A chmod-only edit after the clean proof makes it ineligible for Phase 3's return.
  const proof = recoveryEvidence(episodes[2]!.episodeId, unchanged.repo, episodes[2]!.generation)!;
  const scratch = tempDir("recovery-recheck-");
  assert.equal(recoveryEvidenceMatches(proof, await readSourceState(unchanged.checkout, scratch, "same")), true);
  chmodSync(join(unchanged.checkout, "tool.sh"), 0o644);
  assert.equal(git(unchanged.checkout, "status", "--porcelain=v1"), "");
  assert.equal(recoveryEvidenceMatches(proof, await readSourceState(unchanged.checkout, scratch, "chmod")), false);
  for (const [index, repo] of [added, removed].entries()) {
    const [view] = recoveryViews(episodes[index]!.episodeId);
    assert.equal(view!.state, "saved", `${repo.checkout} ${JSON.stringify(view)}`);
    const destination = join(realpathSync(tempDir("recovery-dest-")), "restored");
    const restored = await w.restore(view!.itemId!, destination);
    assert.equal(restored.ok, true, JSON.stringify(restored));
    const mode = (path: string) => statSync(join(path, "tool.sh")).mode & 0o111;
    assert.equal(mode(destination), mode(repo.checkout), repo.checkout);
    assert.deepEqual(readFileSync(join(destination, "tool.sh")), readFileSync(join(repo.checkout, "tool.sh")));
    // The restored repository records the bit as an unstaged change over the saved index.
    assert.equal(git(destination, "diff", "--summary"), `mode change ${index === 0 ? "100644 => 100755" : "100755 => 100644"} tool.sh`);
  }
});

test("restart and expiry never remove a restore workspace the attempt no longer owns", async t => {
  isolate();
  const repo = recoveryRepo("workspace-owner");
  dirtyEverything(repo.checkout);
  const expected = snapshot(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = realpathSync(tempDir("recovery-dest-"));
  const settled = (id: unknown) => ({ ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(id))! });
  const restart = async () => { closeDb(); await worker({ root, now: () => now }).w.tick(); };
  const notOurs = (path: unknown) => `The restore workspace at ${path} is not the one this attempt created and was left untouched; review or remove it.`;

  await t.test("a workspace replaced before restart is kept and the attempt is blocked, not retried", async () => {
    const journal = await crashAfterReplay(root, item.itemId!, join(parent, "replaced"), () => now);
    const kept = replaceWorkspace(String(journal.private_path));
    await restart();
    const row = settled(journal.id);
    assert.deepEqual([row.state, row.error, row.completed_at], ["blocked", notOurs(journal.private_path), null]);
    assert.deepEqual(treeBytes(String(journal.private_path)), kept);
    assert.equal(existsSync(join(parent, "replaced")), false);
  });

  await t.test("an owned workspace that gained an operator file is kept whole", async () => {
    const journal = await crashAfterReplay(root, item.itemId!, join(parent, "extra-file"), () => now);
    writeFileSync(join(String(journal.private_path), "operator.txt"), "operator bytes\n");
    const kept = treeBytes(String(journal.private_path));
    await restart();
    const row = settled(journal.id);
    assert.equal(row.state, "blocked");
    assert.equal(row.error, `The restore workspace at ${journal.private_path} holds files this attempt cannot prove it created and was left in place; review or remove it.`);
    assert.deepEqual(readdirSync(String(journal.private_path)).sort(), ["checkout", "operator.txt"]);
    assert.deepEqual(treeBytes(String(journal.private_path)), kept);
  });

  await t.test("a workspace whose identity was never journaled is unverifiable and kept", async () => {
    // A crash between creating the workspace and journaling it leaves no proof of ownership.
    const journal = await crashAfterReplay(root, item.itemId!, join(parent, "unjournaled"), () => now);
    openDb().prepare("UPDATE managed_recovery_restores SET workspace_identity=NULL WHERE id=?").run(String(journal.id));
    const kept = treeBytes(String(journal.private_path));
    await restart();
    const row = settled(journal.id);
    assert.deepEqual([row.state, row.error], ["blocked", notOurs(journal.private_path)]);
    assert.deepEqual(treeBytes(String(journal.private_path)), kept);
  });

  await t.test("an untouched workspace is still removed and the attempt resumes to a verified handoff", async () => {
    const journal = await crashAfterReplay(root, item.itemId!, join(parent, "untouched"), () => now);
    await restart();
    const row = settled(journal.id);
    assert.equal(row.state, "completed");
    assert.equal(existsSync(String(row.private_path)), false);
    assert.deepEqual(snapshot(join(parent, "untouched")).files, expected.files);
  });

  await t.test("past expiry a replaced workspace is kept and the attempt is blocked", async () => {
    const journal = await crashAfterReplay(root, item.itemId!, join(parent, "replaced-late"), () => now);
    const owned = await crashAfterReplay(root, item.itemId!, join(parent, "owned-late"), () => now);
    const kept = replaceWorkspace(String(journal.private_path));
    now = Number(item.expiresAt) + 1;
    await restart();
    const row = settled(journal.id);
    assert.deepEqual([row.state, row.error, row.completed_at], ["blocked", notOurs(journal.private_path), null]);
    assert.deepEqual(treeBytes(String(journal.private_path)), kept);
    // An owned, untouched workspace is still cleaned at expiry.
    assert.equal(settled(owned.id).state, "aborted");
    assert.equal(existsSync(String(owned.private_path)), false);
    assert.equal(captures(episode.episodeId)[0]!.state, "expired");
  });
});

test("the cross-filesystem workspace beside the destination is removed only while the attempt owns it", async t => {
  isolate();
  const repo = recoveryRepo("workspace-cross-device");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const other = separateFilesystem(root);
  if (!other) { t.skip("no second writable filesystem on this host"); return; }
  try {
    const parent = realpathSync(other.dir);
    const replaced = await crashAfterReplay(root, item.itemId!, join(parent, "replaced"), () => Date.now());
    const owned = await crashAfterReplay(root, item.itemId!, join(parent, "owned"), () => Date.now());
    for (const journal of [replaced, owned]) assert.equal(dirname(String(journal.private_path)), parent);
    const kept = replaceWorkspace(String(replaced.private_path));
    closeDb();
    await worker({ root }).w.tick();
    const row = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(replaced.id))! };
    assert.equal(row.state, "blocked");
    assert.deepEqual(treeBytes(String(replaced.private_path)), kept);
    assert.equal(existsSync(join(parent, "replaced")), false);
    const done = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(owned.id))! };
    assert.equal(done.state, "completed");
    assert.equal(existsSync(String(owned.private_path)), false);
    assert.deepEqual(readdirSync(parent).filter(name => !name.startsWith(".") || name.startsWith(".mission-control")).sort(),
      [basename(String(replaced.private_path)), "owned"].sort());
  } finally { other.cleanup(); }
});

test("cleanup keeps a restore workspace whose checkout or top level gained operator files, on restart and at expiry", async t => {
  isolate();
  const repo = recoveryRepo("workspace-nested");
  dirtyEverything(repo.checkout);
  const expected = snapshot(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = realpathSync(tempDir("recovery-dest-"));
  const settled = (id: unknown) => ({ ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(id))! });
  const restart = async () => { closeDb(); await worker({ root, now: () => now }).w.tick(); };
  const unproven = (path: unknown) => `The restore workspace at ${path} holds files this attempt cannot prove it created and was left in place; review or remove it.`;
  const crashAfterPromotion = async (label: string) => {
    const destination = join(parent, label);
    const crashed = await worker({ root, now: () => now, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } })
      .w.restore(item.itemId!, destination);
    assert.equal(crashed.ok, false);
    const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.equal(journal.state, "promoting");
    assert.deepEqual(readdirSync(String(journal.private_path)), []);
    return journal;
  };
  /** Write an operator file in the replayed checkout or beside it, and snapshot the workspace. */
  const plant = (journal: Record<string, unknown>, entry: "checkout" | "") => {
    writeFileSync(join(String(journal.private_path), entry, "operator.txt"), `operator bytes in ${entry}\n`);
    return treeBytes(String(journal.private_path));
  };
  const assertKept = (journal: Record<string, unknown>, kept: Record<string, string>, entry: string) => {
    const row = settled(journal.id);
    assert.deepEqual([row.state, row.completed_at], ["blocked", null], String(journal.destination));
    assert.ok(String(row.error).includes(unproven(journal.private_path)), String(row.error));
    assert.deepEqual(treeBytes(String(journal.private_path)), kept);
    assert.equal(readFileSync(join(String(journal.private_path), entry, "operator.txt"), "utf8"), `operator bytes in ${entry}\n`);
  };

  await t.test("restart before expiry blocks instead of retrying or handing off, and keeps the files", async () => {
    const inCheckout = await crashAfterReplay(root, item.itemId!, join(parent, "live-checkout"), () => now);
    const inTop = await crashAfterReplay(root, item.itemId!, join(parent, "live-top"), () => now);
    const promoted = await crashAfterPromotion("live-promoted");
    const untouched = await crashAfterReplay(root, item.itemId!, join(parent, "live-untouched"), () => now);
    const kept = [plant(inCheckout, "checkout"), plant(inTop, ""), plant(promoted, "")];
    await restart();
    assertKept(inCheckout, kept[0]!, "checkout");
    assertKept(inTop, kept[1]!, "");
    assertKept(promoted, kept[2]!, "");
    assert.equal(existsSync(join(parent, "live-checkout")), false);
    // An untouched attempt-owned workspace is still cleaned and the attempt still hands off.
    assert.equal(settled(untouched.id).state, "completed");
    assert.equal(existsSync(String(untouched.private_path)), false);
    assert.deepEqual(snapshot(join(parent, "live-untouched")).files, expected.files);
  });

  await t.test("restart past expiry blocks instead of aborting, and keeps the files", async () => {
    const inCheckout = await crashAfterReplay(root, item.itemId!, join(parent, "late-checkout"), () => now);
    const inTop = await crashAfterReplay(root, item.itemId!, join(parent, "late-top"), () => now);
    const promoted = await crashAfterPromotion("late-promoted");
    const untouched = await crashAfterReplay(root, item.itemId!, join(parent, "late-untouched"), () => now);
    const untouchedPromoted = await crashAfterPromotion("late-untouched-promoted");
    const kept = [plant(inCheckout, "checkout"), plant(inTop, ""), plant(promoted, "")];
    now = Number(item.expiresAt) + 1;
    await restart();
    assertKept(inCheckout, kept[0]!, "checkout");
    assertKept(inTop, kept[1]!, "");
    assertKept(promoted, kept[2]!, "");
    // Untouched attempt-owned workspaces, and an untouched promoted checkout, are still removed.
    for (const journal of [untouched, untouchedPromoted]) {
      assert.equal(settled(journal.id).state, "aborted", String(journal.destination));
      assert.equal(existsSync(String(journal.private_path)), false);
    }
    assert.equal(existsSync(join(parent, "late-untouched-promoted")), false);
    assert.equal(captures(episode.episodeId)[0]!.state, "expired");
  });
});

test("unpublished commits are preserved and restored exactly, even when they net to no change", async t => {
  const access: RecoveryReadAccess = async r => ({ ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => true, release: () => {} });
  /** Capture, then Restore, and require the original commits (oids, messages, order) and states back. */
  const roundTrip = async (repo: ReturnType<typeof recoveryRepo>, base: string) => {
    const before = snapshot(repo.checkout);
    const history = git(repo.checkout, "log", "--format=%H %P %s", `${base}..HEAD`);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const { w } = worker({ readAccess: access });
    await w.tick();
    const [view] = recoveryViews(episode.episodeId);
    assert.equal(view!.state, "saved", JSON.stringify(view));
    assert.equal(view!.baseOid, base);
    assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation)?.kind, "published");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "restored");
    const restored = await w.restore(view!.itemId!, destination);
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(git(destination, "rev-parse", "HEAD"), git(repo.checkout, "rev-parse", "HEAD"));
    // The restored repository is shallow at the base (and any older commit a merged side branch
    // started from); excluding those boundaries gives exactly the source's unpublished history.
    const shallow = readFileSync(join(destination, ".git", "shallow"), "utf8").trim().split("\n");
    assert.ok(shallow.includes(base));
    assert.equal(git(destination, "log", "--format=%H %P %s", "HEAD", "--not", ...shallow), history);
    const after = snapshot(destination);
    assert.deepEqual(after.files, before.files);
    assert.equal(after.index, before.index);
    assert.equal(after.status, before.status);
    return { destination, history };
  };

  await t.test("a tracked origin branch ahead of the default branch is the base", async () => {
    isolate();
    const repo = recoveryRepo("tracked-ahead");
    // The task branch publishes a shared commit that origin's default branch does not have.
    writeFileSync(join(repo.checkout, "published.txt"), "on the tracked branch only\n");
    git(repo.checkout, "add", "published.txt");
    git(repo.checkout, "commit", "-qm", "published to the task branch");
    git(repo.checkout, "push", "-q");
    const published = git(repo.checkout, "rev-parse", "HEAD");
    assert.equal(git(repo.origin, "rev-parse", "main"), repo.base);
    assert.notEqual(published, repo.base);
    dirtyEverything(repo.checkout);
    const { destination } = await roundTrip(repo, published);
    // The unpublished commit sits directly on the tracked branch's commit, which is the base.
    assert.equal(git(destination, "rev-parse", "HEAD^"), published);
    assert.equal(git(destination, "log", "-1", "--format=%s", "HEAD"), "local only");
  });

  await t.test("a tracked branch deleted from origin falls back to origin's default branch", async () => {
    isolate();
    const repo = recoveryRepo("tracked-deleted");
    const branch = "task/tracked-deleted";
    // origin's default branch moves to a shared commit; the task branch publishes one more on top.
    writeFileSync(join(repo.checkout, "shared.txt"), "on origin's default branch\n");
    git(repo.checkout, "add", "shared.txt");
    git(repo.checkout, "commit", "-qm", "shared with main");
    const shared = git(repo.checkout, "rev-parse", "HEAD");
    git(repo.checkout, "push", "-q", "origin", "HEAD:main");
    writeFileSync(join(repo.checkout, "task-only.txt"), "only on the tracked branch\n");
    git(repo.checkout, "add", "task-only.txt");
    git(repo.checkout, "commit", "-qm", "published to the task branch");
    git(repo.checkout, "push", "-q");
    // The tracked branch is deleted on origin; the local tracking configuration stays.
    git(repo.repo, "push", "-q", "origin", "--delete", branch);
    assert.equal(git(repo.checkout, "config", "--get", `branch.${branch}.merge`), `refs/heads/${branch}`);
    assert.equal(git(repo.origin, "for-each-ref", `refs/heads/${branch}`), "");
    assert.notEqual(shared, repo.base);
    dirtyEverything(repo.checkout);
    const { destination } = await roundTrip(repo, shared);
    // The commit the deleted branch had published is unpublished again and comes back with HEAD.
    assert.equal(git(destination, "log", "--format=%s", `${shared}..HEAD`), "local only\npublished to the task branch");
  });

  await t.test("a commit and its revert alone", async () => {
    isolate();
    const repo = recoveryRepo("unpublished-revert");
    writeFileSync(join(repo.checkout, "tracked.txt"), "unpublished edit\n");
    git(repo.checkout, "commit", "-qam", "unpublished");
    git(repo.checkout, "revert", "--no-edit", "HEAD");
    // Every tree equals the published base, but HEAD is two commits ahead: never a clean proof.
    assert.equal(git(repo.checkout, "rev-parse", "HEAD^{tree}"), git(repo.checkout, "rev-parse", `${repo.base}^{tree}`));
    assert.equal(git(repo.checkout, "status", "--porcelain=v1", "--untracked-files=all"), "");
    const { history } = await roundTrip(repo, repo.base);
    assert.deepEqual(history.split("\n").map(line => line.split(" ").slice(2).join(" ")), ['Revert "unpublished"', "unpublished"]);
  });

  await t.test("a commit and its revert beside an unrelated working edit", async () => {
    isolate();
    const repo = recoveryRepo("unpublished-revert-edit");
    writeFileSync(join(repo.checkout, "tracked.txt"), "unpublished edit\n");
    git(repo.checkout, "commit", "-qam", "unpublished");
    git(repo.checkout, "revert", "--no-edit", "HEAD");
    writeFileSync(join(repo.checkout, "bin.dat"), "unrelated working edit\n");
    const { destination, history } = await roundTrip(repo, repo.base);
    assert.equal(history.split("\n").length, 2);
    assert.equal(readFileSync(join(destination, "bin.dat"), "utf8"), "unrelated working edit\n");
  });

  await t.test("a merged side branch that started below the base", async () => {
    isolate();
    const repo = recoveryRepo("unpublished-merge");
    // Publish a second commit so the base has history, then merge a side commit that starts
    // from the base's parent: the item needs that older commit as a second shallow boundary.
    writeFileSync(join(repo.checkout, "published.txt"), "published\n");
    git(repo.checkout, "add", "published.txt");
    git(repo.checkout, "commit", "-qm", "published second");
    git(repo.checkout, "push", "-q", "origin", "HEAD:task/unpublished-merge");
    const base = git(repo.checkout, "rev-parse", "HEAD");
    git(repo.checkout, "switch", "-q", "-c", "side", repo.base);
    writeFileSync(join(repo.checkout, "side.txt"), "side work\n");
    git(repo.checkout, "add", "side.txt");
    git(repo.checkout, "commit", "-qm", "side work");
    git(repo.checkout, "switch", "-q", "task/unpublished-merge");
    git(repo.checkout, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    const { destination, history } = await roundTrip(repo, base);
    assert.equal(history.split("\n").length, 2);
    assert.equal(git(destination, "rev-parse", "HEAD^2^"), repo.base);
    assert.equal(git(destination, "cat-file", "-p", "HEAD^2:side.txt"), "side work");
  });
});
