import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import {
  Dir,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { ScoutRepoTask } from "../src/server/scouts/repos.ts";
import type { WorkflowContextSnapshot } from "../src/shared/workflow.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGoal } from "./helpers/goal-seed.ts";

const home = tempDir("mission-workflow-images-");
process.env.MISSION_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const {
  SubmitWorkflowSchema,
  SubmitWorkflowEvidenceSchema,
  WorkflowContextSnapshotSchema,
  WorkflowEvidenceImageSchema,
} = await import("../src/shared/protocol.ts");
const { WorkflowStore, workflowJson } = await import("../src/server/workflows/store.ts");
const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp, WORKFLOW_EVIDENCE_BODY_MAX_BYTES } = await import("../src/server/routes.ts");
const {
  JSON_UTF8_MAX_BYTES_PER_CHAR,
  WORKFLOW_EVIDENCE_COVERAGE_LIMITS,
  WORKFLOW_IMAGE_LIMITS,
  WORKFLOW_LIMITS,
  WORKFLOW_TEXT_EVIDENCE_LIMITS,
  evaluateWorkflowEvidenceReadiness,
  workflowCommandEvidenceContent,
} = await import("../src/shared/workflow.ts");
const {
  captureSubmissionImages,
  captureSubmissionTextArtifacts,
  readSubmissionImageBody,
  reconcileWorkflowEvidenceFiles,
  resolveEvidenceStoragePath,
  resolveSubmissionImageInputs,
  stageAgentWorkflowEvidence,
  WorkflowImageEvidenceError,
  workflowEvidenceOrphanCount,
} = await import("../src/server/workflows/images.ts");
const { withEvidenceItem } = await import("../src/server/workflows/evidence-error.ts");
const { parsePersonaVerdict } = await import("../src/server/workflows/verdict.ts");
const { reconcileWorkflowCriterionMappings } = await import("../src/server/workflows/context.ts");

openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const IMAGE_WORKFLOW_VERSION_ID = BUILTIN_WORKFLOWS[0]!.definition.currentVersionId!;
const mutableFs = createRequire(import.meta.url)("node:fs") as {
  openSync: typeof import("node:fs").openSync;
};

async function withParentDirectorySwap<T>(input: {
  targetPath: string;
  parentPath: string;
  outsidePath: string;
  action: () => Promise<T>;
}): Promise<T> {
  const parkedPath = `${input.parentPath}-inside`;
  const originalOpenSync = mutableFs.openSync;
  let swapped = false;
  mutableFs.openSync = ((...args: unknown[]) => {
    if (!swapped && args[0] === input.targetPath) {
      renameSync(input.parentPath, parkedPath);
      symlinkSync(input.outsidePath, input.parentPath);
      swapped = true;
    }
    return Reflect.apply(originalOpenSync, mutableFs, args);
  }) as typeof import("node:fs").openSync;
  syncBuiltinESMExports();
  try {
    return await input.action();
  } finally {
    mutableFs.openSync = originalOpenSync;
    syncBuiltinESMExports();
    if (swapped) {
      unlinkSync(input.parentPath);
      renameSync(parkedPath, input.parentPath);
    }
  }
}

/** Run `action`, deleting `bodyPath` the moment `triggerPath` is opened. */
async function withBodyDeletedDuringOpen<T>(input: {
  triggerPath: string;
  bodyPath: string;
  action: () => Promise<T>;
}): Promise<T> {
  const originalOpenSync = mutableFs.openSync;
  let fired = false;
  mutableFs.openSync = ((...args: unknown[]) => {
    if (!fired && args[0] === input.triggerPath) {
      fired = true;
      rmSync(input.bodyPath, { force: true });
    }
    return Reflect.apply(originalOpenSync, mutableFs, args);
  }) as typeof import("node:fs").openSync;
  syncBuiltinESMExports();
  try {
    return await input.action();
  } finally {
    mutableFs.openSync = originalOpenSync;
    syncBuiltinESMExports();
  }
}

function taskAt(primary: string, extras: string[] = []): ScoutRepoTask {
  return {
    repoRoot: primary,
    worktreePath: primary,
    baseSha: null,
    extraRepos: extras.map((root, position) => ({
      repoRoot: root,
      worktreePath: root,
      baseSha: null,
      position: position + 1,
      branch: null,
      provider: null,
      worktreeLeaseId: null,
      prUrl: null,
      prState: null,
      mergedAt: null,
    })),
  };
}

function context(images: WorkflowContextSnapshot["evidence"]["images"] = []): WorkflowContextSnapshot {
  return {
    primaryGoal: { rawPrompt: "Review the pixels", refined: null, sourceNoteKey: "note" },
    humanDecisions: [],
    constraints: [],
    acceptanceCriteria: [],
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
      transcriptAnchor: null,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
      images,
      stagedImageGeneration: images.length > 0 ? 1 : 0,
    },
    compaction: { status: "fallback", runner: null, model: null, error: null },
  };
}

test("a failed image temporary removal logs only the code, drains trash and retries later", async t => {
  const db = openDb();
  const store = new WorkflowStore(db);
  const temporary = resolveEvidenceStoragePath(".tmp/failed-entry");
  const retained = resolveEvidenceStoragePath("retained/queued-entry");
  await reconcileWorkflowEvidenceFiles(store);
  writeFileSync(temporary, PNG);
  writeFileSync(retained, PNG);
  db.exec(`INSERT INTO workflow_image_cleanup VALUES ('retry-trash','retained/queued-entry',NULL,'pending',1,1)`);
  const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const remove = fs.rm;
  const warn = t.mock.method(console, "warn", () => {});
  const mock = t.mock.method(fs, "rm", async (...args: Parameters<typeof remove>) => {
    if (args[0] === temporary) throw Object.assign(new Error(temporary), { code: "EACCES" });
    await remove(...args);
  });
  syncBuiltinESMExports();
  try {
    await reconcileWorkflowEvidenceFiles(store);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]), ["[workflow] event=cleanup_entry_removal_failed error=EACCES"]);
  assert.ok(existsSync(temporary));
  assert.equal(existsSync(retained), false);
  assert.equal(db.prepare("SELECT 1 FROM workflow_image_cleanup WHERE id='retry-trash'").get(), undefined);
  await reconcileWorkflowEvidenceFiles(store);
  assert.equal(existsSync(temporary), false);
});

