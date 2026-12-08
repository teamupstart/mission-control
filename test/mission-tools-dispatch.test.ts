import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkTask } from "./helpers/session-fixture.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = realpathSync(tempDir("mission-tools-dispatch-"));
process.env.MISSION_HOME = home;
process.env.MISSION_PI_EXTENSION = join(home, "missing-extension.js");
process.env.MISSION_PORT = "7317";
process.env.MISSION_PRODUCT_ISSUE_CLIENT = "browser";
process.env.MISSION_CLAUDE_BIN = "/bin/echo";
process.env.MISSION_CODEX_BIN = "/bin/echo";
process.env.MISSION_PI_BIN = "/bin/echo";
process.env.MISSION_MCP_SERVER = join(home, "server.mjs");
process.env.MISSION_CODEX_HOOK = join(home, "codex-hook.mjs");
writeFileSync(process.env.MISSION_CODEX_HOOK, "// Registration fixture.\n");
writeFileSync(process.env.MISSION_MCP_SERVER, "// Only registration is under test.\n");

const { Registry } = await import("../src/server/registry.ts");
const { Dispatcher } = await import("../src/server/dispatcher.ts");
const { prepareTaskRepositories } = await import("../src/server/task-repository-preparation.ts");
const { missionToolsAvailability } = await import("../src/server/mission-tools.ts");
const { setHarnessesConfig } = await import("../src/server/harnesses.ts");
const roots: string[] = [home];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function repo() {
  const fixture = mkOriginAndClone("mission-tools-repo-");
  roots.push(fixture.root);
  return fixture.clone;
}

function assertCodexRoutingHook(argv: readonly string[], privateInstructions?: string) {
  const marked = argv.filter(arg => arg.includes("--mission-input-guidance"));
  assert.equal(marked.length, 1);
  assert.match(marked[0]!, /^hooks\.SessionStart=/);
  assert.ok(!argv.some(arg => arg.startsWith("developer_instructions=")));
  if (privateInstructions) assert.ok(!argv.some(arg => arg.includes(privateInstructions)));
}

for (const kind of ["plan", "scout"] as const) {
  test(`Pi ${kind} is refused at preparation without a worktree`, async () => {
    const clone = repo();
    const before = gitIn(clone, "worktree", "list", "--porcelain");
    const result = await prepareTaskRepositories({
      primary: clone, extras: [], agent: "pi", kind, shortNameSelectors: "none",
    });
    assert.equal(result.ok, false);
    if (result.ok) assert.fail("Pi tools are unavailable");
    assert.equal(result.status, 400);
    assert.match(result.error, /integration for Pi is not installed/);
    assert.doesNotMatch(result.error, /bundle|npm run build/);
    assert.equal(gitIn(clone, "worktree", "list", "--porcelain"), before);
    assert.equal(existsSync(join(home, "worktrees")), false);
  });
}

for (const kind of ["plan", "scout", "ship"] as const) {
  test(`Pi terminal ${kind} without a healthy extension fails before bases, leases, or spawn`, async () => {
    const clone = repo();
    const registry = new Registry();
    const id = `pi-${kind}`;
    registry.upsertTask(mkTask({ id, kind, agent: "pi", status: "backlog", repoRoot: clone }));
    const before = gitIn(clone, "worktree", "list", "--porcelain");
    let touched = false;
    const fail = async (): Promise<never> => { touched = true; throw new Error("resource boundary crossed"); };
    await new Dispatcher(registry, async (task) => { assert.equal(task.worktreePath, null); }, {
      resolveRuntime: () => "terminal",
      resolveBases: fail,
      spawn: fail,
    }).dispatch(id);
    const task = registry.getTask(id)!;
    assert.equal(touched, false, "refusal must precede provisioning, not acquire and clean it up afterwards");
    assert.equal(task.status, "failed");
    assert.match(task.error!, /integration for Pi is not installed/);
    assert.doesNotMatch(task.error!, /bundle|npm run build/);
    assert.equal(task.worktreePath, null);
    assert.equal(gitIn(clone, "worktree", "list", "--porcelain"), before);
    assert.equal(existsSync(join(home, "worktrees")), false);
  });
}

