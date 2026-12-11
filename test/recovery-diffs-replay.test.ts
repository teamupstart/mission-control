// Recovery submodules, history views, promotion exchange races and replay probes.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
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
  utimesSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { closeDb, openDb } from "../src/server/db.ts";
import { REPORT_ONLY_RECOVERY_HOLD, type ManagedCleanupMode } from "../src/server/managed-cleanup-mode.ts";
import {
  INTENT_TO_ADD,
  proveReplay,
  replayRecoveryItem,
  UNPUBLISHED_SUBMODULE,
  type ReplayExpectation,
} from "../src/server/recovery/git.ts";
import { recoveryEvidence, recoveryViews, recoveryViewsFor } from "../src/server/recovery/worker.ts";
import type { RecoveryReadAccess } from "../src/server/recovery/read-access.ts";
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
  replaceWorkspace,
  statManifest,
  savedItem,
} from "./helpers/recovery-diffs-fixture.ts";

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
