import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyClassTally, type AutomaticCleanupView } from "../src/shared/worktree-automatic-cleanup.ts";
import { AutomaticCleanupSettings } from "../src/web/components/AutomaticCleanupSettings.tsx";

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
  assert.match(dry, /No: task worktree retention keeps returning finished tasks.{1,8}checkouts on its own window in every mode/);
  assert.match(dry, /<option value="no" selected="">No, leave it running<\/option>/);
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

test("an unanswered retention question says so, and can only be left unanswered while the mode is On", () => {
  const unanswered = render(view({ pauseRetention: null }));
  assert.match(unanswered, /Not answered yet\. You are asked when you first choose Dry run or Off/);
  assert.match(unanswered, /<option value="" selected="">Not answered yet<\/option>/);
  const answered = render(view({ mode: "dry-run", pauseRetention: true }));
  assert.match(answered, /<option value="" disabled="">Not answered yet<\/option>/, "an answer in force cannot be withdrawn outside On");
  assert.match(answered, /Yes: in Dry run and Off, task worktree retention holds its returns/);
});

test("Run now is offered only while the sweep may run", () => {
  assert.match(render(view({ mode: "off" })), /<button type="button" class="btn btn-ghost" disabled="" aria-describedby="[^"]+">Run now<\/button>/);
  assert.match(render(view({ running: true })), /Sweeping…/);
});
