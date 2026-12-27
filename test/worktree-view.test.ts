import assert from "node:assert/strict";
import test from "node:test";
import {
  countParts, leftForPerson, matchesFilter, matchesSearch, sortRepositories, sortWorktrees, summarizeRepository, worktreeStatus,
  worktreeTabForAnchor,
} from "../src/web/lib/worktree-view.ts";
import type { WorktreeCleanupIssue } from "../src/shared/worktree-automatic-cleanup.ts";
import { ALL_SETTINGS_CONTROLS } from "../src/shared/settings-controls.ts";
import { heldSlotFixture, operationFixture, quarantinedSlotFixture, repositoryFixture, slotFixture } from "./helpers/worktree-inventory.ts";

test("only a free worktree with every fact proven is called unused and safe", () => {
  assert.equal(worktreeStatus(slotFixture(1)).group, "safe");
  const unsafe = {
    "uncommitted files": { dirty: true },
    "unmerged commits": { defaultRelation: "unmerged" as const },
    "a program in it": { processes: { state: "known" as const, count: 1, reason: null } },
    "files that could not be read": { dirty: null },
    "a merge that could not be read": { defaultRelation: "unknown" as const },
    "programs that could not be read": { processes: { state: "unknown" as const, count: null, reason: "busy" } },
  };
  for (const [why, over] of Object.entries(unsafe)) {
    const status = worktreeStatus(slotFixture(1, over));
    assert.equal(status.group, "work", `${why} must keep it out of the safe group`);
    assert.equal(status.tone, "attention", why);
  }
});

test("a held worktree names its holder and says how it ends", () => {
  assert.deepEqual(
    (({ label, what, note }) => ({ label, what, note }))(worktreeStatus(heldSlotFixture(1, "Fix login redirect"))),
    { label: "In use", what: "Fix login redirect", note: "Task, held for 2 hours" },
  );
  const finished = worktreeStatus(heldSlotFixture(1, "Fix login redirect", {
    owner: { kind: "task", key: "t:0", label: "Fix login redirect", cleanupDueAt: Date.now() },
  }));
  assert.match(finished.note!, /^Finished task\. Freed automatically from /);
  const manual = worktreeStatus(heldSlotFixture(1, "", { owner: { kind: "manual", key: "0695ef2d-1111", label: "Manual lease 0695ef2d" } }));
  assert.equal(manual.what, "Taken by hand (0695ef2d)");
  assert.equal(manual.note, "Held for 2 hours. Kept until it is released");
});

test("a held-back worktree is marked for attention only when nothing settles it by itself", () => {
  assert.equal(worktreeStatus(quarantinedSlotFixture(1)).group, "attention");
  assert.equal(worktreeStatus(quarantinedSlotFixture(1, { orphaned: true })).what, "Git no longer recognizes this folder");
  assert.equal(worktreeStatus(quarantinedSlotFixture(1, { quarantineRecoverable: true })).group, "hold");
  assert.equal(worktreeStatus(quarantinedSlotFixture(1, { rebuildOutlook: "rebuild" })).group, "hold");
  assert.equal(worktreeStatus(quarantinedSlotFixture(1, { rebuildOutlook: "operator" })).group, "attention");
  assert.equal(worktreeStatus(quarantinedSlotFixture(1, { heldReason: "archive pending" })).group, "hold");
});

test("a queued or running action replaces the status, whatever the worktree was", () => {
  const slot = slotFixture(1);
  const destroy = operationFixture({ action: "destroy", target: { kind: "slot", slotId: slot.id } }, [slot]);
  assert.equal(worktreeStatus(slot, destroy).label, "Waiting to be deleted");
  assert.equal(worktreeStatus(slot, { ...destroy, state: "running" }).label, "Being deleted");
  assert.equal(worktreeStatus(slot, destroy).group, "moving");
});

test("only what an action removes is said to be deleted; what it frees or rechecks is not", () => {
  const doomed = heldSlotFixture(1, "Fix login redirect");
  const sibling = heldSlotFixture(2, "Fix login redirect");
  const destroy = operationFixture({ action: "destroy", target: { kind: "slot", slotId: doomed.id } }, [doomed, sibling], {
    removals: [{ id: doomed.id, path: doomed.path }],
  });
  assert.equal(worktreeStatus(doomed, destroy).label, "Waiting to be deleted");
  assert.equal(worktreeStatus(sibling, destroy).label, "Waiting to be freed");
  assert.equal(worktreeStatus(sibling, { ...destroy, state: "running" }).label, "Being freed");
  const recheck = operationFixture({ action: "reconcile", poolId: doomed.poolId }, [doomed], { removals: [] });
  assert.equal(worktreeStatus(doomed, recheck).label, "Waiting to be rechecked");
});

