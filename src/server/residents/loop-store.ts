import {
  RESIDENT_LOOP_OFF_REFUSAL, isSystemResident, residentFallbackRequestId, residentLoops, residentReturnRequestId,
  type ResidentPacingReceipt, type ResidentPacingRequest, type ResidentRun,
} from "@shared/residents.ts";
import type { TranscriptMessage } from "@shared/types.ts";
import { residentWakeMarker } from "@shared/resident-turn.ts";
import type { DelegatedConversation } from "../delegated-turns.ts";
import type { SessionMessages } from "../harness/index.ts";
import { openDb, sessionSpendSince } from "../db.ts";
import { getResidentRun, inResidentTransaction } from "./store.ts";

export const RESIDENT_DAY_MS = 86_400_000;
export const RESIDENT_RETENTION_MS = 7 * RESIDENT_DAY_MS;
export interface ResidentIteration {
  run_id: string; seq: number; trigger: "launch" | "loop" | "run_now";
  delivery: "claimed" | "sent" | "released" | "unconfirmed";
  transcript_offset: number | null; claimed_at: number; sent_at: number | null;
  conversation_key: string | null; message_id: string | null; message_ts: number | null;
  /** The exact text sent when it was more than marker and loop prompt; NULL when it was not. */
  wake_text: string | null;
  /** The compaction this wake restated the standing task after, or NULL. */
  reanchor_epoch: number | null;
}
/** What a wake sends: its marker, the restated standing task when one is owed, then the loop prompt. */
export function residentWakeTurn(runId: string, seq: number, prompt: string, restatement: string | null = null): string {
  return `${residentWakeMarker(runId, seq)}\n${restatement ? `${restatement}\n\n` : ""}${prompt}`;
}
/** The text one claimed wake carried, which is what confirms its delivery and identifies its turn. */
export function residentWakeTextFor(row: ResidentIteration, run: ResidentRun): string {
  return row.wake_text ?? residentWakeTurn(row.run_id, row.seq, run.settings.loop.prompt);
}
export class ResidentLoopRefusal extends Error {}
export function liveRun(id: string): ResidentRun {
  const run = getResidentRun(id)?.run;
  if (!run || run.endedAt !== null || run.launchState !== "launched") {
    throw new ResidentLoopRefusal("This resident has ended or has not launched.");
  }
  return run;
}
export function residentClaims(): ResidentIteration[] {
  return openDb().prepare("SELECT * FROM resident_iterations WHERE delivery = 'claimed'").all() as unknown as ResidentIteration[];
}
export function claimedIteration(id: string): ResidentIteration | undefined {
  return openDb().prepare("SELECT * FROM resident_iterations WHERE run_id = ? AND delivery = 'claimed'").get(id) as unknown as ResidentIteration | undefined;
}
const CLEAR_REQUEST = "wake_request_delay_s = NULL, wake_request_reason = NULL, wake_request_generation = NULL";
export function pauseResident(id: string, reason: string): void {
  // A pause also drops a queued Run now: the operator's next Run now or Resume decides again.
  openDb().prepare(`UPDATE resident_runs SET loop_state = 'paused', pause_reason = ?, next_wake_at = NULL,
    run_requested_at = NULL, ${CLEAR_REQUEST} WHERE id = ? AND ended_at IS NULL AND launch_state = 'launched'`).run(reason, id);
}
/** Upgrade only the obsolete automatic pause; explicit and guardrail pauses remain durable. */
export function releaseResidentReviewPause(id: string): boolean {
  return !!openDb().prepare(`UPDATE resident_runs SET loop_state = 'working', pause_reason = NULL,
    consumed_generation = NULL WHERE id = ? AND ended_at IS NULL AND launch_state = 'launched'
    AND loop_state = 'paused' AND pause_reason = 'needs-you'`).run(id).changes;
}
export function resumeResident(id: string, working: boolean, generation: number | null, at: number): void {
  const run = liveRun(id);
  openDb().prepare(`UPDATE resident_runs SET loop_state = ?, pause_reason = NULL, wake_reason = NULL, next_wake_at = ?,
    consumed_generation = ?, compaction_failures = 0 WHERE id = ?`).run(working ? "working" : "waiting",
    working || !residentLoops(run.settings.loop) ? null : at + run.settings.loop.delaySeconds * 1000,
    working ? run.consumedGeneration : generation ?? run.consumedGeneration, id);
}
/**
 * End an idle compaction of a resident whose loop is off without pausing it: it goes back to
 * standing by, with `reason` shown beside its state when the compaction did not succeed.
 */
