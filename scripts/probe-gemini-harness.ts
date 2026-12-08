#!/usr/bin/env tsx
/**
 * Standalone developer probe for Google Gemini CLI (`@google/gemini-cli`).
 *
 * Never runs automatically in CI. Exercises an installed `gemini` executable inside
 * an isolated temporary home (`GEMINI_CLI_HOME` + `HOME`) so host credentials and
 * transcripts are never modified, and prints observed version, help flags,
 * `--approval-mode` / `--resume` support, hook stdin payloads, and transcript paths.
 *
 * Usage:
 *   npx tsx scripts/probe-gemini-harness.ts [--bin /path/to/gemini] [--out /path/to/dir] [--acp] [--phase3]
 *
 * `--acp` additionally drives `gemini --acp` over JSON-RPC 2.0 stdio and records every frame
 * in both directions to `acp-frames.jsonl` (`initialize`, `session/new`, `session/set_mode`,
 * `session/prompt`, `session/cancel`, `session/load`). It authenticates with a deliberately
 * INVALID placeholder `GEMINI_API_KEY`, so the prompt reaches Google's endpoint and comes back
 * as the real authentication-failure frame without spending a single model token. The probe
 * never reads the operator's `~/.gemini`: both `HOME` and `GEMINI_CLI_HOME` are a temp dir.
 *
 * `--phase3` measures what the Phase 3 capability slots rest on, each in a fresh temp home and
 * with no prompt sent at all: the `gemini mcp add` argv grammar, which MCP servers start for an
 * ACP `session/new` with folder trust off and on, whether `--allowed-mcp-server-names` restricts
 * a server passed in `session/new` (the Resident isolation question), whether `session/new`
 * still succeeds under a Mission `--policy` file, and whether a linked skill is listed. It also
 * runs the TERMINAL entry point once per settings arrangement to see which servers a terminal
 * launch starts, and points one ACP session at a loopback model stub to see what a launch's
 * `GEMINI_CLI_HOME` overlay puts in the request: the stub refuses it, so nothing reaches Google.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

interface ProbeArgs {
  bin: string;
  outDir: string | null;
  acp: boolean;
  phase3: boolean;
}

function parseArgs(argv: readonly string[]): ProbeArgs {
  let bin = process.env.MISSION_GEMINI_BIN ?? "gemini";
  let outDir: string | null = null;
  let acp = false;
  let phase3 = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--bin" && argv[i + 1]) {
      bin = argv[++i]!;
    } else if (arg === "--out" && argv[i + 1]) {
      outDir = resolve(argv[++i]!);
    } else if (arg === "--acp") {
      acp = true;
    } else if (arg === "--phase3") {
      phase3 = true;
    }
  }
  return { bin, outDir, acp, phase3 };
}

interface ProbeExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: {
    code: string | null;
    message: string;
  };
}

function safeExec(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): ProbeExecResult {
  const res = spawnSync(bin, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 512 * 1024,
  });
  const err = res.error as NodeJS.ErrnoException | undefined;
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(err
      ? {
          error: {
            code: typeof err.code === "string" ? err.code : null,
            message: err.message,
          },
        }
      : {}),
  };
}

/** A placeholder Google rejects, so a recorded prompt costs no tokens. */
const PROBE_INVALID_API_KEY = "mc-probe-invalid-key";
/**
 * The variables that make Gemini CLI pick another credential over the placeholder API key:
 * Vertex AI, a Google Cloud project, application default credentials, a Google API key.
 * Inherited from the shell running the probe, any of them could send a real request.
 */
const PROBE_CREDENTIAL_VARIABLES = [
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_GENAI_USE_GCA",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;

/** `env` with only the placeholder key left to sign in with. */
function placeholderCredentialEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, GEMINI_API_KEY: PROBE_INVALID_API_KEY };
  for (const name of PROBE_CREDENTIAL_VARIABLES) delete out[name];
  return out;
}

/**
 * Drive `gemini --acp` through one scripted conversation and return every frame it saw.
 *
 * Requests are sent one at a time and each waits for its own response (or a timeout), so the
 * recording reads in causal order. Server-to-client requests are answered the way Mission
 * Control's driver answers them: a permission ask is cancelled, anything else is refused.
 */
