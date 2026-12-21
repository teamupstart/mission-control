import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { FIXTURE_GIT_ENV } from "./helpers/fixture-git-env.ts";
import {
  checkRepositorySetup,
  clearRepositorySetupCache,
} from "../src/server/shaping/builtin/repository-files.ts";
import { run, type RunResult } from "../src/server/util/exec.ts";

// The repository-files gatherer's setup check (docs/repo-setup.md): one deterministic answer to
// "has this repository run agent setup?", read from the committed default branch, with no model
// call and no network. Every repository here is a real `git init` in a private temp directory.

const home = tempDir("mission-setup-check-");
after(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => clearRepositorySetupCache());

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"]).toString().trim();

/** `value` as one POSIX shell word, whatever it contains: a temp root may hold an apostrophe. */
const sq = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
let counter = 0;


function gitIn(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.email=t@test", "-c", "user.name=t", ...args], { stdio: "pipe", env: FIXTURE_GIT_ENV }).toString().trim();
}

/** Write files (a value of `{ link }` writes a symbolic link) under `dir`. */
function write(dir: string, files: Record<string, string | { link: string }>): void {
  for (const [file, content] of Object.entries(files)) {
    const at = join(dir, file);
    mkdirSync(dirname(at), { recursive: true });
    rmSync(at, { force: true });
    if (typeof content === "string") writeFileSync(at, content);
    else symlinkSync(content.link, at);
  }
}

/** A repository on `branch` with one commit of `files`, or no commit when `files` is null. */
function repo(files: Record<string, string | { link: string }> | null, branch = "main"): string {
  const dir = join(home, `repo-${++counter}`);
  mkdirSync(dir, { recursive: true });
  // Loose ref files, whatever the developer's `init.defaultRefFormat`: the damaged-ref fixtures
  // write `.git/refs/...` directly, which a reftable repository would never read. A config key an
  // older git does not know is ignored, so this raises no minimum version.
  execFileSync("git", ["-c", "init.defaultRefFormat=files", "init", "-q", "-b", branch, dir], { env: FIXTURE_GIT_ENV });
  if (files) commit(dir, files, "seed");
  return dir;
}

function commit(dir: string, files: Record<string, string | { link: string }>, message: string): string {
  write(dir, files);
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-q", "--allow-empty", "-m", message);
  return gitIn(dir, "rev-parse", "HEAD");
}

const SET_UP = { "AGENTS.md": "# Agents\n", ".agents/memory/MEMORY.md": "# Memory\n" };

/** A runner that records every git call's arguments, then runs it for real. */
function recording(): { runner: typeof run; calls: string[][] } {
  const calls: string[][] = [];
  const runner: typeof run = (bin, args, opts) => {
    calls.push(args);
    return run(bin, args, opts);
  };
  return { runner, calls };
}

/** The git subcommand, after `-C <root>` and the offline options that precede it. */
const subcommand = (args: string[]) => args[args.indexOf("-C") + 2];

test("a repository with both files is set up, at the default branch's commit", async () => {
  const dir = repo(SET_UP);
  const head = gitIn(dir, "rev-parse", "HEAD");
  assert.deepEqual(await checkRepositorySetup(dir), { state: "set-up", ref: "main", baseOid: head });
});

test("each reason on its own, and both together", async () => {
  const noMemory = repo({ "AGENTS.md": "x\n" });
  const noAgents = repo({ ".agents/memory/MEMORY.md": "x\n" });
  const neither = repo({ "README.md": "x\n" });
  for (const [dir, reasons] of [
    [noMemory, ["no-memory-index"]],
    [noAgents, ["no-agents-md"]],
    [neither, ["no-agents-md", "no-memory-index"]],
  ] as const) {
    const check = await checkRepositorySetup(dir);
    assert.equal(check.state, "needed");
    assert.deepEqual(check.state === "needed" ? check.reasons : null, reasons);
    assert.equal(check.state === "needed" ? check.baseOid : null, gitIn(dir, "rev-parse", "HEAD"));
  }
});

