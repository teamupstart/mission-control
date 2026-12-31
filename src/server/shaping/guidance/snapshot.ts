import { createHash } from "node:crypto";
import { z } from "zod";
import {
  GUIDANCE_DISPATCH, GuidanceCatalogNameSchema, GuidanceIdSchema, GuidanceReleaseSchema,
  type GuidanceCoverage, type GuidanceEvidence,
} from "@shared/guidance-matching.ts";

/**
 * The pure half of cached dispatch: what one repository's snapshot holds, what a launch can answer
 * from it without a call, and how the selector's reply merges into it. Nothing here reads a
 * file, a clock or the network: the dispatcher hands in the time and the current saved choices.
 *
 * A snapshot is pinned to one release (catalog, version, index digest and the server's scope) and
 * one window (`startedAt` to `deadline`, at most 72 hours). It keeps only what the selector said
 * about the repository and the release: inferred repository results, which nodes are global,
 * each qualified node's task condition, bodies verified against their digests, and the ordinal to
 * ID map. It never holds a task, its folded metadata, a task verdict (`selected`, task results),
 * evidence, credentials or a copy of the saved choices.
 */

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Ordinal = z.number().int().nonnegative().max(GUIDANCE_DISPATCH.ordinals);
const Ordinals = z.array(Ordinal).max(GUIDANCE_DISPATCH.ordinals);
const Utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

export const GUIDANCE_STORE_SCHEMA = 1;

export const GuidanceSnapshotSchema = z.strictObject({
  store: z.literal(GUIDANCE_STORE_SCHEMA),
  key: Sha256,
  catalog: GuidanceCatalogNameSchema,
  release: GuidanceReleaseSchema,
  indexSha256: Sha256,
  scope: z.string().min(1).max(256),
  startedAt: Utc,
  expiresAt: Utc,
  /** Epoch ms: the server's expiry or 72 hours from the first assessment, whichever is sooner. */
  deadline: z.number().int().nonnegative(),
  /** The saved `reviewed_release` this snapshot started under, so one setup run refreshes it once. */
  reviewedUnder: GuidanceReleaseSchema.nullable(),
  total: z.number().int().nonnegative().max(GUIDANCE_DISPATCH.ordinals),
  ids: z.array(GuidanceIdSchema.nullable()).max(GUIDANCE_DISPATCH.ordinals),
  mappingFrom: Ordinal,
  cursor: z.string().min(1).max(256),
  assessed: z.array(z.strictObject({ at: Utc, yes: Ordinals, no: Ordinals })).max(128),
  outstanding: z.array(z.tuple([Ordinal, Ordinal])).max(GUIDANCE_DISPATCH.ordinals),
  complete: z.boolean(),
  globals: Ordinals,
  /** `[ordinal, task condition, threshold, body digest]` for qualified nodes whose task condition is scored. */
  conditional: z.array(z.tuple([Ordinal, z.string().min(1).max(4096), z.number().min(0).max(1), Sha256])).max(GUIDANCE_DISPATCH.ordinals),
  /** Qualified nodes known to carry no scored task condition. */
  unconditional: Ordinals,
  bodies: z.array(z.strictObject({
    ordinal: Ordinal, id: GuidanceIdSchema, path: z.string().max(1024).nullable(), sha256: Sha256, body: z.string(),
    /** The selector's display title, so a warm launch labels the entry as the cold one did. */
    title: z.string().max(512).nullable().optional(),
  })).max(GUIDANCE_DISPATCH.ordinals),
});
export type GuidanceSnapshot = z.output<typeof GuidanceSnapshotSchema>;
export type CachedBody = GuidanceSnapshot["bodies"][number];

