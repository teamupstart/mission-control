import assert from "node:assert/strict";
import test from "node:test";

import { MULTIPLEXER_IDS } from "../src/shared/terminal.ts";
import { executableSpec } from "../src/server/executables/catalog.ts";
import type { TerminalExec } from "../src/server/terminal/exec.ts";
import {
  bindHerdrAppPreviewGate,
  herdrAppMultiplexer,
  keysForText,
  SPACE_LABEL,
  TAB_LABEL,
} from "../src/server/terminal/herdr-app.ts";
import { MULTIPLEXERS } from "../src/server/terminal/registry.ts";
import { defaultTerminalTargetDeps, terminalTargetViews } from "../src/server/terminal/targets.ts";
import { ALL_KEYS } from "../src/server/terminal/types.ts";
import type { RunResult } from "../src/server/util/exec.ts";
import { fakeEmulator, fakeMultiplexer, fakeTerminals } from "./helpers/terminal-fakes.ts";

type RpcAnswer = { result: unknown } | { error: { message: string; data?: { kind?: string } } } | "silent";

interface Calls {
  rpc: { method: string; params: Record<string, unknown>; env: NodeJS.ProcessEnv | undefined }[];
  app: string[][];
}

const answered = (stdout: unknown, code = 0): RunResult => ({
  stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
  stderr: "",
  code,
  outcomeUnknown: false,
  overflowed: false,
});

/**
 * Both of the app's transports at once: JSON-RPC lines on `hc connect`, and the app CLI's
 * argv. A handler that returns undefined answers the method's harmless default.
 */
function fakeHerdrApp(handlers: {
  rpc?: (method: string, params: Record<string, unknown>) => RpcAnswer | undefined;
  app?: (args: string[]) => RunResult | undefined;
} = {}) {
  const calls: Calls = { rpc: [], app: [] };
  const exec: TerminalExec = async (_bin, args, opts) => {
    if (args[0] === "connect") {
      const request = JSON.parse(opts?.input ?? "{}") as { method: string; params: Record<string, unknown> };
      calls.rpc.push({ method: request.method, params: request.params, env: opts?.env });
      const answer = handlers.rpc?.(request.method, request.params) ?? { result: {} };
      if (answer === "silent") return { stdout: "", stderr: "", code: null, outcomeUnknown: true, overflowed: false };
      return answered({ jsonrpc: "2.0", id: 1, ...answer });
    }
    calls.app.push(args);
    return handlers.app?.(args) ?? answered({ ok: true });
  };
  let clock = 0;
  const deps = {
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    newId: (prefix: "sp" | "tb") => `${prefix}-new`,
  };
  return { calls, mux: herdrAppMultiplexer(exec, () => true, deps) };
}

const terminal = (address: string, overrides: Record<string, unknown> = {}) => ({
  address,
  pid: 4100,
  cwd: "/repo",
  state: "live",
  exit_code: null,
  labels: { [SPACE_LABEL]: "sp1", [TAB_LABEL]: "tb1" },
  foreground: { pid: 4100, cwd: "/repo/src" },
  ...overrides,
});

const layout = {
  spaces: [
    {
      id: "sp1",
      name: "mission-control",
      machine: null,
      tabs: [
        { id: "tb0", name: "1", terminals: [{ terminal: "t1", pane: "p-one" }] },
        { id: "tb1", name: "review", terminals: [{ terminal: "t3", pane: "p-three" }] },
      ],
    },
  ],
};

const launchFake = (overrides: Parameters<typeof fakeHerdrApp>[0] = {}) =>
  fakeHerdrApp({
    rpc: (method, params) => {
      const custom = overrides.rpc?.(method, params);
      if (custom) return custom;
      if (method === "terminal.run") return { result: terminal("t9", { labels: params.labels }) };
      if (method === "terminal.get") return { result: terminal("t9") };
      return undefined;
    },
    app: overrides.app,
  });

test("the Herdr app sits after herdr and before cmux, and is off until its preview gate is bound", () => {
  assert.deepEqual(MULTIPLEXER_IDS, ["tmux", "herdr", "herdr-app", "cmux"]);
  assert.equal(MULTIPLEXERS["herdr-app"].bin.enabled?.(), false);
  try {
    bindHerdrAppPreviewGate(() => true);
    // The registry's own instance reads the bound gate: there is no second, gated copy.
    assert.equal(MULTIPLEXERS["herdr-app"].bin.enabled?.(), true);
  } finally {
    bindHerdrAppPreviewGate(() => false);
  }
});

test("a disabled preview multiplexer is left out of the terminal chooser", () => {
  const deps = { ...defaultTerminalTargetDeps, ...fakeTerminals(fakeMultiplexer({ id: "tmux" }), fakeEmulator({ id: "wezterm" })) };
  const off = { ...deps, multiplexers: { ...deps.multiplexers, "herdr-app": herdrAppMultiplexer(async () => answered(""), () => false) } };
  assert.equal(terminalTargetViews(off).some((view) => view.id === "herdr-app"), false);
  const on = { ...deps, multiplexers: { ...deps.multiplexers, "herdr-app": herdrAppMultiplexer(async () => answered(""), () => true) } };
  assert.equal(terminalTargetViews(on).some((view) => view.id === "herdr-app"), true);
});