test("a facts file, valid, invalid or absent, never changes the answer", async () => {
  for (const facts of [undefined, '{"language":"TypeScript"}', "{not json"]) {
    const complete = repo({ ...SET_UP, ...(facts === undefined ? {} : { ".agents/repo-facts.json": facts }) });
    assert.equal((await checkRepositorySetup(complete)).state, "set-up", `complete with facts ${facts}`);
    const missing = repo({ "AGENTS.md": "x\n", ...(facts === undefined ? {} : { ".agents/repo-facts.json": facts }) });
    const check = await checkRepositorySetup(missing);
    assert.deepEqual(check.state === "needed" ? check.reasons : check, ["no-memory-index"], `missing with facts ${facts}`);
  }
});

test("a file only on a feature branch, or only in the working copy, does not count", async () => {
  const feature = repo({ "README.md": "x\n" });
  gitIn(feature, "checkout", "-q", "-b", "feature");
  commit(feature, SET_UP, "set up on a branch");
  const onBranch = await checkRepositorySetup(feature);
  assert.equal(onBranch.state, "needed");
  assert.equal(onBranch.state === "needed" ? onBranch.ref : null, "main");

  const uncommitted = repo({ "README.md": "x\n" });
  write(uncommitted, SET_UP);
  const working = await checkRepositorySetup(uncommitted);
  assert.deepEqual(working.state === "needed" ? working.reasons : working, ["no-agents-md", "no-memory-index"]);
});

test("a plain directory, a bare repository and a git that never answers are not applicable", async () => {
  const plain = join(home, `plain-${++counter}`);
  mkdirSync(plain);
  assert.deepEqual(await checkRepositorySetup(plain), { state: "not-applicable", why: "not-a-checkout" });

  const bare = join(home, `bare-${++counter}.git`);
  execFileSync("git", ["init", "-q", "--bare", bare], { env: FIXTURE_GIT_ENV });
  assert.deepEqual(await checkRepositorySetup(bare), { state: "not-applicable", why: "not-a-checkout" });

  assert.deepEqual(await checkRepositorySetup(join(home, "missing")), { state: "not-applicable", why: "not-a-checkout" });

  const dir = repo(SET_UP);
  const silent: typeof run = async (): Promise<RunResult> => ({
    stdout: "", stderr: "", code: null, childPid: null, outcomeUnknown: true, overflowed: false,
  } as RunResult);
  assert.deepEqual(await checkRepositorySetup(dir, { run: silent }), { state: "not-applicable", why: "unknown" });
});

test("a git that stops answering after the checkout test is an error, never a nudge", async () => {
  const dir = repo(SET_UP);
  const runner: typeof run = (bin, args, opts) =>
    subcommand(args) === "ls-tree"
      ? Promise.resolve({ stdout: "", stderr: "", code: null, childPid: null, outcomeUnknown: true, overflowed: false } as RunResult)
      : run(bin, args, opts);
  const check = await checkRepositorySetup(dir, { run: runner });
  assert.equal(check.state, "error");
  // An error is never cached: the next check, with git answering again and no cache cleared, reads the repository.
  assert.equal((await checkRepositorySetup(dir)).state, "set-up", "the error answer was not remembered");
});

