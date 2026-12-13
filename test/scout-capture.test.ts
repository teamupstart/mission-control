import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  truncateSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import {
  ARCHIVE_PRIMARY_REPORT_PATH,
  ARCHIVE_LIMITS,
  parseArchiveManifest,
  type ArchiveManifestPromptTrail,
} from "../src/shared/archives.ts";
import {
  SCOUT_REPORT_PATH_SHAPE,
  scoutReportSlug,
} from "../src/shared/scouts.ts";
import { validReportHtml } from "./helpers/archive-fixture.ts";
import { tempDir } from "./temp-root.mjs";

/**
 * The capture mechanism: what reaches a bundle, what is refused by name, and what a
 * published archive proves about the bytes it holds.
 *
 * Everything here runs against REAL checkouts - real git repositories, real symlinks, real
 * files mutated mid-copy - because every defence being tested is a filesystem defence. A
 * fake checkout would prove the code branches, not that the branch it took was correct about
 * the disk.
 */

const home = tempDir("mission-scout-capture-");
process.env.MISSION_HOME = home;

const { captureArchive } = await import("../src/server/archives/capture.ts");
const { ArchiveCaptureStore, clearArchiveCaptureJobs, archiveOperationKey } = await import(
  "../src/server/archives/capture-store.ts"
);
const { closeDb, openDb } = await import("../src/server/db.ts");
const { verifyArchiveBundle } = await import("../src/server/archives/bundle.ts");

const db = openDb();
const library = realpathSync(mkdirp(join(home, "scouts")));
const PRODUCER = "11111111-2222-4333-8444-555555555555";

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => clearArchiveCaptureJobs(db));

function mkdirp(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

let checkouts = 0;

/** A real git checkout with a `.gitignore`, so the ignore rules are git's rather than ours. */
function makeCheckout(files: Record<string, string> = {}): string {
  const root = mkdirp(join(home, `checkout-${++checkouts}`));
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), "secrets/\n*.local\n");
  for (const [relative, contents] of Object.entries(files)) {
    mkdirp(join(root, relative.split("/").slice(0, -1).join("/") || "."));
    writeFileSync(join(root, relative), contents);
  }
  return realpathSync(root);
}

interface JobSpec {
  root: string | null;
  reportPath?: string;
  summary?: string;
  tags?: string[];
  supporting?: Array<{ repoSlot: string; path: string }>;
  files?: Array<{ repoSlot: string; path: string }>;
  extraRoots?: Array<{ slot: string; root: string | null; label: string }>;
  taskId?: string;
  title?: string;
  question?: string | null;
  prompts?: ArchiveManifestPromptTrail | null;
}

/** A reserved job, optionally carrying a submission, exactly as the manager would build it. */
function makeJob(spec: JobSpec) {
  const store = new ArchiveCaptureStore(db);
  const taskId = spec.taskId ?? `task-${++checkouts}`;
  const job = store.reserve({
    kind: "scout",
    taskId,
    sessionId: "sess-1",
    episodeId: "ep-1",
    producerId: PRODUCER,
    title: spec.title ?? "Resume permission loss",
    question: spec.question === undefined ? "Why did a resumed agent lose repository permissions?" : spec.question,
    prompts: spec.prompts ?? null,
    origin: { agent: "claude", model: "opus", source: "manual" },
    repos: [
      { slot: "repo-01", label: "demo", root: spec.root, head: null, primary: true },
      ...(spec.extraRoots ?? []).map((entry) => ({
        slot: entry.slot,
        label: entry.label,
        root: entry.root,
        head: null,
        primary: false,
      })),
    ],
  });
  if (spec.reportPath === undefined) return { store, job, key: archiveOperationKey(taskId, "ep-1") };
  const updated = store.recordSubmission(job.operationKey, {
    reportPath: spec.reportPath,
    summary: spec.summary ?? "Resume rebuilt the session without replaying the grant.",
    tags: spec.tags ?? ["resume"],
    supporting: spec.supporting ?? [],
    files: spec.files,
  })!;
  return { store, job: updated, key: updated.operationKey };
}

const deps = { libraryRoot: library, producerLabel: "a laptop" };

// ---------------------------------------------------------------------------
// What a capture claims to be
// ---------------------------------------------------------------------------

test("a published manifest declares the kind its job was reserved with", async () => {
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const manifest = parseArchiveManifest(
    JSON.parse(readFileSync(join(library, job.producerId, job.archiveId, "manifest.json"), "utf8")),
  );
  assert.equal(manifest.ok, true);
  if (!manifest.ok) return;
  assert.equal(manifest.manifest.kind, "scout");
});

