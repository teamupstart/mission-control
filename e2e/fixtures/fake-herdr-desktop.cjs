#!/usr/bin/env node
/**
 * Stand-in Herdr Desktop for the E2E suite: one script, installed under two names.
 *
 *   fake-herdr-app  the window CLI the daemon execs (`ls`, `status`, `do <command> <json>`, or
 *                   bare to open the window).
 *   fake-hc         `fake-hc serve <socket> <parent pid>` is the herdr-core the fixture starts.
 *
 * The core owns every fact: whether the window is open, the spaces and the terminals. The CLI
 * holds none; it forwards its argv to the core over the same socket as a private `fake.app`
 * method and prints the answer, so the window and the core can never disagree. The core records
 * every request and every app call to `herdr-desktop.jsonl` in the record directory.
 *
 * Both refuse to run unless the socket lives under MISSION_HOME, so a stray environment can
 * never reach a Herdr Desktop installed on the machine running the suite.
 */
const { appendFileSync, rmSync } = require("node:fs");
const { createConnection, createServer } = require("node:net");
const { basename, join, resolve, sep } = require("node:path");
const { randomBytes } = require("node:crypto");

const GENERATION = 1;
const CLOSED = "herdr-app: no Herdr window is open";

const socketPath = process.argv[2] === "serve" ? process.argv[3] : process.env.HC_SOCKET;
const home = process.env.MISSION_HOME;
if (!socketPath || !home || !resolve(socketPath).startsWith(resolve(home) + sep)) {
  process.stderr.write("fake herdr desktop refuses a socket outside MISSION_HOME\n");
  process.exit(2);
}

if (basename(process.argv[1]) === "fake-hc") {
  if (process.argv[2] === "serve") serve(socketPath, Number(process.argv[4]));
  else process.exit(0);
} else {
  runApp(socketPath, process.argv.slice(2));
}

