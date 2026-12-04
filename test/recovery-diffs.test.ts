import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, lstatSync, readlinkSync, statSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, chmodSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { closeDb, getTask, openDb, upsertTask } from "../src/server/db.ts";
import { confirmManagedShutdown } from "../src/server/managed-episodes.ts";
import { managedCleanupMode, managedCleanupPermits, REPORT_ONLY_RECOVERY_HOLD, type ManagedCleanupMode } from "../src/server/managed-cleanup-mode.ts";
import {
  INTENT_TO_ADD, proveReplay, readSourceState, replayRecoveryItem, UNPUBLISHED_SUBMODULE, verifyReplay, withoutCredentials, type ReplayExpectation,
} from "../src/server/recovery/git.ts";
import { recoveryEvidence, recoveryEvidenceMatches, recoveryViews, recoveryViewsFor, RecoveryDiffWorker, type RecoveryStep } from "../src/server/recovery/worker.ts";
import { openRecoveryReadAccess, type RecoveryReadAccess, type RecoveryReadRequest } from "../src/server/recovery/read-access.ts";
import { getWorktreesConfig, setWorktreesConfig } from "../src/server/worktrees/config.ts";
import { dirtyEverything, endedEpisode, git, isolatedReader, recoveryRepo, separateFilesystem, snapshot } from "./helpers/recovery-fixture.ts";

const DAY = 24 * 60 * 60 * 1000;

function worker(access: ConstructorParameters<typeof RecoveryDiffWorker>[0] = {}) {
  const steps: RecoveryStep[] = [];
  const root = access.root ?? tempDir("recovery-root-");
  // Configured unless a test says otherwise, whatever cleanup preview the environment sets.
  const w = new RecoveryDiffWorker({ root, onStep: step => steps.push(step), mode: () => "configured", ...access });
  return { w, steps, root };
}

/** Entries directly under `dir`, or nothing when it does not exist. */
function inventory(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Every file's bytes under `dir`, `.git` included, read without running Git. */
function treeBytes(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = join(rel, entry.name);
    if (entry.isDirectory()) Object.assign(out, treeBytes(dir, path));
    // A link is recorded as a link, so one swapped in for a file with the same bytes is caught.
    else if (entry.isSymbolicLink()) out[path] = `link:${readlinkSync(join(dir, path))}`;
    else out[path] = readFileSync(join(dir, path)).toString("base64");
  }
  return out;
}

/**
 * Whether file mode bits bind this process. One with CAP_DAC_OVERRIDE (usually root) reads and
 * removes through them, so a test that makes a path unreadable or unremovable proves nothing there.
 */
const PERMISSIONS_BIND = (() => {
  const dir = tempDir("recovery-permissions-");
  chmodSync(dir, 0o000);
  try { readdirSync(dir); return false; } catch { return true; } finally { chmodSync(dir, 0o755); }
})();
const NEEDS_PERMISSIONS = PERMISSIONS_BIND ? {} : { skip: "file mode bits do not bind this process (CAP_DAC_OVERRIDE)" };

/** Each test owns the only ended checkouts the worker can see. */
function isolate() {
  openDb().exec("DELETE FROM managed_recovery_restores; DELETE FROM managed_recovery_captures; DELETE FROM managed_episode_checkouts");
}

function captures(episodeId: string) {
  return openDb().prepare("SELECT * FROM managed_recovery_captures WHERE episode_id=? ORDER BY created_at").all(episodeId);
}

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

/** Interrupt a Restore after replay, leaving its journaled private workspace for the next daemon. */
async function crashAfterReplay(root: string, itemId: string, destination: string, now: () => number) {
  const crashed = await worker({ root, now, checkpoint: name => { if (name === "restore:replayed") throw new Error("crash"); } })
    .w.restore(itemId, destination);
  assert.equal(crashed.ok, false);
  const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.equal(journal.state, "restoring");
  assert.equal(existsSync(join(String(journal.private_path), "checkout")), true);
  return journal;
}

/** Put an operator directory, holding one file, where the attempt's workspace was. */
function replaceWorkspace(path: string): Record<string, string> {
  // Keep the original directory alive until its replacement exists, so the filesystem cannot
  // hand the new one the freed inode (ext4 and tmpfs reuse it at once).
  const aside = `${path}.replaced`;
  renameSync(path, aside);
  mkdirSync(path);
  rmSync(aside, { recursive: true, force: true });
  writeFileSync(join(path, "operator.txt"), "operator bytes\n");
  return treeBytes(path);
}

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

test("the worker itself rejects a granted read whose volume, generation or validity does not match", async () => {
  isolate();
  const repo = recoveryRepo("grant-fields");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  // Each case changes one field of an otherwise successful grant, so each comparison is needed.
  const cases = [
    { name: "volume", grant: { volume: join(repo.root, "elsewhere"), generation: episode.generation, valid: true } },
    { name: "generation", grant: { volume: repo.checkout, generation: `${episode.generation}-stale`, valid: true } },
    { name: "validity", grant: { volume: repo.checkout, generation: episode.generation, valid: false } },
  ];
  for (const { name, grant } of cases) {
    const released: string[] = [];
    const access: RecoveryReadAccess = async () => ({ ok: true, path: repo.checkout, volume: grant.volume, generation: grant.generation,
      valid: () => grant.valid, release: () => { released.push(name); } });
    const { w, steps, root } = worker({ readAccess: access });
    await w.tick();
    assert.deepEqual(released, [name], name);
    assert.deepEqual(steps, ["read"], name);
    assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.state, v.reason]),
      [["pending", "The provider's read access does not match this checkout generation."]], name);
    assert.deepEqual(captures(episode.episodeId), [], name);
    assert.deepEqual(inventory(root), [], name);
  }
  // The same grant with every field matching captures.
  const access: RecoveryReadAccess = async r => ({ ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => true, release: () => {} });
  await worker({ readAccess: access }).w.tick();
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "saved");
});

test("capture that is invalidated after admission holds with the reason, leaves no attempt bytes or evidence, and the same worker retries at the deadline", async () => {
  isolate();
  type Case = { name: string; at: string; reason: string; act: (state: { revoke(): void; reportOnly(): void; checkout: string }) => void };
  const cases: Case[] = [
    { name: "revoked-after-read", at: "capture:read", reason: "The provider revoked read access during capture.", act: s => s.revoke() },
    { name: "report-only-after-read", at: "capture:read", reason: REPORT_ONLY_RECOVERY_HOLD, act: s => s.reportOnly() },
    { name: "source-changed-after-build", at: "capture:built", reason: "The checkout changed during capture. Capture will retry.",
      act: s => writeFileSync(join(s.checkout, "late-edit.txt"), "written after the first read\n") },
    { name: "revoked-after-promotion", at: "capture:promoted", reason: "The provider revoked read access during capture.", act: s => s.revoke() },
    { name: "source-changed-after-promotion", at: "capture:promoted", reason: "The checkout changed during capture. Capture will retry.",
      act: s => writeFileSync(join(s.checkout, "late-edit.txt"), "written after the item was promoted\n") },
  ];
  for (const c of cases) {
    isolate();
    const repo = recoveryRepo(c.name);
    dirtyEverything(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    let valid = true;
    let mode: ManagedCleanupMode = "enforce";
    const access: RecoveryReadAccess = async r => ({ ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => valid, release: () => {} });
    let reached = false;
    let now = Date.now();
    const failedAt = now;
    const { w, steps, root } = worker({ readAccess: access, mode: () => mode, now: () => now, checkpoint: name => {
      // Only the first attempt is invalidated; the retry runs against a stable, permitted source.
      if (name !== c.at || reached) return;
      reached = true;
      // The attempt's bytes exist at this point: staged scratch, and after promotion the item.
      const [row] = captures(episode.episodeId);
      assert.equal(existsSync(String(row!.staging_path)), true, c.name);
      if (c.at === "capture:promoted") assert.equal(existsSync(String(row!.item_path)), true, c.name);
      c.act({ revoke: () => { valid = false; }, reportOnly: () => { mode = "report-only"; }, checkout: repo.checkout });
    } });
    await w.tick();
    assert.equal(reached, true, c.name);
    assert.equal(steps.includes("publish"), false, c.name);
    assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.state, v.reason, v.itemId]), [["pending", c.reason, null]], c.name);
    assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null, c.name);
    const rows = captures(episode.episodeId);
    assert.deepEqual(rows.map(r => [r.state, r.cleanup_pending, r.expires_at]), [["failed", 0, null]], c.name);
    assert.equal(existsSync(String(rows[0]!.staging_path)), false, c.name);
    assert.equal(existsSync(String(rows[0]!.item_path)), false, c.name);
    assert.deepEqual(inventory(join(root, "attempts")), [], c.name);
    assert.deepEqual(inventory(join(root, "items")), [], c.name);

    // The condition clears (the late edit stays put as the new stable source). The same worker keeps
    // the retry deadline the failure set: HOLD_RETRY_MS, five minutes after the failed attempt.
    valid = true;
    mode = "enforce";
    const deadline = failedAt + 5 * 60_000;
    const stepsAtFailure = steps.length;
    now = deadline - 1;
    await w.tick();
    assert.equal(steps.length, stepsAtFailure, `${c.name}: no new attempt before the retry deadline`);
    assert.deepEqual(captures(episode.episodeId).map(r => [r.id, r.state]), [[rows[0]!.id, "failed"]], c.name);
    assert.deepEqual(inventory(join(root, "items")), [], c.name);
    now = deadline;
    await w.tick();
    assert.equal(steps.includes("publish"), true, `${c.name}: the same worker retries at the deadline`);
    const retried = captures(episode.episodeId).filter(r => r.state === "published");
    assert.equal(retried.length, 1, c.name);
    assert.notEqual(retried[0]!.id, rows[0]!.id, c.name);
    assert.equal(inventory(join(root, "items")).length, 1, c.name);
    assert.equal(recoveryViews(episode.episodeId)[0]!.state, "saved", c.name);
    const evidence = recoveryEvidence(episode.episodeId, repo.repo, episode.generation);
    assert.equal(evidence?.kind, "published", c.name);
    assert.equal(recoveryEvidenceMatches(evidence!, await readSourceState(repo.checkout, tempDir("recovery-proof-"), "retry")), true, c.name);
  }
});

test("a live restore refuses a second request for its destination, and expiry during it waits for the writer and issues no receipt", async () => {
  isolate();
  const repo = recoveryRepo("live-restore");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const [capture] = captures(episode.episodeId);
  const destination = join(realpathSync(tempDir("recovery-dest-")), "live");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let paused!: () => void;
  const reached = new Promise<void>(resolve => { paused = resolve; });
  // Pause the live restore after replay, before the destination is reserved.
  const { w } = worker({ root, now: () => now, checkpoint: async name => { if (name === "restore:replayed") { paused(); await gate; } } });
  const first = w.restore(item.itemId!, destination);
  // Bounded: a restore that settles before the checkpoint, or never reaches it, fails here.
  const arrival = await Promise.race([reached.then(() => "paused"), first.then(r => `settled before the checkpoint: ${JSON.stringify(r)}`),
    new Promise(resolve => setTimeout(() => resolve("never reached the checkpoint within 60s"), 60_000).unref())]);
  assert.equal(arrival, "paused");
  let swept = false;
  let sweep: Promise<void> = Promise.resolve();
  let attempt: Record<string, unknown> = {};
  try {
    assert.equal(existsSync(destination), false);
    // Bounded: without the conflict check the second request would replay and wait on the same gate.
    const second = await Promise.race([w.restore(item.itemId!, destination),
      new Promise(resolve => setTimeout(() => resolve("still running after 10s"), 10_000).unref())]);
    assert.deepEqual(second, { ok: false, status: 409, error: "A restore to this destination is already running." });
    const attempts = openDb().prepare("SELECT * FROM managed_recovery_restores WHERE capture_id=?").all(String(capture!.id)).map(row => ({ ...row }));
    assert.equal(attempts.length, 1);
    attempt = attempts[0]!;
    assert.equal(attempt.state, "restoring");
    assert.equal(existsSync(join(String(attempt.private_path), "checkout")), true);

    // The exact deadline arrives while the writer is still paused.
    now = Number(item.expiresAt);
    sweep = w.sweepExpired().then(() => { swept = true; });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(swept, false, "the sweep waits for the restore writer");
    assert.equal(captures(episode.episodeId)[0]!.state, "published");
    assert.equal(existsSync(String(capture!.item_path)), true);
  } finally {
    // Never leave the writer paused, even when an assertion above fails.
    release();
  }
  const result = await first;
  await sweep;
  assert.deepEqual(result, { ok: false, status: 409, error: "The recovery link expired before the restore was handed off." });
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(attempt.id))! };
  assert.deepEqual([settled.state, settled.completed_at], ["aborted", null]);
  assert.equal(existsSync(String(attempt.private_path)), false);
  assert.equal(existsSync(destination), false);
  assert.equal(captures(episode.episodeId)[0]!.state, "expired");
  assert.equal(existsSync(String(capture!.item_path)), false);
  assert.deepEqual(recoveryViews(episode.episodeId)[0]!.restores.map(r => r.state), ["aborted"]);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE capture_id=?").get(String(capture!.id))!.n, 1);
});

test("capture admission refuses a checkout whose owned generation changed after the end request", async () => {
  isolate();
  const repo = recoveryRepo("generation-changed");
  dirtyEverything(repo.checkout);
  // Shutdown is verified and no launch receipt is pending: only the generation blocks capture.
  const episode = endedEpisode(repo.repo, repo.checkout);
  const ended = openDb().prepare("SELECT receipt, state FROM managed_episodes WHERE id=?").get(episode.episodeId)!;
  assert.deepEqual([ended.state, ended.receipt], ["ended", null]);
  assert.ok(openDb().prepare("SELECT shutdown_at FROM managed_episode_checkouts WHERE episode_id=?").get(episode.episodeId)!.shutdown_at);
  // The task is dispatched again, so its checkout generation is no longer the one the episode owns.
  upsertTask({ ...getTask(episode.taskId)!, dispatchedAt: Date.now() + 60_000 });
  const calls: unknown[] = [];
  const access: RecoveryReadAccess = async r => { calls.push(r); return { ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => true, release: () => {} }; };
  const { w, steps, root } = worker({ readAccess: access });
  await w.tick();
  assert.deepEqual(calls, []);
  assert.deepEqual(steps, []);
  assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.state, v.reason]),
    [["pending", "The checkout generation changed after the end request. Recovery capture is held."]]);
  assert.deepEqual(captures(episode.episodeId), []);
  assert.deepEqual(inventory(root), []);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
});

test("the deadline arriving during a live restore's final verification issues no receipt", async () => {
  isolate();
  const repo = recoveryRepo("handoff-deadline");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "late-handoff");
  const seen: string[] = [];
  // The handoff passes its opening validity check, then the exact deadline arrives after the
  // final verification and before the receipt is written.
  const { w } = worker({ root, now: () => now, checkpoint: name => {
    seen.push(name);
    if (name === "restore:verified") now = Number(item.expiresAt);
  } });
  const result = await w.restore(item.itemId!, destination);
  assert.deepEqual(seen, ["restore:replayed", "restore:reserved", "restore:exchanged", "restore:exchange-journaled", "restore:promoted", "restore:verified"]);
  assert.deepEqual(result, { ok: false, status: 409, error: "The recovery link expired before the restore was handed off." });
  const [attempt] = openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").all(destination).map(row => ({ ...row }));
  assert.equal(attempt!.completed_at, null);
  assert.equal(attempt!.state, "aborted");
  assert.equal(attempt!.error, "The recovery link expired before the restore was handed off.");
  // Both paths the attempt owned are gone: the promoted checkout and its private workspace.
  assert.equal(existsSync(destination), false);
  assert.equal(existsSync(String(attempt!.private_path)), false);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  assert.equal(recoveryViews(episode.episodeId)[0]!.restores.some(r => r.state === "completed"), false);
});

