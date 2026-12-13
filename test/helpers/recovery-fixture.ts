import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../temp-root.mjs";
import { mkSession, mkTask } from "./session-fixture.ts";
import { bindTaskWorkEpisode, openDb, replaceSessionWorkEpisode, upsertTask } from "../../src/server/db.ts";
import { applyFeatureFlagIntent } from "../../src/server/feature-flags/index.ts";
import { confirmManagedShutdown, endManagedEpisode, managedDeparture, managedEpisode, observeManagedEpisode } from "../../src/server/managed-episodes.ts";
import type { RecoveryReadAccess, RecoveryReadRequest } from "../../src/server/recovery/read-access.ts";
import type { Task } from "../../src/shared/types.ts";

export const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR"]) delete gitEnv[name];

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv }).trim();
}

/**
 * A clone with a local bare origin and one registered linked worktree on a branch that tracks
 * origin, like a pool slot. `main` holds `tracked.txt`, `tool.sh`, `gone.txt` and `bin.dat`.
 */
export function recoveryRepo(name: string, { upstream = true, objectFormat = "sha1" }: { upstream?: boolean; objectFormat?: "sha1" | "sha256" } = {}) {
  const root = tempDir(`recovery-${name}-`);
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const checkout = join(root, "slot");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", `--object-format=${objectFormat}`, origin], { env: gitEnv });
  execFileSync("git", ["init", "-q", "-b", "main", `--object-format=${objectFormat}`, repo], { env: gitEnv });
  writeFileSync(join(repo, "tracked.txt"), "original\n");
  writeFileSync(join(repo, "tool.sh"), "#!/bin/sh\necho hi\n");
  writeFileSync(join(repo, "gone.txt"), "delete me\n");
  writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 255, 0, 10]));
  writeFileSync(join(repo, ".gitignore"), "ignored.log\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-qu", "origin", "main");
  git(repo, "worktree", "add", "-q", "-b", `task/${name}`, checkout, "main");
  if (upstream) git(checkout, "push", "-qu", "origin", `task/${name}`);
  return { root, origin, repo, checkout, base: git(repo, "rev-parse", "HEAD") };
}

/** Local commit, staged-only edit, mode change, deletion, binary change and new files. */
export function dirtyEverything(checkout: string) {
  writeFileSync(join(checkout, "committed.txt"), "local commit\n");
  git(checkout, "add", "committed.txt");
  git(checkout, "commit", "-qm", "local only");
  writeFileSync(join(checkout, "tracked.txt"), "staged version\n");
  git(checkout, "add", "tracked.txt");
  writeFileSync(join(checkout, "tracked.txt"), "original\n");
  chmodSync(join(checkout, "tool.sh"), 0o755);
  git(checkout, "rm", "-q", "gone.txt");
  writeFileSync(join(checkout, "bin.dat"), Buffer.from([9, 0, 8, 0, 7, 255]));
  writeFileSync(join(checkout, "new-untracked.txt"), "brand new\n");
  writeFileSync(join(checkout, "ignored.log"), "never captured\n");
}

/** Everything Git and the filesystem say about a checkout, except ignored files. */
export function snapshot(checkout: string) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(checkout).filter(n => n !== ".git" && n !== "ignored.log").sort()) {
    const path = join(checkout, name);
    // A symlink is recorded as itself (its target text), never followed, so a dangling one counts.
    files[name] = lstatSync(path).isSymbolicLink() ? `l:${readlinkSync(path)}`
      : `${(statSync(path).mode & 0o111) ? "x" : "-"}:${readFileSync(path).toString("base64")}`;
  }
  return {
    files,
    headTree: git(checkout, "rev-parse", "HEAD^{tree}"),
    index: git(checkout, "ls-files", "-s"),
    status: git(checkout, "status", "--porcelain=v1", "--untracked-files=all"),
  };
}

