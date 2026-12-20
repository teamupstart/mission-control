import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { Socket } from "node:net";

import {
  coreSocketPath,
  HERDR_CORE_GENERATION,
  type DesktopClientDeps,
} from "../src/server/terminal/herdr-desktop-client.ts";
import {
  HERDR_DESKTOP_PREVIEW_OFF,
  HERDR_DESKTOP_UNSUPPORTED_REASON,
  herdrDesktopMultiplexer,
  herdrDesktopOpen,
  herdrDesktopProbe,
  typedKeys,
} from "../src/server/terminal/herdr-desktop.ts";
import { setTerminalPreviewFlagReader } from "../src/server/terminal/previews.ts";
import type { TerminalExec } from "../src/server/terminal/exec.ts";
import type { MuxTarget } from "../src/server/terminal/types.ts";
import type { RunResult } from "../src/server/util/exec.ts";
import { fakeHerdrSocket, type HerdrRequest } from "./helpers/herdr-socket.ts";
import { tempDir } from "./temp-root.mjs";

const SPACE = "sp0123456789abcdef";
const OTHER_SPACE = "spfedcba9876543210";
const TARGET: MuxTarget = { session: SPACE, windowIndex: 1, paneId: "t3@100" };

function run(stdout: string, code = 0, stderr = ""): RunResult {
  return { stdout, stderr, code, outcomeUnknown: false, overflowed: false };
}

interface FakeTerminal {
  address: string;
  pid: number;
  state: string;
  labels: Record<string, string>;
  foreground?: { pid: number; name: string; cwd: string } | null;
}

function terminal(over: Partial<FakeTerminal> = {}): FakeTerminal {
  return {
    address: "t3",
    pid: 100,
    state: "live",
    labels: { "herdr.space": SPACE, where: "api / main" },
    foreground: { pid: 200, name: "claude", cwd: "/repo" },
    ...over,
  };
}

function send(socket: Socket, message: unknown): void {
  socket.write(`${JSON.stringify(message)}\n`);
}

async function fakeCore(
  terminals: FakeTerminal[],
  generation = HERDR_CORE_GENERATION,
  dropAfterWrite = false,
) {
  const fake = await fakeHerdrSocket((request: HerdrRequest, socket) => {
    const id = request.id;
    const params = request.params as Record<string, unknown>;
    if (dropAfterWrite && (request.method === "terminal.keys" || request.method === "terminal.send")) {
      socket.destroy();
      return;
    }
    switch (request.method) {
      case "hello":
        send(socket, { jsonrpc: "2.0", id, result: { generation, version: "0.1.23", core: { id: "core-1" } } });
        return;
      case "server.status":
        send(socket, { jsonrpc: "2.0", id, result: { version: "0.1.23", core: { id: "core-1" } } });
        return;
      case "terminal.list":
        send(socket, { jsonrpc: "2.0", id, result: { terminals } });
        return;
      case "terminal.get": {
        const found = terminals.find((t) => t.address === params.terminal);
        send(socket, found
          ? { jsonrpc: "2.0", id, result: found }
          : { jsonrpc: "2.0", id, error: { code: -32000, message: "no such terminal", data: { kind: "not_found" } } });
        return;
      }
      case "terminal.read":
        send(socket, { jsonrpc: "2.0", id, result: { text: "screen text" } });
        return;
      case "terminal.keys":
      case "terminal.send":
        send(socket, { jsonrpc: "2.0", id, result: { turn: 1 } });
        return;
      default:
        send(socket, { jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method" } });
    }
  });
  return fake;
}

interface AppCall {
  args: string[];
  env: NodeJS.ProcessEnv | undefined;
}

function fakeApp(
  answers: Partial<Record<string, (args: string[]) => RunResult>>,
  calls: AppCall[] = [],
  processes = "/bin/zsh",
): TerminalExec {
  return async (bin, args, options) => {
    if (bin.endsWith("ps")) return run(`${process.getuid?.() ?? 0} ${processes}\n`);
    calls.push({ args, env: options?.env });
    const key = args[0] === "do" ? `do ${args[1]}` : args[0] ?? "";
    const answer = answers[key];
    return answer ? answer(args) : run("", 1, `unexpected herdr-app ${key}`);
  };
}

const LS = (spaceName = "api") => run(JSON.stringify({
  spaces: [{ id: SPACE, name: spaceName, tabs: [{ id: "tb1", name: "main", terminals: [{ terminal: "t3", pane: "p1" }] }] }],
}));
const CLOSED = () => run("", 1, "herdr-app: no Herdr window is open");
const OK_DO = () => run(JSON.stringify({ ok: true }));

function deps(socketPath: string, over: Partial<DesktopClientDeps> = {}): Partial<DesktopClientDeps> {
  let clock = 0;
  return {
    env: () => ({ HC_SOCKET: socketPath }),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    spawnDetached: () => ({ unref() {} }),
    ...over,
  };
}

function coreRequests(requests: HerdrRequest[]): string[] {
  return requests.map((request) => request.method).filter((method) => method !== "hello");
}

/** The adapter is macOS-only and a preview; most cases run as a macOS host with the flag on. */
async function asMac<T>(fn: () => Promise<T>, flagOn = true): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  setTerminalPreviewFlagReader(() => flagOn);
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
    setTerminalPreviewFlagReader(() => false);
  }
}

