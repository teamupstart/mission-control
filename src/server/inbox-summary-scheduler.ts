import { sessionSpendContext, type LlmSpendContext } from "@shared/llm-spend.ts";
import { FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  buildInboxSummaryPrompts,
  INBOX_SUMMARY_MAX_CACHED_GROUPS,
  INBOX_SUMMARY_MAX_CONCURRENCY,
  INBOX_SUMMARY_MAX_WAITING_GROUPS,
  INBOX_SUMMARY_OUTPUT_JSON_SCHEMA,
  INBOX_SUMMARY_QUIET_MS,
  INBOX_SUMMARY_RATE_LIMIT_MS,
  INBOX_SUMMARY_TIMEOUT_MS,
  InboxSummaryModelOutputSchema,
  prepareSummaryInvocation,
  validateExtractiveSummary,
  type InboxReplyGroupSummary,
  type InboxSummaryFallbackReason,
  type PreparedSummaryInvocation,
} from "@shared/inbox/automatic-summaries.ts";
import { isReportVisibleInInbox } from "@shared/inbox/fold.ts";
import { filterVisibleReplies, projectVisibleReplyGroups, voiceReplyGroupKey, type VisibleReplyGroup } from "@shared/inbox/reply-groups.ts";
import { projectReportReplyPairs } from "@shared/inbox/report-pairs.ts";
import type { InboxWrittenDetail } from "@shared/inbox/written-detail.ts";
import type { LlmRunnerId } from "@shared/llm.ts";
import type { ServerEvent } from "@shared/types.ts";
import type { VoiceReplyItem } from "@shared/voice-replies.ts";
import { configuredAgentEnvNames } from "./agent-environment.ts";
import { listAttentionDismissals } from "./attention-dismissals.ts";
import { featureEnabled, onFeatureFlagsChanged } from "./feature-flags/index.ts";
import { currentRunnerProvenance, hasProviderAgentEnvOverride } from "./harness/reply-provider.ts";
import { geminiTransportChoice, liveLlmRunnerAvailable } from "./llm/config.ts";
import { llmRunner } from "./llm/index.ts";
import { runJobStructured } from "./llm/jobs.ts";
import { parseModelReply } from "./llm/structured.ts";
import type { Registry } from "./registry.ts";
import { getUiConfig, onUiConfigChanged } from "./ui-config.ts";
import { unref } from "./util/timers.ts";
import {
  automaticSummariesActive,
  syncSummaryActivationState,
  voiceRepliesEnabled,
  type ReplyManager,
  type ReplySummaryMetadata,
} from "./voice-replies.ts";

// Focused Inbox Phase 5: bounded daemon scheduler for automatic Inbox Reply summaries.
//
// Invariants:
// - Triggers ONLY on newly filed Replies (`replies.onReplyFiled`), never on opening, rendering,
//   restart, settings restore, unmute, or visibility changes.
// - Consumes the exact Phase 4 post-association visible standalone Reply projection before
//   enqueue, before invocation, and on acceptance.
// - Enforces original verified provider + account/endpoint provenance match and proven call
//   isolation on every check; never inherits or reroutes across providers, even on error.
// - Runs extractive validation (`validateExtractiveSummary`) BEFORE any cache write, snapshot,
//   or event emission. Discards the whole candidate on any failure with zero retry.
// - Purely in-memory bounded cache (<= 100 groups, <= 4 KiB each) and content-free diagnostics.

