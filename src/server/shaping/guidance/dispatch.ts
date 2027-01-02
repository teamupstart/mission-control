import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import {
  GUIDANCE_CONFIRMED_LOSS_ERRORS, GUIDANCE_DISPATCH, GuidanceCoverageSchema, GuidanceDiagnosticsSchema, guidanceReleaseNewer,
  type GuidanceDeliveryRecord, type GuidanceDeliveryWarning, type GuidanceDiagnostics, type GuidanceEvidence,
  type GuidanceEvidencePolicy, type GuidanceMatchingSetting,
} from "@shared/guidance-matching.ts";
import { canonicalJson, shaperSignInTarget, type ShapingRequest } from "@shared/shaping.ts";
import { readToken } from "@shared/harness-runtime.mjs";
import { collectGuidanceEvidence } from "../guidance-evidence/collector.ts";
import { run } from "../../util/exec.ts";
import { shaperCommandEnv } from "../transports/command.ts";
import { resolveReferenceMap } from "../references.ts";
import { signInFor } from "../transports/remote.ts";
import type { ShaperOf, TransportReply } from "../transports/types.ts";
import { connectionId } from "../sign-in/connection.ts";
import { guidanceCacheStore, type GuidanceCacheStore } from "./cache.ts";
import { guidanceSignInChangeCount, guidanceSignInEpoch } from "./sign-in-epoch.ts";
import { readDecisions, type DecisionsRead } from "./decisions-store.ts";
import {
  capForRepository, continuationOf, GUIDANCE_STORE_SCHEMA, mergeReply, nextRetry, planCall, resolveLocally,
  type GuidanceRetry, type GuidanceSelectorArguments, type GuidanceSnapshot, type LocalResolution, type ReplyEntry, type ResolvedEntry,
} from "./snapshot.ts";

/**
 * Cached dispatch for the one opted-in guidance selector: per repository, per launch.
 *
 * `prepare` gathers fresh evidence, reads the saved choices, opens the repository's snapshot and
 * decides whether the selector needs asking at all. A complete unconditional hit makes no call.
 * Otherwise it returns the selector's extra arguments (saved choices, evidence, continuation)
 * for one call, which the engine makes through the shaper's own transport. `received` or `failed`
 * then merges what came back, keeps it, applies the saved choices once more and says what was
 * delivered, left out and why.
 *
 * The engine reaches this only while both switches are on and exactly one selector opted in. With
 * either off nothing here runs: no inventory, no cache, no new warning, today's request.
 */

export interface GuidanceIntegration {
  shaperId: string;
  setting: GuidanceMatchingSetting;
  policy: GuidanceEvidencePolicy;
}

export interface GuidanceDispatchDeps {
  /** The disk store, or null for none. Defaults to the state home's. */
  store?: GuidanceCacheStore | null;
  now?: () => number;
  random?: () => number;
  collect?: typeof collectGuidanceEvidence;
  readDecisions?: typeof readDecisions;
  /** The identity every worktree of one repository shares. Defaults to Git's common directory. */
  repositoryIdentity?: (path: string) => Promise<string | null>;
  /** False for a dry run: the cache is read, never written. */
  persist?: boolean;
  /** The daemon's environment a local server's passed-through variables come from. For tests. */
  environment?: NodeJS.ProcessEnv;
  /** Whether a signed-in shaper's sign-in is usable now. Defaults to the sign-in service, for tests. */
  signedIn?: (shaper: ShaperOf<"mcp">) => boolean;
}

export interface GuidanceRepository {
  name: string;
  /** The repository's name in records and headings: with its slot when two attached worktrees share one. */
  label: string;
  path: string | null;
}

export interface GuidanceOutcome {
  entries: ResolvedEntry[];
  record: GuidanceDeliveryRecord;
  /** Content was lost or could not be confirmed: the call's record is degraded. */
  degraded: boolean;
  /**
   * The selector's reply was not an answer (no coverage record, or one that cannot be read): the
   * call's record is failed, though what the local cache already answers is still delivered.
   */
  failed?: boolean;
  /** The sentence the call's own record carries. */
  note: string;
}

export type GuidancePreparation =
  | { kind: "skip"; outcome: GuidanceOutcome }
  | { kind: "call"; arguments: GuidanceSelectorArguments };

