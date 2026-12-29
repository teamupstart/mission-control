// The away buffer: what happened while you were gone, folded into something short
// enough to read on your way back to the desk. Pure and unit-tested; the daemon's
// away poller owns an instance and the digest renders it.
//
// Coalescing, not appending, is the whole design. Six sessions finishing produces
// six notifications under the old behaviour; here it produces six entries, and a
// session that finishes, restarts and finishes again produces ONE entry with a
// count of 2. That is the difference between a log and a digest.

import { reportAlert, type Alert, type AlertKind } from "./alerts.ts";
import type { AwayAchievementLine } from "./achievement-celebrations.ts";
import { reportAuthorLabel, reportToRead, type ReportItem } from "./reports.ts";

/**
 * One thing that happened, possibly more than once.
 *
 * Keyed on the alert's own `id`, which the engine already guarantees is stable per
 * (kind, subject) - the same property that lets a repeat notification replace its
 * predecessor via the Notification tag. Reusing it means the buffer cannot drift
 * from the alert engine's idea of what counts as "the same event".
 */
export interface AwayEvent {
  sessionTitles?: Alert["sessionTitles"];
  key: string;
  kind: AlertKind;
  sessionId: string | null;
  title: string;
  body: string;
  /** When this first happened while away, and when it last did. */
  firstAt: number;
  lastAt: number;
  /** How many times it happened. 1 unless it recurred. */
  count: number;
  /** Who posted it, for a `report` event: the rollup names the agents with reports waiting. */
  agentName?: string;
}

export interface AwayBuffer {
  /** When away mode was entered - the window this buffer covers. */
  since: number;
  /**
   * Away time this buffer accounts for: 0 while the window is still open, its own
   * duration once closed, and the SUM of both once two windows are merged.
   *
   * Tracked apart from `since` because a merged buffer covers two breaks with time
   * AT THE DESK between them. `until - since` would bill that desk time as away and
   * tell you that you were gone for 70 minutes when you were gone for 20 - the same
   * overstatement `dropped` exists to avoid, pointed the other way.
   */
  awayMs: number;
  events: AwayEvent[];
  /**
   * Events dropped because the buffer hit its cap. Surfaced rather than silently
   * truncated: a digest that quietly omits things reads as "that's all that
   * happened", which is worse than saying it lost count.
   */
  dropped: number;
}

/**
 * What you read when you come back: the rendered form of a closed away window.
 *
 * Lives here rather than beside the builder because it crosses the wire - the
 * dashboard's return panel renders exactly this.
 */
export interface AwayDigest {
  /** The window this covers - its start, and when it was read. */
  since: number;
  until: number;
  /**
   * How long you were ACTUALLY away, which is `until - since` for a single window
   * and less than it for a merged one (see AwayBuffer.awayMs). This is what the card
   * and the model are told, so neither can claim a break you didn't take.
   */
  awayMs: number;
  /** Deterministic one-liner, e.g. "1 stuck · 3 finished". Always present. */
  rollup: string;
  /** Per-event lines, most urgent first. Always present. */
  lines: string[];
  /** Model-written summary, or null when the model was unavailable or declined. */
  narrative: string | null;
  /** True when nothing happened - callers should say nothing at all. */
  empty: boolean;
  /**
   * Achievements earned while away, as structured lines: a level reached leads, highlighted. Read
   * from the achievements store on every digest read, never from the buffer, so the lines survive
   * a lost response or a restart until the dashboard's receipt settles them. Absent when there
   * are none, or while achievements are not shown.
   */
  achievements?: AwayAchievementLine[];
  /** The batches whose lines `achievements` holds, for the dashboard's receipt. */
  achievementBatchIds?: string[];
}

/**
 * A LOOK at the away window that is still open - what the topbar's away card shows
 * while you are still away.
 *
 * Deliberately not `AwayDigest`, and deliberately not read from the same route. A
 * digest is the rendered form of a CLOSED window: it costs a model call, and
 * `/api/away/digest` hands it over exactly once (see `AwayWatcher.takePending`)
 * because there is nowhere to recover it from afterwards. It also answers "nothing"
 * for the entire time you are actually away, since the pending slot only fills when
 * the window closes. A panel polling that route for a live count would therefore read
 * nothing right up until the moment it destroyed the digest it was trying to preview.
 * This shape is the non-destructive half: derived on demand, owning nothing.
 */
