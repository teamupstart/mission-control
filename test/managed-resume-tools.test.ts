// Transport must be usable before stop; a terminal's credentials outlive daemon uncertainty.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { managedResumeFixture, writeResumeProcessInventory } from "./helpers/managed-resume-fixture.ts";
import { writeMcpFixture } from "./helpers/mcp-fixture.ts";
import { meta, mkSession, mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("managed-resume-");
process.env.MISSION_HOME = home;
process.env.MISSION_CLAUDE_BIN = process.execPath;
process.env.MISSION_CODEX_BIN = process.execPath;
process.env.MISSION_PI_BIN = process.execPath;
await managedResumeFixture(home);
const { prepareTerminalResume, managedResumeRoot, RESUME_GUARD_CHECK_TIMEOUT_MS } = await import("../src/server/harness/resume.ts");
const { resumeContext } = await import("../src/server/resume-context.ts");
const { setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { openDb, insertStandingInstructions } = await import("../src/server/db.ts");
const { MISSION_MCP_TOOLS, missionMcpVocabulary, verifyMissionMcpTools } = await import("../src/server/mission-mcp.ts");
// With editable-intent off, as here, a resume pre-approves the vocabulary without the intent tools.
const PREVIEW_OFF_TOOLS = missionMcpVocabulary(false);
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { claimResumeLease, completeResumeLease, createResumeLease, beginResumeLaunch, readResumeLease,
  resumeLeaseRoot, resumeLeaseStatus, revokeResumeLease, reconcileResumeLeases, RESUME_START_MS } = await import("../src/server/terminal/resume-lease.ts");
const { launchManagedAgentTerminal } = await import("../src/server/terminal/targets.ts");
const { spawnManagedResume } = await import("../src/server/dispatcher.ts");
const { TerminalLaunchError } = await import("../src/server/terminal/launch-error.ts");
after(() => rmSync(home, { recursive: true, force: true }));

const session = (id: string) => mkSession({ id, runtime: "sdk", agentSessionId: id, cwd: home, terminals: [] });
const context = { managed: true, requiredTools: [], extraDirs: [] } as const;

for (const replaced of ["cwd", "extra"] as const) {
  test(`a queued history guard refuses a replaced ${replaced} before executing the agent`, async () => {
    const {directoryIdentity} = await import("../src/server/terminal/directory-grant.ts");
    const cwd = tempDir("queued-cwd-"), extra = tempDir("queued-extra-");
    const marker = join(home, "executed-" + replaced);
    const prepared = await prepareTerminalResume({...session("queued-" + replaced), cwd}, {...context, extraDirs: [extra],
      directoryGrants: [cwd, extra].map(path => ({path, identity: directoryIdentity(path)}))});
    const path = join(prepared.stateHome, "launch.json");
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({...record, argv: [process.execPath, "-e", "require('fs').writeFileSync(process.argv[1], 'ran')", marker]}));
    prepared.beginLaunch();
    const directory = replaced === "cwd" ? cwd : extra;
    renameSync(directory, directory + "-original");
    mkdirSync(directory);
    const result = spawnSync(prepared.wrappedArgv[0]!, prepared.wrappedArgv.slice(1), {cwd: prepared.lease.home,
      encoding: "utf8", timeout: 15000, env: {...process.env, MISSION_PS_BIN: writeResumeProcessInventory(home)}});
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /directory grant is unavailable/);
    assert.equal(existsSync(marker), false);
    assert.equal(resumeLeaseStatus(prepared.lease).state, "completed");
  });
}

test("concurrent session aliases admit only one preparation for a native conversation", async () => {
  const source = session("shared-native-conversation");
  const results = await Promise.allSettled([
    prepareTerminalResume({ ...source, id: "source-alias-one" }, context),
    prepareTerminalResume({ ...source, id: "source-alias-two" }, context),
  ]);
  const prepared = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  try {
    assert.equal(prepared.length, 1, "session aliases must share native-conversation admission");
    const refused = results.find((result) => result.status === "rejected");
    assert.ok(refused && refused.status === "rejected");
    assert.match(String(refused.reason), /Managed resume .* is preparing/);
    const winner = prepared[0]!;
    assert.ok(existsSync(join(winner.stateHome, "launch.json")));
    winner.beginLaunch();
    await assert.rejects(prepareTerminalResume({ ...source, id: "source-alias-three" }, context), /Managed resume .* is pending/);
  } finally { for (const value of prepared) value.dispose(); }
  const retry = await prepareTerminalResume({ ...source, id: "source-alias-after-refusal" }, context);
  retry.dispose();
});

test("Claude config is private, isolated and actually serves the required MCP protocol", async () => {
  process.env.MISSION_SESSION_ID = "stale-sdk";
  process.env.TMUX_PANE = "%unrelated";
  const attachedCheckout = join(home, "attached");
  const [a, b] = await Promise.all([
    prepareTerminalResume(session("one"), { ...context, extraDirs: [attachedCheckout] }),
    prepareTerminalResume(session("two"), context),
  ]);
  try {
    assert.notEqual(a.stateHome, b.stateHome);
    assert.deepEqual(a.requiredTools, [...PREVIEW_OFF_TOOLS]);
    const config = a.argv[a.argv.indexOf("--mcp-config") + 1]!;
    assert.ok(config.startsWith(a.stateHome + "/"));
    assert.equal(lstatSync(config).mode & 0o077, 0);
    const parsed = JSON.parse(readFileSync(config, "utf8")).mcpServers["mission-control"];
    assert.equal(parsed.env.MISSION_HOME, a.stateHome);
    assert.equal(parsed.env.MISSION_SESSION_ID, undefined);
    assert.equal(parsed.env.TMUX_PANE, undefined);
    assert.deepEqual(a.argv.flatMap((arg, index) => arg === "--allowed-tools" ? [a.argv[index + 1]] : []),
      [PREVIEW_OFF_TOOLS.map((tool) => `mcp__mission-control__${tool}`).join(",")]);
    assert.deepEqual(a.argv.flatMap((arg, index) => arg === "--add-dir" ? [a.argv[index + 1]] : []),
      [attachedCheckout]);
    assert.ok(!a.argv.includes("--append-system-prompt"));
    assert.ok(!a.argv.includes("--disallowed-tools"));
    // A new fixture path forces a fresh real handshake through the rendered registration.
    parsed.args = [writeMcpFixture(join(home, "rendered-roundtrip.mjs"), MISSION_MCP_TOOLS)];
    assert.deepEqual(await verifyMissionMcpTools(a.requiredTools, { ...parsed, serverName: "mission-control" }), { ok: true });
    assert.equal(JSON.parse(readFileSync(b.argv[b.argv.indexOf("--mcp-config") + 1]!, "utf8")).mcpServers["mission-control"].env.MISSION_HOME, b.stateHome);
  } finally {
    delete process.env.MISSION_SESSION_ID;
    delete process.env.TMUX_PANE;
    a.dispose(); b.dispose();
  }
});