test("text is typed only where a key name types exactly that character", () => {
  assert.deepEqual(typedKeys("ls -la\n"), { keys: ["l", "s", "space", "-", "l", "a", "enter"] });
  assert.deepEqual(typedKeys("Go"), { keys: ["shift+g", "o"] });
  assert.deepEqual(typedKeys("a\r\nb"), { keys: ["a", "enter", "b"] });
  for (const refused of ["!", "é", "{", "?"]) {
    const typed = typedKeys(`x${refused}`);
    assert.ok("refused" in typed, `${refused} is refused rather than approximated`);
  }
});

test("discovery lists only window-shown live terminals, named by the window", async () => {
  const core = await fakeCore([
    terminal(),
    terminal({ address: "t4", labels: {} }),
    terminal({ address: "t5", state: "finished" }),
  ]);
  try {
    const panes = await asMac(() => herdrDesktopMultiplexer(fakeApp({ ls: () => LS() }), deps(core.path)).list());
    assert.deepEqual(panes, [{
      session: SPACE,
      sessionName: "api",
      windowIndex: 1,
      windowName: "main",
      paneId: "t3@100",
      panePid: 100,
      tty: null,
      cwd: "/repo",
    }]);
  } finally {
    await core.close();
  }
});

test("a closed window still lists the core's terminals by their where label", async () => {
  const core = await fakeCore([terminal({ labels: { "herdr.space": SPACE, where: "web app / tests" } })]);
  try {
    const panes = await asMac(() => herdrDesktopMultiplexer(fakeApp({ ls: CLOSED }), deps(core.path)).list());
    assert.equal(panes?.[0]?.sessionName, "web app");
    assert.equal(panes?.[0]?.windowName, "tests");
    assert.equal(panes?.[0]?.windowIndex, 0);
  } finally {
    await core.close();
  }
});

test("a stopped core is unknown to discovery, and nothing is started to find out", async () => {
  const calls: AppCall[] = [];
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  const panes = await asMac(() => herdrDesktopMultiplexer(fakeApp({}, calls), deps(missing)).list());
  assert.equal(panes, null);
  assert.deepEqual(calls, [], "no herdr-app or hc command runs while the core is down");
});

test("a reused address in another space is refused before any byte is written", async () => {
  // A fresh core numbers from t1 again, so t3 can name a different terminal than the one recorded.
  const core = await fakeCore([terminal({ labels: { "herdr.space": OTHER_SPACE } })]);
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    const result = await asMac(() => mux.write.keys(TARGET, ["enter"]));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, false);
    assert.match(result.error ?? "", /no longer the pane Mission Control recorded/);
    const pasted = await asMac(() => mux.write.paste!(TARGET, "hello"));
    assert.equal(pasted.ok, false);
    assert.equal(pasted.submitted, false);
    assert.equal(await asMac(() => mux.capture!(TARGET)), null);
    assert.deepEqual(coreRequests(core.requests).filter((m) => m !== "terminal.get"), []);
  } finally {
    await core.close();
  }
});

test("a restored terminal with the same address and space but a new shell is refused", async () => {
  const core = await fakeCore([terminal({ pid: 101 })]);
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    const pasted = await asMac(() => mux.write.paste!(TARGET, "rm -rf build"));
    assert.equal(pasted.ok, false);
    assert.equal(pasted.outcomeUnknown, false);
    assert.match(pasted.error ?? "", /no longer the pane Mission Control recorded/);
    assert.match(
      (await asMac(() => mux.write.keys({ ...TARGET, paneId: "t3" }, ["enter"]))).error ?? "",
      /carries no process to confirm it by/,
    );
    assert.deepEqual(coreRequests(core.requests).filter((m) => m !== "terminal.get"), []);
  } finally {
    await core.close();
  }
});

