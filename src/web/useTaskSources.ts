import { useSettingsConfigRevision } from "./lib/settings-config-refresh.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskSourcesConfigPatch } from "@shared/protocol.ts";
import type { SweepReport, TaskSourceInstance, TaskSourcesView } from "@shared/task-source.ts";
import { MAX_SOURCE_SYNC_RESOLUTIONS, type SourceSyncReview } from "@shared/task-source-sync.ts";
import { api, fetchTaskSources } from "./lib/api.ts";
import { readIsCurrent } from "./harnesses-reconcile.ts";

// The "Task sources" settings section: what pulls work INTO the backlog, and how each one
// is doing. Owned locally by SettingsPage (like useSkills / useHarnesses), because
// nothing outside the panel reads it - unlike Foreman, whose state the topbar shares.
//
// Polled rather than streamed, for the reason the other config hooks are: it is coarse,
// rarely-edited chrome, not worth another SSE channel. The poll is doing slightly more
// work here than elsewhere, though - it is also what makes `lastSweepAt` / `lastError`
// move while you watch, and what reconciles a background sweep that landed under you.

const POLL_MS = 4000;
const QUEUE_READ_TIMEOUT_MS = 15_000;

/**
 * Frame a rejection as one short sentence. A bad patch comes back as zod's raw
 * multi-line JSON, which would render as a wall of braces in this panel - so flatten
 * and clamp it. Mirrors `useHarnesses`'s `whyItFailed`.
 */
