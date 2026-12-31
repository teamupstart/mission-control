import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// What is at stake: an agent that has been gagged and given nothing to say instead.
//
// Taking Claude's built-in `AskUserQuestion` away is only safe because the same spawn hands
// the agent `request_input` and tells it to use that. Measured on a live session, the flag
// ALONE does not redirect anything - the agent asked its question in prose and ended its
// turn, into a terminal nobody is watching. That is strictly worse than the menu it
// replaced, which at least sits on screen where pane-dialog reads it and Foreman can answer.
//
// So the property under test is not "the flags are right", it is that the DANGEROUS flag
// cannot ship without the three that make it survivable. Every way this can go wrong - no
// bundle, an unwritable state dir - must collapse to an EMPTY argv (keep the built-in,
// status quo), never to a partial one and never to a throw that takes an otherwise-fine
// dispatch down with it.

const home = tempDir("mission-ask-channel-");
// Set before importing anything that resolves the state dir.
process.env.HARNESS_HOME = join(home, "state");

// A stand-in for the built bundle: `askChannelArgs` only checks that the path EXISTS, and
// pointing at a real file keeps the test off `npm run build`.
const fakeBundle = join(home, "server.mjs");
writeFileSync(fakeBundle, "// not executed by this test\n");
process.env.HARNESS_MCP_SERVER = fakeBundle;

const {
  askChannelArgs,
  askChannelContribution,
  systemPromptAppendArgs,
  askChannelPaths,
  askChannelPrompt,
  ASK_TOOL,
  DISALLOWED_TOOL,
} = await import("../src/server/ask-channel.ts");
const { DECISION_CONTEXT_RULE } = await import("../src/shared/decision-asks.ts");

after(() => rmSync(home, { recursive: true, force: true }));

/** The value passed to a flag, so assertions read as pairs rather than by index. */
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

test("the disallow never ships without the replacement, the pre-approval and the redirect", async () => {
  const args = await askChannelArgs("claude");

  assert.equal(flag(args, "--disallowed-tools"), DISALLOWED_TOOL);
  // Each of the other three answers a way the disallow alone fails.
  assert.equal(flag(args, "--mcp-config"), askChannelPaths.mcpConfig, "supplies request_input");
  assert.equal(flag(args, "--allowed-tools"), `${ASK_TOOL},mcp__mission-control__request_plan_decisions`);
  // The redirect travels INLINE, as the flag's own value. This asserts the TEXT and not just
  // the flag on purpose: the predecessor of this line checked that a path had been built and
  // passed while the CLI was rejecting the flag that path was attached to, so the feature was
  // inert and the suite was green. A flag is only evidence of intent; the value is the world.
  const redirect = flag(args, "--append-system-prompt");
  assert.equal(redirect, askChannelPrompt, "tells the agent where to go instead");
  assert.doesNotMatch(String(redirect), /^\S*\/\S*$/, "the prompt itself, never a path to it");
  assert.match(String(redirect), new RegExp(ASK_TOOL), "and names the tool it is redirecting to");
  assert.ok(
    String(redirect).includes(DECISION_CONTEXT_RULE),
    "and says a decision carries its context and tradeoffs, in the shared wording",
  );
});