test("a terminal with no root pid is not offered, because it cannot be told from a restored one", async () => {
  const core = await fakeCore([terminal({ pid: 0 })]);
  try {
    const panes = await asMac(() => herdrDesktopMultiplexer(fakeApp({ ls: () => LS() }), deps(core.path)).list());
    assert.deepEqual(panes, []);
  } finally {
    await core.close();
  }
});

test("a connection lost after a write is outcome-unknown, so the prompt is not pasted again", async () => {
  const core = await fakeCore([terminal()], HERDR_CORE_GENERATION, true);
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    const pasted = await asMac(() => mux.write.paste!(TARGET, "hello"));
    assert.equal(pasted.ok, false);
    assert.equal(pasted.outcomeUnknown, true);
    assert.equal(pasted.submitted, false);
    const keyed = await asMac(() => mux.write.keys(TARGET, ["enter"]));
    assert.equal(keyed.outcomeUnknown, true);
  } finally {
    await core.close();
  }
});

test("herdr-app never inherits the identity of a Herdr Desktop terminal the daemon runs in", async () => {
  const core = await fakeCore([terminal()]);
  const calls: AppCall[] = [];
  const spawns: { args: readonly string[]; options: Record<string, unknown> }[] = [];
  let statusReads = 0;
  try {
    const inherited = {
      HC_SOCKET: core.path, HC_TERMINAL_ID: "t9", HC_TERMINAL_SOCKET: "/x.sock", HC_SCOPE: "s", KEEP: "1",
    };
    const mux = herdrDesktopMultiplexer(fakeApp({
      status: () => (++statusReads < 2 ? CLOSED() : run(JSON.stringify({ open: true }))),
      "do pane.focus": OK_DO,
    }, calls), deps(core.path, {
      env: () => inherited,
      spawnDetached: (_bin, args, options) => {
        spawns.push({ args, options: options as Record<string, unknown> });
        return { unref() {} };
      },
    }));
    assert.equal((await asMac(() => mux.raise!(TARGET))).ok, true);
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0]!.args, []);
    assert.equal(spawns[0]!.options.detached, true);
    assert.equal(spawns[0]!.options.stdio, "ignore");
    for (const env of [spawns[0]!.options.env as NodeJS.ProcessEnv, ...calls.map((call) => call.env)]) {
      assert.equal(env?.KEEP, "1");
      for (const name of ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE"]) {
        assert.equal(env?.[name], undefined, `${name} is dropped`);
      }
    }
  } finally {
    await core.close();
  }
});

test("a finished terminal is refused, and a missing one says it no longer exists", async () => {
  const table = [terminal({ state: "finished" })];
  const core = await fakeCore(table);
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    assert.match((await asMac(() => mux.write.keys(TARGET, ["enter"]))).error ?? "", /has finished/);
    table.length = 0;
    assert.match((await asMac(() => mux.write.keys(TARGET, ["enter"]))).error ?? "", /no longer exists/);
  } finally {
    await core.close();
  }
});

test("keys are sent by herdr-core name, and paste reports that it submitted", async () => {
  const core = await fakeCore([terminal()]);
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    assert.equal((await asMac(() => mux.write.keys(TARGET, ["escape", "shift-tab", "enter"]))).ok, true);
    const keys = core.requests.find((request) => request.method === "terminal.keys");
    assert.deepEqual(keys?.params, { terminal: "t3", keys: ["esc", "shift+tab", "enter"] });

    let admitted = 0;
    const pasted = await asMac(() => mux.write.paste!(TARGET, "multi\nline", () => { admitted += 1; }));
    assert.deepEqual(pasted, { ok: true, outcomeUnknown: false, submitted: true });
    assert.equal(admitted, 1, "the admission guard runs once, before the send");
    const sent = core.requests.find((request) => request.method === "terminal.send");
    assert.deepEqual(sent?.params, { terminal: "t3", text: "multi\nline" });
  } finally {
    await core.close();
  }
});

test("text a key name cannot type is refused without reaching the core", async () => {
  const core = await fakeCore([terminal()]);
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    const result = await asMac(() => mux.write.text(TARGET, "echo hi!"));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /cannot type "!"/);
    assert.equal(core.connectionCount, 0);
  } finally {
    await core.close();
  }
});

test("a core speaking another generation is refused before the request is sent", async () => {
  const core = await fakeCore([terminal()], HERDR_CORE_GENERATION + 1);
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    const result = await asMac(() => mux.write.keys(TARGET, ["enter"]));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /protocol generation/);
    assert.deepEqual(coreRequests(core.requests), []);
  } finally {
    await core.close();
  }
});

