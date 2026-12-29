import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WORKTREE_EVIDENCE_CLEANUP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { emptyClassTally, type AutomaticCleanupView, type IgnoredEvidenceSummary } from "../src/shared/worktree-automatic-cleanup.ts";
import { AutomaticCleanupSettings } from "../src/web/components/AutomaticCleanupSettings.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";

// Settings > Worktrees > Automatic cleanup's markup: the exact words a person reads for a sweep
// that skipped what needs them, and the holding area's restore controls.

const NOW = 1_900_000_000_000;

function view(over: Partial<AutomaticCleanupView> = {}): AutomaticCleanupView {
  const reclaimed = emptyClassTally();
  reclaimed.leftover = { count: 2, bytes: 3 * 1024 * 1024 };
  reclaimed["pool-lease"] = { count: 1, bytes: 0 };
  return {
    mode: "on", holdDays: 3, pauseRetention: false, running: false,
    last: {
      startedAt: NOW - 61_000, finishedAt: NOW - 60_000, trigger: "task-end", mode: "on", reclaimed,
      purged: { count: 0, bytes: 0 },
      skipped: [
        { class: "task-checkout", reason: "HEAD is not published to origin", count: 2, needsOperator: true },
        { class: "check-residue", reason: "its retention window has not passed", count: 5, needsOperator: false },
      ],
      quarantined: { total: 7, needsOperator: 6 }, errors: [],
    },
    day: { sweeps: 4, reclaimed: { count: 3, bytes: 3 * 1024 * 1024 }, purged: { count: 1, bytes: 1024 } },
    held: [{ id: "1-abcdef01", kind: "folder", class: "leftover", originalPath: "/state/worktrees/old", heldAt: NOW - 3_600_000, purgeAt: NOW + 3 * 86_400_000, bytes: 2048 }],
    heldTotal: { count: 1, bytes: 2048 },
    ...over,
  };
}

const render = (value: AutomaticCleanupView) => renderToStaticMarkup(createElement(AutomaticCleanupSettings, {
  view: value, save: async () => ({ ok: true }), refresh: async () => {}, now: NOW,
}));

test("the last sweep says what it reclaimed, what it skipped and which skips need the operator", () => {
  const html = render(view());
  assert.match(html, /<strong>Last sweep 1m ago<\/strong> \(after a task ended\): reclaimed <strong>3<\/strong> \(3\.0 MiB\), skipped <strong>7<\/strong>\./);
  assert.match(html, /<dt>Pool slot leases<\/dt><dd>1 · 0 B<\/dd>/);
  assert.match(html, /<dt>Leftover folders and registrations<\/dt><dd>2 · 3\.0 MiB<\/dd>/);
  assert.match(html, /needs you<\/span><span class="wt-sweep-skip-class">Finished task checkouts<\/span><p><strong>2<\/strong> · HEAD is not published to origin/);
  assert.match(html, /waits<\/span><span class="wt-sweep-skip-class">Check worktrees/);
  assert.match(html, /7 quarantined slots, 6 needing you\./);
  assert.match(html, /aria-label="Restore \/state\/worktrees\/old"/);
  assert.match(html, /removed 1h ago · purged in 3 days/);
  assert.match(html, /What is removed is held below\s+first, except an empty pool folder, which holds nothing to restore\./);
});

test("Dry run says nothing was removed, and an unrun sweep says when the first runs", () => {
  const last = view().last!;
  const dry = render(view({ mode: "dry-run", last: { ...last, mode: "dry-run" } }));
  assert.match(dry, /Dry run: nothing was removed\): would reclaim <strong>3<\/strong>/);
  assert.match(dry, /moving and settling nothing\./);
  assert.match(dry, /aria-label="What the last sweep would reclaim"/);
  const never = render(view({ last: null, held: [], heldTotal: { count: 0, bytes: 0 } }));
  assert.match(never, /No sweep has run yet\./);
  assert.match(never, /Holding area: <strong>0<\/strong> held \(0 B\)/);
  assert.doesNotMatch(never, /Held checkouts and leftovers/);
});

test("a holding area larger than one page offers the rest instead of hiding it", () => {
  const first = view().held[0]!;
  const held = Array.from({ length: 50 }, (_, i) => ({ ...first, id: `${i}-abcdef01`, originalPath: `/state/worktrees/old-${i}` }));
  const html = render(view({ held, heldTotal: { count: 120, bytes: 120 * 2048 } }));
  assert.match(html, /Holding area: <strong>120<\/strong> held/);
  assert.match(html, /Showing 50 of 120, newest first\./);
  assert.match(html, /<button class="btn btn-ghost" type="button"[^>]*>Show 50 more<\/button>/);
  assert.match(html, /Load the next older held entries, up to 50/, "the control carries its hover description");
  const one = render(view());
  assert.doesNotMatch(one, /Show \d+ more/, "a holding area that fits shows no Show more");
});

