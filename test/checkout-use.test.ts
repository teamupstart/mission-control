import assert from "node:assert/strict";
import test from "node:test";
import { CHECKOUT_USE_REASONS, checkoutUseBlocker, type CheckoutUseFacts } from "../src/server/worktrees/checkout-use.ts";

// The one rule task worktree retention and the read-only cleanup report both apply to decide
// whether a finished task's checkout is still in use. Pure: the callers gather the facts.

const CHECKOUT = "/state/worktrees/task-1/repo";

function facts(over: Partial<CheckoutUseFacts> = {}): CheckoutUseFacts {
  return {
    taskId: "task-1", paths: [CHECKOUT], sessions: [], episodeSessionId: null, hiddenCwds: [],
    otherTasks: [], sdkSessions: [], transfers: [], checkLeasePaths: [], ...over,
  };
}

test("nothing named holds the checkout", () => {
  assert.equal(checkoutUseBlocker(facts()), null);
});

test("a session holds it by owning the task, by being its episode, or by working inside it, never by containing it", () => {
  const elsewhere = { id: "s", ownsTask: false, paths: ["/elsewhere"] };
  assert.equal(checkoutUseBlocker(facts({ sessions: [elsewhere] })), null);
  assert.equal(checkoutUseBlocker(facts({ sessions: [{ ...elsewhere, ownsTask: true }] })), CHECKOUT_USE_REASONS.session);
  assert.equal(checkoutUseBlocker(facts({ sessions: [elsewhere], episodeSessionId: "s" })), CHECKOUT_USE_REASONS.session);
  assert.equal(checkoutUseBlocker(facts({ sessions: [{ ...elsewhere, paths: [`${CHECKOUT}/src`] }] })), CHECKOUT_USE_REASONS.session);
  assert.equal(checkoutUseBlocker(facts({ sessions: [{ ...elsewhere, paths: ["/", "/Users/me"] }] })), null,
    "an agent at / or ~ contains every checkout and uses none");
  assert.equal(checkoutUseBlocker(facts({ hiddenCwds: ["/"] })), null);
  assert.equal(checkoutUseBlocker(facts({ hiddenCwds: [CHECKOUT] })), CHECKOUT_USE_REASONS.session);
});

test("grants, other tasks' reservations and check leases overlap in either direction", () => {
  assert.equal(checkoutUseBlocker(facts({ otherTasks: [["/state/worktrees/task-1"]] })), CHECKOUT_USE_REASONS.otherTask);
  assert.equal(checkoutUseBlocker(facts({ otherTasks: [[`${CHECKOUT}/nested`]] })), CHECKOUT_USE_REASONS.otherTask);
  assert.equal(checkoutUseBlocker(facts({ otherTasks: [["/state/worktrees/task-2/repo"]] })), null);
  const sdk = { taskId: null, cwd: "/elsewhere", extraDirs: [] as string[] };
  assert.equal(checkoutUseBlocker(facts({ sdkSessions: [sdk] })), null);
  assert.equal(checkoutUseBlocker(facts({ sdkSessions: [{ ...sdk, extraDirs: ["/state/worktrees"] }] })), CHECKOUT_USE_REASONS.sdk,
    "a granted directory above the checkout reaches it");
  assert.equal(checkoutUseBlocker(facts({ sdkSessions: [{ ...sdk, extraDirs: null }] })), CHECKOUT_USE_REASONS.sdk,
    "grants never recorded hold everything");
  assert.equal(checkoutUseBlocker(facts({ sdkSessions: [{ ...sdk, taskId: "task-1" }] })), CHECKOUT_USE_REASONS.sdk);
  assert.equal(checkoutUseBlocker(facts({ sdkSessions: [{ ...sdk, cwd: "/" }] })), null, "an SDK cwd above it does not");
  assert.equal(checkoutUseBlocker(facts({ transfers: [{ taskId: "task-1", cwd: "/elsewhere" }] })), CHECKOUT_USE_REASONS.transfer);
  assert.equal(checkoutUseBlocker(facts({ transfers: [{ taskId: null, cwd: "/" }] })), null);
  assert.equal(checkoutUseBlocker(facts({ checkLeasePaths: ["/state/worktrees"] })), CHECKOUT_USE_REASONS.check);
});