test("an unanswered higher-priority default-branch lookup is an error, never a fallback to a lower one", async () => {
  // `main` exists and answers; `origin/main`, ahead of it in `sourceRef`'s order, also exists but
  // its lookup never answers. Without that answer the check cannot know `main` is the default.
  const dir = repo(SET_UP);
  const head = gitIn(dir, "rev-parse", "HEAD");
  gitIn(dir, "update-ref", "refs/remotes/origin/main", head);
  const unanswered = { stdout: "", stderr: "", code: null, childPid: null, outcomeUnknown: true, overflowed: false } as RunResult;
  const silentOn = (match: (args: string[]) => boolean): typeof run => (bin, args, opts) =>
    match(args) ? Promise.resolve(unanswered) : run(bin, args, opts);
  const isLookup = (args: string[], ref: string) => subcommand(args) === "rev-parse" && args.at(-1) === ref;

  const originSilent = await checkRepositorySetup(dir, { run: silentOn((args) => isLookup(args, "refs/remotes/origin/main")) });
  assert.equal(originSilent.state, "error", JSON.stringify(originSilent));

  // The same for origin's HEAD, which is asked before every candidate.
  clearRepositorySetupCache();
  const headSilent = await checkRepositorySetup(dir, {
    run: silentOn((args) => subcommand(args) === "symbolic-ref" && args.includes("refs/remotes/origin/HEAD")),
  });
  assert.equal(headSilent.state, "error", JSON.stringify(headSilent));

  // A lookup BEHIND the chosen ref going unanswered changes nothing: `origin/main` is chosen first.
  clearRepositorySetupCache();
  const behind = await checkRepositorySetup(dir, { run: silentOn((args) => isLookup(args, "refs/heads/master")) });
  assert.deepEqual(behind, { state: "set-up", ref: "origin/main", baseOid: head });
});

test("a higher-priority default-branch ref that git reports as damaged is an error, never a fallback", async () => {
  // A good local `main` holds both files. A damaged ref ahead of it in `sourceRef`'s order must
  // not be read as absent, or the check would judge `main`'s commit in its place.
  const malformedHead = repo(SET_UP);
  mkdirSync(join(malformedHead, ".git", "refs", "remotes", "origin"), { recursive: true });
  writeFileSync(join(malformedHead, ".git", "refs", "remotes", "origin", "HEAD"), "garbage, not a ref\n");
  const headCheck = await checkRepositorySetup(malformedHead);
  assert.equal(headCheck.state, "error", JSON.stringify(headCheck));

  const brokenCandidate = repo(SET_UP);
  mkdirSync(join(brokenCandidate, ".git", "refs", "remotes", "origin"), { recursive: true });
  writeFileSync(join(brokenCandidate, ".git", "refs", "remotes", "origin", "main"), "deadbeef\n");
  const candidateCheck = await checkRepositorySetup(brokenCandidate);
  assert.equal(candidateCheck.state, "error", JSON.stringify(candidateCheck));

  // The same repository with those refs plainly absent still answers from `main`.
  const plain = repo(SET_UP);
  assert.deepEqual(await checkRepositorySetup(plain), { state: "set-up", ref: "main", baseOid: gitIn(plain, "rev-parse", "HEAD") });
});

test("a stopped signal answers error, not a reason", async () => {
  const dir = repo(SET_UP);
  const controller = new AbortController();
  controller.abort();
  assert.equal((await checkRepositorySetup(dir, { signal: controller.signal })).state, "error");
  // A stopped check leaves nothing behind: the next one, unstopped and with no cache cleared, answers.
  assert.equal((await checkRepositorySetup(dir)).state, "set-up", "the stopped answer was not remembered");
});

test("a repository with no commits needs setup, with every presence reason and no commit", async () => {
  const dir = repo(null);
  write(dir, SET_UP);
  assert.deepEqual(await checkRepositorySetup(dir), {
    state: "needed", ref: null, baseOid: null, reasons: ["no-agents-md", "no-memory-index"],
  });
});

/**
 * A partial clone of `files` over `file://`, made with `filter`, and the clone's object count. A
 * `file://` remote is a transport like any other, so a lazy fetch would really fetch from it.
 */
