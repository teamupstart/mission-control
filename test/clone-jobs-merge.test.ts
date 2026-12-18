import assert from "node:assert/strict";
import test from "node:test";

import type { RepoCloneJob } from "../src/shared/repo-clone.ts";
import { setupHashFor } from "../src/web/lib/clone-setup-link.ts";
import { mergeHeldJobs, withoutSupersededAttempts } from "../src/web/useCloneJobs.ts";

function job(over: Partial<RepoCloneJob>): RepoCloneJob {
  return {
    id: "a",
    owner: "ada",
    name: "widgets",
    directory: "/home/ada/code",
    destination: "/home/ada/code/widgets",
    state: "cloning",
    percent: null,
    phaseText: "",
    trust: "none",
    trusted: false,
    trustError: null,
    error: null,
    agentConfig: [],
    requestIds: [],
    startedAt: 1,
    endedAt: null,
    ...over,
  };
}

test("held action answers reconcile with the list, and a retry's new job leads until the list has it", () => {
  const listed = [
    job({ id: "a", state: "cloning", percent: 40, startedAt: 1 }),
    job({ id: "z", name: "other", state: "done", startedAt: 0 }),
  ];
  const cancelled = job({ id: "a", state: "cancelled", startedAt: 1 });
  const retried = job({ id: "n", state: "queued", startedAt: 5 });
  const merged = mergeHeldJobs(listed, { a: cancelled, n: retried });
  assert.deepEqual(merged.map((entry) => `${entry.id}:${entry.state}`), ["n:queued", "a:cancelled", "z:done"]);
  // Nothing held: the list as it is.
  assert.deepEqual(mergeHeldJobs(listed, {}).map((entry) => entry.id), ["a", "z"]);
  // A list that has caught up (same state) is reported as the list says it, with its progress.
  assert.equal(mergeHeldJobs([job({ id: "a", state: "cancelled", percent: 40 })], { a: cancelled })[0]?.percent, 40);
});

test("a failed or cancelled attempt is put away once a newer attempt at the same repository is running or done", () => {
  const failed = job({ id: "old", state: "failed", startedAt: 1 });
  const running = job({ id: "new", state: "cloning", startedAt: 2 });
  assert.deepEqual(withoutSupersededAttempts([running, failed]).map((entry) => entry.id), ["new"]);
  // It is also put away once a newer attempt has finished successfully.
  assert.deepEqual(withoutSupersededAttempts([job({ id: "ok", state: "done", startedAt: 2 }), failed]).map((entry) => entry.id), ["ok"]);
  // With no newer running attempt the failure stays, with its Retry.
  assert.deepEqual(withoutSupersededAttempts([failed]).map((entry) => entry.id), ["old"]);
  // A finished clone is kept, and so is another repository's failure.
  const done = job({ id: "d", state: "done", startedAt: 1 });
  const otherFailed = job({ id: "o", name: "gadgets", state: "failed", startedAt: 1 });
  assert.deepEqual(withoutSupersededAttempts([running, done, otherFailed]).map((entry) => entry.id), ["new", "d", "o"]);
  // A newer attempt that has itself failed does not hide the older one.
  assert.deepEqual(withoutSupersededAttempts([job({ id: "x", state: "failed", startedAt: 3 }), failed]).map((entry) => entry.id), ["x", "old"]);
});

test("Open Setup goes to the repositories for a full index and to the GitHub CLI row otherwise", () => {
  assert.match(setupHashFor("index-full"), /anchor=setup%2Frepositories-directories$/);
  for (const code of ["gh-missing", "gh-outdated"] as const) {
    assert.match(setupHashFor(code), /anchor=setup%2Fdependency-gh-cli$/);
  }
});