test("capture publishes the frozen short title and full initial prompt beyond the question preview", async () => {
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  const intent = `${"long intent ".repeat(120)}the durable ending`;
  const prompts: ArchiveManifestPromptTrail = {
    entries: [
      { kind: "initial", text: intent, at: null },
      { kind: "follow_up", text: "Also compare Pi.", at: "2026-08-14T15:18:00.000Z" },
    ],
    truncated: false,
  };
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    title: "Resume permission loss",
    question: intent.slice(0, 1_000),
    prompts,
  });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const parsed = parseArchiveManifest(
    JSON.parse(readFileSync(join(library, job.producerId, job.archiveId, "manifest.json"), "utf8")),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.manifest.archive.title, "Resume permission loss");
  assert.equal(parsed.manifest.archive.question?.length, 1_000);
  assert.equal(parsed.manifest.archive.prompts?.entries[0]?.text, intent);
  assert.equal(parsed.manifest.archive.prompts?.entries[1]?.text, "Also compare Pi.");
});

test("a retry returns the title and prompt trail frozen by the first reservation", () => {
  const store = new ArchiveCaptureStore(db);
  const base = {
    kind: "scout" as const,
    taskId: "immutable-reservation",
    sessionId: "session-1",
    episodeId: "episode-1",
    producerId: PRODUCER,
    title: "First live title",
    question: "first intent",
    prompts: {
      entries: [{ kind: "initial" as const, text: "first intent", at: null }],
      truncated: false,
    },
    origin: { agent: "claude", model: "opus", source: "manual" },
    repos: [],
  };
  const first = store.reserve(base);
  const replay = store.reserve({
    ...base,
    sessionId: "session-2",
    title: "Later renamed title",
    question: "later intent",
    prompts: {
      entries: [{ kind: "initial", text: "later intent", at: null }],
      truncated: true,
    },
  });
  assert.equal(replay.archiveId, first.archiveId);
  assert.equal(replay.sessionId, "session-2", "recoverable locators may refresh");
  assert.equal(replay.title, "First live title");
  assert.equal(replay.question, "first intent");
  assert.deepEqual(replay.prompts, first.prompts);
});

test("a kind with no planner is refused by name rather than published empty", async () => {
  // `ARCHIVE_KINDS` is the append-only vocabulary a manifest may DECLARE, and this build can
  // read every member of it - a bundle from a newer Mission Control should be listed for what
  // it is rather than refused over a name. Writing is the opposite question, and the planner
  // registry is deliberately `Partial` so it can answer no. Both shipped kinds have planners
  // now, so proving that still holds needs a kind from a build that does not exist yet, which
  // is exactly the case the refusal is for: it must not publish an empty bundle claiming to
  // preserve work it has no rule for.
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  const outcome = await captureArchive({ ...job, kind: "retro" as typeof job.kind }, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.deepEqual(outcome.problems, ["this build cannot capture a retro archive"]);
  assert.equal(
    existsSync(join(library, job.producerId, job.archiveId)),
    false,
    "nothing may be written for a kind this build has no rule for",
  );
});

// ---------------------------------------------------------------------------
// The happy path, and what it actually wrote
// ---------------------------------------------------------------------------

test("a submitted report publishes the whole report directory with exact bytes and digests", async () => {
  const report = validReportHtml();
  const root = makeCheckout({
    "docs/reports/resume/report.html": report,
    "docs/reports/resume/evidence.csv": "when,what\n1,grant missing\n",
    "docs/reports/resume/nested/trace.txt": "a trace",
    "docs/reports/resume/.DS_Store": "junk",
    "evidence/resume-debug.log": "a log line",
    "secrets/token.txt": "nope",
  });
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [{ repoSlot: "repo-01", path: "evidence/resume-debug.log" }],
  });

  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  if (!outcome.ok) return;
  assert.equal(outcome.captureStatus, "complete");
  assert.equal(outcome.replayed, false);

  const bundle = join(library, outcome.identity.producerId, outcome.identity.archiveId);
  // The report's own bytes, unchanged. Rewriting a finished report - even to fix a link - is
  // the one thing the format forbids, because the archive is what somebody else will read.
  assert.equal(readFileSync(join(bundle, ARCHIVE_PRIMARY_REPORT_PATH), "utf8"), report);
  assert.equal(readFileSync(join(bundle, "report/evidence.csv"), "utf8"), "when,what\n1,grant missing\n");
  assert.equal(readFileSync(join(bundle, "report/nested/trace.txt"), "utf8"), "a trace");
  assert.equal(
    readFileSync(join(bundle, "artifacts/repo-01/evidence/resume-debug.log"), "utf8"),
    "a log line",
  );

  const manifest = parseArchiveManifest(JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")));
  assert.equal(manifest.ok, true);
  if (!manifest.ok) return;
  // Provenance is SERVER-DERIVED. The scout said none of this.
  assert.equal(manifest.manifest.archive.title, "Resume permission loss");
  assert.equal(manifest.manifest.origin.agent, "claude");
  assert.deepEqual(manifest.manifest.archive.tags, ["resume"]);
  assert.equal(manifest.manifest.producer.label, "a laptop");
  const roles = manifest.manifest.artifacts.map((artifact) => `${artifact.role}:${artifact.archivePath}`);
  assert.deepEqual(roles.sort(), [
    "primary_report:report/report.html",
    "report_companion:report/evidence.csv",
    "report_companion:report/nested/trace.txt",
    "supporting:artifacts/repo-01/evidence/resume-debug.log",
  ].sort());
  // Hidden entries cannot be archive paths at all, so they are skipped rather than published
  // under a name the format refuses.
  assert.ok(!roles.some((role) => role.includes(".DS_Store")));

  // And the whole thing verifies through the same importer a stranger's bundle goes through.
  const read = await verifyArchiveBundle(library, outcome.identity);
  assert.equal(read.kind, "verified");
});

