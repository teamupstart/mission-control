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

test("a detached checkout is captured with no branch, never one named HEAD", async () => {
  const root = tempDir("detached-capture-");
  seedGitRepo(root);
  const id = "detached-capture-session";
  const registry = new Registry();
  registry.applyDiscovery([{ syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: root,
    gitRoot: root, gitBranch: null, repoRoot: root, pid: 502, tty: id, terminals: [], startedAt: 1 }]);
  const binding = { sessionId: id, noteKey: noteKeyFor(registry.getSession(id)!) } as WorkflowBinding;
  gitIn(root, "switch", "-q", "-c", "fix/named");
  assert.equal((await readWorkflowContextRaw(registry, binding)).raw.session.branch, "fix/named");
  gitIn(root, "checkout", "-q", "--detach");
  assert.equal((await readWorkflowContextRaw(registry, binding)).raw.session.branch, null);
});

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

test("PR commands and compaction leave all 68 recent slots available to freeze, adoption and capture", async () => {
  const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
  const { seedGoal } = await import("./helpers/goal-seed.ts");
  const id = "claude-delivery-window";
  const transcriptPath = join(home, id + ".jsonl");
  const body = "Mission Control session action: Pull Request\nWorkflow: Review v1\nRun: example\n\nPublish.";
  const payload = "/mission-pull-request\n\n" + body;
  const command = "<command-name>/mission-pull-request</command-name>\n        <command-args>" + body + "</command-args>";
  const summary = "This session is being continued from a previous conversation that ran out of context.";
  const row = (uuid: string, content: string, role = "user", extra = {}) =>
    JSON.stringify({ type: role, uuid, timestamp: new Date().toISOString(), message: { role, content }, ...extra });
  const replies = (n: number, label: string) => Array.from({ length: n }, (_, i) => row(label + i, label, "assistant"));
  writeFileSync(transcriptPath, [
    ...replies(13, "opening"),
    row("instruction", "Keep the public API stable."),
    ...replies(65, "recent"),
    row("delivered", command),
    row("summary", summary + "\n\nSummary: done", "user", { isCompactSummary: true }),
    row("marked", "A summary in another format", "user", { isCompactSummary: true }),
    row("human-copy", command),
    row("different-body", command.replace("Publish.", "Publish after sign-off.")),
  ].join("\n") + "\n");
  const registry = new Registry();
  registry.applyDiscovery([{ syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: checkout,
    gitBranch: "main", gitRoot: checkout, repoRoot: checkout, pid: 9, tty: "ttys-command", terminals: [], startedAt: 1, transcriptPath }]);
  const binding = { sessionId: id, noteKey: noteKeyFor(registry.getSession(id)!) } as WorkflowBinding;
  seedGoal(registry, id, { prompt: "Publish", text: "Publish", objective: "Publish" });
  const anchors = ["delivered", "different-body"].map(clientMessageId =>
    ({ payload, clientMessageId, transcriptPath, transcriptAnchor: null }));
  const expected = ["instruction", "human-copy", "different-body"];
  const frozen = readWorkflowIntentSnapshot(registry, binding, anchors)!;
  const adopted = readWorkflowIntentSnapshot(registry, binding, anchors, Date.now(),
    { goal: { ...registry.getGoal(id)!, objective: "Publish after sign-off" } })!;
  const { raw } = await readWorkflowContextRaw(registry, binding, [], anchors);
  assert.deepEqual(frozen.decisions.map(d => d.source.id), expected);
  assert.deepEqual(adopted.decisions, frozen.decisions);
  assert.notEqual(adopted.fingerprint, frozen.fingerprint);
  assert.deepEqual(raw.humanDecisions, frozen.decisions);
  assert.equal(raw.evidence.transcript.length, 80);
  assert.deepEqual(raw.evidence.transcript.filter(m => m.role === "user").map(m => m.content),
    frozen.decisions.map(d => d.decision));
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

test("boundedWorkflowTranscript drops empty tool-only turns and enforces the 100-turn schema cap", () => {
  const toolOnly = Array.from({ length: 75 }, (_, i) => ({
    id: `tool-${i}`,
    role: "assistant" as const,
    text: i % 2 === 0 ? "" : "   ",
    tools: [{ name: "run_command" }],
    ts: i + 1,
  }));
  const prose = Array.from({ length: 120 }, (_, i) => ({
    id: `prose-${i}`,
    role: (i === 0 ? "user" : "assistant") as "user" | "assistant",
    text: `substantive-${i}`,
    tools: [],
    ts: 1000 + i,
  }));
  // Intersperse blank tool-only turns among the newest prose turns so a cap-before-filter
  // regression would drop substantive turns and retain fewer than 100 entries.
  const interleaved = [
    ...toolOnly.slice(0, 25),
    ...prose.slice(0, 70),
    ...prose.slice(70).flatMap((turn, i) => (i < 50 ? [toolOnly[25 + i]!, turn] : [turn])),
  ];
  const bounded = boundedWorkflowTranscript(interleaved);
  assert.equal(bounded.transcript.length, 100);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.omittedHeadBytes > 0);
  assert.ok(bounded.transcript.every((turn) => turn.content.trim().length > 0));
  assert.deepEqual(
    bounded.transcript.map((turn) => turn.content),
    Array.from({ length: 100 }, (_, i) => `substantive-${20 + i}`),
  );

  // When only tool-only turns are dropped and substantive turns all fit, transcript is not truncated.
  const onlyToolsAndFewProse = boundedWorkflowTranscript([
    ...toolOnly,
    { id: "p0", role: "user", text: "goal", tools: [], ts: 1 },
    { id: "p1", role: "assistant", text: "done", tools: [], ts: 2 },
  ]);
  assert.equal(onlyToolsAndFewProse.truncated, false);
  assert.equal(onlyToolsAndFewProse.omittedHeadBytes, 0);
  assert.deepEqual(onlyToolsAndFewProse.transcript.map((t) => t.content), ["goal", "done"]);
});

test("readWorkflowContextRaw stays within <=100 entries for <512 KiB >100-turn transcripts across all harnesses", async () => {
  const makeGeminiStep = (step: number, role: "user" | "assistant", text: string, tool?: string) => JSON.stringify({
    step_index: step,
    type: role === "user" ? "USER_INPUT" : "PLANNER_RESPONSE",
    status: "DONE",
    created_at: new Date(1_700_000_000_000 + step * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    content: role === "user" ? `<USER_REQUEST>\n${text}\n</USER_REQUEST>` : text,
    ...(tool ? { tool_calls: [{ name: tool, args: { path: JSON.stringify("src/app.ts") } }] } : {}),
  });

  // 1) Exact blocked Gemini shape: 109 steps (<512 KiB), 72 tool-only + 37 prose.
  const geminiLines: string[] = [makeGeminiStep(0, "user", "Fix hibernated backlog search")];
  for (let i = 1; i <= 108; i++) {
    if (i % 3 === 0) geminiLines.push(makeGeminiStep(i, "assistant", `Gemini prose turn ${i}`));
    else geminiLines.push(makeGeminiStep(i, "assistant", "", "run_command"));
  }
  const geminiPath = join(home, "blocked-gemini-109.jsonl");
  const geminiBody = geminiLines.join("\n") + "\n";
  assert.ok(Buffer.byteLength(geminiBody) < 512 * 1024);
  writeFileSync(geminiPath, geminiBody);

  // 2) Prose-heavy >100-turn <512 KiB fixtures across Claude, Codex, Pi, and Gemini.
  const claudePath = join(home, "small-claude-115.jsonl");
  writeFileSync(
    claudePath,
    Array.from({ length: 115 }, (_, i) => JSON.stringify({
      type: i === 0 ? "user" : "assistant",
      uuid: `c-${i}`,
      timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      message: {
        role: i === 0 ? "user" : "assistant",
        content: i % 5 === 1 ? [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] : [{ type: "text", text: `claude-${i}` }],
      },
    })).join("\n") + "\n",
  );

  const codexPath = join(home, "small-codex-115.jsonl");
  writeFileSync(
    codexPath,
    [
      JSON.stringify({ timestamp: new Date(1_700_000_000_000).toISOString(), type: "session_meta", payload: { id: "codex-115", cwd: checkout } }),
      ...Array.from({ length: 115 }, (_, i) => JSON.stringify({
        timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        type: "event_msg",
        payload: { type: i === 0 ? "user_message" : "agent_message", message: `codex-${i}` },
      })),
    ].join("\n") + "\n",
  );

  const piPath = join(home, "small-pi-115.jsonl");
  writeFileSync(
    piPath,
    [
      JSON.stringify({ type: "session", id: "pi-115", cwd: checkout, timestamp: new Date(1_700_000_000_000).toISOString() }),
      ...Array.from({ length: 115 }, (_, i) => JSON.stringify({
        type: "message",
        id: `p-${i}`,
        parentId: i === 0 ? null : `p-${i - 1}`,
        timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        message: { role: i === 0 ? "user" : "assistant", content: [{ type: "text", text: `pi-${i}` }] },
      })),
    ].join("\n") + "\n",
  );

  const cases = [
    { agent: "gemini" as const, id: "sdk:gem-109", agentSessionId: "gem-109", path: geminiPath, expectLen: 37, expectTruncated: false, expectMiddle: false, first: "Fix hibernated backlog search", last: "Gemini prose turn 108" },
    { agent: "claude" as const, id: "sdk:claude-115", agentSessionId: "claude-115", path: claudePath, expectLen: 80, expectTruncated: true, expectMiddle: true, first: "claude-0", last: "claude-114" },
    { agent: "codex" as const, id: "sdk:codex-115", agentSessionId: "codex-115", path: codexPath, expectLen: 80, expectTruncated: true, expectMiddle: true, first: "codex-0", last: "codex-114" },
    { agent: "pi" as const, id: "sdk:pi-115", agentSessionId: "pi-115", path: piPath, expectLen: 80, expectTruncated: true, expectMiddle: true, first: "pi-0", last: "pi-114" },
  ];

  for (const c of cases) {
    const registry = new Registry();
    registry.registerSdkSession({
      id: c.id,
      agent: c.agent,
      name: c.id,
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(c.id, {
      kind: "bound",
      agentSessionId: c.agentSessionId,
      transcriptPath: c.path,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(c.id)!;
    const binding = { id: `binding-${c.id}`, sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;
    const captured = await readWorkflowContextRaw(registry, binding);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.equal(parsed.evidence.transcript.length, c.expectLen, `${c.agent} transcript length`);
    assert.ok(parsed.evidence.transcript.every((turn) => turn.content.trim().length > 0), `${c.agent} must retain only substantive turns`);
    assert.equal(parsed.evidence.transcriptTruncated, c.expectTruncated, `${c.agent} transcriptTruncated`);
    assert.equal(parsed.evidence.transcriptMiddleOmitted, c.expectMiddle, `${c.agent} transcriptMiddleOmitted`);
    assert.equal(parsed.evidence.transcript[0]?.content, c.first, `${c.agent} first turn`);
    assert.equal(parsed.evidence.transcript.at(-1)?.content, c.last, `${c.agent} last turn`);
  }
});

test("attributed workflow packets and recovery notes are excluded before counting 12 opening + 68 recent window slots in capture and live intent", async () => {
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections, recordInjection } = await import("../src/server/injections.ts");
  const checkout = join(home, "window-wf-slot-repo");
  seedGitRepo(checkout);
  const transcriptPath = join(home, "window-wf-slot-gemini.jsonl");
  const baseTs = 1_797_358_757_000;
  const iso = (i: number) => new Date(baseTs + i * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const packet1 = "Workflow review failed round 1. Fix it.";
  const packet2 = "Workflow review failed round 2. Fix it.";
  const recoveryNote = recoveryNoteText(
    { runId: "run-wf-slots", round: 8, choices: [{}] } as never,
    "Bug Fix Review",
  );
  const operatorReply = "Keep this operator reply at recent slot 1";

  const lines: string[] = [];
  let step = 0;
  // 12 opening turns (step-0..step-11)
  lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: "<USER_REQUEST>\nOpening ask\n</USER_REQUEST>" }));
  step += 1;
  for (; step < 12; step++) {
    lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Opening reply ${step}` }));
  }
  // 1 middle turn to be elided (step-12)
  lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: "Elided middle turn" }));
  step += 1;
  // Genuine operator reply at slot 1 of the 68 recent non-workflow turns (step-13)
  const replyStep = step;
  lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: `<USER_REQUEST>\n${operatorReply}\n</USER_REQUEST>` }));
  step += 1;
  // 67 remaining non-workflow turns PLUS 2 attributed workflow packets AND 1 unreceipted recovery note interleaved among them.
  let wfStep1 = -1;
  let wfStep2 = -1;
  for (let recentIdx = 0; recentIdx < 67; recentIdx++) {
    if (recentIdx === 20) {
      wfStep1 = step;
      lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: `<USER_REQUEST>\n${packet1}\n</USER_REQUEST>` }));
      step += 1;
    }
    if (recentIdx === 35) {
      lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }));
      step += 1;
    }
    if (recentIdx === 50) {
      wfStep2 = step;
      lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: `<USER_REQUEST>\n${packet2}\n</USER_REQUEST>` }));
      step += 1;
    }
    lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Recent turn ${recentIdx}` }));
    step += 1;
  }
  writeFileSync(transcriptPath, lines.join("\n") + "\n");

  const registry = new Registry();
  registry.registerSdkSession({
    id: "sdk:gem-wf-slots",
    agent: "gemini",
    name: "gem-wf-slots",
    cwd: checkout,
    gitRoot: checkout,
    repoRoot: checkout,
  });
  registry.applyDriverEvent("sdk:gem-wf-slots", {
    kind: "bound",
    agentSessionId: "gem-wf-slots",
    transcriptPath,
    modelId: null,
    pid: null,
  });
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
  const session = registry.getSession("sdk:gem-wf-slots")!;
  const fileId = sessionMessages(session)!.read.snapshot!(transcriptPath)!.fileId;
  const binding = { id: "binding-gem-wf-slots", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;
  const deliveries = [
    {
      payload: packet1,
      transcriptAnchor: null,
      transcriptPath,
      turn: { id: `step-${wfStep1}`, ts: baseTs + wfStep1 * 1000, fileId },
    },
    {
      payload: packet2,
      transcriptAnchor: null,
      transcriptPath,
      turn: { id: `step-${wfStep2}`, ts: baseTs + wfStep2 * 1000, fileId },
    },
  ];
  recordInjection(session.id, recoveryNote, "workflow");
  try {
    // Live intent windowing must exclude both workflow packets and the recovery note before counting 68 recent slots.
    const intent = readWorkflowIntentSnapshot(registry, binding, deliveries)!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", `step-${replyStep}`],
      "live intent must keep the operator reply at recent slot 1 and exclude workflow packets and recovery notes",
    );

    // Frozen capture windowing must keep all 80 non-workflow slots (12 head + 68 tail) including the operator reply.
    const captured = await readWorkflowContextRaw(registry, binding, [], deliveries);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.equal(parsed.evidence.transcript.length, 80, "12 opening + 68 recent non-workflow turns");
    assert.equal(parsed.evidence.transcriptTruncated, true);
    assert.equal(parsed.evidence.transcriptMiddleOmitted, true);
    assert.ok(
      parsed.evidence.transcript.some((t) => t.role === "user" && t.content === operatorReply),
      "frozen capture must preserve the operator reply instead of letting workflow packets or recovery notes consume its slot",
    );
    assert.ok(
      !parsed.evidence.transcript.some((t) => t.content === packet1 || t.content === packet2 || t.content === recoveryNote),
      "frozen capture must exclude both attributed workflow packets and the delivered recovery note",
    );
  } finally {
    forgetInjections(session.id);
  }
});

test("coexisting delivered recovery note and verbatim operator repeat exclude only the delivered note in live intent and frozen capture", async () => {
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections, recordInjection } = await import("../src/server/injections.ts");
  const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
  const checkout = join(home, "recovery-repeat-repo");
  seedGitRepo(checkout);
  const transcriptPath = join(home, "recovery-repeat-gemini.jsonl");
  const baseTs = 1_797_358_757_000;
  const iso = (i: number) => new Date(baseTs + i * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const recoveryNote = recoveryNoteText(
    { runId: "run-recovery-repeat", round: 10, choices: [{}] } as never,
    "Bug Fix Review",
  );

  // Opening ask (step-0), delivered recovery note (step-1), assistant response (step-2),
  // and a genuine verbatim operator repeat of the exact recovery-note words (step-3).
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: iso(0), content: "<USER_REQUEST>\nOpening ask\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: iso(1), content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(2), content: "Handled note" }),
      JSON.stringify({ step_index: 3, type: "USER_INPUT", status: "DONE", created_at: iso(3), content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }),
    ].join("\n") + "\n",
  );

  const registry = new Registry();
  registry.registerSdkSession({
    id: "sdk:gem-recovery-repeat",
    agent: "gemini",
    name: "gem-recovery-repeat",
    cwd: checkout,
    gitRoot: checkout,
    repoRoot: checkout,
  });
  registry.applyDriverEvent("sdk:gem-recovery-repeat", {
    kind: "bound",
    agentSessionId: "gem-recovery-repeat",
    transcriptPath,
    modelId: null,
    pid: null,
  });
  const session = registry.getSession("sdk:gem-recovery-repeat")!;
  const binding = { id: "binding-gem-recovery-repeat", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;

  // Record exactly ONE daemon delivery of the recovery note.
  recordInjection(session.id, recoveryNote, "workflow");
  try {
    const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-3"],
      "live intent must exclude the delivered recovery note (step-1) while preserving the verbatim operator repeat (step-3)",
    );

    const captured = await readWorkflowContextRaw(registry, binding, [], []);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.deepEqual(
      parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
      [
        { role: "user", content: "Opening ask" },
        { role: "assistant", content: "Handled note" },
        { role: "user", content: recoveryNote },
      ],
      "frozen capture must exclude the delivered recovery note and keep the operator's verbatim repeat",
    );
  } finally {
    forgetInjections(session.id);
  }
});

