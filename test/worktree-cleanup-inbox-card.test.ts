import assert from "node:assert/strict";
import test from "node:test";
import { survivingSelection } from "../src/server/worktrees/cleanup-attention.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  WorktreeCleanupAttentionState,
  WorktreeCleanupIssue,
  RecoveryIssue,
} from "../src/shared/worktree-automatic-cleanup.ts";
import {
  initialWorktreeSelection,
  reconcileWorktreeSelection,
  WorktreeCleanupInboxCard,
} from "../src/web/components/WorktreeCleanupInboxCard.tsx";
import { issueStatusBadge, WorktreeCaseRow } from "../src/web/components/WorktreeCaseRow.tsx";
import { Deletion, rowFailures } from "../src/web/components/CleanupResults.tsx";
import { cleanupCost, cleanupGroups, diskSize, visibleCaseKeys } from "../src/web/lib/cleanup-groups.ts";

const NOW = 1_900_000_060_000;

function makeIssue(over: Partial<WorktreeCleanupIssue> & { id: string }): WorktreeCleanupIssue {
  return {
    targetKind: "task-checkout",
    sweepClass: "task-checkout",
    ownership: {
      kind: "task",
      taskId: over.id.replace(/^task:/, ""),
      taskTitle: over.label ?? over.id,
      taskStatus: "done",
      completed: true,
      active: false,
      terminal: true,
      sessionId: null,
      prUrl: "https://github.com/org/repo/pull/42",
      prNumber: 42,
      prState: "merged",
    },
    label: over.id,
    repoName: "mission-control",
    repoRoot: "/repo/mission-control",
    branch: "feat/example",
    path: `/tmp/worktrees/${over.id.replace(/[^a-z0-9-]/gi, "-")}`,
    slotOrdinal: 3,
    checkoutCount: 1,
    diskBytes: 12_288,
    reason: "checkout has untracked files",
    risks: ["local-changes"],
    blockingFiles: [
      { status: "??", path: "notes.tmp", bytes: 256 },
      { status: "M", path: "src/index.ts", bytes: 1024 },
    ],
    blockingFilesTotal: 2,
    unpushedCommits: [
      { sha: "abc1234", subject: "WIP local checkpoint" },
    ],
    unpushedCommitsTotal: 1,
    cleanable: true,
    defaultSelected: true,
    detectedAt: NOW - 300_000,
    ...over,
  };
}

function makeFixtureState(over: Partial<WorktreeCleanupAttentionState> = {}): WorktreeCleanupAttentionState {
  const completed = makeIssue({ id: "task:done-1", label: "Ship billing webhooks" });
  const failed = makeIssue({
    id: "task:fail-1",
    label: "Refactor cache layer",
    ownership: {
      kind: "task",
      taskId: "fail-1",
      taskTitle: "Refactor cache layer",
      taskStatus: "failed",
      completed: false,
      active: false,
      terminal: true,
      sessionId: null,
      prUrl: "https://github.com/org/repo/pull/77",
      prNumber: 77,
      prState: "open",
    },
    reason: "its branch has unpushed commits",
    risks: ["unpushed-commits", "incomplete-task"],
    defaultSelected: false,
  });
  const active = makeIssue({
    id: "slot:active-1",
    targetKind: "pool-slot",
    sweepClass: "pool-lease",
    label: "Investigate flaky CI",
    ownership: {
      kind: "task",
      taskId: "active-1",
      taskTitle: "Investigate flaky CI",
      taskStatus: "running",
      completed: false,
      active: true,
      terminal: false,
      sessionId: "sess-active-1",
      prUrl: null,
      prNumber: null,
      prState: null,
    },
    reason: "quarantined while task is still running",
    risks: ["active-task", "quarantined"],
    cleanable: false,
    defaultSelected: false,
    blockingFiles: [],
    blockingFilesTotal: 0,
    unpushedCommits: [],
    unpushedCommitsTotal: 0,
  });
  const unknownRepo = makeIssue({
    id: "unknown:task/mystery-dir",
    targetKind: "unknown-repository",
    sweepClass: "leftover",
    label: "mystery-dir",
    repoName: null,
    repoRoot: null,
    branch: null,
    slotOrdinal: null,
    ownership: { kind: "unowned", origin: "worktrees" },
    reason: "repository is no longer known to Mission Control",
    risks: ["unknown-repository"],
    defaultSelected: false,
    blockingFiles: [{ status: "local", path: "scratch.txt", bytes: 64 }],
    blockingFilesTotal: 1,
    unpushedCommits: [],
    unpushedCommitsTotal: 0,
  });

  return {
    issues: [completed, failed, active, unknownRepo],
    pendingQuestion: null,
    qaHistory: [],
    savedSelectedIds: null,
    resurfaceRevision: 0,
    lastSweepAt: NOW - 60_000,
    ...over,
  };
}

