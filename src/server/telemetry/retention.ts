/**
 * Age, capacity and admission pressure.
 *
 * Two windows, deliberately different lengths, and the difference is the whole point:
 *
 * - **Payload retention (7 days)** bounds the bytes. Journal facts and undelivered batches are
 *   the large objects, and they age out first.
 * - **Reducer-state retention (30 days)** bounds the IDENTITIES. Dedupe cursors and bounded
 *   reducer rows are tiny and have to outlive the payloads, because P5's rolling cohorts need
 *   a 30-day lookback and because an expired historical source must never be importable again
 *   as fresh activity. A unique key on a row that gets deleted is not durable deduplication.
 *
 * Both are charged to the same total byte budget. When the stricter of age and capacity bites,
 * the loss is COUNTED and visible rather than inferred later from a chart with a hole in it -
 * and where a failure prevented even the counter from being written, recovery says "unknown"
 * rather than claiming a precise number it does not have.
 */
import { TELEMETRY_LIMITS } from "@shared/telemetry.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { getAppConfig, setAppConfig } from "../db.ts";
import type { DatabaseSync } from "node:sqlite";
import { exportShape } from "@shared/telemetry-export-shapes.ts";
import { resourceAttributes } from "./capture.ts";
import { getTelemetryConfig } from "./config.ts";
import { digest } from "./identity.ts";
import { expirePrObservations } from "./pr-observations.ts";
import {
  expiredBatchIds,
  exportLedgerHorizon,
  getDestination,
  hasIdleSeries,
  hasNetworkWaitingDelivery,
  listGaps,
  lowestConsumedSeq,
  pruneJournalPayloads,
  pressurePayloadSequences,
  pruneSelectedPayloads,
  pruneJournalRows,
  pruneOrphanedContexts,
  pruneExportHours,
  pruneOrphanedResources,
  pruneRetiredSeries,
  pruneSourceIdentities,
  pruneTaskOutcomeState,
  pruneTerminalDeliveries,
  releaseTerminalBatchPayloads,
  recordGap,
  releaseBatchPayload,
  settleDelivery,
  telemetryTransaction,
  updateDestination,
  usedBytes,
} from "./store.ts";

/** Start shedding before the hard cap, so ordinary capture keeps working while it drains. */
const PRESSURE_RATIO = 0.9;

/** How much work one pass does. Bounded so the sweep cannot become the thing that stalls. */
const BATCH_LIMIT = 500;

/**
 * How many journal payloads one pressure step prunes before re-checking the budget.
 *
 * Small enough that the sweep overshoots by little, large enough that it is not one aggregate
 * query per row.
 */
const PRESSURE_CHUNK = 25;


function reconcileNetworkWaitingDestinations(d: DatabaseSync, now: number): void {
  for (const profile of ["user", "product"] as const) {
    if (
      getDestination(d, profile).waitingSince !== null &&
      !hasNetworkWaitingDelivery(d, profile)
    ) {
      updateDestination(d, profile, { waitingSince: null }, now);
    }
  }
}

export interface RetentionPassResult {
  expiredBatches: number;
  prunedPayloads: number;
  prunedRows: number;
  prunedIdentities: number;
  prunedContexts: number;
  prunedResources: number;
  /**
   * Series of a resource this process no longer runs as, idle past the reducer window, on a
   * destination whose export shape has a series budget.
   */
  prunedSeries: number;
  /** Hourly export ledger rows for hours a backend can no longer be billing. */
  prunedExportHours: number;
  /** Payloads of terminal batches released past the window, including retained ones. */
  releasedTerminalBatches: number;
  /** Settled delivery rows dropped once nothing referenced them. */
  prunedDeliveries: number;
  /** Incomplete retained PR observations swept past the late-outcome horizon. */
  expiredPrObservations: number;
  underPressure: boolean;
  pressureReliefPending: boolean;
}