test("nothing a scout did not name is captured, including ignored and unrelated files", async () => {
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "src/server/registry.ts": "export const x = 1;",
    "notes.local": "ignored by the checkout",
  });
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.artifactCount, 1, "only the report; a checkout is not a deliverable");
});

test("an explicitly named ignored file is refused by name rather than archived", async () => {
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "secrets/token.txt": "nope",
  });
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [{ repoSlot: "repo-01", path: "secrets/token.txt" }],
  });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /secrets\/token\.txt is ignored by git/);
});

test("an ignored non-hidden report companion is refused by name rather than archived", async () => {
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "docs/reports/resume/credentials.local": "must stay in the checkout",
  });
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(
    outcome.problems.join(" "),
    /docs\/reports\/resume\/credentials\.local.*is ignored by git and was not archived/,
  );
  const read = await verifyArchiveBundle(library, {
    producerId: PRODUCER,
    archiveId: job.archiveId,
  });
  assert.equal(read.kind, "absent");
});

test("every offending path is named at once, so one correction fixes them all", async () => {
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [
      { repoSlot: "repo-01", path: "missing-one.txt" },
      { repoSlot: "repo-01", path: "missing-two.txt" },
      { repoSlot: "repo-09", path: "anything.txt" },
    ],
  });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.problems.length, 3);
  assert.match(outcome.problems.join(" "), /missing-one\.txt/);
  assert.match(outcome.problems.join(" "), /missing-two\.txt/);
  assert.match(outcome.problems.join(" "), /repo-09 is not a repository slot this task issued/);
});

// ---------------------------------------------------------------------------
// Containment
// ---------------------------------------------------------------------------

test("a supporting path that escapes the checkout is refused", async () => {
  const outside = mkdirp(join(home, "outside"));
  writeFileSync(join(outside, "secret.txt"), "not yours");
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [{ repoSlot: "repo-01", path: "../outside/secret.txt" }],
  });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /leaves the checkout|cannot be represented/);
});

test("a symlink anywhere on a supporting path is refused, leaf or directory", async () => {
  const outside = mkdirp(join(home, "linked-target"));
  writeFileSync(join(outside, "secret.txt"), "not yours");
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  symlinkSync(join(outside, "secret.txt"), join(root, "leaf-link.txt"));
  symlinkSync(outside, join(root, "dir-link"));

  for (const path of ["leaf-link.txt", "dir-link/secret.txt"]) {
    const { job } = makeJob({
      root,
      reportPath: "docs/reports/resume/report.html",
      supporting: [{ repoSlot: "repo-01", path }],
    });
    const outcome = await captureArchive(job, deps);
    assert.equal(outcome.ok, false, `${path} should be refused`);
    if (outcome.ok) continue;
    assert.match(outcome.problems.join(" "), /symbolic link/);
  }
});

test("a parent symlink swap cannot redirect a validated source outside the checkout", async () => {
  const outside = mkdirp(join(home, `parent-swap-${++checkouts}`));
  writeFileSync(join(outside, "secret.txt"), "outside bytes that must not be archived");
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "evidence/secret.txt": "validated checkout bytes",
  });
  const source = join(root, "evidence/secret.txt");
  const sourceParent = join(root, "evidence");
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [{ repoSlot: "repo-01", path: "evidence/secret.txt" }],
  });
  let swapped = false;
  const outcome = await captureArchive(job, {
    ...deps,
    beforeCopy: async (plannedSource) => {
      if (plannedSource !== source) return;
      rmSync(sourceParent, { recursive: true, force: true });
      symlinkSync(outside, sourceParent, "dir");
      swapped = true;
    },
  });

  assert.equal(swapped, true, "the parent changed after validation and before open");
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /changed after its checkout path was validated/);
  const read = await verifyArchiveBundle(library, {
    producerId: PRODUCER,
    archiveId: job.archiveId,
  });
  assert.equal(read.kind, "absent");
});