test("one machine probe can satisfy availability without changing Pi's MCP client", async () => {
  let calls = 0;
  assert.deepEqual(await missionToolsAvailability("pi", () => { calls++; return true; }), {
    available: true, reason: null,
  });
  assert.equal(calls, 1);
  assert.equal((await missionToolsAvailability("pi")).available, false);
  for (const agent of ["claude", "codex"] as const) {
    assert.equal((await missionToolsAvailability(agent, () => { throw new Error("not machine scoped"); })).available, true);
  }
  assert.equal((await prepareTaskRepositories({
    primary: repo(), extras: [], agent: "pi", kind: "ship", shortNameSelectors: "none",
  })).ok, true);
});

for (const agent of ["claude", "codex"] as const) {
  test(`${agent} dispatch argv matches the launch contract fixture`, async () => {
    const clone = repo();
    setHarnessesConfig({ autoModeOnDispatch: true });
    const registry = new Registry();
    const id = `argv-${agent}`;
    registry.upsertTask(mkTask({ id, agent, repoRoot: clone, title: "Argv contract" }));
    const captured: { argv: string[] | null } = { argv: null };
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "terminal",
      readCodexTerminalConfig: async () => ({ config: { developer_instructions: "Keep the configured instruction.", mcp_servers: { "mission-control": { default_tools_approval_mode: "approve" } } }, layers: [] }),
      verifyMissionMcpTools: async () => ({ ok: true }),
      spawn: async (_label, _short, _cwd, _bin, args) => {
        captured.argv = [...args!];
        throw new Error("captured at the spawn boundary");
      },
    }).dispatch(id, { missionMcp: { tools: ["request_input", "submit_ensemble_result"] } });
    const argv = captured.argv;
    assert.ok(argv, registry.getTask(id)?.error ?? "spawn must receive argv");
    if (agent === "codex") assertCodexRoutingHook(argv, "Keep the configured instruction.");
    // Originally captured from dispatcher.ts at cc709c01; now includes the shared Go cache.
    // Only machine paths, the inherited PATH, cache and temporary credential locations vary.
    // Every flag, other value, ordering and escaped byte is pinned.
    const stable = argv.map((arg) => arg
      .replace(/"PATH"="[^"]*"/, '"PATH"="<PATH>"')
      .replace(/"GOCACHE"="(?:\\.|[^"\\])*"/, '"GOCACHE"="<GO_CACHE>"')
      .replace(/"MISSION_HOME"="[^"]*"/, '"MISSION_HOME"="<AGENT_HOME>"')
      .replace(/"MISSION_SCOUT_SUBMISSION_CREDENTIAL_FILE"="[^"]*"/,
        '"MISSION_SCOUT_SUBMISSION_CREDENTIAL_FILE"="<CREDENTIAL_FILE>"'));
    const serialized = JSON.stringify(stable, null, 2)
      .replaceAll(home, "<STATE_HOME>")
      .replaceAll(process.cwd(), "<CHECKOUT>")
      .replaceAll(process.execPath, "<NODE>");
    const fixture = new URL(`./fixtures/mission-tools-${agent}-argv.json`, import.meta.url);
    // Regenerate from the real dispatch boundary with MISSION_UPDATE_DISPATCH_FIXTURES=1.
    if (process.env.MISSION_UPDATE_DISPATCH_FIXTURES === "1") writeFileSync(fixture, serialized + "\n");
    assert.equal(serialized + "\n", readFileSync(fixture, "utf8"));
  });
}

