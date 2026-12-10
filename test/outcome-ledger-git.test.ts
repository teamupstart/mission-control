import assert from "node:assert/strict";
import { rmSync, symlinkSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { checkoutAt, memoryRepo, sha256 } from "./helpers/memory-repo.ts";
import { tempDir } from "./temp-root.mjs";

// The outcome ledger reads what a retro's memory commits changed itself, from the reporting
// task's checkouts: a fixture repository under the test temp root, read-only git.

const { readMemoryCommits, LESSON_FILE_MAX_BYTES } = await import("../src/server/outcome-ledger/git.ts");

const MEMORY = ".agents/memory";

test("an added memory in a root commit is one lesson with the hash of its bytes; MEMORY.md is not a lesson", async () => {
  const repo = memoryRepo("ledger-git-root-");
  const body = "---\ncategory: tooling-trap\n---\n\n# A trap\n\nAvoid it.\n";
  const sha = repo.commit("docs(memory): first", {
    [`${MEMORY}/a-trap.md`]: body,
    [`${MEMORY}/MEMORY.md`]: "# Memory index\n\n- [a-trap](a-trap.md) - a trap\n",
    "README.md": "not memory\n",
  });
  const read = await readMemoryCommits([{ repoRoot: repo.root, path: repo.root }], [sha.slice(0, 9)]);
  assert.deepEqual(read, {
    ok: true,
    commits: [{ repoRoot: repo.root, sha }],
    lessons: [{ repoRoot: repo.root, path: `${MEMORY}/a-trap.md`, change: "added", contentSha256: sha256(body), commit: sha, approval: null }],
  });
});

test("updates, removals and renames: a rename is a removal plus an addition", async () => {
  const repo = memoryRepo("ledger-git-changes-");
  repo.commit("base", { [`${MEMORY}/keep.md`]: "v1\n", [`${MEMORY}/drop.md`]: "old\n", [`${MEMORY}/old-name.md`]: "moved\n" });
  repo.git("mv", `${MEMORY}/old-name.md`, `${MEMORY}/new-name.md`);
  const sha = repo.commit("docs(memory): prune and confirm", { [`${MEMORY}/keep.md`]: "v2\n", [`${MEMORY}/drop.md`]: null });
  const read = await readMemoryCommits([{ repoRoot: repo.root, path: repo.root }], [sha]);
  assert.equal(read.ok, true);
  assert.deepEqual(read.ok && read.lessons.map(({ path, change, contentSha256 }) => ({ path, change, contentSha256 })), [
    { path: `${MEMORY}/drop.md`, change: "removed", contentSha256: null },
    { path: `${MEMORY}/keep.md`, change: "updated", contentSha256: sha256("v2\n") },
    { path: `${MEMORY}/new-name.md`, change: "added", contentSha256: sha256("moved\n") },
    { path: `${MEMORY}/old-name.md`, change: "removed", contentSha256: null },
  ]);
});

test("several commits make one lesson per path, from the state before the first to the state after the last", async () => {
  const repo = memoryRepo("ledger-git-several-");
  repo.commit("base", { [`${MEMORY}/existing.md`]: "e1\n" });
  const first = repo.commit("add two", { [`${MEMORY}/new.md`]: "n1\n", [`${MEMORY}/brief.md`]: "b\n" });
  const second = repo.commit("edit and undo", { [`${MEMORY}/new.md`]: "n2\n", [`${MEMORY}/brief.md`]: null, [`${MEMORY}/existing.md`]: "e2\n" });
  // Named newest first: the order of the claims does not matter.
  const read = await readMemoryCommits([{ repoRoot: repo.root, path: repo.root }], [second, first, first.slice(0, 12)]);
  assert.equal(read.ok, true);
  assert.deepEqual(read.ok && read.commits.map((c) => c.sha), [second, first], "duplicates resolve once");
  assert.deepEqual(read.ok && read.lessons, [
    { repoRoot: repo.root, path: `${MEMORY}/existing.md`, change: "updated", contentSha256: sha256("e2\n"), commit: second, approval: null },
    { repoRoot: repo.root, path: `${MEMORY}/new.md`, change: "added", contentSha256: sha256("n2\n"), commit: second, approval: null },
  ], "a file added and removed again is no lesson");
});

test("a commit in an attached worktree is found there, after a checkout that does not hold it", async () => {
  const repo = memoryRepo("ledger-git-worktree-");
  repo.commit("base", { "README.md": "r\n" });
  const worktree = join(tempDir("ledger-git-attached-"), "wt");
  repo.git("worktree", "add", "-q", "-b", "retro", worktree);
  const other = memoryRepo("ledger-git-other-");
  other.commit("unrelated", { "x.md": "x\n" });
  const wt = checkoutAt(worktree);
  const sha = wt.commit("docs(memory): in the worktree", { [`${MEMORY}/wt.md`]: "wt\n" });
  const read = await readMemoryCommits(
    [{ repoRoot: other.root, path: other.root }, { repoRoot: repo.root, path: worktree }],
    [sha],
  );
  assert.equal(read.ok, true);
  assert.deepEqual(read.ok && read.lessons.map((l) => [l.repoRoot, l.path, l.contentSha256]), [[repo.root, `${MEMORY}/wt.md`, sha256("wt\n")]]);
});

test("refusals: unknown, unreachable, no memory change, an oversized file", async () => {
  const repo = memoryRepo("ledger-git-refusals-");
  const checkouts = [{ repoRoot: repo.root, path: repo.root }];
  const base = repo.commit("base", { "README.md": "r\n" });

  assert.match(errorOf(await readMemoryCommits(checkouts, ["deadbeef1"])), /not a commit/);

  repo.git("checkout", "-q", "-b", "elsewhere");
  const off = repo.commit("off the branch", { [`${MEMORY}/off.md`]: "o\n" });
  repo.git("checkout", "-q", "main");
  assert.match(errorOf(await readMemoryCommits(checkouts, [off])), /not reachable from HEAD/);

  assert.match(errorOf(await readMemoryCommits(checkouts, [base])), /change no memory file/);
  const indexOnly = repo.commit("index only", { [`${MEMORY}/MEMORY.md`]: "# Memory index\n" });
  assert.match(errorOf(await readMemoryCommits(checkouts, [indexOnly])), /change no memory file/);

  const big = repo.commit("too big", { [`${MEMORY}/big.md`]: Buffer.alloc(LESSON_FILE_MAX_BYTES + 1, 0x61) });
  assert.match(errorOf(await readMemoryCommits(checkouts, [big])), /larger than the 256 KiB/);
});

test("the hash is of the file's exact bytes, including bytes that are not UTF-8", async () => {
  const repo = memoryRepo("ledger-git-bytes-");
  const bytes = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0x0a]);
  const sha = repo.commit("bytes", { [`${MEMORY}/bytes.md`]: bytes });
  const read = await readMemoryCommits([{ repoRoot: repo.root, path: repo.root }], [sha]);
  assert.equal(read.ok && read.lessons[0]?.contentSha256, sha256(bytes));
});