export function settleIdleResidentCompaction(id: string, reason: string | null): void {
  openDb().prepare(`UPDATE resident_runs SET loop_state = 'waiting', wake_reason = ?, next_wake_at = NULL
    WHERE id = ? AND ended_at IS NULL AND loop_state = 'compacting'`).run(reason, id);
}
/** Settle a restatement delivered ahead of a human message, as a delivered wake settles its own. */
export function settleResidentRestatement(id: string, epoch: number): void {
  openDb().prepare("UPDATE resident_runs SET reanchored_epoch = MAX(reanchored_epoch, ?) WHERE id = ?").run(epoch, id);
}
/** The compaction a restatement composed now would settle, or null when none is owed. */
export function residentOwedRestatementEpoch(id: string): number | null {
  const row = openDb().prepare("SELECT compaction_epoch, reanchored_epoch FROM resident_runs WHERE id = ?")
    .get(id) as { compaction_epoch: number; reanchored_epoch: number } | undefined;
  return row && row.compaction_epoch > row.reanchored_epoch ? row.compaction_epoch : null;
}
export function beginResidentCompaction(id: string): void {
  liveRun(id);
  openDb().prepare("UPDATE resident_runs SET loop_state = 'compacting' WHERE id = ?").run(id);
}
export function completeResidentCompaction(id: string, generation: number | null): void {
  const run = liveRun(id);
  // Consume the maintenance generation without scheduling or counting an iteration. The
  // compaction itself is recorded by `markResidentCompacted`, from the driver's boundary.
  openDb().prepare("UPDATE resident_runs SET loop_state = 'waiting', consumed_generation = ?, compaction_failures = 0 WHERE id = ?")
    .run(generation ?? run.consumedGeneration, id);
}
/**
 * Record one compaction of the run's conversation: the only writer of `compaction_epoch`.
 *
 * Reached from the driver's observed boundary, so every compaction counts once whoever asked
 * for it - the loop's own maintenance `/compact`, the harness's auto-compact or native backstop,
 * or a `/compact` the operator typed. The loop's maintenance compaction is measured from that
 * same boundary, which the driver announces before the result that completes it.
 */
export function markResidentCompacted(id: string): boolean {
  return !!openDb().prepare(`UPDATE resident_runs SET compaction_epoch = compaction_epoch + 1
    WHERE id = ? AND ended_at IS NULL AND launch_state = 'launched'`).run(id).changes;
}
/** True when a compaction happened after the last wake that restated the standing task. */
export function residentRestatementOwed(id: string): boolean {
  const row = openDb().prepare("SELECT compaction_epoch, reanchored_epoch FROM resident_runs WHERE id = ?")
    .get(id) as { compaction_epoch: number; reanchored_epoch: number } | undefined;
  return !!row && row.compaction_epoch > row.reanchored_epoch;
}
/** True while a failed compaction waits for its retry: the stored wake is the retry's backoff. */
export function residentCompactionRetryPending(id: string): boolean {
  const row = openDb().prepare("SELECT compaction_failures FROM resident_runs WHERE id = ?").get(id) as { compaction_failures: number } | undefined;
  return !!row && row.compaction_failures > 0;
}
/** Count one more consecutive compaction failure and return the new total. */
export function recordResidentCompactionFailure(id: string): number {
  return (openDb().prepare(`UPDATE resident_runs SET compaction_failures = compaction_failures + 1
    WHERE id = ? RETURNING compaction_failures`).get(id) as { compaction_failures: number }).compaction_failures;
}
/**
 * Leave a failed compaction for a later wake, which compacts again because context is still
 * above the threshold. An idle session gets its wake now, consuming any maintenance
 * generation so the ordinary cadence cannot replace the backoff. A session still unwinding
 * the interrupted turn gets the delay as a pacing request, applied from that turn's completion.
 */