for (const [mode, behavior, error] of [
  ["allowed", "admits an explicit input allowlist", null],
  ["stalled", "times out before terminal spawn", /Codex configuration probe timed out/],
  ["rejected", "reports a config/read RPC rejection before terminal spawn", /scripted config read rejection/],
] as const) {
  test(`Codex terminal subprocess probe ${behavior} and closes`, { timeout: 35_000 }, async (t) => {
    const probeDir = tempDir("codex-terminal-probe-");
    const bin = join(probeDir, "codex-probe");
    const trace = join(probeDir, "trace.jsonl");
    writeFileSync(bin, String.raw`#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const record = (event) => appendFileSync(${JSON.stringify(trace)}, JSON.stringify(event) + "\n");
record({ kind: "start", pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2) });
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  record({ kind: "request", method: request.method, params: request.params });
  if (request.method === "config/read") {
    if (${mode === "stalled"}) return;
    if (${mode === "rejected"}) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "scripted config read rejection" },
      }) + "\n");
      return;
    }
  }
  const result = request.method === "initialize" ? {} : { config: {
    developer_instructions: "Keep my instructions.",
    mcp_servers: { "mission-control": { enabled_tools: ["request_input", "request_plan_decisions"], default_tools_approval_mode: "approve" } },
  }, layers: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
});
input.on("close", () => record({ kind: "stdin-closed" }));
`, { mode: 0o755 });
    const previousBin = process.env.MISSION_CODEX_BIN;
    process.env.MISSION_CODEX_BIN = bin;
    t.after(() => {
      if (previousBin === undefined) delete process.env.MISSION_CODEX_BIN;
      else process.env.MISSION_CODEX_BIN = previousBin;
    });

    const registry = new Registry();
    const id = `codex-probe-${mode}`;
    registry.upsertTask(mkTask({ id, agent: "codex", repoRoot: repo() }));
    const launch = { cwd: "", args: [] as string[] };
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "terminal",
      verifyMissionMcpTools: async () => ({ ok: true }),
      spawn: async (_label, _short, cwd, _bin, args) => {
        launch.cwd = cwd;
        launch.args = [...args!];
        throw new Error("captured terminal launch");
      },
    }).dispatch(id);

    assert.ok(existsSync(trace), registry.getTask(id)?.error ?? "the app-server probe must record its startup");
    const records = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const [start, initialize, read, closed] = records;
    assert.equal(start.kind, "start");
    assert.equal(start.args[0], "app-server");
    assert.ok(start.args.some((arg: string) => arg.startsWith("mcp_servers.mission-control.command=")));
    assert.equal(initialize.method, "initialize");
    assert.equal(initialize.params.clientInfo.name, "mission_control_dispatch");
    assert.deepEqual(read, { kind: "request", method: "config/read", params: { cwd: start.cwd, includeLayers: true } });
    assert.deepEqual(closed, { kind: "stdin-closed" });
    assert.equal(records.length, 4);
    assert.throws(() => process.kill(start.pid, 0), { code: "ESRCH" });

    const task = registry.getTask(id)!;
    if (error) {
      assert.equal(launch.cwd, "", "terminal was never spawned");
      assert.equal(task.status, "failed");
      assert.match(task.error ?? "", /Could not check Codex's effective operator input tools:/);
      assert.match(task.error ?? "", error);
    } else {
      assert.equal(realpathSync(launch.cwd), realpathSync(start.cwd));
      assertCodexRoutingHook(launch.args, "Keep my instructions.");
      assert.match(task.error ?? "", /captured terminal launch/);
    }
  });
}

test("Codex terminal refuses effective filters that conflict with inbox routing", async () => {
  for (const [filter, reason] of [
    [{ enabled_tools: ["request_input"] }, /enabled_tools excludes request_plan_decisions/],
    [{ enabled_tools: ["request_plan_decisions"] }, /enabled_tools excludes request_input/],
    [{ disabled_tools: ["request_input"] }, /disabled_tools disables request_input/],
    [{ enabled_tools: ["request_input", "request_plan_decisions"], disabled_tools: ["request_plan_decisions"] }, /disabled_tools disables request_plan_decisions/],
    [{ enabled: false }, /enabled disables the server/],
  ] as const) {
    const registry = new Registry();
    const id = "codex-input-filter";
    registry.upsertTask(mkTask({ id, agent: "codex", repoRoot: repo() }));
    let spawned = false;
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "terminal",
      readCodexTerminalConfig: async (_bin, args) => {
        assert.ok(args.some(arg => arg.startsWith("mcp_servers.mission-control.command=")));
        return { config: { mcp_servers: { "mission-control": filter } } };
      },
      spawn: async () => { spawned = true; throw new Error("unexpected terminal launch"); },
    }).dispatch(id);
    const task = registry.getTask(id)!;
    assert.equal(spawned, false, "Codex must not start with a filtered input tool");
    assert.equal(task.status, "failed");
    assert.match(task.error ?? "", reason);
  }
});

