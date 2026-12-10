import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  deleteLeaseOutput,
  listIgnoredTopLevel,
  matchPreservedPaths,
  nextPreparedLayer,
  normalizeLayer,
  pendingLeaseOutput,
  removeLayer,
} from "../src/server/worktrees/lease-output.ts";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Lease-owned slot state: whole-entry deletion of lease output, against real Git listings.

const IGNORES = [".yarn/", "dist/", "node_modules/", ".next", ".tools/", "escape"].join("\n");

function slot(prefix: string): string {
  const root = tempDir(prefix);
  seedGitRepo(root, { files: { ".gitignore": `${IGNORES}\n`, "package.json": "{}\n", "pkg/package.json": "{}\n" } });
  return root;
}

function write(root: string, relative: string, content = "x"): string {
  const absolute = join(root, relative);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content);
  return absolute;
}

test("lists ignored entries as Git collapses them, nested ignored directories included", async () => {
  const root = slot("lease-output-list-");
  write(root, "node_modules/a/index.js");
  write(root, "pkg/node_modules/b/index.js");
  write(root, ".yarn/cache/c.zip");
  assert.deepEqual((await listIgnoredTopLevel(root)).sort(), [".yarn", "node_modules", "pkg/node_modules"]);
});

test("deletes .yarn, dist and a nested node_modules whole, and keeps layer paths with their contents", async () => {
  const root = slot("lease-output-delete-");
  write(root, ".yarn/cache/c.zip");
  write(root, "dist/out.js");
  write(root, "pkg/node_modules/b/index.js");
  const kept = write(root, "node_modules/a/index.js", "installed");
  const tool = write(root, ".tools/compiler", "built");
  const result = await deleteLeaseOutput(root, ["node_modules", ".tools"]);
  assert.deepEqual(result, { ok: true, deleted: 3 });
  for (const gone of [".yarn", "dist", "pkg/node_modules"]) assert.equal(existsSync(join(root, gone)), false, gone);
  assert.equal(readFileSync(kept, "utf8"), "installed");
  assert.equal(readFileSync(tool, "utf8"), "built");
  // Tracked files are never lease output.
  assert.equal(readFileSync(join(root, "pkg/package.json"), "utf8"), "{}\n");
});

test("descends only along a layer path inside a collapsed entry: .next/cache survives, .next/server goes", async () => {
  const root = slot("lease-output-descend-");
  const cache = write(root, ".next/cache/webpack/pack.gz", "warm");
  write(root, ".next/server/page.js");
  write(root, ".next/BUILD_ID");
  assert.deepEqual(await listIgnoredTopLevel(root), [".next"]);
  const result = await deleteLeaseOutput(root, [".next/cache"]);
  assert.deepEqual(result, { ok: true, deleted: 2 });
  assert.equal(readFileSync(cache, "utf8"), "warm");
  assert.equal(existsSync(join(root, ".next/server")), false);
  assert.equal(existsSync(join(root, ".next/BUILD_ID")), false);
});

test("a symbolic link entry pointing outside the slot is removed as a link and its target survives", async () => {
  const root = slot("lease-output-link-");
  const outside = tempDir("lease-output-outside-");
  const target = write(outside, "precious.txt", "keep me");
  symlinkSync(outside, join(root, "escape"));
  const result = await deleteLeaseOutput(root, []);
  assert.deepEqual(result, { ok: true, deleted: 1 });
  assert.equal(existsSync(join(root, "escape")), false);
  assert.equal(readFileSync(target, "utf8"), "keep me");
});

