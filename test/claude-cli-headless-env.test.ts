import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { PNG_IMAGE, writeImageDescriptor } from "./helpers/llm-image-fixtures.ts";
import { tempDir } from "./temp-root.mjs";

// A headless `claude -p` runs Claude Code for real, so it fires the SAME hooks a human's
// session does. `hooks/harness-hook.mjs` binds an event to a card with `captureTerminalEnv()`,
// which reads TMUX_PANE / WEZTERM_PANE from its own process - and the hook is a child of
// `claude`, which is a child of whatever spawned it. So if a headless run inherits the
// spawner's pane env, its hooks impersonate the card sitting in that pane.
//
// That is not hypothetical: it had already poisoned 3 of the 12 rows in this machine's live
// `session_agent_bindings` (two DIFFERENT real cards fused onto one headless uuid), because
// `applyHook` writes `agentSessionId: evt.sessionId ?? target.agentSessionId` - so the
// headless run's uuid becomes the card's, rotating `noteKeyFor` and orphaning the note and
// work queue it was keyed on.
//
// The fake bin reports the env it was handed, which is exactly what the hook would capture.
const dir = tempDir("headless-env-");
const fakeBin = join(dir, "fake-claude.sh");
const runArgs = join(dir, "args");
const runStdin = join(dir, "stdin");
const runReady = join(dir, "ready");
const runPid = join(dir, "pid");
process.env.RUN_ARGS = runArgs;
process.env.RUN_STDIN = runStdin;
process.env.RUN_READY = runReady;
process.env.RUN_PID = runPid;
writeFileSync(
  fakeBin,
  `#!/bin/sh
cat > "$RUN_STDIN"
: > "$RUN_ARGS"
stream_output=
previous=
for a in "$@"; do
  printf '%s\\n' "$a" >> "$RUN_ARGS"
  if [ "$previous" = "--output-format" ] && [ "$a" = "stream-json" ]; then stream_output=1; fi
  previous="$a"
done
if [ "$RUN_CLAUDE_WAIT" = "1" ]; then
  printf '%s' "$$" > "$RUN_PID"
  : > "$RUN_READY"
  sleep 60
fi
if [ "$stream_output" = "1" ]; then
  printf '%s\\n' \\
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_1","name":"mcp__plugin_example__search","input":{"query":"exact"}}]}}' \\
    '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"model-facing text"}]},"tool_use_result":{"content":"model-facing text","structuredContent":{"rows":[{"id":1}],"pageInfo":{"hasNextPage":false}}}}' \\
    '{"type":"result","result":"model summary"}'
else
  printf '{"tmuxPane":"%s","weztermPane":"%s","itermSession":"%s","marker":"%s","connectors":"%s"}' \\
    "$TMUX_PANE" "$WEZTERM_PANE" "$ITERM_SESSION_ID" "$MISSION_HEADLESS" "$ENABLE_CLAUDEAI_MCP_SERVERS"
fi
`,
);
chmodSync(fakeBin, 0o755);
process.env.MISSION_CLAUDE_BIN = fakeBin;
// The connector case below asserts the variable is inherited untouched, so start without it.
delete process.env.ENABLE_CLAUDEAI_MCP_SERVERS;

// Both imports stay below the override. `registry.ts` reaches the harness registry, which reaches
// `claude-cli.ts`; importing the registry statically would freeze the real binary before this
// test's fake exists and make a supposedly isolated test spend a model call.
const { overlayKeyFromEnv } = await import("../src/server/registry.ts");
const { parseClaudeToolTrace, runClaudeText, runClaudeToolTrace } =
  await import("../src/server/claude-cli.ts");

function argv(): string[] {
  return readFileSync(runArgs, "utf8").split("\n").slice(0, -1);
}