test("a promoted checkout that cannot be removed at expiry keeps its attempt open and visible until a later sweep removes it", NEEDS_PERMISSIONS, async () => {
  isolate();
  const repo = recoveryRepo("removal-fails");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = realpathSync(tempDir("recovery-dest-"));
  const destination = join(parent, "stuck");
  // The deadline arrives after final verification, and the destination's parent refuses the
  // unlink, so the proven-owned checkout cannot be removed. The private workspace can be.
  const { w } = worker({ root, now: () => now, checkpoint: name => {
    if (name === "restore:verified") { now = Number(item.expiresAt); chmodSync(parent, 0o555); }
  } });
  const message = `The restored checkout at ${destination} could not be removed after the recovery link expired; removal will be retried.`;
  try {
    const result = await w.restore(item.itemId!, destination);
    assert.deepEqual(result, { ok: false, status: 409, error: message });
    const open = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.equal(open.state, "promoting");
    assert.equal(open.completed_at, null);
    assert.equal(open.error, message);
    assert.equal(existsSync(destination), true);
    assert.equal(existsSync(String(open.private_path)), false);
    // Expiry sweeps while removal still fails leave the attempt open and the item in place.
    now = Number(item.expiresAt) + 1;
    await w.tick();
    assert.equal(openDb().prepare("SELECT state FROM managed_recovery_restores WHERE id=?").get(String(open.id))!.state, "promoting");
    assert.equal(captures(episode.episodeId)[0]!.state, "published");
    assert.deepEqual(recoveryViews(episode.episodeId)[0]!.restores.map(r => [r.state, r.error]), [["promoting", message]]);
  } finally { chmodSync(parent, 0o755); }
  // Once the destination can be removed, the next sweep finishes the abort and expires the item.
  await w.tick();
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.equal(settled.state, "aborted");
  assert.equal(settled.completed_at, null);
  assert.equal(existsSync(destination), false);
  assert.equal(captures(episode.episodeId)[0]!.state, "expired");
});

test("a destination the operator creates after admission is refused at reservation and left untouched", async () => {
  isolate();
  const repo = recoveryRepo("occupied-late");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "taken-late");
  const seen: string[] = [];
  // Admission finds the destination absent; the operator creates it while the replay is paused.
  const { w } = worker({ root, checkpoint: name => {
    seen.push(name);
    if (name === "restore:replayed") { mkdirSync(destination); writeFileSync(join(destination, "operator.txt"), "operator bytes\n"); }
  } });
  const result = await w.restore(item.itemId!, destination);
  assert.deepEqual(seen, ["restore:replayed"]);
  assert.deepEqual(result, { ok: false, status: 409, error: "The destination is occupied." });
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.equal(attempt.completed_at, null);
  assert.notEqual(attempt.state, "completed");
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  assert.deepEqual(readdirSync(destination), ["operator.txt"]);
  assert.equal(readFileSync(join(destination, "operator.txt"), "utf8"), "operator bytes\n");
  assert.equal(existsSync(String(attempt.private_path)), false);
});

test("a destination parent redirected into a managed checkout during replay is refused after reservation and leaves the checkout unchanged", async () => {
  isolate();
  const repo = recoveryRepo("parent-redirect");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = join(realpathSync(tempDir("recovery-dest-")), "accepted-parent");
  mkdirSync(parent);
  const destination = join(parent, "redirected");
  const before = { snapshot: snapshot(repo.checkout), entries: readdirSync(repo.checkout).sort(), bytes: treeBytes(repo.checkout) };
  const seen: string[] = [];
  // Admission resolves the real parent. While replay is paused, the accepted parent becomes a
  // symlink into the managed checkout, so the exclusive reservation lands inside it.
  const { w } = worker({ root, checkpoint: name => {
    seen.push(name);
    if (name === "restore:replayed") { rmSync(parent, { recursive: true }); symlinkSync(repo.checkout, parent); }
  } });
  const result = await w.restore(item.itemId!, destination);
  assert.deepEqual(seen, ["restore:replayed"]);
  assert.deepEqual(result, { ok: false, status: 409, error: "The destination path changed during restore. Choose a separate location." });
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.equal(attempt.completed_at, null);
  assert.notEqual(attempt.state, "completed");
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  assert.equal(existsSync(String(attempt.private_path)), false);
  // The managed checkout gained no directory and no file changed.
  assert.equal(existsSync(join(repo.checkout, "redirected")), false);
  assert.deepEqual(readdirSync(repo.checkout).sort(), before.entries);
  assert.deepEqual(treeBytes(repo.checkout), before.bytes);
  assert.deepEqual(snapshot(repo.checkout), before.snapshot);
});

test("an index with unresolved merge stages holds capture without an item or empty proof and keeps the conflict", async () => {
  isolate();
  const repo = recoveryRepo("unmerged-index");
  git(repo.checkout, "checkout", "-q", "-b", "side");
  writeFileSync(join(repo.checkout, "tracked.txt"), "side version\n");
  git(repo.checkout, "commit", "-qam", "side edit");
  git(repo.checkout, "checkout", "-q", `task/unmerged-index`);
  writeFileSync(join(repo.checkout, "tracked.txt"), "task version\n");
  git(repo.checkout, "commit", "-qam", "task edit");
  assert.throws(() => git(repo.checkout, "merge", "-q", "--no-edit", "side"));
  const unmerged = git(repo.checkout, "ls-files", "-u");
  assert.equal(unmerged.split("\n").length, 3);
  const gitDir = git(repo.checkout, "rev-parse", "--absolute-git-dir");
  const index = readFileSync(join(gitDir, "index")).toString("base64");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w, steps, root } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.state, "pending", JSON.stringify(view));
  assert.match(view!.reason!, /^The index cannot be represented: /);
  assert.equal(view!.itemId, null);
  assert.equal(view!.expiresAt, null);
  assert.equal(steps.includes("publish"), false);
  assert.equal(captures(episode.episodeId).some(row => row.state === "published" || row.state === "empty"), false);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  assert.deepEqual(inventory(join(root, "attempts")), []);
  // The source keeps its unresolved stages, byte for byte, and its in-progress merge.
  assert.equal(readFileSync(join(gitDir, "index")).toString("base64"), index);
  assert.equal(git(repo.checkout, "ls-files", "-u"), unmerged);
  assert.equal(existsSync(join(gitDir, "MERGE_HEAD")), true);
});

test("a new nested repository holds capture without an item or empty proof and is left as it was", async () => {
  isolate();
  const repo = recoveryRepo("nested-repo");
  const nested = join(repo.checkout, "vendored");
  mkdirSync(nested);
  execFileSync("git", ["init", "-q", "-b", "main", nested]);
  writeFileSync(join(nested, "inner.txt"), "nested work\n");
  git(nested, "add", "inner.txt");
  git(nested, "commit", "-qm", "nested commit");
  writeFileSync(join(nested, "inner.txt"), "uncommitted nested edit\n");
  const before = { head: git(nested, "rev-parse", "HEAD"), status: git(nested, "status", "--porcelain=v1"), bytes: treeBytes(nested),
    outer: git(repo.checkout, "status", "--porcelain=v1", "--untracked-files=all") };
  assert.equal(before.outer, "?? vendored/");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w, steps, root } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.state, "pending", JSON.stringify(view));
  assert.equal(view!.reason, "A nested repository or changed submodule cannot be represented in a recovery diff.");
  assert.equal(view!.itemId, null);
  assert.equal(view!.expiresAt, null);
  assert.equal(steps.includes("publish"), false);
  assert.equal(captures(episode.episodeId).some(row => row.state === "published" || row.state === "empty"), false);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  assert.deepEqual(inventory(join(root, "attempts")), []);
  // The nested repository keeps its HEAD, its uncommitted edit and every byte, .git included.
  assert.equal(git(nested, "rev-parse", "HEAD"), before.head);
  assert.equal(git(nested, "status", "--porcelain=v1"), before.status);
  assert.deepEqual(treeBytes(nested), before.bytes);
  assert.equal(git(repo.checkout, "status", "--porcelain=v1", "--untracked-files=all"), before.outer);
});

test("the Restore route rejects an unknown item, a relative or parentless destination, and a missing worker without journaling or creating anything", async () => {
  isolate();
  const { Registry } = await import("../src/server/registry.ts");
  const { buildApp } = await import("../src/server/routes.ts");
  const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
  const repo = recoveryRepo("route-validation");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  assert.equal(item.state, "saved");
  const registry = new Registry();
  const app = (recovery?: RecoveryDiffWorker) => buildApp({ registry, tasks: new TaskManager(registry, {}), reviews: {} as never, queues: {} as never, recovery });
  const parent = realpathSync(tempDir("recovery-route-dest-"));
  // A relative destination unique to this run, so a refusal is the only reason it stays absent.
  const relative = `recovery-relative-${process.pid}-${Date.now()}`;
  assert.equal(existsSync(join(process.cwd(), relative)), false);
  const cases: { name: string; recovery?: RecoveryDiffWorker; itemId: string; destination: string; created: string; status: number; error: string }[] = [
    { name: "unknown item", recovery: w, itemId: "no-such-item", destination: join(parent, "unknown"), created: join(parent, "unknown"),
      status: 404, error: "Unknown recovery item" },
    { name: "relative destination", recovery: w, itemId: item.itemId!, destination: `${relative}/restored`, created: join(process.cwd(), relative),
      status: 422, error: "Choose an absolute destination path." },
    { name: "missing parent", recovery: w, itemId: item.itemId!, destination: join(parent, "absent-parent", "restored"), created: join(parent, "absent-parent"),
      status: 422, error: "The destination's parent directory does not exist." },
    { name: "no recovery worker", itemId: item.itemId!, destination: join(parent, "no-worker"), created: join(parent, "no-worker"),
      status: 503, error: "Recovery diffs are unavailable" },
  ];
  for (const c of cases) {
    const response = await app(c.recovery).request(`/api/recovery-items/${encodeURIComponent(c.itemId)}/restore`, {
      method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json" }, body: JSON.stringify({ destination: c.destination }),
    });
    assert.equal(response.status, c.status, c.name);
    assert.deepEqual(await response.json(), { ok: false, error: c.error }, c.name);
    assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores").get()!.n, 0, c.name);
    assert.equal(existsSync(c.created), false, c.name);
  }
  // A browser write from another site, a body larger than the schema allows, and a request while the
  // daemon is stopping are refused before any restore row or directory exists.
  const url = `/api/recovery-items/${encodeURIComponent(item.itemId!)}/restore`;
  const stopped = worker({ root: tempDir("recovery-root-") }).w;
  await stopped.stop();
  const refusals: { name: string; recovery: RecoveryDiffWorker; headers: Record<string, string>; body: string; created: string; status: number; error: string }[] = [
    { name: "text/plain", recovery: w, headers: { "content-type": "text/plain" }, body: JSON.stringify({ destination: join(parent, "plain") }),
      created: join(parent, "plain"), status: 403, error: "forbidden" },
    { name: "cross-site origin", recovery: w, headers: { "content-type": "application/json", origin: "https://attacker.example" },
      body: JSON.stringify({ destination: join(parent, "cross-site") }), created: join(parent, "cross-site"), status: 403, error: "forbidden" },
    { name: "oversized body", recovery: w, headers: { "content-type": "application/json" },
      body: JSON.stringify({ destination: join(parent, "large"), padding: "x".repeat(64 * 1024) }), created: join(parent, "large"),
      status: 413, error: "Restore request is too large" },
    { name: "stopping", recovery: stopped, headers: { "content-type": "application/json" }, body: JSON.stringify({ destination: join(parent, "stopping") }),
      created: join(parent, "stopping"), status: 503, error: "Recovery diffs are stopping; retry after the daemon restarts." },
  ];
  for (const c of refusals) {
    const response = await app(c.recovery).request(url, { method: "POST", headers: { host: "127.0.0.1:7317", ...c.headers }, body: c.body });
    assert.equal(response.status, c.status, c.name);
    assert.deepEqual(await response.json(), { ok: false, error: c.error }, c.name);
    assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores").get()!.n, 0, c.name);
    assert.equal(existsSync(c.created), false, c.name);
  }
  assert.deepEqual(readdirSync(parent), []);
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "saved");
});

test("a repository without an origin remote holds capture with the reason and leaves the work intact", async () => {
  isolate();
  const repo = recoveryRepo("no-origin");
  dirtyEverything(repo.checkout);
  git(repo.repo, "remote", "remove", "origin");
  const before = snapshot(repo.checkout);
  const head = git(repo.checkout, "rev-parse", "HEAD");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w, steps, root } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.state, "pending", JSON.stringify(view));
  assert.equal(view!.reason, "The repository has no origin remote to verify a published base.");
  assert.equal(view!.itemId, null);
  assert.equal(view!.expiresAt, null);
  assert.equal(steps.includes("fetch"), false);
  assert.equal(steps.includes("publish"), false);
  assert.equal(captures(episode.episodeId).some(row => row.state === "published" || row.state === "empty"), false);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  assert.deepEqual(inventory(join(root, "attempts")), []);
  assert.deepEqual(snapshot(repo.checkout), before);
  assert.equal(git(repo.checkout, "rev-parse", "HEAD"), head);
});

test("an unreachable origin holds capture with the verification failure even when a local tracking ref exists", async () => {
  isolate();
  const repo = recoveryRepo("unreachable-origin");
  dirtyEverything(repo.checkout);
  const tracking = git(repo.checkout, "rev-parse", "refs/remotes/origin/task/unreachable-origin");
  git(repo.repo, "remote", "set-url", "origin", join(repo.root, "missing-origin.git"));
  const before = snapshot(repo.checkout);
  const head = git(repo.checkout, "rev-parse", "HEAD");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w, steps, root } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.state, "pending", JSON.stringify(view));
  assert.match(view!.reason!, /^Could not verify origin: /);
  assert.equal(view!.itemId, null);
  assert.equal(view!.baseOid, null);
  assert.equal(view!.expiresAt, null);
  assert.equal(steps.includes("publish"), false);
  assert.equal(captures(episode.episodeId).some(row => row.state === "published" || row.state === "empty"), false);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  assert.deepEqual(inventory(join(root, "attempts")), []);
  // The stale local tracking ref was not used as a base, and the source work is untouched.
  assert.equal(git(repo.checkout, "rev-parse", "refs/remotes/origin/task/unreachable-origin"), tracking);
  assert.deepEqual(snapshot(repo.checkout), before);
  assert.equal(git(repo.checkout, "rev-parse", "HEAD"), head);
});

test("a reachable origin that advertises no default branch holds capture when the checkout has no upstream", async () => {
  isolate();
  const repo = recoveryRepo("no-default-branch", { upstream: false });
  dirtyEverything(repo.checkout);
  // origin answers, but its HEAD names a branch that does not exist, so it advertises no default.
  git(repo.origin, "symbolic-ref", "HEAD", "refs/heads/missing");
  assert.equal(git(repo.checkout, "ls-remote", "--symref", "origin", "HEAD"), "");
  assert.notEqual(git(repo.checkout, "ls-remote", "origin", "refs/heads/main"), "");
  assert.throws(() => git(repo.checkout, "config", "--get", "branch.task/no-default-branch.merge"));
  const before = snapshot(repo.checkout);
  const head = git(repo.checkout, "rev-parse", "HEAD");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w, steps, root } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.state, "pending", JSON.stringify(view));
  assert.equal(view!.reason, "Could not verify origin's default branch.");
  assert.equal(view!.itemId, null);
  assert.equal(view!.baseOid, null);
  assert.equal(view!.expiresAt, null);
  assert.equal(steps.includes("publish"), false);
  assert.equal(captures(episode.episodeId).some(row => row.state === "published" || row.state === "empty"), false);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  assert.deepEqual(inventory(join(root, "attempts")), []);
  assert.deepEqual(snapshot(repo.checkout), before);
  assert.equal(git(repo.checkout, "rev-parse", "HEAD"), head);
});

