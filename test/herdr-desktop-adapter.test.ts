import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createConnection, type Socket } from "node:net";

import { focus } from "../src/server/actions.ts";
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
import type { Session } from "../src/shared/types.ts";
import { fakeHerdrSocket, type HerdrRequest } from "./helpers/herdr-socket.ts";
import { fakeEmulator, fakeMultiplexer, fakeTerminals } from "./helpers/terminal-fakes.ts";
import { tempDir } from "./temp-root.mjs";

const SPACE = "sp0123456789abcdef";
const OTHER_SPACE = "spfedcba9876543210";
const TARGET: MuxTarget = { session: SPACE, windowIndex: 1, paneId: "t3@100" };
const LAUNCH_SPEC = { name: "api", cwd: "/repo", argv: ["claude"], select: false, sidePane: false } as const;

function run(stdout: string, code = 0, stderr = ""): RunResult {
  return { stdout, stderr, code, outcomeUnknown: false, overflowed: false };
}

interface FakeTerminal {
  address: string;
  pid: number | null;
  state: string;
  cwd?: string;
  labels: Record<string, string>;
  foreground?: { pid: number; name: string; cwd: string } | null;
}

function terminal(over: Partial<FakeTerminal> = {}): FakeTerminal {
  return {
    address: "t3",
    pid: 100,
    state: "live",
    cwd: "/repo",
    labels: { "herdr.space": SPACE, where: "api / main" },
    foreground: { pid: 200, name: "claude", cwd: "/repo" },
    ...over,
  };
}

function send(socket: Socket, message: unknown): void {
  socket.write(`${JSON.stringify(message)}\n`);
}

interface FakeCoreOptions {
  generation?: number;
  dropAfterWrite?: boolean;
  unanswered?: readonly string[];
  /** Methods answered with a JSON-RPC error. */
  failing?: readonly string[];
  /** The `started` field of a `terminal.send` reply; omitted when undefined. */
  sendStarted?: boolean | null;
}

function helloReply(id: unknown, generation = HERDR_CORE_GENERATION) {
  return { jsonrpc: "2.0", id, result: { generation, version: "0.1.23", core: { id: "core-1" } } };
}

async function fakeCore(terminals: FakeTerminal[], options: FakeCoreOptions = {}) {
  const { generation = HERDR_CORE_GENERATION, dropAfterWrite = false, unanswered = [] } = options;
  return fakeHerdrSocket((request: HerdrRequest, socket) => {
    const id = request.id;
    const params = request.params as Record<string, unknown>;
    if (unanswered.includes(request.method)) return;
    if (options.failing?.includes(request.method)) {
      send(socket, { jsonrpc: "2.0", id, error: { code: -32000, message: "core busy" } });
      return;
    }
    if (dropAfterWrite && (request.method === "terminal.keys" || request.method === "terminal.send")) {
      socket.destroy();
      return;
    }
    switch (request.method) {
      case "hello":
        send(socket, helloReply(id, generation));
        return;
      case "terminal.list": {
        const filter = params.labels as Record<string, string> | undefined;
        const matched = filter
          ? terminals.filter((t) => Object.entries(filter).every(([k, v]) => t.labels[k] === v))
          : terminals;
        send(socket, { jsonrpc: "2.0", id, result: { terminals: matched } });
        return;
      }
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
      case "terminal.kill": {
        const found = terminals.find((t) => t.address === params.terminal);
        if (found) found.state = "finished";
        send(socket, found
          ? { jsonrpc: "2.0", id, result: found }
          : { jsonrpc: "2.0", id, error: { code: -32000, message: "no such terminal", data: { kind: "not_found" } } });
        return;
      }
      case "terminal.keys":
        send(socket, { jsonrpc: "2.0", id, result: { turn: 1 } });
        return;
      case "terminal.send":
        send(socket, { jsonrpc: "2.0", id, result: options.sendStarted === undefined ? { turn: 1 } : { turn: 1, started: options.sendStarted } });
        return;
      default:
        send(socket, { jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method" } });
    }
  });
}

async function withFakeCore(
  terminals: FakeTerminal[],
  fn: (core: Awaited<ReturnType<typeof fakeCore>>) => Promise<void>,
  options?: FakeCoreOptions,
): Promise<void> {
  const core = await fakeCore(terminals, options);
  try {
    await fn(core);
  } finally {
    await core.close();
  }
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

const LS = (spaceName = "api", spaceId = SPACE, pane = "p1") => run(JSON.stringify({
  spaces: [{ id: spaceId, name: spaceName, tabs: [{ id: "tb1", name: "main", terminals: [{ terminal: "t3", pane }] }] }],
}));
const OPEN_STATUS = () => run(JSON.stringify({ open: true }));
const NEW_SPACE = () => run(JSON.stringify({ space: SPACE, tab: "tb1", terminal: "t3" }));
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

async function asPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>, flagOn = true): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  setTerminalPreviewFlagReader(() => flagOn);
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
    setTerminalPreviewFlagReader(() => false);
  }
}

const asMac = <T>(fn: () => Promise<T>, flagOn = true) => asPlatform("darwin", fn, flagOn);

test("text is typed only where a key name types exactly that character", () => {
  assert.deepEqual(typedKeys("ls -la\n"), { keys: ["l", "s", "space", "-", "l", "a", "enter"] });
  assert.deepEqual(typedKeys("Go"), { keys: ["shift+g", "o"] });
  assert.deepEqual(typedKeys("a\r\nb"), { keys: ["a", "enter", "b"] });
  for (const refused of ["!", "é", "{", "?"]) {
    const typed = typedKeys(`x${refused}`);
    assert.ok("refused" in typed, `${refused} is refused rather than approximated`);
  }
});

test("discovery lists only window-shown local live terminals, named by the window", () =>
  withFakeCore([
    terminal(),
    terminal({ address: "t4", labels: {} }),
    terminal({ address: "t5", state: "finished" }),
    terminal({ address: "vps/t7", pid: 500 }),
  ], async (core) => {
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
  }));

