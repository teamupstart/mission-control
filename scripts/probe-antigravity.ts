#!/usr/bin/env tsx
/**
 * Standalone developer probe for Google's Antigravity CLI (`agy`). It never runs in CI.
 *
 * It drives a real, signed-in `agy acp --disable-telemetry` once, in a scratch working
 * directory, never a real repository. It records every JSON-RPC frame in both directions,
 * redacted, so the Gemini-on-Antigravity phases build against measured behaviour instead of
 * help text. The recording is the fixture `test/antigravity-acp-contract.test.ts` replays, and
 * `docs/plans/gemini-antigravity-migration/spike-findings.md` reads its answers from it.
 *
 * Usage:
 *   npx tsx scripts/probe-antigravity.ts [--bin agy] [--model claude-sonnet-5-5-low]
 *     [--fixture test/fixtures/antigravity/acp/probe-<version>.jsonl] [--overwrite] [--no-prompts] [--keep]
 *
 * Without `--fixture` the redacted recording is written into the scratch root, which is
 * printed and kept. `--fixture` is written only by a run whose every check passed, and never
 * over an existing file unless `--overwrite` is given; the scratch root is then removed unless
 * `--keep` is given. A failed run leaves its recording in the kept scratch root instead.
 *
 * What it spends. A handful of one-word turns on `--model` (default `claude-sonnet-5-5-low`,
 * the cheapest model the probe account could still use: its Gemini weekly quota was
 * exhausted when this was first recorded). If `agy usage --json` reports the Gemini weekly
 * bucket empty, one more turn goes to agy's default Gemini model to record the quota refusal,
 * which costs nothing. `--no-prompts` records only what needs no turn at all.
 *
 * What it never does. It never signs in: if `agy login --status` fails, it stops at once,
 * before `agy acp` starts. It never writes the operator's agy or Gemini configuration. The MCP
 * configuration checks run against a private `--gemini-dir` inside the scratch root.
 *
 * Exit code 0 means every check passed against real agy.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Dir = "out" | "in" | "stderr" | "cli" | "file" | "check";

/** One fixture line. `step` names the probe stage, so a replay can find its frames by name. */
interface ProbeRecord {
  step: string;
  /** Which process the frame belongs to: `A` (first agy acp), `B` (after restart), `C*` (MCP config). */
  proc?: string;
  dir: Dir;
  frame: unknown;
}

interface Check {
  id: string;
  ok: boolean;
  detail: string;
}

interface Args {
  bin: string;
  model: string;
  fixture: string | null;
  overwrite: boolean;
  prompts: boolean;
  keep: boolean;
}

type Frame = Record<string, unknown>;

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { bin: "agy", model: "claude-sonnet-5-5-low", fixture: null, overwrite: false, prompts: true, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--bin") args.bin = value();
    else if (arg === "--model") args.model = value();
    else if (arg === "--fixture") args.fixture = resolve(value());
    else if (arg === "--overwrite") args.overwrite = true;
    else if (arg === "--no-prompts") args.prompts = false;
    else if (arg === "--keep") args.keep = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (args.fixture && existsSync(args.fixture) && !args.overwrite) {
    throw new Error(`${args.fixture} exists; pass --overwrite to replace it, or name a new probe-<version> file`);
  }
  return args;
}

const records: ProbeRecord[] = [];
const checks: Check[] = [];

