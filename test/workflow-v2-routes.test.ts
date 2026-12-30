import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { Hono } from "hono";
import type { Session } from "../src/shared/types.ts";
import type { WorkflowV2RunDetails } from "../src/shared/workflow-v2/details.ts";
import { V2_DOORS } from "../src/shared/workflow-v2/doors.ts";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The session's tool and the run page's actions, over the routes the daemon registers.

const home = tempDir("mission-workflow-v2-routes-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const { registerWorkflowV2Routes } = await import("../src/server/workflows-v2/routes.ts");
const { submitWorkToDaemon } = await import("../src/mcp/submit-work.ts");
const { withOperatorInputTools } = await import("../src/server/mission-mcp.ts");
const { resumeContext } = await import("../src/server/resume-context.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { WORKFLOWS_V2_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { SessionTransferCoordinator } = await import("../src/server/session-transfers/coordinator.ts");
const { HibernationManager } = await import("../src/server/hibernation/manager.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function served(f: V2Fixture, router = createTestWorkflowRouter()) {
  const app = new Hono();
  registerWorkflowV2Routes(app, { registry: f.registry, v2: () => f.v2, router: () => router, authed: (c) => c.req.header("x-test") === "yes" });
  const request = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = { "x-test": "yes" }) =>
    app.request(`http://localhost${path}`, {
      method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const act = async (path: string, body: object = {}) => {
    const res = await request(path, "POST", { requestId: randomUUID(), ...body });
    await f.settled();
    return { status: res.status, body: await res.json() as WorkflowV2RunDetails & { error?: string; code?: string } };
  };
  /** The tool as a session calls it. */
  const tool = async (input: Parameters<typeof submitWorkToDaemon>[0]) => {
    const said = await submitWorkToDaemon(input, { env: {}, sessionId: f.session().agentSessionId, cwd: f.repo }, request);
    await f.settled();
    return said;
  };
  return { request, act, tool };
}

test("submit_work: the tool submits, reports each item, and names the right tool elsewhere", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  const { tool, request } = served(f);
  assert.match((await tool({ summary: "Done." })).text, /This session has no workflow, so there is nothing to submit to/);

  const v1 = served(f, createTestWorkflowRouter({
    ownership: () => ({ engine: "v1", state: "active" }) as ReturnType<NonNullable<Parameters<typeof createTestWorkflowRouter>[0]>["ownership"] & {}>,
  }));
  assert.match((await v1.tool({ summary: "Done." })).text, /submit_workflow_evidence/);

  f.bind();
  const said = await tool({ summary: "Done.", evidence: [{ command: "npm test", exitCode: 0, output: "ok" }, { path: "missing.txt" }] });
  assert.equal(said.isError, false);
  assert.match(said.text, /Round 1 is being reviewed\. End your turn now\./);
  assert.match(said.text, /- npm test: attached\n- missing\.txt: not attached\. /);

  assert.equal((await request("/mcp/submit-work", "POST", { summary: "x", env: {} }, {})).status, 401);
  assert.equal((await request("/mcp/submit-work", "POST", { summary: "", env: {} })).status, 400);
  assert.equal((await request("/mcp/submit-work", "POST", { summary: "x", env: {}, sessionId: "somebody-else" })).status, 404);
});

test("the page's actions: submit, stop, rounds, members, feedback and Review again", async () => {
  const f = await createV2Fixture({ stages: [["Ann", "Bob"]] });
  const binding = f.bind();
  const { act, request } = served(f);
  const started = await act(`/api/workflows-v2/bindings/${binding.id}/start`);
  assert.deepEqual([started.status, started.body.state, started.body.actions], [200, "judging", ["stop", "rounds", "members", "feedback", "download"]]);
  const run = `/api/workflows-v2/runs/${f.run().id}`;
  const early = await act(`${run}/submit`);
  assert.deepEqual([early.status, early.body.code], [409, "workflow_v2_not_now"]);
  assert.match(early.body.error!, /isn't waiting for changes/);

  // Give more rounds, once, however often the same request comes.
  const requestId = randomUUID();
  await act(`${run}/rounds`, { requestId, rounds: 7, note: "Keep going." });
  const again = await act(`${run}/rounds`, { requestId, rounds: 7, note: "Keep going." });
  assert.equal(again.body.limits.extraRounds, 7);
  assert.deepEqual(again.body.events.filter((event) => event.kind === "rounds_added").map((event) => event.text), ["You gave it 7 more rounds. You wrote: Keep going."]);
  assert.equal((await act(`${run}/rounds`, { rounds: 41 })).status, 400);

  const { nodeId } = started.body.stages[0]![1]!;
  const off = await act(`${run}/members`, { nodeId, on: false });
  assert.equal(off.body.stages[0]![1]!.off, true);
  assert.equal((await act(`${run}/members`, { nodeId: "nobody", on: false })).status, 409);
  const told = await act(`${run}/feedback`, { nodeId: started.body.stages[0]![0]!.nodeId, feedback: "Look at the tests." });
  assert.equal(told.body.stages[0]![0]!.feedback, "Look at the tests.");

  f.judges.fail("Ann");
  const page = await (await request(run)).json() as WorkflowV2RunDetails;
  assert.deepEqual([page.state, page.findings.map((item) => [item.judge, item.title])], ["working", [["Ann", "Fix Ann"]]]);
  assert.ok(page.actions.includes("submit"));
  const { diffKey } = page.rounds[0]!.copies[0]!;
  assert.equal(diffKey, null, "nothing was changed here, so there is no diff");
  assert.equal((await request(`${run}/files/${"0".repeat(64)}`)).status, 404);

  assert.equal((await act(`${run}/submit`)).body.summary.round, 2);
  const stopped = await act(`${run}/stop`);
  assert.deepEqual([stopped.body.state, stopped.body.actions], ["stopped", ["review-again", "download"]]);
  assert.equal((await act(`${run}/stop`)).status, 409);

  const next = await act(`/api/workflows-v2/bindings/${binding.id}/start`);
  assert.notEqual(next.body.summary.id, stopped.body.summary.id);
  assert.equal(next.body.summary.round, 1);
  assert.equal((await act("/api/workflows-v2/runs/v2-nothing/stop")).status, 404);
  assert.equal((await request("/api/workflows-v2/runs/v2-nothing")).status, 404);
});

test("a session reads its own V2 run whole", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  f.bind();
  await f.submit("Done.", [{ command: "npm test", exitCode: 0, output: "ok" }]);
  f.judges.fail("Ann");
  const read = f.v2.readForSession(f.run().id)!;
  assert.equal(read.noteKey, f.noteKey);
  const run = read.run as { state: string; round: number; findings: string; evidence: Array<{ item: string }> };
  assert.deepEqual([run.state, run.round, run.evidence.map((item) => item.item)], ["working", 1, ["npm test"]]);
  assert.match(run.findings, /Ann says why\./);
  assert.equal(f.v2.readForSession("some-v1-run"), null);
});

test("with the flag on a session starts and resumes with submit_work approved, and never with it off", async () => {
  const f = await createV2Fixture();
  const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled });
  const resumed = () => resumeContext(f.session(), mkTask({ id: "t", agent: "claude", sessionId: f.session().id }), false, false).requiredTools;
  assert.ok(withOperatorInputTools(null, "mcp-client", true)!.tools.includes("submit_work"));
  assert.ok(!withOperatorInputTools(null, "mcp-client", false)!.tools.includes("submit_work"));
  assert.ok(resumed().includes("submit_work"));

  const binding = f.bind();
  flag(false);
  try {
    assert.ok(!resumed().includes("submit_work"));
    // A binding made while the flag was on carries on.
    await f.submit();
    assert.equal(f.run().state, "judging");
    f.v2.unbind(binding.id);
    assert.throws(() => f.bind(), /Turn on Workflows V2/);
  } finally {
    flag(true);
  }
});

test("a session with a V2 workflow can't be moved to a terminal or put to sleep yet", async () => {
  const f = await createV2Fixture();
  f.bind();
  const workflows = createTestWorkflowRouter({ move: { ...f.v2.move } });
  const session: Session = { ...f.session(), state: "idle", runtime: "sdk", task: { id: "t", status: "running", kind: "ship", ensemble: null } as unknown as Session["task"] };
  const moved = await new SessionTransferCoordinator(f.registry, { workflows, settleTask: () => {} }).run(session, null, {} as never);
  assert.deepEqual(moved, { ok: false, error: V2_DOORS.move });

  const registry = Object.create(f.registry, {
    getSession: { value: () => session },
    getTask: { value: () => mkTask({ id: "t", status: "running", sessionId: session.id }) },
  }) as typeof f.registry;
  const slept = await new HibernationManager(registry, null, { workflows }).hibernate(session.id);
  assert.deepEqual(slept, { ok: false, status: 409, error: V2_DOORS.sleep });
});