function partialClone(files: Record<string, string | { link: string }>, filter: string): { dir: string; objects: () => number } {
  const source = repo(files);
  gitIn(source, "config", "uploadpack.allowFilter", "true");
  gitIn(source, "config", "uploadpack.allowAnySHA1InWant", "true");
  const dir = join(home, `partial-${++counter}`);
  execFileSync("git", ["clone", "-q", "--no-checkout", `--filter=${filter}`, `file://${source}`, dir], { stdio: "pipe", env: FIXTURE_GIT_ENV });
  const objects = () => Number(/^count: (\d+)/m.exec(gitIn(dir, "count-objects", "-v"))?.[1] ?? 0)
    + Number(/^in-pack: (\d+)/m.exec(gitIn(dir, "count-objects", "-v"))?.[1] ?? 0);
  return { dir, objects };
}

test("a partial clone missing the commit's tree answers error and fetches nothing", async () => {
  const { dir, objects } = partialClone(SET_UP, "tree:0");
  const before = objects();
  const { runner, calls } = recording();
  const check = await checkRepositorySetup(dir, { run: runner });
  assert.equal(check.state, "error", JSON.stringify(check));
  assert.equal(objects(), before, "no object was fetched from the promisor remote");
  for (const args of calls) assert.deepEqual(args.slice(0, 3), ["--no-replace-objects", "-c", "protocol.allow=never"], args.join(" "));
});

test("a partial clone missing an AGENTS.md link's blob answers error and fetches nothing", async () => {
  const { dir, objects } = partialClone(
    { ".agents/memory/MEMORY.md": "x\n", "CLAUDE.md": "# Claude\n", "AGENTS.md": { link: "CLAUDE.md" } },
    "blob:none",
  );
  const before = objects();
  const check = await checkRepositorySetup(dir);
  assert.equal(check.state, "error", JSON.stringify(check));
  assert.equal(objects(), before, "no blob was fetched from the promisor remote");
});

test("a partial clone missing only file contents still answers from its trees", async () => {
  // Without a link to follow, only the trees are read, and a blobless clone has every tree.
  const { dir, objects } = partialClone(SET_UP, "blob:none");
  const before = objects();
  const check = await checkRepositorySetup(dir);
  assert.equal(check.state, "set-up", JSON.stringify(check));
  assert.equal(objects(), before);
});

test("a HEAD naming a missing commit is an error, never an unborn repository", async () => {
  const missing = "0123456789abcdef0123456789abcdef01234567";
  // Detached at a commit that does not exist, with no default-branch ref.
  const detached = repo(SET_UP, "trunk");
  writeFileSync(join(detached, ".git", "HEAD"), `${missing}\n`);
  const detachedCheck = await checkRepositorySetup(detached);
  assert.equal(detachedCheck.state, "error", JSON.stringify(detachedCheck));

  // On a branch that exists, whose commit does not.
  const damaged = repo(SET_UP, "trunk");
  writeFileSync(join(damaged, ".git", "refs", "heads", "trunk"), `${missing}\n`);
  const damagedCheck = await checkRepositorySetup(damaged);
  assert.equal(damagedCheck.state, "error", JSON.stringify(damagedCheck));

  // An unborn branch is still the no-commit answer.
  const unborn = repo(null, "trunk");
  assert.deepEqual(await checkRepositorySetup(unborn), {
    state: "needed", ref: null, baseOid: null, reasons: ["no-agents-md", "no-memory-index"],
  });
});

test("an unborn HEAD that git cannot confirm is an error", async () => {
  const dir = repo(null, "trunk");
  const runner: typeof run = (bin, args, opts) =>
    subcommand(args) === "show-ref"
      ? Promise.resolve({ stdout: "", stderr: "", code: null, childPid: null, outcomeUnknown: true, overflowed: false } as RunResult)
      : run(bin, args, opts);
  assert.equal((await checkRepositorySetup(dir, { run: runner })).state, "error");
});

test("with no default-branch ref, the main checkout's HEAD stands in for it", async () => {
  const complete = repo(SET_UP, "trunk");
  assert.deepEqual(await checkRepositorySetup(complete), {
    state: "set-up", ref: "HEAD", baseOid: gitIn(complete, "rev-parse", "HEAD"),
  });
  const partial = repo({ "AGENTS.md": "x\n" }, "trunk");
  const check = await checkRepositorySetup(partial);
  assert.equal(check.state, "needed");
  assert.equal(check.state === "needed" ? check.ref : null, "HEAD");
  assert.deepEqual(check.state === "needed" ? check.reasons : null, ["no-memory-index"]);
});