test("capture holds with the refresh failure when origin answers but every candidate branch fetch fails", async () => {
  isolate();
  const repo = recoveryRepo("refresh-fails");
  const branch = "task/refresh-fails";
  dirtyEverything(repo.checkout);
  // Discovery succeeds and the tracked upstream is the one candidate, but origin no longer has
  // that branch, and origin's HEAD names a missing branch so no default-branch fallback exists.
  git(repo.repo, "push", "-q", "origin", "--delete", branch);
  git(repo.origin, "symbolic-ref", "HEAD", "refs/heads/missing");
  assert.equal(git(repo.checkout, "config", "--get", `branch.${branch}.merge`), `refs/heads/${branch}`);
  assert.equal(git(repo.checkout, "ls-remote", "--symref", "origin", "HEAD"), "");
  assert.equal(git(repo.origin, "for-each-ref", `refs/heads/${branch}`), "");
  const before = snapshot(repo.checkout);
  const head = git(repo.checkout, "rev-parse", "HEAD");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w, steps, root } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.state, "pending", JSON.stringify(view));
  assert.match(view!.reason!, /^Could not refresh the published branch from origin: .*refs\/heads\/task\/refresh-fails/s);
  assert.ok(steps.includes("fetch"));
  assert.equal(view!.itemId, null);
  assert.equal(view!.baseOid, null);
  assert.equal(view!.expiresAt, null);
  assert.equal(steps.includes("publish"), false);
  assert.equal(captures(episode.episodeId).some(row => row.state === "published" || row.state === "empty"), false);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  assert.deepEqual(inventory(join(root, "attempts")), []);
  assert.deepEqual(snapshot(repo.checkout), before);
  assert.equal(git(repo.checkout, "rev-parse", "HEAD"), head);
});

test("a destination the operator occupies while the daemon is down is refused on restart and left byte-for-byte", async () => {
  isolate();
  const repo = recoveryRepo("restart-occupied");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  const now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "taken-while-down");
  // The daemon stops after replay, before it reserved the destination.
  const journal = await crashAfterReplay(root, item.itemId!, destination, () => now);
  assert.equal(journal.reserved_identity, null);
  mkdirSync(destination);
  writeFileSync(join(destination, "operator.txt"), "operator bytes\n");
  const kept = treeBytes(destination);
  closeDb();
  // Restart before expiry.
  const restarted = worker({ root, now: () => now });
  await restarted.w.tick();
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
  assert.equal(settled.state, "failed");
  assert.equal(settled.error, "The destination is occupied.");
  assert.equal(settled.completed_at, null);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  assert.equal(existsSync(String(settled.private_path)), false);
  assert.deepEqual(treeBytes(destination), kept);
  assert.deepEqual(readdirSync(destination), ["operator.txt"]);
  const [restore] = recoveryViews(episode.episodeId, now)[0]!.restores;
  assert.deepEqual([restore!.state, restore!.error], ["failed", "The destination is occupied."]);
  // The attempt is settled; a later tick neither retries it nor touches the operator's files.
  await restarted.w.tick();
  assert.equal(openDb().prepare("SELECT state FROM managed_recovery_restores WHERE id=?").get(String(journal.id))!.state, "failed");
  assert.deepEqual(treeBytes(destination), kept);
});

test("a promoted checkout whose staged index changed before restart verification is blocked and keeps the staged change", async () => {
  isolate();
  const repo = recoveryRepo("resume-index-changed");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "promoted-index");
  const crashed = await worker({ root, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } })
    .w.restore(item.itemId!, destination);
  assert.equal(crashed.ok, false);
  const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.equal(journal.state, "promoting");
  // Only the staged index changes: a new blob is staged for tracked.txt, the file on disk is not touched.
  const working = treeBytes(destination);
  const blob = execFileSync("git", ["-C", destination, "hash-object", "-w", "--stdin"], { input: "operator staged\n", encoding: "utf8" }).trim();
  git(destination, "update-index", "--cacheinfo", `100644,${blob},tracked.txt`);
  const staged = git(destination, "ls-files", "-s", "tracked.txt");
  assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "original\n");
  const files = Object.fromEntries(Object.entries(working).filter(([path]) => !path.startsWith(".git")));
  closeDb();
  await worker({ root }).w.tick();
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
  assert.equal(settled.state, "blocked");
  assert.equal(settled.completed_at, null);
  // The change is caught before Git verification runs: the checkout no longer matches what was promoted.
  assert.equal(settled.error, `The restored checkout at ${destination} changed after it was moved into place and was left untouched; review or remove it.`);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  assert.equal(existsSync(String(settled.private_path)), false);
  // The operator's staged change and the working files are left as they were.
  assert.equal(git(destination, "ls-files", "-s", "tracked.txt"), staged);
  assert.equal(git(destination, "show", ":tracked.txt"), "operator staged");
  assert.deepEqual(Object.fromEntries(Object.entries(treeBytes(destination)).filter(([path]) => !path.startsWith(".git"))), files);
});

test("a promoted checkout whose HEAD moved to a different commit with the same tree is blocked on restart and keeps the operator's HEAD", async () => {
  isolate();
  const repo = recoveryRepo("resume-head-changed");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "promoted-head");
  const crashed = await worker({ root, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } })
    .w.restore(item.itemId!, destination);
  assert.equal(crashed.ok, false);
  const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.equal(journal.state, "promoting");
  // Only HEAD changes: a different commit with the identical tree on the same parent, so the
  // base is still an ancestor and the index and working files are untouched.
  const original = git(destination, "rev-parse", "HEAD");
  const tree = git(destination, "rev-parse", "HEAD^{tree}");
  const rewritten = git(destination, "commit-tree", tree, "-p", "HEAD^", "-m", "operator rewrite");
  git(destination, "update-ref", "HEAD", rewritten);
  assert.notEqual(rewritten, original);
  assert.equal(git(destination, "rev-parse", "HEAD^{tree}"), tree);
  git(destination, "merge-base", "--is-ancestor", item.baseOid!, "HEAD");
  assert.equal(git(destination, "rev-parse", "HEAD"), rewritten);
  const index = git(destination, "ls-files", "-s");
  const status = git(destination, "status", "--porcelain=v1", "--untracked-files=all");
  const files = Object.fromEntries(Object.entries(treeBytes(destination)).filter(([path]) => !path.startsWith(".git/")));
  closeDb();
  await worker({ root }).w.tick();
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
  assert.equal(settled.state, "blocked");
  assert.equal(settled.completed_at, null);
  // The change is caught before Git verification runs: the checkout no longer matches what was promoted.
  assert.equal(settled.error, `The restored checkout at ${destination} changed after it was moved into place and was left untouched; review or remove it.`);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  assert.equal(existsSync(String(settled.private_path)), false);
  // The operator's HEAD, index and checkout contents are left as they were.
  assert.equal(git(destination, "rev-parse", "HEAD"), rewritten);
  assert.equal(git(destination, "ls-files", "-s"), index);
  assert.equal(git(destination, "status", "--porcelain=v1", "--untracked-files=all"), status);
  assert.deepEqual(Object.fromEntries(Object.entries(treeBytes(destination)).filter(([path]) => !path.startsWith(".git/"))), files);
});

test("an operator file added to the interrupted attempt's own reservation keeps it blocked on restart and left byte-for-byte", async () => {
  isolate();
  const repo = recoveryRepo("restart-reserved-nonempty");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  const now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "reserved");
  // The daemon stops after reserving and journaling the destination, before the checkout moves in.
  const crashed = await worker({ root, now: () => now, checkpoint: name => { if (name === "restore:reserved") throw new Error("crash"); } })
    .w.restore(item.itemId!, destination);
  assert.equal(crashed.ok, false);
  const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.equal(journal.state, "promoting");
  const reservation = statSync(destination);
  assert.equal(journal.reserved_identity, `${reservation.dev}:${reservation.ino}`);
  assert.deepEqual(readdirSync(destination), []);
  // While the daemon is down the operator writes into that same reserved directory.
  writeFileSync(join(destination, "operator.txt"), "operator bytes\n");
  const kept = treeBytes(destination);
  closeDb();
  // Restart while the link is still valid.
  const restarted = worker({ root, now: () => now });
  await restarted.w.tick();
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
  assert.equal(settled.state, "blocked");
  assert.equal(settled.error, "The reserved destination is no longer empty and was left untouched.");
  assert.equal(settled.completed_at, null);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  // The directory keeps its identity and the operator's file, byte for byte; the owned workspace is gone.
  const after = statSync(destination);
  assert.equal(`${after.dev}:${after.ino}`, journal.reserved_identity);
  assert.deepEqual(readdirSync(destination), ["operator.txt"]);
  assert.deepEqual(treeBytes(destination), kept);
  assert.equal(existsSync(String(settled.private_path)), false);
  // A later tick leaves the blocked attempt and the operator's file alone.
  await restarted.w.tick();
  assert.equal(openDb().prepare("SELECT state FROM managed_recovery_restores WHERE id=?").get(String(journal.id))!.state, "blocked");
  assert.deepEqual(treeBytes(destination), kept);
});

test("a live restore whose own reservation gains an operator file before promotion refuses to promote and leaves it untouched", async () => {
  isolate();
  const repo = recoveryRepo("live-reserved-nonempty");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "reserved-live");
  const seen: string[] = [];
  let reservedIdentity = "";
  // The same writer pauses after journaling its reservation; the operator writes into it, then the writer continues.
  const { w } = worker({ root, checkpoint: name => {
    seen.push(name);
    if (name !== "restore:reserved") return;
    const journal = openDb().prepare("SELECT state, reserved_identity FROM managed_recovery_restores WHERE destination=?").get(destination)!;
    assert.equal(journal.state, "promoting");
    const reservation = statSync(destination);
    reservedIdentity = `${reservation.dev}:${reservation.ino}`;
    assert.equal(journal.reserved_identity, reservedIdentity);
    assert.deepEqual(readdirSync(destination), []);
    writeFileSync(join(destination, "operator.txt"), "operator bytes\n");
  } });
  const result = await w.restore(item.itemId!, destination);
  // Promotion is refused, so the handoff checkpoints are never reached.
  assert.deepEqual(seen, ["restore:replayed", "restore:reserved"]);
  assert.equal(result.ok, false);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.equal(attempt.error, "The reserved destination is no longer empty.");
  assert.equal(attempt.completed_at, null);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  // The reservation keeps its identity and holds only the operator's file; the private workspace is gone.
  const kept = statSync(destination);
  assert.equal(`${kept.dev}:${kept.ino}`, reservedIdentity);
  assert.deepEqual(readdirSync(destination), ["operator.txt"]);
  assert.equal(readFileSync(join(destination, "operator.txt"), "utf8"), "operator bytes\n");
  assert.equal(existsSync(String(attempt.private_path)), false);
});

test("a live restore whose empty reservation is replaced by a different empty directory before promotion is blocked and leaves the replacement untouched", async () => {
  isolate();
  const repo = recoveryRepo("live-reserved-replaced");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = realpathSync(tempDir("recovery-dest-"));
  const destination = join(parent, "reserved-replaced");
  const aside = join(parent, "original-reservation");
  const seen: string[] = [];
  let reservedIdentity = "";
  let replacementIdentity = "";
  // The same writer pauses after journaling its reservation. The reservation is moved aside, which
  // keeps its inode alive, and a different empty directory takes its place; then the writer continues.
  const { w } = worker({ root, checkpoint: name => {
    seen.push(name);
    if (name !== "restore:reserved") return;
    const journal = openDb().prepare("SELECT reserved_identity FROM managed_recovery_restores WHERE destination=?").get(destination)!;
    const reservation = statSync(destination);
    reservedIdentity = `${reservation.dev}:${reservation.ino}`;
    assert.equal(journal.reserved_identity, reservedIdentity);
    renameSync(destination, aside);
    mkdirSync(destination);
    const replacement = statSync(destination);
    replacementIdentity = `${replacement.dev}:${replacement.ino}`;
    assert.notEqual(replacementIdentity, reservedIdentity);
    assert.deepEqual(readdirSync(destination), []);
  } });
  const result = await w.restore(item.itemId!, destination);
  // Promotion is refused on identity alone: the replacement is empty, so emptiness and rename would both allow it.
  assert.deepEqual(seen, ["restore:replayed", "restore:reserved"]);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.equal(attempt.error, "The destination changed during restore and was left untouched.");
  assert.equal(attempt.completed_at, null);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  // The replacement keeps its identity and stays empty; the moved-aside reservation is not touched either.
  const kept = statSync(destination);
  assert.equal(`${kept.dev}:${kept.ino}`, replacementIdentity);
  assert.deepEqual(readdirSync(destination), []);
  const original = statSync(aside);
  assert.equal(`${original.dev}:${original.ino}`, reservedIdentity);
  assert.deepEqual(readdirSync(aside), []);
  assert.equal(existsSync(String(attempt.private_path)), false);
});

test("a live restore whose promoted checkout is edited before verification is blocked without a receipt and keeps the edit", async () => {
  isolate();
  const repo = recoveryRepo("live-promoted-edited");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = realpathSync(tempDir("recovery-dest-"));
  const destination = join(parent, "promoted-edited");
  const seen: string[] = [];
  let bytes: ReturnType<typeof snapshot> | null = null;
  // The same writer pauses once the checkout is renamed into place. A tracked file is edited there,
  // then the writer continues into verification in the same request: no restart is involved.
  const { w } = worker({ root, checkpoint: name => {
    seen.push(name);
    if (name !== "restore:promoted") return;
    writeFileSync(join(destination, "tracked.txt"), "edited after promotion\n");
    bytes = snapshot(destination);
  } });
  const result = await w.restore(item.itemId!, destination);
  // Verification rejects the edit, so the handoff checkpoint is never reached.
  assert.deepEqual(seen, ["restore:replayed", "restore:reserved", "restore:exchanged", "restore:exchange-journaled", "restore:promoted"]);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.equal(attempt.error, `The restored checkout at ${destination} changed after it was moved into place and was left untouched; review or remove it.`);
  assert.equal(attempt.completed_at, null);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  // The edited checkout stays byte-for-byte, the edit included, and the private workspace is gone.
  assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "edited after promotion\n");
  assert.deepEqual(snapshot(destination), bytes);
  assert.equal(existsSync(String(attempt.private_path)), false);
  const [restore] = recoveryViews(episode.episodeId)[0]!.restores;
  assert.deepEqual([restore!.state, restore!.error], ["blocked", attempt.error]);
});