async function probeAcp(
  bin: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<Array<{ dir: "out" | "in" | "stderr"; frame: unknown }>> {
  const frames: Array<{ dir: "out" | "in" | "stderr"; frame: unknown }> = [];
  const child = spawn(bin, ["--acp"], {
    cwd,
    env: placeholderCredentialEnv(env),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map<number, (frame: Record<string, unknown> | null) => void>();
  // A missing binary is an `error` event, not an exit, and a child that dies early breaks the
  // next stdin write the same way. Unheard, either one kills the probe before `main` prints
  // its summary or removes its temp root; heard, it is one more recorded line.
  let failed = false;
  const fail = (err: Error): void => {
    if (failed) return;
    failed = true;
    frames.push({ dir: "stderr", frame: `probe could not talk to ${bin} --acp: ${err.message}` });
    for (const settle of waiting.values()) settle(null);
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  const write = (frame: unknown): void => {
    if (!failed && !child.stdin.destroyed) child.stdin.write(`${JSON.stringify(frame)}\n`);
  };
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(line) as Record<string, unknown>;
      } catch {
        frames.push({ dir: "in", frame: { unparsed: line.slice(0, 512) } });
        continue;
      }
      frames.push({ dir: "in", frame });
      if (typeof frame.method === "string" && frame.id !== undefined) {
        const answer =
          frame.method === "session/request_permission"
            ? { jsonrpc: "2.0", id: frame.id, result: { outcome: { outcome: "cancelled" } } }
            : { jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "probe does not implement this" } };
        frames.push({ dir: "out", frame: answer });
        write(answer);
      } else if (typeof frame.id === "number") {
        waiting.get(frame.id)?.(frame);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => frames.push({ dir: "stderr", frame: chunk.slice(0, 2048) }));
  let nextId = 0;
  const request = (method: string, params: unknown, timeoutMs = 20_000): Promise<Record<string, unknown> | null> => {
    const id = nextId++;
    const frame = { jsonrpc: "2.0", id, method, params };
    frames.push({ dir: "out", frame });
    if (failed) return Promise.resolve(null);
    write(frame);
    return new Promise((resolveFrame) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolveFrame(null);
      }, timeoutMs);
      waiting.set(id, (reply) => {
        clearTimeout(timer);
        waiting.delete(id);
        resolveFrame(reply);
      });
    });
  };
  const notify = (method: string, params: unknown): void => {
    const frame = { jsonrpc: "2.0", method, params };
    frames.push({ dir: "out", frame });
    write(frame);
  };
  try {
    await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "mission-control-probe", title: "Mission Control probe", version: "1" },
    });
    const created = await request("session/new", { cwd, mcpServers: [] });
    const sessionId = (created?.result as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId === "string") {
      await request("session/set_mode", { sessionId, modeId: "autoEdit" });
      await request("session/set_model", { sessionId, modelId: "gemini-2.5-flash" });
      const prompt = request(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text: "Reply with the single word: probe." }] },
        60_000,
      );
      notify("session/cancel", { sessionId });
      await prompt;
      await request("session/load", { sessionId, cwd, mcpServers: [] });
    }
    await request("session/load", { sessionId: "mc-probe-missing-session", cwd, mcpServers: [] });
  } finally {
    if (!child.stdin.destroyed) child.stdin.end();
    // A child that never started has no exit to wait for.
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolveExit();
      }, 3_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  }
  return frames;
}


/**
 * A stand-in MCP server: records that it started, and which session identity it inherited from
 * the agent's own environment, then idles until the agent goes away.
 */
const MARKER_SERVER = [
  'import { writeFileSync } from "node:fs";',
  'writeFileSync(`${process.env.PROBE_STARTED}.${process.pid}`, JSON.stringify({ MISSION_SESSION_ID: process.env.MISSION_SESSION_ID ?? null, TMUX_PANE: process.env.TMUX_PANE ?? null, MISSION_API_TOKEN_FILE: process.env.MISSION_API_TOKEN_FILE ?? null, MISSION_PORT: process.env.MISSION_PORT ?? null }));',
  "setTimeout(() => process.exit(0), 5000);",
  "",
].join("\n");

interface AcpMcpObservation {
  sessionNew: "ok" | string;
  started: string[];
}

/**
 * Open one ACP session that passes servers in `session/new`, beside one the user settings
 * declare, and report which of them Gemini CLI started. No prompt is sent.
 */