export function runRetentionPass(now = Date.now()): RetentionPassResult {
  return telemetryTransaction((d) => {
    const result: RetentionPassResult = {
      expiredBatches: 0,
      prunedPayloads: 0,
      prunedRows: 0,
      prunedIdentities: 0,
      prunedContexts: 0,
      prunedResources: 0,
      prunedSeries: 0,
      prunedExportHours: 0,
      releasedTerminalBatches: 0,
      prunedDeliveries: 0,
      expiredPrObservations: 0,
      underPressure: false,
      pressureReliefPending: false,
    };

    const payloadCutoff = now - TELEMETRY_LIMITS.payloadRetentionMs;
    const stateCutoff = now - TELEMETRY_LIMITS.reducerStateRetentionMs;
    d.prepare(`DELETE FROM telemetry_source_state WHERE rowid IN (
      SELECT rowid FROM telemetry_source_state WHERE expires_at <= ? LIMIT ?
    )`).run(now, BATCH_LIMIT);

    // 1. Undelivered batches past the age window. Expired, not silently deleted: an operator
    //    who was offline for eight days is told what did not make it.
    const stale = expiredBatchIds(d, payloadCutoff, now, BATCH_LIMIT);
    for (const id of stale) {
      settleDelivery(
        d,
        id,
        { state: "expired", attempts: 0, nextAttemptAt: now, lastError: "aged out of the retention window" },
        now,
      );
      releaseBatchPayload(d, id);
    }
    reconcileNetworkWaitingDestinations(d, now);
    if (stale.length > 0) {
      recordGap(d, "payload_expired", `${stale.length} batch(es) aged out`, now, stale.length);
      result.expiredBatches = stale.length;
    }

    // 2. Journal payloads that are both past the window and already projected by EVERY
    //    projection. The checkpoint bound is what stops a sweep from deleting facts a slow
    //    reducer has not seen yet.
    const consumedThrough = lowestConsumedSeq(d);
    if (consumedThrough !== null) {
      result.prunedPayloads = pruneJournalPayloads(d, payloadCutoff, consumedThrough, now, BATCH_LIMIT);
    }

    // 3. Capacity pressure. Age alone is not enough on a busy installation, so the same two
    //    steps run again against the byte budget - but PROPORTIONALLY, stopping the moment the
    //    budget is back under the mark.
    if (overPressure(d)) {
      result.underPressure = true;
      const relieved = relievePressure(d, now, consumedThrough, () => overPressure(d));
      result.pressureReliefPending = relieved.pressureReliefPending;
      result.expiredBatches += relieved.expiredBatches;
      result.prunedPayloads += relieved.prunedPayloads;
    }

    // 4. Settled delivery bookkeeping. The payload of a terminal batch past the window goes
    //    first - including the retained stale-generation case, whose keep/discard/transfer
    //    window has by then expired - and then the row that described it. Without this, every
    //    batch an installation ever produced left a permanent row behind.
    result.releasedTerminalBatches = releaseTerminalBatchPayloads(d, payloadCutoff, BATCH_LIMIT);
    result.prunedDeliveries = pruneTerminalDeliveries(d, payloadCutoff, BATCH_LIMIT);

    // 5. The long window. Identities and their emptied rows finally go, together, so a
    //    reconciliation cannot resurrect an expired source as new activity in between.
    result.prunedRows = pruneJournalRows(d, stateCutoff, BATCH_LIMIT);
    result.prunedIdentities = pruneSourceIdentities(d, stateCutoff, BATCH_LIMIT);
    pruneTaskOutcomeState(d, stateCutoff, BATCH_LIMIT);
    // Series this build can no longer contribute to, for a destination whose export shape has a
    // series budget. A resource is an app version, so once the running process is a different
    // one, an old version's idle series only count against that destination's ceilings. The
    // running resource's series are never pruned, at any age.
    //
    // Only budgeted shapes, and deliberately so. A pruned series that its version reports
    // again - a rollback after a month on a newer build - restarts its cumulative stream from
    // zero. A budgeted destination accepts that, because its budget needs the room. A `full`
    // destination and the local profile keep every series, exactly as they always have.
    const config = getTelemetryConfig();
    for (const profile of ["user", "product"] as const) {
      if (exportShape(config[profile].exportShape).seriesBudget === null) continue;
      if (!hasIdleSeries(d, profile, stateCutoff)) continue;
      result.prunedSeries += pruneRetiredSeries(
        d,
        profile,
        digest(resourceAttributes()),
        stateCutoff,
        BATCH_LIMIT,
      );
    }
    // The hourly export ledger remembers every hour a point can still be stamped with: a fact
    // projected late keeps its event hour, and that hour's allowance must still be on record.
    // The projection stamps anything older than this window with its own clock, so the two
    // agree on which hours are tracked.
    result.prunedExportHours = pruneExportHours(d, exportLedgerHorizon(now));
    result.prunedContexts = pruneOrphanedContexts(d);
    // After the series prune, so a retired version's resource row goes in the same pass.
    result.prunedResources = pruneOrphanedResources(d);

    // 6. Phase 3's retained pull request associations, on the SAME long window rather than a
    //    horizon of their own. Only incomplete observations count as gaps; successfully
    //    captured associations and merges are ordinary cleanup. "We stopped looking" and
    //    "it never merged" are different answers and a cohort must tell them apart.
    result.expiredPrObservations = expirePrObservations(d, now, BATCH_LIMIT);
    if (result.expiredPrObservations > 0) {
      recordGap(
        d,
        "payload_expired",
        `${result.expiredPrObservations} pull request observation(s) passed the late-outcome horizon`,
        now,
        result.expiredPrObservations,
      );
    }

    return result;
  });
}