export interface AwayBufferSummary {
  /** When the open window started, or null when you are not away. */
  since: number | null;
  /**
   * Distinct things buffered so far - the same unit `rollup` and `lines` count, so
   * the figure on the card and the sentence beside it can never disagree.
   */
  count: number;
  /** Events lost to the cap, surfaced for the same reason `AwayBuffer.dropped` is. */
  dropped: number;
  /** The same deterministic one-liner the digest leads with; "" when nothing is buffered. */
  rollup: string;
  /** Preview lines, most urgent first, capped short enough for a popover. */
  lines: string[];
}

/**
 * Cap on distinct events held. Coalescing already bounds this by
 * (kinds x subjects), so hitting the cap means a genuinely enormous session count -
 * but a cap that only triggers in the pathological case is still cheaper than an
 * unbounded buffer surviving an overnight away.
 */
export const AWAY_BUFFER_CAP = 200;

/**
 * Reports and achievements stand outside the cap entirely. A report event is never turned away - the digest
 * promises how many reports are waiting and from whom, which a dropped report would make false -
 * and none takes a place from anything else, so every other kind keeps exactly the allowance it
 * had before reports existed. Report events are bounded on their own by the reports waiting to be
 * read (`reconcileReports` removes each one as it is read or replaced). Achievement events are
 * bounded by the catalogue: one per unlock, and each key unlocks once.
 */
function uncapped(kind: AlertKind): boolean {
  return kind === "report" || kind === "achievement";
}

function overCap(kind: AlertKind, cappedHeld: number): boolean {
  return !uncapped(kind) && cappedHeld >= AWAY_BUFFER_CAP;
}

/** How many of these events count against the cap: every one but a report or an achievement. */
function cappedCount(events: Iterable<AwayEvent>): number {
  let n = 0;
  for (const e of events) if (!uncapped(e.kind)) n++;
  return n;
}

/**
 * How many preview lines the away card shows. Far below `digestLines`' own limit: this
 * renders inside a 300px popover, and a panel that grows past the viewport to list
 * twenty events has stopped being a glance.
 */
export const AWAY_PREVIEW_LINES = 5;

export function emptyBuffer(since: number): AwayBuffer {
  return { since, awayMs: 0, events: [], dropped: 0 };
}

/**
 * Bank an open window's duration as away time, at the moment it closes.
 *
 * Done on close rather than measured at read time because the digest is read after
 * you are back at the desk - sometimes long after, if no dashboard was open - and
 * the walk back to your chair is not time you were away.
 */
export function closeBuffer(buf: AwayBuffer, at: number): AwayBuffer {
  return { ...buf, awayMs: buf.awayMs + Math.max(0, at - buf.since) };
}

/**
 * How an entry absorbs a fresh sighting of the same event.
 *
 * The newest wording always wins - "silent for 40m" supersedes "silent for 10m" -
 * but `at` decides whether this sighting was a new OCCURRENCE (a timestamp) or the
 * same one described again (null). Only an occurrence moves `lastAt` and the repeat
 * count; a re-reading must not claim a session went stuck forty times when it was
 * one continuous stall.
 */
function absorb(existing: AwayEvent, a: Alert, at: number | null): AwayEvent {
  return {
    ...existing,
    ...(existing.sessionTitles || a.sessionTitles ? { sessionTitles: a.sessionTitles } : {}),
    ...(a.agentName !== undefined ? { agentName: a.agentName } : {}),
    title: a.title,
    body: a.body,
    lastAt: at ?? existing.lastAt,
    count: at === null ? existing.count : existing.count + 1,
  };
}

