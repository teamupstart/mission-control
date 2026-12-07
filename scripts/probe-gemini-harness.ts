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
 *   npx tsx scripts/probe-gemini-harness.ts [--bin /path/to/gemini] [--out /path/to/dir]
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface ProbeArgs {
  bin: string;
  outDir: string | null;
}

function parseArgs(argv: readonly string[]): ProbeArgs {
  let bin = process.env.MISSION_GEMINI_BIN ?? "gemini";
  let outDir: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--bin" && argv[i + 1]) {
      bin = argv[++i]!;
    } else if (arg === "--out" && argv[i + 1]) {
      outDir = resolve(argv[++i]!);
    }
  }
  return { bin, outDir };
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

function main(): void {
  const { bin, outDir } = parseArgs(process.argv.slice(2));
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
    process.stdout.write(`${output}\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main();
