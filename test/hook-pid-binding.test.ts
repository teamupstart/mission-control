/**
 * What is at stake: a terminal session in a host with no pane env (Herdr Core, a Ghostty
 * host) that shares its cwd with another session matched nothing, so `applyHook` never ran
 * `rememberAgentSession` and the card kept `agentSessionId = null`. The hook now carries the
 * agent's pid chain, and the registry binds it exactly to a discovered session's root pid.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { HookIngest } from "../src/shared/protocol.ts";
import type { AgentType } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-hook-pid-");
process.env.HARNESS_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { HookIngestSchema } = await import("../src/shared/protocol.ts");
const { captureTerminalEnv } = await import("../src/shared/harness-runtime.mjs");
openDb();

const CWD = "/work/shared";

function paneless(pid: number, agent: AgentType = "claude"): DiscoveredSession {
  return {
    syntheticId: `proc:ttys${pid}:${pid}:0`, agent, name: `${agent} ${pid}`, nameSource: "process", cwd: CWD,
    gitBranch: null, gitRoot: null, repoRoot: null, pid, tty: `ttys${pid}`, terminals: [], startedAt: 0,
  } as DiscoveredSession;
}

function hook(agentPids: number[] | undefined, sessionId: string, agent: AgentType = "claude"): HookIngest {
  return { agent, event: "UserPromptSubmit", sessionId, cwd: CWD, transcriptPath: null, env: { agentPids }, prompt: "hi" };
}

test("three paneless sessions in one cwd each bind to their own agent session id by pid", () => {
  const registry = new Registry();
  registry.applyDiscovery([paneless(501), paneless(502), paneless(503)]);
  // Each hook reaches its agent through a shell, so the nearest pid is not a session root.
  for (const [pid, sid] of [[501, "a-501"], [502, "a-502"], [503, "a-503"]] as const) {
    registry.applyHook(hook([9000 + pid, pid, 1], sid));
  }
  for (const pid of [501, 502, 503]) {
    assert.equal(registry.getSession(`proc:ttys${pid}:${pid}:0`)?.agentSessionId, `a-${pid}`);
  }
});

test("a pid that matches no session refuses, and cwd ambiguity still binds nothing", () => {
  const registry = new Registry();
  registry.applyDiscovery([paneless(511), paneless(512)]);
  registry.applyHook(hook([777], "stranger"));
  for (const pid of [511, 512]) assert.equal(registry.getSession(`proc:ttys${pid}:${pid}:0`)?.agentSessionId ?? null, null);
  assert.equal(registry.findSessionByEnv({ agentPids: [777] }, null, CWD), undefined);
});

test("a pid held by a session of another agent does not bind", () => {
  const registry = new Registry();
  registry.applyDiscovery([paneless(521, "codex"), paneless(522)]);
  registry.applyHook(hook([521], "claude-thinks-it-is-521", "claude"));
  assert.equal(registry.getSession("proc:ttys521:521:0")?.agentSessionId ?? null, null);
  assert.equal(registry.getSession("proc:ttys522:522:0")?.agentSessionId ?? null, null);
  assert.equal(registry.findSessionByEnv({ agentPids: [521] }, null, null, null, { agent: "claude" }), undefined);
  assert.equal(registry.findSessionByEnv({ agentPids: [521] }, null, null, null, { agent: "codex" })?.pid, 521);
});

test("the pane key outranks a pid, and the pid outranks the cwd fallback", () => {
  const registry = new Registry();
  const penned = { ...paneless(531), cwd: "/work/penned", terminals: [mkMuxHandle({ session: "s", windowName: "w", windowIndex: 0, paneId: "%531" })] } as DiscoveredSession;
  registry.applyDiscovery([penned, paneless(532), { ...paneless(533), cwd: "/work/solo" } as DiscoveredSession]);
  // Pane key names 531 while the pid names 532: the pane wins.
  assert.equal(registry.findSessionByEnv({ tmuxPane: "%531", agentPids: [532] }, null, CWD)?.pid, 531);
  // The pid names 532 while the cwd uniquely names 533: the pid wins.
  assert.equal(registry.findSessionByEnv({ agentPids: [532] }, null, "/work/solo")?.pid, 532);
  // An unmatched pid still falls through to the unique cwd.
  assert.equal(registry.findSessionByEnv({ agentPids: [999] }, null, "/work/solo")?.pid, 533);
});

test("the nearest ancestor that is a discovered root wins", () => {
  const registry = new Registry();
  registry.applyDiscovery([paneless(541), paneless(542)]);
  assert.equal(registry.findSessionByEnv({ agentPids: [9, 542, 541] })?.pid, 542, "a child agent binds its own card");
  assert.equal(registry.findSessionByEnv({ agentPids: [9, 541, 542] })?.pid, 541);
});

test("a same-agent ancestor already bound to another conversation is not taken over", () => {
  const registry = new Registry();
  registry.applyDiscovery([paneless(551), paneless(552)]);
  registry.applyHook(hook([551], "parent-conversation"));
  assert.equal(registry.getSession("proc:ttys551:551:0")?.agentSessionId, "parent-conversation");
  // A child agent (not discovered) reaches the parent's root pid through its chain.
  registry.applyHook(hook([8888, 551], "child-conversation"));
  assert.equal(registry.getSession("proc:ttys551:551:0")?.agentSessionId, "parent-conversation");
  assert.equal(registry.findSessionByEnv({ agentPids: [551] }, "child-conversation", null), undefined);
  // The parent's own later events still bind.
  assert.equal(registry.findSessionByEnv({ agentPids: [551] }, "parent-conversation", null)?.pid, 551);
});

test("the wire accepts the chain and rejects a malformed one", () => {
  const ok = HookIngestSchema.safeParse({ event: "Stop", env: { agentPids: [4, 3] } });
  assert.deepEqual(ok.success && ok.data.env.agentPids, [4, 3]);
  assert.equal(HookIngestSchema.safeParse({ event: "Stop", env: { agentPids: [0] } }).success, false);
  assert.equal(HookIngestSchema.safeParse({ event: "Stop", env: { agentPids: ["x"] } }).success, false);
});

test("a hook's captured pid chain starts at its parent, and at itself when in-process", () => {
  assert.equal(captureTerminalEnv().agentPids?.[0], process.ppid);
  assert.equal(captureTerminalEnv({ inProcess: true }).agentPids?.[0], process.pid);
});

test("the capture walks real ancestors: distinct, ordered parent to grandparent, bounded", () => {
  const chain = captureTerminalEnv().agentPids!;
  assert.ok(chain.length > 1, `chain walked beyond the parent: ${chain}`);
  assert.ok(chain.length <= 6);
  assert.equal(new Set(chain).size, chain.length);
  assert.ok(chain.every((pid) => Number.isInteger(pid) && pid > 1));
  // Each hop is the previous pid's parent, so the second entry is the parent's parent.
  const parentOfParent = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(process.ppid)], { encoding: "utf8" }).trim());
  assert.equal(chain[1], parentOfParent);
});
