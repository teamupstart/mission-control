import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { HoldingRefusal, WorktreeHolding } from "../src/server/worktrees/holding.ts";
import { tempDir } from "./temp-root.mjs";

// The holding area's stuck entries, one record each: what automatic worktree cleanup hands the
// operator instead of a count.

const DAY = 24 * 60 * 60 * 1000;

function area(t: TestContext) {
  const dir = realpathSync(tempDir("holding-stuck-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "holding");
  const holding = new WorktreeHolding({
    root, now: () => 1_900_000_000_000, remove: async (path) => rmSync(path, { recursive: true }), measure: async () => 2048,
  });
  return { dir, root, holding };
}

/** An entry exactly as a daemon that stopped part-way leaves it. */
function writeEntry(root: string, id: string, state: "moving" | "held" | "restoring" | "purging", over: Record<string, unknown> = {}): void {
  const entry = join(root, id);
  mkdirSync(join(entry, "content"), { recursive: true });
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1, id, kind: "checkout", class: "task-checkout", originalPath: `/state/worktrees/${id}`, source: `/state/worktrees/${id}`,
    repoRoot: "/repo", heldAt: 1, purgeAt: 1 + 3 * DAY, bytes: 512, state, ...over,
  }));
}

test("listStuck names each moving, restoring and purging entry, and leaves held ones out", async (t) => {
  const { root, holding } = area(t);
  writeEntry(root, "100-aaaaaaaa", "moving");
  writeEntry(root, "200-bbbbbbbb", "held");
  writeEntry(root, "300-cccccccc", "restoring", { kind: "folder", class: "leftover", repoRoot: null, bytes: null });
  writeEntry(root, "400-dddddddd", "purging");
  const stuck = await holding.listStuck();
  assert.deepEqual(stuck.map((entry) => [entry.id, entry.state]), [
    ["100-aaaaaaaa", "moving"],
    ["300-cccccccc", "restoring"],
    ["400-dddddddd", "purging"],
  ]);
  assert.deepEqual(stuck[1], {
    id: "300-cccccccc", kind: "folder", class: "leftover", originalPath: "/state/worktrees/300-cccccccc",
    contentPath: join(root, "300-cccccccc", "content"), repoRoot: null, bytes: null, state: "restoring",
  });
  assert.deepEqual((await holding.list()).map((entry) => entry.id), ["200-bbbbbbbb"], "the held entry is still restorable");
});

test("listStuck is empty for a holding area that does not exist yet, and skips an unreadable manifest", async (t) => {
  const { root, holding } = area(t);
  assert.deepEqual(await holding.listStuck(), []);
  mkdirSync(join(root, "500-eeeeeeee"), { recursive: true });
  writeFileSync(join(root, "500-eeeeeeee", "manifest.json"), "{ not json");
  writeEntry(root, "600-ffffffff", "purging");
  assert.deepEqual((await holding.listStuck()).map((entry) => entry.id), ["600-ffffffff"]);
});

test("origins names every entry, and rejects rather than leave out a manifest that does not parse", async (t) => {
  const { root, holding } = area(t);
  assert.deepEqual(await holding.origins(), [], "a holding area that does not exist yet");
  writeEntry(root, "100-aaaaaaaa", "held");
  writeEntry(root, "200-bbbbbbbb", "purging");
  assert.deepEqual(await holding.origins(), ["/state/worktrees/100-aaaaaaaa", "/state/worktrees/200-bbbbbbbb"]);
  for (const text of ["{ not json", JSON.stringify({ version: 1, id: "300-cccccccc" })]) {
    mkdirSync(join(root, "300-cccccccc"), { recursive: true });
    writeFileSync(join(root, "300-cccccccc", "manifest.json"), text);
    await assert.rejects(holding.origins(), /holding entry 300-cccccccc does not parse/, text);
  }
  // The operator's own list still shows what it can.
  assert.deepEqual((await holding.list()).map((entry) => entry.id), ["100-aaaaaaaa"]);
});

test("listStuck rejects when the holding area or a manifest cannot be read, rather than reading it as empty", async (t) => {
  const { root, holding } = area(t);
  writeEntry(root, "700-77777777", "moving");
  // A manifest path Node cannot read as a file: a failed read, not an absent entry.
  mkdirSync(join(root, "800-88888888", "manifest.json"), { recursive: true });
  await assert.rejects(holding.listStuck());
  rmSync(join(root, "800-88888888"), { recursive: true });
  assert.deepEqual((await holding.listStuck()).map((entry) => entry.id), ["700-77777777"]);
  chmodSync(root, 0o000);
  try {
    await assert.rejects(holding.listStuck());
  } finally {
    chmodSync(root, 0o755);
  }
});

