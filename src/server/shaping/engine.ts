import { createHash } from "node:crypto";
import {
  allocateBudget,
  canonicalJson,
  composeShapingSection,
  composeSkillsSection,
  cutAtLineBoundary,
  describeInvalidResult,
  isShapingLifecyclePoint,
  joinShapingSections,
  mergeRoutedSkills,
  resolveShaperById,
  resolveShapers,
  SHAPING_LIMITS,
  SHAPING_PROTOCOL,
  SHAPING_SECTION_PREAMBLE,
  SHAPING_SKILLS_RESERVE_BYTES,
  shaperIsLocal,
  shapingEntryHeading,
  shapingSkillLine,
  shapingSlot,
  ShapingRequestSchema,
  ShapingResultSchema,
  ShapingRouteResultSchema,
  summariseShaping,
  utf8Length,
  type DiscoveredShaper,
  type ResolvedShaper,
  type Shaper,
  type ShapingCallRecord,
  type ShapingConfig,
  type ShapingContext,
  type ShapingFacts,
  type ShapingInjectedEntry,
  type ShapingOutcome,
  type ShapingRequest,
  type ShapingResult,
  type ShapingRouteResult,
  type ShapingRun,
  type ShapingSkillSummary,
  type ShapingStage,
} from "@shared/shaping.ts";
import { SHAPING_STAGES } from "@shared/shaping-registry.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { skillReference } from "@shared/harness-capabilities.ts";
import { AGENT_TYPES, type AgentType } from "@shared/types.ts";

// The dry run's reply shape lives beside the other wire shapes, so the dashboard reads the same one.
export type { ShapingInjectedEntry, ShapingRun };
import { featureEnabled } from "../feature-flags/index.ts";
import { discoverShapers } from "./discovery.ts";
import { withoutNul } from "./references.ts";
import { getShapingConfig } from "./index.ts";
import {
  callTransport, SHAPING_TRANSPORT_CALLS, type ShapingRunScope, type ShapingTraceContext, type ShapingTransportCalls, type TransportReply,
} from "./transports/index.ts";
import { carriedWorkUnitId } from "./transports/carriers.ts";
import { resolveRoutedSkill, type RoutedSkillResolver } from "./skills.ts";
import { deliveredOverlap, planOverlap, type OverlapPlan } from "./overlap.ts";
import {
  GUIDANCE_DISPATCH, GuidanceReplyEntryExtraSchema, guidanceErrorName, guidanceEvidencePolicy, optsInToGuidanceMatching, type GuidanceDeliveryRecord,
} from "@shared/guidance-matching.ts";
import { SHAPING_LIMIT_RANGES } from "@shared/shaping.ts";
import { ambiguousGuidance, createGuidanceCall, internalGuidanceFailure, type GuidanceCall, type GuidanceDispatchDeps, type GuidanceIntegration, type GuidanceOutcome } from "./guidance/dispatch.ts";
import { guidanceMatchingFlagsOn } from "./guidance/selector.ts";
import type { GuidanceSelectorArguments, ReplyEntry } from "./guidance/snapshot.ts";
import type { ShaperOf } from "./transports/types.ts";

/**
 * `shapeTask`: the only caller of the transports. It decides nothing about which shapers exist
 * or are on (`resolveShapers` does), and everything about what a call is allowed to come to:
 * stage order, one call per shaper per repository in parallel, the step deadline, validation
 * against the one result schema, caps, de-duplication, the outcome and the record. It never
 * throws, and nothing a shaper does can stop the launch it is shaping.
 */

/** One attached repository, as dispatch collected it. `path` is the local worktree. */
export interface ShapeTaskRepository {
  name: string;
  role: "primary" | "additional";
  branch: string | null;
  baseSha: string | null;
  path: string | null;
}

/** Everything Mission Control collected about the task (constraint C2). */
export interface ShapeTaskInput {
  /** The operator's prompt, verbatim. */
  task: string;
  // Slots and the call's target are the engine's to assign, from the order dispatch collected.
  context: Omit<ShapingContext, "repositories" | "caller" | "target"> & { repositories: readonly ShapeTaskRepository[] };
  /** Aborted when the task is cancelled while it is being shaped. */
  signal?: AbortSignal;
  /** The turn being launched. An `iteration`, a resident's wake turn, is never shaped. */
  turn?: "launch" | "iteration";
  /**
   * Lowers the section's total for this one launch: the section never exceeds the smaller of
   * this and `limits.totalBytes`, and what does not fit is cut and recorded by the allocator's
   * usual rules. Phase 2 passes it on a delivery path with a byte ceiling.
   */
  maxSectionBytes?: number;
  /**
   * The launch's W3C trace context. Every call of the run receives it unchanged as `ctx.trace`.
   * It is never logged or recorded. Phase 2 passes it in.
   */
  trace?: ShapingTraceContext | null;
  /**
   * The shaping run's work unit id, when the task has one. Every call of the run carries it
   * unchanged as `ctx.workUnitId`: a header on `http` and streamable-HTTP `mcp` calls,
   * `params._meta.work_unit_id` on every `tools/call`, and `WORK_UNIT_ID` for a local process.
   * Opaque and not a credential, so it is never redacted, and never logged or recorded. Absent
   * until the task that mints it lands; a value that could not travel as a header is treated
   * as absent.
   */
  workUnitId?: string | null;
  /**
   * The attached worktrees, by path, whose own task skill for this task's kind is in this
   * launch's turn one (FR-05's `resolveRepoTaskSkills`). A routed skill named for the kind is not
   * announced for them (D14). By path, never by name: two attached worktrees of one repository
   * share a name, and only one of them may carry the skill. Absent, nothing is taken.
   */
  repositoryTaskSkillWorktrees?: readonly string[];
  /**
   * The harness a dry run renders routed skills for, when the request names no harness of its
   * own. A launch always names its harness, and this is then ignored.
   */
  previewAgent?: AgentType;
}

export interface ShapeTaskDeps {
  config?: ShapingConfig;
  discovered?: readonly DiscoveredShaper[];
  transports?: ShapingTransportCalls;
  /** Overrides the `task-shaping` flag, for tests. */
  enabled?: boolean;
  /** How a routed skill's name is checked against Mission Control's catalog. */
  resolveSkill?: RoutedSkillResolver;
  /** Overrides the two guidance-matching switches (the preview flag and Task shaping), for tests. */
  guidanceMatching?: boolean;
  /** The cached dispatch's store, clock and collectors, for tests. */
  guidance?: GuidanceDispatchDeps;
}

/**
 * The selectors cached dispatch applies to: each `select`-stage `mcp` shaper whose manifest opts in,
 * while the preview flag is on. With the flag off this is empty and reads nothing else. Which one
 * serves a repository is decided per repository (`guidanceRouting`).
 */
export function optedInGuidanceSelectors(resolved: readonly ResolvedShaper[], flagsOn: boolean): Map<string, GuidanceIntegration> {
  const opted = new Map<string, GuidanceIntegration>();
  if (!flagsOn) return opted;
  for (const entry of resolved) {
    if (!optsInToGuidanceMatching(entry.shaper) || !entry.shaper.guidanceMatching) continue;
    const setting = entry.shaper.guidanceMatching;
    opted.set(entry.shaper.id, { shaperId: entry.shaper.id, setting, policy: guidanceEvidencePolicy(setting) });
  }
  return opted;
}