test("commits on two lines of history and merge commits are refused, whatever the claim order", async () => {
  const repo = memoryRepo("ledger-git-siblings-");
  const checkouts = [{ repoRoot: repo.root, path: repo.root }];
  repo.commit("base", { [`${MEMORY}/shared.md`]: "base\n" });
  repo.git("checkout", "-q", "-b", "left");
  const left = repo.commit("left", { [`${MEMORY}/shared.md`]: "left\n" });
  repo.git("checkout", "-q", "main");
  const right = repo.commit("right", { [`${MEMORY}/shared.md`]: "right\n" });
  repo.git("merge", "-q", "--no-edit", "-X", "ours", "left");
  const merge = repo.git("rev-parse", "HEAD");
  for (const claims of [[left, right], [right, left]]) {
    assert.match(errorOf(await readMemoryCommits(checkouts, claims)), /different lines of history/, claims.join(","));
  }
  assert.match(errorOf(await readMemoryCommits(checkouts, [merge])), /is a merge commit/);
  assert.match(errorOf(await readMemoryCommits(checkouts, [right, merge])), /is a merge commit/);
  // Each side on its own is still a lesson.
  assert.equal((await readMemoryCommits(checkouts, [right])).ok, true);
});

test("a regular memory file replaced by a symlink is a removal, and the reverse an addition", async () => {
  const repo = memoryRepo("ledger-git-symlink-");
  const checkouts = [{ repoRoot: repo.root, path: repo.root }];
  repo.commit("base", { [`${MEMORY}/kept.md`]: "v1\n", [`${MEMORY}/target.txt`]: "t\n" });
  const updated = repo.commit("update", { [`${MEMORY}/kept.md`]: "v2\n" });
  rmSync(join(repo.root, MEMORY, "kept.md"));
  symlinkSync("target.txt", join(repo.root, MEMORY, "kept.md"));
  repo.git("add", `${MEMORY}/kept.md`);
  const linked = repo.commit("replace with a symlink", {});
  const read = await readMemoryCommits(checkouts, [updated, linked]);
  assert.deepEqual(read.ok && read.lessons.map((l) => [l.path, l.change, l.contentSha256, l.commit]), [[`${MEMORY}/kept.md`, "removed", null, linked]]);

  rmSync(join(repo.root, MEMORY, "kept.md"));
  const restored = repo.commit("a regular file again", { [`${MEMORY}/kept.md`]: "v3\n" });
  const back = await readMemoryCommits(checkouts, [restored]);
  assert.deepEqual(back.ok && back.lessons.map((l) => [l.change, l.contentSha256]), [["added", sha256("v3\n")]]);
});

function errorOf(read: Awaited<ReturnType<typeof readMemoryCommits>>): string {
  assert.equal(read.ok, false);
  return read.ok ? "" : read.error;
}