test("a companion directory swap cannot redirect discovery outside the checkout", async () => {
  const outside = mkdirp(join(home, `companion-dir-swap-${++checkouts}`));
  writeFileSync(join(outside, "secret.txt"), "outside bytes that must not be archived");
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "docs/reports/resume/evidence/inside.txt": "validated checkout bytes",
  });
  const sourceParent = join(root, "docs/reports/resume/evidence");
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  let swapped = false;
  const outcome = await captureArchive(job, {
    ...deps,
    beforeCompanionDirectory: async (directory) => {
      if (directory !== sourceParent) return;
      rmSync(sourceParent, { recursive: true, force: true });
      symlinkSync(outside, sourceParent, "dir");
      swapped = true;
    },
  });

  assert.equal(swapped, true, "the directory changed after inspection and before descent");
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /evidence.*symbolic link/);
  const read = await verifyArchiveBundle(library, {
    producerId: PRODUCER,
    archiveId: job.archiveId,
  });
  assert.equal(read.kind, "absent");
});

test("a submitted report with a symlinked companion is refused rather than called complete", async () => {
  const outside = mkdirp(join(home, "companion-target"));
  writeFileSync(join(outside, "secret.txt"), "not yours");
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "docs/reports/resume/bad\\name.txt": "cannot be represented in a bundle",
  });
  symlinkSync(join(outside, "secret.txt"), join(root, "docs/reports/resume/linked.txt"));

  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.problems.length, 2, "every automatically omitted companion is a problem");
  assert.match(outcome.problems.join(" "), /docs\/reports\/resume\/linked\.txt.*symbolic link/);
  assert.match(outcome.problems.join(" "), /bad\\name\.txt.*cannot be represented/);
  const read = await verifyArchiveBundle(library, {
    producerId: PRODUCER,
    archiveId: job.archiveId,
  });
  assert.equal(read.kind, "absent");
});

test("a supporting file already beside the report is refused rather than archived twice", async () => {
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "docs/reports/resume/evidence.csv": "a,b\n",
  });
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [{ repoSlot: "repo-01", path: "docs/reports/resume/evidence.csv" }],
  });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /already captured with the report directory/);
});

// ---------------------------------------------------------------------------
// The static-HTML contract, enforced against the STAGED bundle
// ---------------------------------------------------------------------------

test("a report that would execute or reach the network never reaches the library", async () => {
  const cases: Array<[string, string]> = [
    ["a script tag", "<!doctype html><html><body><script>alert(1)</script></body></html>"],
    ["an external image", '<!doctype html><html><body><img src="https://example.com/a.png"></body></html>'],
    ["an event handler", '<!doctype html><html><body><div onclick="go()">x</div></body></html>'],
  ];
  for (const [label, html] of cases) {
    const root = makeCheckout({ "docs/reports/resume/report.html": html });
    const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
    const outcome = await captureArchive(job, deps);
    assert.equal(outcome.ok, false, `${label} should be refused`);
    if (outcome.ok) continue;
    assert.match(outcome.problems.join(" "), /not a static report/);
    // And the refusal happened in staging: no half-archive is visible in the library.
    const read = await verifyArchiveBundle(library, { producerId: PRODUCER, archiveId: job.archiveId });
    assert.equal(read.kind, "absent");
  }
});

test("a report linking to a companion that was not captured is refused", async () => {
  // The companion is hidden, so it cannot be an archive path - and the link would dangle.
  const root = makeCheckout({
    "docs/reports/resume/report.html":
      '<!doctype html><html><body><a href=".hidden.csv">data</a></body></html>',
    "docs/reports/resume/.hidden.csv": "a,b\n",
  });
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /not a static report/);
});

test("a report path that is not the convention is refused with the required shape", async () => {
  const root = makeCheckout({ "docs/report.html": validReportHtml() });
  const { job } = makeJob({ root, reportPath: "docs/report.html" });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), new RegExp(SCOUT_REPORT_PATH_SHAPE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

// ---------------------------------------------------------------------------
// Idempotency, conflict, and publication boundaries
// ---------------------------------------------------------------------------

test("a replay returns the existing archive rather than publishing a second one", async () => {
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });

  const first = await captureArchive(job, deps);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.replayed, false);

  const second = await captureArchive(job, deps);
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.replayed, true);
  assert.deepEqual(second.identity, first.identity, "one operation, one archive");
});

