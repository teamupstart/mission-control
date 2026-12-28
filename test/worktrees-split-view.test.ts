import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  emptyWorktreeCleanupAttention, SWEEP_CLASSES, type AutomaticCleanupView, type WorktreeCleanupIssue,
} from "../src/shared/worktree-automatic-cleanup.ts";
import type { WorktreeActionRequest, WorktreeInventory } from "../src/shared/worktrees.ts";
import { CleanupContext } from "../src/web/components/CleanupCases.tsx";
import { WorktreeActionPreviewDialog } from "../src/web/components/worktrees/WorktreeActionPreviewDialog.tsx";
import { WorktreesSplitView } from "../src/web/components/worktrees/WorktreesSplitView.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import type { WorktreesState } from "../src/web/useWorktrees.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";
import {
  heldSlotFixture, inventoryFixture, operationFixture, previewFixture, quarantinedSlotFixture, repositoryFixture, slotFixture,
  worktreesStateFixture,
} from "./helpers/worktree-inventory.ts";

const free = slotFixture(1);
const busy = heldSlotFixture(2, "Fix login redirect");
const stuck = quarantinedSlotFixture(3);
const web = repositoryFixture("web", [free, busy, stuck]);
const inventory = inventoryFixture([repositoryFixture("api", [slotFixture(1, { poolId: "pool-api" })]), web]);

function render(over: Partial<WorktreesState> = {}, read: WorktreeInventory | null = inventory, jumpAnchor?: string, issues: WorktreeCleanupIssue[] = []): string {
  return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: { enableAll: true, overrides: {} } },
    createElement(CleanupContext.Provider, { value: { ...emptyWorktreeCleanupAttention(), issues } },
      createElement(WorktreesSplitView, { state: worktreesStateFixture(read, over), ...(jumpAnchor && { jumpAnchor, jumpRequestId: 1 }) }))));
}

const tag = (html: string, label: string) => new RegExp(`<[a-z]+[^>]*aria-label="${label}"[^>]*>`).exec(html)?.[0] ?? null;

test("the page opens on Repositories, with the one that needs a decision first", () => {
  const html = render();
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>Repositories<small>2<\/small>/);
  assert.match(html, /placeholder="Find a repository/);
  assert.match(html, /aria-current="true"[^]*?web/);
  for (const words of ["In use", "Unused", "Needs attention", "Fix login redirect", "Delete 1 unused…", "Stop task and free…", "Check and reuse…"]) {
    assert.ok(html.includes(words), words);
  }
  // Configuration and management never share a view.
  assert.doesNotMatch(html, /Worktrees per repository|Leftover folders/);
});

test("the old panel's internal words are gone from every tab", () => {
  for (const anchor of ["worktrees/native-pools", "worktrees/cleanup", "worktrees/policy"]) {
    const text = render({}, { ...inventory, automaticCleanup: cleanup() }, anchor).replace(/<[^>]+>/g, " ");
    assert.doesNotMatch(text, /\b(destroy|prune|pools?|slots?|leased?|reconcile|quarantined?|argv|sweep|orphaned)\b/i, anchor);
  }
});

test("a deep link opens the tab that draws its control", () => {
  for (const [anchor, tab] of [
    ["worktrees/native-pools", "Repositories"], ["worktrees/cleanup", "Cleanup"], ["worktrees/policy", "Settings"],
    ["worktrees/retention", "Settings"], ["worktrees/automatic-cleanup", "Settings"],
  ] as const) {
    const html = render({}, inventory, anchor);
    assert.match(html, new RegExp(`aria-selected="true"[^>]*>${tab}`), anchor);
    assert.ok(html.includes(`data-anchor="${anchor}"`), anchor);
  }
});

test("loading, unreadable and empty each say which they are", () => {
  assert.match(render({ loading: true }, null), /Reading your worktrees…/);
  const unreadable = render({ error: "The daemon did not answer." }, null);
  assert.match(unreadable, /could not be read\.<\/strong> The daemon did not answer\./);
  assert.match(unreadable, /nothing was changed/);
  assert.doesNotMatch(unreadable, /No worktrees yet/);
  assert.match(render({}, inventoryFixture([])), /No worktrees yet\./);
});