export const GuidanceRetrySchema = z.strictObject({
  store: z.literal(GUIDANCE_STORE_SCHEMA),
  key: Sha256,
  /** Epoch ms: the first launch that may resume unfinished repository checks. */
  at: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative().max(64),
});
export type GuidanceRetry = z.output<typeof GuidanceRetrySchema>;

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Whether every stored body still matches its digest. A snapshot that fails is corrupt. */
export function bodiesVerify(snapshot: GuidanceSnapshot): boolean {
  return snapshot.bodies.every((body) => sha256Text(body.body) === body.sha256
    && body.ordinal < snapshot.total && (snapshot.ids[body.ordinal] ?? body.id) === body.id);
}

/**
 * The delivery tier: globals first, then unconditional matches (reviewed before inferred), then
 * conditional ones. The selector orders the same way, so a warm launch and a cold one agree.
 */
export type GuidanceTier = 0 | 1 | 2 | 3 | 4;

export interface ResolvedEntry {
  ordinal: number;
  id: string;
  path: string | null;
  /** The selector's title, from the reply or as kept with the body. Null when it sent none. */
  title: string | null;
  body: string;
  /** The selector cut this body to its own entry limit. */
  truncated: boolean;
  tier: GuidanceTier;
}

export interface LocalResolution {
  /** Every ordinal of the release has a known ID. Without it a saved choice cannot be placed. */
  mappingComplete: boolean;
  /** Globals and qualified unconditional nodes whose body is held, in delivery order. */
  deliverable: ResolvedEntry[];
  /** Nodes with neither a result nor a saved choice. */
  unassessed: number;
  /** Qualified nodes with a scored task condition: each needs a fresh task check. */
  taskChecks: number[];
  /** Nodes that would be delivered but whose body is not held. */
  missingBodies: number[];
  /** Qualified nodes whose task condition is not known. */
  unknownRules: number[];
  /** Saved choices for IDs outside the release, saved no first. Only when the mapping is complete. */
  unused: string[];
}

function inferred(snapshot: GuidanceSnapshot): { yes: Set<number>; no: Set<number> } {
  const yes = new Set<number>();
  const no = new Set<number>();
  for (const group of snapshot.assessed) {
    for (const ordinal of group.yes) yes.add(ordinal);
    for (const ordinal of group.no) no.add(ordinal);
  }
  return { yes, no };
}