for (const [name, config, reason] of [
  ["malformed effective config", { config: [] }, /did not report its effective MCP configuration/],
  ["malformed tool filters", { config: { mcp_servers: { "mission-control": { enabled_tools: "request_input" } } } }, /invalid tool filters for mcp_servers\.mission-control/],
  ["disabled startup hooks", { config: { features: { hooks: false }, mcp_servers: { "mission-control": { default_tools_approval_mode: "approve" } } }, layers: [] }, /Codex has disabled hooks/],
  ["missing configuration layers", { config: { mcp_servers: { "mission-control": { default_tools_approval_mode: "approve" } } } }, /did not report its configuration layers/],
] as const) {
  test(`Codex terminal refuses ${name} before spawn`, async () => {
    const registry = new Registry();
    const id = "codex-invalid-config";
    registry.upsertTask(mkTask({ id, agent: "codex", repoRoot: repo() }));
    let spawned = false;
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "terminal",
      readCodexTerminalConfig: async () => config,
      spawn: async () => { spawned = true; throw new Error("unexpected terminal launch"); },
    }).dispatch(id);
    const task = registry.getTask(id)!;
    assert.equal(spawned, false);
    assert.equal(task.status, "failed");
    assert.match(task.error ?? "", reason);
  });
}

test("Codex terminal refuses native MCP approval for inbox tools before spawn", async () => {
  const cases = [
    [{}, /native approval for request_input, request_plan_decisions/],
    [{ default_tools_approval_mode: "approve", tools: { request_plan_decisions: { approval_mode: "prompt" } } }, /native approval for request_plan_decisions/],
  ] as const;
  for (const [server, reason] of cases) {
    const registry = new Registry();
    const id = "codex-input-approval";
    registry.upsertTask(mkTask({ id, agent: "codex", repoRoot: repo() }));
    setHarnessesConfig({ autoModeOnDispatch: true });
    let spawned = false;
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "terminal",
      readCodexTerminalConfig: async () => ({ config: { mcp_servers: { "mission-control": server } } }),
      spawn: async () => { spawned = true; throw new Error("unexpected terminal launch"); },
    }).dispatch(id);
    assert.equal(spawned, false);
    const task = registry.getTask(id)!;
    assert.equal(task.status, "failed");
    assert.match(task.error ?? "", reason);
    assert.match(task.error ?? "", /approval_mode = "approve"/);
  }
});

test("Codex terminal applies the launch permission posture to the inbox approval check", async () => {
  const fullAccess = { approval_policy: "never", sandbox_mode: "danger-full-access" };
  const namedFullAccess = { approval_policy: "never", default_permissions: ":danger-full-access" };
  const approvalRequired = /native approval for request_input, request_plan_decisions/;
  for (const { auto, config, layers = [], refusal } of [
    { auto: false, config: fullAccess },
    { auto: false, config: namedFullAccess },
    { auto: true, config: fullAccess, refusal: approvalRequired },
    { auto: false, config: { ...fullAccess, sandbox_mode: "workspace-write" }, refusal: approvalRequired },
    { auto: false, config: { ...fullAccess, approval_policy: "on-request" }, refusal: approvalRequired },
    { auto: false, config: { ...fullAccess, mcp_servers: { "mission-control": { enabled_tools: ["request_input"] } } },
      refusal: /enabled_tools excludes request_plan_decisions/ },
    { auto: false, config: fullAccess,
      layers: [{ name: { type: "project" }, config: { approval_policy: "on-request" }, disabledReason: "Project not trusted." }],
      refusal: /folder trust disables/ },
  ]) {
    const registry = new Registry();
    const id = "codex-terminal-permission-posture";
    registry.upsertTask(mkTask({ id, agent: "codex", repoRoot: repo() }));
    setHarnessesConfig({ autoModeOnDispatch: auto });
    let spawned = false;
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "terminal",
      readCodexTerminalConfig: async () => ({ config, layers }),
      verifyMissionMcpTools: async () => ({ ok: true }),
      spawn: async (_label, _short, _cwd, _bin, args) => {
        spawned = true;
        assert.doesNotMatch(args!.join(" "), /--sandbox|--ask-for-approval/);
        assertCodexRoutingHook(args!);
        throw new Error("captured terminal launch");
      },
    }).dispatch(id);
    const error = registry.getTask(id)?.error ?? "";
    assert.equal(spawned, !refusal);
    assert.match(error, refusal ?? /captured terminal launch/);
  }
});

