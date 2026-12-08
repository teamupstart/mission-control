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
 *   npx tsx scripts/probe-gemini-harness.ts [--bin /path/to/gemini] [--out /path/to/dir] [--acp]
 *
 * `--acp` additionally drives `gemini --acp` over JSON-RPC 2.0 stdio and records every frame
 * in both directions to `acp-frames.jsonl` (`initialize`, `session/new`, `session/set_mode`,
 * `session/prompt`, `session/cancel`, `session/load`). It authenticates with a deliberately
 * INVALID placeholder `GEMINI_API_KEY`, so the prompt reaches Google's endpoint and comes back
 * as the real authentication-failure frame without spending a single model token. The probe
 * never reads the operator's `~/.gemini`: both `HOME` and `GEMINI_CLI_HOME` are a temp dir.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface ProbeArgs {
  bin: string;
  outDir: string | null;
  acp: boolean;
}

function parseArgs(argv: readonly string[]): ProbeArgs {
  let bin = process.env.MISSION_GEMINI_BIN ?? "gemini";
  let outDir: string | null = null;
  let acp = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--bin" && argv[i + 1]) {
      bin = argv[++i]!;
    } else if (arg === "--out" && argv[i + 1]) {
      outDir = resolve(argv[++i]!);
    } else if (arg === "--acp") {
      acp = true;
    }
  }
  return { bin, outDir, acp };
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
    env: { ...env, GEMINI_API_KEY: PROBE_INVALID_API_KEY },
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

async function main(): Promise<void> {
  const { bin, outDir, acp } = parseArgs(process.argv.slice(2));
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void main();
