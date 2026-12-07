import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./temp-root.mjs";
import {
  GEMINI_HOOK_EVENTS,
  geminiHooks,
} from "../src/server/harness/gemini/hooks.ts";
import {
  buildGeminiHooksConfig,
  prepareGeminiLaunch,
} from "../src/server/harness/gemini/launch.ts";
import { geminiDetect } from "../src/server/harness/gemini/detect.ts";
import { discoverGeminiModels } from "../src/server/harness/gemini/model-catalog.ts";
import {
  geminiPassiveRead,
  geminiProjectHash,
  geminiTranscript,
  parseGeminiMessages,
} from "../src/server/harness/gemini/transcript.ts";
import {
  HARNESSES,
  geminiResumeModeArgs,
} from "../src/server/harness/index.ts";
import {
  capabilitiesFor,
  harnessUnavailableWhy,
  pickableAgentTypes,
  visibleAgentTypes,
} from "../src/shared/harness-capabilities.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { MODEL_CATALOG } from "../src/shared/model.ts";

const root = tempDir("mission-gemini-harness-");
const fixturesDir = fileURLToPath(new URL("./fixtures/gemini", import.meta.url));
const hookBridgeSource = fileURLToPath(new URL("../hooks/gemini-hook.mjs", import.meta.url));

after(() => {
  rmSync(root, { recursive: true, force: true });
});