export function retryResidentCompaction(id: string, retry: { delaySeconds: number; reason: string; at: number; generation: number | null; idle: boolean }): void {
  const run = liveRun(id);
  if (run.loopState !== "compacting") return;
  if (retry.idle) {
    openDb().prepare(`UPDATE resident_runs SET loop_state = 'waiting', consumed_generation = ?, next_wake_at = ?,
      wake_reason = ?, ${CLEAR_REQUEST} WHERE id = ?`).run(retry.generation ?? run.consumedGeneration,
      retry.at + retry.delaySeconds * 1000, retry.reason, id);
  } else {
    openDb().prepare(`UPDATE resident_runs SET loop_state = 'waiting', next_wake_at = NULL, wake_reason = ?,
      wake_request_delay_s = ?, wake_request_reason = ?, wake_request_generation = ? WHERE id = ?`).run(
      retry.reason, retry.delaySeconds, retry.reason, Math.max(retry.generation ?? -1, run.consumedGeneration ?? -1), id);
  }
}
/** Queue Run now behind the turn in progress. The first press's time is kept. */
export function requestResidentRun(id: string, at: number): void {
  liveRun(id);
  openDb().prepare("UPDATE resident_runs SET run_requested_at = COALESCE(run_requested_at, ?) WHERE id = ?").run(at, id);
}
/** Drop a queued Run now. True when one was queued. */
export function clearResidentRunRequest(id: string): boolean {
  return !!openDb().prepare("UPDATE resident_runs SET run_requested_at = NULL WHERE id = ? AND run_requested_at IS NOT NULL").run(id).changes;
}
/**
 * A human message reached the run, or a human turn is pending or running: the turn it is in now is
 * a human one (`turn_origin`, C10). Set for the rest of that turn even when it began as a wake,
 * because the operator is present and has spoken.
 */
export function humanResidentTurn(id: string, preservePacing = false): void {
  openDb().prepare(`UPDATE resident_runs SET next_wake_at = NULL, wake_reason = NULL, ${preservePacing ? "" : `${CLEAR_REQUEST},`}
    loop_state = CASE WHEN loop_state = 'paused' THEN 'paused' ELSE 'working' END, turn_origin = 'human'
    WHERE id = ? AND ended_at IS NULL`).run(id);
}

/** Where the turn a resident run is in now came from (C10 in `docs/plans/copilot/phased-plan.md`). */
export type ResidentTurnOrigin = "wake" | "human";

/**
 * The origin of the turn `runId` is in, read at the moment a tool is called. A run with no recorded
 * origin (one from before the column, or a turn nothing has classified yet, such as its opening
 * turn) reads as `human` for an ordinary resident and as `wake` for a system resident, so a refusal
 * keyed on it fails closed. An unknown run reads as `wake`.
 */