test("The grouped table names its columns, pre-checks only Completed tasks, locks Active tasks, and shows expandable details + red warning", () => {
  const html = renderToStaticMarkup(
    createElement(WorktreeCleanupInboxCard, {
      state: makeFixtureState(),
      onOpenSession: () => {},
      onOpenWorktreeSettings: () => {},
      now: NOW,
    }),
  );

  for (const column of ["Select", "Task or worktree", "Task status", "Local work", "Size", "Details"]) {
    assert.ok(html.includes(`<th scope="col">${column}</th>`), column);
  }
  assert.match(html, /Would lose work.*Ship billing webhooks.*Refactor cache layer.*mystery-dir.*Skipped.*Investigate flaky CI/s);
  assert.doesNotMatch(html, /Can be repaired|No local work listed/, "an empty group is not drawn");
  assert.match(html, /4 cases/);

  assert.match(html, /Completed \(1\)/);
  assert.match(html, /All removable \(3\)/);
  assert.match(html, /1 of 3 removable selected/);

  assert.match(html, /<input[^>]*type="checkbox"[^>]*aria-label="Select Ship billing webhooks for cleanup"[^>]*checked=""/);
  assert.doesNotMatch(html, /<input[^>]*aria-label="Select Refactor cache layer for cleanup"[^>]*checked=""/);
  assert.doesNotMatch(html, /<input[^>]*aria-label="Select mystery-dir for cleanup"[^>]*checked=""/);
  assert.match(html, /<input[^>]*type="checkbox"[^>]*disabled=""[^>]*aria-label="Cannot select Investigate flaky CI \(Active · Running\)"/);

  assert.match(html, />Completed<\/span>/);
  assert.match(html, /PR #42 Merged/);
  assert.match(html, />Failed<\/span>/);
  assert.match(html, /PR #77 Open/);
  assert.match(html, />Active · Running<\/span>/);
  assert.match(html, />Open session<\/button>/);
  assert.match(html, />Unknown repo<\/span>/);
  assert.match(html, /Unknown repository folder: removing it deletes this directory from disk permanently\./);
  assert.match(html, /Incomplete task: local changes or unpushed commits may contain unfinished work\./);

  assert.match(html, />2 files<\/span>.*>1 unpushed<\/span>/s);
  assert.match(html, /<button[^>]*class="wt-case-toggle"[^>]*aria-expanded="false"[^>]*>Ship billing webhooks<\/button>/);
  assert.match(html, /notes\.tmp/);
  assert.match(html, /src\/index\.ts/);
  assert.match(html, /abc1234/);
  assert.match(html, /WIP local checkpoint/);

  assert.match(html, /role="note"/);
  assert.match(html, /Immediate permanent removal:/);
  assert.match(html, /removes only the 3 removable items shown above \(skips active tasks\)/);
  assert.match(html, />Clean up selected \(1\)<\/button>/);
  assert.match(html, />Clean up all flagged \(3\)<\/button>/);

  assert.match(html, /<button[^>]*class="btn wt-inbox-ask-btn btn-ghost"[^>]*disabled=""[^>]*>Respond with question<\/button>/);
  // With no question typed, Cmd+Enter presses Clean up selected (the operator's decision); the ask button is not a default.
  assert.match(html, /<button[^>]*class="btn btn-danger"[^>]*data-dialog-default="keep-open"[^>]*>Clean up selected/);
  assert.doesNotMatch(html, /data-dialog-default="true"[^>]*>Clean up all flagged/, "Clean up all flagged is never bound");
  assert.doesNotMatch(html, /wt-inbox-ask-btn[^>]*data-dialog-default/);

  assert.doesNotMatch(html, /data-testid/);
});

test("Respond with question illuminates and binds data-dialog-default when non-whitespace text is present", () => {
  const html = renderToStaticMarkup(
    createElement(WorktreeCleanupInboxCard, {
      state: makeFixtureState(),
      initialQuestion: "What is in notes.tmp on Ship billing webhooks?",
      now: NOW,
    }),
  );

  assert.match(
    html,
    /<button[^>]*class="btn wt-inbox-ask-btn btn-primary is-illuminated"[^>]*data-dialog-default="true"[^>]*>Respond with question<\/button>/,
  );
  assert.doesNotMatch(html, /is-illuminated"[^>]*disabled=""/);
  // A typed question owns the shortcut: Clean up selected steps aside.
  assert.doesNotMatch(html, /btn btn-danger"[^>]*data-dialog-default/);
});

test("Returned Q&A banner renders latest Markdown answer, updated badge, fallback indicator, and collapsible prior questions", () => {
  const html = renderToStaticMarkup(
    createElement(WorktreeCleanupInboxCard, {
      state: makeFixtureState({
        resurfaceRevision: 2,
        qaHistory: [
          {
            id: "q-1",
            question: "What is in mystery-dir?",
            answerMarkdown: "It holds a single `scratch.txt` file (64 B).",
            inspectedIds: ["unknown:task/mystery-dir"],
            askedAt: NOW - 120_000,
            answeredAt: NOW - 110_000,
            fallbackReason: null,
          },
          {
            id: "q-2",
            question: "Is Ship billing webhooks safe to remove?",
            answerMarkdown: "**Yes** - PR #42 is merged and `notes.tmp` only has scratch output.",
            inspectedIds: ["task:done-1", "task:fail-1"],
            askedAt: NOW - 30_000,
            answeredAt: NOW - 15_000,
            fallbackReason: "LLM runner unavailable",
          },
        ],
      }),
      now: NOW,
    }),
  );

  assert.match(html, /Updated with your requested detail/);
  assert.match(html, /Inspected 2 worktrees read-only/);
  assert.match(html, /Deterministic Git\/FS fallback/);
  assert.match(html, /Is Ship billing webhooks safe to remove\?/);
  assert.match(html, /<strong>Yes<\/strong>/);
  assert.match(html, /Previous question/);
  assert.match(html, /What is in mystery-dir\?/);
});

test("selection helpers pre-check completed tasks, restore savedSelectedIds on resurface, and preserve manual toggles across SSE updates", () => {
  const state = makeFixtureState();

  assert.deepEqual([...initialWorktreeSelection(state)], ["task:done-1"]);

  const restored = initialWorktreeSelection(
    makeFixtureState({ savedSelectedIds: ["task:fail-1", "slot:active-1", "task:gone"] }),
  );
  assert.deepEqual([...restored], ["task:fail-1"]);

  const manual = new Set(["task:fail-1"]);
  const known = new Set(state.issues.map((issue) => issue.id));
  const brandNewCompleted = makeIssue({ id: "task:done-2", label: "New completed task" });
  const nextRefresh = makeFixtureState({
    issues: [state.issues[1]!, state.issues[2]!, brandNewCompleted],
  });
  const afterRefresh = reconcileWorktreeSelection(manual, known, 0, nextRefresh);
  assert.deepEqual([...afterRefresh].sort(), ["task:done-2", "task:fail-1"]);

  const resurfaced = reconcileWorktreeSelection(
    new Set(["task:done-2"]),
    new Set(nextRefresh.issues.map((issue) => issue.id)),
    0,
    makeFixtureState({
      resurfaceRevision: 1,
      savedSelectedIds: ["task:done-1", "unknown:task/mystery-dir", "slot:active-1"],
    }),
  );
  assert.deepEqual([...resurfaced].sort(), ["task:done-1", "unknown:task/mystery-dir"]);
});

test("the status badge classifies all ownership and target kinds honestly", () => {
  const s = makeFixtureState();
  assert.equal(issueStatusBadge(s.issues[0]!).label, "Completed");
  assert.equal(issueStatusBadge(s.issues[1]!).label, "Failed");
  assert.equal(issueStatusBadge(s.issues[2]!).label, "Active · Running");
  assert.equal(issueStatusBadge(s.issues[3]!).label, "Unknown repo");

  const registered = makeIssue({
    id: "registered:task/reg",
    targetKind: "registered-leftover",
    ownership: { kind: "unowned", origin: "worktrees" },
    defaultSelected: false,
  });
  assert.equal(issueStatusBadge(registered).label, "Unowned · Registered");

  const holdingErr = makeIssue({
    id: "holding:h-1",
    targetKind: "holding-entry",
    ownership: { kind: "unowned", origin: "holding" },
    defaultSelected: false,
  });
  assert.equal(issueStatusBadge(holdingErr).label, "Holding error");
});

test("recovery selections agree across server persistence and browser reconciliation for every actionability", () => {
  const actions = ["inspect", "repair", "recover", "locked"] as const;
  const issues = actions.map(actionability => makeIssue({
    id: actionability, cleanable: false, defaultSelected: false,
    recovery: { caseId: actionability, generation: "generation", occurrence: "a".repeat(64), sourceId: "task:t",
      presence: "unknown", blocker: "inspection", actionability, previewKnown: false,
      physical: null, repository: null, resource: actionability },
  }));
  const saved = [...actions, "gone"];
  const state = makeFixtureState({ capability: "inspect", issues, savedSelectedIds: saved });
  const expected = ["inspect", "repair", "recover"];
  assert.deepEqual(survivingSelection(saved, issues), expected);
  assert.deepEqual([...initialWorktreeSelection(state)], expected);
  assert.deepEqual([...reconcileWorktreeSelection(new Set(saved), new Set(saved), 0, state)], expected);
});

test("inspection exposes dismissal and missing evidence without removal or inferred clean status", () => {
  const issue = makeIssue({ id: "generation", cleanable: false, defaultSelected: false,
    recovery: { caseId: "case", generation: "generation", occurrence: "a".repeat(64), sourceId: "task:t",
      presence: "missing-registered", blocker: "archive", actionability: "recover", previewKnown: false,
      physical: null, repository: null, resource: "r" } });
  const state = makeFixtureState({ capability: "inspect", issues: [issue], savedSelectedIds: [issue.id] });
  const html = renderToStaticMarkup(createElement(WorktreeCleanupInboxCard, { state, now: NOW }));
  assert.match(html, /aria-label="Dismiss selected \(1\)"/);
  assert.match(html, /Check selected \(1\)/);
  assert.match(html, /<b>Check<\/b> looks again for local files, unpushed commits and running tasks\. It changes nothing\./);
  assert.match(html, /disabled=""[^>]*>Delete all \(0\)<\/button>/);
  assert.match(html, /disabled=""[^>]*>Delete selected \(0\)<\/button>/);
  assert.doesNotMatch(html, /Force remove selected|<b>Delete<\/b>|Check all displayed/, "nothing offers a removal that cannot run");
  assert.match(html, /Archive incomplete/);
  assert.match(html, /Git registration remains/);
  assert.match(html, /Couldn’t check files/);
  assert.match(html, /Copy path/);
  assert.doesNotMatch(html, /Delete shipped/, "a group with nothing to delete has no button");
  assert.doesNotMatch(html, /Clean up selected|permanent removal|No changes found/);
  assert.equal(initialWorktreeSelection({ ...state, issues: [{ ...issue, id: "replacement" }] }).size, 0);
});

// Under the recovery preview every finished case can be deleted, so the groups answer whether the
// code shipped. The older card still groups by what Clean up would cost.
test("cases group by whether they shipped under recovery, and by cost without it", () => {
  const recovery = { caseId: "case", generation: "generation", occurrence: "a".repeat(64), sourceId: "task:t",
    presence: "registered", blocker: null, actionability: "inspect", previewKnown: true,
    physical: null, repository: null, resource: "r" } as unknown as NonNullable<WorktreeCleanupIssue["recovery"]>;
  const none = { blockingFiles: [], blockingFilesTotal: 0, unpushedCommits: [], unpushedCommitsTotal: 0, risks: [] };
  const task = (over: Partial<Extract<WorktreeCleanupIssue["ownership"], { kind: "task" }>>) => ({
    kind: "task" as const, taskId: "t", taskTitle: "t", taskStatus: "done" as const, completed: true, active: false,
    terminal: true, sessionId: null, prUrl: null, prNumber: null, prState: null, ...over,
  });
  const issues = [
    makeIssue({ id: "shipped", recovery }),
    makeIssue({ id: "shipped-cancelled", recovery, ownership: task({ taskStatus: "cancelled", prState: "merged" }) }),
    makeIssue({ id: "open-pr", ...none, recovery, ownership: task({ prState: "open", prNumber: 7 }) }),
    makeIssue({ id: "failed", ...none, recovery, ownership: task({ taskStatus: "failed" }) }),
    makeIssue({ id: "leftover", ...none, recovery, targetKind: "leftover", ownership: { kind: "unowned", origin: "worktrees" } }),
    makeIssue({ id: "locked", recovery: { ...recovery, actionability: "locked" }, cleanable: false }),
  ];
  const shape = (inspect: boolean) => cleanupGroups(issues, inspect).map(group => [group.title, group.issues.map(issue => issue.id)]);
  assert.deepEqual(shape(true), [
    ["Shipped", ["shipped", "shipped-cancelled"]],
    ["Finished without a merged PR", ["open-pr", "leftover"]],
    ["Stopped", ["failed"]],
    ["In use", ["locked"]],
  ]);
  assert.deepEqual(shape(false), [
    ["Would lose work", ["shipped", "shipped-cancelled"]],
    ["No local work listed", ["open-pr", "failed", "leftover"]],
    ["Skipped", ["locked"]],
  ]);
  assert.deepEqual(cleanupGroups([], true), []);
});

test("a size that leaves out an unmeasured case says so", () => {
  const measured = makeIssue({ id: "a", diskBytes: 1024 });
  const unmeasured = makeIssue({ id: "b", diskBytes: null });
  assert.equal(diskSize([measured]), "1.0 KiB");
  assert.equal(diskSize([measured, unmeasured]), "at least 1.0 KiB");
  assert.equal(diskSize([unmeasured]), null);
  const html = renderToStaticMarkup(createElement(WorktreeCleanupInboxCard, {
    state: makeFixtureState({ issues: [measured, unmeasured] }), now: NOW,
  }));
  assert.match(html, /at least 1\.0 KiB on disk/);
  assert.match(html, /at least 1\.0 KiB reclaimable/);
  const compact = renderToStaticMarkup(createElement(WorktreeCleanupInboxCard, {
    state: makeFixtureState({ capability: "inspect", issues: [unmeasured] }), now: NOW,
  }));
  assert.match(compact, />Size unknown</, "the compact line has no column heading to explain a bare Unknown");
});

test("a registered checkout whose files could not be read never claims to hold no local work", () => {
  const row = (previewKnown: boolean) => renderToStaticMarkup(createElement(WorktreeCleanupInboxCard, { now: NOW,
    state: makeFixtureState({ capability: "inspect", issues: [makeIssue({ id: "r", cleanable: false,
      blockingFiles: [], blockingFilesTotal: 0, unpushedCommits: [], unpushedCommitsTotal: 0, risks: [],
      recovery: { caseId: "case", generation: "generation", occurrence: "a".repeat(64), sourceId: "task:t",
        presence: "registered", blocker: "inspection", actionability: "inspect", previewKnown,
        physical: null, repository: null, resource: "r" } })] }) }));
  assert.match(row(true), /Nothing is only here/);
  assert.doesNotMatch(row(false), /Nothing is only here/);
  assert.match(row(false), /<td class="wt-case-cost is-loss">Couldn’t check for local work<\/td>/);
});

const recoveryOf = (over: Record<string, unknown> = {}) => ({ caseId: "case", generation: "generation", occurrence: "a".repeat(64),
  sourceId: "task:t", presence: "registered", blocker: "local-work", actionability: "inspect", previewKnown: true,
  physical: null, repository: null, resource: "r", checkout: { provider: "git", revision: "b".repeat(64) }, ...over,
}) as unknown as NonNullable<WorktreeCleanupIssue["recovery"]>;

// Delete releases a task's lease before the files go, so a failed one comes back as a new case.
// Its reason has to follow the folder there, and never onto a different folder put at that path.
test("a failed delete's reason follows its folder to the row's new case", () => {
  const failure = { reason: "Permission denied", uncertain: true, path: "/pool/1/app", folder: "v2:a" };
  const failures = new Map([["old", failure]]);
  const row = (caseId: string, physical: string | null) => makeIssue({ id: caseId, path: failure.path,
    recovery: recoveryOf({ caseId, physical }) });
  const found = (issue: WorktreeCleanupIssue, listed = [issue]) => rowFailures(failures, listed)(issue);

  assert.equal(found(row("new", "v2:a")), failure);
  // A folder that is already gone cannot be some other checkout.
  assert.equal(found(row("new", null)), failure);
  assert.equal(found(row("new", "v2:b")), undefined);
  // While its own case is still listed, no other row at that path takes it.
  const original = row("old", "v2:a");
  const sibling = row("other", "v2:a");
  assert.equal(found(original, [original, sibling]), failure);
  assert.equal(found(sibling, [original, sibling]), undefined);
});

test("the cost line says what only the checkout holds, and marks nothing that survives a delete", () => {
  const clean = { blockingFiles: [], blockingFilesTotal: 0, unpushedCommits: [], unpushedCommitsTotal: 0, risks: [] };
  const cost = (over: Partial<WorktreeCleanupIssue>, recovery = recoveryOf()) => cleanupCost(makeIssue({ id: "c", ...clean, recovery, ...over }));
  assert.deepEqual(cost({ blockingFilesTotal: 1 }), { text: "1 local file is only here", loss: true });
  assert.deepEqual(cost({ blockingFilesTotal: 2, unpushedCommitsTotal: 1 }),
    { text: "2 local files are only here. 1 unpushed commit stays on its branch", loss: true });
  assert.deepEqual(cost({ unpushedCommitsTotal: 3 }), { text: "3 unpushed commits stay on their branch", loss: false });
  // Without a branch nothing else names the commits, so a delete loses them.
  assert.deepEqual(cost({ unpushedCommitsTotal: 1, branch: null }), { text: "1 unpushed commit is only here", loss: true });
  assert.deepEqual(cost({ blockingFilesTotal: 1, unpushedCommitsTotal: 2, branch: null }),
    { text: "1 local file and 2 unpushed commits are only here", loss: true });
  // Files the main checkout also holds are not counted, and do not leave the line naming ignored ones.
  const copies = (localElsewhere: number) => recoveryOf({ presence: "registered",
    checkout: { provider: "git", revision: "b".repeat(64), ignoredPaths: ["node_modules/"], localElsewhere } });
  assert.deepEqual(cost({ blockingFilesTotal: 3 }, copies(2)), { text: "1 local file is only here", loss: true });
  assert.deepEqual(cost({ blockingFilesTotal: 2 }, copies(2)), { text: "Nothing is only here", loss: false });
  // A detached HEAD a branch still holds: the row names no branch, and Delete keeps the commit.
  assert.deepEqual(cost({ unpushedCommitsTotal: 1, branch: null },
    recoveryOf({ checkout: { provider: "git", revision: "b".repeat(64), commitsOnBranch: true } })),
    { text: "1 unpushed commit stays on its branch", loss: false });
  assert.deepEqual(cost({}), { text: "Nothing is only here", loss: false });
  assert.deepEqual(cost({}, recoveryOf({ checkout: { provider: "git", revision: "b".repeat(64), ignoredPaths: ["node_modules/", ".env"] } })),
    { text: "Only ignored files, like node_modules/", loss: false });
  assert.deepEqual(cost({}, recoveryOf({ previewKnown: false })), { text: "Couldn’t check for local work", loss: true });
  assert.deepEqual(cost({}, recoveryOf({ presence: "missing" })), { text: "Checkout missing", loss: false });
  assert.deepEqual(cost({ blockingFilesTotal: 4 }, recoveryOf({ actionability: "locked" })),
    { text: "In use, so it is skipped", loss: false });
  // A folder with no Git repository reads "unknown": its counted files are not all that was looked for.
  assert.deepEqual(cost({ blockingFilesTotal: 1 }, recoveryOf({ presence: "unknown" })),
    { text: "1 local file is only here. Couldn’t check for other local work", loss: true });
  assert.deepEqual(cost({}, recoveryOf({ presence: "unknown" })), { text: "Couldn’t check for local work", loss: true });
  // The commits were read and the files were not, so the line cannot call the delete free.
  assert.deepEqual(cost({ unpushedCommitsTotal: 1 }, recoveryOf({ previewKnown: false })),
    { text: "1 unpushed commit stays on its branch. Couldn’t check for other local work", loss: true });
});

// Delete asks for no confirmation, so every kind of file with no other copy has to be named here.
test("the cost line names env files, an unsaved archive and a held copy, and says when it could not check", () => {
  const clean = { blockingFiles: [], blockingFilesTotal: 0, unpushedCommits: [], unpushedCommitsTotal: 0, risks: [] };
  const offer = (over: Record<string, unknown>) => recoveryOf({ checkout: { revision: "b".repeat(64), ...over } });
  const cost = (recovery: ReturnType<typeof recoveryOf>, over: Partial<WorktreeCleanupIssue> = {}) =>
    cleanupCost(makeIssue({ id: "c", ...clean, recovery, ...over }));
  assert.deepEqual(cost(offer({ envFiles: 2 })), { text: "2 env files are only here", loss: true });
  assert.deepEqual(cost(offer({ envFiles: 1 }), { blockingFilesTotal: 1, unpushedCommitsTotal: 1, branch: null }),
    { text: "1 local file, 1 env file and 1 unpushed commit are only here", loss: true });
  assert.deepEqual(cost(offer({ envFiles: null })), { text: "Couldn’t check env files", loss: true });
  assert.deepEqual(cost(offer({ ignoredPaths: ["node_modules/", ".evidence/"], ignoredOnlyHere: { path: ".evidence/", count: 1 } })),
    { text: "Ignored .evidence/ may be only here", loss: true });
  assert.deepEqual(cost(offer({ ignoredOnlyHere: { path: "notes.local", count: 3 } }), { blockingFilesTotal: 1 }),
    { text: "1 local file is only here. Ignored notes.local and 2 more may be only here", loss: true });
  assert.deepEqual(cost(offer({ ignoredOnlyHere: null })), { text: "Couldn’t check ignored files", loss: true });
  assert.deepEqual(cost(offer({ unarchived: true })), { text: "Its archive was never saved", loss: true });
  assert.deepEqual(cost(recoveryOf({ presence: "missing", checkout: { revision: "b".repeat(64), unarchived: true } })),
    { text: "Checkout missing. Its archive was never saved", loss: true });
  assert.deepEqual(cost(offer({}), { targetKind: "holding-entry" }), { text: "The held copy is only here", loss: true });
});

test("a recovery case is never ticked for the operator, on open or on live arrival", () => {
  // The daemon never sends these flags with a recovery case. The card must not depend on that.
  const flagged = (id: string) => makeIssue({ id, cleanable: true, defaultSelected: true, recovery: recoveryOf({ caseId: id }) });
  const before = makeFixtureState({ capability: "inspect", issues: [flagged("first"), flagged("second")] });
  assert.deepEqual([...initialWorktreeSelection(before)], []);
  const after = makeFixtureState({ capability: "inspect", issues: [...before.issues, flagged("arrived")] });
  assert.deepEqual([...reconcileWorktreeSelection(new Set(["first"]), new Set(["first", "second"]), 0, after)], ["first"]);
});

test("dismissing the whole card covers the pages it does not list, and leaves a timed dismissal alone", async () => {
  const issue = (id: string) => ({ ...makeIssue({ id }), recovery: recoveryOf({ caseId: id }) });
  const pages = [[issue("a"), issue("b")], [issue("c"), issue("d")], [issue("e")]];
  const read = async (offset: number) => ({ issues: pages[offset / 2]!, total: 5, revision: 1, dismissed: { b: 7 } });
  const snoozes = new Map([["cleanup-case:d", { rule: "worktree-cleanup", until: NOW + 1 }]]);
  assert.deepEqual((await visibleCaseKeys(read, snoozes, NOW))?.map(key => key.itemId),
    ["cleanup-case:a", "cleanup-case:c", "cleanup-case:e"]);
  assert.equal(await visibleCaseKeys(async offset => offset ? null : read(0), null, NOW), null, "a missing page dismisses nothing");
});

test("dismissing the whole card starts over when the cases change between pages, and gives up on constant change", async () => {
  const issue = (id: string) => makeIssue({ id, recovery: recoveryOf({ caseId: id }) }) as RecoveryIssue;
  const page = (ids: string[], offset: number, revision: number) =>
    ({ issues: ids.slice(offset, offset + 2).map(issue), total: ids.length, revision, dismissed: {} });
  // "a" resolves after the first page, which would slide "c" out of the next one.
  const offsets: number[] = [];
  const shifting = async (offset: number) => {
    offsets.push(offset);
    return offsets.length === 1 ? page(["a", "b", "c", "d"], offset, 1) : page(["b", "c", "d"], offset, 2);
  };
  assert.deepEqual((await visibleCaseKeys(shifting, null, NOW))?.map(key => key.itemId),
    ["cleanup-case:b", "cleanup-case:c", "cleanup-case:d"]);
  assert.deepEqual(offsets, [0, 2, 0, 2]);
  let reads = 0;
  assert.equal(await visibleCaseKeys(async offset => page(["a", "b", "c"], offset, ++reads), null, NOW), null);
  assert.equal(reads, 8, "the first read and three restarts, two pages each");
});

// The corner notice and the dock line only count: each reason is on its row.
test("a delete reports what went, and points at the rows for what did not", () => {
  const text = (result: Parameters<typeof Deletion>[0]["result"]) =>
    renderToStaticMarkup(createElement(Deletion, { result })).replace(/<[^>]+>/g, "");
  assert.equal(text({ deleted: 5, freedBytes: 2 * 1024 ** 3, kept: 1, uncertain: 0 }),
    "Deleted 5 worktrees, 2.0 GiB freed. 1 was not deleted. The reason is on its row.");
  assert.equal(text({ deleted: 1, freedBytes: 0, kept: 0, uncertain: 0 }), "Deleted 1 worktree. Branches were kept.");
  assert.equal(text({ deleted: 0, freedBytes: 0, kept: 1, uncertain: 0 }), "No worktree was deleted. The reason is on its row.");
  assert.equal(text({ deleted: 0, freedBytes: 0, kept: 0, uncertain: 2 }),
    "No deletion was confirmed. 2 may be partly deleted. Each row gives its reason.");
  assert.equal(text({ deleted: 1, freedBytes: 0, kept: 2, uncertain: 1 }),
    "Deleted 1 worktree. 2 were not deleted. 1 may be partly deleted. Each row gives its reason.");
});

test("the header selects and deletes, and the selection's actions wait for a selection", () => {
  const issue = (id: string, recovery: ReturnType<typeof recoveryOf>) =>
    makeIssue({ id, label: id, cleanable: false, defaultSelected: false, recovery });
  const issues = [
    issue("first", recoveryOf()), issue("second", recoveryOf({ caseId: "second" })),
    issue("leftover", recoveryOf({ caseId: "leftover", checkout: undefined })),
    issue("running", recoveryOf({ caseId: "running", checkout: undefined, actionability: "locked" })),
  ];
  // The card remembers its selection for the next mount, so each render states its own.
  const render = (savedSelectedIds: string[], resurfaceRevision: number) => renderToStaticMarkup(createElement(WorktreeCleanupInboxCard, {
    state: makeFixtureState({ capability: "inspect", issues, savedSelectedIds, resurfaceRevision }), now: NOW }));
  const idle = render([], 1);
  assert.match(idle, />Select all \(3\)<\/button>/, "the locked one is left out");
  assert.match(idle, />Delete all \(2\)<\/button>/);
  assert.match(idle, />Delete shipped \(2\)<\/button>/);
  assert.match(idle, /Leaves 2 in use or waiting on recovery/);
  assert.match(idle, /<b>Delete<\/b> removes the worktree and its local files right away, ignored files included, with no undo\. Branches stay\./);
  assert.doesNotMatch(idle, /selected<\/strong>|Check selected|Dismiss selected|Delete selected/);
  const picked = render(["first", "leftover"], 2);
  assert.match(picked, /<strong>2 selected<\/strong>/);
  assert.match(picked, />Delete selected \(1\)<\/button>/);
  assert.match(picked, /Leaves 1 in use or waiting on recovery/);
  assert.match(render(["first", "second", "leftover"], 3), />Clear selection<\/button>/);
});

// A refused delete explains itself where the operator clicked, with the daemon's own reason, and
// offers to try again only while Delete is still offered.
test("a failed delete shows its reason on the row, with Try again", () => {
  const row = (checkout: boolean, failure: { reason: string; uncertain: boolean }) => renderToStaticMarkup(createElement(WorktreeCaseRow, {
    issue: makeIssue({ id: "r", label: "Fix the login form",
      recovery: recoveryOf(checkout ? {} : { checkout: undefined, actionability: "locked" }) }),
    inspect: true, checked: false, busy: false, now: NOW, onToggle: () => {}, onDelete: () => {}, failure,
  })).replace(/<tr id=.*$/s, "").replace(/<[^>]+>/g, "");
  assert.match(row(true, { reason: "a terminal is open in this folder", uncertain: false }),
    /Not deleted: a terminal is open in this folder\. Try again/);
  assert.match(row(true, { reason: "Checkout or owner changed. Review the current case.", uncertain: false }),
    /Not deleted: Checkout or owner changed\. Review the current case\. Try again/);
  assert.match(row(true, { reason: "the folder could not be removed", uncertain: true }),
    /May be partly deleted: the folder could not be removed\. Try again/);
  const refused = row(false, { reason: "the task is still running", uncertain: false });
  assert.match(refused, /Not deleted: the task is still running\./);
  assert.doesNotMatch(refused, /Try again/);
});

// The row says whether the code shipped, from the pull request the daemon recorded for it.
test("each row labels its pull request, or says there is none", () => {
  const pill = (over: Partial<WorktreeCleanupIssue>) => /<(?:a|span) class="wt-case-pill (is-[a-z]+)"[^>]*>([^<]*)</.exec(
    renderToStaticMarkup(createElement(WorktreeCaseRow, { issue: makeIssue({ id: "p", recovery: recoveryOf(), ...over }),
      inspect: true, checked: false, busy: false, now: NOW, onToggle: () => {} })))?.slice(1);
  const owned = (over: Record<string, unknown>) => ({ ownership: { ...makeIssue({ id: "p" }).ownership, ...over } as
    WorktreeCleanupIssue["ownership"] });
  assert.deepEqual(pill({}), ["is-merged", "PR #42 merged"]);
  assert.deepEqual(pill(owned({ prState: "open", prNumber: 168 })), ["is-open", "PR #168 open"]);
  assert.deepEqual(pill(owned({ prState: "closed", prNumber: 141 })), ["is-closed", "PR #141 closed"]);
  assert.deepEqual(pill(owned({ prState: null, prNumber: null, prUrl: null })), ["is-none", "No PR"]);
  assert.deepEqual(pill(owned({ prState: null, prNumber: null, prUrl: null, taskStatus: "cancelled" })), ["is-plain", "No PR"]);
  assert.deepEqual(pill({ targetKind: "leftover", ownership: { kind: "unowned", origin: "worktrees" } }),
    ["is-plain", "Unowned · Leftover"]);
});