test("a closed window still lists the core's terminals by their where label", () =>
  withFakeCore([terminal({ labels: { "herdr.space": SPACE, where: "web app / tests" } })], async (core) => {
    const panes = await asMac(() => herdrDesktopMultiplexer(fakeApp({ ls: CLOSED }), deps(core.path)).list());
    assert.equal(panes?.[0]?.sessionName, "web app");
    assert.equal(panes?.[0]?.windowName, "tests");
    assert.equal(panes?.[0]?.windowIndex, 0);
  }));

test("a stopped core is unknown to discovery, and nothing is started to find out", async () => {
  const calls: AppCall[] = [];
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  const panes = await asMac(() => herdrDesktopMultiplexer(fakeApp({}, calls), deps(missing)).list());
  assert.equal(panes, null);
  assert.deepEqual(calls, [], "no herdr-app or hc command runs while the core is down");
});

test("a reused address in another space is refused before any byte is written", () =>
  // A fresh core numbers from t1 again, so t3 can name a different terminal than the one recorded.
  withFakeCore([terminal({ labels: { "herdr.space": OTHER_SPACE } })], async (core) => {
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
  }));

test("a restored terminal, missing pid, or remote address is refused before any byte is written", () =>
  withFakeCore([terminal({ pid: 101 })], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    const pasted = await asMac(() => mux.write.paste!(TARGET, "rm -rf build"));
    assert.equal(pasted.ok, false);
    assert.equal(pasted.outcomeUnknown, false);
    assert.match(pasted.error ?? "", /no longer the pane Mission Control recorded/);
    for (const badId of ["t3", "vps/t7@100"]) {
      assert.match(
        (await asMac(() => mux.write.keys({ ...TARGET, paneId: badId }, ["enter"]))).error ?? "",
        /carries no process to confirm it by/,
      );
    }
    assert.deepEqual(coreRequests(core.requests).filter((m) => m !== "terminal.get"), []);
  }));

test("a terminal with no root pid is not offered in discovery, while alive still counts it", async () => {
  const calls: AppCall[] = [];
  await withFakeCore([
    terminal({ pid: 0 }),
    terminal({ address: "t4", pid: null, labels: { "herdr.space": OTHER_SPACE } }),
    terminal({ address: "t5", state: "finished", labels: { "herdr.space": "spfinished" } }),
    terminal({ address: "vps/t7", pid: 500, labels: { "herdr.space": "spremote" } }),
  ], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({ ls: () => LS() }, calls), deps(core.path));
    assert.deepEqual(await asMac(() => mux.list()), []);
    assert.equal(await asMac(() => mux.sessions!.alive!(SPACE)), true, "spawn_pending terminal keeps space alive");
    assert.equal(await asMac(() => mux.sessions!.alive!(OTHER_SPACE)), true, "null-pid live terminal keeps space alive");
    assert.equal(await asMac(() => mux.sessions!.alive!("spfinished")), false, "finished terminal is not alive");
    assert.equal(await asMac(() => mux.sessions!.alive!("spremote")), false, "remote SSH terminal is ignored");
    assert.equal(await asMac(() => mux.sessions!.alive!("spmissing")), false);
    assert.equal(await asMac(() => mux.sessions!.alive!(SPACE), false), null, "preview off returns unknown");
    assert.deepEqual(calls, [], "liveness checks never spawn herdr-app");
    const listCalls = core.requests.filter((r) => r.method === "terminal.list");
    assert.deepEqual(listCalls[1]?.params, { labels: { "herdr.space": SPACE } });
  });

  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  assert.equal(
    await asMac(() => herdrDesktopMultiplexer(fakeApp({}), deps(missing)).sessions!.alive!(SPACE)),
    null,
    "stopped core cannot prove a space absent",
  );
});

test("a connection lost after a write is outcome-unknown, so the prompt is not pasted again", () =>
  withFakeCore([terminal()], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    const pasted = await asMac(() => mux.write.paste!(TARGET, "hello"));
    assert.equal(pasted.ok, false);
    assert.equal(pasted.outcomeUnknown, true);
    assert.equal(pasted.submitted, false);
    const keyed = await asMac(() => mux.write.keys(TARGET, ["enter"]));
    assert.equal(keyed.outcomeUnknown, true);
  }, { dropAfterWrite: true }));

test("herdr-app never inherits the identity of a Herdr Desktop terminal the daemon runs in", () =>
  withFakeCore([terminal()], async (core) => {
    const calls: AppCall[] = [];
    const spawns: { args: readonly string[]; options: Record<string, unknown> }[] = [];
    let lsReads = 0;
    const inherited = {
      HC_SOCKET: core.path, HC_TERMINAL_ID: "t9", HC_TERMINAL_SOCKET: "/x.sock", HC_SCOPE: "s", KEEP: "1",
    };
    const mux = herdrDesktopMultiplexer(fakeApp({
      ls: () => (++lsReads < 2 ? CLOSED() : LS()),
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
  }));

test("a finished terminal is refused, and a missing one says it no longer exists", () => {
  const table = [terminal({ state: "finished" })];
  return withFakeCore(table, async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    assert.match((await asMac(() => mux.write.keys(TARGET, ["enter"]))).error ?? "", /has finished/);
    table.length = 0;
    assert.match((await asMac(() => mux.write.keys(TARGET, ["enter"]))).error ?? "", /no longer exists/);
  });
});

test("a paste is verified only when herdr-core saw the program start its turn", async () => {
  for (const [started, verified] of [[true, true], [false, false], [null, false]] as const) {
    await withFakeCore([terminal()], async (core) => {
      const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
      const pasted = await asMac(() => mux.write.paste!(TARGET, "hello"));
      assert.equal(pasted.submitted, true);
      assert.equal(pasted.submitVerified, verified, `started: ${String(started)}`);
    }, { sendStarted: started });
  }
});

test("keys are sent by herdr-core name, and paste reports that it submitted", () =>
  withFakeCore([terminal()], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    assert.equal((await asMac(() => mux.write.keys(TARGET, ["escape", "shift-tab", "enter"]))).ok, true);
    const keys = core.requests.find((request) => request.method === "terminal.keys");
    assert.deepEqual(keys?.params, { terminal: "t3", keys: ["esc", "shift+tab", "enter"] });

    let admitted = 0;
    const pasted = await asMac(() => mux.write.paste!(TARGET, "multi\nline", () => { admitted += 1; }));
    assert.deepEqual(pasted, { ok: true, outcomeUnknown: false, submitted: true, submitVerified: false });
    assert.equal(admitted, 1, "the admission guard runs once, before the send");
    const sent = core.requests.find((request) => request.method === "terminal.send");
    assert.deepEqual(sent?.params, { terminal: "t3", text: "multi\nline" });
  }));

test("text a key name cannot type is refused without reaching the core", () =>
  withFakeCore([terminal()], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    const result = await asMac(() => mux.write.text(TARGET, "echo hi!"));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /cannot type "!"/);
    assert.equal(core.connectionCount, 0);
  }));