export function residentTurnOrigin(runId: string): ResidentTurnOrigin {
  const row = openDb().prepare("SELECT turn_origin FROM resident_runs WHERE id = ?").get(runId) as { turn_origin: string | null } | undefined;
  if (row?.turn_origin === "wake" || row?.turn_origin === "human") return row.turn_origin;
  const run = row ? getResidentRun(runId)?.run : undefined;
  return run && !isSystemResident(run) ? "human" : "wake";
}
export function completeResidentGeneration(id: string, generation: number, at: number): boolean {
  return inResidentTransaction(() => {
    const run = liveRun(id);
    if (run.loopState === "paused" || run.loopState === "compacting" || claimedIteration(id) ||
        generation < (run.consumedGeneration ?? -1)) return false;
    const request = openDb().prepare(`SELECT wake_request_delay_s AS delay, wake_request_reason AS reason,
      wake_request_generation AS generation FROM resident_runs WHERE id = ?`).get(id) as {
      delay: number | null; reason: string | null; generation: number | null;
    };
    // A hold can accept pacing after this generation already completed. Consume that
    // request once on release, while repeated completion events remain inert.
    const applies = request.generation !== null && request.generation >= (run.consumedGeneration ?? -1) && request.generation <= generation;
    if (generation === run.consumedGeneration && !applies) return false;
    // A resident whose loop is off stands by after every turn: nothing is scheduled.
    const loops = residentLoops(run.settings.loop);
    openDb().prepare(`UPDATE resident_runs SET loop_state = 'waiting', consumed_generation = ?,
      next_wake_at = ?, wake_reason = ?, ${CLEAR_REQUEST} WHERE id = ?`).run(
      generation, loops ? at + (applies ? request.delay! : run.settings.loop.delaySeconds) * 1000 : null,
      loops && applies ? request.reason : null, id);
    return true;
  });
}
export function paceResident(id: string, request: ResidentPacingRequest, generation: number, at: number, held = false): ResidentPacingReceipt {
  return inResidentTransaction(() => {
    const run = liveRun(id);
    const prior = openDb().prepare("SELECT receipt FROM resident_pacing_calls WHERE run_id = ? AND call_id = ?")
      .get(id, request.callId) as { receipt: string } | undefined;
    if (prior) return JSON.parse(prior.receipt) as ResidentPacingReceipt;
    if (!residentLoops(run.settings.loop)) throw new ResidentLoopRefusal(RESIDENT_LOOP_OFF_REFUSAL);
    if (run.loopState === "paused") throw new ResidentLoopRefusal(`This resident is paused. Recorded pause reason: ${run.pauseReason ?? "unspecified reason"}. Use Resume or Run now in the resident controls after resolving any guardrail.`);
    const settings = run.settings.loop;
    const delay = Math.min(settings.maxDelaySeconds, Math.max(settings.minDelaySeconds, request.delaySeconds));
    const pending = held || run.loopState !== "waiting" || !!claimedIteration(id) || generation > (run.consumedGeneration ?? -1);
    const receipt: ResidentPacingReceipt = { callId: request.callId, delaySeconds: delay, pending, nextWakeAt: pending ? null : at + delay * 1000 };
    if (pending) {
      openDb().prepare(`UPDATE resident_runs SET wake_request_delay_s = ?, wake_request_reason = ?,
        wake_request_generation = ? WHERE id = ?`).run(delay, request.reason, Math.max(generation, (run.consumedGeneration ?? -1) + (held ? 0 : 1)), id);
    } else {
      openDb().prepare(`UPDATE resident_runs SET next_wake_at = ?, wake_reason = ?, ${CLEAR_REQUEST} WHERE id = ?`).run(receipt.nextWakeAt, request.reason, id);
    }
    openDb().prepare("INSERT INTO resident_pacing_calls VALUES (?, ?, ?, ?)").run(id, request.callId, JSON.stringify(receipt), at);
    return receipt;
  });
}
/**
 * Claim the next wake. `restatement` is the standing task to restate when a compaction is
 * owed one; it is carried only when the epochs, read inside this transaction, still owe it.
 */
