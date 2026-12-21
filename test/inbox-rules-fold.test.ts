import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReviewItem, Session } from "../src/shared/types.ts";
import type { Stall } from "../src/shared/stall.ts";
import {
  FOREVER_OCCURRENCE,
  foldAttention,
  foldWhileDismissalsUnknown,
  inboxFigures,
  isStallDismissed,
  reportDismissalKey,
  stallDismissalKey,
  stallRuleDismissalKey,
  type AttentionInput,
} from "../src/shared/inbox/index.ts";
import { INBOX_CATEGORIES } from "../src/shared/inbox/categories.ts";
import { mkReport } from "./helpers/report-fixture.ts";
import { mkSession } from "./helpers/session-fixture.ts";

// The `inbox-title-bar` flag's rules in the shared fold: Stuck snoozes, rule-scoped Stuck
// dismissals, report dismissal by root, and mutes that no longer hide reports. Every case is
// folded both ways where the flag changes the answer, because the one difference the plan's
// count contract names between the preview's `asks` and today's `total` is a Stuck row set
// aside on an amber session.

const T = 1_800_000_000_000;
const HOUR = 60 * 60_000;

function stall(sessionId: string, over: Partial<Stall> = {}): Stall {
  return {
    sessionId,
    kind: "silent-working",
    forMs: 12 * 60_000,
    reason: "working 12m with no activity",
    facts: { kind: "silent-working", activity: null, quietSince: 0 },
    fingerprint: '{"kind":"silent-working"}',
    ...over,
  };
}

function review(over: Partial<ReviewItem> & { id: string; sessionId: string }): ReviewItem {
  return {
    kind: "input",
    title: "Which parser?",
    body: "Which parser should I use?",
    status: "pending",
    response: null,
    createdAt: 1000,
    resolvedAt: null,
    ...over,
  };
}

const amber = () => mkSession({ id: "s-amber", state: "awaiting_input", activity: "Needs approval: Bash" });
const idle = () => mkSession({ id: "s-idle", state: "idle" });
const working = () => mkSession({ id: "s-work", state: "working" });

function folds(
  sessions: Session[],
  stalls: Stall[],
  opts: { dismissed?: Map<string, string>; snoozes?: AttentionInput["snoozes"]; now?: number; categories?: AttentionInput["categories"] } = {},
) {
  const base = { sessions, reviews: [], ensembles: [], stalls, dismissed: opts.dismissed ?? new Map() };
  const preview = foldAttention({
    ...base,
    inboxRules: true,
    ...(opts.snoozes ? { snoozes: opts.snoozes } : {}),
    now: opts.now ?? T,
    ...(opts.categories ? { categories: opts.categories } : {}),
  });
  const today = foldAttention(base);
  return { asks: inboxFigures(preview).asks, preview, total: today.total, today };
}

const snoozed = (itemId: string, rule: string, until = T + HOUR) =>
  new Map([[itemId, { rule, until }]]) as AttentionInput["snoozes"];

test("rule-scoped dismissal hides any fingerprint of its kind; the legacy key still matches only its fingerprint", () => {
  const first = stall("s-1");
  const moved = stall("s-1", { fingerprint: '{"kind":"silent-working","n":2}' });
  const rule = stallRuleDismissalKey("s-1", "silent-working");
  assert.deepEqual(rule, { itemId: "stuck:s-1:rule:silent-working", occurrence: FOREVER_OCCURRENCE });
  const byRule = new Map([[rule.itemId, rule.occurrence]]);
  assert.ok(isStallDismissed(first, byRule, true));
  assert.ok(isStallDismissed(moved, byRule, true));
  assert.ok(!isStallDismissed(stall("s-1", { kind: "escalated", fingerprint: "e" }), byRule, true), "another rule shows");
  assert.ok(!isStallDismissed(stall("s-2"), byRule, true), "another session shows");
  assert.ok(!isStallDismissed(first, byRule), "without the preview a rule row is not read");

  const legacy = stallDismissalKey("s-1", first);
  const byLegacy = new Map([[legacy.itemId, legacy.occurrence]]);
  assert.ok(isStallDismissed(first, byLegacy, true), "a dismissal stored before the flag keeps working");
  assert.ok(isStallDismissed(first, byLegacy));
  assert.ok(!isStallDismissed(moved, byLegacy));
});

test("dismissing rule A and then rule B leaves both stored, and either stall stays hidden", () => {
  const a = stallRuleDismissalKey("s-idle", "silent-working");
  const b = stallRuleDismissalKey("s-idle", "unfinished-work");
  const dismissed = new Map([[a.itemId, a.occurrence], [b.itemId, b.occurrence]]);
  assert.equal(dismissed.size, 2, "two rules are two rows, never one overwriting the other");
  for (const kind of ["silent-working", "unfinished-work"] as const) {
    const { preview } = folds([idle()], [stall("s-idle", { kind, fingerprint: `${kind}-x` })], { dismissed });
    assert.equal(preview.items.length, 0, kind);
  }
  const { preview } = folds([idle()], [stall("s-idle", { kind: "escalated", fingerprint: "e" })], { dismissed });
  assert.deepEqual(preview.items.map((item) => item.kind), ["session_stuck"]);
});

