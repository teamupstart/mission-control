import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectNativeLocalWork } from "../src/server/worktrees/native-lease-return.ts";
import { tempDir } from "./temp-root.mjs";

function slot(t: TestContext) {
  const root = realpathSync(tempDir("mission-native-lease-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "slot");
  mkdirSync(path);
  const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(path, ".gitignore"), "node_modules/\n");
  writeFileSync(join(path, "tracked"), "base\n");
  writeFileSync(join(path, "gone"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  return { path, git };
}

test("a clean slot, with or without a warm cache, holds no local work", async (t) => {
  const { path } = slot(t);
  mkdirSync(join(path, "node_modules"));
  writeFileSync(join(path, "node_modules", "warm"), "cache\n");
  const work = await collectNativeLocalWork(path);
  assert.deepEqual(work, { kind: "files", files: [] });
});

test("modified, staged and untracked files are each listed with a digest, and ignored ones are not", async (t) => {
  const { path, git } = slot(t);
  writeFileSync(join(path, "tracked"), "edited\n");
  writeFileSync(join(path, "staged"), "new\n");
  git("add", "staged");
  mkdirSync(join(path, "docs", "reports"), { recursive: true });
  writeFileSync(join(path, "docs", "reports", "scout.html"), "<p>report</p>\n");
  mkdirSync(join(path, "node_modules"));
  writeFileSync(join(path, "node_modules", "warm"), "cache\n");

  const work = await collectNativeLocalWork(path);
  assert.equal(work.kind, "files");
  if (work.kind !== "files") return;
  assert.deepEqual(work.files.map((file) => file.path), ["docs/reports/scout.html", "staged", "tracked"]);
  assert.ok(work.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256) && file.bytes > 0));
});

test("a deleted tracked file needs no archive because the commit still holds it", async (t) => {
  const { path, git } = slot(t);
  unlinkSync(join(path, "gone"));
  const work = await collectNativeLocalWork(path);
  assert.deepEqual(work, { kind: "files", files: [] });
  // Staged for removal is the same: nothing in the working tree to lose.
  git("rm", "--quiet", "tracked");
  assert.deepEqual(await collectNativeLocalWork(path), { kind: "files", files: [] });
});

test("archive planning refuses a symlink that would replace an omitted workspace path", async (t) => {
  const { path, git } = slot(t);
  const base = git("rev-parse", "HEAD");
  symlinkSync("tracked", join(path, "workspace"));
  git("add", "workspace");
  git("commit", "-m", "link workspace");
  const target = git("rev-parse", "HEAD");
  git("checkout", "--detach", base);
  const saved = join(path, "workspace", "module.txt");
  mkdirSync(join(path, "workspace"));
  writeFileSync(saved, "local workspace\n");

  assert.deepEqual(await collectNativeLocalWork(path, async () => ({ sha: target, preservePaths: ["workspace"] })),
    { kind: "held", reason: "the pool could not verify the slot's retention plan" });
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(readFileSync(saved, "utf8"), "local workspace\n");
});

test("content that cannot be archived faithfully holds the slot instead of being approximated", async (t) => {
  const cases: Array<[string, (path: string, git: (...args: string[]) => string) => void, RegExp]> = [
    ["a symbolic link", (path) => symlinkSync("tracked", join(path, "link")), /not an ordinary file/],
    ["a nested repository", (path) => {
      mkdirSync(join(path, "nested"));
      execFileSync("git", ["-C", join(path, "nested"), "init", "-b", "main"], { stdio: "ignore" });
      writeFileSync(join(path, "nested", "f"), "x\n");
    }, /nested repository|not an ordinary file/],
    ["an unresolved merge conflict", (path, git) => {
      git("switch", "-c", "side");
      writeFileSync(join(path, "tracked"), "side\n");
      git("commit", "-am", "side");
      git("switch", "main");
      writeFileSync(join(path, "tracked"), "main\n");
      git("commit", "-am", "main");
      try { git("merge", "side"); } catch { /* the conflict is the point */ }
    }, /unresolved merge conflicts/],
  ];
  for (const [label, arrange, expected] of cases) {
    const { path, git } = slot(t);
    arrange(path, git);
    const work = await collectNativeLocalWork(path);
    assert.equal(work.kind, "held", label);
    if (work.kind === "held") assert.match(work.reason, expected, label);
  }
});

test("staged content that is also what is on disk is archived, and any other staged content holds the slot", async (t) => {
  // `M ` and `A `: the working-tree file is the staged content, so the archive holds it.
  {
    const { path, git } = slot(t);
    writeFileSync(join(path, "tracked"), "staged and unchanged since\n");
    git("add", "tracked");
    writeFileSync(join(path, "added"), "new\n");
    git("add", "added");
    const work = await collectNativeLocalWork(path);
    assert.deepEqual(work.kind === "files" ? work.files.map((file) => file.path) : work, ["added", "tracked"]);
  }
  // Staged, then changed again: the staged blob is in neither the commit nor the archive.
  const lost: Array<[string, (path: string, git: (...args: string[]) => string) => void]> = [
    ["MM", (path, git) => { writeFileSync(join(path, "tracked"), "one\n"); git("add", "tracked"); writeFileSync(join(path, "tracked"), "two\n"); }],
    ["AM", (path, git) => { writeFileSync(join(path, "added"), "one\n"); git("add", "added"); writeFileSync(join(path, "added"), "two\n"); }],
    ["MD", (path, git) => { writeFileSync(join(path, "tracked"), "one\n"); git("add", "tracked"); unlinkSync(join(path, "tracked")); }],
    ["AD", (path, git) => { writeFileSync(join(path, "added"), "one\n"); git("add", "added"); unlinkSync(join(path, "added")); }],
  ];
  for (const [code, arrange] of lost) {
    const { path, git } = slot(t);
    arrange(path, git);
    assert.match(git("status", "--porcelain"), new RegExp(`^${code} `), `the fixture really is ${code}`);
    const work = await collectNativeLocalWork(path);
    assert.equal(work.kind, "held", code);
    if (work.kind === "held") assert.match(work.reason, /staged content/, code);
  }
});

test("a path that is not a checkout is held, never read as empty", async (t) => {
  const root = tempDir("mission-native-lease-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = await collectNativeLocalWork(join(root, "missing"));
  assert.equal(work.kind, "held");
});

test("a mode change on a tracked file is listed like any other edit", async (t) => {
  const { path } = slot(t);
  chmodSync(join(path, "tracked"), 0o755);
  const work = await collectNativeLocalWork(path);
  // Git records the executable bit, so the file is listed and archived as it stands.
  assert.deepEqual(work.kind === "files" ? work.files.map((file) => file.path) : work, ["tracked"]);
});