test("an AGENTS.md link counts only when it names a committed regular file inside the repository", async () => {
  const memory = { ".agents/memory/MEMORY.md": "x\n" };
  const linked = repo({ ...memory, "CLAUDE.md": "# Claude\n", "AGENTS.md": { link: "CLAUDE.md" } });
  const { runner, calls } = recording();
  assert.equal((await checkRepositorySetup(linked, { run: runner })).state, "set-up");
  assert.equal(calls.filter((args) => subcommand(args) === "ls-tree").length, 2, "the target is looked up in a second ls-tree");

  const nested = repo({ ...memory, "docs/AGENTS.md": "# Agents\n", "AGENTS.md": { link: "docs/AGENTS.md" } });
  assert.equal((await checkRepositorySetup(nested)).state, "set-up");

  for (const [name, files] of [
    ["missing target", { ...memory, "AGENTS.md": { link: "CLAUDE.md" } }],
    ["absolute target", { ...memory, "AGENTS.md": { link: join(home, "outside.md") } }],
    ["outside target", { ...memory, "AGENTS.md": { link: "../outside.md" } }],
    ["link to a link", { ...memory, "CLAUDE.md": "# Claude\n", "B.md": { link: "CLAUDE.md" }, "AGENTS.md": { link: "B.md" } }],
    ["link to a directory", { ...memory, "docs/x.md": "x\n", "AGENTS.md": { link: "docs" } }],
  ] as const) {
    writeFileSync(join(home, "outside.md"), "x\n");
    const dir = repo(files);
    const check = await checkRepositorySetup(dir);
    assert.deepEqual(check.state === "needed" ? check.reasons : check, ["no-agents-md"], name);
  }
});

/**
 * A repository whose committed AGENTS.md is a link blob holding exactly `target`, written with git
 * plumbing: a filesystem link cannot hold a target this long on every platform, but a commit can.
 */
function linkBlobRepo(
  target: string,
  files: Record<string, string> = { ".agents/memory/MEMORY.md": "x\n", "CLAUDE.md": "# Claude\n" },
): string {
  const dir = repo(files);
  const oid = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], { input: target, env: FIXTURE_GIT_ENV }).toString().trim();
  gitIn(dir, "update-index", "--add", "--cacheinfo", `120000,${oid},AGENTS.md`);
  gitIn(dir, "commit", "-q", "-m", "link");
  return dir;
}

test("an AGENTS.md link blob of 4,096 bytes counts, and one of 4,097 does not", async () => {
  // Both targets are `./` segments that normalize to the committed CLAUDE.md, so only the size
  // differs: 2,043 `./` and `/CLAUDE.md` is 4,096 bytes; 2,044 `./` and `CLAUDE.md` is 4,097.
  const atLimit = `${"./".repeat(2043)}/CLAUDE.md`;
  const overLimit = `${"./".repeat(2044)}CLAUDE.md`;
  assert.equal(Buffer.byteLength(atLimit), 4096);
  assert.equal(Buffer.byteLength(overLimit), 4097);

  const fits = linkBlobRepo(atLimit);
  assert.equal(gitIn(fits, "cat-file", "-s", "HEAD:AGENTS.md"), "4096");
  assert.equal(gitIn(fits, "ls-tree", "HEAD", "--", "AGENTS.md").split(" ")[0], "120000");
  assert.equal((await checkRepositorySetup(fits)).state, "set-up", "a 4 KiB target is read whole and counts");

  const tooLong = linkBlobRepo(overLimit);
  assert.equal(gitIn(tooLong, "cat-file", "-s", "HEAD:AGENTS.md"), "4097");
  const check = await checkRepositorySetup(tooLong);
  assert.deepEqual(check.state === "needed" ? check.reasons : check, ["no-agents-md"], "a target past 4 KiB is refused");
});