test("coexisting delivered recovery note in opening slice and verbatim operator repeat in recent slice preserve the repeat across >512 KiB split window", async () => {
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections, recordInjection } = await import("../src/server/injections.ts");
  const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
  const checkout = join(home, "recovery-repeat-large-repo");
  seedGitRepo(checkout);
  const transcriptPath = join(home, "recovery-repeat-large-gemini.jsonl");
  const baseTs = 1_797_358_757_000;
  const iso = (i: number) => new Date(baseTs + i * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const recoveryNote = recoveryNoteText(
    { runId: "run-recovery-repeat-large", round: 11, choices: [{}] } as never,
    "Bug Fix Review",
  );

  const lines: string[] = [];
  let step = 0;
  // Opening slice: opening ask (step-0), delivered recovery note (step-1), and 11 more opening turns.
  lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: "<USER_REQUEST>\nOpening ask\n</USER_REQUEST>" }));
  step += 1;
  lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }));
  step += 1;
  for (let h = 0; h < 11; h++) {
    lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Opening turn ${h}` }));
    step += 1;
  }
  // Bulky middle (>512 KiB) so window() reads head and tail as two separate slices.
  const bulk = "m".repeat(12 * 1024);
  for (let m = 0; m < 55; m++) {
    lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Middle ${m}: ${bulk}` }));
    step += 1;
  }
  // Recent slice: 67 assistant turns + 1 verbatim operator repeat of the recovery note.
  let repeatStep = -1;
  for (let r = 0; r < 67; r++) {
    if (r === 40) {
      repeatStep = step;
      lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }));
      step += 1;
    }
    lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Recent turn ${r}` }));
    step += 1;
  }
  const body = lines.join("\n") + "\n";
  assert.ok(Buffer.byteLength(body) > 512 * 1024, "fixture must exceed 512 KiB so head and tail are read separately");
  writeFileSync(transcriptPath, body);

  const registry = new Registry();
  registry.registerSdkSession({
    id: "sdk:gem-recovery-repeat-large",
    agent: "gemini",
    name: "gem-recovery-repeat-large",
    cwd: checkout,
    gitRoot: checkout,
    repoRoot: checkout,
  });
  registry.applyDriverEvent("sdk:gem-recovery-repeat-large", {
    kind: "bound",
    agentSessionId: "gem-recovery-repeat-large",
    transcriptPath,
    modelId: null,
    pid: null,
  });
  const session = registry.getSession("sdk:gem-recovery-repeat-large")!;
  const binding = { id: "binding-gem-recovery-repeat-large", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;

  // Record ONE daemon delivery of the recovery note (the opening slice's step-1).
  recordInjection(session.id, recoveryNote, "workflow");
  try {
    const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", `step-${repeatStep}`],
      "live intent across >512 KiB split window must drop opening step-1 and keep recent verbatim repeat",
    );

    const captured = await readWorkflowContextRaw(registry, binding, [], []);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.equal(parsed.evidence.transcript.length, 80, "12 opening + 68 recent turns (including verbatim repeat)");
    assert.equal(parsed.evidence.transcriptTruncated, true);
    assert.equal(parsed.evidence.transcriptMiddleOmitted, true);
    assert.equal(
      parsed.evidence.transcript.filter((t) => t.role === "user" && t.content === recoveryNote).length,
      1,
      "frozen capture across >512 KiB split window must drop only the delivered opening note and keep the recent repeat",
    );
    assert.equal(parsed.evidence.transcript[0]?.content, "Opening ask");
    assert.equal(parsed.evidence.transcript[1]?.content, "Opening turn 0", "opening step-1 recovery note must not occupy opening slot 2");
  } finally {
    forgetInjections(session.id);
  }
});

test("delivered recovery note in omitted middle preserves verbatim operator repeat in recent slice across both <=512 KiB and >512 KiB windows", async () => {
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections, recordInjection } = await import("../src/server/injections.ts");
  const { readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");

  for (const variant of [
    { name: "small-truncated", middleBulkBytes: 64, expectOver512KiB: false },
    { name: "large-split-unread-middle", middleBulkBytes: 12 * 1024, expectOver512KiB: true },
  ] as const) {
    const checkout = join(home, `recovery-middle-${variant.name}-repo`);
    seedGitRepo(checkout);
    const transcriptPath = join(home, `recovery-middle-${variant.name}-gemini.jsonl`);
    const baseTs = 1_797_358_757_000;
    const iso = (i: number) => new Date(baseTs + i * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const recoveryNote = recoveryNoteText(
      { runId: `run-recovery-middle-${variant.name}`, round: 13, choices: [{}] } as never,
      "Bug Fix Review",
    );

    const lines: string[] = [];
    let step = 0;
    // Opening slice: 12 opening turns (no recovery note in opening slice).
    lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: "<USER_REQUEST>\nOpening ask\n</USER_REQUEST>" }));
    step += 1;
    for (let h = 0; h < 11; h++) {
      lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Opening turn ${h}` }));
      step += 1;
    }
    // Omitted middle: 55 middle turns with the daemon-delivered recovery note placed in the middle.
    const bulk = "m".repeat(variant.middleBulkBytes);
    for (let m = 0; m < 55; m++) {
      if (m === 25) {
        lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }));
        step += 1;
      }
      lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Middle ${m}: ${bulk}` }));
      step += 1;
    }
    // Recent slice: 67 assistant turns + 1 genuine verbatim operator repeat of the recovery note.
    let repeatStep = -1;
    for (let r = 0; r < 67; r++) {
      if (r === 40) {
        repeatStep = step;
        lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }));
        step += 1;
      }
      lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Recent turn ${r}` }));
      step += 1;
    }
    const body = lines.join("\n") + "\n";
    if (variant.expectOver512KiB) {
      assert.ok(Buffer.byteLength(body) > 512 * 1024, `${variant.name} must exceed 512 KiB so middle is unread`);
    } else {
      assert.ok(Buffer.byteLength(body) <= 512 * 1024, `${variant.name} must stay <=512 KiB`);
    }
    writeFileSync(transcriptPath, body);

    const registry = new Registry();
    const sessionId = `sdk:gem-recovery-middle-${variant.name}`;
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: `gem-recovery-middle-${variant.name}`,
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: `gem-recovery-middle-${variant.name}`,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(sessionId)!;
    const binding = { id: `binding-${variant.name}`, sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;

    recordInjection(session.id, recoveryNote, "workflow");
    try {
      const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
      assert.deepEqual(
        intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", `step-${repeatStep}`],
        `${variant.name}: live intent must preserve the recent operator repeat step-${repeatStep} when the delivered note fell in the omitted middle`,
      );

      const captured = await readWorkflowContextRaw(registry, binding, [], []);
      const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
      assert.equal(parsed.evidence.transcript.length, 80, `${variant.name}: 12 opening + 68 recent turns`);
      assert.equal(parsed.evidence.transcriptTruncated, true);
      assert.equal(parsed.evidence.transcriptMiddleOmitted, true);
      assert.equal(
        parsed.evidence.transcript.filter((t) => t.role === "user" && t.content === recoveryNote).length,
        1,
        `${variant.name}: frozen capture must retain the operator's verbatim repeat in the recent slice`,
      );
      assert.equal(
        parsed.evidence.transcript.find((t) => t.role === "user" && t.content === recoveryNote)?.timestamp,
        baseTs + repeatStep * 1000,
        `${variant.name}: retained recovery-note turn must be the recent operator repeat at step-${repeatStep}`,
      );
    } finally {
      forgetInjections(session.id);
    }
  }
});

