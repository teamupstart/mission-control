// Recovery capture admission, origin refresh, destination refusal and Restore verification.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  statSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { closeDb, getTask, openDb, upsertTask } from "../src/server/db.ts";
import { REPORT_ONLY_RECOVERY_HOLD, type ManagedCleanupMode } from "../src/server/managed-cleanup-mode.ts";
import {
  readSourceState,
  verifyReplay,
  withoutCredentials,
  type ReplayExpectation,
} from "../src/server/recovery/git.ts";
import {
  recoveryEvidence,
  recoveryEvidenceMatches,
  recoveryViews,
  RecoveryDiffWorker,
  type RecoveryStep,
} from "../src/server/recovery/worker.ts";
import type { RecoveryReadAccess, RecoveryReadRequest } from "../src/server/recovery/read-access.ts";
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
  worker,
  inventory,
  treeBytes,
  NEEDS_PERMISSIONS,
  isolate,
  captures,
  crashAfterReplay,
  statManifest,
  savedItem,
} from "./helpers/recovery-diffs-fixture.ts";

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