test("a resumed Claude terminal gets its own skill folder with session-scoped-skills on, and none with it off", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const setFlag = (enabled: boolean) =>
    assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled }).ok, true);
  // The trust record and the duplicate rule read these; keep both inside the fixture.
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, skills: process.env.CLAUDE_SKILLS_DIR };
  process.env.CLAUDE_CONFIG_DIR = tempDir("resume-claude-config-");
  process.env.CLAUDE_SKILLS_DIR = tempDir("resume-claude-skills-");
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), "{}");
  t.after(() => {
    setFlag(false);
    for (const [name, value] of [["CLAUDE_CONFIG_DIR", saved.config], ["CLAUDE_SKILLS_DIR", saved.skills]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  setFlag(false);
  const off = await prepareTerminalResume({ ...session("skills-off"), runtime: "terminal" }, context);
  try { assert.equal(off.argv.includes("--add-dir"), false); } finally { off.dispose(); }

  setFlag(true);
  const on = await prepareTerminalResume({ ...session("skills-on"), runtime: "terminal" }, context);
  try {
    const at = on.argv.indexOf("--add-dir");
    assert.ok(at > 0, "the resume argv carries --add-dir");
    const root = on.argv[at + 1]!;
    assert.equal(root, realpathSync(root));
    assert.ok(root.startsWith(join(realpathSync(home), "session-skills", "launch-")) && root.endsWith(join("", "claude")));
    const manifest = JSON.parse(readFileSync(join(dirname(root), "manifest.json"), "utf8"));
    assert.equal(manifest.agent, "claude");
    assert.deepEqual(manifest.owner, { kind: "launch-home", path: on.lease.home });
  } finally { on.dispose(); }
});

test("a resumed Claude terminal whose trust record cannot be written gets no folder, and the gate refuses an undelivered skill", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { bindSessionBundleSighting } = await import("../src/server/skills/session-bundle.ts");
  const { getSkillsConfig, setSkillsConfig } = await import("../src/server/skills/config.ts");
  const { requiredSkillCommand } = await import("../src/server/skills/invoke.ts");
  const setFlag = (enabled: boolean) =>
    assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled }).ok, true);
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, skills: process.env.CLAUDE_SKILLS_DIR, cfg: getSkillsConfig() };
  // A Claude config folder with no config in it, and no global links.
  process.env.CLAUDE_CONFIG_DIR = tempDir("resume-no-claude-config-");
  process.env.CLAUDE_SKILLS_DIR = tempDir("resume-no-links-");
  t.after(() => {
    setFlag(false);
    setSkillsConfig(saved.cfg);
    for (const [name, value] of [["CLAUDE_CONFIG_DIR", saved.config], ["CLAUDE_SKILLS_DIR", saved.skills]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  t.mock.method(console, "warn", () => {});
  setSkillsConfig({ enabled: true, skills: { "pull-request": true } });
  setFlag(true);

  const resumed = await prepareTerminalResume({ ...session("skills-untrusted"), runtime: "terminal" }, context);
  try {
    assert.equal(resumed.argv.includes("--add-dir"), false, "no folder Claude was not told to trust");
    bindSessionBundleSighting(resumed.lease.home, "proc:resumed-untrusted");
    const refused = requiredSkillCommand(mkSession({ id: "proc:resumed-untrusted", agent: "claude", startedAt: Date.now() }), "pull-request");
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.message, /neither in its own skill folder nor from a global link/);
  } finally { resumed.dispose(); }
});

test("resumed Pi and Gemini terminals carry their own skill folder with session-scoped-skills on", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { SESSION_SCOPED_SKILLS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const setFlag = (enabled: boolean) =>
    assert.equal(applyFeatureFlagIntent({ kind: "flag", id: SESSION_SCOPED_SKILLS_FLAG_ID, enabled }).ok, true);
  const names = ["PI_SKILLS_DIR", "CODEX_SKILLS_DIR", "GEMINI_SKILLS_DIR", "GEMINI_CLI_HOME", "MISSION_GEMINI_BIN"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  // The duplicate rule reads these and the overlay mirrors the Gemini home: all inside the fixture.
  for (const name of ["PI_SKILLS_DIR", "CODEX_SKILLS_DIR", "GEMINI_SKILLS_DIR"] as const) process.env[name] = tempDir("resume-skills-links-");
  process.env.GEMINI_CLI_HOME = tempDir("resume-gemini-home-");
  const bin = join(home, "fake-gemini-bin-skills");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.MISSION_GEMINI_BIN = bin;
  t.after(() => {
    setFlag(false);
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  });
  const unmanaged = { ...context, managed: false };
  const pi = { ...session("pi-skills-resume"), agent: "pi" as const, runtime: "terminal" as const };
  const gemini = { ...session("gemini-skills-resume"), agent: "gemini" as const, runtime: "terminal" as const };

  setFlag(false);
  const piOff = await prepareTerminalResume(pi, unmanaged);
  try { assert.equal(piOff.argv.includes("--skill"), false); } finally { piOff.dispose(); }
  const geminiOff = await prepareTerminalResume(gemini, unmanaged);
  try {
    const record = JSON.parse(readFileSync(join(geminiOff.stateHome, "launch.json"), "utf8")) as { env: Record<string, string> };
    assert.equal(record.env.GEMINI_CLI_HOME, undefined, "flag off: no private home, as before");
  } finally { geminiOff.dispose(); }

  setFlag(true);
  const piOn = await prepareTerminalResume(pi, unmanaged);
  try {
    const at = piOn.argv.indexOf("--skill");
    assert.ok(at > 0, "the resume argv carries --skill");
    const root = piOn.argv[at + 1]!;
    assert.ok(root.startsWith(join(realpathSync(home), "session-skills", "launch-")) && root.endsWith(join("", "pi")));
    const manifest = JSON.parse(readFileSync(join(dirname(root), "manifest.json"), "utf8"));
    assert.deepEqual([manifest.agent, manifest.owner], ["pi", { kind: "launch-home", path: piOn.lease.home }]);
  } finally { piOn.dispose(); }

  // Nothing else to carry, yet the private home is built for the folder, and no trust is asked.
  const geminiOn = await prepareTerminalResume(gemini, unmanaged);
  try {
    assert.ok(!geminiOn.argv.includes("--skip-trust"));
    const record = JSON.parse(readFileSync(join(geminiOn.stateHome, "launch.json"), "utf8")) as { env: Record<string, string> };
    const cliHome = record.env.GEMINI_CLI_HOME!;
    assert.ok(cliHome?.startsWith(geminiOn.stateHome), String(cliHome));
    const skills = join(cliHome, ".gemini", "skills");
    assert.equal(lstatSync(skills).isSymbolicLink(), false, "a real skills folder, not the operator's");
  } finally { geminiOn.dispose(); }
});

test("Codex resumes retain each permission posture, exact scope and coupled hooks", async () => {
  const bridge = join(home, "codex-hook.mjs");
  writeFileSync(bridge, "");
  process.env.MISSION_CODEX_HOOK = bridge;
  try {
    for (const permissionMode of ["readOnly", "askForApproval", "approveForMe", "fullAccess"] as const) {
      const source = { ...session(`codex-${permissionMode}`), agent: "codex" as const, permissionMode };
      const prepared = await prepareTerminalResume(source, { ...context, extraDirs: ["/exact/attached-checkout"] });
      const grammar = HARNESSES.codex.resume!.argv(source.agentSessionId!, permissionMode);
      assert.deepEqual(prepared.argv.slice(1, grammar.length + 1), grammar);
      assert.ok(prepared.argv.includes('sandbox_workspace_write.writable_roots=["/exact/attached-checkout"]'));
      assert.equal(prepared.argv.filter((arg) => arg === "--sandbox").length, 1);
      assert.ok(prepared.argv.includes("--dangerously-bypass-hook-trust"));
      assert.ok(prepared.argv.some((arg) => arg.startsWith("hooks.")));
      assert.ok(prepared.argv.some((arg) => arg.startsWith("mcp_servers.")));
      assert.ok(!prepared.argv.includes("--model"));
      prepared.dispose();
    }
  } finally { delete process.env.MISSION_CODEX_HOOK; }
});

test("Pi uses its extension capability and refuses an unavailable installation", async () => {
  assert.deepEqual(await HARNESSES.pi.resumeTools({ descriptor: null, stateHome: home, cwd: home, requiredTools: MISSION_MCP_TOOLS, standingInstructions: "" }),
    { args: [], instrumented: true });
  process.env.PI_EXTENSIONS_DIR = join(home, "missing-pi-extensions");
  try {
    await assert.rejects(prepareTerminalResume({ ...session("pi"), agent: "pi" }, context), /not installed/i);
    assert.equal(reconcileResumeLeases(managedResumeRoot()).filter((s) => s.state === "preparing").length, 0);
  } finally { delete process.env.PI_EXTENSIONS_DIR; }
});

test("Pi prepares a native resume through a verified installed extension", async () => {
  const { writePiIntegration } = await import("./helpers/pi-integration.ts");
  const previous = { ...process.env };
  const integration = join(home, "installed-pi-integration");
  const extensions = join(home, "installed-pi-extensions");
  writePiIntegration(integration);
  mkdirSync(extensions);
  symlinkSync(join(integration, "extension.js"), join(extensions, "mission-control.js"));
  process.env.PI_EXTENSIONS_DIR = extensions;
  process.env.MISSION_PI_EXTENSION = join(integration, "extension.js");
  // Probe the installed extension's own bridge, not the MCP-client fixture override.
  for (const prefix of ["MISSION", "FLEET", "HARNESS"]) delete process.env[`${prefix}_MCP_SERVER`];
  try {
    const nativeId = join(home, "pi-conversation.jsonl");
    const prepared = await prepareTerminalResume({ ...session(nativeId), agent: "pi" }, context);
    try {
      assert.deepEqual(prepared.argv, [process.execPath, "--session", nativeId]);
      assert.equal(prepared.descriptor, null, "Pi uses its installed extension instead of MCP-client registration");
      assert.equal(prepared.instrumented, true);
      assert.deepEqual(prepared.requiredTools, [...PREVIEW_OFF_TOOLS]);
      const launch = JSON.parse(readFileSync(join(prepared.stateHome, "launch.json"), "utf8"));
      assert.deepEqual(launch.argv, prepared.argv);
      assert.equal(launch.env.MISSION_HOME, prepared.stateHome);
      assert.equal(launch.env.MISSION_AGENT_SESSION_ID, nativeId);
    } finally { prepared.dispose(); }
  } finally { process.env = previous; }
});

test("an embedded Gemini session resumed in a terminal keeps its tools in its own launch home", async () => {
  const previous = process.env.MISSION_GEMINI_BIN;
  const bin = join(home, "fake-gemini-bin");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.MISSION_GEMINI_BIN = bin;
  try {
    const gemini = { ...session("gemini-acp-conversation"), agent: "gemini" as const, permissionMode: "acceptEdits" as const };
    const prepared = await prepareTerminalResume(gemini, context);
    try {
      assert.deepEqual(prepared.argv.slice(1, 5), ["--resume", "gemini-acp-conversation", "--approval-mode", "auto_edit"]);
      assert.deepEqual(prepared.requiredTools, [...PREVIEW_OFF_TOOLS], "a managed embedded session keeps its whole vocabulary");
      assert.ok(prepared.descriptor, "the resume registers the server for itself");
      // The server starts only in a trusted folder; the policy lets the operator-input tools run.
      const policy = join(prepared.stateHome, "gemini-mission-policy.toml");
      assert.ok(prepared.argv.includes("--skip-trust"));
      assert.equal(prepared.argv[prepared.argv.indexOf("--policy") + 1], policy);
      assert.match(readFileSync(policy, "utf8"), /mcpName = "mission-control"\ntoolName = "request_input"\ndecision = "allow"/);
      // Gemini CLI has no flag for a server: the launch record points it at a private home whose
      // settings carry the resume's own descriptor.
      const record = JSON.parse(readFileSync(join(prepared.stateHome, "launch.json"), "utf8")) as { env: Record<string, string> };
      const cliHome = record.env.GEMINI_CLI_HOME!;
      assert.ok(cliHome.startsWith(prepared.stateHome), cliHome);
      const settings = JSON.parse(readFileSync(join(cliHome, ".gemini", "settings.json"), "utf8")) as {
        mcpServers: Record<string, { command: string; env: Record<string, string> }>;
      };
      assert.equal(settings.mcpServers["mission-control"]?.command, prepared.descriptor.command);
      assert.equal(settings.mcpServers["mission-control"]?.env.MISSION_AGENT_SESSION_ID, "gemini-acp-conversation");
      assert.equal(prepared.instrumented, false);
    } finally { prepared.dispose(); }

    // An unmanaged terminal conversation that requires nothing carries nothing.
    const plain = await prepareTerminalResume({ ...gemini, id: "gemini-plain", agentSessionId: "gemini-plain", runtime: "terminal" },
      { ...context, managed: false });
    try {
      assert.deepEqual(plain.requiredTools, []);
      assert.equal(plain.descriptor, null);
      assert.ok(!plain.argv.includes("--skip-trust"));
      const record = JSON.parse(readFileSync(join(plain.stateHome, "launch.json"), "utf8")) as { env: Record<string, string> };
      assert.equal(record.env.GEMINI_CLI_HOME, undefined, "no private home: the operator's own applies");
    } finally { plain.dispose(); }

    // An unmanaged resume (its task is gone) still gets back the standing instructions it
    // launched with, in a private home that carries no server.
    insertStandingInstructions({ noteKey: "gemini-orphan", text: "Never force-push.", mechanism: "gemini-home-memory", sources: [], createdAt: Date.now() });
    const orphan = await prepareTerminalResume({ ...gemini, id: "gemini-orphan", agentSessionId: "gemini-orphan", runtime: "terminal" },
      { ...context, managed: false });
    try {
      assert.equal(orphan.descriptor, null);
      assert.ok(!orphan.argv.includes("--skip-trust"), "no server, so nothing to trust");
      const record = JSON.parse(readFileSync(join(orphan.stateHome, "launch.json"), "utf8")) as { env: Record<string, string> };
      const cliHome = record.env.GEMINI_CLI_HOME!;
      assert.ok(cliHome?.startsWith(orphan.stateHome), String(cliHome));
      assert.match(readFileSync(join(cliHome, ".gemini", "GEMINI.md"), "utf8"), /Never force-push\./);
    } finally { orphan.dispose(); }
  } finally {
    if (previous === undefined) delete process.env.MISSION_GEMINI_BIN;
    else process.env.MISSION_GEMINI_BIN = previous;
  }
});

test("requirements union live Persona and ensemble obligations with task kind and attached scopes", () => {
  const source = session("requirements");
  const task = mkTask({ kind: "plan", workflowId: null, worktreePath: home, extraRepos: [
    { repoRoot: "/repo-b", worktreePath: "/repo-b/exact-tree", branch: null,
      provider: null, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null },
  ] });
  const requirements = resumeContext(source, task, true, true);
  for (const tool of ["request_plan_decisions", "submit_workflow_evidence", "submit_ensemble_result"])
    assert.ok(requirements.requiredTools.includes(tool as typeof requirements.requiredTools[number]));
  assert.deepEqual(requirements.extraDirs, ["/repo-b/exact-tree"]);
  assert.deepEqual(resumeContext(source, null, true, false).requiredTools, ["submit_workflow_evidence"]);
  assert.ok(resumeContext(source, mkTask({ kind: "scout" }), false, false).requiredTools.includes("submit_scout_artifacts"));
});

test("a terminal resume renders the task's advisor pin exactly as its first launch did", async () => {
  // The owning task's pin reaches the resume context; a pin the harness does not offer does not.
  const source = session("advisor-context");
  assert.equal(resumeContext(source, mkTask({ advisorModel: "opus" }), false, false).advisorModel, "opus");
  assert.equal(resumeContext(source, mkTask({ advisorModel: null }), false, false).advisorModel, null);
  assert.equal(resumeContext(source, mkTask({ agent: "codex", advisorModel: "opus" }), false, false).advisorModel, null);
  assert.equal(resumeContext(source, null, false, false).advisorModel, null);

  const read = async (id: string, advisorModel: "opus" | "off" | null) => {
    const prepared = await prepareTerminalResume(session(id), { ...context, advisorModel });
    try {
      const launch = JSON.parse(readFileSync(join(prepared.stateHome, "launch.json"), "utf8")) as {
        argv: string[]; env: Record<string, string>;
      };
      assert.deepEqual(launch.argv, prepared.argv);
      const at = launch.argv.indexOf("--settings");
      return { settings: at === -1 ? null : JSON.parse(launch.argv[at + 1]!), off: launch.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL };
    } finally { prepared.dispose(); }
  };
  assert.deepEqual(await read("advisor-resume-opus", "opus"), { settings: { advisorModel: "opus" }, off: undefined });
  assert.deepEqual(await read("advisor-resume-off", "off"), { settings: null, off: "1" });
  assert.deepEqual(await read("advisor-resume-inherit", null), { settings: null, off: undefined });
});

test("a terminal resume chooses the advisor for the model the conversation runs on", async () => {
  // Settings -> Harnesses chooses the advisor per model, so resume asks the same question the
  // dispatch did: the session's reported model first, and the task's resolved launch model
  // when the session has not reported one.
  setHarnessesConfig({
    defaultModel: { claude: "claude-sonnet-5" },
    advisor: { claude: { default: "opus", overrides: { "claude-opus-4-8": "off", "claude-sonnet-5": "sonnet" } } },
  });
  try {
    const task = mkTask({ agent: "claude", model: null, advisorModel: null });
    // Reported as a long-context id; the override is keyed by the bare one.
    const reported = mkSession({ ...session("advisor-model-reported"), meta: meta({ modelId: "claude-opus-4-8[1m]" }) });
    const unreported = mkSession({ ...session("advisor-model-unreported"), meta: null });
    assert.equal(resumeContext(reported, task, false, false).advisorModel, "off");
    // No reported model: the harness default (Sonnet 5) supplies it, and its override applies.
    assert.equal(resumeContext(unreported, task, false, false).advisorModel, "sonnet");
    // A task pin supplies it instead, and a model with no override gets the default.
    assert.equal(resumeContext(unreported, mkTask({ agent: "claude", model: "claude-haiku-4-5", advisorModel: null }), false, false).advisorModel, "opus");

    // And the resolved choice is what the reopened CLI is handed.
    const prepared = await prepareTerminalResume(reported, resumeContext(reported, task, false, false));
    try {
      const launch = JSON.parse(readFileSync(join(prepared.stateHome, "launch.json"), "utf8")) as {
        argv: string[]; env: Record<string, string>;
      };
      assert.equal(launch.argv.includes("--settings"), false);
      assert.equal(launch.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, "1");
    } finally { prepared.dispose(); }
  } finally {
    openDb().exec("DELETE FROM app_config");
  }
});

test("missing tools and renderer exceptions revoke preparation without retaining secrets", async (t) => {
  const mcp = process.env.MISSION_MCP_SERVER;
  process.env.MISSION_MCP_SERVER = writeMcpFixture(join(home, "stale.mjs"), ["request_input"]);
  try { await assert.rejects(prepareTerminalResume(session("stale"), context), /does not publish/); }
  finally { process.env.MISSION_MCP_SERVER = mcp; }
  t.mock.method(HARNESSES.claude, "resumeTools", () => { throw new Error("invalid config path"); });
  await assert.rejects(prepareTerminalResume(session("invalid-config"), context), /invalid config path/);
  for (const status of reconcileResumeLeases(managedResumeRoot())) assert.equal(existsSync(status.lease.home), false);
});

test("an unusable guard fails before provisioning any lease", async () => {
  const prior = process.env.MISSION_RESUME_GUARD;
  process.env.MISSION_RESUME_GUARD = join(home, "invalid-guard.mjs");
  writeFileSync(process.env.MISSION_RESUME_GUARD, "process.exit(0);");
  try { await assert.rejects(prepareTerminalResume(session("bad-guard"), context), /guard is unusable/); }
  finally { process.env.MISSION_RESUME_GUARD = prior; }
});

test("the guard check admits a sound guard slower than 5s and still refuses one slower than its bound", async () => {
  // At the old 5s bound a loaded Mac's Node startup ran past it and a sound guard was reported as
  // unusable. A guard that only answers after each delay shows which side of the bound it is on.
  const prior = process.env.MISSION_RESUME_GUARD;
  const slowGuard = (name: string, delayMs: number) => {
    const path = join(home, `${name}.mjs`);
    writeFileSync(path, `await new Promise((resolve) => setTimeout(resolve, ${delayMs}));\nif (process.argv[2] === "--check") process.stdout.write("mission-resume-guard-v1\\n");\n`);
    return path;
  };
  try {
    process.env.MISSION_RESUME_GUARD = slowGuard("slow-guard", 5_500);
    const prepared = await prepareTerminalResume(session("slow-guard"), context);
    prepared.dispose();
    process.env.MISSION_RESUME_GUARD = slowGuard("hung-guard", RESUME_GUARD_CHECK_TIMEOUT_MS + 1_500);
    const start = Date.now();
    await assert.rejects(prepareTerminalResume(session("hung-guard"), context), /guard is unusable/);
    assert.ok(Date.now() - start < RESUME_GUARD_CHECK_TIMEOUT_MS + 1_500, "refused at the bound, not after the guard answered");
  } finally { process.env.MISSION_RESUME_GUARD = prior; }
});

test("selected 504 with no wrapper expires across restart and fences every late claim", async () => {
  const prepared = await prepareTerminalResume(session("never-launched"), context);
  // Provisioning/drain time does not consume the external launch budget.
  assert.equal(resumeLeaseStatus(prepared.lease).deadline, null);
  const response = await launchManagedAgentTerminal("ghostty", { name: "test", prepared },
    async () => ({ ok: false, label: "Ghostty", status: 504 }));
  assert.equal(response.status, 504);
  assert.ok(existsSync(prepared.stateHome));
  await assert.rejects(prepareTerminalResume(session("never-launched"), context), /No additional terminal/);
  const restored = readResumeLease(prepared.lease.root, prepared.lease.id);
  const deadline = resumeLeaseStatus(restored).deadline!;
  reconcileResumeLeases(restored.root, deadline + 1);
  assert.equal(existsSync(restored.home), false);
  assert.equal(claimResumeLease(restored, process.pid, Date.now(), deadline - 1), false);
  assert.equal(reconcileResumeLeases(restored.root, deadline + 10).find((s) => s.lease.id === restored.id)?.state, "revoked");
});

test("a claimed or ambiguous owner retains credentials indefinitely and prevents duplicate resumes", async () => {
  const prepared = await prepareTerminalResume(session("claimed"), context);
  prepared.beginLaunch();
  assert.equal(claimResumeLease(prepared.lease, 1234567, 100), true);
  assert.equal(prepared.dispose(), false);
  reconcileResumeLeases(prepared.lease.root, Date.now() + 100 * RESUME_START_MS);
  assert.ok(existsSync(prepared.stateHome), "PID absence, reuse, and unavailable inventory grant no cleanup authority");
  await assert.rejects(prepareTerminalResume(session("claimed"), context), /may still be using/);
  assert.throws(() => completeResumeLease(prepared.lease, 1234567, 101), /does not own/);
  completeResumeLease(prepared.lease, 1234567, 100);
  assert.equal(existsSync(prepared.stateHome), false);
});

test("definite refusal revokes an unused home but a conflicting wrapper claim becomes unknown", async () => {
  for (const claimed of [false, true]) {
    const p = await prepareTerminalResume(session(`refused-${claimed}`), context);
    const result = await launchManagedAgentTerminal("tmux", { name: "test", prepared: p }, async () => {
      if (claimed) assert.equal(claimResumeLease(p.lease, 22, 33), true);
      return { ok: false, label: "tmux", status: 502 };
    });
    assert.equal(result.status, claimed ? 504 : 502);
    assert.equal(existsSync(p.stateHome), claimed);
    if (claimed) completeResumeLease(p.lease, 22, 33);
  }
});

for (const path of ["default", "selected"] as const) {
  for (const outcome of ["success", "refused", "timeout", "exception", "claimed-refusal", "intent-failure"] as const) {
    test(`${path} managed launcher owns the prepared command and lease for ${outcome}`, async () => {
      const { fakeMultiplexer, fakeEmulator, fakeTerminals, muxPane, OK } = await import("./helpers/terminal-fakes.ts");
      const { PLAIN_NAMES } = await import("../src/server/terminal/names.ts");
      const prepared = await prepareTerminalResume(session(`${path}-${outcome}`), context);
      const seen: Array<{ argv: readonly string[]; cwd: string; state: string }> = [];
      let begins = 0;
      let disposals = 0;
      const begin = prepared.beginLaunch;
      const dispose = prepared.dispose;
      prepared.beginLaunch = () => {
        begins++;
        if (outcome === "intent-failure") throw new Error("fixture intent write failure");
        begin();
      };
      prepared.dispose = () => { disposals++; return dispose(); };
      const backend = async (command: { argv: readonly string[]; cwd: string }) => {
        seen.push({ argv: command.argv, cwd: command.cwd, state: resumeLeaseStatus(prepared.lease).state });
        if (outcome === "exception") throw new Error("fixture transport disconnected");
        if (outcome === "claimed-refusal") assert.equal(claimResumeLease(prepared.lease, 42, 52), true);
        return { ok: outcome === "success", status: outcome === "success" ? 200 : outcome === "timeout" ? 504 : 502,
          outcomeUnknown: outcome === "timeout", label: "tmux", error: "fixture terminal response" };
      };
      const deps = fakeTerminals(fakeMultiplexer({
        // Exercise one attempt under an already unique name, without real terminal I/O.
        list: async () => [muxPane({ sessionName: "managed" })],
        sessions: { spawnDetached: backend, attachArgv: () => [], rename: async () => OK,
          kill: async () => OK, alive: null, closeIfOnlyPane: null, names: PLAIN_NAMES },
      }), fakeEmulator());
      const launch = () => path === "default"
        ? spawnManagedResume({ name: "managed", shortId: "attempt", prepared }, deps).then(() => 200)
        : launchManagedAgentTerminal("tmux", { name: "managed", prepared }, (_backend, command) => backend(command)).then((result) => result.status);
      try {
        let status: number;
        try { status = await launch(); } catch (error) {
          assert.ok(error instanceof TerminalLaunchError);
          status = error.outcomeUnknown ? 504 : 502;
        }
        const refused = outcome === "refused" || outcome === "intent-failure";
        assert.equal(status, outcome === "success" ? 200 : refused ? 502 : 504);
        assert.equal(begins, 1, "the launcher records intent exactly once");
        assert.deepEqual(seen, outcome === "intent-failure" ? [] : [{
          argv: prepared.wrappedArgv, cwd: prepared.cwd, state: "pending",
        }], "backend I/O sees only the prepared command, after durable launch intent");
        assert.equal(disposals, refused || outcome === "claimed-refusal" ? 1 : 0);
        assert.equal(existsSync(prepared.stateHome), !refused);
        if (outcome === "success") {
          await assert.rejects(launch(), (error) => error instanceof TerminalLaunchError && error.outcomeUnknown);
          assert.equal(seen.length, 1, "a repeated managed launch cannot spawn again");
          assert.equal(disposals, 0, "a repeat cannot revoke the first pending launch");
          assert.ok(existsSync(prepared.stateHome));
        }
      } finally {
        if (outcome === "claimed-refusal") completeResumeLease(prepared.lease, 42, 52);
        else dispose();
      }
    });
  }
}

test("interrupted provisioning, revocation and deletion reconcile idempotently", () => {
  const preparing = new Set<string>();
  const lease = createResumeLease(managedResumeRoot(), "crashed-provisioning", preparing);
  writeFileSync(join(lease.home, "loopback-token"), "fixture-only");
  reconcileResumeLeases(lease.root); // New daemon has no in-flight provisioning set.
  assert.equal(existsSync(lease.home), false);
  reconcileResumeLeases(lease.root);
  mkdirSync(lease.home, { mode: 0o700 }); // Deletion interrupted after its durable revoke.
  writeFileSync(join(lease.home, "leftover"), "fixture");
  reconcileResumeLeases(lease.root);
  assert.equal(existsSync(lease.home), false);
});

for (const ending of ["normal", "crash", "SIGHUP", "SIGINT", "SIGQUIT"] as const) test(`real wrapper ${ending} ${ending === "crash" ? "retains a surviving child" : "releases its home with an unambiguous inventory"}`, async () => {
  const crash = ending === "crash";
  const nativeId = `real-wrapper-${ending}`;
  const p = await prepareTerminalResume(session(nativeId), context);
  const marker = join(home, `agent-started-${ending}.json`);
  const stop = join(home, `agent-stop-${ending}`);
  const script = join(home, "agent.mjs");
  writeFileSync(script, `import {writeFileSync,renameSync,existsSync} from 'node:fs';
writeFileSync(${JSON.stringify(marker + ".tmp")},JSON.stringify({pid:process.pid,home:process.env.MISSION_HOME,native:process.env.MISSION_AGENT_SESSION_ID,sdk:process.env.MISSION_SESSION_ID,nodeMode:process.env.ELECTRON_RUN_AS_NODE}));
renameSync(${JSON.stringify(marker + ".tmp")},${JSON.stringify(marker)});
const t=setInterval(()=>{if(existsSync(${JSON.stringify(stop)}))clearInterval(t)},30);`);
  const configPath = join(p.stateHome, "launch.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, argv: [process.execPath, script] }));
  p.beginLaunch();
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  if (!crash) {
    // Parallel workers can start new orphans that correctly make real inventory ambiguous.
    // Isolate only this positive cleanup proof; crash and detached regressions use real ps.
    // Use shell builtins so cold Node startup cannot consume the guard's ps timeout.
    env.MISSION_PS_BIN = writeResumeProcessInventory(home);
  }
  const child = spawn(p.wrappedArgv[0]!, p.wrappedArgv.slice(1), { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    // The guard must claim the lease and start a second Node process before signals are safe.
    const readyDeadline = Date.now() + 30_000;
    while (Date.now() < readyDeadline && !existsSync(marker) && child.exitCode === null && child.signalCode === null) {
      await delay(50);
    }
    assert.ok(existsSync(marker), stderr || "the managed agent did not report startup");
    const observed = JSON.parse(readFileSync(marker, "utf8"));
    assert.equal(observed.home, p.stateHome);
    assert.equal(observed.native, nativeId);
    assert.equal(observed.sdk, undefined);
    assert.equal(observed.nodeMode, undefined, "owned Node mode must not reach the independent agent");
    reconcileResumeLeases(p.lease.root, Date.now() + RESUME_START_MS * 100);
    assert.ok(existsSync(configPath));
    if (crash) {
      child.kill("SIGKILL");
      await exited;
      process.kill(observed.pid, 0);
      reconcileResumeLeases(p.lease.root, Date.now() + RESUME_START_MS * 100);
      assert.ok(existsSync(configPath), "a dead wrapper cannot authorize removal of its live child's credentials");
      writeFileSync(stop, "stop");
      for (let i = 0; i < 100; i++) {
        try { process.kill(observed.pid, 0); } catch { break; }
        await delay(50);
      }
      assert.ok(existsSync(configPath), "child absence alone is not a completion receipt");
      return;
    }
    if (ending === "normal") writeFileSync(stop, "stop");
    else process.kill(-child.pid!, ending);
    assert.equal(await exited, ending === "normal" ? 0 : 1, stderr);
    assert.equal(existsSync(p.stateHome), false, "guard completion releases its home after the agent exits");
    const retry = await prepareTerminalResume(session(nativeId), context);
    retry.dispose();
  } finally {
    writeFileSync(stop, "stop");
    if (child.exitCode === null) child.kill("SIGTERM");
    await exited;
  }
});

// The work unit a resumed agent actually receives, through preparation and the real guard, in a
// pane whose terminal server already holds ANOTHER unit's id (docs/work-units.md).
for (const workUnitId of ["wu_01JD00000000000000000000AA", null] as const) test(`a resumed agent in a pane holding another WORK_UNIT_ID receives ${workUnitId ? "its own" : "none"}`, async () => {
  const nativeId = `work-unit-resume-${workUnitId ? "own" : "none"}`;
  const p = await prepareTerminalResume(session(nativeId), { ...context, workUnitId });
  assert.equal(p.workUnitId, workUnitId);
  const marker = join(home, `${nativeId}.json`);
  const script = join(home, `${nativeId}.mjs`);
  writeFileSync(script, `import {writeFileSync,renameSync} from 'node:fs';
writeFileSync(${JSON.stringify(marker + ".tmp")},JSON.stringify({workUnitId:process.env.WORK_UNIT_ID ?? null}));
renameSync(${JSON.stringify(marker + ".tmp")},${JSON.stringify(marker)});`);
  const configPath = join(p.stateHome, "launch.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, argv: [process.execPath, script] }));
  p.beginLaunch();
  // The same unambiguous inventory the real-wrapper cases use, so the guard's ps reads are quick.
  const env: NodeJS.ProcessEnv = { ...process.env, MISSION_PS_BIN: writeResumeProcessInventory(home), WORK_UNIT_ID: "wu_01JD00000000000000000000PN" };
  const child = spawn(p.wrappedArgv[0]!, p.wrappedArgv.slice(1), { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(code, 0, stderr);
  const observed = JSON.parse(readFileSync(marker, "utf8")) as { workUnitId: string | null };
  assert.equal(observed.workUnitId, workUnitId, "the resume's own decision, never the pane's");
});

for (const { doubleFork, signal } of [{ doubleFork: false, signal: null }, { doubleFork: true, signal: null },
  { doubleFork: false, signal: "SIGHUP" }] as const) test(`real wrapper retains credentials for a ${doubleFork ? "double-forked" : "detached"} descendant${signal ? " after " + signal : ""}`, { timeout: 30_000 }, async (t) => {
  const nativeId = `detached-${doubleFork}-${signal}`;
  writeFileSync(join(home, "token"), "fixture-only-loopback-credential", { mode: 0o600 });
  const p = await prepareTerminalResume(session(nativeId), context);
  const marker = join(home, `${nativeId}.json`);
  const check = `${marker}.check`, result = `${marker}.result`, stop = `${marker}.stop`;
  const descendantScript = join(home, `descendant-${doubleFork}.mjs`);
  // Keep the signal case slower than the old three-second startup assumption. Signal
  // delivery must wait for readiness, including cold inventory and process startup.
  writeFileSync(descendantScript, `import {writeFileSync,renameSync,existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
${signal ? "await new Promise(resolve=>setTimeout(resolve,4000));" : ""}
writeFileSync(${JSON.stringify(marker + ".tmp")},JSON.stringify({pid:process.pid,home:process.env.MISSION_HOME}));
renameSync(${JSON.stringify(marker + ".tmp")},${JSON.stringify(marker)});
const t=setInterval(()=>{
  if(existsSync(${JSON.stringify(stop)})){clearInterval(t);return;}
  if(existsSync(${JSON.stringify(check)})&&!existsSync(${JSON.stringify(result)})){
    let usable=false;try{usable=readFileSync(join(process.env.MISSION_HOME,'loopback-token'),'utf8').length>0;}catch{}
    // Existence signals completion to the parent, so publish only the finished result.
    writeFileSync(${JSON.stringify(result + ".tmp")},String(usable));
    renameSync(${JSON.stringify(result + ".tmp")},${JSON.stringify(result)});
  }
},30);`);
  const spawnDescendant = `import {spawn} from 'node:child_process';
spawn(process.execPath,[${JSON.stringify(descendantScript)}],{detached:true,stdio:'ignore',env:process.env}).unref();`;
  const intermediate = join(home, `intermediate-${doubleFork}.mjs`);
  writeFileSync(intermediate, spawnDescendant);
  const agentScript = join(home, `detaching-agent-${doubleFork}.mjs`);
  writeFileSync(agentScript, `import {existsSync} from 'node:fs';
${doubleFork ? `import {spawn} from 'node:child_process';
const middle=spawn(process.execPath,[${JSON.stringify(intermediate)}],{detached:true,stdio:'ignore',env:process.env});
await new Promise(resolve=>middle.once('exit',resolve));` : spawnDescendant}
await new Promise(resolve=>{const t=setInterval(()=>{if(existsSync(${JSON.stringify(marker)})){clearInterval(t);resolve();}},30);});
${signal ? "await new Promise(()=>setInterval(()=>{},1000));" : ""}`);
  const configPath = join(p.stateHome, "launch.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, argv: [process.execPath, agentScript] }));
  p.beginLaunch();
  const guard = spawn(p.wrappedArgv[0]!, p.wrappedArgv.slice(1), { env: process.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  guard.stderr.on("data", (data) => { stderr += data; });
  const exited = new Promise((resolve) => guard.once("exit", resolve));
  t.after(async () => {
    writeFileSync(stop, "stop");
    if (guard.exitCode === null) guard.kill("SIGTERM");
    await exited;
    // A signalled wrapper can exit before its agent. Reap this fixture's remaining
    // foreground group so inherited stdout/stderr cannot keep the test worker alive.
    try { process.kill(-guard.pid!, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    if (existsSync(marker)) {
      const { pid } = JSON.parse(readFileSync(marker, "utf8"));
      for (let i = 0; i < 100; i++) {
        try { process.kill(pid, 0); } catch { break; }
        await delay(30);
      }
    }
  });
  if (signal) {
    const readyDeadline = Date.now() + 15_000;
    while (Date.now() < readyDeadline && !existsSync(marker) && guard.exitCode === null) await delay(30);
    assert.ok(existsSync(marker), stderr);
    process.kill(-guard.pid!, signal);
  }
  assert.equal(await exited, signal ? 1 : 0, stderr);
  assert.ok(existsSync(marker), "the descendant started before its parents exited");
  const observed = JSON.parse(readFileSync(marker, "utf8"));
  process.kill(observed.pid, 0);
  assert.equal(observed.home, p.stateHome);
  assert.ok(existsSync(configPath), "agent exit must not remove a detached descendant's environment");
  assert.equal(resumeLeaseStatus(p.lease).state, "claimed");
  reconcileResumeLeases(p.lease.root, Date.now() + RESUME_START_MS * 100);
  assert.ok(existsSync(configPath), "an ambiguous descendant prevents age-based cleanup after restart");
  await assert.rejects(prepareTerminalResume(session(nativeId), context), /unresolved|already|still/i);
  writeFileSync(check, "check credentials after guard exit");
  for (let i = 0; i < 100 && !existsSync(result); i++) await delay(30);
  assert.equal(readFileSync(result, "utf8"), "true", "the surviving descendant can still read its Mission credential");
});

test("symlinks, foreign locators and corrupt records cannot authorize deletion", () => {
  const state = join(home, "foreign-state"); mkdirSync(state);
  const root = resumeLeaseRoot(state);
  try {
    const lease = createResumeLease(root, "foreign", new Set());
    const outside = join(home, "outside"); mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "safe");
    assert.throws(() => revokeResumeLease({ ...lease, home: outside }), /foreign/);
    rmSync(lease.home, { recursive: true });
    symlinkSync(outside, lease.home);
    assert.throws(() => revokeResumeLease(lease), /unsafe/);
    assert.equal(readFileSync(join(outside, "keep"), "utf8"), "safe");
    writeFileSync(join(root, "leases", lease.id, "lease.json"), JSON.stringify({ ...lease, home: outside }));
    assert.throws(() => reconcileResumeLeases(root), /malformed/);
    assert.throws(() => readResumeLease(root, "../../outside"), /invalid/);
    assert.ok(existsSync(join(outside, "keep")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("claim versus revoke is exclusive across processes", async () => {
  const module = pathToFileURL(join(process.cwd(), "src/server/terminal/resume-lease.ts")).href;
  const contender = join(home, "contender.mjs");
  writeFileSync(contender, `import { readResumeLease, claimResumeLease, revokeResumeLease } from ${JSON.stringify(module)};
const [root,id,action]=process.argv.slice(2); const l=readResumeLease(root,id);
const won=action==='claim'?claimResumeLease(l,process.pid,123):revokeResumeLease(l);
process.stdout.write(String(won));`);
  for (let i = 0; i < 8; i++) {
    const lease = createResumeLease(managedResumeRoot(), `race-${i}`, new Set());
    beginResumeLaunch(lease);
    const run = (action: string) => childOutput(process.execPath, ["--import", "tsx", contender, lease.root, lease.id, action]);
    const [claim, revoke] = await Promise.all([run("claim"), run("revoke")]);
    assert.equal(Number(claim.stdout === "true") + Number(revoke.stdout === "true"), 1);
    const status = resumeLeaseStatus(lease);
    if (status.state === "claimed") {
      assert.ok(existsSync(lease.home));
      completeResumeLease(lease, status.owner!.pid, status.owner!.startMs);
    } else assert.equal(existsSync(lease.home), false);
  }
});

async function childOutput(bin: string, args: string[]) {
  const child = spawn(bin, args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.on("data", (data) => { stderr += data; });
  const code = await new Promise((resolve, reject) => { child.on("exit", resolve); child.on("error", reject); });
  assert.equal(code, 0, stderr);
  return { stdout, stderr };
}