export function claimResidentWake(id: string, trigger: "loop" | "run_now", offset: number | null, at: number,
  conversationKey: string | null = null, restatement: string | null = null): ResidentIteration | null {
  return inResidentTransaction(() => {
    const run = liveRun(id);
    if (run.loopState === "paused" || claimedIteration(id)) return null;
    const seq = run.lastSeq + 1;
    const epochs = openDb().prepare("SELECT compaction_epoch, reanchored_epoch FROM resident_runs WHERE id = ?")
      .get(id) as { compaction_epoch: number; reanchored_epoch: number };
    const reanchor = restatement && epochs.compaction_epoch > epochs.reanchored_epoch ? epochs.compaction_epoch : null;
    // The loop claims a wake only while the session is idle with nothing pending, so this never
    // relabels a human turn in progress (C10).
    openDb().prepare("UPDATE resident_runs SET last_seq = ?, loop_state = 'working', next_wake_at = NULL, turn_origin = 'wake' WHERE id = ?").run(seq, id);
    openDb().prepare(`INSERT INTO resident_iterations (run_id, seq, trigger, delivery, transcript_offset, claimed_at, conversation_key,
      wake_text, reanchor_epoch) VALUES (?, ?, ?, 'claimed', ?, ?, ?, ?, ?)`).run(id, seq, trigger, offset, at, conversationKey,
      reanchor === null ? null : residentWakeTurn(id, seq, run.settings.loop.prompt, restatement), reanchor);
    return claimedIteration(id)!;
  });
}
/** Inspect a transcript already matched to the claim's native conversation. Recovery and presentation use the same evidence. */
export function findResidentWakeTurn(row: ResidentIteration, expected: string, transcript: SessionMessages | null): TranscriptMessage | null {
  if (!transcript || row.transcript_offset === null) return null;
  let offset = row.transcript_offset;
  try {
    for (;;) {
      const page = transcript.read.after(transcript.path, offset, 50);
      const turn = page.messages.find(m => m.role === "user" && m.origin !== "remote" && m.id && m.text === expected
        && m.ts >= row.claimed_at - 5_000 && m.ts <= row.claimed_at + RESIDENT_DAY_MS);
      if (turn) return turn;
      if (page.atEnd || page.end <= offset) return null;
      offset = page.end;
    }
  } catch { return null; }
}

/** Syntax is never authorship: bind a confirmed delivery to one native turn in its conversation. */
export function residentWakePresentation(message: TranscriptMessage, conversation?: DelegatedConversation | null): string | null {
  const marker = /^\[mission-resident:([A-Za-z0-9-]+):(\d+)\]\n/.exec(message.text ?? "");
  if (!marker || !conversation || message.role !== "user") return null;
  const row = openDb().prepare("SELECT * FROM resident_iterations WHERE run_id = ? AND seq = ? AND delivery = 'sent' AND conversation_key = ?")
    .get(marker[1]!, Number(marker[2]), conversation.key) as unknown as ResidentIteration | undefined;
  const run = row && getResidentRun(row.run_id)?.run;
  if (!row || !run) return null;
  const expected = residentWakeTextFor(row, run);
  if (message.text !== expected) return null;
  if (row.message_id === null) {
    const turn = findResidentWakeTurn(row, expected, conversation.transcript);
    if (!turn) return null;
    try {
      openDb().prepare("UPDATE resident_iterations SET message_id = ?, message_ts = ? WHERE run_id = ? AND seq = ? AND message_id IS NULL")
        .run(turn.id, turn.ts, row.run_id, row.seq);
    } catch { return null; }
    row.message_id = turn.id;
    row.message_ts = turn.ts;
  }
  // Everything after the marker line: the loop prompt, and any restated standing task before it.
  return row.message_id === message.id && row.message_ts === message.ts
    ? expected.slice(residentWakeMarker(row.run_id, row.seq).length + 1) : null;
}
export function settleResidentClaim(row: ResidentIteration, delivery: "sent" | "released" | "unconfirmed", at: number,
  { retryAt = at + 1000, recoveredTurn }: { retryAt?: number; recoveredTurn?: Pick<TranscriptMessage, "id" | "ts"> } = {}): void {
  inResidentTransaction(() => {
    // On recovery pin the confirming turn in the same write, before any later reader could bind a copy.
    const turn = delivery === "sent" ? recoveredTurn : undefined;
    const changed = openDb().prepare(`UPDATE resident_iterations SET delivery = ?, sent_at = ?, message_id = ?, message_ts = ?
      WHERE run_id = ? AND seq = ? AND delivery = 'claimed'`)
      .run(delivery, delivery === "sent" ? at : null, turn?.id ?? null, turn?.ts ?? null, row.run_id, row.seq);
    if (!changed.changes) return;
    // Only a delivered restatement settles what it restated. A released one was never sent, and
    // an unconfirmed one may not have been, so the next wake restates again rather than risk none.
    if (delivery === "sent" && row.reanchor_epoch !== null) {
      openDb().prepare("UPDATE resident_runs SET reanchored_epoch = MAX(reanchored_epoch, ?) WHERE id = ?").run(row.reanchor_epoch, row.run_id);
    }
    if (delivery !== "released") openDb().prepare("UPDATE resident_runs SET iteration = iteration + 1 WHERE id = ?").run(row.run_id);
    if (delivery === "unconfirmed") pauseResident(row.run_id, "wake delivery unconfirmed");
    if (delivery === "released") openDb().prepare(`UPDATE resident_runs SET loop_state = 'waiting', next_wake_at = ?
      WHERE id = ? AND ended_at IS NULL AND loop_state = 'working'`).run(retryAt, row.run_id);
  });
}
export function pruneResidentLoop(at: number): void {
  openDb().prepare(`DELETE FROM resident_iterations WHERE
    (delivery IN ('sent', 'released') AND claimed_at < ?) OR
    (delivery = 'unconfirmed' AND run_id IN (SELECT id FROM resident_runs WHERE ended_at IS NOT NULL))`).run(at - RESIDENT_RETENTION_MS);
}
/** The request-id prefixes a model-fallback move launches with; the rest is the replaced run's id. */
const RESIDENT_MOVE_PREFIXES = ["resident-fallback:", "resident-return:"] as const;
/** How many replaced runs a guardrail follows back, so a damaged chain cannot loop or grow. */
const RESIDENT_MOVE_CHAIN_LIMIT = 64;