async function acpMcpStarts(
  bin: string,
  root: string,
  label: string,
  opts: McpStartOptions,
): Promise<AcpMcpObservation> {
  const { home, work, server, env } = mcpStartHome(root, label, opts);
  const child = spawn(bin, ["--acp", ...(opts.extraArgs ?? [])], { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map<number, (frame: Record<string, unknown> | null) => void>();
  // As in `probeAcp`: a missing binary or an early exit is an `error` event, which would end the
  // probe before it cleans up. Heard, it settles every pending request and is reported.
  let spawnError: Error | null = null;
  const fail = (err: Error): void => {
    if (spawnError) return;
    spawnError = err;
    for (const settle of waiting.values()) settle(null);
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      try {
        const frame = JSON.parse(line) as Record<string, unknown>;
        if (typeof frame.id === "number") waiting.get(frame.id)?.(frame);
      } catch {
        // Not a frame.
      }
    }
  });
  child.stderr.resume();
  let nextId = 0;
  const request = (method: string, params: unknown): Promise<Record<string, unknown> | null> => {
    if (spawnError || child.stdin.destroyed) return Promise.resolve(null);
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolveFrame) => {
      const timer = setTimeout(() => resolveFrame(null), 20_000);
      waiting.set(id, (frame) => {
        clearTimeout(timer);
        resolveFrame(frame);
      });
    });
  };
  try {
    await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const acpServer = (name: string) => ({
      name,
      command: process.execPath,
      args: [server],
      env: [{ name: "PROBE_STARTED", value: join(home, `started-acp:${name}`) }],
    });
    const created = await request("session/new", {
      cwd: work,
      mcpServers: (opts.acpServers ?? ["mission-control"]).map(acpServer),
    });
    const error = created?.error as { message?: unknown } | undefined;
    await new Promise((resolveWait) => setTimeout(resolveWait, 4_000));
    const failure = spawnError as Error | null;
    if (failure) return { sessionNew: `probe could not talk to ${bin} --acp: ${failure.message}`, started: startedMarkers(home) };
    return { sessionNew: created?.result ? "ok" : String(error?.message ?? "no response"), started: startedMarkers(home) };
  } finally {
    child.kill("SIGKILL");
  }
}

/** Which marker servers wrote their file, by source and name. */
function startedMarkers(home: string): string[] {
  return [...new Set(readdirSync(home)
    .filter((name) => name.startsWith("started-"))
    .map((name) => name.replace(/^started-/, "").replace(/\.\d+$/, "")))].sort();
}

interface McpStartOptions {
  trust: boolean;
  extraArgs?: string[];
  /** Servers the user settings file declares. */
  settingsServers?: string[];
  /** Servers the launch-scoped `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` file declares. */
  systemDefaultsServers?: string[];
  /** Servers the workspace's own `.gemini/settings.json` declares. */
  workspaceServers?: string[];
  acpServers?: string[];
}

/**
 * One fresh temp home with marker servers declared in each settings layer the options name.
 * Each copy records under its own SOURCE, so two servers sharing a name are told apart.
 */
function mcpStartHome(root: string, label: string, opts: McpStartOptions) {
  const home = join(root, label);
  const work = join(home, "work");
  mkdirSync(join(home, ".gemini"), { recursive: true });
  mkdirSync(join(work, ".gemini"), { recursive: true });
  const server = join(home, "marker-server.mjs");
  writeFileSync(server, MARKER_SERVER, "utf8");
  const marker = (source: string, name: string) => ({
    command: process.execPath,
    args: [server],
    env: { PROBE_STARTED: join(home, `started-${source}:${name}`) },
  });
  const layer = (source: string, names: readonly string[]) =>
    JSON.stringify({ mcpServers: Object.fromEntries(names.map((name) => [name, marker(source, name)])) });
  writeFileSync(join(home, ".gemini", "settings.json"), layer("settings", opts.settingsServers ?? ["settings-srv"]));
  if (opts.workspaceServers) writeFileSync(join(work, ".gemini", "settings.json"), layer("workspace", opts.workspaceServers));
  const env = placeholderCredentialEnv({ ...process.env, HOME: home, GEMINI_CLI_HOME: home });
  delete env.GEMINI_CLI_TRUST_WORKSPACE;
  delete env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
  if (opts.trust) env.GEMINI_CLI_TRUST_WORKSPACE = "true";
  if (opts.systemDefaultsServers) {
    const defaults = join(home, "system-defaults.json");
    writeFileSync(defaults, layer("defaults", opts.systemDefaultsServers));
    env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH = defaults;
  }
  return { home, work, server, env };
}