export interface GuidanceCall {
  prepare(): Promise<GuidancePreparation>;
  received(value: unknown, entries: readonly ReplyEntry[]): Promise<GuidanceOutcome>;
  failed(reply: Extract<TransportReply, { kind: "failed" | "timed_out" | "unavailable" }>): Promise<GuidanceOutcome>;
  /**
   * The launch ended the call itself (it was cancelled, or its step ran out of time before the
   * selector could be asked or answer): not a selector failure. What the cache already answers is
   * delivered; no retry time is set and nothing is written, so the next launch asks at once.
   */
  abandoned(asked: boolean): Promise<GuidanceOutcome>;
  /** Ends this call's claim on its repository's assessment. Idempotent. */
  release(): void;
  /**
   * At the launch's own delivery boundary, after every other stage: null while the sign-in this
   * call's guidance was obtained under is still the current one and the snapshot it rests on is
   * still in its window, otherwise the outcome that replaces it. Synchronous, so one boundary
   * decides for every repository at once: no check waits while another result goes stale.
   */
  revalidate(calls: number): GuidanceOutcome | null;
}

/** Launches of one repository waiting on the same assessment wait for the first, then look again. */
const inflight = new Map<string, Promise<void>>();
/**
 * Claims released so far, so a launch whose cache read predates one reads again. One count for every
 * repository: nothing is kept per partition, and another repository's release only costs a second read.
 */
let releases = 0;

const DEGRADING: ReadonlySet<GuidanceDeliveryWarning> = new Set([
  "not-applied", "incoherent", "decisions-invalid", "outstanding", "backoff", "task-unanswered", "withheld",
  "reply-lost", "release-lost", "no-model", "deadline", "no-checkout", "ambiguous", "expired", "internal",
]);