test("a launch opens a space, checks it is on this core and that the program started", async () => {
  const core = await fakeCore([terminal()]);
  const calls: AppCall[] = [];
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({
      "do space.new": () => run(JSON.stringify({ space: SPACE, tab: "tb1", terminal: "t3" })),
    }, calls), deps(core.path));
    const result = await asMac(() => mux.sessions!.spawnDetached({
      name: "api", cwd: "/repo", argv: ["claude", "--model", "x y"], select: false, sidePane: false,
    }));
    assert.deepEqual(result, { ok: true, outcomeUnknown: false, session: SPACE });
    assert.deepEqual(calls[0]?.args.slice(0, 2), ["do", "space.new"]);
    assert.deepEqual(JSON.parse(calls[0]!.args[2]!), {
      name: "api", folder: "/repo", argv: ["claude", "--model", "x y"], focus: false, machine: "",
    });
  } finally {
    await core.close();
  }
});

test("a window showing another core is rolled back and named", async () => {
  const core = await fakeCore([]);
  const calls: AppCall[] = [];
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({
      "do space.new": () => run(JSON.stringify({ space: SPACE, tab: "tb1", terminal: "t3" })),
      "do space.close": OK_DO,
    }, calls), deps(core.path));
    const result = await asMac(() => mux.sessions!.spawnDetached({
      name: "api", cwd: "/repo", argv: ["claude"], select: false, sidePane: false,
    }));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, false);
    assert.match(result.error ?? "", /different herdr-core session.*HC_SESSION/);
    assert.deepEqual(JSON.parse(calls[1]!.args[2]!), { id: SPACE, confirmed: true });
  } finally {
    await core.close();
  }
});

test("a program that never takes the pane fails the launch and closes its space", async () => {
  const core = await fakeCore([terminal({ foreground: { pid: 100, name: "zsh", cwd: "/repo" } })]);
  const calls: AppCall[] = [];
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({
      "do space.new": () => run(JSON.stringify({ space: SPACE, tab: "tb1", terminal: "t3" })),
      "do space.close": OK_DO,
    }, calls), deps(core.path));
    const result = await asMac(() => mux.sessions!.spawnDetached({
      name: "api", cwd: "/repo", argv: ["claude"], select: false, sidePane: false,
    }));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /did not start/);
    assert.equal(calls.at(-1)?.args[1], "space.close");
  } finally {
    await core.close();
  }
});

test("a launch the core cannot confirm keeps its space and says the outcome is unknown", async () => {
  const core = await fakeCore([terminal({ foreground: null })]);
  const calls: AppCall[] = [];
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({
      "do space.new": () => run(JSON.stringify({ space: SPACE, tab: "tb1", terminal: "t3" })),
      "do space.close": OK_DO,
    }, calls), deps(core.path));
    const result = await asMac(() => mux.sessions!.spawnDetached({
      name: "api", cwd: "/repo", argv: ["claude"], select: false, sidePane: false,
    }));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, true);
    assert.ok(calls.every((call) => call.args[1] !== "space.close"), "a space that may hold an agent is kept");
  } finally {
    await core.close();
  }
});

test("a rollback whose close fails is outcome-unknown", async () => {
  const core = await fakeCore([terminal({ foreground: { pid: 100, name: "zsh", cwd: "/repo" } })]);
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({
      "do space.new": () => run(JSON.stringify({ space: SPACE, tab: "tb1", terminal: "t3" })),
      "do space.close": () => run(JSON.stringify({ error: "busy" })),
    }), deps(core.path));
    const result = await asMac(() => mux.sessions!.spawnDetached({
      name: "api", cwd: "/repo", argv: ["claude"], select: false, sidePane: false,
    }));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, true);
    assert.match(result.error ?? "", /did not start; closing the space failed/);
  } finally {
    await core.close();
  }
});

test("a closed window fails a launch with the way to open it, and starts nothing else", async () => {
  const core = await fakeCore([]);
  const calls: AppCall[] = [];
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({ "do space.new": CLOSED }, calls), deps(core.path));
    const result = await asMac(() => mux.sessions!.spawnDetached({
      name: "api", cwd: "/repo", argv: ["claude"], select: false, sidePane: false,
    }));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /not open\. Open it from Settings > Setup/);
    assert.equal(calls.length, 1);
  } finally {
    await core.close();
  }
});