test("a symlinked memory index does not count", async () => {
  const dir = repo({ "AGENTS.md": "x\n", ".agents/memory/real.md": "x\n", ".agents/memory/MEMORY.md": { link: "real.md" } });
  const check = await checkRepositorySetup(dir);
  assert.deepEqual(check.state === "needed" ? check.reasons : check, ["no-memory-index"]);
});

test("both paths, the nested one included, come from one ls-tree without -r", async () => {
  const dir = repo({ ...SET_UP, ".agents/memory/topic.md": "x\n", "src/AGENTS.md": "x\n" });
  const { runner, calls } = recording();
  assert.equal((await checkRepositorySetup(dir, { run: runner })).state, "set-up");
  const trees = calls.filter((args) => subcommand(args) === "ls-tree");
  assert.equal(trees.length, 1);
  assert.equal(trees[0]!.includes("-r"), false);
  assert.deepEqual(trees[0]!.slice(trees[0]!.indexOf("--") + 1), ["AGENTS.md", ".agents/memory/MEMORY.md"]);
});

test("a cached answer carries the ref of the read that returned it", async () => {
  const dir = repo(SET_UP);
  const head = gitIn(dir, "rev-parse", "HEAD");
  assert.deepEqual(await checkRepositorySetup(dir), { state: "set-up", ref: "main", baseOid: head });
  gitIn(dir, "update-ref", "refs/remotes/origin/main", head);
  const { runner, calls } = recording();
  assert.deepEqual(await checkRepositorySetup(dir, { run: runner }), { state: "set-up", ref: "origin/main", baseOid: head });
  assert.equal(calls.filter((args) => subcommand(args) === "ls-tree").length, 0, "the same commit is not read twice");
});

test("a linked worktree shares its main checkout's answer", async () => {
  const dir = repo(SET_UP);
  const worktree = join(home, `wt-${++counter}`);
  gitIn(dir, "worktree", "add", "-q", "-b", "elsewhere", worktree);
  // The worktree's own HEAD moves on; the answer is still the main checkout's default branch.
  commit(worktree, { "other.md": "x\n" }, "elsewhere");
  const main = await checkRepositorySetup(dir);
  const { runner, calls } = recording();
  assert.deepEqual(await checkRepositorySetup(worktree, { run: runner }), main);
  assert.equal(calls.filter((args) => subcommand(args) === "ls-tree").length, 0, "one cache entry for the repository");
});

/**
 * A `git` on PATH that forwards every call to the real one and logs it, and that, just after the
 * check resolves its commit, runs `mutation` against the repository: the default branch moves
 * mid-check.
 */
function movingGit(repoDir: string, mutation: string): { dir: string; log: string } {
  const dir = join(home, `bin-${++counter}`);
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "calls.log");
  const marker = join(dir, "moved");
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> ${sq(log)}
case "$*" in
  *"rev-parse --verify --quiet refs/heads/main^{commit}"*)
    out=$(${sq(REAL_GIT)} "$@"); code=$?
    if [ ! -e ${sq(marker)} ]; then
      : > ${sq(marker)}
      cd ${sq(repoDir)} && ${mutation} >/dev/null 2>&1
    fi
    printf '%s\\n' "$out"; exit $code ;;