test("a core speaking another generation is refused before the request is sent", () =>
  withFakeCore([terminal()], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    const result = await asMac(() => mux.write.keys(TARGET, ["enter"]));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /protocol generation/);
    assert.deepEqual(coreRequests(core.requests), []);
  }, { generation: HERDR_CORE_GENERATION + 1 }));

test("a launch opens a space, checks it is on this core and that the program started", () =>
  withFakeCore([terminal()], async (core) => {
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(fakeApp({ "do space.new": NEW_SPACE }, calls), deps(core.path));
    const result = await asMac(() => mux.sessions!.spawnDetached({
      ...LAUNCH_SPEC, argv: ["claude", "--model", "x y"],
    }));
    assert.deepEqual(result, { ok: true, outcomeUnknown: false, session: SPACE });
    assert.deepEqual(calls[0]?.args.slice(0, 2), ["do", "space.new"]);
    assert.deepEqual(JSON.parse(calls[0]!.args[2]!), {
      name: "api", folder: "/repo", argv: ["claude", "--model", "x y"], focus: false, machine: "",
    });
  }));

test("a launch accepts a symlink-aliased cwd and rolls back a mismatched cwd", async () => {
  const root = tempDir("mission-hc-cwd-");
  const realRepo = join(root, "real-repo");
  const aliasRepo = join(root, "alias-repo");
  mkdirSync(realRepo);
  symlinkSync(realRepo, aliasRepo);

  await withFakeCore([terminal({ cwd: realpathSync(realRepo) })], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({ "do space.new": NEW_SPACE }), deps(core.path));
    assert.deepEqual(
      await asMac(() => mux.sessions!.spawnDetached({ ...LAUNCH_SPEC, cwd: aliasRepo })),
      { ok: true, outcomeUnknown: false, session: SPACE },
    );
  });

  await withFakeCore([terminal({ cwd: "/Users/op" })], async (core) => {
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(
      fakeApp({ "do space.new": NEW_SPACE, "do space.close": OK_DO }, calls),
      deps(core.path),
    );
    const bad = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(bad.ok, false);
    assert.equal(bad.outcomeUnknown, false);
    assert.match(bad.error ?? "", /in \/Users\/op instead of \/repo/);
    assert.equal(calls.at(-1)?.args[1], "space.close");
  });
});

test("a launch whose folder the core does not report keeps its space and is unknown", () =>
  withFakeCore([terminal({ cwd: undefined })], async (core) => {
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(
      fakeApp({ "do space.new": NEW_SPACE, "do space.close": OK_DO }, calls),
      deps(core.path),
    );
    const result = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, true);
    assert.match(result.error ?? "", /did not report its folder/);
    assert.equal(calls.some((call) => call.args[1] === "space.close"), false, "the space is kept");
  }));

test("a window showing another core is rolled back and named", () =>
  withFakeCore([], async (core) => {
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(
      fakeApp({ "do space.new": NEW_SPACE, "do space.close": OK_DO }, calls),
      deps(core.path),
    );
    const result = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, false);
    assert.match(result.error ?? "", /different herdr-core session.*HC_SESSION/);
    assert.deepEqual(JSON.parse(calls[1]!.args[2]!), { id: SPACE, confirmed: true });
  }));

test("a program that never takes the pane polls on one core connection, fails, and closes its space", () =>
  withFakeCore([terminal({ foreground: { pid: 100, name: "zsh", cwd: "/repo" } })], async (core) => {
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(
      fakeApp({ "do space.new": NEW_SPACE, "do space.close": OK_DO }, calls),
      deps(core.path),
    );
    const result = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /did not start/);
    assert.equal(calls.at(-1)?.args[1], "space.close");
    assert.equal(core.connectionCount, 1, "start polling stays on one handshaked core connection");
    assert.ok(core.requests.filter((r) => r.method === "terminal.get").length > 10);
  }));

test("a launch the core cannot confirm keeps its space and says the outcome is unknown", async () => {
  await withFakeCore([terminal({ foreground: null })], async (core) => {
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(
      fakeApp({ "do space.new": NEW_SPACE, "do space.close": OK_DO }, calls),
      deps(core.path),
    );
    const result = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, true);
    assert.equal(core.connectionCount, 1);
    assert.ok(calls.every((call) => call.args[1] !== "space.close"), "a space that may hold an agent is kept");
  });

  let gets = 0;
  const droppedCalls: AppCall[] = [];
  const dropped = await fakeHerdrSocket((request, socket) => {
    if (request.method === "hello") send(socket, helloReply(request.id));
    else if (request.method === "terminal.get") {
      gets += 1;
      if (gets === 1) send(socket, { jsonrpc: "2.0", id: request.id, result: terminal({ foreground: { pid: 100, name: "zsh", cwd: "/repo" } }) });
      else socket.destroy();
    }
  });
  try {
    const mux = herdrDesktopMultiplexer(
      fakeApp({ "do space.new": NEW_SPACE, "do space.close": OK_DO }, droppedCalls),
      deps(dropped.path),
    );
    const result = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, true);
    assert.equal(gets, 2, "mid-poll disconnect aborts promptly as unknown");
    assert.ok(droppedCalls.every((call) => call.args[1] !== "space.close"));
  } finally {
    await dropped.close();
  }
});