test("Codex terminal leaves project instructions to Codex while checking the folder trust boundary", async () => {
  const projectInstructions = "Keep the instructions from the trusted project.";
  const name = { type: "project", dotCodexFolder: "/checkout/.codex" };
  const disabledReason = "The project configuration is disabled until the folder is trusted.";
  for (const { config, disabled, refuse } of [
    { config: { developer_instructions: projectInstructions }, disabled: true, refuse: false },
    { config: { mcp_servers: { "mission-control": { disabled_tools: ["request_plan_decisions"] } } }, disabled: true, refuse: true },
    { config: { features: { hooks: false } }, disabled: true, refuse: true },
    { config: { mcp_servers: { other: { command: "other" } } }, disabled: true, refuse: false },
    { config: { developer_instructions: projectInstructions }, disabled: false, refuse: false },
  ]) {
    const registry = new Registry();
    const id = "codex-project-trust";
    registry.upsertTask(mkTask({ id, agent: "codex", repoRoot: repo() }));
    let spawned = false;
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "terminal",
      readCodexTerminalConfig: async () => ({
        config: {
          developer_instructions: disabled ? null : projectInstructions,
          mcp_servers: { "mission-control": { default_tools_approval_mode: "approve" } },
        },
        layers: [{ name, config, ...(disabled ? { disabledReason } : {}) }],
      }),
      verifyMissionMcpTools: async () => ({ ok: true }),
      spawn: async (_label, _short, _cwd, _bin, args) => {
        spawned = true;
        assertCodexRoutingHook(args!, projectInstructions);
        throw new Error("captured terminal launch");
      },
    }).dispatch(id);

    const error = registry.getTask(id)?.error ?? "";
    if (refuse) {
      assert.equal(spawned, false, "terminal was never spawned with an unsettled configuration");
      assert.match(error, /folder trust.*\/checkout\/\.codex\/config\.toml/);
    } else {
      assert.match(error, /captured terminal launch/);
      assert.equal(spawned, true);
    }
  }
});

test("Codex terminal dispatch refuses to start when its guidance hook is missing", async (t) => {
  const originalHook = process.env.MISSION_CODEX_HOOK;
  process.env.MISSION_CODEX_HOOK = join(home, "missing-codex-hook.mjs");
  t.after(() => { process.env.MISSION_CODEX_HOOK = originalHook; });
  const registry = new Registry();
  const id = "codex-missing-guidance-hook";
  registry.upsertTask(mkTask({ id, agent: "codex", repoRoot: repo() }));
  await new Dispatcher(registry, async () => {}, {
    resolveRuntime: () => "terminal",
    readCodexTerminalConfig: async () => { assert.fail("missing hook must refuse before configuration probing"); },
    verifyMissionMcpTools: async () => ({ ok: true }),
    spawn: async () => { assert.fail("missing hook must refuse before terminal spawn"); },
  }).dispatch(id);
  assert.match(registry.getTask(id)?.error ?? "", /Mission Control Codex hook is missing/);
});

test("workflow-required evidence is refused early, while one successful probe reaches Pi's launch", async () => {
  const clone = repo();
  const registry = new Registry();
  registry.upsertTask(mkTask({ id: "workflow-pi", agent: "pi", repoRoot: clone }));
  let bases = 0;
  await new Dispatcher(registry, async () => {}, {
    workflowEvidenceEnabled: () => true,
    resolveBases: async () => { bases++; throw new Error("too late"); },
  }).dispatch("workflow-pi");
  assert.equal(bases, 0);
  assert.match(registry.getTask("workflow-pi")!.error!, /integration for Pi is not installed/);

  registry.upsertTask(mkTask({ id: "installed-pi", agent: "pi", repoRoot: clone }));
  let probes = 0;
  let verified = 0;
  let spawned = false;
  await new Dispatcher(registry, async () => {}, {
    piExtensionInstalled: async () => { probes++; return true; },
    verifyMissionMcpTools: async () => { verified++; return { ok: true }; },
    spawn: async () => { spawned = true; throw new Error("captured Pi launch"); },
  }).dispatch("installed-pi", { missionMcp: { tools: ["request_input"] } });
  assert.equal(probes, 1, "preparation and launch must use one installation reading");
  assert.equal(verified, 1, "an extension still owes the existing bundle tool check");
  assert.equal(spawned, true, registry.getTask("installed-pi")!.error!);
});