test("a worktree with an action waiting offers no second one", () => {
  const before = render();
  assert.ok(!tag(before, "Select worktree 2")!.includes("disabled"));
  const html = render({ operations: [operationFixture({ action: "destroy", target: { kind: "slot", slotId: busy.id } }, [busy])] });
  assert.match(html, /aria-label="Background actions"/);
  assert.match(html, /Delete worktree #2 in web/);
  assert.match(html, /Waiting to be deleted/);
  assert.ok(tag(html, "Select worktree 2")!.includes("disabled"));
  assert.doesNotMatch(html, /Stop task and free…/);
});

test("a failed action keeps its report, says what was already deleted and offers a review of the rest", () => {
  const request: WorktreeActionRequest = { action: "destroy", target: { kind: "slots", slotIds: [free.id, busy.id] } };
  const failed = operationFixture(request, [free, busy], { state: "failed", finishedAt: 2, error: "disk error" });
  const partly = render({ operations: [{ ...failed, completed: [{ id: free.id, path: free.path }] }] });
  assert.match(partly, /Partly done/);
  assert.match(partly, /1 deleted before this stopped, 1 folder left in place\./);
  assert.match(partly, />Review again</);
  assert.match(partly, />Dismiss</);
  const stale = render({ operations: [{ ...failed, changed: true }] });
  assert.match(stale, /Something changed after you confirmed, so this stopped early\.[^]*disk error/);
  const finished = render({ operations: [{ ...failed, completed: [free, busy].map(({ id, path }) => ({ id, path })) }] });
  assert.doesNotMatch(finished, />Review again</);
});

test("over the limit offers only the extras that are safe, and none is a plain statement", () => {
  const over = render({}, inventoryFixture([repositoryFixture("web", [slotFixture(1), slotFixture(2), slotFixture(3)], 1)]));
  assert.match(over, /2 over the limit of 1\./);
  assert.match(over, /Delete 2 to get under it…/);
  const none = render({}, inventoryFixture([repositoryFixture("web", [heldSlotFixture(1, "a"), heldSlotFixture(2, "b")], 1)]));
  assert.match(none, /none is ready to delete/);
  assert.match(none, /Check again…/);
});

function cleanup(over: Partial<AutomaticCleanupView> = {}): AutomaticCleanupView {
  const none = { count: 0, bytes: 0 };
  return {
    mode: "on", holdDays: 3, running: false, held: [], heldTotal: none,
    day: { sweeps: 0, reclaimed: none, purged: none },
    last: {
      mode: "on", startedAt: 1, finishedAt: 1, errors: [],
      reclaimed: Object.fromEntries(SWEEP_CLASSES.map((cls) => [cls, none])),
      skipped: [
        { class: "pool-lease", reason: "has uncommitted changes", count: 2, needsOperator: true },
        { class: "task-checkout", reason: "its task is still running", count: 1, needsOperator: false },
      ],
    },
    ...over,
  } as AutomaticCleanupView;
}

test("Cleanup counts on its tab what needs a person, and says what it left alone and why", () => {
  const read = { ...inventory, automaticCleanup: cleanup() };
  assert.match(render({}, read), />Cleanup<small>2 need you<\/small>/);
  const html = render({}, read, "worktrees/cleanup");
  assert.match(html, /Needs you[^]*has uncommitted changes[^]*Waiting[^]*its task is still running/);
  assert.match(html, /Clean up now/);
  assert.match(html, /Nothing to restore\./);
  const off = render({}, { ...inventory, automaticCleanup: cleanup({ mode: "off" }) }, "worktrees/cleanup");
  assert.match(off, /leftover folders stay until you delete them\. A finished task(&#x27;|')s worktree is still freed after 7 days\./);
  assert.match(off, /Change in Settings/);
  assert.match(render({}, { ...inventory, automaticCleanup: cleanup({ mode: "dry-run" }) }, "worktrees/cleanup"), /Preview now/);
});

test("Show is offered only when Repositories lists the worktree that cleanup left", () => {
  const read = { ...inventory, automaticCleanup: cleanup() };
  const show = />Show<\/button>/;
  assert.doesNotMatch(render({}, read, "worktrees/cleanup"), show);
  const issue = { sweepClass: "pool-lease", ownership: { kind: "task", taskId: "task-2" }, path: busy.path, reason: "has uncommitted changes" } as WorktreeCleanupIssue;
  assert.match(render({}, read, "worktrees/cleanup", [issue]), show);
  assert.match(render({}, read, "worktrees/native-pools", [issue]), /Automatic cleanup left it: has uncommitted changes/);
});

test("the space a delete frees counts only the folders that go", () => {
  const sized = slotFixture(1, { diskBytes: 1024 });
  const sibling = heldSlotFixture(2, "Fix login redirect", { diskBytes: 4096 });
  const show = (request: WorktreeActionRequest) => renderToStaticMarkup(withOverlayHost(createElement(WorktreeActionPreviewDialog, {
    preview: previewFixture(request, [sized, sibling]), inventory: inventoryFixture([repositoryFixture("web", [sized, sibling])]),
    error: null, changed: false, busy: false, onClose: () => {}, onExecute: () => {}, onRefresh: () => {},
  })));
  assert.match(show({ action: "destroy", target: { kind: "slot", slotId: sized.id } }), /Frees 1\.0 KiB\./);
  assert.doesNotMatch(show({ action: "rebuildLayer", slotId: sized.id }), /Frees |KiB/);
});

function dialog(over: Parameters<typeof previewFixture>[2] = {}, changed = false): string {
  return renderToStaticMarkup(withOverlayHost(createElement(WorktreeActionPreviewDialog, {
    preview: previewFixture({ action: "destroy", target: { kind: "slot", slotId: busy.id } }, [busy], over),
    inventory, error: null, changed, busy: false, onClose: () => {}, onExecute: () => {}, onRefresh: () => {},
  })));
}

const confirmButton = (html: string) => /<button[^>]*data-dialog-default[^>]*>/.exec(html)![0];

test("the confirmation names the result, and stays closed until each required point is ticked", () => {
  const open = dialog();
  assert.match(open, /aria-label="Delete worktree #2 in web\?"/);
  assert.match(open, /1 task will stop\./);
  assert.ok(!confirmButton(open).includes("disabled"));

  const risky = dialog({
    risks: [
      { key: "dirty", label: "server dirty", acknowledgeable: true },
      { key: "occupied", label: "2 process(es) occupy a target path", acknowledgeable: false },
    ],
    requiredAcknowledgements: ["dirty"], consequences: ["Deletes the exact path."],
  });
  assert.match(risky, /Confirm first/);
  assert.match(risky, /Uncommitted files in these worktrees will be removed\./);
  assert.equal(risky.match(/type="checkbox"/g)?.length, 1);
  assert.match(risky, /Technical details[^]*Deletes the exact path\.[^]*2 process\(es\) occupy a target path/);
  assert.match(risky, /Programs are running in one or more of these folders\./);
  assert.ok(confirmButton(risky).includes("disabled"));
});

test("a blocked or out-of-date confirmation cannot run", () => {
  const blocked = dialog({ allowed: false, blockers: ["Known processes must exit before this runs."] });
  assert.match(blocked, /This cannot run yet/);
  assert.match(blocked, /A program is still running in one of these folders/);
  assert.ok(confirmButton(blocked).includes("disabled"));
  const stale = dialog({}, true);
  assert.match(stale, /Something changed since you opened this\./);
  assert.match(stale, /Nothing was done\./);
  assert.match(stale, />Review again</);
  assert.ok(confirmButton(stale).includes("disabled"));
});