/**
 * For each repository, the one opted-in selector that applies to it, or the ids of all of them when
 * more than one does. Ambiguity is per repository, as in setup (`./guidance/selector.ts`): two
 * selectors scoped to different repositories each serve their own. An ambiguous repository is
 * served by neither, with a warning, so a saved choice is never silently bypassed.
 */
export function guidanceRouting(
  resolved: readonly ResolvedShaper[],
  opted: ReadonlyMap<string, GuidanceIntegration>,
  repositories: readonly { slot: string; name: string }[],
): Map<string, { integration: GuidanceIntegration } | { ambiguous: string[] }> {
  const routing = new Map<string, { integration: GuidanceIntegration } | { ambiguous: string[] }>();
  for (const repo of repositories) {
    const ids = resolved.filter((entry) => opted.has(entry.shaper.id) && entry.repositories.includes(repo.name)).map((entry) => entry.shaper.id);
    if (ids.length === 1) routing.set(repo.slot, { integration: opted.get(ids[0]!)! });
    else if (ids.length > 1) routing.set(repo.slot, { ambiguous: ids.slice(0, SHAPING_LIMITS.overlapListed) });
  }
  return routing;
}

interface RunOptions {
  opted: Map<string, GuidanceIntegration>;
  /**
   * Every shaper whose claim on a repository counts when deciding which opted-in selector serves it.
   * A launch's own resolved shapers; for a dry run, the shaper under test and every shaper a launch
   * would resolve, so a dry run reports an ambiguous repository as a launch would.
   */
  claimants: readonly ResolvedShaper[];
  guidance: GuidanceDispatchDeps;
}

function runOptions(resolved: readonly ResolvedShaper[], deps: ShapeTaskDeps, dryRun: boolean, claimants: readonly ResolvedShaper[] = resolved): RunOptions {
  return {
    opted: optedInGuidanceSelectors(claimants, deps.guidanceMatching ?? guidanceMatchingFlagsOn()),
    claimants,
    guidance: { ...(dryRun ? { persist: false } : {}), ...deps.guidance },
  };
}

/** A fresh empty run for every caller: nothing a caller does to one can leak into the next. */
/** A call with this little time left is recorded as out of time rather than started. */
const MIN_CALL_MS = 10;

/**
 * A run as the engine hands it over: the wire shape, and the recheck its launcher asks at its own
 * delivery boundary. The run carries it, so a launcher can never hold a run without it.
 */
export interface EngineShapingRun extends ShapingRun {
  /**
   * Asked after anything the launcher awaited past the engine (a final paste check): null while every
   * repository's guidance in the run is still valid, otherwise the run rebuilt without guidance whose
   * sign-in changed or whose snapshot expired since, and without the router skills chosen with it.
   * Synchronous. A run with no opted-in guidance is never rebuilt.
   */
  recheck: () => EngineShapingRun | null;
}

function emptyRun(): EngineShapingRun {
  return { summary: null, section: "", entries: [], skills: [], recheck: () => null };
}

/** Shape one task. Resolves to an empty run when the flag is off or no shaper applies. */
export async function shapeTask(input: ShapeTaskInput, deps: ShapeTaskDeps = {}): Promise<EngineShapingRun> {
  try {
    if (!(deps.enabled ?? featureEnabled("task-shaping"))) return emptyRun();
    const config = deps.config ?? getShapingConfig();
    // The folder is read at the start of every run, against the same config snapshot, so a
    // folder dropped in or replaced since the last launch takes effect now, with no restart.
    const discovered = deps.discovered ?? await discoverShapers({ config });
    const resolved = resolveShapers(config, discovered, {
      kind: input.context.kind, repositories: input.context.repositories, ...(input.turn ? { turn: input.turn } : {}),
    });
    if (resolved.length === 0) return emptyRun();
    return await runShaping(resolved, input, config, deps.transports ?? SHAPING_TRANSPORT_CALLS, deps.resolveSkill ?? resolveRoutedSkill, runOptions(resolved, deps, false));
  } catch (error) {
    console.warn("[shaping] the shaping step failed unexpectedly:", error);
    return emptyRun();
  }
}

export type DryRunResult =
  | { ok: true; run: ShapingRun }
  | { ok: false; error: "unknown_shaper" | "unsupported_shaper"; reason: string };

/** Run exactly one shaper, whatever its stored choice and filters, as `shapeTask` would. */
export async function dryRunShaper(id: string, input: ShapeTaskInput, deps: ShapeTaskDeps = {}): Promise<DryRunResult> {
  const config = deps.config ?? getShapingConfig();
  const discovered = deps.discovered ?? await discoverShapers({ config });
  const found = resolveShaperById(config, discovered, id, {
    kind: input.context.kind, repositories: input.context.repositories,
  });
  if (!found.ok) return found;
  // Only the shaper under test runs, but the others a launch would resolve still claim repositories:
  // two opted-in selectors on one repository are ambiguous here exactly as at launch.
  const launched = resolveShapers(config, discovered, { kind: input.context.kind, repositories: input.context.repositories });
  const claimants = [found.resolved, ...launched.filter((entry) => entry.shaper.id !== found.resolved.shaper.id)];
  return {
    ok: true,
    run: await runShaping([found.resolved], input, config, deps.transports ?? SHAPING_TRANSPORT_CALLS, deps.resolveSkill ?? resolveRoutedSkill, runOptions([found.resolved], deps, true, claimants)),
  };
}

/** The SHA-256 of the definition that ran: canonical JSON for a registered shaper, the manifest's bytes for a discovered one. */
export function shaperSha256(resolved: Pick<ResolvedShaper, "stored" | "sha256">): string | null {
  if (resolved.sha256) return resolved.sha256;
  return resolved.stored ? createHash("sha256").update(canonicalJson(resolved.stored)).digest("hex") : null;
}

/** One call's part in cached dispatch: its guidance call, once made, and how it ended. */
interface GuideState {
  call: GuidanceCall | null;
  /** The call settled through `received` or answered from the cache: nothing is left to do. */
  settled: boolean;
  /** The error name the selector's failure led with, such as `unknown_version`. */
  code: string | null;
  /**
   * The launch ended the call itself (cancelled, or the step's budget ran out): `asked` says whether
   * the selector had been called. Not a selector failure, so no retry time is set for it.
   */
  ended: { asked: boolean } | null;
}

interface CallResult {
  record: ShapingCallRecord;
  entries: Array<{ id: string; title: string | null; path: string | null; body: string; truncated: boolean }>;
  /** A router's skills, as it sent them. Empty at every other stage. */
  skills: ShapingRouteResult["skills"];
  facts: ShapingFacts | null;
  summary: string | null;
  /** The reply said it was truncated as a whole, whether or not any entry says so. */
  truncated: boolean;
  /** The opted-in guidance selector's record for this repository, and each entry's delivery tier. */
  guidance?: {
    record: GuidanceDeliveryRecord;
    tiers: number[];
    /** Rechecks the sign-in its entries were obtained under, and their snapshot's window, at the launch's delivery boundary. */
    revalidate?: (calls: number) => GuidanceOutcome | null;
  };
}