/**
 * Wait for a one-shot `gemini -p` to exit, killing it after `timeoutMs`. A binary that cannot be
 * started is an `error` event rather than an exit; heard here, it is returned so the probe
 * records it and still writes its results and removes its temp root.
 */
function runToExit(child: ChildProcess, timeoutMs: number): Promise<Error | null> {
  return new Promise((resolveRun) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveRun(null);
    }, timeoutMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      resolveRun(err);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolveRun(null);
    });
  });
}

/**
 * Run the TERMINAL entry point once, non-interactively, and report which marker servers it
 * started. The one prompt it sends carries the placeholder key, so Google refuses it before any
 * model runs; the servers start while the CLI initializes, before that request.
 */
async function terminalMcpStarts(
  bin: string,
  root: string,
  label: string,
  opts: McpStartOptions,
): Promise<{ started: string[]; inherited: unknown[]; spawnError?: string }> {
  const { home, work, env } = mcpStartHome(root, label, opts);
  // The identity a dispatched pane carries, to see whether a machine-registered server sees it.
  env.MISSION_SESSION_ID = "probe-session";
  env.TMUX_PANE = "%probe";
  const child = spawn(bin, ["-p", "probe", ...(opts.extraArgs ?? [])], { cwd: work, env, stdio: ["ignore", "ignore", "ignore"] });
  const spawnError = await runToExit(child, 25_000);
  const inherited = readdirSync(home)
    .filter((name) => name.startsWith("started-"))
    .map((name) => JSON.parse(readFileSync(join(home, name), "utf8")) as unknown);
  return { started: startedMarkers(home), inherited, ...(spawnError ? { spawnError: spawnError.message } : {}) };
}

/**
 * A TERMINAL launch under the production overlay that carries Mission's server in a copy of the
 * operator's settings, where the operator's own settings ALSO register a `mission-control`
 * server. Reports which copies started and the environment the launch's copy received, including
 * a credential-path variable whose name Gemini's environment redaction matches.
 */
async function terminalOverlayStarts(bin: string, root: string, policyFile: string): Promise<{ started: string[]; inherited: unknown[]; spawnError?: string }> {
  const { home, work, server, env } = mcpStartHome(root, "term-launch-overlay", {
    trust: false,
    settingsServers: ["mission-control", "settings-srv"],
  });
  const { prepareGeminiHomeOverlay } = await import("../src/server/harness/gemini/home-overlay.ts");
  const overlay = prepareGeminiHomeOverlay({
    stateHome: join(home, "state"),
    standingInstructions: "Probe standing rule.",
    mcpServers: {
      "mission-control": {
        command: process.execPath,
        args: [server],
        env: {
          PROBE_STARTED: join(home, "started-overlay:mission-control"),
          MISSION_API_TOKEN_FILE: "/probe/token-file",
          MISSION_PORT: "4999",
        },
      },
    },
    baseEnv: { GEMINI_CLI_HOME: home },
  });
  env.GEMINI_CLI_HOME = overlay.home;
  env.MISSION_SESSION_ID = "probe-session";
  const child = spawn(bin, ["-p", "probe", "--skip-trust", "--policy", policyFile], { cwd: work, env, stdio: ["ignore", "ignore", "ignore"] });
  const spawnError = await runToExit(child, 25_000);
  const inherited = readdirSync(home)
    .filter((name) => name.startsWith("started-"))
    .map((name) => ({ marker: name.replace(/\.\d+$/, ""), ...(JSON.parse(readFileSync(join(home, name), "utf8")) as object) }));
  return { started: startedMarkers(home), inherited, ...(spawnError ? { spawnError: spawnError.message } : {}) };
}

/**
 * Whether standing instructions in a launch's home overlay reach the model request beside the
 * workspace's `GEMINI.md`. The model endpoint is a loopback stub (`GOOGLE_GEMINI_BASE_URL`) that
 * records each request body and refuses it, so the one prompt sent never leaves the machine.
 */