/** Saved choices whose ID is not in `ids`, saved no first, then by ID. */
export function unusedDecisions(decisions: Readonly<Record<string, boolean>>, ids: ReadonlySet<string>): string[] {
  return Object.keys(decisions).filter((id) => !ids.has(id))
    .sort((a, b) => Number(decisions[a]) - Number(decisions[b]) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * What the snapshot answers for this launch with the current saved choices. A saved no excludes a
 * node whatever was inferred, a saved yes qualifies it without a repository check, and only a
 * node with no saved choice may use an inferred result.
 */
export function resolveLocally(snapshot: GuidanceSnapshot, decisions: Readonly<Record<string, boolean>>): LocalResolution {
  const mappingComplete = snapshot.ids.length === snapshot.total && snapshot.ids.every((id) => id !== null);
  const { yes, no } = inferred(snapshot);
  const globals = new Set(snapshot.globals);
  const conditional = new Set(snapshot.conditional.map(([ordinal]) => ordinal));
  const unconditional = new Set(snapshot.unconditional);
  const bodies = new Map(snapshot.bodies.map((body) => [body.ordinal, body]));
  const resolution: LocalResolution = { mappingComplete, deliverable: [], unassessed: 0, taskChecks: [], missingBodies: [], unknownRules: [], unused: [] };
  if (!mappingComplete) return resolution;
  for (let ordinal = 0; ordinal < snapshot.total; ordinal++) {
    const id = snapshot.ids[ordinal]!;
    let tier: GuidanceTier;
    // A saved no excludes a node whatever is known of it, a global one included, as delivery from a reply does.
    if (decisions[id] === false) continue;
    if (globals.has(ordinal)) tier = 0;
    else {
      const reviewed = decisions[id] === true;
      if (!reviewed && no.has(ordinal)) continue;
      if (!reviewed && !yes.has(ordinal)) { resolution.unassessed++; continue; }
      if (conditional.has(ordinal)) { resolution.taskChecks.push(ordinal); continue; }
      if (!unconditional.has(ordinal)) { resolution.unknownRules.push(ordinal); continue; }
      tier = reviewed ? 1 : 2;
    }
    const body = bodies.get(ordinal);
    if (!body) { resolution.missingBodies.push(ordinal); continue; }
    resolution.deliverable.push({ ordinal, id, path: body.path, title: body.title ?? null, body: body.body, truncated: false, tier });
  }
  resolution.deliverable.sort((a, b) => a.tier - b.tier || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  resolution.unused = unusedDecisions(decisions, new Set(snapshot.ids as string[]));
  return resolution;
}

export type CallPlan =
  | { call: true; why: "cold" | "mapping" | "task" | "body" | "rule" | "repository" }
  | { call: false; backoff: boolean };

/**
 * Whether this launch must ask the selector. Never for a complete unconditional hit. Unfinished
 * repository checks alone wait for their retry time; a task check, a missing body or an unknown
 * task condition is asked at once, so a confirmed match is never held back by unrelated work.
 */
export function planCall(resolution: LocalResolution | null, retryAt: number | null, now: number): CallPlan {
  if (!resolution) return { call: true, why: "cold" };
  if (!resolution.mappingComplete) return { call: true, why: "mapping" };
  if (resolution.taskChecks.length > 0) return { call: true, why: "task" };
  if (resolution.missingBodies.length > 0) return { call: true, why: "body" };
  if (resolution.unknownRules.length > 0) return { call: true, why: "rule" };
  if (resolution.unassessed > 0) return retryAt !== null && retryAt > now ? { call: false, backoff: true } : { call: true, why: "repository" };
  return { call: false, backoff: false };
}

/** The `continuation` a resume sends: the fields the selector reads, plus the bodies this client holds. */
export function continuationOf(snapshot: GuidanceSnapshot) {
  return {
    schema: 1 as const, catalog: snapshot.catalog, version: snapshot.release, index_sha256: snapshot.indexSha256, scope: snapshot.scope,
    started_at: snapshot.startedAt, expires_at: snapshot.expiresAt, assessed: snapshot.assessed,
    mapping_from: snapshot.mappingFrom, cursor: snapshot.cursor,
    held: snapshot.bodies.map((body) => body.ordinal).slice(0, GUIDANCE_DISPATCH.held),
  };
}

export type GuidanceContinuation = ReturnType<typeof continuationOf>;

/**
 * What an opted-in selector's request adds to the shaper's own arguments, by its version 1
 * contract: named here once so a renamed or mistyped key fails to compile instead of reaching the server.
 */
export interface GuidanceSelectorArguments {
  readonly catalog?: string;
  readonly decisions?: Readonly<Record<string, boolean>>;
  readonly evidence?: GuidanceEvidence;
  readonly continuation?: GuidanceContinuation;
  /** The window of a snapshot that expired: the fresh assessment skips any server score from it. */
  readonly assessed_since?: string;
}

/** One entry of a reply, with the ordinal and digest an opted-in selector's entry adds. */
export interface ReplyEntry {
  id: string;
  path: string | null;
  title?: string | null;
  body: string;
  truncated: boolean;
  ordinal?: number;
  sha256?: string;
}

export interface MergeInput {
  coverage: GuidanceCoverage;
  entries: readonly ReplyEntry[];
  /** The snapshot this call resumed, or null for a call that started fresh. */
  resumed: GuidanceSnapshot | null;
  /** The saved choices the call sent, which are also the ones delivery applies. */
  decisions: Readonly<Record<string, boolean>>;
  reviewedRelease: string | null;
  key: string;
  now: number;
}

export type MergeResult =
  | { ok: false; reason: string; expired?: true }
  | {
    ok: true;
    snapshot: GuidanceSnapshot;
    /** What this launch delivers, in the reply's order, with saved choices applied again. */
    deliver: ResolvedEntry[];
    /** Chosen entries whose body neither arrived nor was held. */
    withheld: number;
    outstanding: number;
    taskUnanswered: number;
    unused: string[] | null;
  };

function rangeCount(ranges: readonly (readonly [number, number])[]): number {
  return ranges.reduce((sum, [from, to]) => sum + (to - from), 0);
}

/** A body that is whole and matches the digest the selector gave it. */
function verified(entry: ReplyEntry): entry is ReplyEntry & { sha256: string } {
  return !entry.truncated && entry.sha256 !== undefined && sha256Text(entry.body) === entry.sha256;
}

function incoherent(reason: string): MergeResult {
  return { ok: false, reason: `The selector's reply was not consistent (${reason}).` };
}

/**
 * Merge a reply into the snapshot it resumed, or start one from it. Every list is checked against
 * the release before anything is kept: an ordinal out of range, a repeated or contradictory result,
 * an entry whose ID disagrees with the map or a changed pin rejects the whole reply. A body is kept
 * only when its digest matches, and a stored body never makes a node eligible on its own.
 */
export function mergeReply(input: MergeInput): MergeResult {
  const { coverage, entries, resumed, decisions, now } = input;
  const total = coverage.total;
  if (resumed) {
    const same = resumed.catalog === coverage.catalog && resumed.release === coverage.version && resumed.indexSha256 === coverage.index_sha256
      && resumed.scope === coverage.scope && resumed.startedAt === coverage.started_at && resumed.expiresAt === coverage.expires_at && resumed.total === total;
    if (!same) return incoherent("the pinned release or window changed");
  }
  const started = Date.parse(coverage.started_at);
  const expires = Date.parse(coverage.expires_at);
  if (!(expires > started)) return incoherent("the window ends before it starts");
  // Assessments are good for 72 hours from the first, and never past the selector's own expiry. A
  // reply whose window has already closed is not used at all: its matches are older than that.
  const deadline = Math.min(expires, started + GUIDANCE_DISPATCH.snapshotMs);
  if (deadline <= now) return { ok: false, expired: true, reason: `The selector's answer came from an assessment window that closed at ${new Date(deadline).toISOString().slice(0, 16).replace("T", " ")} UTC.` };
  const inRange = (ordinal: number) => ordinal < total;
  const lists = [coverage.selected, coverage.withheld, coverage.task_outstanding, ...coverage.assessed.flatMap((group) => [group.yes, group.no])];
  if (!lists.every((list) => list.every(inRange))) return incoherent("an ordinal is outside the release");
  const results = new Set<number>();
  for (const group of coverage.assessed) {
    for (const ordinal of [...group.yes, ...group.no]) {
      if (results.has(ordinal)) return incoherent("a node has two results");
      results.add(ordinal);
    }
  }
  const outstanding = new Set<number>();
  for (const [from, to] of coverage.outstanding) {
    if (!(from < to && to <= total)) return incoherent("an outstanding range is invalid");
    for (let ordinal = from; ordinal < to; ordinal++) {
      if (results.has(ordinal) || outstanding.has(ordinal)) return incoherent("a node is both outstanding and assessed");
      outstanding.add(ordinal);
    }
  }
  if (coverage.complete !== (outstanding.size === 0)) return incoherent("completeness disagrees with the outstanding nodes");
  if (new Set(coverage.selected).size !== coverage.selected.length) return incoherent("a node is selected twice");
  const selected = new Set(coverage.selected);
  if (!coverage.withheld.every((ordinal) => selected.has(ordinal))) return incoherent("a withheld node was not selected");
  if (!coverage.rules.every(([ordinal]) => inRange(ordinal))) return incoherent("a task rule names a node outside the release");

  // The ordinal to ID map: what was known, this page, and each entry's own ID.
  const ids: Array<string | null> = resumed ? [...resumed.ids] : Array.from({ length: total }, () => null);
  const place = (ordinal: number, id: string): boolean => {
    if (!inRange(ordinal)) return false;
    if (ids[ordinal] !== null && ids[ordinal] !== id) return false;
    ids[ordinal] = id;
    return true;
  };
  const page = coverage.mapping;
  if (page.ids.length > 0 && page.from + page.ids.length > total) return incoherent("the ID map runs past the release");
  for (const [at, id] of page.ids.entries()) if (!place(page.from + at, id)) return incoherent("the ID map disagrees with an earlier page");
  const byOrdinal = new Map<number, ReplyEntry>();
  for (const entry of entries) {
    if (entry.ordinal === undefined || !selected.has(entry.ordinal) || byOrdinal.has(entry.ordinal)) return incoherent("an entry is not one of the selected nodes");
    if (!place(entry.ordinal, entry.id)) return incoherent("an entry's ID disagrees with the ID map");
    byOrdinal.set(entry.ordinal, entry);
  }
  // Catalog IDs ascend with their ordinals, so a map that does not is not this release's.
  let last: string | null = null;
  for (const id of ids) {
    if (id === null) continue;
    if (last !== null && !(id > last)) return incoherent("the ID map is not in catalog order");
    last = id;
  }

  const yes = new Set(coverage.assessed.flatMap((group) => group.yes));
  const ordinalOf = new Map(ids.flatMap((id, ordinal) => (id === null ? [] : [[id, ordinal] as const])));
  const savedTrue = new Set(Object.entries(decisions).flatMap(([id, answer]) => (answer && ordinalOf.has(id) ? [ordinalOf.get(id)!] : [])));
  const savedFalse = new Set(Object.entries(decisions).flatMap(([id, answer]) => (!answer && ordinalOf.has(id) ? [ordinalOf.get(id)!] : [])));
  // A selected node the repository did not qualify (no inferred yes, no saved yes, nothing open) is global.
  const globals = new Set(resumed?.globals ?? []);
  for (const ordinal of coverage.selected) {
    if (ids[ordinal] === null || yes.has(ordinal) || outstanding.has(ordinal) || savedTrue.has(ordinal)) continue;
    globals.add(ordinal);
  }
  const rules = new Map((resumed?.conditional ?? []).map((row) => [row[0], row] as const));
  for (const row of coverage.rules) rules.set(row[0], row);
  const unconditional = new Set(resumed?.unconditional ?? []);
  if (coverage.rules_omitted === 0) {
    // Every qualified node's condition came with this reply: one without a row has none.
    const scored = new Set(coverage.rules.map(([ordinal]) => ordinal));
    for (const ordinal of new Set([...yes, ...savedTrue])) {
      if (savedFalse.has(ordinal) || globals.has(ordinal)) continue;
      if (scored.has(ordinal)) unconditional.delete(ordinal);
      else { unconditional.add(ordinal); rules.delete(ordinal); }
    }
  }

  const bodies = new Map((resumed?.bodies ?? []).map((body) => [body.ordinal, body] as const));
  for (const entry of byOrdinal.values()) {
    if (!verified(entry)) continue;
    bodies.set(entry.ordinal!, {
      ordinal: entry.ordinal!, id: entry.id, path: entry.path, sha256: entry.sha256, body: entry.body,
      ...(entry.title ? { title: entry.title.slice(0, 512) } : {}),
    });
  }

  const tierOf = (ordinal: number): GuidanceTier => {
    if (globals.has(ordinal)) return 0;
    const reviewed = savedTrue.has(ordinal);
    return rules.has(ordinal) ? (reviewed ? 3 : 4) : (reviewed ? 1 : 2);
  };
  const deliver: ResolvedEntry[] = [];
  let withheld = 0;
  for (const ordinal of coverage.selected) {
    const id = ids[ordinal] ?? null;
    // Setup is applied again before delivery, whatever the selector did with it.
    if (id !== null && decisions[id] === false) continue;
    const entry = byOrdinal.get(ordinal);
    const held = bodies.get(ordinal);
    // Only a whole body that matches its digest is delivered: one the selector cut, or one with a
    // missing or wrong digest, is withheld and counted, never delivered as if it were the rule.
    if (entry && verified(entry)) deliver.push({ ordinal, id: entry.id, path: entry.path, title: entry.title ?? null, body: entry.body, truncated: false, tier: tierOf(ordinal) });
    else if (held && id !== null) deliver.push({ ordinal, id, path: held.path, title: held.title ?? null, body: held.body, truncated: false, tier: tierOf(ordinal) });
    else withheld++;
  }

  const mappingComplete = ids.every((id) => id !== null);
  const unused = mappingComplete ? unusedDecisions(decisions, new Set(ids as string[])) : null;
  const common = {
    deliver, withheld, outstanding: rangeCount(coverage.outstanding), taskUnanswered: coverage.task_outstanding.length, unused,
  };

  const snapshot: GuidanceSnapshot = {
    store: GUIDANCE_STORE_SCHEMA, key: input.key, catalog: coverage.catalog, release: coverage.version, indexSha256: coverage.index_sha256,
    scope: coverage.scope, startedAt: coverage.started_at, expiresAt: coverage.expires_at, deadline,
    reviewedUnder: resumed ? resumed.reviewedUnder : input.reviewedRelease,
    total, ids, mappingFrom: coverage.mapping_from, cursor: coverage.cursor,
    assessed: coverage.assessed.map((group) => ({ at: group.at, yes: [...group.yes], no: [...group.no] })),
    outstanding: coverage.outstanding.map(([from, to]) => [from, to] as [number, number]),
    complete: coverage.complete,
    globals: [...globals].sort((a, b) => a - b),
    conditional: [...rules.values()].sort((a, b) => a[0] - b[0]).map((row) => [row[0], row[1], row[2], row[3]] as [number, string, number, string]),
    unconditional: [...unconditional].sort((a, b) => a - b),
    bodies: [...bodies.values()].sort((a, b) => a.ordinal - b.ordinal),
  };
  return { ok: true, snapshot, ...common };
}

/** The next retry: 30 s doubling to 15 minutes, with up to a fifth taken off at random so launches spread out. */
export function nextRetry(previous: GuidanceRetry | null, key: string, now: number, random: () => number): GuidanceRetry {
  const attempts = Math.min((previous?.attempts ?? 0) + 1, 64);
  const delay = Math.min(GUIDANCE_DISPATCH.retryMaxMs, GUIDANCE_DISPATCH.retryBaseMs * 2 ** (attempts - 1));
  return { store: GUIDANCE_STORE_SCHEMA, key, attempts, at: Math.round(now + delay * (0.8 + 0.2 * Math.min(1, Math.max(0, random())))) };
}

/**
 * The entries one repository may deliver: whole entries, at most 32 and 32 KiB serialized, in
 * order. What does not fit is counted, never cut mid-body.
 */
export function capForRepository<T extends { id: string; path: string | null; body: string }>(entries: readonly T[]): { kept: T[]; cut: number } {
  const kept: T[] = [];
  let bytes = 2;
  for (const entry of entries) {
    if (kept.length >= GUIDANCE_DISPATCH.replyEntries) break;
    const size = Buffer.byteLength(JSON.stringify({ id: entry.id, path: entry.path, body: entry.body }), "utf8") + 1;
    if (bytes + size > GUIDANCE_DISPATCH.replyBytes) break;
    bytes += size;
    kept.push(entry);
  }
  return { kept, cut: entries.length - kept.length };
}
