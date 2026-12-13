// Worker, inventory and isolation helpers shared by the split recovery-diffs test files.
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  readlinkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { tempDir } from "../temp-root.mjs";
import { openDb } from "../../src/server/db.ts";
import { recoveryViews, RecoveryDiffWorker, type RecoveryStep } from "../../src/server/recovery/worker.ts";
import { dirtyEverything, endedEpisode, isolatedReader, recoveryRepo } from "./recovery-fixture.ts";

export const DAY = 24 * 60 * 60 * 1000;

export function worker(access: ConstructorParameters<typeof RecoveryDiffWorker>[0] = {}) {
  const steps: RecoveryStep[] = [];
  const root = access.root ?? tempDir("recovery-root-");
  // Configured unless a test says otherwise, whatever cleanup preview the environment sets.
  const w = new RecoveryDiffWorker({ root, onStep: step => steps.push(step), mode: () => "configured", ...access });
  return { w, steps, root };
}

/** Entries directly under `dir`, or nothing when it does not exist. */
export function inventory(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Every file's bytes under `dir`, `.git` included, read without running Git. */
export function treeBytes(dir: string, rel = ""): Record<string, string> {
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
export const PERMISSIONS_BIND = (() => {
  const dir = tempDir("recovery-permissions-");
  chmodSync(dir, 0o000);
  try { readdirSync(dir); return false; } catch { return true; } finally { chmodSync(dir, 0o755); }
})();
export const NEEDS_PERMISSIONS = PERMISSIONS_BIND ? {} : { skip: "file mode bits do not bind this process (CAP_DAC_OVERRIDE)" };

/** Each test owns the only ended checkouts the worker can see. */
export function isolate() {
  openDb().exec("DELETE FROM managed_recovery_restores; DELETE FROM managed_recovery_captures; DELETE FROM managed_episode_checkouts");
}

export function captures(episodeId: string) {
  return openDb().prepare("SELECT * FROM managed_recovery_captures WHERE episode_id=? ORDER BY created_at").all(episodeId);
}


/** Interrupt a Restore after replay, leaving its journaled private workspace for the next daemon. */
export async function crashAfterReplay(root: string, itemId: string, destination: string, now: () => number) {
  const crashed = await worker({ root, now, checkpoint: name => { if (name === "restore:replayed") throw new Error("crash"); } })
    .w.restore(itemId, destination);
  assert.equal(crashed.ok, false);
  const journal = { ...openDb().prepare("SELECT * FROM managed_recovery_restores WHERE destination=?").get(destination)! };
  assert.equal(journal.state, "restoring");
  assert.equal(existsSync(join(String(journal.private_path), "checkout")), true);
  return journal;
}

/** Put an operator directory, holding one file, where the attempt's workspace was. */
export function replaceWorkspace(path: string): Record<string, string> {
  // Keep the original directory alive until its replacement exists, so the filesystem cannot
  // hand the new one the freed inode (ext4 and tmpfs reuse it at once).
  const aside = `${path}.replaced`;
  renameSync(path, aside);
  mkdirSync(path);
  rmSync(aside, { recursive: true, force: true });
  writeFileSync(join(path, "operator.txt"), "operator bytes\n");
  return treeBytes(path);
}

/** Every entry under `dir`, `.git` included, with the stat fields an ownership manifest compares. */
export function statManifest(dir: string, rel = ""): string[] {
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
export async function savedItem(name: string, clock: () => number = Date.now) {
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