test("turn-level recovery-note evidence excludes daemon delivery even when operator typed identical words before delivery", async () => {
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections, recordInjection } = await import("../src/server/injections.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const { readWorkflowIntentSnapshot, clearResolvedPendingTurnCache } = await import("../src/server/workflows/context.ts");
  const checkout = join(home, "recovery-before-delivery-repo");
  seedGitRepo(checkout);
  const transcriptPath = join(home, "recovery-before-delivery-gemini.jsonl");
  const baseTs = 1_797_358_757_000;
  const iso = (i: number) => new Date(baseTs + i * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const recoveryNote = recoveryNoteText(
    { runId: "run-recovery-before-delivery", round: 14, choices: [{}] } as never,
    "Bug Fix Review",
  );

  // Operator types the exact recovery-note words FIRST (step-1), before the daemon delivers its
  // own recovery note later at step-3.
  const prefixLines = [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: iso(0), content: "<USER_REQUEST>\nOpening ask\n</USER_REQUEST>" }),
    JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: iso(1), content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }),
    JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(2), content: "Acknowledged operator note" }),
  ].join("\n") + "\n";
  writeFileSync(transcriptPath, prefixLines);

  const registry = new Registry();
  const sessionId = "sdk:gem-recovery-before-delivery";
  registry.registerSdkSession({
    id: sessionId,
    agent: "gemini",
    name: "gem-recovery-before-delivery",
    cwd: checkout,
    gitRoot: checkout,
    repoRoot: checkout,
  });
  registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: "gem-recovery-before-delivery",
    transcriptPath,
    modelId: null,
    pid: null,
  });
  const session = registry.getSession(sessionId)!;
  const binding = { id: "binding-recovery-before-delivery", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;
  const beforeDeliverySnap = sessionMessages(session)!.read.snapshot!(transcriptPath)!;

  // Daemon now delivers the recovery note at step-3 with its pre-delivery transcript boundary.
  const daemonLine = JSON.stringify({
    step_index: 3,
    type: "USER_INPUT",
    status: "DONE",
    created_at: iso(5),
    content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>`,
  }) + "\n";
  writeFileSync(transcriptPath, prefixLines + daemonLine);

  clearResolvedPendingTurnCache();
  recordInjection(session.id, recoveryNote, "workflow", {
    transcriptPath,
    fileId: beforeDeliverySnap.fileId,
    offset: beforeDeliverySnap.size,
    minTs: baseTs + 5 * 1000,
  });
  try {
    const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-1"],
      "live intent must preserve the operator's earlier copy (step-1) and exclude the daemon's later delivery (step-3)",
    );

    const captured = await readWorkflowContextRaw(registry, binding, [], []);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.deepEqual(
      parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content, timestamp: t.timestamp })),
      [
        { role: "user", content: "Opening ask", timestamp: baseTs },
        { role: "user", content: recoveryNote, timestamp: baseTs + 1000 },
        { role: "assistant", content: "Acknowledged operator note", timestamp: baseTs + 2000 },
      ],
      "frozen capture must preserve the operator's earlier copy (step-1) and exclude daemon delivery step-3",
    );
  } finally {
    forgetInjections(session.id);
    clearResolvedPendingTurnCache();
  }
});

test("turn-level recovery-note evidence excludes a delivered recovery note in the recent slice of a >512 KiB split window before counting slots while preserving an identical operator reply", async () => {
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const { readWorkflowIntentSnapshot, clearResolvedPendingTurnCache } = await import("../src/server/workflows/context.ts");
  const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
  const checkout = join(home, "recovery-split-recent-repo");
  seedGitRepo(checkout);
  const transcriptPath = join(home, "recovery-split-recent-gemini.jsonl");
  const baseTs = Date.now() - 200_000;
  const iso = (i: number) => new Date(Math.floor((baseTs + i * 1000) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const recoveryNote = recoveryNoteText(
    { runId: "run-recovery-split-recent", round: 14, choices: [{}] } as never,
    "Bug Fix Review",
  );
  const slotOneReply = "Keep this operator reply at recent slot 1 across >512 KiB split window";

  const lines: string[] = [];
  let step = 0;
  // 12 opening turns (step-0..step-11)
  lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: "<USER_REQUEST>\nOpening ask\n</USER_REQUEST>" }));
  step += 1;
  for (let h = 0; h < 11; h++) {
    lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Opening turn ${h}` }));
    step += 1;
  }
  // Bulky unread middle (>512 KiB)
  const bulk = "m".repeat(12 * 1024);
  for (let m = 0; m < 55; m++) {
    lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Middle ${m}: ${bulk}` }));
    step += 1;
  }
  // Recent slice: slot 1 operator reply + 66 assistant turns + 1 daemon-delivered recovery note +
  // 1 verbatim operator repeat of that exact recovery note (68 genuine recent turns total).
  const replyStep = step;
  lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: iso(step), content: `<USER_REQUEST>\n${slotOneReply}\n</USER_REQUEST>` }));
  step += 1;
  for (let r = 0; r < 40; r++) {
    lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(step), content: `Recent turn ${r}` }));
    step += 1;
  }
  const beforeDeliveryBody = lines.join("\n") + "\n";
  writeFileSync(transcriptPath, beforeDeliveryBody);

  const registry = new Registry();
  const sessionId = "sdk:gem-recovery-split-recent";
  registry.registerSdkSession({
    id: sessionId,
    agent: "gemini",
    name: "gem-recovery-split-recent",
    cwd: checkout,
    gitRoot: checkout,
    repoRoot: checkout,
  });
  registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: "gem-recovery-split-recent",
    transcriptPath,
    modelId: null,
    pid: null,
  });
  const session = registry.getSession(sessionId)!;
  const binding = { id: "binding-recovery-split-recent", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;

  // Deliver the recovery note through the real PendingTurnManager.submitWorkflowRecoveryNote path
  // (verifying production Gemini turnLifecycle captures the pre-delivery boundary automatically).
  let deliveredNoteStep = -1;
  let deliveredNoteTs = 0;
  let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
  let drainDone!: () => void;
  const drained = new Promise<void>((resolve) => {
    drainDone = resolve;
  });
  const outbox = new PendingTurnManager(
    registry,
    {
      sendWhenIdle: async (_id, turn, beforeSend) => {
        assert.equal(beforeSend?.(), null);
        capturedLifecycle = turn.turnLifecycle;
        assert.ok(capturedLifecycle?.beforeStart && capturedLifecycle?.onSettled, "Gemini recovery note must arm turnLifecycle");
        capturedLifecycle.beforeStart();
        deliveredNoteStep = step;
        deliveredNoteTs = Math.floor(Date.now() / 1000) * 1000;
        const noteIso = new Date(deliveredNoteTs).toISOString().replace(/\.\d{3}Z$/, "Z");
        lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: noteIso, content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }));
        step += 1;
        writeFileSync(transcriptPath, lines.join("\n") + "\n");
        capturedLifecycle.onSettled("accepted", true);
        capturedLifecycle.onSettled("finished", true);
        setImmediate(drainDone);
        return "started";
      },
      send: async () => "started",
      interruptForDelivery: async () => {},
    },
    {
      idleSettleMs: 0,
      messagesFor: (s) => sessionMessages(s),
    },
  );
  clearResolvedPendingTurnCache();
  outbox.start();
  registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
  try {
    const queued = outbox.submitWorkflowRecoveryNote(session.id, recoveryNote);
    assert.equal(queued.ok, true);
    await drained;
    // Wait one tick for deliveryConfirmation -> confirmReservedInjection to finish.
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Append verbatim operator repeat AFTER the daemon's note (with distinct timestamp), plus remaining 26 assistant turns.
    const repeatStep = step;
    const repeatTs = deliveredNoteTs + 2_000;
    const repeatIso = new Date(repeatTs).toISOString().replace(/\.\d{3}Z$/, "Z");
    lines.push(JSON.stringify({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: repeatIso, content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }));
    step += 1;
    for (let r = 40; r < 66; r++) {
      const turnIso = new Date(repeatTs + (r - 39) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      lines.push(JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: turnIso, content: `Recent turn ${r}` }));
      step += 1;
    }
    const fullBody = lines.join("\n") + "\n";
    assert.ok(Buffer.byteLength(fullBody) > 512 * 1024, "fixture must exceed 512 KiB so head and tail are split across an unread middle");
    writeFileSync(transcriptPath, fullBody);

    const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", `step-${replyStep}`, `step-${repeatStep}`],
      "live intent must exclude the delivered recovery note in the recent slice before counting slots, keeping slot-1 reply and the verbatim operator repeat",
    );

    const captured = await readWorkflowContextRaw(registry, binding, [], []);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.equal(parsed.evidence.transcript.length, 80, "12 opening + 68 recent non-workflow turns");
    assert.equal(parsed.evidence.transcriptTruncated, true);
    assert.equal(parsed.evidence.transcriptMiddleOmitted, true);
    assert.ok(
      parsed.evidence.transcript.some((t) => t.role === "user" && t.content === slotOneReply),
      "frozen capture must keep the slot-1 operator reply instead of letting the recent recovery note displace it",
    );
    const matchingRecoveryTurns = parsed.evidence.transcript.filter((t) => t.role === "user" && t.content === recoveryNote);
    assert.equal(matchingRecoveryTurns.length, 1, "frozen capture must drop only the daemon's delivered recovery note and keep the operator's identical reply");
    assert.equal(
      matchingRecoveryTurns[0]?.timestamp,
      repeatTs,
      `retained copy must be operator step-${repeatStep}, not daemon step-${deliveredNoteStep}`,
    );
  } finally {
    outbox.stop();
    forgetInjections(session.id);
    clearResolvedPendingTurnCache();
  }
});

test("PendingTurnManager Gemini recovery-note dispatch honors priorSameFingerprint when an earlier identical operator prompt flushes after dispatch in the same second", async () => {
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const { readWorkflowIntentSnapshot, clearResolvedPendingTurnCache } = await import("../src/server/workflows/context.ts");
  const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
  const checkout = join(home, "recovery-late-operator-flush-repo");
  seedGitRepo(checkout);
  const transcriptPath = join(home, "recovery-late-operator-flush-gemini.jsonl");
  const openingTs = Math.floor((Date.now() - 10_000) / 1000) * 1000;
  const openingIso = new Date(openingTs).toISOString().replace(/\.\d{3}Z$/, "Z");
  const recoveryNote = recoveryNoteText(
    { runId: "run-recovery-late-flush", round: 15, choices: [{}] } as never,
    "Bug Fix Review",
  );

  const lines: string[] = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: openingIso,
      content: "<USER_REQUEST>\nOpening ask\n</USER_REQUEST>",
    }),
  ];
  writeFileSync(transcriptPath, lines.join("\n") + "\n");

  const registry = new Registry();
  const sessionId = "sdk:gem-recovery-late-flush";
  registry.registerSdkSession({
    id: sessionId,
    agent: "gemini",
    name: "gem-recovery-late-flush",
    cwd: checkout,
    gitRoot: checkout,
    repoRoot: checkout,
  });
  registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: "gem-recovery-late-flush",
    transcriptPath,
    modelId: null,
    pid: null,
  });
  const session = registry.getSession(sessionId)!;
  const binding = { id: "binding-recovery-late-flush", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;
  const baselineSnap = sessionMessages(session)!.read.snapshot!(transcriptPath)!;

  let drainDone!: () => void;
  const drained = new Promise<void>((resolve) => {
    drainDone = resolve;
  });
  const outbox = new PendingTurnManager(
    registry,
    {
      sendWhenIdle: async (_id, turn, beforeSend) => {
        assert.equal(beforeSend?.(), null);
        assert.ok(turn.turnLifecycle?.beforeStart && turn.turnLifecycle?.onSettled);
        // Earlier identical operator prompt already ran in this ACP session and is STILL buffered
        // when the daemon's recovery note dispatches (priorSameFingerprint: 1).
        turn.turnLifecycle.beforeStart({
          priorSameFingerprint: 1,
          priorStartOffset: baselineSnap.size,
          priorStartFileId: baselineSnap.fileId,
        });
        // Now BOTH records flush AFTER recovery-note dispatch in the SAME whole second:
        // step-1 (earlier operator prompt), step-2 (assistant reply), step-3 (daemon recovery note), step-4 (assistant reply).
        const sameSecTs = Math.floor(Date.now() / 1000) * 1000;
        const sameSecIso = new Date(sameSecTs).toISOString().replace(/\.\d{3}Z$/, "Z");
        lines.push(
          JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: sameSecIso, content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: sameSecIso, content: "Handled operator note" }),
          JSON.stringify({ step_index: 3, type: "USER_INPUT", status: "DONE", created_at: sameSecIso, content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }),
          JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", created_at: sameSecIso, content: "Handled daemon recovery note" }),
        );
        writeFileSync(transcriptPath, lines.join("\n") + "\n");
        turn.turnLifecycle.onSettled("accepted", true);
        turn.turnLifecycle.onSettled("finished", true);
        setImmediate(drainDone);
        return "started";
      },
      send: async () => "started",
      interruptForDelivery: async () => {},
    },
    {
      idleSettleMs: 0,
      messagesFor: (s) => sessionMessages(s),
    },
  );
  clearResolvedPendingTurnCache();
  outbox.start();
  registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
  try {
    const queued = outbox.submitWorkflowRecoveryNote(session.id, recoveryNote);
    assert.equal(queued.ok, true);
    await drained;
    await new Promise<void>((resolve) => setImmediate(resolve));

    const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-0", "step-1"],
      "live intent must preserve the late-flushed earlier operator turn (step-1) and exclude the daemon recovery note (step-3)",
    );

    const captured = await readWorkflowContextRaw(registry, binding, [], []);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.deepEqual(
      parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
      [
        { role: "user", content: "Opening ask" },
        { role: "user", content: recoveryNote },
        { role: "assistant", content: "Handled operator note" },
        { role: "assistant", content: "Handled daemon recovery note" },
      ],
      "frozen capture must preserve the operator turn before 'Handled operator note' and exclude the daemon note after it",
    );
  } finally {
    outbox.stop();
    forgetInjections(session.id);
    clearResolvedPendingTurnCache();
  }
});

test("PendingTurnManager queued Gemini recovery note creating transcript after dispatch persists attribution across daemon restart", async () => {
  const { existsSync } = await import("node:fs");
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const { readWorkflowIntentSnapshot, clearResolvedPendingTurnCache } = await import("../src/server/workflows/context.ts");
  const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
  const checkout = join(home, "recovery-missing-file-restart-repo");
  seedGitRepo(checkout);
  const transcriptPath = join(home, "recovery-missing-file-restart-gemini.jsonl");
  rmSync(transcriptPath, { force: true });
  assert.equal(existsSync(transcriptPath), false, "transcript must not exist before dispatch");
  const recoveryNote = recoveryNoteText(
    { runId: "run-recovery-missing-restart", round: 2, choices: [{}] } as never,
    "Bug Fix Review",
  );

  const registry = new Registry();
  const sessionId = "sdk:gem-recovery-missing-restart";
  registry.registerSdkSession({
    id: sessionId,
    agent: "gemini",
    name: "gem-recovery-missing-restart",
    cwd: checkout,
    gitRoot: checkout,
    repoRoot: checkout,
  });
  registry.applyDriverEvent(sessionId, {
    kind: "bound",
    agentSessionId: "gem-recovery-missing-restart",
    transcriptPath,
    modelId: null,
    pid: null,
  });
  const session = registry.getSession(sessionId)!;
  const binding = { id: "binding-recovery-missing-restart", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;

  let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
  let drainDone!: () => void;
  const drained = new Promise<void>((resolve) => {
    drainDone = resolve;
  });
  const outbox = new PendingTurnManager(
    registry,
    {
      sendWhenIdle: async (_id, turn, beforeSend) => {
        assert.equal(beforeSend?.(), null);
        capturedLifecycle = turn.turnLifecycle;
        assert.ok(capturedLifecycle?.beforeStart && capturedLifecycle?.onSettled);
        // Dispatch begins while the transcript file STILL does not exist on disk.
        assert.equal(existsSync(transcriptPath), false);
        capturedLifecycle.beforeStart({
          priorSameFingerprint: 0,
          priorStartOffset: 0,
          priorStartFileId: null,
        });
        setImmediate(drainDone);
        return "started";
      },
      send: async () => "queued",
      interruptForDelivery: async () => {},
    },
    { idleSettleMs: 0, messagesFor: (s) => sessionMessages(s) },
  );
  clearResolvedPendingTurnCache();
  outbox.start();
  registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
  try {
    assert.equal(outbox.submitWorkflowRecoveryNote(session.id, recoveryNote).ok, true);
    await drained;
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Accepted recovery note creates the transcript file on disk with step-0 AFTER dispatch returned.
    assert.equal(existsSync(transcriptPath), false);
    const createTs = Math.floor(Date.now() / 1000) * 1000;
    const createIso = new Date(createTs).toISOString().replace(/\.\d{3}Z$/, "Z");
    const lines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: createIso, content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: createIso, content: "Handled daemon recovery note" }),
    ];
    writeFileSync(transcriptPath, lines.join("\n") + "\n");
    capturedLifecycle!.onSettled!("accepted", true);
    capturedLifecycle!.onSettled!("finished", true);

    // Later identical operator turn arrives at step-2.
    const repeatIso = new Date(createTs + 2_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    lines.push(
      JSON.stringify({ step_index: 2, type: "USER_INPUT", status: "DONE", created_at: repeatIso, content: `<USER_REQUEST>\n${recoveryNote}\n</USER_REQUEST>` }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: repeatIso, content: "Handled operator repeat" }),
    );
    writeFileSync(transcriptPath, lines.join("\n") + "\n");

    // Simulate a full daemon restart: wipe all in-memory injection state and pending-turn caches.
    forgetInjections(session.id);
    clearResolvedPendingTurnCache();

    const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
    assert.deepEqual(
      intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-2"],
      "after daemon restart, live intent must exclude the daemon recovery note (step-0) and preserve operator repeat (step-2)",
    );

    const captured = await readWorkflowContextRaw(registry, binding, [], []);
    const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
    assert.deepEqual(
      parsed.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
      ["step-2"],
      "after daemon restart, frozen humanDecisions must exclude step-0 and preserve step-2",
    );
    assert.deepEqual(
      parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
      [
        { role: "assistant", content: "Handled daemon recovery note" },
        { role: "user", content: recoveryNote },
        { role: "assistant", content: "Handled operator repeat" },
      ],
      "after daemon restart, frozen evidence.transcript must exclude step-0 and keep operator repeat step-2",
    );
  } finally {
    outbox.stop();
    forgetInjections(session.id);
    clearResolvedPendingTurnCache();
  }
});

test("recovery-note provenance matches SDK capabilities across Claude SDK, Pi SDK, and terminal sessions", async () => {
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections, recoveryNoteEvidenceFor } = await import("../src/server/injections.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const { readWorkflowIntentSnapshot, clearResolvedPendingTurnCache } = await import("../src/server/workflows/context.ts");
  const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
  const checkout = join(home, "non-gemini-recovery-repo");
  seedGitRepo(checkout);
  const baseTs = Date.now() - 120_000;
  const iso = (i: number) => new Date(baseTs + i * 1000).toISOString();
  const recoveryNote = recoveryNoteText(
    { runId: "run-non-gemini-recovery", round: 17, choices: [{}] } as never,
    "Bug Fix Review",
  );

  // 1) Claude SDK (clientMessageIds: true) on a >512 KiB transcript: must NOT assign
  //    clientMessageId or turnLifecycle, must NOT record turn-level recovery evidence, and must
  //    still exclude the delivered recovery note in live intent and frozen capture.
  {
    const transcriptPath = join(home, "non-gemini-recovery-claude-sdk.jsonl");
    const lines: string[] = [
      JSON.stringify({
        type: "user",
        uuid: "c-0",
        timestamp: iso(0),
        message: { role: "user", content: [{ type: "text", text: "Claude opening ask" }] },
      }),
    ];
    let idx = 1;
    // 11 small opening turns so opening slice fits comfortably in aggregate budget.
    for (let h = 0; h < 11; h++) {
      lines.push(JSON.stringify({
        type: "assistant",
        uuid: `c-${idx}`,
        timestamp: iso(idx),
        message: { role: "assistant", content: [{ type: "text", text: `Claude opening ${h}` }] },
      }));
      idx += 1;
    }
    // Bulky unread middle (>512 KiB) elided by the 12+68 split window.
    const bulk = "c".repeat(12 * 1024);
    for (let m = 0; m < 55; m++) {
      lines.push(JSON.stringify({
        type: "assistant",
        uuid: `c-${idx}`,
        timestamp: iso(idx),
        message: { role: "assistant", content: [{ type: "text", text: `Claude middle ${m}: ${bulk}` }] },
      }));
      idx += 1;
    }
    // 67 small recent turns before the recovery note lands in the recent slice.
    for (let r = 0; r < 67; r++) {
      lines.push(JSON.stringify({
        type: "assistant",
        uuid: `c-${idx}`,
        timestamp: iso(idx),
        message: { role: "assistant", content: [{ type: "text", text: `Claude recent ${r}` }] },
      }));
      idx += 1;
    }
    writeFileSync(transcriptPath, lines.join("\n") + "\n");

    const registry = new Registry();
    const sessionId = "sdk:claude-non-gemini-recovery";
    registry.registerSdkSession({
      id: sessionId,
      agent: "claude",
      name: "claude-non-gemini-recovery",
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: "claude-non-gemini-recovery",
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(sessionId)!;
    const binding = { id: "binding-claude-non-gemini-recovery", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;

    let seenTurn: import("../src/server/harness/types.ts").SdkTurn | undefined;
    let drainDone!: () => void;
    const drained = new Promise<void>((resolve) => {
      drainDone = resolve;
    });
    const outbox = new PendingTurnManager(
      registry,
      {
        sendWhenIdle: async (_id, turn, beforeSend) => {
          assert.equal(beforeSend?.(), null);
          seenTurn = turn;
          lines.push(
            JSON.stringify({
              type: "user",
              uuid: "c-note",
              timestamp: iso(idx),
              message: { role: "user", content: [{ type: "text", text: recoveryNote }] },
            }),
            JSON.stringify({
              type: "assistant",
              uuid: "c-after",
              timestamp: iso(idx + 1),
              message: { role: "assistant", content: [{ type: "text", text: "Claude handled recovery note" }] },
            }),
          );
          const fullBody = lines.join("\n") + "\n";
          assert.ok(Buffer.byteLength(fullBody) > 512 * 1024, "Claude fixture exercises >512 KiB split window too");
          writeFileSync(transcriptPath, fullBody);
          setImmediate(drainDone);
          return "started";
        },
        send: async () => "started",
        interruptForDelivery: async () => {},
      },
      { idleSettleMs: 0, messagesFor: (s) => sessionMessages(s) },
    );
    clearResolvedPendingTurnCache();
    outbox.start();
    registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
    try {
      assert.equal(outbox.submitWorkflowRecoveryNote(session.id, recoveryNote).ok, true);
      await drained;
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.equal(seenTurn?.clientMessageId, undefined, "Claude SDK recovery note must not be assigned a new clientMessageId");
      assert.equal(seenTurn?.turnLifecycle, undefined, "Claude SDK recovery note must not arm Gemini turnLifecycle");
      assert.deepEqual(recoveryNoteEvidenceFor(session.id), [], "Claude SDK recovery note must not record turn-level recovery evidence");

      const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
      assert.deepEqual(
        intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["c-0"],
        "Claude SDK live intent must still exclude the delivered recovery note via existing attribution",
      );
      const captured = await readWorkflowContextRaw(registry, binding, [], []);
      const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
      assert.equal(
        parsed.evidence.transcript.some((t) => t.content === recoveryNote),
        false,
        "Claude SDK frozen capture must still exclude the delivered recovery note",
      );
      assert.equal(parsed.evidence.transcript[0]?.content, "Claude opening ask");
      assert.equal(parsed.evidence.transcript.at(-1)?.content, "Claude handled recovery note");
    } finally {
      outbox.stop();
      forgetInjections(session.id);
      clearResolvedPendingTurnCache();
    }
  }

  // 2) Pi SDK (confirmStartedTranscriptTurn: true, no clientMessageIds): arms turnLifecycle,
  //    records durable turn-level recovery evidence across daemon restart, excludes only the
  //    daemon recovery note, and preserves a later verbatim human repeat.
  {
    const transcriptPath = join(home, "non-gemini-recovery-pi-sdk.jsonl");
    const lines: string[] = [
      JSON.stringify({ type: "session", id: "pi-non-gemini-recovery", cwd: checkout, timestamp: iso(0) }),
      JSON.stringify({
        type: "message",
        id: "p-0",
        parentId: null,
        timestamp: iso(0),
        message: { role: "user", content: [{ type: "text", text: "Pi opening ask" }] },
      }),
    ];
    writeFileSync(transcriptPath, lines.join("\n") + "\n");

    const registry = new Registry();
    const sessionId = "sdk:pi-non-gemini-recovery";
    registry.registerSdkSession({
      id: sessionId,
      agent: "pi",
      name: "pi-non-gemini-recovery",
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: "pi-non-gemini-recovery",
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(sessionId)!;
    const binding = { id: "binding-pi-non-gemini-recovery", sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;

    let seenTurn: import("../src/server/harness/types.ts").SdkTurn | undefined;
    let drainDone!: () => void;
    const drained = new Promise<void>((resolve) => {
      drainDone = resolve;
    });
    const outbox = new PendingTurnManager(
      registry,
      {
        sendWhenIdle: async (_id, turn, beforeSend) => {
          assert.equal(beforeSend?.(), null);
          seenTurn = turn;
          turn.turnLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
          const nowIso = new Date().toISOString();
          lines.push(
            JSON.stringify({
              type: "message",
              id: "p-note",
              parentId: "p-0",
              timestamp: nowIso,
              message: { role: "user", content: [{ type: "text", text: recoveryNote }] },
            }),
            JSON.stringify({
              type: "message",
              id: "p-after",
              parentId: "p-note",
              timestamp: nowIso,
              message: { role: "assistant", content: [{ type: "text", text: "Pi handled recovery note" }] },
            }),
          );
          writeFileSync(transcriptPath, lines.join("\n") + "\n");
          turn.turnLifecycle?.onSettled?.("accepted", true);
          turn.turnLifecycle?.onSettled?.("finished", true);
          setImmediate(drainDone);
          return "started";
        },
        send: async () => "started",
        interruptForDelivery: async () => {},
      },
      { idleSettleMs: 0, messagesFor: (s) => sessionMessages(s) },
    );
    clearResolvedPendingTurnCache();
    outbox.start();
    registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
    try {
      assert.equal(outbox.submitWorkflowRecoveryNote(session.id, recoveryNote).ok, true);
      await drained;
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.equal(seenTurn?.clientMessageId, undefined, "Pi SDK recovery note must not set clientMessageId");
      assert.ok(seenTurn?.turnLifecycle?.beforeStart && seenTurn?.turnLifecycle?.onSettled, "Pi SDK recovery note must arm turnLifecycle");
      assert.equal(recoveryNoteEvidenceFor(session.id).length, 1, "Pi SDK recovery note must record turn-level recovery evidence");

      // Append a later verbatim human repeat and clear in-memory injections to simulate restart.
      const repeatIso = new Date(Date.now() + 1_000).toISOString();
      lines.push(
        JSON.stringify({
          type: "message",
          id: "p-repeat",
          parentId: "p-after",
          timestamp: repeatIso,
          message: { role: "user", content: [{ type: "text", text: recoveryNote }] },
        }),
        JSON.stringify({
          type: "message",
          id: "p-repeat-after",
          parentId: "p-repeat",
          timestamp: repeatIso,
          message: { role: "assistant", content: [{ type: "text", text: "Pi handled human repeat" }] },
        }),
      );
      writeFileSync(transcriptPath, lines.join("\n") + "\n");
      forgetInjections(session.id);
      clearResolvedPendingTurnCache();

      const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
      assert.deepEqual(
        intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["p-0", "p-repeat"],
        "Pi SDK live intent must exclude the daemon recovery note and preserve a later verbatim human repeat after restart",
      );
      const captured = await readWorkflowContextRaw(registry, binding, [], []);
      const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
      assert.deepEqual(
        parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
        [
          { role: "user", content: "Pi opening ask" },
          { role: "assistant", content: "Pi handled recovery note" },
          { role: "user", content: recoveryNote },
          { role: "assistant", content: "Pi handled human repeat" },
        ],
        "Pi SDK frozen capture must exclude only the daemon recovery note and preserve the later human repeat",
      );
    } finally {
      outbox.stop();
      forgetInjections(session.id);
      clearResolvedPendingTurnCache();
    }
  }

  // 3) Terminal session (non-Gemini): must NOT record a terminal transcript boundary anchor,
  //    and retains existing text-keyed attribution.
  {
    const transcriptPath = join(home, "non-gemini-recovery-terminal.jsonl");
    const lines: string[] = [
      JSON.stringify({
        type: "user",
        uuid: "t-0",
        timestamp: iso(0),
        message: { role: "user", content: [{ type: "text", text: "Terminal opening ask" }] },
      }),
    ];
    writeFileSync(transcriptPath, lines.join("\n") + "\n");

    const registry = new Registry();
    const syntheticId = "term-non-gemini-recovery";
    registry.applyDiscovery([{
      syntheticId,
      agent: "claude",
      name: "term-non-gemini-recovery",
      nameSource: "process",
      cwd: checkout,
      gitRoot: checkout,
      gitBranch: "main",
      repoRoot: checkout,
      pid: 42424,
      tty: "ttys-non-gemini-recovery",
      terminals: [{
        kind: "multiplexer",
        backend: "tmux",
        session: "sess",
        windowIndex: 0,
        paneId: "%99",
        sessionName: "sess",
        windowName: "sess",
      }],
      startedAt: 1,
      transcriptPath,
    }]);

    let drainDone!: () => void;
    const drained = new Promise<void>((resolve) => {
      drainDone = resolve;
    });
    const outbox = new PendingTurnManager(
      registry,
      {
        sendWhenIdle: async () => "started",
        send: async () => "started",
        interruptForDelivery: async () => {},
      },
      {
        idleSettleMs: 0,
        messagesFor: (s) => sessionMessages(s),
        inject: async (_s, _text, _opts, beforeWrite) => {
          assert.equal(beforeWrite?.(), null);
          lines.push(
            JSON.stringify({
              type: "user",
              uuid: "t-note",
              timestamp: iso(1),
              message: { role: "user", content: [{ type: "text", text: recoveryNote }] },
            }),
            JSON.stringify({
              type: "assistant",
              uuid: "t-after",
              timestamp: iso(2),
              message: { role: "assistant", content: [{ type: "text", text: "Terminal handled recovery note" }] },
            }),
          );
          writeFileSync(transcriptPath, lines.join("\n") + "\n");
          setImmediate(drainDone);
          return { ok: true, pasted: true, submitVerified: true };
        },
      },
    );
    clearResolvedPendingTurnCache();
    outbox.start();
    registry.applyHook({
      agent: "claude",
      event: "Stop",
      sessionId: syntheticId,
      cwd: checkout,
      transcriptPath,
      env: { tmuxPane: "%99" },
    });
    const boundSession = registry.getSession(syntheticId)!;
    const boundBinding = { id: "binding-term-non-gemini-recovery", sessionId: boundSession.id, noteKey: noteKeyFor(boundSession) } as WorkflowBinding;
    try {
      assert.equal(outbox.submitWorkflowRecoveryNote(boundSession.id, recoveryNote).ok, true);
      await drained;
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.deepEqual(
        recoveryNoteEvidenceFor(boundSession.id),
        [],
        "terminal recovery-note delivery must not record a new transcript boundary anchor",
      );

      const intent = readWorkflowIntentSnapshot(registry, boundBinding, [])!;
      assert.deepEqual(
        intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["t-0"],
        "terminal live intent must retain existing recovery-note attribution",
      );
      const captured = await readWorkflowContextRaw(registry, boundBinding, [], []);
      const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
      assert.deepEqual(
        parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
        [
          { role: "user", content: "Terminal opening ask" },
          { role: "assistant", content: "Terminal handled recovery note" },
        ],
        "terminal frozen capture must retain existing recovery-note attribution",
      );
    } finally {
      outbox.stop();
      forgetInjections(boundSession.id);
      clearResolvedPendingTurnCache();
    }
  }
});

test("identical-text recovery-note pair (operator text before daemon delivery) matches capability attribution in live intent and frozen capture", async () => {
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { forgetInjections, recoveryNoteEvidenceFor } = await import("../src/server/injections.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");
  const {
    attributeWorkflowContextTranscript,
    clearResolvedPendingTurnCache,
    humanTranscriptDecisions,
    readWorkflowIntentSnapshot,
  } = await import("../src/server/workflows/context.ts");
  const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
  const checkout = join(home, "non-gemini-identical-pair-repo");
  seedGitRepo(checkout);
  const baseTs = Date.now() - 60_000;
  const iso = (i: number) => new Date(baseTs + i * 1000).toISOString();
  const recoveryNote = recoveryNoteText(
    { runId: "run-non-gemini-identical-pair", round: 18, choices: [{}] } as never,
    "Bug Fix Review",
  );

  for (const agent of ["claude", "pi"] as const) {
    const transcriptPath = join(home, `non-gemini-identical-pair-${agent}.jsonl`);
    const lines: string[] = agent === "claude"
      ? [
          JSON.stringify({
            type: "user",
            uuid: `${agent}-0`,
            timestamp: iso(0),
            message: { role: "user", content: [{ type: "text", text: `${agent} opening ask` }] },
          }),
          // Operator types the exact recovery-note words FIRST, before daemon delivery.
          JSON.stringify({
            type: "user",
            uuid: `${agent}-op-note`,
            timestamp: iso(1),
            message: { role: "user", content: [{ type: "text", text: recoveryNote }] },
          }),
          JSON.stringify({
            type: "assistant",
            uuid: `${agent}-ack-op`,
            timestamp: iso(2),
            message: { role: "assistant", content: [{ type: "text", text: `${agent} acked operator note` }] },
          }),
        ]
      : [
          JSON.stringify({ type: "session", id: `${agent}-identical-pair`, cwd: checkout, timestamp: iso(0) }),
          JSON.stringify({
            type: "message",
            id: `${agent}-0`,
            parentId: null,
            timestamp: iso(0),
            message: { role: "user", content: [{ type: "text", text: `${agent} opening ask` }] },
          }),
          JSON.stringify({
            type: "message",
            id: `${agent}-op-note`,
            parentId: `${agent}-0`,
            timestamp: iso(1),
            message: { role: "user", content: [{ type: "text", text: recoveryNote }] },
          }),
          JSON.stringify({
            type: "message",
            id: `${agent}-ack-op`,
            parentId: `${agent}-op-note`,
            timestamp: iso(2),
            message: { role: "assistant", content: [{ type: "text", text: `${agent} acked operator note` }] },
          }),
        ];
    writeFileSync(transcriptPath, lines.join("\n") + "\n");

    const registry = new Registry();
    const sessionId = `sdk:${agent}-identical-pair`;
    registry.registerSdkSession({
      id: sessionId,
      agent,
      name: `${agent}-identical-pair`,
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: `${agent}-identical-pair`,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(sessionId)!;
    const binding = { id: `binding-${agent}-identical-pair`, sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;

    let drainDone!: () => void;
    const drained = new Promise<void>((resolve) => {
      drainDone = resolve;
    });
    const outbox = new PendingTurnManager(
      registry,
      {
        sendWhenIdle: async (_id, turn, beforeSend) => {
          assert.equal(beforeSend?.(), null);
          if (agent === "claude") {
            lines.push(
              JSON.stringify({
                type: "user",
                uuid: `${agent}-daemon-note`,
                timestamp: iso(3),
                message: { role: "user", content: [{ type: "text", text: recoveryNote }] },
              }),
              JSON.stringify({
                type: "assistant",
                uuid: `${agent}-ack-daemon`,
                timestamp: iso(4),
                message: { role: "assistant", content: [{ type: "text", text: `${agent} acked daemon note` }] },
              }),
            );
          } else {
            turn.turnLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
            const daemonIso = new Date().toISOString();
            lines.push(
              JSON.stringify({
                type: "message",
                id: `${agent}-daemon-note`,
                parentId: `${agent}-ack-op`,
                timestamp: daemonIso,
                message: { role: "user", content: [{ type: "text", text: recoveryNote }] },
              }),
              JSON.stringify({
                type: "message",
                id: `${agent}-ack-daemon`,
                parentId: `${agent}-daemon-note`,
                timestamp: daemonIso,
                message: { role: "assistant", content: [{ type: "text", text: `${agent} acked daemon note` }] },
              }),
            );
          }
          writeFileSync(transcriptPath, lines.join("\n") + "\n");
          if (agent === "pi") {
            turn.turnLifecycle?.onSettled?.("accepted", true);
            turn.turnLifecycle?.onSettled?.("finished", true);
          }
          setImmediate(drainDone);
          return "started";
        },
        send: async () => "started",
        interruptForDelivery: async () => {},
      },
      { idleSettleMs: 0, messagesFor: (s) => sessionMessages(s) },
    );
    clearResolvedPendingTurnCache();
    outbox.start();
    registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
    try {
      assert.equal(outbox.submitWorkflowRecoveryNote(session.id, recoveryNote).ok, true);
      await drained;
      await new Promise<void>((resolve) => setImmediate(resolve));

      if (agent === "claude") {
        assert.deepEqual(recoveryNoteEvidenceFor(session.id), [], `${agent} must not record turn-level recovery provenance`);

        // Previous text-keyed attribution baseline on the raw parsed messages:
        const rawMessages = sessionMessages(session)!.read.window(transcriptPath, 12, 68).messages;
        const previousAttributed = attributeWorkflowContextTranscript(session.id, rawMessages, []);
        const previousDecisionIds = humanTranscriptDecisions(previousAttributed).map((d) => d.source.id);
        const previousTranscript = previousAttributed
          .filter((m) => m.origin !== "workflow")
          .map((m) => ({ role: m.role, content: m.text }));
        assert.deepEqual(previousDecisionIds, [`${agent}-0`], `${agent}: baseline excludes both identical-text turns`);

        // Live intent and frozen capture must match the previous attribution behavior exactly
        // (the daemon recovery note must NOT slip through as an operator decision).
        const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
        assert.deepEqual(
          intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          previousDecisionIds,
          `${agent}: live intent must match previous attribution and never expose daemon recovery note as an operator decision`,
        );

        const captured = await readWorkflowContextRaw(registry, binding, [], []);
        const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
        assert.deepEqual(
          parsed.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          previousDecisionIds,
          `${agent}: frozen humanDecisions must match previous attribution`,
        );
        assert.deepEqual(
          parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
          previousTranscript,
          `${agent}: frozen evidence.transcript must match previous attribution`,
        );
      } else {
        // Pi SDK now declares confirmStartedTranscriptTurn: true, so turn-level recovery
        // provenance preserves the earlier identical operator turn while excluding only the daemon note.
        assert.equal(recoveryNoteEvidenceFor(session.id).length, 1, "pi must record turn-level recovery provenance");

        const intent = readWorkflowIntentSnapshot(registry, binding, [])!;
        assert.deepEqual(
          intent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["pi-0", "pi-op-note"],
          "pi: live intent must preserve earlier identical operator turn and exclude daemon recovery note",
        );

        const captured = await readWorkflowContextRaw(registry, binding, [], []);
        const parsed = WorkflowContextSnapshotSchema.parse(captured.context);
        assert.deepEqual(
          parsed.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
          ["pi-0", "pi-op-note"],
          "pi: frozen humanDecisions must preserve earlier identical operator turn and exclude daemon recovery note",
        );
        assert.deepEqual(
          parsed.evidence.transcript.map((t) => ({ role: t.role, content: t.content })),
          [
            { role: "user", content: "pi opening ask" },
            { role: "user", content: recoveryNote },
            { role: "assistant", content: "pi acked operator note" },
            { role: "assistant", content: "pi acked daemon note" },
          ],
          "pi: frozen evidence.transcript must preserve earlier identical operator turn and exclude daemon recovery note",
        );
      }
    } finally {
      outbox.stop();
      forgetInjections(session.id);
      clearResolvedPendingTurnCache();
    }
  }
});

test("boundedWorkflowTranscript enforces exact 99/100/101 turn limits", async () => {
  const { boundedWorkflowTranscript } = await import("../src/server/workflows/context.ts");
  for (const total of [99, 100, 101]) {
    const messages = Array.from({ length: total }, (_, i) => ({
      id: `m-${i}`,
      role: (i === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `turn-${i}`,
      tools: [],
      ts: 1_700_000_000_000 + i * 1000,
    }));
    const bounded = boundedWorkflowTranscript(messages);
    if (total <= 100) {
      assert.equal(bounded.truncated, false, `${total} turns must not truncate`);
      assert.equal(bounded.omittedHeadBytes, 0, `${total} turns must report 0 omittedHeadBytes`);
      assert.deepEqual(
        bounded.transcript.map((t) => t.content),
        Array.from({ length: total }, (_, i) => `turn-${i}`),
        `${total} turns must retain every entry`,
      );
    } else {
      assert.equal(bounded.truncated, true, "101 turns must truncate");
      assert.equal(bounded.omittedHeadBytes, Buffer.byteLength("turn-0"), "101 turns must report omitted bytes of turn-0");
      assert.deepEqual(
        bounded.transcript.map((t) => t.content),
        Array.from({ length: 100 }, (_, i) => `turn-${i + 1}`),
        "101 turns must drop turn-0 and retain turn-1..turn-100",
      );
    }
  }
});

test("readWorkflowContextRaw clears transcriptMiddleOmitted when aggregate budget drops the final opening turn while preserving it when one opening turn survives", async () => {
  const checkout = join(home, "head-drop-meta-repo");
  seedGitRepo(checkout);
  const baseTs = 1_797_358_757_000;
  const iso = (i: number) => new Date(baseTs + i * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

  const runCase = async (label: string, lastHeadBytes: number) => {
    const transcriptPath = join(home, `head-drop-${label}.jsonl`);
    const lines: string[] = [];
    let step = 0;
    const headTexts: string[] = [];
    // 12 opening turns (head-0..head-11). head-0..head-10 are 500 bytes each; head-11 varies.
    for (let h = 0; h < 12; h++) {
      const targetLen = h === 11 ? lastHeadBytes : 500;
      const prefix = `head-${h}:`;
      const text = prefix + "h".repeat(targetLen - prefix.length);
      headTexts.push(text);
      lines.push(JSON.stringify({
        step_index: step,
        type: h === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
        status: "DONE",
        created_at: iso(step),
        content: h === 0 ? `<USER_REQUEST>\n${text}\n</USER_REQUEST>` : text,
      }));
      step += 1;
    }
    // 5 middle turns to be elided by the 12+68 split window.
    for (let m = 0; m < 5; m++) {
      lines.push(JSON.stringify({
        step_index: step,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: iso(step),
        content: `middle-${m}`,
      }));
      step += 1;
    }
    // 68 recent turns x 2,635 bytes = 179,180 bytes (leaving 820 bytes inside the 180,000-byte aggregate cap).
    for (let t = 0; t < 68; t++) {
      const prefix = `tail-${t}:`;
      const text = prefix + "t".repeat(2635 - prefix.length);
      lines.push(JSON.stringify({
        step_index: step,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: iso(step),
        content: text,
      }));
      step += 1;
    }
    writeFileSync(transcriptPath, lines.join("\n") + "\n");

    const registry = new Registry();
    const sessionId = `sdk:gem-head-drop-${label}`;
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: `gem-head-drop-${label}`,
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: `gem-head-drop-${label}`,
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(sessionId)!;
    const binding = { id: `binding-${label}`, sessionId: session.id, noteKey: noteKeyFor(session) } as WorkflowBinding;
    const captured = await readWorkflowContextRaw(registry, binding, [], []);
    return { parsed: WorkflowContextSnapshotSchema.parse(captured.context), headTexts };
  };

  // Case A: last opening turn (500 B) fits in remaining 880 B -> 1 opening turn survives -> middle omission stays true.
  const oneSurvives = await runCase("one-survives", 500);
  assert.equal(oneSurvives.parsed.evidence.transcript.length, 69);
  assert.equal(oneSurvives.parsed.evidence.transcript[0]?.content, oneSurvives.headTexts[11]);
  assert.equal(oneSurvives.parsed.evidence.transcript[1]?.content.startsWith("tail-0:"), true);
  assert.equal(oneSurvives.parsed.evidence.transcriptOmittedHeadBytes, 11 * 500);
  assert.equal(oneSurvives.parsed.evidence.transcriptTruncated, true);
  assert.equal(oneSurvives.parsed.evidence.transcriptMiddleOmitted, true);

  // Case B: last opening turn (900 B > 880 B) is also dropped -> all 12 opening turns dropped -> middle omission clears.
  const allDropped = await runCase("all-dropped", 900);
  assert.equal(allDropped.parsed.evidence.transcript.length, 68);
  assert.equal(allDropped.parsed.evidence.transcript[0]?.content.startsWith("tail-0:"), true);
  assert.equal(allDropped.parsed.evidence.transcriptOmittedHeadBytes, 11 * 500 + 900);
  assert.equal(allDropped.parsed.evidence.transcriptTruncated, true);
  assert.equal(allDropped.parsed.evidence.transcriptMiddleOmitted, false);
});

test("PendingTurnManager Gemini recovery note rebases (0, null) baseline, attributes while running, and drops pre-accept finished:false", async () => {
  const { appendFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { openDb } = await import("../src/server/db.ts");
  const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
  const { forgetInjections } = await import("../src/server/injections.ts");
  const { readWorkflowIntentSnapshot, clearResolvedPendingTurnCache } = await import("../src/server/workflows/context.ts");
  const { recoveryNoteText } = await import("../src/shared/workflow-recovery-moves.ts");
  const { sessionMessages } = await import("../src/server/harness/index.ts");

  const checkout = join(home, "gemini-recovery-edge-repo");
  seedGitRepo(checkout);
  const recoveryText = recoveryNoteText(
    { runId: "run-edge", round: 2, choices: [{}] } as never,
    "Bug Fix Review",
  );
  const userLine = (step: number, text: string, ts: number) =>
    JSON.stringify({
      step_index: step,
      type: "USER_INPUT",
      status: "DONE",
      created_at: new Date(Math.floor(ts / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    }) + "\n";

  // Case A: Earlier identical operator turn creates transcript from (0, null) baseline; queued
  // recovery note rebases matchIndex to 0 at EOF and is attributed immediately on beforeStart
  // while the turn is still running (before onSettled), keeping both operator turns intact.
  {
    const db = openDb();
    const transcriptPath = join(home, "gemini-recovery-rebase.jsonl");
    const registry = new Registry();
    const sessionId = "sdk:gem-rec-rebase";
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: "gem-rec-rebase",
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: "gem-rec-rebase",
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(sessionId)!;
    const noteKey = noteKeyFor(session);
    const binding = { id: "binding-rec-rebase", sessionId, noteKey } as WorkflowBinding;

    // `beforeStart` records the second-floored dispatch time as the note's `minTs`, and
    // resolution refuses a matching turn stamped before it. That guard is sound because agy can
    // stamp the note only after the driver calls `beforeStart` and sends it the prompt
    // (`src/server/harness/gemini/sdk.ts`), so every line is stamped when it lands. The manager's
    // clock follows the wall clock until dispatch, so idle settling sees real time. Then it is
    // pinned at the start of a second, and the earlier operator turn is stamped at the last
    // millisecond of the second before. Stamping the note with a wall-clock read taken before
    // dispatch failed whenever a second ended between that read and the one in `beforeStart`.
    let pinnedClock: number | undefined;
    let capturedLifecycle: import("../src/server/harness/types.ts").SdkTurnLifecycle | undefined;
    let startedDone!: () => void;
    const started = new Promise<void>((resolve) => {
      startedDone = resolve;
    });
    const outbox = new PendingTurnManager(
      registry,
      {
        sendWhenIdle: async (_id, turn, beforeSend) => {
          if (beforeSend?.()) return null;
          capturedLifecycle = turn.turnLifecycle;
          const dispatchSecond = Math.floor(Date.now() / 1000) * 1000;
          // Earlier operator turn creates the transcript before the recovery note dispatches.
          writeFileSync(transcriptPath, userLine(0, recoveryText, dispatchSecond - 1));
          // The dispatch falls in the next second.
          pinnedClock = dispatchSecond;
          // Driver dispatches the recovery note with the (0, null) baseline from the earlier send.
          capturedLifecycle?.beforeStart?.({
            priorSameFingerprint: 1,
            priorStartOffset: 0,
            priorStartFileId: null,
          });
          setImmediate(startedDone);
          return "started";
        },
        send: async () => "queued",
        interruptForDelivery: async () => {},
      },
      { idleSettleMs: 0, messagesFor: (s) => sessionMessages(s), now: () => pinnedClock ?? Date.now() },
    );

    clearResolvedPendingTurnCache();
    outbox.start();
    registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
    try {
      assert.equal(outbox.submitWorkflowRecoveryNote(sessionId, recoveryText).ok, true);
      await started;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(capturedLifecycle?.beforeStart, "recovery note must arm lifecycle");

      // Daemon note lands on disk while the turn is STILL running (before onSettled fires!).
      appendFileSync(transcriptPath, userLine(1, recoveryText, pinnedClock!));
      // Operator repeats the recovery text again afterward.
      appendFileSync(transcriptPath, userLine(2, recoveryText, pinnedClock!));

      const inFlightIntent = readWorkflowIntentSnapshot(registry, binding, [])!;
      assert.deepEqual(
        inFlightIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", "step-2"],
        "running recovery note (step-1) must be excluded immediately after beforeStart, preserving both operator turns",
      );

      // Even after settlement and a simulated restart (in-memory injections cleared), both operator turns stay.
      capturedLifecycle!.onSettled?.("accepted", true);
      capturedLifecycle!.onSettled?.("finished", true);
      forgetInjections(sessionId);
      clearResolvedPendingTurnCache();
      const postRestartCapture = await readWorkflowContextRaw(registry, binding, [], []);
      assert.deepEqual(
        postRestartCapture.context.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", "step-2"],
        "rebased persisted recovery anchor must exclude step-1 and retain both operator turns after restart",
      );
      db.prepare("DELETE FROM gemini_recovery_note_evidence WHERE note_key = ?").run(noteKey);
    } finally {
      outbox.stop();
      clearResolvedPendingTurnCache();
      forgetInjections(sessionId);
      rmSync(transcriptPath, { force: true });
    }
  }

  // Case B: Pre-acceptance finished:false refusal (e.g. context overflow returning "started") must
  // leave neither a persisted recovery anchor nor a fallback delivery count.
  {
    const db = openDb();
    const transcriptPath = join(home, "gemini-recovery-refused.jsonl");
    const now = Date.now();
    writeFileSync(transcriptPath, userLine(0, "Opening ask", now));
    const registry = new Registry();
    const sessionId = "sdk:gem-rec-refused";
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: "gem-rec-refused",
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: "gem-rec-refused",
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(sessionId)!;
    const noteKey = noteKeyFor(session);
    const binding = { id: "binding-rec-refused", sessionId, noteKey } as WorkflowBinding;

    let refusedDone!: () => void;
    const refused = new Promise<void>((resolve) => {
      refusedDone = resolve;
    });
    const outbox = new PendingTurnManager(
      registry,
      {
        sendWhenIdle: async (_id, turn, beforeSend) => {
          if (beforeSend?.()) return null;
          turn.turnLifecycle?.beforeStart?.({ priorSameFingerprint: 0 });
          // Pre-acceptance refusal fires finished:false before sendWhenIdle resolves "started".
          turn.turnLifecycle?.onSettled?.("finished", false);
          setImmediate(refusedDone);
          return "started";
        },
        send: async () => "queued",
        interruptForDelivery: async () => {},
      },
      { idleSettleMs: 0, messagesFor: (s) => sessionMessages(s) },
    );

    clearResolvedPendingTurnCache();
    outbox.start();
    registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
    try {
      assert.equal(outbox.submitWorkflowRecoveryNote(sessionId, recoveryText).ok, true);
      await refused;
      await new Promise<void>((resolve) => setImmediate(resolve));

      const persistedRows = db.prepare("SELECT COUNT(*) AS n FROM gemini_recovery_note_evidence WHERE note_key = ?").get(noteKey) as { n: number };
      assert.equal(persistedRows.n, 0, "pre-acceptance finished:false must not leave persisted recovery evidence");

      // A later operator message repeating the recovery text must remain an operator decision.
      appendFileSync(transcriptPath, userLine(1, recoveryText, Date.now()));
      const captured = await readWorkflowContextRaw(registry, binding, [], []);
      assert.deepEqual(
        captured.context.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", "step-1"],
        "rejected recovery note must never suppress a later identical operator turn",
      );
    } finally {
      outbox.stop();
      clearResolvedPendingTurnCache();
      forgetInjections(sessionId);
      rmSync(transcriptPath, { force: true });
    }
  }
});

test("pending-turn cache never applies a live match past a frozen cut or caches bytes from a replaced file", async () => {
  const { appendFileSync, renameSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const {
    clearResolvedPendingTurnCache,
    hydratePendingWorkflowTurnAnchors,
    readWorkflowIntentSnapshot,
  } = await import("../src/server/workflows/context.ts");
  const { agyMessages } = await import("../src/server/harness/gemini/transcript.ts");
  const { transcriptSnapshot } = await import("../src/server/transcript-boundary.ts");

  const checkout = join(home, "pending-cache-bounds-repo");
  seedGitRepo(checkout);
  const packet = "Repeat this exact sentence";
  const userLine = (step: number, text: string, ts: number) =>
    JSON.stringify({
      step_index: step,
      type: "USER_INPUT",
      status: "DONE",
      created_at: new Date(Math.floor(ts / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    }) + "\n";

  // Case A: Operator sends `packet` inside a frozen cut; workflow sends identical `packet` AFTER
  // the cut in the same second and live resolution caches its native ID. A frozen capture pinned
  // to the earlier cut must NOT reuse that post-cut cache hit or drop the operator's message.
  {
    const transcriptPath = join(home, "frozen-cut-cache.jsonl");
    const sameSec = Math.floor(Date.now() / 1000) * 1000;
    writeFileSync(transcriptPath, userLine(0, "Opening ask", sameSec) + userLine(1, packet, sameSec));
    const snapAtCut = transcriptSnapshot(transcriptPath)!;
    const cutSize = snapAtCut.size;

    const registry = new Registry();
    const sessionId = "sdk:gem-frozen-cache";
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: "gem-frozen-cache",
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: "gem-frozen-cache",
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(sessionId)!;
    const binding = { id: "binding-frozen-cache", sessionId, noteKey: noteKeyFor(session) } as WorkflowBinding;

    // Pin the frozen cut BEFORE workflow step-2 is appended.
    let pinnedCut: import("../src/server/workflows/context.ts").WorkflowTranscriptPrefix | undefined;
    await readWorkflowContextRaw(registry, binding, [], [], null, undefined, [], undefined, (cut) => {
      pinnedCut = cut;
    });
    assert.ok(pinnedCut?.transcriptAnchor === cutSize);

    // Workflow packet lands AFTER the frozen cut, in the same second.
    appendFileSync(transcriptPath, userLine(2, packet, sameSec));
    const anchors: import("../src/server/workflows/context.ts").DeliveredWorkflowTranscriptAnchor[] = [{
      payload: packet,
      transcriptAnchor: null,
      transcriptPath,
      pendingDispatchedTurn: {
        fileId: snapAtCut.fileId,
        offset: cutSize,
        matchIndex: 0,
        minTs: sameSec,
      },
    }];

    clearResolvedPendingTurnCache();
    try {
      // Populate live cache with step-2 (which lies beyond `cutSize`).
      const liveIntent = readWorkflowIntentSnapshot(registry, binding, anchors)!;
      assert.deepEqual(
        liveIntent.decisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", "step-1"],
      );
      // Frozen capture pinned to `cutSize` (before step-2) must preserve operator step-1!
      const frozen = await readWorkflowContextRaw(registry, binding, [], anchors, null, undefined, [], pinnedCut);
      assert.deepEqual(
        frozen.context.humanDecisions.filter((d) => d.source.kind === "transcript").map((d) => d.source.id),
        ["step-0", "step-1"],
        "frozen cut before post-cut workflow turn must keep operator step-1 instead of reusing live cache hit",
      );
      assert.equal(
        frozen.context.evidence.transcript.filter((t) => t.role === "user" && t.content === packet).length,
        1,
        "frozen transcript must retain operator step-1",
      );
    } finally {
      clearResolvedPendingTurnCache();
      rmSync(transcriptPath, { force: true });
    }
  }

  // Case B: Replacing the transcript file at `transcriptPath` with a new inode mid-scan must NOT
  // allow pages from the replacement file to be read or cached under the original fileId.
  {
    const transcriptPath = join(home, "replaced-mid-scan.jsonl");
    const replacementPath = join(home, "replaced-mid-scan-new.jsonl");
    const now = Date.now();
    // Write 60 filler turns (requiring >1 page of 50 messages) in the original file, with NO match.
    const origLines = [userLine(0, "Opening ask", now)];
    for (let i = 1; i <= 60; i++) {
      origLines.push(JSON.stringify({
        step_index: i,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(Math.floor((now + i * 1000) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
        content: `reply-${i}`,
      }) + "\n");
    }
    writeFileSync(transcriptPath, origLines.join(""));
    const origSnap = transcriptSnapshot(transcriptPath)!;

    // Prepare a replacement file (distinct inode) that places `packet` right after page 1.
    const newLines = [...origLines.slice(0, 52), userLine(52, packet, now + 61_000)];
    writeFileSync(replacementPath, newLines.join(""));

    const registry = new Registry();
    const sessionId = "sdk:gem-replaced-file";
    registry.registerSdkSession({
      id: sessionId,
      agent: "gemini",
      name: "gem-replaced-file",
      cwd: checkout,
      gitRoot: checkout,
      repoRoot: checkout,
    });
    registry.applyDriverEvent(sessionId, {
      kind: "bound",
      agentSessionId: "gem-replaced-file",
      transcriptPath,
      modelId: null,
      pid: null,
    });
    const session = registry.getSession(sessionId)!;
    const anchors: import("../src/server/workflows/context.ts").DeliveredWorkflowTranscriptAnchor[] = [{
      payload: packet,
      transcriptAnchor: null,
      transcriptPath,
      pendingDispatchedTurn: {
        fileId: origSnap.fileId,
        offset: 0,
        matchIndex: 0,
        minTs: Math.floor(now / 1000) * 1000,
      },
    }];

    const origAfter = agyMessages.after;
    let swapped = false;
    let sawReplacementStep = false;
    agyMessages.after = ((src, start, limit, mode) => {
      const page = origAfter(src, start, limit, mode);
      if (page.messages.some((m) => m.id === "step-52" && m.role === "user")) {
        sawReplacementStep = true;
      }
      if (!swapped) {
        swapped = true;
        renameSync(replacementPath, transcriptPath);
      }
      return page;
    }) as typeof agyMessages.after;

    clearResolvedPendingTurnCache();
    try {
      await hydratePendingWorkflowTurnAnchors(session, anchors);
      assert.equal(swapped, true, "test must replace the file between pages");
      assert.equal(
        sawReplacementStep,
        false,
        "descriptor-bound pending scan must keep reading the original inode after path replacement",
      );
    } finally {
      agyMessages.after = origAfter;
      clearResolvedPendingTurnCache();
      rmSync(transcriptPath, { force: true });
      rmSync(replacementPath, { force: true });
    }
  }
});