test("Gemini transcript locates by project hash, .project_root slug, and conversation id", () => {
  const prevGeminiHome = process.env.GEMINI_CLI_HOME;
  const fakeHome = join(root, "locate-home");
  const cwdHash = join(root, "repo-hash");
  const cwdSlug = join(root, "repo-slug");
  mkdirSync(cwdHash, { recursive: true });
  mkdirSync(cwdSlug, { recursive: true });
  process.env.GEMINI_CLI_HOME = fakeHome;
  try {
    // 1. SHA-256 project hash directory
    const hashChats = join(fakeHome, ".gemini", "tmp", geminiProjectHash(cwdHash), "chats");
    mkdirSync(hashChats, { recursive: true });
    const hashFile = join(hashChats, "session-2026-12-07T01-00-gem001.jsonl");
    copyFileSync(join(fixturesDir, "session-transcript.jsonl"), hashFile);

    const locatedByHash = geminiTranscript.locate({
      id: "sess-hash",
      agent: "gemini",
      cwd: cwdHash,
      agentSessionId: "gem-sess-1001",
      transcriptPath: null,
      startedAt: 0,
    });
    assert.equal(locatedByHash, hashFile);

    // 2. `.project_root` slug directory
    const slugDir = join(fakeHome, ".gemini", "tmp", "my-slug-project");
    const slugChats = join(slugDir, "chats");
    mkdirSync(slugChats, { recursive: true });
    writeFileSync(join(slugDir, ".project_root"), `${cwdSlug}\n`);
    const slugFile = join(slugChats, "session-2026-12-07T02-00-legacy.json");
    copyFileSync(join(fixturesDir, "session-transcript-legacy.json"), slugFile);

    const locatedBySlug = geminiTranscript.locate({
      id: "sess-slug",
      agent: "gemini",
      cwd: cwdSlug,
      agentSessionId: "gem-legacy-2002",
      transcriptPath: null,
      startedAt: 0,
    });
    assert.equal(locatedBySlug, slugFile);

    // 3. Direct lookup by conversation id (scans tmp/*/chats)
    assert.equal(
      geminiTranscript.locateByConversation?.({
        id: "sess-conv-1",
        agent: "gemini",
        cwd: cwdHash,
        agentSessionId: "gem-sess-1001",
        transcriptPath: null,
        startedAt: 0,
      }),
      hashFile,
    );
    assert.equal(
      geminiTranscript.locateByConversation?.({
        id: "sess-conv-2",
        agent: "gemini",
        cwd: cwdSlug,
        agentSessionId: "gem-legacy-2002",
        transcriptPath: null,
        startedAt: 0,
      }),
      slugFile,
    );
    assert.equal(
      geminiTranscript.locateByConversation?.({
        id: "sess-conv-3",
        agent: "gemini",
        cwd: cwdHash,
        agentSessionId: "nonexistent-id",
        transcriptPath: null,
        startedAt: 0,
      }),
      null,
    );

    // 4. Explicit transcriptPath takes precedence when present
    assert.equal(
      geminiTranscript.locate({
        id: "sess-explicit",
        agent: "gemini",
        cwd: "/does/not/exist",
        agentSessionId: null,
        transcriptPath: hashFile,
        startedAt: 0,
      }),
      hashFile,
    );

    // 5. Cache retention prunes unreferenced keys without throwing
    geminiTranscript.retain?.(new Set(["sess-hash"]));
  } finally {
    if (prevGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = prevGeminiHome;
  }
});

test("Gemini JSONL transcript reads messages, tool calls, paging windows, appended turns, and passive 1M context", () => {
  const file = join(root, "paging-session.jsonl");
  copyFileSync(join(fixturesDir, "session-transcript.jsonl"), file);

  const reader = geminiTranscript.messages!;
  const initial = reader.initial(file);
  assert.equal(initial.atStart, true);
  assert.equal(initial.messages.length, 5, "fixture carries 2 user + 3 gemini turns");
  assert.equal(initial.messages[0]?.role, "user");
  assert.match(initial.messages[0]?.text ?? "", /health\.ts/i);

  const withTool = initial.messages.find((m) => m.tools.length > 0);
  assert.ok(withTool, "tool call message parsed");
  assert.equal(withTool.tools[0]?.name, "read_file");

  const smallWindow = reader.window(file, 1, 1);
  assert.equal(smallWindow.messages.length, 5, "small file fits in head+tail byte budget");
  const forwardPage = reader.after(file, 0, 2);
  assert.ok(forwardPage.messages.length >= 2);
  assert.ok(forwardPage.end > 0);
  const backwardPage = reader.before(file, forwardPage.end, 2);
  assert.ok(backwardPage.messages.length >= 1);

  const sizeBefore = reader.size(file)!;
  assert.ok(sizeBefore > 0);
  assert.equal(reader.since(file, sizeBefore).messages.length, 0);

  // Append a new user + gemini reply and verify incremental `since` / `appended` / `replyEvidenceAfter`
  const appendedUser = JSON.stringify({
    id: "msg-5",
    timestamp: "2026-12-07T02:10:00.000Z",
    type: "user",
    content: "Now summarize the findings.",
  });
  const appendedReply = JSON.stringify({
    id: "msg-6",
    timestamp: "2026-12-07T02:10:05.000Z",
    type: "gemini",
    model: "gemini-3.1-pro-preview",
    content: "All checks are green.",
    tokens: { input: 209_715, output: 120, cached: 50_000, thought: 40, total: 209_875 },
  });
  appendFileSync(file, `\n${appendedUser}\n${appendedReply}\n`);

  const delta = reader.since(file, sizeBefore);
  assert.equal(delta.messages.length, 2);
  assert.equal(delta.messages[1]?.text, "All checks are green.");

  const appended = reader.appended(file, sizeBefore);
  assert.equal(appended.messages.length, 2);
  assert.ok(appended.pos > sizeBefore);

  const evidence = reader.replyEvidenceAfter?.(file, sizeBefore, 20);
  assert.ok(evidence);
  const assistantRecord = evidence.records.find(
    (rec) => rec.kind === "message" && rec.role === "assistant",
  );
  assert.ok(assistantRecord && assistantRecord.kind === "message");
  assert.equal(assistantRecord.text, "All checks are green.");
  assert.equal(assistantRecord.final, true);

  // Passive read extracts 1M window, modelId, ~20% context, and idle activity
  const passive = geminiPassiveRead(file);
  assert.ok(passive?.meta);
  assert.equal(passive.meta.modelId, "gemini-3.1-pro-preview");
  assert.equal(passive.meta.contextWindow, 1_048_576);
  assert.equal(passive.meta.contextTokens, 209_715);
  assert.equal(passive.meta.contextPct, 20);
  assert.equal(passive.activity?.state, "idle");
});

test("Gemini legacy .json transcript reads messages and passive metadata", () => {
  const legacyFile = join(fixturesDir, "session-transcript-legacy.json");
  const reader = geminiTranscript.messages!;
  const win = reader.window(legacyFile, 2, 12);
  assert.equal(win.messages.length, 2);
  assert.equal(win.messages[0]?.role, "user");
  assert.equal(win.messages[1]?.role, "assistant");
  assert.match(win.messages[1]?.text ?? "", /Node\.js >=24/);

  const init = reader.initial(legacyFile);
  assert.equal(init.messages.length, 2);
  assert.equal(init.atStart, true);

  const passive = geminiPassiveRead(legacyFile);
  assert.equal(passive?.meta?.modelId, "gemini-2.5-flash");
  assert.equal(passive?.meta?.contextWindow, 1_048_576);
  assert.equal(passive?.activity?.state, "idle");
});

test("parseGeminiMessages handles error/info system records cleanly", () => {
  const errMsgs = parseGeminiMessages([
    {
      id: "m-err",
      timestamp: "2026-12-07T02:11:00.000Z",
      type: "error",
      content: "Rate limit exceeded",
    },
  ]);
  assert.equal(errMsgs.length, 1);
  assert.equal(errMsgs[0]?.role, "assistant");
  assert.match(errMsgs[0]?.text ?? "", /Rate limit exceeded/);
});

test("Gemini hooks model every declared event, work cycles, prompts, and Notification", () => {
  assert.equal(geminiHooks.scope, "launch");
  assert.equal(HARNESSES.gemini.hooks, geminiHooks);

  const FALLBACK = JSON.stringify({ state: "working", activity: null });
  const filled = {
    prompt: "Implement phase 1",
    toolName: "run_shell_command",
    message: "Approve shell command",
    source: "startup",
    reason: "exit",
  };
  for (const event of GEMINI_HOOK_EVENTS) {
    const reading = geminiHooks.toState({ agent: "gemini", event, env: {}, ...filled } as never);
    assert.notEqual(JSON.stringify(reading), FALLBACK, `${event} fell through toState`);
  }

  assert.equal(
    geminiHooks.toState({ agent: "gemini", event: "Notification", message: "Approve?", env: {} } as never).state,
    "awaiting_input",
  );
  assert.equal(
    geminiHooks.toState({ agent: "gemini", event: "SessionEnd", reason: "exit", env: {} } as never).state,
    "exited",
  );
  assert.equal(
    geminiHooks.toState({ agent: "gemini", event: "AfterAgent", env: {} } as never).state,
    "idle",
  );
  assert.equal(
    geminiHooks.workCycleSignal({ agent: "gemini", event: "BeforeAgent", env: {} } as never),
    "work_started",
  );
  assert.equal(
    geminiHooks.workCycleSignal({ agent: "gemini", event: "AfterAgent", env: {} } as never),
    "turn_completed",
  );
  assert.equal(
    geminiHooks.promptText?.({ agent: "gemini", event: "BeforeAgent", prompt: "  Run tests  ", env: {} } as never),
    "Run tests",
  );
  assert.equal(
    geminiHooks.submittedPromptText?.({ agent: "gemini", event: "BeforeAgent", prompt: "  Run tests  ", env: {} } as never),
    "Run tests",
  );
});

test("prepareGeminiLaunch writes launch-scoped system defaults and preserves existing defaults without touching ~/.gemini", () => {
  const stateHome = join(root, "launch-state");
  const priorDefaults = join(root, "existing-defaults.json");
  writeFileSync(
    priorDefaults,
    JSON.stringify({
      theme: "dark",
      hooks: { BeforeTool: [{ matcher: "custom", hooks: [] }] },
    }),
  );

  const prevHookEnv = process.env.MISSION_GEMINI_HOOK;
  process.env.MISSION_GEMINI_HOOK = hookBridgeSource;
  try {
    const prep = prepareGeminiLaunch(stateHome, {
      GEMINI_CLI_SYSTEM_DEFAULTS_PATH: priorDefaults,
    });
    assert.equal(prep.instrumented, true);
    assert.deepEqual(prep.args, []);
    const defaultsFile = prep.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
    assert.ok(defaultsFile && existsSync(defaultsFile));
    assert.ok(defaultsFile.startsWith(stateHome), "defaults file lives in disposable stateHome");

    const parsed = JSON.parse(readFileSync(defaultsFile, "utf8")) as {
      theme?: string;
      hooks: Record<string, Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>>;
    };
    assert.equal(parsed.theme, "dark", "existing defaults preserved");
    assert.equal(parsed.hooks.BeforeTool?.length, 2, "existing BeforeTool hook preserved alongside Mission Control hook");
    for (const event of GEMINI_HOOK_EVENTS) {
      const entries = parsed.hooks[event];
      assert.ok(Array.isArray(entries) && entries.length >= 1, `missing hook entry for ${event}`);
      const mcEntry = entries.at(-1)!;
      assert.equal(mcEntry.hooks[0]?.type, "command");
      assert.ok(mcEntry.hooks[0]?.command.includes(event));
    }

    const built = buildGeminiHooksConfig("/path/with 'quote'/gemini-hook.mjs", "/node's/bin");
    assert.match(built.AfterAgent![0]!.hooks[0]!.command, /'\/node'"'"'s\/bin'/);
  } finally {
    if (prevHookEnv === undefined) delete process.env.MISSION_GEMINI_HOOK;
    else process.env.MISSION_GEMINI_HOOK = prevHookEnv;
  }
});

test("hooks/gemini-hook.mjs always writes valid JSON {} to stdout for every fixture payload", () => {
  const payloads = JSON.parse(readFileSync(join(fixturesDir, "hook-payloads.json"), "utf8")) as Record<
    string,
    Record<string, unknown>
  >;
  for (const [event, payload] of Object.entries(payloads)) {
    const res = spawnSync(process.execPath, [hookBridgeSource, event], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        // Unreachable local port so post fails quietly without talking to any real daemon.
        MISSION_PORT: "1",
      },
      timeout: 5_000,
    });
    assert.equal(res.status, 0, `hook bridge exited non-zero for ${event}: ${res.stderr}`);
    assert.deepEqual(JSON.parse(res.stdout.trim()), {}, `stdout must be valid JSON {} for ${event}`);
  }
});

