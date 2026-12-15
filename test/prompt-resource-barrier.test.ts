import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkEmuHandle, mkMuxHandle, mkTask } from "./helpers/session-fixture.ts";
import { terminalResourceId } from "../src/shared/pane.ts";
import type { BoundPane } from "../src/server/terminal/registry.ts";
import type { PasteResult, TerminalResult } from "../src/server/terminal/types.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-prompt-resource-barrier-");
process.env.HARNESS_HOME = home;
const { Registry } = await import("../src/server/registry.ts");
const { injectPrompt, sendText } = await import("../src/server/actions.ts");

const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const ok = (): TerminalResult => ({ ok: true, outcomeUnknown: false });
/** A paste from a backend that holds the composer, which every fake here stands in for. */
const held = (): PasteResult => ({ ok: true, outcomeUnknown: false, submitted: false });

function setup(over: {
  cwd?: string | null;
  homeName?: string;
  worktreePath?: string;
  terminal?: "emulator" | "cmux";
} = {}) {
  const registry = new Registry();
  const cwd = Object.hasOwn(over, "cwd") ? over.cwd! : "/repo/resource-session";
  const terminals = over.homeName
    ? over.terminal === "cmux"
      ? [mkMuxHandle({ backend: "cmux", session: "workspace-uuid", sessionName: over.homeName, paneId: "surface-id" })]
      : [mkEmuHandle({ tabTitle: over.homeName, paneId: "emulator-pane" })]
    : [];
  const discovered: DiscoveredSession = {
    syntheticId: "resource-session",
    agent: "claude",
    name: "resource-session",
    nameSource: over.homeName ? "wezterm" : "process",
    cwd,
    gitBranch: "harness/cancelled-owner",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 1,
    tty: null,
    terminals,
    startedAt: 0,
  };
  registry.applyDiscovery([discovered]);
  const session = registry.getSession("resource-session")!;
  registry.upsertTask(mkTask({
    id: "cancelled-owner",
    title: "Cancelled owner",
    status: "cancelled",
    repoRoot: "/repo",
    worktreePath: over.worktreePath ?? session.cwd,
    branch: "harness/cancelled-owner",
    provider: "git",
    homeName: over.homeName ?? null,
    terminalResourceId: terminals[0] ? terminalResourceId(terminals[0]) : null,
  }));
  const writes: string[] = [];
  const pane: BoundPane = {
    kind: "multiplexer",
    backend: "tmux",
    label: "tmux",
    token: "tmux:%1",
    capture: async () => null,
    mode: async () => null,
    write: {
      text: async (text) => (writes.push(`text:${text}`), ok()),
      keys: async () => (writes.push("keys"), ok()),
      paste: async (text) => (writes.push(`paste:${text}`), held()),
    },
  };
  return {
    registry,
    session,
    writes,
    pane,
    deps: {
      pane: () => pane,
      capture: async () => null,
      sleep: async () => {},
    },
    guard: () => registry.promptResourceBlockerForSession(session.id),
  };
}

test("dashboard send cannot reuse a session with cancelled resources", async () => {
  const { session, writes, deps, guard } = setup();
  const result = await sendText(session, "dashboard work", true, deps, guard);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /clean up.*cancelled task/);
  assert.deepEqual(writes, []);
});

test("transcript injection cannot reuse a session with cancelled resources", async () => {
  const { session, writes, deps, guard } = setup();
  const result = await injectPrompt(session, "transcript work", deps, guard);
  assert.equal(result.ok, false);
  assert.equal(result.pasted, false);
  assert.deepEqual(writes, []);
});

test("work-queue delivery cannot reuse a session with cancelled resources", async () => {
  const { session, writes, deps, guard } = setup();
  const result = await injectPrompt(session, "queued work", deps, guard);
  assert.equal(result.ok, false);
  assert.equal(result.pasted, false);
  assert.deepEqual(writes, []);
});

test("Foreman delivery cannot reuse a session with cancelled resources", async () => {
  const { session, writes, deps, guard } = setup();
  const result = await sendText(session, "Foreman work", false, deps, guard);
  assert.equal(result.ok, false);
  assert.deepEqual(writes, []);
});

test("prompt delivery rechecks ownership immediately before the pane write", async () => {
  const { registry, session, writes, pane, deps, guard } = setup();
  registry.upsertTask({
    ...registry.getTask("cancelled-owner")!,
    status: "running",
  });
  pane.mode = async () => {
    registry.upsertTask({
      ...registry.getTask("cancelled-owner")!,
      status: "cancelled",
    });
    return null;
  };

  const result = await injectPrompt(session, "racing work", deps, guard);
  assert.equal(result.ok, false);
  assert.equal(result.pasted, false);
  assert.deepEqual(writes, []);
});

test("emulator home ownership blocks prompts when cwd is unavailable", async () => {
  const { session, writes, deps, guard } = setup({
    cwd: null,
    homeName: "emulator-home",
    worktreePath: "/repo/old-worktree",
  });
  const result = await injectPrompt(session, "replacement work", deps, guard);
  assert.equal(result.ok, false);
  assert.equal(result.pasted, false);
  assert.deepEqual(writes, []);
});

