import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test, { after, type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FollowUpTaskPort } from "../src/server/follow-ups.ts";
import { FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import {
  buildReplyGroupLocalSummary,
  chunkReplyBatch,
  foldAttention,
  foldWhileDismissalsUnknown,
  inboxFigures,
  projectVisibleReplyGroups,
  replyBatchSnapshotToken,
  voiceReplyGroupCardKey,
  voiceReplyGroupKey,
} from "../src/shared/inbox/index.ts";
import { UI_CONFIG_DEFAULTS } from "../src/shared/protocol.ts";
import { VOICE_REPLY_READ_BATCH_LIMIT, type VoiceReplyItem } from "../src/shared/voice-replies.ts";
import { InboxMark } from "../src/web/components/InboxMark.tsx";
import { ReplyCard, ReplyGroupCard, type InboxReplyControls } from "../src/web/components/ReplyCard.tsx";
import { Topbar } from "../src/web/components/Topbar.tsx";
import {
  cachedReplyGroupSummary,
  clearReplyGroupSummaryCache,
  deepLinkReplyUnavailable,
  entryHoldsReply,
  extractReplyDeepLinkId,
  inboxSplitEntries,
  inboxSplitTabCounts,
  initialSplitKey,
  retainSelectedReplyIds,
  settleEmptyCloseHold,
  startEmptyCloseHold,
} from "../src/web/lib/inbox-split.ts";
import { inboxMarkName, inboxMarkTooltip } from "../src/web/lib/inbox-title-bar.ts";
import { canRetryRemainingReplies, markReplyGroupRead, replyBatchFailureText, type ReplyBatchOutcome } from "../src/web/lib/reply-batch.ts";
import { DEFAULT_TOPBAR_LAYOUT } from "../src/web/lib/topbar-items.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { mkReport } from "./helpers/report-fixture.ts";
import { mkSession, mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-focused-inbox-phase3-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const {
  closeDb,
  openDb,
  createPendingTurn,
  claimNextPendingTurn,
  retireDeliveredPendingTurnKey,
} = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setUiConfig } = await import("../src/server/ui-config.ts");
const { ReplyManager } = await import("../src/server/voice-replies.ts");
const { registerVoiceReplyRoutes } = await import("../src/server/voice-replies-routes.ts");
const { computeInboxFigures } = await import("../src/server/inbox-figures.ts");
const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
const { bindWrittenReply, stageWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
const { Hono } = await import("hono");

const T0 = 1_800_000_000_000;

function mkReply(over: Partial<VoiceReplyItem> & { id: string }): VoiceReplyItem {
  return {
    sessionId: "sdk:finch",
    taskId: null,
    repository: "/repo",
    author: { key: "session:sdk:finch", name: "Finch", residentProfileId: null },
    voiceId: "supertonic-3/F1",
    channel: "voice",
    text: "Default reply text.",
    truncated: false,
    playable: true,
    filedAt: T0,
    followUpTaskId: null,
    conversationKey: "conv:11111111111111111111111111111111",
    ...over,
  };
}

function enableFlags(t: TestContext, flags: Record<string, boolean>) {
  const prev: Array<[string, boolean]> = [];
  for (const [id, enabled] of Object.entries(flags)) {
    const res = applyFeatureFlagIntent({ kind: "flag", id: id as never, enabled });
    assert.ok(res.ok, `set flag ${id}=${enabled}`);
    prev.push([id, !enabled]);
  }
  t.after(() => {
    for (const [id] of prev.reverse()) {
      applyFeatureFlagIntent({ kind: "flag", id: id as never, enabled: false });
    }
    setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox });
    openDb().exec("DELETE FROM voice_replies; DELETE FROM reply_mutes; DELETE FROM reports; DELETE FROM operator_request_deliveries; DELETE FROM pending_turns; DELETE FROM session_runtime_transfers;");
  });
}

// ---- 1. Pure projection, filtering, grouping, ordering, and count parity ----

test("projectVisibleReplyGroups filters before grouping, combines verified conversations only, isolates uncertain history, and sorts deterministically", () => {
  const convA = "conv:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const convB = "conv:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const r1 = mkReply({ id: "req-2", filedAt: T0 + 1000, conversationKey: convA, text: "Found the failure." });
  const r2 = mkReply({ id: "req-1", filedAt: T0 + 1000, conversationKey: convA, text: "Started investigating." });
  const r3 = mkReply({ id: "req-3", filedAt: T0 + 2000, conversationKey: convA, text: "CI passed, review https://github.com/org/repo/pull/42" });
  const rUncertain1 = mkReply({ id: "req-legacy-1", filedAt: T0 + 500, conversationKey: "req:legacy1", text: "Legacy update one." });
  const rUncertain2 = mkReply({ id: "req-legacy-2", filedAt: T0 + 600, conversationKey: undefined, text: "Legacy update two." });
  const rOtherConv = mkReply({ id: "req-other", filedAt: T0 + 1500, sessionId: "sdk:finch-2", author: { key: "session:sdk:finch-2", name: "Finch", residentProfileId: null }, conversationKey: convB, text: "Second Finch agent." });
  const rMuted = mkReply({ id: "req-muted", filedAt: T0 + 100, author: { key: "session:sdk:muted", name: "Muted", residentProfileId: null }, conversationKey: "conv:cccccccccccccccccccccccccccccccc" });
  const rPaired = mkReply({ id: "req-paired", filedAt: T0 + 200, conversationKey: convA, text: "Paired with report." });
  const rExpired = mkReply({ id: "req-expired", filedAt: T0 - 10_000, conversationKey: convA, text: "Expired." });

  const groups = projectVisibleReplyGroups({
    voiceReplies: [r1, r2, r3, r1, rUncertain1, rUncertain2, rOtherConv, rMuted, rPaired, rExpired],
    mutedReplySpeakers: new Set(["session:sdk:muted"]),
    pairedReplyIds: new Set(["req-paired"]),
    replyExpiresBefore: T0,
  });

  // Order by oldest unread: legacy-1 (500), legacy-2 (600), convA (1000), convB (1500)
  assert.deepEqual(groups.map(g => g.groupKey), ["reply:req-legacy-1", "reply:req-legacy-2", convA, convB]);
  const convAGroup = groups[2]!;
  // Filing order with ID tie-break: req-1 (1000), req-2 (1000), req-3 (2000)
  assert.deepEqual(convAGroup.replies.map(r => r.id), ["req-1", "req-2", "req-3"]);
  assert.equal(convAGroup.cardKey, voiceReplyGroupCardKey(convA));
  assert.ok(!convAGroup.replies.some(r => r.id === convAGroup.cardKey), "card key is distinct from source IDs");
  assert.equal(convAGroup.verifiedConversation, true);
  assert.equal(groups[0]!.verifiedConversation, false, "uncertain req: key stays isolated");
  assert.equal(groups[1]!.verifiedConversation, false, "missing conversationKey stays isolated");

  // Category opt-out removes all groups cleanly before partitioning.
  assert.deepEqual(
    projectVisibleReplyGroups({ voiceReplies: [r1, r2], categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, replies: false } }),
    [],
  );
});