export interface SummarySchedulerTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const REAL_TIMERS: SummarySchedulerTimers = {
  set: (fn, ms) => unref(setTimeout(fn, ms)),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface SummaryRunnerInvocation {
  runner: LlmRunnerId;
  systemPrompt: string;
  prompt: string;
  schema: Record<string, unknown>;
  timeoutMs: number;
  signal: AbortSignal;
  /** Links for the spend record only. The isolated call never sees them. */
  spendContext?: LlmSpendContext;
}

export type SummaryModelExecutor = (
  input: SummaryRunnerInvocation,
) => Promise<{ ok: true; value: unknown } | { ok: false; cause: "transport" | "parse" | "cancelled" }>;

export interface SummaryDiagnosticEvent {
  outcome: "ok" | "fallback" | "aborted";
  reason?: InboxSummaryFallbackReason;
  runner?: LlmRunnerId;
  latencyMs: number;
  at: number;
}

export interface SummaryDiagnosticsSnapshot {
  invocations: number;
  succeeded: number;
  aborted: number;
  cachedGroups: number;
  waitingGroups: number;
  activeJobs: number;
  generation: number;
  fallbackCounts: Partial<Record<InboxSummaryFallbackReason, number>>;
  recent: readonly SummaryDiagnosticEvent[];
}

export interface InboxSummarySchedulerOptions {
  now?: () => number;
  timers?: SummarySchedulerTimers;
  quietMs?: number;
  rateLimitMs?: number;
  timeoutMs?: number;
  maxConcurrency?: number;
  maxWaitingGroups?: number;
  maxCachedGroups?: number;
  env?: () => NodeJS.ProcessEnv;
  /** Override saved agent-environment variable names (defaults to `configuredAgentEnvNames`). */
  agentEnvNames?: () => readonly string[];
  /** Override runner availability check (defaults to `liveLlmRunnerAvailable`). */
  runnerAvailable?: (runner: LlmRunnerId) => boolean;
  /** Override runner isolation capability check (defaults to `llmRunner(runner).isolatedCallSupported === true`). */
  runnerIsolated?: (runner: LlmRunnerId) => boolean;
  /** Override current runner account/endpoint provenance (defaults to `currentRunnerProvenance`). */
  runnerProvenance?: (runner: LlmRunnerId, env: NodeJS.ProcessEnv) => { provenanceKey: string; providerLabel: string };
  /** Override the isolated structured model call (defaults to `runJobStructured("inbox-summary", ...)`). */
  executeModel?: SummaryModelExecutor;
}

interface WaitingEntry {
  groupKey: string;
  sessionId: string;
  dueAt: number;
  timer: unknown;
  enqueuedAt: number;
}

interface ReadyEntry {
  groupKey: string;
  sessionId: string;
}

interface ActiveJob {
  groupKey: string;
  sessionId: string;
  generation: number;
  dedupeKey: string;
  controller: AbortController;
}

interface CachedEntry {
  summary: InboxReplyGroupSummary;
  dedupeKey: string;
  sessionId: string;
  runner: LlmRunnerId;
  provenanceKey: string;
  activeEpoch: number;
}

type GroupEvaluation =
  | {
      kind: "eligible";
      group: VisibleReplyGroup;
      invocation: PreparedSummaryInvocation;
      runner: LlmRunnerId;
      provenanceKey: string;
      activeEpoch: number;
      dedupeKey: string;
    }
  | {
      kind: "fallback";
      groupKey: string;
      reason: InboxSummaryFallbackReason;
      group: VisibleReplyGroup | null;
    };

const MAX_RECENT_DIAGNOSTICS = 32;

async function defaultExecuteModel(
  input: SummaryRunnerInvocation,
): Promise<{ ok: true; value: unknown } | { ok: false; cause: "transport" | "parse" | "cancelled" }> {
  const result = await runJobStructured(
    "inbox-summary",
    input.prompt,
    (raw) => parseModelReply(raw, InboxSummaryModelOutputSchema),
    "Inbox summary",
    {
      runner: input.runner,
      systemPrompt: input.systemPrompt,
      schema: input.schema,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      spendContext: input.spendContext,
      maxAttempts: 1,
      isolated: true,
    },
  );
  if (result.kind === "ok") return { ok: true, value: result.value };
  return { ok: false, cause: result.cause };
}

export class InboxSummaryScheduler {
  private readonly now: () => number;
  private readonly timers: SummarySchedulerTimers;
  private readonly quietMs: number;
  private readonly rateLimitMs: number;
  private readonly timeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly maxWaitingGroups: number;
  private readonly maxCachedGroups: number;
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private readonly getAgentEnvNames: () => readonly string[];
  private readonly runnerAvailable: (runner: LlmRunnerId) => boolean;
  private readonly runnerIsolated: (runner: LlmRunnerId) => boolean;
  private readonly runnerProvenance: (runner: LlmRunnerId, env: NodeJS.ProcessEnv) => { provenanceKey: string; providerLabel: string };
  private readonly executeModel: SummaryModelExecutor;

  private generation = 1;
  private stopped = false;
  private wasActive: boolean;

  private readonly waiting = new Map<string, WaitingEntry>();
  private readonly readyQueue: ReadyEntry[] = [];
  private readonly activeJobs = new Map<string, ActiveJob>();
  private readonly lastInvokedAt = new Map<string, number>();
  private readonly cache = new Map<string, CachedEntry>();
  private readonly lastDedupeAttempt = new Map<string, string>();

  // Bounded content-free diagnostics.
  private invocationCount = 0;
  private succeededCount = 0;
  private abortedCount = 0;
  private readonly fallbackCounts: Partial<Record<InboxSummaryFallbackReason, number>> = {};
  private readonly recentDiagnostics: SummaryDiagnosticEvent[] = [];