/**
 * A loss counter that could not itself be written, owed to the next writable moment.
 *
 * Process-level, and deliberately not durable: the whole premise is that a write just failed,
 * so the only place left to remember it is memory. It is not lost by being in memory either,
 * because a crash before it can be flushed leaves the in-progress marker set, and the next
 * start reports the unknown gap for that reason instead.
 */
let unknownGapPending = false;

/** Remember that `recordGap` itself threw. Called from capture's containment boundary. */
export function markUnknownGapPending(): void {
  unknownGapPending = true;
}

/**
 * Write a deferred unknown gap if one is owed and the store is writable again.
 *
 * Without this the promise in docs/observability.md held only by coincidence: a failed gap
 * write followed by a clean shutdown recorded nothing at all, and health showed zero gaps for
 * an incident where a fact was refused AND its own counter failed. Returns whether it wrote.
 */
export function flushPendingUnknownGap(now = Date.now()): boolean {
  if (!unknownGapPending) return false;
  try {
    telemetryTransaction((d) =>
      recordGap(
        d,
        "unknown_gap",
        "a loss counter could not be written, so at least one refusal is uncounted",
        now,
      ),
    );
    unknownGapPending = false;
    return true;
  } catch {
    return false;
  }
}

/** Test-only: forget any owed gap so one file's fixtures cannot leak into another's. */
export function resetPendingUnknownGap(): void {
  unknownGapPending = false;
}

/**
 * Note that the previous run ended abruptly, and mark this one as in progress.
 *
 * Called once at startup, and ONLY while collection is enabled so a never-opted-in
 * installation still stores nothing.
 *
 * What an unclean stop actually costs is the pre-acceptance gap: a crash between a business
 * operation committing and its `capture()` call loses that fact, and nothing durable records
 * how many there were. Everything after acceptance is recoverable - an unprojected journal row
 * replays, an unacknowledged batch is retried - so this does not claim those were lost. It
 * claims only that the count is unknown, which is the one thing the data can support.
 *
 * Returns whether a gap was recorded, so a caller can log it.
 */
export function noteTelemetryRunStart(enabled: boolean, now = Date.now()): boolean {
  if (!enabled) return false;
  const previous = getAppConfig(APP_CONFIG_ENTRIES.telemetryRuntime);
  const unclean = previous !== undefined && previous.cleanShutdown === false;
  if (unclean) {
    recordUnknownGapOnRecovery(
      "the previous run ended without a clean shutdown; facts captured between a business commit and their capture call cannot be counted",
      now,
    );
  }
  setAppConfig(APP_CONFIG_ENTRIES.telemetryRuntime, { cleanShutdown: false });
  return unclean;
}

/**
 * Record that this run ended in an orderly way, so the next start does not report a gap.
 *
 * An owed unknown gap is written first. If it still cannot be written, the run is deliberately
 * NOT marked clean: leaving the in-progress marker set makes the next start report the unknown
 * gap, which is the outcome that keeps the promise even when the store is the thing at fault.
 */
export function noteTelemetryRunStopped(enabled: boolean, now = Date.now()): void {
  if (!enabled) return;
  flushPendingUnknownGap(now);
  if (unknownGapPending) return;
  setAppConfig(APP_CONFIG_ENTRIES.telemetryRuntime, { cleanShutdown: true });
}

/**
 * Arm or settle the unclean-shutdown detector for a collection change made MID-RUN.
 *
 * `noteTelemetryRunStart` reads `config.enabled` once, at process start, and that missed the
 * normal way collection gets turned on: `PUT /api/telemetry/config` against a daemon that is
 * already running. Nothing wrote the marker for that transition, so a crash any time after a
 * live opt-in left the next boot computing a clean start and recording no gap - the one
 * mechanism that catches a pre-acceptance loss, silently off for the common case.
 *
 * Turning collection OFF settles the marker rather than leaving it armed, because nothing can
 * be lost while collection is off and a marker left saying "in progress" would report a gap
 * that never happened. It settles through the shutdown path, so it inherits that path's
 * refusal to call itself clean while a gap is still owed and unwritable.
 */
