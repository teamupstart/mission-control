import assert from "node:assert/strict";
import test from "node:test";
import { survivingSelection } from "../src/server/worktrees/cleanup-attention.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  WorktreeCleanupAttentionState,
  WorktreeCleanupIssue,
} from "../src/shared/worktree-automatic-cleanup.ts";
import {
  initialWorktreeSelection,
  reconcileWorktreeSelection,
  WorktreeCleanupInboxCard,
} from "../src/web/components/WorktreeCleanupInboxCard.tsx";
import { issueStatusBadge } from "../src/web/components/WorktreeCaseRow.tsx";
import { cleanupGroups, diskSize } from "../src/web/lib/cleanup-groups.ts";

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
  assert.match(html, /Dismiss selected \(1\)/);
  assert.match(html, /Check selected \(1\)/);
  assert.match(html, /Local storage cannot safely remove folders or reset Git checkouts/);
  assert.match(html, /Checking or dismissing keeps files and records/);
  assert.match(html, /disabled=""[^>]*>Force remove selected…/);
  assert.match(html, /Archive incomplete/);
  assert.match(html, /Git registration remains/);
  assert.match(html, /Couldn’t check files/);
  assert.match(html, /Copy path/);
  assert.match(html, /Has work to keep.*Preserve them first/s);
  assert.doesNotMatch(html, /Clean up selected|permanent removal|No changes found/);
  assert.equal(initialWorktreeSelection({ ...state, issues: [{ ...issue, id: "replacement" }] }).size, 0);
});

test("cases group by what they ask of the operator, and only the recovery preview offers repair", () => {
  const recovery = { caseId: "case", generation: "generation", occurrence: "a".repeat(64), sourceId: "task:t",
    presence: "registered", blocker: null, actionability: "inspect", previewKnown: true,
    physical: null, repository: null, resource: "r" } as unknown as NonNullable<WorktreeCleanupIssue["recovery"]>;
  const none = { blockingFiles: [], blockingFilesTotal: 0, unpushedCommits: [], unpushedCommitsTotal: 0, risks: [] };
  const issues = [
    makeIssue({ id: "local", recovery }),
    makeIssue({ id: "clean", ...none, recovery }),
    makeIssue({ id: "locked", recovery: { ...recovery, actionability: "locked" }, cleanable: false }),
    makeIssue({ id: "repair", ...none, recovery: { ...recovery, presence: "missing", actionability: "repair", recoveryAction: "repair" } }),
    // An archive hold outranks local work as the blocker, and the files are still there to keep.
    makeIssue({ id: "held", recovery: { ...recovery, blocker: "archive" } }),
  ];
  const shape = (inspect: boolean) => cleanupGroups(issues, inspect).map(group => [group.title, group.issues.map(issue => issue.id)]);
  assert.deepEqual(shape(true), [
    ["Can be repaired", ["repair"]],
    ["Has work to keep", ["local", "held"]],
    ["Inspect first", ["clean"]],
    ["In use", ["locked"]],
  ]);
  assert.deepEqual(shape(false), [
    ["Would lose work", ["local", "held"]],
    ["No local work listed", ["clean", "repair"]],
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
});

test("a registered checkout whose files could not be read never claims to hold no local work", () => {
  const row = (previewKnown: boolean) => renderToStaticMarkup(createElement(WorktreeCleanupInboxCard, { now: NOW,
    state: makeFixtureState({ capability: "inspect", issues: [makeIssue({ id: "r", cleanable: false,
      blockingFiles: [], blockingFilesTotal: 0, unpushedCommits: [], unpushedCommitsTotal: 0, risks: [],
      recovery: { caseId: "case", generation: "generation", occurrence: "a".repeat(64), sourceId: "task:t",
        presence: "registered", blocker: "inspection", actionability: "inspect", previewKnown,
        physical: null, repository: null, resource: "r" } })] }) }));
  assert.match(row(true), /No local work found/);
  assert.doesNotMatch(row(false), /No local work found/);
  assert.match(row(false), /Unverified/);
});
