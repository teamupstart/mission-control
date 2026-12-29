import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import {
  comparePairedReplyToReport,
  conversationsShareContinuity,
  foldAttention,
  foldWhileDismissalsUnknown,
  FOREVER_OCCURRENCE,
  inboxFigures,
  projectReportReplyPairs,
  reportDismissalKey,
  reportMatchesReplyIdentity,
  reportPairSnapshotToken,
} from "../src/shared/inbox/index.ts";
import { UI_CONFIG_DEFAULTS } from "../src/shared/protocol.ts";
import { MISSION_CONTROL_REPORT_AUTHOR, type ReportItem } from "../src/shared/reports.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import {
  REPLY_IN_CONVERSATION,
  REPLY_IN_INBOX,
  REPLY_MORE_IN_INBOX,
  type VoiceReplyItem,
} from "../src/shared/voice-replies.ts";
import { ReportCard } from "../src/web/components/ReportCard.tsx";
import type { InboxReplyControls } from "../src/web/components/ReplyCard.tsx";
import {
  entryHoldsReply,
  entryPairedReply,
  inboxSplitEntries,
  inboxSplitTabCounts,
  initialSplitKey,
} from "../src/web/lib/inbox-split.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { mkReport, reportCardProps } from "./helpers/report-fixture.ts";
import { mkSession, mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-focused-inbox-phase4-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const {
  closeDb,
  openDb,
  CURRENT_DATABASE_SCHEMA_VERSION,
} = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setUiConfig } = await import("../src/server/ui-config.ts");
const { setVoiceConfig } = await import("../src/server/voice/config.ts");
const { ReportManager } = await import("../src/server/reports.ts");
const { registerReportRoutes } = await import("../src/server/report-routes.ts");
const { ReplyManager } = await import("../src/server/voice-replies.ts");
const { computeInboxFigures } = await import("../src/server/inbox-figures.ts");
const { Hono } = await import("hono");

const T0 = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60_000;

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
    setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox, alerts: UI_CONFIG_DEFAULTS.alerts });
    setVoiceConfig({ spokenReplies: { replyFiling: "unspoken", replyScope: "voice", replyRetentionDays: 7 } });
    openDb().exec(`
      DELETE FROM voice_replies;
      DELETE FROM reply_mutes;
      DELETE FROM reports;
      DELETE FROM report_mutes;
      DELETE FROM attention_dismissals;
      DELETE FROM operator_request_deliveries;
      DELETE FROM voice_announcements;
    `);
  });
}