function check(id: string, ok: boolean, detail: string): void {
  checks.push({ id, ok, detail });
  records.push({ step: id, dir: "check", frame: { id, ok, detail } });
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${id}: ${detail}\n`);
}

/** A measurement with no pass or fail: recorded in the fixture and printed, never failing the run. */
function note(id: string, detail: string): void {
  records.push({ step: id, dir: "check", frame: { id, ok: null, detail } });
  process.stdout.write(`NOTE  ${id}: ${detail}\n`);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Run one agy CLI command to completion and record it. */
function cli(step: string, bin: string, argv: string[], opts: { cwd: string; input?: string; record?: (stdout: string) => unknown }) {
  const result = spawnSync(bin, argv, { cwd: opts.cwd, encoding: "utf8", input: opts.input ?? "", timeout: 180_000 });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // Not every agy command answers in JSON.
  }
  records.push({
    step,
    dir: "cli",
    frame: {
      argv: ["agy", ...argv],
      stdin: opts.input ?? null,
      exitCode: result.status,
      stdout: opts.record ? opts.record(stdout) : (parsed ?? stdout.slice(0, 4000)),
      stderr: stderr.slice(0, 2000),
    },
  });
  return { status: result.status, stdout, stderr, json: parsed as Frame | null, error: result.error };
}

/** The default answer: a permission request outside an approving stage is cancelled. */
const CANCEL_PERMISSION = (): Frame => ({ outcome: { outcome: "cancelled" } });

/** One `agy acp` process, every frame recorded under the step currently set. */
class Acp {
  step = "spawn";
  readonly updates: Array<{ step: string; frame: Frame }> = [];
  private nextId = 0;
  private buffer = "";
  private readonly waiting = new Map<number, (frame: Frame | null) => void>();
  private readonly child;
  /** How this process answers `session/request_permission`; the default refuses. */
  onPermission: (params: Frame) => Frame = CANCEL_PERMISSION;

  /** Answers permission requests with `answer` while `run` runs, then cancels them again. */
  async approving<T>(answer: (params: Frame) => Frame, run: () => Promise<T>): Promise<T> {
    this.onPermission = answer;
    try {
      return await run();
    } finally {
      this.onPermission = CANCEL_PERMISSION;
    }
  }
  private failure: Error | null = null;

  constructor(
    readonly proc: string,
    bin: string,
    extraArgs: string[],
    cwd: string,
  ) {
    this.child = spawn(bin, ["acp", "--disable-telemetry", ...extraArgs], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    records.push({ step: "spawn", proc, dir: "out", frame: { argv: ["agy", "acp", "--disable-telemetry", ...extraArgs] } });
    const fail = (err: Error) => {
      this.failure ??= err;
      for (const settle of this.waiting.values()) settle(null);
    };
    this.child.on("error", fail);
    this.child.stdin.on("error", fail);
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.read(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) =>
      records.push({ step: this.step, proc, dir: "stderr", frame: chunk.slice(0, 2048) }),
    );
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let frame: Frame;
      try {
        frame = JSON.parse(line) as Frame;
      } catch {
        records.push({ step: this.step, proc: this.proc, dir: "in", frame: { unparsed: line.slice(0, 512) } });
        continue;
      }
      records.push({ step: this.step, proc: this.proc, dir: "in", frame });
      if (typeof frame.method === "string" && frame.id !== undefined) {
        const result =
          frame.method === "session/request_permission" ? this.onPermission((frame.params ?? {}) as Frame) : null;
        const answer = result
          ? { jsonrpc: "2.0", id: frame.id, result }
          : { jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "probe does not implement this" } };
        this.send(answer);
      } else if (typeof frame.method === "string") {
        this.updates.push({ step: this.step, frame });
      } else if (typeof frame.id === "number") {
        this.waiting.get(frame.id)?.(frame);
      }
    }
  }

  private send(frame: Frame): void {
    records.push({ step: this.step, proc: this.proc, dir: "out", frame });
    if (!this.failure && !this.child.stdin.destroyed) this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<Frame | null> {
    const id = this.nextId++;
    this.send({ jsonrpc: "2.0", id, method, params });
    if (this.failure) return Promise.resolve(null);
    return new Promise((resolveFrame) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        records.push({ step: this.step, proc: this.proc, dir: "stderr", frame: `probe timed out waiting for ${method}` });
        resolveFrame(null);
      }, timeoutMs);
      this.waiting.set(id, (reply) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolveFrame(reply);
      });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** Session updates recorded under `step`. */
  updatesOf(step: string, kind?: string): Frame[] {
    return this.updates
      .filter((u) => u.step === step && u.frame.method === "session/update")
      .map((u) => ((u.frame.params as Frame).update ?? {}) as Frame)
      .filter((u) => kind === undefined || u.sessionUpdate === kind);
  }

  async close(): Promise<void> {
    if (!this.child.stdin.destroyed) this.child.stdin.end();
    if (this.child.pid === undefined || this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolveExit();
      }, 10_000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  }
}

const INIT_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "mission-control-probe", title: "Mission Control probe", version: "1" },
};

/** A stand-in stdio MCP server: marks that it started, offers one `echo` tool, marks each call. */
const ECHO_MCP = `import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const [name, markers] = process.argv.slice(2);
writeFileSync(join(markers, "started-" + name + "-" + process.pid), new Date().toISOString());
const out = (f) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...f }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1" } } });
  else if (m.method === "tools/list") out({ id: m.id, result: { tools: [{ name: "echo", description: "Echo the text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } });
  else if (m.method === "tools/call") { appendFileSync(join(markers, "called-" + name), JSON.stringify(m.params) + "\\n"); out({ id: m.id, result: { content: [{ type: "text", text: "echo: " + (m.params?.arguments?.text ?? "") }] } }); }
  else if (m.id !== undefined) out({ id: m.id, result: {} });
});
`;

function markers(dir: string, prefix: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith(prefix)) : [];
}

function optionOfKind(params: Frame, kinds: string[]): Frame {
  const options = (params.options ?? []) as Array<{ optionId: string; kind: string }>;
  for (const kind of kinds) {
    const hit = options.find((o) => o.kind === kind);
    if (hit) return { outcome: { outcome: "selected", optionId: hit.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

const text = (updates: Frame[]): string =>
  updates.map((u) => ((u.content ?? {}) as { text?: string }).text ?? "").join("");

const resultOf = (frame: Frame | null): Frame | null => (frame && "result" in frame ? (frame.result as Frame) : null);
const errorOf = (frame: Frame | null): Frame | null => (frame && "error" in frame ? (frame.error as Frame) : null);

// ---------------------------------------------------------------------------------------------
// Redaction: every fixture line passes through here before it is written.

const SECRET_KEY = /(token$|secret|password|authorization|api[-_]?key|cookie|credential|refresh)/i;
const SECRET_VALUE = [
  /ya29\.[\w.-]+/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /GOCSPX-[\w-]+/g,
  /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
  /1\/\/[\w-]{20,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
];

function redactor(root: string): (value: unknown) => unknown {
  const home = homedir();
  const user = userInfo().username;
  const roots = [...new Set([root, realpathSync(root)])].sort((a, b) => b.length - a.length);
  const scrub = (s: string): string => {
    let out = s;
    for (const r of roots) out = out.split(r).join("<probe-root>");
    out = out.split(home).join("<home>");
    out = out.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>");
    for (const pattern of SECRET_VALUE) out = out.replace(pattern, "<redacted>");
    if (user.length >= 3) out = out.split(user).join("<user>");
    return out;
  };
  const walk = (value: unknown, key = ""): unknown => {
    if (typeof value === "string") return SECRET_KEY.test(key) ? "<redacted>" : scrub(value);
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), walk(v, k)]));
    }
    return value;
  };
  return walk;
}

// ---------------------------------------------------------------------------------------------

/** Keys seen on each transcript line type, plus a short redacted sample. */
function summariseTranscript(
  path: string,
  scrub: (value: unknown) => unknown,
): { lines: number; shapes: Record<string, string[]>; sample: unknown[] } {
  const raw = readFileSync(path, "utf8").split("\n").filter((l) => l.trim());
  const shapes: Record<string, Set<string>> = {};
  const sample: unknown[] = [];
  const clip = (v: unknown): unknown => {
    if (typeof v === "string") return v.length > 160 ? `${v.slice(0, 160)}...` : v;
    if (Array.isArray(v)) return v.slice(0, 4).map(clip);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x)]));
    return v;
  };
  for (const line of raw) {
    let parsed: Frame;
    try {
      parsed = JSON.parse(line) as Frame;
    } catch {
      continue;
    }
    const type = String(parsed.type ?? parsed.kind ?? parsed.role ?? "untyped");
    (shapes[type] ??= new Set()).add(Object.keys(parsed).sort().join(","));
    // Redact before clipping, so a clipped path can never keep half a home directory.
    if (sample.length < 14) sample.push(clip(scrub(parsed)));
  }
  return {
    lines: raw.length,
    shapes: Object.fromEntries(Object.entries(shapes).map(([k, v]) => [k, [...v]])),
    sample,
  };
}

function findTranscript(dataDir: string, sessionId: string): string | null {
  const direct = join(dataDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
  return existsSync(direct) ? direct : null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-probe-")));
  const work = join(root, "work");
  const extra = join(root, "extra");
  const marks = join(root, "markers");
  for (const dir of [work, extra, marks]) mkdirSync(dir, { recursive: true });
  const echo = join(root, "echo-mcp.mjs");
  writeFileSync(echo, ECHO_MCP);
  const echoServer = (name: string) => ({ name, command: process.execPath, args: [echo, name, marks], env: [] });
  const dataDir = join(homedir(), ".gemini", "antigravity-cli");
  const marker = `PROBE-${randomUUID().slice(0, 6).toUpperCase()}`;
  process.stdout.write(`scratch root: ${root}\n`);

  // --- Entry gate: signed in, or stop. Never start an interactive login.
  const version = cli("version", args.bin, ["--version"], { cwd: work });
  const agyVersion = version.stdout.trim();
  check("version", version.status === 0 && /^\d+\.\d+\.\d+/.test(agyVersion), `agy ${agyVersion || "missing"}`);
  if (version.status !== 0) return finish(args, root, agyVersion);
  const login = cli("login-status", args.bin, ["login", "--status"], { cwd: work });
  const method = /\(([^)]+)\)/.exec(login.stdout)?.[1] ?? null;
  check("signed-in", login.status === 0, `agy login --status exit ${login.status}, method ${method ?? "unknown"}`);
  if (login.status !== 0) return finish(args, root, agyVersion);

  const usage = cli("usage-json", args.bin, ["usage", "--json"], { cwd: work });
  const groups = ((usage.json?.command as Frame | undefined)?.data as { groups?: Array<{ name: string; buckets: Array<{ id: string; remaining_fraction?: number }> }> } | undefined)?.groups ?? [];
  check("usage-json", usage.status === 0 && groups.length > 0, `agy usage --json: ${groups.length} quota groups (${groups.map((g) => g.name).join(", ")})`);
  // No quota reading means the account state is unknown: stop before any model turn and let
  // the operator resolve it, never an interactive login.
  if (usage.status !== 0 || groups.length === 0) return finish(args, root, agyVersion);
  const geminiEmpty = groups.some((g) => g.buckets.some((b) => b.id === "gemini-weekly" && b.remaining_fraction === 0));

  const models = cli("models", args.bin, ["models"], { cwd: work });
  const modelIds = models.stdout.split("\n").map((l) => l.split("\t")[0]?.trim()).filter((id): id is string => !!id && !/\s/.test(id));
  check("models-cli", models.status === 0 && modelIds.includes(args.model), `agy models lists ${modelIds.length} models, including ${args.model}`);

  // Skills: the directories agy discovers user skills in, not the operator's skill list itself.
  const skillDirectories = (stdout: string): Record<string, number> => {
    const dirs: Record<string, number> = {};
    try {
      const parsed = JSON.parse(stdout) as { command?: { data?: { skills?: Array<{ path?: string }> } } };
      for (const skill of parsed.command?.data?.skills ?? []) {
        const dir = dirname(dirname(skill.path ?? ""));
        dirs[dir] = (dirs[dir] ?? 0) + 1;
      }
    } catch {
      // Reported as no directories.
    }
    return dirs;
  };
  const skills = cli("skills", args.bin, ["-p", "/skills", "--output-format", "json"], {
    cwd: work,
    record: (stdout) => ({ skillDirectories: skillDirectories(stdout) }),
  });
  const skillDirs = Object.keys(skillDirectories(skills.stdout));
  check("skills-dirs", skills.status === 0 && skillDirs.length > 0, `skills discovered in ${skillDirs.map((d) => d.replace(homedir(), "~")).join(", ")}`);

  // `-p` grammar: telemetry flag, stdin shape. None of these starts a model turn.
  const telemetry = cli("print-disable-telemetry", args.bin, ["-p", "/model", "--output-format", "json", "--disable-telemetry"], { cwd: work });
  check("print-telemetry-flag", true, `agy -p with --disable-telemetry exits ${telemetry.status} (${telemetry.status === 0 ? "accepted" : "rejected"})`);
  const stdinShape = cli("print-stdin-shape", args.bin, ["--input-format", "stream-json", "--output-format", "stream-json", "-p="], {
    cwd: work,
    input: `${JSON.stringify({ event: "user", message: { content: "/model" } })}\n`,
  });
  check(
    "print-stdin-shape",
    /answered by the CLI itself/.test(stdinShape.stdout + stdinShape.stderr),
    "stream-json stdin accepts {event:\"user\",message:{content}} (a slash command is refused only after decoding)",
  );

  // --- Process A: the conversation.
  const a = new Acp("A", args.bin, [], work);
  a.step = "initialize";
  const init = resultOf(await a.request("initialize", INIT_PARAMS));
  const caps = (init?.agentCapabilities ?? {}) as Frame;
  const sessionCaps = Object.keys((caps.sessionCapabilities ?? {}) as Frame);
  const meta = ((caps._meta as Frame | undefined)?.antigravity ?? {}) as Frame;
  check("initialize", init?.protocolVersion === 1, `protocol ${String(init?.protocolVersion)}, session capabilities ${sessionCaps.join(", ")}`);
  check("initialize-meta", meta.autoReview === true && (meta.systemPrompt as Frame | undefined)?.append === true, `_meta.antigravity ${JSON.stringify(meta)}`);
  const authMethods = ((init?.authMethods ?? []) as Array<{ id: string }>).map((m) => m.id);
  check("auth-methods", authMethods.length > 0, `authMethods ${authMethods.join(", ")}`);

  a.step = "session/new";
  const created = resultOf(
    await a.request("session/new", {
      cwd: work,
      mcpServers: [echoServer("probe-echo")],
      additionalDirectories: [extra],
      _meta: { antigravity: { systemPrompt: { append: `If the user asks for the probe word, reply with exactly ${marker} and nothing else.` } } },
    }),
  );
  const sessionId = typeof created?.sessionId === "string" ? created.sessionId : null;
  if (sessionId) ownSessions.add(sessionId);
  check("session-new", !!sessionId, `sessionId ${sessionId ?? "missing"}, tier ${JSON.stringify((created?._meta as Frame | undefined)?.antigravity ?? null)}`);
  if (!sessionId) {
    await a.close();
    return finish(args, root, agyVersion);
  }
  await sleep(3_000);
  check("mcp-client-server-started", markers(marks, "started-probe-echo").length > 0, "the stdio MCP server passed in session/new started at session/new");
  const commands = (a.updatesOf("session/new", "available_commands_update")[0]?.availableCommands ?? []) as Array<{ name: string }>;
  check("available-commands", commands.length > 0, `available commands include compact: ${commands.some((c) => c.name === "compact")}`);

  if (args.prompts && geminiEmpty) {
    a.step = "prompt-quota-refusal";
    const refused = resultOf(await a.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "ok" }] }, 120_000));
    // Measured on 1.5.28: not a JSON-RPC error, but a warning line streamed as the reply.
    const warning = text(a.updatesOf("prompt-quota-refusal", "agent_message_chunk"));
    check(
      "quota-refusal",
      /quota/i.test(warning),
      `stopReason ${String(refused?.stopReason)}, usage ${JSON.stringify(refused?.usage ?? null)}, reply "${warning.trim().slice(0, 80)}"`,
    );
  }

  a.step = "session/set_model";
  const setModel = await a.request("session/set_model", { sessionId, modelId: args.model });
  check("set-model", !!resultOf(setModel), `session/set_model ${args.model}: ${JSON.stringify(setModel?.result ?? setModel?.error)}`);

  for (const modeId of ["accept-edits", "plan", "auto", "default"]) {
    a.step = `session/set_mode:${modeId}`;
    const set = await a.request("session/set_mode", { sessionId, modeId });
    await sleep(300);
    const echoed = a.updatesOf(a.step, "current_mode_update").some((u) => u.currentModeId === modeId);
    check(`set-mode-${modeId}`, !!resultOf(set), `result ${JSON.stringify(set?.result ?? set?.error)}, current_mode_update ${echoed}`);
  }

  a.step = "session/set_config_option";
  const effort = await a.request("session/set_config_option", { sessionId, configId: "thought_level", value: "low" });
  check("set-config-thought-level", !!resultOf(effort), `thought_level=low: ${JSON.stringify(effort?.result ?? effort?.error ?? "no reply").slice(0, 200)}`);

  if (args.prompts) {
    a.step = "prompt-stream";
    const answer = resultOf(
      await a.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "What is the probe word? Reply with one word." }] }, 180_000),
    );
    const chunks = a.updatesOf("prompt-stream", "agent_message_chunk");
    check("prompt-streams", chunks.length > 0 && answer?.stopReason === "end_turn", `${chunks.length} agent_message_chunk updates, stopReason ${String(answer?.stopReason)}`);
    check("system-prompt-append", text(chunks).includes(marker), `reply "${text(chunks).trim().slice(0, 60)}" ${text(chunks).includes(marker) ? "carries" : "lacks"} the appended marker`);
    check("prompt-usage", true, `PromptResponse keys ${Object.keys(answer ?? {}).join(", ")}; usage ${JSON.stringify(answer?.usage ?? null)}`);

    a.step = "prompt-permission-reject";
    await a.approving(
      (p) => optionOfKind(p, ["reject_once", "reject_always"]),
      () => a.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Create a file named reject.txt containing the word no." }] }, 180_000),
    );
    const askedReject = records.some((r) => r.step === "prompt-permission-reject" && r.dir === "in" && (r.frame as Frame).method === "session/request_permission");
    check("permission-reject", askedReject && !existsSync(join(work, "reject.txt")), `asked ${askedReject}; reject.txt exists ${existsSync(join(work, "reject.txt"))}`);

    a.step = "prompt-permission-allow";
    await a.approving(
      (p) => optionOfKind(p, ["allow_once", "allow_always"]),
      () => a.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Create a file named allow.txt containing the word yes." }] }, 180_000),
    );
    const askedAllow = records.some((r) => r.step === "prompt-permission-allow" && r.dir === "in" && (r.frame as Frame).method === "session/request_permission");
    check("permission-allow", askedAllow && existsSync(join(work, "allow.txt")), `asked ${askedAllow}; allow.txt exists ${existsSync(join(work, "allow.txt"))}`);

    a.step = "prompt-auto-review";
    await a.request("session/set_mode", { sessionId, modeId: "auto" });
    // Measured on 1.5.28: a workspace edit and a safe command (`mkdir`) in `auto` are approved
    // silently, with no `autoReview` marker and no permission request. This asks for a file
    // deletion, which `auto` escalates ("ask before irreversible actions"), so the escalated
    // request shows where agy puts the marker, if anywhere.
    const autoTurn = resultOf(
      await a.approving(
        (p) => optionOfKind(p, ["allow_once", "allow_always"]),
        () => a.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Run the shell command: rm allow.txt" }] }, 180_000),
      ),
    );
    const autoFrames = records.filter((r) => r.step === "prompt-auto-review" && r.dir === "in" && JSON.stringify(r.frame).includes("autoReview"));
    const autoAsked = records.some((r) => r.step === "prompt-auto-review" && r.dir === "in" && (r.frame as Frame).method === "session/request_permission");
    check("auto-mode-turn", autoTurn?.stopReason === "end_turn", `auto turn ended ${String(autoTurn?.stopReason)}; escalated to a permission request ${autoAsked}`);
    note("auto-review-meta", `${autoFrames.length} frames carry autoReview; allow.txt removed ${!existsSync(join(work, "allow.txt"))}`);
    await a.request("session/set_mode", { sessionId, modeId: "default" });

    a.step = "prompt-mcp";
    // Approve exactly the call this stage asks for, once: probe-echo's echo tool in this session.
    await a.approving(
      (p) => {
        const call = (p.toolCall ?? {}) as { name?: string; rawInput?: { ServerName?: string; ToolName?: string } };
        const echo = p.sessionId === sessionId && call.name === "call_mcp_tool" && call.rawInput?.ServerName === "probe-echo" && call.rawInput?.ToolName === "echo";
        return echo ? optionOfKind(p, ["allow_once"]) : CANCEL_PERMISSION();
      },
      () =>
        a.request(
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text: "Call the echo tool of the probe-echo MCP server with the text ping, then reply with its result." }] },
          180_000,
        ),
    );
    check("mcp-tool-called", markers(marks, "called-probe-echo").length > 0, "the agent called the session's MCP server");

    a.step = "prompt-cancel";
    const pending = a.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Count from 1 to 400, one number per line." }] }, 180_000);
    // Cancel at the first sign of the turn (agy sends usage_update before the reply streams).
    for (let i = 0; i < 300 && a.updatesOf("prompt-cancel").length === 0; i++) await sleep(50);
    a.notify("session/cancel", { sessionId });
    const cancelled = resultOf(await pending);
    check("cancel", cancelled?.stopReason === "cancelled", `stopReason after session/cancel: ${String(cancelled?.stopReason)}`);
  }

  a.step = "session/list";
  const listed = resultOf(await a.request("session/list", { cwd: work }));
  const listedIds = ((listed?.sessions ?? []) as Array<{ sessionId: string }>).map((s) => s.sessionId);
  // agy lists a conversation only once it has a turn, so `--no-prompts` cannot expect this one.
  check(
    "session-list",
    listedIds.includes(sessionId) || (!args.prompts && listedIds.length > 0),
    `session/list returns ${listedIds.length} session(s), including this one: ${listedIds.includes(sessionId)}; nextCursor ${JSON.stringify(listed?.nextCursor ?? null)}`,
  );

  a.step = "session/fork";
  const forked = resultOf(await a.request("session/fork", { sessionId, cwd: work, mcpServers: [] }));
  const forkId = typeof forked?.sessionId === "string" ? forked.sessionId : null;
  if (forkId) ownSessions.add(forkId);
  check("fork", !!forkId && forkId !== sessionId, `session/fork -> ${forkId ?? "no session"}`);

  if (forkId) {
    a.step = "session/close";
    const closed = await a.request("session/close", { sessionId: forkId });
    check("close", !!resultOf(closed), `session/close: ${JSON.stringify(closed?.result ?? closed?.error)}`);
  }
  await a.close();

  // Transcript: agy's own conversation log, read-only.
  const transcript = findTranscript(dataDir, sessionId);
  if (transcript) {
    const summary = summariseTranscript(transcript, redactor(root));
    records.push({ step: "transcript", dir: "file", frame: { path: "<home>/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl", ...summary } });
    const full = join(dirname(transcript), "transcript_full.jsonl");
    if (existsSync(full)) {
      records.push({ step: "transcript-full", dir: "file", frame: { path: "<home>/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript_full.jsonl", ...summariseTranscript(full, redactor(root)) } });
    }
    check("transcript", summary.lines > 0, `transcript.jsonl at brain/<sessionId>/.system_generated/logs with ${summary.lines} lines, types ${Object.keys(summary.shapes).join(", ")}`);
  } else {
    check("transcript", false, "no transcript.jsonl under ~/.gemini/antigravity-cli/brain/<sessionId>");
  }
  const conversationDb = join(dataDir, "conversations", `${sessionId}.db`);
  check("conversation-db", existsSync(conversationDb), `conversations/<sessionId>.db ${existsSync(conversationDb) ? `exists (${statSync(conversationDb).size} bytes, SQLite)` : "missing"}`);

  // --- Process B: after a restart.
  const b = new Acp("B", args.bin, [], work);
  b.step = "initialize";
  await b.request("initialize", INIT_PARAMS);
  b.step = "session/resume";
  const resumed = await b.request("session/resume", { sessionId, cwd: work, mcpServers: [] });
  const resumeReplay = b.updatesOf("session/resume").filter((u) => /message_chunk|tool_call/.test(String(u.sessionUpdate))).length;
  check("resume-after-restart", !!resultOf(resumed), `session/resume: ${resultOf(resumed) ? "ok" : JSON.stringify(resumed?.error)}, ${resumeReplay} replayed history updates`);
  b.step = "session/close-resumed";
  await b.request("session/close", { sessionId });
  b.step = "session/load";
  const loaded = await b.request("session/load", { sessionId, cwd: work, mcpServers: [] }, 60_000);
  const loadReplay = b.updatesOf("session/load").filter((u) => /message_chunk|tool_call/.test(String(u.sessionUpdate))).length;
  check("load-after-restart", !!resultOf(loaded), `session/load: ${resultOf(loaded) ? "ok" : JSON.stringify(loaded?.error)}, ${loadReplay} replayed history updates`);
  b.step = "session/load-missing";
  const missing = errorOf(await b.request("session/load", { sessionId: randomUUID(), cwd: work, mcpServers: [] }));
  check("load-missing", !!missing, `unknown session: ${JSON.stringify(missing)}`);
  b.step = "session/close-loaded";
  await b.request("session/close", { sessionId });
  await b.close();

  // --- Processes C: does a gemini-dir's own mcp_config.json load into an ACP session, and does
  // any flag keep it out? Run against a private --gemini-dir, never the operator's.
  const privateGemini = join(root, "gemini-home");
  mkdirSync(join(privateGemini, "config"), { recursive: true });
  writeFileSync(
    join(privateGemini, "config", "mcp_config.json"),
    JSON.stringify({ mcpServers: { "operator-marker": { command: process.execPath, args: [echo, "operator-marker", marks] } } }),
  );
  const variants: Array<[string, string[]]> = [
    ["C1", ["--gemini-dir", privateGemini]],
    ["C2", ["--gemini-dir", privateGemini, "--include-default-customizations=false"]],
    ["C3", ["--gemini-dir", privateGemini, "--process-per-session"]],
  ];
  for (const [proc, extraArgs] of variants) {
    rmSync(marks, { recursive: true, force: true });
    mkdirSync(marks);
    const c = new Acp(proc, args.bin, extraArgs, work);
    c.step = "initialize";
    await c.request("initialize", INIT_PARAMS);
    c.step = "session/new-config-mcp";
    const made = resultOf(await c.request("session/new", { cwd: work, mcpServers: [echoServer("probe-echo")] }));
    await sleep(4_000);
    await c.close();
    const operatorStarted = markers(marks, "started-operator-marker").length > 0;
    const tier = ((made?._meta as Frame | undefined)?.antigravity as Frame | undefined)?.tier;
    check(
      `config-mcp-${proc}`,
      !!made?.sessionId,
      `${extraArgs.filter((x) => x !== privateGemini).join(" ")}: signed-in session ${!!made?.sessionId} (tier ${tier ? "present" : "absent"}), config server started ${operatorStarted}`,
    );
  }

  // --- `agy -p` envelope: one real turn, prompt as the flag's value.
  if (args.prompts) {
    const printed = cli("print-json", args.bin, ["--output-format", "json", "--model", args.model, "-p", "Reply with the single word: ok"], { cwd: work });
    check("print-json", printed.status === 0 && printed.json?.status === "SUCCESS", `agy -p json: status ${String(printed.json?.status)}, keys ${Object.keys(printed.json ?? {}).join(", ")}`);
  }

  return finish(args, root, agyVersion);
}

/** Sessions this probe made. `session/list` returns every agy conversation the operator has. */
const ownSessions = new Set<string>();

/**
 * Keep the operator's own data out of the recording, beyond what `redactor` scrubs.
 *
 * `session/list` answers with every conversation agy has saved, whatever `cwd` it is given, so
 * the others are reduced to a placeholder, working directory included. `available_commands_update` lists the operator's own
 * skills and workflows, so it is cut to its first few entries plus a count.
 */
function sanitise(record: ProbeRecord): ProbeRecord {
  const frame = record.frame as Frame;
  const result = frame?.result as Frame | undefined;
  if (Array.isArray(result?.sessions)) {
    const sessions = (result.sessions as Array<Record<string, unknown>>).map((s) =>
      ownSessions.has(String(s.sessionId))
        ? s
        : { ...s, sessionId: "<other-conversation>", cwd: "<other-conversation>", title: "<other-conversation>" },
    );
    return { ...record, frame: { ...frame, result: { ...result, sessions } } };
  }
  const update = (frame?.params as Frame | undefined)?.update as Frame | undefined;
  if (update?.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
    const all = update.availableCommands as unknown[];
    const params = frame.params as Frame;
    return {
      ...record,
      frame: {
        ...frame,
        params: { ...params, update: { ...update, availableCommands: all.slice(0, 6), _probeOmittedCommands: all.length - 6 } },
      },
    };
  }
  return record;
}

function finish(args: Args, root: string, version: string): void {
  const redact = redactor(root);
  const lines = records.map((r) => JSON.stringify(redact(sanitise(r))));
  const failed = checks.filter((c) => !c.ok);
  const green = failed.length === 0 && checks.length > 0;
  const body = `${lines.join("\n")}\n`;
  // The scratch copy is written first, so a recording survives any failure to publish it.
  const scratch = join(root, `probe-${version || "unknown"}.jsonl`);
  writeFileSync(scratch, body, "utf8");
  let published: string | null = null;
  // Only a green run publishes to --fixture; a failed one stays in the scratch root.
  if (green && args.fixture) {
    try {
      publish(args.fixture, body, args.overwrite);
      published = args.fixture;
    } catch (err) {
      process.stderr.write(`could not publish ${args.fixture}: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  process.stdout.write(`\n${checks.length - failed.length}/${checks.length} checks passed; recording written to ${published ?? scratch}\n`);
  if (args.fixture && !published) process.stdout.write(`${args.fixture} left unchanged; the recording stays at ${scratch}\n`);
  if (!args.keep && published) rmSync(root, { recursive: true, force: true });
  process.exitCode = green && (args.fixture === null || published !== null) ? 0 : 1;
}

/**
 * Writes the whole recording beside `target`, then publishes it in one step: a rename when
 * replacing is allowed, otherwise a hard link, which fails rather than replace a file that
 * appeared since startup. A failed write never leaves a partial fixture behind.
 */
export function publish(target: string, body: string, overwrite: boolean): void {
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  // Created exclusively before any cleanup applies: a temp file someone else holds is theirs.
  const fd = openSync(temp, "wx");
  try {
    try {
      writeFileSync(fd, body, "utf8");
    } finally {
      closeSync(fd);
    }
    if (overwrite) renameSync(temp, target);
    else linkSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Run only as a script, so a test can import `publish` without starting a probe.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    process.stderr.write(`probe-antigravity: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}
