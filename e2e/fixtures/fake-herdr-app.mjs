#!/usr/bin/env node
// A disposable Herdr app for the specs that opt into it: `hc connect` (the terminal core,
// JSON-RPC on stdin) and `herdr-app` (the layout CLI), sharing one state file in the
// disposable home. It implements only the surface Mission Control uses, records every
// request, and starts each terminal as a real, short-lived process so ending it is real too.
// No real Herdr app, core or agent is reachable from here.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [role, ...args] = process.argv.slice(2);
const home = process.env.MISSION_HOME;
const statePath = join(home, "fake-herdr-app.json");
const recordPath = join(process.env.MC_E2E_RECORD_DIR, "herdr-app-requests.jsonl");

const load = () => existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, "utf8"))
  : { serial: 0, terminals: [], names: {} };
const save = (state) => writeFileSync(statePath, JSON.stringify(state));
const record = (entry) => appendFileSync(recordPath, JSON.stringify(entry) + "\n");
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const view = (terminal) => ({
  ...terminal,
  state: terminal.state === "live" && alive(terminal.pid) ? "live" : "finished",
  foreground: null,
});

function core(request) {
  const state = load();
  const p = request.params ?? {};
  const find = () => state.terminals.find((terminal) => terminal.address === p.terminal);
  switch (request.method) {
    case "server.status":
      return { result: { finished: 0, holders: [] } };
    case "terminal.list": {
      const wanted = Object.entries(p.labels ?? {});
      const terminals = state.terminals
        .map(view)
        .filter((terminal) => terminal.state === "live")
        .filter((terminal) => wanted.every(([key, value]) => terminal.labels[key] === value));
      return { result: { hidden_finished: 0, machines: [], terminals } };
    }
    case "terminal.run": {
      state.serial += 1;
      // A real process for each terminal: it outlives this request the way a core terminal
      // does, and ends on its own so a spec that never cleans up leaks nothing.
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
        cwd: p.cwd,
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      const terminal = {
        address: "t" + state.serial,
        pid: child.pid,
        cwd: p.cwd,
        argv: p.argv ?? ["/bin/sh"],
        state: "live",
        exit_code: null,
        labels: p.labels ?? {},
      };
      state.terminals.push(terminal);
      save(state);
      return { result: view(terminal) };
    }
    case "terminal.get": {
      const terminal = find();
      return terminal ? { result: view(terminal) } : notFound(p.terminal);
    }
    case "terminal.read":
      return find() ? { result: { text: "fake Herdr app terminal", complete: true, how: "screen" } } : notFound(p.terminal);
    case "terminal.send":
    case "terminal.keys":
      return find() ? { result: { turn: 0, status: null } } : notFound(p.terminal);
    case "terminal.kill": {
      const terminal = find();
      if (!terminal) return notFound(p.terminal);
      try {
        process.kill(terminal.pid, "SIGTERM");
      } catch {
        // Already gone, which is what ending it asked for.
      }
      terminal.state = "finished";
      save(state);
      return { result: view(terminal) };
    }
    default:
      return { error: { code: -32601, message: "unknown method " + request.method } };
  }
}

function notFound(address) {
  return { error: { code: -32000, message: `no terminal "${address}"`, data: { kind: "not_found" } } };
}

function layout(state) {
  const spaces = new Map();
  for (const terminal of state.terminals.map(view)) {
    const space = terminal.labels["herdr.space"];
    const tab = terminal.labels["herdr.tab"];
    if (!space || !tab || terminal.state !== "live") continue;
    if (!spaces.has(space)) spaces.set(space, { id: space, name: state.names[space] ?? "repo", machine: null, active: false, tabs: [] });
    const tabs = spaces.get(space).tabs;
    let entry = tabs.find((candidate) => candidate.id === tab);
    if (!entry) {
      entry = { id: tab, name: state.names[tab] ?? String(tabs.length + 1), active: false, settled: false, terminals: [] };
      tabs.push(entry);
    }
    entry.terminals.push({ terminal: terminal.address, pane: "p" + terminal.address, status: "idle", app: null, name: null, sub_agents: [] });
  }
  return { spaces: [...spaces.values()] };
}

function app(argv) {
  const state = load();
  record({ app: argv });
  if (argv[0] === "ls") return { out: layout(state) };
  if (argv[0] === "status") return { out: { space: null, tab: null, focused_pane: null, agent: null } };
  if (argv[0] !== "do") return { out: { error: "unknown command" }, code: 1 };
  const named = {};
  for (let i = 2; i < argv.length; i += 2) named[argv[i].replace(/^--/, "")] = argv[i + 1];
  if (argv[1] === "space.rename" || argv[1] === "tab.rename") {
    state.names[named.id] = named.name;
    save(state);
  }
  return { out: { ok: true } };
}

if (role === "core" && args[0] === "connect") {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
  });
  process.stdin.on("end", () => {
    for (const line of input.split("\n").filter(Boolean)) {
      const request = JSON.parse(line);
      record({ core: request.method, params: request.params });
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...core(request) }) + "\n");
    }
  });
} else if (role === "app") {
  const { out, code = 0 } = app(args);
  process.stdout.write(JSON.stringify(out) + "\n");
  process.exit(code);
} else {
  process.exit(0);
}
