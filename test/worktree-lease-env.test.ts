import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { cleanupEnvCopies, ENV_FILE_LIMIT_BYTES, hasUnrecordedEnvFiles, isEnvFileName, provisionEnvFiles } from "../src/server/worktrees/lease-env.ts";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Lease-owned slot state: the main checkout's Git-ignored env files are copied into a slot,
// against real Git listings and a real linked worktree as the slot.

const IGNORES = [".env", ".env.*", "!.env.example", "node_modules/", ".layer/", ""].join("\n");

/** A main checkout with tracked `apps/web`, and a linked worktree of it as the slot. */
function fixture(prefix: string, files: Record<string, string> = {}) {
  const root = tempDir(prefix);
  const main = join(root, "main");
  mkdirSync(main);
  seedGitRepo(main, {
    files: { ".gitignore": IGNORES, ".env.example": "EXAMPLE=1\n", "apps/web/package.json": "{}\n", ...files },
  });
  const slot = join(root, "slot");
  gitIn(main, "worktree", "add", "-q", "--detach", slot, "HEAD");
  return { root, main, slot };
}

function write(root: string, relative: string, content: string, mode?: number): string {
  const absolute = join(root, relative);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content, mode === undefined ? undefined : { mode });
  return absolute;
}

const modeOf = (path: string) => statSync(path).mode & 0o7777;

test("matches .env and .env.* by basename only", () => {
  assert.equal(isEnvFileName(".env"), true);
  assert.equal(isEnvFileName(".env.local"), true);
  assert.equal(isEnvFileName(".env.test.local"), true);
  assert.equal(isEnvFileName(".envrc"), false);
  assert.equal(isEnvFileName("app.env"), false);
  assert.equal(isEnvFileName("env"), false);
});

test("the legacy env scan skips examples only inside ignored directories", async () => {
  const { main, slot } = fixture("lease-env-legacy-example-", { ".gitignore": IGNORES.replace("!.env.example\n", "") });
  write(slot, "node_modules/pkg/.env.example", "PLACEHOLDER=example\n");
  assert.equal(await hasUnrecordedEnvFiles(slot, main), false);

  // Git may collapse a directory with only ignored files without ignoring that directory.
  const example = write(slot, "config/.env.example", "FROM=config\n");
  assert.equal(await hasUnrecordedEnvFiles(slot, main), true);
  rmSync(example);
  write(slot, "node_modules/pkg/.env.local", "FROM=lease\n");
  assert.equal(await hasUnrecordedEnvFiles(slot, main), true);
});

test("copies .env, .env.local and a nested .env.test.local with their modes", async () => {
  const { main, slot } = fixture("lease-env-copy-");
  write(main, ".env", "ROOT=1\n", 0o600);
  write(main, ".env.local", "LOCAL=1\n", 0o640);
  write(main, "apps/web/.env.test.local", "NESTED=1\n", 0o604);
  const result = await provisionEnvFiles(main, slot);
  assert.deepEqual(result, { copied: [".env", ".env.local", "apps/web/.env.test.local"], failed: [] });
  assert.equal(readFileSync(join(slot, ".env"), "utf8"), "ROOT=1\n");
  assert.equal(readFileSync(join(slot, "apps/web/.env.test.local"), "utf8"), "NESTED=1\n");
  assert.equal(modeOf(join(slot, ".env")), 0o600);
  assert.equal(modeOf(join(slot, ".env.local")), 0o640);
  assert.equal(modeOf(join(slot, "apps/web/.env.test.local")), 0o604);
  // The copies are ignored in the slot, so the slot stays clean for the grant's proof.
  assert.equal(gitIn(slot, "status", "--porcelain"), "");
});

test("creates a missing parent inside the slot for a directory that holds only ignored files", async () => {
  const { main, slot } = fixture("lease-env-parent-");
  write(main, "tools/.env", "TOOLS=1\n");
  const result = await provisionEnvFiles(main, slot);
  assert.deepEqual(result.copied, ["tools/.env"]);
  assert.equal(readFileSync(join(slot, "tools/.env"), "utf8"), "TOOLS=1\n");
  assert.equal(gitIn(slot, "status", "--porcelain"), "");
});

test("never copies a tracked .env.example, nor a .env inside ignored node_modules", async () => {
  const { main, slot } = fixture("lease-env-tracked-");
  write(main, "node_modules/pkg/.env", "DEPENDENCY=1\n");
  write(main, ".env", "ROOT=1\n");
  // The slot's own tracked copy is left exactly as the commit has it.
  writeFileSync(join(main, ".env.example"), "EXAMPLE=changed\n");
  const result = await provisionEnvFiles(main, slot);
  assert.deepEqual(result, { copied: [".env"], failed: [] });
  assert.equal(readFileSync(join(slot, ".env.example"), "utf8"), "EXAMPLE=1\n");
  assert.equal(existsSync(join(slot, "node_modules")), false);
});