test("a hold in flight is never listed as stuck: listStuck waits for the holding area's turn", async (t) => {
  const { dir, holding } = area(t);
  const source = join(dir, "worktrees", "left");
  mkdirSync(source, { recursive: true });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const inMove = new Promise<void>((resolve) => { entered = resolve; });
  const held = holding.hold({
    source, originalPath: source, kind: "folder", class: "leftover", holdMs: DAY,
    // The manifest is already written as `moving` when this runs.
    beforeMove: async () => { entered(); await gate; return null; },
  });
  await inMove;
  let settled = false;
  const stuck = holding.listStuck().then((entries) => { settled = true; return entries; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, "it waits while the hold's manifest says moving");
  release();
  await held;
  assert.deepEqual(await stuck, [], "it ran after the hold finished, when the entry was held");
});

test("forcePurge removes stuck moving, restoring and purging entries and refuses held or missing ones", async (t) => {
  const { root, holding } = area(t);
  writeEntry(root, "100-aaaaaaaa", "moving", { kind: "folder", repoRoot: null });
  writeEntry(root, "200-bbbbbbbb", "held", { kind: "folder", repoRoot: null });
  writeEntry(root, "300-cccccccc", "restoring", { kind: "folder", repoRoot: null });
  writeEntry(root, "400-dddddddd", "purging", { kind: "folder", repoRoot: null });
  writeFileSync(join(root, "100-aaaaaaaa", "content", "dirty.txt"), "data\n");
  writeFileSync(join(root, "400-dddddddd", "content", "dirty.txt"), "data\n");

  const purgedMoving = await holding.forcePurge("100-aaaaaaaa");
  assert.equal(purgedMoving.id, "100-aaaaaaaa");
  assert.equal(existsSync(join(root, "100-aaaaaaaa")), false);

  const purgedRestoring = await holding.forcePurge("300-cccccccc");
  assert.equal(purgedRestoring.state, "restoring");
  assert.equal(existsSync(join(root, "300-cccccccc")), false);

  const purgedPurging = await holding.forcePurge("400-dddddddd");
  assert.equal(purgedPurging.state, "purging");
  assert.equal(existsSync(join(root, "400-dddddddd")), false);

  await assert.rejects(() => holding.forcePurge("200-bbbbbbbb"), HoldingRefusal);
  assert.equal(existsSync(join(root, "200-bbbbbbbb", "manifest.json")), true, "held entry is untouched");
  await assert.rejects(() => holding.forcePurge("999-99999999"), HoldingRefusal);
  await assert.rejects(() => holding.forcePurge("../escape"), HoldingRefusal);
  assert.deepEqual(await holding.listStuck(), []);
});

test("forcePurge runs best-effort git unlock/remove, falls back to removeTree, and prunes only after content is gone", async (t) => {
  const dir = realpathSync(tempDir("holding-force-purge-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "holding");
  const events: string[] = [];
  const holding = new WorktreeHolding({
    root,
    now: () => 1_900_000_000_000,
    remove: async (path) => {
      events.push("fs:remove");
      rmSync(path, { recursive: true });
    },
    measure: async () => 512,
    git: async (_repoRoot, args) => {
      events.push(`git:${args.slice(0, 2).join(" ")}`);
      return { ok: false, detail: "git registration broken" };
    },
  });
  writeEntry(root, "500-eeeeeeee", "purging", { kind: "checkout", repoRoot: "/repo" });
  writeFileSync(join(root, "500-eeeeeeee", "content", "file.txt"), "hello\n");

  await holding.forcePurge("500-eeeeeeee");
  assert.equal(existsSync(join(root, "500-eeeeeeee")), false);
  assert.deepEqual(events, ["git:worktree unlock", "git:worktree remove", "fs:remove", "git:worktree prune"]);
});

test("forcePurge journals purging before remove so moving and restoring partial failures never turn into held", async (t) => {
  const dir = realpathSync(tempDir("holding-force-purge-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "holding");
  let fail = true;
  const holding = new WorktreeHolding({
    root,
    now: () => 1_900_000_000_000,
    remove: async (path) => {
      if (fail) throw new Error("EACCES");
      rmSync(path, { recursive: true });
    },
    measure: async () => 512,
  });
  writeEntry(root, "600-ffffffff", "purging", { kind: "folder", repoRoot: null });
  writeEntry(root, "601-11111111", "moving", { kind: "folder", repoRoot: null });
  writeEntry(root, "602-22222222", "restoring", { kind: "folder", repoRoot: null });

  for (const id of ["600-ffffffff", "601-11111111", "602-22222222"]) {
    await assert.rejects(() => holding.forcePurge(id), /EACCES/);
    const manifest = JSON.parse(readFileSync(join(root, id, "manifest.json"), "utf8")) as { state: string };
    assert.equal(manifest.state, "purging", `${id} is persisted as purging before remove fails`);
  }
  // Reconcile without purge allowed must keep them stuck/purging rather than converting to held.
  const reconciled = await holding.reconcile([], { purge: () => false });
  assert.equal(reconciled.unpurged, 3);
  assert.deepEqual(await holding.list(), [], "partially removed moving/restoring entries must not become held");
  assert.deepEqual((await holding.listStuck()).map((entry) => entry.id), ["600-ffffffff", "601-11111111", "602-22222222"]);

  fail = false;
  for (const id of ["600-ffffffff", "601-11111111", "602-22222222"]) {
    await holding.forcePurge(id);
    assert.equal(existsSync(join(root, id)), false);
  }
  assert.deepEqual(await holding.listStuck(), []);
});