function insertDelivery(opts: {
  requestId: string;
  sessionId: string;
  callerIdentity: string;
  deliveredAt: number;
  channel?: "voice" | "typed";
  residentRunId?: string | null;
  finalRecordId?: string | null;
  cancelledAt?: number | null;
}) {
  openDb().prepare(
    `INSERT INTO operator_request_deliveries
       (request_id, session_id, resident_run_id, channel, delivered_at, caller_identity, final_record_id, cancelled_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.requestId,
    opts.sessionId,
    opts.residentRunId ?? null,
    opts.channel ?? "voice",
    opts.deliveredAt,
    opts.callerIdentity,
    opts.finalRecordId ?? null,
    opts.cancelledAt ?? null,
  );
}

// ---- 1. Schema 170 upgrade: pre-upgrade candidate request_id is never treated as verified proof ----

test("schema 169 database upgrades to 170 with nullable correlation provenance and never treats pre-upgrade request_id as verified proof", (t) => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  const d = openDb();
  d.prepare(
    `INSERT INTO reports
       (id, session_id, author_key, author_name, title, body, root_id, version, created_at, root_created_at, request_id)
     VALUES ('r-legacy-cand', 'sdk:finch', 'session:sdk:finch', 'Finch', 'Legacy report', 'Legacy body', 'r-legacy-cand', 1, ?, ?, 'req-legacy')`,
  ).run(T0, T0);
  closeDb();

  const raw = new DatabaseSync(join(home, "harness.db"));
  raw.exec("ALTER TABLE reports DROP COLUMN request_link_source; ALTER TABLE reports DROP COLUMN request_conversation_key; PRAGMA user_version = 169;");
  raw.close();

  const upgraded = openDb();
  assert.equal(
    (upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    CURRENT_DATABASE_SCHEMA_VERSION,
  );
  const cols = (upgraded.prepare("PRAGMA table_info(reports)").all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(cols.includes("request_link_source"));
  assert.ok(cols.includes("request_conversation_key"));

  const registry = new Registry();
  const reports = new ReportManager(registry, { now: () => T0 + 1000 });
  t.after(() => reports.stop());
  const loaded = reports.get("r-legacy-cand");
  assert.ok(loaded);
  assert.equal(loaded.linkedRequestId, undefined, "pre-upgrade candidate request_id is never treated as verified proof");
  assert.equal(loaded.linkedConversationKey, undefined);
});

// ---- 2. Verified correlation: both arrival orders, 24h boundary, competing roots, forged/cross-session IDs, replacements, standalone posts ----

test("post_report verifies explicit requestId, handles both arrival orders, 24h boundary, competing roots, forged IDs, standalone posts, and cross-run replacement separation", async (t) => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  let now = T0;
  const registry = new Registry();
  registry.registerSdkSession({ id: "sdk:s1", name: "Finch", cwd: "/repo", agent: "claude", agentSessionId: "native-s1" });
  registry.registerSdkSession({ id: "sdk:s2", name: "Wren", cwd: "/repo", agent: "claude", agentSessionId: "native-s2" });
  const s1 = registry.getSession("sdk:s1")!;
  const s2 = registry.getSession("sdk:s2")!;
  const id1 = registry.operatorReplyIdentity(s1.id)!;
  const id2 = registry.operatorReplyIdentity(s2.id)!;
  assert.ok(id1 && id2);

  const replies = new ReplyManager(registry, { now: () => now });
  const reports = new ReportManager(registry, { replies, now: () => now });
  t.after(() => {
    reports.stop();
    replies.stop();
  });

  // Standalone authorized Report with NO matching request: posts normally, no association, creates no Reply.
  const standalone = await reports.post(s1, { title: "Proactive diagnosis", body: "Found an issue worth review." });
  assert.equal(standalone.linkedRequestId, undefined);
  assert.equal(replies.list().length, 0);

  // Mission Control notice never links even when an open request exists.
  insertDelivery({ requestId: "req-open-1", sessionId: s1.id, callerIdentity: id1, deliveredAt: now });
  const notice = reports.postNotice({ title: "System notice", body: "Notice body" });
  assert.equal(notice.author.key, MISSION_CONTROL_REPORT_AUTHOR.key);
  assert.equal(notice.linkedRequestId, undefined);

  // Arrival order 1 (Report BEFORE final): older client omitting requestId links uniquely established open request.
  const uniqueReport = await reports.post(s1, { title: "Audit report", body: "Migration ready." });
  assert.equal(uniqueReport.linkedRequestId, "req-open-1");
  assert.ok(uniqueReport.linkedConversationKey?.startsWith("conv:"));
  // Phase 2 D1 guard preserved: final still confirms and files an unread Reply instead of discarding.
  const f1 = replies.confirm(s1.id, "req-open-1", { recordId: "rec-1", text: "Migration ready.\n\nCaveat: staging skipped." }, "receipt", "Migration ready.");
  assert.ok(f1);
  f1.file("playback-failed");
  assert.equal(replies.get("req-open-1")?.text, "Migration ready.\n\nCaveat: staging skipped.");

  // Two concurrent open requests: omitting requestId binds nothing; explicit requestId binds exact target.
  insertDelivery({ requestId: "req-multi-a", sessionId: s1.id, callerIdentity: id1, deliveredAt: now + 100 });
  insertDelivery({ requestId: "req-multi-b", sessionId: s1.id, callerIdentity: id1, deliveredAt: now + 200 });
  const ambiguous = await reports.post(s1, { title: "Ambiguous report", body: "No explicit id." });
  assert.equal(ambiguous.linkedRequestId, undefined, "multiple open requests without explicit id stay unlinked");

  const disambiguated = await reports.post(s1, { title: "Exact match", body: "Answers B.", requestId: "req-multi-b" });
  assert.equal(disambiguated.linkedRequestId, "req-multi-b");

  // Arrival order 2 (Final & Reply BEFORE Report = late post):
  // Settle all prior open deliveries first so req-late is the only recent delivery, proving
  // omitted requestId specifically excludes finalized deliveries rather than failing on ambiguity.
  openDb()
    .prepare("UPDATE operator_request_deliveries SET final_record_id = 'settled-' || request_id WHERE session_id = ? AND final_record_id IS NULL")
    .run(s1.id);
  insertDelivery({
    requestId: "req-late",
    sessionId: s1.id,
    callerIdentity: id1,
    deliveredAt: now + 300,
    finalRecordId: "rec-late",
  });
  const fLate = replies.confirm(s1.id, "req-late", { recordId: "rec-late", text: "Late caveat." }, "receipt", "Late caveat.");
  assert.ok(fLate);
  fLate.file("playback-failed");
  const lateOmitted = await reports.post(s1, { title: "Late no id", body: "Posted after final." });
  assert.equal(lateOmitted.linkedRequestId, undefined);
  const lateExplicit = await reports.post(s1, { title: "Late with id", body: "Posted after final.", requestId: "req-late" });
  assert.equal(lateExplicit.linkedRequestId, "req-late");

  // 24-hour boundary: exact 24h links; 24h + 1ms stays standalone.
  insertDelivery({ requestId: "req-24h-edge", sessionId: s1.id, callerIdentity: id1, deliveredAt: now });
  insertDelivery({ requestId: "req-24h-old", sessionId: s1.id, callerIdentity: id1, deliveredAt: now - 1 });
  now = T0 + DAY_MS;
  const edgeOk = await reports.post(s1, { title: "At 24h boundary", body: "Still within 24h.", requestId: "req-24h-edge" });
  assert.equal(edgeOk.linkedRequestId, "req-24h-edge");
  const edgeOld = await reports.post(s1, { title: "Past 24h boundary", body: "Too old.", requestId: "req-24h-old" });
  assert.equal(edgeOld.linkedRequestId, undefined);

  // Forged / cross-session / cancelled requestId: rejected silently, Report kept standalone (no leak).
  insertDelivery({ requestId: "req-other-session", sessionId: s2.id, callerIdentity: id2, deliveredAt: now });
  insertDelivery({ requestId: "req-cancelled", sessionId: s1.id, callerIdentity: id1, deliveredAt: now, cancelledAt: now });
  const forgedCross = await reports.post(s1, { title: "Cross session attempt", body: "Body.", requestId: "req-other-session" });
  assert.equal(forgedCross.linkedRequestId, undefined);
  const forgedUnknown = await reports.post(s1, { title: "Unknown id", body: "Body.", requestId: "req-does-not-exist" });
  assert.equal(forgedUnknown.linkedRequestId, undefined);
  const forgedCancelled = await reports.post(s1, { title: "Cancelled id", body: "Body.", requestId: "req-cancelled" });
  assert.equal(forgedCancelled.linkedRequestId, undefined);

  // Replacement in the same conversation within 24h carries the verified link (`inherited`).
  const replacedSame = await reports.post(s1, {
    title: "Exact match v2",
    body: "Updated body.",
    replaces: disambiguated.id,
  });
  assert.equal(replacedSame.version, 2);
  assert.equal(replacedSame.linkedRequestId, "req-multi-b");
  assert.equal(replacedSame.linkedConversationKey, disambiguated.linkedConversationKey);

  // Replacement after the 24-hour delivery window expires drops the inherited link.
  now = T0 + 200 + DAY_MS + 1;
  const replacedExpired = await reports.post(s1, {
    title: "Exact match v2.5 (past 24h)",
    body: "Updated past 24h window.",
    replaces: replacedSame.id,
  });
  assert.equal(replacedExpired.version, 3);
  assert.equal(replacedExpired.linkedRequestId, undefined, "inherited link enforces the 24-hour delivery window");

  // Re-establish a fresh linked report, then verify a session reset separates the original Reply.
  insertDelivery({ requestId: "req-pre-reset", sessionId: s1.id, callerIdentity: id1, deliveredAt: now });
  const beforeReset = await reports.post(s1, {
    title: "Pre-reset report",
    body: "Before reset.",
    requestId: "req-pre-reset",
  });
  assert.equal(beforeReset.linkedRequestId, "req-pre-reset");
  registry.resetWorkEpisode(s1.id, { at: now + 1 });
  const replacedAfterReset = await reports.post(
    registry.getSession(s1.id)!,
    { title: "Pre-reset report v2", body: "Post-reset update.", replaces: beforeReset.id },
  );
  assert.equal(replacedAfterReset.version, 2);
  assert.equal(replacedAfterReset.linkedRequestId, undefined, "reset conversation separates the original Reply");
});

test("attachment post skips implicit request binding if the caller episode changes during document staging", async (t) => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  const checkoutDir = join(home, "staging-checkout");
  mkdirSync(checkoutDir, { recursive: true });
  writeFileSync(join(checkoutDir, "notes.md"), "# Notes\n\nStaged body.\n", "utf8");

  let now = T0;
  const registry = new Registry();
  registry.registerSdkSession({
    id: "sdk:staging",
    name: "Staging",
    cwd: checkoutDir,
    agent: "claude",
    agentSessionId: "native-staging-1",
  });
  const replies = new ReplyManager(registry, { now: () => now });
  t.after(() => replies.stop());

  let switchedDuringStage = false;
  const reports = new ReportManager(registry, {
    replies,
    stateDir: home,
    now: () => now,
    beforeCompanionCapture: () => {
      if (switchedDuringStage) return;
      switchedDuringStage = true;
      // Simulate the session moving to a new work episode with its own open request while staging.
      registry.resetWorkEpisode("sdk:staging", { at: now + 50 });
      const newIdentity = registry.operatorReplyIdentity("sdk:staging")!;
      insertDelivery({
        requestId: "req-new-episode",
        sessionId: "sdk:staging",
        callerIdentity: newIdentity,
        deliveredAt: now + 60,
      });
    },
  });
  t.after(() => reports.stop());

  const sessionAtStart = registry.getSession("sdk:staging")!;
  const implicitPost = await reports.post(sessionAtStart, {
    title: "Staged attachment",
    body: "Attached notes.",
    file: "notes.md",
  });
  assert.equal(switchedDuringStage, true);
  assert.equal(
    implicitPost.linkedRequestId,
    undefined,
    "implicit request resolution must not bind an attachment post to a later episode",
  );
});

test("resident replacement across runs separates the original Reply", async (t) => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  const now = T0;
  const registry = new Registry();
  registry.upsertTask(mkTask({ id: "task-run-1", kind: "resident", title: "Steward", status: "running", sessionId: "sdk:res-run1" }));
  registry.registerSdkSession({
    id: "sdk:res-run1",
    name: "Steward",
    cwd: "/repo",
    agent: "claude",
    agentSessionId: "native-res-1",
  });
  registry.bindTaskToWorkEpisode("task-run-1", "sdk:res-run1");
  registry.upsertResidentRun({
    id: "res-run-1",
    profileId: "prof-steward",
    profileRevision: 1,
    taskId: "task-run-1",
    personaName: null,
    loopState: "running",
    pauseReason: null,
    settings: { identity: { name: "Steward" }, board: { colorId: "violet", label: null, pin: false }, authority: { controlOtherSessions: false } },
  } as never);
  const run1Session = registry.getSession("sdk:res-run1")!;
  const run1Identity = registry.operatorReplyIdentity(run1Session.id)!;

  const replies = new ReplyManager(registry, { now: () => now });
  const reports = new ReportManager(registry, { replies, now: () => now });
  t.after(() => {
    reports.stop();
    replies.stop();
  });

  insertDelivery({
    requestId: "req-res-1",
    sessionId: run1Session.id,
    callerIdentity: run1Identity,
    deliveredAt: now,
    residentRunId: "res-run-1",
  });
  const v1 = await reports.post(run1Session, { title: "Steward v1", body: "Run 1 findings.", requestId: "req-res-1" });
  assert.equal(v1.linkedRequestId, "req-res-1");

  // Resident relaunches in Run 2 (same author key `resident:prof-steward`, different run & session).
  registry.upsertTask(mkTask({ id: "task-run-2", kind: "resident", title: "Steward", status: "running", sessionId: "sdk:res-run2" }));
  registry.registerSdkSession({
    id: "sdk:res-run2",
    name: "Steward",
    cwd: "/repo",
    agent: "claude",
    agentSessionId: "native-res-2",
  });
  registry.bindTaskToWorkEpisode("task-run-2", "sdk:res-run2");
  registry.upsertResidentRun({
    id: "res-run-2",
    profileId: "prof-steward",
    profileRevision: 1,
    taskId: "task-run-2",
    personaName: null,
    loopState: "running",
    pauseReason: null,
    settings: { identity: { name: "Steward" }, board: { colorId: "violet", label: null, pin: false }, authority: { controlOtherSessions: false } },
  } as never);
  const run2Session = registry.getSession("sdk:res-run2")!;

  const v2 = await reports.post(run2Session, { title: "Steward v2", body: "Run 2 update.", replaces: v1.id });
  assert.equal(v2.version, 2);
  assert.equal(v2.author.key, v1.author.key);
  assert.equal(v2.linkedRequestId, undefined, "replacement across resident runs separates the original");
});

// ---- 3. Projection, count parity, visibility/mute/category/dismissal/competing-root rules, pinned reports, and membership revision ----

test("foldAttention, inboxFigures, computeInboxFigures, and inboxSplitEntries enforce filter-before-pairing, count parity, competing roots, mutes, categories, and pinned isolation", () => {
  const convA = "conv:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const pairedReport = mkReport({
    id: "r-1",
    rootId: "r-1",
    sessionId: "sdk:finch",
    author: { key: "session:sdk:finch", name: "Finch", residentProfileId: null },
    title: "Parser audit",
    body: "Parser fix merged.",
    linkedRequestId: "req-1",
    linkedConversationKey: convA,
  });
  const pairedReply = mkReply({
    id: "req-1",
    filedAt: T0 + 1000,
    conversationKey: convA,
    text: "Parser fix merged.\n\nCaveat: nightly e2e still skipped.",
    deliveryReason: "playback-failed",
  });
  const standaloneReply = mkReply({
    id: "req-2",
    filedAt: T0 + 2000,
    conversationKey: convA,
    text: "Second unrelated update.",
  });
  const asking = mkSession({ id: "s-ask", name: "Asking", state: "awaiting_input", pendingReviews: 1 });
  const reviews = [{
    id: "q-1", sessionId: "s-ask", kind: "input" as const, title: "Ship now?",
    body: "Should we ship now?", status: "pending" as const, response: null, createdAt: T0, resolvedAt: null,
  }];

  // Both visible: pair counts ONCE under Reports, req-2 stays standalone -> toRead = 2, asks = 1.
  const pairedFold = foldAttention({
    sessions: [asking],
    reviews,
    ensembles: [],
    reports: [pairedReport],
    voiceReplies: [pairedReply, standaloneReply],
    focusedInbox: true,
    inboxRules: true,
  });
  assert.equal(pairedFold.total, 1, "urgent question ask count unchanged");
  assert.equal(pairedFold.toRead, 2, "1 paired Report + 1 standalone Reply group = 2 to read");
  assert.equal(inboxFigures(pairedFold).unreadReports, 2);
  assert.equal(inboxFigures(pairedFold).asks, 1);

  const reportRow = pairedFold.items.find((i) => i.kind === "agent_reports")!;
  assert.equal(reportRow.kind, "agent_reports");
  assert.equal(reportRow.pairedReplies?.["r-1"]?.id, "req-1");

  const replyRow = pairedFold.items.find((i) => i.kind === "voice_replies")!;
  assert.equal(replyRow.kind, "voice_replies");
  assert.deepEqual(replyRow.replies.map((r) => r.id), ["req-2"], "paired req-1 excluded before standalone grouping");
  assert.ok(pairedFold.replyMembershipRevision?.startsWith("v1:"));

  // Split entries & deep link to paired Reply resolve to the Report row.
  const split = inboxSplitEntries(pairedFold, [], null, { focusedInbox: true, writtenDetail: "concise" });
  assert.deepEqual(inboxSplitTabCounts(split), { all: 3, answer: 1, read: 2, snoozed: 0 });
  const reportEntry = split.find((e) => e.key === "report:r-1")!;
  assert.equal(entryPairedReply(reportEntry)?.id, "req-1");
  assert.equal(entryHoldsReply(reportEntry, "req-1"), true);
  assert.equal(initialSplitKey(split, null, null, { focusEntryKey: "voice-reply:req-1" }), "report:r-1");

  // Pinned unlisted report never adds a counted duplicate or steals a Reply.
  const unlistedPinned = mkReport({
    id: "r-unlisted",
    rootId: "r-unlisted",
    readAt: T0 + 5000,
    readBy: "mark-read",
    linkedRequestId: "req-2",
    linkedConversationKey: convA,
  });
  const splitWithPinned = inboxSplitEntries(pairedFold, [], unlistedPinned, { focusedInbox: true });
  assert.deepEqual(inboxSplitTabCounts(splitWithPinned), { all: 3, answer: 1, read: 2, snoozed: 0 });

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
    reports: [pairedReport],
    voiceReplies: [pairedReply, standaloneReply],
    ui: UI_CONFIG_DEFAULTS,
    focusedInbox: true,
    readDismissals: () => [],
    readSnoozes: () => [],
    now: T0 + 5000,
  });
  assert.equal(daemonFigures.unreadReports, 2);
  assert.equal(daemonFigures.asks, 1);

  // Hiding Reports category releases req-1 back into convA standalone group (now 2 unread replies = 1 group -> toRead = 1).
  const reportsHiddenFold = foldAttention({
    sessions: [asking],
    reviews,
    ensembles: [],
    reports: [pairedReport],
    voiceReplies: [pairedReply, standaloneReply],
    categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, reports: false },
    focusedInbox: true,
    inboxRules: true,
  });
  assert.equal(reportsHiddenFold.toRead, 1);
  const releasedGroup = reportsHiddenFold.items.find((i) => i.kind === "voice_replies")!;
  assert.equal(releasedGroup.kind, "voice_replies");
  assert.deepEqual(releasedGroup.replies.map((r) => r.id), ["req-1", "req-2"]);
  assert.notEqual(reportsHiddenFold.replyMembershipRevision, pairedFold.replyMembershipRevision, "unpairing updates membership revision");

  // Dismissing the Report root under inboxRules releases req-1 back to standalone group.
  const dismissedFold = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    reports: [pairedReport],
    voiceReplies: [pairedReply],
    dismissed: new Map([[reportDismissalKey("r-1").itemId, FOREVER_OCCURRENCE]]),
    focusedInbox: true,
    inboxRules: true,
  });
  assert.equal(dismissedFold.toRead, 1);
  assert.equal(dismissedFold.items[0]?.kind, "voice_replies");

  // Category-dependent Report mute distinction:
  // Legacy mode (inboxRules off): Report mute hides Report -> releases req-1 to standalone Replies.
  const legacyMutedFold = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    reports: [pairedReport],
    mutedAuthors: new Set(["session:sdk:finch"]),
    voiceReplies: [pairedReply],
    focusedInbox: true,
    inboxRules: false,
  });
  assert.equal(legacyMutedFold.toRead, 1);
  assert.equal(legacyMutedFold.items[0]?.kind, "voice_replies");

  // Hidden/muted Reply contributes nothing visible or countable to the Report.
  const replyMutedFold = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    reports: [pairedReport],
    voiceReplies: [pairedReply],
    mutedReplySpeakers: new Set(["session:sdk:finch"]),
    focusedInbox: true,
    inboxRules: true,
  });
  assert.equal(replyMutedFold.toRead, 1);
  const reportOnly = replyMutedFold.items.find((i) => i.kind === "agent_reports")!;
  assert.equal(reportOnly.kind, "agent_reports");
  assert.equal(reportOnly.pairedReplies, undefined);

  // Competing roots: two visible unread roots for req-1 -> neither attaches, req-1 stays standalone.
  const competingReport = mkReport({
    id: "r-2",
    rootId: "r-2",
    sessionId: "sdk:finch",
    author: { key: "session:sdk:finch", name: "Finch", residentProfileId: null },
    title: "Second root",
    body: "Competes for req-1.",
    linkedRequestId: "req-1",
    linkedConversationKey: convA,
  });
  const competingFold = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    reports: [pairedReport, competingReport],
    voiceReplies: [pairedReply],
    focusedInbox: true,
    inboxRules: true,
  });
  assert.equal(competingFold.toRead, 3, "2 reports + 1 standalone reply = 3");
  const compReports = competingFold.items.find((i) => i.kind === "agent_reports")!;
  assert.equal(compReports.kind, "agent_reports");
  assert.equal(compReports.pairedReplies, undefined);
  assert.equal(competingFold.items.some((i) => i.kind === "voice_replies"), true);

  // Partial dismissal hydration under inboxRules: Reports held, so paired Reply stays accessible in standalone Replies.
  const heldFold = foldWhileDismissalsUnknown([pairedReport], [], undefined, {
    inboxRules: true,
    focusedInbox: true,
    voiceReplies: [pairedReply],
  });
  assert.equal(heldFold.toRead, 1);
  assert.equal(heldFold.items[0]?.kind, "voice_replies");

  // Cross-conversation mismatch never pairs even if linkedRequestId matches.
  const mismatchPairs = projectReportReplyPairs({
    visibleReports: [{ ...pairedReport, linkedConversationKey: "conv:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }],
    visibleReplies: [pairedReply],
  });
  assert.equal(mismatchPairs.pairedReplyIds.size, 0);
  assert.equal(reportMatchesReplyIdentity(
    { ...pairedReport, linkedConversationKey: "conv:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    pairedReply,
  ), false);

  // Parity matrix for shared conversationsShareContinuity and reportMatchesReplyIdentity:
  const convB = "conv:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const cases: Array<{
    name: string;
    a: { conversationKey: string | null | undefined; sessionId: string; ownerIdentity: string | null | undefined };
    b: { conversationKey: string | null | undefined; sessionId: string; ownerIdentity: string | null | undefined };
    expected: boolean;
  }> = [
    {
      name: "matching verified conv key across adopted session ids",
      a: { conversationKey: convA, sessionId: "sdk:old", ownerIdentity: "session:sdk:old" },
      b: { conversationKey: convA, sessionId: "sdk:new", ownerIdentity: "session:sdk:new" },
      expected: true,
    },
    {
      name: "mismatched verified conv keys on same session (after reset)",
      a: { conversationKey: convA, sessionId: "sdk:same", ownerIdentity: "session:sdk:same" },
      b: { conversationKey: convB, sessionId: "sdk:same", ownerIdentity: "session:sdk:same" },
      expected: false,
    },
    {
      name: "verified conv key vs isolated fallback key",
      a: { conversationKey: convA, sessionId: "sdk:same", ownerIdentity: "session:sdk:same" },
      b: { conversationKey: "isolated:req-1", sessionId: "sdk:same", ownerIdentity: "session:sdk:same" },
      expected: false,
    },
    {
      name: "matching unverified isolated key with same session and owner",
      a: { conversationKey: "isolated:req-1", sessionId: "sdk:same", ownerIdentity: "session:sdk:same" },
      b: { conversationKey: "isolated:req-1", sessionId: "sdk:same", ownerIdentity: "session:sdk:same" },
      expected: true,
    },
    {
      name: "unverified keys on different sessions",
      a: { conversationKey: "isolated:req-1", sessionId: "sdk:one", ownerIdentity: "session:sdk:one" },
      b: { conversationKey: "isolated:req-1", sessionId: "sdk:two", ownerIdentity: "session:sdk:one" },
      expected: false,
    },
    {
      name: "unverified keys with missing owner identity",
      a: { conversationKey: undefined, sessionId: "sdk:same", ownerIdentity: "session:sdk:same" },
      b: { conversationKey: undefined, sessionId: "sdk:same", ownerIdentity: null },
      expected: false,
    },
  ];
  for (const c of cases) {
    assert.equal(conversationsShareContinuity(c.a, c.b), c.expected, c.name);
    assert.equal(conversationsShareContinuity(c.b, c.a), c.expected, `${c.name} (symmetric)`);
    if (c.a.ownerIdentity && c.b.ownerIdentity) {
      assert.equal(
        reportMatchesReplyIdentity(
          {
            ...pairedReport,
            sessionId: c.a.sessionId,
            author: { ...pairedReport.author, key: c.a.ownerIdentity },
            linkedRequestId: "req-parity",
            linkedConversationKey: c.a.conversationKey ?? undefined,
          },
          {
            ...pairedReply,
            id: "req-parity",
            sessionId: c.b.sessionId,
            author: { ...pairedReply.author, key: c.b.ownerIdentity },
            conversationKey: c.b.conversationKey ?? undefined,
          },
        ),
        c.expected,
        `${c.name} (reportMatchesReplyIdentity parity)`,
      );
    }
  }
});

// ---- 4. Exact-repeat comparison & ReportCard rendering ----

test("comparePairedReplyToReport collapses only provable exact repeats and preserves caveats, truncation, structured Markdown, and pending follow-ups", () => {
  const report = mkReport({ id: "r-1", title: "Migration done", body: "Migration complete. Zero rows dropped." });

  assert.deepEqual(
    comparePairedReplyToReport(report, mkReply({ id: "req-1", text: "Migration complete. Zero rows dropped." })),
    { kind: "exact-repeat", uniqueText: null },
  );
  assert.deepEqual(
    comparePairedReplyToReport(report, mkReply({ id: "req-1", text: "Migration complete. Zero rows dropped.", truncated: true })),
    { kind: "full-original", uniqueText: null },
    "truncated reply is never collapsed",
  );
  assert.deepEqual(
    comparePairedReplyToReport(report, mkReply({ id: "req-1", text: "Migration complete. Zero rows dropped.", followUpTaskId: "t-1" })),
    { kind: "full-original", uniqueText: null },
    "pending follow-up retry is never collapsed",
  );
  assert.deepEqual(
    comparePairedReplyToReport(report, mkReply({
      id: "req-1",
      text: "Migration complete. Zero rows dropped.\n\nCaveat: staging worker still needs a restart.",
    })),
    { kind: "unique-details", uniqueText: "Caveat: staging worker still needs a restart." },
  );
  assert.deepEqual(
    comparePairedReplyToReport(report, mkReply({
      id: "req-1",
      text: "Migration complete, except staging failed with exit 1.",
    })),
    { kind: "full-original", uniqueText: null },
  );

  // Structured Markdown (fenced code) stays expanded even when whitespace normalization matches.
  const fencedReport = mkReport({
    id: "r-code",
    title: "Code change",
    body: "```js\nconst x = 1;\n```",
  });
  assert.deepEqual(
    comparePairedReplyToReport(fencedReport, mkReply({ id: "req-code-1", text: "```js\nconst  x = 1;\n```" })),
    { kind: "full-original", uniqueText: null },
    "whitespace changes inside fenced code never collapse as exact-repeat",
  );
  assert.deepEqual(
    comparePairedReplyToReport(fencedReport, mkReply({ id: "req-code-2", text: "```js\nconst x = 1;\n```" })),
    { kind: "full-original", uniqueText: null },
    "structured Markdown stays expanded intact",
  );

  // Reordered paragraphs never collapse as exact-repeat.
  const orderedReport = mkReport({
    id: "r-order",
    title: "Rollout steps",
    body: "Disable the old writer.\n\nEnable the new writer.",
  });
  assert.deepEqual(
    comparePairedReplyToReport(orderedReport, mkReply({ id: "req-order-1", text: "Enable the new writer.\n\nDisable the old writer." })),
    { kind: "full-original", uniqueText: null },
    "reordered paragraphs are not an exact repeat",
  );
  assert.deepEqual(
    comparePairedReplyToReport(orderedReport, mkReply({ id: "req-order-subset", text: "Enable the new writer." })),
    { kind: "full-original", uniqueText: null },
    "an ordered subset of the Report body is not an exact repeat",
  );
  assert.deepEqual(
    comparePairedReplyToReport(orderedReport, mkReply({ id: "req-order-2", text: "Disable the old writer.\n\nEnable the new writer." })),
    { kind: "exact-repeat", uniqueText: null },
  );

  // Render ReportCard with exact repeat vs unique caveat.
  const dummyControls: InboxReplyControls = {
    targetFor: () => ({ kind: "live", sessionId: "sdk:finch" }),
    onReply: async () => null,
    onFollowUp: async () => null,
    onMarkRead: async () => null,
    onPlay: async () => null,
    onMute: async () => null,
    playing: () => null,
    voiceRevision: 0,
    playUnavailable: async () => null,
  };
  const renderCard = (reply: VoiceReplyItem) =>
    renderToStaticMarkup(
      createElement(
        FeatureFlagsContext.Provider,
        { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } } },
        createElement(ReportCard, {
          report,
          open: true,
          ...reportCardProps(),
          pairedReply: reply,
          replyControls: dummyControls,
          onMarkReadWithReply: async () => null,
          now: T0 + 10_000,
        }),
      ),
    );

  const exactHtml = renderCard(mkReply({ id: "req-1", text: "Migration complete. Zero rows dropped.", deliveryReason: "policy-always" }));
  assert.match(exactHtml, /Additional details/);
  assert.match(exactHtml, /Matching reply repeats this report/);
  assert.match(exactHtml, /Show original/);
  assert.match(exactHtml, /Mark report and reply read/);
  assert.match(exactHtml, /Mark reply read/);

  // Voice "mark read" on a paired Report card must ONLY bind to the Report's own Mark read button,
  // never the paired Reply's "Mark reply read" button that renders earlier in the DOM.
  const markReadVoiceButtons = [...exactHtml.matchAll(/<button[^>]*data-voice-action="mark-read"[^>]*>([^<]*)<\/button>/g)];
  assert.equal(markReadVoiceButtons.length, 1, "exactly one button binds voice mark-read on a paired ReportCard");
  assert.equal(markReadVoiceButtons[0]?.[1], "Mark read", "voice mark-read targets the Report, not the linked Reply");
  assert.doesNotMatch(exactHtml, /data-voice-action="mute-replies"/, "paired Reply mute button does not hijack card voice actions");

  const caveatHtml = renderCard(mkReply({
    id: "req-2",
    text: "Migration complete. Zero rows dropped.\n\nCaveat: staging worker still needs a restart.",
    deliveryReason: "playback-failed",
  }));
  assert.match(caveatHtml, /Additional details/);
  assert.match(caveatHtml, /staging worker still needs a restart/);
  assert.match(caveatHtml, /Show original/);
  assert.match(caveatHtml, /Mark report and reply read/);
  assert.match(caveatHtml, /Reply to original/);
  const caveatVoiceButtons = [...caveatHtml.matchAll(/<button[^>]*data-voice-action="mark-read"[^>]*>([^<]*)<\/button>/g)];
  assert.equal(caveatVoiceButtons.length, 1);
  assert.equal(caveatVoiceButtons[0]?.[1], "Mark read");
});

// ---- 5. Transactional joint read route, atomicity, stale replacement refusal, split reads, and failed write rollback ----

test("POST /api/reports/:id/read-with-reply enforces operator protection, stale version refusal, independent-read isolation, atomic rollback on failure, and post-commit publication", async (t) => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [INBOX_TITLE_BAR_FLAG_ID]: true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  const now = T0;
  const registry = new Registry();
  const events: ServerEvent[] = [];
  registry.subscribe((event) => events.push(event));
  registry.registerSdkSession({ id: "sdk:joint", name: "Finch", cwd: "/repo", agent: "claude", agentSessionId: "native-joint" });
  const s1 = registry.getSession("sdk:joint")!;
  const identity = registry.operatorReplyIdentity(s1.id)!;

  const replies = new ReplyManager(registry, { now: () => now });
  const reports = new ReportManager(registry, { replies, now: () => now });
  t.after(() => {
    reports.stop();
    replies.stop();
  });

  const app = new Hono();
  registerReportRoutes(app, registry, reports);

  // Pair 1: happy path + operator-only / origin checks.
  insertDelivery({ requestId: "req-j1", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  const r1 = await reports.post(s1, { title: "Joint report 1", body: "Summary 1.", requestId: "req-j1" });
  const f1 = replies.confirm(s1.id, "req-j1", { recordId: "rec-j1", text: "Summary 1.\n\nCaveat 1." }, "receipt", "Summary 1.")!;
  f1.file("playback-failed");
  const reply1 = replies.get("req-j1")!;
  const token1 = reportPairSnapshotToken(r1, reply1);

  // Cross-site origin refused (403).
  const crossOrigin = await app.request(`/api/reports/${r1.id}/read-with-reply`, {
    method: "POST",
    headers: { host: "localhost", origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ reportVersion: r1.version, replyId: reply1.id, pairToken: token1 }),
  });
  assert.equal(crossOrigin.status, 403);

  // Agent / Foreman caller refused (403).
  const agentCaller = await app.request(`/api/reports/${r1.id}/read-with-reply`, {
    method: "POST",
    headers: { host: "localhost", "x-harness-token": "agent", "content-type": "application/json" },
    body: JSON.stringify({ reportVersion: r1.version, replyId: reply1.id, pairToken: token1 }),
  });
  assert.equal(agentCaller.status, 403);

  // Stale pairToken refused (409), zero mutations.
  const badToken = await app.request(`/api/reports/${r1.id}/read-with-reply`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ reportVersion: r1.version, replyId: reply1.id, pairToken: "v1:" + "0".repeat(64) }),
  });
  assert.equal(badToken.status, 409);
  assert.equal(reports.get(r1.id)?.readAt, null);
  assert.ok(replies.get("req-j1"));

  // Valid joint read commits both and publishes after commit.
  events.length = 0;
  const okRes = await app.request(`/api/reports/${r1.id}/read-with-reply`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ reportVersion: r1.version, replyId: reply1.id, pairToken: token1 }),
  });
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { report: ReportItem; alreadyRead: boolean };
  assert.equal(okBody.alreadyRead, false);
  assert.equal(okBody.report.readBy, "mark-read");
  assert.equal(replies.get("req-j1"), null);
  assert.equal(events.some((e) => e.type === "report_upsert" && e.report.id === r1.id && e.report.readBy === "mark-read"), true);
  assert.equal(events.some((e) => e.type === "voice_reply_remove" && e.id === "req-j1" && e.reason === "read"), true);

  // Pair 2: stale replacement refuses rather than retargeting.
  insertDelivery({ requestId: "req-j2", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  const r2v1 = await reports.post(s1, { title: "v1", body: "v1 body", requestId: "req-j2" });
  const f2 = replies.confirm(s1.id, "req-j2", { recordId: "rec-j2", text: "v1 caveat" }, "receipt", "v1")!;
  f2.file("playback-failed");
  const reply2 = replies.get("req-j2")!;
  const staleToken = reportPairSnapshotToken(r2v1, reply2);
  const r2v2 = await reports.post(s1, { title: "v2", body: "v2 body", replaces: r2v1.id });
  assert.equal(r2v2.version, 2);

  const staleRes = await app.request(`/api/reports/${r2v1.id}/read-with-reply`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ reportVersion: 1, replyId: reply2.id, pairToken: staleToken }),
  });
  assert.equal(staleRes.status, 409);
  assert.equal((await staleRes.json() as { code?: string }).code, "stale-report");
  assert.equal(reports.get(r2v2.id)?.readAt, null, "replacement v2 was never retargeted");
  assert.ok(replies.get("req-j2"), "reply stays unread");

  // Reading Report alone NEVER clears paired Reply by inference; subsequent joint read refuses and preserves first read reason.
  reports.markRead(r2v2.id, "mark-all");
  assert.ok(replies.get("req-j2"), "reading Report alone leaves Reply unread");
  const afterSingleRead = await app.request(`/api/reports/${r2v2.id}/read-with-reply`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ reportVersion: 2, replyId: reply2.id, pairToken: reportPairSnapshotToken(r2v2, reply2) }),
  });
  assert.equal(afterSingleRead.status, 409);
  assert.ok(replies.get("req-j2"), "joint read refuses rather than clearing Reply after Report was read separately");
  assert.equal(reports.get(r2v2.id)?.readBy, "mark-all", "first read reason preserved");

  // Pair 3: Report Mark all read leaves paired Reply unread.
  insertDelivery({ requestId: "req-j3", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  const r3 = await reports.post(s1, { title: "Bulk target", body: "Body 3.", requestId: "req-j3" });
  const f3 = replies.confirm(s1.id, "req-j3", { recordId: "rec-j3", text: "Caveat 3." }, "receipt", "Body 3.")!;
  f3.file("playback-failed");
  const markAll = await app.request("/api/reports/read-all", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ ids: [r3.id] }),
  });
  assert.equal(markAll.status, 200);
  assert.equal(reports.get(r3.id)?.readBy, "mark-all");
  assert.ok(replies.get("req-j3"), "Report Mark all read never consumes paired Reply");

  // Pair 4: Failed joint write rolls back BOTH mutations and emits zero events.
  insertDelivery({ requestId: "req-j4", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  const r4 = await reports.post(s1, { title: "Atomic rollback", body: "Body 4.", requestId: "req-j4" });
  const f4 = replies.confirm(s1.id, "req-j4", { recordId: "rec-j4", text: "Caveat 4." }, "receipt", "Body 4.")!;
  f4.file("playback-failed");
  const reply4 = replies.get("req-j4")!;
  const failingReports = new ReportManager(registry, {
    now: () => now,
    replies: {
      openRequestFor: (sid) => replies.openRequestFor(sid),
      reportPosted: (rid) => replies.reportPosted(rid),
      resolveReportRequest: (sid, opts) => replies.resolveReportRequest(sid, opts),
      inspectReplyForPair: (rid) => replies.inspectReplyForPair(rid),
      handleReplyForPairInTransaction: () => false, // Simulate failed Reply write inside transaction.
      publishReplyHandled: (rid, by) => replies.publishReplyHandled(rid, by),
    },
  });
  t.after(() => failingReports.stop());
  events.length = 0;
  const failedJoint = failingReports.markReadWithReply(r4.id, {
    reportVersion: r4.version,
    replyId: reply4.id,
    pairToken: reportPairSnapshotToken(r4, reply4),
  });
  assert.equal(failedJoint.ok, false);
  assert.equal(reports.get(r4.id)?.readAt, null, "Report read rolled back when Reply write failed");
  assert.ok(replies.get("req-j4"), "Reply stayed unread");
  assert.equal(events.length, 0, "no SSE event published when joint transaction rolled back");
});

test("POST /api/reports/:id/read-with-reply covers every refusal outcome (hidden/muted, expired, protected, in-flight follow-up, dismissed report, competing roots, not-paired, reply handled separately) with zero mutations", async (t) => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [INBOX_TITLE_BAR_FLAG_ID]: true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  let now = T0;
  const registry = new Registry();
  registry.registerSdkSession({
    id: "sdk:refusals",
    name: "Finch",
    cwd: "/repo",
    agent: "claude",
    agentSessionId: "native-refusals",
  });
  const s1 = registry.getSession("sdk:refusals")!;
  const identity = registry.operatorReplyIdentity(s1.id)!;

  const replies = new ReplyManager(registry, { now: () => now });
  const reports = new ReportManager(registry, { replies, now: () => now });
  t.after(() => {
    reports.stop();
    replies.stop();
  });

  const app = new Hono();
  registerReportRoutes(app, registry, reports);

  const callJoint = (reportId: string, body: { reportVersion: number; replyId: string; pairToken: string }) =>
    app.request(`/api/reports/${reportId}/read-with-reply`, {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const createPair = async (requestId: string, title: string) => {
    insertDelivery({ requestId, sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
    const report = await reports.post(s1, { title, body: `Body for ${title}.`, requestId });
    const filing = replies.confirm(s1.id, requestId, { recordId: `rec-${requestId}`, text: `Caveat for ${title}.` }, "receipt", title)!;
    filing.file("playback-failed");
    const reply = replies.get(requestId)!;
    return { report, reply, pairToken: reportPairSnapshotToken(report, reply) };
  };

  const assertBothUnchanged = (reportId: string, replyId: string, label: string) => {
    assert.equal(reports.get(reportId)?.readAt, null, `${label}: report stays unread`);
    const row = openDb().prepare("SELECT state, handled_at FROM voice_replies WHERE request_id = ?").get(replyId) as { state: string; handled_at: number | null };
    assert.equal(row.state, "filed", `${label}: reply stays filed`);
    assert.equal(row.handled_at, null, `${label}: reply has no handled_at`);
  };

  // 1. Hidden Reply (muted author + Replies category off).
  const pHiddenReply = await createPair("req-ref-hidden-reply", "Hidden reply");
  replies.mute(pHiddenReply.reply.author.key);
  let res = await callJoint(pHiddenReply.report.id, {
    reportVersion: pHiddenReply.report.version,
    replyId: pHiddenReply.reply.id,
    pairToken: pHiddenReply.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "hidden");
  assertBothUnchanged(pHiddenReply.report.id, pHiddenReply.reply.id, "muted reply");
  replies.unmute(pHiddenReply.reply.author.key);

  setUiConfig({ inbox: { ...UI_CONFIG_DEFAULTS.inbox, categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, replies: false } } });
  res = await callJoint(pHiddenReply.report.id, {
    reportVersion: pHiddenReply.report.version,
    replyId: pHiddenReply.reply.id,
    pairToken: pHiddenReply.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "hidden");
  assertBothUnchanged(pHiddenReply.report.id, pHiddenReply.reply.id, "replies category off");
  setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox });

  // 2. Expired Reply (filed_at older than retention cutoff).
  const pExpired = await createPair("req-ref-expired", "Expired reply");
  openDb().prepare("UPDATE voice_replies SET filed_at = ? WHERE request_id = ?")
    .run(now - 30 * 86_400_000, pExpired.reply.id);
  res = await callJoint(pExpired.report.id, {
    reportVersion: pExpired.report.version,
    replyId: pExpired.reply.id,
    pairToken: pExpired.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "expired");
  assertBothUnchanged(pExpired.report.id, pExpired.reply.id, "expired reply");

  // 3. Protected Reply via follow_up_task_id and via reply_request_id.
  const pReplyFollowUp = await createPair("req-ref-reply-fu", "Reply follow-up");
  openDb().prepare("UPDATE voice_replies SET follow_up_task_id = ? WHERE request_id = ?")
    .run("task-reply-fu", pReplyFollowUp.reply.id);
  res = await callJoint(pReplyFollowUp.report.id, {
    reportVersion: pReplyFollowUp.report.version,
    replyId: pReplyFollowUp.reply.id,
    pairToken: pReplyFollowUp.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "protected");
  assertBothUnchanged(pReplyFollowUp.report.id, pReplyFollowUp.reply.id, "reply follow_up_task_id");

  const pReplyReq = await createPair("req-ref-reply-req", "Reply request id");
  openDb().prepare("UPDATE voice_replies SET reply_request_id = ? WHERE request_id = ?")
    .run("req-child-reply", pReplyReq.reply.id);
  res = await callJoint(pReplyReq.report.id, {
    reportVersion: pReplyReq.report.version,
    replyId: pReplyReq.reply.id,
    pairToken: pReplyReq.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "protected");
  assertBothUnchanged(pReplyReq.report.id, pReplyReq.reply.id, "reply reply_request_id");

  // 4. Protected Report via follow_up_task_id and via in-flight reports.followUp (protectedFollowUpIds).
  const pReportFollowUp = await createPair("req-ref-report-fu", "Report follow-up");
  openDb().prepare("UPDATE reports SET follow_up_task_id = ? WHERE id = ?")
    .run("task-report-fu", pReportFollowUp.report.id);
  res = await callJoint(pReportFollowUp.report.id, {
    reportVersion: pReportFollowUp.report.version,
    replyId: pReportFollowUp.reply.id,
    pairToken: pReportFollowUp.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "protected");
  assertBothUnchanged(pReportFollowUp.report.id, pReportFollowUp.reply.id, "report follow_up_task_id");

  // In-flight followUp on Report + in-flight followUp on Reply (using an ended session with a repository).
  registry.registerSdkSession({
    id: "sdk:ended-fu",
    name: "Wren",
    cwd: "/repo",
    repoRoot: "/repo",
    agent: "claude",
    agentSessionId: "native-ended-fu",
  });
  const sEnded = registry.getSession("sdk:ended-fu")!;
  const endedIdentity = registry.operatorReplyIdentity(sEnded.id)!;
  insertDelivery({ requestId: "req-ref-inflight-report", sessionId: sEnded.id, callerIdentity: endedIdentity, deliveredAt: now });
  const rInflight = await reports.post(sEnded, { title: "In-flight report", body: "Summary.", requestId: "req-ref-inflight-report" });
  const fInflight = replies.confirm(sEnded.id, "req-ref-inflight-report", { recordId: "rec-ir", text: "Caveat." }, "receipt", "Summary.")!;
  fInflight.file("playback-failed");
  const replyInflight = replies.get("req-ref-inflight-report")!;
  const tokenInflight = reportPairSnapshotToken(rInflight, replyInflight);

  insertDelivery({ requestId: "req-ref-inflight-reply", sessionId: sEnded.id, callerIdentity: endedIdentity, deliveredAt: now });
  const rInflightReply = await reports.post(sEnded, { title: "In-flight reply", body: "Summary 2.", requestId: "req-ref-inflight-reply" });
  const fInflightReply = replies.confirm(sEnded.id, "req-ref-inflight-reply", { recordId: "rec-irp", text: "Caveat 2." }, "receipt", "Summary 2.")!;
  fInflightReply.file("playback-failed");
  const replyInflight2 = replies.get("req-ref-inflight-reply")!;
  const tokenInflight2 = reportPairSnapshotToken(rInflightReply, replyInflight2);

  // Mark session exited through the public driver event path so followUp proceeds into FollowUpTaskPort.
  registry.applyDriverEvent(sEnded.id, { kind: "exited", reason: "completed", resumable: false });
  let releaseCreate!: () => void;
  const createWait = new Promise<void>((resolve) => { releaseCreate = resolve; });
  let enteredCreate!: () => void;
  const createEntered = new Promise<void>((resolve) => { enteredCreate = resolve; });
  const inflightReportPromise = reports.followUp(rInflight.id, "Investigate further", {
    create: async () => {
      enteredCreate();
      await createWait;
      return { ok: false, status: 503, error: "paused for test" };
    },
    exists: () => false,
    dispatch: async () => ({ ok: false, error: "unused" }),
  });
  await createEntered;
  // follow_up_task_id is still NULL here, so ONLY protectedFollowUpIds refuses the joint read.
  res = await callJoint(rInflight.id, {
    reportVersion: rInflight.version,
    replyId: replyInflight.id,
    pairToken: tokenInflight,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "protected");
  assertBothUnchanged(rInflight.id, replyInflight.id, "in-flight report followUp");
  releaseCreate();
  await inflightReportPromise;
  // Once the in-flight followUp settles (and with no recorded task id), joint read succeeds cleanly.
  res = await callJoint(rInflight.id, {
    reportVersion: rInflight.version,
    replyId: replyInflight.id,
    pairToken: tokenInflight,
  });
  assert.equal(res.status, 200, "joint read succeeds once in-flight report follow-up settles");

  // In-flight followUp on Reply (protectedActionIds > 0, with follow_up_task_id still NULL).
  let releaseReplyCreate!: () => void;
  const replyCreateWait = new Promise<void>((resolve) => { releaseReplyCreate = resolve; });
  let enteredReplyCreate!: () => void;
  const replyCreateEntered = new Promise<void>((resolve) => { enteredReplyCreate = resolve; });
  const inflightReplyPromise = replies.followUp(replyInflight2.id, "Retry on reply", {
    create: async () => {
      enteredReplyCreate();
      await replyCreateWait;
      return { ok: false, status: 503, error: "paused for test" };
    },
    exists: () => false,
    dispatch: async () => ({ ok: false, error: "unused" }),
  });
  await replyCreateEntered;
  res = await callJoint(rInflightReply.id, {
    reportVersion: rInflightReply.version,
    replyId: replyInflight2.id,
    pairToken: tokenInflight2,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "protected");
  assertBothUnchanged(rInflightReply.id, replyInflight2.id, "in-flight reply followUp");
  releaseReplyCreate();
  await inflightReplyPromise;

  // 5. Hidden / dismissed Report (dismissed under inbox-title-bar, Reports category off, and legacy mute with title-bar off).
  const pHiddenReport = await createPair("req-ref-hidden-report", "Hidden report");
  openDb().prepare("INSERT OR REPLACE INTO attention_dismissals (item_id, occurrence, dismissed_at) VALUES (?, ?, ?)")
    .run(reportDismissalKey(pHiddenReport.report.rootId).itemId, FOREVER_OCCURRENCE, now);
  res = await callJoint(pHiddenReport.report.id, {
    reportVersion: pHiddenReport.report.version,
    replyId: pHiddenReport.reply.id,
    pairToken: pHiddenReport.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "hidden");
  assertBothUnchanged(pHiddenReport.report.id, pHiddenReport.reply.id, "dismissed report");
  openDb().exec("DELETE FROM attention_dismissals;");

  setUiConfig({ inbox: { ...UI_CONFIG_DEFAULTS.inbox, categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, reports: false } } });
  res = await callJoint(pHiddenReport.report.id, {
    reportVersion: pHiddenReport.report.version,
    replyId: pHiddenReport.reply.id,
    pairToken: pHiddenReport.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "hidden");
  assertBothUnchanged(pHiddenReport.report.id, pHiddenReport.reply.id, "reports category off");
  setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox });

  applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: false });
  reports.mute(pHiddenReport.report.author.key);
  res = await callJoint(pHiddenReport.report.id, {
    reportVersion: pHiddenReport.report.version,
    replyId: pHiddenReport.reply.id,
    pairToken: pHiddenReport.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "hidden");
  assertBothUnchanged(pHiddenReport.report.id, pHiddenReport.reply.id, "legacy muted report");
  reports.unmute(pHiddenReport.report.author.key);
  applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: true });

  // 6. Competing visible roots at the endpoint -> 409 stale-pair, neither mutates.
  const pComp = await createPair("req-ref-competing", "Competing root 1");
  const rComp2 = await reports.post(s1, { title: "Competing root 2", body: "Second root.", requestId: "req-ref-competing" });
  res = await callJoint(pComp.report.id, {
    reportVersion: pComp.report.version,
    replyId: pComp.reply.id,
    pairToken: pComp.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "stale-pair");
  assertBothUnchanged(pComp.report.id, pComp.reply.id, "competing roots");
  assert.equal(reports.get(rComp2.id)?.readAt, null, "competing root 2 stays unread");

  // 7. Not paired (standalone unlinked Report + unrelated Reply) -> 409 not-paired, neither mutates.
  openDb().prepare("UPDATE operator_request_deliveries SET final_record_id = 'settled-' || request_id WHERE session_id = ? AND final_record_id IS NULL").run(s1.id);
  const standaloneReport = await reports.post(s1, { title: "Unlinked standalone", body: "No request." });
  assert.equal(standaloneReport.linkedRequestId, undefined);
  res = await callJoint(standaloneReport.id, {
    reportVersion: standaloneReport.version,
    replyId: pHiddenReport.reply.id,
    pairToken: reportPairSnapshotToken(standaloneReport, pHiddenReport.reply),
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "not-paired");
  assertBothUnchanged(standaloneReport.id, pHiddenReport.reply.id, "not-paired");

  // 8. Reply already handled separately -> 409 stale-pair, Report stays unread.
  const pSplitReply = await createPair("req-ref-split-reply", "Reply handled first");
  assert.ok(replies.markRead(pSplitReply.reply.id));
  res = await callJoint(pSplitReply.report.id, {
    reportVersion: pSplitReply.report.version,
    replyId: pSplitReply.reply.id,
    pairToken: pSplitReply.pairToken,
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "stale-pair");
  assert.equal(reports.get(pSplitReply.report.id)?.readAt, null, "report stays unread after reply handled separately");

  // 9. Both already read/handled: idempotent 200 for verified pair, 409 not-paired for unrelated pair.
  reports.markRead(pSplitReply.report.id, "mark-read");
  res = await callJoint(pSplitReply.report.id, {
    reportVersion: pSplitReply.report.version,
    replyId: pSplitReply.reply.id,
    pairToken: pSplitReply.pairToken,
  });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { alreadyRead?: boolean }).alreadyRead, true);

  reports.markRead(standaloneReport.id, "mark-read");
  res = await callJoint(standaloneReport.id, {
    reportVersion: standaloneReport.version,
    replyId: pSplitReply.reply.id,
    pairToken: reportPairSnapshotToken(standaloneReport, pSplitReply.reply),
  });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { code?: string }).code, "not-paired");
});

test("deep-linked pinnedCard Report stays isolated from live paired Replies in AttentionInbox", async () => {
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");

  const convKey = "conv:cccccccccccccccccccccccccccccccc";
  const pinnedReadReport = mkReport({
    id: "r-pinned-1",
    rootId: "r-pinned-1",
    sessionId: "sdk:finch",
    title: "Archived deep-linked report",
    body: "Historical report body.",
    readAt: T0 - 5_000,
    readBy: "mark-read",
    linkedRequestId: "req-pinned-live",
    linkedConversationKey: convKey,
  });
  const liveMatchingReply = mkReply({
    id: "req-pinned-live",
    sessionId: "sdk:finch",
    text: "Live unread caveat that must stay in Replies.",
    conversationKey: convKey,
    deliveryReason: "playback-failed",
  });

  const fold = foldAttention({
    reviews: [],
    ensembles: [],
    sessions: [mkSession({ id: "sdk:finch", name: "Finch" })],
    reports: [pinnedReadReport],
    voiceReplies: [liveMatchingReply],
    focusedInbox: true,
    inboxRules: true,
  });
  const splitEntries = inboxSplitEntries(fold, [], pinnedReadReport, { focusedInbox: true });
  const pinnedEntry = splitEntries.find((entry) => entry.type === "pinned");
  const replyEntry = splitEntries.find((entry) => entry.type === "item" && entry.item.kind === "voice_replies");
  assert.ok(pinnedEntry, "pinned entry present in splitEntries");
  assert.ok(replyEntry, "live Reply stays listed separately in splitEntries");
  assert.equal(entryPairedReply(pinnedEntry), null, "pinned entry carries no pairedReply");
  assert.equal(entryHoldsReply(pinnedEntry, liveMatchingReply.id), false, "pinned entry never absorbs live Reply");
  assert.equal(entryHoldsReply(replyEntry, liveMatchingReply.id), true, "standalone Reply entry owns the live Reply");

  const html = renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: true, [INBOX_TITLE_BAR_FLAG_ID]: true } } },
      withOverlayHost(
        createElement(AttentionInbox, {
          fold,
          titleBar: true,
          focusEntryKey: `pinned:${pinnedReadReport.id}`,
          pinned: { status: "ready", report: pinnedReadReport },
          onClose: () => {},
          onDismiss: async () => null,
          onOpenEnsemble: () => {},
          onOpenSession: () => {},
          reports: {
            openReportId: pinnedReadReport.id,
            onToggle: () => {},
            onMarkRead: async () => null,
            onMarkReadWithReply: async () => null,
            onMarkAllRead: async () => null,
            onMute: async () => null,
            targetFor: () => ({ kind: "live" as const, sessionId: "sdk:finch" }),
            sessionFor: () => ({ kind: "open" as const, sessionId: "sdk:finch" }),
            onReply: async () => null,
            onFollowUp: async () => null,
            onPublish: () => {},
            onOpenDocument: () => {},
            onOpenArchive: () => {},
            mutedAuthors: new Set<string>(),
            publishStateFor: () => ({ busy: false, refusal: null }),
          },
          replies: {
            targetFor: () => ({ kind: "live" as const, sessionId: "sdk:finch" }),
            onReply: async () => null,
            onFollowUp: async () => null,
            onMarkRead: async () => null,
            onPlay: async () => null,
            onMute: async () => null,
            playing: () => null,
            voiceRevision: 0,
            playUnavailable: async () => null,
          },
        }),
      ),
    ),
  );

  assert.match(html, /Opened from a notification/);
  assert.match(html, /Archived deep-linked report/);
  assert.doesNotMatch(html, /Additional details/, "pinned deep-linked report must never render Additional details");
  assert.doesNotMatch(html, /Mark report and reply read/, "pinned deep-linked report must never offer joint read");
  assert.match(html, /Live unread caveat that must stay in Replies/, "live matching Reply stays visible in the Inbox list");
});

// ---- 6. Spoken/held cue destination update, both policies (unspoken vs always), and live rollback ----

test("visible verified Report updates spoken cue destination, both policies behave as specified, and turning focused-inbox off rolls back cleanly", async (t) => {
  enableFlags(t, {
    voice: true,
    "voice-spoken-replies": true,
    "voice-inbox-replies": true,
    [INBOX_TITLE_BAR_FLAG_ID]: true,
    [FOCUSED_INBOX_FLAG_ID]: true,
  });

  const now = T0;
  const registry = new Registry();
  registry.registerSdkSession({ id: "sdk:cue", name: "Finch", cwd: "/repo", agent: "claude", agentSessionId: "native-cue" });
  const s1 = registry.getSession("sdk:cue")!;
  const identity = registry.operatorReplyIdentity(s1.id)!;

  const replies = new ReplyManager(registry, { now: () => now });
  const reports = new ReportManager(registry, { replies, now: () => now });
  t.after(() => {
    reports.stop();
    replies.stop();
  });

  // Hide Replies category: without a visible verified Report, cue points to conversation.
  setUiConfig({ inbox: { ...UI_CONFIG_DEFAULTS.inbox, categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, replies: false } } });
  insertDelivery({ requestId: "req-cue-1", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  replies.stage(s1.id, "req-cue-1", { takeaway: "Checks passed.", covers: false });
  const filingNoReport = replies.confirm(
    s1.id,
    "req-cue-1",
    { recordId: "rec-cue-1", text: "Checks passed. See https://example.com/pr/1" },
    "receipt",
    "Checks passed.",
  )!;
  assert.equal(filingNoReport.cue, REPLY_IN_CONVERSATION);
  assert.equal(filingNoReport.tail("takeaway"), null);

  // Post a verified visible Report for req-cue-1: cue and tail now reflect the visible inbox Report!
  const boundReport = await reports.post(s1, { title: "Checks passed", body: "Details in report.", requestId: "req-cue-1" });
  assert.equal(filingNoReport.cue, REPLY_IN_INBOX);
  assert.equal(filingNoReport.tail("takeaway"), REPLY_MORE_IN_INBOX);

  // Dismiss that Report root: destination immediately falls back to conversation!
  openDb().prepare("INSERT OR REPLACE INTO attention_dismissals (item_id, occurrence, dismissed_at) VALUES (?, ?, ?)")
    .run(reportDismissalKey(boundReport.rootId).itemId, FOREVER_OCCURRENCE, now);
  assert.equal(filingNoReport.cue, REPLY_IN_CONVERSATION);
  assert.equal(filingNoReport.tail("takeaway"), null);
  openDb().exec("DELETE FROM attention_dismissals;");
  setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox });

  // Complete speech without extras under `unspoken`: zero unread Replies (only the Report).
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
  insertDelivery({ requestId: "req-complete-unspoken", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  const rUnspoken = await reports.post(s1, { title: "All checks passed", body: "All checks passed.", requestId: "req-complete-unspoken" });
  replies.stage(s1.id, "req-complete-unspoken", { takeaway: "All checks passed.", covers: true });
  const fUnspoken = replies.confirm(
    s1.id,
    "req-complete-unspoken",
    { recordId: "rec-cu", text: "All checks passed." },
    "receipt",
    "All checks passed.",
  )!;
  fUnspoken.handedOff("takeaway");
  fUnspoken.settled("finished");
  assert.equal(replies.get("req-complete-unspoken"), null, "complete speech under unspoken leaves only the Report");
  assert.ok(reports.get(rUnspoken.id));

  // Complete speech without extras under `always`: Report + accessible paired original Reply.
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
  insertDelivery({ requestId: "req-complete-always", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  const rAlways = await reports.post(s1, { title: "All checks passed", body: "All checks passed.", requestId: "req-complete-always" });
  replies.stage(s1.id, "req-complete-always", { takeaway: "All checks passed.", covers: true });
  const fAlways = replies.confirm(
    s1.id,
    "req-complete-always",
    { recordId: "rec-ca", text: "All checks passed." },
    "receipt",
    "All checks passed.",
  )!;
  fAlways.handedOff("takeaway");
  fAlways.settled("finished");
  const alwaysReply = replies.get("req-complete-always");
  assert.ok(alwaysReply, "always retains the paired original even after complete speech");
  assert.equal(comparePairedReplyToReport(rAlways, alwaysReply).kind, "exact-repeat");

  // Pending supplemental Reply awaiting outcome when a verified Report is posted under focused-inbox:
  // turning focused-inbox OFF before the incomplete answer settles must still file the caveat rather
  // than discarding it as a legacy substitution.
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
  insertDelivery({ requestId: "req-pending-caveat", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  const fPendingCaveat = replies.confirm(
    s1.id,
    "req-pending-caveat",
    { recordId: "rec-pc", text: "Migration complete.\n\nCaveat: worker restart still pending." },
    "receipt",
    "Migration complete.",
  )!;
  const rVerifiedBeforeOff = await reports.post(s1, {
    title: "Migration complete",
    body: "Migration complete.",
    requestId: "req-pending-caveat",
  });
  assert.equal(rVerifiedBeforeOff.linkedRequestId, "req-pending-caveat");

  // Live rollback: turning focused-inbox OFF strips linkedRequestId from live reports, keeps existing
  // retained Replies accessible, preserves pending supplemental Replies whose verified Report posted
  // under focused-inbox, and restores legacy substitution for NEW work only.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  assert.equal(reports.get(rAlways.id)?.linkedRequestId, undefined);
  assert.ok(replies.get("req-complete-always"), "existing retained Reply stays accessible after rollback");
  fPendingCaveat.file("playback-failed");
  assert.equal(
    replies.get("req-pending-caveat")?.text,
    "Migration complete.\n\nCaveat: worker restart still pending.",
    "pending supplemental Reply still files when Focused Inbox is turned off before it settles",
  );

  // New work with focused-inbox OFF uses legacy substitution.
  insertDelivery({ requestId: "req-legacy-new", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  const fLegacy = replies.confirm(
    s1.id,
    "req-legacy-new",
    { recordId: "rec-ln", text: "Legacy text." },
    "receipt",
    "Legacy text.",
  )!;
  fLegacy.file("playback-failed");
  assert.ok(replies.get("req-legacy-new"));
  // Mark prior requests settled so req-legacy-open is the sole open request for legacy openRequestFor.
  openDb().prepare("UPDATE operator_request_deliveries SET final_record_id = 'settled-' || request_id WHERE session_id = ? AND final_record_id IS NULL").run(s1.id);
  // Insert a fresh open request for legacy openRequestFor test:
  insertDelivery({ requestId: "req-legacy-open", sessionId: s1.id, callerIdentity: identity, deliveredAt: now });
  const rLegacyNew = await reports.post(s1, { title: "Legacy post", body: "Substitutes." });
  assert.equal(rLegacyNew.linkedRequestId, undefined);
  const fLegacyAfter = replies.confirm(
    s1.id,
    "req-legacy-open",
    { recordId: "rec-lo", text: "Should be discarded under legacy substitution." },
    "receipt",
    "Should be discarded.",
  )!;
  fLegacyAfter.file("playback-failed");
  assert.equal(replies.get("req-legacy-open"), null, "legacy substitution restored for new work when preview is off");
});