test("skips a symbolic link and a file over 1 MiB", async () => {
  const { root, main, slot } = fixture("lease-env-skip-");
  const outside = write(root, "outside/secret", "OUTSIDE=1\n");
  symlinkSync(outside, join(main, ".env.linked"));
  write(main, ".env.large", "x".repeat(2 * ENV_FILE_LIMIT_BYTES));
  write(main, ".env.local", "LOCAL=1\n");
  const result = await provisionEnvFiles(main, slot);
  assert.deepEqual(result, { copied: [".env.local"], failed: [] });
  assert.equal(existsSync(join(slot, ".env.linked")), false);
  assert.equal(existsSync(join(slot, ".env.large")), false);
});

test("a bare main repository, or a path that is not a directory, provides nothing", async () => {
  const root = tempDir("lease-env-bare-");
  const bare = join(root, "bare.git");
  gitIn(root, "init", "-q", "--bare", bare);
  write(bare, ".env", "BARE=1\n");
  const slot = join(root, "slot");
  mkdirSync(slot);
  assert.deepEqual(await provisionEnvFiles(bare, slot), { copied: [], failed: [] });
  assert.deepEqual(await provisionEnvFiles(join(root, "missing"), slot), { copied: [], failed: [] });
  assert.deepEqual(await provisionEnvFiles(write(root, "file", "x"), slot), { copied: [], failed: [] });
  assert.equal(existsSync(join(slot, ".env")), false);
});

test("refuses a file whose slot parent is a symbolic link out of the slot, and copies the rest", async () => {
  const { root, main, slot } = fixture("lease-env-escape-");
  write(main, "apps/web/.env.local", "WEB=1\n");
  write(main, ".env", "ROOT=1\n");
  const outside = join(root, "outside");
  mkdirSync(outside);
  rmSync(join(slot, "apps/web"), { recursive: true });
  symlinkSync(outside, join(slot, "apps/web"));
  const result = await provisionEnvFiles(main, slot);
  assert.deepEqual(result.copied, [".env"]);
  assert.deepEqual(result.failed.map((failure) => failure.path), ["apps/web/.env.local"]);
  assert.doesNotMatch(result.failed[0]!.reason, /WEB=1/);
  assert.equal(existsSync(join(outside, ".env.local")), false);
});

test("never overwrites a file already in the slot, and skips one the slot's commit does not ignore", async () => {
  const { main, slot } = fixture("lease-env-present-");
  write(main, ".env", "MAIN=1\n");
  write(slot, ".env", "SLOT=1\n");
  // The slot's ignore rules do not ignore env files: a copy would make the slot dirty.
  write(main, "config/.env.shared", "MAIN=1\n");
  writeFileSync(join(slot, ".gitignore"), ".env\nnode_modules/\n");
  const result = await provisionEnvFiles(main, slot);
  assert.deepEqual(result, { copied: [], failed: [] });
  assert.equal(readFileSync(join(slot, ".env"), "utf8"), "SLOT=1\n");
  assert.equal(existsSync(join(slot, "config/.env.shared")), false);
});

test("inside a layer path, the main checkout's file replaces the one the slot holds", async () => {
  // `.layer` itself is not ignored in the main checkout, so Git lists `.layer/.env` on its own.
  const { main, slot } = fixture("lease-env-layer-", { ".gitignore": IGNORES.replace(".layer/\n", "") });
  write(main, ".layer/.env", "FROM=main\n", 0o600);
  write(slot, ".layer/.env", "FROM=setup\n");
  write(slot, ".layer/bin", "built");
  const result = await provisionEnvFiles(main, slot, { layer: [".layer"] });
  assert.deepEqual(result, { copied: [".layer/.env"], failed: [] });
  assert.equal(readFileSync(join(slot, ".layer/.env"), "utf8"), "FROM=main\n");
  assert.equal(modeOf(join(slot, ".layer/.env")), 0o600);
  assert.equal(readFileSync(join(slot, ".layer/bin"), "utf8"), "built", "nothing else in the layer is touched");
});

test("an env copy journal failure leaves the previous layer file intact", async () => {
  const { main, slot } = fixture("lease-env-journal-");
  write(main, ".env.local", "FROM=main\n");
  const original = write(slot, ".env.local", "FROM=setup\n");
  const result = await provisionEnvFiles(main, slot, {
    layer: [".env.local"],
    beforeCopy: () => { throw new Error("journal unavailable"); },
  });
  assert.deepEqual(result, { copied: [], failed: [{ path: ".env.local", reason: "journal unavailable" }] });
  assert.equal(readFileSync(original, "utf8"), "FROM=setup\n");
  assert.equal(readdirSync(slot).some(name => name.startsWith(".mission-env-copy-")), false);
});

