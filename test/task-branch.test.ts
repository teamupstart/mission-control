// The branch a task starts on: its name, how it is recognised, and what creating it may not do.
import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { deleteUnusedTaskBranch, isTaskStartingBranch, startTaskBranch, taskBranchName, taskShortId } from "../src/server/git/task-branch.ts";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const TASK = "a1b2c3d4-0000-4000-8000-000000000000";
const SHORT = taskShortId(TASK);

function detachedCheckout(prefix: string) {
  const checkout = join(tempDir(prefix), "checkout");
  seedGitRepo(checkout, { branch: "main" });
  gitIn(checkout, "checkout", "-q", "--detach");
  return { checkout, head: gitIn(checkout, "rev-parse", "HEAD") };
}

test("a task's starting branch is recognised by the task id its name carries", () => {
  const name = taskBranchName("fix-the-thing", SHORT);
  assert.equal(name, "harness/fix-the-thing-a1b2c3");
  for (const branch of [name, `${name}-2`, `${name}-9`, "harness/renamed-title-a1b2c3"]) {
    assert.equal(isTaskStartingBranch(branch, TASK), true, branch);
  }
  for (const branch of [null, "main", "fix/the-thing-a1b2c3", "harness/fix-the-thing-ffffff", `${name}-1`, `${name}-10`, `${name}-review`]) {
    assert.equal(isTaskStartingBranch(branch, TASK), false, String(branch));
  }
});

test("starting a branch moves only HEAD and takes the next free name", async () => {
  const { checkout, head } = detachedCheckout("task-branch-start-");
  assert.equal(await startTaskBranch(checkout, "slug", SHORT), "harness/slug-a1b2c3");
  assert.equal(gitIn(checkout, "symbolic-ref", "--short", "HEAD"), "harness/slug-a1b2c3");
  assert.equal(gitIn(checkout, "rev-parse", "HEAD"), head);
  assert.equal(gitIn(checkout, "status", "--porcelain"), "");

  gitIn(checkout, "checkout", "-q", "--detach");
  assert.equal(await startTaskBranch(checkout, "slug", SHORT), "harness/slug-a1b2c3-2");
});

test("no hook runs while a starting branch is created", async () => {
  const { checkout } = detachedCheckout("task-branch-hooks-");
  const ran = join(checkout, "..", "hook-ran");
  const hook = join(checkout, ".git", "hooks", "post-checkout");
  writeFileSync(hook, `#!/bin/sh\ntouch '${ran}'\n`);
  chmodSync(hook, 0o755);
  assert.ok(await startTaskBranch(checkout, "slug", SHORT));
  assert.equal(existsSync(ran), false);
  gitIn(checkout, "checkout", "-q", "main");
  assert.equal(existsSync(ran), true, "the fixture's hook works, so its silence above means something");
});

test("a refused branch leaves the checkout detached instead of failing the launch", async (t) => {
  const { checkout, head } = detachedCheckout("task-branch-refused-");
  // A branch named `harness` leaves no room for `harness/...`.
  gitIn(checkout, "branch", "harness");
  const warn = t.mock.method(console, "warn", () => {});
  assert.equal(await startTaskBranch(checkout, "slug", SHORT), null);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(gitIn(checkout, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
  assert.equal(gitIn(checkout, "rev-parse", "HEAD"), head);
});

test("only an unused starting branch that no checkout holds is deleted", async () => {
  const { checkout, head } = detachedCheckout("task-branch-delete-");
  const exists = (branch: string) => gitIn(checkout, "for-each-ref", "--format=%(refname:short)", `refs/heads/${branch}`) === branch;

  gitIn(checkout, "branch", "feature");
  await deleteUnusedTaskBranch(checkout, "feature", head);
  assert.equal(exists("feature"), true, "an agent's own branch is never Mission Control's to delete");

  const branch = await startTaskBranch(checkout, "slug", SHORT);
  assert.ok(branch);
  await deleteUnusedTaskBranch(checkout, branch, head);
  assert.equal(exists(branch), true, "a branch somebody has checked out stays");

  gitIn(checkout, "checkout", "-q", "--detach");
  await deleteUnusedTaskBranch(checkout, branch, null);
  assert.equal(exists(branch), true, "without a known base nothing proves it unused");
  await deleteUnusedTaskBranch(checkout, branch, head);
  assert.equal(exists(branch), false);
});