/**
 * Fold new alerts into the buffer, coalescing repeats.
 *
 * Takes ALL alerts, not just the bufferable ones. An attention alert that broke
 * through and interrupted you still belongs in the digest - you may have missed the
 * notification, and "3 things needed you while you were out" is exactly what the
 * summary is for. Filtering to what gets *delivered* is the notifier's job, and
 * conflating the two would make the digest an unreliable record of the window.
 */
export function foldAlerts(buf: AwayBuffer, alerts: Alert[], now: number): AwayBuffer {
  if (alerts.length === 0) return buf;
  const byKey = new Map(buf.events.map((e) => [e.key, e]));
  let dropped = buf.dropped;
  let capped = cappedCount(buf.events);

  for (const a of alerts) {
    const existing = byKey.get(a.id);
    if (existing) {
      byKey.set(a.id, absorb(existing, a, now));
      continue;
    }
    if (overCap(a.kind, capped)) {
      dropped++;
      continue;
    }
    if (!uncapped(a.kind)) capped++;
    byKey.set(a.id, {
      key: a.id,
      kind: a.kind,
      sessionId: a.sessionId,
      title: a.title,
      body: a.body,
      ...(a.sessionTitles ? { sessionTitles: a.sessionTitles } : {}),
      firstAt: now,
      lastAt: now,
      count: 1,
      ...(a.agentName !== undefined ? { agentName: a.agentName } : {}),
    });
  }

  return { ...buf, events: [...byKey.values()], dropped };
}

/**
 * Re-read the wording of events ALREADY buffered, without recording an occurrence.
 *
 * Exists for stalls, which are edge-triggered per (session, kind) so that a wedged
 * session notifies once rather than every poll. That is right for delivery and wrong
 * for the digest: the single alert freezes the wording at the moment the threshold
 * tripped, so a session that went quiet at 09:12 and is still quiet when you sit
 * back down at 10:00 would be reported as "silent for 10m". Re-reading the live
 * stall each tick makes the line true at the moment you read it.
 *
 * Never inserts, so a stall that has since CLEARED - and is therefore absent from
 * the live set - is neither resurrected nor pinned; it keeps the last wording it had
 * while real, which is what actually happened while you were gone.
 */
export function refreshAlerts(buf: AwayBuffer, alerts: Alert[]): AwayBuffer {
  if (alerts.length === 0) return buf;
  const byId = new Map(alerts.map((a) => [a.id, a]));
  return {
    ...buf,
    events: buf.events.map((e) => {
      const a = byId.get(e.key);
      return a ? absorb(e, a, null) : e;
    }),
  };
}

/**
 * Make the buffer's reports the reports actually waiting to be read.
 *
 * A report enters the buffer when its announce stamp lands, which can be up to the grace period
 * after it was posted, and it can be read or replaced at any time after. Counted as buffered
 * announcements, the digest would miss a report posted just before you came back and keep
 * counting one you have since read. So, against `waiting` (every report still waiting to be
 * read, as the daemon holds them now):
 *
 * - a buffered report that has since been read or replaced leaves the buffer; a replacement that
 *   is waiting takes its place below;
 * - with `addUnannounced`, a report waiting that was posted during this window and is not
 *   buffered yet - its stamp still pending - joins it, worded as posted. Only when the window
 *   closes: added while it is open, the stamp landing later would count the same report again.
 *
 * A report posted before you left joins only through its own announcement. Pure. A caller that
 * passes no reports removes every report event, while every other event stays exactly as it was.
 */
export function reconcileReports(
  buf: AwayBuffer,
  waiting: readonly ReportItem[],
  now: number,
  addUnannounced: boolean,
): AwayBuffer {
  const live = new Map(waiting.filter(reportToRead).map((r) => [`report:${r.id}`, r]));
  const kept = buf.events.filter((e) => e.kind !== "report" || live.has(e.key));
  const pruned = kept.length === buf.events.length ? buf : { ...buf, events: kept };
  const renamed: Alert[] = [];
  for (const event of kept) {
    const report = live.get(event.key);
    if (report && event.agentName !== reportAuthorLabel(report.author)) renamed.push(reportAlert(report));
  }
  const refreshed = refreshAlerts(pruned, renamed);
  if (!addUnannounced) return refreshed;
  const buffered = new Set(kept.map((e) => e.key));
  const missing = [...live.values()]
    .filter((r) => r.createdAt >= buf.since && !buffered.has(`report:${r.id}`))
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((report) => reportAlert(report));
  return foldAlerts(refreshed, missing, now);
}