test("a held worktree cleanup left for a person needs attention until another task takes it", () => {
  const issue = (taskId: string, path: string, over: Partial<WorktreeCleanupIssue> = {}) => ({
    sweepClass: "pool-lease", ownership: { kind: "task", taskId }, path, reason: "has uncommitted changes", ...over,
  }) as WorktreeCleanupIssue;
  const slot = heldSlotFixture(1, "Fix login redirect");
  const repo = repositoryFixture("web", [slot, heldSlotFixture(2, "Another task")]);
  assert.equal(summarizeRepository(repo).needsAttention, false);

  const left = leftForPerson([repo], [issue("task-1", slot.path)]);
  assert.deepEqual([...left.keys()], [slot.id]);
  const status = worktreeStatus(slot, null, left);
  assert.deepEqual([status.group, status.what, status.note],
    ["attention", "Fix login redirect", "Automatic cleanup left it: has uncommitted changes"]);
  const summary = summarizeRepository(repo, new Map(), left);
  assert.ok(matchesFilter(summary, "attention"));
  assert.equal(summary.attention, 1);
  assert.equal(sortWorktrees([...repo.slots].reverse(), left)[0]!.id, slot.id);

  assert.equal(leftForPerson([repo], [issue("task-gone", slot.path)]).size, 0, "the same folder, now another task's");
  assert.equal(leftForPerson([repo], [issue("task-1", slot.path, { sweepClass: "task-checkout" })]).size, 0);
  const deleted = leftForPerson([repo], [issue("", slot.path, { ownership: { kind: "deleted-task", formerTaskId: "task-1" } })]);
  assert.match(deleted.get(slot.id)!.note, /^Its task no longer exists\./);
});

test("the limit ignores held-back worktrees, and only safe extras are offered", () => {
  // Limit 2: worktrees 3 and 4 are the extras, and 4 has uncommitted files.
  const repo = repositoryFixture("web", [slotFixture(1), slotFixture(2), slotFixture(3), slotFixture(4, { dirty: true }), quarantinedSlotFixture(5)], 2);
  const summary = summarizeRepository(repo);
  assert.equal(summary.counted, 4);
  assert.equal(summary.over, 2);
  assert.equal(summary.safe, 3);
  assert.equal(summary.safeOver, 1);
  assert.equal(summary.unused, 4);
  assert.deepEqual(countParts(summary).map((part) => `${part.count} ${part.words}`), ["4 unused", "1 needs attention"]);
});

test("a worktree already being deleted is no longer counted as one that can be", () => {
  const slot = slotFixture(1);
  const repo = repositoryFixture("web", [slot]);
  const pending = operationFixture({ action: "prune", poolId: repo.id, mode: "safe" }, [slot]);
  assert.equal(summarizeRepository(repo).safe, 1);
  assert.equal(summarizeRepository(repo, new Map([[slot.id, pending]])).safe, 0);
});

test("search matches every word against the name or path, in any order and case", () => {
  const summary = summarizeRepository(repositoryFixture("payments-api", []));
  for (const query of ["", "PAY", "api payments", "workspace/pay", "  api  "]) assert.ok(matchesSearch(summary, query), query);
  for (const query of ["billing", "payments web"]) assert.ok(!matchesSearch(summary, query), query);
});

test("filters and order put what needs a decision first", () => {
  const clean = summarizeRepository(repositoryFixture("alpha", [slotFixture(1)]));
  const stuck = summarizeRepository(repositoryFixture("zulu", [quarantinedSlotFixture(1)]));
  const over = summarizeRepository(repositoryFixture("mike", [heldSlotFixture(1, "a"), heldSlotFixture(2, "b")], 1));
  const unreadable = summarizeRepository(repositoryFixture("lima", [], 16, { status: "unavailable" }));
  const all = [clean, stuck, over, unreadable];
  assert.deepEqual(sortRepositories(all).map((entry) => entry.repo.name), ["lima", "mike", "zulu", "alpha"]);
  assert.deepEqual(all.filter((entry) => matchesFilter(entry, "safe")).map((entry) => entry.repo.name), ["alpha"]);
  assert.deepEqual(all.filter((entry) => matchesFilter(entry, "attention")).map((entry) => entry.repo.name), ["zulu", "mike", "lima"]);
  assert.equal(all.filter((entry) => matchesFilter(entry, "all")).length, 4);
});

test("worktrees that need a person come before those in use", () => {
  const slots = [heldSlotFixture(1, "a"), slotFixture(3), slotFixture(2), slotFixture(4, { dirty: true }), quarantinedSlotFixture(5)];
  assert.deepEqual(sortWorktrees(slots).map((slot) => slot.ordinal), [5, 4, 2, 3, 1]);
});

test("every searchable Worktrees setting has a tab", () => {
  const anchors = ALL_SETTINGS_CONTROLS.filter((control) => control.category === "worktrees").map((control) => control.anchor);
  assert.ok(anchors.length > 0);
  for (const anchor of anchors) assert.notEqual(worktreeTabForAnchor(anchor), null, `${anchor} has no tab`);
  assert.equal(worktreeTabForAnchor("display/theme"), null);
});