  private readonly unsubReplyFiled: () => void;
  private readonly unsubFlags: () => void;
  private readonly unsubUiConfig: () => void;
  private readonly onRegistryEvent: (event: ServerEvent) => void;
  private readonly onSessionReset: (sessionId: string) => void;

  constructor(
    private readonly registry: Registry,
    private readonly replies: Pick<ReplyManager, "onReplyFiled" | "replySummaryMetadata">,
    options: InboxSummarySchedulerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? REAL_TIMERS;
    const envQuiet = Number(process.env.MISSION_INBOX_SUMMARY_QUIET_MS);
    const envRate = Number(process.env.MISSION_INBOX_SUMMARY_RATE_LIMIT_MS);
    this.quietMs = options.quietMs
      ?? (process.env.MISSION_INBOX_SUMMARY_QUIET_MS !== undefined && Number.isFinite(envQuiet) && envQuiet >= 0
        ? envQuiet
        : INBOX_SUMMARY_QUIET_MS);
    this.rateLimitMs = options.rateLimitMs
      ?? (process.env.MISSION_INBOX_SUMMARY_RATE_LIMIT_MS !== undefined && Number.isFinite(envRate) && envRate >= 0
        ? envRate
        : INBOX_SUMMARY_RATE_LIMIT_MS);
    this.timeoutMs = options.timeoutMs ?? INBOX_SUMMARY_TIMEOUT_MS;
    this.maxConcurrency = options.maxConcurrency ?? INBOX_SUMMARY_MAX_CONCURRENCY;
    this.maxWaitingGroups = options.maxWaitingGroups ?? INBOX_SUMMARY_MAX_WAITING_GROUPS;
    this.maxCachedGroups = options.maxCachedGroups ?? INBOX_SUMMARY_MAX_CACHED_GROUPS;
    this.getEnv = options.env ?? (() => process.env);
    this.getAgentEnvNames = options.agentEnvNames ?? configuredAgentEnvNames;
    this.runnerAvailable = options.runnerAvailable ?? liveLlmRunnerAvailable;
    this.runnerIsolated = options.runnerIsolated ?? ((runner) => llmRunner(runner).isolatedCallSupported === true);
    this.runnerProvenance = options.runnerProvenance
      ?? ((runner, env) => currentRunnerProvenance(runner, env, geminiTransportChoice()));
    this.executeModel = options.executeModel ?? defaultExecuteModel;

    this.wasActive = this.isEnabled();
    this.registry.clearInboxReplySummaries(this.generation);

    this.unsubReplyFiled = this.replies.onReplyFiled((reply) => this.handleNewFiling(reply));
    this.unsubFlags = onFeatureFlagsChanged(() => this.handlePolicyOrStateChange());
    this.unsubUiConfig = onUiConfigChanged(() => this.handlePolicyOrStateChange());
    this.onRegistryEvent = (event) => this.handleRegistryEvent(event);
    this.registry.on("event", this.onRegistryEvent);
    this.onSessionReset = (sessionId) => this.invalidateSession(sessionId);
    this.registry.on("session_reset", this.onSessionReset);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubReplyFiled();
    this.unsubFlags();
    this.unsubUiConfig();
    this.registry.off("event", this.onRegistryEvent);
    this.registry.off("session_reset", this.onSessionReset);
    this.abortAndPurgeAll();
  }

  /**
   * Explicitly invalidate any cached/in-flight/waiting summaries for a session (called on
   * `resetSession` and durable `session_remove`). Never infers cleanup from transient `exited`.
   */
  invalidateSession(sessionId: string): void {
    if (!sessionId) return;
    const affectedGroups = new Set<string>();
    for (const [groupKey, entry] of this.cache.entries()) {
      if (entry.sessionId === sessionId) affectedGroups.add(groupKey);
    }
    for (const [groupKey, job] of this.activeJobs.entries()) {
      if (job.sessionId === sessionId) affectedGroups.add(groupKey);
    }
    for (const [groupKey, waiting] of this.waiting.entries()) {
      if (waiting.sessionId === sessionId) affectedGroups.add(groupKey);
    }
    for (const ready of this.readyQueue) {
      if (ready.sessionId === sessionId) affectedGroups.add(ready.groupKey);
    }
    for (const groupKey of affectedGroups) {
      this.invalidateGroup(groupKey);
    }
    this.reconcileAllGroups();
  }

  /** Notify the scheduler when LLM provider/transport config changes (e.g. `PUT /api/llm/config`). */
  onLlmConfigChanged(): void {
    this.reconcileAllGroups();
  }