test("capture reads the checkout through the provider's granted path, not the recorded volume, and Restore reproduces what only that path holds", async () => {
  isolate();
  const repo = recoveryRepo("granted-path");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  // The maintenance reader sees the checkout at a different path from the recorded volume, as a
  // detached copy of the volume with its own repository. The copy then diverges: it gains commits,
  // a staged file and working edits the recorded volume never has, its branch tracks a different
  // published branch, and the volume gains a file the copy lacks. Only a capture that reads the
  // state, verifies the published base and builds from the granted path can reproduce the copy.
  const mount = join(realpathSync(tempDir("recovery-granted-")), "detached");
  execFileSync("cp", ["-Rp", repo.root, mount]);
  const granted = join(mount, "slot");
  git(join(mount, "repo"), "worktree", "repair", granted);
  assert.equal(realpathSync(git(granted, "rev-parse", "--path-format=absolute", "--git-common-dir")), join(mount, "repo", ".git"));
  writeFileSync(join(granted, "granted-commit.txt"), "committed only in the granted view\n");
  git(granted, "add", "granted-commit.txt");
  git(granted, "commit", "-qm", "only in the granted view");
  // The granted view publishes that commit and tracks it, so its published base is that commit.
  // The recorded volume still tracks the task branch at the original base.
  const grantedBase = git(granted, "rev-parse", "HEAD");
  git(granted, "push", "-q", "origin", "HEAD:refs/heads/granted-published");
  git(granted, "config", "branch.task/granted-path.merge", "refs/heads/granted-published");
  assert.equal(git(repo.checkout, "config", "--get", "branch.task/granted-path.merge"), "refs/heads/task/granted-path");
  assert.equal(git(repo.origin, "rev-parse", "refs/heads/task/granted-path"), repo.base);
  writeFileSync(join(granted, "granted-unpublished.txt"), "committed after the granted view's published base\n");
  git(granted, "add", "granted-unpublished.txt");
  git(granted, "commit", "-qm", "unpublished in the granted view");
  writeFileSync(join(granted, "granted-staged.txt"), "staged only in the granted view\n");
  git(granted, "add", "granted-staged.txt");
  writeFileSync(join(granted, "granted-only.txt"), "visible only through the granted path\n");
  writeFileSync(join(granted, "bin.dat"), Buffer.from([4, 0, 4, 255]));
  writeFileSync(join(repo.checkout, "volume-only.txt"), "only at the recorded volume\n");
  assert.notEqual(git(granted, "rev-parse", "HEAD"), git(repo.checkout, "rev-parse", "HEAD"));
  assert.throws(() => git(repo.checkout, "cat-file", "-e", git(granted, "rev-parse", "HEAD")), "the volume lacks the granted commit");
  const grantedState = snapshot(granted);
  const volumeState = snapshot(repo.checkout);
  assert.notDeepEqual(grantedState.files, volumeState.files);
  const requests: RecoveryReadRequest[] = [];
  const access: RecoveryReadAccess = async request => {
    requests.push(request);
    if (request.volume !== repo.checkout || request.generation !== episode.generation)
      return { ok: false, reason: "The isolated reader holds a different checkout generation." };
    return { ok: true, path: granted, volume: request.volume, generation: request.generation, valid: () => true, release: () => {} };
  };
  const { w, steps } = worker({ readAccess: access });
  await w.tick();
  assert.deepEqual(requests.map(r => [r.volume, r.generation]), [[repo.checkout, episode.generation]]);
  assert.deepEqual(steps, ["read", "fetch", "pin", "payload", "publish"], JSON.stringify(captures(episode.episodeId)));
  const [view] = recoveryViews(episode.episodeId);
  assert.equal(view!.state, "saved", JSON.stringify(view));
  // The capture is still recorded against the owned volume, and its base and fingerprint are the
  // granted path's: the volume's tracked branch would have given the original base instead.
  assert.equal(view!.path, repo.checkout);
  assert.notEqual(grantedBase, repo.base);
  assert.equal(view!.baseOid, grantedBase);
  assert.equal(captures(episode.episodeId)[0]!.base_oid, grantedBase);
  const evidence = recoveryEvidence(episode.episodeId, repo.repo, episode.generation)!;
  assert.equal(recoveryEvidenceMatches(evidence, await readSourceState(granted, tempDir("recovery-proof-"), "granted")), true);
  assert.equal(recoveryEvidenceMatches(evidence, await readSourceState(repo.checkout, tempDir("recovery-proof-"), "volume")), false);

  const destination = join(realpathSync(tempDir("recovery-dest-")), "restored");
  const restored = await w.restore(view!.itemId!, destination);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  const after = snapshot(destination);
  assert.deepEqual(after.files, grantedState.files);
  assert.equal(after.headTree, grantedState.headTree);
  assert.equal(after.index, grantedState.index);
  assert.equal(after.status, grantedState.status);
  assert.equal(git(destination, "rev-parse", "HEAD"), git(granted, "rev-parse", "HEAD"));
  assert.equal(git(destination, "log", "-1", "--format=%s"), "unpublished in the granted view");
  // The restored history rests on the granted path's published base, kept as a shallow boundary.
  assert.equal(git(destination, "rev-parse", "HEAD^"), grantedBase);
  assert.equal(readFileSync(join(destination, ".git", "shallow"), "utf8").trim(), grantedBase);
  assert.equal(git(destination, "show", ":granted-staged.txt"), "staged only in the granted view");
  assert.equal(readFileSync(join(destination, "granted-only.txt"), "utf8"), "visible only through the granted path\n");
  assert.equal(existsSync(join(destination, "volume-only.txt")), false);
  // Neither the recorded volume nor the granted view was changed by capture or Restore.
  assert.deepEqual(snapshot(repo.checkout), volumeState);
  assert.deepEqual(snapshot(granted), grantedState);
});

/** Every entry under `dir`, `.git` included, with the stat fields an ownership manifest compares. */
function statManifest(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const path = join(rel, name);
    const s = lstatSync(join(dir, path), { bigint: true });
    out.push(`${path} ${s.ino} ${s.mode} ${s.size} ${s.mtimeNs} ${s.ctimeNs}`);
    if (s.isDirectory()) out.push(...statManifest(dir, path));
  }
  return out;
}

/** A dirty checkout captured into a saved item, on an injectable clock. */
async function savedItem(name: string, clock: () => number = Date.now) {
  isolate();
  const repo = recoveryRepo(name);
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  await worker({ root, now: clock, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const row = captures(episode.episodeId)[0]!;
  assert.equal(row.state, "published");
  return { repo, episode, root, row, item: recoveryViews(episode.episodeId)[0]!, expiresAt: Number(row.expires_at) };
}

test("Restore verification only reads the destination and still rejects a moved HEAD, a staged change or changed working files", async () => {
  const { root, row, item } = await savedItem("verify-read-only");
  const destination = join(realpathSync(tempDir("recovery-dest-")), "verified");
  assert.equal((await worker({ root }).w.restore(item.itemId!, destination)).ok, true);
  const expected: ReplayExpectation = { baseOid: String(row.base_oid), headOid: String(row.head_oid), headTree: String(row.head_tree),
    indexTree: String(row.index_tree), workTree: String(row.work_tree), workBytes: String(row.work_bytes),
    branch: row.branch === null ? null : String(row.branch), originUrl: row.origin_url === null ? null : String(row.origin_url) };
  // Verification writes nothing in the destination: not the index, not an object, not a timestamp.
  const before = statManifest(destination);
  await verifyReplay(destination, tempDir("recovery-verify-"), expected);
  assert.deepEqual(statManifest(destination), before);
  // A file Git ignores is outside the saved tree, as `add -A` sees it, so Git verification alone
  // cannot notice it: the handoff's ownership check is what protects such a file.
  writeFileSync(join(destination, "ignored.log"), "operator notes\n");
  await verifyReplay(destination, tempDir("recovery-verify-"), expected);
  rmSync(join(destination, "ignored.log"));
  const rejects = async (change: () => void, undo: () => void, message: RegExp) => {
    change();
    await assert.rejects(verifyReplay(destination, tempDir("recovery-verify-"), expected), message);
    undo();
    await verifyReplay(destination, tempDir("recovery-verify-"), expected);
  };
  await rejects(() => writeFileSync(join(destination, "operator-new.txt"), "not ignored\n"),
    () => rmSync(join(destination, "operator-new.txt")), /working files did not verify/);
  await rejects(() => writeFileSync(join(destination, "committed.txt"), "edited\n"),
    () => writeFileSync(join(destination, "committed.txt"), "local commit\n"), /working files did not verify/);
  await rejects(() => chmodSync(join(destination, "tool.sh"), 0o644), () => chmodSync(join(destination, "tool.sh"), 0o755), /working files did not verify/);
  const savedIndex = join(tempDir("recovery-index-"), "index");
  copyFileSync(join(destination, ".git", "index"), savedIndex);
  await rejects(() => git(destination, "update-index", "--chmod=+x", "tool.sh"),
    () => copyFileSync(savedIndex, join(destination, ".git", "index")), /restored index did not verify/);
  const head = git(destination, "rev-parse", "HEAD");
  const sameTree = git(destination, "commit-tree", `${head}^{tree}`, "-p", `${head}^`, "-m", "same tree, different commit");
  await rejects(() => git(destination, "update-ref", "HEAD", sameTree), () => git(destination, "update-ref", "HEAD", head), /commit content did not verify/);
});

test("an ignored file the operator adds after promotion survives the deadline arriving before handoff, live and after restart", async () => {
  let now = Date.now();
  const { root, item, expiresAt } = await savedItem("ignored-after-promotion", () => now);
  const parent = realpathSync(tempDir("recovery-dest-"));
  const blocked = (destination: string) => `The restored checkout at ${destination} changed after it was moved into place and was left untouched; review or remove it.`;

  // Live: the operator writes an ignored file into the promoted checkout. Verification alone
  // would pass, and the deadline is set to arrive the moment verification finishes.
  const live = join(parent, "live");
  const seen: string[] = [];
  let liveBytes: ReturnType<typeof snapshot> | null = null;
  const result = await worker({ root, now: () => now, checkpoint: name => {
    seen.push(name);
    if (name === "restore:promoted") { writeFileSync(join(live, "ignored.log"), "operator notes\n"); liveBytes = snapshot(live); }
    if (name === "restore:verified") now = expiresAt + 1;
  } }).w.restore(item.itemId!, live);
  assert.deepEqual(seen, ["restore:replayed", "restore:reserved", "restore:exchanged", "restore:exchange-journaled", "restore:promoted"]);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(live)! };
  assert.deepEqual(result, { ok: false, status: 409, error: blocked(live) });
  assert.deepEqual([attempt.state, attempt.error, attempt.completed_at], ["blocked", blocked(live), null]);
  assert.equal(readFileSync(join(live, "ignored.log"), "utf8"), "operator notes\n");
  assert.deepEqual(snapshot(live), liveBytes);
  assert.equal(existsSync(String(attempt.private_path)), false);

  // After restart: the file is written while the daemon is down, and the deadline again arrives
  // as soon as verification would finish.
  now = Date.now();
  const resumed = join(parent, "resumed");
  const crashed = await worker({ root, now: () => now, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } })
    .w.restore(item.itemId!, resumed);
  assert.equal(crashed.ok, false);
  writeFileSync(join(resumed, "ignored.log"), "written while the daemon was down\n");
  const resumedBytes = snapshot(resumed);
  closeDb();
  const restartSeen: string[] = [];
  const restarted = worker({ root, now: () => now, checkpoint: name => { restartSeen.push(name); if (name === "restore:verified") now = expiresAt + 1; } });
  await restarted.w.tick();
  assert.deepEqual(restartSeen, []);
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(resumed)! };
  assert.deepEqual([settled.state, settled.error, settled.completed_at], ["blocked", blocked(resumed), null]);
  assert.equal(existsSync(String(settled.private_path)), false);
  // The deadline passing later removes the item but never the kept checkout or the operator's file.
  now = expiresAt + 1;
  await restarted.w.tick();
  for (const [destination, bytes, text] of [[live, liveBytes, "operator notes\n"], [resumed, resumedBytes, "written while the daemon was down\n"]] as const) {
    assert.equal(readFileSync(join(destination, "ignored.log"), "utf8"), text);
    assert.deepEqual(snapshot(destination), bytes);
  }
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
});

test("a promoted checkout replaced by a copy with the same Git state is never handed off, live or after restart", async t => {
  const { root, item } = await savedItem("replaced-after-promotion");
  const parent = realpathSync(tempDir("recovery-dest-"));
  const changed = "The destination changed during restore and was left untouched.";
  // The promoted directory is moved aside and an exact copy (same commits, index and files) takes its path.
  const replace = (destination: string) => {
    const aside = `${destination}-aside`;
    renameSync(destination, aside);
    execFileSync("cp", ["-Rp", aside, destination]);
    const s = statSync(destination);
    return { aside, identity: `${s.dev}:${s.ino}`, bytes: snapshot(destination), asideBytes: snapshot(aside) };
  };
  const kept = (destination: string, swap: ReturnType<typeof replace>) => {
    const s = statSync(destination);
    assert.equal(`${s.dev}:${s.ino}`, swap.identity);
    assert.deepEqual(snapshot(destination), swap.bytes);
    assert.deepEqual(snapshot(swap.aside), swap.asideBytes);
  };
  for (const at of ["restore:promoted", "restore:verified"]) {
    await t.test(`live, replaced at ${at}`, async () => {
      const destination = join(parent, `live-${at.split(":")[1]}`);
      let swap: ReturnType<typeof replace> | null = null;
      let reservedAfterRename: unknown;
      const result = await worker({ root, checkpoint: name => {
        if (name !== at) return;
        // The rename freed the reservation's inode, and ext4 and tmpfs hand it straight to the copy
        // made next. The journal must no longer name it, or the copy would pass for the reservation.
        reservedAfterRename = openDb().prepare("SELECT reserved_identity FROM managed_recovery_restores WHERE destination=?").get(destination)!.reserved_identity;
        swap = replace(destination);
      } }).w.restore(item.itemId!, destination);
      const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
      assert.equal(reservedAfterRename, null);
      assert.deepEqual(result, { ok: false, status: 409, error: changed });
      assert.deepEqual([attempt.state, attempt.error, attempt.completed_at], ["blocked", changed, null]);
      kept(destination, swap!);
      assert.equal(existsSync(String(attempt.private_path)), false);
    });
  }
  await t.test("after restart, replaced during the resumed verification", async () => {
    const destination = join(parent, "resumed");
    const crashed = await worker({ root, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } }).w.restore(item.itemId!, destination);
    assert.equal(crashed.ok, false);
    closeDb();
    let swap: ReturnType<typeof replace> | null = null;
    await worker({ root, checkpoint: name => { if (name === "restore:verified") swap = replace(destination); } }).w.tick();
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual([attempt.state, attempt.error, attempt.completed_at], ["blocked", changed, null]);
    kept(destination, swap!);
    assert.equal(existsSync(String(attempt.private_path)), false);
  });
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
});

test("a cross-filesystem workspace whose parent became a link into a managed checkout is refused before replay writes anything there", async t => {
  const { repo, root, item } = await savedItem("workspace-parent-swapped");
  const other = separateFilesystem(root);
  if (!other) { t.skip("no second writable filesystem on this host"); return; }
  try {
    const parent = join(realpathSync(other.dir), "restore-parent");
    mkdirSync(parent);
    const destination = join(parent, "restored");
    const crashed = await worker({ root, checkpoint: name => { if (name === "restore:replayed") throw new Error("crash"); } }).w.restore(item.itemId!, destination);
    assert.equal(crashed.ok, false);
    const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.equal(journal.state, "restoring");
    assert.equal(dirname(String(journal.private_path)), parent);
    // While the daemon is down the parent is moved aside and replaced by a link into the managed checkout.
    renameSync(parent, `${parent}-aside`);
    symlinkSync(repo.checkout, parent);
    const checkoutBefore = snapshot(repo.checkout);
    const entriesBefore = readdirSync(repo.checkout).sort();
    closeDb();
    const seen: string[] = [];
    await worker({ root, checkpoint: name => {
      seen.push(name);
      assert.deepEqual(readdirSync(repo.checkout).filter(n => n.startsWith(".mission-control")), [], "no workspace inside the managed checkout");
    } }).w.tick();
    assert.deepEqual(seen, []);
    const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
    assert.deepEqual([settled.state, settled.error, settled.completed_at], ["failed", "The destination path changed during restore. Choose a separate location.", null]);
    assert.deepEqual(readdirSync(repo.checkout).sort(), entriesBefore);
    assert.deepEqual(snapshot(repo.checkout), checkoutBefore);
  } finally { other.cleanup(); }
});

