import assert from "node:assert/strict";
import test from "node:test";
import { blockerCopy, operationCopy, riskCopy, worktreeActionCopy } from "../src/web/lib/worktree-action-copy.ts";
import type { WorktreeActionRequest } from "../src/shared/worktrees.ts";
import {
  heldSlotFixture, inventoryFixture, operationFixture, previewFixture, quarantinedSlotFixture, repositoryFixture, slotFixture,
} from "./helpers/worktree-inventory.ts";

const free = slotFixture(1);
const free2 = slotFixture(2);
const busy = heldSlotFixture(3, "Fix login redirect");
const stuck = quarantinedSlotFixture(4);
const api = slotFixture(7, { poolId: "pool-api" });
const web = repositoryFixture("web", [free, free2, busy, stuck]);
const inventory = inventoryFixture([web, repositoryFixture("api", [api])]);
const facts = (copy: ReturnType<typeof worktreeActionCopy>) => Object.fromEntries(copy.facts.map((fact) => [fact.term, fact.text]));

test("deleting one worktree names it, what goes and what stays", () => {
  const copy = worktreeActionCopy(previewFixture({ action: "destroy", target: { kind: "slot", slotId: free.id } }, [free]), inventory);
  assert.equal(copy.title, "Delete worktree #1 in web?");
  assert.equal(copy.confirm, "Delete worktree");
  assert.match(facts(copy).Deleted!, /This folder and everything in it/);
  assert.match(facts(copy).Kept!, /Your branches, your main checkout/);
  assert.equal(copy.warning, null);
});

test("deleting a selection counts only the selection and says which task stops", () => {
  const sibling = heldSlotFixture(9, "Fix login redirect", { poolId: "pool-api", owner: { kind: "task", key: "task-3:1", label: "Fix login redirect" } });
  const both = inventoryFixture([web, repositoryFixture("api", [api, sibling])]);
  const copy = worktreeActionCopy(
    previewFixture({ action: "destroy", target: { kind: "slots", slotIds: [busy.id, api.id] } }, [busy, api, sibling]), both);
  assert.equal(copy.title, "Delete 2 worktrees in 2 repositories?");
  assert.equal(copy.confirm, "Delete 2 worktrees");
  // The task's worktree in another repository is freed with it, never counted as deleted.
  assert.match(facts(copy)["Also freed"]!, /^1 other worktree/);
  // Two worktrees of one task are one task.
  assert.equal(copy.warning, "1 task will stop.");
  assert.match(facts(copy).Kept!, /Task work is archived first/);
});