test("a terminal Gemini carries Mission tools and standing instructions in its own launch home", async () => {
  // Gemini CLI 0.72.1 has no flag for an MCP server or for system text, so a terminal launch
  // carries both in a private `GEMINI_CLI_HOME`: Mission's server in a copy of the operator's
  // settings, the standing block in its global `GEMINI.md`. Nothing on the machine is consulted.
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { GEMINI_INTEGRATION_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  process.env.MISSION_GEMINI_BIN = "/bin/echo";
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: true }).ok, true);
  try {
    const clone = repo();
    const registry = new Registry();
    const standingInstructions = async () => ({ text: "Never force-push.", mechanism: "gemini-home-memory" as const, sources: [] });
    // Read while the launch's state home still exists; a failed launch removes it.
    const capture = (args: readonly string[], env: Readonly<Record<string, string>> | undefined) => {
      const home = env?.GEMINI_CLI_HOME ?? "";
      const settings = home && existsSync(join(home, ".gemini", "settings.json"))
        ? readFileSync(join(home, ".gemini", "settings.json"), "utf8")
        : "";
      const memory = home && existsSync(join(home, ".gemini", "GEMINI.md")) ? readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8") : "";
      const policy = args.includes("--policy") ? readFileSync(args[args.indexOf("--policy") + 1]!, "utf8") : "";
      return { args: [...args], home, settings, memory, policy };
    };

    // A scout, which requires Mission's tools: the server rides the launch home, with the
    // trust it starts under and the policy its operator-input tools run under.
    registry.upsertTask(mkTask({ id: "gemini-terminal-scout", kind: "scout", agent: "gemini", status: "backlog", repoRoot: clone }));
    let scout: ReturnType<typeof capture> | null = null;
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "terminal",
      standingInstructions,
      verifyMissionMcpTools: async () => ({ ok: true }),
      spawn: async (_label, _short, _cwd, _bin, args, _stateHome, _backend, env) => {
        scout = capture(args ?? [], env);
        throw new Error("captured terminal launch");
      },
    }).dispatch("gemini-terminal-scout");
    assert.match(registry.getTask("gemini-terminal-scout")!.error!, /captured terminal launch/);
    const launched = scout ?? capture([], undefined);
    assert.ok(launched.args.includes("--skip-trust"), JSON.stringify(launched.args));
    assert.match(launched.policy, /mcpName = "mission-control"\ntoolName = "request_input"/);
    // The launch's own descriptor: the bundled server, with the loopback route as explicit env.
    const servers = (JSON.parse(launched.settings) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    }).mcpServers;
    assert.equal(servers["mission-control"]?.args.length, 1, launched.settings);
    assert.ok(servers["mission-control"]?.env.MISSION_PORT, launched.settings);
    assert.equal(launched.memory, "Never force-push.\n");

    // An ordinary task carries the operator-input tools the same way, as every launch-scoped
    // harness's dispatch does, so its questions reach the inbox rather than the pane.
    registry.upsertTask(mkTask({ id: "gemini-plain", agent: "gemini", status: "backlog", repoRoot: clone }));
    let plain: ReturnType<typeof capture> | null = null;
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "terminal",
      standingInstructions,
      verifyMissionMcpTools: async () => ({ ok: true }),
      spawn: async (_label, _short, _cwd, _bin, args, _stateHome, _backend, env) => {
        plain = capture(args ?? [], env);
        throw new Error("captured plain launch");
      },
    }).dispatch("gemini-plain");
    assert.match(registry.getTask("gemini-plain")!.error!, /captured plain launch/);
    const ordinary = plain ?? capture([], undefined);
    assert.ok(ordinary.args.includes("--skip-trust"), JSON.stringify(ordinary.args));
    assert.match(ordinary.settings, /"mission-control"/);
    assert.equal(ordinary.memory, "Never force-push.\n");

    // The same scout on the Agent SDK runtime passes the availability check and reaches provisioning.
    registry.upsertTask(mkTask({ id: "gemini-sdk-scout", kind: "scout", agent: "gemini", status: "backlog", repoRoot: clone }));
    let reached = false;
    await new Dispatcher(registry, async () => {}, {
      resolveRuntime: () => "sdk",
      resolveBases: async () => { reached = true; throw new Error("captured after the tools check"); },
    }).dispatch("gemini-sdk-scout");
    assert.equal(reached, true, registry.getTask("gemini-sdk-scout")!.error!);
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: false });
    delete process.env.MISSION_GEMINI_BIN;
  }
});
