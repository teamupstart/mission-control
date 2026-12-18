/**
 * What is at stake: a terminal session in a host with no pane env (Herdr Core, a Ghostty
 * host) that shares its cwd with another session matched nothing, so `applyHook` never ran
 * `rememberAgentSession` and the card kept `agentSessionId = null`. The hook now carries the
 * agent's pid chain, and the registry binds it exactly to a discovered session's root pid.
 */
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { rmSync } from "node:fs";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { HookIngest } from "../src/shared/protocol.ts";
import type { AgentType } from "../src/shared/types.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-hook-pid-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { HookIngestSchema } = await import("../src/shared/protocol.ts");
const { captureTerminalEnv } = await import("../src/shared/harness-runtime.mjs");
const { originCacheSize, originatingAgent, setProcessReader } = await import("../src/server/discovery/hook-origin.ts");
openDb();

const CWD = "/work/shared";

/** A fake process table: pid -> [ppid, command]. */
function table(rows: Record<number, [number, string]>): void {
  setProcessReader((pid) => (rows[pid] ? { ppid: rows[pid]![0], command: rows[pid]![1] } : null));
}
afterEach(() => setProcessReader(null));

function paneless(pid: number, agent: AgentType = "claude"): DiscoveredSession {
  return {
    syntheticId: `proc:ttys${pid}:${pid}:0`, agent, name: `${agent} ${pid}`, nameSource: "process", cwd: CWD,
    gitBranch: null, gitRoot: null, repoRoot: null, pid, tty: `ttys${pid}`, terminals: [], startedAt: 0,
  } as DiscoveredSession;
}

function hook(agentPid: number | undefined, sessionId: string, agent: AgentType = "claude"): HookIngest {
  return { agent, event: "UserPromptSubmit", sessionId, cwd: CWD, transcriptPath: null, env: { agentPid }, prompt: "hi" };
}
const idOf = (registry: InstanceType<typeof Registry>, pid: number) => registry.getSession(`proc:ttys${pid}:${pid}:0`)?.agentSessionId ?? null;

test("three paneless sessions in one cwd each bind to their own agent session id by pid", () => {
  // Each hook runs under a shell the agent spawned, so the reported pid is not a session root.
  table({
    9501: [501, "sh -c node hook.mjs"], 501: [1, "claude"], 9502: [502, "sh -c node hook.mjs"], 502: [1, "claude"],
    9503: [503, "sh -c node hook.mjs"], 503: [1, "claude"],
  });
  const registry = new Registry();
  registry.applyDiscovery([paneless(501), paneless(502), paneless(503)]);
  for (const pid of [501, 502, 503]) registry.applyHook(hook(9000 + pid, `a-${pid}`));
  for (const pid of [501, 502, 503]) assert.equal(idOf(registry, pid), `a-${pid}`);
});

test("a pid that matches no session refuses, and cwd ambiguity still binds nothing", () => {
  table({ 777: [1, "claude"] });
  const registry = new Registry();
  registry.applyDiscovery([paneless(511), paneless(512)]);
  registry.applyHook(hook(777, "stranger"));
  for (const pid of [511, 512]) assert.equal(idOf(registry, pid), null);
});

test("a pid held by a session of another agent does not bind", () => {
  table({ 521: [1, "codex"], 522: [1, "claude"] });
  const registry = new Registry();
  registry.applyDiscovery([paneless(521, "codex"), paneless(522)]);
  registry.applyHook(hook(521, "claude-thinks-it-is-521", "claude"));
  assert.equal(idOf(registry, 521), null);
  assert.equal(idOf(registry, 522), null);
  assert.equal(registry.findSessionByEnv({ agentPid: 521 }, null, null, null, { agent: "claude" }), undefined);
  assert.equal(registry.findSessionByEnv({ agentPid: 521 }, null, null, null, { agent: "codex" })?.pid, 521);
});

test("the pane key outranks a pid, and the pid outranks the cwd fallback", () => {
  table({ 531: [1, "claude"], 532: [1, "claude"], 533: [1, "claude"] });
  const registry = new Registry();
  const penned = { ...paneless(531), cwd: "/work/penned", terminals: [mkMuxHandle({ session: "s", windowName: "w", windowIndex: 0, paneId: "%531" })] } as DiscoveredSession;
  registry.applyDiscovery([penned, paneless(532), { ...paneless(533), cwd: "/work/solo" } as DiscoveredSession]);
  assert.equal(registry.findSessionByEnv({ tmuxPane: "%531", agentPid: 532 }, null, CWD)?.pid, 531);
  assert.equal(registry.findSessionByEnv({ agentPid: 532 }, null, "/work/solo")?.pid, 532);
  assert.equal(registry.findSessionByEnv({ agentPid: 999 }, null, "/work/solo")?.pid, 533, "an unreadable pid still falls to the unique cwd");
});

test("a reset conversation id in a shared cwd still reaches its own card", () => {
  table({ 561: [1, "claude"], 562: [1, "claude"] });
  const registry = new Registry();
  registry.applyDiscovery([paneless(561), paneless(562)]);
  registry.applyHook(hook(561, "before-clear"));
  registry.applyHook(hook(562, "other"));
  assert.equal(idOf(registry, 561), "before-clear");
  // After /clear the process is unchanged and the conversation id is new.
  registry.applyHook(hook(561, "after-clear"));
  assert.equal(idOf(registry, 561), "after-clear");
  assert.equal(idOf(registry, 562), "other");
});