test("the launch prompt tells a session to declare every wait on background work", async () => {
  // Sessions that ran tests in the background, waited on CI or slept went idle without saying
  // so, because the prompt only covered how to poll. The redirect is the one text every
  // Mission Control launch carries, so it is where the instruction has to live.
  const { SESSION_AWAITING_LIMITS, SESSION_AWAITING_WAKE_SOURCES } = await import("../src/shared/types.ts");
  const redirect = String(flag(await askChannelArgs("claude"), "--append-system-prompt"));
  assert.match(redirect, /## Declaring waits on background work/);
  assert.match(redirect, /Always call `mcp__mission-control__report_awaiting` before you wait on background work/);
  for (const occasion of [/started in the background/, /CI checks on a pull request/, /monitor or watcher/, /sleep, timer or scheduled wakeup/]) {
    assert.match(redirect, occasion, "names each kind of wait it covers");
  }
  for (const source of SESSION_AWAITING_WAKE_SOURCES) assert.ok(redirect.includes(`\`${source}\``), `names wake source ${source}`);
  assert.ok(redirect.includes(`at most ${SESSION_AWAITING_LIMITS.maxMinutes} minutes ahead`), "states the tool's deadline bound");
  assert.match(redirect, /call it again with a new estimate/, "re-declares on a wake that finds the work still running");
  assert.match(redirect, /call `mcp__mission-control__clear_awaiting`/, "and clears a wait that ended without a new turn");
  // The blocker line no longer sends a background process to report_blocker.
  assert.doesNotMatch(redirect, /waiting on someone or something other than the operator/);
});

test("shared operatorInputGuidance tells sessions to escalate material or deep-corner-case review findings via the mapped ask tool", async () => {
  const { operatorInputGuidance, askChannelRedirect } = await import("../src/server/ask-channel-prompt.ts");
  const cases = [
    { name: "default tool name", text: operatorInputGuidance(), askTool: "request_input" },
    { name: "Claude MCP redirect", text: askChannelRedirect("mission-control"), askTool: "mcp__mission-control__request_input" },
    { name: "Claude CLI launch argv", text: String(flag(await askChannelArgs("claude"), "--append-system-prompt")), askTool: ASK_TOOL },
  ];
  for (const { name, text, askTool } of cases) {
    assert.match(text, /## Escalating material review or judge feedback/, `${name}: has section heading`);
    assert.match(
      text,
      /Fix straightforward bugs, regressions, and clear defects from workflow or review feedback directly\./,
      `${name}: keeps straightforward defects direct`,
    );
    assert.ok(
      text.includes(
        `However, before implementing a judge or reviewer finding that would materially change how the feature works, significantly increase scope, complexity, or effort, or only guard against a deep corner case unlikely to surface in practice, ask the operator through \`${askTool}\`.`,
      ),
      `${name}: uses harness-mapped ask tool (${askTool})`,
    );
    assert.match(
      text,
      /Summarize the judge's concern, offer discrete options \(implement as requested, take a simpler compromise, or skip\/defer\), state the tradeoffs, and mark your recommendation\./,
      `${name}: specifies structured escalation options and recommendation`,
    );
  }
});

test("shared operatorInputGuidance tells sessions not to use request_input for session control and names request_session_control", async () => {
  const { operatorInputGuidance, askChannelRedirect } = await import("../src/server/ask-channel-prompt.ts");
  const cases = [
    { name: "default tool name", text: operatorInputGuidance(), askTool: "request_input", controlTool: "request_session_control" },
    { name: "Claude MCP redirect", text: askChannelRedirect("mission-control"), askTool: "mcp__mission-control__request_input", controlTool: "mcp__mission-control__request_session_control" },
    { name: "Claude CLI launch argv", text: String(flag(await askChannelArgs("claude"), "--append-system-prompt")), askTool: ASK_TOOL, controlTool: "mcp__mission-control__request_session_control" },
  ];
  for (const { name, text, askTool, controlTool } of cases) {
    assert.ok(
      text.includes(`Do not use \`${askTool}\` to ask for permission to inspect or steer other sessions; when your session may request control, call \`${controlTool}\` instead (answering a question cannot grant it).`),
      `${name}: redirects session-control asks to ${controlTool}`,
    );
  }
});

test("a missing MCP bundle disarms the whole channel, not half of it, and says why", async () => {
  const prior = process.env.HARNESS_MCP_SERVER;
  process.env.HARNESS_MCP_SERVER = join(home, "does-not-exist.mjs");
  try {
    const contribution = await askChannelContribution("claude");
    // Removing the built-in with nothing behind it is the failure this module exists to
    // prevent, so no flag at all ships...
    assert.ok(!contribution.args.includes("--disallowed-tools"), "must not gag an agent it cannot equip");
    assert.deepEqual(contribution.args, [], "no bundle means no ask channel, never a partial one");
    assert.equal(contribution.redirect, null);
    // ...and the launch is refused with this reason, because a session that kept the built-in
    // would ask its decisions outside request_input.
    assert.match(String(contribution.unavailable), /request_input/);
    assert.match(String(contribution.unavailable), /does-not-exist\.mjs/, "names where it looked");
    assert.match(String(contribution.unavailable), /npm run build/);
  } finally {
    process.env.HARNESS_MCP_SERVER = prior;
  }
});

test("a filesystem failure is a stated refusal, never a throw into dispatch", async () => {
  // `askChannelContribution` is called inside `Dispatcher.dispatch`'s try block, so the
  // failure must come back as the one reason the task did not start, not as a stray error.
  await askChannelArgs("claude"); // create the dir and its file
  // Make the next call actually WANT to write: `writeIfChanged` is a no-op on equal content,
  // so an unwritable directory alone would prove nothing.
  writeFileSync(askChannelPaths.mcpConfig, "stale, forces a rewrite");
  chmodSync(askChannelPaths.dir, 0o500); // readable, not writable: the temp file cannot be made
  try {
    const contribution = await askChannelContribution("claude");
    assert.deepEqual(contribution.args, [], "no partial channel");
    assert.match(String(contribution.unavailable), /ask channel could not be set up/);
  } finally {
    chmodSync(askChannelPaths.dir, 0o700);
  }
});

test("an agent the ask channel does not apply to is never refused by it", async () => {
  for (const agent of ["codex", "pi"] as const) {
    const contribution = await askChannelContribution(agent);
    assert.deepEqual(contribution, { args: [], redirect: null, missionMcp: false, unavailable: null });
  }
});

test("a healthy channel carries no refusal", async () => {
  assert.equal((await askChannelContribution("claude")).unavailable, null);
});

test("exactly ONE --append-system-prompt is ever emitted, carrying every contributor", async () => {
  // Finding 1, and it fails silently in the worst available way. `--append-system-prompt` is
  // declared single-value by the CLI (contrast `--betas <betas...>` two lines below it in the
  // same help output), and the binary carries a guard for the `--append-system-prompt-file`
  // conflict but NONE against the flag repeated against itself - so a second flag is
  // last-wins and the first value is dropped without a word. On Claude the appended text
  // never appears in the transcript either, so a dropped standing instruction is
  // indistinguishable from one that was never set.
  const contribution = await askChannelContribution("claude");
  const args = [
    ...contribution.args,
    ...systemPromptAppendArgs([contribution.redirect, "Never run E2E locally."]),
  ];
  assert.equal(
    args.filter((a) => a === "--append-system-prompt").length,
    1,
    "a second flag would silently discard the first",
  );
  const value = flag(args, "--append-system-prompt");
  assert.match(String(value), new RegExp(ASK_TOOL), "the ask redirect survived");
  assert.match(String(value), /Never run E2E locally\./, "and so did the operator's own words");

  // No contributors renders no flag at all, which is what keeps a launch with neither an ask
  // channel nor a standing instruction byte-identical to what it always was.
  assert.deepEqual(systemPromptAppendArgs([null, null]), []);
  assert.deepEqual(systemPromptAppendArgs([]), []);
});

test("the standing instruction still ships when the ask channel bails entirely", async () => {
  // Finding 2. `askChannelContribution` is all-or-nothing on ANY failure, and that contract
  // is correct for what it guards - an agent with `AskUserQuestion` removed and no
  // replacement is worse than one with the built-in intact. But a standing instruction has
  // nothing to do with the MCP bundle, and folding it inside that function would mean an
  // unbuilt `dist` silently dropped the operator's own words too. (A Claude dispatch in this
  // state is now refused on `unavailable`; the composition below is what keeps the two
  // concerns separate wherever the channel is off.)
  const prior = process.env.HARNESS_MCP_SERVER;
  process.env.HARNESS_MCP_SERVER = join(home, "does-not-exist.mjs");
  try {
    const contribution = await askChannelContribution("claude");
    assert.deepEqual(
      { args: contribution.args, redirect: contribution.redirect, missionMcp: contribution.missionMcp },
      { args: [], redirect: null, missionMcp: false },
      "the channel is fully off",
    );
    assert.deepEqual(
      [...contribution.args, ...systemPromptAppendArgs([contribution.redirect, "Never force-push."])],
      ["--append-system-prompt", "Never force-push."],
      "and the operator's own words ship anyway",
    );
  } finally {
    process.env.HARNESS_MCP_SERVER = prior;
  }
});

test("askChannelArgs is the composition, so the two spellings cannot drift", async () => {
  const contribution = await askChannelContribution("claude");
  assert.deepEqual(await askChannelArgs("claude"), [
    ...contribution.args,
    ...systemPromptAppendArgs([contribution.redirect]),
  ]);
});

test("codex is left alone - these are Claude's flags", async () => {
  assert.deepEqual(await askChannelArgs("codex"), []);
});

test("the mcp config names our server and points at the bundle with an absolute runtime", async () => {
  await askChannelArgs("claude");
  const cfg = JSON.parse(readFileSync(askChannelPaths.mcpConfig, "utf8")) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  const server = cfg.mcpServers["mission-control"];
  assert.ok(server, "the server name is what namespaces the tool the redirect prompt names");
  assert.equal(server.args[0], fakeBundle);
  // Claude Code launches this as an external process, so a bare `node` off the spawned
  // shell's PATH is not good enough.
  assert.ok(server.command.startsWith("/"), `runtime should be absolute, got ${server.command}`);
  // The tool name in the argv has to match what this server registration produces, or the
  // pre-approval silently covers nothing and the agent stops on a permission prompt.
  assert.equal(ASK_TOOL, "mcp__mission-control__request_input");
});

test("the redirect prompt closes the escape hatch the agent actually took", async () => {
  const args = await askChannelArgs("claude");
  const text = flag(args, "--append-system-prompt") ?? "";
  assert.match(text, /request_input/, "names the replacement");
  assert.match(text, /options/, "asks for structured choices, not prose alternatives");
  // The measured failure was prose-and-stop, not silence. A prompt that merely names the
  // replacement is arm C; this sentence is the one that made the difference.
  assert.match(text, /Never ask as ordinary prose/);
  assert.match(text, /For selectable decisions on a plan or approval of a plan, use `mcp__mission-control__request_plan_decisions`/);
  assert.match(text, /A receipt, a Remind me later or a dismissal grants no approval/);
  assert.match(text, /Remind me later on a plan: it stays unapproved/);
});

test("the mcp config is rewritten when stale and left alone when current", async () => {
  await askChannelArgs("claude");
  writeFileSync(askChannelPaths.mcpConfig, "clobbered by an older build");
  await askChannelArgs("claude");
  assert.match(
    readFileSync(askChannelPaths.mcpConfig, "utf8"),
    /mcpServers/,
    "a stale file must self-heal - the argv points at it on every dispatch",
  );
  assert.ok(existsSync(askChannelPaths.dir));
});

test("no temp file is left beside the channel file", async () => {
  // The writes are atomic (temp + rename) so a concurrently-starting claude can never read a
  // truncated mcp.json - which would mean no request_input while --disallowed-tools still
  // applies, the exact state this module exists to prevent. The rename must consume the temp.
  await askChannelArgs("claude");
  const { readdirSync } = await import("node:fs");
  const strays = readdirSync(askChannelPaths.dir).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(strays, []);
});

test("the builder reports registration only when its contribution carries the tools", async () => {
  assert.equal((await askChannelContribution("claude")).missionMcp, true);
  assert.equal((await askChannelContribution("pi")).missionMcp, false);
  const prior = process.env.HARNESS_MCP_SERVER;
  process.env.HARNESS_MCP_SERVER = join(home, "missing.mjs");
  try {
    assert.equal((await askChannelContribution("claude")).missionMcp, false);
  } finally {
    process.env.HARNESS_MCP_SERVER = prior;
  }
});