/** Run the fake bin with a spawner env standing in for a pane-attached daemon/worker. */
async function envSeenByHook(): Promise<Record<string, string>> {
  const prev = { tmux: process.env.TMUX_PANE, wez: process.env.WEZTERM_PANE, iterm: process.env.ITERM_SESSION_ID };
  process.env.TMUX_PANE = "%42";
  process.env.WEZTERM_PANE = "7";
  process.env.ITERM_SESSION_ID = "w0t0p0:UUID";
  try {
    return JSON.parse(await runClaudeText("summarise this session", { timeoutMs: 5000 }));
  } finally {
    if (prev.tmux === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = prev.tmux;
    if (prev.wez === undefined) delete process.env.WEZTERM_PANE;
    else process.env.WEZTERM_PANE = prev.wez;
    if (prev.iterm === undefined) delete process.env.ITERM_SESSION_ID;
    else process.env.ITERM_SESSION_ID = prev.iterm;
  }
}

test("a headless run cannot be bound to the spawner's pane", async () => {
  const seen = await envSeenByHook();
  // Asserted through `overlayKeyFromEnv` rather than on the raw vars, because the key is what
  // actually decides impersonation: it is the first thing `findSessionByEnv` matches on, and a
  // null key is the whole defence.
  const key = overlayKeyFromEnv({
    tmuxPane: seen.tmuxPane || undefined,
    weztermPane: seen.weztermPane || undefined,
    itermSession: seen.itermSession || undefined,
    termProgram: undefined,
  });
  assert.equal(key, null, `headless run inherited a pane key (${key}) and would impersonate that card`);
});

test("a headless run is marked so the hook can decline to report it", async () => {
  // Stripping the pane env stops the daemon binding the event; the marker stops the hook
  // POSTing at all. Independent layers on purpose - the hook script is installed globally
  // from a checkout that may lag this code, so neither can be assumed present.
  const seen = await envSeenByHook();
  assert.equal(seen.marker, "1", "headless run carries no MISSION_HEADLESS marker for the hook to see");
});

test("a headless run turns claude.ai connectors off unless it asks for a connector tool", async () => {
  // Connectors are not settings, so `--setting-sources` and `--tools ""` leave them on. One
  // Foreman triage run collected 451 connector tool schemas and overflowed Haiku's context.
  const seen = await envSeenByHook();
  assert.equal(seen.connectors, "false");

  // A tool list alone is not a reason to keep them: only a named connector tool is.
  const ordinary = "Skill,ToolSearch,mcp__plugin_example__search";
  const withoutConnector = JSON.parse(
    await runClaudeText("query a plugin", { timeoutMs: 5_000, tools: ordinary, allowedTools: ordinary }),
  );
  assert.equal(withoutConnector.connectors, "false");

  // The Jira sweep can name a claude.ai connector tool on purpose, so that run keeps them.
  const tools = "Skill,ToolSearch,mcp__claude_ai_Atlassian_Rovo__searchJiraIssuesUsingJql";
  const withConnector = JSON.parse(await runClaudeText("query Jira", { timeoutMs: 5_000, tools, allowedTools: tools }));
  assert.equal(withConnector.connectors, "");
  // Named in the pre-approvals alone, it is just as explicit.
  const approvedOnly = JSON.parse(await runClaudeText("query Jira", { timeoutMs: 5_000, allowedTools: "mcp__claude_ai_Atlassian_Rovo__searchJiraIssuesUsingJql" }));
  assert.equal(approvedOnly.connectors, "");
});

test("text-only and empty-image print calls retain exact argv and raw stdin", async () => {
  for (const images of [undefined, []] as const) {
    await runClaudeText("text-only prompt", { timeoutMs: 5_000, images });
    assert.deepEqual(argv(), ["-p", "--output-format", "json", "--tools", "", "--strict-mcp-config"]);
    assert.equal(readFileSync(runStdin, "utf8"), "text-only prompt");
  }
});

test("a print call that names no MCP tool loads no MCP server, so none is sent without tool search", async () => {
  // `--tools ""` removes ToolSearch too. Without strict config the operator's user and plugin
  // servers still load, and every one of their definitions is sent on every request.
  await runClaudeText("classify this", { timeoutMs: 5_000 });
  assert.ok(argv().includes("--strict-mcp-config"), argv().join(" "));
  await runClaudeText("classify this", { timeoutMs: 5_000, tools: "Read", allowedTools: "Read" });
  assert.ok(argv().includes("--strict-mcp-config"), argv().join(" "));
  // A call that names an MCP tool needs its server, and keeps ToolSearch to load it on demand.
  await runClaudeText("query a plugin", { timeoutMs: 5_000, tools: "Skill,ToolSearch,mcp__plugin_example__search" });
  assert.equal(argv().includes("--strict-mcp-config"), false, argv().join(" "));
  assert.equal(argv()[argv().indexOf("--tools") + 1], "Skill,ToolSearch,mcp__plugin_example__search");
  // One that names an MCP tool but not ToolSearch gets it added, so the servers it keeps stay
  // deferred; the tools it did name are kept as given, and only they are pre-approved.
  await runClaudeText("query a plugin", { timeoutMs: 5_000, tools: "mcp__plugin_example__search", allowedTools: "mcp__plugin_example__search" });
  assert.equal(argv().includes("--strict-mcp-config"), false, argv().join(" "));
  assert.equal(argv()[argv().indexOf("--tools") + 1], "mcp__plugin_example__search,ToolSearch");
  assert.equal(argv()[argv().indexOf("--allowed-tools") + 1], "mcp__plugin_example__search");
  // A call with no MCP tool is left as it is: no server loads, so there is nothing to defer.
  await runClaudeText("classify this", { timeoutMs: 5_000, tools: "Read" });
  assert.equal(argv()[argv().indexOf("--tools") + 1], "Read");
  // `--tools` limits built-ins only, so a call may name its MCP tool in its pre-approvals alone.
  // Its server still loads, behind tool search, and its pre-approvals are passed as given.
  await runClaudeText("query a plugin", { timeoutMs: 5_000, allowedTools: "mcp__plugin_example__search" });
  assert.equal(argv().includes("--strict-mcp-config"), false, argv().join(" "));
  assert.equal(argv()[argv().indexOf("--tools") + 1], "ToolSearch");
  assert.equal(argv()[argv().indexOf("--allowed-tools") + 1], "mcp__plugin_example__search");
  await runClaudeText("query a plugin", { timeoutMs: 5_000, tools: "Read", allowedTools: "Read,mcp__plugin_example__search" });
  assert.equal(argv().includes("--strict-mcp-config"), false, argv().join(" "));
  assert.equal(argv()[argv().indexOf("--tools") + 1], "Read,ToolSearch");
  // A call that names tool search alone is asking to discover MCP tools, so their servers load.
  await runClaudeText("find a tool", { timeoutMs: 5_000, tools: "ToolSearch", allowedTools: "ToolSearch" });
  assert.equal(argv().includes("--strict-mcp-config"), false, argv().join(" "));
  assert.equal(argv()[argv().indexOf("--tools") + 1], "ToolSearch");
  assert.equal(argv()[argv().indexOf("--allowed-tools") + 1], "ToolSearch");
  // Named in the pre-approvals alone, tool search is just as explicit: the servers load, and
  // `--tools` gains ToolSearch so the model has the tool it was pre-approved to use.
  await runClaudeText("find a tool", { timeoutMs: 5_000, allowedTools: "ToolSearch" });
  assert.equal(argv().includes("--strict-mcp-config"), false, argv().join(" "));
  assert.equal(argv()[argv().indexOf("--tools") + 1], "ToolSearch");
  assert.equal(argv()[argv().indexOf("--allowed-tools") + 1], "ToolSearch");
});

test("a plugin-backed print call loads and pre-approves only its selected tools", async () => {
  const tools = "Skill,ToolSearch,mcp__plugin_example__search";
  await runClaudeText("query the configured source", {
    timeoutMs: 5_000,
    tools,
    allowedTools: tools,
    settingSources: ["user"],
  });
  assert.deepEqual(argv(), [
    "-p",
    "--output-format",
    "json",
    "--tools",
    tools,
    "--allowed-tools",
    tools,
    "--setting-sources",
    "user",
  ]);
});

test("a tool trace retains provider output separately from Claude's summary", async () => {
  const tools = "Skill,ToolSearch,mcp__plugin_example__search";
  const trace = await runClaudeToolTrace("query the configured source", {
    timeoutMs: 5_000,
    tools,
    allowedTools: tools,
    settingSources: ["user"],
  });

  assert.deepEqual(argv(), [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--tools",
    tools,
    "--allowed-tools",
    tools,
    "--setting-sources",
    "user",
  ]);
  assert.equal(trace.result, "model summary");
  assert.deepEqual(trace.toolCalls, [
    {
      name: "mcp__plugin_example__search",
      input: { query: "exact" },
      output: { rows: [{ id: 1 }], pageInfo: { hasNextPage: false } },
    },
  ]);
});

test("a tool trace still accepts Claude Code's direct structured output", () => {
  const trace = parseClaudeToolTrace([
    JSON.stringify({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "toolu_direct",
          name: "mcp__plugin_example__search",
          input: { query: "exact" },
        }],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "toolu_direct",
          content: "model-facing text",
        }],
      },
      tool_use_result: { rows: [{ id: 1 }], pageInfo: { hasNextPage: false } },
    }),
  ].join("\n"));

  assert.deepEqual(trace.toolCalls[0]?.output, {
    rows: [{ id: 1 }],
    pageInfo: { hasNextPage: false },
  });
});