test("geminiDetect excludes background ACP and mcp subcommands without hiding prose", () => {
  assert.deepEqual(geminiDetect.commands, ["gemini"]);
  assert.ok(geminiDetect.background?.subcommands?.includes("mcp"));
  for (const flag of ["--acp", "--experimental-acp"]) {
    assert.ok(geminiDetect.background?.flags?.includes(flag), `missing background flag ${flag}`);
  }
});

test("geminiResumeModeArgs maps Gemini allowlisted modes and drops foreign modes", () => {
  assert.deepEqual(geminiResumeModeArgs("default"), ["--approval-mode", "default"]);
  assert.deepEqual(geminiResumeModeArgs("acceptEdits"), ["--approval-mode", "auto_edit"]);
  assert.deepEqual(geminiResumeModeArgs("plan"), ["--approval-mode", "plan"]);
  assert.deepEqual(geminiResumeModeArgs("bypassPermissions"), ["--approval-mode", "yolo"]);
  // Foreign Claude/Codex mode names or null are dropped cleanly:
  assert.deepEqual(geminiResumeModeArgs("dontAsk"), []);
  assert.deepEqual(geminiResumeModeArgs("fullAccess"), []);
  assert.deepEqual(geminiResumeModeArgs(null), []);

  assert.deepEqual(HARNESSES.gemini.resume?.argv("gem-id-1", "acceptEdits"), [
    "--resume",
    "gem-id-1",
    "--approval-mode",
    "auto_edit",
  ]);
});