/** `fn` over `items`, at most `limit` at a time, results in the items' order. */
async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const at = next++;
      results[at] = await fn(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function bounded(reason: string): string {
  return reason.replace(/\s+/g, " ").trim().slice(0, SHAPING_LIMITS.reasonChars);
}

/** A reply that states an error instead of a result, such as FR-02's `denied`. */
function replyError(value: unknown): string | null {
  if (!value || typeof value !== "object" || !("error" in value)) return null;
  const error = (value as { error: unknown }).error;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const { code, message } = error as { code?: unknown; message?: unknown };
    const parts = [code, message].filter((part): part is string => typeof part === "string" && part.length > 0);
    if (parts.length) return parts.join(": ");
  }
  return "The shaper returned an error.";
}

function runDeferred(cleanup: () => void | Promise<void>): void {
  void Promise.resolve().then(cleanup).catch((error: unknown) => {
    console.warn("[shaping] run cleanup failed:", error);
  });
}

/**
 * One run's scope. `close` runs every cleanup registered so far, and from then on `defer` runs
 * a cleanup as soon as it is registered. A call the engine abandoned at its timeout can still
 * be acquiring a resource when the run ends; whatever it registers afterwards is released,
 * not left open.
 */
export function runScope(): ShapingRunScope & { close(): void; readonly closed: boolean } {
  const pending: Array<() => void | Promise<void>> = [];
  let closed = false;
  return {
    shared: new Map<string, unknown>(),
    defer(cleanup) {
      if (closed) runDeferred(cleanup);
      else pending.push(cleanup);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const cleanup of pending.splice(0)) runDeferred(cleanup);
    },
    get closed() { return closed; },
  };
}

/**
 * The primary first, then the rest in attachment order (the sort is stable), each with its slot
 * (D17): `repo-01` for the primary, then `repo-02` onward.
 */
function orderRepositories(repositories: readonly ShapeTaskRepository[]): Array<ShapeTaskRepository & { slot: string }> {
  return [...repositories]
    .sort((a, b) => Number(b.role === "primary") - Number(a.role === "primary"))
    .map((repo, position) => ({ ...repo, slot: shapingSlot(position) }));
}

/** The harness a run's routed skills are rendered for, or null when it names none this build knows. */
function skillAgent(input: ShapeTaskInput): AgentType | null {
  const harness = input.context.harness;
  if (harness !== null) return (AGENT_TYPES as readonly string[]).includes(harness) ? harness as AgentType : null;
  return input.previewAgent ?? null;
}