esac
exec ${sq(REAL_GIT)} "$@"
`;
  writeFileSync(join(dir, "git"), script);
  chmodSync(join(dir, "git"), 0o755);
  return { dir, log };
}

async function withGit<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const path = process.env.PATH;
  const override = process.env.MISSION_GIT_BIN;
  process.env.PATH = `${dir}${delimiter}${path ?? ""}`;
  process.env.MISSION_GIT_BIN = join(dir, "git");
  try {
    return await fn();
  } finally {
    process.env.PATH = path;
    if (override === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = override;
  }
}

const commitWith = `${sq(REAL_GIT)} -c user.email=t@test -c user.name=t`;

test("a default branch that moves mid-check answers for the first commit, read by id throughout", async () => {
  const dir = repo(SET_UP);
  const first = gitIn(dir, "rev-parse", "HEAD");
  const { dir: bin, log } = movingGit(dir, `${commitWith} rm -q AGENTS.md && ${commitWith} commit -qm drop`);
  const check = await withGit(bin, () => checkRepositorySetup(dir));
  assert.deepEqual(check, { state: "set-up", ref: "main", baseOid: first });
  assert.notEqual(gitIn(dir, "rev-parse", "main"), first, "the branch did move");
  const calls = readFileSync(log, "utf8").trim().split("\n");
  const trees = calls.filter((line) => line.includes(" ls-tree "));
  assert.equal(trees.length, 1);
  for (const line of trees) assert.ok(line.includes(first), `ls-tree names the resolved commit: ${line}`);

  const next = await checkRepositorySetup(dir);
  assert.equal(next.state, "needed");
  assert.equal(next.state === "needed" ? next.baseOid : null, gitIn(dir, "rev-parse", "main"));
});

test("a link retargeted mid-check is read from the first commit, its target lookup included", async () => {
  const dir = repo({ ".agents/memory/MEMORY.md": "x\n", "CLAUDE.md": "# Claude\n", "AGENTS.md": { link: "CLAUDE.md" } });
  const first = gitIn(dir, "rev-parse", "HEAD");
  const linkBlob = gitIn(dir, "rev-parse", `${first}:AGENTS.md`);
  const { dir: bin, log } = movingGit(dir, `rm AGENTS.md && ln -s MISSING.md AGENTS.md && ${commitWith} commit -qam retarget`);
  const check = await withGit(bin, () => checkRepositorySetup(dir));
  assert.deepEqual(check, { state: "set-up", ref: "main", baseOid: first });
  const calls = readFileSync(log, "utf8").trim().split("\n");
  const trees = calls.filter((line) => line.includes(" ls-tree "));
  const blobs = calls.filter((line) => line.includes(" cat-file "));
  assert.equal(trees.length, 2, "the listing and the target lookup");
  for (const line of trees) assert.ok(line.includes(first), `ls-tree names the resolved commit: ${line}`);
  assert.equal(blobs.length, 1);
  assert.ok(blobs[0]!.endsWith(`cat-file blob ${linkBlob}`), `cat-file names the listed blob: ${blobs[0]}`);

  const next = await checkRepositorySetup(dir);
  assert.equal(next.state, "needed");
  assert.deepEqual(next.state === "needed" ? next.reasons : null, ["no-agents-md"]);
});

/** Whether a process with this pid still exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Poll `read` until it returns a value or `ms` passes; the last value either way. */
async function until<T>(read: () => T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== null || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("a check stopped while it reads an AGENTS.md link's blob kills that read and answers error", async () => {
  // The link's blob is read by `gitBlobPrefix`, which spawns git itself rather than through the
  // check's runner, so its stop is its own. A `git` on PATH forwards every call but that read,
  // which records its pid and hangs (`exec sleep` keeps the pid).
  const dir = repo({ ".agents/memory/MEMORY.md": "x\n", "CLAUDE.md": "# Claude\n", "AGENTS.md": { link: "CLAUDE.md" } });
  const bin = join(home, `bin-${++counter}`);
  mkdirSync(bin, { recursive: true });
  const pidFile = join(bin, "cat-file.pid");
  writeFileSync(join(bin, "git"), `#!/bin/sh
case "$*" in
  *" cat-file blob "*) echo $$ > ${sq(pidFile)}; exec sleep 30 ;;