function serve(socket, parentPid) {
  const recordPath = join(process.env.MC_E2E_RECORD_DIR, "herdr-desktop.jsonl");
  const record = (entry) => appendFileSync(recordPath, JSON.stringify(entry) + "\n");
  let windowOpen = process.env.MC_E2E_HERDR_DESKTOP_WINDOW !== "closed";
  let serial = 0;
  const terminals = [];
  const spaces = new Map();

  const live = (space) => space.terminals.some((address) => terminals.find((t) => t.address === address)?.state === "live");
  const fail = (code, stderr) => ({ code, stdout: "", stderr });
  const done = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  const refuse = (error) => ({ code: 1, stdout: JSON.stringify({ error }), stderr: "" });

  function newSpace(p) {
    serial += 1;
    const id = "sp" + randomBytes(8).toString("hex");
    const address = "t" + serial;
    const pid = 910000 + serial * 2;
    // The foreground pid differs from the root pid, which is how a launch is seen to have started.
    terminals.push({
      address, pid, state: "live", cwd: p.folder,
      labels: { "herdr.space": id, "herdr.tab": "main", where: p.name + " / main" },
      foreground: { pid: pid + 1, name: String(p.argv?.[0] ?? "zsh").split("/").pop(), cwd: p.folder },
    });
    spaces.set(id, { id, name: p.name, tab: "tb" + serial, pane: "p" + serial, terminals: [address] });
    return done({ space: id, tab: "tb" + serial, terminal: address });
  }

  function app(argv) {
    if (argv.length === 0) {
      windowOpen = true;
      return done({ open: true });
    }
    if (argv[0] === "status") return windowOpen ? done({ open: true }) : fail(1, CLOSED);
    if (argv[0] === "ls") {
      if (!windowOpen) return fail(1, CLOSED);
      return done({
        spaces: [...spaces.values()].filter(live).map((space) => ({
          id: space.id,
          name: space.name,
          tabs: [{ id: space.tab, name: "main", terminals: space.terminals.map((terminal) => ({ terminal, pane: space.pane })) }],
        })),
      });
    }
    if (argv[0] !== "do") return fail(2, "fake herdr-app does not implement " + argv[0]);
    if (!windowOpen) return fail(1, CLOSED);
    const p = JSON.parse(argv[2] || "{}");
    switch (argv[1]) {
      case "space.new":
        return newSpace(p);
      case "space.close": {
        const space = spaces.get(p.id);
        if (!space) return refuse("no such space " + p.id);
        for (const terminal of terminals) if (space.terminals.includes(terminal.address)) terminal.state = "finished";
        spaces.delete(p.id);
        return done({ ok: true });
      }
      case "space.rename": {
        const space = spaces.get(p.id);
        if (!space) return refuse("no such space " + p.id);
        space.name = p.name;
        return done({ ok: true });
      }
      case "pane.focus":
        return done({ ok: true });
      case "app.quit":
        windowOpen = false;
        return done({ ok: true });
      default:
        return fail(2, "fake herdr-app does not implement do " + argv[1]);
    }
  }

  const rpcError = (id, message, kind) => ({ jsonrpc: "2.0", id, error: { code: -32000, message, data: kind ? { kind } : null } });

  function core(request) {
    const { id, method } = request;
    const p = request.params || {};
    const found = () => terminals.find((t) => t.address === p.terminal);
    switch (method) {
      case "hello":
        return p.generation === GENERATION
          ? { jsonrpc: "2.0", id, result: { generation: GENERATION, version: "0.1.23", core: { id: "fake-core" } } }
          : rpcError(id, "unsupported generation", "unsupported");
      case "terminal.list": {
        const wanted = Object.entries(p.labels || {});
        return { jsonrpc: "2.0", id, result: { terminals: terminals.filter((t) => wanted.every(([k, v]) => t.labels[k] === v)) } };
      }
      case "terminal.get":
        return found() ? { jsonrpc: "2.0", id, result: found() } : rpcError(id, "no such terminal", "not_found");
      case "terminal.read":
        return found() ? { jsonrpc: "2.0", id, result: { text: "fake herdr desktop screen" } } : rpcError(id, "no such terminal", "not_found");
      case "terminal.keys":
        return found() ? { jsonrpc: "2.0", id, result: { turn: 1 } } : rpcError(id, "no such terminal", "not_found");
      case "terminal.send":
        return found() ? { jsonrpc: "2.0", id, result: { turn: 1, started: true } } : rpcError(id, "no such terminal", "not_found");
      case "terminal.kill": {
        const terminal = found();
        if (!terminal) return rpcError(id, "no such terminal", "not_found");
        terminal.state = "finished";
        return { jsonrpc: "2.0", id, result: terminal };
      }
      case "fake.app": {
        const outcome = app(p.argv);
        record({ source: "app", argv: p.argv, code: outcome.code });
        return { jsonrpc: "2.0", id, result: outcome };
      }
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method " + method } };
    }
  }

  rmSync(socket, { force: true });
  const server = createServer((connection) => {
    let buffer = "";
    connection.on("error", () => {});
    connection.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line) continue;
        const request = JSON.parse(line);
        if (request.method !== "fake.app") record({ source: "core", method: request.method, params: request.params || {} });
        connection.write(JSON.stringify(core(request)) + "\n");
      }
    });
  });
  const leave = () => {
    server.close();
    rmSync(socket, { force: true });
    process.exit(0);
  };
  process.on("SIGTERM", leave);
  process.on("SIGINT", leave);
  // A test worker that dies without stopping the fixture must not leave this behind.
  setInterval(() => {
    try { process.kill(parentPid, 0); } catch { leave(); }
  }, 200).unref();
  server.listen(socket);
}

function runApp(socket, argv) {
  const connection = createConnection(socket);
  const timer = setTimeout(() => {
    process.stderr.write("fake herdr-app: core did not answer\n");
    process.exit(1);
  }, 8000);
  let buffer = "";
  connection.on("error", (error) => {
    process.stderr.write("fake herdr-app: " + error.message + "\n");
    process.exit(1);
  });
  connection.on("connect", () => {
    connection.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "fake.app", params: { argv } }) + "\n");
  });
  connection.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    if (!buffer.includes("\n")) return;
    clearTimeout(timer);
    const { result } = JSON.parse(buffer.split("\n")[0]);
    if (result.stdout) process.stdout.write(result.stdout + "\n");
    if (result.stderr) process.stderr.write(result.stderr + "\n");
    process.exit(result.code);
  });
}
