import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// A hook that reaches the daemon and matches no session used to vanish: `applyHook` took its
// no-target branch and nothing said so. It is now recorded once per agent session id.

const home = tempDir("mission-unmatched-hooks-");
process.env.MISSION_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

openDb();

function mkDiscovered(id: string, cwd: string, paneId: string): DiscoveredSession {
  return {
    syntheticId: id,
    agent: "claude",
    name: id,
    nameSource: "process",
    cwd,
    gitBranch: "feature",
    pid: 1,
    tty: "ttys1",
    terminals: [mkMuxHandle({ session: "s", windowName: "w", windowIndex: 0, paneId })],
    startedAt: 0,
  } as DiscoveredSession;
}

function hook(sessionId: string, cwd: string, event = "Stop") {
  return { agent: "claude" as const, event, sessionId, cwd, transcriptPath: null, env: {} };
}

/** Collect `console.warn` lines for the duration of `fn`. */
function warnings(t: { mock: { method: (o: object, m: string, f: (...a: unknown[]) => void) => unknown } }, fn: () => void): string[] {
  const lines: string[] = [];
  t.mock.method(console, "warn", (...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  fn();
  return lines;
}

test("an ambiguous cwd is recorded once per agent session and warned once", (t) => {
  const registry = new Registry();
  registry.applyDiscovery([mkDiscovered("a", "/shared", "%1"), mkDiscovered("b", "/shared", "%2")]);
  const lines = warnings(t, () => {
    for (let i = 0; i < 4; i++) registry.applyHook(hook("agent-amb", "/shared"));
  });
  const summary = registry.unmatchedHookSummary();
  assert.equal(summary.byReason.ambiguous_cwd, 1);
  assert.equal(summary.records.length, 1);
  assert.equal(summary.records[0]?.events, 4);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /ambiguous_cwd/);
});

test("a hook that matches nothing is recorded once and warned once", (t) => {
  const registry = new Registry();
  registry.applyDiscovery([mkDiscovered("a", "/elsewhere", "%1")]);
  const lines = warnings(t, () => {
    for (let i = 0; i < 3; i++) registry.applyHook(hook("agent-none", "/nowhere"));
  });
  const summary = registry.unmatchedHookSummary();
  assert.equal(summary.byReason.no_match, 1);
  assert.equal(summary.records[0]?.events, 3);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /no_match/);
});

test("a session hidden by discovery admission is counted but never warned", (t) => {
  const registry = new Registry();
  registry.applyDiscovery([], [], new Set(["/hidden"]));
  const lines = warnings(t, () => {
    for (let i = 0; i < 3; i++) registry.applyHook(hook("agent-hidden", "/hidden"));
  });
  const summary = registry.unmatchedHookSummary();
  assert.equal(summary.byReason.hidden_by_admission, 1);
  assert.equal(summary.records[0]?.events, 3);
  assert.deepEqual(lines, []);
});

test("a bound hook records nothing, and the record stays bounded", () => {
  const registry = new Registry();
  registry.applyDiscovery([mkDiscovered("solo", "/solo", "%1")]);
  registry.applyHook(hook("agent-solo", "/solo"));
  assert.equal(registry.unmatchedHookSummary().records.length, 0);
  const quiet = console.warn;
  console.warn = () => {};
  try {
    for (let i = 0; i < 400; i++) registry.applyHook(hook(`agent-flood-${i}`, "/nowhere"));
  } finally {
    console.warn = quiet;
  }
  assert.equal(registry.unmatchedHookSummary().records.length, 256);
});

test("a cwd shared by a visible and a hidden session is ambiguous and warns", (t) => {
  const registry = new Registry();
  registry.applyDiscovery([mkDiscovered("vis", "/both", "%1")], [], new Set(["/both"]));
  const lines = warnings(t, () => {
    for (let i = 0; i < 2; i++) registry.applyHook(hook("agent-both", "/both"));
  });
  const summary = registry.unmatchedHookSummary();
  assert.equal(summary.byReason.ambiguous_cwd, 1);
  assert.equal(summary.byReason.hidden_by_admission, 0);
  assert.equal(lines.length, 1);
});

test("a hook the lookup refuses for a tracked transfer is not recorded and leaves the warning available", async (t) => {
  const { reserveSessionTransfer, updateSessionTransfer } = await import("../src/server/session-transfers/store.ts");
  const registry = new Registry();
  registry.applyDiscovery([mkDiscovered("src", "/xfer", "%1")]);
  const transfer = reserveSessionTransfer({ sourceSessionId: "src", noteKey: "agent-xfer", taskId: null,
    facts: { agent: "claude", nativeId: "agent-xfer", sourceName: "Transfer", sourceRuntime: "sdk", sourceEpisodeId: null,
      cwd: "/xfer", repoRoot: null, taskIdentity: null, taskEpisodeId: null, pinnedBindings: [], leaseRoot: "/unused",
      leaseId: "unused", backend: null, home: null, sourceStopped: false, stopStarted: false, sourceProcess: null,
      launchAt: null, launchOutcome: "not_started", canEnd: false } });
  const lines = warnings(t, () => registry.applyHook(hook("agent-xfer", "/xfer")));
  assert.equal(registry.unmatchedHookSummary().records.length, 0);
  assert.deepEqual(lines, []);
  updateSessionTransfer(transfer, { state: "aborted" });
  const after = warnings(t, () => registry.applyHook(hook("agent-xfer", "/nowhere")));
  assert.equal(registry.unmatchedHookSummary().byReason.no_match, 1);
  assert.equal(after.length, 1);
});

test("the 257th id evicts the oldest, and the evicted id is recorded and warned again", (t) => {
  const registry = new Registry();
  const lines = warnings(t, () => {
    for (let i = 0; i < 256; i++) registry.applyHook(hook(`agent-cap-${i}`, "/nowhere"));
  });
  assert.equal(lines.length, 256);
  assert.equal(registry.unmatchedHookSummary().records.length, 256);
  const again = warnings(t, () => registry.applyHook(hook("agent-cap-256", "/nowhere")));
  const ids = registry.unmatchedHookSummary().records.map((r) => r.agentSessionId);
  assert.equal(ids.length, 256);
  assert.equal(ids.includes("agent-cap-0"), false, "the oldest id was evicted");
  assert.equal(ids.includes("agent-cap-256"), true, "the new record is kept");
  assert.equal(again.length, 1);
  const rewarn = warnings(t, () => registry.applyHook(hook("agent-cap-0", "/nowhere")));
  assert.equal(rewarn.length, 1, "an evicted id warns again on its next miss");
});
