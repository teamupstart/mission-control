import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { formatArchiveDigest, isArchiveId, validateArchivePath, type ArchiveManifest } from "@shared/archives.ts";
import { scoutReportDirectory } from "@shared/scouts.ts";
import type { CleanupPreviewRequest } from "@shared/worktree-automatic-cleanup.ts";
import { removeTree } from "../util/remove-tree.ts";
import type { ArchiveCaptureJob } from "./capture-store.ts";

type Copy = NonNullable<CleanupPreviewRequest["copy"]>;
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

export function submissionDetails(job: ArchiveCaptureJob) {
  const primary = job.repos.filter(repo => repo.primary);
  const submission = job.submission;
  if (job.kind !== "scout" || job.status !== "failed" || !submission ||
      !isArchiveId(job.archiveId) || !isArchiveId(job.producerId)) return;
  // A legacy directory walk did not freeze the companion list. Do not infer
  // completeness from the contents of a replacement directory.
  const files = Array.isArray(submission.files)
    ? submission.files.map(file => file?.repoSlot + "/" + file?.path) : [];
  const unique = new Set(files);
  const root = primary[0];
  const complete = root && primary.length === 1 && Array.isArray(submission.supporting) &&
    submission.supporting.length === 0 && !job.scope?.managed &&
    (!job.scope || (job.scope.slot === root.slot && job.scope.directory === scoutReportDirectory(submission.reportPath))) &&
    unique.has(root.slot + "/" + submission.reportPath) && unique.size === files.length && files.length <= 512 &&
    files.every(name => validateArchivePath("artifacts/" + name) &&
      job.repos.filter(repo => repo.slot === name.split("/")[0]).length === 1);
  return { archiveId: job.archiveId, episode: job.episodeId, files: complete ? files : [],
    hasDigests: !!job.submittedDigests || !!job.scope?.files?.length, fingerprint: hash(JSON.stringify(job)) };
}

export function artifactDigests(manifest: ArchiveManifest) {
  return JSON.stringify(manifest.artifacts.map(a => [a.repoSlot + "/" + a.originalPath, a.bytes, a.sha256]).sort());
}

function decode(job: ArchiveCaptureJob, copy: Copy) {
  const details = submissionDetails(job);
  if (!details || job.sourceUnavailable !== "missing-checkout" || details.fingerprint !== copy.fingerprint ||
      !copy.originalConfirmed || !details.files.length || copy.files.length !== details.files.length) return;
  const remaining = new Set(details.files);
  const files = new Map<string, Buffer>();
  let total = 0;
  for (const { name, data } of copy.files) {
    if (!remaining.delete(name)) return;
    const bytes = Buffer.from(data, "base64");
    total += bytes.length;
    if (total > 8 * 1024 * 1024 || !bytes.length || bytes.toString("base64") !== data) return;
    files.set(name, bytes);
  }
  const digests = JSON.stringify([...files].map(([name, bytes]) => [name, bytes.length, formatArchiveDigest(hash(bytes))]).sort());
  if (job.submittedDigests && job.submittedDigests !== digests) return;
  for (const expected of job.scope?.files ?? []) {
    const bytes = files.get(job.scope!.slot + "/" + expected.path);
    if (!bytes || bytes.length !== expected.bytes || hash(bytes) !== expected.sha256) return;
  }
  return { files, digests };
}

export function matchesRecoveredBundle(job: ArchiveCaptureJob, digests: string, manifest: ArchiveManifest) {
  return manifest.producer.id === job.producerId && manifest.archive.id === job.archiveId &&
    manifest.kind === "scout" && manifest.archive.captureStatus === "complete" && !manifest.missing.length &&
    manifest.archive.createdAt === new Date(job.createdAt).toISOString() &&
    manifest.archive.title === job.title && manifest.archive.summary === job.submission?.summary &&
    manifest.artifacts.some(file => file.role === "primary_report" &&
      file.originalPath === job.submission?.reportPath && file.repoSlot === job.repos.find(repo => repo.primary)?.slot) &&
    artifactDigests(manifest) === digests;
}

export function matchingSubmission(job: ArchiveCaptureJob, copy: Copy, existing?: ArchiveManifest) {
  const decoded = decode(job, copy);
  return !!decoded && (!existing || matchesRecoveredBundle(job, decoded.digests, existing));
}

/** Import bytes only. No operator path or link is opened by the daemon. */
export async function stageSubmission<T>(job: ArchiveCaptureJob, copy: Copy,
  publish: (staged: ArchiveCaptureJob, digests: string) => Promise<T>, removeStage = removeTree) {
  const decoded = decode(job, copy);
  if (!decoded) return;
  const stage = await mkdtemp(join(await realpath(tmpdir()), "mission-" + job.archiveId + "-"));
  try {
    for (const [name, bytes] of decoded.files) {
      const file = join(stage, name);
      let parent = stage;
      for (const segment of name.split("/").slice(0, -1)) {
        parent = join(parent, segment);
        await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent) return;
      }
      await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
    }
    const repos = job.repos.map(repo => ({ ...repo, root: [...decoded.files.keys()].some(name =>
      name.startsWith(repo.slot + "/")) ? join(stage, repo.slot) : null }));
    return await publish({ ...job, repos }, decoded.digests);
  } finally {
    // Publication may already have committed. Disposal cannot change that outcome.
    try {
      await removeStage(stage);
    } catch (error) {
      console.warn("[archives] Could not remove recovery staging directory", job.archiveId, error);
    }
  }
}