test("an undiscovered child agent cannot claim its parent's card, by pid or by cwd", () => {
  table({ 8888: [571, "claude -p --output-format json"], 571: [1, "claude"], 9999: [8888, "sh -c hook"] });
  const registry = new Registry();
  registry.applyDiscovery([paneless(571)]);
  // The parent has no conversation id yet, and it is the only card in the cwd.
  for (const start of [8888, 9999]) {
    assert.equal(registry.findSessionByEnv({ agentPid: start }, "child-conversation", CWD), undefined);
  }
  registry.applyHook(hook(9999, "child-conversation"));
  assert.equal(idOf(registry, 571), null);
  // The parent's own hook still binds.
  registry.applyHook(hook(571, "parent-conversation"));
  assert.equal(idOf(registry, 571), "parent-conversation");
});

test("when the walk finds no agent, the reported pid itself binds a same-agent root and nothing else", () => {
  // An in-process caller (the Pi extension) whose title the detector does not classify, and a
  // pid the table cannot read at all: neither yields an origin, so the direct comparison runs.
  for (const rows of [{ 581: [1, "node /opt/tool"] } as Record<number, [number, string]>, {}]) {
    table(rows);
    const registry = new Registry();
    registry.applyDiscovery([paneless(581, "pi"), paneless(582)]);
    assert.equal(registry.findSessionByEnv({ agentPid: 581 }, null, null, null, { agent: "pi" })?.pid, 581);
    assert.equal(registry.findSessionByEnv({ agentPid: 581 }, null, null, null, { agent: "claude" }), undefined, "another agent's root does not bind");
    assert.equal(registry.findSessionByEnv({ agentPid: 581 }, null, null)?.pid, 581, "no agent named: the pid alone decides");
    registry.applyHook(hook(581, "pi-conversation", "pi"));
    assert.equal(idOf(registry, 581), "pi-conversation");
  }
});

test("a PID-less card beside the child's terminal parent keeps the cwd ambiguous", () => {
  table({ 8888: [591, "claude -p"], 591: [1, "claude"] });
  const registry = new Registry();
  const sdk = { ...paneless(0), syntheticId: "sdk-card", pid: 0, tty: null } as unknown as DiscoveredSession;
  registry.applyDiscovery([paneless(591), sdk]);
  // Two cards share the cwd, so the undiscovered child binds to neither.
  assert.equal(registry.findSessionByEnv({ agentPid: 8888 }, "child-conversation", CWD), undefined);
});

test("the origin is the nearest agent process; shells and non-agents are stepped over", () => {
  table({ 10: [11, "sh -c hook"], 11: [12, "-zsh"], 12: [13, "claude"], 13: [1, "claude"] });
  assert.deepEqual(originatingAgent(10), { pid: 12, agent: "claude" });
  assert.equal(originatingAgent(11)?.pid, 12);
  table({ 20: [21, "sh"], 21: [1, "-zsh"] });
  assert.equal(originatingAgent(20), null, "no agent above the shell");
  table({});
  assert.equal(originatingAgent(30), null, "an unreadable process table");
  table({ 40: [41, "sh"], 41: [40, "sh"] });
  assert.equal(originatingAgent(40), null, "a cycle terminates");
});

test("the origin walk is bounded in hops and in time, and its cache does not grow without limit", () => {
  let reads = 0;
  setProcessReader((pid) => { reads += 1; return { ppid: pid + 1, command: "-zsh" }; });
  assert.equal(originatingAgent(100), null);
  assert.ok(reads <= 5, `at most five reads for a chain with no agent, saw ${reads}`);
  // A reader that never answers in time cannot hold the walk past its budget.
  setProcessReader((pid, timeoutMs) => {
    const end = performance.now() + timeoutMs;
    while (performance.now() < end) { /* a slow ps */ }
    return { ppid: pid + 1, command: "-zsh" };
  });
  const started = performance.now();
  assert.equal(originatingAgent(200), null);
  assert.ok(performance.now() - started < 600, "the whole walk stays inside its budget");
  // Stale entries are evicted as new hooks arrive; the map is capped.
  setProcessReader(() => null);
  originatingAgent(1000, 0);
  originatingAgent(1001, 60_000);
  assert.equal(originCacheSize(), 1, "the expired entry was dropped when the next hook arrived");
  for (let pid = 2000; pid < 2600; pid += 1) originatingAgent(pid, 60_000);
  assert.ok(originCacheSize() <= 256, `cache stays bounded, held ${originCacheSize()}`);
});

test("the wire accepts the starting pid and rejects a malformed one", () => {
  const ok = HookIngestSchema.safeParse({ event: "Stop", env: { agentPid: 4 } });
  assert.equal(ok.success && ok.data.env.agentPid, 4);
  assert.equal(HookIngestSchema.safeParse({ event: "Stop", env: { agentPid: 0 } }).success, false);
  assert.equal(HookIngestSchema.safeParse({ event: "Stop", env: { agentPid: "x" } }).success, false);
});

test("a hook reports its parent, or itself when in-process, without reading the process table", () => {
  assert.equal(captureTerminalEnv().agentPid, process.ppid);
  assert.equal(captureTerminalEnv({ inProcess: true }).agentPid, process.pid);
});