test("a pre-aborted signal prevents a headless Claude process from spawning", async () => {
  rmSync(runArgs, { force: true });
  await assert.rejects(
    runClaudeText("do not start", { timeoutMs: 60_000, signal: AbortSignal.abort() }),
    /claude -p aborted/,
  );
  assert.equal(existsSync(runArgs), false, "an already-cancelled run still spawned claude -p");
});

test("an abort signal stops a live headless Claude process promptly", async () => {
  rmSync(runReady, { force: true });
  rmSync(runPid, { force: true });
  process.env.RUN_CLAUDE_WAIT = "1";
  const controller = new AbortController();
  const run = runClaudeText("wait for cancellation", {
    timeoutMs: 60_000,
    signal: controller.signal,
  });
  try {
    const readyBy = Date.now() + 3_000;
    while (!existsSync(runReady) && Date.now() < readyBy) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(existsSync(runReady), true, "the fake Claude process never started waiting");
    const pid = Number(readFileSync(runPid, "utf8"));
    assert.ok(Number.isInteger(pid) && pid > 0, "the fake Claude process did not record its pid");
    const started = Date.now();
    controller.abort();
    await assert.rejects(run, /claude -p aborted/);
    let stopped = false;
    while (!stopped && Date.now() - started < 3_000) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 10));
      } catch (error) {
        stopped = (error as NodeJS.ErrnoException).code === "ESRCH";
        if (!stopped) throw error;
      }
    }
    assert.equal(stopped, true, "cancellation left the detached Claude process running");
  } finally {
    delete process.env.RUN_CLAUDE_WAIT;
    controller.abort();
  }
});

