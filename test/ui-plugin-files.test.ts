import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { PLUGIN_SECTION } from "../src/shared/plugin-api/v1/manifest.ts";
import {
  PLUGIN_FILE_LIMITS, PluginCopyCheck, PluginFilesError, deleteOtherCopies, inspectPluginFolder, keepPluginCopy, pluginFingerprint,
} from "../src/server/ui-plugins/files.ts";
import { writeFiles, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { tempDir } from "./temp-root.mjs";

const work = tempDir("ui-plugin-files-");
after(() => rmSync(work, { recursive: true, force: true }));
let n = 0;
let root = "";
let store = "";
beforeEach(() => {
  root = join(work, `case-${++n}`, "acme-board");
  store = join(work, `case-${n}`, "plugins");
  writePluginFolder(root);
});

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  assert.ok(error instanceof PluginFilesError, `expected a refusal, got ${String(error)}`);
  return error.problems.join(" ");
};

test("the fingerprint names paths and contents, and nothing else about the folder", async () => {
  const first = await inspectPluginFolder(root);
  assert.match(first.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(first.files.length, 4);
  assert.equal(first.reading.manifest?.displayName, "Acme Board");
  // Pinned: changing how a fingerprint is counted would let an old approval name new files.
  assert.equal(pluginFingerprint([
    { path: "b", size: 1, sha256: "b".repeat(64) },
    { path: "a", size: 2, sha256: "a".repeat(64) },
  ]), "592d5272f77e98bec87ead6ba539962da9b6a3a51881edd541c42f8eaa3d4bdd");

  // Git's own folder, a worktree's .git file and Finder's files are left out.
  writeFiles(root, { ".git/HEAD": "ref: refs/heads/main", ".DS_Store": "x", [`${PLUGIN_SECTION}/.DS_Store`]: "x" });
  utimesSync(join(root, "plugin.json"), 1, 1);
  assert.equal((await inspectPluginFolder(root)).fingerprint, first.fingerprint);
  rmSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git"), "gitdir: /elsewhere");
  assert.equal((await inspectPluginFolder(root)).fingerprint, first.fingerprint);

  // One changed byte, one more file and one renamed file each give another name.
  const seen = new Set([first.fingerprint]);
  writeFiles(root, { "notes.txt": "a" });
  seen.add((await inspectPluginFolder(root)).fingerprint);
  writeFiles(root, { "notes.txt": "b" });
  seen.add((await inspectPluginFolder(root)).fingerprint);
  renameSync(join(root, "notes.txt"), join(root, "other.txt"));
  seen.add((await inspectPluginFolder(root)).fingerprint);
  assert.equal(seen.size, 4);
});

test("links, special files and other repositories are refused", async () => {
  writeFileSync(join(work, "secret.txt"), "secret");
  symlinkSync(join(work, "secret.txt"), join(root, "link.txt"));
  assert.match(await refusal(inspectPluginFolder(root)), /"link\.txt" is a link/);
  rmSync(join(root, "link.txt"));

  symlinkSync(work, join(root, "assets"));
  assert.match(await refusal(inspectPluginFolder(root)), /"assets" is a link/);
  rmSync(join(root, "assets"));

  execFileSync("mkfifo", [join(root, "pipe")]);
  assert.match(await refusal(inspectPluginFolder(root)), /"pipe" is not an ordinary file/);
  rmSync(join(root, "pipe"));

  writeFiles(root, { "vendor/lib/.git": "gitdir: ../../.git/modules/lib" });
  assert.match(await refusal(inspectPluginFolder(root)), /"vendor\/lib" is another Git repository/);
  rmSync(join(root, "vendor"), { recursive: true });

  writeFiles(root, { "a\\b.html": "x" });
  assert.match(await refusal(inspectPluginFolder(root)), /characters a plugin's file name cannot use/);
  rmSync(join(root, "a\\b.html"));

  rmSync(join(root, "plugin.json"));
  symlinkSync(join(work, "secret.txt"), join(root, "plugin.json"));
  assert.match(await refusal(inspectPluginFolder(root)), /"plugin\.json" is a link/);
});

test("the folder itself must be a real plugin folder", async () => {
  assert.match(await refusal(inspectPluginFolder("acme-board")), /full path/);
  assert.match(await refusal(inspectPluginFolder(join(work, "nowhere"))), /There is no folder/);
  assert.match(await refusal(inspectPluginFolder(join(root, "plugin.json"))), /is not a folder/);
  assert.match(await refusal(inspectPluginFolder(join(root, PLUGIN_SECTION))), /There is no plugin\.json/);

  // A link to the folder is followed once, to the real path that identifies the plugin.
  symlinkSync(root, join(work, `link-${n}`));
  assert.equal((await inspectPluginFolder(join(work, `link-${n}`))).root, realpathSync(root));

  // Mission Control's own copies, and any folder that holds them, are not a source.
  const kept = await keepPluginCopy(await inspectPluginFolder(root), store);
  assert.match(await refusal(inspectPluginFolder(kept, { avoid: store })), /own plugin files/);
  assert.match(await refusal(inspectPluginFolder(join(store, ".."), { avoid: store })), /own plugin files/);
});

test("the limits stop too many files, one large file and a large folder", async () => {
  assert.deepEqual(PLUGIN_FILE_LIMITS, { files: 2_000, fileBytes: 5 * 1024 * 1024, totalBytes: 25 * 1024 * 1024 });
  const limits = { ...PLUGIN_FILE_LIMITS, files: 4 };
  await inspectPluginFolder(root, { limits });
  writeFiles(root, { "one-more.txt": "" });
  assert.match(await refusal(inspectPluginFolder(root, { limits })), /more than 4 files/);

  writeFiles(root, { "big.bin": "" });
  truncateSync(join(root, "big.bin"), PLUGIN_FILE_LIMITS.fileBytes);
  await inspectPluginFolder(root);
  truncateSync(join(root, "big.bin"), PLUGIN_FILE_LIMITS.fileBytes + 1);
  assert.match(await refusal(inspectPluginFolder(root)), /"big\.bin" is larger than 5 MB/);

  for (let i = 0; i < 5; i += 1) {
    writeFiles(root, { [`big-${i}.bin`]: "" });
    truncateSync(join(root, `big-${i}.bin`), PLUGIN_FILE_LIMITS.fileBytes);
  }
  rmSync(join(root, "big.bin"));
  assert.match(await refusal(inspectPluginFolder(root)), /larger than 25 MB/);
});

test("a kept copy is exact, private and complete, and the source is untouched", async () => {
  const folder = await inspectPluginFolder(root);
  const before = readdirSync(root, { recursive: true }).sort();
  const kept = await keepPluginCopy(folder, store);
  assert.equal(kept, join(store, folder.fingerprint));
  assert.equal((await inspectPluginFolder(kept)).fingerprint, folder.fingerprint);
  assert.equal(statSync(join(kept, "plugin.json")).mode & 0o777, 0o400);
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
  assert.deepEqual(readdirSync(store), [folder.fingerprint], "nothing half finished is left behind");

  // A second add keeps the good copy in place.
  const inode = statSync(kept).ino;
  await keepPluginCopy(folder, store);
  assert.equal(statSync(kept).ino, inode);
});

test("a file that changes during the copy leaves no copy", async () => {
  const folder = await inspectPluginFolder(root);
  writeFiles(root, { [`${PLUGIN_SECTION}/board.html`]: "<!doctype html><title>Bored</title>" });
  assert.match(await refusal(keepPluginCopy(folder, store)), /changed while Mission Control was copying it/);
  assert.deepEqual(readdirSync(store), []);

  // The same for a file added, removed, or swapped for a link after it was read.
  const again = await inspectPluginFolder(root);
  writeFiles(root, { "extra.txt": "x" });
  assert.match(await refusal(keepPluginCopy(again, store)), /changed/);
  rmSync(join(root, "extra.txt"));
  rmSync(join(root, "plugin.json"));
  symlinkSync(join(work, "secret.txt"), join(root, "plugin.json"));
  assert.match(await refusal(keepPluginCopy(again, store)), /link/);
  assert.deepEqual(readdirSync(store), []);
});

test("a damaged copy is noticed, and adding the plugin again repairs it", async () => {
  const folder = await inspectPluginFolder(root);
  const kept = await keepPluginCopy(folder, store);
  const check = new PluginCopyCheck(kept, folder.files);
  assert.equal(await check.exact(), true);
  assert.equal(await check.exact(), true);

  const page = join(kept, PLUGIN_SECTION, "board.html");
  const good = readFileSync(page);
  const bad = Buffer.from(good);
  bad[0] = bad[0]! ^ 1;
  const times = statSync(page);
  chmodSync(page, 0o600);
  writeFileSync(page, bad);
  // Setting the old size and time back does not hide it: the change time moved as well.
  utimesSync(page, times.atime, times.mtime);
  assert.equal(await check.exact(), false);
  assert.equal(await new PluginCopyCheck(kept, folder.files).exact(), false);

  assert.equal(await keepPluginCopy(folder, store), kept);
  assert.equal(await check.exact(), true);
  assert.deepEqual(readFileSync(page), good);
  assert.deepEqual(readdirSync(store), [folder.fingerprint]);

  writeFileSync(join(kept, "extra.js"), "");
  assert.equal(await check.exact(), false, "an extra file is not part of the approved copy");
  rmSync(join(kept, "extra.js"));
  writeFileSync(join(kept, ".DS_Store"), "");
  assert.equal(await check.exact(), true, "Finder's file is ignored, as it was when copying");
  rmSync(page);
  assert.equal(await check.exact(), false);
  linkSync(join(kept, PLUGIN_SECTION, "stats.html"), page);
  assert.equal(await check.exact(), false);
  rmSync(kept, { recursive: true });
  assert.equal(await check.exact(), false);
  mkdirSync(join(store, "elsewhere"));
  symlinkSync(root, kept);
  assert.equal(await check.exact(), false, "a link to the right files is not the kept copy");
});

test("only copies no version names are deleted", async () => {
  const folder = await inspectPluginFolder(root);
  await keepPluginCopy(folder, store);
  mkdirSync(join(store, "a".repeat(64)));
  mkdirSync(join(store, ".incoming-1234"));
  mkdirSync(join(store, "someone-elses"));
  await deleteOtherCopies(store, new Set([folder.fingerprint]));
  assert.deepEqual(readdirSync(store).sort(), [folder.fingerprint, "someone-elses"].sort());
  await deleteOtherCopies(join(work, "not-made-yet"), new Set());
  assert.equal(existsSync(join(work, "not-made-yet")), false);
});
