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
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const db = await import("../src/server/db.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { copilotToolGate, COPILOT_TOOL_NOT_ALLOWED } = await import("../src/server/copilot/tool-gate.ts");
const { COPILOT_WAKE_CANNOT_ACT } = await import("../src/shared/copilot-show.ts");
const { claimResidentWake, humanResidentTurn } = await import("../src/server/residents/loop-store.ts");
const { endResidentRun } = await import("../src/server/residents/store.ts");
const {
  COPILOT_ACT_TOOLS,
  COPILOT_MISSION_MCP_TOOLS,
  COPILOT_WAKE_REFUSED_TOOLS,
  MISSION_MCP_TOOLS,
  copilotToolAllowed,
  kindMissionMcpRequirement,
  withSystemResidentTools,
} = await import("../src/server/mission-mcp.ts");
const { MISSION_MCP_CALLER_HEADER, MISSION_MCP_TOOL_HEADER, missionMcpCallTag } = await import("../src/shared/mission-mcp-calls.ts");
const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { WORKFLOW_MCP_AUTHORING_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { SessionActionManager } = await import("../src/server/workflows/session-actions.ts");
const { registerWorkflowLibraryMcpRoute } = await import("../src/server/workflows/library-mcp.ts");
const { SCOUT_SUBMISSION_CREDENTIAL_HEADER } = await import("../src/shared/harness-runtime.mjs");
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
/** The Act group in section 5 of `docs/plans/copilot/plan.md`: allowed on a human turn (Phase 5). */
// The plan's Act group, plus the schedule edit and cancel its goal names ("edits tasks and
// schedules"): change a mission's definition, pause or resume it, or archive it.
const ACT = [
  "create_task", "update_task", "create_work_stream", "move_tasks_to_work_stream", "dispatch_task", "cancel_task", "delete_task", "create_schedule",
  "mission_settings:set", "request_input", "post_report", "report_product_issue",
  "update_schedule", "set_schedule_enabled", "archive_schedule", "withdraw_question",
];

test("every listed tool is a real Mission MCP tool, and none is on the Never list", () => {
  for (const entry of COPILOT_MISSION_MCP_TOOLS) {
    const tool = entry.split(":")[0]!;
    assert.ok((MISSION_MCP_TOOLS as readonly string[]).includes(tool), `${entry} is a Mission MCP tool`);
    assert.equal(NEVER.includes(tool), false, `${entry} is not a Never tool`);
  }
  for (const tool of NEVER) assert.equal(copilotToolAllowed(tool), false, tool);
  for (const tool of ACT) assert.equal(copilotToolAllowed(tool), true, tool);
});

test("every Act tool and the self-edit are refused on a wake turn (C10), and the list is the Act group", () => {
  assert.deepEqual([...COPILOT_ACT_TOOLS], ACT);
  for (const tool of [...ACT, "update_copilot_settings", "copilot_get_daemon_environment"]) {
    assert.ok((COPILOT_WAKE_REFUSED_TOOLS as readonly string[]).includes(tool), `${tool} is refused on a wake`);
  }
  // A wake may still read, look things up, record the tip rewrite and pace itself.
  for (const tool of ["list_tasks", "mission_settings:get", "copilot_search_docs", "copilot_record_learning", "schedule_next_iteration"]) {
    assert.equal((COPILOT_WAKE_REFUSED_TOOLS as readonly string[]).includes(tool), false, `${tool} is allowed on a wake`);
  }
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

test("mission_settings is matched per action: find, get and set pass, nothing else does", () => {
  assert.equal(missionMcpCallTag("mission_settings", { operation: "find", query: "voice" }), "mission_settings:find");
  assert.equal(missionMcpCallTag("mission_settings", { operation: "set", key: "k", value: 1 }), "mission_settings:set");
  assert.equal(missionMcpCallTag("mission_settings", {}), "mission_settings:unknown");
  assert.equal(missionMcpCallTag("list_tasks", { operation: "set" }), "list_tasks");
  assert.equal(copilotToolAllowed("mission_settings:find"), true);
  assert.equal(copilotToolAllowed("mission_settings:get"), true);
  // Phase 5: set is in the Act group, and still needs Settings > Trust at its own route.
  assert.equal(copilotToolAllowed("mission_settings:set"), true);
  assert.equal(copilotToolAllowed("mission_settings:unknown"), false);
  assert.equal(copilotToolAllowed("mission_settings"), false);
  assert.equal(copilotToolAllowed(undefined), false);
});

/** A live SDK session bound to a task, and the signed credential its MCP server sends. */
let copilotRunId = "";
function credentialFor(name: string, run?: string): string {
  const session = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  registry.upsertTask(mkTask({ id: `task-${name}`, kind: run ? "resident" : "ship", sessionId: session.id, status: "running", worktreePath: session.cwd }));
  if (run === COPILOT_PROFILE_ID) {
    // One live Copilot run at a time: the previous test's run ends first.
    if (copilotRunId) db.openDb().prepare("UPDATE resident_runs SET ended_at = ?, system_live_slot = NULL WHERE id = ?").run(Date.now(), copilotRunId);
    copilotRunId = seedResidentRun(`task-${name}`, run);
  } else if (run) seedResidentRun(`task-${name}`, run);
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

test("the gate refuses Never tools from Copilot while allowing them for every other session", async () => {
  const copilot = credentialFor("copilot", COPILOT_PROFILE_ID);
  const ordinary = credentialFor("ordinary");
  const shepherd = credentialFor("shepherd", "builtin:agent-shepherd");
  humanResidentTurn(copilotRunId);

  for (const tool of NEVER) {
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

test("every Act tool and update_copilot_settings pass on a human turn and are refused on a wake turn", async () => {
  const copilot = credentialFor("copilot-act", COPILOT_PROFILE_ID);
  for (const tool of [...ACT, "update_copilot_settings", "copilot_get_daemon_environment"]) {
    humanResidentTurn(copilotRunId);
    assert.equal((await call(copilot, tool)).status, 200, `${tool} on a human turn`);
    db.openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(copilotRunId);
    assert.ok(claimResidentWake(copilotRunId, "loop", null, Date.now()));
    const res = await call(copilot, tool);
    assert.equal(res.status, 403, `${tool} on a wake turn`);
    assert.equal(((await res.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT, tool);
  }
  // The Never list stays refused on a human turn too.
  humanResidentTurn(copilotRunId);
  for (const tool of NEVER) {
    const res = await call(copilot, tool);
    assert.equal(((await res.json()) as { code: string }).code, COPILOT_TOOL_NOT_ALLOWED, tool);
  }
});

test("workflow_library reads are tagged per operation and pass Copilot's gate on human and wake turns", async () => {
  // Phase 1 of docs/plans/mcp-workflow-authoring/: Copilot may read the workflow library at any
  // time. An unknown or malformed operation is never on the list.
  const { WORKFLOW_LIBRARY_OPERATIONS } = await import("../src/shared/workflow-library-mcp.ts");
  assert.equal(missionMcpCallTag("workflow_library", { operation: "get_workflow", input: {} }), "workflow_library:get_workflow");
  assert.equal(missionMcpCallTag("workflow_library", {}), "workflow_library:unknown");
  assert.equal(copilotToolAllowed("workflow_library:unknown"), false);
  assert.equal(copilotToolAllowed("workflow_library"), false);
  const copilot = credentialFor("copilot-library", COPILOT_PROFILE_ID);
  for (const entry of WORKFLOW_LIBRARY_OPERATIONS.filter((operation) => operation.gate === "read")) {
    const tag = `workflow_library:${entry.name}`;
    assert.equal(copilotToolAllowed(tag), true, tag);
    assert.equal((COPILOT_WAKE_REFUSED_TOOLS as readonly string[]).includes(tag), false, `${tag} is allowed on a wake`);
    humanResidentTurn(copilotRunId);
    assert.equal((await call(copilot, tag)).status, 200, `${tag} on a human turn`);
    db.openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(copilotRunId);
    assert.ok(claimResidentWake(copilotRunId, "loop", null, Date.now()));
    assert.equal((await call(copilot, tag)).status, 200, `${tag} on a wake turn`);
  }
  humanResidentTurn(copilotRunId);
});

test("workflow_library writes pass Copilot's gate on an operator turn and are refused on a wake turn", async () => {
  // Phase 3 of docs/plans/mcp-workflow-authoring/: the existing gate refuses a wake-turn write
  // before the route runs, with its own code. The route checks again (the next test).
  const { WORKFLOW_LIBRARY_OPERATIONS } = await import("../src/shared/workflow-library-mcp.ts");
  const writes = WORKFLOW_LIBRARY_OPERATIONS.filter((operation) => operation.gate !== "read");
  assert.ok(writes.length > 0);
  const copilot = credentialFor("copilot-library-writes", COPILOT_PROFILE_ID);
  for (const entry of writes) {
    const tag = `workflow_library:${entry.name}`;
    assert.equal(copilotToolAllowed(tag), true, tag);
    assert.ok((COPILOT_WAKE_REFUSED_TOOLS as readonly string[]).includes(tag), `${tag} is refused on a wake`);
    humanResidentTurn(copilotRunId);
    assert.equal((await call(copilot, tag)).status, 200, `${tag} on an operator turn`);
    db.openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(copilotRunId);
    assert.ok(claimResidentWake(copilotRunId, "loop", null, Date.now()));
    const res = await call(copilot, tag);
    assert.equal(res.status, 403, `${tag} on a wake turn`);
    assert.equal(((await res.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT, tag);
  }
  humanResidentTurn(copilotRunId);
});

test("the library route ties a Copilot write to its own tag and checks the turn again, whatever tag the gate saw", async (t) => {
  // The route without the gate in front of it: what reaches it when a request's tag differs from
  // its body, or when the turn changes while the body is read.
  overrideFeatureFlag(t, WORKFLOW_MCP_AUTHORING_FLAG_ID, true);
  const workflows = new WorkflowManager(registry);
  t.after(() => workflows.stop());
  const personas = new PersonaManager(registry, workflows.store);
  const sessionActions = new SessionActionManager(registry, workflows.store);
  const route = new Hono();
  registerWorkflowLibraryMcpRoute(route, { registry, workflows: () => workflows, personas: () => personas, sessionActions: () => sessionActions });
  const copilot = credentialFor("copilot-library-route", COPILOT_PROFILE_ID);
  const operator = credentialFor("operator-library-route");
  const write = async (credential: string, tag: string | null, name: string) => {
    const res = await route.request("/mcp/workflow-library", {
      method: "POST",
      headers: {
        host: "127.0.0.1:7317",
        "content-type": "application/json",
        "x-harness-token": ensureToken(),
        [SCOUT_SUBMISSION_CREDENTIAL_HEADER]: credential,
        [MISSION_MCP_CALLER_HEADER]: credential,
        ...(tag ? { [MISSION_MCP_TOOL_HEADER]: tag } : {}),
      },
      body: JSON.stringify({ operation: "create_workflow", input: { name } }),
    });
    return { status: res.status, code: ((await res.json()) as { code?: string }).code };
  };
  const created = () => workflows.store.listWorkflows(true).map((workflow) => workflow.name).filter((name) => name.startsWith("Route "));

  // A read's tag passes the gate on a wake turn; the route refuses the write it carries.
  db.openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(copilotRunId);
  assert.ok(claimResidentWake(copilotRunId, "loop", null, Date.now()));
  assert.deepEqual(await write(copilot, "workflow_library:list_workflows", "Route wake read tag"), { status: 403, code: COPILOT_TOOL_NOT_ALLOWED });
  assert.deepEqual(await write(copilot, null, "Route wake no tag"), { status: 403, code: COPILOT_TOOL_NOT_ALLOWED });
  // The write's own tag, on a turn that became a wake after the gate let it through.
  assert.deepEqual(await write(copilot, "workflow_library:create_workflow", "Route wake own tag"), { status: 403, code: COPILOT_WAKE_CANNOT_ACT });

  // On an operator turn the write's own tag runs it, and a mismatched tag is still refused.
  humanResidentTurn(copilotRunId);
  assert.deepEqual(await write(copilot, "workflow_library:list_workflows", "Route operator read tag"), { status: 403, code: COPILOT_TOOL_NOT_ALLOWED });
  assert.equal((await write(copilot, "workflow_library:create_workflow", "Route operator turn")).status, 200);
  // Any other session is untouched, whatever it sends.
  assert.equal((await write(operator, "workflow_library:list_workflows", "Route other session")).status, 200);
  assert.deepEqual(created().sort(), ["Route operator turn", "Route other session"]);
});

test("Copilot's signed caller can withdraw its own filed question only", async (t) => {
  const credential = credentialFor("copilot-questions", COPILOT_PROFILE_ID);
  credentialFor("other-questions");
  humanResidentTurn(copilotRunId);
  const reviews = new ReviewManager(registry);
  const daemon = buildApp({ registry, reviews, tasks: new TaskManager(registry), queues: new QueueManager(registry) });
  const filed = { snoozable: true, waitMode: "message" } as const;
  const own = reviews.create("sdk:copilot-questions", "input", "Own ask?", "Own ask?", null, filed);
  const other = reviews.create("sdk:other-questions", "input", "Other ask?", "Other ask?", null, filed);
  const blocking = reviews.create(own.sessionId, "input", "Blocking ask?", "Blocking ask?", null, { snoozable: true });
  const questionRequest = (path: string, tag: string, sessionId: string) => new Request(`http://127.0.0.1:7317${path}`, {
    method: "POST",
    headers: {
      host: "127.0.0.1:7317",
      "content-type": "application/json",
      "x-harness-token": ensureToken(),
      [MISSION_MCP_CALLER_HEADER]: credential,
      [MISSION_MCP_TOOL_HEADER]: tag,
    },
    body: JSON.stringify({ env: {}, sessionId, reason: "The operator requested a replacement." }),
  });
  const request = (path: string, tag: string, sessionId: string) => daemon.request(questionRequest(path, tag, sessionId));
  const listed = await request("/mcp/questions/list", "list_open_questions", other.sessionId);
  assert.equal(listed.status, 200);
  const { questions } = await listed.json() as { questions: Array<{ id: string }> };
  assert.deepEqual(new Set(questions.map((question) => question.id)), new Set([own.id, blocking.id]));

  const withdraw = (id: string, sessionId: string) => request(
    `/mcp/questions/${id}/withdraw`, "withdraw_question", sessionId,
  );
  assert.equal((await withdraw(other.id, other.sessionId)).status, 409, "body hints cannot impersonate another session");
  assert.equal((await withdraw(blocking.id, own.sessionId)).status, 409, "a blocking question cannot be withdrawn");

  const ownWithdrawalPath = `/mcp/questions/${own.id}/withdraw`;
  await t.test("a human-turn Copilot withdrawal requires the withdrawal tool tag", async () => {
    const response = await request(ownWithdrawalPath, "list_open_questions", own.sessionId);
    assert.equal(response.status, 403);
    assert.equal(((await response.json()) as { code: string }).code, COPILOT_TOOL_NOT_ALLOWED);
    assert.equal(registry.getReview(own.id)?.status, "pending");
  });

  await t.test("a live Copilot wake cannot withdraw its own question through either tool tag", async (t) => {
    const duringBody = questionRequest(ownWithdrawalPath, "withdraw_question", own.sessionId);
    const readBody = duringBody.text.bind(duringBody);
    const bodyRead = t.mock.method(duringBody, "text", () => {
      assert.ok(claimResidentWake(copilotRunId, "loop", null, Date.now()));
      return readBody();
    });
    const refusedAfterReading = await daemon.request(duringBody);
    assert.equal(bodyRead.mock.callCount(), 1);
    assert.equal(refusedAfterReading.status, 403, "check the current turn again after reading the request");
    assert.equal(((await refusedAfterReading.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT);

    const readable = await request("/mcp/questions/list", "list_open_questions", own.sessionId);
    assert.equal(readable.status, 200, "the signed Copilot session can still read its questions on a wake");
    const response = await request(ownWithdrawalPath, "list_open_questions", own.sessionId);
    assert.equal(response.status, 403);
    assert.equal(((await response.json()) as { code: string }).code, COPILOT_TOOL_NOT_ALLOWED);
    const gated = await withdraw(own.id, own.sessionId);
    assert.equal(gated.status, 403);
    assert.equal(((await gated.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT);
    assert.equal(registry.getReview(own.id)?.status, "pending");
    assert.deepEqual(db.loadReviewContinuationCandidates(own.id), []);
  });

  humanResidentTurn(copilotRunId);
  assert.equal((await withdraw(own.id, own.sessionId)).status, 200);
  assert.equal(registry.getReview(other.id)?.status, "pending");
  assert.equal(registry.getReview(blocking.id)?.status, "pending");
  assert.equal(registry.getReview(own.id)?.status, "withdrawn");
  assert.deepEqual(db.loadReviewContinuationCandidates(own.id), []);

  await t.test("question routes refuse body hints when the signed Copilot run ended", async () => {
    assert.equal(registry.findSessionByEnv({}, other.sessionId)?.id, other.sessionId);
    assert.equal(endResidentRun(copilotRunId, Date.now()), true);
    const withdrawnPath = `/mcp/questions/${other.id}/withdraw`;
    for (const path of ["/mcp/questions/list", withdrawnPath]) {
      // The read tag passes the tool gate so both routes exercise their own caller lookup.
      const response = await request(path, "list_open_questions", other.sessionId);
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: "no matching session" });
    }
    // The real withdrawal tool is refused by the gate before it can reach the route.
    const gated = await withdraw(other.id, other.sessionId);
    assert.equal(gated.status, 403);
    assert.equal(((await gated.json()) as { code: string }).code, COPILOT_WAKE_CANNOT_ACT);
    assert.equal(registry.getReview(other.id)?.status, "pending");
    assert.deepEqual(db.loadReviewContinuationCandidates(other.id), []);
  });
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
  assert.equal(missionMcpCallRefusal(allowed, "dispatch_task", "credential"), null);
  assert.equal(missionMcpCallRefusal(allowed, "mission_settings:set", "credential"), null);
  // Everything else is refused before any request is made.
  assert.match(missionMcpCallRefusal(allowed, "list_tasks", "") ?? "", /credential is not readable yet/);
  assert.match(missionMcpCallRefusal(allowed, "control_session", "credential") ?? "", /refused `control_session`/);
  assert.match(missionMcpCallRefusal(allowed, "mission_settings:unknown", "credential") ?? "", /refused `mission_settings:unknown`/);
  assert.match(missionMcpCallRefusal(allowed, undefined, "credential") ?? "", /not made for a tool/);
  // Only the tools its calls name are offered: the Act group now, and never a Never tool.
  assert.equal(missionMcpToolOffered(allowed, "list_tasks"), true);
  assert.equal(missionMcpToolOffered(allowed, "mission_settings"), true);
  assert.equal(missionMcpToolOffered(allowed, "dispatch_task"), true);
  assert.equal(missionMcpToolOffered(allowed, "request_input"), true);
  assert.equal(missionMcpToolOffered(allowed, "update_copilot_settings"), true);
  assert.equal(missionMcpToolOffered(allowed, "copilot_get_daemon_environment"), true);
  for (const tool of NEVER) assert.equal(missionMcpToolOffered(allowed, tool), false, tool);
  assert.equal(missionMcpToolOffered(null, "dispatch_task"), true);
  // No other agent's server offers Copilot's self-edit or daemon environment inspection.
  assert.equal(missionMcpToolOffered(null, "update_copilot_settings"), false);
  assert.equal(missionMcpToolOffered(null, "copilot_get_daemon_environment"), false);
  assert.equal(missionMcpToolOffered(null, "copilot_get_daemon_environment", true), true);
});