test("a rollback whose close fails is outcome-unknown", () =>
  withFakeCore([terminal({ foreground: { pid: 100, name: "zsh", cwd: "/repo" } })], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({
      "do space.new": NEW_SPACE,
      "do space.close": () => run(JSON.stringify({ error: "busy" }), 1),
    }), deps(core.path));
    const result = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, true);
    assert.match(result.error ?? "", /did not start; closing the space failed/);
  }));

test("a closed window fails a launch with the way to open it, and starts nothing else", () =>
  withFakeCore([], async (core) => {
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(fakeApp({ "do space.new": CLOSED }, calls), deps(core.path));
    const result = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /not open\. Open it from Settings > Setup/);
    assert.equal(calls.length, 1);
  }));

test("focus delegates to raise once, polling ls directly without a separate status call", () =>
  withFakeCore([terminal()], async (core) => {
    const calls: AppCall[] = [];
    let spawned = 0;
    let lsReads = 0;
    const mux = herdrDesktopMultiplexer(fakeApp({
      ls: () => (++lsReads < 3 ? CLOSED() : LS()),
      "do pane.focus": OK_DO,
    }, calls), deps(core.path, { spawnDetached: () => { spawned += 1; return { unref() {} }; } }));
    assert.equal(mux.select, null);
    const result = await asMac(() => mux.raise!(TARGET));
    assert.deepEqual(result, { ok: true, outcomeUnknown: false });
    assert.equal(spawned, 1);
    assert.equal(lsReads, 3, "it waits for the window to answer ls before focusing");
    assert.deepEqual(calls.map((c) => c.args[0]), ["ls", "ls", "ls", "do"]);
    assert.deepEqual(JSON.parse(calls.at(-1)!.args[2]!), { terminal: "t3" });

    // Already-open window through actions.focus pays two core checks (before and after the
    // window answers), one ls, and one pane.focus.
    const openCalls: AppCall[] = [];
    const openMux = herdrDesktopMultiplexer(
      fakeApp({ ls: () => LS(), "do pane.focus": OK_DO }, openCalls),
      deps(core.path),
    );
    const session = {
      id: "s1",
      name: "api",
      runtime: "terminal",
      terminals: [{
        kind: "multiplexer", backend: "herdr-app", session: SPACE, sessionName: "api",
        windowIndex: 1, windowName: "main", paneId: TARGET.paneId,
      }],
    } as unknown as Session;
    const beforeConns = core.connectionCount;
    const focused = await asMac(() => focus(
      session,
      fakeTerminals(fakeMultiplexer(), fakeEmulator(), fakeMultiplexer({ id: "cmux" }), undefined, undefined, undefined, openMux),
    ));
    assert.deepEqual(focused, { ok: true });
    assert.equal(core.connectionCount - beforeConns, 2);
    assert.deepEqual(openCalls.map((c) => c.args.slice(0, 2)), [["ls"], ["do", "pane.focus"]]);
  }));

test("serverStopped is true only when no socket answers and no core process runs, querying ps once", async () => {
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  let psCalls = 0;
  const countingPs: TerminalExec = async (bin) => {
    if (bin.endsWith("ps")) {
      psCalls += 1;
      return run(`${process.getuid?.() ?? 0} /bin/zsh\n`);
    }
    return run("", 1, "unexpected");
  };
  assert.equal(await asMac(() => herdrDesktopMultiplexer(countingPs, deps(missing)).sessions!.serverStopped!()), true);
  assert.equal(psCalls, 1);

  const startedAsHc = herdrDesktopMultiplexer(fakeApp({}, [], "/Users/op/.local/bin/hc"), deps(missing));
  assert.equal(await asMac(() => startedAsHc.sessions!.serverStopped!()), false, "a core started as hc is still running");

  await withFakeCore([], async (core) => {
    assert.equal(await asMac(() => herdrDesktopMultiplexer(fakeApp({}), deps(core.path)).sessions!.serverStopped!()), false);
  });
});

