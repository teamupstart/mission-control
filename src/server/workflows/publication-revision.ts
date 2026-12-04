import { Worker } from "node:worker_threads";
import type { TranscriptHandoff } from "../transcript-boundary.ts";
import type { WorkflowContextSnapshot } from "@shared/workflow.ts";
import { openCheckoutWatch } from "./checkout-watch.ts";
import { readCheckoutRevision } from "./checkout-revision.ts";
import { locateExecutableSync } from "../executables/locator.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";

export const PUBLICATION_REVISION_BUDGET_MS = 500;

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

function captureRevisionInputs(checkout: string | null | undefined, evidence: CaptureEvidence) {
  const git = checkout && locateExecutableSync("git");
  if (!git) return null;
  const retained: { path: string }[] = [...evidence.standards, ...(evidence.publication?.localArtifacts ?? [])];
  if (evidence.coderabbit?.source) retained.push({ path: evidence.coderabbit.source });
  return { gitPath: git.path, retained: retained.map(({ path }) => ({ path })),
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
  try {
    let receipt = await runCaptureWorker();
    if (ownedWatch && receipt.partialWatch && !receipt.revision) {
      ownedWatch.close();
      ownedWatch = undefined;
      receipt = await runCaptureWorker();
    }
    if (needsWatch && (!ownedWatch || receipt.partialWatch || ownedWatch.needsComparison()) && !receipt.changed) {
      const closing = await captureCheckoutRevision(checkout, evidence, signal, null);
      if (!closing.revision || closing.revision !== receipt.revision) return { ...receipt, changed: "checkout revision during transcript verification" };
    }
    return ownedWatch?.changed() ? { revision: receipt.revision, changed: "checkout revision during transcript verification" } : receipt;
  } finally { ownedWatch?.close(); }

  async function runCaptureWorker(): Promise<CaptureRevision> {
    const worker = new Worker(new URL("./checkout-revision-worker.mjs", import.meta.url), {
      execArgv: [],
      workerData: {
        checkout, ...inputs, watchId: watchId ?? ownedWatch?.id, handoff: Boolean(handoff), accept: Boolean(accept),
        transcript: transcriptPath ? { path: transcriptPath, offset: evidence.transcriptAnchor, seal: evidence.transcriptSeal } : null,
      },
    });
    const abort = () => { void worker.terminate(); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<CaptureRevision>((resolve, reject) => {
        worker.on("message", (message: CaptureRevision | { handoff: string; accepting: boolean }) => {
          if ("handoff" in message) {
            try { worker.postMessage((message.accepting ? accept! : handoff!)(message.handoff)); }
            catch (error) { abort(); reject(error); }
          } else resolve(message);
        });
        worker.once("error", reject);
        worker.once("exit", () => resolve({ revision: null, changed: "unverifiable terminal capture" }));
      });
    } finally { signal.removeEventListener("abort", abort); }
  }
}
