import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaptureCheckoutGuard, WorkflowCaptureRead } from "./context.ts";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { confirmReceivedTranscript, type TranscriptHandoff } from "../transcript-boundary.ts";
import type { WorkflowContextSnapshot } from "@shared/workflow.ts";
import { openCheckoutWatch } from "./checkout-watch.ts";
import { readCheckoutRevision } from "./checkout-revision.ts";
import { locateExecutableSync } from "../executables/locator.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { envVar } from "@shared/harness-runtime.mjs";

const DEFAULT_PUBLICATION_REVISION_BUDGET_MS = 500;
/** The widest budget the override accepts: a budget bounds how long the daemon may block, so it stays short. */
const MAX_PUBLICATION_REVISION_BUDGET_MS = 30_000;

/**
 * The budget as configured: a whole number of milliseconds between 1 and 30 000, else the default. Only the
 * override name (`PUBLICATION_REVISION_BUDGET_MS`, under any of the daemon's environment prefixes) is read.
 */
export function publicationRevisionBudget(raw: string | undefined): number {
  const value = raw === undefined ? Number.NaN : Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= MAX_PUBLICATION_REVISION_BUDGET_MS ? value : DEFAULT_PUBLICATION_REVISION_BUDGET_MS;
}

/**
 * How long the synchronous git read behind a publication comparison may block the daemon (500 ms by default).
 * It is wall-clock, so a daemon on a machine that is busy with other work can miss it without the checkout
 * being any different, and a miss is answered the safe way: the comparison is abandoned and the work gets a fresh
 * review instead of being recognised as already published. A test daemon on a loaded runner widens it with
 * `MISSION_PUBLICATION_REVISION_BUDGET_MS`; production keeps the default.
 */
export const PUBLICATION_REVISION_BUDGET_MS = publicationRevisionBudget(envVar("PUBLICATION_REVISION_BUDGET_MS"));

/**
 * A short-lived revision for a publication probe. The full asynchronous evidence probe
 * establishes content equality. The claim checks that its inputs survived the wait using
 * Git's actual index and file inventory plus nanosecond file identities. An unreadable or
 * expensive checkout earns a fresh review. No checkout files or Git objects are written.
 */
export function publicationCheckoutRevision(checkout: string, retained: readonly { path: string }[],
  deadline = performance.now() + PUBLICATION_REVISION_BUDGET_MS, expectedHead?: string): string | null {
  if (performance.now() >= deadline) return null;
  const git = locateExecutableSync("git");
  return git ? readCheckoutRevision(checkout, retained, deadline, git.path,
    isolatedGitEnvironment({ PATH: git.env.PATH, GIT_OPTIONAL_LOCKS: "0" }), "publication", expectedHead) : null;
}

type CaptureEvidence = Pick<WorkflowContextSnapshot["evidence"], "standards" | "publication" | "coderabbit" | "transcriptAnchor" | "transcriptSeal">;
type CaptureRevision = { revision: string | null; head?: string | null; inventory?: string; partialWatch?: boolean; version?: string; changed?: string };

function captureRevisionPaths(evidence: CaptureEvidence) {
  const retained: { path: string }[] = [...evidence.standards, ...(evidence.publication?.localArtifacts ?? [])];
  if (evidence.coderabbit?.source) retained.push({ path: evidence.coderabbit.source });
  return retained.map(({ path }) => ({ path }));
}

/** Preserve the accepted capture guard, including paths outside Git's ordinary inventory. */
export function restoreCheckpoint(revision: string, evidence: CaptureEvidence) {
  return { revision, retained: captureRevisionPaths(evidence) };
}

const RestoreCheckpointSchema = z.object({
  revision: z.string().regex(/^[0-9a-f]{64}$/),
  retained: z.array(z.object({ path: z.string().min(1).refine(path => !path.startsWith("/") && !path.split("/").includes("..")) })),
});

/** A bounded final check after acquiring the pane lock. Missing or unverifiable proof blocks reset. */
export function restoreCheckoutUnchanged(checkout: string, checkpoint: unknown): boolean {
  const parsed = RestoreCheckpointSchema.safeParse(checkpoint);
  const git = locateExecutableSync("git");
  if (!parsed.success || !git) return false;
  const revision = readCheckoutRevision(checkout, parsed.data.retained, performance.now() + PUBLICATION_REVISION_BUDGET_MS,
    git.path, isolatedGitEnvironment({ PATH: git.env.PATH, GIT_OPTIONAL_LOCKS: "0" }), "capture");
  return revision === parsed.data.revision;
}

function captureRevisionInputs(checkout: string | null | undefined, evidence: CaptureEvidence) {
  const git = checkout && locateExecutableSync("git");
  if (!git) return null;
  return { gitPath: git.path, retained: captureRevisionPaths(evidence),
    env: isolatedGitEnvironment({ PATH: git.env.PATH, GIT_OPTIONAL_LOCKS: "0" }) };
}

/** Capture permits unborn and dirty nested checkouts. An explicitly absent checkout
 * has no inventory, but its transcript must still be confirmed in the worker. */