test("what stops comes from the preview, not from an older list", () => {
  const listed = inventoryFixture([repositoryFixture("web", [free])]);
  const claimed = heldSlotFixture(1, "Just started", { id: free.id });
  const gone = worktreeActionCopy(previewFixture({ action: "destroy", target: { kind: "slot", slotId: free.id } }, [claimed]), listed);
  assert.equal(gone.warning, "1 task will stop.");
  const freed = worktreeActionCopy(previewFixture({ action: "return", slotId: free.id }, [claimed]), listed);
  assert.equal(freed.title, "Stop this task and free worktree #1 in web?");
  assert.match(facts(freed).Cleared!, /The task's work is archived first/);

  // Only the list knows a task has finished, and that still counts while both name the same one.
  const finished = heldSlotFixture(3, "Done", { owner: { kind: "task", key: "task-3:0", label: "Done", cleanupDueAt: 1 } });
  const previewed = heldSlotFixture(3, "Done");
  const quiet = worktreeActionCopy(
    previewFixture({ action: "destroy", target: { kind: "slot", slotId: finished.id } }, [previewed]), inventoryFixture([repositoryFixture("web", [finished])]));
  assert.equal(quiet.warning, null);
});

test("deleting a whole repository's worktrees says all, and that the main checkout stays", () => {
  const copy = worktreeActionCopy(previewFixture({ action: "destroy", target: { kind: "pool", poolId: web.id } }, []), inventory);
  assert.match(copy.title, /^Delete all 0 worktrees/);
  const full = repositoryFixture("web", [free, busy], 16, { id: "pool-web" });
  const all = worktreeActionCopy(previewFixture({ action: "destroy", target: { kind: "pool", poolId: "pool-web" } }, [free, busy]), inventoryFixture([full]));
  assert.equal(all.title, "Delete all 2 worktrees in web?");
  assert.equal(all.warning, "1 task will stop.");
  assert.match(facts(all).Kept!, /main checkout/);
});

test("deleting unused worktrees promises only what the server proved, and an empty set says why", () => {
  const request = { action: "prune", poolId: web.id, mode: "safe" } as const;
  const copy = worktreeActionCopy(previewFixture(request, [free, free2]), inventory);
  assert.equal(copy.title, "Delete 2 unused worktrees in web?");
  assert.match(facts(copy).Deleted!, /Nothing in them is unsaved or unmerged/);
  const none = worktreeActionCopy(previewFixture(request, []), inventory);
  assert.equal(none.title, "Nothing to delete in web");
  assert.match(facts(none).Why!, /No unused worktree is safe to delete/);
});

test("trimming to the limit says whether it gets there", () => {
  const slots = [free, free2, slotFixture(3), slotFixture(4)];
  const over = inventoryFixture([repositoryFixture("web", slots, 2)]);
  const request = { action: "prune", poolId: "pool-web", mode: "rightSize" } as const;
  const enough = worktreeActionCopy(previewFixture(request, slots.slice(2)), over);
  assert.equal(enough.title, "Delete 2 worktrees to get web under its limit?");
  assert.equal(facts(enough).After, "2 left, within the limit of 2.");
  const partial = worktreeActionCopy(previewFixture(request, slots.slice(3)), over);
  assert.equal(partial.title, "Delete 1 unused worktree in web?");
  assert.match(facts(partial).After!, /^3 left, still 1 over the limit of 2\./);
});

test("freeing says what stops, by what holds the worktree", () => {
  const request = { action: "return", slotId: busy.id } as const;
  const task = worktreeActionCopy(previewFixture(request, [busy]), inventory);
  assert.equal(task.title, "Stop this task and free worktree #3 in web?");
  assert.equal(task.confirm, "Stop task and free");
  assert.equal(task.warning, "1 task will stop.");
  for (const [owner, title] of [
    [{ kind: "check", key: "c", label: "Unit tests" }, "Stop this check and free worktree #3 in web?"],
    [{ kind: "manual", key: "m", label: "scratch" }, "Release worktree #3 in web?"],
    [{ kind: "task", key: "t:0", label: "Done", cleanupDueAt: 1 }, "Free worktree #3 in web?"],
  ] as const) {
    const slot = { ...busy, owner };
    const copy = worktreeActionCopy(previewFixture(request, [slot]), inventoryFixture([repositoryFixture("web", [slot])]));
    assert.equal(copy.title, title);
    assert.match(facts(copy).Kept!, /ready for the next task/);
  }
});

test("no title or button uses the internal words the old panel did", () => {
  const requests: WorktreeActionRequest[] = [
    { action: "recover", slotId: stuck.id }, { action: "return", slotId: busy.id }, { action: "rebuildLayer", slotId: free.id },
    { action: "prune", poolId: web.id, mode: "safe" }, { action: "prune", poolId: web.id, mode: "rightSize" },
    { action: "reconcile", poolId: web.id }, { action: "destroy", target: { kind: "slot", slotId: free.id } },
    { action: "destroy", target: { kind: "slots", slotIds: [free.id] } }, { action: "destroy", target: { kind: "pool", poolId: web.id } },
    { action: "legacyReturn", owner: { kind: "task", id: "t" } }, { action: "trimIdle", slotIds: [free.id] },
    { action: "removeLeftovers", entries: ["task/a"] }, { action: "pruneRegistrations", registrationIds: ["r"] },
    { action: "removeEmptyOrdinals", poolId: web.id },
  ];
  const jargon = /\b(destroy|prune|pools?|slots?|lease[ds]?|reconcile|quarantined?|ordinals?|residue|orphan(ed)?|fixed set)\b/i;
  for (const request of requests) {
    const copy = worktreeActionCopy(previewFixture(request, [free]), inventory);
    for (const words of [copy.title, copy.confirm, copy.warning ?? "", ...copy.facts.flatMap((fact) => [fact.term, fact.text]),
      operationCopy(operationFixture(request, [free]), inventory)]) {
      assert.doesNotMatch(words, jargon, `${request.action}: ${words}`);
    }
  }
});

test("known blockers and risks are in plain words, and unknown ones keep the server's", () => {
  assert.match(blockerCopy("No clean, merged, process-free, unreferenced slots are safe to prune."), /^Every unused worktree still has unsaved work/);
  assert.equal(blockerCopy("Git cleanliness is unknown for slot 4."), "Could not check worktree #4 for uncommitted files.");
  assert.equal(blockerCopy("Something new about slot 4."), "Something new about worktree #4.");
  assert.match(riskCopy({ key: "unlanded", label: "server words", acknowledgeable: true }), /not merged yet/);
  assert.equal(riskCopy({ key: "local-files", label: "2 local files will be archived", acknowledgeable: true }), "2 local files will be archived");
});

test("a background action is counted by what it removes, not by every folder it touches", () => {
  const request = { action: "destroy", target: { kind: "slot", slotId: busy.id } } as const;
  const operation = operationFixture(request, [busy, api], { removals: [{ id: busy.id, path: busy.path }] });
  assert.equal(operationCopy(operation, inventory), "Delete worktree #3 in web");
  assert.equal(operationCopy(operationFixture({ action: "prune", poolId: web.id, mode: "safe" }, [free, free2]), inventory), "Delete 2 unused worktrees in web");
  // Once it is gone from the inventory, its path still names it.
  assert.equal(operationCopy(operation, inventoryFixture([])), `Delete ${busy.path}`);
});