test("Run now is offered only while the sweep may run", () => {
  assert.match(render(view({ mode: "off" })), /<button type="button" class="btn btn-ghost" disabled="" aria-describedby="[^"]+">Run now<\/button>/);
  assert.match(render(view({ running: true })), /Sweeping…/);
});

const evidence = (over: Partial<IgnoredEvidenceSummary> = {}): IgnoredEvidenceSummary => {
  const legacyDueCount = over.legacyDueCount ?? 52;
  return {
    totalCount: 54, totalBytes: 54 * 1024 * 1024, nextPurgeAt: null, protectedCount: 1, unrecognizedCount: 0,
    dueCount: legacyDueCount, dueBytes: legacyDueCount * 1024 * 1024, legacyDueCount, legacyPendingApproval: true, listingFingerprint: "a".repeat(64),
    dueEntries: Array.from({ length: Math.min(50, legacyDueCount) }, (_, index) => ({
      id: `checkout-${index}/1-a`, checkoutName: `checkout-${index}`, batchName: "1-a", createdAt: NOW - 10 * 86_400_000,
      purgeAt: NOW - 7 * 86_400_000, bytes: 1024 * 1024, legacy: true,
    })),
    ...over,
  };
};
const renderEvidence = (value: AutomaticCleanupView, on = true) => renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, {
  value: { enableAll: false, overrides: { [WORKTREE_EVIDENCE_CLEANUP_FLAG_ID]: on } },
}, createElement(AutomaticCleanupSettings, { view: value, save: async () => ({ ok: true }), refresh: async () => {}, now: NOW })));

test("the ignored-file copies are listed with an approval that waits until every copy was shown", () => {
  const html = renderEvidence(view({ ignoredEvidence: evidence() }));
  assert.match(html, /<strong>54 copies<\/strong> kept \(54 MiB\)\. 1 protected while the worktree can still be restored\./);
  assert.match(html, /52 copies due now, waiting for your approval\./);
  assert.equal(html.match(/<span class="wt-chip wt-chip-neutral">legacy<\/span>/g)?.length, 50);
  assert.match(html, /Showing 50 of 52, oldest first\./);
  assert.match(html, />Show more<\/button>/);
  assert.match(html, /Show every copy first\./);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Approve legacy drain<\/button>/);

  const short = renderEvidence(view({ ignoredEvidence: evidence({ legacyDueCount: 2 }) }));
  assert.match(short, /<strong>2 legacy copies \(2\.0 MiB\)<\/strong> were made before/);
  assert.doesNotMatch(short, /<button[^>]*disabled=""[^>]*>Approve legacy drain/);
  assert.doesNotMatch(short, /Show more|Showing/);
});

test("the ignored-file section says what each mode does, what was approved, and disappears with its flag", () => {
  assert.match(renderEvidence(view({ mode: "dry-run", ignoredEvidence: evidence() })), /52 copies due now\. Dry run deletes nothing\./);
  assert.match(renderEvidence(view({ mode: "off", ignoredEvidence: evidence() })), /Automatic cleanup is off, so none is scheduled for deletion\./);
  const approved = renderEvidence(view({ ignoredEvidence: evidence({ legacyDueCount: 2, legacyPendingApproval: false }) }));
  assert.match(approved, /<strong>Approved\.<\/strong> 2 legacy copies \(2\.0 MiB\) will be deleted at the next sweep/);
  assert.doesNotMatch(approved, /Approve legacy drain/);
  // A copy still inside its hold does not hide the ones already due.
  assert.match(renderEvidence(view({ ignoredEvidence: evidence({ nextPurgeAt: NOW + 86_400_000 }) })), /52 copies due now, waiting for your approval\./);
  const [entry] = evidence().dueEntries;
  assert.match(renderEvidence(view({ ignoredEvidence: evidence({ totalBytes: 0, dueEntries: [{ ...entry!, bytes: null }] }) })), /kept \(at least 0 B\)/);
  const none = evidence({ totalCount: 1, protectedCount: 0, dueEntries: [], legacyDueCount: 0, legacyPendingApproval: false, listingFingerprint: null });
  assert.match(renderEvidence(view({ ignoredEvidence: { ...none, nextPurgeAt: NOW + 49 * 3_600_000 } })), /The next is due in 2d\./);
  assert.doesNotMatch(renderEvidence(view({ ignoredEvidence: evidence() }), false), /Ignored files from removed worktrees/);
  assert.doesNotMatch(renderEvidence(view()), /Ignored files from removed worktrees/);
});