test("off macOS, and with the preview off, every path says why and touches nothing", async () => {
  const calls: AppCall[] = [];
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  const mux = herdrDesktopMultiplexer(fakeApp({}, calls), deps(missing));

  await asPlatform("linux", async () => {
    assert.equal(await mux.list(), null);
    assert.equal((await mux.sessions!.spawnDetached(LAUNCH_SPEC)).error, HERDR_DESKTOP_UNSUPPORTED_REASON);
  });

  await asMac(async () => {
    assert.equal(await mux.list(), null);
    assert.equal((await mux.sessions!.spawnDetached(LAUNCH_SPEC)).error, HERDR_DESKTOP_PREVIEW_OFF);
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
  await withFakeCore([terminal()], async (core) => {
    assert.deepEqual(
      await asMac(() => herdrDesktopProbe(fakeApp({ ls: () => LS() }), deps(core.path))),
      { core: { state: "ready", version: "0.1.23" }, window: "open" },
    );
    const empty = () => run(JSON.stringify({ spaces: [] }));
    assert.equal((await asMac(() => herdrDesktopProbe(fakeApp({ ls: empty }), deps(core.path)))).window, "open");
  });
});

test("Setup and the Open repair refuse a window that shows another core", async () => {
  const otherCore = () => run(JSON.stringify({
    spaces: [{ id: OTHER_SPACE, name: "elsewhere", tabs: [{ id: "tb9", name: "main", terminals: [
      { terminal: "t3", pane: "p1" }, { terminal: "mini/t1", pane: "p2" },
    ] }] }],
  }));
  await withFakeCore([terminal()], async (core) => {
    const probe = await asMac(() => herdrDesktopProbe(fakeApp({ ls: otherCore }), deps(core.path)));
    assert.equal(probe.core.state, "ready");
    assert.match(typeof probe.window === "object" ? probe.window.failed : "", /different herdr-core session.*HC_SESSION/);

    const opened = await asMac(() => herdrDesktopOpen(fakeApp({ status: OPEN_STATUS, ls: otherCore }), deps(core.path)));
    assert.equal(opened.ok, false);
    assert.equal(opened.outcomeUnknown, false);
    assert.match(opened.error ?? "", /different herdr-core session/);

    const remoteOnly = () => run(JSON.stringify({
      spaces: [{ id: OTHER_SPACE, name: "ssh", tabs: [{ id: "tb9", name: "main", terminals: [{ terminal: "mini/t1", pane: "p2" }] }] }],
    }));
    const remote = await asMac(() => herdrDesktopProbe(fakeApp({ ls: remoteOnly }), deps(core.path)));
    assert.equal(remote.window, "open", "terminals on another machine say nothing about this core");
  });
});

test("a terminal that closes between the window and core reads is not taken for another core", async () => {
  const terminals = [terminal()];
  let reads = 0;
  // The window still draws t3 on the first read; by the core read it has closed everywhere.
  const closing = () => {
    reads += 1;
    if (reads > 1) return run(JSON.stringify({ spaces: [] }));
    terminals.length = 0;
    return LS();
  };
  await withFakeCore(terminals, async (core) => {
    const probe = await asMac(() => herdrDesktopProbe(fakeApp({ ls: closing }), deps(core.path)));
    assert.equal(probe.window, "open");
    assert.equal(reads, 2, "the mismatch is read a second time before it counts");

    terminals.push(terminal());
    reads = 0;
    const opened = await asMac(() => herdrDesktopOpen(fakeApp({ status: OPEN_STATUS, ls: closing }), deps(core.path)));
    assert.deepEqual(opened, { ok: true, outcomeUnknown: false });
  });
});

test("Setup and the Open repair report a read they could not compare instead of success", async () => {
  await withFakeCore([terminal()], async (core) => {
    const probe = await asMac(() => herdrDesktopProbe(fakeApp({ ls: () => LS() }), deps(core.path)));
    assert.equal(probe.core.state, "ready");
    assert.match(typeof probe.window === "object" ? probe.window.failed : "", /could not compare .*core busy/);

    const opened = await asMac(() => herdrDesktopOpen(fakeApp({ status: OPEN_STATUS, ls: () => LS() }), deps(core.path)));
    assert.equal(opened.ok, false);
    assert.match(opened.error ?? "", /could not compare .*core busy/);
  }, { failing: ["terminal.list"] });

  await withFakeCore([terminal()], async (core) => {
    const unreadable = () => run("", 1, "herdr-app: window did not answer");
    const opened = await asMac(() => herdrDesktopOpen(fakeApp({ status: OPEN_STATUS, ls: unreadable }), deps(core.path)));
    assert.equal(opened.ok, false);
    assert.match(opened.error ?? "", /could not compare .*did not answer/);
  });
});

test("raise re-checks the pane after the window answers, so a restored shell is never focused", async () => {
  const terminals = [terminal()];
  await withFakeCore(terminals, async (core) => {
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(fakeApp({
      status: OPEN_STATUS,
      ls: () => {
        terminals[0] = terminal({ pid: 101 });
        return LS();
      },
      "do pane.focus": OK_DO,
    }, calls), deps(core.path));
    const result = await asMac(() => mux.raise!(TARGET));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /no longer the pane Mission Control recorded/);
    assert.equal(calls.some((call) => call.args[1] === "pane.focus"), false, "the replacement is never focused");
  });
});

test("opening from Setup fails while the window shows a core this daemon cannot reach", async () => {
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  const result = await asMac(() => herdrDesktopOpen(fakeApp({ status: OPEN_STATUS }), deps(missing)));
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /no herdr-core answers at .*HC_SESSION/);
});

test("the core socket is found in hc's own order", () => {
  const home = "/Users/op";
  const at = (env: NodeJS.ProcessEnv, config: string | null = null) =>
    coreSocketPath({ env: () => env, home: () => home, readConfig: () => config });
  assert.equal(at({ HC_SOCKET: "~/x.sock" }, 'socket = "/ignored.sock"'), "/Users/op/x.sock");
  assert.equal(at({}, '# core\nsocket = "~/cfg.sock"\n[server]\nsocket = "/no.sock"'), "/Users/op/cfg.sock");
  assert.equal(at({}, "socket = '~/lit.sock' # inline comment"), "/Users/op/lit.sock");
  assert.equal(at({}, '[server]\nsocket = "/no.sock"'), "/Users/op/.local/state/herdr-core/default/default.sock");
  assert.equal(
    at({ XDG_STATE_HOME: "/s", HC_SESSION: "mc", HC_TERMINAL_ID: "t9" }),
    "/s/herdr-core/mc/mc.sock",
  );
  assert.equal(at({ XDG_STATE_HOME: "relative" }), "/Users/op/.local/state/herdr-core/default/default.sock");
});

test("verified reads and writes share one core connection and hello uses no second RPC", () =>
  withFakeCore([terminal()], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    assert.equal(await asMac(() => mux.capture!(TARGET)), "screen text");
    assert.equal(core.connectionCount, 1, "capture checks identity and reads on one connection");
    assert.equal((await asMac(() => mux.write.keys(TARGET, ["enter"]))).ok, true);
    assert.equal(core.connectionCount, 2, "key write checks identity and writes on one connection");
    assert.equal((await asMac(() => mux.write.paste!(TARGET, "hi"))).ok, true);
    assert.equal(core.connectionCount, 3, "paste checks identity and sends on one connection");

    const probed = await asMac(() => herdrDesktopProbe(fakeApp({ ls: () => LS() }), deps(core.path)));
    assert.deepEqual(probed, { core: { state: "ready", version: "0.1.23" }, window: "open" });
    assert.equal(core.requests.some((request) => request.method === "server.status"), false);
  }));