  /** Bounded, strictly content-free diagnostics snapshot. */
  getDiagnostics(): SummaryDiagnosticsSnapshot {
    return {
      invocations: this.invocationCount,
      succeeded: this.succeededCount,
      aborted: this.abortedCount,
      cachedGroups: this.cache.size,
      waitingGroups: this.waiting.size + this.readyQueue.length,
      activeJobs: this.activeJobs.size,
      generation: this.generation,
      fallbackCounts: { ...this.fallbackCounts },
      recent: [...this.recentDiagnostics],
    };
  }

  /** Current cached AI summary for a group (primarily for tests/inspection). */
  cachedSummary(groupKey: string): InboxReplyGroupSummary | null {
    return this.cache.get(groupKey)?.summary ?? null;
  }

  private isEnabled(): boolean {
    return !this.stopped && voiceRepliesEnabled() && automaticSummariesActive();
  }

  private recordFallback(reason: InboxSummaryFallbackReason, runner?: LlmRunnerId, latencyMs = 0): void {
    this.fallbackCounts[reason] = (this.fallbackCounts[reason] ?? 0) + 1;
    this.pushDiagnostic({ outcome: "fallback", reason, ...(runner ? { runner } : {}), latencyMs, at: this.now() });
  }

  private pushDiagnostic(event: SummaryDiagnosticEvent): void {
    this.recentDiagnostics.push(event);
    if (this.recentDiagnostics.length > MAX_RECENT_DIAGNOSTICS) {
      this.recentDiagnostics.splice(0, this.recentDiagnostics.length - MAX_RECENT_DIAGNOSTICS);
    }
  }

  private handlePolicyOrStateChange(): void {
    if (this.stopped) return;
    const active = this.isEnabled();
    syncSummaryActivationState(this.now());
    if (!active) {
      if (this.wasActive || this.cache.size > 0 || this.activeJobs.size > 0 || this.waiting.size > 0 || this.readyQueue.length > 0) {
        this.wasActive = false;
        this.abortAndPurgeAll();
      }
      return;
    }
    this.wasActive = true;
    // Never backfill on opt-in/re-enable/restore/category change; only reconcile existing state
    // (e.g. invalidate cached summaries if `writtenDetail` or category visibility changed).
    this.reconcileAllGroups();
  }

  private handleRegistryEvent(event: ServerEvent): void {
    if (this.stopped) return;
    switch (event.type) {
      case "session_remove":
        this.invalidateSession(event.id);
        break;
      case "voice_reply_remove":
      case "voice_reply_upsert":
      case "report_upsert":
      case "report_mutes":
      case "reply_mutes":
      case "attention_dismissals_changed":
      case "settings_restored":
        this.reconcileAllGroups();
        break;
      case "settings_config_changed":
        if (event.domain === "ui" || event.domain === "llm") {
          this.handlePolicyOrStateChange();
        }
        break;
      default:
        break;
    }
  }

  private abortAndPurgeAll(): void {
    this.generation += 1;
    for (const entry of this.waiting.values()) this.timers.clear(entry.timer);
    this.waiting.clear();
    this.readyQueue.length = 0;
    for (const job of this.activeJobs.values()) {
      this.abortedCount += 1;
      job.controller.abort();
    }
    this.activeJobs.clear();
    this.cache.clear();
    this.lastDedupeAttempt.clear();
    this.pruneInvocationHistory(this.now());
    this.registry.clearInboxReplySummaries(this.generation);
  }

  private pruneInvocationHistory(now: number, visibleKeys?: ReadonlySet<string>): void {
    for (const [key, at] of this.lastInvokedAt.entries()) {
      if (now - at >= this.rateLimitMs) this.lastInvokedAt.delete(key);
    }
    const maxRateEntries = Math.max(this.maxCachedGroups * 4, 256);
    while (this.lastInvokedAt.size > maxRateEntries) {
      const oldest = this.lastInvokedAt.keys().next().value;
      if (oldest === undefined) break;
      this.lastInvokedAt.delete(oldest);
    }
    if (visibleKeys) {
      for (const key of this.lastDedupeAttempt.keys()) {
        if (!visibleKeys.has(key) && !this.activeJobs.has(key) && !this.waiting.has(key)) {
          this.lastDedupeAttempt.delete(key);
        }
      }
    }
    const maxDedupeEntries = Math.max(this.maxCachedGroups * 2, 256);
    if (this.lastDedupeAttempt.size > maxDedupeEntries) {
      for (const key of this.lastDedupeAttempt.keys()) {
        if (this.lastDedupeAttempt.size <= maxDedupeEntries) break;
        if (!this.cache.has(key) && !this.activeJobs.has(key) && !this.waiting.has(key)) {
          this.lastDedupeAttempt.delete(key);
        }
      }
      while (this.lastDedupeAttempt.size > maxDedupeEntries) {
        const oldest = this.lastDedupeAttempt.keys().next().value;
        if (oldest === undefined) break;
        this.lastDedupeAttempt.delete(oldest);
      }
    }
  }

