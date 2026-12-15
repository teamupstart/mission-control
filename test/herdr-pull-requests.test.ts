import assert from "node:assert/strict";
import test from "node:test";

import type { HomeDispatchInboxItem } from "../src/shared/home-dispatch.ts";
import { HerdrTreeTaskSchema } from "../src/shared/herdr-tree.ts";
import { buildHerdrTree, taskPullRequests, taskRounds, taskStages } from "../src/shared/herdr-tree-build.ts";
import type { TaskRepoEntry } from "../src/shared/types.ts";
import { prList } from "../src/server/home-dispatch/inbox.ts";
import { mkSession, mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";

const PRIMARY = "/w/mission-control";
const SIBLING = "/w/herdr";
const url = (repo: string, n: number) => `https://github.com/o/${repo}/pull/${n}`;

const sibling = (over: Partial<TaskRepoEntry> = {}): TaskRepoEntry => ({
  repoRoot: SIBLING, worktreePath: null, branch: "feat/x", provider: null, worktreeLeaseId: null, baseSha: null,
  prUrl: url("herdr", 7), prState: "merged", mergedAt: 5, ...over,
});

test("a single-repository task lists the live session's pull request with its state and CI", () => {
  const task = mkTask({ repoRoot: PRIMARY });
  const session = mkSession({ prUrl: url("mission-control", 12), prNumber: 12, prState: "open", prChecks: "failing" });
  assert.deepEqual(prList(task, session), [
    { number: 12, url: url("mission-control", 12), repoName: "mission-control", state: "open", checks: "failing" },
  ]);
});

test("a merged or closed pull request carries no CI, and a task that only finished with a URL is unknown", () => {
  const task = mkTask({ repoRoot: PRIMARY, outcomeUrl: url("mission-control", 9) });
  const merged = mkSession({ prUrl: url("mission-control", 12), prNumber: 12, prState: "merged", prChecks: "passing" });
  assert.equal(prList(task, merged)[0]!.checks, null);
  const closed = mkSession({ prUrl: url("mission-control", 12), prNumber: 12, prState: "closed", prChecks: "failing" });
  assert.deepEqual(prList(task, closed).map((pr) => [pr.state, pr.checks]), [["closed", null]]);
  assert.deepEqual(prList(task, undefined), [
    { number: 9, url: url("mission-control", 9), repoName: "mission-control", state: null, checks: null },
  ]);
  assert.deepEqual(prList(mkTask({ repoRoot: PRIMARY, outcomeUrl: "https://example.com/report" }), undefined), [], "only a pull request URL counts");
});

test("a multi-repository task lists the primary's pull request first, then each attached repository's, with its own CI", () => {
  const task = mkTask({ repoRoot: PRIMARY, extraRepos: [sibling(), sibling({ repoRoot: "/w/empty", prUrl: null, prState: null, mergedAt: null })] });
  const session = mkSession({
    prUrl: url("mission-control", 12), prNumber: 12, prState: "open", prChecks: "pending",
    task: mkTaskSummary({
      repoPrs: [{ repoRoot: SIBLING, primary: false, prUrl: url("herdr", 7), prState: "merged", mergedAt: 5, feedback: { prNumber: 7, prChecks: "passing", inspector: null } }],
    }),
  });
  assert.deepEqual(prList(task, session), [
    { number: 12, url: url("mission-control", 12), repoName: "mission-control", state: "open", checks: "pending" },
    { number: 7, url: url("herdr", 7), repoName: "herdr", state: "merged", checks: null },
  ], "a repository with no pull request yet is left out");

  const open = mkTask({ repoRoot: PRIMARY, extraRepos: [sibling({ prState: "open", mergedAt: null })] });
  assert.equal(prList(open, session)[1]!.checks, "passing", "an open sibling's CI is read from the card's live feedback");
});

const item = (over: Partial<HomeDispatchInboxItem> = {}): HomeDispatchInboxItem => ({
  taskId: "t1", title: "T", kind: "ship", state: "running", origin: "dashboard", repoRoot: PRIMARY, repoName: "mission-control",
  changedAt: 1, canMessage: false, agent: "claude", runtime: null, ...over,
} as HomeDispatchInboxItem);

const RUN = {
  workflowId: "wf", slug: "no-mistakes", version: 1, status: "running", phase: null, step: 2, of: 2,
  checks: [], blockedReason: null, reviewers: [],
} as unknown as NonNullable<HomeDispatchInboxItem["run"]>;

test("the tree lists the inbox's pull requests, and an older daemon's single one as unknown", () => {
  const prs = [{ number: 12, url: url("mission-control", 12), repoName: "mission-control", state: "open" as const, checks: "passing" as const }];
  assert.deepEqual(taskPullRequests(item({ prs })), [{ number: 12, url: url("mission-control", 12), repo: "mission-control", state: "open", checks: "passing" }]);
  assert.deepEqual(taskPullRequests(item({ pr: { number: 3, url: url("mission-control", 3), checks: null } })),
    [{ number: 3, url: url("mission-control", 3), repo: "mission-control", state: null, checks: null }]);
  assert.deepEqual(taskPullRequests(item()), []);
});

test("rounds count as the dashboard's round line does: the denominator is the repair budget itself, so Round 1 of 15", () => {
  assert.deepEqual(taskRounds(item({ run: RUN })), { current: 2, total: 2 });
  assert.deepEqual(taskRounds(item({ run: { ...RUN, step: 1, of: 15 } })), { current: 1, total: 15 });
  assert.deepEqual(taskRounds(item({ run: { ...RUN, step: null, of: null } })), { current: 0, total: 1 });
  assert.equal(taskRounds(item()), null);
});

test("each stage carries its steps, and a stage from an older daemon has none", () => {
  const steps = [{ name: "npm test", tone: "failed" as const, label: "Failed", reason: null }];
  const run = { ...RUN, stages: [{ name: "Checks", tone: "failed" as const, steps }, { name: "Review", tone: "waiting" as const }], stageIndex: 0 };
  assert.deepEqual(taskStages(item({ run })), [
    { name: "Checks", tone: "failed", current: true, steps },
    { name: "Review", tone: "waiting", current: false, steps: [] },
  ]);
});

test("a tree task built from an inbox item parses with its workflow, rounds and pull requests", () => {
  const prs = [{ number: 12, url: url("mission-control", 12), repoName: "mission-control", state: "merged" as const, checks: null }];
  const tree = buildHerdrTree(
    { items: [item({ run: RUN, prs })], needsYou: [] } as never,
    [],
    { show: () => null, waitingSince: () => null },
    { seq: 1, dashboardUrl: null, residents: [], canStartResidents: true } as never,
  );
  const task = HerdrTreeTaskSchema.parse(tree.groups[0]!.tasks[0]);
  assert.equal(task.workflow, "no-mistakes");
  assert.deepEqual(task.rounds, { current: 2, total: 2 });
  assert.deepEqual(task.prs.map((pr) => [pr.repo, pr.number, pr.state]), [["mission-control", 12, "merged"]]);
});