test("a partial env copy never reaches its destination or the copy journal", async (t) => {
  const { main, slot } = fixture("lease-env-partial-");
  const source = write(main, ".env.local", "FROM=main\n");
  const copyFile = fsPromises.copyFile;
  t.mock.method(fsPromises, "copyFile", async (...args: Parameters<typeof copyFile>) => {
    if (args[0] !== source) return copyFile(...args);
    writeFileSync(args[1], "partial");
    throw new Error("copy interrupted");
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const beforeCopy = t.mock.fn();

  const result = await provisionEnvFiles(main, slot, { beforeCopy });
  assert.deepEqual(result, { copied: [], failed: [{ path: ".env.local", reason: "copy interrupted" }] });
  assert.equal(beforeCopy.mock.callCount(), 0);
  assert.equal(existsSync(join(slot, ".env.local")), false);
  assert.equal(readdirSync(slot).some(name => name.startsWith(".mission-env-copy-")), false);
});

test("provisioning skips an env destination on another volume", async (t) => {
  const { main, slot } = fixture("lease-env-volume-");
  write(main, "apps/web/.env", "FROM=main\n");
  const original = write(slot, "apps/web/.env", "FROM=setup\n");
  const lstat = fsPromises.lstat;
  t.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof lstat>) => {
    const info = await lstat(...args);
    if (args[0] === join(slot, "apps/web")) return Object.assign(info, { dev: Number(info.dev) + 1 });
    return info;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const beforeCopy = t.mock.fn();

  const result = await provisionEnvFiles(main, slot, { layer: ["apps/web"], beforeCopy });
  assert.deepEqual(result.copied, []);
  assert.match(result.failed[0]?.reason ?? "", /another volume is mounted/);
  assert.equal(beforeCopy.mock.callCount(), 0);
  assert.equal(readFileSync(original, "utf8"), "FROM=setup\n");
});

test("a main checkout with no env files provides none", async () => {
  const { main, slot } = fixture("lease-env-none-");
  assert.deepEqual(await provisionEnvFiles(main, slot), { copied: [], failed: [] });
});

test("env cleanup removes only the named copies and never follows a symbolic link", async () => {
  const root = tempDir("lease-env-remove-");
  const slot = join(root, "slot");
  mkdirSync(slot);
  seedGitRepo(slot, { files: { ".gitignore": ".tools/\ndeps/\n.venv/\nlinked\n.env\n.env.*\n" } });
  write(slot, ".tools/.env", "copy");
  write(slot, ".tools/bin", "built");
  write(slot, "deps/pkg/.env.example", "shipped");
  write(slot, ".env.local", "copied at the root");
  write(slot, ".venv/.env/bin/python", "a directory named like an env file");
  const outside = join(root, "outside");
  write(outside, ".env", "not the slot's");
  symlinkSync(outside, join(slot, "linked"));
  const result = await cleanupEnvCopies(slot,
    [".tools/.env", ".env.local", ".venv/.env", "linked/.env", "deps/missing/.env"], "delete");
  assert.deepEqual(result.copies, [".env.local", ".tools/.env"]);
  assert.deepEqual(result.failed.map((failure) => failure.path), ["linked/.env"]);
  assert.equal(existsSync(join(slot, ".tools/.env")), false);
  assert.equal(readFileSync(join(slot, ".tools/bin"), "utf8"), "built");
  assert.equal(readFileSync(join(slot, "deps/pkg/.env.example"), "utf8"), "shipped", "only the paths named are removed");
  assert.equal(existsSync(join(slot, ".env.local")), false);
  assert.equal(existsSync(join(slot, ".venv/.env/bin/python")), true);
  assert.equal(readFileSync(join(outside, ".env"), "utf8"), "not the slot's");
});

test("env cleanup never removes a file the slot's commit tracks", async () => {
  // The return's reset can install a commit that tracks a path a lease's copy once wrote.
  const { main, slot } = fixture("lease-env-remove-tracked-");
  write(main, "tools/.env", "TRACKED=1\n");
  gitIn(main, "add", "-f", "tools/.env");
  gitIn(main, "commit", "-qm", "track tools/.env");
  gitIn(slot, "checkout", "-q", "--detach", gitIn(main, "rev-parse", "HEAD"));
  write(slot, "tools/.env.local", "copy");
  const result = await cleanupEnvCopies(slot, ["tools/.env", "tools/.env.local"], "delete");
  assert.deepEqual(result, { copies: ["tools/.env.local"], failed: [] });
  assert.equal(readFileSync(join(slot, "tools/.env"), "utf8"), "TRACKED=1\n");
  assert.equal(gitIn(slot, "status", "--porcelain"), "");
});

test("never creates a directory the slot ignores whole just to hold a copy", async () => {
  const { main, slot } = fixture("lease-env-hidden-dir-");
  // The slot ignores `web/` whole; the main checkout does not, so it lists `web/.env` on its own.
  writeFileSync(join(slot, ".gitignore"), `${IGNORES}web/\n`);
  write(main, "web/.env", "WEB=1\n");
  write(main, ".env", "ROOT=1\n");
  const result = await provisionEnvFiles(main, slot);
  assert.deepEqual(result.copied, [".env"]);
  assert.deepEqual(result.failed.map((failure) => failure.path), ["web/.env"]);
  assert.match(result.failed[0]!.reason, /would create web\/, which the slot ignores whole/);
  assert.doesNotMatch(result.failed[0]!.reason, /WEB=1/);
  assert.equal(existsSync(join(slot, "web")), false, "a later install inside web/ stays visible to the layer");
});