test("temporary-file sweep interleaving with image capture removes stale entries without harming the captured body", async t => {
  const db = openDb();
  const store = new WorkflowStore(db);
  const checkout = realpathSync(tempDir("mission-workflow-temp-race-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const uniqueBytes = Buffer.concat([PNG, Buffer.from("temp-race-unique", "utf8")]);
  const { createHash } = await import("node:crypto");
  const sha256 = createHash("sha256").update(uniqueBytes).digest("hex");
  writeFileSync(join(checkout, "fresh.png"), uniqueBytes);

  const binding = store.insertBinding({
    id: "temp-race-binding",
    workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
    noteKey: "temp-race-note",
    sessionId: "temp-race-session",
    sessionAgent: "codex",
    sessionName: "temp-race",
    sessionCwd: checkout,
    sessionRepoRoot: checkout,
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 1,
  });
  store.stageWorkflowEvidence("temp-race-note", [{
    id: "temp-race-stage",
    clientItemId: "temp-race-image",
    sourceKind: "agent",
    sourceRoot: checkout,
    sourceLocator: "fresh.png",
    displayName: "fresh.png",
    caption: "Captured during temp sweep",
    repositoryScope: "all",
    mimeType: "image/png",
    bytes: uniqueBytes.byteLength,
    sha256,
  }], 2);
  const created = store.createInitialSubmission(
    { id: "temp-race-run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "temp-race", now: 3 },
    { id: "temp-race-sub", triggerSource: "manual", triggerKey: "temp-race", context: {}, evidence: {}, now: 3 },
  );

  await reconcileWorkflowEvidenceFiles(store);
  const stale = resolveEvidenceStoragePath(".tmp/stale-crash.part");
  const tempRoot = resolveEvidenceStoragePath(".tmp");
  writeFileSync(stale, PNG);

  const iterate = Dir.prototype[Symbol.asyncIterator];
  const capture: { promise: Promise<Awaited<ReturnType<typeof captureSubmissionImages>>> | null } = { promise: null };
  const warn = t.mock.method(console, "warn", () => {});
  t.after(() => { Object.defineProperty(Dir.prototype, Symbol.asyncIterator, { value: iterate }); });
  Object.defineProperty(Dir.prototype, Symbol.asyncIterator, { value: async function* (this: Dir) {
    for await (const entry of iterate.call(this)) {
      if (this.path === tempRoot && !capture.promise) {
        capture.promise = captureSubmissionImages(store, created.submission.id, 4);
        await capture.promise;
        // Simulate libuv readdir observing a transient .part entry that writeImmutableCopy already renamed away.
        yield { name: "already-renamed.part", isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false } as unknown as typeof entry;
      }
      yield entry;
    }
  } });

  await reconcileWorkflowEvidenceFiles(store);
  assert.ok(capture.promise, "capture interleaved with the temporary-file sweep");
  const capturedImages = await capture.promise;
  assert.equal(capturedImages.length, 1);
  assert.equal(existsSync(stale), false, "stale temp entry is removed");
  assert.deepEqual(warn.mock.calls, [], "observing an already-renamed .part file logs no warning");
  const records = store.submissionImageStorageRecords(created.submission.id);
  assert.equal(records.length, 1);
  assert.equal(existsSync(resolveEvidenceStoragePath(records[0]!.storageRelativePath)), true);
  assert.equal(readSubmissionImageBody(store, created.run.id, records[0]!.id).data.equals(uniqueBytes), true);
});

test("orphan counting crosses filesystem batches, honors the limit and preserves the files", async t => {
  const db = openDb();
  const store = new WorkflowStore(db);
  const directory = resolveEvidenceStoragePath("retained/count-batches");
  mkdirSync(directory, { recursive: true });
  t.after(() => {
    db.exec("DELETE FROM workflow_submission_images WHERE submission_id='count-batches'");
    rmSync(directory, { recursive: true, force: true });
  });
  const insert = db.prepare(`INSERT INTO workflow_submission_images (id, submission_id, staging_id, ordinal,
    display_name, caption, repository_scope, mime_type, bytes, sha256, storage_relative_path, availability, created_at)
    VALUES (?, 'count-batches', ?, ?, 'image', 'caption', 'repo-01', 'image/png', 1, 'sha', ?, 'retained', 1)`);
  for (let i = 0; i < 225; i++) {
    const name = `image-${i}.png`;
    writeFileSync(join(directory, name), PNG);
    if (i % 3 === 0) insert.run(name, name, i, `retained/count-batches/${name}`);
  }
  assert.equal(await workflowEvidenceOrphanCount(store), 150);
  assert.equal(await workflowEvidenceOrphanCount(store, 117), 117);
  const iterate = Dir.prototype[Symbol.asyncIterator];
  let visited = 0;
  // Node's method mock does not restore this symbol-keyed iterator.
  t.after(() => { Object.defineProperty(Dir.prototype, Symbol.asyncIterator, { value: iterate }); });
  Object.defineProperty(Dir.prototype, Symbol.asyncIterator, { value: async function* (this: Dir) {
    for await (const entry of iterate.call(this)) {
      if (this.path === directory) visited++;
      yield entry;
    }
  } });
  assert.equal(await workflowEvidenceOrphanCount(store, 1), 1);
  assert.equal(visited, 100, "stop reading the directory as soon as the first batch reaches the limit");
  assert.ok(existsSync(join(directory, "image-224.png")));
  assert.ok(existsSync(join(directory, "image-0.png")));
});

/*
 * `inspectReservedSource` and `inspectReservedTextSource` both wrap a whole reserved row and
 * can nest, so an outer frame must not relabel a refusal the inner one already attributed.
 */
test("an evidence refusal keeps the item identity it already carried, and its code", () => {
  const inner = new WorkflowImageEvidenceError(
    "image_changed",
    "Evidence image changed after it was staged; register it again",
    409,
    { displayName: "steering-context.png", clientItemId: "phase2-steering-disclosure" },
  );
  const rewrapped = withEvidenceItem(inner, {
    displayName: "some-other-item.png",
    clientItemId: "not-the-one-that-failed",
  });
  assert.equal(rewrapped, inner, "an error that already named its item is returned untouched");
  assert.deepEqual(rewrapped.item, {
    displayName: "steering-context.png",
    clientItemId: "phase2-steering-disclosure",
  });

  const bare = new WorkflowImageEvidenceError("image_size", "Evidence image is too large", 400);
  assert.equal(bare.item, null);
  const named = withEvidenceItem(bare, {
    displayName: "oversized.png",
    clientItemId: "att-3",
  });
  assert.notEqual(named, bare, "a new error is raised rather than the original mutated");
  assert.deepEqual(named.item, { displayName: "oversized.png", clientItemId: "att-3" });
  assert.equal(named.code, "image_size");
  assert.equal(named.message, "Evidence image is too large");
  assert.equal(named.status, 400);
  assert.equal(bare.item, null, "the error handed in is left exactly as it was");
  assert.ok(named instanceof WorkflowImageEvidenceError);
});

test("workflow image contracts default historical context and bind image citations to the current manifest", () => {
  const parsed = WorkflowContextSnapshotSchema.parse(context().evidence.images === undefined
    ? context()
    : {
        ...context(),
        evidence: {
          ...context().evidence,
          images: undefined,
          stagedImageGeneration: undefined,
        },
      });
  assert.deepEqual(parsed.evidence.images, []);
  assert.equal(parsed.evidence.stagedImageGeneration, 0);

  const image = WorkflowEvidenceImageSchema.parse({
    id: "img_123",
    ordinal: 0,
    displayName: "screen.png",
    caption: "The dialog is visible",
    repositoryScope: "repo-01",
    mimeType: "image/png",
    bytes: PNG.byteLength,
    sha256: "a".repeat(64),
    availability: "retained",
    prunedAt: null,
    createdAt: 1,
  });
  assert.equal(WorkflowEvidenceImageSchema.safeParse({
    ...image,
    availability: "pruned",
    prunedAt: null,
  }).success, false);
  const verdict = JSON.stringify({
    verdict: "pass",
    summary: "Seen",
    approvalDetails: {
      reason: "The requested dialog is present",
      evidence: [{ kind: "image", path: image.id, quote: "A dialog is visible" }],
    },
    confidence: 0.9,
  });
  assert.equal(parsePersonaVerdict(verdict, new Set([image.id]))?.verdict, "pass");
  assert.equal(parsePersonaVerdict(verdict, new Set()), null);
  assert.equal(parsePersonaVerdict(verdict.replace('"quote"', '"line":1,"quote"'), new Set([image.id])), null);

  const duplicate = {
    clientItemId: "same",
    uploadId: "upload.png",
    caption: "caption",
    repositoryScope: "repo-01" as const,
    kind: "upload" as const,
  };
  assert.equal(SubmitWorkflowSchema.safeParse({
    requestId: "request",
    evidence: [duplicate, duplicate],
  }).success, false);
  assert.equal(SubmitWorkflowEvidenceSchema.safeParse({
    images: [{ ...duplicate, kind: "agent", path: "screen.png" }, { ...duplicate, kind: "agent", path: "other.png" }],
  }).success, false);
  assert.equal(SubmitWorkflowEvidenceSchema.safeParse({
    artifacts: [{
      kind: "text",
      clientItemId: "focused-log",
      path: "evidence/focused.tap",
      caption: "Focused TAP output",
      repositoryScope: "repo-01",
    }],
  }).success, true);
  assert.equal(SubmitWorkflowEvidenceSchema.safeParse({
    commandOutputs: [{
      kind: "command",
      clientItemId: "focused-command",
      command: "node --test focused.test.ts",
      exitCode: -9,
      output: "ok 1 - focused behavior\n",
      caption: "The focused behavior passed",
      repositoryScope: "repo-01",
    }],
  }).success, true);
  assert.equal(SubmitWorkflowEvidenceSchema.safeParse({
    commandOutputs: [{
      kind: "command",
      clientItemId: "oversized-command",
      command: "npm test",
      exitCode: 0,
      output: "x".repeat(64 * 1_024),
      caption: "Too large once command metadata is included",
      repositoryScope: "repo-01",
    }],
  }).success, false);
  assert.equal(SubmitWorkflowEvidenceSchema.safeParse({}).success, false);
  assert.equal(SubmitWorkflowEvidenceSchema.safeParse({
    images: [{ ...duplicate, kind: "agent", path: "screen.png" }],
    artifacts: [{
      kind: "text",
      clientItemId: duplicate.clientItemId,
      path: "evidence/focused.tap",
      caption: "Focused TAP output",
      repositoryScope: "repo-01",
    }],
  }).success, false);
  assert.equal(SubmitWorkflowEvidenceSchema.safeParse({
    images: [{ ...duplicate, kind: "agent", path: "screen.png" }],
    commandOutputs: [{
      kind: "command",
      clientItemId: duplicate.clientItemId,
      command: "npm test",
      exitCode: 0,
      output: "ok\n",
      caption: "Duplicate id",
      repositoryScope: "repo-01",
    }],
  }).success, false);
});

test("48 images and 48 mixed text artifacts survive intake and capture with independent count limits", async () => {
  const repo = realpathSync(tempDir("mission-workflow-count-budget-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, ".gitignore"), "evidence/\n");
    mkdirSync(join(repo, "evidence"));
    // Give this fixture its own retained body so other cases can release their last reference.
    writeFileSync(join(repo, "evidence/screen.png"), Buffer.concat([PNG, Buffer.from("count-budget")]));
    writeFileSync(join(repo, "evidence/run.log"), "ok 1 - focused test\n");
    const images = Array.from({ length: 48 }, (_, index) => ({
      kind: "agent" as const, clientItemId: `count-image-${index}`, path: "evidence/screen.png",
      caption: `Image ${index}`, repositoryScope: "repo-01" as const,
    }));
    const artifacts = Array.from({ length: 24 }, (_, index) => ({
      kind: "text" as const, clientItemId: `count-log-${index}`, path: "evidence/run.log",
      caption: `Log ${index}`, repositoryScope: "repo-01" as const,
    }));
    const commandOutputs = Array.from({ length: 24 }, (_, index) => ({
      kind: "command" as const, clientItemId: `count-command-${index}`, command: "npm test",
      exitCode: 0, output: "ok 1 - focused test\n", caption: `Command ${index}`,
      repositoryScope: "repo-01" as const,
    }));
    assert.equal(SubmitWorkflowEvidenceSchema.safeParse({ images, artifacts, commandOutputs }).success, true);
    const extraImage = { ...images[0]!, clientItemId: "count-image-overflow" };
    const extraCommand = { ...commandOutputs[0]!, clientItemId: "count-command-overflow" };
    assert.equal(SubmitWorkflowEvidenceSchema.safeParse({ images: [...images, extraImage] }).success, false);
    assert.equal(SubmitWorkflowEvidenceSchema.safeParse({
      artifacts, commandOutputs: [...commandOutputs, extraCommand],
    }).success, false);

    const store = new WorkflowStore();
    const input = { store, noteKey: "count-budget-note", task: taskAt(repo), fallbackRoot: repo };
    const staged = await stageAgentWorkflowEvidence({ ...input, images, artifacts, commandOutputs, now: 1 });
    assert.equal(staged.images.length, 48);
    assert.equal(staged.artifacts.length, 48);
    await assert.rejects(() => stageAgentWorkflowEvidence({ ...input, images: [extraImage], now: 2 }),
      (error: unknown) => error instanceof WorkflowImageEvidenceError && error.code === "image_count");
    await assert.rejects(() => stageAgentWorkflowEvidence({ ...input, images: [], commandOutputs: [extraCommand], now: 2 }),
      (error: unknown) => error instanceof WorkflowImageEvidenceError && error.code === "artifact_count");

    const binding = store.insertBinding({
      id: "count-budget-binding", workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey: input.noteKey, sessionId: "count-budget-session", sessionAgent: "codex",
      sessionName: "count budget", sessionCwd: repo, sessionRepoRoot: repo,
      triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5, now: 3,
    });
    const created = store.createInitialSubmission(
      { id: "count-budget-run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "count-budget-root", now: 4 },
      { id: "count-budget-submission", triggerSource: "manual", triggerKey: "count-budget-root", context: {}, evidence: {}, now: 4 },
    );
    const capturedImages = await captureSubmissionImages(store, created.submission.id, 5);
    const capturedText = await captureSubmissionTextArtifacts(store, created.submission.id, 5);
    assert.equal(capturedImages.length, 48);
    assert.equal(capturedText.length, 48);
    const snapshot = context();
    snapshot.evidence.images = capturedImages;
    snapshot.evidence.artifacts = capturedText;
    assert.equal(WorkflowContextSnapshotSchema.safeParse(snapshot).success, true);
    assert.equal(resolveSubmissionImageInputs(store, created.submission.id).length, 48);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("384 KiB of mixed workflow text evidence survives registration and capture", async () => {
  const repo = realpathSync(tempDir("mission-workflow-text-budget-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, ".gitignore"), "evidence/\n");
    mkdirSync(join(repo, "evidence"));
    const commands = Array.from({ length: 6 }, (_, index) => {
      const item = {
        kind: "command" as const,
        clientItemId: `text-budget-${index}`,
        command: `node --test budget-${index}.test.ts`,
        exitCode: 0,
        output: "",
        caption: `Budget boundary output ${index}`,
        repositoryScope: "repo-01" as const,
      };
      const tail = `\nok 1 - budget ${index}\n`;
      const remaining = 64 * 1024 - Buffer.byteLength(workflowCommandEvidenceContent(item))
        - Buffer.byteLength(tail);
      item.output = "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2) + tail;
      return item;
    });
    assert.equal(SubmitWorkflowEvidenceSchema.safeParse({ commandOutputs: commands }).success, true);
    const overflow = { ...commands[0]!, clientItemId: "text-budget-overflow", output: "" };
    const rejected = SubmitWorkflowEvidenceSchema.safeParse({ commandOutputs: [...commands, overflow] });
    assert.equal(rejected.success, false);
    if (!rejected.success) assert.match(rejected.error.message, /aggregate UTF-8 bytes/);

    const artifacts = commands.slice(3).map((item) => {
      const path = `evidence/${item.clientItemId}.log`;
      writeFileSync(join(repo, path), workflowCommandEvidenceContent(item));
      return {
        kind: "text" as const,
        clientItemId: item.clientItemId,
        path,
        caption: item.caption,
        repositoryScope: item.repositoryScope,
      };
    });
    const store = new WorkflowStore();
    const staged = await stageAgentWorkflowEvidence({
      store, noteKey: "text-budget-note", task: taskAt(repo), fallbackRoot: repo,
      images: [], artifacts, commandOutputs: commands.slice(0, 3), now: 1,
    });
    assert.equal(staged.artifacts.reduce((sum, item) => sum + item.bytes, 0), 384 * 1024);
    await assert.rejects(() => stageAgentWorkflowEvidence({
      store, noteKey: "text-budget-note", task: taskAt(repo), fallbackRoot: repo,
      images: [], commandOutputs: [overflow], now: 2,
    }), (error: unknown) => error instanceof WorkflowImageEvidenceError && error.code === "artifact_aggregate");
    assert.equal(store.listWorkflowEvidence("text-budget-note").artifacts.length, 6);

    const binding = store.insertBinding({
      id: "text-budget-binding", workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey: "text-budget-note", sessionId: "text-budget-session", sessionAgent: "codex",
      sessionName: "text budget", sessionCwd: repo, sessionRepoRoot: repo,
      triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5, now: 3,
    });
    const created = store.createInitialSubmission(
      { id: "text-budget-run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "text-budget-root", now: 4 },
      { id: "text-budget-submission", triggerSource: "manual", triggerKey: "text-budget-root", context: {}, evidence: {}, now: 4 },
    );
    const captured = await captureSubmissionTextArtifacts(store, created.submission.id, 5);
    assert.equal(captured.length, 6);
    assert.equal(captured.reduce((sum, item) => sum + item.bytes, 0), 384 * 1024);
    for (const item of captured) {
      const command = commands.find((entry) => `${entry.clientItemId}-command-output.txt` === item.displayName
        || `${entry.clientItemId}.log` === item.displayName);
      assert.ok(command);
      assert.equal(item.content, workflowCommandEvidenceContent(command));
    }
    const snapshot = context();
    snapshot.evidence.artifacts = captured;
    assert.equal(WorkflowContextSnapshotSchema.safeParse(snapshot).success, true);
    const escaped = WorkflowContextSnapshotSchema.safeParse({
      ...snapshot,
      evidence: {
        ...snapshot.evidence,
        artifacts: captured.map((item) => ({ ...item, content: "\u0000".repeat(item.bytes) })),
      },
    });
    assert.equal(escaped.success, false);
    if (!escaped.success) assert.match(escaped.error.message, /Workflow context exceeds 2000000 UTF-8 bytes/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("workflow evidence HTTP sizing reserves metadata for every command item", () => {
  // The output, image-locator, text-locator, and envelope terms were already present. What must
  // remain additional is the worst-case wire representation of every command item's metadata.
  // Zod counts code units, while a caller may spell each one as a six-byte JSON escape.
  const existingTerms =
    WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes * JSON_UTF8_MAX_BYTES_PER_CHAR
    + (WORKFLOW_IMAGE_LIMITS.locatorJsonBytes + WORKFLOW_TEXT_EVIDENCE_LIMITS.locatorJsonBytes)
      * JSON_UTF8_MAX_BYTES_PER_CHAR
    + WORKFLOW_EVIDENCE_COVERAGE_LIMITS.aggregateJsonBytes * JSON_UTF8_MAX_BYTES_PER_CHAR
    + WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount * (WORKFLOW_TEXT_EVIDENCE_LIMITS.clientItemIdChars * JSON_UTF8_MAX_BYTES_PER_CHAR + 3)
    + 32 * 1024;
  const everyCommandItemMetadata =
    WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount
    * (
      (
        WORKFLOW_TEXT_EVIDENCE_LIMITS.clientItemIdChars
        + WORKFLOW_TEXT_EVIDENCE_LIMITS.captionChars
        + WORKFLOW_LIMITS.checkCommandLength
      ) * JSON_UTF8_MAX_BYTES_PER_CHAR
      + 512
    );

  assert.equal(
    WORKFLOW_EVIDENCE_BODY_MAX_BYTES - existingTerms,
    everyCommandItemMetadata,
    "the stream guard must not reserve command metadata for only one item",
  );
});

test("gitignored UTF-8 logs preserve BOM bytes when digest-bound and submission-frozen", async () => {
  const repo = realpathSync(tempDir("mission-workflow-text-repo-"));
  const original = "\uFEFFTAP version 13\nok 13 - focused regression\n";
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, ".gitignore"), "evidence/\n");
    mkdirSync(join(repo, "evidence"));
    const logPath = join(repo, "evidence", "focused.tap");
    writeFileSync(logPath, original);
    writeFileSync(join(repo, "evidence", "invalid.log"), Buffer.from([0xff]));
    writeFileSync(join(repo, "not-ignored.log"), original);
    const store = new WorkflowStore();
    const stageTextPath = (path: string) => stageAgentWorkflowEvidence({
      store,
      noteKey: "text-note",
      task: taskAt(repo),
      fallbackRoot: repo,
      images: [],
      artifacts: [{
        kind: "text",
        clientItemId: `invalid-${path}`,
        path,
        caption: "Focused TAP output",
        repositoryScope: "repo-01",
      }],
      now: 1,
    });
    await assert.rejects(stageTextPath("evidence/invalid.log"), (error: unknown) =>
      error instanceof WorkflowImageEvidenceError && error.code === "artifact_encoding");
    await assert.rejects(stageTextPath("not-ignored.log"), /gitignored/);
    const staged = await stageAgentWorkflowEvidence({
      store,
      noteKey: "text-note",
      task: taskAt(repo),
      fallbackRoot: repo,
      images: [],
      artifacts: [{
        kind: "text",
        clientItemId: "focused-log",
        path: "evidence/focused.tap",
        caption: "Focused TAP output",
        repositoryScope: "repo-01",
      }],
      now: 1,
    });
    assert.deepEqual(staged.images, []);
    assert.equal(staged.artifacts.length, 1);
    assert.equal(staged.artifacts[0]?.bytes, Buffer.byteLength(original));

    const binding = store.insertBinding({
      id: "text-binding",
      workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey: "text-note",
      sessionId: "text-session",
      sessionAgent: "codex",
      sessionName: "text evidence",
      sessionCwd: repo,
      sessionRepoRoot: repo,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 5,
      now: 2,
    });
    const created = store.createInitialSubmission(
      { id: "text-run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "text-run", now: 3 },
      {
        id: "text-submission",
        triggerSource: "manual",
        triggerKey: "text-run",
        evidenceGroupKey: "manual:text-note:text-run",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    assert.equal(store.listReservedWorkflowEvidence(created.submission.id)[0]?.evidenceKind, "text");

    writeFileSync(logPath, `${original}not the staged bytes\n`);
    await assert.rejects(
      () => captureSubmissionTextArtifacts(store, created.submission.id, 4),
      (error: unknown) => error instanceof WorkflowImageEvidenceError
        && error.code === "artifact_changed"
        && error.item?.displayName === "focused.tap"
        && error.item?.clientItemId === "focused-log",
    );
    assert.deepEqual(store.listSubmissionTextArtifacts(created.submission.id), []);

    writeFileSync(logPath, original);
    const captured = await captureSubmissionTextArtifacts(store, created.submission.id, 5);
    assert.equal(captured.length, 1);
    assert.match(captured[0]?.id ?? "", /^txt_[a-f0-9]{32}$/);
    assert.equal(captured[0]?.content, original);
    assert.equal(captured[0]?.sha256, staged.artifacts[0]?.sha256);

    writeFileSync(logPath, "later mutable source\n");
    const replayed = await captureSubmissionTextArtifacts(store, created.submission.id, 6);
    assert.deepEqual(replayed, captured);
    assert.equal(store.listSubmissionTextArtifacts(created.submission.id)[0]?.content, original);

    store.resetForNoteKey("text-note");
    assert.deepEqual(store.listSubmissionTextArtifacts(created.submission.id), []);
    assert.deepEqual(store.listWorkflowEvidence("text-note").artifacts, []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("completed command output is staged directly and frozen as immutable text evidence", async () => {
  const repo = realpathSync(tempDir("mission-workflow-command-evidence-"));
  const store = new WorkflowStore();
  const output = "TAP version 13\nok 1 - focused regression\n";
  try {
    const staged = await stageAgentWorkflowEvidence({
      store,
      noteKey: "command-note",
      task: taskAt(repo),
      fallbackRoot: repo,
      images: [],
      commandOutputs: [{
        kind: "command",
        clientItemId: "focused-regression",
        command: "ACCESS_TOKEN=inline-test-credential node --test focused.test.ts",
        exitCode: 0,
        output,
        caption: "The focused regression passed",
        repositoryScope: "repo-01",
      }],
      now: 1,
      episodeKey: "intent:3:4",
    });
    assert.equal(staged.artifacts.length, 1);
    assert.equal(staged.artifacts[0]?.sourceKind, "command");
    assert.equal(staged.artifacts[0]?.sourceLocator, "command:focused-regression");
    assert.doesNotMatch(JSON.stringify(staged), /inline-test-credential/);
    assert.equal(staged.artifacts[0]?.episodeKey, "intent:3:4");
    assert.equal(staged.artifacts[0]?.displayName, "focused-regression-command-output.txt");

    const binding = store.insertBinding({
      id: "command-binding",
      workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey: "command-note",
      sessionId: "command-session",
      sessionAgent: "codex",
      sessionName: "command evidence",
      sessionCwd: repo,
      sessionRepoRoot: repo,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 5,
      now: 2,
    });
    const created = store.createInitialSubmission(
      { id: "command-run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "command-run", now: 3 },
      {
        id: "command-submission",
        triggerSource: "manual",
        triggerKey: "command-run",
        evidenceGroupKey: "manual:command-note:command-run",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    const reserved = store.listReservedWorkflowEvidence(created.submission.id)[0];
    assert.equal(reserved?.sourceKind, "command");
    assert.match(
      reserved?.inlineContent ?? "",
      /^Command: ACCESS_TOKEN=inline-test-credential node --test focused\.test\.ts/m,
    );

    const captured = await captureSubmissionTextArtifacts(store, created.submission.id, 4);
    assert.equal(captured.length, 1);
    assert.equal(
      captured[0]?.content,
      `Command: ACCESS_TOKEN=inline-test-credential node --test focused.test.ts\nExit code: 0\nOutput:\n${output}`,
    );
    assert.equal(captured[0]?.sha256, staged.artifacts[0]?.sha256);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("parent-directory swaps cannot escape the issued checkout during staging or capture", async () => {
  const repo = realpathSync(tempDir("mission-workflow-parent-race-repo-"));
  const outside = realpathSync(tempDir("mission-workflow-parent-race-outside-"));
  const evidenceDirectory = join(repo, "evidence");
  const targetPath = join(evidenceDirectory, "focused.log");
  const imageTargetPath = join(evidenceDirectory, "screen.png");
  const outsideContent = "outside checkout evidence\n";
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, ".gitignore"), "evidence/\n");
    mkdirSync(evidenceDirectory);
    writeFileSync(targetPath, "inside checkout evidence\n");
    writeFileSync(imageTargetPath, PNG);
    writeFileSync(join(outside, "focused.log"), outsideContent);
    writeFileSync(join(outside, "screen.png"), PNG);
    const store = new WorkflowStore();

    await assert.rejects(
      () => withParentDirectorySwap({
        targetPath,
        parentPath: evidenceDirectory,
        outsidePath: outside,
        action: () => stageAgentWorkflowEvidence({
          store,
          noteKey: "parent-race-stage",
          task: taskAt(repo),
          fallbackRoot: repo,
          images: [],
          artifacts: [{
            kind: "text",
            clientItemId: "parent-race-stage",
            path: "evidence/focused.log",
            caption: "Focused output",
            repositoryScope: "repo-01",
          }],
          now: 1,
        }),
      }),
      WorkflowImageEvidenceError,
    );
    assert.deepEqual(store.listWorkflowEvidence("parent-race-stage").artifacts, []);

    await assert.rejects(
      () => withParentDirectorySwap({
        targetPath: imageTargetPath,
        parentPath: evidenceDirectory,
        outsidePath: outside,
        action: () => stageAgentWorkflowEvidence({
          store,
          noteKey: "parent-race-image-stage",
          task: taskAt(repo),
          fallbackRoot: repo,
          images: [{
            kind: "agent",
            clientItemId: "parent-race-image-stage",
            path: "evidence/screen.png",
            caption: "Focused screenshot",
            repositoryScope: "repo-01",
          }],
          now: 1,
        }),
      }),
      WorkflowImageEvidenceError,
    );
    assert.deepEqual(store.listWorkflowEvidence("parent-race-image-stage").images, []);

    const sha256 = (await import("node:crypto")).createHash("sha256")
      .update(outsideContent)
      .digest("hex");
    store.stageWorkflowEvidence("parent-race-capture", [{
      id: "parent-race-artifact",
      clientItemId: "parent-race-capture",
      sourceKind: "agent",
      evidenceKind: "text",
      sourceRoot: repo,
      sourceLocator: "evidence/focused.log",
      displayName: "focused.log",
      caption: "Focused output",
      repositoryScope: "repo-01",
      mimeType: "text/plain",
      bytes: Buffer.byteLength(outsideContent),
      sha256,
    }], 2);
    const binding = store.insertBinding({
      id: "parent-race-binding",
      workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey: "parent-race-capture",
      sessionId: "parent-race-session",
      sessionAgent: "codex",
      sessionName: "parent race",
      sessionCwd: repo,
      sessionRepoRoot: repo,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 5,
      now: 3,
    });
    const created = store.createInitialSubmission(
      { id: "parent-race-run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "parent-race", now: 4 },
      {
        id: "parent-race-submission",
        triggerSource: "manual",
        triggerKey: "parent-race",
        evidenceGroupKey: "manual:parent-race-capture:parent-race",
        context: {},
        evidence: {},
        now: 4,
      },
    );
    await assert.rejects(
      () => withParentDirectorySwap({
        targetPath,
        parentPath: evidenceDirectory,
        outsidePath: outside,
        action: () => captureSubmissionTextArtifacts(store, created.submission.id, 5),
      }),
      WorkflowImageEvidenceError,
    );
    assert.deepEqual(store.listSubmissionTextArtifacts(created.submission.id), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("secure agent staging accepts only contained gitignored raster files", async () => {
  const repo = tempDir("mission-workflow-image-repo-");
  const outside = join(home, "outside.png");
  const outsideDirectory = join(home, "outside-directory");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, ".gitignore"), "evidence/\n");
    mkdirSync(join(repo, "evidence"));
    writeFileSync(join(repo, "evidence", "screen.png"), PNG);
    writeFileSync(join(repo, "not-ignored.png"), PNG);
    writeFileSync(join(repo, "evidence", "spoof.png"), "not an image");
    writeFileSync(outside, PNG);
    mkdirSync(outsideDirectory);
    writeFileSync(join(outsideDirectory, "screen.png"), PNG);
    symlinkSync(outside, join(repo, "evidence", "link.png"));
    symlinkSync(outsideDirectory, join(repo, "linked-evidence"));

    const store = new WorkflowStore();
    const staged = await stageAgentWorkflowEvidence({
      store,
      noteKey: "note-security",
      task: taskAt(repo),
      fallbackRoot: repo,
      images: [{
        kind: "agent",
        clientItemId: "screen",
        path: "evidence/screen.png",
        caption: "The result is visible",
        repositoryScope: "repo-01",
      }],
    });
    assert.equal(staged.generation, 1);
    assert.equal(staged.images[0]?.mimeType, "image/png");

    const refused = async (path: string) => stageAgentWorkflowEvidence({
      store,
      noteKey: "note-security",
      task: taskAt(repo),
      fallbackRoot: repo,
      images: [{
        kind: "agent",
        clientItemId: `bad-${path}`,
        path,
        caption: "bad",
        repositoryScope: "repo-01",
      }],
    });
    await assert.rejects(refused("../outside.png"), WorkflowImageEvidenceError);
    await assert.rejects(refused(join(repo, "evidence", "screen.png")), WorkflowImageEvidenceError);
    await assert.rejects(refused("evidence/link.png"), WorkflowImageEvidenceError);
    await assert.rejects(refused("linked-evidence/screen.png"), WorkflowImageEvidenceError);
    await assert.rejects(refused("evidence"), WorkflowImageEvidenceError);
    await assert.rejects(refused("evidence/missing.png"), WorkflowImageEvidenceError);
    await assert.rejects(refused("evidence/screen.png\u0001"), WorkflowImageEvidenceError);
    await assert.rejects(refused("evidence/spoof.png"), WorkflowImageEvidenceError);
    await assert.rejects(refused("not-ignored.png"), /gitignored/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("canonical citations explain when no active workflow run receives the claim", async () => {
  const root = realpathSync(tempDir("mission-no-citation-run-"));
  try {
    const store = new WorkflowStore();
    const noteKey = "no-citation-run-note";
    const input = { store, noteKey, task: taskAt(root), fallbackRoot: root, images: [],
      coverage: [{ clientCriterionId: "claim", criterionId: "criterion-from-another-run", criterion: "The result works",
        proofClass: "focused_execution" as const, repositoryScope: "repo-01" as const, links: [] }] };
    for (const bound of [false, true]) {
      if (bound) store.insertBinding({ id: "no-citation-run-binding", workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
        noteKey, sessionId: "no-citation-run-session", sessionAgent: "codex", sessionName: "No run yet",
        sessionCwd: root, sessionRepoRoot: root, triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5, now: 1 });
      const before = store.listWorkflowEvidence(noteKey);
      await assert.rejects(stageAgentWorkflowEvidence(input), (error: unknown) => {
        assert.ok(error instanceof WorkflowImageEvidenceError);
        assert.equal(error.code, "unknown_criterion_id");
        assert.match(error.message, /No active workflow run receives repository scope repo-01/);
        assert.match(error.message, /omit criterionId until a repair message names the criteria/);
        return true;
      });
      assert.deepEqual(store.listWorkflowEvidence(noteKey), before);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("canonical citations must belong to every run receiving the claim's repository scope", async () => {
  const primary = realpathSync(tempDir("mission-citation-primary-"));
  const secondary = realpathSync(tempDir("mission-citation-secondary-"));
  const unbound = realpathSync(tempDir("mission-citation-unbound-"));
  try {
    const store = new WorkflowStore();
    const noteKey = "citation-scope-note";
    const canonical = join(home, "citation-canonical");
    execFileSync("git", ["init", canonical]);
    execFileSync("git", ["-C", canonical, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "commit", "--allow-empty", "-m", "fixture"]);
    execFileSync("git", ["-C", canonical, "worktree", "add", "-b", "secondary-proof", secondary]);
    const runs = [primary, secondary].map((root, index) => {
      const binding = store.insertBinding({
        id: `citation-binding-${index}`, workflowVersionId: IMAGE_WORKFLOW_VERSION_ID, noteKey,
        sessionId: "citation-session", sessionAgent: "codex", sessionName: "citations",
        sessionCwd: root, sessionRepoRoot: root, ...(index === 1 ? { repoRoot: canonical } : {}),
        triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5, now: 1,
      });
      const canonicalCriteria = [
        { id: `criterion-repo-${index + 1}`, text: `Repository ${index + 1} works`, material: true, suggestedProofClass: null },
        { id: "criterion-shared", text: "Both repositories work", material: true, suggestedProofClass: null },
      ];
      const snapshot = { ...context(), canonicalCriteria };
      const created = store.createInitialSubmission(
        { id: `citation-run-${index}`, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: `citation-source-${index}`, now: 2 },
        { id: `citation-source-${index}`, triggerSource: "manual", triggerKey: `citation-source-${index}`,
          context: workflowJson(snapshot), evidence: {}, now: 2 });
      if (index === 0) store.freezeRunCriteria(created.run.id, {
        intentFingerprint: created.run.intent!.fingerprint, constraints: [], acceptanceCriteria: [], canonicalCriteria,
        compaction: { status: "model", runner: "codex", model: "fake", error: null },
        compactedFromSubmissionId: created.submission.id, compactedAt: 2,
      });
      // The sibling uses the legacy latest-context fallback, while the primary has frozen criteria.
      return { ...created, canonicalCriteria };
    });
    const task = taskAt(primary, [secondary, unbound]);
    task.extraRepos[0]!.repoRoot = canonical;
    const input = { store, noteKey, task, fallbackRoot: primary, images: [] };
    const proof = { kind: "command" as const, clientItemId: "scope-proof", command: "check both repositories",
      exitCode: 0, output: "passed", caption: "Shared execution proof", repositoryScope: "all" as const };
    const claim = { clientCriterionId: "wrong-run", criterion: "A criterion owned by another run",
      proofClass: "focused_execution" as const, links: [{ clientItemId: proof.clientItemId, role: "execution" as const }] };
    const before = store.listWorkflowEvidence(noteKey);
    for (const [repositoryScope, criterionId] of [
      ["repo-01", "criterion-repo-2"],
      ["repo-02", "criterion-repo-1"],
      ["repo-03", "criterion-repo-1"],
      ["all", "criterion-repo-1"],
    ] as const) {
      await assert.rejects(stageAgentWorkflowEvidence({ ...input, commandOutputs: [proof],
        coverage: [{ ...claim, repositoryScope, criterionId }] }),
      (error: unknown) => {
        assert.ok(error instanceof WorkflowImageEvidenceError);
        assert.equal(error.code, "unknown_criterion_id");
        if (repositoryScope === "repo-03") assert.match(error.message, /No active workflow run receives repository scope repo-03/);
        else assert.match(error.message, /cites unknown criterionId/);
        return true;
      },
      `${repositoryScope} cannot borrow ${criterionId} from a different receiving run`);
      assert.deepEqual(store.listWorkflowEvidence(noteKey), before, "refusal stages neither proof nor claims and does not advance the generation");
    }
    const secondaryProof = { ...proof, clientItemId: "secondary-proof", repositoryScope: "repo-02" as const };
    const registered = await stageAgentWorkflowEvidence({ ...input, commandOutputs: [proof, secondaryProof], coverage: [
      { ...claim, clientCriterionId: "primary", repositoryScope: "repo-01", criterionId: "criterion-repo-1" },
      { ...claim, clientCriterionId: "secondary", repositoryScope: "repo-02", criterionId: "criterion-repo-2",
        links: [{ clientItemId: secondaryProof.clientItemId, role: "execution" }] },
      { ...claim, clientCriterionId: "shared", repositoryScope: "all", criterionId: "criterion-shared" },
    ] });
    for (const [index, source] of runs.entries()) {
      const child = store.createRepairSubmission({ id: `citation-repair-${index}`, runId: source.run.id, round: 2,
        triggerSource: "manual", triggerKey: `citation-repair-${index}`, evidenceGroupKey: "citation-shared-capture",
        context: {}, evidence: {}, now: 3 });
      await captureSubmissionTextArtifacts(store, child.submission.id, 3);
      assert.equal(child.submission.stagedImageGeneration, registered.generation);
      assert.deepEqual(store.submissionFrozenEvidenceIdentities(child.submission.id).map(item => item.clientItemId).sort(),
        index === 0 ? [proof.clientItemId] : [proof.clientItemId, secondaryProof.clientItemId].sort());
      const coverage = store.listSubmissionCoverage(child.submission.id);
      assert.deepEqual(coverage.map(c => c.clientCriterionId).sort(), [index === 0 ? "primary" : "secondary", "shared"]);
      const readiness = evaluateWorkflowEvidenceReadiness({ canonicalCriteria: source.canonicalCriteria, coverage,
        criterionMappings: reconcileWorkflowCriterionMappings(source.canonicalCriteria, coverage),
        evidence: store.submissionFrozenEvidenceIdentities(child.submission.id) });
      assert.equal(readiness.status, "ready", "each receiving run freezes only citations valid for its own criteria");
    }
  } finally {
    rmSync(primary, { recursive: true, force: true });
    rmSync(secondary, { recursive: true, force: true });
    rmSync(unbound, { recursive: true, force: true });
  }
});

test("citation validation recognises symlinked binding roots and pending canonical criteria", async () => {
  const root = realpathSync(tempDir("mission-citation-alias-"));
  const alias = `${root}-alias`;
  try {
    symlinkSync(root, alias, "dir");
    const store = new WorkflowStore();
    const noteKey = "citation-alias-note";
    const binding = store.insertBinding({ id: "citation-alias-binding", workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey, sessionId: "citation-alias-session", sessionAgent: "codex", sessionName: "Alias",
      sessionCwd: alias, sessionRepoRoot: alias, triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5, now: 1 });
    const created = store.createInitialSubmission(
      { id: "citation-alias-run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "citation-alias-first", now: 2 },
      { id: "citation-alias-first", triggerSource: "manual", triggerKey: "citation-alias-first", context: {}, evidence: {}, now: 2 });
    const claim = { clientCriterionId: "claim", criterionId: "canonical-alias", criterion: "The result works",
      proofClass: "focused_execution" as const, repositoryScope: "repo-01" as const, links: [] };
    const input = { store, noteKey, task: taskAt(root), fallbackRoot: root, images: [], coverage: [claim] };
    const before = store.listWorkflowEvidence(noteKey);
    await assert.rejects(stageAgentWorkflowEvidence(input), (error: unknown) => {
      assert.ok(error instanceof WorkflowImageEvidenceError);
      assert.match(error.message, /Canonical criteria have not been captured/);
      assert.match(error.message, /omit criterionId until a repair message names the criteria/);
      return true;
    });
    assert.deepEqual(store.listWorkflowEvidence(noteKey), before);
    store.freezeRunCriteria(created.run.id, { intentFingerprint: created.run.intent!.fingerprint,
      constraints: [], acceptanceCriteria: [], canonicalCriteria: [
        { id: claim.criterionId, text: claim.criterion, material: true, suggestedProofClass: null },
      ], compaction: { status: "model", runner: "codex", model: "fake", error: null },
      compactedFromSubmissionId: created.submission.id, compactedAt: 3 });
    const registered = await stageAgentWorkflowEvidence(input);
    assert.equal(registered.coverage?.[0]?.criterionId, claim.criterionId);
    assert.equal(store.workflowEvidenceGeneration(noteKey, alias), registered.generation);
    const captured = store.createRepairSubmission({ id: "citation-alias-retry", runId: created.run.id, round: 2,
      triggerSource: "manual", triggerKey: "citation-alias-retry", context: {}, evidence: {}, now: 4 });
    assert.equal(captured.submission.stagedImageGeneration, registered.generation);
    assert.equal(store.listSubmissionCoverage(captured.submission.id)[0]?.criterionId, claim.criterionId,
      "the accepted scoped citation also freezes for the symlinked receiving binding");
  } finally { rmSync(alias, { force: true }); rmSync(root, { recursive: true, force: true }); }
});

test("legacy canonical citations survive failed image captures with empty contexts", async () => {
  const root = realpathSync(tempDir("mission-legacy-citation-"));
  try {
    const store = new WorkflowStore();
    const noteKey = "legacy-citation-note";
    const binding = store.insertBinding({ id: "legacy-citation-binding", workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey, sessionId: "legacy-citation-session", sessionAgent: "codex", sessionName: "legacy citations",
      sessionCwd: root, sessionRepoRoot: root, triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5, now: 1 });
    const canonicalCriteria = [{ id: "canonical-legacy", text: "The result works", material: true, suggestedProofClass: null }];
    const snapshot = { ...context(), canonicalCriteria };
    const first = store.createInitialSubmission(
      { id: "legacy-citation-run", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "legacy-first", now: 2 },
      { id: "legacy-first", triggerSource: "manual", triggerKey: "legacy-first", context: workflowJson(snapshot), evidence: {}, now: 2 });
    store.updateSubmissionCapture(first.submission.id, { context: workflowJson(snapshot), evidence: {},
      fingerprint: "legacy-captured", repositoryFingerprint: "tree-1", status: "running" }, 2);
    assert.equal(store.getRun(first.run.id)?.criteria, null, "legacy criteria exist only in the captured context");
    for (const round of [2, 3]) {
      const failed = store.createRepairSubmission({ id: `legacy-failed-${round}`, runId: first.run.id, round,
        triggerSource: "manual", triggerKey: `legacy-failed-${round}`, context: {}, evidence: {}, now: round + 1 });
      store.failEvidencePreparation({ submissionId: failed.submission.id, kind: "capture", automatic: false,
        detail: { code: "image_changed", error: "Evidence image changed after it was staged" }, now: round + 1 });
    }
    const input = { store, noteKey, task: taskAt(root), fallbackRoot: root, images: [],
      commandOutputs: [{ kind: "command" as const, clientItemId: "legacy-proof", command: "check result", exitCode: 0,
        output: "passed", caption: "The result works", repositoryScope: "repo-01" as const }] };
    const claim = { clientCriterionId: "legacy-claim", criterionId: "canonical-legacy", criterion: "The result works",
      proofClass: "focused_execution" as const, repositoryScope: "repo-01" as const,
      links: [{ clientItemId: "legacy-proof", role: "execution" as const }] };
    const before = store.listWorkflowEvidence(noteKey);
    await assert.rejects(stageAgentWorkflowEvidence({ ...input, coverage: [{ ...claim, criterionId: "unknown" }] }),
      (error: unknown) => error instanceof WorkflowImageEvidenceError && error.code === "unknown_criterion_id");
    assert.deepEqual(store.listWorkflowEvidence(noteKey), before);
    await stageAgentWorkflowEvidence({ ...input, coverage: [claim] });
    const retry = store.createRepairSubmission({ id: "legacy-retry", runId: first.run.id, round: 4,
      triggerSource: "manual", triggerKey: "legacy-retry", context: {}, evidence: {}, now: 5 });
    await captureSubmissionTextArtifacts(store, retry.submission.id, 5);
    const coverage = store.listSubmissionCoverage(retry.submission.id);
    assert.equal(coverage[0]?.criterionId, "canonical-legacy");
    assert.equal(evaluateWorkflowEvidenceReadiness({ canonicalCriteria, coverage,
      criterionMappings: reconcileWorkflowCriterionMappings(canonicalCriteria, coverage),
      evidence: store.submissionFrozenEvidenceIdentities(retry.submission.id) }).status, "ready");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reservation freezes immutable bytes, supports all-scope fan-out, and prunes through the cleanup ledger", async () => {
  const primary = realpathSync(tempDir("mission-workflow-image-primary-"));
  const secondary = realpathSync(tempDir("mission-workflow-image-secondary-"));
  try {
    writeFileSync(join(primary, "screen.png"), PNG);
    writeFileSync(join(primary, "swap.png"), PNG);
    const store = new WorkflowStore();
    const leadBinding = store.insertBinding({
      id: "image-binding-lead",
      workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey: "image-note",
      sessionId: "image-session",
      sessionAgent: "codex",
      sessionName: "images",
      sessionCwd: primary,
      sessionRepoRoot: primary,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 5,
      now: 1,
    });
    const siblingBinding = store.insertBinding({
      id: "image-binding-sibling",
      workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey: "image-note",
      sessionId: "image-session",
      sessionAgent: "codex",
      sessionName: "images",
      sessionCwd: secondary,
      sessionRepoRoot: secondary,
      repoRoot: `${secondary}-canonical`,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 5,
      now: 1,
    });
    const sha256 = (await import("node:crypto")).createHash("sha256").update(PNG).digest("hex");
    const write = {
      id: "staged-all",
      clientItemId: "screen-all",
      sourceKind: "agent" as const,
      sourceRoot: primary,
      sourceLocator: "screen.png",
      displayName: "screen.png",
      caption: "The same completion result",
      repositoryScope: "all",
      mimeType: "image/png" as const,
      bytes: PNG.byteLength,
      sha256,
    };
    const swapWrite = {
      ...write,
      id: "staged-swap",
      clientItemId: "screen-swap",
      sourceLocator: "swap.png",
      displayName: "swap.png",
      caption: "A source that will change before capture",
    };
    assert.equal(store.stageWorkflowEvidence("image-note", [write, swapWrite], 2).generation, 1);
    assert.equal(
      store.stageWorkflowEvidence("image-note", [write, swapWrite], 3).generation,
      1,
      "idempotent replay",
    );

    const group = "manual:image-note:request";
    const lead = store.createInitialSubmission(
      { id: "image-run-lead", binding: leadBinding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "image-lead", now: 4 },
      {
        id: "image-submission-lead",
        triggerSource: "manual",
        triggerKey: "image-lead",
        evidenceGroupKey: group,
        context: {},
        evidence: {},
        now: 4,
      },
    );
    const sibling = store.createInitialSubmission(
      { id: "image-run-sibling", binding: siblingBinding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "image-sibling", now: 4 },
      {
        id: "image-submission-sibling",
        triggerSource: "manual",
        triggerKey: "image-sibling",
        evidenceGroupKey: group,
        context: {},
        evidence: {},
        now: 4,
      },
    );
    assert.equal(store.listReservedWorkflowEvidence(lead.submission.id).length, 2);
    assert.equal(store.listReservedWorkflowEvidence(sibling.submission.id).length, 2);
    assert.deepEqual(store.listWorkflowEvidence("image-note").images, []);
    const secondaryOnly = {
      ...write,
      id: "staged-secondary",
      clientItemId: "screen-secondary",
      sourceRoot: secondary,
      repositoryScope: "repo-02",
    };
    store.stageWorkflowEvidence("image-note", [write, secondaryOnly], 5);
    assert.deepEqual(
      store.listReservedWorkflowEvidence(lead.submission.id).map((item) => item.id),
      ["staged-all", "staged-swap"],
      "re-staging must not detach an item from the submission that already reserved it",
    );
    assert.deepEqual(
      store.listWorkflowEvidence("image-note").images.map((image) => image.id),
      ["staged-all", "staged-secondary"],
      "byte-identical re-registration returns the item to the tray for the NEXT submission",
    );
    assert.equal(
      store.workflowEvidenceGeneration("image-note", primary), 1,
      "re-registering existing bytes is not new evidence and must not move the generation",
    );
    assert.equal(store.workflowEvidenceGeneration("image-note", secondary), 2);
    store.removeWorkflowEvidence("image-note", secondaryOnly.clientItemId, 6);
    assert.equal(store.workflowEvidenceGeneration("image-note", primary), 1);
    assert.equal(store.workflowEvidenceGeneration("image-note", secondary), 3);

    writeFileSync(join(primary, "swap.png"), Buffer.concat([PNG, Buffer.from([0])]));
    await assert.rejects(
      () => captureSubmissionImages(store, lead.submission.id, 5),
      // Only `staged-swap` moved; `staged-all` is reserved by the same submission and intact.
      (error: unknown) => error instanceof WorkflowImageEvidenceError
        && error.code === "image_changed"
        && error.item?.displayName === "swap.png"
        && error.item?.clientItemId === "screen-swap",
    );
    assert.deepEqual(store.listSubmissionImages(lead.submission.id), []);
    store.setSubmissionState(lead.submission.id, "failed", 5);
    store.setRunState(lead.run.id, "blocked", "image_evidence_capture", { code: "image_changed" }, 5);
    const resumed = store.resumeCapture(
      lead.run.id,
      lead.submission.id,
      ["image_evidence_capture"],
      6,
    );
    assert.equal(resumed?.submission.id, lead.submission.id);
    assert.deepEqual(
      store.listReservedWorkflowEvidence(lead.submission.id).map((item) => item.id),
      ["staged-all", "staged-swap"],
    );
    writeFileSync(join(primary, "swap.png"), PNG);
    const leadImages = await captureSubmissionImages(store, lead.submission.id, 7);
    const siblingImages = await captureSubmissionImages(store, sibling.submission.id, 7);
    assert.equal(leadImages.length, 2);
    assert.equal(siblingImages.length, 2);
    assert.notEqual(leadImages[0]?.id, siblingImages[0]?.id);
    assert.equal(leadImages[0]?.sha256, siblingImages[0]?.sha256);
    rmSync(join(primary, "screen.png"));
    const inputs = resolveSubmissionImageInputs(store, lead.submission.id);
    assert.equal(inputs[0]?.sha256, sha256, "the runner reads the submission-owned copy");
    assert.equal(readSubmissionImageBody(store, lead.run.id, leadImages[0]!.id).data.byteLength, PNG.byteLength);
    assert.throws(
      () => readSubmissionImageBody(store, sibling.run.id, leadImages[0]!.id),
      (error: unknown) => error instanceof WorkflowImageEvidenceError && error.status === 404,
    );
    const audit = store.runExportDetail(lead.run.id);
    assert.deepEqual(audit?.evidenceImages?.[0]?.images.map((image) => image.id), leadImages.map((image) => image.id));
    const auditJson = JSON.stringify(audit?.evidenceImages);
    assert.doesNotMatch(auditJson, /storageRelativePath|sourceLocator|sourceRoot/);
    assert.doesNotMatch(auditJson, new RegExp(PNG.toString("base64")));

    const registry = new Registry();
    registry.applyDiscovery([{
      syntheticId: "image-session",
      agentSessionId: "image-note",
      agent: "codex",
      name: "images",
      nameSource: "process",
      cwd: primary,
      gitBranch: "feature",
      gitRoot: primary,
      repoRoot: primary,
      pid: 1,
      tty: "ttys-image",
      terminals: [],
      startedAt: 1,
    } as DiscoveredSession]);
    const manager = new WorkflowManager(registry, store);
    assert.equal(manager.supportsImageEvidence(BUILTIN_WORKFLOWS[0]!.definition.id), true);
    assert.equal(manager.supportsImageEvidence("missing-workflow"), false);
    const app = buildApp({
      registry,
      reviews: new ReviewManager(registry),
      tasks: new TaskManager(registry),
      queues: new QueueManager(registry),
      workflows: manager,
    });
    const retainedResponse = await app.request(
      `/api/workflow-runs/${lead.run.id}/images/${leadImages[0]!.id}`,
      { headers: { host: "127.0.0.1:7317" } },
    );
    assert.equal(retainedResponse.status, 200);
    assert.equal(retainedResponse.headers.get("content-type"), "image/png");
    assert.equal(retainedResponse.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(Buffer.from(await retainedResponse.arrayBuffer()), PNG);
    assert.equal(
      (await app.request(`/api/workflow-runs/${lead.run.id}/images/${leadImages[0]!.id}`, {
        headers: { host: "attacker.example" },
      })).status,
      403,
    );
    seedGoal(registry, "image-session", {
      text: "Preserve the image evidence",
      source: "heuristic",
      objective: "Preserve the image evidence",
      prompt: "Preserve the image evidence",
      focus: "Preserve the image evidence",
      relationship: "initial",
      rationale: "fixture",
      objectiveVersion: 3,
      promptRevision: 4,
      resolvedPromptRevision: 4,
      pendingPrompts: [],
    }, 7);
    const reattached = manager.reattachRetainedEvidence(leadBinding.id, {
      imageId: leadImages[0]!.id,
      clientItemId: "historical-screen",
      caption: "Reuse this exact retained observation",
      repositoryScope: "repo-01",
    }, 7);
    // By client id, not by position: the tray also holds the re-staged agent item now.
    const reattachedItem = reattached.images.find((image) => image.clientItemId === "historical-screen");
    assert.equal(reattachedItem?.sourceKind, "retained");
    assert.equal(reattachedItem?.episodeKey, "intent:3:4");
    const unrelatedBinding = store.insertBinding({
      id: "image-binding-unrelated",
      workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey: "another-note",
      sessionId: "image-session",
      sessionAgent: "codex",
      sessionName: "images",
      sessionCwd: primary,
      sessionRepoRoot: primary,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 5,
      now: 7,
    });
    assert.throws(
      () => manager.reattachRetainedEvidence(unrelatedBinding.id, {
        imageId: leadImages[0]!.id,
        clientItemId: "stolen-screen",
        caption: "This must not cross conversations",
        repositoryScope: "repo-01",
      }, 7),
      (error: unknown) => error instanceof WorkflowImageEvidenceError && error.code === "image_ownership",
    );

    const captured = WorkflowContextSnapshotSchema.parse(context(leadImages));
    captured.evidence.headOid = "a".repeat(40);
    captured.evidence.contentTreeOid = "b".repeat(40);
    store.updateSubmissionCapture(lead.submission.id, {
      context: workflowJson(captured),
      evidence: workflowJson(captured.evidence),
      fingerprint: "image-fingerprint",
      status: "running",
    }, 6);
    store.setSubmissionState(lead.submission.id, "completed", 7);
    store.stageWorkflowEvidence("image-note", [], 7, "intent:3:4", ["historical-screen", "screen-all"].map(clientItemId => ({
      id: `claim-${clientItemId}`, clientCriterionId: `claim-${clientItemId}`, criterion: `Show ${clientItemId}`,
      sourceRoot: primary, repositoryScope: "repo-01", proofClass: "visual",
      links: [{ clientItemId, role: "rendered_output" }],
    })));
    const next = store.createRepairSubmission({ id: "image-next", runId: lead.run.id, round: 2,
      triggerSource: "manual", triggerKey: "image-next", context: {}, evidence: {}, now: 7 });
    const check = (evidence: typeof captured.evidence) =>
      store.excludeStaleRetainedEvidence(leadBinding, next.submission.id, evidence);
    const reserved = () => store.listReservedWorkflowEvidence(next.submission.id).map(item => item.clientItemId);
    const claims = () => store.listSubmissionCoverage(next.submission.id).map(claim => claim.clientCriterionId);
    check(captured.evidence);
    assert.deepEqual(reserved(), ["screen-all", "historical-screen"]);
    assert.deepEqual(claims(), ["claim-historical-screen", "claim-screen-all"]);
    for (const change of ["headOid", "contentTreeOid", "reattach"] as const) {
      openDb().exec("SAVEPOINT stale_image");
      try {
        if (change === "reattach") store.beginFreshReview(lead.run.id, 2, "reattach");
        const evidence = change === "reattach" ? captured.evidence : { ...captured.evidence, [change]: "c".repeat(40) };
        check(evidence);
        check(evidence);
        store.freezeDeferredSubmissionCoverage({ submissionId: next.submission.id });
        assert.deepEqual(reserved(), ["screen-all"]);
        assert.deepEqual(claims(), ["claim-screen-all"]);
        assert.equal(store.listEvents(lead.run.id).filter(event => event.kind === "retained_image_skipped").length, 1);
        assert.deepEqual(store.listSubmissionImages(lead.submission.id), leadImages);
      } finally {
        openDb().exec("ROLLBACK TO stale_image; RELEASE stale_image");
      }
    }
    const nextSnapshot = WorkflowContextSnapshotSchema.parse(context([]));
    store.updateSubmissionCapture(next.submission.id, {
      context: workflowJson(nextSnapshot), evidence: workflowJson(nextSnapshot.evidence),
      fingerprint: "next-image-fingerprint", status: "running",
    }, 7);
    store.setSubmissionState(next.submission.id, "completed", 7);
    store.beginFreshReview(lead.run.id, 2);
    const refused = await app.request(`/api/workflow-bindings/${leadBinding.id}/evidence/reattach`, {
      method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1:7317", origin: "http://127.0.0.1:7317" },
      body: JSON.stringify({ imageId: leadImages[0]!.id, clientItemId: "previous-owner",
        caption: "Old review", repositoryScope: "repo-01" }),
    });
    assert.equal(refused.status, 403, await refused.clone().text());
    assert.partialDeepStrictEqual(await refused.json(), { code: "image_ownership" });

    store.setRunState(lead.run.id, "completed", "complete", {}, 7);
    const retention = store.runRetention({
      mode: "legacy",
      rawEvidenceBefore: 8,
      completedRunsBefore: 0,
      maxCompletedRuns: 100,
      now: 9,
    });
    assert.deepEqual(retention.compactedRunIds, [lead.run.id]);
    assert.equal(store.listSubmissionImages(lead.submission.id)[0]?.availability, "pruned");
    const pruned = WorkflowContextSnapshotSchema.parse(store.getSubmission(lead.submission.id)?.context);
    assert.equal(pruned.evidence.retention?.state, "pruned");
    assert.equal(pruned.evidence.retention?.state === "pruned" ? pruned.evidence.retention.imageCount : -1, 2);
    // Every image in this fixture is the same PNG, so all four frozen rows across both runs
    // share one body. Pruning the lead run must not queue it while the sibling run's retained
    // rows still read it, which is why nothing is pending here.
    assert.equal(store.workflowStatusCounts().pendingEvidenceImageCleanup, 0);
    assert.equal(await workflowEvidenceOrphanCount(store), 0, "a shared body is referenced, not orphaned");
    const retainedPath = inputs[0]!.path;
    await reconcileWorkflowEvidenceFiles(store);
    assert.equal(existsSync(retainedPath), true, "the sibling run still reads these bytes");
    assert.equal(store.workflowStatusCounts().pendingEvidenceImageCleanup, 0);
    assert.equal(await workflowEvidenceOrphanCount(store), 0);
    // The lead's own rows are pruned regardless: availability is per row, and a Persona of
    // this run can no longer read bodies this run gave up.
    assert.equal(
      (await app.request(`/api/workflow-runs/${lead.run.id}/images/${leadImages[0]!.id}`, {
        headers: { host: "127.0.0.1:7317" },
      })).status,
      410,
    );
    assert.throws(
      () => readSubmissionImageBody(store, lead.run.id, leadImages[0]!.id),
      (error: unknown) => error instanceof WorkflowImageEvidenceError && error.status === 410,
    );
    // The last reader gives it up and the body finally goes.
    const siblingCaptured = WorkflowContextSnapshotSchema.parse(context(siblingImages));
    store.updateSubmissionCapture(sibling.submission.id, {
      context: workflowJson(siblingCaptured),
      evidence: workflowJson(siblingCaptured.evidence),
      fingerprint: "sibling-fingerprint",
      status: "running",
    }, 10);
    store.setSubmissionState(sibling.submission.id, "completed", 10);
    store.setRunState(sibling.run.id, "completed", "complete", {}, 10);
    store.runRetention({
      mode: "legacy",
      rawEvidenceBefore: 11,
      completedRunsBefore: 0,
      maxCompletedRuns: 100,
      now: 12,
    });
    assert.equal(store.workflowStatusCounts().pendingEvidenceImageCleanup, 1);
    await reconcileWorkflowEvidenceFiles(store);
    assert.equal(existsSync(retainedPath), false, "the last reference released deletes it once");
    assert.equal(store.workflowStatusCounts().pendingEvidenceImageCleanup, 0);
  } finally {
    rmSync(primary, { recursive: true, force: true });
    rmSync(secondary, { recursive: true, force: true });
  }
});

test("a borrowed body reclaimed mid-capture is rewritten, not frozen as a dangling reference", async () => {
  const checkout = realpathSync(tempDir("mission-workflow-image-borrow-"));
  try {
    const shared = Buffer.concat([PNG, Buffer.from("borrowed", "utf8")]);
    const other = Buffer.concat([PNG, Buffer.from("other", "utf8")]);
    writeFileSync(join(checkout, "shared.png"), shared);
    writeFileSync(join(checkout, "other.png"), other);
    const { createHash } = await import("node:crypto");
    const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    const store = new WorkflowStore();
    const binding = store.insertBinding({
      id: "borrow-binding",
      workflowVersionId: IMAGE_WORKFLOW_VERSION_ID,
      noteKey: "borrow-note",
      sessionId: "borrow-session",
      sessionAgent: "codex",
      sessionName: "borrow",
      sessionCwd: checkout,
      sessionRepoRoot: checkout,
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 5,
      now: 1,
    });
    const image = (id: string, clientItemId: string, locator: string, data: Buffer) => ({
      id,
      clientItemId,
      sourceKind: "agent" as const,
      sourceRoot: checkout,
      sourceLocator: locator,
      displayName: locator,
      caption: `Evidence from ${locator}`,
      repositoryScope: "all",
      mimeType: "image/png" as const,
      bytes: data.byteLength,
      sha256: digest(data),
    });

    // The first submission writes the body a later capture will borrow.
    store.stageWorkflowEvidence("borrow-note", [
      image("borrow-a", "shared-first", "shared.png", shared),
    ], 2);
    const first = store.createInitialSubmission(
      { id: "borrow-run-1", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "borrow-1", now: 3 },
      { id: "borrow-sub-1", triggerSource: "manual", triggerKey: "borrow-1", context: {}, evidence: {}, now: 3 },
    );
    await captureSubmissionImages(store, first.submission.id, 3);
    const lentPath = store.submissionImageStorageRecords(first.submission.id)[0]!.storageRelativePath;

    // The second submission borrows it, then loses it while reading its OTHER source. Retention
    // sweeps on a timer and deletes queued bodies, and the row that would have protected this
    // one does not exist until the capture finalizes.
    store.stageWorkflowEvidence("borrow-note", [
      image("borrow-b", "shared-again", "shared.png", shared),
      image("borrow-c", "other", "other.png", other),
    ], 4);
    const second = store.createInitialSubmission(
      { id: "borrow-run-2", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "borrow-2", now: 5 },
      { id: "borrow-sub-2", triggerSource: "manual", triggerKey: "borrow-2", context: {}, evidence: {}, now: 5 },
    );
    const captured = await withBodyDeletedDuringOpen({
      triggerPath: join(checkout, "other.png"),
      bodyPath: resolveEvidenceStoragePath(lentPath),
      action: () => captureSubmissionImages(store, second.submission.id, 5),
    });
    assert.equal(captured.length, 2);

    const records = store.submissionImageStorageRecords(second.submission.id);
    const borrowed = records.find((record) => record.sha256 === digest(shared))!;
    assert.notEqual(
      borrowed.storageRelativePath,
      lentPath,
      "the reclaimed body is not frozen as a dangling reference",
    );
    assert.equal(
      existsSync(resolveEvidenceStoragePath(borrowed.storageRelativePath)),
      true,
      "it is rewritten to a path this submission owns",
    );
    // The whole point: every reader of this submission still resolves.
    const inputs = resolveSubmissionImageInputs(store, second.submission.id);
    assert.equal(inputs.length, 2);
    assert.equal(
      readSubmissionImageBody(store, second.run.id, borrowed.id).data.byteLength,
      shared.byteLength,
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