  private invalidateGroup(groupKey: string, reason?: InboxSummaryFallbackReason): void {
    const waiting = this.waiting.get(groupKey);
    if (waiting) {
      this.timers.clear(waiting.timer);
      this.waiting.delete(groupKey);
    }
    const readyIdx = this.readyQueue.findIndex((entry) => entry.groupKey === groupKey);
    if (readyIdx !== -1) this.readyQueue.splice(readyIdx, 1);

    const active = this.activeJobs.get(groupKey);
    if (active) {
      this.abortedCount += 1;
      active.controller.abort();
      this.activeJobs.delete(groupKey);
    }
    this.cache.delete(groupKey);
    this.lastDedupeAttempt.delete(groupKey);
    this.registry.removeInboxReplySummary(groupKey, this.generation, reason);
  }

  /**
   * Compute the EXACT Phase 4 post-association visible standalone Reply groups using the same
   * visibility filters as `foldAttention`, `inbox-figures.ts`, and the dashboard.
   */
  private projectStandaloneGroups(): {
    groupsByKey: Map<string, VisibleReplyGroup>;
    detail: InboxWrittenDetail;
  } | null {
    if (!featureEnabled(FOCUSED_INBOX_FLAG_ID) || !voiceRepliesEnabled()) return null;
    let ui: ReturnType<typeof getUiConfig>;
    try {
      ui = getUiConfig(false);
    } catch {
      return null;
    }
    const titleBar = featureEnabled(INBOX_TITLE_BAR_FLAG_ID);
    const categories = titleBar ? ui.inbox.categories : undefined;
    let dismissed: ReadonlyMap<string, string>;
    try {
      dismissed = new Map(listAttentionDismissals().map((entry) => [entry.itemId, entry.occurrence]));
    } catch {
      // Fail closed during uncertain dismissal visibility.
      return null;
    }
    const mutedReportAuthors = new Set(this.registry.listReportMutes().map((m) => m.authorKey));
    const mutedReplySpeakers = new Set(this.registry.listReplyMutes().map((m) => m.sourceKey));
    const visibleReports = this.registry.reportsToRead().filter((report) =>
      isReportVisibleInInbox(report, {
        categories,
        inboxRules: titleBar,
        mutedAuthors: mutedReportAuthors,
        dismissed,
        reportsInInbox: ui.alerts.reportsInInbox,
      }),
    );
    const visibleReplies = filterVisibleReplies({
      voiceReplies: this.registry.voiceRepliesNow(),
      mutedReplySpeakers,
      categories,
    });
    const { pairedReplyIds } = projectReportReplyPairs({ visibleReports, visibleReplies });
    const groups = projectVisibleReplyGroups({
      voiceReplies: visibleReplies,
      mutedReplySpeakers,
      categories,
      pairedReplyIds,
    });
    return {
      groupsByKey: new Map(groups.map((g) => [g.groupKey, g])),
      detail: ui.inbox.writtenDetail,
    };
  }