test("foldAttention, inboxFigures, foldWhileDismissalsUnknown, computeInboxFigures, and inboxSplitEntries agree on grouped count parity and rollback", () => {
  const convA = "conv:1234567890abcdef1234567890abcdef";
  const replies = [
    mkReply({ id: "r1", filedAt: T0 + 1000, conversationKey: convA, text: "Found the failure." }),
    mkReply({ id: "r2", filedAt: T0 + 2000, conversationKey: convA, text: "Fixed the parser." }),
    mkReply({ id: "r3", filedAt: T0 + 3000, conversationKey: convA, text: "CI passed, review the pull request.", deliveryReason: "playback-failed" }),
  ];
  const reports = [mkReport({ id: "rep-1", title: "Audit ready" })];
  const asking = mkSession({ id: "s-ask", name: "Asking", state: "awaiting_input", pendingReviews: 1 });
  const reviews = [{
    id: "q-1", sessionId: "s-ask", kind: "input" as const, title: "Which release?",
    body: "Which release should ship?", status: "pending" as const, response: null, createdAt: T0, resolvedAt: null,
  }];

  // Focused Inbox ON: 3 originals in 1 conversation count ONCE + 1 Report = 2 to read; asks stay 1.
  const focusedFold = foldAttention({
    sessions: [asking],
    reviews,
    ensembles: [],
    reports,
    voiceReplies: replies,
    focusedInbox: true,
    inboxRules: true,
  });
  assert.equal(focusedFold.toRead, 2);
  assert.equal(focusedFold.total, 1);
  assert.equal(inboxFigures(focusedFold).unreadReports, 2);
  assert.equal(inboxFigures(focusedFold).asks, 1);

  const splitFocused = inboxSplitEntries(focusedFold, [], null, { focusedInbox: true, writtenDetail: "concise" });
  assert.deepEqual(inboxSplitTabCounts(splitFocused), { all: 3, answer: 1, read: 2, snoozed: 0 });
  const groupedEntry = splitFocused.find(e => e.type === "item" && e.item.kind === "voice_replies")!;
  assert.equal(groupedEntry.key, voiceReplyGroupCardKey(convA));
  assert.equal(entryHoldsReply(groupedEntry, "r2"), true);
  assert.equal(initialSplitKey(splitFocused, null, null, { focusEntryKey: "voice-reply:r2" }), groupedEntry.key);
  assert.equal(extractReplyDeepLinkId("voice-reply:r2"), "r2");

  // Partial dismissal hydration (`foldWhileDismissalsUnknown`): Replies still count once under focusedInbox.
  const heldFold = foldWhileDismissalsUnknown(reports, [asking], undefined, {
    inboxRules: true,
    focusedInbox: true,
    voiceReplies: replies,
  });
  assert.equal(heldFold.toRead, 1, "reports held while dismissals unknown, grouped Replies count once");

  // Daemon headless figures agree identically.
  const daemonFigures = computeInboxFigures({
    sessions: [asking],
    tasks: [],
    reviews,
    ensembles: [],
    residentRuns: [],
    workflowRuns: [],
    pipelineRuns: [],
    pipelineCommissions: [],
    reports,
    voiceReplies: replies,
    ui: UI_CONFIG_DEFAULTS,
    focusedInbox: true,
    readDismissals: () => [],
    readSnoozes: () => [],
    now: T0 + 5000,
  });
  assert.equal(daemonFigures.unreadReports, 2);
  assert.equal(daemonFigures.asks, 1);

  // Preview OFF rollback: 3 Replies count individually (3 + 1 = 4) and flatten into 3 entries.
  const legacyFold = foldAttention({
    sessions: [asking],
    reviews,
    ensembles: [],
    reports,
    voiceReplies: replies,
    focusedInbox: false,
    inboxRules: true,
  });
  assert.equal(legacyFold.toRead, 4);
  assert.equal(inboxFigures(legacyFold).unreadReports, 4);
  const splitLegacy = inboxSplitEntries(legacyFold, [], null, { focusedInbox: false });
  assert.equal(inboxSplitTabCounts(splitLegacy).read, 4);
});

// ---- 2. Local summary, conflicting statements, caveats, cache invalidation, and human labels ----

test("buildReplyGroupLocalSummary leads with latest, preserves earlier sequence, caveats, delivery reasons, references, and never manufactures resolution on conflicts", () => {
  const replies = [
    mkReply({
      id: "r1",
      filedAt: T0 + 1000,
      text: "Blocked on schema migration in src/server/db.ts. Integration tests failed.",
      deliveryReason: "held-during-call",
    }),
    mkReply({
      id: "r2",
      filedAt: T0 + 2000,
      text: "Fixed the parser. Review https://github.com/org/repo/pull/99 when ready. Note: nightly job is still skipped.",
      deliveryReason: "playback-failed",
      truncated: true,
    }),
  ];
  const concise = buildReplyGroupLocalSummary(replies, "concise", false);
  assert.equal(concise.count, 2);
  assert.equal(concise.latest.reply.id, "r2");
  assert.equal(concise.earlier.length, 1);
  assert.equal(concise.earlier[0]!.reply.id, "r1");
  assert.equal(concise.hasConflictingStatements, true);
  assert.ok(concise.conflictNote && !/has been resolved|is resolved/i.test(concise.conflictNote), "never manufactures resolution");
  assert.ok(concise.caveats.some(c => c.replyId === "r1" && c.kind === "unresolved"));
  assert.ok(concise.caveats.some(c => c.replyId === "r1" && c.kind === "delivery-reason" && /Held during a call/.test(c.text)));
  assert.ok(concise.caveats.some(c => c.replyId === "r2" && c.kind === "delivery-reason" && /playback failed/.test(c.text)));
  assert.ok(concise.caveats.some(c => c.replyId === "r2" && c.kind === "truncated"));
  assert.ok(concise.references.some(ref => ref.kind === "url" && ref.href === "https://github.com/org/repo/pull/99"));
  assert.ok(concise.references.some(ref => ref.kind === "path" && ref.label === "src/server/db.ts"));

  // Cache invalidates when a member vanishes during composition.
  clearReplyGroupSummaryCache();
  const groupKey = voiceReplyGroupKey(replies[0]!);
  const tok2 = replyBatchSnapshotToken(groupKey, replies);
  const cached2 = cachedReplyGroupSummary(groupKey, tok2, replies, "concise", false);
  assert.equal(cached2.count, 2);
  const subset = [replies[0]!];
  const tok1 = replyBatchSnapshotToken(groupKey, subset);
  assert.notEqual(tok1, tok2);
  const cached1 = cachedReplyGroupSummary(groupKey, tok1, subset, "concise", false);
  assert.equal(cached1.count, 1);
  assert.equal(cached1.latest.reply.id, "r1");
});

test("title bar accessible names, tooltips, and legacy Topbar use 'items to read' under focusedInbox and preserve legacy labels when off", () => {
  const figs = { asks: 0, blocking: 0, stillWorking: 0, unreadReports: 1, snoozed: 0 };
  const figs2 = { ...figs, unreadReports: 2 };
  assert.equal(inboxMarkName(figs, false, 0, { focusedInbox: true }), "Inbox, 0 to answer, 1 item to read");
  assert.equal(inboxMarkName(figs2, false, 0, { focusedInbox: true }), "Inbox, 0 to answer, 2 items to read");
  assert.equal(inboxMarkName(figs2, false, 0, { focusedInbox: false }), "Inbox, 0 to answer, 2 unread reports");
  assert.match(inboxMarkTooltip(figs2, false, "I", 0, { focusedInbox: true }), /2 items to read/);
  assert.match(inboxMarkTooltip(figs2, false, "I", 0, { focusedInbox: false }), /2 unread reports/);

  const markFocused = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } } },
      createElement(InboxMark, { figures: figs2, held: false, chord: "I", onOpen: () => {} })),
  );
  assert.match(markFocused, /aria-label="Inbox, 0 to answer, 2 items to read"/);

  const legacyBar = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } } },
      createElement(Topbar, {
        page: "fleet",
        onNavigatePage: () => {},
        filter: "",
        onFilterChange: () => {},
        layout: DEFAULT_TOPBAR_LAYOUT,
        connected: true,
        keepAwake: null,
        sessions: 1,
        attention: 0,
        working: 0,
        inbox: 0,
        snoozed: 0,
        toRead: 2,
        onOpenInbox: () => {},
        fleetCost: null,
        costView: "usd",
        onOpenCostSettings: () => {},
        scheduleAttentionCount: 0,
        onOpenMissions: () => {},
        foreman: { config: { enabled: false }, status: "off" } as never,
        onOpenModels: () => {},
        onOpenForemanSettings: () => {},
        onOpenDispatch: () => {},
        onOpenFeedback: () => {},
        gearDot: null,
        gearPhrase: null,
        onGear: () => {},
        alertSettings: {} as never,
        updateAlerts: () => {},
        away: null,
        setAway: async () => {},
        buffered: null,
      })),
  );
  assert.match(legacyBar, /2 items waiting to be read\. Open the inbox/);
});