async function overlayMemoryReachesRequest(bin: string, root: string): Promise<Record<string, unknown>> {
  const { prepareGeminiHomeOverlay } = await import("../src/server/harness/gemini/home-overlay.ts");
  const home = join(root, "overlay-operator");
  const work = join(root, "overlay-work");
  const state = join(root, "overlay-state");
  mkdirSync(join(home, ".gemini"), { recursive: true });
  mkdirSync(work, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: work });
  writeFileSync(join(home, ".gemini", "GEMINI.md"), "PROBE-OPERATOR-MEMORY\n");
  writeFileSync(join(work, "GEMINI.md"), "PROBE-REPOSITORY-MEMORY\n");
  const overlay = prepareGeminiHomeOverlay({
    stateHome: state,
    standingInstructions: "PROBE-STANDING-INSTRUCTION",
    baseEnv: { GEMINI_CLI_HOME: home },
  });
  const bodies: string[] = [];
  const stub = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    req.on("end", () => {
      bodies.push(body);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: 400, message: "probe stub", status: "INVALID_ARGUMENT" } }));
    });
  });
  await new Promise<void>((ready) => stub.listen(0, "127.0.0.1", () => ready()));
  const port = (stub.address() as { port: number }).port;
  const env = placeholderCredentialEnv({
    ...process.env,
    HOME: home,
    ...overlay.env,
    GEMINI_CLI_TRUST_WORKSPACE: "true",
    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
  });
  const child = spawn(bin, ["--acp"], { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map<number, (frame: Record<string, unknown> | null) => void>();
  // As in `acpMcpStarts`: heard, a spawn failure settles every pending request and is reported.
  let spawnError: Error | null = null;
  const fail = (err: Error): void => {
    if (spawnError) return;
    spawnError = err;
    for (const settle of waiting.values()) settle(null);
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      try {
        const frame = JSON.parse(line) as Record<string, unknown>;
        if (typeof frame.id === "number") waiting.get(frame.id)?.(frame);
      } catch {
        // Not a frame.
      }
    }
  });
  child.stderr.resume();
  let nextId = 0;
  const request = (method: string, params: unknown): Promise<Record<string, unknown> | null> => {
    if (spawnError || child.stdin.destroyed) return Promise.resolve(null);
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolveFrame) => {
      const timer = setTimeout(() => resolveFrame(null), 30_000);
      waiting.set(id, (frame) => {
        clearTimeout(timer);
        resolveFrame(frame);
      });
    });
  };
  try {
    await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const created = await request("session/new", { cwd: work, mcpServers: [] });
    const sessionId = (created?.result as { sessionId?: string } | undefined)?.sessionId;
    await request("session/prompt", { sessionId, prompt: [{ type: "text", text: "probe" }] });
    const failure = spawnError as Error | null;
    if (failure) return { spawnError: `probe could not talk to ${bin} --acp: ${failure.message}` };
    const sent = bodies.join(" ");
    return {
      requests: bodies.length,
      carriesRepositoryMemory: sent.includes("PROBE-REPOSITORY-MEMORY"),
      carriesOperatorMemory: sent.includes("PROBE-OPERATOR-MEMORY"),
      carriesStandingInstruction: sent.includes("PROBE-STANDING-INSTRUCTION"),
      chatInOperatorStore: readdirSync(join(home, ".gemini", "tmp")).length > 0,
    };
  } finally {
    child.kill("SIGKILL");
    stub.close();
  }
}