test("capture publishes nothing when the owned generation changes while a matching grant is outstanding, during capture, or at publication", async t => {
  const changed = "The checkout generation changed after the end request. Recovery capture is held.";
  const redispatch = (taskId: string) => upsertTask({ ...getTask(taskId)!, dispatchedAt: Date.now() + 60_000 });
  const settle = (episodeId: string, root: string) => {
    assert.deepEqual(recoveryViews(episodeId).map(v => [v.state, v.reason, v.itemId]), [["pending", changed, null]]);
    assert.equal(recoveryEvidence(episodeId, String(openDb().prepare("SELECT repo_root FROM managed_episode_checkouts WHERE episode_id=?").get(episodeId)!.repo_root),
      String(openDb().prepare("SELECT generation FROM managed_episode_checkouts WHERE episode_id=?").get(episodeId)!.generation)), null);
    assert.deepEqual(inventory(join(root, "items")), []);
    assert.deepEqual(inventory(join(root, "attempts")), []);
  };
  await t.test("while the matching grant is outstanding", async () => {
    isolate();
    const repo = recoveryRepo("generation-during-grant");
    dirtyEverything(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const access: RecoveryReadAccess = async r => {
      redispatch(episode.taskId);
      return { ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => true, release: () => {} };
    };
    const { w, steps, root } = worker({ readAccess: access });
    await w.tick();
    assert.deepEqual(steps, ["read"]);
    assert.deepEqual(captures(episode.episodeId), []);
    settle(episode.episodeId, root);
  });
  await t.test("during a clean capture, before its empty proof", async () => {
    isolate();
    const repo = recoveryRepo("generation-during-empty");
    const episode = endedEpisode(repo.repo, repo.checkout);
    const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
    const { w, root } = worker({ readAccess: reader.access, checkpoint: name => { if (name === "capture:read") redispatch(episode.taskId); } });
    await w.tick();
    assert.deepEqual(captures(episode.episodeId).map(r => [r.state, r.reason]), [["failed", changed]]);
    settle(episode.episodeId, root);
  });
  await t.test("at the publication boundary of a saved item", async () => {
    isolate();
    const repo = recoveryRepo("generation-at-publish");
    dirtyEverything(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
    const steps: RecoveryStep[] = [];
    // The last moment before the publish transaction: every earlier check has already passed.
    const { w, root } = worker({ readAccess: reader.access, onStep: step => { steps.push(step); if (step === "publish") redispatch(episode.taskId); } });
    await w.tick();
    assert.deepEqual(steps, ["read", "fetch", "pin", "payload", "publish"]);
    assert.deepEqual(captures(episode.episodeId).map(r => [r.state, r.reason, r.expires_at]), [["failed", changed, null]]);
    settle(episode.episodeId, root);
  });
});

test("promotion is refused, renaming nothing, when the destination parent is redirected or the replayed checkout is replaced before the rename", async t => {
  const unproven = (path: unknown) => `The restore workspace at ${path} holds files this attempt cannot prove it created and was left in place; review or remove it.`;
  await t.test("the destination parent becomes a link to a moved copy of itself", async () => {
    const { root, item } = await savedItem("promote-parent-redirected");
    const parent = realpathSync(tempDir("recovery-dest-"));
    const moved = `${parent}-moved`;
    const destination = join(parent, "redirected");
    const seen: string[] = [];
    let workspace = "";
    const { w } = worker({ root, checkpoint: name => {
      seen.push(name);
      if (name !== "restore:reserved") return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      // The same path still names an empty reservation, but now through a link.
      renameSync(parent, moved);
      symlinkSync(moved, parent);
    } });
    const result = await w.restore(item.itemId!, destination);
    assert.deepEqual(seen, ["restore:replayed", "restore:reserved"]);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.equal(attempt.state, "blocked");
    assert.ok(String(attempt.error).includes("The destination path changed during restore and was left untouched."), String(attempt.error));
    assert.equal(attempt.completed_at, null);
    // Nothing was renamed: the reservation in the moved parent is still empty, and nothing was removed through the link.
    assert.deepEqual(readdirSync(join(moved, "redirected")), []);
    assert.equal(lstatSync(parent).isSymbolicLink(), true);
    assert.ok(workspace);
    assert.equal(existsSync(join(workspace, "checkout", ".git")), false, "the replayed checkout never left the workspace for the destination");
  });
  await t.test("the replayed checkout is replaced by a copy inside the workspace", async () => {
    const { root, item } = await savedItem("promote-source-replaced");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "replaced-source");
    const seen: string[] = [];
    let workspace = "";
    let copied: Record<string, string> = {};
    const { w } = worker({ root, checkpoint: name => {
      seen.push(name);
      if (name !== "restore:reserved") return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      const checkout = join(workspace, "checkout");
      renameSync(checkout, `${checkout}.aside`);
      execFileSync("cp", ["-Rp", `${checkout}.aside`, checkout]);
      rmSync(`${checkout}.aside`, { recursive: true, force: true });
      copied = treeBytes(workspace);
    } });
    const result = await w.restore(item.itemId!, destination);
    assert.deepEqual(seen, ["restore:replayed", "restore:reserved"]);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.equal(attempt.state, "blocked");
    assert.ok(String(attempt.error).includes(unproven(workspace)), String(attempt.error));
    assert.equal(attempt.completed_at, null);
    // The copy was never promoted, and the workspace holding it is kept byte-for-byte.
    assert.equal(existsSync(join(destination, ".git")), false);
    assert.deepEqual(treeBytes(workspace), copied);
  });
});

test("a file the operator adds to the restore workspace while the writer pauses after replay is never adopted or removed", async () => {
  const { root, item } = await savedItem("workspace-paused-operator");
  const destination = join(realpathSync(tempDir("recovery-dest-")), "paused-operator");
  const seen: string[] = [];
  let workspace = "";
  let kept: Record<string, string> = {};
  const { w } = worker({ root, checkpoint: name => {
    seen.push(name);
    if (name !== "restore:replayed") return;
    workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
    writeFileSync(join(workspace, "operator.txt"), "operator bytes\n");
    kept = treeBytes(workspace);
  } });
  const result = await w.restore(item.itemId!, destination);
  assert.deepEqual(seen, ["restore:replayed"]);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} holds files this attempt cannot prove it created`), String(attempt.error));
  assert.equal(existsSync(destination), false, "no reservation is made");
  assert.deepEqual(treeBytes(workspace), kept);
  // A later sweep and a restart leave it as it is.
  await w.tick();
  closeDb();
  await worker({ root }).w.tick();
  assert.deepEqual(treeBytes(workspace), kept);
  assert.equal(readFileSync(join(workspace, "operator.txt"), "utf8"), "operator bytes\n");
});

test("a file the operator adds while a failed expiry removal is stopped part way is never journaled and survives later sweeps", NEEDS_PERMISSIONS, async () => {
  isolate();
  const repo = recoveryRepo("removal-adopts");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const parent = realpathSync(tempDir("recovery-dest-"));
  const destination = join(parent, "adopted");
  const failed: string[] = [];
  // The deadline arrives after final verification and the parent refuses the unlink, so removal
  // empties the checkout but cannot remove it. The operator writes into it at that moment.
  const { w } = worker({ root, now: () => now,
    checkpoint: name => { if (name === "restore:verified") { now = Number(item.expiresAt); chmodSync(parent, 0o555); } },
    hook: name => { if (name === "restore:removal-failed") { failed.push(name); writeFileSync(join(destination, "operator.txt"), "operator bytes\n"); } } });
  const message = `The restored checkout at ${destination} changed while it was being removed and was left untouched; review or remove it.`;
  try {
    const result = await w.restore(item.itemId!, destination);
    assert.deepEqual(failed, ["restore:removal-failed"]);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.equal(attempt.state, "blocked");
    assert.ok(String(attempt.error).includes(message), String(attempt.error));
    assert.equal(attempt.completed_at, null);
  } finally { chmodSync(parent, 0o755); }
  // Once removal could succeed, later sweeps and a restart still leave the operator's file.
  now = Number(item.expiresAt) + 1;
  await w.tick();
  closeDb();
  await worker({ root, now: () => now }).w.tick();
  assert.deepEqual(readdirSync(destination), ["operator.txt"]);
  assert.equal(readFileSync(join(destination, "operator.txt"), "utf8"), "operator bytes\n");
  assert.equal(openDb().prepare("SELECT state FROM managed_recovery_restores WHERE destination=?").get(destination)!.state, "blocked");
});

test("capture reads nothing once cleanup mode or the grant stops permitting it, even when that happens before the grant arrives or before a reread", NEEDS_PERMISSIONS, async t => {
  await t.test("report-only is switched on while the grant request is pending", async () => {
    isolate();
    const repo = recoveryRepo("report-only-pending-grant");
    dirtyEverything(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
    let mode: ManagedCleanupMode = "enforce";
    const { w, steps, root } = worker({ mode: () => mode, readAccess: async request => { mode = "report-only"; return reader.access(request); } });
    await w.tick();
    assert.deepEqual(steps, ["read"]);
    assert.deepEqual(captures(episode.episodeId), []);
    assert.deepEqual(inventory(join(root, "attempts")), []);
    assert.deepEqual(inventory(join(root, "items")), []);
    assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.state, v.reason]), [["pending", REPORT_ONLY_RECOVERY_HOLD]]);
  });
  await t.test("the grant is revoked, and the source made unreadable, before the fingerprint reread", async () => {
    isolate();
    const repo = recoveryRepo("revoked-before-reread");
    dirtyEverything(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    let valid = true;
    const access: RecoveryReadAccess = async r => ({ ok: true, path: r.volume, volume: r.volume, generation: r.generation,
      valid: () => valid, release: () => { chmodSync(repo.checkout, 0o755); } });
    const { w, root } = worker({ readAccess: access, onStep: step => {
      if (step !== "payload") return;
      valid = false;
      chmodSync(repo.checkout, 0o000);
    } });
    try { await w.tick(); } finally { chmodSync(repo.checkout, 0o755); }
    const reason = "The provider revoked read access during capture.";
    assert.deepEqual(captures(episode.episodeId).map(r => [r.state, r.reason]), [["failed", reason]]);
    assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.state, v.reason, v.itemId]), [["pending", reason, null]]);
    assert.deepEqual(inventory(join(root, "items")), []);
  });
});

test("configured Git filters never run during capture, and Restore reproduces the raw working bytes", async () => {
  isolate();
  const repo = recoveryRepo("filters-off");
  dirtyEverything(repo.checkout);
  const markers = tempDir("recovery-filter-markers-");
  const marker = (name: string) => join(markers, name);
  // A clean filter that would both leave a marker and rewrite what Git stores, and a long-running
  // process driver that would leave its own marker. Both are configured after setup.
  writeFileSync(join(repo.checkout, ".gitattributes"), "*.txt filter=marker\n");
  git(repo.checkout, "config", "filter.marker.clean", `touch '${marker("clean")}'; sed s/brand/FILTERED/`);
  git(repo.checkout, "config", "filter.marker.smudge", `touch '${marker("smudge")}'; cat`);
  git(repo.checkout, "config", "filter.marker.process", `sh -c "touch '${marker("process")}'"`);
  writeFileSync(join(repo.checkout, "new-untracked.txt"), "brand new, raw bytes\n");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { root } = worker();
  const { w } = worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  assert.deepEqual(captures(episode.episodeId).map(r => r.state), ["published"], JSON.stringify(recoveryViews(episode.episodeId)));
  assert.deepEqual(inventory(markers), [], "no filter driver ran during capture");
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "filters-off");
  const result = await worker({ root }).w.restore(item.itemId!, destination);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(inventory(markers), [], "no filter driver ran during restore");
  assert.equal(readFileSync(join(destination, "new-untracked.txt"), "utf8"), "brand new, raw bytes\n");
  assert.equal(readFileSync(join(destination, ".gitattributes"), "utf8"), "*.txt filter=marker\n");
});

test("a relative origin is resolved against the source checkout before capture fetches it and before Restore records it", async () => {
  isolate();
  const repo = recoveryRepo("relative-origin");
  dirtyEverything(repo.checkout);
  // Relative to the checkout's top level, where Git resolves it; meaningless anywhere else.
  git(repo.checkout, "remote", "set-url", "origin", "../origin.git");
  assert.equal(git(repo.checkout, "ls-remote", "--heads", "origin", "main").split("\t")[0], repo.base);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { root } = worker();
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const [row] = captures(episode.episodeId);
  assert.equal(row!.state, "published", JSON.stringify(recoveryViews(episode.episodeId)));
  assert.equal(realpathSync(String(row!.origin_url)), realpathSync(repo.origin));
  const destination = join(realpathSync(tempDir("recovery-dest-")), "relative-origin");
  const result = await worker({ root }).w.restore(recoveryViews(episode.episodeId)[0]!.itemId!, destination);
  assert.equal(result.ok, true, JSON.stringify(result));
  const restored = git(destination, "remote", "get-url", "origin");
  assert.equal(realpathSync(restored), realpathSync(repo.origin));
  assert.equal(git(destination, "ls-remote", "--heads", "origin", "main").split("\t")[0], repo.base);
});

test("a relative origin through a link resolves the link before its `..`, as Git does", async () => {
  isolate();
  const repo = recoveryRepo("relative-origin-link");
  dirtyEverything(repo.checkout);
  // `link` points two levels down, so `../link/../origin.git` is `deep/origin.git` to Git and
  // `origin.git` (a different repository) to a lexical resolve.
  const deep = join(repo.root, "deep", "dir");
  mkdirSync(deep, { recursive: true });
  execFileSync("git", ["clone", "-q", "--bare", repo.origin, join(repo.root, "deep", "origin.git")]);
  symlinkSync(deep, join(repo.root, "link"));
  git(repo.checkout, "remote", "set-url", "origin", "../link/../origin.git");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { root } = worker();
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const [row] = captures(episode.episodeId);
  assert.equal(row!.state, "published", JSON.stringify(recoveryViews(episode.episodeId)));
  assert.equal(realpathSync(String(row!.origin_url)), realpathSync(join(repo.root, "deep", "origin.git")));
});

test("credentials in an origin URL are never stored or written to a restored checkout", () => {
  assert.equal(withoutCredentials("https://user:secret@example.com/team/repo.git"), "https://example.com/team/repo.git");
  assert.equal(withoutCredentials("https://ghp_token@example.com/team/repo.git"), "https://example.com/team/repo.git");
  assert.equal(withoutCredentials("HTTP://user:secret@example.com:8080/repo"), "HTTP://example.com:8080/repo");
  assert.equal(withoutCredentials("ssh://git:secret@example.com/repo.git"), "ssh://git@example.com/repo.git");
  assert.equal(withoutCredentials("ssh://git@example.com/repo.git"), "ssh://git@example.com/repo.git");
  assert.equal(withoutCredentials("git@example.com:team/repo.git"), "git@example.com:team/repo.git");
  assert.equal(withoutCredentials("https://example.com/a@b/repo.git"), "https://example.com/a@b/repo.git");
  assert.equal(withoutCredentials("/srv/git/repo.git"), "/srv/git/repo.git");
});

/** A checkout whose base records a submodule at `vendor/lib`, cloned from its own bare remote. */
function submoduleRepo(name: string) {
  const repo = recoveryRepo(name);
  const source = tempDir("recovery-sub-src-");
  git(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "lib.txt"), "library\n");
  git(source, "add", "-A"); git(source, "commit", "-qm", "lib");
  const subOrigin = join(tempDir("recovery-sub-origin-"), "lib.git");
  execFileSync("git", ["clone", "-q", "--bare", source, subOrigin]);
  git(repo.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin, "vendor/lib");
  git(repo.repo, "commit", "-qm", "add submodule");
  git(repo.repo, "push", "-q", "origin", "main");
  git(repo.checkout, "merge", "-q", "--ff-only", "main");
  git(repo.checkout, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
  git(repo.checkout, "push", "-q", "origin", `HEAD:task/${name}`);
  return { ...repo, lib: join(repo.checkout, "vendor", "lib") };
}

test("a submodule commit made only locally holds capture until it is on the submodule's remote", async () => {
  isolate();
  const repo = submoduleRepo("submodule-unpublished");
  // A commit inside the submodule, recorded by an unpublished commit in the checkout: the
  // submodule is clean, and the item would carry only the gitlink.
  writeFileSync(join(repo.lib, "lib.txt"), "local submodule work\n");
  git(repo.lib, "commit", "-qam", "local only");
  git(repo.checkout, "add", "vendor/lib");
  git(repo.checkout, "commit", "-qm", "bump submodule");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
  await worker({ readAccess: reader.access }).w.tick();
  assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.state, v.reason]), [["pending", UNPUBLISHED_SUBMODULE]]);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  // Once the submodule commit is on its remote, the gitlink is enough and capture publishes.
  git(repo.lib, "push", "-q", "origin", "HEAD:main");
  await worker({ readAccess: reader.access }).w.tick();
  assert.equal(recoveryViews(episode.episodeId)[0]!.state, "saved", JSON.stringify(recoveryViews(episode.episodeId)));
});

test("a local-only submodule commit recorded only by an intermediate unpublished commit holds capture", async () => {
  isolate();
  const repo = submoduleRepo("submodule-intermediate");
  const published = git(repo.lib, "rev-parse", "HEAD");
  // One unpublished commit records a local-only submodule commit; the next puts the published one
  // back, so HEAD, the index and the working files all match the base's gitlink.
  writeFileSync(join(repo.lib, "lib.txt"), "local submodule work\n");
  git(repo.lib, "commit", "-qam", "local only");
  git(repo.checkout, "add", "vendor/lib");
  git(repo.checkout, "commit", "-qm", "bump submodule");
  git(repo.lib, "checkout", "-q", published);
  git(repo.checkout, "add", "vendor/lib");
  git(repo.checkout, "commit", "-qm", "restore submodule");
  const episode = endedEpisode(repo.repo, repo.checkout);
  await worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  assert.deepEqual(recoveryViews(episode.episodeId).map(v => [v.state, v.reason]), [["pending", UNPUBLISHED_SUBMODULE]]);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
});

test("history reads recovery views for many episodes at once, exactly as it reads each alone", async () => {
  isolate();
  const saved = recoveryRepo("views-batch-saved");
  dirtyEverything(saved.checkout);
  const savedEpisode = endedEpisode(saved.repo, saved.checkout);
  const clean = recoveryRepo("views-batch-clean");
  const cleanEpisode = endedEpisode(clean.repo, clean.checkout);
  const root = tempDir("recovery-root-");
  for (const [repo, episode] of [[saved, savedEpisode], [clean, cleanEpisode]] as const) {
    await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  }
  const destination = join(realpathSync(tempDir("recovery-dest-")), "batched");
  assert.equal((await worker({ root }).w.restore(recoveryViews(savedEpisode.episodeId)[0]!.itemId!, destination)).ok, true);
  const now = Date.now();
  const ids = [savedEpisode.episodeId, cleanEpisode.episodeId, "no-such-episode"];
  const batched = recoveryViewsFor(ids, now);
  assert.deepEqual([...batched.keys()], ids);
  for (const id of ids) assert.deepEqual(batched.get(id), recoveryViews(id, now), id);
  assert.deepEqual(batched.get(savedEpisode.episodeId)!.map(v => [v.state, v.restores.map(r => r.state)]), [["saved", ["completed"]]]);
  assert.deepEqual(batched.get(cleanEpisode.episodeId)!.map(v => v.state), ["no-changes"]);
  assert.deepEqual(batched.get("no-such-episode"), []);
});

test("restart never removes an empty reservation through a destination parent that was moved and linked back", async () => {
  const { root, item } = await savedItem("restart-reservation-redirected");
  const parent = realpathSync(tempDir("recovery-dest-"));
  const moved = `${parent}-moved`;
  const destination = join(parent, "reserved");
  const crashed = await worker({ root, checkpoint: name => { if (name === "restore:reserved") throw new Error("crash"); } }).w.restore(item.itemId!, destination);
  assert.equal(crashed.ok, false);
  const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.equal(journal.state, "promoting");
  // While the daemon is down the operator moves the parent and links the old path to it. The
  // reservation keeps its inode, so only the resolved path shows the change.
  renameSync(parent, moved);
  symlinkSync(moved, parent);
  const reservation = statSync(join(moved, "reserved"));
  assert.equal(journal.reserved_identity, `${reservation.dev}:${reservation.ino}`);
  closeDb();
  await worker({ root }).w.tick();
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
  assert.equal(settled.state, "blocked");
  assert.ok(String(settled.error).includes("The destination path changed during restore and was left untouched."), String(settled.error));
  assert.equal(settled.completed_at, null);
  assert.deepEqual(readdirSync(join(moved, "reserved")), [], "the reservation is left where it was moved");
  assert.equal(lstatSync(parent).isSymbolicLink(), true);
});

test("a file the operator adds inside the replayed checkout during replay is never journaled, so cleanup keeps it", async t => {
  for (const [label, plant] of [
    ["git-note", (checkout: string) => writeFileSync(join(checkout, ".git", "operator-note.txt"), "operator bytes\n")],
    ["empty-dir", (checkout: string) => mkdirSync(join(checkout, "operator-dir"))],
  ] as const) {
    await t.test(label, async () => {
      const { root, item } = await savedItem(`replay-provenance-${label}`);
      const destination = join(realpathSync(tempDir("recovery-dest-")), label);
      const seen: string[] = [];
      let workspace = "";
      let kept: string[] = [];
      // The replay has written everything but the worker has not read the workspace yet.
      const { w } = worker({ root, checkpoint: name => { seen.push(name); }, hook: name => {
        seen.push(name);
        if (name !== "restore:replay-written") return;
        workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
        plant(join(workspace, "checkout"));
        kept = statManifest(workspace);
      } });
      const result = await w.restore(item.itemId!, destination);
      assert.deepEqual(seen.filter(name => name !== "restore:replaying"), ["restore:workspace-created", "restore:workspace-ready", "restore:replay-written"]);
      const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
      assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
      assert.equal(attempt.state, "blocked");
      assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} holds files this attempt cannot prove it created`), String(attempt.error));
      // The journal still holds only the empty workspace the attempt created, nothing the replay wrote.
      assert.equal(attempt.workspace_manifest, createHash("sha256").update("").digest("hex"));
      assert.equal(existsSync(destination), false);
      // Expiry and a restart leave the workspace exactly as it was.
      await worker({ root, now: () => Number(item.expiresAt) + 1 }).w.tick();
      closeDb();
      await worker({ root, now: () => Number(item.expiresAt) + 1 }).w.tick();
      assert.deepEqual(statManifest(workspace), kept);
    });
  }
});