/**
 * Fold one closed window into another, coalescing across both.
 *
 * Needed because a window can close while the last one's digest is still unread (no
 * dashboard was open to claim it). Merging keeps the read-once contract honest -
 * dropping either buffer would silently lose a window nothing can recover.
 */
export function mergeBuffers(older: AwayBuffer, newer: AwayBuffer): AwayBuffer {
  const byKey = new Map(older.events.map((e) => [e.key, e]));
  let dropped = older.dropped + newer.dropped;
  let capped = cappedCount(older.events);

  for (const e of newer.events) {
    const prior = byKey.get(e.key);
    if (prior) {
      // The newer wording wins for the same reason it does in foldAlerts, but the
      // span stretches across both windows.
      byKey.set(e.key, {
        ...e,
        firstAt: Math.min(prior.firstAt, e.firstAt),
        lastAt: Math.max(prior.lastAt, e.lastAt),
        count: prior.count + e.count,
      });
      continue;
    }
    if (overCap(e.kind, capped)) {
      dropped++;
      continue;
    }
    if (!uncapped(e.kind)) capped++;
    byKey.set(e.key, e);
  }

  return {
    since: Math.min(older.since, newer.since),
    // Summed, never spanned: the gap between the two breaks was time at the desk.
    awayMs: older.awayMs + newer.awayMs,
    events: [...byKey.values()],
    dropped,
  };
}

/** Counts by kind, for the rollup line. */
export function tally(buf: AwayBuffer): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of buf.events) out[e.kind] = (out[e.kind] ?? 0) + 1;
  return out;
}

/** How the digest names each kind, in the order a human wants to hear them. */
const KIND_ORDER: { kind: AlertKind; one: string; many: string }[] = [
  { kind: "stuck", one: "stuck", many: "stuck" },
  { kind: "needs-input", one: "needs you", many: "need you" },
  { kind: "review", one: "to review", many: "to review" },
  { kind: "foreman", one: "Foreman ask", many: "Foreman asks" },
  { kind: "system-alert", one: "system alert", many: "system alerts" },
  { kind: "workflow", one: "workflow update", many: "workflow updates" },
  { kind: "workflow-attention", one: "workflow wait", many: "workflow waits" },
  { kind: "workflow-repeat", one: "review loop", many: "review loops" },
  { kind: "ensemble", one: "ensemble update", many: "ensemble updates" },
  // Worded by `reportsPart` rather than one/many: the line names who posted.
  { kind: "report", one: "report waiting", many: "reports waiting" },
  { kind: "task-failed", one: "failed", many: "failed" },
  { kind: "task-done", one: "task done", many: "tasks done" },
  { kind: "idle", one: "finished", many: "finished" },
  // Only in the open window's summary (`GET /api/away/buffer`): the digest takes its achievement
  // lines from the achievements store, and `withoutAchievements` strips these before it is built.
  { kind: "achievement", one: "achievement", many: "achievements" },
];

/**
 * The deterministic digest: "3 finished · 1 stuck · 2 need you".
 *
 * This is the fallback the model-written narrative degrades to, so it must never
 * fail, never be empty when the buffer isn't, and never need a network call.
 */
export function rollupLine(buf: AwayBuffer): string {
  const counts = tally(buf);
  const parts: string[] = [];
  for (const { kind, one, many } of KIND_ORDER) {
    const n = counts[kind];
    if (!n) continue;
    const counted = `${n} ${n === 1 ? one : many}`;
    parts.push(kind === "report" ? reportsPart(counted, buf) : counted);
  }
  if (buf.dropped > 0) parts.push(`+${buf.dropped} more`);
  return parts.join(" · ");
}

