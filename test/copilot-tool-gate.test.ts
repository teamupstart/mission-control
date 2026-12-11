import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { after, test } from "node:test";
import { Hono } from "hono";
import { tempDir } from "./temp-root.mjs";

// Contract C2: Copilot's tool list, the requirement it launches with, and the daemon gate that
// refuses any other Mission MCP call from its session with `copilot_tool_not_allowed`. Also the
// launch composition order of its standing instructions (persona, digest, the operator's).

const home = tempDir("mission-copilot-tool-gate-");
process.env.HARNESS_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const db = await import("../src/server/db.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { copilotToolGate, COPILOT_TOOL_NOT_ALLOWED } = await import("../src/server/copilot/tool-gate.ts");
const {
  COPILOT_MISSION_MCP_TOOLS,
  MISSION_MCP_TOOLS,
  copilotToolAllowed,
  kindMissionMcpRequirement,
  withSystemResidentTools,
} = await import("../src/server/mission-mcp.ts");
const { MISSION_MCP_CALLER_HEADER, MISSION_MCP_TOOL_HEADER, missionMcpCallTag } = await import("../src/shared/mission-mcp-calls.ts");
const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
const { COPILOT_PROFILE_ID } = await import("../src/server/copilot/supervisor.ts");
const { COPILOT_KNOWLEDGE_HEADING, composeResidentLaunch, residentStandingSection } = await import("../src/server/residents/launch.ts");
const { COPILOT_DIGEST } = await import("../src/server/copilot/knowledge.generated.ts");
const { SERVICE_VERSION } = await import("../src/server/version.ts");

const registry = new Registry();
const stopCredentials = maintainScoutSessionCredentials(registry);
after(() => {
  stopCredentials();
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

/** The Never list in section 5 of `docs/plans/copilot/plan.md`. */
const NEVER = [
  "control_session", "request_session_control", "read_sessions", "respond_to_file_comments",
  "submit_workflow_evidence", "save_plan", "publish_plan", "request_plan_decisions",
  "adopt_pipeline_run", "trigger_workflow_action",
];
/** Act tools a later phase may allow; refused in this one. */
const ACT = ["create_task", "dispatch_task", "update_task", "create_schedule", "post_report", "request_input"];

test("every listed tool is a real Mission MCP tool, and none is on the Never list", () => {
  for (const entry of COPILOT_MISSION_MCP_TOOLS) {
    const tool = entry.split(":")[0]!;
    assert.ok((MISSION_MCP_TOOLS as readonly string[]).includes(tool), `${entry} is a Mission MCP tool`);
    assert.equal(NEVER.includes(tool), false, `${entry} is not a Never tool`);
  }
  for (const tool of [...NEVER, ...ACT]) assert.equal(copilotToolAllowed(tool), false, tool);
});

test("a system resident launches with its own tool list alone, and other residents are unchanged", () => {
  const task = mkTask({ id: "resident-task", kind: "resident" });
  const kind = kindMissionMcpRequirement(task, null, false, false);
  const system = withSystemResidentTools(kind, true)!.tools;
  for (const tool of NEVER) assert.equal(system.includes(tool as never), false, `${tool} is not pre-approved`);
  assert.equal(system.includes("propose_resident_instruction_changes"), false, "the resident kind's Act tool is not inherited");
  assert.ok(system.includes("copilot_search_docs"));
  assert.ok(system.includes("mission_settings"), "a per-action tool is pre-approved by name; the gate checks its action");
  assert.equal(withSystemResidentTools(kind, false), kind);
});

test("mission_settings is matched per action: find and get pass, set does not", () => {
  assert.equal(missionMcpCallTag("mission_settings", { operation: "find", query: "voice" }), "mission_settings:find");
  assert.equal(missionMcpCallTag("mission_settings", { operation: "set", key: "k", value: 1 }), "mission_settings:set");
  assert.equal(missionMcpCallTag("mission_settings", {}), "mission_settings:unknown");
  assert.equal(missionMcpCallTag("list_tasks", { operation: "set" }), "list_tasks");
  assert.equal(copilotToolAllowed("mission_settings:find"), true);
  assert.equal(copilotToolAllowed("mission_settings:get"), true);
  assert.equal(copilotToolAllowed("mission_settings:set"), false);
  assert.equal(copilotToolAllowed("mission_settings"), false);
  assert.equal(copilotToolAllowed(undefined), false);
});

/** A live SDK session bound to a task, and the signed credential its MCP server sends. */
function credentialFor(name: string, run?: string): string {
  const session = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  registry.upsertTask(mkTask({ id: `task-${name}`, kind: run ? "resident" : "ship", sessionId: session.id, status: "running", worktreePath: session.cwd }));
  if (run) seedResidentRun(`task-${name}`, run);
  return readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(session.id)}`), "utf8").trim();
}

const app = new Hono();
app.use("*", copilotToolGate(registry));
app.post("/mcp/anything", (c) => c.json({ ok: true }));
const call = (credential: string | null, tag: string | null) => app.request("/mcp/anything", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    ...(credential ? { [MISSION_MCP_CALLER_HEADER]: credential } : {}),
    ...(tag ? { [MISSION_MCP_TOOL_HEADER]: tag } : {}),
  },
  body: "{}",
});

test("the gate refuses Never and Act tools from Copilot while allowing them for every other session", async () => {
  const copilot = credentialFor("copilot", COPILOT_PROFILE_ID);
  const ordinary = credentialFor("ordinary");
  const shepherd = credentialFor("shepherd", "builtin:agent-shepherd");

  for (const tool of ["control_session", "read_sessions", "create_task", "post_report", "mission_settings:set"]) {
    const res = await call(copilot, tool);
    assert.equal(res.status, 403, tool);
    const body = (await res.json()) as { code: string; tool: string };
    assert.equal(body.code, COPILOT_TOOL_NOT_ALLOWED);
    assert.equal(body.tool, tool);
    assert.equal((await call(ordinary, tool)).status, 200, `an ordinary session may call ${tool}`);
    assert.equal((await call(shepherd, tool)).status, 200, `another resident may call ${tool}`);
  }
  for (const tool of ["copilot_search_docs", "list_tasks", "mission_settings:find", "mission_settings:get", "schedule_next_iteration"]) {
    assert.equal((await call(copilot, tool)).status, 200, tool);
  }
  // Copilot's credential with no tag at all is refused; no credential is not the gate's business.
  assert.equal((await call(copilot, null)).status, 403);
  assert.equal((await call(null, "control_session")).status, 200);
});

test("Copilot's standing instructions are its Persona, then its knowledge, then the operator's", () => {
  const copilot = BUILTIN_RESIDENTS.find((builtin) => builtin.id === COPILOT_PROFILE_ID)!;
  const persona = BUILTIN_PERSONAS.find((candidate) => candidate.id === copilot.settings.persona.personaId)!;
  const settings = { ...copilot.settings, instructions: { markdown: "Answer briefly." } };
  const run = {
    id: "run", profileId: COPILOT_PROFILE_ID, runInstructions: "",
    persona: { personaId: persona.id, name: persona.name, guidanceMarkdown: persona.guidanceMarkdown },
    settings,
  } as Parameters<typeof residentStandingSection>[0];
  const repository = { text: "", mechanism: "none" as const, sources: [] };
  const text = composeResidentLaunch({ run, agent: "claude", runtime: "sdk" }, repository).standing.text;
  const personaAt = text.indexOf(persona.guidanceMarkdown.trim().slice(0, 40));
  const knowledgeAt = text.indexOf(COPILOT_KNOWLEDGE_HEADING);
  const operatorAt = text.indexOf("Answer briefly.");
  assert.ok(personaAt >= 0 && knowledgeAt > personaAt && operatorAt > knowledgeAt, "persona, digest, then instructions");
  assert.ok(text.includes(`You are running in Mission Control ${SERVICE_VERSION}.`));
  assert.ok(text.includes(COPILOT_DIGEST.trim().slice(0, 200)));
  // The digest is not restated after a compaction, and no other resident is given it.
  assert.equal(residentStandingSection(run).includes(COPILOT_KNOWLEDGE_HEADING), false);
  const { system: _system, ...identity } = settings.identity;
  const other = { ...run, profileId: "builtin:agent-shepherd", settings: { ...settings, identity } } as typeof run;
  assert.equal(composeResidentLaunch({ run: other, agent: "claude", runtime: "sdk" }, repository).standing.text.includes(COPILOT_KNOWLEDGE_HEADING), false);
});

test("a restricted MCP server fails closed: no tag, an unlisted call or no credential sends nothing", async () => {
  const { missionMcpCallRefusal, missionMcpToolOffered, parseMissionMcpAllowedCalls } = await import("../src/shared/mission-mcp-calls.ts");
  const allowed = parseMissionMcpAllowedCalls(COPILOT_MISSION_MCP_TOOLS.join(","));
  assert.deepEqual(allowed, [...COPILOT_MISSION_MCP_TOOLS]);
  assert.equal(parseMissionMcpAllowedCalls(undefined), null);
  // Unrestricted servers are untouched, with or without a credential.
  assert.equal(missionMcpCallRefusal(null, "dispatch_task", ""), null);
  assert.equal(missionMcpCallRefusal(null, undefined, ""), null);
  // Restricted: an allowed call with the session credential goes out.
  assert.equal(missionMcpCallRefusal(allowed, "list_tasks", "credential"), null);
  assert.equal(missionMcpCallRefusal(allowed, "mission_settings:get", "credential"), null);
  // Everything else is refused before any request is made.
  assert.match(missionMcpCallRefusal(allowed, "list_tasks", "") ?? "", /credential is not readable yet/);
  assert.match(missionMcpCallRefusal(allowed, "dispatch_task", "credential") ?? "", /refused `dispatch_task`/);
  assert.match(missionMcpCallRefusal(allowed, "mission_settings:set", "credential") ?? "", /refused `mission_settings:set`/);
  assert.match(missionMcpCallRefusal(allowed, undefined, "credential") ?? "", /not made for a tool/);
  // Only the tools its calls name are offered; `mission_settings` is, for its find and get.
  assert.equal(missionMcpToolOffered(allowed, "list_tasks"), true);
  assert.equal(missionMcpToolOffered(allowed, "mission_settings"), true);
  assert.equal(missionMcpToolOffered(allowed, "dispatch_task"), false);
  assert.equal(missionMcpToolOffered(allowed, "request_input"), false);
  assert.equal(missionMcpToolOffered(null, "dispatch_task"), true);
});