test("promotion through a parent linked away in the instant before the exchange is undone, keeping the checkout and the reservation", async () => {
  let now = Date.now();
  const { root, item } = await savedItem("rename-redirected", () => now);
  const parent = realpathSync(tempDir("recovery-dest-"));
  const moved = `${parent}-moved`;
  const destination = join(parent, "renamed");
  const seen: string[] = [];
  let workspace = "";
  const { w } = worker({ root, now: () => now, checkpoint: name => { seen.push(name); }, hook: name => {
    if (name !== "restore:renaming") return;
    workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
    renameSync(parent, moved);
    symlinkSync(moved, parent);
  } });
  const result = await w.restore(item.itemId!, destination);
  assert.deepEqual(seen, ["restore:replayed", "restore:reserved"]);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.ok(String(attempt.error).includes("The destination path changed during restore and was left untouched."), String(attempt.error));
  assert.equal(attempt.completed_at, null);
  // The exchange followed the link and was undone: the reservation is back, empty, in the moved
  // parent, and the replayed checkout is back in the workspace, which is kept.
  assert.deepEqual(readdirSync(join(moved, "renamed")), []);
  assert.equal(readFileSync(join(workspace, "checkout", "new-untracked.txt"), "utf8"), "brand new\n");
  const kept = statManifest(workspace);
  now = Number(item.expiresAt) + 1;
  await w.tick();
  closeDb();
  await worker({ root, now: () => now }).w.tick();
  assert.deepEqual(statManifest(workspace), kept);
  assert.deepEqual(readdirSync(join(moved, "renamed")), []);
});

test("expiry removal of a proven checkout removes only the entries it proved, and keeps a file created while it runs", async () => {
  isolate();
  const repo = recoveryRepo("removal-bound");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "bound");
  // The deadline arrives after final verification. The checkout is proven, then the operator writes
  // into it before removal starts, so a recursive removal would take the new file with it.
  const { w } = worker({ root, now: () => now,
    checkpoint: name => { if (name === "restore:verified") now = Number(item.expiresAt); },
    hook: name => { if (name === "restore:removing") writeFileSync(join(destination, ".git", "operator-note.txt"), "operator bytes\n"); } });
  const result = await w.restore(item.itemId!, destination);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.ok(String(attempt.error).includes(`The restored checkout at ${destination} changed while it was being removed and was left untouched`), String(attempt.error));
  // Every proven entry is gone; only the directories leading to the new file and the file remain.
  assert.deepEqual(readdirSync(destination), [".git"]);
  assert.deepEqual(readdirSync(join(destination, ".git")), ["operator-note.txt"]);
  assert.equal(readFileSync(join(destination, ".git", "operator-note.txt"), "utf8"), "operator bytes\n");
  now = Number(item.expiresAt) + 1;
  await w.tick();
  closeDb();
  await worker({ root, now: () => now }).w.tick();
  assert.equal(readFileSync(join(destination, ".git", "operator-note.txt"), "utf8"), "operator bytes\n");
});

test("history reads recovery state on the worker's clock and reports each saved link's time left on it", async () => {
  let now = Date.now();
  const { episode, w, item } = await (async () => {
    const saved = await savedItem("views-worker-clock", () => now);
    return { ...saved, w: worker({ root: saved.root, now: () => now }).w };
  })();
  now = Number(item.expiresAt) - 90_000;
  assert.deepEqual(w.views(episode.episodeId).map(v => [v.state, v.expiresInMs]), [["saved", 90_000]]);
  // The worker's clock reaches the deadline before the process clock does.
  now = Number(item.expiresAt);
  assert.deepEqual(w.views(episode.episodeId).map(v => [v.state, v.expiresInMs]), [["expired", null]]);
  assert.deepEqual(recoveryViews(episode.episodeId).map(v => v.state), ["saved"]);
});

test("promotion refuses a reservation replaced by another empty directory at the exchange, and keeps that directory", async () => {
  const { root, item } = await savedItem("exchange-replaced-reservation");
  const destination = join(realpathSync(tempDir("recovery-dest-")), "replaced-reservation");
  const seen: string[] = [];
  let workspace = "";
  let replacement = "";
  const { w } = worker({ root, checkpoint: name => { seen.push(name); }, hook: name => {
    if (name !== "restore:renaming") return;
    workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
    // After every check, the reservation is moved aside and a different empty directory takes its path.
    renameSync(destination, `${destination}-ours`);
    mkdirSync(destination);
    const s = statSync(destination);
    replacement = `${s.dev}:${s.ino}`;
  } });
  const result = await w.restore(item.itemId!, destination);
  assert.deepEqual(seen, ["restore:replayed", "restore:reserved"]);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.equal(attempt.completed_at, null);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  // The replacement was exchanged out and straight back: it is the same directory, still empty.
  const s = statSync(destination);
  assert.equal(`${s.dev}:${s.ino}`, replacement);
  assert.deepEqual(readdirSync(destination), []);
  assert.deepEqual(readdirSync(`${destination}-ours`), []);
  assert.equal(readFileSync(join(workspace, "checkout", "new-untracked.txt"), "utf8"), "brand new\n");
});

test("a crash just after the promotion exchange, or just after journaling it, resumes or aborts cleanly", async t => {
  for (const point of ["restore:exchanged", "restore:exchange-journaled"] as const) for (const late of [false, true]) {
    await t.test(`${point}: ${late ? "restart after expiry aborts and removes only the attempt's own files" : "restart before expiry hands off"}`, async () => {
      let now = Date.now();
      const { root, item } = await savedItem(`exchange-crash-${point.slice(8)}-${late ? "late" : "live"}`, () => now);
      const destination = join(realpathSync(tempDir("recovery-dest-")), "exchanged");
      const crashed = await worker({ root, now: () => now, checkpoint: name => { if (name === point) throw new Error("crash"); } })
        .w.restore(item.itemId!, destination);
      assert.equal(crashed.ok, false);
      const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
      // The checkout is in place, and the attempt's own empty reservation sits where it was. Before
      // the journal it is still named; after it, the reservation is unnamed and the swapped workspace
      // is journaled in the same transaction, so a restart proves it either way.
      assert.equal(journal.state, "promoting");
      if (point === "restore:exchanged") assert.notEqual(journal.reserved_identity, null);
      else {
        assert.equal(journal.reserved_identity, null);
        assert.equal(String(journal.workspace_manifest).split("\n").length, 2);
      }
      assert.deepEqual(readdirSync(join(String(journal.private_path), "checkout")), []);
      assert.equal(readFileSync(join(destination, "new-untracked.txt"), "utf8"), "brand new\n");
      if (late) now = Number(item.expiresAt) + 1;
      closeDb();
      await worker({ root, now: () => now }).w.tick();
      const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
      assert.equal(settled.state, late ? "aborted" : "completed", String(settled.error));
      assert.equal(existsSync(String(journal.private_path)), false);
      assert.equal(existsSync(destination), !late);
    });
  }
});

test("expiry removal keeps a file the operator rewrites in place after the removal check", async () => {
  isolate();
  const repo = recoveryRepo("removal-rewrite");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "rewritten");
  const { w } = worker({ root, now: () => now,
    checkpoint: name => { if (name === "restore:verified") now = Number(item.expiresAt); },
    // Same path, same inode: only the recorded size and times show the edit.
    hook: name => { if (name === "restore:removing") writeFileSync(join(destination, "tracked.txt"), "operator edit\n"); } });
  const result = await w.restore(item.itemId!, destination);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.ok(String(attempt.error).includes(`The restored checkout at ${destination} changed while it was being removed and was left untouched`), String(attempt.error));
  assert.equal(attempt.completed_at, null);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "operator edit\n");
  now = Number(item.expiresAt) + 1;
  await w.tick();
  closeDb();
  await worker({ root, now: () => now }).w.tick();
  assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "operator edit\n");
});