interface GuardrailRun { id: string; taskId: string; executionSlot: string }

/**
 * The runs one resident's guardrails count together: this run, and each run a model-fallback move
 * replaced to reach it (`resident-fallback:<id>`, `resident-return:<id>`) with work in the window.
 * A move between harnesses is the same standing task, so it neither
 * resets the iteration cap nor gives the resident a fresh spend cap. A Launch or Restart starts a
 * new chain, as it always has.
 */
export function residentGuardrailRuns(run: ResidentRun, since: number): GuardrailRun[] {
  const read = openDb().prepare(`SELECT id, task_id, launch_request_id, execution_slot, ended_at,
    json_extract(handoff, '$.sourceId') AS source_id FROM resident_runs WHERE id = ?`);
  const out: GuardrailRun[] = [];
  const legacyKeys: string[] = [];
  const seen = new Set<string>();
  let id: string | null = run.id;
  while (id && !seen.has(id) && seen.size < RESIDENT_MOVE_CHAIN_LIMIT) {
    seen.add(id);
    const row = read.get(id) as { id: string; task_id: string; launch_request_id: string; source_id: string | null; execution_slot: string; ended_at: number | null } | undefined;
    if (!row) break;
    // A live legacy sibling can outlast the predecessor's own accounting window.
    legacyKeys.push(row.execution_slot === "fallback" ? residentReturnRequestId(row.id) : residentFallbackRequestId(row.id));
    if (!out.length || row.ended_at === null || row.ended_at > since) {
      out.push({ id: row.id, taskId: row.task_id, executionSlot: row.execution_slot });
    }
    const prefix = RESIDENT_MOVE_PREFIXES.find((candidate) => row.launch_request_id.startsWith(candidate));
    // Retry keys identify the attempt. Follow the verified predecessor for
    // current moves and retain the request-id path for pre-handoff rows.
    id = row.source_id ?? (prefix ? row.launch_request_id.slice(prefix.length) : null);
  }
  // Count launched siblings once without spending traversal budget on retries.
  // A legacy reservation may still be running after recovery. Its exact key
  // and pinned revision are for accounting only and never authorize takeover.
  if (out.length) {
    const siblings = openDb().prepare(`SELECT id, task_id AS taskId, execution_slot AS executionSlot
      FROM resident_runs WHERE launch_state = 'launched' AND (
        (ended_at > ? AND json_extract(handoff, '$.settled') IS NULL
          AND json_extract(handoff, '$.sourceId') IN (${out.map(() => "?").join(",")}))
        OR (handoff IS NULL AND (ended_at IS NULL OR ended_at > ?)
          AND profile_id = ? AND profile_revision = ? AND launch_request_id IN (${legacyKeys.map(() => "?").join(",")})))`)
      .all(since, ...out.map(member => member.id), since, run.profileId, run.profileRevision, ...legacyKeys) as unknown as GuardrailRun[];
    for (const attempt of siblings) if (!seen.has(attempt.id)) out.push(attempt);
  }
  return out;
}

