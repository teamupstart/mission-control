import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { gitIn } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { WORKTREE_EVIDENCE_CLEANUP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";

const home = tempDir("mission-disposable-ignored-");
process.env.MISSION_HOME = home;
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const {
  IGNORED_EVIDENCE_MANIFEST, IgnoredEvidenceManifestSchema, preserveDisposableIgnored, writeEvidenceManifest,
} = await import("../src/server/worktrees/disposable-ignored.ts");
const { removeTree } = await import("../src/server/util/remove-tree.ts");
const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const ON = { filterRegenerable: true };
const go = () => null;

/** A real Git checkout holding `files`; a path under `tracked` is committed, the rest is local. */
function checkout(t: TestContext, files: readonly string[], tracked: readonly string[] = []) {
  const root = realpathSync(tempDir("mission-ignored-checkout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  gitIn(root, "init", "-q");
  for (const file of [...files, ...tracked]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `contents of ${file}`);
  }
  if (tracked.length) gitIn(root, "add", "-f", ...tracked);
  const log = t.mock.method(console, "info", () => {});
  return {
    root,
    evidence: join(home, "worktree-ignored-evidence", basename(root)),
    logs: () => log.mock.calls.map(({ arguments: [line] }) => JSON.parse(String(line).replace("[worktrees] ", ""))),
  };
}

function onlyBatch(evidence: string): string {
  const batches = readdirSync(evidence);
  assert.equal(batches.length, 1);
  return join(evidence, batches[0]!);
}

test("rebuildable folders are deleted at any depth, and nothing is left in evidence", async (t) => {
  const roots = ["node_modules", "packages/a/node_modules", "dist", "native/listener/.build", ".tmp-voice", ".evidence", ".pipeline", "test-results"];
  const w = checkout(t, roots.map((root) => `${root}/deep/file`), ["packages/a/index.ts"]);
  assert.equal(await preserveDisposableIgnored(w.root, roots, go, ON), null);
  for (const root of roots) assert.equal(existsSync(join(w.root, root)), false, root);
  assert.ok(existsSync(join(w.root, "packages/a/index.ts")));
  assert.equal(existsSync(w.evidence), false);
  const [line] = w.logs();
  assert.equal(line.event, "ignored_files");
  assert.equal(line.outcome, "cleared");
  assert.equal(line.deleted.entries, roots.length);
  assert.ok(line.deleted.bytes > 0);
  assert.deepEqual(line.kept, { entries: 0, bytes: 0 });
});

test("a linked node_modules loses its link and keeps its target", async (t) => {
  const w = checkout(t, []);
  const target = tempDir("mission-shared-install-");
  writeFileSync(join(target, "package"), "the main checkout's install");
  symlinkSync(target, join(w.root, "node_modules"));
  assert.equal(await preserveDisposableIgnored(w.root, ["node_modules"], go, {
    ...ON, remove: async () => assert.fail("a link is never removed as a tree"),
  }), null);
  assert.equal(lstatSync(join(w.root, "node_modules"), { throwIfNoEntry: false }), undefined);
  assert.deepEqual(readdirSync(target), ["package"]);
  assert.equal(readFileSync(join(target, "package"), "utf8"), "the main checkout's install");
  assert.equal(existsSync(w.evidence), false);
});

test("unrecognised files move to evidence beside a manifest", async (t) => {
  const kept = ["notes/scratch.md", "docs/mockups/draft.html", ".env.local", "build/app.js"];
  const w = checkout(t, ["node_modules/dep/index.js", ...kept]);
  assert.equal(await preserveDisposableIgnored(w.root, ["node_modules", ...kept], go, { ...ON, now: () => 1_900_000_000_000 }), null);
  assert.equal(existsSync(join(w.root, "node_modules")), false);
  const batch = onlyBatch(w.evidence);
  assert.match(basename(batch), /^1900000000000-[0-9a-f-]{36}$/);
  for (const file of kept) {
    assert.equal(existsSync(join(w.root, file)), false, file);
    assert.equal(readFileSync(join(batch, file), "utf8"), `contents of ${file}`);
  }
  assert.equal(existsSync(join(batch, "node_modules")), false);
  assert.deepEqual(IgnoredEvidenceManifestSchema.parse(JSON.parse(readFileSync(join(batch, IGNORED_EVIDENCE_MANIFEST), "utf8"))), {
    version: 1, createdAt: 1_900_000_000_000, checkoutName: basename(w.root), originalCheckoutPath: w.root, state: "held",
  });
  assert.equal(statSync(join(batch, IGNORED_EVIDENCE_MANIFEST)).mode & 0o777, 0o600);
  assert.equal(w.logs()[0].deleted.entries, 1);
  assert.equal(w.logs()[0].kept.entries, kept.length);
  assert.ok(w.logs()[0].kept.bytes > 0);
});

test("a recognised name is no proof when Git tracks files in the folder, or when it is a plain file", async (t) => {
  // `Dist` differs only in case, which a case-insensitive volume treats as the same folder.
  for (const tracked of ["dist/index.js", "Dist/index.js"]) {
    const w = checkout(t, ["dist/.env", ".tmpnotes", "web/dist/app.js"], [tracked]);
    assert.equal(await preserveDisposableIgnored(w.root, ["dist/.env", ".tmpnotes", "web/dist/app.js"], go, ON), null);
    const batch = onlyBatch(w.evidence);
    assert.equal(readFileSync(join(batch, "dist/.env"), "utf8"), "contents of dist/.env");
    assert.equal(readFileSync(join(batch, ".tmpnotes"), "utf8"), "contents of .tmpnotes");
    assert.ok(existsSync(join(w.root, tracked)));
    // A pattern such as `dist/*` lists the files one by one; an untracked folder is still output.
    assert.equal(existsSync(join(w.root, "web/dist/app.js")), false);
    assert.equal(existsSync(join(batch, "web")), false);
  }
});

for (const bare of [false, true]) test(`a rebuildable folder that holds a ${bare ? "bare " : ""}repository is kept`, async (t) => {
  const w = checkout(t, ["dist/subrepo/work.txt", "node_modules/dep/index.js"]);
  gitIn(join(w.root, "dist/subrepo"), "init", "-q", ...(bare ? ["--bare"] : []));
  assert.equal(await preserveDisposableIgnored(w.root, ["dist", "node_modules"], go, ON), null);
  assert.equal(readFileSync(join(onlyBatch(w.evidence), "dist/subrepo/work.txt"), "utf8"), "contents of dist/subrepo/work.txt");
  assert.equal(existsSync(join(w.root, "node_modules")), false);
});

const SWIFT = "native/listener";
/** A Swift package's build folder as SwiftPM lays it out: one clone and one bare mirror. */
function swiftBuild(t: TestContext, files: readonly string[] = [], tracked = [`${SWIFT}/Package.swift`]) {
  const w = checkout(t, [`${SWIFT}/.build/workspace-state.json`, `${SWIFT}/.build/checkouts/Audio/a.swift`,
    `${SWIFT}/.build/repositories/Audio-1/description`, ...files], tracked);
  gitIn(join(w.root, SWIFT, ".build/checkouts/Audio"), "init", "-q");
  gitIn(join(w.root, SWIFT, ".build/repositories/Audio-1"), "init", "-q", "--bare");
  return { ...w, build: join(w.root, SWIFT, ".build") };
}

test("a Swift package's .build is deleted with the clones SwiftPM made", async (t) => {
  const w = swiftBuild(t);
  assert.equal(await preserveDisposableIgnored(w.root, [`${SWIFT}/.build`], go, ON), null);
  assert.equal(existsSync(w.build), false);
  assert.ok(existsSync(join(w.root, SWIFT, "Package.swift")));
  assert.equal(existsSync(w.evidence), false);
});

/** The copy of a mirror SwiftPM keeps when `--cache-path` points inside `.build`. */
function cacheMirror(build: string, path: string, bare = true) {
  mkdirSync(join(build, path), { recursive: true });
  gitIn(join(build, path), "init", "-q", ...(bare ? ["--bare"] : []));
}

test("a package cache inside .build is deleted with it when its mirrors match SwiftPM's own", async (t) => {
  const w = swiftBuild(t);
  cacheMirror(w.build, "swift-cache/repositories/Audio-1");
  assert.equal(await preserveDisposableIgnored(w.root, [`${SWIFT}/.build`], go, ON), null);
  assert.equal(existsSync(w.build), false);
  assert.equal(existsSync(w.evidence), false);
});

for (const [why, path, bare] of [
  ["whose name matches no mirror", "swift-cache/repositories/Other-2", true],
  ["that is not bare", "swift-cache/repositories/Audio-1", false],
  ["one level deeper", "a/swift-cache/repositories/Audio-1", true],
  ["inside a clone", "checkouts/repositories/Audio-1", true],
] as const) test(`a .build is kept with a cached repository ${why}`, async (t) => {
  const w = swiftBuild(t);
  cacheMirror(w.build, path, bare);
  assert.equal(await preserveDisposableIgnored(w.root, [`${SWIFT}/.build`], go, ON), null);
  assert.ok(existsSync(join(onlyBatch(w.evidence), SWIFT, ".build", path)));
});

for (const [why, prepare] of [
  ["no tracked Package.swift", (t: TestContext) => swiftBuild(t, [`${SWIFT}/Package.swift`], [])],
  ["no workspace-state.json", (t: TestContext) => {
    const w = swiftBuild(t);
    rmSync(join(w.build, "workspace-state.json"));
    return w;
  }],
  ["a repository elsewhere in it", (t: TestContext) => {
    const w = swiftBuild(t, [`${SWIFT}/.build/scratch/work.txt`]);
    gitIn(join(w.build, "scratch"), "init", "-q");
    return w;
  }],
  ["a repository inside a clone", (t: TestContext) => {
    const w = swiftBuild(t, [`${SWIFT}/.build/checkouts/Audio/vendor/work.txt`]);
    gitIn(join(w.build, "checkouts/Audio/vendor"), "init", "-q");
    return w;
  }],
] as const) test(`a .build with SwiftPM clones is kept with ${why}`, async (t) => {
  const w = prepare(t);
  assert.equal(await preserveDisposableIgnored(w.root, [`${SWIFT}/.build`], go, ON), null);
  assert.ok(existsSync(join(onlyBatch(w.evidence), SWIFT, ".build/checkouts/Audio/.git")));
});

test("SwiftPM's clone folders are no exception in another rebuildable folder", async (t) => {
  const w = checkout(t, ["dist/workspace-state.json", "dist/checkouts/Audio/a.swift"], ["Package.swift"]);
  gitIn(join(w.root, "dist/checkouts/Audio"), "init", "-q");
  assert.equal(await preserveDisposableIgnored(w.root, ["dist"], go, ON), null);
  assert.ok(existsSync(join(onlyBatch(w.evidence), "dist/checkouts/Audio/.git")));
});

test("files Git lists one by one inside a repository of their own are kept", async (t) => {
  const w = checkout(t, []);
  mkdirSync(join(w.root, "dist"));
  gitIn(join(w.root, "dist"), "init", "-q", "--bare", "mirror.git");
  const entries = ["dist/mirror.git/HEAD", "dist/mirror.git/objects", "dist/mirror.git/refs"];
  assert.equal(await preserveDisposableIgnored(w.root, entries, go, ON), null);
  const batch = onlyBatch(w.evidence);
  for (const entry of entries) assert.ok(existsSync(join(batch, entry)), entry);
  assert.equal(w.logs()[0].deleted.entries, 0);
});

test("a rebuildable folder reached through a linked parent is not deleted", async (t) => {
  const w = checkout(t, []);
  const outside = tempDir("mission-linked-parent-");
  mkdirSync(join(outside, ".build"));
  writeFileSync(join(outside, ".build", "work"), "somebody's work");
  symlinkSync(outside, join(w.root, "native"));
  assert.equal(await preserveDisposableIgnored(w.root, ["native/.build"], go, ON),
    "an ignored checkout path changed before it could be preserved");
  assert.ok(existsSync(join(outside, ".build", "work")));
});

test("a volume mounted in a rebuildable folder refuses before anything is deleted", async (t) => {
  const w = checkout(t, ["dist/app.js", "node_modules/volume/data", "notes"]);
  assert.equal(await preserveDisposableIgnored(w.root, ["dist", "node_modules", "notes"], go, {
    ...ON, mountPoints: async () => ["/", join(w.root, "node_modules/volume")],
  }), "another volume is mounted in an ignored checkout directory");
  for (const file of ["dist/app.js", "node_modules/volume/data", "notes"]) assert.ok(existsSync(join(w.root, file)), file);
  assert.equal(existsSync(w.evidence), false);
});

test("a volume mounted above files Git lists one by one refuses, and the mount table is read once to sort them", async (t) => {
  const files = ["packages/a/dist/app.js", "packages/a/dist/app.css"];
  const w = checkout(t, files);
  // A bind mount from the same disk has the checkout's own device number, so only the table shows it.
  for (const mount of ["packages", "packages/a/dist", "packages/a/dist/app.js"]) {
    assert.equal(await preserveDisposableIgnored(w.root, files, go, { ...ON, mountPoints: async () => ["/", join(w.root, mount)] }),
      "another volume is mounted in an ignored checkout directory", mount);
    for (const file of files) assert.ok(existsSync(join(w.root, file)), file);
  }
  let reads = 0;
  assert.equal(await preserveDisposableIgnored(w.root, files, go, {
    ...ON, mountPoints: async () => { reads++; return ["/"]; }, recheck: async () => "a process still uses a checkout",
  }), "a process still uses a checkout");
  assert.equal(reads, 2, "once to sort the entries, once before the first deletion");
  assert.equal(await preserveDisposableIgnored(w.root, files, go, ON), null);
  for (const file of files) assert.equal(existsSync(join(w.root, file)), false, file);
});

test("a blocker or a failed recheck deletes nothing", async (t) => {
  const w = checkout(t, ["node_modules/dep", "notes"]);
  const entries = ["node_modules", "notes"];
  assert.equal(await preserveDisposableIgnored(w.root, entries, () => "worktree cleanup is report-only", ON), "worktree cleanup is report-only");
  assert.equal(await preserveDisposableIgnored(w.root, entries, go, { ...ON, recheck: async () => "a process still uses a checkout" }),
    "a process still uses a checkout");
  assert.ok(existsSync(join(w.root, "node_modules/dep")));
  assert.ok(existsSync(join(w.root, "notes")));
  assert.equal(existsSync(w.evidence), false);
  assert.deepEqual(w.logs(), []);
});

test("a folder replaced during the recheck is not deleted", async (t) => {
  const w = checkout(t, ["node_modules/dep"]);
  const target = tempDir("mission-replacement-");
  writeFileSync(join(target, "work"), "somebody's work");
  assert.equal(await preserveDisposableIgnored(w.root, ["node_modules"], go, { ...ON, recheck: async () => {
    rmSync(join(w.root, "node_modules"), { recursive: true });
    symlinkSync(target, join(w.root, "node_modules"));
    return null;
  } }), "an ignored checkout path changed before it could be preserved");
  assert.ok(lstatSync(join(w.root, "node_modules")).isSymbolicLink());
  assert.ok(existsSync(join(target, "work")));
});

test("a link or folder replaced by a new folder during the recheck is not deleted", async (t) => {
  const w = checkout(t, ["dist/app.js"]);
  const target = tempDir("mission-link-target-");
  symlinkSync(target, join(w.root, "node_modules"));
  for (const entry of ["dist", "node_modules"]) {
    assert.equal(await preserveDisposableIgnored(w.root, [entry], go, { ...ON, recheck: async () => {
      rmSync(join(w.root, entry), { recursive: true });
      mkdirSync(join(w.root, entry));
      writeFileSync(join(w.root, entry, "work"), "somebody's work");
      return null;
    } }), "an ignored checkout path changed before it could be preserved", entry);
    assert.ok(existsSync(join(w.root, entry, "work")), entry);
  }
});

test("a repository that appears in a later folder stops the cleanup, and the retry keeps it", async (t) => {
  const w = checkout(t, ["dist/app.js", "node_modules/dep/index.js"]);
  assert.equal(await preserveDisposableIgnored(w.root, ["dist", "node_modules"], go, { ...ON, remove: async (path, options) => {
    assert.equal(options.oneFileSystem, true, "the deletion itself refuses to enter another volume");
    await removeTree(path, options);
    gitIn(join(w.root, "node_modules/dep"), "init", "-q");
  } }), "an ignored checkout path changed before it could be preserved");
  assert.equal(existsSync(join(w.root, "dist")), false);
  assert.ok(existsSync(join(w.root, "node_modules/dep/.git")));
  assert.equal(w.logs()[0].outcome, "stopped");
  assert.equal(w.logs()[0].deleted.entries, 1);

  assert.equal(await preserveDisposableIgnored(w.root, ["node_modules"], go, ON), null);
  assert.ok(existsSync(join(onlyBatch(w.evidence), "node_modules/dep/.git")));
});

test("a move that fails leaves no empty batch behind", async (t) => {
  const w = checkout(t, ["notes"]);
  let asked = 0;
  assert.equal(await preserveDisposableIgnored(w.root, ["notes"], () => asked++ ? null : "task checkout ownership changed", ON),
    "task checkout ownership changed");
  assert.deepEqual(readdirSync(w.evidence), []);
  assert.ok(existsSync(join(w.root, "notes")));
});

test("an ignored file with the manifest's own name holds the checkout", async (t) => {
  // The file system may ignore case, and a folder of that name would collide too.
  for (const name of [IGNORED_EVIDENCE_MANIFEST, ".MANIFEST.JSON", ".MANIFEST.JSON/node_modules"]) {
    const w = checkout(t, [name, "node_modules/dep"]);
    assert.match(await preserveDisposableIgnored(w.root, ["node_modules", name], go, ON) ?? "", /evidence manifest/, name);
    assert.ok(existsSync(join(w.root, "node_modules/dep")), name);
    assert.ok(existsSync(join(w.root, name)), name);
    assert.equal(existsSync(w.evidence), false, name);
  }
});

test("the preview flag decides: off moves everything with no manifest, and turning it off stops a cleanup", async (t) => {
  const w = checkout(t, ["node_modules/dep", "dist/app.js"]);
  assert.equal(await preserveDisposableIgnored(w.root, ["node_modules"], go), null);
  const batch = onlyBatch(w.evidence);
  assert.deepEqual(readdirSync(batch), ["node_modules"]);
  assert.deepEqual(w.logs(), []);

  const set = overrideFeatureFlag(t, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID, true);
  assert.equal(await preserveDisposableIgnored(w.root, ["dist"], go, { recheck: async () => { set(false); return null; } }),
    "worktree evidence cleanup was turned off during cleanup");
  assert.ok(existsSync(join(w.root, "dist/app.js")));
  set(true);
  assert.equal(await preserveDisposableIgnored(w.root, ["dist"], go), null);
  assert.equal(existsSync(join(w.root, "dist")), false);
  assert.deepEqual(readdirSync(w.evidence), [basename(batch)]);
});

test("a manifest is replaced whole and validated", async () => {
  const batch = tempDir("mission-manifest-");
  const manifest = { version: 1 as const, createdAt: 1, checkoutName: "task", originalCheckoutPath: "/task", state: "held" as const };
  await writeEvidenceManifest(batch, manifest);
  await writeEvidenceManifest(batch, { ...manifest, state: "purging" });
  assert.deepEqual(readdirSync(batch), [IGNORED_EVIDENCE_MANIFEST]);
  assert.equal(JSON.parse(readFileSync(join(batch, IGNORED_EVIDENCE_MANIFEST), "utf8")).state, "purging");
  await assert.rejects(writeEvidenceManifest(batch, { ...manifest, checkoutName: "" }));
  assert.deepEqual(readdirSync(batch), [IGNORED_EVIDENCE_MANIFEST]);
});