test("a symbolic link where a layer path's ancestor directory should be is a state failure, with nothing deleted", async () => {
  const root = slot("lease-output-link-ancestor-");
  const outside = tempDir("lease-output-ancestor-outside-");
  write(outside, "cache/data", "outside");
  write(outside, "server/page.js", "outside");
  symlinkSync(outside, join(root, ".next"));
  const dist = write(root, "dist/out.js");
  const result = await deleteLeaseOutput(root, [".next/cache"]);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.category, "state");
  assert.equal(existsSync(dist), true, "nothing is deleted when any target is unsafe");
  assert.equal(readFileSync(join(outside, "server/page.js"), "utf8"), "outside");
  // Removing the layer refuses the same link, rather than following it out of the slot.
  const removed = await removeLayer(root, [".next/cache"]);
  assert.equal(!removed.ok && removed.category, "state");
  assert.equal(readFileSync(join(outside, "cache/data"), "utf8"), "outside");
});

test("an entry on another device is a state failure, with nothing deleted", async () => {
  const root = slot("lease-output-device-");
  const dist = write(root, "dist/out.js");
  write(root, ".yarn/cache/c.zip");
  // A real mount needs privileges a test does not have, so the volume is modelled through the
  // module's `lstat`: `.yarn` reports a device other than the slot's.
  const otherDevice: typeof lstat = (async (path: string) => {
    const info = await lstat(path);
    return path.endsWith("/.yarn") ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { dev: info.dev + 1 }) : info;
  }) as typeof lstat;
  const result = await deleteLeaseOutput(root, [], { lstat: otherDevice });
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.category, "state");
  assert.match(!result.ok ? result.reason : "", /Another volume is mounted at \.yarn/);
  assert.equal(existsSync(dist), true);
  assert.equal(existsSync(join(root, ".yarn/cache/c.zip")), true);
});

test("a 150,000-file ignored tree is deleted whole, with no observation budget", { timeout: 300_000 }, async () => {
  const root = slot("lease-output-large-");
  const base = join(root, "node_modules");
  for (let directory = 0; directory < 300; directory++) {
    const parent = join(base, `pkg-${directory}`);
    mkdirSync(parent, { recursive: true });
    for (let file = 0; file < 500; file++) writeFileSync(join(parent, `f${file}.js`), "");
  }
  const result = await deleteLeaseOutput(root, []);
  assert.deepEqual(result, { ok: true, deleted: 1 });
  assert.equal(existsSync(base), false);
});

test("pending output is reported without being deleted", async () => {
  const root = slot("lease-output-pending-");
  const dist = write(root, "dist/out.js");
  write(root, "node_modules/a/index.js");
  assert.deepEqual(await pendingLeaseOutput(root, ["node_modules"]), { ok: true, paths: ["dist"] });
  assert.equal(existsSync(dist), true);
});

test("the layer is the surviving previous layer, what setup and the claim added, and matching preserved paths", async () => {
  const root = slot("lease-output-layer-");
  write(root, ".tools/compiler");
  write(root, ".next/cache/pack.gz");
  write(root, "pkg/node_modules/b/index.js");
  const before = await listIgnoredTopLevel(root);
  write(root, "node_modules/a/index.js");
  const after = await listIgnoredTopLevel(root);
  const layer = await nextPreparedLayer(root, {
    previous: [".tools", "vanished"],
    before,
    after,
    // `pkg` is tracked, so a pattern naming it is never layer; `.next/cache` is inside `.next`.
    preservePaths: [".next/cache", "pkg", "*/node_modules", ".missing/cache"],
  });
  assert.deepEqual(layer, [".next/cache", ".tools", "node_modules", "pkg/node_modules"]);
});

test("preserved globs never follow a symbolic link", async () => {
  const root = slot("lease-output-glob-link-");
  const outside = tempDir("lease-output-glob-outside-");
  write(outside, "cache/data");
  symlinkSync(outside, join(root, ".next"));
  assert.deepEqual(await matchPreservedPaths(root, [".next/cache"], [".next"]), []);
  assert.equal(lstatSync(join(root, ".next")).isSymbolicLink(), true);
});

test("normalizing a layer sorts, strips trailing slashes and drops paths inside another", () => {
  assert.deepEqual(normalizeLayer(["node_modules/", ".next/cache", "node_modules/a", ".next/cache", "b"]), [".next/cache", "b", "node_modules"]);
});