test("amber attribution: a Stuck row set aside claims its session under the preview only", () => {
  // The only action is the Stuck row: asks 1, total 1.
  const plain = folds([amber()], [stall("s-amber")]);
  assert.equal(plain.asks, 1);
  assert.equal(plain.total, 1);
  assert.deepEqual(plain.preview.items.map((i) => i.kind), ["session_stuck"]);

  // Snoozed: asks 0 and no Waiting on you row. Today has no snooze, so its total stays 1.
  const held = folds([amber()], [stall("s-amber")], { snoozes: snoozed("stuck:s-amber", "silent-working") });
  assert.equal(held.asks, 0);
  assert.deepEqual(held.preview.items, []);
  assert.equal(held.preview.snoozedStuck?.length, 1);
  assert.equal(held.total, 1);

  // Dismissed for its rule: asks 0, no backstop row. Without the flag the same dismissal (here the
  // legacy key, which is what today writes) lapses on an amber session and is redrawn as
  // Waiting on you, so today's total is 1. This is the one difference the count contract names.
  const legacy = stallDismissalKey("s-amber", stall("s-amber"));
  const rule = stallRuleDismissalKey("s-amber", "silent-working");
  const dismissed = new Map([[legacy.itemId, legacy.occurrence], [rule.itemId, rule.occurrence]]);
  const gone = folds([amber()], [stall("s-amber")], { dismissed });
  assert.equal(gone.asks, 0);
  assert.deepEqual(gone.preview.items, []);
  assert.equal(gone.total, 1);
  assert.deepEqual(gone.today.items.map((i) => i.kind), ["session_blocked"]);

  // After the sweep cleared an expired snooze, with the stall persisting, it counts again.
  const back = folds([amber()], [stall("s-amber")], { snoozes: new Map() });
  assert.equal(back.asks, 1);
});

test("working sessions never surface Stuck or snoozed Stuck rows in the Inbox", () => {
  for (const kind of ["silent-working", "unfinished-work", "workflow-parked", "escalated"] as const) {
    const { asks, preview, total, today } = folds([working()], [stall("s-work", { kind, fingerprint: `${kind}-w` })], {
      snoozes: snoozed("stuck:s-work", kind),
    });
    assert.equal(asks, 0, kind);
    assert.equal(total, 0, kind);
    assert.deepEqual(preview.items, [], kind);
    assert.deepEqual(today.items, [], kind);
    assert.deepEqual(preview.snoozedStuck, [], kind);
  }
});

test("non-amber attribution: snooze and rule dismissal lower asks while today's total keeps its own rule", () => {
  const plain = folds([idle()], [stall("s-idle")]);
  assert.equal(plain.asks, 1);
  assert.equal(plain.total, 1);

  const held = folds([idle()], [stall("s-idle")], { snoozes: snoozed("stuck:s-idle", "silent-working") });
  assert.equal(held.asks, 0);
  assert.equal(held.total, 1, "today has no Stuck snooze");

  // Dismissed for its rule, then the fingerprint moves within the same kind: the preview still
  // hides it, while today's kind-plus-fingerprint check no longer matches.
  const legacy = stallDismissalKey("s-idle", stall("s-idle"));
  const rule = stallRuleDismissalKey("s-idle", "silent-working");
  const dismissed = new Map([[legacy.itemId, legacy.occurrence], [rule.itemId, rule.occurrence]]);
  const moved = stall("s-idle", { fingerprint: '{"kind":"silent-working","n":2}' });
  const after = folds([idle()], [moved], { dismissed });
  assert.equal(after.asks, 0);
  assert.equal(after.total, 1);

  const cleared = folds([idle()], [moved]);
  assert.equal(cleared.asks, 1);
  assert.equal(cleared.total, 1);
});

test("a snooze hides only its own rule, and only until its time", () => {
  const snoozes = snoozed("stuck:s-idle", "silent-working", T + HOUR);
  const other = folds([idle()], [stall("s-idle", { kind: "unfinished-work", fingerprint: "u" })], { snoozes });
  assert.deepEqual(other.preview.items.map((i) => i.kind), ["session_stuck"], "a different rule shows at once");
  assert.equal(other.preview.snoozedStuck?.length, 0);

  const due = folds([idle()], [stall("s-idle")], { snoozes, now: T + HOUR });
  assert.deepEqual(due.preview.items.map((i) => i.kind), ["session_stuck"], "the now < until guard");
});

