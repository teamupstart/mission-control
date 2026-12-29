import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat as fsLstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { WORKTREE_EVIDENCE_CLEANUP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { gitIn } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-disposable-ignored-");
process.env.MISSION_HOME = home;

const { closeDb } = await import("../src/server/db.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const {
  IGNORED_EVIDENCE_MANIFEST,
  IgnoredEvidenceManifestSchema,
  preserveDisposableIgnored,
  writeEvidenceManifest,
} = await import("../src/server/worktrees/disposable-ignored.ts");
const {
  IgnoredEvidenceStore,
  parseLegacyBatchTimestamp,
} = await import("../src/server/worktrees/ignored-evidence-store.ts");
const {
  isRegenerableIgnoredPath,
  isRegenerableIgnoredSegment,
  REGENERABLE_IGNORED_DIRECTORIES,
} = await import("../src/server/worktrees/orphaned-task-checkout.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function mkCheckout(t: TestContext, prefix = "checkout-"): string {
  const dir = tempDir(`mission-${prefix}`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return realpathSync(dir);
}

test("shared regenerable matcher includes .build and matches nested segments", () => {
  assert.ok(REGENERABLE_IGNORED_DIRECTORIES.includes(".build"));
  for (const seg of ["node_modules", "dist", ".build", "test-results", ".evidence", ".pipeline", ".tmp", ".tmp-voice"]) {
    assert.equal(isRegenerableIgnoredSegment(seg), true, seg);
  }
  for (const seg of ["notes", ".env", "build", "distribution", "my-node_modules"]) {
    assert.equal(isRegenerableIgnoredSegment(seg), false, seg);
  }
  for (const path of [
    "node_modules",
    "packages/app/node_modules",
    "dist",
    "native/voice-listener/.build",
    "native/voice-listener/.build/",
    ".tmp-voice",
    "web/.tmp-cache/file",
    "test-results",
    ".evidence",
    ".pipeline",
  ]) {
    assert.equal(isRegenerableIgnoredPath(path), true, path);
  }
  for (const path of ["notes/scratch.md", "docs/mockups/draft.html", ".env.local", "build/output", "my-dist/app.js"]) {
    assert.equal(isRegenerableIgnoredPath(path), false, path);
  }
});

test("symlinked node_modules is unlinked in place without touching its external target", async (t) => {
  const checkout = mkCheckout(t, "symlink-");
  const external = mkCheckout(t, "external-nm-");
  mkdirSync(join(external, "pkg"), { recursive: true });
  writeFileSync(join(external, "pkg", "sentinel.txt"), "keep external target intact\n");
  symlinkSync(external, join(checkout, "node_modules"));

  const refusal = await preserveDisposableIgnored(checkout, ["node_modules"], () => null, {
    filterRegenerable: true,
    mountPoints: async () => ["/"],
  });
  assert.equal(refusal, null);
  assert.equal(existsSync(join(checkout, "node_modules")), false, "symlink in checkout was unlinked");
  assert.equal(readFileSync(join(external, "pkg", "sentinel.txt"), "utf8"), "keep external target intact\n");
  assert.equal(existsSync(join(home, "worktree-ignored-evidence", basename(checkout))), false, "no empty evidence dir created");
});

test("nested regenerable entries are deleted in place with no empty evidence directory created", async (t) => {
  const checkout = mkCheckout(t, "regen-only-");
  mkdirSync(join(checkout, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(checkout, "node_modules", "pkg", "index.js"), "1\n");
  mkdirSync(join(checkout, "dist"), { recursive: true });
  writeFileSync(join(checkout, "dist", "bundle.js"), "2\n");
  mkdirSync(join(checkout, "native", "voice-listener", ".build", "debug"), { recursive: true });
  writeFileSync(join(checkout, "native", "voice-listener", ".build", "debug", "listener"), "3\n");
  mkdirSync(join(checkout, ".tmp-voice"), { recursive: true });
  writeFileSync(join(checkout, ".tmp-voice", "clip.wav"), "4\n");
  writeFileSync(join(checkout, ".tmp-run"), "5\n");
  mkdirSync(join(checkout, ".evidence"), { recursive: true });
  writeFileSync(join(checkout, ".evidence", "shot.png"), "6\n");
  mkdirSync(join(checkout, ".pipeline"), { recursive: true });
  writeFileSync(join(checkout, ".pipeline", "state.json"), "{}\n");
  mkdirSync(join(checkout, "test-results"), { recursive: true });
  writeFileSync(join(checkout, "test-results", "junit.xml"), "<xml/>\n");

  const entries = [
    "node_modules",
    "dist",
    "native/voice-listener/.build",
    ".tmp-voice",
    ".tmp-run",
    ".evidence",
    ".pipeline",
    "test-results",
  ];
  const refusal = await preserveDisposableIgnored(checkout, entries, () => null, {
    filterRegenerable: true,
    mountPoints: async () => ["/"],
  });
  assert.equal(refusal, null);
  for (const entry of entries) {
    assert.equal(existsSync(join(checkout, entry)), false, `${entry} was deleted in place`);
  }
  assert.equal(existsSync(join(home, "worktree-ignored-evidence", basename(checkout))), false);
});

test("unrecognised files are moved with an atomic .manifest.json while regenerable entries are deleted in place", async (t) => {
  const checkout = mkCheckout(t, "mixed-");
  mkdirSync(join(checkout, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(checkout, "node_modules", "pkg", "index.js"), "rebuildable\n");
  mkdirSync(join(checkout, "notes"), { recursive: true });
  writeFileSync(join(checkout, "notes", "scratch.md"), "my notes\n");
  mkdirSync(join(checkout, "docs", "mockups"), { recursive: true });
  writeFileSync(join(checkout, "docs", "mockups", "draft.html"), "<h1>draft</h1>\n");
  writeFileSync(join(checkout, ".env.local"), "SECRET=1\n");

  const fixedNow = 1_760_000_000_123;
  const refusal = await preserveDisposableIgnored(
    checkout,
    ["node_modules", "notes/scratch.md", "docs/mockups/draft.html", ".env.local"],
    () => null,
    {
      filterRegenerable: true,
      now: () => fixedNow,
      mountPoints: async () => ["/"],
    },
  );
  assert.equal(refusal, null);
  assert.equal(existsSync(join(checkout, "node_modules")), false);
  assert.equal(existsSync(join(checkout, "notes", "scratch.md")), false);
  assert.equal(existsSync(join(checkout, "docs", "mockups", "draft.html")), false);
  assert.equal(existsSync(join(checkout, ".env.local")), false);

  const slotDir = join(home, "worktree-ignored-evidence", basename(checkout));
  const batches = readdirSync(slotDir);
  assert.equal(batches.length, 1);
  const batchDir = join(slotDir, batches[0]!);
  assert.ok(batches[0]!.startsWith(`${fixedNow}-`));
  assert.equal(existsSync(join(batchDir, "node_modules")), false, "regenerable dir was not copied to evidence");
  assert.equal(readFileSync(join(batchDir, "notes", "scratch.md"), "utf8"), "my notes\n");
  assert.equal(readFileSync(join(batchDir, "docs", "mockups", "draft.html"), "utf8"), "<h1>draft</h1>\n");
  assert.equal(readFileSync(join(batchDir, ".env.local"), "utf8"), "SECRET=1\n");

  const manifestPath = join(batchDir, IGNORED_EVIDENCE_MANIFEST);
  const manifestStat = statSync(manifestPath);
  assert.equal(manifestStat.mode & 0o777, 0o600, "manifest has mode 0600");
  const parsed = IgnoredEvidenceManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  assert.deepEqual(parsed, {
    version: 1,
    createdAt: fixedNow,
    checkoutName: basename(checkout),
    originalCheckoutPath: checkout,
    state: "held",
  });

  // Verify Phase 3 contract: writeEvidenceManifest supports transitioning state to "purging".
  await writeEvidenceManifest(batchDir, { ...parsed, state: "purging" });
  const updated = IgnoredEvidenceManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  assert.equal(updated.state, "purging");
  assert.equal(
    readdirSync(batchDir).filter((name) => name.startsWith(`${IGNORED_EVIDENCE_MANIFEST}.`)).length,
    0,
    "no leftover staging manifest files",
  );
});

test("a nested Git repository or bare repository inside a regenerable directory is preserved instead of deleted", async (t) => {
  const checkout = mkCheckout(t, "nested-git-");
  mkdirSync(join(checkout, "dist", "subrepo"), { recursive: true });
  gitIn(join(checkout, "dist", "subrepo"), "init", "-q");
  writeFileSync(join(checkout, "dist", "subrepo", "work.txt"), "precious nested repo\n");

  mkdirSync(join(checkout, ".build"), { recursive: true });
  gitIn(join(checkout, ".build"), "init", "-q", "--bare", "mirror.git");

  mkdirSync(join(checkout, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(checkout, "node_modules", "pkg", "index.js"), "clean dep\n");

  const refusal = await preserveDisposableIgnored(checkout, ["node_modules", "dist", ".build"], () => null, {
    filterRegenerable: true,
    mountPoints: async () => ["/"],
  });
  assert.equal(refusal, null);
  assert.equal(existsSync(join(checkout, "node_modules")), false);
  assert.equal(existsSync(join(checkout, "dist")), false);
  assert.equal(existsSync(join(checkout, ".build")), false);

  const slotDir = join(home, "worktree-ignored-evidence", basename(checkout));
  const [batch] = readdirSync(slotDir);
  assert.ok(batch);
  const batchDir = join(slotDir, batch);
  assert.equal(existsSync(join(batchDir, "node_modules")), false);
  assert.equal(readFileSync(join(batchDir, "dist", "subrepo", "work.txt"), "utf8"), "precious nested repo\n");
  assert.ok(existsSync(join(batchDir, "dist", "subrepo", ".git")));
  assert.ok(existsSync(join(batchDir, ".build", "mirror.git", "HEAD")));
  assert.equal(IgnoredEvidenceManifestSchema.parse(JSON.parse(readFileSync(join(batchDir, IGNORED_EVIDENCE_MANIFEST), "utf8"))).state, "held");
});

test("mounted volume inside a regenerable directory refuses before deleting anything", async (t) => {
  const checkout = mkCheckout(t, "mount-guard-");
  mkdirSync(join(checkout, "dist"), { recursive: true });
  writeFileSync(join(checkout, "dist", "bundle.js"), "keep me\n");
  mkdirSync(join(checkout, "node_modules", "mounted-vol"), { recursive: true });
  writeFileSync(join(checkout, "node_modules", "mounted-vol", "data.txt"), "mounted volume data\n");

  const mountedPath = join(checkout, "node_modules", "mounted-vol");
  const refusal = await preserveDisposableIgnored(checkout, ["dist", "node_modules"], () => null, {
    filterRegenerable: true,
    mountPoints: async () => ["/", mountedPath],
  });
  assert.match(refusal ?? "", /another volume is mounted/);
  assert.equal(readFileSync(join(checkout, "dist", "bundle.js"), "utf8"), "keep me\n");
  assert.equal(readFileSync(join(checkout, "node_modules", "mounted-vol", "data.txt"), "utf8"), "mounted volume data\n");
  assert.equal(existsSync(join(home, "worktree-ignored-evidence", basename(checkout))), false);
});

test("different device id on a regenerable directory refuses before deleting anything", async (t) => {
  const checkout = mkCheckout(t, "dev-guard-");
  mkdirSync(join(checkout, "node_modules"), { recursive: true });
  writeFileSync(join(checkout, "node_modules", "keep.txt"), "different volume\n");

  const nmPath = join(checkout, "node_modules");
  const refusal = await preserveDisposableIgnored(checkout, ["node_modules"], () => null, {
    filterRegenerable: true,
    mountPoints: async () => ["/"],
    lstat: (async (target: Parameters<typeof fsLstat>[0]) => {
      const real = await fsLstat(target);
      if (String(target) === nmPath) {
        return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { dev: real.dev + 1 });
      }
      return real;
    }) as typeof fsLstat,
  });
  assert.match(refusal ?? "", /another volume is mounted/);
  assert.equal(readFileSync(join(checkout, "node_modules", "keep.txt"), "utf8"), "different volume\n");
});

test("a symlinked parent directory under checkout refuses safely without deleting external files", async (t) => {
  const checkout = mkCheckout(t, "parent-link-");
  const outside = mkCheckout(t, "outside-");
  mkdirSync(join(outside, ".build"), { recursive: true });
  writeFileSync(join(outside, ".build", "keep.txt"), "outside file\n");
  symlinkSync(outside, join(checkout, "native"));

  const refusal = await preserveDisposableIgnored(checkout, ["native/.build"], () => null, {
    filterRegenerable: true,
    mountPoints: async () => ["/"],
  });
  assert.match(refusal ?? "", /changed before it could be preserved/);
  assert.equal(readFileSync(join(outside, ".build", "keep.txt"), "utf8"), "outside file\n");
});

test("an ignored root .manifest.json refuses without corrupting evidence metadata (case-insensitively)", async (t) => {
  for (const name of [IGNORED_EVIDENCE_MANIFEST, ".MANIFEST.JSON"]) {
    const checkout = mkCheckout(t, "manifest-conflict-");
    writeFileSync(join(checkout, name), "{\"custom\":true}\n");
    mkdirSync(join(checkout, "node_modules"), { recursive: true });
    writeFileSync(join(checkout, "node_modules", "a.js"), "dep\n");

    const refusal = await preserveDisposableIgnored(checkout, ["node_modules", name], () => null, {
      filterRegenerable: true,
      mountPoints: async () => ["/"],
    });
    assert.match(refusal ?? "", /conflicts with evidence metadata/, name);
    assert.equal(readFileSync(join(checkout, name), "utf8"), "{\"custom\":true}\n");
    assert.equal(readFileSync(join(checkout, "node_modules", "a.js"), "utf8"), "dep\n");
    assert.equal(existsSync(join(home, "worktree-ignored-evidence", basename(checkout))), false);
  }

  // Reclassified entry whose first segment collides case-insensitively with .manifest.json.
  const nestedCheckout = mkCheckout(t, "manifest-nested-conflict-");
  mkdirSync(join(nestedCheckout, ".MANIFEST.JSON"), { recursive: true });
  writeFileSync(join(nestedCheckout, ".MANIFEST.JSON", "node_modules"), "regular file under .MANIFEST.JSON\n");
  mkdirSync(join(nestedCheckout, "dist"), { recursive: true });
  writeFileSync(join(nestedCheckout, "dist", "out.js"), "keep untouched on refusal\n");

  const nestedRefusal = await preserveDisposableIgnored(
    nestedCheckout,
    ["dist", ".MANIFEST.JSON/node_modules"],
    () => null,
    {
      filterRegenerable: true,
      mountPoints: async () => ["/"],
    },
  );
  assert.match(nestedRefusal ?? "", /conflicts with evidence metadata/);
  assert.equal(readFileSync(join(nestedCheckout, "dist", "out.js"), "utf8"), "keep untouched on refusal\n");
  assert.equal(readFileSync(join(nestedCheckout, ".MANIFEST.JSON", "node_modules"), "utf8"), "regular file under .MANIFEST.JSON\n");
  assert.equal(existsSync(join(home, "worktree-ignored-evidence", basename(nestedCheckout))), false);
});

test("ignored files and subdirectories inside a bare repository under a regenerable folder are preserved instead of deleted", async (t) => {
  const checkout = mkCheckout(t, "bare-children-");
  mkdirSync(join(checkout, "dist"), { recursive: true });
  gitIn(join(checkout, "dist"), "init", "-q", "--bare", "mirror.git");
  writeFileSync(join(checkout, "dist", "mirror.git", "tracked.txt"), "tracked sibling\n");

  const refusal = await preserveDisposableIgnored(
    checkout,
    ["dist/mirror.git/HEAD", "dist/mirror.git/objects", "dist/mirror.git/refs"],
    () => null,
    {
      filterRegenerable: true,
      mountPoints: async () => ["/"],
    },
  );
  assert.equal(refusal, null);
  const slotDir = join(home, "worktree-ignored-evidence", basename(checkout));
  const [batch] = readdirSync(slotDir);
  assert.ok(batch, "bare repository children were moved to evidence");
  const batchDir = join(slotDir, batch);
  assert.ok(existsSync(join(batchDir, "dist", "mirror.git", "HEAD")));
  assert.ok(existsSync(join(batchDir, "dist", "mirror.git", "objects")));
  assert.ok(existsSync(join(batchDir, "dist", "mirror.git", "refs")));
  assert.equal(
    IgnoredEvidenceManifestSchema.parse(JSON.parse(readFileSync(join(batchDir, IGNORED_EVIDENCE_MANIFEST), "utf8"))).state,
    "held",
  );
});

test("regular files named like regenerable directories are preserved in evidence while files inside regenerable directories are unlinked", async (t) => {
  const checkout = mkCheckout(t, "file-named-dist-");
  writeFileSync(join(checkout, "dist"), "plain root file named dist\n");
  writeFileSync(join(checkout, ".build"), "plain root file named .build\n");
  mkdirSync(join(checkout, "packages", "a", "dist"), { recursive: true });
  writeFileSync(join(checkout, "packages", "a", "dist", "bundle.js"), "compiled output\n");

  const refusal = await preserveDisposableIgnored(
    checkout,
    ["dist", ".build", "packages/a/dist/bundle.js"],
    () => null,
    {
      filterRegenerable: true,
      mountPoints: async () => ["/"],
    },
  );
  assert.equal(refusal, null);
  assert.equal(existsSync(join(checkout, "packages", "a", "dist", "bundle.js")), false, "file inside dist/ was unlinked");
  const slotDir = join(home, "worktree-ignored-evidence", basename(checkout));
  const [batch] = readdirSync(slotDir);
  assert.ok(batch);
  const batchDir = join(slotDir, batch);
  assert.equal(readFileSync(join(batchDir, "dist"), "utf8"), "plain root file named dist\n");
  assert.equal(readFileSync(join(batchDir, ".build"), "utf8"), "plain root file named .build\n");
  assert.equal(existsSync(join(batchDir, "packages")), false);
});

test("live feature flag controls legacy vs filtered behavior and blocker stops deletion cleanly", async (t) => {
  // Default is preview OFF -> legacy move-all with no .manifest.json.
  const checkoutOff = mkCheckout(t, "flag-off-");
  mkdirSync(join(checkoutOff, "node_modules"), { recursive: true });
  writeFileSync(join(checkoutOff, "node_modules", "dep.js"), "legacy move\n");

  assert.equal(await preserveDisposableIgnored(checkoutOff, ["node_modules"], () => null), null);
  const slotOff = join(home, "worktree-ignored-evidence", basename(checkoutOff));
  const [batchOff] = readdirSync(slotOff);
  assert.ok(batchOff);
  assert.equal(readFileSync(join(slotOff, batchOff, "node_modules", "dep.js"), "utf8"), "legacy move\n");
  assert.equal(existsSync(join(slotOff, batchOff, IGNORED_EVIDENCE_MANIFEST)), false, "legacy mode writes no manifest");

  // Turn feature flag ON live -> deletes node_modules in place.
  overrideFeatureFlag(t, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID, true);
  const checkoutBlocked = mkCheckout(t, "flag-on-blocked-");
  mkdirSync(join(checkoutBlocked, "node_modules"), { recursive: true });
  writeFileSync(join(checkoutBlocked, "node_modules", "dep.js"), "blocked\n");
  assert.equal(
    await preserveDisposableIgnored(checkoutBlocked, ["node_modules"], () => "worktree cleanup is report-only"),
    "worktree cleanup is report-only",
  );
  assert.ok(lstatSync(join(checkoutBlocked, "node_modules", "dep.js")).isFile(), "blocker stops deletion");

  const checkoutOn = mkCheckout(t, "flag-on-");
  mkdirSync(join(checkoutOn, "node_modules"), { recursive: true });
  writeFileSync(join(checkoutOn, "node_modules", "dep.js"), "filtered\n");
  assert.equal(await preserveDisposableIgnored(checkoutOn, ["node_modules"], () => null), null);
  assert.equal(existsSync(join(checkoutOn, "node_modules")), false);
  assert.equal(existsSync(join(home, "worktree-ignored-evidence", basename(checkoutOn))), false);
});

const DAY_MS = 24 * 60 * 60 * 1000;

test("parseLegacyBatchTimestamp extracts epoch ms from legacy batch names and rejects malformed names", () => {
  assert.equal(parseLegacyBatchTimestamp("1766950000123-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), 1_766_950_000_123);
  assert.equal(parseLegacyBatchTimestamp("1700000000000-1234abcd"), 1_700_000_000_000);
  assert.equal(parseLegacyBatchTimestamp("manual-backup"), null);
  assert.equal(parseLegacyBatchTimestamp("12345-aaaaaaaa"), null);
  assert.equal(parseLegacyBatchTimestamp("1766950000123-short"), null);
});

test("IgnoredEvidenceStore scans manifested and legacy batches, skips symlinks and corrupt manifests, and computes deterministic fingerprints", async (t) => {
  const dir = mkCheckout(t, "evidence-store-scan-");
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  const now = Date.now();
  const holdMs = 3 * DAY_MS;

  // 1. Overdue legacy batch with timestamp in name
  const oldLegacyTs = now - 5 * DAY_MS;
  const legacyBatch = join(evidenceRoot, "checkout-a", `${oldLegacyTs}-11111111-2222-3333-4444-555555555555`);
  mkdirSync(legacyBatch, { recursive: true });
  writeFileSync(join(legacyBatch, "stale.log"), "legacy\n");

  // 2. Fresh legacy batch with non-timestamp name (falls back to mtime, which is now -> not due)
  const freshLegacy = join(evidenceRoot, "checkout-b", "custom-batch-folder");
  mkdirSync(freshLegacy, { recursive: true });
  writeFileSync(join(freshLegacy, "fresh.log"), "fresh\n");

  // 3. Overdue manifested batch
  const oldManifestTs = now - 4 * DAY_MS;
  const manifestedBatch = join(evidenceRoot, "checkout-c", `${oldManifestTs}-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`);
  mkdirSync(manifestedBatch, { recursive: true });
  writeFileSync(join(manifestedBatch, "notes.md"), "manifested\n");
  await writeEvidenceManifest(manifestedBatch, {
    version: 1,
    createdAt: oldManifestTs,
    checkoutName: "checkout-c",
    originalCheckoutPath: join(dir, "worktrees", "checkout-c"),
    state: "held",
  });

  // 4. Protected manifested batch (matched by originalCheckoutPath)
  const protectedBatch = join(evidenceRoot, "renamed-slot", `${oldManifestTs}-bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee`);
  mkdirSync(protectedBatch, { recursive: true });
  writeFileSync(join(protectedBatch, "keep.md"), "protected\n");
  const protectedOrigin = join(dir, "worktrees", "held-checkout");
  await writeEvidenceManifest(protectedBatch, {
    version: 1,
    createdAt: oldManifestTs,
    checkoutName: "renamed-slot",
    originalCheckoutPath: protectedOrigin,
    state: "held",
  });

  // 5. Symlinked slot and corrupt manifest batch: both ignored safely
  const outside = mkCheckout(t, "evidence-outside-");
  mkdirSync(join(outside, `${oldLegacyTs}-cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee`), { recursive: true });
  symlinkSync(outside, join(evidenceRoot, "symlink-slot"));
  const corruptBatch = join(evidenceRoot, "checkout-d", `${oldLegacyTs}-dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee`);
  mkdirSync(corruptBatch, { recursive: true });
  writeFileSync(join(corruptBatch, IGNORED_EVIDENCE_MANIFEST), "{not-json");

  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => now,
    measure: async () => 1024,
  });

  const scan = await store.scan({
    holdMs,
    protectedCheckouts: new Set(),
    protectedPaths: new Set([protectedOrigin]),
  });
  assert.equal(scan.totalCount, 4, "valid batches counted; symlink and corrupt manifest skipped");
  assert.equal(scan.protectedCount, 1);
  assert.equal(scan.dueCount, 2, "oldest legacy and manifested batches are due");
  assert.equal(scan.legacyDueCount, 1);
  assert.equal(scan.totalBytes, 4096);
  assert.equal(scan.dueBytes, 2048);
  assert.equal(scan.nextPurgeAt, oldLegacyTs + holdMs);
  assert.match(scan.listingFingerprint ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual(scan.dueEntries.map((e) => [e.checkoutName, e.legacy]), [
    ["checkout-a", true],
    ["checkout-c", false],
  ]);

  // Same scan yields identical fingerprint; protecting checkout-a clears legacy due set and fingerprint.
  const scanProtected = await store.scan({
    holdMs,
    protectedCheckouts: new Set(["checkout-a"]),
    protectedPaths: new Set([protectedOrigin]),
  });
  assert.equal(scanProtected.legacyDueCount, 0);
  assert.equal(scanProtected.listingFingerprint, null);
  assert.equal(scanProtected.protectedCount, 2);
});

test("IgnoredEvidenceStore reconcile finishes interrupted purges only when allowed and never follows payload symlinks", async (t) => {
  const dir = mkCheckout(t, "evidence-reconcile-");
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  const external = mkCheckout(t, "evidence-symlink-target-");
  writeFileSync(join(external, "keep.txt"), "do not delete\n");

  const slotDir = join(evidenceRoot, "checkout-purging");
  const batchDir = join(slotDir, "1700000000000-11111111-2222-3333-4444-555555555555");
  mkdirSync(join(batchDir, "nested", "dir"), { recursive: true });
  writeFileSync(join(batchDir, "nested", "dir", "leftover.txt"), "half purged\n");
  symlinkSync(external, join(batchDir, "linked-dir"));
  await writeEvidenceManifest(batchDir, {
    version: 1,
    createdAt: 1_700_000_000_000,
    checkoutName: "checkout-purging",
    originalCheckoutPath: join(dir, "worktrees", "checkout-purging"),
    state: "purging",
  });

  const store = new IgnoredEvidenceStore({
    root: evidenceRoot,
    now: () => 1_900_000_000_000,
    measure: async () => 512,
  });

  // Dry-run / Off: reconcile leaves files untouched and reports unpurged: 1.
  const dry = await store.reconcile(() => false);
  assert.deepEqual(dry, { purged: 0, bytes: 0, unpurged: 1, failed: 0 });
  assert.equal(existsSync(join(batchDir, "nested", "dir", "leftover.txt")), true);
  assert.equal(existsSync(join(batchDir, IGNORED_EVIDENCE_MANIFEST)), true);

  // Scan reports the interrupted purge entry with interruptedPurge: true.
  const scan = await store.scan({
    holdMs: 30 * DAY_MS,
    protectedCheckouts: new Set(),
    protectedPaths: new Set(),
  });
  assert.equal(scan.dueCount, 1);
  assert.equal(scan.dueEntries[0]?.interruptedPurge, true);

  // On: reconcile finishes removing payload, manifest, batch dir, and empty parent checkout dir.
  const on = await store.reconcile(() => true);
  assert.deepEqual(on, { purged: 1, bytes: 512, unpurged: 0, failed: 0 });
  assert.equal(existsSync(batchDir), false);
  assert.equal(existsSync(slotDir), false, "empty checkout parent directory removed");
  assert.equal(readFileSync(join(external, "keep.txt"), "utf8"), "do not delete\n", "symlink target untouched");
});

test("IgnoredEvidenceStore reverts journaling cleanly when allowed flips false mid-purge", async (t) => {
  const dir = mkCheckout(t, "evidence-revert-");
  const evidenceRoot = join(dir, "worktree-ignored-evidence");
  const now = 1_900_000_000_000;
  const oldTs = now - 10 * DAY_MS;

  // Manifested batch: flips to false right after journaling -> reverts manifest to "held".
  const manifestedBatch = join(evidenceRoot, "checkout-m", `${oldTs}-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`);
  mkdirSync(manifestedBatch, { recursive: true });
  writeFileSync(join(manifestedBatch, "keep.txt"), "stay\n");
  await writeEvidenceManifest(manifestedBatch, {
    version: 1,
    createdAt: oldTs,
    checkoutName: "checkout-m",
    originalCheckoutPath: join(dir, "worktrees", "checkout-m"),
    state: "held",
  });

  const store = new IgnoredEvidenceStore({ root: evidenceRoot, now: () => now, measure: async () => 100 });
  let checks = 0;
  const mRes = await store.purgeDue({
    holdMs: 3 * DAY_MS,
    protectedCheckouts: new Set(),
    protectedPaths: new Set(),
    allowLegacy: false,
    allowed: () => ++checks === 1,
  });
  assert.deepEqual(mRes, { count: 0, bytes: 0, failed: 0, skippedLegacy: 0 });
  assert.equal(readFileSync(join(manifestedBatch, "keep.txt"), "utf8"), "stay\n");
  assert.equal(
    IgnoredEvidenceManifestSchema.parse(JSON.parse(readFileSync(join(manifestedBatch, IGNORED_EVIDENCE_MANIFEST), "utf8"))).state,
    "held",
  );

  // Legacy batch: flips to false right after journaling -> removes newly created manifest so it stays legacy.
  rmSync(join(evidenceRoot, "checkout-m"), { recursive: true, force: true });
  const legacyBatch = join(evidenceRoot, "checkout-l", `${oldTs}-bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee`);
  mkdirSync(legacyBatch, { recursive: true });
  writeFileSync(join(legacyBatch, "legacy.txt"), "still legacy\n");
  checks = 0;
  const lRes = await store.purgeDue({
    holdMs: 3 * DAY_MS,
    protectedCheckouts: new Set(),
    protectedPaths: new Set(),
    allowLegacy: true,
    allowed: () => ++checks === 1,
  });
  assert.deepEqual(lRes, { count: 0, bytes: 0, failed: 0, skippedLegacy: 0 });
  assert.equal(readFileSync(join(legacyBatch, "legacy.txt"), "utf8"), "still legacy\n");
  assert.equal(existsSync(join(legacyBatch, IGNORED_EVIDENCE_MANIFEST)), false, "reverted legacy batch stays unmanifested");
});