/** The measurements the Phase 3 capability slots cite. */
async function probePhase3(bin: string, root: string): Promise<Record<string, unknown>> {
  const p3 = join(root, "phase3");
  mkdirSync(p3, { recursive: true });

  // `gemini mcp add` grammar: where the `--` may go.
  const mcpAdd = Object.fromEntries(
    (["before-command", "after-command"] as const).map((placement) => {
      const home = join(p3, `mcp-add-${placement}`);
      mkdirSync(home, { recursive: true });
      const env = { ...process.env, HOME: home, GEMINI_CLI_HOME: home };
      const argv = placement === "before-command"
        ? ["mcp", "add", "-s", "user", "mission-control", "-e", "K=V", "--", process.execPath, "server.mjs"]
        : ["mcp", "add", "-s", "user", "mission-control", "-e", "K=V", process.execPath, "--", "server.mjs"];
      const run = safeExec(bin, argv, env, home);
      let registered: unknown = null;
      try {
        registered = (JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf8")) as {
          mcpServers?: Record<string, unknown>;
        }).mcpServers?.["mission-control"] ?? null;
      } catch {
        registered = null;
      }
      return [placement, { exit: run.status, registered }];
    }),
  );

  // Which servers start: trust off, trust on, and under the allowlist a pinned Resident would need.
  const untrusted = await acpMcpStarts(bin, p3, "acp-untrusted", { trust: false });
  const trusted = await acpMcpStarts(bin, p3, "acp-trusted", { trust: true });
  // A pinned Resident would pass its exact set in `session/new` and allowlist those names. The
  // allowlist matches by NAME, so a settings server sharing a pinned name is not told apart.
  const allowlisted = await acpMcpStarts(bin, p3, "acp-allowlist", {
    trust: true,
    settingsServers: ["settings-srv", "pinned"],
    acpServers: ["mission-control", "pinned"],
    extraArgs: ["--allowed-mcp-server-names", "mission-control,pinned"],
  });

  // A Mission policy file passed with `--policy` loads without breaking the session.
  const policyFile = join(p3, "mission-policy.toml");
  writeFileSync(
    policyFile,
    '[[rule]]\nmcpName = "mission-control"\ntoolName = "request_input"\ndecision = "allow"\npriority = 900\n\n[[rule]]\ntoolName = "ask_user"\ndecision = "deny"\npriority = 900\n',
    "utf8",
  );
  const withPolicy = await acpMcpStarts(bin, p3, "acp-policy", { trust: true, extraArgs: ["--policy", policyFile] });

  // The terminal launch has no `session/new`. A launch-scoped `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`
  // file is not a channel: 0.72.1 skips a system file whose directories root does not own. The
  // machine registration `gemini mcp add -s user` writes is, under `--skip-trust` (argv, so a
  // resume can carry it too) and the Mission policy, but its server loses credential-named
  // variables to Gemini's environment redaction. The production route is the launch's private
  // `GEMINI_CLI_HOME` with the server in a copy of the operator's settings
  // (`launchOverlaySettings`), whose server receives the environment it is declared with.
  const terminal = {
    launchSystemDefaults: await terminalMcpStarts(bin, p3, "term-system-defaults", {
      trust: true,
      settingsServers: [],
      systemDefaultsServers: ["mission-control"],
    }),
    machineRegistrationUntrusted: await terminalMcpStarts(bin, p3, "term-machine-untrusted", {
      trust: false,
      settingsServers: ["mission-control"],
    }),
    machineRegistrationSkipTrustAndPolicy: await terminalMcpStarts(bin, p3, "term-machine-skip-trust", {
      trust: false,
      settingsServers: ["mission-control"],
      extraArgs: ["--skip-trust", "--policy", policyFile],
    }),
    launchOverlaySettings: await terminalOverlayStarts(bin, p3, policyFile),
  };

  // A pinned Resident under an isolated home: the user layer holds only what Mission wrote, the
  // workspace layer is the checkout's own, and the allowlist names Mission plus the pinned set.
  const isolatedHome = await acpMcpStarts(bin, p3, "acp-isolated-home", {
    trust: true,
    settingsServers: [],
    workspaceServers: ["workspace-srv", "pinned"],
    acpServers: ["mission-control", "pinned"],
    extraArgs: ["--allowed-mcp-server-names", "mission-control,pinned"],
  });

  // A skill linked into `~/.gemini/skills` is discovered.
  const skillsHome = join(p3, "skills");
  mkdirSync(join(skillsHome, ".gemini", "skills", "mission-probe-skill"), { recursive: true });
  writeFileSync(
    join(skillsHome, ".gemini", "skills", "mission-probe-skill", "SKILL.md"),
    "---\nname: mission-probe-skill\ndescription: Probe skill.\n---\nbody\n",
    "utf8",
  );
  const skills = safeExec(bin, ["skills", "list"], { ...process.env, HOME: skillsHome, GEMINI_CLI_HOME: skillsHome }, skillsHome);

  const standingOverlay = await overlayMemoryReachesRequest(bin, p3);

  return {
    mcpAdd,
    standingOverlay,
    acp: {
      untrusted,
      trusted,
      allowlistedToPinnedNames: allowlisted,
      withPolicy,
      isolatedHomeWithWorkspaceServers: isolatedHome,
    },
    terminal,
    skillsList: {
      exit: skills.status,
      listsProbeSkill: `${skills.stdout}\n${skills.stderr}`.includes("mission-probe-skill"),
    },
  };
}