  private evaluateGroup(groupKey: string): GroupEvaluation {
    if (!this.isEnabled()) {
      return { kind: "fallback", groupKey, reason: "disabled", group: null };
    }
    const projection = this.projectStandaloneGroups();
    if (!projection) {
      return { kind: "fallback", groupKey, reason: "disabled", group: null };
    }
    const group = projection.groupsByKey.get(groupKey) ?? null;
    if (!group || !group.verifiedConversation || group.replies.length < 2) {
      return { kind: "fallback", groupKey, reason: "too-few", group };
    }

    const activation = syncSummaryActivationState(this.now());
    if (!activation.recordingActive || activation.activeEpoch < 1) {
      return { kind: "fallback", groupKey, reason: "disabled", group };
    }

    const metaMap = this.replies.replySummaryMetadata(group.replies.map((r) => r.id));
    const eligibleReplies: VoiceReplyItem[] = [];
    const eligibleMeta: ReplySummaryMetadata[] = [];
    let hasPreActivation = false;

    for (const reply of group.replies) {
      const meta = metaMap.get(reply.id);
      if (meta && meta.summaryEpoch === activation.activeEpoch) {
        eligibleReplies.push(reply);
        eligibleMeta.push(meta);
      } else {
        hasPreActivation = true;
      }
    }

    if (eligibleReplies.length < 2) {
      return { kind: "fallback", groupKey, reason: hasPreActivation ? "pre-activation" : "too-few", group };
    }

    // Verify original provider & account/endpoint provenance across EVERY eligible Reply.
    let sharedRunner: LlmRunnerId | null = null;
    let sharedProvenance: string | null = null;
    for (const meta of eligibleMeta) {
      if (!meta.providerRunner || !meta.providerProvenance) {
        return { kind: "fallback", groupKey, reason: "unverified-provider", group };
      }
      if (sharedRunner === null) {
        sharedRunner = meta.providerRunner;
        sharedProvenance = meta.providerProvenance;
      } else if (sharedRunner !== meta.providerRunner || sharedProvenance !== meta.providerProvenance) {
        return { kind: "fallback", groupKey, reason: "mixed-providers", group };
      }
    }

    if (!sharedRunner || !sharedProvenance) {
      return { kind: "fallback", groupKey, reason: "unverified-provider", group };
    }
    if (!this.runnerAvailable(sharedRunner)) {
      return { kind: "fallback", groupKey, reason: "provider-unavailable", group };
    }
    if (hasProviderAgentEnvOverride(sharedRunner, this.getAgentEnvNames())) {
      return { kind: "fallback", groupKey, reason: "unverified-provider", group };
    }
    const liveScope = this.runnerProvenance(sharedRunner, this.getEnv());
    if (liveScope.provenanceKey !== sharedProvenance) {
      return { kind: "fallback", groupKey, reason: "unverified-provider", group };
    }
    if (!this.runnerIsolated(sharedRunner)) {
      return { kind: "fallback", groupKey, reason: "isolation-unproven", group };
    }

    const prepared = prepareSummaryInvocation({
      groupKey: group.groupKey,
      snapshotToken: group.snapshotToken,
      detail: projection.detail,
      providerLabel: liveScope.providerLabel,
      fullGroupReplies: group.replies,
      eligibleReplyIds: new Set(eligibleReplies.map((r) => r.id)),
    });
    if (!prepared.ok) {
      return { kind: "fallback", groupKey, reason: prepared.reason, group };
    }

    const dedupeKey = JSON.stringify([
      group.groupKey,
      group.snapshotToken,
      projection.detail,
      sharedRunner,
      sharedProvenance,
      activation.activeEpoch,
    ]);

    return {
      kind: "eligible",
      group,
      invocation: prepared.invocation,
      runner: sharedRunner,
      provenanceKey: sharedProvenance,
      activeEpoch: activation.activeEpoch,
      dedupeKey,
    };
  }

  /** Triggered ONLY on a fresh eligible Reply filing. */
  private handleNewFiling(reply: VoiceReplyItem): void {
    if (!this.isEnabled()) return;
    const groupKey = voiceReplyGroupKey(reply);
    const evaluation = this.evaluateGroup(groupKey);
    if (evaluation.kind === "fallback") {
      // Clear any stale cached AI summary for this group and record the safe fallback reason.
      this.invalidateGroup(groupKey, evaluation.group && evaluation.group.replies.length >= 2 ? evaluation.reason : undefined);
      if (evaluation.group && evaluation.group.replies.length >= 2) {
        this.recordFallback(evaluation.reason);
      }
      return;
    }

    // Already cached or already attempted for this exact membership/provider/detail revision.
    const cached = this.cache.get(groupKey);
    if (cached && cached.dedupeKey === evaluation.dedupeKey) return;
    const active = this.activeJobs.get(groupKey);
    if (active && active.dedupeKey === evaluation.dedupeKey) return;

    // Coalesce: if membership changed while an older job or cache existed, invalidate the stale
    // AI output immediately and keep the local preview until the new batch settles.
    if (cached) {
      this.cache.delete(groupKey);
      this.registry.removeInboxReplySummary(groupKey, this.generation, "pending");
    }
    if (active) {
      this.abortedCount += 1;
      active.controller.abort();
      this.activeJobs.delete(groupKey);
    }

    this.scheduleQuietGroup(groupKey, evaluation.group.sessionId);
  }