async function runShaping(
  resolved: readonly ResolvedShaper[],
  input: ShapeTaskInput,
  config: ShapingConfig,
  transports: ShapingTransportCalls,
  resolveSkill: RoutedSkillResolver,
  options: RunOptions = { opted: new Map(), claimants: resolved, guidance: {} },
): Promise<EngineShapingRun> {
  const { opted } = options;
  // Elapsed time and every budget come from the monotonic clock, so a wall-clock correction
  // during the step neither discards an on-time reply nor skips a stage with time left. The
  // wall clock only stamps the record, and the epoch deadline handed to transports.
  const startedAt = Date.now();
  const startedMono = performance.now();
  const deadline = startedAt + config.limits.deadlineMs;
  const deadlineMono = startedMono + config.limits.deadlineMs;
  const run = new AbortController();
  const deadlineTimer = setTimeout(() => run.abort(), config.limits.deadlineMs);
  const onCancel = () => run.abort();
  input.signal?.addEventListener("abort", onCancel, { once: true });
  if (input.signal?.aborted) run.abort();
  const scope = runScope();
  const workUnitId = carriedWorkUnitId(input.workUnitId);
  const repositories = orderRepositories(input.context.repositories);
  const multiRepo = repositories.length > 1;
  const routing = guidanceRouting(options.claimants, opted, repositories);
  /** The opted-in selector that serves `slot` when it is `shaperId`, and null otherwise. */
  const servedBy = (shaperId: string, slot: string): GuidanceIntegration | null => {
    const route = routing.get(slot);
    return route && "integration" in route && route.integration.shaperId === shaperId ? route.integration : null;
  };
  const hashes = new Map(resolved.map((entry) => [entry.shaper.id, shaperSha256(entry)]));
  const facts = repositories.map((): ShapingFacts | null => null);
  const summaries = repositories.map((): string | null => null);
  const results: Array<{ stage: ShapingStage; resolved: ResolvedShaper; repo: ShapeTaskRepository & { slot: string }; result: CallResult }> = [];

  // The selected guidance per repository slot, set once the selectors have settled (D13).
  let guidanceBySlot: Map<string, Array<{ shaper: string; id: string }>> | null = null;

  /**
   * What the calls so far come to when the task's repositories are compared (`planOverlap`): the
   * intersection of what each repository's selector chose, and of the skills each router named.
   * Pure over `results`, so it is asked again whenever more has settled. Null for a task with one
   * repository or none, which delivers every call's entries exactly as it always did.
   */
  const overlapPlan = (): OverlapPlan | null => !multiRepo ? null : planOverlap({
    repositories: repositories.map((repo, position) => ({
      slot: repo.slot, name: repo.name,
      // Facts only: a summary is text about the repository, not something a selector can tell two repositories apart by.
      hasFacts: Object.keys(facts[position] ?? {}).length > 0,
    })),
    // The opted-in guidance selector is scoped per repository, never intersected: each repository keeps its own rules, labelled.
    calls: results.flatMap((call, index) => (call.stage === "select" && !opted.has(call.resolved.shaper.id)) || call.stage === "route" ? [{
      index, stage: call.stage, shaperId: call.resolved.shaper.id, slot: call.repo.slot, outcome: call.result.record.outcome,
      entries: call.result.entries, skills: call.result.skills.map((skill) => skill.name),
    }] : []),
  });

  const contextFor = (local: boolean, target: string, stage: ShapingStage): ShapingContext => ({
    ...input.context,
    repositories: repositories.map((repo) => ({
      slot: repo.slot, name: repo.name, role: repo.role, branch: repo.branch, baseSha: repo.baseSha,
      ...(local && repo.path ? { path: repo.path } : {}),
    })),
    target,
    caller: {
      user: config.caller.user || null,
      agent: input.context.harness,
      conversation: input.context.taskId,
    },
    // Only a route request carries it, and always, empty when nothing was selected there.
    ...(stage === "route" ? { guidance: (guidanceBySlot?.get(target) ?? []).slice(0, SHAPING_LIMITS.guidanceIds) } : {}),
  });

  /** The guidance selector's entries as a call's result: the tier of each rides beside it for the allocator. */
  const withGuidance = (result: CallResult, out: GuidanceOutcome, titles: ReadonlyMap<string, string | null> = new Map()): CallResult => ({
    ...result,
    // The title travels with the entry, from the reply or as the snapshot kept it, so a cached entry is labelled as a fresh one.
    entries: out.entries.map((item) => ({ id: item.id, title: item.title ?? titles.get(item.id) ?? null, path: item.path, body: item.body, truncated: item.truncated })),
    guidance: { record: out.record, tiers: out.entries.map((item) => item.tier) },
  });

  // A repository's name in records: with its slot when two attached worktrees share the name.
  const nameCounts = new Map<string, number>();
  for (const repo of repositories) nameCounts.set(repo.name, (nameCounts.get(repo.name) ?? 0) + 1);
  const slotLabel = (slot: string): string => {
    const repo = repositories.find((candidate) => candidate.slot === slot)!;
    return (nameCounts.get(repo.name) ?? 0) > 1 ? `${repo.name} (${slot})` : repo.name;
  };

  /** The opted-in selector this call is, when it serves the call's repository: cached dispatch answers it. */
  const guided = (stage: ShapingStage, entry: ResolvedShaper, slot: string): GuidanceIntegration | null =>
    stage === "select" && entry.shaper.transport.type === "mcp" ? servedBy(entry.shaper.id, slot) : null;

  const callOne = async (stage: ShapingStage, entry: ResolvedShaper, repoIndex: number): Promise<CallResult> => {
    const guide: GuideState = { call: null, settled: false, code: null, ended: null };
    const started = performance.now();
    // The call stays reachable after it settles, so the end of the launch can recheck its sign-in.
    const revalidating = (result: CallResult): CallResult => {
      const call = guide.call;
      return call && result.guidance ? { ...result, guidance: { ...result.guidance, revalidate: (calls) => call.revalidate(calls) } } : result;
    };
    try {
      const result = await callOneInner(stage, entry, repoIndex, guide);
      if (!guide.call || guide.settled) return revalidating(result);
      if (guide.ended) return revalidating(withGuidance(result, await guide.call.abandoned(guide.ended.asked)));
      // No usable reply: what the repository's snapshot already holds is still delivered, and the rest is kept for later.
      const outcome = result.record.outcome;
      const kind = outcome === "timed_out" || outcome === "unavailable" ? outcome : "failed";
      const out = await guide.call.failed({ kind, reason: result.record.reason ?? "", ...(guide.code ? { code: guide.code } : {}) });
      return revalidating(withGuidance(result, out));
    } catch (error) {
      // Cached dispatch reads files, a cache and Git. Whatever it throws stays with this one selector
      // and repository: the call is failed, the record says so, and every other shaper runs as before.
      // Only the opted-in path is caught here; every other call never throws (see `callTransport`).
      if (!(stage === "select" && opted.has(entry.shaper.id))) throw error;
      console.warn(`[guidance-cache] guidance for one repository failed unexpectedly: ${error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : "not an error"}`);
      const repo = repositories[repoIndex]!;
      const out = internalGuidanceFailure(entry.shaper.id, slotLabel(repo.slot));
      return withGuidance({
        record: {
          shaper: entry.shaper, origin: entry.origin, sha256: hashes.get(entry.shaper.id) ?? null, repo: repo.name,
          outcome: "failed", reason: bounded(out.note), durationMs: Math.round(performance.now() - started), version: null, redacted: false,
        },
        entries: [], skills: [], facts: null, summary: null, truncated: false,
      }, out);
    } finally {
      guide.call?.release();
    }
  };

  const callOneInner = async (stage: ShapingStage, entry: ResolvedShaper, repoIndex: number, guide: GuideState): Promise<CallResult> => {
    const repo = repositories[repoIndex]!;
    const callStart = performance.now();
    // `redacted`: the transport removed a credential value from what this record was built from.
    const record = (outcome: ShapingOutcome, reason: string | null, version: string | null = null, redacted = false): ShapingCallRecord => ({
      shaper: entry.shaper, origin: entry.origin, sha256: hashes.get(entry.shaper.id) ?? null, repo: repo.name,
      outcome, reason: reason === null ? null : bounded(reason), durationMs: Math.round(performance.now() - callStart), version, redacted,
    });
    const empty = (outcome: ShapingOutcome, reason: string, redacted = false): CallResult => ({
      record: record(outcome, reason, null, redacted), entries: [], skills: [], facts: null, summary: null, truncated: false,
    });
    // The launch ending the call itself: for the guidance selector this is not a selector failure.
    let asked = false;
    const stopped = () => {
      guide.ended = { asked };
      return input.signal?.aborted
        ? empty("failed", "The task was cancelled while it was being shaped.")
        : empty("timed_out", "The shaping step ran out of time before this call could finish.");
    };

    const left = deadlineMono - callStart;
    // Whole milliseconds: the request's `limits.deadlineMs` is an integer on the wire, and a
    // floor keeps the call inside the step's monotonic deadline rather than past it.
    let timeoutMs = Math.floor(Math.min(entry.shaper.timeoutMs ?? config.limits.timeoutMs, left));
    // When the transport was started: after the guidance selector's Gather and cache read, when it has them.
    let transportStart = callStart;
    // A call that would start with no usable budget is not started at all: the step's deadline
    // and an earlier call's own timeout fall due together, and either can fire first.
    if (run.signal.aborted || timeoutMs <= MIN_CALL_MS) return stopped();
    const local = shaperIsLocal(entry.shaper);
    const request: ShapingRequest = {
      protocol: SHAPING_PROTOCOL,
      stage,
      task: input.task,
      repo: {
        name: repo.name,
        ...(local && repo.path ? { path: repo.path } : {}),
        ...(stage !== "gather" && facts[repoIndex] ? { facts: facts[repoIndex]! } : {}),
        ...(stage !== "gather" && summaries[repoIndex] ? { summary: summaries[repoIndex]! } : {}),
      },
      ...(entry.shaper.version ? { version: entry.shaper.version } : {}),
      context: contextFor(local, repo.slot, stage),
      limits: { maxBytes: entry.shaper.maxBytes ?? config.limits.maxBytes, deadlineMs: timeoutMs },
    };
    // The request is checked against the wire schema before any transport sees it. Input the
    // caller collected can exceed the protocol's bounds, such as more repositories than a
    // request may name, and a shaper that validates its requests would refuse every call.
    const wire = ShapingRequestSchema.safeParse(request);
    if (!wire.success) {
      const issue = wire.error.issues[0];
      const at = issue?.path.length ? `${issue.path.join(".")}: ` : "";
      return empty("failed", `The task's context is outside the shaping protocol's bounds, so this shaper was not called. ${at}${issue?.message ?? "The request is not valid."}`);
    }

    // The opted-in guidance selector: fresh evidence, the saved choices and the repository's
    // snapshot first. A complete unconditional hit is answered here with no call.
    let guidanceArguments: GuidanceSelectorArguments | undefined;
    const route = stage === "select" && opted.has(entry.shaper.id) ? routing.get(repo.slot) : undefined;
    if (route && "ambiguous" in route) {
      // Two opted-in selectors claim this repository: neither is called, rather than one called without its saved choices.
      guide.settled = true;
      const out = ambiguousGuidance(entry.shaper.id, slotLabel(repo.slot), route.ambiguous);
      return withGuidance({ record: record("degraded", out.note), entries: [], skills: [], facts: null, summary: null, truncated: false }, out);
    }
    const integration = guided(stage, entry, repo.slot);
    if (integration) {
      guide.call = createGuidanceCall({
        integration, shaper: entry.shaper as ShaperOf<"mcp">, request: wire.data,
        repo: { name: repo.name, label: slotLabel(repo.slot), path: repo.path }, signal: run.signal, deps: options.guidance,
      });
      const prepared = await guide.call.prepare();
      if (prepared.kind === "skip") {
        guide.settled = true;
        const out = prepared.outcome;
        return withGuidance({
          record: record(out.degraded ? "degraded" : "ok", out.note), entries: [], skills: [], facts: null, summary: null, truncated: false,
        }, out);
      }
      guidanceArguments = prepared.arguments;
      transportStart = performance.now();
      timeoutMs = Math.floor(Math.min(entry.shaper.timeoutMs ?? config.limits.timeoutMs, deadlineMono - transportStart));
      if (run.signal.aborted || timeoutMs <= MIN_CALL_MS) return stopped();
    }

    // The call's own deadline is exact: its signal is aborted at `timeoutMs`, and a reply that
    // arrives after it contributes nothing. The short grace that follows only lets a transport
    // say why it stopped; the call is abandoned at its end even if the transport ignores the
    // signal, and at once when the whole run stops.
    const call = new AbortController();
    const onRunAbort = () => call.abort();
    run.signal.addEventListener("abort", onRunAbort, { once: true });
    const expires = setTimeout(() => call.abort(), timeoutMs);
    const timedOut = () => empty("timed_out", `Timed out after ${Math.round(timeoutMs / 100) / 10} s.`);
    let abandon: ReturnType<typeof setTimeout> | undefined;
    let onStop: (() => void) | undefined;
    let reply: TransportReply | "abandoned";
    // When the transport settled: first as the transport itself reports it, where it produced the
    // reply, then as its promise settles. The continuation below can run later than either on a
    // busy event loop, and a reply in time must not be judged by when it was read.
    let producedAt: number | undefined;
    let settledAt: number | undefined;
    asked = true;
    try {
      reply = await Promise.race([
        // The parsed request, so a transport receives only the fields the wire contract declares.
        callTransport(wire.data, entry.shaper, {
          deadline, timeoutMs, signal: call.signal, scope, root: entry.root, trace: input.trace ?? null, workUnitId,
          settled: () => { producedAt ??= performance.now(); },
          ...(guidanceArguments ? { guidanceArguments } : {}),
        }, transports).then((settled) => {
          settledAt = performance.now();
          return settled;
        }),
        new Promise<"abandoned">((done) => {
          abandon = setTimeout(() => done("abandoned"), timeoutMs + 50);
          onStop = () => done("abandoned");
          run.signal.addEventListener("abort", onStop, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(expires);
      clearTimeout(abandon);
      run.signal.removeEventListener("abort", onRunAbort);
      if (onStop) run.signal.removeEventListener("abort", onStop);
      call.abort();
    }
    if (reply === "abandoned") return run.signal.aborted ? stopped() : timedOut();
    // The transport's own moment first, then the engine's, then now: each is earlier than this read.
    const late = (producedAt ?? settledAt ?? performance.now()) - transportStart > timeoutMs;
    // The call's deadline applies to every reply, not only to data. A busy event loop can let a
    // transport settle after the deadline before the overdue timer runs: whatever it says then
    // is a timeout, keeping the transport's own timeout diagnostic when it gave one.
    if (late) {
      if (run.signal.aborted) return stopped();
      return reply.kind === "timed_out" ? empty("timed_out", reply.reason, reply.redacted === true) : timedOut();
    }
    let redacted = reply.redacted === true;
    if (reply.kind !== "data") {
      guide.code = reply.code ?? null;
      return empty(reply.kind, reply.reason, redacted);
    }

    // Every reason below is built from text the shaper wrote, so it is scrubbed of what the
    // transport handed the shaper before it is recorded, and before it is cut to length.
    // A diagnostic built here from the shaper's text can hold a named value the transport left in
    // place, such as an invalid fact's name kept for validation. Removing it counts as redaction.
    const redact = reply.redact ?? ((text: string) => text);
    const holdsNamed = reply.holdsNamed ?? (() => false);
    // The record collapses whitespace, which can turn a spacing variant of a value into the
    // value itself: the text is scrubbed as written, collapsed, and scrubbed again, and either
    // pass removing a value marks the record.
    const scrub = (text: string): string => {
      const first = redact(text);
      const flat = first.replace(/\s+/g, " ").trim();
      if (holdsNamed(text) || holdsNamed(flat)) redacted = true;
      return redact(flat);
    };
    let value = reply.data;
    if (typeof value === "string") {
      try { value = JSON.parse(value); }
      catch { return empty("invalid", "The reply is not JSON.", redacted); }
    }
    // No NUL from a shaper reaches anything built from its reply. Phase 2 appends the section to
    // a launch argument, and an argument holding NUL refuses to start the worker at all.
    withoutNul(value);
    const error = replyError(value);
    if (error !== null) {
      guide.code = guidanceErrorName(error);
      return empty("failed", scrub(error), redacted);
    }
    // A router answers with skills, every other stage with entries: one schema each, so a router
    // that sends guidance, or a selector that sends skills, is refused rather than half-read.
    const parsed = stage === "route"
      ? ShapingRouteResultSchema.safeParse(value)
      : ShapingResultSchema.safeParse(value);
    if (!parsed.success) return empty("invalid", scrub(describeInvalidResult(parsed.error)), redacted);
    const result: Partial<ShapingResult> & Partial<ShapingRouteResult> = parsed.data;
    const notes = scrub(result.notes?.filter((note) => note.trim()).join(" ") ?? "");
    // What the transport dropped while redacting, recorded whatever the outcome: a successful
    // reply that lost an entry still says so, and still answers `ok`.
    const dropped = (reply.redactionNotes ?? []).join(" ");
    // The version is the shaper's text too, recorded and returned, so it is scrubbed as an
    // identifier (a named credential and any long value go, `v1.4.0` keeps an inherited "0"),
    // then held to its bound: a replacement can be longer than what it replaced.
    if (result.version != null && holdsNamed(result.version)) redacted = true;
    const version = result.version == null ? null
      : redact(result.version, { identifier: true }).slice(0, SHAPING_LIMITS.versionChars);
    if (guide.call) {
      // The reply's coverage and each entry's ordinal and digest are read from the reply as sent:
      // the generic result schema keeps only the fields every selector shares.
      guide.settled = true;
      const raw = value as { guidance?: unknown };
      const extras = Array.isArray(raw.guidance) ? raw.guidance : [];
      const replyEntries: ReplyEntry[] = (result.guidance ?? []).map((item, at) => {
        const extra = GuidanceReplyEntryExtraSchema.safeParse(extras[at] ?? {}).data ?? {};
        return { id: item.id, path: item.path ?? null, title: item.title ?? null, body: item.body, truncated: item.truncated === true, ...extra };
      });
      const out = await guide.call.received(value, replyEntries);
      const titles = new Map((result.guidance ?? []).map((item) => [item.id, item.title ?? null] as const));
      const degraded = out.degraded || result.degraded === true;
      return withGuidance({
        // A reply without a usable coverage record is a failed call, not a degraded answer.
        record: record(out.failed ? "failed" : degraded ? "degraded" : "ok", [dropped, notes, out.note].filter(Boolean).join(" ") || null, version, redacted),
        entries: [], skills: [], facts: null, truncated: result.truncated === true, summary: null,
      }, out, titles);
    }
    // What redaction dropped leads the reason: a reason is held to `reasonChars`, and the shaper's
    // own notes can fill it, so a diagnostic placed after them could be cut while the record
    // still says `redacted`.
    return {
      record: result.degraded
        ? record("degraded", [dropped, notes || "The shaper reported that it is degraded."].filter(Boolean).join(" "), version, redacted)
        // A reply that is not degraded keeps its notes too, such as the files a gatherer skipped,
        // so the record says what the shaper left out without marking the run degraded.
        : record("ok", [dropped, notes].filter(Boolean).join(" ") || null, version, redacted),
      entries: (result.guidance ?? []).map((guidance) => ({
        id: guidance.id, title: guidance.title ?? null, path: guidance.path ?? null,
        body: guidance.body, truncated: guidance.truncated === true,
      })),
      skills: result.skills ?? [],
      facts: result.repo?.facts ?? null,
      truncated: result.truncated === true,
      summary: result.repo?.summary ?? null,
    };
  };

  /**
   * Every context entry in pipeline order, fitted to what the total leaves once the skills'
   * reserve is set aside. Pure over the results so far: the route stage calls it before routers
   * run, to tell them what was selected, and the section is built from the same answer.
   */
  function allocateEntries() {
    const plan = overlapPlan();
    // Candidates in pipeline order. The allocator de-duplicates them by their keys as it keeps them.
    const candidates: Array<{
      group: string; groupBytes: number; body: string; overhead: number; keys: string[];
      share?: { key: string; part: string; overheadFor: (parts: readonly string[]) => number };
      entry: Omit<ShapingInjectedEntry, "body" | "truncated" | "omittedBytes">; slot: string; sourceTruncated: boolean;
      whole?: boolean;
    }> = [];
    // Each opted-in selector's candidates, placed where its first call sits, in fair turns (below).
    const guidanceCandidates = new Map<string, { at: number; list: Array<{ candidate: (typeof candidates)[number]; tier: number; rank: number; repoAt: number }> }>();
    // What an entry's heading and record name: a repository's own name, or every repository an entry
    // that all of them chose in the same words speaks for.
    const nameBySlot = new Map(repositories.map((repo) => [repo.slot, repo.name]));
    const scopeOf = (slots: readonly string[]): string =>
      slots.length === 1 ? nameBySlot.get(slots[0]!) ?? slots[0]! : slots.map((slot) => plan?.labels.get(slot) ?? slot).join(", ");
    results.forEach(({ stage, resolved: shaper, repo, result }, index) => {
      // A compared selector delivers only what every repository chose, in its own reply's order;
      // any other call delivers every entry it returned, for its own repository.
      const planned = stage === "select" ? plan?.entries.get(index) : undefined;
      const delivered = planned ? planned.map((at) => result.entries[at]!) : result.entries;
      const tiers = result.guidance?.tiers;
      const guidanceCall = stage === "select" && servedBy(shaper.shaper.id, repo.slot) !== null;
      if (guidanceCall && !guidanceCandidates.has(shaper.shaper.id)) guidanceCandidates.set(shaper.shaper.id, { at: candidates.length, list: [] });
      const group = guidanceCandidates.get(shaper.shaper.id);
      delivered.forEach((item, position) => {
        const entry = {
          shaperId: shaper.shaper.id, label: shaper.shaper.label, stage: shaper.shaper.stage, repo: repo.name,
          id: item.id, title: item.title, path: item.path,
        };
        // "\n\n" before the heading and "\n" after it, as `composeShapingSection` joins them.
        const overheadFor = (named: readonly string[]) =>
          utf8Length(shapingEntryHeading({ label: entry.label, title: entry.title ?? undefined, id: entry.id, repo: scopeOf(named) }, multiRepo)) + 3;
        const candidate: (typeof candidates)[number] = {
          group: shaper.shaper.id,
          groupBytes: shaper.shaper.maxBytes ?? config.limits.maxBytes,
          body: item.body,
          overhead: overheadFor([repo.slot]),
          entry,
          slot: repo.slot,
          sourceTruncated: item.truncated,
          // De-duplicated per repository, and only against entries the budget keeps: the same id
          // from the same shaper, or an identical body from any shaper, is injected once for that
          // repository. Two repositories whose entries share an id both reach the section.
          // Keyed by slot, not name: two attached worktrees of one repository are separate here.
          keys: [`id\u0000${repo.slot}\u0000${shaper.shaper.id}\u0000${item.id}`, `body\u0000${repo.slot}\u0000${item.body}`],
          // The same entry in the same words for another repository joins the one already kept, so it
          // is said once for both, and costs only the longer heading. Each repository's copy is
          // allocated where its own reply puts it, so each reply's priorities hold under a tight budget.
          ...(planned || (guidanceCall && multiRepo) ? { share: { key: `${shaper.shaper.id}\u0000${item.id}\u0000${item.body}`, part: repo.slot, overheadFor } } : {}),
        };
        if (!guidanceCall) {
          candidates.push(candidate);
          return;
        }
        // Whole entries only, in the integration's own room, labelled with every repository that chose the same words.
        candidate.whole = true;
        candidate.groupBytes = guidanceGroupBytes(shaper.shaper);
        const repoAt = repositories.findIndex((candidateRepo) => candidateRepo.slot === repo.slot);
        const tier = tiers?.[position] ?? 2;
        const rank = group!.list.filter((other) => other.repoAt === repoAt && other.tier === tier).length;
        group!.list.push({ candidate, tier, rank, repoAt });
      });
    });
    // Globals and unconditional rules ahead of task rules, reviewed before inferred within each, and
    // repositories taking turns within a tier, so no repository's rules crowd out another's.
    // Spliced from the last position first, so each earlier position still names where its block
    // goes. Two blocks at one position (no other candidate between their first calls) are spliced
    // later-declared first, so the earlier-declared selector's block ends up ahead, in pipeline order.
    const blocks = [...guidanceCandidates.values()].map((block, order) => ({ ...block, order }));
    for (const { at, list } of blocks.sort((a, b) => b.at - a.at || b.order - a.order)) {
      list.sort((a, b) => a.tier - b.tier || a.rank - b.rank || a.repoAt - b.repoAt);
      candidates.splice(at, 0, ...list.map((entry) => entry.candidate));
    }
    const budget = allocateBudget(candidates, Math.max(0, totalBytes - reserve - utf8Length(SHAPING_SECTION_PREAMBLE)));
    const kept: Array<ShapingInjectedEntry & { slot: string; slots: string[] }> = budget.kept.map((slot) => {
      // The repositories that really got this entry: its own, and those whose identical copy joined it.
      const slots = slot.parts ?? [slot.item.slot];
      return {
        ...slot.item.entry, repo: scopeOf(slots), slot: slots[0]!, slots,
        // Cut by the budget, or reported cut by the shaper for any copy: a joined copy's own flag counts too.
        body: slot.body, truncated: slot.truncated || slot.item.sourceTruncated || (slot.joined ?? []).some((copy) => copy.sourceTruncated),
        omittedBytes: slot.omittedBytes,
      };
    });
    return { budget, entries: kept };
  }

  // The launch may lower the total, never raise it: the section fits the smaller of the two.
  const callsFor = (stage: ShapingStage) => resolved.filter((entry) => entry.shaper.stage === stage).flatMap((entry) =>
    repositories.flatMap((repo, index) => entry.repositories.includes(repo.name) ? [{ entry, index }] : []));
  // While the guidance integration applies, its room and the section's default to 64 KiB. A limit
  // the operator set to anything but the default is kept, so a tighter setting always wins.
  const integrationApplies = callsFor("select").some(({ entry, index }) => servedBy(entry.shaper.id, repositories[index]!.slot) !== null);
  const configuredTotal = integrationApplies && config.limits.totalBytes === SHAPING_LIMIT_RANGES.totalBytes.default
    ? GUIDANCE_DISPATCH.sectionBytes
    : config.limits.totalBytes;
  /** An opted-in selector's room across the repositories it serves. */
  const guidanceGroupBytes = (shaper: Shaper): number =>
    shaper.maxBytes ?? (config.limits.maxBytes === SHAPING_LIMIT_RANGES.maxBytes.default ? GUIDANCE_DISPATCH.groupBytes : config.limits.maxBytes);
  // The launch may lower the total, never raise it: the section fits the smaller of the two.
  const launchCap = input.maxSectionBytes;
  const totalBytes = typeof launchCap === "number" && Number.isFinite(launchCap)
    ? Math.min(configuredTotal, Math.max(0, Math.floor(launchCap)))
    : configuredTotal;
  // While a router applies, its skills' room is set aside before any entry is allocated, so
  // guidance that fills the total cannot crowd them out. With no router nothing is reserved, and
  // the allocation is exactly what it was before routing existed.
  const routerApplies = callsFor("route").length > 0;
  const reserve = routerApplies ? Math.min(SHAPING_SKILLS_RESERVE_BYTES, totalBytes) : 0;
  let allocated: ReturnType<typeof allocateEntries> | null = null;

  /**
   * Drops, in one synchronous pass, every repository's guidance whose sign-in changed or whose
   * snapshot expired since its call settled, with its warning. The slots whose guidance went.
   */
  const revokeStale = (): Set<string> => {
    const revoked = new Set<string>();
    for (const item of results) {
      const guidance = item.result.guidance;
      if (!guidance?.revalidate || item.result.entries.length === 0) continue;
      const out = guidance.revalidate(guidance.record.calls);
      if (!out) continue;
      revoked.add(item.repo.slot);
      item.result = withGuidance({
        ...item.result,
        record: { ...item.result.record, outcome: item.result.record.outcome === "ok" ? "degraded" : item.result.record.outcome, reason: bounded(out.note) },
      }, out);
    }
    return revoked;
  };

  try {
    for (const stage of SHAPING_STAGES) {
      const calls = callsFor(stage);
      if (calls.length === 0) continue;
      if (stage === "route") {
        // Every stage before this one has settled, so what reaches the section is known now, and
        // each router is told which selected entries made it for its repository (D13). Guidance that
        // went stale meanwhile is dropped first, so no router is told an ID the launch will not get.
        revokeStale();
        allocated = allocateEntries();
        guidanceBySlot = new Map();
        for (const kept of allocated.entries) {
          if (kept.stage !== "select") continue;
          // An entry that speaks for several repositories is told to each router once per repository.
          for (const slot of kept.slots) {
            const list = guidanceBySlot.get(slot) ?? [];
            list.push({ shaper: kept.shaperId, id: kept.id });
            guidanceBySlot.set(slot, list);
          }
        }
      }
      // At most `concurrentCalls` in flight. Results keep the call order whatever finishes first,
      // and a call that waits for a slot starts with what is left of the step's deadline.
      const settled = await mapBounded(calls, SHAPING_LIMITS.concurrentCalls, ({ entry, index }) => callOne(stage, entry, index));
      settled.forEach((result, at) => {
        const { entry, index } = calls[at]!;
        results.push({ stage, resolved: entry, repo: repositories[index]!, result });
        if (stage !== "gather") return;
        // Facts merge by name and the later gatherer wins; the summary is the last one returned.
        // Kept within the request's own bound, first names first.
        if (result.facts) {
          facts[index] = Object.fromEntries(Object.entries({ ...facts[index], ...result.facts }).slice(0, SHAPING_LIMITS.facts));
        }
        // A presence check: an empty summary a later gatherer returns replaces an earlier one,
        // and only an omitted one leaves it standing.
        if (result.summary !== null) summaries[index] = cutAtLineBoundary(result.summary, SHAPING_LIMITS.summaryBytes);
      });
    }
  } finally {
    clearTimeout(deadlineTimer);
    input.signal?.removeEventListener("abort", onCancel);
    run.abort();
    // Cleanup never delays the launch, and a failing one is only logged. Closing the scope also
    // covers an abandoned call whose transport registers cleanup after this point.
    scope.close();
  }

  // The launch's delivery boundary: every stage has settled. Guidance obtained under a sign-in that has
  // changed since, or resting on a snapshot whose window closed, while later calls or the route stage
  // still ran, is dropped here, with its warning. Nothing from here to the return awaits, so no other
  // work runs between two repositories' checks; each window is compared with the clock as its
  // repository is reached.
  /** Withdraws stale guidance, and the router skills chosen with it. The slots it withdrew. */
  const withdraw = (): Set<string> => {
    const late = revokeStale();
    if (late.size > 0) {
      allocated = null;
      // A router was told this repository's guidance IDs before they were withdrawn: the skills it
      // chose with them are withdrawn too, so the launch never gets skills for guidance it did not get.
      for (const item of results) {
        if (item.stage !== "route" || !late.has(item.repo.slot) || (guidanceBySlot?.get(item.repo.slot)?.length ?? 0) === 0) continue;
        if (item.result.skills.length === 0) continue;
        item.result = {
          ...item.result, skills: [],
          record: {
            ...item.result.record, outcome: item.result.record.outcome === "ok" ? "degraded" : item.result.record.outcome,
            reason: bounded("Its skills were chosen with guidance that was withdrawn before the launch, so none of them was used."),
          },
        };
      }
    }
    return late;
  };
  // What the delivered run was built from: read by the record helpers below.
  let allocation!: ReturnType<typeof allocateEntries>;
  let contextSection = "";
  /** The run as delivered from what the results now hold. Synchronous. */
  const build = (): ShapingRun => {
    allocation = allocated ?? allocateEntries();
    const entries = allocation.entries.map(({ slot: _slot, slots: _slots, ...entry }) => entry);
    contextSection = composeShapingSection(entries.map((entry) => ({
      label: entry.label, title: entry.title ?? undefined, id: entry.id, repo: entry.repo, body: entry.body,
    })), multiRepo);
    const routed = routeSkills();
    const section = joinShapingSections(contextSection, routed.section);
    const truncatedShapers = new Set<string>([
      ...allocation.budget.kept.filter((slot) => slot.truncated || slot.item.sourceTruncated).map((slot) => slot.item.group),
      ...allocation.budget.dropped.map((drop) => drop.item.group),
      // A router whose skill was left out for the cap or the budget supplied more than turn one carries.
      ...routed.skills.filter((skill) => skill.state === "dropped").map((skill) => skill.shaper),
      // A shaper that says its reply was cut supplied incomplete context, entries or not. So does
      // one that marked any entry truncated, counted from every validated reply before
      // de-duplication, so a dropped duplicate's truncation is not lost with it.
      ...results.filter(({ result }) => result.truncated || result.entries.some((entry) => entry.truncated))
        .map(({ resolved: shaper }) => shaper.shaper.id),
      // The guidance integration left whole entries out at its per-repository limit.
      ...results.filter(({ result }) => (result.guidance?.record.counts.cut ?? 0) > 0).map(({ resolved: shaper }) => shaper.shaper.id),
    ]);
    const guidanceRecords = guidanceDelivery();
    // The comparison once every stage has settled: its record, and the calls it could not count.
    const comparison = overlapPlan();
    const announcedNames = routed.skills.filter((skill) => skill.state === "announced").map((skill) => skill.name);
    const summary = summariseShaping({
      // A call that answered but could not be counted is degraded, naming why, so the run says so.
      calls: results.map(({ result }, index) => {
        const note = comparison?.degraded.get(index);
        return note && result.record.outcome === "ok" ? { ...result.record, outcome: "degraded" as const, reason: bounded(note) } : result.record;
      }),
      kept: allocation.budget.kept.map((slot) => ({ shaperId: slot.item.group, bytes: slot.bytes, truncated: slot.truncated })),
      truncatedShapers,
      at: startedAt,
      durationMs: Math.round(performance.now() - startedMono),
      multiRepo,
    });
    const overlap = comparison ? deliveredOverlap(comparison, allocation.entries, announcedNames) : null;
    return {
      summary: summary && {
        ...summary, bytes: utf8Length(section), ...(routerApplies ? { skills: routed.skills } : {}),
        ...(overlap ? { overlap } : {}),
        ...(guidanceRecords.length > 0 ? { guidance: guidanceRecords } : {}),
      },
      section,
      entries,
      skills: routed.skills,
      // Before any launch ceiling: what the configuration and the integration allowed.
      totalBytes: configuredTotal,
    };
  };
  // The launch's own delivery boundary lies past this function (a final paste check): the launcher
  // rechecks the run there, and gets it rebuilt without any guidance gone stale meanwhile.
  const withRecheck = (built: ShapingRun): EngineShapingRun => ({
    ...built,
    recheck: () => (withdraw().size === 0 ? null : withRecheck(build())),
  });
  withdraw();
  return withRecheck(build());

  /**
   * Each repository's guidance record once the section is allocated: how many of its entries
   * reached turn one, what the budget left out, and what set the room it had.
   */
  function guidanceDelivery(): GuidanceDeliveryRecord[] {
    return results.flatMap(({ repo, result, resolved: shaper }) => {
      const record = result.guidance?.record;
      if (!record) return [];
      const groupBytes = guidanceGroupBytes(shaper.shaper);
      // The launch sets the room only when its cap is below both the section's and the selector's own.
      const ceilingSource = typeof launchCap === "number" && Number.isFinite(launchCap) && launchCap < Math.min(configuredTotal, groupBytes) ? "launch" as const
        : configuredTotal === GUIDANCE_DISPATCH.sectionBytes && groupBytes === GUIDANCE_DISPATCH.groupBytes ? "integration" as const : "configured" as const;
      const delivered = allocation.entries.filter((entry) => entry.shaperId === shaper.shaper.id && entry.slots.includes(repo.slot)).length;
      // Only what the budget dropped: an entry skipped because another shaper already said the same words is not a cut.
      const left = allocation.budget.dropped.filter((drop) => drop.item.group === shaper.shaper.id && drop.item.slot === repo.slot).length;
      const warnings = [...record.warnings];
      if (left > 0 && warnings.length < GUIDANCE_DISPATCH.warnings) {
        warnings.push({ code: "budget", message: `${left} ${left === 1 ? "entry" : "entries"} did not fit in turn one's room for task context and ${left === 1 ? "was" : "were"} left out whole.` });
      }
      return [{
        ...record, counts: { ...record.counts, delivered }, warnings,
        ceiling: { bytes: Math.min(totalBytes, groupBytes), source: ceilingSource },
      }];
    });
  }

  /**
   * Every router's skills, merged, checked and fitted into what the task context left of the
   * total. The words of each line are Mission Control's; a router supplies only a validated name.
   */
  function routeSkills(): { skills: ShapingSkillSummary[]; section: string } {
    const comparison = overlapPlan();
    // A router's skills as far as the repositories agree: a skill only some of them routed is left
    // out, and so is whatever a repository that could not be counted named. Uncompared calls are whole.
    const routeCalls = results.flatMap((call, index) => {
      if (call.stage !== "route") return [];
      const allowed = comparison?.skills.get(index);
      return [{ ...call, result: { ...call.result, skills: allowed ? call.result.skills.filter((skill) => allowed.has(skill.name)) : call.result.skills } }];
    });
    const replies = routeCalls.map(({ resolved: shaper, repo, result }) => ({ shaper: shaper.shaper.id, repo: repo.name, skills: result.skills }));
    const skills = mergeRoutedSkills(replies);
    const agent = skillAgent(input);
    const ownTaskSkills = new Set(input.repositoryTaskSkillWorktrees ?? []);
    const ownSkillIn = (repo: { path: string | null }) => repo.path !== null && ownTaskSkills.has(repo.path);
    // The worktrees, by slot, whose router named a skill: identity, where a name can be shared.
    const routedSlots = (name: string, keep: (repo: ShapeTaskRepository & { slot: string }) => boolean) => new Set(routeCalls
      .filter((call) => keep(call.repo) && call.result.skills.some((skill) => skill.name === name)).map((call) => call.repo.slot));
    const references = new Map<ShapingSkillSummary, string>();
    for (const skill of skills) {
      if (skill.state !== "announced") continue;
      // D14: a routed skill named for the task's kind answers to the same invocation as a
      // repository's own task skill for that kind, so the repository's own wins where it is in
      // turn one. With no repository left, it is not announced at all.
      if (skill.name === input.context.kind && ownTaskSkills.size > 0) {
        // Per worktree: a second worktree of the same repository, without the skill, keeps it.
        const kept = routeCalls.filter((call) => !ownSkillIn(call.repo) && call.result.skills.some((routed) => routed.name === skill.name));
        skill.repositories = [...new Set(kept.map((call) => call.repo.name))];
        if (skill.repositories.length === 0) {
          Object.assign(skill, { state: "superseded", reason: "The repository's own task skill for this kind is in turn one." });
          continue;
        }
      }
      if (!agent) {
        Object.assign(skill, { state: "unavailable", reason: "No harness was named to invoke it with." });
        continue;
      }
      let resolution: ReturnType<RoutedSkillResolver>;
      try {
        resolution = resolveSkill(agent, skill.name);
      } catch (error) {
        Object.assign(skill, { state: "unavailable", reason: bounded(`The skill could not be checked: ${error instanceof Error ? error.message : String(error)}`) });
        continue;
      }
      if (resolution.catalog && !resolution.ok) {
        Object.assign(skill, { state: "unavailable", reason: bounded(resolution.reason) });
        continue;
      }
      // D15: a catalog skill is checked and named as installed; any other name is taken as given.
      const reference = skillReference(agent, resolution.catalog ? resolution.name : skill.name);
      if (!reference) {
        Object.assign(skill, { state: "unavailable", reason: `${AGENT_IDENTITY[agent].label} cannot invoke a skill by name.` });
        continue;
      }
      skill.verified = resolution.catalog;
      references.set(skill, reference);
    }
    // What the task context left of the total, the reserve included. Lines that do not fit are
    // left out from the end, so the earliest-routed skills are the ones that reach the worker.
    const room = totalBytes - utf8Length(contextSection) - (contextSection ? 2 : 0);
    const announced = skills.filter((skill) => skill.state === "announced");
    const lines = announced.map((skill) => shapingSkillLine({
      reference: references.get(skill)!,
      // Announced skills have a known point: `mergeRoutedSkills` made the others unsupported.
      lifecyclePoint: isShapingLifecyclePoint(skill.lifecyclePoint) ? skill.lifecyclePoint : "during",
      // Only a skill routed for some of a task's worktrees names them, counted by worktree.
      repositories: multiRepo && routedSlots(skill.name, (repo) => skill.name !== input.context.kind || !ownSkillIn(repo)).size < repositories.length
        ? skill.repositories
        : null,
    }));
    let kept = lines.length;
    while (kept > 0 && utf8Length(composeSkillsSection(lines.slice(0, kept))) > room) kept -= 1;
    for (const skill of announced.slice(kept)) {
      Object.assign(skill, { state: "dropped", reason: "It did not fit in the context budget for turn one." });
    }
    return { skills, section: composeSkillsSection(lines.slice(0, kept)) };
  }
}