test("a final key that already holds an archive is a conflict, never an overwrite", async () => {
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml("first") });
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  const first = await captureArchive(job, deps);
  assert.equal(first.ok, true);
  if (!first.ok) return;

  // Damage the published manifest so the replay check cannot accept it, then capture again
  // under the same identity: the directory is there, and it must not be replaced.
  writeFileSync(join(library, job.producerId, job.archiveId, "manifest.json"), "{ not json");
  const second = await captureArchive(job, deps);
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.conflict, true);
  assert.match(second.problems.join(" "), /an archive already exists/);
  assert.equal(
    readFileSync(join(library, job.producerId, job.archiveId, "manifest.json"), "utf8"),
    "{ not json",
    "both sides survive a conflict",
  );
});

test("a failed rename leaves nothing in the library and no staging residue", async () => {
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  const outcome = await captureArchive(job, {
    ...deps,
    rename: () => Promise.reject(new Error("disk went away")),
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /disk went away/);
  const read = await verifyArchiveBundle(library, { producerId: PRODUCER, archiveId: job.archiveId });
  assert.equal(read.kind, "absent");

  // And the operation is still retryable: nothing about the failure consumed the identity.
  const retry = await captureArchive(job, deps);
  assert.equal(retry.ok, true);
});

test("a file that changes while it is being archived fails the whole operation", async () => {
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  const target = join(root, "big.txt");
  writeFileSync(target, "x".repeat(1024 * 1024));
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [{ repoSlot: "repo-01", path: "big.txt" }],
  });
  // Rewritten with different content and a different mtime while the copy is in flight.
  const churn = setInterval(() => {
    try {
      writeFileSync(target, "y".repeat(1024 * 1024 + Math.floor(Math.random() * 64)));
    } catch {
      // The file may be mid-read; a failed write here is not the assertion.
    }
  }, 1);
  let outcome;
  try {
    outcome = await captureArchive(job, deps);
  } finally {
    clearInterval(churn);
  }
  // Either the copy caught the change, or it did not race at all and published cleanly. The
  // one outcome that must never happen is a published archive whose digest does not describe
  // the bytes beside it, which the importer below would catch.
  if (outcome.ok) {
    const read = await verifyArchiveBundle(library, outcome.identity);
    assert.equal(read.kind, "verified", "a published archive always describes its own bytes");
  } else {
    assert.match(outcome.problems.join(" "), /changed while it was being archived|exceeds/);
  }
});

// ---------------------------------------------------------------------------
// Multi-repository capture
// ---------------------------------------------------------------------------

test("a supporting file is read from the checkout its slot names", async () => {
  const primary = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  const secondary = makeCheckout({ "notes/other.md": "from the second repo" });
  const { job } = makeJob({
    root: primary,
    reportPath: "docs/reports/resume/report.html",
    extraRoots: [{ slot: "repo-02", root: secondary, label: "sibling" }],
    supporting: [{ repoSlot: "repo-02", path: "notes/other.md" }],
  });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  if (!outcome.ok) return;
  const bundle = join(library, outcome.identity.producerId, outcome.identity.archiveId);
  assert.equal(readFileSync(join(bundle, "artifacts/repo-02/notes/other.md"), "utf8"), "from the second repo");
  const manifest = parseArchiveManifest(JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")));
  assert.equal(manifest.ok, true);
  if (!manifest.ok) return;
  assert.deepEqual(
    manifest.manifest.origin.repositories.map((repo) => repo.slot),
    ["repo-01", "repo-02"],
    "every slot the task issued is described, in order",
  );
});

// ---------------------------------------------------------------------------
// Recovery, when nothing was submitted
// ---------------------------------------------------------------------------

test("exactly one conventional report is recovered as a complete archive", async () => {
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "docs/reports/resume/evidence.csv": "a,b\n",
  });
  const { job } = makeJob({ root });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.captureStatus, "complete");
  assert.equal(outcome.artifactCount, 2);
  const bundle = join(library, outcome.identity.producerId, outcome.identity.archiveId);
  const manifest = parseArchiveManifest(JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")));
  assert.equal(manifest.ok, true);
  if (!manifest.ok) return;
  // No summary was invented for it. A recovered archive says what was written, not what a
  // model might have said about it.
  assert.equal(manifest.manifest.archive.summary, null);
});

test("a recovered report with a symlinked companion is an honest partial", async () => {
  const outside = mkdirp(join(home, "recovered-companion-target"));
  writeFileSync(join(outside, "secret.txt"), "not yours");
  const root = makeCheckout({ "docs/reports/resume/report.html": validReportHtml() });
  symlinkSync(join(outside, "secret.txt"), join(root, "docs/reports/resume/linked.txt"));

  const { job } = makeJob({ root });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.captureStatus, "partial");
  const bundle = join(library, outcome.identity.producerId, outcome.identity.archiveId);
  const manifest = parseArchiveManifest(JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")));
  assert.equal(manifest.ok, true);
  if (!manifest.ok) return;
  assert.equal(manifest.manifest.missing[0]?.expectedSource, "docs/reports/resume/linked.txt");
  assert.match(manifest.manifest.missing[0]?.reason ?? "", /symbolic link/);
});