  private scheduleQuietGroup(groupKey: string, sessionId: string): void {
    const existing = this.waiting.get(groupKey);
    if (existing) {
      this.timers.clear(existing.timer);
      this.waiting.delete(groupKey);
    }
    const readyIdx = this.readyQueue.findIndex((entry) => entry.groupKey === groupKey);
    if (readyIdx !== -1) this.readyQueue.splice(readyIdx, 1);

    // Bound waiting queue to 32 groups (evict oldest waiting group if full).
    while (this.waiting.size + this.readyQueue.length >= this.maxWaitingGroups) {
      const oldestKey = this.waiting.keys().next().value ?? this.readyQueue.shift()?.groupKey;
      if (oldestKey === undefined) break;
      const dropped = this.waiting.get(oldestKey);
      if (dropped) {
        this.timers.clear(dropped.timer);
        this.waiting.delete(oldestKey);
      }
      this.registry.removeInboxReplySummary(oldestKey, this.generation, "budget-exceeded");
      this.recordFallback("budget-exceeded");
    }

    const now = this.now();
    const lastRan = this.lastInvokedAt.get(groupKey);
    const rateDue = lastRan !== undefined ? lastRan + this.rateLimitMs : now;
    const dueAt = Math.max(now + this.quietMs, rateDue);
    const delayMs = Math.max(0, dueAt - now);

    const timer = this.timers.set(() => {
      this.waiting.delete(groupKey);
      if (this.stopped || !this.isEnabled()) return;
      if (!this.readyQueue.some((entry) => entry.groupKey === groupKey)) {
        this.readyQueue.push({ groupKey, sessionId });
      }
      this.drainReadyQueue();
    }, delayMs);

    this.waiting.set(groupKey, { groupKey, sessionId, dueAt, timer, enqueuedAt: now });
    // Indicate pending status without displaying any unverified AI text.
    if (!this.cache.has(groupKey)) {
      this.registry.removeInboxReplySummary(groupKey, this.generation, "pending");
    }
  }

  private drainReadyQueue(): void {
    while (!this.stopped && this.isEnabled() && this.activeJobs.size < this.maxConcurrency && this.readyQueue.length > 0) {
      const next = this.readyQueue.shift()!;
      if (this.activeJobs.has(next.groupKey)) continue;
      void this.runGroup(next.groupKey);
    }
  }

  private async runGroup(groupKey: string): Promise<void> {
    const startGeneration = this.generation;
    const evaluation = this.evaluateGroup(groupKey);
    if (evaluation.kind === "fallback") {
      this.invalidateGroup(groupKey, evaluation.group && evaluation.group.replies.length >= 2 ? evaluation.reason : undefined);
      if (evaluation.group && evaluation.group.replies.length >= 2) {
        this.recordFallback(evaluation.reason);
      }
      return;
    }

    // Deduplicate identical membership across windows or repeated triggers.
    if (
      this.cache.get(groupKey)?.dedupeKey === evaluation.dedupeKey
      || this.lastDedupeAttempt.get(groupKey) === evaluation.dedupeKey
    ) {
      return;
    }

    // Enforce per-conversation rate limit (at most 1 invocation per minute).
    const now = this.now();
    const lastRan = this.lastInvokedAt.get(groupKey);
    if (lastRan !== undefined && now - lastRan < this.rateLimitMs) {
      this.scheduleQuietGroup(groupKey, evaluation.group.sessionId);
      return;
    }

    this.pruneInvocationHistory(now);
    this.lastInvokedAt.delete(groupKey);
    this.lastInvokedAt.set(groupKey, now);
    this.lastDedupeAttempt.delete(groupKey);
    this.lastDedupeAttempt.set(groupKey, evaluation.dedupeKey);

    const controller = new AbortController();
    const job: ActiveJob = {
      groupKey,
      sessionId: evaluation.group.sessionId,
      generation: startGeneration,
      dedupeKey: evaluation.dedupeKey,
      controller,
    };
    this.activeJobs.set(groupKey, job);
    this.invocationCount += 1;

    const { systemPrompt, prompt } = buildInboxSummaryPrompts(evaluation.invocation);
    const session = this.registry.getSession(evaluation.group.sessionId);
    let outcome: { ok: true; value: unknown } | { ok: false; cause: "transport" | "parse" | "cancelled" };
    try {
      outcome = await this.executeModel({
        runner: evaluation.runner,
        systemPrompt,
        prompt,
        schema: INBOX_SUMMARY_OUTPUT_JSON_SCHEMA,
        timeoutMs: this.timeoutMs,
        signal: controller.signal,
        ...(session ? { spendContext: sessionSpendContext(session) } : {}),
      });
    } catch {
      outcome = { ok: false, cause: controller.signal.aborted ? "cancelled" : "transport" };
    } finally {
      if (this.activeJobs.get(groupKey) === job) {
        this.activeJobs.delete(groupKey);
      }
    }

    const latencyMs = Math.max(0, this.now() - now);

    if (this.stopped || controller.signal.aborted || this.generation !== startGeneration || !this.isEnabled()) {
      this.pushDiagnostic({ outcome: "aborted", runner: evaluation.runner, latencyMs, at: this.now() });
      this.drainReadyQueue();
      return;
    }

    if (!outcome.ok) {
      const reason: InboxSummaryFallbackReason = outcome.cause === "parse" ? "validation-rejected" : "model-failed";
      this.cache.delete(groupKey);
      this.registry.removeInboxReplySummary(groupKey, this.generation, reason);
      this.recordFallback(reason, evaluation.runner, latencyMs);
      this.drainReadyQueue();
      return;
    }

    // Re-evaluate live projection, pairing, and provenance across the async call boundary so a
    // candidate produced for stale membership or a rotated provider is never cached or published.
    const currentEval = this.evaluateGroup(groupKey);
    if (
      currentEval.kind !== "eligible"
      || currentEval.dedupeKey !== evaluation.dedupeKey
      || currentEval.runner !== evaluation.runner
      || currentEval.provenanceKey !== evaluation.provenanceKey
      || currentEval.activeEpoch !== evaluation.activeEpoch
    ) {
      const reason: InboxSummaryFallbackReason = currentEval.kind === "fallback" ? currentEval.reason : "validation-rejected";
      this.cache.delete(groupKey);
      this.registry.removeInboxReplySummary(groupKey, this.generation, currentEval.kind === "fallback" && (!currentEval.group || currentEval.group.replies.length < 2) ? undefined : reason);
      this.recordFallback(reason, evaluation.runner, latencyMs);
      this.drainReadyQueue();
      return;
    }

    const validated = validateExtractiveSummary({
      invocation: evaluation.invocation,
      currentEligibleReplies: currentEval.invocation.sources.map((s) => s.reply),
      currentSnapshotToken: currentEval.group.snapshotToken,
      currentDetail: currentEval.invocation.detail,
      candidate: outcome.value,
      generation: this.generation,
      now: this.now(),
    });

    if (!validated.ok) {
      this.cache.delete(groupKey);
      this.registry.removeInboxReplySummary(groupKey, this.generation, validated.reason);
      this.recordFallback(validated.reason, evaluation.runner, latencyMs);
      this.drainReadyQueue();
      return;
    }

    // Enforce bounded in-memory cache (at most 100 groups).
    if (!this.cache.has(groupKey) && this.cache.size >= this.maxCachedGroups) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
        this.registry.removeInboxReplySummary(oldest, this.generation);
      }
    }

