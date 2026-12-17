import { test } from "node:test";
import assert from "node:assert/strict";
import { overlayKeyFromEnv, sessionKey } from "../src/server/registry.ts";
import { claudeHooks, isIdleNudge } from "../src/server/harness/claude/hooks.ts";
import { reportBucket } from "../src/shared/session.ts";
import type { HookIngest } from "../src/shared/protocol.ts";
import type { Session } from "../src/shared/types.ts";
import { mkEmuHandle, mkMuxHandle } from "./helpers/session-fixture.ts";

function evt(p: Partial<HookIngest> & Pick<HookIngest, "event">): HookIngest {
  return { agent: "claude", sessionId: null, cwd: null, transcriptPath: null, env: {}, ...p };
}

function sessionFixture(p: Partial<Session> = {}): Session {
  return {
    blocker: null,
    awaiting: null,
    id: "x",
    agent: "claude",
    name: "n",
    runtime: "terminal",
    // Hook ingest mechanics on a plainly discovered session - no invite in play.
    foremanInvite: null,
    nameSource: "tmux",
    state: "working",
    cwd: null,
    gitBranch: null,
    gitRoot: null,
    repoRoot: null,
    pid: 1,
    tty: "ttys1",
    permissionMode: null,
    terminals: [mkMuxHandle({ session: "s", windowName: "w", windowIndex: 0, paneId: "%3" }), mkEmuHandle({ paneId: "7", tabId: "1", windowId: "0", tabTitle: "t", isActive: false })],
    agentSessionId: null,
    transcriptPath: null,
    instrumented: false,
    stateConfirmed: false,
    hooksSeen: false,
    activity: null,
    startedAt: null,
    firstSeen: 0,
    lastSeen: 0,
    lastActivity: null,
    pendingReviews: 0, openQuestions: 0,
    task: null,
    prUrl: null,
    prNumber: null,
    prState: null,
    prChecks: null,
    meta: null,
    effortBaselineReady: false,
    pendingEffort: null,
    note: null, cost: null, goal: null,
    queue: null,
    pendingTurns: [],
    orphanedQueue: null,
    inspector: null,
    pipeline: null,
    paneDialog: null,
    ...p,
  };
}

test("the Claude hook spec maps lifecycle events to session states", () => {
  assert.equal(claudeHooks.toState(evt({ event: "UserPromptSubmit", prompt: "do x" })).state, "working");
  assert.equal(claudeHooks.toState(evt({ event: "PreToolUse", toolName: "Bash" })).state, "working");
  assert.equal(claudeHooks.toState(evt({ event: "Notification", message: "need perms" })).state, "awaiting_input");
  assert.equal(claudeHooks.toState(evt({ event: "Stop" })).state, "idle");
  assert.equal(claudeHooks.toState(evt({ event: "SessionStart", source: "startup" })).state, "idle");
  assert.equal(claudeHooks.toState(evt({ event: "SessionEnd", reason: "clear" })).state, "exited");
});

// Regression: Claude Code fires `Notification` for two unrelated things - a real
// ask, and a ~60s idle timer on the prompt. Both used to map to `awaiting_input`,
// so every session that simply went quiet claimed it needed you a minute later,
// and (worse) it could never leave that state on its own.
//
// The strings below are not invented: they are every distinct Notification message
// observed across 61 such events in the daemon's own session_events log. Keeping
// them verbatim is the point of these tests - the fix rides entirely on matching
// the nudge, so the corpus it was derived from is what's being pinned.
const OBSERVED_IDLE_NUDGE = "Claude is waiting for your input"; // 41 of 61
const OBSERVED_PERMISSION = "Claude needs your permission"; // 19 of 61
const OBSERVED_PLAN_APPROVAL = "Claude Code needs your approval for the plan"; // 1 of 61

test("the Claude hook spec maps its idle nudge to idle, never to awaiting_input", () => {
  const idle = claudeHooks.toState(evt({ event: "Notification", message: OBSERVED_IDLE_NUDGE }));
  assert.notEqual(idle.state, "awaiting_input");
  assert.equal(idle.state, "idle");
  assert.equal(idle.activity, "idle"); // reads exactly like Stop - it's the same situation

  // Every observed ask still needs you...
  for (const ask of [OBSERVED_PERMISSION, OBSERVED_PLAN_APPROVAL]) {
    assert.equal(claudeHooks.toState(evt({ event: "Notification", message: ask })).state, "awaiting_input", ask);
  }
  // ...and so does anything we don't positively recognize as the nudge, so a
  // wording we've never seen errs toward asking for you rather than vanishing.
  assert.equal(claudeHooks.toState(evt({ event: "Notification", message: "some future notice" })).state, "awaiting_input");
  assert.equal(claudeHooks.toState(evt({ event: "Notification" })).state, "awaiting_input");
});