test("an ignored recovered primary report becomes a named partial and is not archived", async () => {
  const root = makeCheckout({
    ".gitignore": "docs/reports/\n",
    "docs/reports/resume/report.html": validReportHtml(),
  });
  const { job } = makeJob({ root });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.captureStatus, "partial");
  assert.equal(outcome.artifactCount, 0);
  const bundle = join(library, outcome.identity.producerId, outcome.identity.archiveId);
  const manifest = parseArchiveManifest(JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")));
  assert.equal(manifest.ok, true);
  if (!manifest.ok) return;
  assert.equal(manifest.manifest.missing[0]?.expectedSource, "docs/reports/resume/report.html");
  assert.match(manifest.manifest.missing[0]?.reason ?? "", /ignored by git and was not archived/);
});

test("two candidate reports are never guessed between - the archive is an honest partial", async () => {
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "docs/reports/other/report.html": validReportHtml("a different investigation"),
  });
  const { job } = makeJob({ root });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.captureStatus, "partial");
  const bundle = join(library, outcome.identity.producerId, outcome.identity.archiveId);
  const manifest = parseArchiveManifest(JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")));
  assert.equal(manifest.ok, true);
  if (!manifest.ok) return;
  assert.equal(manifest.manifest.primaryArtifactId, null);
  assert.match(manifest.manifest.missing[0]!.reason, /2 candidate reports/);
});

test("no report at all is a partial that says so, and never a manufactured one", async () => {
  const root = makeCheckout({ "notes.md": "I thought about it" });
  const { job } = makeJob({ root });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.captureStatus, "partial");
  assert.equal(outcome.artifactCount, 0);
  const bundle = join(library, outcome.identity.producerId, outcome.identity.archiveId);
  const manifest = parseArchiveManifest(JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")));
  assert.equal(manifest.ok, true);
  if (!manifest.ok) return;
  assert.equal(manifest.manifest.missing[0]!.kind, "primary_report");
  assert.match(manifest.manifest.missing[0]!.reason, /without submitting a report/);
  // The partial still verifies as a bundle: it is a record, not a broken one.
  const read = await verifyArchiveBundle(library, outcome.identity);
  assert.equal(read.kind, "verified");
  if (read.kind !== "verified") return;
  assert.equal(read.bundle.status, "partial");
});

test("a checkout that is already gone cannot be captured from, and says so", async () => {
  const { job } = makeJob({ root: join(home, "never-existed"), reportPath: "docs/reports/x/report.html" });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /checkout is no longer available/);
});

// ---------------------------------------------------------------------------
// The path convention itself
// ---------------------------------------------------------------------------

test("the report path convention accepts one slug segment and refuses everything else", () => {
  assert.equal(scoutReportSlug("docs/reports/resume-permissions/report.html"), "resume-permissions");
  assert.equal(scoutReportSlug("docs/reports/Odd_Name.v2/report.html"), "Odd_Name.v2");
  for (const bad of [
    "docs/reports/report.html",
    "docs/reports/a/b/report.html",
    "docs/reports/../../etc/report.html",
    "/docs/reports/a/report.html",
    "docs/reports/a/index.html",
    "docs/reports/.hidden/report.html",
    "docs/reports//report.html",
  ]) {
    assert.equal(scoutReportSlug(bad), null, `${bad} must not be a report path`);
  }
});

test("a report that is not a regular file is refused before anything is copied", async () => {
  const root = makeCheckout({});
  mkdirp(join(root, "docs/reports/resume/report.html"));
  const { job } = makeJob({ root, reportPath: "docs/reports/resume/report.html" });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /is not an ordinary file/);
});

test("an unreadable source file fails the capture rather than publishing a short one", async () => {
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "locked.txt": "you cannot read me",
  });
  chmodSync(join(root, "locked.txt"), 0o000);
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [{ repoSlot: "repo-01", path: "locked.txt" }],
  });
  const outcome = await captureArchive(job, deps);
  chmodSync(join(root, "locked.txt"), 0o644);
  // Running as root reads it anyway, which is a legitimate environment rather than a failure.
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /could not be opened/);
});