    this.cache.set(groupKey, {
      summary: validated.summary,
      dedupeKey: evaluation.dedupeKey,
      sessionId: evaluation.group.sessionId,
      runner: evaluation.runner,
      provenanceKey: evaluation.provenanceKey,
      activeEpoch: evaluation.activeEpoch,
    });
    this.succeededCount += 1;
    this.pushDiagnostic({ outcome: "ok", runner: evaluation.runner, latencyMs, at: this.now() });
    this.registry.upsertInboxReplySummary(validated.summary);
    this.drainReadyQueue();
  }

  /**
   * Revalidate every cached, active, and waiting group against current visibility, pairing,
   * membership, provider provenance, isolation, and detail. Invalidates stale state immediately
   * without ever triggering retroactive calls.
   */
  private reconcileAllGroups(): void {
    if (!this.isEnabled()) {
      if (this.wasActive || this.cache.size > 0 || this.activeJobs.size > 0 || this.waiting.size > 0 || this.readyQueue.length > 0) {
        this.wasActive = false;
        this.abortAndPurgeAll();
      }
      return;
    }
    const keys = new Set<string>([
      ...this.cache.keys(),
      ...this.activeJobs.keys(),
      ...this.waiting.keys(),
      ...this.readyQueue.map((entry) => entry.groupKey),
    ]);
    for (const groupKey of keys) {
      const evaluation = this.evaluateGroup(groupKey);
      if (evaluation.kind === "fallback") {
        this.invalidateGroup(
          groupKey,
          evaluation.group && evaluation.group.replies.length >= 2 ? evaluation.reason : undefined,
        );
        continue;
      }
      const cached = this.cache.get(groupKey);
      if (cached && cached.dedupeKey !== evaluation.dedupeKey) {
        this.cache.delete(groupKey);
        this.registry.removeInboxReplySummary(groupKey, this.generation);
      }
      const active = this.activeJobs.get(groupKey);
      if (active && active.dedupeKey !== evaluation.dedupeKey) {
        this.abortedCount += 1;
        active.controller.abort();
        this.activeJobs.delete(groupKey);
      }
    }
    const projection = this.projectStandaloneGroups();
    this.pruneInvocationHistory(
      this.now(),
      projection ? new Set(projection.groupsByKey.keys()) : new Set<string>(),
    );
  }
}