test("mismatched or duplicate JSON-RPC response ids never double-write or mask outcome-unknown", async () => {
  const cases = [
    { label: "duplicate hello id", reply: helloReply(1) },
    { label: "error for another id", reply: { jsonrpc: "2.0", id: 99, error: { code: -32000, message: "stray refusal" } } },
  ];
  for (const { label, reply } of cases) {
    const socket = await fakeHerdrSocket((request, conn) => {
      if (request.method === "hello") send(conn, helloReply(request.id));
      else if (request.method === "terminal.get") send(conn, { jsonrpc: "2.0", id: request.id, result: terminal() });
      else send(conn, reply);
    });
    try {
      const mux = herdrDesktopMultiplexer(fakeApp({}), deps(socket.path));
      const pasted = await asMac(() => mux.write.paste!(TARGET, "once"));
      assert.equal(pasted.ok, false, label);
      assert.equal(pasted.outcomeUnknown, true, label);
      assert.equal(socket.requests.filter((r) => r.method === "terminal.send").length, 1, label);
    } finally {
      await socket.close();
    }
  }
});

test("beforePaste runs after verification and rejects before any send bytes are written", () =>
  withFakeCore([terminal()], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    await assert.rejects(
      () => asMac(() => mux.write.paste!(TARGET, "secret", () => { throw new Error("draining"); })),
      /draining/,
    );
    assert.equal(core.requests.some((r) => r.method === "terminal.send"), false);

    let called = 0;
    const stale = await asMac(() => mux.write.paste!({ ...TARGET, paneId: "t3@999" }, "secret", () => { called += 1; }));
    assert.equal(stale.ok, false);
    assert.equal(called, 0, "beforePaste does not run when identity verification refuses");
  }));

test("empty writes still honor host gates and pane identity without sending an empty keys RPC", async () => {
  await withFakeCore([terminal({ pid: 999 })], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path));
    await asMac(async () => {
      assert.equal((await mux.write.text(TARGET, "")).error, HERDR_DESKTOP_PREVIEW_OFF);
      assert.equal((await mux.write.text(TARGET, "hi!")).error, HERDR_DESKTOP_PREVIEW_OFF);
      const probe = await herdrDesktopProbe(fakeApp({}), deps(core.path));
      assert.deepEqual(probe, {
        core: { state: "failed", error: HERDR_DESKTOP_PREVIEW_OFF },
        window: { failed: HERDR_DESKTOP_PREVIEW_OFF },
      });
    }, false);
    assert.equal(core.connectionCount, 0);

    const staleText = await asMac(() => mux.write.text(TARGET, ""));
    assert.equal(staleText.ok, false);
    assert.match(staleText.error ?? "", /no longer the pane Mission Control recorded/);
    const staleKeys = await asMac(() => mux.write.keys(TARGET, []));
    assert.equal(staleKeys.ok, false);
    assert.match(staleKeys.error ?? "", /no longer the pane Mission Control recorded/);
  });

  await withFakeCore([terminal()], async (live) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(live.path));
    assert.deepEqual(await asMac(() => mux.write.text(TARGET, "")), { ok: true, outcomeUnknown: false });
    assert.deepEqual(await asMac(() => mux.write.keys(TARGET, [])), { ok: true, outcomeUnknown: false });
    assert.equal(live.requests.some((r) => r.method === "terminal.keys"), false);
  });
});

test("discovery skips herdr-app ls when no live shown terminal exists and rejects duplicate addresses", async () => {
  const calls: AppCall[] = [];
  await withFakeCore([terminal({ labels: {} }), terminal({ address: "t4", state: "finished" })], async (idle) => {
    assert.deepEqual(await asMac(() => herdrDesktopMultiplexer(fakeApp({}, calls), deps(idle.path)).list()), []);
    assert.deepEqual(calls, [], "idle core costs no herdr-app subprocess");
  });

  await withFakeCore([terminal(), terminal({ pid: 101 })], async (dup) => {
    assert.equal(await asMac(() => herdrDesktopMultiplexer(fakeApp({}, calls), deps(dup.path)).list()), null);
    assert.deepEqual(calls, [], "duplicate address aborts before spawning herdr-app");
  });

  await withFakeCore([terminal({ state: "finished", pid: 99 }), terminal()], async (finishedTwin) => {
    const panes = await asMac(() => herdrDesktopMultiplexer(fakeApp({ ls: () => LS() }), deps(finishedTwin.path)).list());
    assert.deepEqual(panes?.map((pane) => pane.paneId), ["t3@100"], "a finished twin is not a duplicate");
  });
});

test("an unanswered write times out as outcome-unknown and is not sent twice", () =>
  withFakeCore([terminal()], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({}), deps(core.path, { sendTimeoutMs: 50, actionTimeoutMs: 50 }));
    const pasted = await asMac(() => mux.write.paste!(TARGET, "hello"));
    assert.equal(pasted.ok, false);
    assert.equal(pasted.outcomeUnknown, true);
    assert.equal(pasted.submitted, false);
    const keyed = await asMac(() => mux.write.keys(TARGET, ["enter"]));
    assert.equal(keyed.ok, false);
    assert.equal(keyed.outcomeUnknown, true);
    assert.equal(core.requests.filter((r) => r.method === "terminal.send").length, 1);
  }, { unanswered: ["terminal.send", "terminal.keys"] }));