export async function captureCheckoutRevision(checkout: string | null | undefined, evidence: CaptureEvidence,
  signal: AbortSignal, transcriptPath: string | null, handoff?: (version: string) => TranscriptHandoff,
  accept?: (version: string) => TranscriptHandoff, watchId?: bigint | null): Promise<CaptureRevision> {
  const inputs = captureRevisionInputs(checkout, evidence);
  if (!inputs && (checkout !== null || !transcriptPath)) return { revision: null };
  signal.throwIfAborted();
  const needsWatch = watchId === undefined && checkout && transcriptPath;
  let ownedWatch = needsWatch ? openCheckoutWatch() : undefined;
  // The parent owns the scratch view so terminating a worker cannot strand a transcript.
  let scratch: string | undefined;
  try {
    if (transcriptPath) scratch = mkdtempSync(join(tmpdir(), "mission-transcript-cut-"));
    let receipt = await runCaptureWorker();
    if (ownedWatch && receipt.partialWatch && !receipt.revision) {
      ownedWatch.close();
      ownedWatch = undefined;
      receipt = await runCaptureWorker();
    }
    if (needsWatch && (!ownedWatch || receipt.partialWatch || ownedWatch.needsComparison()) && !receipt.changed) {
      ownedWatch?.beginComparison();
      const closing = await captureCheckoutRevision(checkout, evidence, signal, null);
      if (!closing.revision || closing.revision !== receipt.revision) return { ...receipt, changed: "checkout revision during transcript verification" };
    }
    return ownedWatch?.changed() || ownedWatch?.needsComparison() ? { revision: receipt.revision, changed: "checkout revision during transcript verification" } : receipt;
  } finally {
    ownedWatch?.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }

  async function runCaptureWorker(): Promise<CaptureRevision> {
    const worker = new Worker(new URL("./checkout-revision-worker.mjs", import.meta.url), {
      execArgv: [],
      workerData: {
        checkout, scratch, ...inputs, watchId: watchId ?? ownedWatch?.id, handoff: Boolean(handoff), accept: Boolean(accept),
        transcript: transcriptPath ? { path: transcriptPath, offset: evidence.transcriptAnchor, seal: evidence.transcriptSeal } : null,
      },
    });
    const abort = () => { void worker.terminate(); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<CaptureRevision>((resolve, reject) => {
        let receipt: CaptureRevision | undefined;
        let failure: Error | undefined;
        worker.on("message", (message: CaptureRevision | { handoff: string; accepting: boolean }) => {
          if (signal.aborted) return;
          if ("handoff" in message) {
            try { worker.postMessage((message.accepting ? accept! : handoff!)(message.handoff)); }
            catch (error) { failure = error instanceof Error ? error : new Error(String(error)); abort(); }
          } else receipt = message;
        });
        worker.once("error", error => { failure = error; });
        // Worker exit releases any open clone before the parent removes the scratch directory.
        worker.once("exit", code => {
          if (failure) reject(failure);
          else if (!signal.aborted && code === 0 && receipt) resolve(receipt);
          else resolve({ revision: null, changed: "unverifiable terminal capture" });
        });
      });
    } finally { signal.removeEventListener("abort", abort); }
  }
}

/** Select and verify the daemon's terminal cut while the checkout guard is held. */
export async function confirmCaptureHandoff(boundary: WorkflowCaptureRead["boundary"], evidence: CaptureEvidence,
  signal: AbortSignal, guard: CaptureCheckoutGuard | undefined,
  observe: (previous?: { version: string; observedSize: number }) => TranscriptHandoff,
  readRevision: typeof captureCheckoutRevision): Promise<string | false> {
  let accepted: { version: string; observedSize: number } | undefined;
  const receipt = await readRevision(boundary.checkout, evidence, signal, boundary.transcriptPath, () => observe(), () => {
    const cut = observe();
    if ("version" in cut && cut.observedSize !== undefined) accepted = { version: cut.version, observedSize: cut.observedSize };
    return cut;
  }, null);
  if (receipt.changed) return receipt.changed;
  const checkoutDrift = "checkout revision during transcript verification";
  const checkoutChange = await guard?.check();
  if (checkoutChange) return checkoutChange;
  if (receipt.revision !== (guard?.revision ?? null)) return checkoutDrift;
  if (!accepted || !receipt.version) return "unverifiable terminal transcript";
  if (receipt.version !== accepted.version) return "transcript revision at acceptance";
  const live = observe(accepted);
  if ("changed" in live) return live.changed;
  if (live.version === accepted.version) return guard?.changed() ? checkoutDrift : false;

  // Receipt consumption saw another revision. Admit one explicit cut,
  // with actual prefix evidence on both sides and the checkout watch
  // held until confirmation. Later EOFs never replace the selected cut.
  if (!boundary.transcriptPath || boundary.transcriptSize === null || !boundary.transcriptSeal
    || live.observedSize === undefined) return "unverifiable terminal transcript";
  const received = { version: live.version, observedSize: live.observedSize };
  let selected: { version: string; observedSize: number; materialVersion: string } | undefined;
  const proof = await confirmReceivedTranscript(boundary.transcriptPath, boundary.transcriptSize, boundary.transcriptSeal, async materialVersion => {
    // Select the transcript revision on the far side of the last checkout
    // scan. The clone or the worker's closing prefix read certifies this cut.
    const lateCheckout = await guard?.check();
    if (lateCheckout) return { changed: lateCheckout };
    const cut = observe(received);
    if ("version" in cut && cut.observedSize !== undefined) selected = { version: cut.version, observedSize: cut.observedSize, materialVersion };
    return cut;
  }, signal);
  if ("changed" in proof) return proof.changed;
  if (!selected || proof.version !== selected.version || proof.materialVersion !== selected.materialVersion) return "transcript revision at acceptance";
  const owner = observe(selected);
  if ("changed" in owner) return owner.changed;
  return guard?.changed() ? checkoutDrift : false;
}