test("isIdleNudge recognizes only the idle notification", () => {
  assert.equal(isIdleNudge(OBSERVED_IDLE_NUDGE), true);
  assert.equal(isIdleNudge(OBSERVED_IDLE_NUDGE.toUpperCase()), true);
  assert.equal(isIdleNudge(OBSERVED_PERMISSION), false);
  assert.equal(isIdleNudge(OBSERVED_PLAN_APPROVAL), false);
  assert.equal(isIdleNudge(undefined), false);
  assert.equal(isIdleNudge(null), false);
});

// The symptom this fix exists for: the idle nudge used to drag a settled session
// into the one bucket that's meant to be pure signal.
test("a session parked by the idle nudge reports idle, not needs-you", () => {
  const s = sessionFixture({
    state: claudeHooks.toState(evt({ event: "Notification", message: OBSERVED_IDLE_NUDGE })).state,
    instrumented: true,
    stateConfirmed: true,
  });
  assert.equal(reportBucket(s, [s]), "idle");

  const asking = sessionFixture({
    state: claudeHooks.toState(evt({ event: "Notification", message: OBSERVED_PERMISSION })).state,
    instrumented: true,
    stateConfirmed: true,
  });
  assert.equal(reportBucket(asking, [asking]), "needs-you");
});

test("the Claude hook spec surfaces a readable activity line", () => {
  assert.equal(claudeHooks.toState(evt({ event: "PreToolUse", toolName: "Edit" })).activity, "running Edit");
  assert.equal(claudeHooks.toState(evt({ event: "UserPromptSubmit", prompt: "refactor  the   parser" })).activity, "refactor the parser");
  assert.equal(claudeHooks.toState(evt({ event: "Notification", message: "grant access" })).activity, "grant access");
});

test("overlayKeyFromEnv prefers nested identities and binds iTerm2 exactly", () => {
  assert.equal(overlayKeyFromEnv({ tmuxPane: "%3", weztermPane: "7", itermSession: "w0t0p0:UUID" }), "tmux:%3");
  assert.equal(overlayKeyFromEnv({ weztermPane: "7", itermSession: "w0t0p0:UUID" }), "wezterm:7");
  assert.equal(overlayKeyFromEnv({ itermSession: "w0t0p0:UUID" }), "iterm:UUID");
  assert.equal(overlayKeyFromEnv({ itermSession: "  " }), null);
  assert.equal(overlayKeyFromEnv({}), null);
});

test("sessionKey matches a session's own pane, tmux preferred", () => {
  const base = sessionFixture();
  assert.equal(sessionKey(base), "tmux:%3");
  assert.equal(sessionKey({ ...base, terminals: base.terminals.filter((h) => h.kind === "emulator") }), "wezterm:7");
  assert.equal(sessionKey({ ...base, terminals: [] }), null);
});

test("the hook overlay key and session key agree, so binding works", () => {
  // A hook fired inside tmux carries the tmux pane; the discovered session
  // carries the same tmux pane -> the keys must match.
  const hookKey = overlayKeyFromEnv({ tmuxPane: "%3", weztermPane: "7" });
  const sess = { terminals: [mkMuxHandle({ paneId: "%3" }), mkEmuHandle({ paneId: "7" })] } as Session;
  assert.equal(hookKey, sessionKey(sess));
});

test("an iTerm2 environment ID binds to the bare GUID returned by AppleScript", () => {
  const hookKey = overlayKeyFromEnv({ itermSession: "w12t3p4:UUID" });
  const sess = { terminals: [mkEmuHandle({ backend: "iterm", paneId: "UUID" })] } as Session;
  assert.equal(hookKey, sessionKey(sess));
});

test("the hook's reported pid resolves to discovery's root pid, so paneless binding works", async () => {
  // Discovery names a session by its root agent pid; the hook captures the agent's pid chain.
  // The registry compares them exactly, so the chain a hook sends must contain `Session.pid`.
  const { correlate } = await import("../src/server/discovery/correlate.ts");
  const procs = [
    { pid: 40, ppid: 1, tty: "ttys9", startRaw: "", startMs: 1, command: "-zsh", agent: null, agentNative: false },
    { pid: 41, ppid: 40, tty: "ttys9", startRaw: "", startMs: 2, command: "claude", agent: "claude", agentNative: true },
  ];
  const [found] = correlate({ procs, terminals: [] } as never, new Map([[41, "/w"]]));
  assert.equal(found?.pid, 41);
  const { setProcessReader } = await import("../src/server/discovery/hook-origin.ts");
  // The hook script is a child of the agent: the pid it reports is 42, whose parent is 41.
  setProcessReader((pid) => ({ 42: { ppid: 41, command: "node hook.mjs" }, 41: { ppid: 40, command: "claude" } })[pid] ?? null);
  try {
    const { Registry } = await import("../src/server/registry.ts");
    const registry = new Registry();
    registry.applyDiscovery([found!]);
    assert.equal(registry.findSessionByEnv({ agentPid: 42 }, null, null)?.pid, 41);
  } finally {
    setProcessReader(null);
  }
});
