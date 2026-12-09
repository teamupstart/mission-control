import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeadWorktreeRegistrationView, LeftoverCheckoutView, WorktreeLeftoversView } from "../src/shared/worktrees.ts";
import { leftoverReclaimable } from "../src/web/components/StorageSettingsPanel.tsx";
import { LeftoverCheckouts } from "../src/web/components/WorktreeSettingsPanel.tsx";
import { BULK_SELECTION_LIMIT } from "../src/web/lib/worktree-selection.ts";

// Settings > Worktrees > Leftover checkouts markup: bulk previews stay within one request's
// limit, every dead registration can be pruned on its own, and an unreadable root is not
// reported as empty.

function entry(index: number, over: Partial<LeftoverCheckoutView> = {}): LeftoverCheckoutView {
  return {
    id: `task/t${index}`, root: "task", name: `t${index}`, path: `/state/worktrees/t${index}`, kind: "empty",
    repository: null, diskBytes: 0, removable: true, note: null, ...over,
  };
}

function registration(index: number): DeadWorktreeRegistrationView {
  return { id: `reg${index}`, repository: "/repo", name: `r${index}`, path: `/elsewhere/r${index}`, removable: true, note: null };
}

function view(over: Partial<WorktreeLeftoversView> = {}): WorktreeLeftoversView {
  return {
    roots: { task: "complete", check: "complete" }, owned: 0, entries: [], registrations: [], emptyOrdinals: [],
    bytes: 0, unmeasured: 0, ...over,
  };
}

function render(leftovers: WorktreeLeftoversView, onAction = () => {}): string {
  return renderToStaticMarkup(createElement(LeftoverCheckouts, { leftovers, pendingPaths: new Set<string>(), onAction }));
}

test("bulk previews name at most one request's worth, and each dead registration has its own prune", () => {
  const count = BULK_SELECTION_LIMIT + 2;
  const html = render(view({
    entries: Array.from({ length: count }, (_, index) => entry(index)),
    registrations: Array.from({ length: count }, (_, index) => registration(index)),
  }));
  assert.match(html, new RegExp(`Preview removing ${BULK_SELECTION_LIMIT} of ${count}`));
  assert.match(html, new RegExp(`Preview prune of ${BULK_SELECTION_LIMIT} of ${count}`));
  assert.equal(html.match(/aria-label="Preview pruning \/elsewhere\/r\d+"/g)?.length, count);

  const few = render(view({ entries: [entry(1), entry(2)], registrations: [registration(1)] }));
  assert.match(few, /Preview removing all 2/);
  assert.match(few, />Preview prune</);
});

test("an unreadable root is reported, never as nothing left over", () => {
  const html = render(view({ roots: { task: "unreadable", check: "complete" } }));
  assert.match(html, /The task worktrees folder could not be read, so leftovers in it are not listed\./);
  assert.doesNotMatch(html, /Nothing left over/);
  assert.match(render(view()), /Nothing left over/);
});

test("Storage separates leftovers nothing may remove from no leftovers at all", () => {
  assert.equal(leftoverReclaimable(view()), "No leftovers");
  assert.equal(leftoverReclaimable(view({ entries: [entry(1, { kind: "unknown-repository", removable: false })] })), "No removable leftovers");
  assert.equal(leftoverReclaimable(view({ entries: [entry(1)], bytes: 4096 })), "4.0 KiB in 1 leftover");
});