const defaultStore = (() => {
  let store: GuidanceCacheStore | null = null;
  return () => (store ??= guidanceCacheStore());
})();

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Git's common directory: the same for a main checkout and every worktree cut from it. */
export async function gitCommonDir(path: string): Promise<string | null> {
  const result = await run("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs: 2_000 }).catch(() => null);
  if (!result || result.code !== 0) return null;
  const dir = result.stdout.trim();
  if (!dir) return null;
  return realpath(dir).catch(() => dir);
}

function listed(ids: readonly string[]): string {
  const shown = ids.slice(0, GUIDANCE_DISPATCH.listedIds);
  return `${shown.join(", ")}${ids.length > shown.length ? ` and ${ids.length - shown.length} more` : ""}`;
}

/**
 * A warning's message within the record's bound: a list of long IDs, a parse reason or a list of
 * shaper IDs can run past it, and one long sentence must never make the record unreadable.
 */
export function boundedWarning(message: string): string {
  const max = GUIDANCE_DISPATCH.warningChars;
  if (message.length <= max) return message;
  const cut = message.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > max / 2 ? cut.slice(0, space) : cut}…`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** A retry time as people read it: `2026-12-30 16:00 UTC`. */
function at(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * The partition a snapshot belongs to: who is asking (the caller setting, a header-declared caller
 * identity, the sign-in connection and the epoch of its current sign-in), which server and tool, which catalog and schema,
 * and which repository, by Git's common directory so pooled worktrees share it. Header values are
 * resolved exactly as this call sends them and only their digest is kept, so two identities on one
 * machine never share entries and no value is ever written.
 */
function partitionKey(
  shaper: ShaperOf<"mcp">, setting: GuidanceMatchingSetting, caller: ShapingRequest["context"]["caller"], repository: string, epoch: string | null,
  environment: NodeJS.ProcessEnv,
): string {
  const server = shaper.transport.server;
  let headers: string | null = null;
  // A local server's identity can arrive in the variables the manifest passes through (`env`): their
  // values, as the server receives them, partition it, as headers do for a remote one. Only their
  // digest is kept. The rest of the inherited environment is not who is asking.
  let passed: string | null = null;
  if (server.type === "stdio" && server.env.length > 0) {
    const env = shaperCommandEnv(environment, server.env, readToken());
    passed = digest(Object.fromEntries(server.env.map((name) => [name, Object.hasOwn(env, name) ? env[name] ?? null : null])));
  }
  if (server.type === "http") {
    // Resolved for this very call, as the transport resolves them: a header that declares the agent
    // or the conversation as an identity partitions by it too, so no two declared identities share.
    const resolution = resolveReferenceMap(server.headers, { caller });
    headers = digest(resolution.ok ? resolution.value : server.headers);
  }
  const user = caller.user;
  const target = shaperSignInTarget(shaper);
  return digest({
    v: GUIDANCE_STORE_SCHEMA, user, headers,
    // The connection and the epoch of its current sign-in: a new sign-in, whoever makes it, starts a new partition.
    signIn: target ? { connection: connectionId(target), epoch } : null,
    server: server.type === "http" ? { url: server.url } : { command: server.command, args: server.args, env: passed },
    // The content pin the request sends: a changed pin starts a new partition instead of reusing the old release's answers.
    tool: shaper.transport.tool, version: shaper.version ?? null, catalog: setting.catalog ?? null, coverage: 1, repository,
  });
}

/**
 * The record for a repository whose cached dispatch threw: nothing from the selector is delivered
 * for it, and the launch says so. The cause goes to the daemon's log only, never the record.
 */
export function internalGuidanceFailure(shaperId: string, repository: string): GuidanceOutcome {
  const message = "Guidance for this repository could not be prepared because of an unexpected error, so nothing from this selector was delivered. The daemon's log has the cause; the next launch tries again.";
  return {
    entries: [],
    record: {
      repository, shaper: shaperId, release: null, source: "none", calls: 0, coverage: "unknown",
      assessedAt: null, expiresAt: null, retryAt: null,
      counts: { candidates: 0, delivered: null, cut: 0, withheld: 0, outstanding: null, taskUnanswered: null, unused: 0 },
      unused: [], warnings: [{ code: "internal", message }],
    },
    degraded: true,
    note: message,
  };
}

/**
 * The record for a repository that more than one opted-in selector claims. Neither is called: one
 * called without the saved choices would bypass them, and two would deliver conflicting rules.
 */
export function ambiguousGuidance(shaperId: string, repository: string, ids: readonly string[]): GuidanceOutcome {
  const message = `More than one selector has opted in to guidance matching for this repository (${ids.join(", ")}), so neither was called. Switch all but one off.`;
  return {
    entries: [],
    record: {
      repository, shaper: shaperId, release: null, source: "none", calls: 0, coverage: "unknown",
      assessedAt: null, expiresAt: null, retryAt: null,
      counts: { candidates: 0, delivered: null, cut: 0, withheld: 0, outstanding: null, taskUnanswered: null, unused: 0 },
      unused: [], warnings: [{ code: "ambiguous", message }],
    },
    degraded: true,
    note: message,
  };
}

export function createGuidanceCall(input: {
  integration: GuidanceIntegration;
  shaper: ShaperOf<"mcp">;
  request: ShapingRequest;
  repo: GuidanceRepository;
  signal: AbortSignal;
  deps?: GuidanceDispatchDeps;
}): GuidanceCall {
  const { integration, shaper, request, repo, signal } = input;
  const deps = input.deps ?? {};
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const persist = deps.persist ?? true;
  const setting = integration.setting;

  let store: GuidanceCacheStore | null = null;
  let key: string | null = null;
  let decisions: Record<string, boolean> = {};
  let decisionsFile: DecisionsRead = { state: "absent", digest: "absent" };
  let reviewed: string | null = null;
  let catalog: string | null = setting.catalog ?? null;
  let snapshot: GuidanceSnapshot | null = null;
  let retry: GuidanceRetry | null = null;
  let evidence: GuidanceEvidence | null = null;
  /** The window of a snapshot that expired: the fresh request skips any server score from it. */
  let expiredAt: string | null = null;
  const warnings: Array<{ code: GuidanceDeliveryWarning; message: string }> = [];
  let releaseClaim: (() => void) | null = null;
  /** The sign-in connection this launch's selector uses, if any. */
  let connection: string | null = null;
  /**
   * The epoch of the sign-in whatever this launch holds was obtained under: the keyed one, or the one
   * a detected change moved to. Read from `epochStore`, which outlives the cache being dropped.
   */
  let servedEpoch: string | null = null;
  let epochStore: GuidanceCacheStore | null = null;
  /** The connection's change count when this launch's sign-in was read; null when it uses none. */
  let servedMark: number | null = null;
  /** The snapshot the call resumed, to tell whether the store still holds it when the reply comes. */
  let resumed: GuidanceSnapshot | null = null;

  const warn = (code: GuidanceDeliveryWarning, message: string) => {
    if (warnings.length < GUIDANCE_DISPATCH.warnings && !warnings.some((warning) => warning.code === code)) warnings.push({ code, message: boundedWarning(message) });
  };

  const outcome = (parts: {
    entries: readonly ResolvedEntry[];
    source: GuidanceDeliveryRecord["source"];
    calls: number;
    coverage: GuidanceDeliveryRecord["coverage"];
    withheld?: number;
    outstanding?: number | null;
    taskUnanswered?: number | null;
    unused?: readonly string[] | null;
    unusedCount?: number;
    release?: string | null;
    note: string;
  }): GuidanceOutcome => {
    const capped = capForRepository(parts.entries);
    if (capped.cut > 0) {
      warn("cut", `${plural(capped.cut, "entry was", "entries were")} over this repository's limit of ${GUIDANCE_DISPATCH.replyEntries} entries or ${GUIDANCE_DISPATCH.replyBytes / 1024} KiB and left out.`);
    }
    const withheld = parts.withheld ?? 0;
    if (withheld > 0) warn("withheld", `${plural(withheld, "chosen entry", "chosen entries")} did not arrive whole in the reply, so ${withheld === 1 ? "it was" : "they were"} left out. ${withheld === 1 ? "It was" : "They were"} not rejected, and a whole body that arrives later is delivered.`);
    const unused = parts.unused ?? [];
    const unusedCount = parts.unusedCount ?? unused.length;
    if (unusedCount > 0) {
      warn("unused-decisions", `${plural(unusedCount, "saved choice names a node", "saved choices name nodes")} this release does not have, so ${unusedCount === 1 ? "it does" : "they do"} nothing until setup is run again: ${listed(unused)}.`);
    }
    const retryAt = retry && (parts.outstanding ?? 0) > 0 ? retry.at : null;
    const record: GuidanceDeliveryRecord = {
      repository: repo.label, shaper: shaper.id, release: parts.release ?? snapshot?.release ?? null,
      source: parts.source, calls: parts.calls, coverage: parts.coverage,
      assessedAt: snapshot ? Date.parse(snapshot.startedAt) : null,
      expiresAt: snapshot ? snapshot.deadline : null,
      retryAt,
      counts: {
        candidates: parts.entries.length, delivered: null, cut: capped.cut, withheld,
        outstanding: parts.outstanding ?? null, taskUnanswered: parts.taskUnanswered ?? null, unused: unusedCount,
      },
      unused: unused.slice(0, GUIDANCE_DISPATCH.listedIds),
      warnings: [...warnings],
    };
    return { entries: capped.kept, record, degraded: warnings.some((warning) => DEGRADING.has(warning.code)), note: parts.note };
  };

  const fromCache = (resolution: LocalResolution | null, note: string, source: GuidanceDeliveryRecord["source"], calls: number): GuidanceOutcome => outcome({
    entries: resolution?.deliverable ?? [], source: resolution && resolution.deliverable.length > 0 ? source : (calls > 0 ? "none" : source), calls,
    coverage: snapshot ? (resolution && resolution.unassessed === 0 && resolution.mappingComplete ? "complete" : "partial") : "unknown",
    outstanding: resolution?.mappingComplete ? resolution.unassessed : null,
    taskUnanswered: resolution ? resolution.taskChecks.length : null,
    unused: resolution?.unused ?? [],
    note,
  });

  const loadSnapshot = async (): Promise<void> => {
    snapshot = null;
    retry = null;
    if (!store || !key) return;
    const stored = await store.readSnapshot(key);
    retry = await store.readRetry(key);
    if (!stored) return;
    if (stored.deadline <= now()) {
      // Never used past its window. The next request starts fresh and skips any score from it, and
      // the backoff of the window that ended does not carry into the new one.
      expiredAt = stored.expiresAt;
      if (retry) {
        retry = null;
        if (persist) await store.removeRetry(key);
      }
      return;
    }
    if (catalog !== null && stored.catalog !== catalog) return;
    if (reviewed !== null && stored.reviewedUnder !== reviewed && guidanceReleaseNewer(reviewed, stored.release)) {
      // A newer setup review than this release ends the snapshot early, once: the next one records the review it started under.
      warn("refreshed", `Setup reviewed release ${reviewed} after this snapshot started on ${stored.release}, so a fresh one was started.`);
      if (persist) await store.remove(key);
      retry = null;
      return;
    }
    snapshot = stored;
  };

  const claim = async (): Promise<boolean> => {
    // Another launch is already assessing this repository: wait for it, then look again.
    let waited = false;
    while (key && inflight.has(key) && !signal.aborted) {
      waited = true;
      await Promise.race([inflight.get(key), new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }))]);
    }
    // A launch cancelled while it waited takes no claim, so it can never end the live one's.
    if (key && !signal.aborted) {
      let done!: () => void;
      inflight.set(key, new Promise<void>((resolve) => { done = resolve; }));
      const mine = inflight.get(key);
      releaseClaim = () => { releases += 1; if (inflight.get(key!) === mine) inflight.delete(key!); done(); };
    }
    return waited;
  };

  const release = () => { const free = releaseClaim; releaseClaim = null; free?.(); };

  /**
   * The outcome for a call whose sign-in changed while it ran: nothing is merged, delivered or kept.
   * The previous account's snapshot was dropped by `keyStillCurrent`, and the reply came back under
   * whichever sign-in the transport used, so neither may reach this launch.
   */
  const signInChanged = (calls = 1, beforeDelivery = false): GuidanceOutcome => {
    warn("reply-lost", beforeDelivery
      ? "The sign-in to the selector changed before its guidance could be delivered, so none of it was used for this launch. The next launch starts under the current sign-in."
      : "The sign-in to the selector changed while it was being asked, so neither its reply nor any cached guidance was used for this launch. The next launch asks again under the current sign-in.");
    return { ...outcome({ entries: [], source: "none", calls, coverage: "unknown", note: "The sign-in changed during this launch; nothing was used." }), degraded: true };
  };

  /** Notes which connection this launch's selector signs in with, and whether that sign-in is usable now. */
  const readSignIn = () => {
    const target = shaperSignInTarget(shaper);
    connection = target ? connectionId(target) : null;
    return { target, signedIn: target === null || (deps.signedIn ? deps.signedIn(shaper) : signInFor(shaper)?.ok === true) };
  };

  /**
   * Records the sign-in change count that every later check of this launch compares against. Recorded
   * while signed out too: a sign-in can complete before the call reads its token.
   */
  const markSignIn = () => {
    servedMark = connection ? guidanceSignInChangeCount(connection) : null;
  };

  /** A call with no readable checkout uses no cache, but its reply is still held to the sign-in it was made under. */
  const callWithoutCheckout = (message: string) => {
    warn("no-checkout", message);
    readSignIn();
    markSignIn();
    return { kind: "call" as const, arguments: catalog ? { catalog } : {} };
  };

  /** The connection's epoch now. A dry run only reads it: it never writes an epoch, nor gives a connection a generation. */
  const epochNow = (): Promise<string | null> =>
    connection && epochStore ? guidanceSignInEpoch(connection, epochStore, { readOnly: !persist }) : Promise.resolve(null);

  /**
   * Whether the partition still belongs to the sign-in it was keyed by. A sign-in that changed since
   * (a sign-out, a new account, a sign-in still completing) makes the call uncached: nothing of the
   * partition is resumed or sent, and nothing the reply says is written into it.
   */
  const keyStillCurrent = async (): Promise<boolean> => {
    // No sign-in is used: nothing was obtained under one.
    if (!connection || servedMark === null) return true;
    // The epoch, when the connection has one, and the change count whether or not it does: an
    // uncached call made while a new sign-in was held is caught by the count when it is released.
    const current = epochStore ? await epochNow() : null;
    const mark = guidanceSignInChangeCount(connection);
    if (current === servedEpoch && mark === servedMark) return true;
    servedEpoch = current;
    servedMark = mark;
    release();
    store = null;
    key = null;
    snapshot = null;
    retry = null;
    return false;
  };

  /**
   * Forget a snapshot whose window has closed since it was opened, with a warning: every answer a
   * launch delivers from the cache is at most three days old. True when one was dropped.
   */
  const dropExpiredSnapshot = (): boolean => {
    if (!snapshot || snapshot.deadline > now()) return false;
    warn("expired", `The cached assessment expired at ${at(snapshot.deadline)} while the selector was being asked, so none of it was used. The next launch asks for a fresh one.`);
    snapshot = null;
    retry = null;
    return true;
  };

  /** The outcome that replaces delivered entries once their snapshot's window has closed, or null while it is open. */
  const expiredBeforeDelivery = (calls: number): GuidanceOutcome | null => {
    if (!snapshot || snapshot.deadline > now()) return null;
    warn("expired", `The cached assessment expired at ${at(snapshot.deadline)} before it could be delivered, so none of it was used. The next launch asks for a fresh one.`);
    snapshot = null;
    return { ...outcome({ entries: [], source: "none", calls, coverage: "unknown", note: "The cached assessment expired during this launch; nothing was used." }), degraded: true };
  };

  /** The outcome that replaces delivered entries whose sign-in changed or whose snapshot expired, or null while both hold. */
  const stale = async (calls: number): Promise<GuidanceOutcome | null> =>
    (await keyStillCurrent()) ? expiredBeforeDelivery(calls) : signInChanged(calls, true);

  /**
   * The last step of every outcome that delivers entries, after every await: the sign-in they were
   * obtained under must still be the current one, and the snapshot they rest on must still be in its
   * window. Otherwise none of them is delivered, and the launch says why.
   */
  const finish = async (result: GuidanceOutcome, calls: number): Promise<GuidanceOutcome> =>
    result.entries.length === 0 ? result : (await stale(calls)) ?? result;

  const inner: Omit<GuidanceCall, "revalidate" | "abandoned"> = {
    release,
    async prepare() {
      if (!repo.path) return callWithoutCheckout("No checkout was available, so saved choices, evidence and the cache were not used.");
      let root: string;
      try { root = await realpath(repo.path); } catch {
        return callWithoutCheckout("The checkout could not be read, so saved choices, evidence and the cache were not used.");
      }
      decisionsFile = await (deps.readDecisions ?? readDecisions)(root, signal);
      if (decisionsFile.state === "valid") {
        if (catalog !== null && decisionsFile.file.catalog !== catalog) {
          decisionsFile = { state: "invalid", digest: decisionsFile.digest, kind: "invalid", reason: `The decisions file belongs to catalog "${decisionsFile.file.catalog}", not "${catalog}".` };
        } else {
          decisions = decisionsFile.file.decisions;
          reviewed = decisionsFile.file.reviewed_release;
          catalog = decisionsFile.file.catalog;
        }
      }
      const description = decisionsFile.state === "valid" ? decisionsFile.file.description : undefined;
      evidence = await (deps.collect ?? collectGuidanceEvidence)({
        root, repository: repo.name, policy: integration.policy, ...(description !== undefined ? { description } : {}), signal,
      }).catch(() => null);
      // Gathered on every launch, as Gather always is, but said only when a call uses it (below): a
      // launch the snapshot answers runs no repository check for the warning to be about.
      const evidenceMissing = !evidence || evidence.scope.inventory === "unavailable";

      store = deps.store === undefined ? defaultStore() : deps.store;
      // A sign-in that is not usable now cannot read what it was used to fetch.
      const { target, signedIn } = readSignIn();
      // A sign-in carries no account identity Mission Control can read: the epoch of the current
      // sign-in stands for it, and without one nothing is cached. Not looked up for a sign-in that is
      // not usable, so such a launch never touches the epoch at all.
      epochStore = target && store && signedIn ? store : null;
      const epoch = epochStore ? await epochNow() : null;
      servedEpoch = epoch;
      markSignIn();
      const identity = await (deps.repositoryIdentity ?? gitCommonDir)(root).catch(() => null);
      if (!signedIn || identity === null || (target !== null && epoch === null)) store = null;
      else key = partitionKey(shaper, setting, request.context.caller, identity, epoch, deps.environment ?? process.env);
      const releasesBefore = releases;
      await loadSnapshot();

      if (decisionsFile.state === "invalid") {
        // The sign-in changed while the snapshot was read: its globals are the previous account's.
        if (key && !(await keyStillCurrent())) {
          warn("reply-lost", "The sign-in to the selector changed while the local cache was read, so no cached guidance was used for this launch. The next launch reads it under the current sign-in.");
          return { kind: "skip", outcome: { ...outcome({ entries: [], source: "none", calls: 0, coverage: "unknown", note: "The sign-in changed while the cache was read; nothing was used." }), degraded: true } };
        }
        // Not called: a call could not apply the saved choices, so it could deliver a node they say no to.
        warn("decisions-invalid", snapshot
          ? `${decisionsFile.reason} Guidance that depends on saved choices was left out; the cached global guidance was kept.`
          : `${decisionsFile.reason} The selector was not called, so nothing from it was delivered for this repository until the file is fixed or setup is run again.`);
        const globalsOnly = snapshot ? resolveLocally(snapshot, {}) : null;
        if (globalsOnly) globalsOnly.deliverable = globalsOnly.deliverable.filter((entry) => entry.tier === 0);
        return { kind: "skip", outcome: { ...fromCache(globalsOnly, "The decisions file could not be used, so the selector was not called.", "cache", 0), degraded: true } };
      }

      let resolution = snapshot ? resolveLocally(snapshot, decisions) : null;
      let plan = planCall(resolution, retry?.at ?? null, now());
      // Only a call that writes the repository's shared answers is coalesced: a launch that needs
      // just its own task checks makes its call at once, rather than waiting out another's round trip.
      const taskOnly = plan.call && plan.why === "task" && resolution !== null && resolution.unassessed === 0;
      if (plan.call && !taskOnly && (await claim() || (key !== null && releases !== releasesBefore))) {
        // Another launch finished an assessment meanwhile: one this launch waited for, or one that saved
        // its answers and released its claim after this launch had read the cache.
        await loadSnapshot();
        resolution = snapshot ? resolveLocally(snapshot, decisions) : null;
        plan = planCall(resolution, retry?.at ?? null, now());
        if (!plan.call) release();
      }
      // A cache hit is delivered only while the partition still belongs to the sign-in it was read
      // under. One that changed meanwhile is never answered from the cache: the selector is asked
      // under the current sign-in instead, uncached.
      if (!plan.call && key && !(await keyStillCurrent())) {
        warn("refreshed", "The sign-in to the selector changed while the local cache was read, so the cached guidance was not used and the selector was asked under the current sign-in instead.");
        resolution = null;
        plan = planCall(null, null, now());
      }
      if (!plan.call) {
        if (resolution && resolution.unassessed > 0) {
          warn(plan.backoff ? "backoff" : "outstanding", `${plural(resolution.unassessed, "node has", "nodes have")} no result yet. They are checked again after ${at(retry?.at ?? now())}; completed results were used meanwhile.`);
        }
        return { kind: "skip", outcome: fromCache(resolution, "Answered from the local guidance cache; the selector was not called.", "cache", 0) };
      }
      // Rechecked as late as possible before the call authenticates: a sign-in that changed while this
      // launch waited or prepared never has the previous account's continuation sent under its token.
      await keyStillCurrent();
      resumed = snapshot;
      if (evidenceMissing) {
        warn("no-evidence", "The repository's evidence could not be collected, so repository checks rest on its name and summary.");
      }
      const args: GuidanceSelectorArguments = {
        ...(catalog !== null ? { catalog, decisions } : {}),
        ...(evidence ? { evidence } : {}),
        ...(snapshot ? { continuation: continuationOf(snapshot) } : {}),
        ...(!snapshot && expiredAt ? { assessed_since: expiredAt } : {}),
      };
      return { kind: "call", arguments: args };
    },

    async received(value, entries) {
      try {
        // Before anything is merged or delivered: a reply that crossed a sign-in change is not used.
        if (!(await keyStillCurrent())) return signInChanged();
        const body = value && typeof value === "object" ? value as { coverage?: unknown; diagnostics?: unknown } : {};
        const diagnostics: GuidanceDiagnostics = GuidanceDiagnosticsSchema.safeParse(body.diagnostics ?? {}).data ?? {};
        if (diagnostics.model === false) warn("no-model", "The selector had no model, so only global guidance, saved choices and completed results could be used.");
        if (diagnostics.deadline_hit === true) warn("deadline", "The selector ran out of time before every check finished.");
        /**
         * A reply that cannot show it applied the saved choices is not an answer: none of its guidance
         * is used, since a saved yes it left out could never be told from a rejection. What the
         * repository's snapshot already answers is still delivered, with the saved choices applied,
         * and the snapshot is kept for a later launch.
         */
        const unusable = async (code: "not-applied" | "incoherent" | "expired", message: string): Promise<GuidanceOutcome> => {
          warn(code, message);
          // A snapshot whose window closed while the call ran answers nothing either.
          dropExpiredSnapshot();
          if (store && key && persist && snapshot) {
            retry = nextRetry(retry, key, now(), random);
            await store.writeRetry(retry, { onlyIf: snapshot });
          }
          const resolution = snapshot ? resolveLocally(snapshot, decisions) : null;
          return { ...fromCache(resolution, message, "cache", 1), degraded: true, ...(code === "expired" ? {} : { failed: true }) };
        };
        if (body.coverage === undefined || body.coverage === null) {
          return await unusable("not-applied", `The selector replied without a coverage record, so it cannot show that it applied saved choices. None of its guidance was used${snapshot ? "; what the local cache already answers was delivered" : ""}.`);
        }
        const coverage = GuidanceCoverageSchema.safeParse(body.coverage);
        if (!coverage.success || (catalog !== null && coverage.data.catalog !== catalog)) {
          return await unusable("incoherent", `The selector's coverage record could not be read, so none of its guidance was used${snapshot ? "; what the local cache already answers was delivered" : ""}.`);
        }
        const merged = mergeReply({
          coverage: coverage.data, entries, resumed: snapshot, decisions, reviewedRelease: reviewed, key: key ?? "0".repeat(64), now: now(),
        });
        if (!merged.ok && merged.expired) {
          // No retry time: the next launch finds no live snapshot and starts a fresh one at once.
          return await unusable("expired", `${merged.reason} None of it was used, because its matches are older than the cache lifetime; the next launch asks for a fresh assessment.`);
        }
        if (!merged.ok) return await unusable("incoherent", `${merged.reason} None of its guidance was used${snapshot ? "; what the local cache already answers was delivered" : ""}.`);
        const kept = merged.snapshot;
        // Whether the answer really reached the cache: a write the store refused is reported as not kept.
        // Nor is one whose partition changed hands meanwhile, or whose resumed snapshot was removed
        // meanwhile (a confirmed loss, a newer review): a late reply never puts back what was ended.
        let cached = false;
        // Checked once more right before the write: a sign-in that changed meanwhile has none of it.
        if (key && !(await keyStillCurrent())) return signInChanged();
        retry = merged.outstanding > 0 && key ? nextRetry(retry, key, now(), random) : null;
        // A resumed snapshot is replaced only while the store still holds it, and its retry time is
        // saved in the same step: a confirmed loss (or a newer review) that removes it, before or
        // after, is never undone and leaves no retry time behind.
        if (store && key && persist) {
          cached = await store.writeSnapshot(kept, { ...(resumed ? { onlyIf: resumed } : {}), retry });
        }
        snapshot = kept;
        if (merged.outstanding > 0) {
          warn("outstanding", `${plural(merged.outstanding, "node has", "nodes have")} no result yet. Completed results were kept, and the rest are checked after ${at(retry?.at ?? now())}.`);
        }
        if (merged.taskUnanswered > 0) warn("task-unanswered", `${plural(merged.taskUnanswered, "task check was", "task checks were")} not answered, so those entries were left out of this launch.`);
        const unused = merged.unused ?? diagnostics.unused_decisions?.ids ?? [];
        return outcome({
          entries: merged.deliver, source: cached ? "selector" : "selector-uncached", calls: 1,
          coverage: coverage.data.complete ? "complete" : "partial", release: coverage.data.version,
          withheld: merged.withheld, outstanding: merged.outstanding, taskUnanswered: merged.taskUnanswered,
          unused, unusedCount: merged.unused ? merged.unused.length : diagnostics.unused_decisions?.count ?? unused.length,
          note: coverage.data.complete ? "Answered by the selector; every node has a result or a saved choice." : "Answered by the selector with partial coverage.",
        });
      } finally {
        release();
      }
    },

    async failed(reply) {
      try {
        // Nor is the previous account's snapshot delivered in place of a lost reply.
        if (!(await keyStillCurrent())) return signInChanged();
        const code = "code" in reply && typeof reply.code === "string" ? reply.code : null;
        if (snapshot && code && (GUIDANCE_CONFIRMED_LOSS_ERRORS as readonly string[]).includes(code)) {
          // Confirmed: the pinned release is gone or the snapshot cannot be resumed. Start fresh next time.
          warn("release-lost", `The selector no longer serves release ${snapshot.release} (${code}), so its snapshot was discarded. The next launch starts a fresh one.`);
          if (store && key && persist) await store.remove(key);
          const release = snapshot.release;
          snapshot = null;
          return outcome({ entries: [], source: "none", calls: 1, coverage: "unknown", release, note: `The pinned release is no longer served (${code}).` });
        }
        // A snapshot whose window closed while the call ran answers nothing: no answer is older than
        // three days. The next launch starts a fresh one with no retry delay.
        const expired = dropExpiredSnapshot();
        // A timeout or a temporary failure: completed work is kept and resumed later.
        if (store && key && persist && snapshot) {
          retry = nextRetry(retry, key, now(), random);
          await store.writeRetry(retry, { onlyIf: snapshot });
        }
        const resolution = snapshot ? resolveLocally(snapshot, decisions) : null;
        const left = resolution ? resolution.unassessed + resolution.taskChecks.length + resolution.missingBodies.length + resolution.unknownRules.length : null;
        warn("reply-lost", `The selector's reply was lost (${reply.kind === "timed_out" ? "timed out" : reply.kind}). ${snapshot ? `Completed results were kept${left ? `; ${plural(left, "check or body is", "checks or bodies are")} still open` : ""}.` : expired ? "The cached results had expired, so none were used." : "Nothing was cached yet."}`);
        return { ...fromCache(resolution, "The selector's reply was lost; completed results were used.", "cache", 1), degraded: true };
      } finally {
        release();
      }
    },
  };

  return {
    release,
    async prepare() {
      const prepared = await inner.prepare();
      return prepared.kind === "skip" ? { kind: "skip", outcome: await finish(prepared.outcome, 0) } : prepared;
    },
    async received(value, entries) {
      try { return await finish(await inner.received(value, entries), 1); } finally { release(); }
    },
    async failed(reply) {
      try { return await finish(await inner.failed(reply), 1); } finally { release(); }
    },
    async abandoned(asked) {
      try {
        const calls = asked ? 1 : 0;
        dropExpiredSnapshot();
        const resolution = snapshot ? resolveLocally(snapshot, decisions) : null;
        warn("deadline", `The launch's shaping step ended before the selector ${asked ? "answered" : "could be asked"}. ${snapshot ? "What the local cache already answers was delivered" : "Nothing was cached yet"}; no retry time was set, so the next launch asks at once.`);
        return await finish({ ...fromCache(resolution, "The launch ended the selector's call; completed results were used.", "cache", calls), degraded: true }, calls);
      } finally {
        release();
      }
    },
    revalidate(calls) {
      // Every sign-in change (hold, rotation, release, drop) moves the connection's change count at
      // once, so the count alone tells whether the sign-in is still the one this was obtained under.
      if (connection && servedMark !== null && guidanceSignInChangeCount(connection) !== servedMark) return signInChanged(calls, true);
      return expiredBeforeDelivery(calls);
    },
  };
}