test("image-bearing print calls use one fresh stream-json user message", async () => {
  const first = writeImageDescriptor(dir, "first.png", PNG_IMAGE, "image/png", "first");
  const second = writeImageDescriptor(dir, "second.png", PNG_IMAGE, "image/png", "second");
  await runClaudeText("compare the screenshots", {
    timeoutMs: 5_000,
    images: [first, second],
  });

  const args = argv();
  assert.deepEqual(args, [
    "-p",
    "--output-format",
    "json",
    "--input-format",
    "stream-json",
    "--tools",
    "",
    "--strict-mcp-config",
  ]);
  for (const forbidden of ["--resume", "--continue", "--session-id"]) {
    assert.equal(args.includes(forbidden), false);
  }
  const lines = readFileSync(runStdin, "utf8").split("\n");
  assert.equal(lines.at(-1), "", "the stream-json message must end at a frame boundary");
  assert.equal(lines.length, 2, "the call sent more than one user message");
  assert.deepEqual(JSON.parse(lines[0]!), {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: PNG_IMAGE.toString("base64"),
          },
        },
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: PNG_IMAGE.toString("base64"),
          },
        },
        { type: "text", text: "compare the screenshots" },
      ],
    },
    parent_tool_use_id: null,
  });
});

test("print refuses an unreadable image before spawning", async () => {
  const image = writeImageDescriptor(dir, "gone.png", PNG_IMAGE, "image/png", "gone");
  rmSync(image.path);
  rmSync(runArgs, { force: true });
  await assert.rejects(
    runClaudeText("inspect this", { timeoutMs: 5_000, images: [image] }),
    /LLM image input refused/,
  );
  assert.equal(existsSync(runArgs), false, "an invalid image still spawned claude -p");
});