export function noteTelemetryCollectionChanged(capturing: boolean): void {
  // Deliberately NOT routed through `noteTelemetryRunStopped`, which flushes an owed gap and so
  // opens a transaction of its own. This runs inside the config write's transaction, and while
  // that nesting is now survivable, the flush would still clear its in-memory "owed" flag
  // against a row the outer transaction could yet roll back - losing the incident for good.
  //
  // The property that mattered is kept without the write: a run with a gap still owed does not
  // get to record itself as clean. The gap itself settles at the next capture or at shutdown,
  // which is where it settled before.
  setAppConfig(APP_CONFIG_ENTRIES.telemetryRuntime, {
    cleanShutdown: !capturing && !unknownGapPending,
  });
}

/** Whether the store is over the shedding threshold right now. */
function overPressure(d: import("node:sqlite").DatabaseSync): boolean {
  return usedBytes(d) > TELEMETRY_LIMITS.maxTotalBytes * PRESSURE_RATIO;
}

/**
 * Shed just enough to get back under the threshold, oldest first.
 *
 * The budget is re-checked between every drop, and that is the whole point. Taking a fixed
 * slice instead meant a brief overshoot - the tail of one short outage - expired up to 500
 * batches in a single tick, which on an ordinary installation is the ENTIRE undelivered queue
 * for every destination. The loss was counted rather than silent, but it was wildly out of
 * proportion to the condition that triggered it, and it threw away data that would have been
 * delivered a minute later.
 *
 * `stillOver` is injected so a test can drive the stopping behaviour without having to
 * manufacture 230 MiB of telemetry.
 */
export function relievePressure(
  d: import("node:sqlite").DatabaseSync,
  now: number,
  consumedThrough: number | null,
  stillOver: () => boolean,
): { expiredBatches: number; prunedPayloads: number; pressureReliefPending: boolean } {
  let expiredBatches = 0;
  let prunedPayloads = 0;

  // Undelivered payloads first: they are the largest objects and the least recoverable cost,
  // since a journal payload past its checkpoint has already contributed everything it will.
  for (const id of expiredBatchIds(d, now, now, BATCH_LIMIT)) {
    if (!stillOver()) break;
    settleDelivery(
      d,
      id,
      { state: "expired", attempts: 0, nextAttemptAt: now, lastError: "dropped under capacity pressure" },
      now,
    );
    releaseBatchPayload(d, id);
    expiredBatches += 1;
  }
  reconcileNetworkWaitingDestinations(d, now);
  if (expiredBatches > 0) {
    recordGap(
      d,
      "payload_expired",
      `${expiredBatches} batch(es) dropped under capacity pressure`,
      now,
      expiredBatches,
    );
  }

  // Then already-projected journal payloads, in small chunks for the same reason.
  if (consumedThrough !== null && stillOver()) {
    const sequences = pressurePayloadSequences(d, now, consumedThrough, BATCH_LIMIT);
    for (let offset = 0; offset < sequences.length; offset += PRESSURE_CHUNK) {
      prunedPayloads += pruneSelectedPayloads(d, now, sequences.slice(offset, offset + PRESSURE_CHUNK));
      if (!stillOver()) break;
    }
  }

  const hitLimit = prunedPayloads >= BATCH_LIMIT || expiredBatches >= BATCH_LIMIT;
  return { expiredBatches, prunedPayloads, pressureReliefPending: hitLimit && stillOver() };
}

/** Resume only capacity shedding after yielding the writer to other daemon work. */
export function continuePressureRelief(now = Date.now()): boolean {
  return telemetryTransaction((d) => {
    if (!overPressure(d)) return false;
    return relievePressure(d, now, lowestConsumedSeq(d), () => overPressure(d)).pressureReliefPending;
  });
}

/**
 * Report an unknown gap when the daemon can tell something was lost but not how much.
 *
 * The alternative - assuming zero - is the one answer the data can never support.
 */
export function recordUnknownGapOnRecovery(detail: string, now = Date.now()): void {
  try {
    telemetryTransaction((d) => recordGap(d, "unknown_gap", detail, now));
  } catch {
    /* nothing left to do; the gap counter is itself unavailable */
  }
}

/** Whether any loss has been recorded at all, for the health view's honesty flag. */
export function hasRecordedGaps(): boolean {
  return telemetryTransaction((d) => listGaps(d).length > 0);
}