test("ReplyGroupCard renders compact single ReplyCard for 1 item, and accessible non-default group controls for N items", () => {
  const refused = async () => null;
  const controls: InboxReplyControls = {
    targetFor: () => ({ kind: "live", sessionId: "sdk:finch" }),
    onReply: refused,
    onFollowUp: refused,
    onMarkRead: refused,
    onMarkGroupRead: async () => ({ ok: true, clearedCount: 2, totalCaptured: 2, remaining: [], error: null }),
    onPlay: refused,
    onMute: refused,
    playing: () => null,
    voiceRevision: null,
    playUnavailable: refused,
    liveSessionIds: new Set(["sdk:finch"]),
    onOpenSession: () => {},
  };
  const r1 = mkReply({ id: "r1", filedAt: T0 + 1000, text: "Found the parser bug." });
  const r2 = mkReply({ id: "r2", filedAt: T0 + 2000, text: "Fixed the parser and ran CI." });

  // Single reply uses compact Phase 1 ReplyCard with dialogDefault on Mark read.
  const singleHtml = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } } },
      createElement(ReplyGroupCard, { groupKey: voiceReplyGroupKey(r1), replies: [r1], controls })),
  );
  assert.match(singleHtml, /data-dialog-default="true"[^>]*data-inbox-action="mark-read"/);
  assert.match(singleHtml, /data-inbox-action="open-conversation"/);

  // Multi-reply group: Show 2 originals, Mark 2 read (the card's one Cmd+Enter default, NO data-voice-kind), live region present.
  const groupHtml = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } } },
      createElement(ReplyGroupCard, { groupKey: voiceReplyGroupKey(r1), replies: [r1, r2], controls })),
  );
  assert.match(groupHtml, />Show 2 originals<\/button>/);
  assert.match(groupHtml, />Mark 2 read<\/button>/);
  assert.match(groupHtml, /aria-live="polite"/);
  assert.equal(groupHtml.match(/data-dialog-default="keep-open"/g)?.length, 1, "the multi-reply summary has exactly one Cmd+Enter default");
  assert.match(groupHtml, /data-dialog-default="keep-open"[^>]*data-inbox-action="mark-group-read"/, "and it is Mark N read, by the operator's decision");
  assert.doesNotMatch(groupHtml, /data-voice-kind="reply"/, "multi-reply summary never exposes ambiguous singular voice target");

  // Deep-linked original auto-expands and promotes ONLY that original to the active ReplyCard.
  const deepLinkedHtml = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } } },
      createElement(ReplyGroupCard, { groupKey: voiceReplyGroupKey(r1), replies: [r1, r2], controls, initialReplyId: "r1" })),
  );
  assert.match(deepLinkedHtml, />Hide 2 originals<\/button>/);
  assert.match(deepLinkedHtml, /Reply 1 of 2/);
  assert.equal(deepLinkedHtml.match(/data-dialog-default="true"/g)?.length, 1, "only the explicitly selected original gets Cmd+Enter default");
  assert.doesNotMatch(deepLinkedHtml, /data-dialog-default="(true|keep-open)"[^>]*data-inbox-action="mark-group-read"/, "Mark N read yields the shortcut once an original is selected");

  // Missing conversation history & truncation state is surfaced honestly when session is not live.
  const offlineControls: InboxReplyControls = { ...controls, liveSessionIds: new Set() };
  const truncatedOffline = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } } },
      createElement(ReplyCard, { reply: mkReply({ id: "r-trunc", truncated: true }), controls: offlineControls })),
  );
  assert.match(truncatedOffline, /Conversation history is no longer available in this window\. Showing the stored start of this reply \(truncated at 64 KiB\)\./);

  // Replacement resident target requires explicit handoff confirmation before Send reply is enabled.
  const handoffControls: InboxReplyControls = {
    ...controls,
    targetFor: () => ({ kind: "live", sessionId: "sdk:finch-replacement" }),
    sessionNameFor: () => "Finch Run 2",
  };
  const handoffHtml = renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } } },
      createElement(ReplyCard, { reply: r1, controls: handoffControls })),
  );
  assert.match(handoffHtml, /The originating conversation changed/);
  assert.match(handoffHtml, /Allow send to Finch Run 2/);
  assert.match(handoffHtml, /data-inbox-action="confirm-handoff"/);
});

// ---- 3. Transactional POST /api/voice/replies/read-batch, partial 1,001-item retry, and replacement-target handoff ----