function whyItFailed(error: string | undefined): string {
  const flat = (error ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "That change didn't stick.";
  return `That change didn't stick: ${flat.length > 120 ? `${flat.slice(0, 119)}…` : flat}`;
}

export type SourceSyncOperation =
  | { status: "running"; attempted: number; total: number }
  | { status: "finished"; resolved: number; total: number; errors: string[]; waitingForQueue: boolean };

export interface TaskSourcesState {
  resolveSync: (id: string, taskId: string, version: string, choice: "source" | "local") => Promise<boolean>;
  resolveSyncReviews: (id: string, reviews: SourceSyncReview[], choice: "source" | "local") => Promise<void>;
  syncOperations: ReadonlyMap<string, SourceSyncOperation>;
  view: TaskSourcesView | null;
  /** Write the whole set. Applied optimistically, reverted if the server refuses. */
  save: (sources: TaskSourceInstance[], revision: string) => Promise<boolean>;
  /** Sweep one source now, and refresh. Returns what it filed. */
  sweep: (id: string) => Promise<SweepReport | null>;
  /** Ask whether a source could run at all. Null means it can. */
  preflight: (id: string) => Promise<string | null>;
  /** Forget what a source has filed, so it can file it again. */
  forget: (id: string) => Promise<void>;
  /**
   * Put a source's stalled write-backs back in the queue, and say how many moved.
   *
   * `includeUnknown` is the operator asserting they have looked upstream. Null means the
   * daemon refused, which is a different answer from "nothing was retryable" - the panel
   * says so rather than reporting a zero it did not get.
   */
  retryWriteback: (id: string, includeUnknown: boolean) => Promise<number | null>;
  /** Drop a source's whole write-back queue, and say how many rows went. */
  discardWriteback: (id: string) => Promise<number | null>;
  /** Why the last edit didn't stick, or null. Cleared by the next one that does. */
  error: string | null;
}

export function useTaskSources(): TaskSourcesState {
  const settingsRevision = useSettingsConfigRevision("taskSources");
  const [view, setViewState] = useState<TaskSourcesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncOperations, setSyncOperations] = useState(() => new Map<string, SourceSyncOperation>());
  // The settings owner survives switching sources. The ref also lets a submission
  // claim its source synchronously, before React renders the disabled controls.
  const syncOperationsRef = useRef(syncOperations);
  const setSyncOperation = useCallback((id: string, operation: SourceSyncOperation) => {
    const next = new Map(syncOperationsRef.current).set(id, operation);
    syncOperationsRef.current = next;
    setSyncOperations(next);
  }, []);
  // The view as last seen, readable without making the callbacks depend on it (which
  // would rebuild every one of them on each poll). This is what a revert restores.
  const viewRef = useRef<TaskSourcesView | null>(null);
  /**
   * ---- The one rule this hook is built on ----
   *
   * A response may be written into the view ONLY IF the client's picture of the world has not
   * moved since that response was requested. Everything below is that sentence, and the reason it
   * needs saying once rather than being re-derived per call site is that four separate defects here
   * were all the same mistake wearing different clothes.
   *
   * Why it bites at all: this panel polls every 4 seconds, applies edits optimistically, and a
   * kind's fields compose the WHOLE config blob from what is on screen (`{...cfg, jql}`). So a
   * response applied over a value the operator has moved past is not a flash - the very next
   * field's commit persists the reverted blob, and the edit is gone from the daemon for good.
   *
   * These counters cover edits, landed writes and overlapping reads:
   *
   *  - `editSeq` - an edit has STARTED. A read that left before it cannot describe it.
   *  - `writeGen` - a write has LANDED. A read that left before that write describes an older
   *    server, even if no new edit began in between.
   *  - `readSeq` - a read has STARTED. Its response supersedes any older in-flight read.
   *
   * Editing B while A is in flight moves `editSeq`
   * only; B's own PUT landing moves `writeGen` only. A poll that left after B's edit but before
   * B's PUT arrived carries B's `editSeq` and yet holds a pre-B server, which is exactly how the
   * fourth defect got in: `readIsCurrent(B, B)` said yes and restored the stale value after B's
   * own confirming read had already applied the right one.
   */
  const editSeq = useRef(0);
  const writeGen = useRef(0);
  const readSeq = useRef(0);
  const pendingRead = useRef<number | null>(null);
  const batch = useRef<{ revision: string; tail: Promise<unknown> } | null>(null);

  const setView = useCallback((v: TaskSourcesView | null): void => {
    viewRef.current = v;
    setViewState(v);
  }, []);

  /**
   * Read the route, and apply the result only if it can still be the whole truth - the rule above.
   *
   * The response must be the latest read and still agree with the edit and write counters:
   *
   *  - a later EDIT means this response cannot describe what is now on screen;
   *  - a later landed WRITE means this response describes an older server than the one the client
   *    has already been told about, which is the poll-versus-confirming-read race.
   *
   * `seqAtRequest` is which edit this read is entitled to reflect. A caller CONFIRMING a particular
   * save passes that save's own sequence rather than letting this snapshot the latest one, because
   * defaulting there wipes an edit queued behind it: A's confirming read would carry B's sequence,
   * pass its own guard, and remove B from the view before B had even been sent - after which the
   * operator's next edit composes a blob without B and overwrites it for good. The POLL keeps the
   * default, because whatever is current when a poll leaves is exactly what a poll is asking about.
   */
  const refresh = useCallback(
    async (seqAtRequest: number = editSeq.current, confirming = false): Promise<boolean> => {
      const readAtRequest = ++readSeq.current;
      const genAtRequest = writeGen.current;
      const operationsAtRequest = syncOperationsRef.current;
      pendingRead.current = readAtRequest;
      const v = await fetchTaskSources(AbortSignal.timeout(QUEUE_READ_TIMEOUT_MS)).finally(() => {
        if (pendingRead.current === readAtRequest) pendingRead.current = null;
      });
      // A confirming read is serialized with its save, so a newer read cannot replace it.
      if (!v || (!confirming && !readIsCurrent(readAtRequest, readSeq.current))) return false;
      if (!readIsCurrent(seqAtRequest, editSeq.current)) return false;
      if (!readIsCurrent(genAtRequest, writeGen.current)) return false;
      if (batch.current && !confirming) return false;
      setView(v);
      // A read already in flight when a resolution ended may describe the older queue.
      for (const [id, operation] of operationsAtRequest) {
        if (operation.status === "finished" && operation.waitingForQueue && syncOperationsRef.current.get(id) === operation) {
          setSyncOperation(id, { ...operation, waitingForQueue: false });
        }
      }
      return true;
    },
    [setSyncOperation, setView],
  );

  useEffect(() => {
    void refresh();
    const id = setInterval(() => {
      // Let the current read finish even when it takes more than one polling interval.
      if (pendingRead.current === null) void refresh();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [refresh, settingsRevision]);

  /**
   * Apply a change optimistically, and TAKE IT BACK if the server refuses - so a switch
   * never shows a state that isn't in force. That contract matters more here than in most
   * panels: a source reading "on" while the daemon has it off means work you believe is
   * being swept is silently not, which looks exactly like an empty upstream.
   */
  const save = useCallback(
    async (sources: TaskSourceInstance[], revision: string): Promise<boolean> => {
      const before = viewRef.current;
      if (!before) return false;
      // Start from the revision rendered with these rows. Queued edits include earlier
      // optimistic edits, so advance their revision only with this queue's own save replies.
      const current = batch.current ?? { revision, tail: Promise.resolve() };
      batch.current = current;
      const seq = ++editSeq.current;
      // Optimistically and IMMEDIATELY, outside the queue: what an operator sees when they
      // finish typing must not wait on somebody else's round trip.
      setView({ ...before, sources });

      const queued = current.tail;
      const attempt = (async (): Promise<boolean> => {
        await queued;
        // Superseded while queued. A later edit composed its blob from this one's optimistic
        // view, so it already carries this change - and sending this older body after it would
        // overwrite the newer field with a value the operator has moved past.
        if (!readIsCurrent(seq, editSeq.current)) return true;
        const patch: TaskSourcesConfigPatch = { sources };
        const res = await api.setTaskSources(patch, current.revision);
        if (!res.ok) {
          // Say so either way - a refusal the operator never sees is how a panel comes to
          // disagree with the daemon silently. But only REVERT while this is still the newest
          // edit: a later one has already replaced what `before` holds, and its own confirming
          // read is what corrects this one's optimistic value.
          setError(whyItFailed(res.error));
          if (readIsCurrent(seq, editSeq.current)) {
            await refresh(seq, true);
            if (readIsCurrent(seq, editSeq.current) && viewRef.current?.sources === sources) setView(before);
          }
          return false;
        }
        current.revision = res.revision;
        setError(null);
        // The server has moved, so every read already in flight is describing an older one. This
        // is what invalidates a poll that left after this edit but before this write arrived -
        // without it, such a poll carries this edit's sequence, passes the edit check, and puts
        // the pre-write config back on top of the confirming read below.
        writeGen.current += 1;
        // Save replies carry the revision even if the confirming read is unavailable.
        const visible = viewRef.current;
        if (visible) setView({ ...visible, revision: res.revision });
        // THIS save's sequence, not whatever is current: a response that predates a queued edit
        // must not be applied over it. See `refresh`.
        await refresh(seq, true);
        return true;
      })();
      // Never a rejected link in the chain: one failed write must not stop the next one from
      // taking its turn.
      const tail = attempt.catch(() => {}).finally(() => {
        if (current.tail === tail) batch.current = null;
      });
      current.tail = tail;
      return attempt;
    },
    [refresh, setView],
  );

  const sweep = useCallback(
    async (id: string): Promise<SweepReport | null> => {
      const res = await api.sweepTaskSource(id);
      // Refreshed either way: a failed sweep still moves `lastError`, and that is the
      // thing the operator needs to read.
      await refresh();
      if (!res.ok) {
        setError(whyItFailed(res.error));
        return null;
      }
      setError(null);
      return res;
    },
    [refresh],
  );

  const preflight = useCallback(async (id: string): Promise<string | null> => {
    const res = await api.preflightTaskSource(id);
    if (!res.ok) return res.error ?? "the preflight could not run";
    return res.problem;
  }, []);

  const forget = useCallback(
    async (id: string): Promise<void> => {
      await api.forgetTaskSourceSeen(id);
      await refresh();
    },
    [refresh],
  );

  /**
   * Apply a view that came back ON a write, under the same rule a read is applied under.
   *
   * Both ledger routes answer with the refreshed `TaskSourcesView`, and that answer is the
   * one the panel uses - there is no follow-up GET. Two mechanisms for the same post-action
   * state was a real seam: it cost an extra request per press, and it left two places where
   * "how a response becomes the view" could drift apart.
   *
   * The guard is not optional just because this response is newer than any poll. It is the
   * rule the whole hook is built on: a response may be written into the view only if the
   * client's picture of the world has not moved since it was REQUESTED. A retry landing
   * beside an in-flight switch edit would otherwise put the pre-edit switches back, which is
   * the same defect the poll path already has four scars from.
   */
  const applyWriteResult = useCallback(
    (v: TaskSourcesView, seqAtRequest: number, genAtRequest: number): void => {
      if (!readIsCurrent(seqAtRequest, editSeq.current)) return;
      if (!readIsCurrent(genAtRequest, writeGen.current)) return;
      if (batch.current) return;
      setView(v);
    },
    [setView],
  );

  /**
   * The two ledger actions.
   *
   * Outside the settings save queue: that one PUTs the WHOLE source list, so two
   * in flight together are decided by arrival rather than by intent. These write a source's
   * DELIVERY QUEUE and touch no part of that list, so they cannot overwrite an edit and have
   * nothing to take a turn behind.
   *
   * A REFUSAL is the one case that still reads: the response carries an error rather than a
   * view, and the queue is wherever it was, so the panel has to go and look rather than keep
   * showing a picture composed around an action that did not happen.
   */
  const retryWriteback = useCallback(
    async (id: string, includeUnknown: boolean): Promise<number | null> => {
      const seq = editSeq.current;
      const gen = writeGen.current;
      const res = await api.retryTaskSourceWriteback(id, includeUnknown);
      if (!res.ok) {
        setError(whyItFailed(res.error));
        await refresh();
        return null;
      }
      setError(null);
      applyWriteResult(res.view, seq, gen);
      return res.retried;
    },
    [applyWriteResult, refresh],
  );

  const discardWriteback = useCallback(
    async (id: string): Promise<number | null> => {
      const seq = editSeq.current;
      const gen = writeGen.current;
      const res = await api.discardTaskSourceWriteback(id);
      if (!res.ok) {
        setError(whyItFailed(res.error));
        await refresh();
        return null;
      }
      setError(null);
      applyWriteResult(res.view, seq, gen);
      return res.discarded;
    },
    [applyWriteResult, refresh],
  );

  const resolveSync = useCallback(async (id: string, taskId: string, version: string, choice: "source" | "local") => {
    const seq = editSeq.current;
    const gen = writeGen.current;
    const res = await api.resolveTaskSourceSync(id, taskId, version, choice);
    if (!res.ok) {
      setError(whyItFailed(res.error));
      await refresh();
      return false;
    }
    setError(null);
    applyWriteResult(res.view, seq, gen);
    return true;
  }, [applyWriteResult, refresh]);

  const resolveSyncReviews = useCallback<TaskSourcesState["resolveSyncReviews"]>(async (id, reviews, choice) => {
    const previous = syncOperationsRef.current.get(id);
    if (reviews.length === 0 || previous?.status === "running" || previous?.waitingForQueue) return;

    const total = reviews.length;
    const errors: string[] = [];
    const externalIds = new Map(reviews.map(({ taskId, externalId }) => [taskId, externalId]));
    const retryHint = "Could not confirm the rest of the selection. Check the current queue before retrying.";
    let resolved = 0;
    let waitingForQueue = false;
    setSyncOperation(id, { status: "running", attempted: 0, total });
    try {
      for (let offset = 0; offset < total; offset += MAX_SOURCE_SYNC_RESOLUTIONS) {
        const batch = reviews.slice(offset, offset + MAX_SOURCE_SYNC_RESOLUTIONS)
          .map(({ taskId, version }) => ({ taskId, version }));
        waitingForQueue = true;
        const res = await api.resolveTaskSourceSyncBatch(id, batch, choice);
        // A lost reply may follow a successful write. Read the queue before enabling another action.
        waitingForQueue = !await refresh();
        if (!res.ok || !res.results) {
          errors.push(`${retryHint} ${res.error ?? "No result from the daemon."}`);
          break;
        }
        for (const item of res.results) {
          if (item.error === null) resolved++;
          else errors.push(`${externalIds.get(item.taskId) ?? item.taskId} · ${item.error}`);
        }
        setSyncOperation(id, { status: "running", attempted: offset + batch.length, total });
      }
    } catch {
      errors.push(retryHint);
    } finally {
      setSyncOperation(id, { status: "finished", resolved, total, errors, waitingForQueue });
    }
  }, [refresh, setSyncOperation]);

  return {
    resolveSync,
    resolveSyncReviews,
    syncOperations,
    view,
    save,
    sweep,
    preflight,
    forget,
    retryWriteback,
    discardWriteback,
    error,
  };
}