test("raise refuses a pane the window never shows and waits for cold-start hydration", () =>
  withFakeCore([terminal()], async (core) => {
    const wrongWindow = () => LS("other", OTHER_SPACE);
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(fakeApp({ ls: wrongWindow, "do pane.focus": OK_DO }, calls), deps(core.path));
    const raised = await asMac(() => mux.raise!(TARGET));
    assert.equal(raised.ok, false);
    assert.match(raised.error ?? "", /does not show terminal t3.*HC_SESSION/);
    assert.equal(calls.some((call) => call.args[1] === "pane.focus"), false, "wrong-session pane is never focused");

    // Cold-start window that reports empty spaces briefly before hydrating still succeeds.
    let lsCalls = 0;
    const hydrating = herdrDesktopMultiplexer(fakeApp({
      ls: () => (++lsCalls < 3 ? run(JSON.stringify({ spaces: [] })) : LS()),
      "do pane.focus": OK_DO,
    }), deps(core.path));
    assert.deepEqual(await asMac(() => hydrating.raise!(TARGET)), { ok: true, outcomeUnknown: false });
    assert.equal(lsCalls, 3);

    // A window that shows other spaces first is polled until ours appears.
    let otherCalls = 0;
    const settling = herdrDesktopMultiplexer(fakeApp({
      ls: () => (++otherCalls < 3 ? wrongWindow() : LS()),
      "do pane.focus": OK_DO,
    }), deps(core.path));
    assert.deepEqual(await asMac(() => settling.raise!(TARGET)), { ok: true, outcomeUnknown: false });
    assert.equal(otherCalls, 3);
  }));

test("kill, rename, and timed-out app mutations keep outcomeUnknown and never spawn an extra ls", () =>
  withFakeCore([terminal()], async (core) => {
    const calls: AppCall[] = [];
    const timedOut: TerminalExec = async (_bin, args) => {
      calls.push({ args, env: undefined });
      return { stdout: JSON.stringify({ error: "partial" }), stderr: "herdr-app: no Herdr window", code: 1, outcomeUnknown: true, overflowed: false };
    };
    const killed = await asMac(() => herdrDesktopMultiplexer(timedOut, deps(core.path)).sessions!.kill!(SPACE));
    assert.equal(killed.ok, false);
    assert.equal(killed.outcomeUnknown, true, "timed-out space.close stays outcome-unknown");
    assert.equal(calls.length, 1, "no second herdr-app ls runs to guess why close failed");

    const overflowed: TerminalExec = async () => ({
      stdout: "", stderr: "maxBuffer exceeded", code: 1, outcomeUnknown: false, overflowed: true,
    });
    const spawned = await asMac(() => herdrDesktopMultiplexer(overflowed, deps(core.path)).sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(spawned.ok, false);
    assert.equal(spawned.outcomeUnknown, true, "overflowed space.new stays outcome-unknown");

    const closedCalls: AppCall[] = [];
    const closedMux = herdrDesktopMultiplexer(
      fakeApp({ "do space.close": CLOSED, "do space.rename": CLOSED }, closedCalls),
      deps(core.path),
    );
    const closedRename = await asMac(() => closedMux.sessions!.rename(SPACE, "new"));
    assert.equal(closedRename.ok, false);
    assert.equal(closedRename.outcomeUnknown, false);
    assert.match(closedRename.error ?? "", /not open, so its space cannot be renamed/);
    assert.equal(closedCalls.length, 1, "WINDOW_CLOSED is read from space.rename itself");
  }));

test("with the window closed, kill ends every local terminal in the space on the core", async () => {
  const terminals = [
    terminal(),
    terminal({ address: "t4", pid: 110 }),
    terminal({ address: "t5", pid: 120, labels: { "herdr.space": OTHER_SPACE } }),
    terminal({ address: "mini/t1", pid: 130 }),
  ];
  await withFakeCore(terminals, async (core) => {
    const calls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(fakeApp({ "do space.close": CLOSED }, calls), deps(core.path));
    assert.deepEqual(await asMac(() => mux.sessions!.kill!(SPACE)), { ok: true, outcomeUnknown: false });
    const killed = core.requests.filter((r) => r.method === "terminal.kill").map((r) => (r.params as { terminal: string }).terminal);
    assert.deepEqual(killed, ["t3", "t4"], "another space and another machine are left alone");
    assert.equal(calls.length, 1, "space.close is tried first and only once");
    assert.equal(await asMac(() => mux.sessions!.alive!(SPACE)), false);
  });

  await withFakeCore([terminal()], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({ "do space.close": CLOSED }), deps(core.path));
    const result = await asMac(() => mux.sessions!.kill!(SPACE));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /core busy/);
  }, { failing: ["terminal.kill"] });

  await withFakeCore([terminal()], async (core) => {
    const mux = herdrDesktopMultiplexer(fakeApp({ "do space.close": OK_DO }), deps(core.path));
    assert.deepEqual(await asMac(() => mux.sessions!.kill!(SPACE)), { ok: true, outcomeUnknown: false });
    assert.equal(core.requests.some((r) => r.method === "terminal.kill"), false, "an open window closes the space itself");
  });
});

test("connect failures outside missing or refused sockets are not classified as core stopped", async () => {
  const eaccesDeps: Partial<DesktopClientDeps> = deps("/unused.sock", {
    connect: () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); },
  });
  const probe = await asMac(() => herdrDesktopProbe(fakeApp({ status: OPEN_STATUS }), eaccesDeps));
  assert.equal(probe.core.state, "failed");
  assert.match(probe.core.state === "failed" ? probe.core.error : "", /EACCES/);
});

test("raise reports async spawn errors immediately as outcome-known failures", () =>
  withFakeCore([terminal()], async (core) => {
    let lsCalls = 0;
    const mux = herdrDesktopMultiplexer(fakeApp({
      ls: () => { lsCalls += 1; return CLOSED(); },
    }), deps(core.path, {
      spawnDetached: () => ({
        on(_event, listener) { queueMicrotask(() => listener(new Error("spawn ENOENT"))); },
        unref() {},
      }),
    }));
    const result = await asMac(() => mux.raise!(TARGET));
    assert.equal(result.ok, false);
    assert.equal(result.outcomeUnknown, false);
    assert.match(result.error ?? "", /spawn ENOENT/);
    assert.equal(lsCalls, 1, "exits immediately instead of polling until deadline");
  }));