test("a supporting path is archived under the file it resolved to, not the string claimed", async () => {
  const root = makeCheckout({
    "docs/reports/resume/report.html": validReportHtml(),
    "evidence/trace.log": "a trace",
  });
  // Three spellings of one file. All three must land on one entry, at the resolved path -
  // otherwise a manifest describes the same bytes as three artifacts under three names.
  const { job } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [
      { repoSlot: "repo-01", path: "evidence/trace.log" },
      { repoSlot: "repo-01", path: "./evidence/trace.log" },
      { repoSlot: "repo-01", path: "evidence//trace.log" },
    ],
  });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false, "the duplicates are named rather than silently deduplicated");
  if (outcome.ok) return;
  assert.equal(outcome.problems.length, 2);
  assert.match(outcome.problems.join(" "), /was submitted twice for repo-01/);

  const { job: single } = makeJob({
    root,
    reportPath: "docs/reports/resume/report.html",
    supporting: [{ repoSlot: "repo-01", path: "./evidence/trace.log" }],
  });
  const ok = await captureArchive(single, deps);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  if (!ok.ok) return;
  const bundle = join(library, ok.identity.producerId, ok.identity.archiveId);
  // The `./` never reaches the archive path, which `validateArchivePath` would refuse.
  assert.equal(readFileSync(join(bundle, "artifacts/repo-01/evidence/trace.log"), "utf8"), "a trace");
  const manifest = parseArchiveManifest(JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")));
  assert.equal(manifest.ok, true);
  if (!manifest.ok) return;
  const supporting = manifest.manifest.artifacts.find((a) => a.role === "supporting")!;
  assert.equal(supporting.originalPath, "evidence/trace.log", "provenance is the resolved path");
});

// Explicit selection is a different consent boundary from legacy directory discovery.
const selectedReport = "docs/reports/resume/report.html";
const selected = (...paths: string[]) => paths.map((path) => ({ repoSlot: "repo-01", path }));

for (const ignoreSource of ["repository", "global"] as const) {
  test(`explicit selection publishes only chosen files under a ${ignoreSource} directory ignore rule`, async () => {
    const dir = "docs/reports/resume";
    const contents = {
      [selectedReport]: '<!doctype html><html><body><img src="images/screen.png"><a href="data.csv">Data</a><a href="logs/run.log">Log</a></body></html>',
      [`${dir}/images/screen.png`]: "image bytes",
      [`${dir}/data.csv`]: "a,b\n1,2\n",
      [`${dir}/logs/run.log`]: "passed",
    };
    const root = makeCheckout({ ...contents, [`${dir}/private.txt`]: "must stay local" });
    // An unlisted symlink must not even be inspected by explicit capture.
    symlinkSync(join(home, "absent"), join(root, dir, "unlisted-link"));
    const oldGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalConfig = join(home, `global-${ignoreSource}.gitconfig`);
    const excludes = join(home, `global-${ignoreSource}.ignore`);
    writeFileSync(excludes, "docs/reports/\n");
    writeFileSync(globalConfig, `[core]\nexcludesFile = ${excludes}\n`);
    if (ignoreSource === "repository") writeFileSync(join(root, ".gitignore"), "docs/reports/\n");
    else process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
      git("check-ignore", "-q", selectedReport);
      const before = { index: git("ls-files", "--stage"), status: git("status", "--porcelain"),
        head: git("symbolic-ref", "HEAD"), config: git("config", "--list"),
        ignore: readFileSync(join(root, ".gitignore"), "utf8") };
      const { job, store } = makeJob({ root, reportPath: selectedReport, files: selected(...Object.keys(contents)) });
      const reloaded = new ArchiveCaptureStore(db).get(job.operationKey)!;
      assert.deepEqual(reloaded.submission?.files, selected(...Object.keys(contents)), "durable selection survives a new store reader");
      const outcome = await captureArchive(reloaded, deps);
      assert.equal(outcome.ok, true, JSON.stringify(outcome));
      if (!outcome.ok) return;
      assert.equal(outcome.artifactCount, 4);
      const bundle = join(library, outcome.identity.producerId, outcome.identity.archiveId);
      for (const [source, bytes] of Object.entries(contents)) {
        assert.equal(readFileSync(join(bundle, "report", source.slice(dir.length + 1)), "utf8"), bytes);
      }
      assert.equal(existsSync(join(bundle, "report/private.txt")), false);
      assert.equal(existsSync(join(bundle, "report/unlisted-link")), false);
      assert.equal((await verifyArchiveBundle(library, outcome.identity)).kind, "verified");
      assert.deepEqual({ index: git("ls-files", "--stage"), status: git("status", "--porcelain"),
        head: git("symbolic-ref", "HEAD"), config: git("config", "--list"),
        ignore: readFileSync(join(root, ".gitignore"), "utf8") }, before, "publication never mutates Git state or ignore rules");
      assert.equal(existsSync(join(root, ".git/refs/heads", before.head.replace("refs/heads/", ""))), false, "no commit created");

      // A new submission deliberately changes mode; no stale explicit list survives.
      store.recordSubmission(job.operationKey, { reportPath: selectedReport, summary: "legacy", supporting: [], tags: [] });
      assert.equal(store.get(job.operationKey)?.submission?.files, undefined);
    } finally {
      if (oldGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = oldGlobal;
    }
  });
}

