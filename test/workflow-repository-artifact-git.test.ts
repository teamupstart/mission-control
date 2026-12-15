// Repository artifact capture against Git's own semantics: history aliases, line endings, index flags, status and checkout identity.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import {
  accessSync,
  appendFileSync,
  chmodSync,
  chownSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { REPOSITORY_HISTORY_POLICY_V1 } from "../src/shared/repository-access.ts";
import { supportsDirectoryIdentityWatch, withCheckoutSample } from "../src/server/workflows/repository-artifact/checkout.ts";
import { checkoutGit } from "../src/server/workflows/repository-artifact/git.ts";
import { sampleCheckoutBoundary, seal } from "../src/server/workflows/repository-artifact/seal.ts";
import { RepositoryArtifactStorage } from "../src/server/workflows/repository-artifact/storage.ts";
import {
  descriptor,
  manifestSchema,
  RepositoryCaptureChanged,
  verifyDirectory,
} from "../src/server/workflows/repository-artifact/format.ts";
import { createRepositoryReader } from "../src/server/workflows/persona-workload/reader.ts";
import { captureStableWorkflowContext } from "../src/server/workflows/context.ts";
import { tempDir, testTempRoot } from "./temp-root.mjs";
import { nativeAddon, signal, SETTLED, fixture, objects } from "./helpers/repository-artifact-fixture.ts";

test("a sensitive alias found only in omitted history refuses capture before publication", async t => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-qm", "base");
  const base = f.git("rev-parse", "HEAD");
  f.write(".env", "private fixture bytes");
  f.git("add", ".env");
  f.git("commit", "-qm", "sensitive parent");
  f.git("mv", ".env", "public.txt");
  f.git("commit", "-qm", "rename");
  for (const anchor of [base, f.git("rev-parse", "HEAD")]) {
    await assert.rejects(f.prepare(anchor), { code: "artifact_unavailable" });
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    assert.deepEqual(f.service.artifacts(), []);
  }
  // The prior sensitive path alone cannot veto an unrelated submission.
  f.write("public.txt", "unrelated contents");
  f.git("commit", "-qam", "replace alias");
  const clean = await f.prepare(base);
  const directory = join(f.root, "pending", clean.id, "artifact");
  assert.equal(existsSync(join(directory, f.git("rev-parse", "HEAD~2:.env"))), false);
  await f.discardAndWait(clean);
});