test("an edit at a path replay writes, made before or while the workspace is proven, is never journaled", async t => {
  const cases: [string, string, (checkout: string) => void][] = [
    ["git-config", "restore:replay-written", checkout => appendFileSync(join(checkout, ".git", "config"), "[operator]\n\tnote = kept\n")],
    ["working-file", "restore:replay-written", checkout => writeFileSync(join(checkout, "tracked.txt"), "operator edit\n")],
    // Same bytes, new times: content proofs pass, so only the second read can show it.
    ["touched-during-proof", "restore:proving", checkout => { const at = new Date(Date.now() + 5000); utimesSync(join(checkout, "tracked.txt"), at, at); }],
  ];
  for (const [label, at, edit] of cases) {
    await t.test(label, async () => {
      const { root, item } = await savedItem(`replay-edit-${label}`);
      const destination = join(realpathSync(tempDir("recovery-dest-")), label);
      let workspace = "";
      let kept: string[] = [];
      const { w } = worker({ root, hook: name => {
        if (name !== at) return;
        workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
        edit(join(workspace, "checkout"));
        kept = statManifest(workspace);
      } });
      const result = await w.restore(item.itemId!, destination);
      const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
      assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
      assert.equal(attempt.state, "blocked");
      assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} holds files this attempt cannot prove it created`), String(attempt.error));
      // The journal still holds only the empty workspace the attempt created.
      assert.equal(attempt.workspace_manifest, createHash("sha256").update("").digest("hex"));
      assert.equal(existsSync(destination), false);
      await worker({ root, now: () => Number(item.expiresAt) + 1 }).w.tick();
      closeDb();
      await worker({ root, now: () => Number(item.expiresAt) + 1 }).w.tick();
      assert.deepEqual(statManifest(workspace), kept);
    });
  }
});

test("a grant revoked or report-only switched while a source Git command runs stops the next source read", NEEDS_PERMISSIONS, async t => {
  for (const kind of ["revoked", "report-only"] as const) {
    await t.test(kind, async () => {
      isolate();
      const repo = recoveryRepo(`mid-helper-${kind}`);
      dirtyEverything(repo.checkout);
      const episode = endedEpisode(repo.repo, repo.checkout);
      let revoked = false;
      let mode: ManagedCleanupMode = "enforce";
      let armed = false;
      const index = git(repo.checkout, "rev-parse", "--path-format=absolute", "--git-path", "index");
      const access: RecoveryReadAccess = async r => ({ ok: true, path: r.volume, volume: r.volume, generation: r.generation,
        valid: () => {
          // The first check made from inside the source reader admits its first Git command (which
          // never reads the index). The change lands while that command runs, and the index becomes
          // unreadable at the same moment, so any later source read fails with a different reason.
          if (!armed && new Error().stack!.includes("readSourceState")) {
            armed = true;
            setImmediate(() => { if (kind === "revoked") revoked = true; else mode = "report-only"; chmodSync(index, 0o000); });
          }
          return !revoked;
        },
        release: () => { chmodSync(index, 0o644); } });
      const { w, root } = worker({ readAccess: access, mode: () => mode });
      try { await w.tick(); } finally { chmodSync(index, 0o644); }
      assert.equal(armed, true);
      const reason = kind === "revoked" ? "The provider revoked read access during capture." : REPORT_ONLY_RECOVERY_HOLD;
      // Held for the change itself, not for a failed read of the now unreadable source.
      assert.deepEqual(captures(episode.episodeId).map(r => [r.state, r.reason]), [["failed", reason]]);
      assert.deepEqual(inventory(join(root, "items")), []);
    });
  }
});

/** The expectation a saved capture row replays against. */
function expectationOf(row: Record<string, unknown>): ReplayExpectation {
  return { baseOid: String(row.base_oid), headOid: String(row.head_oid), headTree: String(row.head_tree),
    indexTree: String(row.index_tree), workTree: String(row.work_tree), workBytes: String(row.work_bytes),
    branch: row.branch === null ? null : String(row.branch), originUrl: row.origin_url === null ? null : String(row.origin_url) };
}

test("a parent swapped after the promotion exchange is never reached by the undo, which keeps the new occupant in place", async () => {
  const { root, item } = await savedItem("exchange-parent-swapped");
  const parent = realpathSync(tempDir("recovery-dest-"));
  const moved = `${parent}-moved`;
  const destination = join(parent, "swapped");
  let workspace = "";
  let occupant = "";
  const { w } = worker({ root, hook: name => {
    if (name !== "restore:exchange-check") return;
    workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
    // The exchange is done. Before it is checked, the parent moves away and an unrelated directory
    // takes its path, with its own occupant where the destination was.
    renameSync(parent, moved);
    mkdirSync(join(parent, "swapped"), { recursive: true });
    writeFileSync(join(parent, "swapped", "operator.txt"), "operator bytes\n");
    const s = statSync(join(parent, "swapped"));
    occupant = `${s.dev}:${s.ino}`;
  } });
  const result = await w.restore(item.itemId!, destination);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.equal(attempt.completed_at, null);
  // The occupant was never moved: same directory, same single file.
  const s = statSync(destination);
  assert.equal(`${s.dev}:${s.ino}`, occupant);
  assert.deepEqual(readdirSync(destination), ["operator.txt"]);
  assert.equal(readFileSync(join(destination, "operator.txt"), "utf8"), "operator bytes\n");
  // The undo went through the held directories: the reservation is back, empty, in the moved
  // parent, and the replayed checkout is back in the workspace.
  assert.deepEqual(readdirSync(join(moved, "swapped")), []);
  assert.equal(readFileSync(join(workspace, "checkout", "new-untracked.txt"), "utf8"), "brand new\n");
});

test("expiry removal keeps a file replaced between its check and its removal, and journals only the remains it validated", NEEDS_PERMISSIONS, async t => {
  const promotedThenExpired = async (name: string) => {
    isolate();
    const repo = recoveryRepo(name);
    dirtyEverything(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const root = tempDir("recovery-root-");
    const clock = { now: Date.now() };
    await worker({ root, now: () => clock.now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
    return { root, clock, item: recoveryViews(episode.episodeId)[0]! };
  };
  await t.test("a file swapped for another after its check is given its name back, never unlinked", async () => {
    const { root, clock, item } = await promotedThenExpired("removal-swap");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "swap");
    const { w } = worker({ root, now: () => clock.now,
      checkpoint: name => { if (name === "restore:verified") clock.now = Number(item.expiresAt); },
      hook: (name, _id, path) => {
        if (name !== "restore:removing-entry" || path !== "tracked.txt") return;
        // A new file (new inode) takes the checked file's path in the instant before removal.
        rmSync(join(destination, "tracked.txt"));
        writeFileSync(join(destination, "tracked.txt"), "operator replacement\n");
      } });
    const result = await w.restore(item.itemId!, destination);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.equal(attempt.state, "blocked");
    assert.ok(String(attempt.error).includes(`The restored checkout at ${destination} changed while it was being removed and was left untouched`), String(attempt.error));
    assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "operator replacement\n");
    assert.deepEqual(readdirSync(destination).filter(entry => entry.startsWith(".mission-control-removing-")), []);
    clock.now = Number(item.expiresAt) + 1;
    await w.tick();
    closeDb();
    await worker({ root, now: () => clock.now }).w.tick();
    assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), "operator replacement\n");
  });
  await t.test("a file arriving after the remains are validated is not in the retry journal and survives the retry", async () => {
    const { root, clock, item } = await promotedThenExpired("removal-validated");
    const parent = realpathSync(tempDir("recovery-dest-"));
    const destination = join(parent, "validated");
    const checked: string[] = [];
    // The parent refuses the final rmdir, so removal stops with an empty, proven checkout. The
    // operator writes into it right after that read is validated, before it is journaled.
    const { w } = worker({ root, now: () => clock.now,
      checkpoint: name => { if (name === "restore:verified") { clock.now = Number(item.expiresAt); chmodSync(parent, 0o555); } },
      hook: name => { if (name === "restore:removal-checked") { checked.push(name); writeFileSync(join(destination, "operator.txt"), "operator bytes\n"); } } });
    try {
      await w.restore(item.itemId!, destination);
      assert.deepEqual(checked, ["restore:removal-checked"]);
      const open = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
      assert.equal(open.state, "promoting");
      assert.equal(open.promoted_manifest, createHash("sha256").update("").digest("hex"), "the validated, empty remains");
    } finally { chmodSync(parent, 0o755); }
    clock.now = Number(item.expiresAt) + 1;
    await w.tick();
    closeDb();
    await worker({ root, now: () => clock.now }).w.tick();
    assert.deepEqual(readdirSync(destination), ["operator.txt"]);
    assert.equal(readFileSync(join(destination, "operator.txt"), "utf8"), "operator bytes\n");
    assert.equal(openDb().prepare("SELECT state FROM managed_recovery_restores WHERE destination=?").get(destination)!.state, "blocked");
  });
});

test("replay keeps its private indexes out of the workspace, and an object added to the replayed store is never adopted", async t => {
  await t.test("a valid loose object added after replay blocks the workspace and is kept", async () => {
    const { root, item } = await savedItem("replay-added-object");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "added-object");
    let workspace = "";
    let top: string[] = [];
    let kept: string[] = [];
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:replay-written") return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      top = readdirSync(workspace);
      execFileSync("git", ["-C", join(workspace, "checkout"), "hash-object", "-w", "--stdin"], { input: "operator object\n" });
      kept = statManifest(workspace);
    } });
    const result = await w.restore(item.itemId!, destination);
    assert.deepEqual(top, ["checkout"], "replay wrote nothing beside the checkout");
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.equal(attempt.state, "blocked");
    assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} holds files this attempt cannot prove it created`), String(attempt.error));
    assert.equal(attempt.workspace_manifest, createHash("sha256").update("").digest("hex"));
    assert.equal(existsSync(destination), false);
    await worker({ root, now: () => Number(item.expiresAt) + 1 }).w.tick();
    assert.deepEqual(statManifest(workspace), kept);
  });
  await t.test("a working file swapped for an identical copy after replay is not the file replay wrote", async () => {
    const { root, item } = await savedItem("replay-identical-copy");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "identical-copy");
    let workspace = "";
    let kept: string[] = [];
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:replay-written") return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      // Same bytes and mode at the same path, so every content proof passes; only its identity differs.
      const file = join(workspace, "checkout", "tracked.txt");
      copyFileSync(file, `${file}.copy`);
      renameSync(`${file}.copy`, file);
      kept = statManifest(workspace);
    } });
    const result = await w.restore(item.itemId!, destination);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.equal(attempt.state, "blocked");
    assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} holds files this attempt cannot prove it created`), String(attempt.error));
    assert.equal(attempt.workspace_manifest, createHash("sha256").update("").digest("hex"));
    await worker({ root, now: () => Number(item.expiresAt) + 1 }).w.tick();
    assert.deepEqual(statManifest(workspace), kept);
  });
  await t.test("the replay proof rejects an object store holding an extra object or a second copy of one", async () => {
    const { row } = await savedItem("replay-object-proof");
    const expected = expectationOf(row);
    const replay = async () => {
      const dest = join(tempDir("recovery-replay-"), "checkout");
      mkdirSync(dest);
      const record = await replayRecoveryItem(String(row.item_path), dest, tempDir("recovery-replay-tmp-"), expected, "proof");
      await proveReplay(String(row.item_path), dest, tempDir("recovery-prove-"), expected, "proof", record);
      return { dest, record };
    };
    const extra = await replay();
    execFileSync("git", ["-C", extra.dest, "hash-object", "-w", "--stdin"], { input: "operator object\n" });
    await assert.rejects(proveReplay(String(row.item_path), extra.dest, tempDir("recovery-prove-"), expected, "proof", extra.record),
      /holds files the replay did not write/);
    // The same object stored twice: a valid pack holding one object the store already has.
    const duplicate = await replay();
    execFileSync("git", ["-C", duplicate.dest, "pack-objects", "-q", join(duplicate.dest, ".git", "objects", "pack", "pack")], { input: `${expected.headOid}\n` });
    await assert.rejects(proveReplay(String(row.item_path), duplicate.dest, tempDir("recovery-prove-"), expected, "proof", duplicate.record),
      /holds files the replay did not write/);
  });
});

test("every Git command that can read the source checkout or its object store runs only after the read guard passes", async t => {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  for (const dirty of [true, false]) {
    await t.test(dirty ? "a recovery item" : "an empty proof", async () => {
      isolate();
      const repo = recoveryRepo(dirty ? "guard-every-item" : "guard-every-empty");
      if (dirty) dirtyEverything(repo.checkout);
      const episode = endedEpisode(repo.repo, repo.checkout);
      const bin = tempDir("recovery-git-wrapper-");
      const log = join(bin, "calls.log");
      writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s|%s\\n' "$*" "$GIT_ALTERNATE_OBJECT_DIRECTORIES" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
      const inner = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access;
      const access: RecoveryReadAccess = async request => {
        const grant = await inner(request);
        return grant.ok ? { ...grant, valid: () => { appendFileSync(log, "guard\n"); return grant.valid(); } } : grant;
      };
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;
      try { await worker({ readAccess: access }).w.tick(); } finally { process.env.PATH = path; }
      assert.equal(captures(episode.episodeId)[0]!.state, dirty ? "published" : "empty");
      const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
      // A command reads the source when it names the checkout or its repository, borrows the
      // source's objects through the environment, or runs in a scratch repository whose alternates
      // point there (the published-base fetch and the byte probe). Creating one reads nothing.
      const reads = (call: string) => {
        const [args, alternates] = call.split("|") as [string, string];
        if (/(^| )init /.test(args)) return false;
        if (/bytes-probe /.test(args) && / config /.test(args)) return false;
        return args.includes(repo.checkout) || args.includes(repo.repo) || alternates.includes(repo.repo)
          || /fetch\.git /.test(args) || /bytes-probe /.test(args);
      };
      const unguarded = calls.flatMap((call, i) => call !== "guard" && reads(call) && calls[i - 1] !== "guard" ? [call] : []);
      assert.ok(calls.filter(call => call !== "guard" && reads(call)).length > 5, calls.join("\n"));
      assert.deepEqual(unguarded, []);
    });
  }
});

test("an intent-to-add entry holds capture with its reason instead of restoring the file untracked", async () => {
  isolate();
  const repo = recoveryRepo("intent-to-add");
  dirtyEverything(repo.checkout);
  writeFileSync(join(repo.checkout, "intended.txt"), "added with -N\n");
  git(repo.checkout, "add", "-N", "intended.txt");
  const episode = endedEpisode(repo.repo, repo.checkout);
  const { w, root, steps } = worker({ readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access });
  await w.tick();
  assert.deepEqual(captures(episode.episodeId).map(r => [r.state, r.reason]), [["failed", INTENT_TO_ADD]]);
  assert.deepEqual(steps, ["read"]);
  assert.deepEqual([...inventory(join(root, "attempts")), ...inventory(join(root, "items"))], []);
  assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation), null);
  // The entry and the file are left exactly as they were.
  assert.equal(git(repo.checkout, "diff-files", "--name-only", "--diff-filter=A"), "intended.txt");
  assert.equal(readFileSync(join(repo.checkout, "intended.txt"), "utf8"), "added with -N\n");
});

test("a hold whose message quotes a path containing \"expired\" is settled as that hold, never as expiry", async () => {
  isolate();
  const repo = recoveryRepo("expired-word");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  // The daemon's state, and so the workspace path quoted in ownership holds, contains the word.
  const root = tempDir("recovery-expired-state-");
  await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "kept");
  const crashed = await worker({ root, checkpoint: name => { if (name === "restore:promoted") throw new Error("crash"); } }).w.restore(item.itemId!, destination);
  assert.equal(crashed.ok, false);
  const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.ok(String(journal.private_path).includes("expired"));
  const kept = replaceWorkspace(String(journal.private_path));
  const promoted = treeBytes(destination);
  closeDb();
  await worker({ root }).w.tick();
  const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
  assert.equal(settled.state, "blocked");
  assert.ok(String(settled.error).includes(`The restore workspace at ${journal.private_path} is not the one this attempt created`), String(settled.error));
  assert.ok(String(settled.error).includes(`The checkout at ${destination} was left in place`), String(settled.error));
  // Before expiry, an ownership hold never removes the promoted checkout or the operator's workspace.
  assert.deepEqual(treeBytes(destination), promoted);
  assert.deepEqual(treeBytes(String(journal.private_path)), kept);
});

test("a file put in the displaced reservation while the writer pauses after the exchange is never journaled or removed", async () => {
  let now = Date.now();
  const { root, item } = await savedItem("exchange-pause-operator", () => now);
  const destination = join(realpathSync(tempDir("recovery-dest-")), "paused-exchange");
  let workspace = "";
  const { w } = worker({ root, now: () => now, checkpoint: name => {
    if (name !== "restore:exchanged") return;
    workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
    // The reservation now sits at the workspace's checkout path; the operator writes into it.
    writeFileSync(join(workspace, "checkout", "operator.txt"), "operator bytes\n");
  } });
  const result = await w.restore(item.itemId!, destination);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.equal(attempt.completed_at, null);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
  assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} holds files this attempt cannot prove it created`), String(attempt.error));
  // The post-exchange read holding the operator's file was never journaled: the reservation is
  // still the journaled one, and the workspace journal is still the one written at reservation.
  assert.notEqual(attempt.reserved_identity, null);
  assert.equal(String(attempt.workspace_manifest).split("\n").length, 2);
  assert.equal(readFileSync(join(workspace, "checkout", "operator.txt"), "utf8"), "operator bytes\n");
  now = Number(item.expiresAt) + 1;
  await w.tick();
  closeDb();
  await worker({ root, now: () => now }).w.tick();
  assert.equal(readFileSync(join(workspace, "checkout", "operator.txt"), "utf8"), "operator bytes\n");
});

test("the reservation is removed only while it is the directory the attempt created, after a redirect, at abort and on restart", async t => {
  await t.test("a parent swapped right after reserving leaves the new occupant and removes only the attempt's own reservation", async () => {
    const { root, item } = await savedItem("reserve-parent-swapped");
    const parent = realpathSync(tempDir("recovery-dest-"));
    const moved = `${parent}-moved`;
    const destination = join(parent, "reserved");
    let occupant = "";
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:reserved-unchecked") return;
      renameSync(parent, moved);
      mkdirSync(destination, { recursive: true });
      const s = statSync(destination);
      occupant = `${s.dev}:${s.ino}`;
    } });
    const result = await w.restore(item.itemId!, destination);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.notEqual(attempt.state, "completed");
    assert.equal(attempt.reserved_identity, null, "the operator's directory is never journaled as the reservation");
    const s = statSync(destination);
    assert.equal(`${s.dev}:${s.ino}`, occupant);
    assert.deepEqual(readdirSync(destination), []);
    assert.deepEqual(readdirSync(moved), [], "the attempt's reservation was removed through the held parent");
  });
  for (const late of [false, true]) {
    await t.test(late ? "an abort after expiry keeps a different directory that took the reservation's path" : "a restart before expiry keeps a different directory that took the reservation's path", async () => {
      let now = Date.now();
      const { root, item } = await savedItem(`unreserve-${late ? "late" : "live"}`, () => now);
      const destination = join(realpathSync(tempDir("recovery-dest-")), "swapped-reservation");
      const crashed = await worker({ root, now: () => now, checkpoint: name => { if (name === "restore:reserved") throw new Error("crash"); } })
        .w.restore(item.itemId!, destination);
      assert.equal(crashed.ok, false);
      const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
      assert.notEqual(journal.reserved_identity, null);
      if (late) now = Number(item.expiresAt) + 1;
      let replacement = "";
      closeDb();
      await worker({ root, now: () => now, hook: name => {
        if (name !== "restore:unreserving") return;
        // Checked as the attempt's own reservation; then a different empty directory takes the path.
        renameSync(destination, `${destination}-ours`);
        mkdirSync(destination);
        const s = statSync(destination);
        replacement = `${s.dev}:${s.ino}`;
      } }).w.tick();
      const settled = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE id=?").get(String(journal.id))! };
      assert.equal(settled.state, "blocked", String(settled.error));
      assert.ok(String(settled.error).includes(`The reserved destination is no longer the empty directory this attempt created${late ? "." : " and was left untouched."}`), String(settled.error));
      assert.ok(replacement);
      const s = statSync(destination);
      assert.equal(`${s.dev}:${s.ino}`, replacement);
      assert.deepEqual(readdirSync(dirname(destination)).filter(entry => entry.startsWith(".mission-control-removing-")), []);
    });
  }
});