test("the Stuck category and snoozes: off removes the Snoozed entry and figure, on restores the same time", () => {
  const snoozes = snoozed("stuck:s-idle", "silent-working", T + 2 * HOUR);
  const on = folds([idle()], [stall("s-idle")], { snoozes });
  assert.deepEqual(on.preview.snoozedStuck?.map((row) => row.until), [T + 2 * HOUR]);
  assert.equal(inboxFigures(on.preview, { snoozedQuestions: 1 }).snoozed, 2);

  const off = folds([idle()], [stall("s-idle")], { snoozes, categories: { stuck: false } });
  assert.deepEqual(off.preview.snoozedStuck, []);
  assert.equal(inboxFigures(off.preview, { snoozedQuestions: 1 }).snoozed, 1);
  assert.equal(off.asks, 0, "the session is still claimed: no Waiting on you row");

  const again = folds([idle()], [stall("s-idle")], { snoozes });
  assert.deepEqual(again.preview.snoozedStuck?.map((row) => row.until), [T + 2 * HOUR]);
});

test("without the preview the fold is exactly the shape it was", () => {
  const today = foldAttention({ sessions: [idle()], reviews: [], ensembles: [], stalls: [stall("s-idle")], dismissed: new Map() });
  assert.deepEqual(Object.keys(today).sort(), ["items", "toRead", "total"]);
  // Snoozes passed without `inboxRules` do nothing.
  const ignored = foldAttention({
    sessions: [idle()], reviews: [], ensembles: [], stalls: [stall("s-idle")], dismissed: new Map(),
    snoozes: snoozed("stuck:s-idle", "silent-working"), now: T,
  });
  assert.equal(ignored.total, 1);
});

test("a report dismissed by its root stays out, with every later version that replaces it", () => {
  const first = mkReport({ id: "r-1" });
  const replacement = mkReport({ id: "r-2", rootId: "r-1", version: 2, createdAt: 5 });
  const key = reportDismissalKey("r-1");
  assert.deepEqual(key, { itemId: "report:r-1", occurrence: FOREVER_OCCURRENCE });
  const dismissed = new Map([[key.itemId, key.occurrence]]);
  const other = mkReport({ id: "r-9" });
  for (const reports of [[first, other], [replacement, other]]) {
    const result = foldAttention({ sessions: [], reviews: [], ensembles: [], reports, dismissed, inboxRules: true });
    assert.deepEqual(
      result.items.flatMap((item) => (item.kind === "agent_reports" ? item.reports.map((r) => r.id) : [])),
      ["r-9"],
    );
    assert.equal(result.toRead, 1);
  }
  // With the preview off a stored report dismissal is ignored: both versions list again.
  for (const reports of [[first, other], [replacement, other]]) {
    const legacy = foldAttention({ sessions: [], reviews: [], ensembles: [], reports, dismissed });
    assert.deepEqual(
      legacy.items.flatMap((item) => (item.kind === "agent_reports" ? item.reports.map((r) => r.id) : [])).sort(),
      [reports[0]!.id, "r-9"].sort(),
    );
    assert.equal(legacy.toRead, 2);
  }
});

test("under the preview mutes hide nothing: the app passes no mutedAuthors, and reports stay listed", () => {
  const loud = mkReport({ id: "r-loud", sessionId: "s-loud" });
  const muted = new Set([loud.author.key]);
  const today = foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [loud], mutedAuthors: muted, dismissed: new Map() });
  assert.equal(today.toRead, 0, "today a mute hides the report");
  const preview = foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [loud], dismissed: new Map(), inboxRules: true });
  assert.equal(preview.toRead, 1);
});

test("held, the preview fold holds back reports and the categories that are off; known, a question counts", () => {
  const asking = mkSession({ id: "s-ask" });
  const pending = review({ id: "q-1", sessionId: "s-ask" });
  const report = mkReport({ id: "r-1" });
  const held = foldWhileDismissalsUnknown([report], [asking], undefined, { inboxRules: true });
  assert.equal(inboxFigures(held).asks, 0);
  assert.equal(held.toRead, 0, "a report can be dismissed under the preview, so it is held");
  assert.deepEqual(held.snoozedStuck, []);
  const known = foldAttention({ sessions: [asking], reviews: [pending], ensembles: [], dismissed: new Map(), inboxRules: true, now: T });
  assert.equal(inboxFigures(known).asks, 1);

  // Without rules the held fold is unchanged.
  assert.deepEqual(foldWhileDismissalsUnknown(undefined), { items: [], total: 0, toRead: 0 });
  assert.equal(foldWhileDismissalsUnknown([report]).toRead, 1);
});

test("every category is on unless one is set false", () => {
  const categories = Object.fromEntries(INBOX_CATEGORIES.map((c) => [c, true]));
  const on = folds([idle()], [stall("s-idle")], { categories });
  assert.equal(on.asks, 1);
  const off = folds([idle()], [stall("s-idle")], { categories: { ...categories, stuck: false } });
  assert.equal(off.asks, 0);
});