/**
 * "4 reports waiting: Steve, Carol and 2 others". Each name once, in the order its first report
 * arrived. Up to three are named outright; past that, the first two and how many others.
 */
function reportsPart(counted: string, buf: AwayBuffer): string {
  const names: string[] = [];
  for (const e of [...buf.events].sort((a, b) => a.firstAt - b.firstAt)) {
    if (e.kind === "report" && e.agentName && !names.includes(e.agentName)) names.push(e.agentName);
  }
  if (names.length === 0) return counted;
  return `${counted}: ${nameList(names)}`;
}

function nameList(names: readonly string[]): string {
  if (names.length === 1) return names[0]!;
  if (names.length <= 3) return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  const others = names.length - 2;
  return `${names[0]}, ${names[1]} and ${others} others`;
}

/**
 * The buffer without its achievement events. The return digest builds its achievement lines from
 * the achievements store, which keeps them until the dashboard's receipt, so the buffer's copies
 * would only say the same thing twice; they also never reach the model that writes the narrative.
 */
export function withoutAchievements(buf: AwayBuffer): AwayBuffer {
  return buf.events.some((e) => e.kind === "achievement")
    ? { ...buf, events: buf.events.filter((e) => e.kind !== "achievement") }
    : buf;
}

/** Whether there is anything worth telling you about - a quiet return says nothing. */
export function hasAnything(buf: AwayBuffer): boolean {
  return buf.events.length > 0;
}

/**
 * The per-event lines beneath the rollup, most recent first, capped.
 *
 * Attention-level things first regardless of recency: a digest that leads with six
 * finished sessions and buries the one that needs you has failed at its job.
 *
 * What doesn't fit is COUNTED rather than dropped, for the same reason `dropped` is
 * surfaced (see AwayBuffer): twelve lines with nothing said about the other
 * eighteen reads as "that's all that happened". The count takes the last slot
 * rather than an extra one, so `limit` stays a hard cap on lines rendered.
 */
export function digestLines(buf: AwayBuffer, limit = 12): string[] {
  const lines = eventLines(buf, buf.events.length > limit ? limit - 1 : limit);
  const overflow = buf.events.length - lines.length;
  if (overflow > 0) lines.push(`+${overflow} more`);
  return lines;
}

/**
 * Look at an open window without touching it.
 *
 * Pure and total: `null` in means "not away", which is a real state the card renders
 * (all zeroes) rather than an error. Reuses `rollupLine` / `digestLines` instead of
 * counting again locally, so the preview on the card is the same sentence the digest
 * will lead with when the window finally closes - two readings of one buffer that
 * cannot drift apart.
 */
export function summarizeBuffer(
  buf: AwayBuffer | null,
  limit = AWAY_PREVIEW_LINES,
): AwayBufferSummary {
  if (buf === null) return { since: null, count: 0, dropped: 0, rollup: "", lines: [] };
  return {
    since: buf.since,
    count: buf.events.length,
    dropped: buf.dropped,
    // An empty buffer has no rollup to give: `rollupLine` returns "" for one, and the
    // card branches on `count` rather than on the string being falsy.
    rollup: rollupLine(buf),
    lines: digestLines(buf, limit),
  };
}

/**
 * The same lines WITHOUT the overflow marker - one string per real event.
 *
 * Separate from digestLines because the digest prompt fences these as data and tells
 * the model that every line is something that happened. A synthetic "+6 more" inside
 * that fence is an invitation to narrate the truncation as an event, so callers that
 * are describing events rather than rendering a list take this and say what is
 * missing in their own words.
 */
export function eventLines(buf: AwayBuffer, limit: number): string[] {
  const rank = (e: AwayEvent): number => KIND_ORDER.findIndex((k) => k.kind === e.kind);
  return [...buf.events]
    .sort((a, b) => rank(a) - rank(b) || b.lastAt - a.lastAt)
    .slice(0, Math.max(0, limit))
    .map((e) => {
      const times = e.count > 1 ? ` (x${e.count})` : "";
      return `${e.title}${e.body ? ` - ${e.body}` : ""}${times}`;
    });
}