test("explicit selection refuses a referenced local file that was not selected", async () => {
  const root = makeCheckout({
    ".gitignore": "docs/reports/\n",
    [selectedReport]: '<!doctype html><html><body><a href="evidence.csv">Data</a></body></html>',
    "docs/reports/resume/evidence.csv": "a,b\n",
  });
  const { job } = makeJob({ root, reportPath: selectedReport, files: selected(selectedReport) });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.problems.join(" "), /evidence\.csv/);
  assert.equal((await verifyArchiveBundle(library, { producerId: PRODUCER, archiveId: job.archiveId })).kind, "absent");
});

test("explicit selection keeps slot, containment, symlink, duplicate and file-size checks", async () => {
  const root = makeCheckout({
    ".gitignore": "docs/reports/\n",
    [selectedReport]: validReportHtml(),
    "docs/reports/resume/data.csv": "a,b\n",
    "docs/reports/resume/.hidden": "hidden",
    "docs/reports/resume/large.bin": "",
  });
  const dir = "docs/reports/resume";
  symlinkSync(join(root, dir, "data.csv"), join(root, dir, "link.csv"));
  symlinkSync(join(root, dir), join(root, "linked-dir"));
  truncateSync(join(root, dir, "large.bin"), ARCHIVE_LIMITS.supportingFileBytes + 1);
  const cases: Array<[Array<{ repoSlot: string; path: string }>, RegExp]> = [
    [selected(`${dir}/data.csv`), /files must include the primary report/],
    [selected(selectedReport, `${dir}/data.csv`, `${dir}/./data.csv`), /submitted twice/],
    [selected(selectedReport, selectedReport), /submitted twice/],
    [[...selected(selectedReport), { repoSlot: "repo-99", path: "data.csv" }], /not a repository slot/],
    [selected(selectedReport, "../outside.txt"), /leaves the checkout/],
    [selected(selectedReport, join(root, dir, "data.csv")), /relative to the checkout/],
    [selected(selectedReport, `${dir}/link.csv`), /symbolic link/],
    [selected(selectedReport, "linked-dir/data.csv"), /symbolic link/],
    [selected(selectedReport, `${dir}/.hidden`), /cannot be represented/],
    [selected(selectedReport, `${dir}/large.bin`), /supporting-file limit/],
    [selected(selectedReport, dir), /not an ordinary file/],
  ];
  for (const [files, error] of cases) {
    const { job } = makeJob({ root, reportPath: selectedReport, files });
    const outcome = await captureArchive(job, deps);
    assert.equal(outcome.ok, false, JSON.stringify(files));
    if (!outcome.ok) assert.match(outcome.problems.join(" "), error);
  }
  const { job } = makeJob({ root, reportPath: selectedReport, files: selected(selectedReport),
    supporting: selected(`${dir}/data.csv`) });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.problems.join(" "), /files and supporting cannot be combined/);
});

test("explicit selection retains primary size and static HTML validation", async () => {
  const root = makeCheckout({ ".gitignore": "docs/reports/\n", [selectedReport]: "<script>alert(1)</script>" });
  for (const oversized of [false, true]) {
    if (oversized) truncateSync(join(root, selectedReport), ARCHIVE_LIMITS.primaryReportBytes + 1);
    const { job } = makeJob({ root, reportPath: selectedReport, files: selected(selectedReport) });
    const outcome = await captureArchive(job, deps);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.problems.join(" "), oversized ? /report limit/ : /not a static report/);
  }
});

test("explicit ignored supporting files from another issued checkout preserve their archive location", async () => {
  const root = makeCheckout({ [selectedReport]: validReportHtml() });
  const other = makeCheckout({
    ".gitignore": "evidence.local\n",
    "evidence.local": "second checkout evidence",
  });
  assert.equal(
    execFileSync("git", ["check-ignore", "--", "evidence.local"], { cwd: other, encoding: "utf8" }).trim(),
    "evidence.local",
    "the selected evidence is ignored in its own checkout",
  );
  const { job } = makeJob({ root, reportPath: selectedReport,
    extraRoots: [{ slot: "repo-02", root: other, label: "other" }],
    files: [...selected(selectedReport), { repoSlot: "repo-02", path: "evidence.local" }] });
  const outcome = await captureArchive(job, deps);
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  if (!outcome.ok) return;
  assert.equal(readFileSync(join(library, job.producerId, job.archiveId, "artifacts/repo-02/evidence.local"), "utf8"), "second checkout evidence");
  assert.equal((await verifyArchiveBundle(library, outcome.identity)).kind, "verified");
});