test("herdrDesktopOpen waits for core startup after window opens and fails fast on protocol mismatch", async () => {
  await withFakeCore([], async (core) => {
    let connects = 0;
    const result = await asMac(() => herdrDesktopOpen(
      fakeApp({ status: OPEN_STATUS, ls: () => run(JSON.stringify({ spaces: [] })) }),
      deps(core.path, {
        connect: (socketPath) => {
          connects += 1;
          if (connects < 3) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return createConnection(socketPath);
        },
      }),
    ));
    assert.deepEqual(result, { ok: true, outcomeUnknown: false });
    assert.equal(connects, 4, "three tries for the core, then one read to compare it with the window");
  });

  await withFakeCore([], async (mismatch) => {
    let mismatchConnects = 0;
    const result = await asMac(() => herdrDesktopOpen(
      fakeApp({ status: OPEN_STATUS }),
      deps(mismatch.path, {
        connect: (socketPath) => {
          mismatchConnects += 1;
          return createConnection(socketPath);
        },
      }),
    ));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /protocol generation/);
    assert.equal(mismatchConnects, 1, "incompatible core is not retried");
  }, { generation: HERDR_CORE_GENERATION + 1 });

  let missingConnects = 0;
  const missing = await asMac(() => herdrDesktopOpen(
    fakeApp({ status: OPEN_STATUS }),
    deps("/nonexistent/hc.sock", {
      connect: () => {
        missingConnects += 1;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    }),
  ));
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /no herdr-core answers at .*same HC_SESSION/);
  assert.ok(missingConnects <= 17, `the wait stops after about three seconds (${missingConnects} tries)`);
});

test("spawnDetached rolls back when daemon core is stopped, skips duplicate get, checks pid 0 and splits within space", async () => {
  // Daemon core stopped while window opened a space on another core: roll back instead of leaking.
  const missing = join(tempDir("mission-hc-missing-"), "none.sock");
  const stoppedCalls: AppCall[] = [];
  const stoppedLaunch = await asMac(() => herdrDesktopMultiplexer(
    fakeApp({ "do space.new": NEW_SPACE, "do space.close": OK_DO }, stoppedCalls),
    deps(missing),
  ).sessions!.spawnDetached(LAUNCH_SPEC));
  assert.equal(stoppedLaunch.ok, false);
  assert.equal(stoppedLaunch.outcomeUnknown, false);
  assert.match(stoppedLaunch.error ?? "", /HC_SESSION/);
  assert.equal(stoppedCalls.at(-1)?.args[1], "space.close");

  // Fast launch evaluates the initial terminal.get without an immediate second poll, and splits only in the recorded space.
  await withFakeCore([terminal()], async (core) => {
    const splitCalls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(fakeApp({
      "do space.new": NEW_SPACE,
      ls: () => LS(),
      "do pane.split": () => run(JSON.stringify({ terminal: "t4" })),
    }, splitCalls), deps(core.path));
    const launched = await asMac(() => mux.sessions!.spawnDetached({ ...LAUNCH_SPEC, sidePane: true }));
    assert.deepEqual(launched, { ok: true, outcomeUnknown: false, session: SPACE });
    assert.equal(core.requests.filter((r) => r.method === "terminal.get").length, 1, "initial get answers launchStarted");
    assert.deepEqual(JSON.parse(splitCalls.at(-1)!.args[2]!), { direction: "right", pane: "p1" });
  });

  // pid: 0 is unknown, never falsely treated as foreground !== 0.
  await withFakeCore([terminal({ pid: 0 })], async (noPid) => {
    const mux = herdrDesktopMultiplexer(
      fakeApp({ "do space.new": NEW_SPACE, "do space.close": OK_DO }),
      deps(noPid.path),
    );
    const unknown = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(unknown.ok, false);
    assert.equal(unknown.outcomeUnknown, true);
  });

  // Space label changing mid-poll aborts launch and rolls back instead of reading another space's foreground pid.
  const replacedCalls: AppCall[] = [];
  let gets = 0;
  const replacedCore = await fakeHerdrSocket((request, socket) => {
    if (request.method === "hello") send(socket, helloReply(request.id));
    else if (request.method === "terminal.get") {
      gets += 1;
      const entry = gets === 1
        ? terminal({ foreground: { pid: 100, name: "zsh", cwd: "/repo" } })
        : terminal({ labels: { "herdr.space": OTHER_SPACE }, foreground: { pid: 200, name: "claude", cwd: "/repo" } });
      send(socket, { jsonrpc: "2.0", id: request.id, result: entry });
    } else {
      send(socket, { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "unknown" } });
    }
  });
  try {
    const mux = herdrDesktopMultiplexer(
      fakeApp({ "do space.new": NEW_SPACE, "do space.close": OK_DO }, replacedCalls),
      deps(replacedCore.path),
    );
    const res = await asMac(() => mux.sessions!.spawnDetached(LAUNCH_SPEC));
    assert.equal(res.ok, false);
    assert.equal(res.outcomeUnknown, false);
    assert.equal(replacedCore.connectionCount, 1);
    assert.equal(replacedCalls.at(-1)?.args[1], "space.close");
  } finally {
    await replacedCore.close();
  }

  // sidePane split refuses a colliding terminal address in another space without failing the launch.
  await withFakeCore([terminal()], async (wrongSpaceCore) => {
    const wrongSpaceCalls: AppCall[] = [];
    const mux = herdrDesktopMultiplexer(fakeApp({
      "do space.new": NEW_SPACE,
      ls: () => LS("other", OTHER_SPACE, "p9"),
      "do pane.split": () => run(JSON.stringify({ terminal: "t9" })),
    }, wrongSpaceCalls), deps(wrongSpaceCore.path));
    const launched = await asMac(() => mux.sessions!.spawnDetached({ ...LAUNCH_SPEC, sidePane: true }));
    assert.deepEqual(launched, { ok: true, outcomeUnknown: false, session: SPACE });
    assert.equal(wrongSpaceCalls.some((c) => c.args[1] === "pane.split"), false);
  });
});