test("unborn HEAD reopens the submitted index and worktree with an empty history boundary", async t => {
  const f = fixture(t);
  f.write("file", "staged");
  f.git("add", "file");
  f.write("file", "working");
  f.write("extra", "untracked");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const view = lease.descriptor;
  assert.equal(view.head, null);
  assert.equal(view.retainedCommitCount, 0);
  assert.deepEqual(view.retainedRevisions, []);
  assert.deepEqual(view.frontier, []);
  const reader = createRepositoryReader({ view, objectDirectory: lease.objectDirectory, gitBinary: "git",
    workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  for (const [path, layer, expected] of [["file", "index", "staged"], ["file", "worktree", "working"],
    ["extra", "worktree", "untracked"]]) {
    assert.deepEqual((await reader.query("read", { path, layer })).items.map(item => item.text), [expected]);
  }
  assert.equal((await reader.query("git_log", {})).code, "revision_out_of_range");
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("ambiguous allowed and sensitive object aliases, missing selected objects, and cancellation produce no claim", async (t) => {
  const f = fixture(t);
  f.write(".env", "same");
  f.write("elsewhere", "same");
  await assert.rejects(f.prepare());
  rmSync(join(f.checkout, ".env"));
  f.git("add", "elsewhere");
  f.git("commit", "-qm", "base");
  const historical = f.git("rev-parse", "HEAD:elsewhere");
  f.write("elsewhere", "new");
  f.git("commit", "-qam", "next");
  rmSync(join(f.checkout, ".git/objects", historical.slice(0, 2), historical.slice(2)));
  await f.discardAndWait(await f.prepare());
  await assert.rejects(f.prepare(f.git("rev-parse", "HEAD^")));
  await assert.rejects(f.service.prepare({ checkout: f.checkout, sourceBase: null }, AbortSignal.abort()));
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  assert.deepEqual(f.service.artifacts(), []);
});

for (const format of ["sha1", "sha256"]) {
  test(`empty blob aliases in ${format} preserve allowed bytes and deny the sensitive path`, async (t) => {
    const f = fixture(t, format);
    f.write(".env", "");
    f.git("add", ".env");
    f.git("commit", "-qm", "empty placeholder");
    const empty = f.git("rev-parse", "HEAD:.env");
    f.write(".env", "private");
    f.write("__init__.py", "");
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    f.activate(snapshot);
    const artifact = join(f.root, "digests", snapshot.digest);
    assert.deepEqual(readFileSync(join(artifact, empty)), Buffer.from("blob 0\0"));
    assert.equal(existsSync(join(artifact, f.git("hash-object", ".env"))), false);
    const request = f.request(snapshot);
    const lease = await f.service.materialize(request, signal);
    const reader = createRepositoryReader({
      view: lease.descriptor,
      objectDirectory: lease.objectDirectory,
      workloadId: request.workloadId,
      attemptId: request.attemptId,
      gitBinary: "git",
      signal,
      budgets: {},
      audit: async () => {},
    });
    assert.equal((await reader.query("read", { path: "__init__.py" })).status, "ok");
    assert.equal((await reader.query("read", { path: ".env" })).code, "denied_path");
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

for (const parent of ["sha1", "sha256"]) {
  test(`embedded repositories must have a gitlink representable in a ${parent} parent tree`, async (t) => {
    const f = fixture(t, parent);
    const initNested = (format: string) => {
      f.git("init", "-q", "--object-format=" + format, "nested");
      f.git("-C", "nested", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
        "commit", "-qm", "nested tip", "--allow-empty");
      return f.git("-C", "nested", "rev-parse", "HEAD");
    };
    const incompatibleChild = initNested(parent === "sha1" ? "sha256" : "sha1");
    assert.equal(f.git("ls-files", "--others", "--exclude-standard"), "nested/");
    await assert.rejects(f.service.sampleBoundary(f.checkout, signal), { code: "artifact_unavailable" });
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    assert.deepEqual(f.service.artifacts(), []);
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    rmSync(join(f.checkout, "nested"), { recursive: true });
    const child = initNested(parent);
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    f.activate(snapshot);
    const lease = await f.service.materialize(f.request(snapshot), signal);
    const entry = lease.descriptor.worktree.find(e => e.path === "nested");
    assert.equal(entry?.kind, "submodule");
    assert.equal(entry.blob, child);
    const tree = Buffer.concat([Buffer.from("160000 nested\0"), Buffer.from(child, "hex")]);
    assert.deepEqual(readFileSync(join(f.root, "digests", snapshot.digest, lease.descriptor.worktreeTree)),
      Buffer.concat([Buffer.from(`tree ${tree.length}\0`), tree]));
    assert.equal(existsSync(join(f.root, "digests", snapshot.digest, child)), false);
    const legacy = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "digests", snapshot.digest, "manifest.json"), "utf8")));
    const legacyLink = legacy.view.worktree.find(e => e.path === "nested");
    assert.ok(legacyLink);
    legacyLink.blob = incompatibleChild;
    assert.throws(() => descriptor(legacy, snapshot.digest, "legacy"), { code: "artifact_unavailable" });
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

test("raw path identity and gitlinks survive a round trip without following the submodule", async (t) => {
  const f = fixture(t);
  f.write("text", "version one");
  f.git("add", ".");
  f.git("commit", "-qm", "first");
  const linkId = f.git("rev-parse", "HEAD");
  f.git("update-index", "--add", "--cacheinfo", "160000," + linkId + ",vendor");
  mkdirSync(join(f.checkout, "vendor"));
  writeFileSync(join(f.checkout, "vendor", "hidden"), "SECRET-submodule");
  const raw = Buffer.concat([Buffer.from(f.checkout + "/"), Buffer.from([255])]);
  let bytePath = true;
  try {
    writeFileSync(raw, "SECRET-unaddressable");
  } catch (e) {
    if (!["EILSEQ", "EINVAL", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    bytePath = false;
  }
  f.write("Case", "ONE");
  f.write("case", "two");
  const caseSensitive = readFileSync(join(f.checkout, "Case"), "utf8") === "ONE";
  const candidate = await f.prepare();
  const s = await f.service.promote(candidate, f.submission());
  f.activate(s);
  const lease = await f.service.materialize(f.request(s), signal);
  assert.equal(lease.descriptor.worktree.find((e) => e.path === "vendor")?.blob, linkId);
  assert.equal(lease.descriptor.worktree.find((e) => e.path === "vendor")?.kind, "submodule");
  assert.equal(
    lease.descriptor.worktree.some((e) => e.path.startsWith("vendor/")),
    false,
  );
  if (caseSensitive)
    assert.ok(["Case", "case"].every((path) => lease.descriptor.worktree.some((e) => e.path === path)));
  const path = join(f.root, "digests", s.digest);
  const manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"));
  if (bytePath)
    assert.deepEqual(
      manifest.paths.find((p: { bytes: string }) => p.bytes === "ff"),
      { bytes: "ff", allowed: false, classifications: ["untracked", "sensitive_denied"] },
    );
  for (const file of readdirSync(path)) assert.ok(!readFileSync(join(path, file)).includes("SECRET-"));
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

// The submitted tree exposes the same blob that the omitted tree names .env.
function aliasBoundaryFixture(t: TestContext) {
  const f = fixture(t);
  f.write(".env", "matching fixture payload");
  f.git("add", ".env");
  f.git("commit", "-qm", "denied path");
  const deniedCommit = f.git("rev-parse", "HEAD");
  const deniedTree = f.git("write-tree");
  f.git("mv", ".env", "p");
  const submittedTree = f.git("write-tree");
  return { f, deniedCommit, deniedTree, submittedTree };
}

async function expectAliasCaptureRefused(f: ReturnType<typeof fixture>, sourceBase: string | null = null) {
  const submission = f.submission();
  await assert.rejects(async () => f.service.promote(await f.prepare(sourceBase), submission), { code: "artifact_unavailable" });
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  const published = join(f.root, "digests");
  assert.deepEqual(existsSync(published) ? readdirSync(published) : [], []);
  assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(submission), undefined);
}

test("a historical denied blob present only in the pinned base refuses capture without publication or claim", async t => {
  const f = fixture(t);
  f.write("public.txt", "matching fixture payload");
  f.git("add", "public.txt");
  f.git("commit", "-qm", "allowed base path");
  const base = f.git("rev-parse", "HEAD");
  const blob = f.git("rev-parse", base + ":public.txt");
  f.git("mv", "public.txt", ".env");
  f.git("commit", "-qm", "historical denied path");
  assert.equal(f.git("rev-parse", "HEAD:.env"), blob);
  f.git("rm", ".env");
  f.write("public.txt", "submitted contents");
  f.git("add", "public.txt");
  f.git("commit", "-qm", "replace payload");

  const head = f.git("rev-parse", "HEAD");
  assert.notEqual(head, base);
  assert.ok(!f.git("ls-tree", "-r", head).includes(blob));
  assert.ok(!f.git("ls-files", "--stage").includes(blob));
  assert.deepEqual(readdirSync(f.checkout).filter(name => name !== ".git"), ["public.txt"]);
  assert.notEqual(f.git("hash-object", "--no-filters", "public.txt"), blob);
  await f.discardAndWait(await f.prepare(head));
  await expectAliasCaptureRefused(f, base);
});

for (const layer of ["index", "worktree"] as const) {
  test(`a historical denied blob present only in the ${layer} refuses capture without publication or claim`, async t => {
    const f = fixture(t);
    f.write("public.txt", "base contents");
    f.git("add", "public.txt");
    f.git("commit", "-qm", "base");
    const base = f.git("rev-parse", "HEAD");
    const payload = "private fixture contents";
    f.write(".env", payload);
    f.git("add", ".env");
    f.git("commit", "-qm", "historical denied path");
    const deniedBlob = f.git("rev-parse", "HEAD:.env");
    f.git("rm", ".env");
    f.write("public.txt", "head contents");
    f.git("commit", "-qam", "submitted head");
    for (const anchor of [base, "HEAD"])
      assert.ok(!f.git("ls-tree", "-r", anchor).includes(deniedBlob));
    await f.discardAndWait(await f.prepare(base));

    f.write("public.txt", payload);
    if (layer === "index") {
      f.git("add", "public.txt");
      f.write("public.txt", "working contents");
    }
    assert.equal(f.git("rev-parse", ":public.txt") === deniedBlob, layer === "index");
    assert.equal(f.git("hash-object", "--no-filters", "public.txt") === deniedBlob, layer === "worktree");
    await expectAliasCaptureRefused(f, base);
  });
}

test("a missing parent refuses a sole nonempty blob but permits sealing and reading a sole empty blob", async t => {
  const f = fixture(t);
  const { commit } = objects(f.checkout);
  const missingParent = "1".repeat(40);
  assert.throws(() => f.git("cat-file", "-e", missingParent));

  function submitFile(contents: string) {
    f.write("file", contents);
    f.git("add", "file");
    const tree = f.git("write-tree");
    f.git("update-ref", "HEAD", commit(tree, [missingParent], "submitted"));
    assert.equal(f.git("rev-parse", "--is-shallow-repository"), "false");
  }

  submitFile("nonempty");
  await expectAliasCaptureRefused(f);
  submitFile("");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    workloadId: request.workloadId, attemptId: request.attemptId, gitBinary: "git", signal, budgets: {}, audit: async () => {} });
  const read = await reader.query("read", { path: "file", unit: "byte" });
  assert.equal(read.status, "ok");
  assert.deepEqual(read.items, []);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("shallow HEAD seals despite a readable parent alias and records that parent at its frontier", async t => {
  const { f, deniedCommit } = aliasBoundaryFixture(t);
  f.git("commit", "-qm", "submitted rename");
  const head = f.git("rev-parse", "HEAD");
  await expectAliasCaptureRefused(f);

  writeFileSync(join(f.checkout, ".git", "shallow"), head + "\n");
  assert.equal(f.git("show", deniedCommit + ":.env"), "matching fixture payload");
  assert.equal(f.git("rev-parse", deniedCommit + ":.env"), f.git("rev-parse", "HEAD:p"));
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.deepEqual(lease.descriptor.frontier, [{ revision: head, omittedParents: [deniedCommit] }]);
  assert.deepEqual(lease.descriptor.retainedRevisions.map(r => r.id), [head]);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("ancestor alias scan at a shallow merge refuses a queued match before the omitted parent and seals past it", async t => {
  const { f, deniedCommit, submittedTree } = aliasBoundaryFixture(t);
  const { commit } = objects(f.checkout);
  const omitted = commit(submittedTree, [], "omitted parent");
  const shallow = commit(submittedTree, [omitted], "shallow branch");
  writeFileSync(join(f.checkout, ".git", "shallow"), shallow + "\n");

  // After the merge, breadth-first order is shallow, deniedCommit, omitted.
  f.git("update-ref", "HEAD", commit(submittedTree, [shallow, deniedCommit], "merge"));
  await expectAliasCaptureRefused(f);

  // One clean commit on the other branch puts the same match just past omitted.
  const clean = commit(submittedTree, [deniedCommit], "other branch");
  f.git("update-ref", "HEAD", commit(submittedTree, [shallow, clean], "merge"));
  const candidate = await f.prepare();
  await f.discardAndWait(candidate);
});

test("ancestor alias scan reaches a denied alias through a 100-parent merge and stops at 101 parents", async t => {
  const { f, submittedTree, deniedCommit } = aliasBoundaryFixture(t);
  const { commit } = objects(f.checkout);
  const parents = Array.from({ length: 99 }, (_, i) => commit(submittedTree, [], `clean parent ${i}`));
  parents.push(deniedCommit);
  function setMergeAncestor(mergeParents: string[]) {
    const merge = commit(submittedTree, mergeParents, "intervening merge");
    f.git("update-ref", "HEAD", commit(submittedTree, [merge], "submitted head"));
  }

  setMergeAncestor(parents);
  await expectAliasCaptureRefused(f);
  setMergeAncestor([...parents, commit(submittedTree, [], "one additional clean parent")]);
  await f.discardAndWait(await f.prepare());
});

test("ancestor alias scan refuses a match at commit 2048 and seals with the same match at commit 2049", async t => {
  const { f, deniedCommit, submittedTree } = aliasBoundaryFixture(t);
  const { commit } = objects(f.checkout);
  let head = deniedCommit;
  for (let count = 2; count <= 2048; count++) head = commit(submittedTree, [head], "public");
  f.git("update-ref", "HEAD", head);
  await expectAliasCaptureRefused(f);
  f.git("update-ref", "HEAD", commit(submittedTree, [head], "one more"));
  await f.discardAndWait(await f.prepare());
});

function writePaddedCommit(input: string, tree: string, parents: string[], size: number) {
  const header = [`tree ${tree}`, ...parents.map(id => "parent " + id),
    "author Fixture <a@test> 123 +0000", "committer Fixture <a@test> 123 +0000", "", ""].join("\n");
  writeFileSync(input, header);
  const chunk = Buffer.alloc(1024 ** 2, "x");
  for (let left = size - Buffer.byteLength(header); left > 0; left -= chunk.length)
    appendFileSync(input, chunk.subarray(0, left));
}

test("ancestor alias scan inspects an exact-fit commit and seals when it is one byte over budget", async t => {
  const f = fixture(t);
  f.write("-private", "matching fixture payload");
  f.git("add", "--", "-private");
  f.git("commit", "-qm", "denied leading dash at repository root");
  const deniedCommit = f.git("rev-parse", "HEAD");
  mkdirSync(join(f.checkout, "docs"));
  f.git("mv", "--", "-private", "docs/-private");
  const submittedTree = f.git("write-tree");
  // HEAD packages the ancestor's root tree at docs/, where docs/-private is allowed.
  // At the historical root, that same tree costs zero bytes but -private is denied.
  assert.equal(f.git("rev-parse", submittedTree + ":docs"), f.git("rev-parse", deniedCommit + "^{tree}"));
  const { commit } = objects(f.checkout);
  const deniedCommitBytes = Number(f.git("cat-file", "-s", deniedCommit));
  const budget = 64 * 1024 ** 2;
  const input = join(dirname(f.checkout), "padded-commit");
  writePaddedCommit(input, submittedTree, [deniedCommit], budget - deniedCommitBytes);
  for (const extraByte of [false, true]) {
    if (extraByte) appendFileSync(input, "\n");
    const padded = f.git("hash-object", "-w", "-t", "commit", input);
    assert.equal(Number(f.git("cat-file", "-s", padded)) + deniedCommitBytes, budget + Number(extraByte));
    f.git("update-ref", "HEAD", commit(submittedTree, [padded], "submitted"));
    if (extraByte) await f.discardAndWait(await f.prepare());
    else await expectAliasCaptureRefused(f);
  }
});

test("ancestor alias scan refuses a tree ending at 64 MiB of metadata and seals one byte beyond", async t => {
  const { f, deniedTree, submittedTree } = aliasBoundaryFixture(t);
  const { commit } = objects(f.checkout);
  const treeBytes = Number(f.git("cat-file", "-s", deniedTree));
  const input = join(dirname(f.checkout), "padded-commit");
  writePaddedCommit(input, deniedTree, [], 64 * 1024 ** 2 - treeBytes);

  for (const extraByte of [false, true]) {
    if (extraByte) appendFileSync(input, "\n");
    const ancestor = f.git("hash-object", "-w", "-t", "commit", input);
    assert.equal(Number(f.git("cat-file", "-s", ancestor)) + treeBytes, 64 * 1024 ** 2 + Number(extraByte));
    f.git("update-ref", "HEAD", commit(submittedTree, [ancestor], "public"));
    if (extraByte) await f.discardAndWait(await f.prepare());
    else await expectAliasCaptureRefused(f);
  }
});

for (const dimension of ["entries", "pathBytes"] as const) {
  test(`ancestor alias scan refuses the last cumulative ${dimension} match and seals one unit beyond`, async t => {
    const { f, deniedCommit, submittedTree } = aliasBoundaryFixture(t);
    const { write, commit } = objects(f.checkout);
    const id = f.git("rev-parse", ":p");
    const intermediateTree = write("tree", Buffer.concat([Buffer.from("100644 old\0"), Buffer.from(id, "hex")]));
    const parent = commit(intermediateTree, [deniedCommit], "old path");
    f.git("update-ref", "HEAD", commit(submittedTree, [parent], "public"));
    // Each individual tree fits both budgets. Across the two historical roots,
    // "old" costs three bytes and ".env" costs four, at one entry apiece.
    for (const beyond of [false, true]) {
      const limits = { entries: 2, pathBytes: 7 };
      if (beyond) limits[dimension]--;
      const pending = join(f.root, beyond ? "beyond" : "at-limit");
      mkdirSync(pending, { recursive: true });
      const capture = () => seal({ checkout: f.checkout, sourceBase: null }, pending, signal, limits);
      const manifest = join(pending, "artifact", "manifest.json");
      if (beyond) {
        await capture();
        assert.ok(existsSync(manifest));
      } else {
        await assert.rejects(capture(), { code: "artifact_unavailable" });
        assert.equal(existsSync(manifest), false);
        assert.equal(existsSync(join(f.root, "digests")), false);
      }
    }
  });
}

for (const dimension of ["entries", "pathBytes"] as const) {
  test(`ancestor alias scan charges a same-path cached subtree to each revision's ${dimension} limit`, async t => {
    const f = fixture(t);
    f.write(".env", "alias");
    f.git("add", ".env");
    f.git("commit", "-qm", "historical denied path");
    mkdirSync(join(f.checkout, "d"));
    f.git("mv", ".env", "d/a");
    f.write("d/b", "other");
    f.write("x", "extra");
    f.git("add", ".");
    f.git("commit", "-qm", "four entries across eight path bytes");
    f.git("rm", "x");
    f.git("commit", "-qm", "submitted subtree");
    assert.equal(f.git("rev-parse", "HEAD:d"), f.git("rev-parse", "HEAD^:d"));

    // HEAD prechecks d/a and d/b. Its parent contains d, d/a, d/b and x.
    // Only x and .env consume the cumulative budget (two entries, five bytes).
    for (const overLimit of [false, true]) {
      const limits = { entries: 4, pathBytes: 8 };
      if (overLimit) limits[dimension]--;
      const pending = join(f.root, overLimit ? "over-limit" : "at-limit");
      mkdirSync(pending, { recursive: true });
      const capture = () => seal({ checkout: f.checkout, sourceBase: null }, pending, signal, limits);
      const manifest = join(pending, "artifact", "manifest.json");
      if (overLimit) {
        await capture();
        assert.ok(existsSync(manifest));
      } else {
        await assert.rejects(capture(), { code: "artifact_unavailable" });
        assert.equal(existsSync(manifest), false);
        assert.equal(existsSync(join(f.root, "digests")), false);
      }
    }
  });
}

test("ancestor alias scan checks a cached submitted subtree again under a denied prefix", async t => {
  const f = fixture(t);
  mkdirSync(join(f.checkout, ".ssh"));
  f.write(".ssh/config", "matching fixture payload");
  f.git("add", ".ssh");
  f.git("commit", "-qm", "denied prefix");
  f.git("mv", ".ssh", "public");
  f.git("commit", "-qm", "allowed prefix");
  assert.equal(f.git("rev-parse", "HEAD:public"), f.git("rev-parse", "HEAD^:.ssh"));
  await expectAliasCaptureRefused(f);
});

test("object reads refuse linked loose files, fanout directories, pack files, indexes and alternates", async (t) => {
  const f = fixture(t);
  f.write("a", "fixture bytes");
  f.git("add", "a");
  f.git("commit", "-qm", "contained object");
  const head = f.git("rev-parse", "HEAD");
  const objects = join(f.checkout, ".git", "objects");
  async function requiresOrdinary(path: string) {
    const held = join(f.checkout, "..", "held");
    renameSync(path, held);
    symlinkSync(held, path);
    try {
      await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
      assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    } finally {
      rmSync(path);
      renameSync(held, path);
    }
  }
  const fanout = join(objects, head.slice(0, 2));
  await requiresOrdinary(join(fanout, head.slice(2)));
  await requiresOrdinary(fanout);
  await f.discardAndWait(await f.prepare(head.slice(0, 9)));
  f.git("repack", "-ad");
  const pack = join(objects, "pack");
  for (const ext of [".idx", ".pack"]) await requiresOrdinary(join(pack, readdirSync(pack).find(s => s.endsWith(ext))!));
  for (const name of ["alternates", "http-alternates"]) {
    const path = join(objects, "info", name);
    writeFileSync(path, "");
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    rmSync(path);
  }
  const packed = await f.prepare(head.slice(0, 9));
  const snapshot = await f.service.promote(packed, f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.deepEqual(lease.descriptor.retainedRevisions.map(e => e.id), [head]);
  assert.equal(lease.descriptor.base, head);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("abbreviated bases require one distinct object across loose and packed storage", async (t) => {
  const f = fixture(t);
  const tree = f.git("write-tree");
  const header = "tree " + tree + "\nauthor Fixture <a@example.test> 1 +0000\ncommitter Fixture <a@example.test> 1 +0000\n\n";
  // These three messages give different commit IDs beginning with 18c7.
  const bodies = [1177, 2196, 3265].map(n => header + n + "\n");
  const input = f.checkout + "-commit";
  const writeCommit = (body: string) => {
    writeFileSync(input, body);
    return f.git("hash-object", "-w", "-t", "commit", input);
  };
  const packed = bodies.slice(0, 2).map(writeCommit);
  packed.forEach((id, i) => f.git("update-ref", "refs/heads/packed-" + i, id));
  const first = packed[0]!;
  const loosePath = join(f.checkout, ".git", "objects", first.slice(0, 2), first.slice(2));
  const copy = readFileSync(loosePath);
  f.git("repack", "-ad");
  assert.equal(existsSync(loosePath), false);
  const loose = writeCommit(bodies[2]!);
  const prefix = loose.slice(0, 4);
  assert.deepEqual(f.git("rev-parse", "--disambiguate=" + prefix).split("\n").sort(), [...packed, loose].sort());
  await assert.rejects(f.prepare(prefix), { code: "artifact_unavailable" });
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  // Two storage locations for one ID still give one unambiguous base.
  mkdirSync(dirname(loosePath), { recursive: true });
  writeFileSync(loosePath, copy);
  for (const id of [first, packed[1]!, loose]) {
    const candidate = await f.prepare(id.slice(0, 12));
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", candidate.id, "artifact", "manifest.json"), "utf8")));
    assert.equal(manifest.view.base, id);
    await f.discardAndWait(candidate);
  }
});

test("a depth-two clone checks shallow metadata stability and reads HEAD after deletion", async (t) => {
  const f = fixture(t);
  const revisions: string[] = [];
  for (const content of ["old", "boundary", "tip"]) {
    f.write("a", content + "\n");
    f.git("add", "a");
    f.git("commit", "-qm", content);
    revisions.push(f.git("rev-parse", "HEAD"));
  }
  const [old, boundary, tip] = revisions as [string, string, string];
  const checkout = join(f.checkout, "..", "shallow-clone");
  f.git("clone", "-q", "--depth=2", pathToFileURL(f.checkout).href, checkout);
  const marker = join(checkout, ".git", "shallow");
  assert.equal(readFileSync(marker, "utf8"), boundary + "\n");
  const prepare = () => f.service.prepare({ checkout, sourceBase: null }, signal);
  const candidate = await prepare();
  rmSync(marker);
  assert.equal(await f.service.stillCurrent(candidate, signal), false);
  await assert.rejects(prepare(), { code: "artifact_unavailable" });
  writeFileSync(marker, boundary + "\n");
  assert.equal(await f.service.stillCurrent(candidate, signal), true);
  const snapshot = await f.service.promote(candidate, f.submission());
  f.activate(snapshot);
  rmSync(checkout, { recursive: true });
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  assert.deepEqual(lease.descriptor.retainedRevisions.map(rev => rev.id), [tip]);
  assert.deepEqual(lease.descriptor.frontier, [{ revision: tip, omittedParents: [boundary] }]);
  assert.equal(readFileSync(join(lease.objectDirectory, "shallow"), "utf8"), tip + "\n");
  const reader = createRepositoryReader({
    view: lease.descriptor, objectDirectory: lease.objectDirectory, gitBinary: "git",
    workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {},
  });
  assert.equal((await reader.query("git_log", {})).itemCount, 1);
  assert.equal((await reader.query("git_show", { revision: old })).code, "revision_out_of_range");
  assert.equal((await reader.query("git_show", { revision: tip, patch: true })).code, "history_boundary");
  const blame = await reader.query("git_blame", { revision: tip, path: "a", startLine: 1, endLineExclusive: 2 });
  assert.equal(blame.status, "ok");
  assert.equal(blame.historyTruncated, true);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("wide merges retain HEAD parent IDs and a diff-only base", async (t) => {
  const f = fixture(t);
  const { write, commit } = objects(f.checkout);
  const tree = write("tree", Buffer.alloc(0));
  const roots = Array.from({ length: 101 }, (_, i) => commit(tree, [], String(i)));
  const wide = commit(tree, roots, "101 parents");
  const parents = [wide, ...roots.slice(1, 100)];
  const head = commit(tree, parents, "100 parents");
  f.git("update-ref", "HEAD", head);
  const candidate = await f.prepare(wide);
  const artifact = join(f.root, "pending", candidate.id, "artifact");
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8")));
  assert.deepEqual(manifest.view.retainedRevisions, [{ id: head, tree, parents }]);
  assert.deepEqual(manifest.view.frontier, [{ revision: head, omittedParents: parents }]);
  assert.equal(manifest.view.base, wide);
  assert.equal(existsSync(join(artifact, wide)), true);
  assert.equal(existsSync(join(artifact, roots[0]!)), false);
  await f.discardAndWait(candidate);
  f.git("update-ref", "HEAD", wide);
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
});

test("a sealed v1 artifact reopens with its retained parent and historical file after source deletion", async t => {
  const f = fixture(t);
  f.write("file", "original\n");
  f.git("add", ".");
  f.git("commit", "-qm", "parent");
  const parent = f.git("rev-parse", "HEAD");
  const tree = f.git("rev-parse", "HEAD^{tree}");
  f.write("file", "submitted\n");
  f.git("commit", "-qam", "head");

  // Selecting the parent as base packages every object needed for this two-revision
  // fixture. Compose the historical writer's manifest with HEAD as comparison base.
  const pending = await f.prepare(parent);
  const root = join(f.root, "legacy");
  cpSync(join(f.root, "pending", pending.id, "artifact"), root, { recursive: true });
  await f.discardAndWait(pending);
  const path = join(root, "manifest.json");
  const legacy = manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  legacy.view.base = legacy.view.head;
  legacy.view.historyPolicy = REPOSITORY_HISTORY_POLICY_V1;
  legacy.view.retainedRevisions.push({ id: parent, parents: [], tree });
  legacy.view.retainedCommitCount = 2;
  legacy.view.retainedBlobBytes = Buffer.byteLength("original\n");
  legacy.view.frontier = [];
  const json = JSON.stringify(legacy);
  rmSync(path);
  writeFileSync(path, json, { mode: 0o400 });
  const digest = createHash("sha256").update(json).digest("hex");
  rmSync(f.checkout, { recursive: true });
  const objectDirectory = join(f.root, "legacy-lease");
  mkdirSync(objectDirectory);
  const manifest = await verifyDirectory(root, digest, signal, {
    lease: { root: objectDirectory, storage: new RepositoryArtifactStorage() },
  });
  const view = descriptor(manifest, digest, "legacy");
  const reader = createRepositoryReader({ view, objectDirectory, gitBinary: "git", workloadId: "legacy",
    attemptId: "retry", signal, budgets: {}, audit: async () => {} });
  assert.equal((await reader.query("git_log", {})).itemCount, 2);
  const patch = await reader.query("git_show", { revision: parent, patch: true });
  assert.equal(patch.status, "ok");
  assert.ok(patch.items.some(item => item.text?.includes("original")));
});

test("compact capture omits historical commits, trees, paths and payloads between its anchors", async t => {
  const f = fixture(t);
  f.write("unchanged", "still readable");
  f.git("add", ".");
  f.git("commit", "-qm", "base");
  const base = f.git("rev-parse", "HEAD");
  f.write("historical", Buffer.alloc(1024 * 1024, 65));
  f.git("add", ".");
  f.git("commit", "-qm", "intermediate");
  const omitted = ["HEAD", "HEAD^{tree}", "HEAD:historical"].map(rev => f.git("rev-parse", rev));
  f.git("rm", "historical");
  f.git("commit", "-qm", "tip");
  const snapshot = await f.service.promote(await f.prepare(base), f.submission());
  const artifact = join(f.root, "digests", snapshot.digest);
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8")));
  assert.deepEqual(manifest.view.historyPolicy, { version: 2, traversal: "head_only" });
  assert.equal(manifest.view.retainedBlobBytes, 0);
  assert.deepEqual(manifest.view.frontier, [{ revision: f.git("rev-parse", "HEAD"), omittedParents: [omitted[0]] }]);
  assert.deepEqual(manifest.objects.filter(obj => obj.type === "commit").map(obj => obj.id).sort(),
    [base, f.git("rev-parse", "HEAD")].sort());
  assert.deepEqual(manifest.paths.map(p => Buffer.from(p.bytes, "hex").toString()), ["unchanged"]);
  for (const id of omitted) assert.equal(existsSync(join(artifact, id)), false);
  const bytes = readdirSync(artifact).reduce((sum, name) => sum + lstatSync(join(artifact, name)).size, 0);
  assert.ok(bytes < 8192);
  t.diagnostic(`Published ${bytes} logical bytes with a 1 MiB intermediate file and zero historical blob bytes`);
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

for (const layer of ["staged", "untracked", "mixed"]) {
  test(`checkout path budgets reject ${layer} names before reading working bytes`, async (t) => {
    const f = fixture(t);
    mkdirSync(join(f.checkout, "dir"));
    const files = ["dir/a", "dir/.env", "dir/a:b"];
    for (const file of files) f.write(file, "contents");
    if (layer === "staged") f.git("add", ".");
    if (layer === "mixed") f.git("add", "dir/a");
    const pathBytes = "dir".length + files.reduce((n, path) => n + Buffer.byteLength(path), 0);
    const fs = (await import("node:fs/promises")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const open = fs.open;
    let reads = 0;
    const watch = t.mock.method(fs, "open", (...args: Parameters<typeof open>) => {
      if (String(args[0]).startsWith(realpathSync(f.checkout) + "/dir/")) reads++;
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      for (const limits of [{ entries: 3, pathBytes }, { entries: 4, pathBytes: pathBytes - 1 }]) {
        await assert.rejects(sampleCheckoutBoundary(f.checkout, signal, limits), { code: "tree_expansion_limit" });
        await assert.rejects(seal({ checkout: f.checkout, sourceBase: null }, f.root, signal, limits),
          { code: "tree_expansion_limit" });
      }
      assert.equal(reads, 0);
      assert.equal(existsSync(join(f.root, "artifact")), false);
      await sampleCheckoutBoundary(f.checkout, signal, { entries: 4, pathBytes });
      assert.equal(reads, 3);
    } finally {
      watch.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const limit of [{ entries: 4, pathBytes: 100 }, { entries: 100, pathBytes: 12 }]) {
  test(`tree expansion bounds ${limit.entries === 4 ? "entry count" : "path bytes"} across shared subtrees`, async (t) => {
    const f = fixture(t);
    const { write, commit } = objects(f.checkout);
    const empty = write("tree", Buffer.alloc(0));
    const blob = write("blob", Buffer.from("old"));
    const leaf = write("tree", Buffer.concat([Buffer.from("100644 f\0"), Buffer.from(blob, "hex")]));
    const subtree = (names: string[]) => write("tree", Buffer.concat(names.map(name =>
      Buffer.concat([Buffer.from("40000 " + name + "\0"), Buffer.from(leaf, "hex")]))));
    const excluded = commit(subtree(["aa", "bb", "cc"]), [], "three subtrees");
    const accepted = commit(subtree(["aa", "bb"]), [excluded], "two subtrees");
    const head = commit(empty, [accepted], "empty head");
    f.git("update-ref", "HEAD", head);
    const pending = join(f.root, "walk");
    mkdirSync(pending, { recursive: true });
    await seal({ checkout: f.checkout, sourceBase: accepted }, pending, signal, limit);
    const artifact = join(pending, "artifact");
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8")));
    assert.deepEqual(manifest.view.retainedRevisions.map(r => r.id), [head]);
    assert.deepEqual(manifest.view.frontier, [{ revision: head, omittedParents: [accepted] }]);
    assert.deepEqual(manifest.paths.map(p => Buffer.from(p.bytes, "hex").toString()), ["aa/f", "bb/f"]);
    assert.equal(existsSync(join(artifact, excluded)), false);
    const required = join(f.root, "required");
    mkdirSync(required);
    await assert.rejects(seal({ checkout: f.checkout, sourceBase: excluded }, required, signal, limit),
      { code: "tree_expansion_limit" });
    assert.equal(existsSync(join(required, "artifact", "manifest.json")), false);
  });
}

test("CRLF worktree reads preserve literal bytes while status and diffs use Git's clean text", async (t) => {
  const f = fixture(t);
  f.git("config", "core.autocrlf", "false");
  f.write("legacy", "existing CRLF\r\n");
  f.git("add", "legacy");
  f.git("config", "core.autocrlf", "input");
  f.write(".gitattributes", "raw -text\nforced text eol=crlf\nedit filter=fixture\n");
  f.write("auto", "automatic\r\n");
  f.write("forced", "explicit\r\n");
  f.write("raw", "literal\r\n");
  f.write("binary", Buffer.from("binary\0\r\n"));
  f.write("edit", "initial\r\n");
  f.git("add", ".");
  f.git("commit", "-qm", "line endings");
  assert.equal(f.git("status", "--porcelain"), "");
  const candidate = await f.prepare();
  const cleanView = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", candidate.id, "artifact", "manifest.json"), "utf8"))).view;
  assert.equal(cleanView.worktreeDiffTree, f.git("write-tree"));
  assert.notEqual(cleanView.worktreeTree, cleanView.worktreeDiffTree);
  assert.ok(cleanView.worktree.every(entry => !entry.classifications.includes("unstaged")));
  f.git("config", "core.autocrlf", "false");
  assert.equal(await f.service.stillCurrent(candidate, signal), false);
  await f.discardAndWait(candidate);
  f.git("config", "core.autocrlf", "true");
  f.write("edit", "staged\r\n");
  f.git("add", "edit");
  f.write("edit", "working\r\n");
  assert.equal(f.git("diff", "--name-only"), "edit");
  f.git("config", "filter.fixture.clean", "touch EXECUTED");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.equal(existsSync(join(f.checkout, "EXECUTED")), false);
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({
    view: lease.descriptor, objectDirectory: lease.objectDirectory, gitBinary: "git",
    workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {},
  });
  assert.deepEqual(lease.descriptor.worktree.find(entry => entry.path === "edit")?.classifications,
    ["committed", "staged", "unstaged"]);
  const bytes = await reader.query("read", { path: "edit", unit: "byte" });
  assert.equal(bytes.items[0]?.text, Buffer.from("working\r\n").toString("base64"));
  for (const pair of ["index_worktree", "base_worktree"]) {
    const clean = await reader.query("git_diff", { pair, paths: ["auto", "forced", "raw", "binary", "legacy"] });
    assert.equal(clean.status, "ok");
    assert.ok(clean.items.every(item => !item.text?.trim()));
    const edit = await reader.query("git_diff", { pair, paths: ["edit"] });
    const patch = edit.items.map(item => item.text).join("\n");
    assert.match(patch, /\+working/);
    assert.ok(!patch.includes("\r"));
  }
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("legacy crlf and text attributes match Git for CRLF-only edits, including a stat-only status change", async (t) => {
  const f = fixture(t);
  f.git("config", "core.autocrlf", "false");
  f.write(".gitattributes", "legacy crlf=auto\nmodern text=input\nraw -text crlf=auto\n");
  for (const path of ["legacy", "modern", "raw"]) f.write(path, "line\n");
  f.git("add", ".");
  f.git("commit", "-qm", "LF index and cached file sizes");
  for (const path of ["legacy", "modern", "raw"]) f.write(path, "line\r\n");
  const status = f.git("status", "--porcelain=v1").split("\n").map(row => row.trim().slice(2));
  assert.deepEqual(status, ["legacy", "modern", "raw"]);
  assert.equal(f.git("diff", "--name-only"), "raw");
  const candidate = await f.prepare();
  const view = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", candidate.id, "artifact", "manifest.json"), "utf8"))).view;
  assert.deepEqual(view.worktree.filter(e => e.classifications.includes("unstaged")).map(e => e.path), status);
  // git add updates the cached worktree sizes, but only the raw path changes blobs.
  f.git("add", "-u");
  assert.equal(view.worktreeDiffTree, f.git("write-tree"));
  assert.notEqual(view.worktreeTree, view.worktreeDiffTree);
  assert.equal(f.git("status", "--porcelain=v1"), "M  raw");
  await f.discardAndWait(candidate);
});

test("CRLF normalization preserves the sensitive nonempty blob alias check", async (t) => {
  const f = fixture(t);
  f.git("config", "core.autocrlf", "true");
  f.write("public", "same bytes\n");
  f.write(".env", "same bytes\r\n");
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
});

test("assume-unchanged follows Git status and comparisons while retaining the literal working paths", async (t) => {
  const f = fixture(t);
  for (const path of ["changed", "removed", "swapped", "staged", "sparse"]) f.write(path, "first");
  f.git("add", ".");
  f.git("commit", "-qm", "tracked files");
  f.write("staged", "staged");
  f.git("add", "staged");
  f.git("update-index", "--assume-unchanged", "changed", "removed", "swapped", "staged", "sparse");
  f.git("update-index", "--skip-worktree", "sparse");
  f.write("changed", "working");
  for (const path of ["removed", "swapped", "staged", "sparse"]) rmSync(join(f.checkout, path));
  mkdirSync(join(f.checkout, "swapped"));
  f.write("swapped/inside", "child");
  assert.deepEqual(f.git("status", "--porcelain=v1", "-uall").split("\n"), ["M  staged", "?? swapped/inside"]);
  assert.equal(f.git("diff", "--name-status"), "");
  const candidate = await f.prepare();
  f.git("update-index", "--no-assume-unchanged", "changed");
  assert.equal(await f.service.stillCurrent(candidate, signal), false);
  await f.discardAndWait(candidate);
  f.git("update-index", "--assume-unchanged", "changed");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  assert.equal(lease.descriptor.worktreeDiffTree, f.git("write-tree"));
  rmSync(f.checkout, { recursive: true });
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    workloadId: request.workloadId, attemptId: request.attemptId, gitBinary: "git", signal, budgets: {}, audit: async () => {} });
  const status = await reader.query("git_status", {});
  const changed = status.items.filter(item => {
    const classes = item.metadata?.classifications;
    assert.ok(Array.isArray(classes));
    return classes.some(c => c !== "committed");
  });
  assert.deepEqual(changed.map(item => [item.path, item.metadata?.classifications]).sort(),
    [["staged", ["committed", "staged"]], ["swapped/inside", ["untracked"]]]);
  for (const [path, bytes] of [["changed", "working"], ["swapped/inside", "child"], ["sparse", "first"]]) {
    assert.equal((await reader.query("read", { path })).items[0]?.text, bytes);
  }
  assert.equal((await reader.query("read", { path: "staged" })).code, "unavailable");
  assert.equal((await reader.query("read", { path: "staged", layer: "index" })).items[0]?.text, "staged");
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("core.fileMode follows the indexed executable bit for tracked files and preserves working bytes", async (t) => {
  const f = fixture(t);
  f.git("config", "core.fileMode", "true");
  f.write("plain", "plain\n");
  f.write("exec", "exec\n");
  chmodSync(join(f.checkout, "exec"), 0o755);
  f.git("add", ".");
  f.git("commit", "-qm", "modes");
  chmodSync(join(f.checkout, "plain"), 0o755);
  chmodSync(join(f.checkout, "exec"), 0o644);
  f.git("config", "core.fileMode", "false");
  assert.equal(f.git("status", "--porcelain"), "");
  const candidate = await f.prepare();
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", candidate.id, "artifact", "manifest.json"), "utf8")));
  assert.equal(manifest.view.worktreeTree, f.git("write-tree"));
  assert.deepEqual(manifest.view.worktree.map(e => e.classifications), [["committed"], ["committed"]]);
  f.git("config", "core.fileMode", "true");
  assert.deepEqual(f.git("diff", "--name-only").split("\n"), ["exec", "plain"]);
  assert.equal(await f.service.stillCurrent(candidate, signal), false);
  await f.discardAndWait(candidate);
  const modes = await f.prepare();
  const changed = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", modes.id, "artifact", "manifest.json"), "utf8")));
  assert.deepEqual(changed.view.worktree.map(e => e.classifications), [["committed", "unstaged"], ["committed", "unstaged"]]);
  await f.discardAndWait(modes);
  f.git("config", "core.fileMode", "false");
  f.write("exec", "edited\n");
  assert.equal(f.git("diff", "--name-only"), "exec");
  const edited = await f.prepare();
  const last = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", edited.id, "artifact", "manifest.json"), "utf8")));
  assert.deepEqual(last.view.worktree.map(e => e.classifications), [["committed", "unstaged"], ["committed"]]);
  f.git("add", "exec");
  assert.equal(last.view.worktreeTree, f.git("write-tree"));
  await f.discardAndWait(edited);
  for (const name of ["intent", "untracked"]) {
    f.write(name, "new executable");
    chmodSync(join(f.checkout, name), 0o755);
  }
  f.git("add", "-N", "intent");
  const fresh = await f.prepare();
  const freshView = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", fresh.id, "artifact", "manifest.json"), "utf8"))).view;
  f.git("add", "intent");
  f.git("-c", "core.fileMode=true", "add", "untracked");
  assert.equal(freshView.worktreeTree, f.git("write-tree"));
  await f.discardAndWait(fresh);
});

test("core.symlinks preserves the indexed link type and literal bytes of a regular placeholder", async (t) => {
  const f = fixture(t);
  symlinkSync("original-target", join(f.checkout, "link"));
  f.git("add", "link");
  f.git("commit", "-qm", "tracked link");
  f.git("config", "core.symlinks", "false");
  rmSync(join(f.checkout, "link"));
  f.git("checkout-index", "--", "link");
  assert.ok(lstatSync(join(f.checkout, "link")).isFile());
  assert.equal(f.git("status", "--porcelain"), "");
  const clean = await f.prepare();
  const view = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", clean.id, "artifact", "manifest.json"), "utf8"))).view;
  assert.equal(view.worktreeTree, f.git("write-tree"));
  assert.deepEqual(view.worktree[0]?.classifications, ["committed"]);
  f.git("config", "core.symlinks", "true");
  assert.match(f.git("diff", "--summary"), /mode change 120000 => 100644 link/);
  assert.equal(await f.service.stillCurrent(clean, signal), false);
  await f.discardAndWait(clean);
  f.git("config", "core.symlinks", "false");
  f.git("config", "core.fileMode", "false");
  f.write("link", "new-target");
  f.write("new-target", "target contents");
  assert.match(f.git("diff", "--raw"), /:120000 120000 .* M\s+link/);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  const link = lease.descriptor.worktree.find(e => e.path === "link");
  assert.equal(link?.kind, "symlink");
  assert.deepEqual(link.classifications, ["committed", "unstaged"]);
  assert.equal((await reader.query("read", { path: "link" })).items[0]?.text, "new-target");
  assert.equal(lease.descriptor.worktree.find(e => e.path === "new-target")?.kind, "file");
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("intent-to-add, executable mode and index-only changes agree with Git's own staged tree", async (t) => {
  const f = fixture(t);
  f.write("intent", "intended");
  f.write("staged", "");
  f.write("exec", "run");
  chmodSync(join(f.checkout, "exec"), 0o755);
  f.git("add", "staged", "exec");
  f.git("add", "-N", "intent");
  const tree = f.git("write-tree");
  const original = readFileSync(join(f.checkout, ".git/index"));
  const s = await f.service.promote(await f.prepare(), f.submission());
  f.activate(s);
  const lease = await f.service.materialize(f.request(s), signal);
  assert.equal(lease.descriptor.indexTree, tree);
  assert.deepEqual(lease.descriptor.worktree.find((e) => e.path === "intent")?.classifications, ["unstaged"]);
  assert.deepEqual(readFileSync(join(f.checkout, ".git/index")), original);
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

test("removed intent-to-add files appear only as unstaged status deletions after materialization", async (t) => {
  const f = fixture(t);
  for (const path of ["intent", ".env"]) f.write(path, "temporary");
  f.git("add", "-N", "--", "intent", ".env");
  for (const path of ["intent", ".env"]) rmSync(join(f.checkout, path));
  assert.deepEqual(f.git("diff", "--name-status").split("\n"), ["D\t.env", "D\tintent"]);
  assert.equal(f.git("diff", "--cached", "--name-status"), "");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  assert.deepEqual(lease.descriptor.index, []);
  assert.deepEqual(lease.descriptor.worktree, []);
  assert.deepEqual(lease.descriptor.statusDeletions, [{ path: "intent", classifications: ["unstaged", "deleted"] }]);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  const status = await reader.query("git_status", {});
  assert.deepEqual(status.items.map(e => [e.path, e.metadata?.classifications]), [["intent", ["unstaged", "deleted"]]]);
  assert.equal(status.items[0]?.evidenceHandleId, undefined);
  assert.equal((await reader.query("read", { path: "intent" })).code, "unavailable");
  assert.equal((await reader.query("glob", { glob: "intent" })).items.length, 0);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("stable submission retries an index-only edit across the outer evidence boundary", async (t) => {
  const f = fixture(t);
  f.write("a", "one");
  f.git("add", ".");
  f.git("commit", "-qm", "base");
  f.write("a", "staged A");
  f.git("add", "a");
  f.write("a", "working");
  let n = 0;
  const stable = await captureStableWorkflowContext(
    async () => ++n,
    async () => {
      if (n === 1) {
        f.write("a", "staged B");
        f.git("add", "a");
        f.write("a", "working");
      }
      return false; // HEAD, worktree, porcelain status and transcript all stayed the same.
    },
    {
      sampleBoundary: () => f.service.sampleBoundary(f.checkout, signal),
      prepare: () => f.prepare(),
      stillCurrent: (c) => f.service.stillCurrent(c, signal),
      discard: (c) => f.service.discard(c),
    },
  );
  assert.equal(stable?.captured, 2);
  // The abandoned first capture is removed in the background, after the retry has begun.
  await t.waitFor(() => assert.deepEqual(readdirSync(join(f.root, "pending")), [stable!.candidate.id]), SETTLED);
  const s = await f.service.promote(stable!.candidate, f.submission());
  f.activate(s);
  const lease = await f.service.materialize(f.request(s), signal);
  assert.equal(lease.descriptor.index.find((e) => e.path === "a")?.blob, f.git("rev-parse", ":a"));
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

for (const [initial, replacement] of [
  ["symlink", "removed"], ["symlink", "file"],
  ["file", "removed"], ["file", "file"], ["file", "symlink"],
] as const) {
  test(`stable capture retries a ${initial} changed to ${replacement} after lstat`, async (t) => {
    const f = fixture(t);
    const path = join(f.checkout, "racing-entry");
    if (initial === "symlink") symlinkSync("old-target", path);
    else f.write("racing-entry", "original");
    f.git("add", "racing-entry");
    f.git("commit", "-qm", "original");
    let reads = 0;
    let swapped = false;
    let retries = 0;
    const fs = (await import("node:fs/promises")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const original = fs.lstat;
    const inspect = t.mock.method(fs, "lstat", async (...args: Parameters<typeof original>) => {
      const stat = await original(...args);
      if (reads === 1 && !swapped && String(args[0]).endsWith("/racing-entry")) {
        swapped = true;
        if (replacement === "removed") rmSync(path);
        else {
          const next = join(f.checkout, ".git", "replacement");
          if (replacement === "symlink") symlinkSync("new-target", next);
          else writeFileSync(next, "new regular file");
          renameSync(next, path);
        }
      }
      return stat;
    });
    syncBuiltinESMExports();
    try {
      const stable = await captureStableWorkflowContext(async () => ++reads, async () => false, {
        sampleBoundary: () => f.service.sampleBoundary(f.checkout, signal),
        prepare: () => f.prepare().catch(error => {
          assert.ok(error instanceof RepositoryCaptureChanged);
          retries++;
          throw error;
        }),
        stillCurrent: candidate => f.service.stillCurrent(candidate, signal),
        discard: candidate => f.service.discard(candidate),
      });
      assert.ok(swapped && stable);
      assert.equal(retries, 1);
      assert.equal(stable.captured, 2);
      // The abandoned first capture is removed in the background, after the retry has begun.
      await t.waitFor(() => assert.deepEqual(readdirSync(join(f.root, "pending")), [stable.candidate.id]), SETTLED);
      const snapshot = await f.service.promote(stable.candidate, f.submission());
      f.activate(snapshot);
      const lease = await f.service.materialize(f.request(snapshot), signal);
      const entry = lease.descriptor.worktree.find(e => e.path === "racing-entry");
      assert.ok(entry);
      if (replacement === "removed") {
        assert.equal(entry.blob, null);
        assert.ok(entry.classifications.includes("deleted"));
      } else {
        assert.equal(entry.kind, replacement);
        assert.ok(entry.classifications.includes("unstaged") && entry.blob);
        assert.equal(readFileSync(join(f.root, "digests", snapshot.digest, entry.blob), "utf8"),
          replacement === "symlink" ? "blob 10\0new-target" : "blob 16\0new regular file");
      }
      await lease.release();
      await f.service.release(snapshot.submissionId);
      await f.service.reconcile();
    } finally {
      inspect.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const indexFlag of ["--sparse-index", "--no-sparse-index"]) {
  test(`sparse checkout ${indexFlag} preserves skipped index entries and reports real edits`, async (t) => {
    const f = fixture(t);
    mkdirSync(join(f.checkout, "outside"));
    mkdirSync(join(f.checkout, "inside"));
    mkdirSync(join(f.checkout, "edited"));
    f.write("outside/file", "out-of-cone bytes");
    f.write("outside/.env", "private value");
    f.write("edited/file", "indexed bytes");
    f.write("inside/removed", "deleted by the author");
    f.git("add", ".");
    f.git("commit", "-qm", "base");
    f.git("sparse-checkout", "set", "--cone", indexFlag, "inside");
    assert.equal(existsSync(join(f.checkout, "outside/file")), false);
    assert.equal(f.git("ls-files", "-t", "outside/file"), "S outside/file");
    mkdirSync(join(f.checkout, "edited"));
    f.write("edited/file", "local out-of-cone edit");
    rmSync(join(f.checkout, "inside/removed"));
    const secret = f.git("rev-parse", ":outside/.env");
    const index = readFileSync(join(f.checkout, ".git/index"));
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    assert.deepEqual(readFileSync(join(f.checkout, ".git/index")), index);
    f.activate(snapshot);
    rmSync(f.checkout, { recursive: true });
    assert.equal(existsSync(join(f.root, "digests", snapshot.digest, secret)), false);
    const request = f.request(snapshot);
    const lease = await f.service.materialize(request, signal);
    const reader = createRepositoryReader({
      view: lease.descriptor,
      objectDirectory: lease.objectDirectory,
      workloadId: request.workloadId,
      attemptId: request.attemptId,
      gitBinary: "git",
      budgets: {},
      signal,
      audit: async () => {},
    });
    assert.equal((await reader.query("read", { path: "outside/file" })).items[0]?.text, "out-of-cone bytes");
    assert.equal((await reader.query("read", { path: "edited/file" })).items[0]?.text, "local out-of-cone edit");
    assert.equal((await reader.query("read", { path: "edited/file", layer: "index" })).items[0]?.text, "indexed bytes");
    assert.equal((await reader.query("read", { path: "outside/.env" })).code, "denied_path");
    const status = await reader.query("git_status", {});
    assert.deepEqual(status.items.find(e => e.path === "outside/file")?.metadata?.classifications, ["committed"]);
    const diff = await reader.query("git_diff", { pair: "index_worktree" });
    assert.equal(diff.status, "ok");
    assert.deepEqual(diff.items.map(e => e.path), ["edited/file", "inside/removed"]);
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

test("an index-only change between the context read and artifact preparation retries both captures", async (t) => {
  const f = fixture(t);
  f.write("a", "committed");
  f.git("add", "a");
  f.git("commit", "-qm", "base");
  function stage(version: string) {
    f.write("a", version);
    f.git("add", "a");
    f.write("a", "working");
  }
  stage("staged A");
  const status = f.git("status", "--porcelain");
  const reads: string[] = [];
  const discarded: string[] = [];
  const stable = await captureStableWorkflowContext(
    async () => {
      const staged = f.git("rev-parse", ":a");
      reads.push(staged);
      return staged;
    },
    async () => false,
    {
      sampleBoundary: () => f.service.sampleBoundary(f.checkout, signal),
      prepare: async () => {
        if (reads.length === 1) {
          stage("staged B");
          assert.equal(f.git("status", "--porcelain"), status);
        }
        return f.prepare();
      },
      stillCurrent: candidate => f.service.stillCurrent(candidate, signal),
      discard: async candidate => {
        discarded.push(candidate.id);
        await f.service.discard(candidate);
      },
    },
  );
  assert.ok(stable);
  assert.equal(reads.length, 2);
  assert.notEqual(reads[0], reads[1]);
  assert.equal(discarded.length, 1);
  // The abandoned first capture is removed in the background, after the retry has begun.
  await t.waitFor(() => assert.deepEqual(readdirSync(join(f.root, "pending")), [stable.candidate.id]), SETTLED);
  const snapshot = await f.service.promote(stable.candidate, f.submission());
  f.activate(snapshot);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.equal(stable.captured, reads[1]);
  assert.equal(lease.descriptor.index.find(entry => entry.path === "a")?.blob, stable.captured);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("unaddressable historical filename bytes retain their exact tree identity and no blob body", async (t) => {
  const f = fixture(t);
  const { write, commit } = objects(f.checkout);
  const secret = write("blob", Buffer.from("denied historical bytes"));
  const tree = write(
    "tree",
    Buffer.concat([Buffer.from("100644 "), Buffer.from([255, 0]), Buffer.from(secret, "hex")]),
  );
  const head = commit(tree, [], "byte path");
  f.git("update-ref", "HEAD", head);
  const s = await f.service.promote(await f.prepare(), f.submission());
  const artifact = join(f.root, "digests", s.digest);
  assert.ok(existsSync(join(artifact, tree)));
  assert.ok(!existsSync(join(artifact, secret)));
  const m = JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8"));
  assert.deepEqual(m.paths, [
    { bytes: "ff", allowed: false, classifications: ["committed", "staged", "deleted", "sensitive_denied"] },
  ]);
  assert.deepEqual(m.view.worktree, []);
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

test("a staged deletion and a recreated working file retain both statuses and their separate contents", async (t) => {
  const f = fixture(t);
  f.write("file", "original\n");
  f.git("add", "file");
  f.git("commit", "-qm", "original");
  f.git("rm", "-q", "file");
  f.write("file", "recreated\n");
  assert.equal(f.git("status", "--porcelain"), "D  file\n?? file");
  const s = await f.service.promote(await f.prepare(), f.submission());
  f.activate(s);
  const request = f.request(s);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  const status = await reader.query("git_status", {});
  assert.deepEqual(status.items.map(e => [e.path, e.metadata?.classifications]),
    [["file", ["committed", "staged", "untracked", "deleted"]]]);
  assert.equal((await reader.query("read", { path: "file" })).items[0]?.text, "recreated");
  assert.deepEqual(lease.descriptor.index, []);
  assert.match((await reader.query("git_diff", { pair: "head_index" })).items[0]?.text ?? "", /-original/);
  assert.match((await reader.query("git_diff", { pair: "index_worktree" })).items[0]?.text ?? "", /\+recreated/);
  const legacy = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "digests", s.digest, "manifest.json"), "utf8")));
  for (const entry of [...legacy.view.worktree, ...legacy.paths])
    entry.classifications = entry.classifications.filter(c => c !== "deleted");
  const oldView = descriptor(legacy, s.digest, "legacy");
  assert.deepEqual(oldView.worktree, lease.descriptor.worktree);
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

test("deletions beyond the live worktree limit remain visible through status-only records", async (t) => {
  const f = fixture(t);
  for (const path of ["old-a", "old-b", "old-c"]) f.write(path, path);
  f.git("add", ".");
  f.git("commit", "-qm", "old files");
  f.git("rm", "-q", "old-a", "old-b", "old-c");
  f.write("new-a", "live a");
  f.write("new-b", "live b");
  mkdirSync(f.root);
  const snapshot = await seal({ checkout: f.checkout, sourceBase: null }, f.root, signal, { entries: 3 });
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "artifact", "manifest.json"), "utf8")));
  const view = descriptor(manifest, snapshot.digest, "lease");
  assert.deepEqual(view.worktree.map(e => e.path), ["new-a", "new-b", "old-a"]);
  assert.deepEqual(view.statusDeletions?.map(e => e.path), ["old-b", "old-c"]);
  const reader = createRepositoryReader({ view, objectDirectory: f.root, gitBinary: "git", workloadId: "work",
    attemptId: "attempt", signal, budgets: {}, audit: async () => {} });
  const status = await reader.query("git_status", {});
  assert.equal(status.status, "ok");
  assert.deepEqual(status.items.map(e => [e.path, e.metadata?.classifications]), [
    ["new-a", ["untracked"]], ["new-b", ["untracked"]],
    ...["old-a", "old-b", "old-c"].map(path => [path, ["committed", "staged", "deleted"]]),
  ]);
});

test("a directory replacement reports disjoint HEAD and index deletions above one layer's limit", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.checkout, "dir"));
  const old = ["dir/a", "dir/b", "dir/c"], added = ["dir/d", "dir/e", "dir/f"];
  for (const path of old) f.write(path, path);
  f.git("add", "dir");
  f.git("commit", "-qm", "original directory");
  f.git("rm", "-qr", "dir");
  mkdirSync(join(f.checkout, "dir"));
  for (const path of added) f.write(path, path);
  f.git("add", "dir");
  rmSync(join(f.checkout, "dir"), { recursive: true });
  f.write("dir", "replacement file");
  mkdirSync(f.root);
  const snapshot = await seal({ checkout: f.checkout, sourceBase: null }, f.root, signal, { entries: 5 });
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "artifact", "manifest.json"), "utf8")));
  const view = descriptor(manifest, snapshot.digest, "verified");
  assert.deepEqual(view.worktree.map(e => e.path), ["dir"]);
  assert.deepEqual(view.statusDeletions?.map(e => [e.path, e.classifications]), [
    ...old.map(path => [path, ["committed", "staged", "deleted"]]),
    ...added.map(path => [path, ["staged", "unstaged", "deleted"]]),
  ]);
  const reader = createRepositoryReader({ view, objectDirectory: f.root, gitBinary: "git", workloadId: "work",
    attemptId: "attempt", signal, budgets: {}, audit: async () => {} });
  assert.deepEqual((await reader.query("git_status", {})).items.map(e => e.path), ["dir", ...old, ...added]);
});

test("base-only deletions stay in the base-to-HEAD diff and never appear as checkout status", async (t) => {
  const f = fixture(t);
  for (const path of ["removed", "recreated", "restaged"]) f.write(path, path);
  f.git("add", ".");
  f.git("commit", "-qm", "base");
  const base = f.git("rev-parse", "HEAD");
  f.git("rm", "-q", "removed", "recreated", "restaged");
  f.git("commit", "-qm", "committed deletions");
  assert.equal(f.git("status", "--porcelain"), "");
  for (const clean of [true, false]) {
    if (!clean) {
      f.write("recreated", "new untracked file");
      f.write("restaged", "new staged file");
      f.git("add", "restaged");
    }
    const snapshot = await f.service.promote(await f.prepare(base), f.submission());
    f.activate(snapshot);
    const request = f.request(snapshot);
    const lease = await f.service.materialize(request, signal);
    const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
      gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
    const status = await reader.query("git_status", {});
    assert.equal(status.status, "ok");
    assert.deepEqual(status.items.map(e => [e.path, e.metadata?.classifications]),
      clean ? [] : [["recreated", ["untracked"]], ["restaged", ["staged"]]]);
    const diff = await reader.query("git_diff", { pair: "base_head", paths: ["removed"] });
    assert.equal(diff.status, "ok");
    assert.match(diff.items[0]?.text ?? "", /-removed/);
    if (clean) {
      const legacy = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "digests", snapshot.digest, "manifest.json"), "utf8")));
      // Earlier manifests could contain a tombstone in the view, or just in the raw path table.
      for (const entry of legacy.paths) entry.classifications.push("deleted");
      legacy.view.worktree.push({ path: "removed", classifications: ["committed", "deleted"], kind: "file", binary: false, blob: null });
      const view = descriptor(legacy, snapshot.digest, "legacy");
      assert.deepEqual(view.worktree, []);
      assert.deepEqual(view.statusDeletions ?? [], []);
    }
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  }
});

test("a looping symlink replacing a directory preserves the target and child deletions", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.checkout, "dir", "nested"), { recursive: true });
  f.write("dir/nested/child", "original child");
  f.git("add", ".");
  f.git("commit", "-qm", "tracked directory");
  rmSync(join(f.checkout, "dir"), { recursive: true });
  symlinkSync("dir", join(f.checkout, "dir"));
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  assert.equal(lease.descriptor.worktree.find(entry => entry.path === "dir")?.kind, "symlink");
  assert.equal((await reader.query("read", { path: "dir" })).items[0]?.text, "dir");
  assert.equal((await reader.query("read", { path: "dir/nested/child" })).code, "unavailable");
  assert.equal((await reader.query("read", { path: "dir/nested/child", layer: "index" })).items[0]?.text, "original child");
  const status = await reader.query("git_status", { glob: "dir/nested/child" });
  assert.deepEqual(status.items[0]?.metadata?.classifications, ["committed", "unstaged", "deleted"]);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("status reports both sides of file and directory replacements without treating deletions as live files", async (t) => {
  const f = fixture(t);
  f.write("former-file", "old file");
  f.write("staged-away", "old staged file");
  mkdirSync(join(f.checkout, "former-directory"));
  f.write("former-directory/child", "old child");
  f.write("former-directory/.env", "private");
  f.git("add", ".");
  f.git("commit", "-qm", "before replacements");
  f.git("rm", "-q", "staged-away");
  rmSync(join(f.checkout, "former-file"));
  for (const path of ["former-file", "staged-away"]) {
    mkdirSync(join(f.checkout, path));
    f.write(path + "/child", "new child");
  }
  rmSync(join(f.checkout, "former-directory"), { recursive: true });
  f.write("former-directory", "new file");

  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({
    view: lease.descriptor, objectDirectory: lease.objectDirectory, gitBinary: "git",
    workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: { callItems: 2 }, audit: async () => {},
  });
  let page = await reader.query("git_status", {});
  const entries = [...page.items];
  while (page.nextCursor) {
    page = await reader.query("git_status", { cursor: page.nextCursor });
    entries.push(...page.items);
  }
  assert.equal(page.status, "ok");
  assert.deepEqual(entries.map(e => e.path).sort(), [
    "former-directory", "former-directory/child", "former-file", "former-file/child", "staged-away", "staged-away/child",
  ]);
  for (const path of ["former-directory/child", "former-file", "staged-away"]) {
    const item = entries.find(e => e.path === path)!;
    const classifications = item.metadata?.classifications;
    assert.ok(Array.isArray(classifications) && classifications.includes("deleted"));
    const filtered = await reader.query("git_status", { glob: path });
    assert.deepEqual(filtered.items.map(e => e.path), [path]);
    assert.equal(filtered.items[0]?.evidenceHandleId, undefined);
    assert.equal((await reader.query("read", { path })).code, "unavailable");
    assert.equal((await reader.query("glob", { glob: path })).items.length, 0);
  }
  assert.equal((await reader.query("read", { path: "former-file/child" })).items[0]?.text, "new child");
  assert.equal((await reader.query("read", { path: "former-directory" })).items[0]?.text, "new file");
  assert.equal((await reader.query("read", { path: "former-file", layer: "index" })).items[0]?.text, "old file");
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

for (const [which, restored] of [["worktree", false], ["admin", false], ["common", false],
  ["admin", true], ["common", true]] as const) {
  test(`capture rejects a byte-identical replacement of the ${restored ? "temporarily displaced " : ""}${which} directory`, async (t) => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    f.write("file", "submitted\n");
    f.git("add", "file");
    f.git("commit", "-qm", "initial");
    const checkout = f.checkout + "-session";
    f.git("worktree", "add", "-q", "--detach", checkout);
    const prepare = () => f.service.prepare({ checkout, sourceBase: null }, signal);
    const before = await prepare();
    const path = { worktree: checkout, admin: f.git("-C", checkout, "rev-parse", "--absolute-git-dir"),
      common: join(f.checkout, ".git") }[which];
    const saved = f.checkout + "-saved";
    const write = storage.write.bind(storage);
    let replaced = false;
    const hook = t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
      if (!replaced) {
        renameSync(path, saved);
        cpSync(saved, path, { recursive: true });
        if (restored) {
          renameSync(path, saved + "-copy");
          renameSync(saved, path);
        }
        replaced = true;
      }
      return write(...args);
    });
    await assert.rejects(prepare(), RepositoryCaptureChanged);
    hook.mock.restore();
    assert.ok(replaced);
    await Promise.all(f.service["removals"].values());
    assert.deepEqual(readdirSync(join(f.root, "pending")), [before.id]);
    const published = join(f.root, "digests");
    assert.deepEqual(existsSync(published) ? readdirSync(published) : [], []);
    assert.equal(await f.service.stillCurrent(before, signal), restored);
    const retry = await prepare();
    assert.equal(retry.digest, before.digest);
    assert.equal(retry.boundary === before.boundary, restored);
    await f.discardAndWait(retry);
    await f.discardAndWait(before);
  });
}

test("checkout ownership requires the Git directory to identify the submitted worktree", async (t) => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-qm", "initial");
  const linked = f.checkout + "-linked";
  f.git("worktree", "add", "-q", "--detach", linked);
  const other = f.checkout + "-other";
  mkdirSync(other);
  const prepare = () => f.service.prepare({ checkout: other, sourceBase: null }, signal);
  for (const path of [f.checkout, linked]) {
    const admin = f.git("-C", path, "rev-parse", "--absolute-git-dir");
    writeFileSync(join(other, ".git"), "gitdir: " + admin + "\n");
    await assert.rejects(prepare(), { code: "artifact_unavailable" });
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  }
});

test("checkout ownership accepts separate Git metadata with an explicit reciprocal worktree", async (t) => {
  const f = fixture(t);
  const checkout = f.checkout + "-separate", admin = f.checkout + "-metadata";
  f.git("init", "-q", "--separate-git-dir", admin, checkout);
  f.git("--git-dir", admin, "config", "--local", "core.worktree", relative(admin, checkout));
  writeFileSync(join(checkout, "owned"), "submitted bytes");
  const candidate = await f.service.prepare({ checkout, sourceBase: null }, signal);
  const snapshot = await f.service.promote(candidate, f.submission());
  f.activate(snapshot);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.equal(lease.descriptor.worktree.find(entry => entry.path === "owned")?.blob,
    f.git("-C", checkout, "hash-object", "owned"));
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("Linux directory watch reports a change for an IN_Q_OVERFLOW record", { skip: process.platform !== "linux" }, () => {
  const reader = createRequire(import.meta.url)(nativeAddon);
  const queue = join(tempDir("directory-watch-"), "events");
  // Linux struct inotify_event in native byte order: wd, mask, cookie, len.
  // Overflow has wd -1 and no name. A file supplies the exact bytes to FIONREAD/read.
  const IN_Q_OVERFLOW = 0x00004000;
  writeFileSync(queue, new Int32Array([-1, IN_Q_OVERFLOW, 0, 0]));
  const fd = openSync(queue, "r");
  try {
    assert.equal(reader.directoryWatchChanged(fd), true);
    assert.equal(reader.directoryWatchChanged(fd), false);
  } finally { closeSync(fd); }
});

// Keep fixtures under the test preload even when the user's TMPDIR is on a
// fallback filesystem. Only these watch-specific tests need a different worker.
function testWithDirectoryWatch(name: string, run: (t: TestContext) => Promise<void>) {
  test(name, async t => {
    if (await supportsDirectoryIdentityWatch(testTempRoot())) return run(t);
    for (const local of ["/tmp", "/var/tmp"]) {
      try {
        accessSync(local, constants.W_OK | constants.X_OK);
        if (!await supportsDirectoryIdentityWatch(local)) continue;
      } catch { continue; }
      const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: local };
      delete env.NODE_TEST_CONTEXT;
      execFileSync(process.execPath, [
        "--test", "--import", "./test/setup-state.mjs", "--import", "tsx",
        "--test-name-pattern", name, import.meta.filename,
      ], { env, stdio: "pipe" });
      return;
    }
    t.skip("No writable local watch-capable fixture filesystem. Set TMPDIR to a supported local mount.");
  });
}

testWithDirectoryWatch("a linked Git admin directory move that interrupts a Git read is a repository change", async t => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-qm", "initial");
  const checkout = f.checkout + "-linked";
  f.git("worktree", "add", "-q", "--detach", checkout);
  const admin = f.git("-C", checkout, "rev-parse", "--absolute-git-dir");
  const readHead = () => checkoutGit("git", checkout, ["rev-parse", "--verify", "HEAD"], signal);
  assert.equal((await readHead()).toString().trim(), f.git("rev-parse", "HEAD"));
  let interrupted = false;
  await assert.rejects(withCheckoutSample("git", checkout, signal, undefined, async () => {
    renameSync(admin, admin + ".moved");
    try {
      return await readHead();
    } catch (error) {
      interrupted = true;
      throw error;
    } finally {
      // Restore before the directory check so a second path lookup alone
      // cannot establish why the read failed.
      renameSync(admin + ".moved", admin);
    }
  }), (error: unknown) => error instanceof RepositoryCaptureChanged && error.input.startsWith("Git admin directory"));
  assert.equal(interrupted, true);
});

testWithDirectoryWatch("a restored shared config change that interrupts a linked checkout read rejects the sample", async t => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-qm", "initial");
  const checkout = f.checkout + "-linked";
  f.git("worktree", "add", "-q", "--detach", checkout);
  const config = join(f.checkout, ".git", "config");
  const original = readFileSync(config);
  const read = () => checkoutGit("git", checkout, ["config", "--type=bool", "--get", "core.fileMode"], signal);
  const expected = await read();
  let interrupted = false;
  await assert.rejects(withCheckoutSample("git", checkout, signal, undefined, async () => {
    appendFileSync(config, "\n[core]\nfileMode = not-a-boolean\n");
    try {
      return await read();
    } catch (error) {
      interrupted = true;
      throw error;
    } finally {
      writeFileSync(config, original);
    }
  }), (error: unknown) => error instanceof RepositoryCaptureChanged && error.input === "shared Git config");
  assert.ok(interrupted);
  assert.deepEqual(await withCheckoutSample("git", checkout, signal, undefined, read), expected);
});

test("a failed checkout read with stable directories preserves the original error", async t => {
  const f = fixture(t);
  const failure = Object.assign(new Error("fixture read failure"), { code: "EIO" });
  await assert.rejects(withCheckoutSample("git", f.checkout, signal, undefined, async () => {
    throw failure;
  }), (error: unknown) => error === failure);
});

for (const point of ["setup", "event check after manifest write"] as const) {
  testWithDirectoryWatch(`shared directory watch ${point} failure surfaces the error and clears the unpublished candidate`, async t => {
    const f = fixture(t);
    f.git("commit", "--allow-empty", "-qm", "initial");
    const checkout = f.checkout + "-linked";
    f.git("worktree", "add", "-q", "--detach", checkout);

    const pending = join(f.root, "pending");
    const failure = Object.assign(new Error("Injected watch " + point + " failure"), { code: "EDIRECTORYWATCH" });
    const addon = createRequire(import.meta.url).cache[nativeAddon]!;
    const original = addon.exports;
    const overrides = point === "setup" ? {
      watchDirectoryIdentity() { throw failure; },
    } : {
      directoryWatchChanged(fd: number) {
        // Earlier checks still use the kernel watch. Fail only once sealing has
        // written a manifest and the candidate needs the post-seal cleanup path.
        if (readdirSync(pending).some(id => existsSync(join(pending, id, "artifact", "manifest.json")))) throw failure;
        return original.directoryWatchChanged(fd);
      },
    };
    addon.exports = Object.create(original, Object.getOwnPropertyDescriptors(overrides));
    try {
      await assert.rejects(f.service.prepare({ checkout, sourceBase: null }, signal),
        (error: NodeJS.ErrnoException) => error.code === "artifact_unavailable" && error.cause === failure);
    } finally {
      addon.exports = original;
    }
    await Promise.all(f.service["removals"].values());
    assert.deepEqual(readdirSync(pending), []);
    const published = join(f.root, "digests");
    assert.deepEqual(existsSync(published) ? readdirSync(published) : [], []);
  });
}

for (const attribute of ["group", "permissions", "permissions on NFS"] as const) {
  test(`capture rejects a restored shared directory ${attribute} change`, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    const common = join(f.checkout, ".git");
    const { gid, mode } = lstatSync(common);
    if (attribute === "permissions on NFS") {
      if (process.platform !== "linux") return t.skip("Linux inotify fallback");
      // Model a second NFS client: stat sees the updated ctime while the local
      // watch receives no events. All chmods and candidate writes are real.
      const fs = (await import("node:fs/promises")).default;
      const disk = await fs.statfs(common);
      const statfs = t.mock.method(fs, "statfs", async () => ({ ...disk, type: 0x6969 }));
      syncBuiltinESMExports();
      const addon = createRequire(import.meta.url).cache[nativeAddon]!;
      const original = addon.exports;
      const setup = t.mock.fn((fd: number) => original.watchDirectoryIdentity(fd));
      addon.exports = Object.create(original, {
        watchDirectoryIdentity: { value: setup },
        directoryWatchChanged: { value: () => false },
      });
      t.after(() => {
        addon.exports = original;
        statfs.mock.restore();
        syncBuiltinESMExports();
        assert.equal(setup.mock.callCount(), 0, "NFS capture must skip native watch setup");
      });
    }
    const otherGroup = process.getgroups!().find(group => group !== gid) ?? (process.getuid!() === 0 ? gid + 1 : undefined);
    if (attribute === "group" && otherGroup === undefined) return t.skip("No alternate group available to the fixture owner");
    f.git("commit", "--allow-empty", "-qm", "initial");
    const checkout = f.checkout + "-linked";
    f.git("worktree", "add", "-q", "--detach", checkout);

    const write = storage.write.bind(storage);
    let restored = false;
    t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
      await write(...args);
      if (args[1] !== join(args[0], "artifact", "manifest.tmp")) return;
      if (attribute === "group") {
        chownSync(common, -1, otherGroup!);
        assert.equal(lstatSync(common).gid, otherGroup);
        chownSync(common, -1, gid);
        assert.equal(lstatSync(common).gid, gid);
      } else {
        chmodSync(common, mode ^ 0o020);
        chmodSync(common, mode);
        assert.equal(lstatSync(common).mode, mode);
      }
      restored = true;
    });

    await assert.rejects(f.service.prepare({ checkout, sourceBase: null }, signal), RepositoryCaptureChanged);
    assert.ok(restored);
    await Promise.all(f.service["removals"].values());
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    const published = join(f.root, "digests");
    assert.deepEqual(existsSync(published) ? readdirSync(published) : [], []);
  });
}

testWithDirectoryWatch("shared ref packing during capture publishes the linked checkout on the first attempt", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "committed");
  f.git("add", "file");
  f.git("commit", "-qm", "initial");
  const checkout = f.checkout + "-linked";
  f.git("worktree", "add", "-qb", "review", checkout);
  const head = f.git("-C", checkout, "rev-parse", "HEAD");
  f.git("commit", "--allow-empty", "-qm", "main only");
  writeFileSync(join(checkout, "file"), "submitted index");
  f.git("-C", checkout, "add", "file");
  writeFileSync(join(checkout, "file"), "submitted worktree");
  const index = f.git("-C", checkout, "rev-parse", ":file");
  const worktree = f.git("-C", checkout, "hash-object", "file");
  const refs = f.git("show-ref");
  const looseRef = join(f.checkout, ".git", "refs", "heads", "review");
  assert.ok(existsSync(looseRef));

  const write = storage.write.bind(storage);
  let packs = 0;
  t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (args[1] === join(args[0], "artifact", "manifest.tmp")) {
      f.git("pack-refs", "--all");
      // A named child can also generate IN_ATTRIB on a Linux directory watch.
      const packed = join(f.checkout, ".git", "packed-refs");
      const mode = lstatSync(packed).mode;
      chmodSync(packed, mode ^ 0o020);
      chmodSync(packed, mode);
      packs++;
    }
  });
  let attempts = 0;
  const stable = await captureStableWorkflowContext(async () => ++attempts, async () => false, {
    sampleBoundary: () => f.service.sampleBoundary(checkout, signal),
    prepare: () => f.service.prepare({ checkout, sourceBase: null }, signal),
    stillCurrent: c => f.service.stillCurrent(c, signal),
    discard: c => f.service.discard(c),
  });
  assert.ok(stable);
  assert.equal(stable.captured, 1);
  assert.equal(packs, 1);
  assert.equal(existsSync(looseRef), false);
  assert.equal(f.git("show-ref"), refs);
  const snapshot = await f.service.promote(stable.candidate, f.submission());
  f.activate(snapshot);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.equal(lease.descriptor.head, head);
  assert.equal(lease.descriptor.index.find(e => e.path === "file")?.blob, index);
  assert.equal(lease.descriptor.worktree.find(e => e.path === "file")?.blob, worktree);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("a linked session checkout keeps its own staged and working bytes after the common repository disappears", async (t) => {
  const f = fixture(t);
  f.write("file", "shared commit\n");
  f.git("add", ".");
  f.git("commit", "-qm", "initial");
  const session = f.checkout + "-session";
  f.git("worktree", "add", "-q", "-b", "session", session);
  writeFileSync(join(session, "file"), "session index\n");
  f.git("-C", session, "add", "file");
  writeFileSync(join(session, "file"), "session worktree\n");
  f.write("file", "unsubmitted primary checkout");
  const includes = join(session, ".git-config-for-test");
  writeFileSync(includes, "[core]\nexcludesFile = " + join(session, "excludes") + "\n");
  f.git("config", "include.path", includes);
  writeFileSync(join(session, "excludes"), "private-output\n");
  writeFileSync(join(session, "private-output"), "SECRET-ignored");
  const base = f.git("rev-parse", "HEAD");
  f.git("commit", "--allow-empty", "-qm", "new primary head");
  f.git("branch", base.slice(0, 12), "HEAD");
  const c = await f.service.prepare({ checkout: session, sourceBase: base.slice(0, 12) }, signal);
  const s = await f.service.promote(c, f.submission());
  f.activate(s);
  const expected = f.git("-C", session, "rev-parse", ":file");
  rmSync(f.checkout, { recursive: true });
  rmSync(session, { recursive: true });
  const lease = await f.service.materialize(f.request(s), signal);
  assert.equal(lease.descriptor.base, base);
  assert.equal(lease.descriptor.index.find((e) => e.path === "file")?.blob, expected);
  assert.equal(
    lease.descriptor.worktree.some((e) => e.path === "private-output"),
    false,
  );
  const reader = createRepositoryReader({
    view: lease.descriptor,
    objectDirectory: lease.objectDirectory,
    gitBinary: "git",
    workloadId: "linked",
    attemptId: "linked",
    signal,
    budgets: {},
    audit: async () => {},
  });
  assert.equal((await reader.query("read", { path: "file" })).items[0]?.text, "session worktree");
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

for (const linked of [true, false]) {
  testWithDirectoryWatch(`git status lock churn leaves the ${linked ? "linked" : "ordinary"} snapshot intact`, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    f.write("file", "committed\n");
    f.git("add", "file");
    f.git("commit", "-qm", "base");
    const checkout = linked ? f.checkout + "-linked" : f.checkout;
    if (linked) f.git("worktree", "add", "-q", "--detach", checkout);
    const git = (...args: string[]) => f.git("-C", checkout, ...args);
    writeFileSync(join(checkout, "file"), "staged\n");
    git("add", "file");
    writeFileSync(join(checkout, "file"), "unstaged\n");
    const poll = () => execFileSync("git", ["-C", checkout, "status", "--porcelain"], {
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "1" },
    });
    // Let Git refresh racy index entries before we test pure lock churn.
    poll();
    poll();
    const admin = git("rev-parse", "--absolute-git-dir");
    const index = readFileSync(join(admin, "index"));
    const before = await f.service.sampleBoundary(checkout, signal);
    const write = storage.write.bind(storage);
    let polls = 0;
    t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
      await write(...args);
      if (args[1] !== join(args[0], "artifact", "manifest.tmp")) return;
      polls++;
      const ctime = lstatSync(admin, { bigint: true }).ctimeNs;
      poll();
      assert.notEqual(lstatSync(admin, { bigint: true }).ctimeNs, ctime);
      assert.deepEqual(readFileSync(join(admin, "index")), index);
    });
    const stable = await captureStableWorkflowContext(async () => "read", async () => false, {
      sampleBoundary: () => f.service.sampleBoundary(checkout, signal),
      prepare: () => f.service.prepare({ checkout, sourceBase: null }, signal),
      stillCurrent: candidate => f.service.stillCurrent(candidate, signal),
      discard: candidate => f.service.discard(candidate),
    });
    assert.equal(polls, 1);
    assert.ok(stable);
    assert.equal(stable.candidate.boundary, before);
    await f.discardAndWait(stable.candidate);
  });
}

testWithDirectoryWatch("one git status index replacement preserves staged and working bytes on the first capture", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("refresh", "unchanged\n");
  f.write("file", "base\n");
  f.git("add", "refresh", "file");
  f.git("commit", "-qm", "base");
  f.write("file", "staged");
  f.git("add", "file");
  f.write("file", "working");
  // Force a stale stat cache without changing any tracked content. Only the
  // status invocation inside sealing gets to update the index.
  utimesSync(join(f.checkout, "refresh"), 1_600_000_000, 1_600_000_000);
  const index = join(f.checkout, ".git", "index");
  const stages = f.git("ls-files", "--stage");
  const write = storage.write.bind(storage);
  let polls = 0;
  t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (args[1] !== join(args[0], "artifact", "manifest.tmp")) return;
    polls++;
    const inode = lstatSync(index, { bigint: true }).ino;
    assert.equal(f.git("status", "--porcelain"), "MM file");
    assert.notEqual(lstatSync(index, { bigint: true }).ino, inode);
    assert.equal(f.git("ls-files", "--stage"), stages);
  });
  const candidate = await f.prepare();
  assert.equal(polls, 1);
  assert.equal(await f.service.stillCurrent(candidate, signal, true), true);
  const snapshot = await f.service.promote(candidate, f.submission());
  f.activate(snapshot);
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  assert.equal((await reader.query("read", { path: "file", layer: "index" })).items[0]?.text, "staged");
  assert.equal((await reader.query("read", { path: "file", layer: "worktree" })).items[0]?.text, "working");
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("final validation reports a changed checkout only for a live sealed candidate", async t => {
  const f = fixture(t);
  f.write("file", "tracked");
  f.git("add", "file");
  const candidate = await f.prepare();
  f.write("file", "changed after sealing");
  assert.equal(await f.service.stillCurrent(candidate, signal), false);
  assert.equal(await f.service.stillCurrent({ ...candidate }, signal, true), false);
  await assert.rejects(f.service.stillCurrent(candidate, signal, true), (error: unknown) =>
    error instanceof RepositoryCaptureChanged && error.input === "sealed checkout boundary");
  await f.discardAndWait(candidate);
  assert.equal(await f.service.stillCurrent(candidate, signal, true), false);
});

for (const interrupt of [true, false]) {
  testWithDirectoryWatch(interrupt
    ? "an index swap that interrupts Git metadata reading is classified even after restoration"
    : "a second byte-identical index replacement during metadata revalidation rejects the candidate", async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    f.write("proof", "staged");
    f.git("add", "proof");
    const index = join(f.checkout, ".git", "index");
    const original = readFileSync(index);
    const inode = () => lstatSync(index, { bigint: true }).ino;
    const initial = inode();
    let replacements = 0;
    const replace = () => {
      const before = inode();
      writeFileSync(index + ".next", original);
      renameSync(index + ".next", index);
      assert.notEqual(inode(), before);
      replacements++;
    };
    if (!interrupt) {
      const write = storage.write.bind(storage);
      t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
        await write(...args);
        if (args[1] === join(args[0], "artifact", "manifest.tmp")) replace();
      });
    }
    // Intercept only the real staged-entry query. In the replacement case,
    // the first such query after manifest creation is the revalidation pass.
    const processes = (await import("node:child_process")).default;
    const spawn = processes.spawn;
    let exit: number | null | undefined;
    const hook = t.mock.method(processes, "spawn", (bin: string, args: string[], options: import("node:child_process").SpawnOptions) => {
      if (!args.includes("ls-files") || !args.includes("--stage") || exit !== undefined
        || (!interrupt && replacements !== 1)) return spawn(bin, args, options);
      if (interrupt) {
        renameSync(index, index + ".held");
        writeFileSync(index, "invalid index");
      } else replace();
      const child = spawn(bin, args, options);
      child.once("close", code => {
        if (interrupt) renameSync(index + ".held", index);
        exit = code;
      });
      return child;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.prepare(), (error: unknown) =>
        error instanceof RepositoryCaptureChanged && error.input === "Git admin index");
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
    if (interrupt) {
      assert.ok(typeof exit === "number" && exit !== 0);
      assert.equal(inode(), initial);
    } else {
      assert.equal(exit, 0);
      assert.equal(replacements, 2);
    }
    assert.deepEqual(readFileSync(index), original);
    await f.service.settled();
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    assert.deepEqual(f.service.artifacts(), []);
  });
}

testWithDirectoryWatch("an index swap restored during sealing still rejects the candidate and identifies the input", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("proof", "staged");
  f.git("add", "proof");
  const index = join(f.checkout, ".git", "index");
  const write = storage.write.bind(storage);
  t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (args[1] !== join(args[0], "artifact", "manifest.tmp")) return;
    renameSync(index, index + ".held");
    writeFileSync(index, "different");
    renameSync(index + ".held", index);
  });
  await assert.rejects(f.prepare(), (error: unknown) =>
    error instanceof RepositoryCaptureChanged && error.input === "Git admin index");
  assert.deepEqual(f.service.artifacts(), []);
});

testWithDirectoryWatch("a real staged change after the metadata scan invalidates the sealed index", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "staged");
  f.git("add", "file");
  f.write("file", "working");
  const write = storage.write.bind(storage);
  t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (args[1] === join(args[0], "artifact", "manifest.tmp")) f.git("add", "file");
  });
  await assert.rejects(f.prepare(), (error: unknown) =>
    error instanceof RepositoryCaptureChanged && error.input === "checkout metadata (index)");
  assert.deepEqual(f.service.artifacts(), []);
});