esac
exec ${sq(REAL_GIT)} "$@"
`);
  chmodSync(join(bin, "git"), 0o755);
  const controller = new AbortController();
  const check = await withGit(bin, async () => {
    const pending = checkRepositorySetup(dir, { signal: controller.signal });
    const pid = await until(() => {
      try { return Number(readFileSync(pidFile, "utf8")) || null; } catch { return null; }
    }, 10_000);
    assert.ok(pid !== null, "the check reached the link's blob read");
    // Promptly, not at the read's own 15 s deadline, which would also end it eventually.
    const abortedAt = Date.now();
    controller.abort();
    const gone = await until(() => (alive(pid) ? null : true), 3_000);
    assert.equal(gone, true, `the blob read (pid ${pid}) was killed when the check stopped`);
    const answer = await pending;
    assert.ok(Date.now() - abortedAt < 3_000, `the check answered ${Date.now() - abortedAt} ms after it was stopped`);
    return answer;
  });
  assert.equal(check.state, "error", JSON.stringify(check));
});

test("a tag of the same short name never stands in for the default branch", async () => {
  // Git resolves a short name to a tag before a branch. The branch `main` holds both files; a tag
  // `main` names an older commit that holds neither.
  const dir = repo({ "README.md": "x\n" });
  const old = gitIn(dir, "rev-parse", "HEAD");
  const head = commit(dir, SET_UP, "set up");
  gitIn(dir, "tag", "main", old);
  assert.deepEqual(await checkRepositorySetup(dir), { state: "set-up", ref: "main", baseOid: head });
});

test("an AGENTS.md link through `..` or ending in `/.` does not count, though it would normalize to a file", async () => {
  const memory = { ".agents/memory/MEMORY.md": "x\n", "CLAUDE.md": "# Claude\n" };
  for (const [name, target] of [
    ["through a missing directory", "missing/../CLAUDE.md"],
    ["through an existing directory", "docs/../CLAUDE.md"],
    ["a file named as a directory", "CLAUDE.md/."],
  ] as const) {
    const dir = linkBlobRepo(target, { ...memory, "docs/x.md": "x\n" });
    const check = await checkRepositorySetup(dir);
    assert.deepEqual(check.state === "needed" ? check.reasons : check, ["no-agents-md"], name);
  }
  const plainDot = linkBlobRepo("./CLAUDE.md", memory);
  assert.equal((await checkRepositorySetup(plainDot)).state, "set-up", "a `./` prefix is harmless");
});

test("a link target that looks like pathspec magic is looked up as a literal name", async () => {
  const target = ":(exclude)guide.md";
  const dir = linkBlobRepo(target, { ".agents/memory/MEMORY.md": "x\n", [target]: "# Guide\n" });
  assert.equal(gitIn(dir, "ls-tree", "--name-only", "HEAD").split("\n").includes(target), true);
  assert.equal((await checkRepositorySetup(dir)).state, "set-up");
});

test("an inherited GIT_DIR never points the check at another repository", async () => {
  const dir = repo(SET_UP);
  const other = repo({ "README.md": "x\n" });
  const before = process.env.GIT_DIR;
  process.env.GIT_DIR = join(other, ".git");
  try {
    assert.deepEqual(await checkRepositorySetup(dir), { state: "set-up", ref: "main", baseOid: gitIn(dir, "rev-parse", "HEAD") });
  } finally {
    if (before === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = before;
  }
});

test("a replacement object never changes which commit's tree the check reads", async () => {
  const dir = repo(SET_UP);
  const named = gitIn(dir, "rev-parse", "HEAD");
  // A commit with neither file, then `git replace` the named commit with it.
  const empty = gitIn(dir, "commit-tree", gitIn(dir, "mktree"), "-m", "empty");
  gitIn(dir, "replace", named, empty);
  assert.notEqual(gitIn(dir, "rev-parse", "HEAD^{tree}"), gitIn(dir, "--no-replace-objects", "rev-parse", "HEAD^{tree}"), "the replacement is in force");
  assert.deepEqual(await checkRepositorySetup(dir), { state: "set-up", ref: "main", baseOid: named });
});