test("discoverGeminiModels is prompt-free: signed-out -> unavailable, signed-in -> catalog + custom model, missing/timeout -> failure", async () => {
  const signedOutHome = join(root, "catalog-signed-out");
  mkdirSync(signedOutHome, { recursive: true });
  const fakeBin = join(root, "fake-gemini-bin");
  writeFileSync(fakeBin, "#!/bin/sh\necho 0.25.0\n");
  chmodSync(fakeBin, 0o755);

  // 1. Signed out (no env keys, no ~/.gemini/oauth_creds.json or settings auth)
  const signedOut = await discoverGeminiModels(fakeBin, {
    resolve: async () => fakeBin,
    exec: async (_bin, args) => {
      assert.deepEqual(args, ["--version"]);
      return { stdout: "0.25.0\n", stderr: "", code: 0, outcomeUnknown: false, overflowed: false };
    },
    env: () => ({ HOME: signedOutHome, GEMINI_CLI_HOME: signedOutHome }),
  });
  assert.deepEqual(signedOut, { ok: false, problem: "unavailable" });

  // 2. Signed in via ~/.gemini/oauth_creds.json + custom configured model
  const signedInHome = join(root, "catalog-signed-in");
  mkdirSync(join(signedInHome, ".gemini"), { recursive: true });
  writeFileSync(join(signedInHome, ".gemini", "oauth_creds.json"), "{}");
  writeFileSync(
    join(signedInHome, ".gemini", "settings.json"),
    JSON.stringify({ model: { name: "gemini-3.5-custom" } }),
  );
  const signedIn = await discoverGeminiModels(fakeBin, {
    resolve: async () => fakeBin,
    exec: async () => ({ stdout: "0.25.0\n", stderr: "", code: 0, outcomeUnknown: false, overflowed: false }),
    env: () => ({ HOME: signedInHome, GEMINI_CLI_HOME: signedInHome }),
  });
  assert.equal(signedIn.ok, true);
  if (signedIn.ok) {
    assert.equal(signedIn.choices[0]?.id, "gemini-3.5-custom");
    for (const shipped of MODEL_CATALOG.gemini) {
      assert.ok(
        signedIn.choices.some((c) => c.id === shipped.id),
        `missing shipped model ${shipped.id}`,
      );
    }
  }

  // 3. Missing binary -> process_failed
  const missing = await discoverGeminiModels("gemini", {
    resolve: async () => null,
  });
  assert.deepEqual(missing, { ok: false, problem: "process_failed" });

  // 4. Timed out --version -> timeout
  const timedOut = await discoverGeminiModels(fakeBin, {
    resolve: async () => fakeBin,
    exec: async () => ({ stdout: "", stderr: "", code: 124, outcomeUnknown: true, overflowed: false }),
    env: () => ({ GEMINI_API_KEY: "test-key" }),
  });
  assert.deepEqual(timedOut, { ok: false, problem: "timeout" });
});

test("preview flag capability gate hides Gemini when off and retains saved values cleanly", () => {
  assert.equal(capabilitiesFor("gemini").previewFlag, GEMINI_INTEGRATION_FLAG_ID);
  assert.equal(capabilitiesFor("claude").previewFlag, null);
  assert.equal(HARNESSES.gemini.sdk, null);
  assert.equal(HARNESSES.gemini.usage, null);

  assert.equal(visibleAgentTypes(false).includes("gemini"), false);
  assert.equal(visibleAgentTypes(true).includes("gemini"), true);
  assert.equal(pickableAgentTypes(false, "gemini").includes("gemini"), true);
  assert.equal(pickableAgentTypes(false, "claude").includes("gemini"), false);

  assert.match(harnessUnavailableWhy("gemini", false) ?? "", /gemini-integration/);
  assert.equal(harnessUnavailableWhy("gemini", true), null);
  assert.equal(harnessUnavailableWhy("claude", false), null);
});