/** What one resident spent across its chain of runs since `since`; null cost when it cannot be measured. */
function residentChainSpend(runs: readonly GuardrailRun[], since: number): { costUsd: number | null; entries: Array<{ at: number; costUsd: number }> } {
  const read = openDb().prepare("SELECT id, agent_session_id FROM sdk_sessions WHERE task_id = ?");
  const entries: Array<{ at: number; costUsd: number }> = [];
  let measurable = true;
  for (const member of runs) {
    const sessions = read.all(member.taskId) as Array<{ id: string; agent_session_id: string | null }>;
    const spend = sessionSpendSince(
      [...new Set(sessions.flatMap((s) => [s.id, ...(s.agent_session_id ? [s.agent_session_id] : [])]))],
      since,
      // Every conversation the run's sessions held, including those a compaction replaced.
      sessions.map((s) => s.id),
    );
    for (const entry of spend.entries) {
      if (entry.costUsd !== null) entries.push({ at: entry.at, costUsd: entry.costUsd });
      // A run on its fallback may be on a model Mission Control cannot price. Its profile was
      // saved knowing that (the editor says the spend cap is unavailable there), so that usage is
      // left out rather than leaving the whole chain unmeasurable.
      else if (member.executionSlot !== "fallback") measurable = false;
    }
  }
  entries.sort((a, b) => a.at - b.at);
  return { costUsd: measurable ? entries.reduce((sum, entry) => sum + entry.costUsd, 0) : null, entries };
}

export function residentGuardrail(run: ResidentRun, at: number): string | null {
  // An on-call resident runs no guardrails: its stored caps are kept for a switch back to a loop.
  if (!residentLoops(run.settings.loop)) return null;
  const settings = run.settings.loop;
  const since = at - RESIDENT_DAY_MS;
  const chain = residentGuardrailRuns(run, since);
  const rows = openDb().prepare(`SELECT claimed_at FROM resident_iterations WHERE run_id IN (${chain.map(() => "?").join(",")})
    AND delivery IN ('claimed', 'sent', 'unconfirmed') AND claimed_at > ? ORDER BY claimed_at`)
    .all(...chain.map((member) => member.id), since) as Array<{ claimed_at: number }>;
  if (settings.iterationCap !== null && rows.length >= settings.iterationCap) {
    const available = rows[rows.length - settings.iterationCap]!.claimed_at + RESIDENT_DAY_MS;
    return `Iteration guardrail reached. Resume after ${new Date(available).toISOString()}.`;
  }
  if (settings.spendCapUsd !== null) {
    const spend = residentChainSpend(chain, since);
    // Unmeasurable on its fallback: the cap does not hold rather than pausing the one harness
    // the resident has left. The iteration cap still does.
    if (spend.costUsd === null && run.executionSlot === "fallback") return null;
    if (spend.costUsd === null) return "Spend cannot be measured. Resume when the unpriced usage leaves the 24-hour window.";
    if (spend.costUsd >= settings.spendCapUsd) {
      let remaining = spend.costUsd;
      for (const entry of spend.entries) {
        remaining -= entry.costUsd;
        if (remaining < settings.spendCapUsd) return `Spend guardrail reached. Resume after ${new Date(entry.at + RESIDENT_DAY_MS).toISOString()}.`;
      }
    }
  }
  return null;
}