test("emulator home ownership blocks prompts after cwd changes", async () => {
  const { session, writes, deps, guard } = setup({
    cwd: "/repo/new-cwd",
    homeName: "emulator-home",
    worktreePath: "/repo/old-worktree",
  });
  const result = await sendText(session, "replacement work", true, deps, guard);
  assert.equal(result.ok, false);
  assert.deepEqual(writes, []);
});

test("cmux home ownership blocks prompts when cwd is unavailable", async () => {
  const { session, writes, deps, guard } = setup({
    cwd: null,
    homeName: "cmux-home",
    worktreePath: "/repo/old-worktree",
    terminal: "cmux",
  });
  const result = await injectPrompt(session, "replacement work", deps, guard);
  assert.equal(result.ok, false);
  assert.deepEqual(writes, []);
});

test("cmux home ownership blocks prompts after cwd changes", async () => {
  const { session, writes, deps, guard } = setup({
    cwd: "/repo/new-cwd",
    homeName: "cmux-home",
    worktreePath: "/repo/old-worktree",
    terminal: "cmux",
  });
  const result = await sendText(session, "replacement work", true, deps, guard);
  assert.equal(result.ok, false);
  assert.deepEqual(writes, []);
});

test("a plan form snoozed mid-delivery stops a terminal Foreman write before the pane write", async () => {
  // A snoozed plan form leaves the session idle and not needs-you, so the worker's checks and the
  // route's can all pass before the operator snoozes it. The guard runs inside the pane lock
  // immediately before the write, so a snooze that lands there still refuses the delivery.
  const { foremanBlockedNow } = await import("../src/server/routes.ts");
  const { ReviewManager } = await import("../src/server/reviews.ts");
  for (const deliver of ["inject", "send"] as const) {
    for (const snooze of [false, true]) {
      const { registry, session, writes, pane, deps } = setup();
      registry.upsertTask({ ...registry.getTask("cancelled-owner")!, status: "running", sessionId: session.id });
      const reviews = new ReviewManager(registry);
      let planId: string | null = null;
      pane.mode = async () => {
        if (snooze) {
          const plan = reviews.create(session.id, "plan-decisions", "Release plan", "# Release plan", [
            { id: "q", question: "Ship now?", options: [{ id: "a", label: "Yes" }, { id: "b", label: "Wait" }] },
          ], { waitMode: "message" });
          reviews.snooze(plan.id, 60 * 60_000, { mode: "hold" });
          planId = plan.id;
          assert.equal(registry.getSession(session.id)?.snoozedPlanForms, 1);
        }
        return null;
      };
      const guard = () => foremanBlockedNow(registry, session.id, "foreman")
        ?? registry.promptResourceBlockerForSession(session.id);
      try {
        const result = deliver === "inject"
          ? await injectPrompt(session, "Wrap up and open the PR", deps, guard)
          : await sendText(session, "Wrap up and open the PR", true, deps, guard);
        if (snooze) {
          assert.equal(result.ok, false, `${deliver} wrote into a session whose plan was snoozed mid-delivery`);
          assert.deepEqual(writes, []);
          // A human write is never held by it.
          assert.equal(foremanBlockedNow(registry, session.id, "human"), null);
        } else {
          // Control: the same Foreman delivery into the unheld session lands.
          assert.equal(result.ok, true, `${deliver} into the unheld session did not land`);
          assert.notDeepEqual(writes, []);
        }
      } finally {
        // Every case here shares one session id and database, so take the plan back.
        if (planId) reviews.withdrawQuestion(session.id, planId, "Test cleanup.");
      }
    }
  }
});

test("a blocker reported mid-delivery stops a terminal Foreman write before the pane write", async () => {
  // The route's Foreman guard, driven through the real terminal transport: it runs inside the
  // pane lock immediately before the write, so a blocker that lands after the route's own
  // checks still refuses the delivery.
  const { foremanBlockedNow } = await import("../src/server/routes.ts");
  for (const deliver of ["inject", "send"] as const) {
    const { registry, session, writes, pane, deps } = setup();
    registry.upsertTask({ ...registry.getTask("cancelled-owner")!, status: "running", sessionId: session.id });
    pane.mode = async () => {
      const reported = registry.reportBlocker(session.id, {
        kind: "question", reason: "Asked platform", waitingOn: "Dana", resumeWhen: "Dana answers",
        referenceUrl: null, details: null,
      });
      assert.equal(reported.ok, true);
      return null;
    };
    const guard = () => foremanBlockedNow(registry, session.id, "foreman")
      ?? registry.promptResourceBlockerForSession(session.id);
    const result = deliver === "inject"
      ? await injectPrompt(session, "Wrap up and open the PR", deps, guard)
      : await sendText(session, "Wrap up and open the PR", true, deps, guard);
    assert.equal(result.ok, false, `${deliver} wrote into a session that became blocked mid-delivery`);
    assert.deepEqual(writes, []);
    // A human write is never held by a blocker.
    assert.equal(foremanBlockedNow(registry, session.id, "human"), null);
  }
});