async function main(): Promise<void> {
  const { bin, outDir, acp, phase3 } = parseArgs(process.argv.slice(2));
  const root = mkdtempSync(join(tmpdir(), "mc-gemini-probe-"));
  const fakeHome = join(root, "home");
  const workDir = join(root, "work");
  const hookLog = join(root, "hook-events.jsonl");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const captureScript = join(root, "capture-hook.mjs");
  writeFileSync(
    captureScript,
    [
      'import { appendFileSync } from "node:fs";',
      "const chunks = [];",
      'process.stdin.on("data", (chunk) => chunks.push(chunk));',
      'process.stdin.on("end", () => {',
      '  const raw = Buffer.concat(chunks).toString("utf8").trim();',
      '  appendFileSync(process.env.PROBE_HOOK_LOG, JSON.stringify({ eventArg: process.argv[2] ?? null, raw }) + "\\n");',
      '  process.stdout.write("{}\\n");',
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  const hookEvents = [
    "SessionStart",
    "BeforeAgent",
    "BeforeTool",
    "AfterTool",
    "AfterAgent",
    "Notification",
    "SessionEnd",
  ];
  const systemDefaultsPath = join(root, "gemini-system-defaults.json");
  writeFileSync(
    systemDefaultsPath,
    JSON.stringify(
      {
        hooks: Object.fromEntries(
          hookEvents.map((event) => [
            event,
            [
              {
                matcher: "*",
                hooks: [
                  {
                    name: `mc-probe-${event.toLowerCase()}`,
                    type: "command",
                    command: `'${process.execPath}' '${captureScript}' '${event}'`,
                    timeout: 5000,
                  },
                ],
              },
            ],
          ]),
        ),
      },
      null,
      2,
    ),
    "utf8",
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fakeHome,
    GEMINI_CLI_HOME: fakeHome,
    GEMINI_CLI_SYSTEM_DEFAULTS_PATH: systemDefaultsPath,
    PROBE_HOOK_LOG: hookLog,
  };

  try {
    const version = safeExec(bin, ["--version"], env, workDir);
    const help = safeExec(bin, ["--help"], env, workDir);
    const listSessions = safeExec(bin, ["--list-sessions"], env, workDir);
    const startupErrors = Object.fromEntries(
      (
        [
          ["version", version.error],
          ["help", help.error],
          ["listSessions", listSessions.error],
        ] as const
      ).filter(
        (entry): entry is readonly [string, NonNullable<ProbeExecResult["error"]>] => Boolean(entry[1]),
      ),
    );

    const summary = {
      probedAt: new Date().toISOString(),
      bin,
      version: version.stdout.trim() || version.stderr.trim() || null,
      versionExit: version.status,
      ...(Object.keys(startupErrors).length > 0 ? { errors: startupErrors } : {}),
      flagsObserved: {
        approvalMode: /--approval-mode\b/.test(help.stdout),
        resume: /--resume\b/.test(help.stdout),
        model: /--model\b/.test(help.stdout),
        acp: /--(?:experimental-)?acp\b/.test(help.stdout),
        includeDirectories: /--include-directories\b/.test(help.stdout),
        listSessions: /--list-sessions\b/.test(help.stdout),
      },
      listSessionsExit: listSessions.status,
      helpExcerpt: help.stdout.slice(0, 4096),
      geminiTmpEntries: (() => {
        try {
          return readdirSync(join(fakeHome, ".gemini", "tmp"));
        } catch {
          return [];
        }
      })(),
      capturedHooks: (() => {
        try {
          return readFileSync(hookLog, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
        } catch {
          return [];
        }
      })(),
    };

    const output = JSON.stringify(summary, null, 2);
    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "probe-summary.json"), `${output}\n`, "utf8");
    }
    if (acp) {
      const frames = await probeAcp(bin, env, workDir);
      // Scrub the temp root so a recording names no machine path, and the placeholder key
      // so a recording can never be mistaken for one that carried a credential.
      const recorded = frames
        .map((entry) => JSON.stringify(entry).split(root).join("<probe-root>").split(PROBE_INVALID_API_KEY).join("<placeholder-key>"))
        .join("\n");
      if (outDir) writeFileSync(join(outDir, "acp-frames.jsonl"), `${recorded}\n`, "utf8");
      else process.stdout.write(`${recorded}\n`);
    }
    process.stdout.write(`${output}\n`);
    if (phase3) {
      const measured = JSON.stringify(await probePhase3(bin, root), null, 2).split(root).join("<probe-root>");
      if (outDir) writeFileSync(join(outDir, "phase3.json"), `${measured}\n`, "utf8");
      process.stdout.write(`${measured}\n`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void main();
