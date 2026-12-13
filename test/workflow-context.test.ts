import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import threads, { type WorkerOptions } from "node:worker_threads";
import { join } from "node:path";
import { after } from "node:test";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { WorkflowBinding } from "../src/shared/workflow.ts";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";
import { tempDir } from "./temp-root.mjs";

const nativeAddon = ensureNativeStateLockAddon();
const home = tempDir("mission-workflow-context-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

// A checkout of its own for the cases that only need a session to stand somewhere. Reading
// workflow context diffs the session's tree, and `process.cwd()` is the developer's checkout:
// one git process per file it happens to have untracked, and a diff of whatever branch it is on.
const checkout = join(home, "checkout");
seedGitRepo(checkout, { branch: "main" });

const {
  boundedWorkflowTranscript,
  captureStableWorkflowContext,
  captureBoundaryChanged,
  compactWorkflowContext,
  fallbackWorkflowContext,
  humanTranscriptDecisions,
  probeMatchesEvidence,
  readWorkflowEvidenceProbe,
  readWorkflowContextRaw,
  reconcileWorkflowCoverage,
  reconcileWorkflowCriterionMappings,
  selectTranscriptHandoff,
  workflowReviewDecision,
  workflowContextFingerprint,
  workflowIntentFingerprint,
  WORKFLOW_TRANSCRIPT_LIMITS,
} = await import("../src/server/workflows/context.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");
const { forgetInjections, recordInjection } = await import("../src/server/injections.ts");
const { WorkflowContextSnapshotSchema } = await import("../src/shared/protocol.ts");
const { evaluateWorkflowEvidenceReadiness, WORKFLOW_TEXT_EVIDENCE_LIMITS } = await import("../src/shared/workflow.ts");

test("the Darwin initial transcript clone reads the held descriptor after pathname replacement", { skip: process.platform !== "darwin" }, async t => {
  const fs = (await import("node:fs")).default;
  const { initialTranscriptCut } = await import("../src/server/transcript-boundary.ts");
  const native = createRequire(import.meta.url)(ensureNativeStateLockAddon());
  const dir = tempDir("descriptor-clone-");
  const path = join(dir, "source");
  writeFileSync(path, "held original");
  const fd = fs.openSync(path, "r");
  try {
    if (!native.cloneFileView(fd, join(dir, "probe"))) return t.skip("fixture volume does not support cloning");
  } finally { fs.closeSync(fd); }
  const replacement = join(dir, "replacement");
  writeFileSync(replacement, "new pathname contents");
  let view: string | undefined;
  const clone = t.mock.method(fs, "copyFileSync", (...[_src, dest, flags]: Parameters<typeof fs.copyFileSync>) => {
    assert.equal(flags, fs.constants.COPYFILE_FICLONE_FORCE);
    view = String(dest);
    fs.renameSync(replacement, path);
    throw Object.assign(new Error("use descriptor clone"), { code: "ENOSYS" });
  });
  const remove = fs.rmSync;
  let bytes: string | undefined;
  const cleanup = t.mock.method(fs, "rmSync", (...args: Parameters<typeof remove>) => {
    if (view && fs.existsSync(view)) bytes = readFileSync(view, "utf8");
    remove(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(initialTranscriptCut(path), { changed: "transcript file identity" });
    assert.equal(readFileSync(path, "utf8"), "new pathname contents");
    assert.equal(bytes, "held original");
  } finally { cleanup.mock.restore(); clone.mock.restore(); syncBuiltinESMExports(); }
});

for (const fallback of [false, true]) test(`terminal checkout confirmation verifies a growing transcript with ${fallback ? "bounded copying" : "a successful clone response"}`, async t => {
  const fs = (await import("node:fs")).default;
  const copy = fs.copyFileSync;
  // Supply the atomic-clone branch on non-reflink CI filesystems as well. All
  // changes in this fixture occur after the injected copy completes.
  const clone = t.mock.method(fs, "copyFileSync", (...[src, dst, flags]: Parameters<typeof fs.copyFileSync>) => {
    assert.equal(flags, fs.constants.COPYFILE_FICLONE_FORCE);
    if (fallback) throw Object.assign(new Error("clone unavailable"), { code: "ENOTSUP" });
    try { copy(src, dst, flags); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "ENOTTY", "EINVAL"].includes(code ?? "")) throw error;
      copy(src, dst);
    }
  });
  syncBuiltinESMExports();
  t.after(() => { clone.mock.restore(); syncBuiltinESMExports(); });
  const { confirmTranscriptCut, transcriptBoundary, transcriptFileIdentity, transcriptSnapshot } =
    await import("../src/server/transcript-boundary.ts");
  const path = join(home, "terminal-cut.jsonl");
  const original = "original window\n";
  writeFileSync(path, original);
  const offset = Buffer.byteLength(original);
  const seal = { file: transcriptFileIdentity(path, transcriptSnapshot(path)!.fileId), prefix: transcriptBoundary(path, offset)!.proof };
  const accepted = await confirmTranscriptCut(path, offset, seal, () => {
    appendFileSync(path, "more progress\n");
    return true;
  });
  assert.ok("version" in accepted);
  assert.deepEqual(clone.mock.calls.map(call => [call.arguments[1].toString().split("/").at(-1), !call.error]),
    [["selected", !fallback], ["confirmed", !fallback]]);
  assert.deepEqual(await confirmTranscriptCut(path, offset, seal, () => {
    writeFileSync(path, "modified window\nwith further progress after the cut\n");
    return true;
  }), { changed: "transcript prefix contents" });
});

for (const activity of ["checkout drift inside the worker comparison", "tracked edit during second copy", "rewrite behind second copy"] as const) {
  test(`terminal checkout confirmation rejects ${activity}`, async t => {
    const { confirmTranscriptCut, transcriptBoundary, transcriptFileIdentity, transcriptSnapshot } =
      await import("../src/server/transcript-boundary.ts");
    const { publicationCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
    const root = tempDir("terminal-checkout-");
    seedGitRepo(root);
    const stamp = () => publicationCheckoutRevision(root, [], performance.now() + 5_000);
    const baseline = stamp();
    assert.ok(baseline);
    const path = join(home, "terminal-race.jsonl");
    const offset = 3 * 65536;
    writeFileSync(path, Buffer.alloc(offset, 65));
    const seal = { file: transcriptFileIdentity(path, transcriptSnapshot(path)!.fileId), prefix: transcriptBoundary(path, offset)!.proof };
    const fs = (await import("node:fs")).default;
    let secondCopy = false;
    const clone = t.mock.method(fs, "copyFileSync", (...[_src, dst]: Parameters<typeof fs.copyFileSync>) => {
      secondCopy = String(dst).endsWith("/confirmed");
      throw Object.assign(new Error("clone unavailable"), { code: "ENOTSUP" });
    });
    syncBuiltinESMExports();
    t.after(() => { clone.mock.restore(); syncBuiltinESMExports(); });
    const file = await (await import("node:fs/promises")).open(path, "r");
    const prototype = Object.getPrototypeOf(file);
    await file.close();
    const read = prototype.read;
    let injected = false;
    t.mock.method(prototype, "read", async function (this: typeof file, ...args: unknown[]) {
      const result = await read.apply(this, args);
      if (secondCopy && !injected && args[3] === 0) {
        assert.ok(result.bytesRead > 0 && result.bytesRead < offset);
        injected = true;
        if (activity === "tracked edit during second copy") writeFileSync(join(root, "keep.txt"), "late edit");
        else {
          const fd = fs.openSync(path, "r+");
          try { fs.writeSync(fd, Buffer.from("B"), 0, 1, 0); } finally { fs.closeSync(fd); }
          appendFileSync(path, "progress\n");
        }
      }
      return result;
    });
    const cut = await confirmTranscriptCut(path, offset, seal, () => {
      if (activity === "checkout drift inside the worker comparison") {
        writeFileSync(join(root, "keep.txt"), "changed during worker confirmation");
        injected = true;
      } else appendFileSync(path, "progress\n");
      return stamp() === baseline;
    });
    assert.ok(injected);
    assert.deepEqual(cut, { changed: activity === "rewrite behind second copy"
      ? "transcript prefix contents" : "checkout revision during transcript verification" });
  });
}

test("terminal checkout confirmation returns a revision and a transcript proof for an unborn checkout", async () => {
  const { captureCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
  const { transcriptBoundary, transcriptFileIdentity, transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");
  const root = tempDir("unborn-terminal-checkout-");
  gitIn(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "staged.txt"), "staged before the first commit");
  gitIn(root, "add", "staged.txt");
  assert.equal(gitIn(root, "rev-parse", "--revs-only", "HEAD"), "");
  const path = join(home, "unborn-confirmation.jsonl");
  writeFileSync(path, "original\n");
  const { fileId, size, version } = transcriptSnapshot(path)!;
  const seal = { file: transcriptFileIdentity(path, fileId), prefix: transcriptBoundary(path, size)!.proof };
  const receipt = await captureCheckoutRevision(root, { standards: [], transcriptAnchor: size, transcriptSeal: seal },
    AbortSignal.timeout(10_000), path, current => ({ version: current }));
  assert.ok(receipt.revision);
  assert.equal(receipt.changed, undefined);
  assert.equal(receipt.version, version);
});

test("aborting terminal checkout verification removes the worker's scratch view", async t => {
  const { captureCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
  const { transcriptBoundary, transcriptFileIdentity, transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");
  const path = join(tempDir("abort-terminal-"), "session.jsonl");
  writeFileSync(path, "original\n");
  const { fileId, size } = transcriptSnapshot(path)!;
  const seal = { file: transcriptFileIdentity(path, fileId), prefix: transcriptBoundary(path, size)!.proof };
  let scratch: string | undefined;
  const worker = t.mock.method(threads, "Worker", class extends threads.Worker {
    constructor(file: URL, options: WorkerOptions) {
      super(file, options);
      scratch = options.workerData.scratch;
    }
  });
  syncBuiltinESMExports();
  t.after(() => { worker.mock.restore(); syncBuiltinESMExports(); });
  const cancel = new AbortController();
  const receipt = await captureCheckoutRevision(null, { standards: [], transcriptAnchor: size, transcriptSeal: seal },
    cancel.signal, path, version => {
      assert.ok(scratch && existsSync(scratch));
      cancel.abort();
      return { version };
    });
  assert.equal(receipt.changed, "unverifiable terminal capture");
  assert.ok(scratch && !existsSync(scratch));
});

test("the initial transcript proof rejects a FIFO replacement with no writer", () => {
  const dir = tempDir("fifo-transcript-");
  const path = join(dir, "session.jsonl");
  writeFileSync(path, "original\n");
  execFileSync("mkfifo", [join(dir, "replacement")]);
  renameSync(join(dir, "replacement"), path);
  // A blocked open in the worker must not keep the test runner alive.
  const module = new URL("../src/server/transcript-boundary.ts", import.meta.url).href;
  const result = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `import { prepareInitialTranscriptCut } from ${JSON.stringify(module)};
     console.log(JSON.stringify(await prepareInitialTranscriptCut(process.argv[1])));`, path],
  { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
  assert.deepEqual(JSON.parse(result), { changed: "transcript file type" });
});

test("terminal checkout confirmation verifies the cloned bytes at post-receipt admission", async t => {
  const { confirmReceivedTranscript, transcriptBoundary, transcriptFileIdentity, transcriptSnapshot } =
    await import("../src/server/transcript-boundary.ts");
  const fs = (await import("node:fs")).default;
  const dir = tempDir("cloned-admission-");
  const path = join(dir, "session.jsonl");
  writeFileSync(path, "original\n");
  const probe = fs.openSync(path, "r");
  let nativeClone: boolean;
  try { nativeClone = createRequire(import.meta.url)(nativeAddon).cloneFileView(probe, join(dir, "probe")); }
  finally { fs.closeSync(probe); }
  let simulated = false;
  const copy = fs.copyFileSync;
  const clone = t.mock.method(fs, "copyFileSync", (...[src, dst, flags]: Parameters<typeof copy>) => {
    assert.equal(flags, fs.constants.COPYFILE_FICLONE_FORCE);
    // Both writes happen outside this call. Supply the successful clone response
    // on fixture volumes without reflink support, as well.
    try { copy(src, dst, flags); }
    catch (error) {
      if (nativeClone || !["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "ENOTTY", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      simulated = true;
      copy(src, dst);
    }
  });
  const operations: string[] = [];
  const worker = t.mock.method(threads, "Worker", class extends threads.Worker {
    constructor(file: string | URL, options: WorkerOptions) {
      operations.push(options.workerData.operation);
      super(file, options);
    }
  });
  syncBuiltinESMExports();
  t.after(() => { worker.mock.restore(); clone.mock.restore(); syncBuiltinESMExports(); });
  const { fileId, size } = transcriptSnapshot(path)!;
  const seal = { file: transcriptFileIdentity(path, fileId), prefix: transcriptBoundary(path, size)!.proof };
  const confirm = () => confirmReceivedTranscript(path, size, seal, offered => {
    const live = transcriptSnapshot(path)!;
    assert.equal(offered, live.version);
    return { version: live.version, observedSize: live.size };
  }, AbortSignal.timeout(10_000));
  appendFileSync(path, "progress\n");
  const { version } = transcriptSnapshot(path)!;
  assert.deepEqual(await confirm(), { version, materialVersion: version });
  const controller = new AbortController();
  await assert.rejects(confirmReceivedTranscript(path, size, seal, async offered => {
    controller.abort();
    return { version: offered, observedSize: transcriptSnapshot(path)!.size };
  }, controller.signal), { name: "AbortError" });
  let selections = 0;
  const advanced = await confirmReceivedTranscript(path, size, seal, offered => {
    if (++selections === 1) {
      assert.equal(offered, version);
      assert.equal(operations.at(-1), "copyProof");
      appendFileSync(path, "progress during clone admission\n");
    }
    const live = transcriptSnapshot(path)!;
    return { version: live.version, observedSize: live.size };
  }, AbortSignal.timeout(10_000));
  const newer = transcriptSnapshot(path)!.version;
  assert.notEqual(newer, version);
  assert.equal(selections, 2);
  assert.deepEqual(advanced, { version: newer, materialVersion: newer });
  const fd = fs.openSync(path, "r+");
  try { fs.writeSync(fd, Buffer.from("modified"), 0, 8, 0); } finally { fs.closeSync(fd); }
  appendFileSync(path, "later progress\n");
  assert.equal(transcriptSnapshot(path)!.fileId, fileId);
  assert.deepEqual(await confirm(), { changed: "transcript prefix contents" });
  assert.equal(clone.mock.callCount(), 4);
  assert.deepEqual(operations, ["copyProof", "copyProof", "copyProof", "admission", "copyProof"]);
  t.diagnostic(simulated ? "Verified the successful clone response on a non-reflink volume." : "The worker hashed all four filesystem clones.");
});

test("long transcript capture verifies the window and delivery anchor with no temporary copy", async t => {
  const { initialTranscriptCut, readFrozenTranscriptPrefix, transcriptBoundary } = await import("../src/server/transcript-boundary.ts");
  const { claudeTranscript } = await import("../src/server/harness/claude/transcript.ts");
  const messages = claudeTranscript.messages!;
  const path = join(tempDir("bounded-transcript-"), "session.jsonl");
  const record = (id: string, text: string) => JSON.stringify({ type: "user", uuid: id, message: { role: "user", content: text } }) + "\n";
  const padding = Array.from({ length: 1200 }, (_, i) => record(String(i), "x".repeat(4096))).join("");
  const opening = record("opening", "Original goal") + padding;
  writeFileSync(path, opening + record("anchor", "Delivered workflow packet") + padding + record("last", "Final result"));
  const fs = (await import("node:fs")).default;
  const native = createRequire(import.meta.url).cache[nativeAddon]!;
  const original = native.exports;
  native.exports = Object.create(original, { cloneFileView: { value: () => false } });
  const copy = t.mock.method(fs, "copyFileSync", (...args: Parameters<typeof fs.copyFileSync>) => {
    assert.equal(args[2], fs.constants.COPYFILE_FICLONE_FORCE, "capture tried to copy the whole transcript");
    throw Object.assign(new Error("no clone"), { code: "ENOTSUP" });
  });
  const files = (await import("node:fs/promises")).default;
  const open = files.open;
  const opens = t.mock.method(files, "open", (...args: Parameters<typeof open>) => {
    assert.equal(args[0], path, "capture tried to create a temporary output file");
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { opens.mock.restore(); copy.mock.restore(); native.exports = original; syncBuiltinESMExports(); });
  const expected = transcriptBoundary(path)!;
  const cut = initialTranscriptCut(path);
  assert.ok("fileId" in cut);
  assert.equal(copy.mock.callCount(), 1);
  assert.equal(cut.proof, expected.proof);
  appendFileSync(path, record("later", "Post-cut progress"));
  const frozen = await readFrozenTranscriptPrefix(path, cut.offset, cut.fileId, view => ({
    window: messages.window(view, 2, 2), delivered: messages.after(view, Buffer.byteLength(opening), 1),
  }));
  assert.ok("value" in frozen && frozen.value);
  assert.equal(frozen.proof, expected.proof);
  assert.ok(frozen.value.window.truncated);
  assert.equal(frozen.value.window.messages[0]?.text, "Original goal");
  assert.equal(frozen.value.window.messages.at(-1)?.text, "Final result");
  assert.equal(frozen.value.delivered.messages[0]?.text, "Delivered workflow packet");

  // A rewrite visible only to an anchored page must never be attributed to the
  // matching full-prefix hash after the original bytes have been restored.
  const anchor = Buffer.byteLength(opening);
  const textAt = anchor + record("anchor", "Delivered workflow packet").indexOf("Delivered");
  const writer = fs.openSync(path, "r+");
  try {
    for (const reread of [false, true]) {
      const name = reread ? "rejects conflicting parser reads of a restored block" : "rejects an anchor that disagrees with the worker proof";
      await t.test(name, async () => {
        const mixed = await readFrozenTranscriptPrefix(path, cut.offset, cut.fileId, view => {
          fs.writeSync(writer, Buffer.from("Altered!!"), 0, 9, textAt);
          try { assert.equal(messages.after(view, anchor, 1).messages[0]?.text, "Altered!! workflow packet"); }
          finally { fs.writeSync(writer, Buffer.from("Delivered"), 0, 9, textAt); }
          if (reread) {
            // The last block digest now matches the worker's proof. Both parser
            // observations must agree before either can be admitted.
            assert.equal(view.read(textAt, textAt + 9).toString(), "Delivered");
          }
          return "parsed packet";
        });
        assert.deepEqual(mixed, { changed: "transcript prefix contents" });
        assert.equal(transcriptBoundary(path, cut.offset)?.proof, cut.proof);
      });
    }
  } finally { fs.closeSync(writer); }
});

for (const rewrite of [false, true]) {
  test(`terminal checkout confirmation without cloning verifies a post-receipt ${rewrite ? "rewrite and append" : "append"}`, async t => {
    const { confirmReceivedTranscript, transcriptBoundary, transcriptFileIdentity, transcriptSnapshot } =
      await import("../src/server/transcript-boundary.ts");
    const fs = (await import("node:fs")).default;
    const require = createRequire(import.meta.url);
    const native = require.cache[require.resolve(nativeAddon)]!;
    const original = native.exports;
    native.exports = Object.create(original, { cloneFileView: { value: () => false } });
    const clone = t.mock.method(fs, "copyFileSync", () => { throw Object.assign(new Error("no clone"), { code: "ENOTSUP" }); });
    syncBuiltinESMExports();
    t.after(() => { native.exports = original; clone.mock.restore(); syncBuiltinESMExports(); });

    const path = join(tempDir("portable-transcript-handoff-"), "session.jsonl");
    writeFileSync(path, "original progress\n".repeat(15_000));
    const { fileId, size, version } = transcriptSnapshot(path)!;
    const seal = { file: transcriptFileIdentity(path, fileId), prefix: transcriptBoundary(path, size)!.proof };
    let offers = 0;
    let selected: string | undefined;
    const proof = await confirmReceivedTranscript(path, size, seal, offered => {
      offers++;
      assert.equal(offered, version);
      if (rewrite) {
        const fd = fs.openSync(path, "r+");
        try { fs.writeSync(fd, Buffer.from("modified"), 0, 8, 0); } finally { fs.closeSync(fd); }
      }
      appendFileSync(path, "new progress\n");
      const live = transcriptSnapshot(path)!;
      selected = live.version;
      return { version: live.version, observedSize: live.size };
    }, AbortSignal.timeout(10_000));
    assert.equal(clone.mock.callCount(), 1);
    assert.equal(offers, 1);
    assert.notEqual(selected, version);
    assert.deepEqual(proof, rewrite ? { changed: "transcript prefix contents" } : { version: selected, materialVersion: version });
  });
}

for (const activity of ["append", "checkout edit", "transcript rewrite"] as const) {
  test(`terminal checkout confirmation covers ${activity} at the daemon handoff`, async () => {
    const { captureCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
    const { transcriptBoundary, transcriptFileIdentity, transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");
    const root = tempDir("checkout-handoff-");
    seedGitRepo(root);
    const path = join(home, "handoff.jsonl");
    writeFileSync(path, "original\n");
    const { size, fileId } = transcriptSnapshot(path)!;
    const transcriptSeal = { file: transcriptFileIdentity(path, fileId), prefix: transcriptBoundary(path, size)!.proof };
    let handoffs = 0;
    const result = await captureCheckoutRevision(root, { standards: [], transcriptAnchor: size, transcriptSeal },
      AbortSignal.timeout(10_000), path, version => {
        handoffs++;
        appendFileSync(path, "progress\n");
        if (activity === "checkout edit") writeFileSync(join(root, "keep.txt"), "changed during handoff");
        if (activity === "transcript rewrite") writeFileSync(path, "modified\nprogress\n");
        return { version };
      });
    assert.equal(handoffs, 1);
    assert.ok(result.revision);
    if (activity === "append") assert.ok(result.version && !result.changed);
    else assert.equal(result.changed, activity === "checkout edit" ? "checkout revision during transcript verification" : "transcript prefix contents");
  });
}

for (const activity of ["append", "transient rewrite"] as const) {
  test(`terminal checkout confirmation verifies a large prefix off-thread during a handoff ${activity}`, async t => {
    const { captureCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
    const fs = (await import("node:fs")).default;
    const root = tempDir("prefix-handoff-");
    seedGitRepo(root);
    const path = join(home, "prefix-handoff.jsonl");
    const original = '{"type":"assistant","message":{"role":"assistant","content":"Original"}}\n'.repeat(12_000);
    writeFileSync(path, original);
    const id = "terminal-handoff-session";
    const registry = new Registry();
    registry.applyDiscovery([{ syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: root,
      gitRoot: root, gitBranch: "main", repoRoot: root, pid: 501, tty: id, terminals: [], startedAt: 1, transcriptPath: path }]);
    const session = registry.getSession(id)!;
    const { raw, boundary } = await readWorkflowContextRaw(registry, { sessionId: id, noteKey: noteKeyFor(session) } as WorkflowBinding);
    let handoffs = 0;
    const result = await captureCheckoutRevision(root, raw.evidence, AbortSignal.timeout(10_000), path, () => {
      handoffs++;
      if (activity === "transient rewrite") writeFileSync(path, original.replace("Original", "Modified"));
      appendFileSync(path, "progress\n");
      const guard = t.mock.method(fs, "readSync", () => assert.fail("daemon read the transcript prefix during handoff"));
      syncBuiltinESMExports();
      try { return selectTranscriptHandoff(session, boundary); }
      finally {
        guard.mock.restore();
        syncBuiltinESMExports();
        if (activity === "transient rewrite") writeFileSync(path, original);
      }
    });
    assert.equal(handoffs, 1);
    assert.ok(result.revision);
    if (activity === "append") assert.ok(result.version && !result.changed);
    else assert.equal(result.changed, "transcript revision during handoff");
  });
}

test("a publication checkout revision detects content, inventory, index and HEAD changes", async () => {
  const { publicationCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
  const dir = join(home, "publication-revision");
  seedGitRepo(dir);
  const stamp = () => publicationCheckoutRevision(dir, []);
  const clean = stamp();
  assert.ok(clean);
  assert.equal(stamp(), clean);
  writeFileSync(join(dir, "keep.txt"), "edit\n");
  const edited = stamp();
  assert.ok(edited && edited !== clean);
  writeFileSync(join(dir, "keep.txt"), "next\n");
  assert.notEqual(stamp(), edited, "same-size tracked edit");
  const unstaged = stamp();
  execFileSync("git", ["-C", dir, "add", "keep.txt"]);
  assert.notEqual(stamp(), unstaged, "staging changes the index identity");
  const staged = stamp();
  writeFileSync(join(dir, "untracked"), "one");
  const added = stamp();
  assert.ok(added && added !== staged);
  writeFileSync(join(dir, "untracked"), "two");
  assert.notEqual(stamp(), added, "same-size untracked edit");
  const beforeCommit = stamp();
  execFileSync("git", ["-C", dir, "commit", "-qm", "edit"]);
  assert.notEqual(stamp(), beforeCommit);
  assert.equal(publicationCheckoutRevision(join(home, "absent"), []), null);
});

test("a publication checkout revision requires the reviewed commit even when two commits share a tree", async () => {
  const { publicationCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
  const dir = join(home, "same-tree-publication");
  seedGitRepo(dir);
  const reviewed = gitIn(dir, "rev-parse", "HEAD");
  const stamp = () => publicationCheckoutRevision(dir, [], undefined, reviewed);
  assert.ok(stamp());
  gitIn(dir, "commit", "--allow-empty", "-qm", "same content, different commit");
  assert.notEqual(gitIn(dir, "rev-parse", "HEAD"), reviewed);
  assert.equal(gitIn(dir, "rev-parse", "HEAD^{tree}"), gitIn(dir, "rev-parse", `${reviewed}^{tree}`));
  assert.equal(stamp(), null);
});

test("a publication checkout revision refuses HEAD drift during sampling", async (t) => {
  const { publicationCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
  const dir = join(home, "publication-revision-drift");
  seedGitRepo(dir);
  assert.ok(publicationCheckoutRevision(dir, []));
  const children = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const run = children.execFileSync.bind(children);
  let factsReads = 0;
  let changed = false;
  const intercepted = t.mock.method(children, "execFileSync", (...args: Parameters<typeof run>) => {
    const gitArgs = args[1];
    if (Array.isArray(gitArgs) && gitArgs.includes("ls-files") && !changed) {
      assert.equal(factsReads, 1);
      gitIn(dir, "commit", "--allow-empty", "-qm", "HEAD changed during sampling");
      changed = true;
    }
    const result = run(...args);
    if (Array.isArray(gitArgs) && gitArgs.includes("--absolute-git-dir")) factsReads++;
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(publicationCheckoutRevision(dir, [], performance.now() + 2_000), null);
  } finally {
    intercepted.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(changed, true);
  assert.equal(factsReads, 2);
});

test("terminal checkout confirmation covers a dirty nested checkout with a fixed gitlink HEAD", async () => {
  const { captureCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
  const { transcriptBoundary, transcriptFileIdentity, transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");
  const parent = tempDir("nested-capture-");
  const source = tempDir("nested-origin-");
  const nested = join(parent, "nested");
  seedGitRepo(parent);
  seedGitRepo(source);
  gitIn(parent, "-c", "protocol.file.allow=always", "submodule", "add", source, "nested");
  gitIn(parent, "commit", "-qm", "add nested checkout");
  const head = gitIn(nested, "rev-parse", "HEAD");
  const gitlink = gitIn(parent, "ls-files", "--stage", "nested");
  const path = join(home, "nested-capture.jsonl");
  writeFileSync(path, "original\n");
  const { size, fileId } = transcriptSnapshot(path)!;
  const evidence = { standards: [], transcriptAnchor: size, transcriptSeal: {
    file: transcriptFileIdentity(path, fileId), prefix: transcriptBoundary(path, size)!.proof,
  } };
  writeFileSync(join(nested, "keep.txt"), "dirty A");
  const capture = (edit: boolean) => captureCheckoutRevision(parent, evidence, AbortSignal.timeout(10_000), path, version => {
    if (edit) writeFileSync(join(nested, "keep.txt"), "dirty B");
    return { version };
  });
  const accepted = await capture(false);
  assert.ok(accepted.revision && accepted.version && !accepted.changed);
  const rejected = await capture(true);
  assert.equal(rejected.changed, "checkout revision during transcript verification");
  assert.equal(gitIn(nested, "rev-parse", "HEAD"), head);
  assert.equal(gitIn(parent, "ls-files", "--stage", "nested"), gitlink);
});

test("a clean submodule publication revision refuses tracked or untracked nested edits", async () => {
  const { publicationCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
  const parent = join(home, "submodule-parent");
  const source = join(home, "submodule-source");
  const nested = join(parent, "nested");
  seedGitRepo(parent);
  seedGitRepo(source);
  gitIn(parent, "-c", "protocol.file.allow=always", "submodule", "add", source, "nested");
  gitIn(parent, "commit", "-qm", "add nested checkout");
  const revision = () => publicationCheckoutRevision(parent, []);
  assert.ok(revision());
  const head = gitIn(nested, "rev-parse", "HEAD");
  writeFileSync(join(nested, "keep.txt"), "edit\n");
  assert.equal(gitIn(nested, "rev-parse", "HEAD"), head);
  assert.equal(revision(), null);
  gitIn(nested, "restore", "keep.txt");
  assert.ok(revision());
  writeFileSync(join(nested, "untracked"), "new");
  assert.equal(revision(), null);
});

const raw = {
  primaryGoal: { rawPrompt: "goal", refined: "refined", sourceNoteKey: "n1" },
  humanDecisions: [{
    decision: "decision",
    rationale: "because",
    source: { kind: "review" as const, id: "r1" },
  }],
  priorPersonaFeedback: [],
  session: { agent: "codex", name: "work", cwd: "/repo", branch: "feature" },
  evidence: {
    headSha: "abc",
    diffFingerprint: "diff",
    diff: "patch",
    diffTruncated: false,
    workingTreeDirty: false,
    workingTreeStatus: [],
    workingTreeStatusTruncated: false,
    transcript: [],
    transcriptAnchor: 12,
    transcriptTruncated: false,
    standards: [{ path: "AGENTS.md", text: "rules", truncated: false, fingerprint: "standards" }],
    standardsTruncated: false,
  },
};

test("workflow context preserves raw goal and excludes every attributed non-human turn", () => {
  const decisions = humanTranscriptDecisions([
    { id: "human", role: "user", text: "Keep the public API stable", tools: [], ts: 1 },
    { id: "foreman", role: "user", text: "automated", tools: [], ts: 2, origin: "foreman" },
    { id: "harness", role: "user", text: "automated", tools: [], ts: 3, origin: "harness" },
    { id: "workflow", role: "user", text: "repair packet", tools: [], ts: 3, origin: "workflow" },
    { id: "answer", role: "assistant", text: "done", tools: [], ts: 4 },
  ]);
  assert.deepEqual(decisions, [{
    decision: "Keep the public API stable",
    rationale: null,
    source: { kind: "transcript", id: "human" },
  }]);

  const context = fallbackWorkflowContext({
    primaryGoal: { rawPrompt: "Ship exactly what I asked for", refined: "Ship it", sourceNoteKey: "n1" },
    humanDecisions: decisions,
    priorPersonaFeedback: [],
    session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
    evidence: {
      headSha: "abc",
      diffFingerprint: "diff",
      diff: "patch",
      diffTruncated: false,
      workingTreeDirty: true,
      workingTreeStatus: [" M file.ts"],
      workingTreeStatusTruncated: false,
      transcript: [],
      transcriptAnchor: 12,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
    },
  }, "provider unavailable");
  assert.equal(context.primaryGoal.rawPrompt, "Ship exactly what I asked for");
  assert.equal(context.compaction.status, "fallback");
  assert.deepEqual(context.constraints, []);
  assert.deepEqual(context.acceptanceCriteria, []);
});

for (const beforeSend of [false, true]) test(`workflow context excludes the delivered packet and keeps a human repeat, pre-send anchor=${beforeSend}`, async t => {
  const transcriptPath = join(home, "workflow-attribution.jsonl");
  const humanDecision = "Keep the public API stable";
  const workflowPacket = "# Evidence preflight needs repair\n\nCapture the rendered result.";
  const records = [
    {
      type: "user",
      uuid: "human-decision",
      timestamp: "2026-09-06T13:00:00.000Z",
      message: { role: "user", content: humanDecision },
    },
    {
      type: "user",
      uuid: "workflow-repair",
      timestamp: "2026-09-06T13:01:00.000Z",
      message: { role: "user", content: workflowPacket },
    },
    {
      type: "user",
      uuid: "human-repetition",
      timestamp: "2026-09-06T13:02:00.000Z",
      message: { role: "user", content: workflowPacket },
    },
  ].map((item) => `${JSON.stringify(item)}\n`);
  writeFileSync(transcriptPath, records.join(""));
  const deliveryAnchor = Buffer.byteLength(records[0]! + records[1]!);

  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "workflow-attribution-session",
    agent: "claude",
    name: "workflow attribution",
    nameSource: "process",
    cwd: checkout,
    gitBranch: "feature",
    gitRoot: checkout,
    repoRoot: checkout,
    pid: 7,
    tty: "ttys-workflow-attribution",
    terminals: [],
    startedAt: 1,
    transcriptPath,
  } as DiscoveredSession]);
  const session = registry.getSession("workflow-attribution-session")!;
  const binding = {
    id: "workflow-attribution-binding",
    sessionId: session.id,
    noteKey: noteKeyFor(session),
  } as WorkflowBinding;

  recordInjection(session.id, workflowPacket, "workflow");
  forgetInjections(session.id);
  const captured = await readWorkflowContextRaw(registry, binding, [], [{
    payload: workflowPacket,
    transcriptPath,
    transcriptAnchor: beforeSend ? Buffer.byteLength(records[0]!) : deliveryAnchor,
    ...(beforeSend ? { beforeSend: true as const } : {}),
  }]);

  assert.deepEqual(captured.raw.humanDecisions, [
    {
      decision: humanDecision,
      rationale: null,
      source: { kind: "transcript", id: "human-decision" },
    },
    {
      decision: workflowPacket,
      rationale: null,
      source: { kind: "transcript", id: "human-repetition" },
    },
  ]);
  assert.deepEqual(
    captured.raw.evidence.transcript.map((message) => message.content),
    [humanDecision, workflowPacket],
  );
  if (!beforeSend) {
    const ambiguous = await readWorkflowContextRaw(registry, binding, [], [{
      payload: workflowPacket, transcriptPath, transcriptAnchor: Buffer.byteLength(records.join("")),
    }]);
    assert.deepEqual(ambiguous.raw.humanDecisions.map(d => d.source.id),
      ["human-decision", "workflow-repair", "human-repetition"], "an ambiguous legacy end offset cannot remove the human copy");

    const { sessionMessages } = await import("../src/server/harness/index.ts");
    const { read } = sessionMessages(session)!;
    const identity = read.snapshot!(transcriptPath)!.fileId!;
    const window = read.window.bind(read);
    t.mock.method(read, "window", (...args: Parameters<typeof window>) => {
      renameSync(transcriptPath, transcriptPath + ".held");
      writeFileSync(transcriptPath, records.join(""));
      return window(...args);
    });
    try {
      const held = await readWorkflowContextRaw(registry, binding, [], [{
        payload: workflowPacket, transcriptPath, transcriptAnchor: deliveryAnchor,
        turn: { fileId: identity, id: "workflow-repair", ts: Date.parse("2026-09-06T13:01:00.000Z") },
      }]);
      assert.deepEqual(held.raw.humanDecisions.map(d => d.source.id), ["human-decision", "human-repetition"]);
    } finally { renameSync(transcriptPath + ".held", transcriptPath); }
  }
});

test("bounded feedback keeps recent entries in chronological order and marks the oldest boundary", async () => {
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "feedback-order", agent: "claude", name: "feedback", nameSource: "process",
    cwd: checkout, gitBranch: "feature", gitRoot: checkout, repoRoot: checkout,
    pid: 8, tty: "ttys-feedback", terminals: [], startedAt: 1,
  } as DiscoveredSession]);
  const session = registry.getSession("feedback-order")!;
  const binding = { id: "feedback-order", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;
  for (const [count, large] of [[3, false], [110, false], [5, true]] as const) {
    const feedback = Array.from({ length: count }, (_, index) => ({
      personaName: `Reviewer ${index}`, summary: large ? "s".repeat(2_000) : `Review ${index}`,
      requestedChanges: large ? Array.from({ length: 20 }, () => "x".repeat(2_000)) : [`Repair ${index}`],
      origin: { submissionId: `submission-${index}`, round: index + 1, segment: 0, attemptId: `attempt-${index}`, createdAt: index },
    }));
    const captured = (await readWorkflowContextRaw(registry, binding, feedback)).raw.priorPersonaFeedback;
    const retained = large ? 3 : Math.min(100, count);
    assert.deepEqual(captured.map((item) => item.origin?.createdAt), Array.from({ length: retained }, (_, i) => count - retained + i));
    assert.equal(captured[0]?.omittedBefore, count > retained ? count - retained : undefined);
    assert.ok(captured.slice(1).every((item) => item.omittedBefore === undefined));
    assert.ok(captured.reduce((bytes, item) => bytes + Buffer.byteLength(item.summary) + item.requestedChanges.reduce((n, change) => n + Buffer.byteLength(change), 0), 0) <= 120_000);
  }
});

test("transcript evidence retains the observed 5,393-byte TAP turn through test 13", () => {
  const finalLine = "ok 13 - regression finishes here\n";
  const tapPrefix = [
    "TAP version 13",
    ...Array.from({ length: 12 }, (_, index) => `ok ${index + 1} - focused case ${index + 1}`),
  ].join("\n") + "\n";
  const padding = "# captured output "
    + "x".repeat(5_393 - Buffer.byteLength(tapPrefix) - Buffer.byteLength(finalLine) - 19)
    + "\n";
  const tap = `${tapPrefix}${padding}${finalLine}`;
  assert.equal(Buffer.byteLength(tap), 5_393);

  const bounded = boundedWorkflowTranscript([{
    id: "tap-13",
    role: "assistant",
    text: tap,
    tools: [],
    ts: 13,
  }]);

  assert.equal(bounded.truncated, false);
  assert.equal(bounded.omittedHeadBytes, 0);
  assert.equal(bounded.transcript[0]?.content, tap);
  assert.match(bounded.transcript[0]?.content ?? "", /ok 13 - regression finishes here/);
});

test("oversized transcript turns preserve marked heads and tails within aggregate bounds", () => {
  const oversized = `HEAD:${"a".repeat(9_000)}:TAIL`;
  const one = boundedWorkflowTranscript([{
    id: "large",
    role: "assistant",
    text: oversized,
    tools: [],
    ts: 1,
  }]);
  const retained = one.transcript[0]!;
  assert.ok(Buffer.byteLength(retained.content) <= WORKFLOW_TRANSCRIPT_LIMITS.perTurnBytes);
  assert.match(retained.content, /^HEAD:/);
  assert.match(retained.content, /\[transcript turn head retained; \d+ UTF-8 bytes omitted\]/);
  assert.match(retained.content, /\[transcript turn tail retained\]/);
  assert.match(retained.content, /:TAIL$/);
  assert.ok((retained.omittedMiddleBytes ?? 0) > 0);

  const many = boundedWorkflowTranscript(Array.from({ length: 30 }, (_, index) => ({
    id: `turn-${index}`,
    role: "assistant" as const,
    text: `TURN-${String(index).padStart(2, "0")}:${"z".repeat(7_880)}`,
    tools: [],
    ts: index + 1,
  })));
  const contents = many.transcript.map((message) => message.content).join("\n");
  assert.doesNotMatch(contents, /TURN-00:/);
  assert.match(contents, /TURN-29:/);
  assert.ok(many.omittedHeadBytes > 0);
  assert.ok(
    many.transcript.reduce((sum, message) => sum + Buffer.byteLength(message.content), 0)
      <= WORKFLOW_TRANSCRIPT_LIMITS.aggregateBytes,
  );
  assert.ok(JSON.stringify(many.transcript).length <= WORKFLOW_TRANSCRIPT_LIMITS.jsonCharacters);
});

test("transcript omission markers match stored metadata after marker-width changes", () => {
  const bounded = boundedWorkflowTranscript([{
    id: "marker-boundary",
    role: "assistant",
    text: "x".repeat(WORKFLOW_TRANSCRIPT_LIMITS.perTurnBytes + 1),
    tools: [],
    ts: 1,
  }]);
  const retained = bounded.transcript[0]!;
  const marker = /\[transcript turn head retained; (\d+) UTF-8 bytes omitted\]/.exec(retained.content);
  assert.ok(marker);
  assert.equal(Number(marker[1]), retained.omittedMiddleBytes);
  assert.ok(Buffer.byteLength(retained.content) <= WORKFLOW_TRANSCRIPT_LIMITS.perTurnBytes);
});

test("source fingerprints are deterministic and ignore compaction prose", () => {
  const base = fallbackWorkflowContext(raw, "one error");
  const changedCompaction = {
    ...base,
    constraints: ["model prose"],
    compaction: { ...base.compaction, error: "another error" },
  };
  assert.equal(workflowContextFingerprint(base), workflowContextFingerprint(changedCompaction));
  assert.notEqual(
    workflowContextFingerprint(base),
    workflowContextFingerprint({ ...base, primaryGoal: { ...base.primaryGoal, rawPrompt: "new goal" } }),
  );

  const image = {
    id: "img_evidence",
    ordinal: 0,
    displayName: "result.png",
    caption: "The result is visible",
    repositoryScope: "repo-01" as const,
    mimeType: "image/png" as const,
    bytes: 68,
    sha256: "a".repeat(64),
    availability: "retained" as const,
    prunedAt: null,
    createdAt: 1,
  };
  const withImage = {
    ...base,
    evidence: { ...base.evidence, images: [image], stagedImageGeneration: 1 },
  };
  const imageFingerprint = workflowContextFingerprint(withImage);
  assert.equal(imageFingerprint, workflowContextFingerprint({
    ...withImage,
    evidence: {
      ...withImage.evidence,
      transcript: [{ role: "assistant" as const, content: "later transcript growth" }],
    },
  }));
  assert.notEqual(imageFingerprint, workflowContextFingerprint({
    ...withImage,
    evidence: { ...withImage.evidence, images: [{ ...image, sha256: "b".repeat(64) }] },
  }));
  assert.notEqual(imageFingerprint, workflowContextFingerprint({
    ...withImage,
    evidence: { ...withImage.evidence, images: [{ ...image, caption: "A different claim" }] },
  }));
  assert.notEqual(imageFingerprint, workflowContextFingerprint({
    ...withImage,
    evidence: { ...withImage.evidence, images: [] },
  }));
  assert.notEqual(imageFingerprint, workflowContextFingerprint({
    ...withImage,
    evidence: { ...withImage.evidence, stagedImageGeneration: 2 },
  }));

  const matchingProbe = {
    headSha: withImage.evidence.headSha,
    workingTreeStatus: withImage.evidence.workingTreeStatus,
    diffFingerprint: withImage.evidence.diffFingerprint,
    stagedImageGeneration: 1,
  };
  assert.equal(probeMatchesEvidence(matchingProbe, withImage.evidence), true);
  assert.equal(probeMatchesEvidence({ ...matchingProbe, stagedImageGeneration: 2 }, withImage.evidence), false);
});

test("legacy evidence probes retain both abbreviated HEAD and full winner ID matching", () => {
  const evidence = { ...raw.evidence, headSha: "a".repeat(40) };
  const probe = {
    headSha: evidence.headSha.slice(0, 7),
    headOid: evidence.headSha,
    workingTreeStatus: evidence.workingTreeStatus,
    diffFingerprint: evidence.diffFingerprint,
  };
  assert.equal(probeMatchesEvidence(probe, evidence), true);
  const differentCommit = evidence.headSha.slice(0, -1) + "b";
  assert.equal(probeMatchesEvidence({ ...probe, headOid: differentCommit }, evidence), false);
  assert.equal(probeMatchesEvidence(probe, raw.evidence), false);
  assert.equal(probeMatchesEvidence(probe, { ...raw.evidence, headSha: probe.headSha }), true);
});

test("intent fingerprints include only goals and genuine decision content", () => {
  const sameIntent = {
    ...raw,
    humanDecisions: [
      { ...raw.humanDecisions[0]!, source: { kind: "transcript" as const, id: "new-source" } },
      { ...raw.humanDecisions[0]!, source: { kind: "foreman_episode" as const, id: "duplicate" } },
    ],
    priorPersonaFeedback: [{
      personaName: "Auditor",
      summary: "Add more evidence",
      requestedChanges: ["Capture output"],
    }],
    evidence: {
      ...raw.evidence,
      headSha: "def",
      diffFingerprint: "different-diff",
      diff: "different patch and status",
      workingTreeDirty: true,
      workingTreeStatus: [" M src/changed.ts"],
      transcriptAnchor: 999,
    },
    coverage: [{
      clientCriterionId: "changed-claim",
      criterion: "Tests pass",
      proofClass: "focused_execution" as const,
      repositoryScope: "all" as const,
      links: [],
    }],
    evidenceMetadata: [{
      clientItemId: "changed-evidence",
      kind: "artifact" as const,
      caption: "Different evidence",
      repositoryScope: "all",
      exitCode: 0,
    }],
  };
  assert.equal(workflowIntentFingerprint(sameIntent), workflowIntentFingerprint(raw));
  assert.notEqual(
    workflowIntentFingerprint({
      ...sameIntent,
      humanDecisions: [{
        decision: "A genuinely different decision",
        rationale: null,
        source: { kind: "transcript" as const, id: "changed" },
      }],
    }),
    workflowIntentFingerprint(raw),
  );
});

test("replacement claim ids reconcile by stable text and still require proof", () => {
  const canonical = [{
    id: "criterion-stable",
    text: "Tests remain green",
    material: true,
    suggestedProofClass: "focused_execution" as const,
  }];
  const sourceMappings = [{
    criterionId: "criterion-stable",
    matchedClientCriterionIds: ["old-id"],
  }];
  const sourceCoverage = [{
    clientCriterionId: "old-id",
    criterion: "All focused tests pass",
    proofClass: "focused_execution" as const,
    repositoryScope: "all" as const,
    links: [],
  }];
  const replacement = {
    ...sourceCoverage[0]!,
    clientCriterionId: "new-id",
  };
  assert.deepEqual(
    reconcileWorkflowCriterionMappings(
      canonical,
      [replacement],
      { sourceCoverage, sourceMappings },
    )[0]
      ?.matchedClientCriterionIds,
    ["new-id"],
  );
  const ambiguousCoverage = [replacement, { ...replacement, clientCriterionId: "ambiguous-id" }];
  const ambiguousMappings = reconcileWorkflowCriterionMappings(
    canonical,
    ambiguousCoverage,
    { sourceCoverage, sourceMappings },
  );
  assert.deepEqual(
    ambiguousMappings[0]?.matchedClientCriterionIds,
    ["ambiguous-id", "new-id"],
  );
  assert.deepEqual(
    evaluateWorkflowEvidenceReadiness({
      canonicalCriteria: canonical,
      criterionMappings: ambiguousMappings,
      coverage: ambiguousCoverage,
      evidence: [],
    }).gapCodes,
    ["missing_execution"],
  );
  assert.deepEqual(
    reconcileWorkflowCriterionMappings(
      canonical,
      [{ ...replacement, clientCriterionId: "old-id", criterion: "Unrelated claim" }],
      { sourceCoverage, sourceMappings },
    )[0]?.matchedClientCriterionIds,
    [],
    "an old id with changed criterion text must not inherit its prior mapping",
  );
});

test("historical context snapshots remain readable without intent reuse provenance", () => {
  const current = fallbackWorkflowContext(raw, null);
  const {
    intentFingerprint: _intentFingerprint,
    criterionMappings: _criterionMappings,
    ...historical
  } = current;
  const { reusedFromSubmissionId: _reusedFromSubmissionId, ...historicalCompaction } =
    historical.compaction;
  const parsed = WorkflowContextSnapshotSchema.safeParse({
    ...historical,
    canonicalCriteria: [{
      id: "legacy-criterion",
      text: "Legacy mapped criterion",
      material: true,
      suggestedProofClass: "focused_execution",
      matchedClientCriterionIds: ["legacy-claim"],
    }],
    compaction: historicalCompaction,
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.deepEqual(parsed.data.criterionMappings, [{
    criterionId: "legacy-criterion",
    matchedClientCriterionIds: ["legacy-claim"],
  }]);
  assert.equal(Object.hasOwn(parsed.data.canonicalCriteria[0]!, "matchedClientCriterionIds"), false);
});

test("resolved plan decisions preserve the reviewed plan and response", () => {
  const decision = workflowReviewDecision({
    id: "plan-review",
    sessionId: "session",
    kind: "plan",
    title: "Implementation plan",
    body: "1. Keep the stable API\n2. Add recovery coverage",
    status: "approved",
    response: "Proceed without changing the wire format",
    createdAt: 1,
    resolvedAt: 2,
  });
  assert.match(decision.decision, /Keep the stable API/);
  assert.match(decision.decision, /Decision: approved/);
  assert.equal(decision.rationale, "Proceed without changing the wire format");

  const longPlan = workflowReviewDecision({
    id: "long-plan-review",
    sessionId: "session",
    kind: "plan",
    title: "Large implementation plan",
    body: "x".repeat(20_000),
    status: "rejected",
    response: null,
    createdAt: 1,
    resolvedAt: 2,
  });
  assert.match(longPlan.decision, /^Decision: rejected/);
  assert.equal(longPlan.decision.length, 16_000);
});

test("stable capture retries one changed boundary and blocks a second change", async () => {
  let reads = 0;
  const stable = await captureStableWorkflowContext(
    async () => ({ read: ++reads }),
    async (captured) => captured.read === 1,
  );
  assert.deepEqual(stable, { read: 2 });
  assert.equal(reads, 2);

  reads = 0;
  const stale = await captureStableWorkflowContext(
    async () => ({ read: ++reads }),
    async () => true,
  );
  assert.equal(stale, null);
  assert.equal(reads, 2);
});

test("stable capture bounds inventory comparisons when directory notifications keep arriving", async () => {
  const rejected: string[] = [];
  const comparisons: number[] = [];
  const captured = await captureStableWorkflowContext(async () => ({}), async () => false, undefined, {
    guardCheckout: async () => {
      let scans = 0;
      return { revision: "opening", changed: () => false, needsComparison: () => true,
        check: () => { assert.ok(++scans <= 3, "the candidate exceeded its scan budget"); return false; },
        close: () => { comparisons.push(scans); } };
    },
    finalChange: () => false, confirmCut: async () => false, transcriptChanged: async () => false,
    rejected: reason => rejected.push(reason),
  });
  assert.equal(captured, null);
  assert.deepEqual(comparisons, [3, 3]);
  assert.deepEqual(rejected, ["unverifiable checkout file inventory", "unverifiable checkout file inventory"]);
});

test("only the pinned CodeRabbit graph captures ignored YAML and includes it in boundary checks", async () => {
  const repo = join(home, "coderabbit-scope");mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");git("config", "user.name", "Fixture");git("config", "user.email", "fixture@example.com");git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".gitignore"), ".coderabbit.yaml\n");
  git("add", ".");git("commit", "-qm", "base");
  writeFileSync(join(repo, ".coderabbit.yaml"), "reviews: {auto_review: {enabled: true}}\n");
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "coderabbit-scope", agent: "claude", name: "scope", nameSource: "process",
    cwd: repo, gitBranch: "main", gitRoot: repo, repoRoot: repo, pid: 1, tty: "ttys-scope", terminals: [], startedAt: 1,
  } as DiscoveredSession]);
  const session = registry.getSession("coderabbit-scope")!;
  const binding = { id: "scope-binding", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;
  const versions = BUILTIN_WORKFLOWS.find(w => w.definition.id === "builtin-workflow:no-mistakes-review")!.versions;
  const oldGraph = versions.find(v => v.id.endsWith("@21"))!.graph;
  const codeRabbitGraph = versions.find(v => v.id.endsWith("@22"))!.graph;
  const old = await readWorkflowContextRaw(registry, binding, [], [], null, oldGraph);
  const enabled = await readWorkflowContextRaw(registry, binding, [], [], null, codeRabbitGraph);
  assert.equal(old.context.evidence.coderabbit, undefined);
  assert.equal(enabled.context.evidence.coderabbit!.enabled, true);
  assert.equal(enabled.context.evidence.coderabbit!.committed, false);
  assert.equal(await captureBoundaryChanged(registry, binding, old.boundary), false);
  assert.equal(await captureBoundaryChanged(registry, binding, enabled.boundary), false);
  writeFileSync(join(repo, ".coderabbit.yaml"), "reviews: {auto_review: {enabled: false}}\n");
  assert.equal(await captureBoundaryChanged(registry, binding, old.boundary), false);
  assert.equal(await captureBoundaryChanged(registry, binding, enabled.boundary), "repository evidence fingerprint");
  const refreshedOld = await readWorkflowContextRaw(registry, binding, [], [], null, oldGraph);
  assert.equal(refreshedOld.boundary.repositoryFingerprint, old.boundary.repositoryFingerprint);
  assert.equal(refreshedOld.context.evidence.contentTreeOid, enabled.context.evidence.contentTreeOid);

  // The pinned graph and reserved retention budget are independent capture inputs.
  const report = "docs/reports/combined-capture/report.html";
  mkdirSync(join(repo, "docs/reports/combined-capture"), { recursive: true });
  writeFileSync(join(repo, report), "<!doctype html><title>Proof</title><p>Retained locally.</p>");
  const available = await readWorkflowContextRaw(registry, binding, [], [], null, codeRabbitGraph);
  const reserved = await readWorkflowContextRaw(registry, binding, [], [], null, codeRabbitGraph,
    [{ bytes: WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes }]);
  assert.equal(available.context.evidence.publication!.localArtifacts.length, 1);
  assert.equal(reserved.context.evidence.publication!.localArtifacts.length, 0);
  assert.ok(reserved.context.evidence.publication!.unpublishedPaths.includes(report));
  assert.deepEqual(reserved.context.evidence.coderabbit, available.context.evidence.coderabbit);
  assert.equal(git("rev-parse", `${available.context.evidence.reviewCommit}^{tree}`).trim(),
    available.context.evidence.publication!.treeOid);
  assert.equal(git("rev-parse", `${reserved.context.evidence.reviewCommit}^{tree}`).trim(),
    reserved.context.evidence.publication!.treeOid);
  assert.equal(git("show", `${reserved.context.evidence.reviewCommit}:${report}`).trim(),
    "<!doctype html><title>Proof</title><p>Retained locally.</p>");
});

test("an uncommitted submission with Commands pins them to a review snapshot of exactly that content", async (t) => {
  // A ship task submits before it commits. Without the snapshot its Commands checked the base
  // commit and CodeRabbit refused the submission outright.
  const repo = join(home, "review-snapshot-capture");mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");git("config", "user.name", "Fixture");git("config", "user.email", "fixture@example.com");git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "app.txt"), "base\n");
  git("add", ".");git("commit", "-qm", "base");
  const head = git("rev-parse", "HEAD");
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "review-snapshot-capture", agent: "claude", name: "ship", nameSource: "process",
    cwd: repo, gitBranch: "main", gitRoot: repo, repoRoot: repo, pid: 1, tty: "ttys-ship", terminals: [], startedAt: 1,
  } as DiscoveredSession]);
  const session = registry.getSession("review-snapshot-capture")!;
  const binding = { id: "ship-binding", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;
  const codeRabbitGraph = BUILTIN_WORKFLOWS.find(w => w.definition.id === "builtin-workflow:no-mistakes-review")!
    .versions.find(v => v.id.endsWith("@22"))!.graph;

  const clean = await readWorkflowContextRaw(registry, binding, [], [], null, codeRabbitGraph);
  assert.equal(clean.context.evidence.reviewCommit, head);

  const report = "docs/reports/review-snapshot/report.html";
  mkdirSync(join(repo, "docs/reports/review-snapshot"), { recursive: true });
  writeFileSync(join(repo, report), "<!doctype html><title>Proof</title><p>Local evidence.</p>");
  const reportOnly = await readWorkflowContextRaw(registry, binding, [], [], null, codeRabbitGraph);
  assert.equal(reportOnly.context.evidence.reviewCommit, head);
  assert.equal(reportOnly.context.evidence.publication!.localArtifacts.length, 1);
  assert.notEqual(reportOnly.context.evidence.contentTreeOid, reportOnly.context.evidence.publication!.treeOid);

  writeFileSync(join(repo, "app.txt"), "the task's work\n");
  writeFileSync(join(repo, "new.txt"), "untracked\n");
  writeFileSync(join(repo, ".coderabbit.yaml"), "reviews: {auto_review: {enabled: true}}\n");
  const dirty = await readWorkflowContextRaw(registry, binding, [], [], null, codeRabbitGraph);
  const snapshot = dirty.context.evidence.reviewCommit!;
  assert.equal(dirty.context.evidence.workingTreeDirty, true);
  assert.match(snapshot, /^[0-9a-f]{40}$/);
  assert.notEqual(snapshot, head);
  assert.equal(git("rev-parse", `${snapshot}^`), head);
  assert.equal(git("rev-parse", `${snapshot}^{tree}`), dirty.context.evidence.publication!.treeOid);
  assert.notEqual(dirty.context.evidence.contentTreeOid, dirty.context.evidence.publication!.treeOid);
  assert.equal(git("ls-tree", "-r", "--name-only", snapshot, "--", report), "");
  assert.equal(git("show", `${snapshot}:app.txt`), "the task's work");
  assert.equal(git("show", `${snapshot}:new.txt`), "untracked");
  assert.equal(git("rev-parse", `refs/mission-control/workflow-reviews/${snapshot}`), snapshot);
  // The uncommitted YAML is the one the snapshot carries, so CodeRabbit reads what was captured.
  assert.equal(dirty.context.evidence.coderabbit!.committed, true);
  // The checkout is untouched and the boundary re-read, which writes no snapshot, agrees.
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("diff", "--cached", "--name-only"), "");
  assert.deepEqual(git("status", "--porcelain").split("\n").map(line => line.trim()).sort(),
    ["?? .coderabbit.yaml", "?? docs/", "?? new.txt", "M app.txt"]);
  assert.equal(await captureBoundaryChanged(registry, binding, dirty.boundary), false);

  // The layered capture includes local evidence that the publication tree intentionally excludes.
  const before = git("for-each-ref", "refs/mission-control/workflow-reviews/");
  const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const root = join(home, "artifact-store");
  const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
  t.after(() => settleRepositoryArtifacts(root));
  const signal = new AbortController().signal;
  const sealed = await captureStableWorkflowContext(async () => dirty,
    captured => captureBoundaryChanged(registry, binding, captured.boundary), {
      sampleBoundary: () => service.sampleBoundary(repo, signal),
      prepare: captured => service.prepare(captured.repositoryCapture!, signal),
      stillCurrent: candidate => service.stillCurrent(candidate, signal),
      discard: candidate => service.discard(candidate),
    });
  assert.ok(sealed);
  try {
    const manifest = JSON.parse(readFileSync(join(root, "pending", sealed.candidate.id, "artifact", "manifest.json"), "utf8"));
    assert.equal(manifest.view.head, head);
    assert.equal(manifest.view.base, head);
    assert.equal(manifest.view.indexTree, git("rev-parse", "HEAD^{tree}"));
    assert.equal(manifest.view.worktreeTree, dirty.context.evidence.contentTreeOid);
    assert.notEqual(manifest.view.worktreeTree, dirty.context.evidence.publication!.treeOid);
    assert.equal(sealed.captured.context.evidence.reviewCommit, snapshot);
    assert.equal(git("for-each-ref", "refs/mission-control/workflow-reviews/"), before);
  } finally { await service.discard(sealed.candidate); }

  // A graph with no Command has nothing to pin and writes no snapshot.
  const withoutCommands = await readWorkflowContextRaw(registry, binding, [], [], null);
  assert.equal(withoutCommands.context.evidence.reviewCommit, null);
  assert.equal(git("for-each-ref", "refs/mission-control/workflow-reviews/"), before);
});

test("repository capture fingerprints distinct full commit IDs even when abbreviated HEAD and tree match", async () => {
  const { repositoryProbeEvidence, readRepositoryProbeEvidence } = await import("../src/server/workflows/repository-probe-evidence.ts");
  const repo = join(home, "same-short-head");
  // These fixed commit messages and metadata give both empty commits the prefix 17e74df.
  // Keep their object stores separate so Git does not lengthen the ambiguous abbreviation.
  function initCheckout(message: string) {
    gitIn(home, "init", "-q", "--object-format=sha1", "-b", "main", repo);
    gitIn(repo, "config", "core.abbrev", "7");
    const tree = gitIn(repo, "write-tree");
    const identity = "Test <test@example.com> 1700000000 +0000";
    const oid = execFileSync("git", ["-C", repo, "hash-object", "-w", "-t", "commit", "--stdin"], {
      input: `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\n${message}\n`,
      encoding: "utf8",
    }).trim();
    gitIn(repo, "update-ref", "HEAD", oid);
    return oid;
  }

  const firstOid = initCheckout("3246");
  const registry = new Registry();
  const id = "same-short-head";
  registry.applyDiscovery([{ syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: repo,
    gitRoot: repo, gitBranch: "main", repoRoot: repo, pid: 501, tty: id, terminals: [], startedAt: 1 }]);
  const binding = { sessionId: id, noteKey: noteKeyFor(registry.getSession(id)!) } as WorkflowBinding;
  const first = await readWorkflowContextRaw(registry, binding);
  assert.equal(first.boundary.headSha, "17e74df");
  assert.equal(first.context.evidence.headSha, "17e74df");
  assert.equal(first.context.evidence.headOid, firstOid);
  const stored = readRepositoryProbeEvidence(JSON.stringify(repositoryProbeEvidence(first.context)));
  assert.equal(stored?.headOid, firstOid);
  assert.equal(probeMatchesEvidence(await readWorkflowEvidenceProbe(registry, binding), stored), true);
  assert.equal(await captureBoundaryChanged(registry, binding, first.boundary), false);

  renameSync(repo, join(home, "first-short-head"));
  const secondOid = initCheckout("14745");
  const second = await readWorkflowContextRaw(registry, binding);
  assert.notEqual(firstOid, secondOid);
  assert.equal(second.boundary.headSha, first.boundary.headSha);
  assert.deepEqual(second.raw.evidence, { ...first.raw.evidence, headOid: secondOid });
  assert.equal(probeMatchesEvidence(await readWorkflowEvidenceProbe(registry, binding), stored), false);
  assert.notEqual(workflowContextFingerprint(second.context), workflowContextFingerprint(first.context));
  assert.notEqual(second.boundary.repositoryFingerprint, first.boundary.repositoryFingerprint);
  assert.equal(await captureBoundaryChanged(registry, binding, first.boundary), "repository evidence fingerprint");
});

test("repository capture fails closed and detects worktree evidence changes", async (t) => {
  const repo = join(home, "evidence-repo");
  mkdirSync(repo);
  const git = (...args: string[]): void => {
    execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  };
  git("init", "-b", "main");
  git("config", "user.email", "workflow@example.com");
  git("config", "user.name", "Workflow Test");
  writeFileSync(join(repo, "file.txt"), "one\n");
  git("add", "file.txt");
  git("commit", "-m", "initial");

  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "evidence-session",
    agent: "claude",
    name: "evidence",
    nameSource: "process",
    cwd: repo,
    gitBranch: "main",
    gitRoot: repo,
    repoRoot: repo,
    pid: 1,
    tty: "ttys-evidence",
    terminals: [],
    startedAt: 1,
  } as DiscoveredSession]);
  const session = registry.getSession("evidence-session")!;
  const binding = {
    id: "evidence-binding",
    sessionId: session.id,
    noteKey: noteKeyFor(session),
  } as WorkflowBinding;
  const captured = await readWorkflowContextRaw(registry, binding);
  assert.equal(await captureBoundaryChanged(registry, binding, captured.boundary), false);

  const { publicationCheckoutRevision } = await import("../src/server/workflows/publication-revision.ts");
  const beforeProbe = publicationCheckoutRevision(repo, []);
  assert.ok(beforeProbe);
  await readWorkflowEvidenceProbe(registry, binding);
  assert.equal(publicationCheckoutRevision(repo, []), beforeProbe, "the probe changed its own checkout revision");

  writeFileSync(join(repo, "file.txt"), "two\n");

  assert.equal(await captureBoundaryChanged(registry, binding, captured.boundary), "repository evidence fingerprint");

  const dirtyCapture = await readWorkflowContextRaw(registry, binding);
  const dirtyProbe = await readWorkflowEvidenceProbe(registry, binding);
  assert.equal(probeMatchesEvidence(dirtyProbe, dirtyCapture.context.evidence), true);

  // Same HEAD, same path, same porcelain status and even the same byte length. Only the file
  // contents move, which is exactly the consecutive-repair shape the old metadata-only probe
  // silently classified as unchanged.
  writeFileSync(join(repo, "file.txt"), "six\n");
  const repairedProbe = await readWorkflowEvidenceProbe(registry, binding);
  assert.deepEqual(repairedProbe.workingTreeStatus, dirtyProbe.workingTreeStatus);
  assert.equal(repairedProbe.headSha, dirtyProbe.headSha);
  assert.notEqual(repairedProbe.diffFingerprint, dirtyProbe.diffFingerprint);
  assert.equal(probeMatchesEvidence(repairedProbe, dirtyCapture.context.evidence), false);

  await t.test("edits beyond the bounded untracked diff still wake review", async () => {
    const directory = join(repo, "untracked-probe");
    mkdirSync(directory);
    try {
      for (let index = 0; index < 101; index++) {
        writeFileSync(join(directory, `${String(index).padStart(3, "0")}.txt`), "first\n");
      }
      const before = (await readWorkflowContextRaw(registry, binding)).context.evidence;
      assert.equal(before.diffTruncated, true);
      writeFileSync(join(directory, "100.txt"), "other\n");
      const after = await readWorkflowEvidenceProbe(registry, binding);
      assert.equal(after.headSha, before.headSha);
      assert.deepEqual(after.workingTreeStatus, before.workingTreeStatus);
      assert.equal(after.diffFingerprint, before.diffFingerprint);
      assert.notEqual(after.contentTreeOid, before.contentTreeOid);
      assert.equal(probeMatchesEvidence(after, before), false,
        "status and the bounded diff alone must not suppress a real repair");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  const reportPath = join(repo, "docs/reports/probe/report.html");
  mkdirSync(join(repo, "docs/reports/probe"), { recursive: true });
  writeFileSync(reportPath, "<!doctype html><title>Probe</title><p>First proof.</p>");
  const reportCapture = await readWorkflowContextRaw(registry, binding);
  const reportProbe = await readWorkflowEvidenceProbe(registry, binding, reportCapture.context.evidence.publication?.localArtifacts);
  assert.equal(probeMatchesEvidence(reportProbe, reportCapture.context.evidence), true);
  assert.equal(reportProbe.publicationVersion, 1);
  assert.notEqual(reportProbe.contentTreeOid, reportCapture.context.evidence.publication?.treeOid,
    "the probe must include reports in full content identity");
  writeFileSync(reportPath, "<!doctype html><title>Probe</title><p>Other proof.</p>");
  assert.equal(probeMatchesEvidence(await readWorkflowEvidenceProbe(registry, binding), reportCapture.context.evidence), false);
  for (const filter of ["CRLF normalization", "clean filter"]) {
    await t.test(`raw retained report edits remain visible through ${filter}`, async () => {
      git("config", "core.autocrlf", filter === "CRLF normalization" ? "true" : "false");
      git("config", "filter.report.clean", "sed -e s/First/Normalized/g -e s/Other/Normalized/g");
      writeFileSync(join(repo, ".gitattributes"), filter === "CRLF normalization"
        ? "*.html text\n" : "*.html filter=report\n");
      git("add", ".gitattributes");
      git("commit", "-m", filter);
      const original = "<!doctype html><title>Probe</title><p>First proof.</p>\r\n";
      writeFileSync(reportPath, original);
      const capturedReport = await readWorkflowContextRaw(registry, binding);
      const baseline = capturedReport.context.evidence;
      const receipts = baseline.publication!.localArtifacts;
      assert.equal(receipts.length, 1);
      const unchanged = await readWorkflowEvidenceProbe(registry, binding, receipts);
      assert.equal(probeMatchesEvidence(unchanged, baseline), true, filter);
      assert.equal(probeMatchesEvidence({ ...unchanged, localArtifactHashes: undefined }, baseline), false,
        "retained reports cannot be declared unchanged without reading their raw bytes");
      writeFileSync(reportPath, filter === "CRLF normalization"
        ? original.replace(/\r\n/g, "\n") : original.replace("First", "Other"));
      assert.equal(await captureBoundaryChanged(registry, binding, capturedReport.boundary), "local report evidence");
      const changed = await readWorkflowEvidenceProbe(registry, binding, receipts);
      assert.equal(changed.contentTreeOid, unchanged.contentTreeOid, filter);
      assert.equal(changed.diffFingerprint, unchanged.diffFingerprint, filter);
      assert.deepEqual(changed.workingTreeStatus, unchanged.workingTreeStatus, filter);
      assert.equal(probeMatchesEvidence(changed, baseline), false,
        `${filter} must not hide changes to retained report bytes`);
      rmSync(reportPath);
      assert.equal(probeMatchesEvidence(await readWorkflowEvidenceProbe(registry, binding, receipts), baseline), false,
        "a missing receipt source must count as changed rather than aborting the probe");
      writeFileSync(reportPath, original);
    });
  }
  for (const extension of ["txt", "log", "csv", "json"]) {
    const companion = `docs/reports/probe/empty.${extension}`;
    writeFileSync(join(repo, companion), "");
    const emptyCompanion = await readWorkflowContextRaw(registry, binding);
    // Empty text is rejected before selecting the report group for retention. The entire
    // group stays required, and the real snapshot still parses rather than failing capture.
    const parsed = WorkflowContextSnapshotSchema.parse(emptyCompanion.context);
    assert.equal(parsed.evidence.publication?.localArtifacts.length, 0);
    assert.equal(parsed.evidence.artifacts?.length, 0);
    assert.ok(parsed.evidence.publication?.unpublishedPaths.includes(companion));
    assert.ok(parsed.evidence.publication?.unpublishedPaths.includes("docs/reports/probe/report.html"));
    assert.match(parsed.evidence.publication?.artifactProblems.join("\n") ?? "", /between 1 and/);
    rmSync(join(repo, companion));
  }
  rmSync(join(repo, "docs"), { recursive: true });

  writeFileSync(join(repo, "file.txt"), "one\n");
  for (let index = 0; index <= 500; index++) {
    writeFileSync(join(repo, `untracked-${String(index).padStart(3, "0")}.txt`), "");
  }
  const capped = await readWorkflowContextRaw(registry, binding);
  assert.equal(capped.raw.evidence.workingTreeStatus.length, 500);
  assert.equal(capped.raw.evidence.workingTreeStatusTruncated, true);
  writeFileSync(join(repo, "z-after-status-cap.txt"), "");
  assert.equal(await captureBoundaryChanged(registry, binding, capped.boundary), "repository evidence fingerprint");

  const missing = join(home, "not-a-repository");
  mkdirSync(missing);
  const unavailableRegistry = new Registry();
  unavailableRegistry.applyDiscovery([{
    syntheticId: "unavailable-session",
    agent: "claude",
    name: "unavailable",
    nameSource: "process",
    cwd: missing,
    gitBranch: null,
    gitRoot: null,
    repoRoot: null,
    pid: 2,
    tty: "ttys-unavailable",
    terminals: [],
    startedAt: 1,
  } as DiscoveredSession]);
  const unavailableSession = unavailableRegistry.getSession("unavailable-session")!;
  await assert.rejects(
    readWorkflowContextRaw(unavailableRegistry, {
      id: "unavailable-binding",
      sessionId: unavailableSession.id,
      noteKey: noteKeyFor(unavailableSession),
    } as WorkflowBinding),
    /Could not capture repository diff/,
  );
});

test("compaction preserves raw intent and visibly degrades on infrastructure failure", async () => {
  const compacted = await compactWorkflowContext(raw, {
    runner: "codex",
    model: "fake",
    execute: async (prompt) => {
      assert.doesNotMatch(prompt, /rationales/);
      return {
        kind: "ok",
        value: {
          constraints: ["Keep compatibility"],
          acceptanceCriteria: ["Tests pass"],
          canonicalCriteria: [{
            text: "Tests pass",
            material: true,
            suggestedProofClass: "focused_execution",
          }],
        },
      };
    },
  });
  assert.equal(compacted.compaction.status, "model");
  assert.equal(compacted.compaction.runner, "codex");
  assert.deepEqual(compacted.constraints, ["Keep compatibility"]);
  assert.deepEqual(compacted.humanDecisions, raw.humanDecisions);

  const fallback = await compactWorkflowContext(raw, {
    runner: "claude",
    model: "fake",
    execute: async () => ({ kind: "failed", reason: "timed out", cause: "transport" }),
  });
  assert.equal(fallback.compaction.status, "fallback");
  assert.equal(fallback.compaction.error, "timed out");
  assert.deepEqual(fallback.constraints, []);
  assert.deepEqual(fallback.acceptanceCriteria, []);
  assert.deepEqual(fallback.humanDecisions, raw.humanDecisions);
});

test("a claim that cites a criterion id binds to it without a semantic call", async () => {
  const canonical = [
    {
      id: "criterion-1-aaaa",
      text: "Update modals match the application theme",
      material: true,
      suggestedProofClass: "visual" as const,
    },
    {
      id: "criterion-2-bbbb",
      text: "Check for updates reflects the theme",
      material: true,
      suggestedProofClass: "visual" as const,
    },
  ];
  // Prose that matches neither criterion's text, which is the ordinary first-submission case:
  // the author was writing before any criterion existed to copy.
  const cited = {
    clientCriterionId: "themed-modals",
    criterion: "Every update dialog renders as a themed modal",
    criterionId: "criterion-2-bbbb",
    proofClass: "visual" as const,
    repositoryScope: "all" as const,
    links: [],
  };
  assert.deepEqual(
    reconcileWorkflowCriterionMappings(canonical, [cited])
      .map((mapping) => mapping.matchedClientCriterionIds),
    [[], ["themed-modals"]],
    "the cited criterion owns the claim and no other criterion does",
  );

  // An explicit citation outranks a model proposal for the same claim, rather than the claim
  // being spread across both answers.
  assert.deepEqual(
    reconcileWorkflowCriterionMappings(canonical, [cited], {
      proposedMappings: [{
        criterionId: "criterion-1-aaaa",
        matchedClientCriterionIds: ["themed-modals"],
      }],
    }).map((mapping) => mapping.matchedClientCriterionIds),
    [[], ["themed-modals"]],
  );

  // An id naming no criterion of this run is refused, not downgraded to a text match. The text
  // here is a criterion's own words, so the old fallback would have bound a claim whose author
  // said something else; readiness reports the citation by name instead.
  assert.deepEqual(
    reconcileWorkflowCriterionMappings(canonical, [{
      ...cited,
      criterion: "Check for updates reflects the theme",
      criterionId: "criterion-from-another-run",
    }]).map((mapping) => mapping.matchedClientCriterionIds),
    [[], []],
  );

  // Every material criterion cited: the reconciler completes deterministically and never
  // reaches a provider.
  const context = {
    canonicalCriteria: canonical,
    criterionMappings: [],
  } as unknown as Parameters<typeof reconcileWorkflowCoverage>[0];
  const coverage = [cited, {
    ...cited,
    clientCriterionId: "themed-shell",
    criterionId: "criterion-1-aaaa",
  }];
  const reconciled = await reconcileWorkflowCoverage(context, coverage, {
    reconcile: async () => {
      throw new Error("a cited claim must not reach the reconciliation model");
    },
  });
  assert.equal(reconciled.reconciliation?.status, "complete");
  assert.equal(reconciled.reconciliation?.method, "deterministic");
  assert.equal(reconciled.reconciliation?.attempts, 0);
  assert.deepEqual(
    reconciled.criterionMappings?.map((mapping) => mapping.matchedClientCriterionIds),
    [["themed-shell"], ["themed-modals"]],
  );
});

test("criterion mapping never emits a claim this submission did not declare", () => {
  const canonical = [{
    id: "criterion-1-aaaa",
    text: "The behaviour is correct",
    material: true,
    suggestedProofClass: null,
  }];
  const declared = {
    clientCriterionId: "declared-claim",
    criterion: "Wording of its own",
    criterionId: "criterion-1-aaaa",
    proofClass: "focused_execution" as const,
    repositoryScope: "all" as const,
    links: [],
  };
  /*
   * `coverage` IS the submission's declared set, and `currentClaimIds` is derived from it, so
   * every id the cited pass can push was taken from the same array. The filter exists for the
   * other input: `proposedMappings` arrives from a model reply or a previous submission and may
   * name claims this packet never declared.
   */
  const mappings = reconcileWorkflowCriterionMappings(canonical, [declared], {
    proposedMappings: [{
      criterionId: "criterion-1-aaaa",
      matchedClientCriterionIds: ["declared-claim", "claim-from-another-packet"],
    }],
  });
  assert.deepEqual(
    mappings.map((mapping) => mapping.matchedClientCriterionIds),
    [["declared-claim"]],
    "a proposal naming a claim outside this coverage set is dropped",
  );
  const declaredIds = new Set(["declared-claim"]);
  for (const mapping of mappings) {
    for (const id of mapping.matchedClientCriterionIds) {
      assert.ok(declaredIds.has(id), `mapping emitted undeclared claim ${id}`);
    }
  }
});

test("a committed .coderabbit.config.ts alone is captured as the committed CodeRabbit config", async () => {
  const repo = join(home, "coderabbit-config-ts-only");mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");git("config", "user.name", "Fixture");git("config", "user.email", "fixture@example.com");git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".coderabbit.config.ts"), "export default { reviews: {} };\n");
  git("add", ".");git("commit", "-qm", "base");
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "coderabbit-config-ts-only", agent: "claude", name: "ts-only", nameSource: "process",
    cwd: repo, gitBranch: "main", gitRoot: repo, repoRoot: repo, pid: 1, tty: "ttys-ts-only", terminals: [], startedAt: 1,
  } as DiscoveredSession]);
  const session = registry.getSession("coderabbit-config-ts-only")!;
  const binding = { id: "ts-only-binding", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;
  const codeRabbitGraph = BUILTIN_WORKFLOWS.find(w => w.definition.id === "builtin-workflow:no-mistakes-review")!
    .versions.find(v => v.id.endsWith("@22"))!.graph;
  const captured = await readWorkflowContextRaw(registry, binding, [], [], null, codeRabbitGraph);
  const snapshot = captured.context.evidence.coderabbit!;
  assert.equal(snapshot.source, ".coderabbit.config.ts");
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.committed, true);
});