let counter = 0;
/** A task-bound episode owning `checkout`, explicitly ended, with verified shutdown unless `shutdown` is false. */
export function endedEpisode(repoRoot: string, checkout: string,
  { shutdown = true, receipt = false, id, task: fields = {} }: { shutdown?: boolean; receipt?: boolean; id?: string; task?: Partial<Task> } = {}) {
  const name = id ?? `recovery-${++counter}`;
  const session = mkSession({ id: `${name}-session`, cwd: checkout, agentSessionId: `${name}-conversation` });
  const task = mkTask({ id: name, sessionId: session.id, status: "running", provider: "git", repoRoot, worktreePath: checkout,
    branch: git(checkout, "branch", "--show-current") || null, ...fields });
  const now = Date.now();
  const binding = { episodeId: `${name}-episode`, sessionId: session.id, agentSessionId: session.agentSessionId!,
    branch: null, prUrl: null, prHeadSha: null, mergedAt: null, updatedAt: now };
  upsertTask(task);
  replaceSessionWorkEpisode({ ...binding, startedAt: now, promptedAt: null, awaitingAgentRebind: false, rebindFromTranscriptPath: null });
  bindTaskWorkEpisode({ ...binding, taskId: task.id, boundAt: now });
  applyFeatureFlagIntent({ kind: "flag", id: "managed-session-completion", enabled: true });
  const episode = observeManagedEpisode(session, task, { capability: () => true })!;
  assert.equal(episode.refusal, null);
  managedDeparture(session.id);
  if (receipt) {
    // A submitted resume whose outcome is unresolved keeps shutdown unverified.
    openDb().prepare("UPDATE managed_episodes SET receipt=?,claim_state='uncertain',launcher='previous' WHERE id=?").run(`${name}-receipt`, episode.id);
  }
  endManagedEpisode(episode.id);
  if (shutdown) confirmManagedShutdown(episode.id, session.id);
  const generation = String(openDb().prepare("SELECT generation FROM managed_episode_checkouts WHERE episode_id=?").get(episode.id)!.generation);
  return { episodeId: episode.id, sessionId: session.id, taskId: task.id, generation, state: () => managedEpisode(episode.id)!.state };
}

function chmodTree(path: string, writable: boolean) {
  execFileSync("chmod", ["-R", writable ? "u+w" : "a-w", path]);
}

/**
 * The isolated test adapter for the provider read-access contract. It grants only the exact
 * volume, generation and marker it was configured with, and makes the checkout and its
 * repository read-only for the life of the grant: any write to the source fails capture.
 */
export function isolatedReader(options: { volume: string; generation: string; repo: string; marker?: string; expectedMarker?: string }) {
  const calls: RecoveryReadRequest[] = [];
  let revoked = false;
  const access: RecoveryReadAccess = async request => {
    calls.push(request);
    if (request.volume !== options.volume || request.generation !== options.generation)
      return { ok: false, reason: "The isolated reader holds a different checkout generation." };
    if ((options.marker ?? "m") !== (options.expectedMarker ?? "m"))
      return { ok: false, reason: "The detached volume's marker does not match." };
    chmodTree(options.volume, false);
    chmodTree(options.repo, false);
    return { ok: true, path: options.volume, volume: request.volume, generation: request.generation,
      valid: () => !revoked, release: () => { chmodTree(options.volume, true); chmodTree(options.repo, true); } };
  };
  return { access, calls, revoke: () => { revoked = true; } };
}

/**
 * A writable directory on a different filesystem from `than`, for promotion across devices:
 * a RAM disk on macOS (no root needed) or tmpfs at /dev/shm on Linux. Null when neither exists.
 */
export function separateFilesystem(than: string): { dir: string; cleanup(): void } | null {
  const device = statSync(than).dev;
  if (process.platform === "darwin") {
    const disk = execFileSync("hdiutil", ["attach", "-nomount", "ram://40960"], { encoding: "utf8" }).trim().split(/\s+/)[0]!;
    const volume = `mcrecovery${process.pid}${Date.now() % 100000}`;
    try { execFileSync("diskutil", ["erasevolume", "APFS", volume, disk], { stdio: "ignore" }); } catch {
      execFileSync("hdiutil", ["detach", "-force", disk], { stdio: "ignore" });
      return null;
    }
    return { dir: `/Volumes/${volume}`, cleanup: () => execFileSync("hdiutil", ["detach", "-force", disk], { stdio: "ignore" }) };
  }
  const shm = "/dev/shm";
  try { if (statSync(shm).dev === device) return null; } catch { return null; }
  const dir = mkdtempSync(join(shm, "mc-recovery-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