test("replay's configuration probe never takes over or removes a directory the operator puts in the workspace", async () => {
  const { root, item } = await savedItem("probe-operator");
  const destination = join(realpathSync(tempDir("recovery-dest-")), "probe-operator");
  let workspace = "";
  let kept: Record<string, string> = {};
  const { w } = worker({ root, hook: name => {
    if (name !== "restore:workspace-ready") return;
    workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
    mkdirSync(join(workspace, "config-probe"));
    writeFileSync(join(workspace, "config-probe", "operator.txt"), "operator bytes\n");
    kept = treeBytes(join(workspace, "config-probe"));
  } });
  const result = await w.restore(item.itemId!, destination);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} holds files this attempt cannot prove it created`), String(attempt.error));
  assert.deepEqual(treeBytes(join(workspace, "config-probe")), kept);
  assert.equal(existsSync(join(workspace, "config-probe", ".git")), false, "Git never initialized the operator's directory");
  assert.deepEqual(readdirSync(workspace).filter(entry => entry.startsWith(".config-probe-")), [], "the attempt's own probe was removed");
});

/** Swap the directory at `path` for a new empty one, keeping the old one beside it; returns the new one's identity. */
function swapForEmpty(path: string): string {
  renameSync(path, `${path}-ours`);
  mkdirSync(path);
  const s = statSync(path);
  return `${s.dev}:${s.ino}`;
}

test("cleanup removes only the directory whose ownership it proved, never one that took its path", async t => {
  await t.test("a reservation swapped after the post-exchange check is kept and nothing is handed off", async () => {
    const { root, item } = await savedItem("displaced-swapped");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "displaced-swapped");
    let workspace = "";
    let replacement = "";
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:releasing-reservation") return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      replacement = swapForEmpty(join(workspace, "checkout"));
    } });
    const result = await w.restore(item.itemId!, destination);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.equal(attempt.state, "blocked");
    assert.equal(attempt.completed_at, null);
    assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM managed_recovery_restores WHERE state='completed'").get()!.n, 0);
    const s = statSync(join(workspace, "checkout"));
    assert.equal(`${s.dev}:${s.ino}`, replacement);
  });
  await t.test("a workspace swapped for an empty directory after its proof is kept at release", async () => {
    const { root, item } = await savedItem("workspace-swapped-release");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "workspace-swapped");
    let workspace = "";
    let replacement = "";
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:releasing" || replacement) return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      replacement = swapForEmpty(workspace);
    } });
    const result = await w.restore(item.itemId!, destination);
    assert.equal(result.ok, true);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.equal(attempt.state, "completed");
    assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} holds files this attempt cannot prove it created`), String(attempt.error));
    const s = statSync(workspace);
    assert.equal(`${s.dev}:${s.ino}`, replacement);
  });
});

test("expiry removal keeps a same-size in-place rewrite whose modification time was put back before the move aside", async () => {
  isolate();
  const repo = recoveryRepo("removal-reset-mtime");
  dirtyEverything(repo.checkout);
  const episode = endedEpisode(repo.repo, repo.checkout);
  const root = tempDir("recovery-root-");
  let now = Date.now();
  await worker({ root, now: () => now, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
  const item = recoveryViews(episode.episodeId)[0]!;
  const destination = join(realpathSync(tempDir("recovery-dest-")), "reset-mtime");
  let edited = "";
  const { w } = worker({ root, now: () => now,
    checkpoint: name => { if (name === "restore:verified") now = Number(item.expiresAt); },
    hook: (name, _id, path) => {
      if (name !== "restore:removing-entry" || path !== "tracked.txt") return;
      const file = join(destination, "tracked.txt");
      // Keep the exact (nanosecond) times aside, rewrite the same inode at the same size, and put the
      // times back, so inode, mode, size and modification time all still match.
      const times = join(tempDir("recovery-times-"), "reference");
      writeFileSync(times, "");
      execFileSync("touch", ["-r", file, times]);
      edited = "x".repeat(statSync(file).size);
      writeFileSync(file, edited);
      execFileSync("touch", ["-r", times, file]);
    } });
  const result = await w.restore(item.itemId!, destination);
  const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
  assert.equal(attempt.state, "blocked");
  assert.ok(edited);
  assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), edited);
  now = Number(item.expiresAt) + 1;
  await w.tick();
  closeDb();
  await worker({ root, now: () => now }).w.tick();
  assert.equal(readFileSync(join(destination, "tracked.txt"), "utf8"), edited);
});

test("replay writes only into the checkout it created in the proven workspace", async t => {
  await t.test("a checkout the operator creates before replay is never initialized or written", async () => {
    const { root, item } = await savedItem("replay-preexisting-checkout");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "preexisting");
    let workspace = "";
    let kept: Record<string, string> = {};
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:workspace-ready") return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      mkdirSync(join(workspace, "checkout"));
      writeFileSync(join(workspace, "checkout", "tracked.txt"), "operator bytes\n");
      kept = treeBytes(join(workspace, "checkout"));
    } });
    const result = await w.restore(item.itemId!, destination);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.equal(attempt.state, "blocked");
    assert.deepEqual(treeBytes(join(workspace, "checkout")), kept);
    assert.equal(existsSync(join(workspace, "checkout", ".git")), false);
    assert.deepEqual(readdirSync(workspace).filter(entry => entry.startsWith(".mission-control-")), []);
  });
  await t.test("a checkout swapped for the operator's directory during replay stops the next Git command", async () => {
    const { root, item } = await savedItem("replay-swapped-checkout");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "swapped-checkout");
    let workspace = "";
    let calls = 0;
    let kept: Record<string, string> = {};
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:replaying" || ++calls !== 3) return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      renameSync(join(workspace, "checkout"), join(workspace, "replayed"));
      // The operator's own repository takes the path: an unguarded command would write into it.
      mkdirSync(join(workspace, "checkout"));
      execFileSync("git", ["init", "-q", join(workspace, "checkout")]);
      writeFileSync(join(workspace, "checkout", "tracked.txt"), "operator bytes\n");
      kept = treeBytes(join(workspace, "checkout"));
    } });
    const result = await w.restore(item.itemId!, destination);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.deepEqual(result, { ok: false, status: 409, error: String(attempt.error) });
    assert.equal(attempt.state, "blocked");
    assert.equal(calls, 3);
    assert.deepEqual(treeBytes(join(workspace, "checkout")), kept);
  });
});

test("replay's configuration probes are removed only while two independent probes agree, and an edited probe is kept", async () => {
  const { row } = await savedItem("probe-edited");
  const expected = expectationOf(row);
  const probeRoot = tempDir("recovery-probe-root-");
  const dest = join(tempDir("recovery-replay-"), "checkout");
  mkdirSync(dest);
  let edited = "";
  await assert.rejects(replayRecoveryItem(String(row.item_path), dest, tempDir("recovery-replay-tmp-"), expected, "probe", {
    probeRoot,
    onProbe: probe => {
      if (edited) return;
      edited = probe;
      appendFileSync(join(probe, ".git", "config"), "[operator]\n\tnote = kept\n");
    },
  }), /configuration probes .* hold files replay did not write/);
  assert.ok(readFileSync(join(edited, ".git", "config"), "utf8").includes("note = kept"));
  assert.deepEqual(readdirSync(dest), [], "nothing was written to the checkout");
  // HEAD is a path initialization writes, so its entry passes the ownership check; its content must
  // still be exactly what initialization wrote. An edited HEAD beside an intact config is kept.
  let headEdited = "";
  const headRoot = tempDir("recovery-probe-root-");
  await assert.rejects(replayRecoveryItem(String(row.item_path), dest, tempDir("recovery-replay-tmp-"), expected, "probe", {
    probeRoot: headRoot,
    onProbe: probe => {
      if (headEdited) return;
      headEdited = probe;
      writeFileSync(join(probe, ".git", "HEAD"), "ref: refs/heads/operator-branch\n");
    },
  }), /configuration probes .* hold files replay did not write/);
  assert.equal(readFileSync(join(headEdited, ".git", "HEAD"), "utf8"), "ref: refs/heads/operator-branch\n");
  assert.equal(readdirSync(headRoot).filter(entry => entry.startsWith(".config-probe-")).length, 2, "both probes were kept");
  assert.deepEqual(readdirSync(dest), [], "nothing was written to the checkout");
  // Unedited, the probes go to the given root and are removed.
  const clean = join(tempDir("recovery-replay-"), "checkout");
  mkdirSync(clean);
  await replayRecoveryItem(String(row.item_path), clean, tempDir("recovery-replay-tmp-"), expected, "probe", { probeRoot: tempDir("recovery-probe-root-") });
});

test("replay creates its configuration probes only through the held probe location, never through a link that took its path", async () => {
  const { row } = await savedItem("probe-redirect");
  const expected = expectationOf(row);
  const probeRoot = tempDir("recovery-probe-root-");
  const victim = tempDir("recovery-probe-victim-");
  writeFileSync(join(victim, "operator.txt"), "operator bytes\n");
  const kept = treeBytes(victim);
  const dest = join(tempDir("recovery-replay-"), "checkout");
  mkdirSync(dest);
  let calls = 0;
  await assert.rejects(replayRecoveryItem(String(row.item_path), dest, tempDir("recovery-replay-tmp-"), expected, "probe", {
    probeRoot,
    guard: () => {
      // Before the first probe is written, the probe location is moved and a link to another directory takes its path.
      if (calls++ !== 0) return;
      renameSync(probeRoot, `${probeRoot}-aside`);
      symlinkSync(victim, probeRoot);
    },
  }), /configuration probes/);
  assert.deepEqual(treeBytes(victim), kept, "nothing was created through the link");
  assert.deepEqual(readdirSync(`${probeRoot}-aside`), []);
  assert.deepEqual(readdirSync(dest), [], "nothing was written to the checkout");
});

test("a cross-filesystem workspace redirected before the first probe write receives no probe and no replay", async t => {
  const { repo, root, item } = await savedItem("probe-workspace-redirect");
  const other = separateFilesystem(root);
  if (!other) { t.skip("no second writable filesystem on this host"); return; }
  try {
    const destination = join(realpathSync(other.dir), "redirected");
    const entriesBefore = readdirSync(repo.checkout).sort();
    const checkoutBefore = snapshot(repo.checkout);
    let workspace = "";
    let calls = 0;
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:replaying" || calls++ !== 0) return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      assert.equal(dirname(workspace), dirname(destination), "the workspace is the cross-filesystem sibling");
      // The workspace is moved aside and its path becomes a link into the original checkout.
      renameSync(workspace, `${workspace}-aside`);
      symlinkSync(repo.checkout, workspace);
    } });
    const result = await w.restore(item.itemId!, destination);
    assert.equal(result.ok, false);
    assert.deepEqual(readdirSync(repo.checkout).sort(), entriesBefore, "no probe or checkout in the original checkout");
    assert.deepEqual(snapshot(repo.checkout), checkoutBefore);
    assert.deepEqual(readdirSync(`${workspace}-aside`).filter(entry => entry.startsWith(".config-probe-")), []);
    assert.equal(existsSync(destination), false);
    rmSync(workspace);
  } finally { other.cleanup(); }
});

test("a workspace replaced or written between its creation and its journal is never adopted", async t => {
  await t.test("a directory that took the new workspace's path receives no replay", async () => {
    const { root, item } = await savedItem("workspace-created-replaced");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "replaced");
    let workspace = "";
    let replacement = "";
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:workspace-created") return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      replacement = swapForEmpty(workspace);
    } });
    const result = await w.restore(item.itemId!, destination);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.equal(result.ok, false);
    assert.notEqual(attempt.workspace_identity, replacement, "the journal names the directory creation proved");
    assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} is not the one this attempt created`), String(attempt.error));
    assert.deepEqual(readdirSync(workspace), [], "replay wrote nothing into the replacement");
    const s = statSync(workspace);
    assert.equal(`${s.dev}:${s.ino}`, replacement);
    assert.equal(existsSync(destination), false);
  });
  await t.test("a file put in the new workspace is never journaled, so cleanup keeps it", async () => {
    const { root, item } = await savedItem("workspace-created-written");
    const destination = join(realpathSync(tempDir("recovery-dest-")), "written");
    let workspace = "";
    const { w } = worker({ root, hook: name => {
      if (name !== "restore:workspace-created") return;
      workspace = String(openDb().prepare("SELECT private_path FROM managed_recovery_restores WHERE destination=?").get(destination)!.private_path);
      writeFileSync(join(workspace, "operator.txt"), "operator bytes\n");
    } });
    const result = await w.restore(item.itemId!, destination);
    const attempt = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
    assert.equal(result.ok, false);
    assert.equal(attempt.state, "blocked", String(attempt.error));
    assert.ok(String(attempt.error).includes(`The restore workspace at ${workspace} holds files this attempt cannot prove it created`), String(attempt.error));
    assert.equal(readFileSync(join(workspace, "operator.txt"), "utf8"), "operator bytes\n");
    assert.equal(existsSync(destination), false);
  });
});

test("a SHA-256 repository is captured, proven clean and restored with its original object IDs", async t => {
  await t.test("unfinished work restores with the original commit", async () => {
    isolate();
    const repo = recoveryRepo("sha256", { objectFormat: "sha256" });
    dirtyEverything(repo.checkout);
    const head = git(repo.checkout, "rev-parse", "HEAD");
    assert.equal(head.length, 64);
    const expected = snapshot(repo.checkout);
    const episode = endedEpisode(repo.repo, repo.checkout);
    const root = tempDir("recovery-root-");
    await worker({ root, readAccess: isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo }).access }).w.tick();
    const row = captures(episode.episodeId)[0]!;
    assert.equal(row.state, "published", String(row.reason));
    assert.equal(String(row.head_oid), head);
    const destination = join(realpathSync(tempDir("recovery-dest-")), "sha256");
    const result = await worker({ root }).w.restore(recoveryViews(episode.episodeId)[0]!.itemId!, destination);
    assert.equal(result.ok, true, result.ok ? "" : result.error);
    assert.equal(git(destination, "rev-parse", "--show-object-format"), "sha256");
    assert.equal(git(destination, "rev-parse", "HEAD"), head);
    const restored = snapshot(destination);
    assert.deepEqual(restored.files, expected.files);
    assert.equal(restored.headTree, expected.headTree);
    assert.equal(restored.index, expected.index);
    assert.equal(restored.status, expected.status);
  });
  await t.test("a clean checkout at its published base records the empty proof", async () => {
    isolate();
    const repo = recoveryRepo("sha256-clean", { objectFormat: "sha256" });
    const episode = endedEpisode(repo.repo, repo.checkout);
    const reader = isolatedReader({ volume: repo.checkout, generation: episode.generation, repo: repo.repo });
    const root = tempDir("recovery-root-");
    await worker({ root, readAccess: reader.access }).w.tick();
    closeDb();
    await worker({ root, readAccess: reader.access }).w.tick();
    const row = captures(episode.episodeId)[0]!;
    assert.equal(row.state, "empty", String(row.reason));
    assert.equal(row.base_oid, repo.base);
    assert.equal(recoveryEvidence(episode.episodeId, repo.repo, episode.generation)!.kind, "empty");
  });
});
