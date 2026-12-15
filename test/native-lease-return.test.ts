import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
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

test("automatic return archives tracked edits and unrelated untracked work beside a newly unignored install", async t => {
  const { path, git } = slot(t);
  mkdirSync(join(path, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(path, "package.json"), "{}");
  writeFileSync(join(path, "node_modules/tracked"), "base");
  git("add", "package.json");
  git("add", "-f", "node_modules/tracked");
  git("commit", "-qm", "track a package and ignore its install");
  writeFileSync(join(path, "node_modules/tool"), "installed");
  symlinkSync("../tool", join(path, "node_modules/.bin/tool"));
  writeFileSync(join(path, ".gitignore"), "");
  git("commit", "-qam", "stop ignoring the install");
  writeFileSync(join(path, "node_modules/tracked"), "edited");
  writeFileSync(join(path, "notes"), "archive me");
  const target = { sha: git("rev-parse", "HEAD"), preservePaths: [] };
  const work = await collectNativeLocalWork(path, async () => target);
  assert.equal(work.kind, "files", JSON.stringify(work));
  assert.deepEqual(work.files.map(file => file.path), ["node_modules/tracked", "notes"]);
  assert.deepEqual(work.retainedUnder, { ...target, omittedEnvCopies: [], omittedPaths: ["node_modules/.bin/tool", "node_modules/tool"] });
  assert.equal((await collectNativeLocalWork(path)).kind, "held", "the legacy archive still refuses the link");

  // The next target claims one install file. Reset would replace it, so archive its local bytes.
  git("add", "node_modules/tool");
  git("commit", "-qm", "track the executable");
  const incoming = git("rev-parse", "HEAD");
  git("checkout", "-q", target.sha);
  writeFileSync(join(path, "node_modules/tool"), "local install bytes");
  const replaced = await collectNativeLocalWork(path, async () => ({ ...target, sha: incoming }));
  assert.equal(replaced.kind, "files");
  assert.ok(replaced.files.some(file => file.path === "node_modules/tool"));
});

for (const throughAlias of [false, true]) {
  test("return archives an ordinary workspace replaced by the incoming dependency link" + (throughAlias ? " through an install alias" : ""), async t => {
    const { path, git } = slot(t);
    writeFileSync(join(path, "package.json"), "{}");
    writeFileSync(join(path, ".gitignore"), "");
    mkdirSync(join(path, "node_modules"));
    const tracked = throughAlias ? "workspace-link" : "node_modules/workspace";
    const prefix = throughAlias ? "" : "../";
    symlinkSync(prefix + "old-package", join(path, tracked));
    git("add", ".");
    git("commit", "-qm", "link the old package");
    const outgoing = git("rev-parse", "HEAD");
    unlinkSync(join(path, tracked));
    symlinkSync(prefix + "new-package", join(path, tracked));
    git("add", tracked);
    git("commit", "-qm", "retarget the workspace");
    const incoming = git("rev-parse", "HEAD");
    git("checkout", "-q", outgoing);
    if (throughAlias) symlinkSync("../workspace-link", join(path, "node_modules/workspace"));
    for (const pkg of ["old-package", "new-package"]) {
      mkdirSync(join(path, pkg));
      writeFileSync(join(path, pkg, "index.js"), pkg);
    }
    const work = await collectNativeLocalWork(path, async () => ({ sha: incoming, preservePaths: [] }));
    assert.equal(work.kind, "files", JSON.stringify(work));
    assert.deepEqual(work.files.map(file => file.path), ["old-package/index.js"]);
    assert.deepEqual(work.retainedUnder, { sha: incoming, preservePaths: [],
      omittedEnvCopies: [], omittedPaths: ["new-package/index.js", ...(throughAlias ? ["node_modules/workspace"] : [])] });
    const reset = await new NativeWorktreeGit().reset(path, incoming, { preservePaths: [] });
    assert.equal(reset.ok, true, JSON.stringify(reset));
    assert.equal(existsSync(join(path, "old-package/index.js")), false);
    assert.equal(readFileSync(join(path, "node_modules/workspace/index.js"), "utf8"), "new-package");
  });
}

test("a deleted tracked file needs no archive because the commit still holds it", async (t) => {
  const { path, git } = slot(t);
  unlinkSync(join(path, "gone"));
  const work = await collectNativeLocalWork(path);
  assert.deepEqual(work, { kind: "files", files: [] });
  // Staged for removal is the same: nothing in the working tree to lose.
  git("rm", "--quiet", "tracked");
  assert.deepEqual(await collectNativeLocalWork(path), { kind: "files", files: [] });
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