function seedDbReply(opts: {
  id: string;
  sessionId?: string;
  speakerKey?: string;
  authorName?: string;
  residentProfileId?: string | null;
  text?: string;
  filedAt?: number;
  conversationKey?: string | null;
  followUpTaskId?: string | null;
  replyRequestId?: string | null;
  state?: "filed" | "handled" | "staged";
}) {
  const sessionId = opts.sessionId ?? "sdk:finch";
  const filedAt = opts.filedAt ?? T0;
  openDb().prepare(`INSERT INTO voice_replies (
    request_id, session_id, speaker_key, voice_id, author_name, author_resident_profile_id,
    channel, written_text, truncated, takeaway, state, staged_at, confirmed_at, filed_at,
    conversation_key, follow_up_task_id, reply_request_id, handled_by
  ) VALUES (?, ?, ?, 'supertonic-3/F1', ?, ?, 'voice', ?, 0, 'Takeaway.', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    opts.id,
    sessionId,
    opts.speakerKey ?? `session:${sessionId}`,
    opts.authorName ?? "Finch",
    opts.residentProfileId ?? null,
    opts.text ?? `Reply ${opts.id}`,
    opts.state ?? "filed",
    filedAt,
    filedAt,
    filedAt,
    opts.conversationKey ?? "conv:11111111111111111111111111111111",
    opts.followUpTaskId ?? null,
    opts.replyRequestId ?? null,
    opts.state === "handled" ? "read" : null,
  );
}

test("POST /api/voice/replies/read-batch enforces gates, origin/operator auth, strict schema, snapshot validation, idempotence, concurrent arrival survival, and post-commit events", async t => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
    [INBOX_TITLE_BAR_FLAG_ID]: true,
  });
  let clock = T0 + 10_000;
  const registry = new Registry();
  const replies = new ReplyManager(registry, { now: () => clock });
  t.after(() => replies.stop());
  const app = new Hono();
  const submitted: Array<{ sessionId: string; text: string }> = [];
  registerVoiceReplyRoutes(app, replies, {
    submit: (sessionId, text) => {
      submitted.push({ sessionId, text });
      return { ok: true, pendingTurn: { id: `pt-${submitted.length}`, sessionId, text } as never };
    },
  });

  const postBatch = (body: unknown, headers: Record<string, string> = {}) =>
    app.request("/api/voice/replies/read-batch", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  const conv = "conv:11111111111111111111111111111111";
  seedDbReply({ id: "b-1", filedAt: T0 + 1000, conversationKey: conv, text: "Step 1" });
  seedDbReply({ id: "b-2", filedAt: T0 + 2000, conversationKey: conv, text: "Step 2" });
  seedDbReply({ id: "b-3", filedAt: T0 + 3000, conversationKey: conv, text: "Step 3" });
  const captured = [replies.get("b-1")!, replies.get("b-2")!, replies.get("b-3")!];
  const token = replyBatchSnapshotToken(conv, captured);

  // 403 for cross-origin and non-operator callers (403 vs 404 distinction).
  assert.equal((await postBatch({ ids: ["b-1"], groupKey: conv, snapshotToken: token }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await postBatch({ ids: ["b-1"], groupKey: conv, snapshotToken: token }, { "x-mission-operation-actor": "agent" })).status, 403);

  // 400 for malformed bodies, duplicates, or extra keys (zero side effects).
  assert.equal((await postBatch({ ids: [], groupKey: conv, snapshotToken: token })).status, 400);
  assert.equal((await postBatch({ ids: ["b-1", "b-1"], groupKey: conv, snapshotToken: token })).status, 400);
  assert.equal((await postBatch({ ids: ["b-1"], groupKey: conv, snapshotToken: "bad" })).status, 400);
  assert.equal((await postBatch({ ids: ["b-1"], groupKey: conv, snapshotToken: token, extra: true })).status, 400);

  // 404 when focused-inbox is disabled.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  assert.equal((await postBatch({ ids: ["b-1", "b-2", "b-3"], groupKey: conv, snapshotToken: token })).status, 404);
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });

  // 404 when none of the IDs exist.
  assert.equal((await postBatch({ ids: ["no-such-id"], groupKey: conv, snapshotToken: token })).status, 404);

  // 409 stale snapshot token refusal with zero side effects.
  const staleRes = await postBatch({ ids: ["b-1", "b-2", "b-3"], groupKey: conv, snapshotToken: "v1:" + "0".repeat(64) });
  assert.equal(staleRes.status, 409);
  assert.equal((await staleRes.json() as { code?: string }).code, "stale-snapshot");
  assert.equal(replies.list().length, 3, "stale refusal made zero writes");

  // 409 group mismatch refusal.
  seedDbReply({ id: "b-other", filedAt: T0 + 3500, conversationKey: "conv:22222222222222222222222222222222" });
  const wrongGroupRes = await postBatch({ ids: ["b-1", "b-other"], groupKey: conv, snapshotToken: token });
  assert.equal(wrongGroupRes.status, 409);
  assert.equal((await wrongGroupRes.json() as { code?: string }).code, "group-mismatch");

  // 409 newly protected target (follow-up task stamped) refusal.
  openDb().prepare("UPDATE voice_replies SET follow_up_task_id = 'task-retry-1' WHERE request_id = 'b-2'").run();
  const protectedRes = await postBatch({ ids: ["b-1", "b-2", "b-3"], groupKey: conv, snapshotToken: token });
  assert.equal(protectedRes.status, 409);
  assert.equal((await protectedRes.json() as { code?: string }).code, "protected");
  openDb().prepare("UPDATE voice_replies SET follow_up_task_id = NULL WHERE request_id = 'b-2'").run();

  // 409 hidden/muted speaker refusal.
  replies.mute("session:sdk:finch");
  const mutedRes = await postBatch({ ids: ["b-1", "b-2", "b-3"], groupKey: conv, snapshotToken: token });
  assert.equal(mutedRes.status, 409);
  assert.equal((await mutedRes.json() as { code?: string }).code, "hidden");
  replies.unmute("session:sdk:finch");

  // Concurrent 4th Reply arrives in the SAME conversation AND another window marks b-2 read already.
  seedDbReply({ id: "b-4", filedAt: T0 + 4000, conversationKey: conv, text: "Fourth concurrent arrival" });
  assert.ok(replies.markRead("b-2"), "peer window marks b-2 read");

  // A second, read-only connection sees only committed rows, so a removal event delivered before
  // the batch's COMMIT would find these Replies still `filed`.
  const { DatabaseSync } = await import("node:sqlite");
  const peerView = new DatabaseSync(openDb().location()!, { readOnly: true });
  t.after(() => peerView.close());
  const stateSeenByPeer = (id: string) =>
    (peerView.prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(id) as { state: string }).state;
  const removedEvents: Array<{ id: string; reason?: string }> = [];
  const committedWhenAnnounced: Record<string, string> = {};
  t.after(registry.subscribe(event => {
    if (event.type !== "voice_reply_remove") return;
    removedEvents.push({ id: event.id, reason: event.reason });
    committedWhenAnnounced[event.id] = stateSeenByPeer(event.id);
  }));

  // Mark 3 read with original captured subset [b-1, b-2, b-3]: b-2 is idempotent, b-1 & b-3 clear, b-4 survives!
  const okRes = await postBatch({ ids: ["b-1", "b-2", "b-3"], groupKey: conv, snapshotToken: token });
  assert.equal(okRes.status, 200, await okRes.clone().text());
  const okBody = await okRes.json() as { clearedIds: string[]; alreadyHandledIds: string[] };
  assert.deepEqual(okBody.clearedIds, ["b-1", "b-3"]);
  assert.deepEqual(okBody.alreadyHandledIds, ["b-2"]);
  assert.deepEqual(removedEvents, [{ id: "b-1", reason: "read" }, { id: "b-3", reason: "read" }]);
  assert.deepEqual(committedWhenAnnounced, { "b-1": "handled", "b-3": "handled" }, "each removal is announced only after the batch committed");
  assert.ok(replies.get("b-4"), "concurrent 4th arrival survives Mark 3 read");
  assert.equal(replies.get("b-1"), null);
  assert.equal(replies.get("b-3"), null);

  // Repeat call is fully idempotent with zero duplicate events.
  const repeatRes = await postBatch({ ids: ["b-1", "b-2", "b-3"], groupKey: conv, snapshotToken: token });
  assert.equal(repeatRes.status, 200);
  const repeatBody = await repeatRes.json() as { clearedIds: string[]; alreadyHandledIds: string[] };
  assert.deepEqual(repeatBody.clearedIds, []);
  assert.deepEqual(repeatBody.alreadyHandledIds, ["b-1", "b-2", "b-3"]);
  assert.equal(removedEvents.length, 2, "no duplicate removal events on idempotent retry");

  // Expired row refusal.
  const b4 = replies.get("b-4")!;
  const b4Token = replyBatchSnapshotToken(conv, [b4]);
  clock = T0 + 31 * 24 * 60 * 60_000;
  const expiredRes = await postBatch({ ids: ["b-4"], groupKey: conv, snapshotToken: b4Token });
  assert.equal(expiredRes.status, 409);
  assert.equal((await expiredRes.json() as { code?: string }).code, "expired");
});

test("read-batch naming one existing and one missing Reply refuses with 409 stale-snapshot, not 404, and leaves the existing Reply unread", async t => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });
  const registry = new Registry();
  const replies = new ReplyManager(registry, { now: () => T0 + 10_000 });
  t.after(() => replies.stop());
  const app = new Hono();
  registerVoiceReplyRoutes(app, replies);
  const postBatch = (body: unknown) => app.request("/api/voice/replies/read-batch", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  const conv = "conv:33333333333333333333333333333333";
  seedDbReply({ id: "pm-1", filedAt: T0 + 1000, conversationKey: conv, text: "Still here" });
  const token = replyBatchSnapshotToken(conv, [replies.get("pm-1")!]);
  const removed: string[] = [];
  t.after(registry.subscribe(event => {
    if (event.type === "voice_reply_remove") removed.push(event.id);
  }));

  const partial = await postBatch({ ids: ["pm-1", "pm-gone"], groupKey: conv, snapshotToken: token });
  assert.equal(partial.status, 409, "one missing ID among real ones is a stale view, not 'none found'");
  assert.equal((await partial.json() as { code?: string }).code, "stale-snapshot");
  assert.equal(replies.get("pm-1")?.id, "pm-1", "the existing Reply is still listed");
  assert.equal(
    (openDb().prepare("SELECT state FROM voice_replies WHERE request_id = 'pm-1'").get() as { state: string }).state,
    "filed",
    "the existing Reply is still unread in the database",
  );
  assert.deepEqual(removed, [], "a refused batch emits no removal event");

  // The same snapshot is valid once the missing ID is dropped, so the refusal above came from the
  // missing ID and not from the token.
  const retry = await postBatch({ ids: ["pm-1"], groupKey: conv, snapshotToken: token });
  assert.equal(retry.status, 200, await retry.clone().text());
  assert.deepEqual((await retry.json() as { clearedIds: string[] }).clearedIds, ["pm-1"]);
  assert.deepEqual(removed, ["pm-1"]);
});

test("read-batch refuses a Reply whose follow-up is still in flight, even before the task is recorded, and releases it once the follow-up settles", async t => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });
  const registry = new Registry();
  const replies = new ReplyManager(registry, { now: () => T0 + 10_000 });
  t.after(() => replies.stop());
  const app = new Hono();
  registerVoiceReplyRoutes(app, replies);
  const postBatch = (body: unknown) => app.request("/api/voice/replies/read-batch", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const tokenFor = (conv: string, id: string) => replyBatchSnapshotToken(conv, [replies.get(id)!]);
  const followUpTaskId = (id: string) =>
    (openDb().prepare("SELECT follow_up_task_id AS taskId FROM voice_replies WHERE request_id = ?").get(id) as { taskId: string | null }).taskId;
  const stateOf = (id: string) =>
    (openDb().prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(id) as { state: string }).state;

  // Two Replies of an ended session with a recorded repository, so each can be followed up.
  const conv = "conv:44444444444444444444444444444444";
  seedDbReply({ id: "fu-1", filedAt: T0 + 1000, conversationKey: conv, text: "Finished the work" });
  seedDbReply({ id: "fu-2", filedAt: T0 + 2000, conversationKey: conv, text: "Finished more work" });
  openDb().prepare("UPDATE voice_replies SET repository = '/repo' WHERE request_id IN ('fu-1', 'fu-2')").run();

  // Filing the follow-up task waits on this gate. `record` runs after it, so until the gate opens
  // the Reply names no task and only the in-memory guard says a follow-up is under way.
  let openGate!: () => void;
  const gate = new Promise<void>(resolve => { openGate = resolve; });
  let creating!: () => void;
  const createStarted = new Promise<void>(resolve => { creating = resolve; });
  const port: FollowUpTaskPort = {
    create: async (_request, record) => {
      creating();
      await gate;
      record("task-fu-1");
      return { ok: true, taskId: "task-fu-1" };
    },
    exists: () => true,
    dispatch: async () => ({ ok: true }),
  };

  const running = replies.followUp("fu-1", "Fix the race and open a PR.", port);
  await createStarted;
  assert.equal(followUpTaskId("fu-1"), null, "no task is recorded yet, so the database cannot be what protects the Reply");

  const during = await postBatch({ ids: ["fu-1"], groupKey: conv, snapshotToken: tokenFor(conv, "fu-1") });
  assert.equal(during.status, 409);
  assert.equal((await during.json() as { code?: string }).code, "protected");
  assert.equal(stateOf("fu-1"), "filed", "the Reply with a follow-up in flight is not cleared");
  assert.equal(replies.get("fu-1")?.id, "fu-1");

  openGate();
  const outcome = await running;
  assert.equal(outcome.ok, true, "the follow-up itself was not disturbed by the refused batch");
  assert.equal(followUpTaskId("fu-1"), "task-fu-1");
  assert.equal(replies.get("fu-1"), null, "a dispatched follow-up handles the Reply");

  // A follow-up that fails before any task exists must not leave the Reply protected.
  const failing: FollowUpTaskPort = {
    ...port,
    create: async () => ({ ok: false, status: 503, error: "The backlog is unavailable." }),
  };
  const failed = await replies.followUp("fu-2", "Try again later.", failing);
  assert.equal(failed.ok, false);
  assert.equal(stateOf("fu-2"), "filed");
  const after = await postBatch({ ids: ["fu-2"], groupKey: conv, snapshotToken: tokenFor(conv, "fu-2") });
  assert.equal(after.status, 200, await after.clone().text());
  assert.deepEqual((await after.json() as { clearedIds: string[] }).clearedIds, ["fu-2"], "a settled follow-up releases the Reply");
});

test("read-batch keeps refusing a Reply until the last overlapping follow-up settles, not only the first", async t => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });
  const registry = new Registry();
  const replies = new ReplyManager(registry, { now: () => T0 + 10_000 });
  t.after(() => replies.stop());
  const app = new Hono();
  registerVoiceReplyRoutes(app, replies);
  const postBatch = (body: unknown) => app.request("/api/voice/replies/read-batch", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const followUpTaskId = (id: string) =>
    (openDb().prepare("SELECT follow_up_task_id AS taskId FROM voice_replies WHERE request_id = ?").get(id) as { taskId: string | null }).taskId;
  const stateOf = (id: string) =>
    (openDb().prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(id) as { state: string }).state;

  const conv = "conv:55555555555555555555555555555555";
  seedDbReply({ id: "ov-1", filedAt: T0 + 1000, conversationKey: conv, text: "Finished the work" });
  openDb().prepare("UPDATE voice_replies SET repository = '/repo' WHERE request_id = 'ov-1'").run();

  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    let started!: () => void;
    const reached = new Promise<void>(resolve => { started = resolve; });
    return { open, opened, started, reached };
  };
  const first = gate();
  const second = gate();
  // The first follow-up ends without recording a task. The second, queued behind it for the same
  // Reply, is the one still creating its task when the first settles.
  const firstPort: FollowUpTaskPort = {
    create: async () => {
      first.started();
      await first.opened;
      return { ok: false, status: 503, error: "The backlog is unavailable." };
    },
    exists: () => true,
    dispatch: async () => ({ ok: true }),
  };
  const secondPort: FollowUpTaskPort = {
    create: async (_request, record) => {
      second.started();
      await second.opened;
      record("task-ov-1");
      return { ok: true, taskId: "task-ov-1" };
    },
    exists: () => true,
    dispatch: async () => ({ ok: true }),
  };

  const firstRun = replies.followUp("ov-1", "First try.", firstPort);
  await first.reached;
  const secondRun = replies.followUp("ov-1", "Second try.", secondPort);
  first.open();
  assert.equal((await firstRun).ok, false);
  await second.reached;
  assert.equal(followUpTaskId("ov-1"), null, "the second follow-up has recorded no task yet");

  const token = replyBatchSnapshotToken(conv, [replies.get("ov-1")!]);
  const during = await postBatch({ ids: ["ov-1"], groupKey: conv, snapshotToken: token });
  assert.equal(during.status, 409, "the first follow-up settling must not release the Reply the second still holds");
  assert.equal((await during.json() as { code?: string }).code, "protected");
  assert.equal(stateOf("ov-1"), "filed");

  second.open();
  const outcome = await secondRun;
  assert.equal(outcome.ok, true, "the second follow-up was not disturbed by the refused batch");
  assert.equal(followUpTaskId("ov-1"), "task-ov-1");
  assert.equal(replies.get("ov-1"), null, "a dispatched follow-up handles the Reply");
});

test("1,001-item partial batch marks first 1,000 in one transaction,reports 1 remaining, and retries only the remaining captured ID without clearing a concurrent 1,002nd arrival", async t => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });
  const registry = new Registry();
  const replies = new ReplyManager(registry, { now: () => T0 + 50_000 });
  t.after(() => replies.stop());
  const app = new Hono();
  registerVoiceReplyRoutes(app, replies);

  const conv = "conv:99999999999999999999999999999999";
  const d = openDb();
  d.exec("BEGIN");
  const insert = d.prepare(`INSERT INTO voice_replies (
    request_id, session_id, speaker_key, voice_id, author_name, channel, written_text, truncated,
    takeaway, state, staged_at, confirmed_at, filed_at, conversation_key
  ) VALUES (?, 'sdk:bulk', 'session:sdk:bulk', 'supertonic-3/F1', 'Bulk', 'voice', ?, 0, 'Done.', 'filed', ?, ?, ?, ?)`);
  for (let i = 1; i <= 1001; i++) {
    const id = `bulk-${String(i).padStart(4, "0")}`;
    insert.run(id, `Bulk reply ${i}`, T0 + i, T0 + i, T0 + i, conv);
  }
  d.exec("COMMIT");

  const captured = replies.list();
  assert.equal(captured.length, 1001);
  const chunks = chunkReplyBatch(conv, captured);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]!.ids.length, VOICE_REPLY_READ_BATCH_LIMIT);
  assert.equal(chunks[1]!.ids.length, 1);

  // Oversized single request (> 1,000 IDs) is rejected at schema boundary with 400.
  const tooBig = await app.request("/api/voice/replies/read-batch", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({
      ids: captured.map(r => r.id),
      groupKey: conv,
      snapshotToken: replyBatchSnapshotToken(conv, captured),
    }),
  });
  assert.equal(tooBig.status, 400);

  // Simulate chunk 1 succeeding against the real route, chunk 2 failing transiently (503).
  let calls = 0;
  const firstRun = await markReplyGroupRead(conv, captured, async (batch) => {
    calls += 1;
    if (calls === 2) return { ok: false, error: "Temporary storage busy." };
    const res = await app.request("/api/voice/replies/read-batch", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify(batch),
    });
    const body = await res.json() as { clearedIds?: string[]; alreadyHandledIds?: string[]; error?: string; code?: string };
    return { ok: res.ok, ...body };
  });
  assert.equal(firstRun.ok, false);
  assert.equal(firstRun.clearedCount, 1000);
  assert.equal(firstRun.totalCaptured, 1001);
  assert.deepEqual(firstRun.remaining.map(r => r.id), ["bulk-1001"]);
  assert.equal(replies.list().length, 1, "first 1,000 committed cleanly");

  // A 1,002nd reply arrives before retrying the remaining 1 captured item.
  seedDbReply({ id: "bulk-1002", sessionId: "sdk:bulk", speakerKey: "session:sdk:bulk", authorName: "Bulk", filedAt: T0 + 2000, conversationKey: conv, text: "Fresh arrival" });

  // Retry ONLY `firstRun.remaining`: clears bulk-1001 and leaves bulk-1002 unread!
  const retryRun = await markReplyGroupRead(conv, firstRun.remaining, async (batch) => {
    const res = await app.request("/api/voice/replies/read-batch", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify(batch),
    });
    const body = await res.json() as { clearedIds?: string[]; alreadyHandledIds?: string[]; error?: string; code?: string };
    return { ok: res.ok, ...body };
  });
  assert.equal(retryRun.ok, true);
  assert.equal(retryRun.clearedCount, 1);
  assert.deepEqual(replies.list().map(r => r.id), ["bulk-1002"]);
});

test("replacement resident and resetSession refuse silent reply handoff under focused-inbox until confirmed, while genuine resume stays seamless", async t => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });
  let clock = T0;
  const registry = new Registry();
  const replies = new ReplyManager(registry, { now: () => clock });
  t.after(() => replies.stop());
  const app = new Hono();
  const sent: Array<{ sessionId: string; text: string }> = [];
  registerVoiceReplyRoutes(app, replies, {
    submit: (sessionId, text) => {
      sent.push({ sessionId, text });
      return { ok: true, pendingTurn: { id: `pt-${sent.length}`, sessionId, text } as never };
    },
  });

  // 1. Replacement resident run: old resident session exited, new resident run is live under same profile.
  const oldResSession = "sdk:res-run-1";
  const newResSession = "sdk:res-run-2";
  registry.upsertTask(mkTask({ id: "task-res-2", kind: "resident", title: "Watcher", status: "running", sessionId: newResSession }));
  registry.registerSdkSession({
    id: newResSession, name: "Watcher Run 2", cwd: "/repo", agent: "claude",
    agentSessionId: "native-res-2",
  });
  registry.bindTaskToWorkEpisode("task-res-2", newResSession);
  registry.upsertResidentRun({
    id: "run-2", taskId: "task-res-2", profileId: "prof-watcher", profileRevision: 1,
    personaName: null, loopState: "running", pauseReason: null,
    settings: { identity: { name: "Watcher" }, board: { colorId: "violet", label: null, pin: false }, authority: { controlOtherSessions: false } },
  } as never);
  seedDbReply({
    id: "res-old-reply",
    sessionId: oldResSession,
    speakerKey: "resident:prof-watcher",
    authorName: "Watcher",
    residentProfileId: "prof-watcher",
    conversationKey: "conv:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    text: "Run 1 report summary.",
  });

  // Silent send without confirmTargetSessionId is refused with 409 target-changed.
  const refused = await app.request("/api/voice/replies/res-old-reply/reply", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ text: "Follow up on Run 1" }),
  });
  assert.equal(refused.status, 409);
  const refusedBody = await refused.json() as { code?: string; currentTargetSessionId?: string; currentTargetName?: string };
  assert.equal(refusedBody.code, "target-changed");
  assert.equal(refusedBody.currentTargetSessionId, newResSession);
  assert.equal(refusedBody.currentTargetName, "Watcher Run 2");
  assert.equal(sent.length, 0, "replacement resident never received silent draft");
  assert.ok(replies.get("res-old-reply"), "Reply remains listed after refused send");

  // Deliberate handoff confirmation succeeds and delivers to the replacement session.
  const confirmed = await app.request("/api/voice/replies/res-old-reply/reply", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ text: "Follow up on Run 1", confirmTargetSessionId: newResSession }),
  });
  assert.equal(confirmed.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.sessionId, newResSession);
  assert.equal(replies.get("res-old-reply"), null);

  // 2. Same session after episode reset: splits conversation key and refuses silent reply on pre-reset Reply.
  const sid = "sdk:reset-me";
  registry.registerSdkSession({ id: sid, name: "Resettable", cwd: "/repo", agent: "claude", agentSessionId: "native-reset-1" });
  const idBefore = registry.operatorReplyIdentity(sid)!;
  createPendingTurn({ noteKey: sid, id: "pre-reset", text: "Status?", now: ++clock, operatorTarget: { sessionId: sid, answerPolicy: "questions" } });
  const turn1 = claimNextPendingTurn(sid, clock)!;
  retireDeliveredPendingTurnKey("pre-reset", turn1.revision, clock, null, sid, idBefore);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'pre-reset'").run();
  const rec1 = stageWrittenReply(sid, idBefore, { requestId: "pre-reset", kind: "information", final: true, takeaway: "Pre-reset answer.", covers: false })!.receipt;
  replies.stage(sid, "pre-reset", { takeaway: "Pre-reset answer.", covers: false });
  const msg1 = toMessage({ type: "assistant", uuid: "u-pre", message: { role: "assistant", content: `Pre-reset answer.\n\n[mission-control:final receipt=${rec1}]`, stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(idBefore, msg1), "pre-reset");
  admitWrittenAnswer(registry, sid, "pre-reset", "receipt", { recordId: "u-pre", text: "Pre-reset answer." }, replies);
  // Force file (no audio listener in this minimal registry).
  const preReply = replies.get("pre-reset")!;
  assert.ok(preReply.conversationKey?.startsWith("conv:"));

  // Reset the session's work episode (as `resetSession` does).
  registry.resetWorkEpisode(sid, { at: ++clock });
  const idAfter = registry.operatorReplyIdentity(sid)!;
  createPendingTurn({ noteKey: sid, id: "post-reset", text: "Status?", now: ++clock, operatorTarget: { sessionId: sid, answerPolicy: "questions" } });
  const turn2 = claimNextPendingTurn(sid, clock)!;
  retireDeliveredPendingTurnKey("post-reset", turn2.revision, clock, null, sid, idAfter);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'post-reset'").run();
  const rec2 = stageWrittenReply(sid, idAfter, { requestId: "post-reset", kind: "information", final: true, takeaway: "Post-reset answer.", covers: false })!.receipt;
  replies.stage(sid, "post-reset", { takeaway: "Post-reset answer.", covers: false });
  const msg2 = toMessage({ type: "assistant", uuid: "u-post", message: { role: "assistant", content: `Post-reset answer.\n\n[mission-control:final receipt=${rec2}]`, stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(idAfter, msg2), "post-reset");
  admitWrittenAnswer(registry, sid, "post-reset", "receipt", { recordId: "u-post", text: "Post-reset answer." }, replies);
  const postReply = replies.get("post-reset")!;
  assert.notEqual(postReply.conversationKey, preReply.conversationKey, "reset splits conversation groups");

  const resetGroups = projectVisibleReplyGroups({ voiceReplies: [preReply, postReply] });
  assert.equal(resetGroups.length, 2, "pre-reset and post-reset replies stay in separate groups");

  // Silent send to pre-reset Reply is refused with target-changed; post-reset Reply sends without prompt!
  const preRefused = await app.request("/api/voice/replies/pre-reset/reply", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ text: "Old draft" }),
  });
  assert.equal(preRefused.status, 409);
  assert.equal((await preRefused.json() as { code?: string }).code, "target-changed");

  const postOk = await app.request("/api/voice/replies/post-reset/reply", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ text: "Current draft" }),
  });
  assert.equal(postOk.status, 200);
});

test("adopted terminal transfer keeps Replies in one group and allows seamless reply; transient exited state, durable eviction, and category visibility opt-out behave safely", async t => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
    [INBOX_TITLE_BAR_FLAG_ID]: true,
  });
  let clock = T0 + 100_000;
  const registry = new Registry();
  const replies = new ReplyManager(registry, { now: () => clock });
  t.after(() => replies.stop());
  const app = new Hono();
  const sent: Array<{ sessionId: string; text: string }> = [];
  registerVoiceReplyRoutes(app, replies, {
    submit: (sessionId, text) => {
      sent.push({ sessionId, text });
      return { ok: true, pendingTurn: { id: `pt-${sent.length}`, sessionId, text } as never };
    },
  });

  // 1. Source session files reply #1, then transfers to successor session via adopted transfer.
  const srcId = "sdk:transfer-src";
  const dstId = "sdk:transfer-dst";
  registry.registerSdkSession({ id: srcId, name: "Finch", cwd: "/repo", agent: "claude", agentSessionId: "native-tr-1" });
  const srcEp = registry.workEpisodeForSession(srcId)!;
  const srcIdent = registry.operatorReplyIdentity(srcId)!;
  createPendingTurn({ noteKey: srcId, id: "tr-r1", text: "Check?", now: ++clock, operatorTarget: { sessionId: srcId, answerPolicy: "questions" } });
  const t1 = claimNextPendingTurn(srcId, clock)!;
  retireDeliveredPendingTurnKey("tr-r1", t1.revision, clock, null, srcId, srcIdent);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'tr-r1'").run();
  const rec1 = stageWrittenReply(srcId, srcIdent, { requestId: "tr-r1", kind: "information", final: true, takeaway: "Before transfer.", covers: false })!.receipt;
  replies.stage(srcId, "tr-r1", { takeaway: "Before transfer.", covers: false });
  const m1 = toMessage({ type: "assistant", uuid: "u-tr-1", message: { role: "assistant", content: `Before transfer.\n\n[mission-control:final receipt=${rec1}]`, stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(srcIdent, m1), "tr-r1");
  admitWrittenAnswer(registry, srcId, "tr-r1", "receipt", { recordId: "u-tr-1", text: "Before transfer." }, replies);

  // Adopt terminal transfer to successor session.
  registry.registerSdkSession({ id: dstId, name: "Finch", cwd: "/repo", repoRoot: "/repo", agent: "claude", agentSessionId: "native-tr-1" });
  const dstEp = registry.workEpisodeForSession(dstId)!;
  const adoptedAt = Math.max(clock, dstEp.startedAt) + 50;
  openDb().prepare(`INSERT INTO session_runtime_transfers (
    id, source_session_id, successor_session_id, note_key, task_id, state, reason, facts_json, revision, created_at, updated_at
  ) VALUES ('tr-adopt-1', ?, ?, 'native-tr-1', NULL, 'adopted', 'Transferred', ?, 1, ?, ?)`)
    .run(srcId, dstId, JSON.stringify({ nativeId: "native-tr-1", sourceEpisodeId: srcEp.episodeId, successorEpisodeId: dstEp.episodeId }), adoptedAt - 10, adoptedAt);

  const dstIdent = registry.operatorReplyIdentity(dstId)!;
  createPendingTurn({ noteKey: dstId, id: "tr-r2", text: "Check again?", now: adoptedAt + 10, operatorTarget: { sessionId: dstId, answerPolicy: "questions" } });
  const t2 = claimNextPendingTurn(dstId, adoptedAt + 10)!;
  retireDeliveredPendingTurnKey("tr-r2", t2.revision, adoptedAt + 10, null, dstId, dstIdent);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'tr-r2'").run();
  const rec2 = stageWrittenReply(dstId, dstIdent, { requestId: "tr-r2", kind: "information", final: true, takeaway: "After transfer.", covers: false })!.receipt;
  replies.stage(dstId, "tr-r2", { takeaway: "After transfer.", covers: false });
  const m2 = toMessage({ type: "assistant", uuid: "u-tr-2", message: { role: "assistant", content: `After transfer.\n\n[mission-control:final receipt=${rec2}]`, stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(dstIdent, m2), "tr-r2");
  admitWrittenAnswer(registry, dstId, "tr-r2", "receipt", { recordId: "u-tr-2", text: "After transfer." }, replies);

  const r1 = replies.get("tr-r1")!;
  const r2 = replies.get("tr-r2")!;
  assert.equal(r1.conversationKey, r2.conversationKey, "adopted transfer shares verified conversation key");
  const groups = projectVisibleReplyGroups({ voiceReplies: [r1, r2] });
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]!.replies.map(r => r.id), ["tr-r1", "tr-r2"]);

  // The successor's own Reply is sent to the successor without a handoff prompt: the live key it is
  // checked against (derived with the `__live__` placeholder) must equal the key stored at filing.
  createPendingTurn({ noteKey: dstId, id: "tr-r3", text: "One more?", now: adoptedAt + 20, operatorTarget: { sessionId: dstId, answerPolicy: "questions" } });
  const t3 = claimNextPendingTurn(dstId, adoptedAt + 20)!;
  retireDeliveredPendingTurnKey("tr-r3", t3.revision, adoptedAt + 20, null, dstId, dstIdent);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'tr-r3'").run();
  const rec3 = stageWrittenReply(dstId, dstIdent, { requestId: "tr-r3", kind: "information", final: true, takeaway: "Ready to answer.", covers: false })!.receipt;
  replies.stage(dstId, "tr-r3", { takeaway: "Ready to answer.", covers: false });
  const m3 = toMessage({ type: "assistant", uuid: "u-tr-3", message: { role: "assistant", content: `Ready to answer.\n\n[mission-control:final receipt=${rec3}]`, stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(dstIdent, m3), "tr-r3");
  admitWrittenAnswer(registry, dstId, "tr-r3", "receipt", { recordId: "u-tr-3", text: "Ready to answer." }, replies);
  assert.equal(replies.get("tr-r3")?.conversationKey, r2.conversationKey, "the successor's later Reply stays in the same verified conversation");
  const successorSend = await app.request("/api/voice/replies/tr-r3/reply", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ text: "Go ahead." }),
  });
  assert.equal(successorSend.status, 200, await successorSend.clone().text());
  assert.deepEqual(sent.map(entry => entry.sessionId), [dstId], "the reply went to the successor session, with no confirmation");
  assert.equal(replies.get("tr-r3"), null, "an accepted send handles the Reply");

  // 2. Opting out of Replies category hides replies from `listedFor` and refuses batch mark read with 409 hidden.
  setUiConfig({ inbox: { ...UI_CONFIG_DEFAULTS.inbox, categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, replies: false } } });
  assert.deepEqual(replies.listedFor(r2.author.key), [], "hidden Replies category leaves listedFor empty");
  const hiddenBatch = await app.request("/api/voice/replies/read-batch", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({
      ids: ["tr-r1", "tr-r2"],
      groupKey: groups[0]!.groupKey,
      snapshotToken: groups[0]!.snapshotToken,
    }),
  });
  assert.equal(hiddenBatch.status, 409);
  assert.equal((await hiddenBatch.json() as { code?: string }).code, "hidden");
  setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox });

  // 3. Transient `exited` state (via `applyDriverEvent`) and durable eviction (`session_remove`)
  // leave unread Replies intact in Inbox and transition replyTarget to follow-up (`gone`).
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const removedSessions: string[] = [];
  t.after(registry.subscribe(event => {
    if (event.type === "session_remove") removedSessions.push(event.id);
  }));
  registry.applyDriverEvent(dstId, { kind: "exited", reason: "completed", resumable: false });
  assert.equal(registry.getSession(dstId)?.state, "exited", "transient exited state reached");
  assert.equal(replies.get("tr-r2")?.id, "tr-r2", "transient exited state keeps Reply unread");
  assert.equal(replies.replyTargetFor(r2).kind, "gone", "ended session with repository offers follow-up task");
  assert.equal(removedSessions.length, 0, "not evicted yet during exit linger");
  t.mock.timers.tick(10_000);
  assert.deepEqual(removedSessions, [dstId], "durable eviction emits session_remove");
  assert.equal(registry.getSession(dstId), undefined);
  assert.equal(replies.get("tr-r2")?.id, "tr-r2", "durable eviction still preserves unread Reply");
});

test("a deep link to a Reply that is gone draws one 'Linked reply unavailable' notice in the body, never inside the header", async () => {
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const { mkReportControls } = await import("./helpers/report-fixture.ts");
  const fold = foldAttention({ sessions: [], reviews: [], ensembles: [] });
  const draw = (focusedInbox: boolean, focusEntryKey?: string) => renderToStaticMarkup(
    withOverlayHost(
      createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: focusedInbox } } },
        createElement(AttentionInbox, {
          fold,
          onClose: () => {},
          onDismiss: async () => null,
          onOpenEnsemble: () => {},
          onOpenSession: () => {},
          reports: mkReportControls().controls,
          ...(focusEntryKey ? { focusEntryKey } : {}),
        })),
    ),
  );

  const html = draw(true, "voice-reply:already-read");
  const header = html.match(/<header[\s\S]*?<\/header>/)?.[0];
  assert.ok(header, "the modal header is drawn");
  assert.equal(html.split('aria-label="Linked reply unavailable"').length - 1, 1, "the notice is drawn exactly once");
  assert.doesNotMatch(header, /Linked reply unavailable|no longer in the inbox/, "the header's inline summary holds no notice section");
  assert.match(html.slice(html.indexOf("</header>")), /aria-label="Linked reply unavailable"[\s\S]*?role="status"[^>]*>That reply is no longer in the inbox/, "the notice sits below the header as one status line");

  assert.doesNotMatch(draw(true), /Linked reply unavailable/, "no deep link, no notice");
  assert.doesNotMatch(draw(false, "voice-reply:already-read"), /Linked reply unavailable/, "preview off keeps the legacy inbox without the notice");
});

test("Retry remaining is offered only for a captured set that is still valid: transport failures yes, every refresh-required refusal no", async () => {
  const captured = Array.from({ length: 3 }, (_, i) => mkReply({ id: `retry-${i}`, filedAt: T0 + i }));
  const failed = (over: Partial<ReplyBatchOutcome> = {}): ReplyBatchOutcome => ({
    ok: false,
    clearedCount: 0,
    totalCaptured: captured.length,
    remaining: captured,
    error: "Could not mark these replies read.",
    ...over,
  });

  assert.equal(canRetryRemainingReplies(null), false, "no attempt, nothing to retry");
  assert.equal(canRetryRemainingReplies({ ok: true, clearedCount: 3, totalCaptured: 3, remaining: [], error: null }), false, "a clean read has nothing outstanding");
  assert.equal(canRetryRemainingReplies(failed({ remaining: [] })), false, "a failure with nothing left outstanding offers no retry");
  assert.equal(canRetryRemainingReplies(failed()), true, "a transport or generic failure carries no code and keeps its captured Replies retryable");
  assert.equal(canRetryRemainingReplies(failed({ code: "network-error" })), true, "a code that is not a refusal does not block a retry");
  for (const code of ["stale-snapshot", "expired", "group-mismatch", "protected", "hidden"]) {
    assert.equal(canRetryRemainingReplies(failed({ code })), false, `${code} means the captured set changed, so only a fresh view can act`);
  }

  // The same rule on outcomes the real batch runner produces: a transport failure on the second
  // chunk leaves exactly the outstanding captured Reply retryable, and a refusal does not.
  const many = Array.from({ length: VOICE_REPLY_READ_BATCH_LIMIT + 1 }, (_, i) => mkReply({ id: `bulk-${String(i).padStart(4, "0")}`, filedAt: T0 + i }));
  const conv = voiceReplyGroupKey(many[0]!);
  let call = 0;
  const transport = await markReplyGroupRead(conv, many, async (batch) => {
    call += 1;
    return call === 1 ? { ok: true, clearedIds: batch.ids } : { ok: false, error: "The daemon did not answer." };
  });
  assert.equal(transport.ok, false);
  assert.equal(transport.clearedCount, VOICE_REPLY_READ_BATCH_LIMIT);
  assert.deepEqual(transport.remaining.map((reply) => reply.id), ["bulk-1000"], "only the outstanding captured Reply remains");
  assert.equal(canRetryRemainingReplies(transport), true);

  call = 0;
  const refused = await markReplyGroupRead(conv, many, async (batch) => {
    call += 1;
    return call === 1 ? { ok: true, clearedIds: batch.ids } : { ok: false, error: "These replies changed.", code: "stale-snapshot" };
  });
  assert.deepEqual(refused.remaining.map((reply) => reply.id), ["bulk-1000"]);
  assert.equal(refused.code, "stale-snapshot");
  assert.equal(canRetryRemainingReplies(refused), false, "a stale snapshot is refused until the view refreshes, even with a Reply outstanding");
});

test("a vanished Reply with a saved draft holds the empty Inbox open, and it closes once, only when every held draft is cleared and the list is still empty", () => {
  const draft = (replyId: string, reason: string | null) => ({ replyId, reason });
  const settled = { emptied: true, held: false, submittedIsSelected: true };

  // Whether the close is held at all.
  assert.deepEqual(startEmptyCloseHold({ ...settled, preservedDraft: false, matchedPreserved: [] }), { closeNow: true, hold: null }, "no saved draft: close now");
  assert.deepEqual(
    startEmptyCloseHold({ ...settled, emptied: false, preservedDraft: false, matchedPreserved: [] }),
    { closeNow: false, hold: null },
    "the settle left entries, so nothing closes",
  );
  assert.deepEqual(
    startEmptyCloseHold({ ...settled, held: true, preservedDraft: false, matchedPreserved: [] }),
    { closeNow: false, hold: null },
    "a held fold is not a real empty",
  );
  assert.deepEqual(
    startEmptyCloseHold({ ...settled, submittedIsSelected: false, preservedDraft: false, matchedPreserved: [] }),
    { closeNow: false, hold: null },
    "an entry the operator did not submit leaving never closes the Inbox",
  );
  assert.deepEqual(
    startEmptyCloseHold({ ...settled, preservedDraft: true, matchedPreserved: [draft("r1", "reply")] }),
    { closeNow: false, hold: ["r1"] },
    "a send still clearing its draft holds the close",
  );
  assert.deepEqual(
    startEmptyCloseHold({ ...settled, preservedDraft: true, matchedPreserved: [draft("r1", "reply"), draft("r2", "follow-up")] }),
    { closeNow: false, hold: ["r1", "r2"] },
    "a group whose members both sent holds on all of them",
  );
  assert.deepEqual(
    startEmptyCloseHold({ ...settled, preservedDraft: true, matchedPreserved: [draft("r1", "reply"), draft("r2", null)] }),
    { closeNow: false, hold: null },
    "one draft saved for another reason keeps the Inbox open instead of racing it shut",
  );
  assert.deepEqual(
    startEmptyCloseHold({ ...settled, preservedDraft: true, matchedPreserved: [] }),
    { closeNow: false, hold: null },
    "a draft known only by id is never closed over, and nothing is held for it",
  );

  // How the hold resolves, render by render.
  const gone = () => false;
  const present = (...ids: string[]) => (replyId: string) => ids.includes(replyId);
  assert.deepEqual(settleEmptyCloseHold(null, { entryCount: 0, held: false, hasDraft: gone }), { hold: null, closeNow: false }, "no hold, nothing to settle");

  const hold = ["r1", "r2"] as const;
  const stillWaiting = settleEmptyCloseHold(hold, { entryCount: 0, held: false, hasDraft: present("r1", "r2") });
  assert.equal(stillWaiting.hold, hold, "both drafts present: the same hold is kept, with no state change");
  assert.equal(stillWaiting.closeNow, false);
  const oneCleared = settleEmptyCloseHold(hold, { entryCount: 0, held: false, hasDraft: present("r2") });
  assert.equal(oneCleared.hold, hold, "one draft still present keeps holding");
  assert.equal(oneCleared.closeNow, false);

  assert.deepEqual(
    settleEmptyCloseHold(hold, { entryCount: 0, held: false, hasDraft: gone }),
    { hold: null, closeNow: true },
    "the last draft clears while the list is still empty: close, and stop holding",
  );
  assert.deepEqual(
    settleEmptyCloseHold(hold, { entryCount: 1, held: false, hasDraft: gone }),
    { hold: null, closeNow: false },
    "a fresh arrival fills the list: drop the hold and never close",
  );
  assert.deepEqual(
    settleEmptyCloseHold(hold, { entryCount: 0, held: true, hasDraft: gone }),
    { hold: null, closeNow: false },
    "the fold went held again: drop the hold and never close",
  );

  // The whole transition once, as the view drives it: held, then cleared, then done.
  let current: readonly string[] | null = ["r1"];
  let drafts = new Set(["r1"]);
  let closes = 0;
  const render = (entryCount: number) => {
    const next = settleEmptyCloseHold(current, { entryCount, held: false, hasDraft: (id) => drafts.has(id) });
    current = next.hold;
    if (next.closeNow) closes += 1;
  };
  render(0);
  render(0);
  assert.equal(closes, 0, "while the draft is present the Inbox stays open however often it renders");
  drafts = new Set();
  render(0);
  render(0);
  assert.equal(closes, 1, "it closes exactly once after the draft clears");
  assert.equal(current, null);
});

test("a linked Reply the operator clears after the Inbox opened is not reported as unavailable, but one that never resolved is", () => {
  const id = "r1";
  assert.equal(deepLinkReplyUnavailable({ deepLinkReplyId: null, listed: false, seen: null }), false, "no link, nothing to report");
  assert.equal(deepLinkReplyUnavailable({ deepLinkReplyId: id, listed: true, seen: null }), false, "listed: nothing to report");
  assert.equal(deepLinkReplyUnavailable({ deepLinkReplyId: id, listed: false, seen: null }), true, "never resolved in this open: unavailable");
  assert.equal(deepLinkReplyUnavailable({ deepLinkReplyId: id, listed: false, seen: id }), false, "it was listed and then the operator cleared it");
  assert.equal(deepLinkReplyUnavailable({ deepLinkReplyId: id, listed: false, seen: "other" }), true, "an earlier sighting of a different Reply does not count");
});

test("a card that shrinks keeps the Replies it lost, so a saved draft for one still holds the emptied Inbox open", () => {
  const key = "reply-group:g1";
  let retained = retainSelectedReplyIds({ key: null, ids: [] }, key, ["a", "b"]);
  retained = retainSelectedReplyIds(retained, key, ["b"]);
  assert.deepEqual([...retained.ids].sort(), ["a", "b"], "a peer cleared a, and the card still remembers it");
  assert.equal(retainSelectedReplyIds(retained, key, ["b"]), retained, "nothing new keeps the same value");
  assert.deepEqual(retainSelectedReplyIds(retained, "reply-group:g2", ["c"]), { key: "reply-group:g2", ids: ["c"] }, "selecting another card starts over");

  // a's saved draft is unsent when b is sent and the Inbox empties.
  const drafts = [{ replyId: "a", reason: null as string | null }];
  const settled = { emptied: true, held: false, submittedIsSelected: true };
  const matched = drafts.filter((draft) => retained.ids.includes(draft.replyId));
  assert.equal(startEmptyCloseHold({ ...settled, preservedDraft: matched.length > 0, matchedPreserved: matched }).closeNow, false, "a's draft keeps the Inbox open");
  const latestOnly = drafts.filter((draft) => ["b"].includes(draft.replyId));
  assert.equal(startEmptyCloseHold({ ...settled, preservedDraft: latestOnly.length > 0, matchedPreserved: latestOnly }).closeNow, true, "looking only at the latest render would have closed over it");
});

test("a failed batch says what cleared and what is left, and a request the daemon never answers settles as a retryable failure", async t => {
  const captured = Array.from({ length: 3 }, (_, i) => mkReply({ id: `slow-${i}`, filedAt: T0 + i }));
  const failed = (over: Partial<ReplyBatchOutcome> = {}): ReplyBatchOutcome => ({
    ok: false, clearedCount: 0, totalCaptured: 3, remaining: captured, error: "Temporary storage busy.", ...over,
  });
  assert.equal(replyBatchFailureText(failed()), "Temporary storage busy.");
  assert.equal(
    replyBatchFailureText(failed({ clearedCount: 2, remaining: captured.slice(2) })),
    "Marked 2 of 3 replies read. 1 captured reply could not be marked read: Temporary storage busy.",
  );
  assert.equal(replyBatchFailureText(failed({ error: null })), "These replies could not be marked read.");

  // A daemon that accepts the request and never answers: the stub only ever rejects when aborted.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  })) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const { api } = await import("../src/web/lib/api.ts");
  const outcome = await markReplyGroupRead(voiceReplyGroupKey(captured[0]!), captured, (batch) => api.markVoiceRepliesReadBatch(batch, 20));
  assert.equal(outcome.ok, false, "the request settled instead of staying pending");
  assert.match(outcome.error ?? "", /took too long/);
  assert.deepEqual(outcome.remaining.map((reply) => reply.id), ["slow-0", "slow-1", "slow-2"], "every captured Reply is still outstanding");
  assert.equal(canRetryRemainingReplies(outcome), true, "a timeout carries no refusal code, so Retry remaining is offered");
});