test("raise opens or raises the window, then focuses the exact terminal", async () => {
  const core = await fakeCore([terminal()]);
  const calls: AppCall[] = [];
  let spawned = 0;
  let statusReads = 0;
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({
      status: () => (++statusReads < 3 ? CLOSED() : run(JSON.stringify({ open: true }))),
      "do pane.focus": OK_DO,
    }, calls), deps(core.path, { spawnDetached: () => { spawned += 1; return { unref() {} }; } }));
    const result = await asMac(() => mux.raise!(TARGET));
    assert.deepEqual(result, { ok: true, outcomeUnknown: false });
    assert.equal(spawned, 1);
    assert.equal(statusReads, 3, "it waits for the window to answer before focusing");
    assert.deepEqual(JSON.parse(calls.at(-1)!.args[2]!), { terminal: "t3" });
  } finally {
    await core.close();
  }
});

test("select with the window closed is not an error, because raise opens it", async () => {
  const core = await fakeCore([terminal()]);
  try {
    const mux = herdrDesktopMultiplexer(fakeApp({ "do pane.focus": CLOSED, ls: CLOSED }), deps(core.path));
    assert.deepEqual(await asMac(() => mux.select!(TARGET)), { ok: true, outcomeUnknown: false });
  } finally {
    await core.close();
  }
});

test("serverStopped is true only when no socket answers and no core process runs", async () => {
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  const stopped = herdrDesktopMultiplexer(fakeApp({}), deps(missing));
  assert.equal(await asMac(() => stopped.sessions!.serverStopped!()), true);
  const startedAsHc = herdrDesktopMultiplexer(fakeApp({}, [], "/Users/op/.local/bin/hc"), deps(missing));
  assert.equal(await asMac(() => startedAsHc.sessions!.serverStopped!()), false, "a core started as hc is still running");

  const core = await fakeCore([]);
  try {
    const running = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    assert.equal(await asMac(() => running.sessions!.serverStopped!()), false);
  } finally {
    await core.close();
  }
});

test("off macOS, and with the preview off, every path says why and touches nothing", async () => {
  const calls: AppCall[] = [];
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  const mux = herdrDesktopMultiplexer(fakeApp({}, calls), deps(missing));
  const spec = { name: "api", cwd: "/repo", argv: ["claude"], select: false, sidePane: false };

  const original = process.platform;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  setTerminalPreviewFlagReader(() => true);
  try {
    assert.equal(await mux.list(), null);
    assert.equal((await mux.sessions!.spawnDetached(spec)).error, HERDR_DESKTOP_UNSUPPORTED_REASON);
  } finally {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
    setTerminalPreviewFlagReader(() => false);
  }

  await asMac(async () => {
    assert.equal(await mux.list(), null);
    assert.equal((await mux.sessions!.spawnDetached(spec)).error, HERDR_DESKTOP_PREVIEW_OFF);
    assert.equal((await herdrDesktopOpen(fakeApp({}, calls), deps(missing))).error, HERDR_DESKTOP_PREVIEW_OFF);
  }, false);
  assert.deepEqual(calls, []);
});

test("Setup's probe reads the core and the window separately", async () => {
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  assert.deepEqual(
    await asMac(() => herdrDesktopProbe(fakeApp({ ls: CLOSED }), deps(missing))),
    { core: { state: "stopped" }, window: "closed" },
  );
  const core = await fakeCore([]);
  try {
    assert.deepEqual(
      await asMac(() => herdrDesktopProbe(fakeApp({ ls: () => LS() }), deps(core.path))),
      { core: { state: "ready", version: "0.1.23" }, window: "open" },
    );
  } finally {
    await core.close();
  }
});

test("opening from Setup fails while the window shows a core this daemon cannot reach", async () => {
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  const result = await asMac(() => herdrDesktopOpen(
    fakeApp({ status: () => run(JSON.stringify({ open: true })) }),
    deps(missing),
  ));
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /no herdr-core answers at .*HC_SESSION/);
});

test("the core socket is found in hc's own order", () => {
  const home = "/Users/op";
  const at = (env: NodeJS.ProcessEnv, config: string | null = null) =>
    coreSocketPath({ env: () => env, home: () => home, readConfig: () => config });
  assert.equal(at({ HC_SOCKET: "~/x.sock" }, 'socket = "/ignored.sock"'), "/Users/op/x.sock");
  assert.equal(at({}, '# core\nsocket = "~/cfg.sock"\n[server]\nsocket = "/no.sock"'), "/Users/op/cfg.sock");
  assert.equal(at({}, '[server]\nsocket = "/no.sock"'), "/Users/op/.local/state/herdr-core/default/default.sock");
  assert.equal(
    at({ XDG_STATE_HOME: "/s", HC_SESSION: "mc", HC_TERMINAL_ID: "t9" }),
    "/s/herdr-core/mc/mc.sock",
  );
  assert.equal(at({ XDG_STATE_HOME: "relative" }), "/Users/op/.local/state/herdr-core/default/default.sock");
});