test("hc runs without the terminal identity a daemon inherits from a Herdr app terminal", async () => {
  assert.deepEqual(executableSpec("herdr-core").dropEnv, ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE"]);
  const saved = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "t3";
  try {
    const { calls, mux } = fakeHerdrApp({ rpc: () => ({ result: { terminals: [] } }) });
    await mux.list();
    assert.equal(calls.rpc[0]!.env?.HC_TERMINAL_ID, undefined);
  } finally {
    if (saved === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = saved;
  }
});

test("list shows the app's labelled terminals under the app's names, keyed by stable ids", async () => {
  const { mux } = fakeHerdrApp({
    rpc: () => ({
      result: {
        terminals: [
          terminal("t3"),
          terminal("t4", { labels: {} }),
          terminal("t5", { state: "finished" }),
          terminal("vps/t1"),
          terminal("t6", { pid: null, foreground: null }),
        ],
      },
    }),
    app: (args) => (args[0] === "ls" ? answered(layout) : undefined),
  });
  assert.deepEqual(await mux.list(), [
    {
      session: "sp1",
      sessionName: "mission-control",
      windowIndex: 2,
      windowName: "review",
      paneId: "t3",
      panePid: 4100,
      tty: null,
      cwd: "/repo/src",
    },
    {
      session: "sp1",
      sessionName: "mission-control",
      windowIndex: 2,
      windowName: "review",
      paneId: "t6",
      panePid: null,
      tty: null,
      cwd: "/repo",
    },
  ]);
});

test("a closed app window costs names, never panes; an unreadable core proves nothing", async () => {
  const closed = fakeHerdrApp({
    rpc: () => ({ result: { terminals: [terminal("t3")] } }),
    app: () => answered({ error: "Herdr is not running" }, 1),
  });
  const [pane] = (await closed.mux.list())!;
  assert.equal(pane!.sessionName, "sp1");
  assert.equal(pane!.windowName, "tb1");

  const down = fakeHerdrApp({ rpc: () => "silent" });
  assert.equal(await down.mux.list(), null);

  const duplicated = fakeHerdrApp({ rpc: () => ({ result: { terminals: [terminal("t3"), terminal("t3")] } }) });
  assert.equal(await duplicated.mux.list(), null);
});

test("dispatch starts the agent by argv in a space it names, and names it once the app adopts it", async () => {
  let renames = 0;
  const { calls, mux } = launchFake({
    app: (args) => {
      if (args[1] !== "space.rename") return undefined;
      // The app has not drawn the new space yet on the first try.
      return ++renames === 1 ? answered({ error: "no space \"sp-new\"" }, 1) : undefined;
    },
  });
  const spawned = await mux.sessions!.spawnDetached({
    name: "fix login",
    cwd: "/repo",
    argv: ["claude", "--resume", "it's here"],
    select: false,
    sidePane: false,
  });

  assert.deepEqual(spawned, { ok: true, outcomeUnknown: false, session: "sp-new" });
  const run = calls.rpc.find((call) => call.method === "terminal.run")!;
  assert.deepEqual(run.params, {
    argv: ["claude", "--resume", "it's here"],
    cwd: "/repo",
    labels: { [SPACE_LABEL]: "sp-new", [TAB_LABEL]: "tb-new" },
    keep: true,
    no_parent: true,
    no_notify: true,
  });
  assert.deepEqual(calls.app, [
    ["do", "space.rename", "--id", "sp-new", "--name", "fix login"],
    ["do", "space.rename", "--id", "sp-new", "--name", "fix login"],
  ]);
});

test("a selected dispatch is focused, and a side pane joins the same tab by its labels", async () => {
  const { calls, mux } = launchFake();
  await mux.sessions!.spawnDetached({ name: "w", cwd: "/repo", argv: ["claude"], select: true, sidePane: true });
  assert.deepEqual(calls.app.at(-1), ["do", "agent.focus", "--terminal", "t9"]);
  const runs = calls.rpc.filter((call) => call.method === "terminal.run");
  assert.equal(runs.length, 2);
  assert.equal(runs[1]!.params.argv, undefined);
  assert.deepEqual(runs[1]!.params.labels, { [SPACE_LABEL]: "sp-new", [TAB_LABEL]: "tb-new" });
});

test("an agent that exits at launch fails the dispatch with what it last printed", async () => {
  const { mux, calls } = launchFake({
    rpc: (method) => {
      if (method === "terminal.get") return { result: terminal("t9", { state: "finished", exit_code: 1, foreground: null }) };
      if (method === "terminal.read") return { result: { text: "starting\nerror: unknown option '--bogus'\n", complete: true, how: "screen" } };
      return undefined;
    },
  });
  const spawned = await mux.sessions!.spawnDetached({ name: "w", cwd: "/repo", argv: ["claude", "--bogus"], select: true, sidePane: true });
  assert.deepEqual(spawned, {
    ok: false,
    outcomeUnknown: false,
    error: "The agent exited with code 1 at launch: error: unknown option '--bogus'",
  });
  // Nothing is named, focused or split beside a session that never started.
  assert.deepEqual(calls.app, []);
  assert.equal(calls.rpc.filter((call) => call.method === "terminal.run").length, 1);
});

test("an unanswered launch keeps the space's address; a stopped core refuses before launching", async () => {
  const silent = launchFake({ rpc: (method) => (method === "terminal.run" ? "silent" : undefined) });
  const unknown = await silent.mux.sessions!.spawnDetached({ name: "w", cwd: "/repo", argv: ["claude"], select: false, sidePane: false });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.outcomeUnknown, true);
  assert.equal(unknown.session, "sp-new");

  const stopped = launchFake({ rpc: (method) => (method === "server.status" ? "silent" : undefined) });
  const refused = await stopped.mux.sessions!.spawnDetached({ name: "w", cwd: "/repo", argv: ["claude"], select: false, sidePane: false });
  assert.equal(refused.ok, false);
  assert.equal(refused.outcomeUnknown, false);
  assert.match(refused.error ?? "", /Open the Herdr app/);
  assert.equal(stopped.calls.rpc.some((call) => call.method === "terminal.run"), false);
});

test("ending a session ends every terminal in its space through the core, so it works with the app closed", async () => {
  const { calls, mux } = fakeHerdrApp({
    rpc: (method, params) => {
      if (method === "terminal.list") {
        return { result: { terminals: [terminal("t3"), terminal("t4"), terminal("t5", { state: "finished" })] } };
      }
      if (method === "terminal.kill" && params.terminal === "t4") {
        return { error: { message: "no terminal \"t4\"", data: { kind: "not_found" } } };
      }
      return undefined;
    },
  });
  assert.deepEqual(await mux.sessions!.kill!("sp1"), { ok: true, outcomeUnknown: false });
  assert.deepEqual(calls.rpc[0]!.params, { labels: { [SPACE_LABEL]: "sp1" } });
  assert.deepEqual(
    calls.rpc.filter((call) => call.method === "terminal.kill").map((call) => call.params.terminal),
    ["t3", "t4"],
  );
  assert.deepEqual(calls.app, []);
});

test("text is typed as keys when every character has one, and otherwise only as a submitted line", async () => {
  assert.deepEqual(keysForText("Yes, 2.\n"), ["shift+y", "e", "s", ",", "space", "2", ".", "enter"]);
  assert.equal(keysForText("go!"), null);

  const { calls, mux } = fakeHerdrApp();
  const pane = { session: "sp1", windowIndex: 1, paneId: "t3" };
  await mux.write.text(pane, "1\n");
  assert.deepEqual(calls.rpc.at(-1), { method: "terminal.keys", params: { terminal: "t3", keys: ["1", "enter"] }, env: calls.rpc.at(-1)!.env });

  await mux.write.text(pane, "yes, go ahead!\r\n");
  assert.deepEqual(calls.rpc.at(-1)!.method, "terminal.send");
  assert.deepEqual(calls.rpc.at(-1)!.params, { terminal: "t3", text: "yes, go ahead!" });

  const before = calls.rpc.length;
  const refused = await mux.write.text(pane, "a: b\nc: d\n");
  assert.equal(refused.ok, false);
  assert.equal(refused.outcomeUnknown, false);
  assert.match(refused.error ?? "", /letters, digits, spaces/);
  assert.equal(calls.rpc.length, before);
});

test("a prompt is delivered by send, which submits it, and an agent at a dialog refuses it", async () => {
  const { calls, mux } = fakeHerdrApp({
    rpc: (method, params) =>
      method === "terminal.send" && params.terminal === "t4"
        ? { error: { message: "t4 is blocked on a question", data: { kind: "blocked" } } }
        : undefined,
  });
  const pane = { session: "sp1", windowIndex: 1, paneId: "t3" };
  assert.deepEqual(await mux.write.paste!(pane, "line one\nline two"), { ok: true, outcomeUnknown: false, submitted: true });
  assert.deepEqual(calls.rpc.at(-1)!.params, { terminal: "t3", text: "line one\nline two" });
  assert.deepEqual(await mux.write.paste!({ ...pane, paneId: "t4" }, "hi"), {
    ok: false,
    outcomeUnknown: false,
    error: "t4 is blocked on a question",
    submitted: false,
  });
});

test("every key has a herdr-core name, and select focuses the terminal in the app", async () => {
  const { calls, mux } = fakeHerdrApp({
  });
  await mux.write.keys({ session: "sp1", windowIndex: 1, paneId: "t3" }, ALL_KEYS);
  const keys = calls.rpc.at(-1)!.params.keys as string[];
  assert.equal(keys.length, ALL_KEYS.length);
  assert.equal(keys.includes("esc"), true);
  assert.equal(keys.includes("shift+tab"), true);

  await mux.select!({ session: "sp1", windowIndex: 2, paneId: "t3" });
  assert.deepEqual(calls.app.at(-1), ["do", "agent.focus", "--terminal", "t3"]);
});
