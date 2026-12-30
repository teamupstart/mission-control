// Exercise the agent-facing stdio protocol through HTTP to the real workflow owner and SQLite.
import { replaceFixtureAddress, shareWorkflowUnit } from "./helpers/workflow-ownership.ts";
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { readFileSync, rmSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { deferred } from "./helpers/deferred.ts";
import { createServer } from "node:net";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { decisionLead, formatResponse } from "../src/shared/review-item.ts";
import { WorkflowActionRequestSchema, workflowActionPath } from "../src/shared/workflow-mcp.ts";
import { WORKFLOW_ACTION_ROUTES } from "../src/shared/workflow-actions.ts";
import type { WorkflowManagerOptions } from "../src/server/workflows/manager.ts";
import type { WorkflowBinding, WorkflowCompletionPolicy, WorkflowInspectorGateState } from "../src/shared/workflow.ts";
import type { LlmRunner } from "../src/shared/llm.ts";
import { tempDir } from "./temp-root.mjs";
import { requestInputReview } from "../src/shared/request-input.ts";
import { recoveryQuestionMarker } from "../src/shared/workflow-recovery-moves.ts";
import { WORKFLOW_INBOX_CARDS_FLAG_ID, HEADLESS_MODE_FLAG_ID, PULL_REQUEST_WRITING_FLAG_ID, WORKFLOW_SESSION_RECOVERY_FLAG_ID } from "../src/shared/feature-flag-registry.ts";

const home = tempDir("mission-mcp-workflow-");
const successfulActions = new Set<string>();
process.env.MISSION_HOME = home;
// Capabilities are namespaced by daemon port. Reserve the fixture's port before
// importing runtime constants so the daemon and its MCP children use the same namespace.
const reservation = createServer();
await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const reservedAddress = reservation.address();
assert.ok(reservedAddress && typeof reservedAddress !== "string");
const port = reservedAddress.port;
await new Promise<void>((resolve, reject) => reservation.close((err) => err ? reject(err) : resolve()));
process.env.MISSION_PORT = String(port);

const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
applyFeatureFlagIntent({ kind: "flag", id: PULL_REQUEST_WRITING_FLAG_ID, enabled: false });
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowCommandArtifactService } = await import("../src/server/workflows/command-artifacts.ts");
const { WorkflowCommandManager } = await import("../src/server/workflows/commands.ts");
const { scrubCheckEnv } = await import("../src/server/workflows/check-env.ts");
const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { fallbackWorkflowContext, compactWorkflowContext } = await import("../src/server/workflows/context.ts");
const { workflowJson } = await import("../src/server/workflows/store.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath, sessionScoutCredentialDirectory } = await import("../src/shared/harness-runtime.mjs");
after(() => rmSync(sessionScoutCredentialDirectory(), { recursive: true, force: true }));
const { closeDb, openDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

async function fixture(
  t: TestContext, options: WorkflowManagerOptions = {}, credentialLocator?: string, childSessionIdentity = false,
) {
  const registry = new Registry();
  const releaseCredentials = maintainScoutSessionCredentials(registry);
  const caller = registry.registerSdkSession({ id: `sdk:workflow-caller-${randomUUID()}`,
    agent: "claude", name: "Workflow controller", cwd: home, gitRoot: home, repoRoot: home, agentSessionId: `native-${randomUUID()}` });
  registry.setSessionControlEnabled(caller.id, true);
  const commandArtifacts = options.commandArtifacts
    ?? new WorkflowCommandArtifactService(undefined, join(home, `command-output-${randomUUID()}`));
  const workflows = new WorkflowManager(registry, undefined, { ...options, commandArtifacts });
  const store = workflows.store;
  const workflowCommands = new WorkflowCommandManager(registry, store);
  const reviews = new ReviewManager(registry);
  const app = buildApp({ registry, workflows, workflowCommands, tasks: new TaskManager(registry),
    queues: new QueueManager(registry), reviews });
  const requests: Array<{ path: string; method: string; body: unknown; actor: string | null; surface: string | null }> = [];
  const server = serve({ hostname: "127.0.0.1", port, fetch: async (req) => {
    // The MCP child reads the report guidance once as it starts (`post_report`'s description);
    // these tests count the tool requests, so that startup read is answered and not recorded.
    if (new URL(req.url).pathname === "/mcp/reports/guidance") return app.fetch(req);
    requests.push({ path: new URL(req.url).pathname, method: req.method,
      body: req.method === "POST" ? await req.clone().json() : null,
      actor: req.headers.get("x-mission-operation-actor"), surface: req.headers.get("x-mission-operation-surface") });
    return app.fetch(req);
  } });
  const client = new Client({ name: "workflow-actions-test", version: "1" });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await workflows.stop();
    releaseCredentials();
  });
  await new Promise<void>((resolve) => server.listening ? resolve() : server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: { ...process.env, MISSION_HOME: home, MISSION_API_TOKEN: ensureToken(), MISSION_PORT: String(address.port),
      MISSION_SCOUT_SESSION_LOCATOR: credentialLocator ?? sessionScoutCredentialLocator(caller.id),
      // Only where a test asks: the SDK launch identity `request_input` files its card under.
      ...(childSessionIdentity ? { MISSION_SESSION_ID: caller.id } : {}) } as Record<string, string>,
    stderr: "pipe" }));
  async function call(name: string, args: Record<string, unknown>, error?: RegExp) {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ type: string; text: string }>).filter((item) => item.type === "text").map((item) => item.text).join("\n");
    assert.equal(Boolean(result.isError), Boolean(error), text);
    if (error) { assert.match(text, error); return null; }
    if (name === "trigger_workflow_action") successfulActions.add((args.request as { action: string }).action);
    return JSON.parse(text);
  }
  function seed(ownerSessionId?: string, sessionRepoRoot: string | null = "/repo") {
    const key = randomUUID();
    const version = store.getWorkflowVersionById(BUILTIN_WORKFLOWS[0]!.definition.currentVersionId!)!;
    const owner = ownerSessionId ? registry.getSession(ownerSessionId) : undefined;
    const binding = store.insertBinding({ id: `binding-${key}`, workflowVersionId: version.id,
      noteKey: owner ? noteKeyFor(owner) : key,
      sessionId: ownerSessionId ?? key, sessionAgent: "claude", sessionName: "MCP test", sessionCwd: "/repo",
      sessionRepoRoot, repoRoot: `/repo/${key}`, triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1, now: Date.now() });
    const { run, submission } = store.createInitialSubmission({ id: key, binding, intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual", triggerKey: key, now: Date.now() },
    { id: `submission-${key}`, triggerSource: "manual", triggerKey: key, context: {}, evidence: {}, now: Date.now() });
    store.createRepairSubmission({ id: `repair-${key}`, runId: run.id, round: 2,
      triggerSource: "manual", triggerKey: `repair-${key}`, context: {}, evidence: {}, now: Date.now() });
    store.blockForRoundLimit(store.getRun(run.id)!);
    return { run, submission, version };
  }
  const credential = () => readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(caller.id)}`), "utf8").trim();
  /**
   * The operator choosing Configure on the confirmation card the DAEMON raises for this change:
   * an unconfirmed call creates it and returns its id, which is the only card that counts.
   */
  async function confirm(runId: string, command: string[], slot = "test") {
    const credentialText = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(caller.id)}`), "utf8").trim();
    const refused = await app.request("/mcp/workflows/configure-command", { method: "POST",
      headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
        "x-mission-scout-credential": credentialText },
      body: JSON.stringify({ runId, slot, command }) });
    const body = await refused.json() as { code?: string; confirmationReviewId?: string; confirmation?: { decision: { id: string } } };
    assert.equal(body.code, "unconfirmed", JSON.stringify(body));
    reviews.resolve(body.confirmationReviewId!, "answer", "Answered", "human",
      [{ decisionId: body.confirmation!.decision.id, selected: ["configure"], other: null }]);
    return body.confirmationReviewId!;
  }
  return {
    client, call, seed, requests, store, workflows, registry, caller, app, credential,
    commandArtifacts, workflowCommands, reviews, confirm,
  };
}

/** Fake only external work. Actions still use the real MCP child, routes, manager and store. */
async function runtimeFixture(
  t: TestContext, readiness = false, extra: WorkflowManagerOptions = {}, childSessionIdentity = false,
) {
  const control = { mappingFails: false, revision: 1, captures: 0 };
  const sent: string[] = [];
  const runner: LlmRunner = {
    id: "claude", label: "fake", runInThread: null, structuredOutput: null, sandbox: null,
    price: () => null, litter: null, killLiveRuns() {},
    async run() {
      return JSON.stringify({ verdict: "pass", summary: "Passed", confidence: 1,
        approvalDetails: { reason: "The fixture behavior is present", evidence: [] } });
    },
  };
  function rawContext(binding: WorkflowBinding) {
    return {
      primaryGoal: { rawPrompt: "Verify MCP workflow actions", refined: null, sourceNoteKey: binding.noteKey },
      humanDecisions: [], priorPersonaFeedback: [],
      session: { agent: "claude" as const, name: "MCP runtime", cwd: home, branch: "feature" },
      evidence: {
        headSha: `head-${control.revision}`, diffFingerprint: `diff-${control.revision}`, diff: "fixture patch",
        diffTruncated: false, workingTreeDirty: false, workingTreeStatus: [], workingTreeStatusTruncated: false,
        transcript: [], transcriptAnchor: null, transcriptTruncated: false, standards: [], standardsTruncated: false,
      },
    };
  }
  const f = await fixture(t, {
    ...extra,
    requireSkill: () => ({ ok: true, command: "/pull-request" }),
    inject: async (_session, text, _deps, beforeWrite) => {
      const blocked = beforeWrite?.();
      if (blocked) return { ok: false, error: blocked, pasted: false, submitVerified: false };
      sent.push(text);
      return { ok: true, pasted: true, submitVerified: true };
    },
    recordInjection: () => {},
    readContextRaw: async (_registry, binding) => {
      control.captures++;
      const raw = rawContext(binding);
      return { raw, context: fallbackWorkflowContext(raw, null), boundary: {
        noteKey: binding.noteKey, sessionId: binding.sessionId!, headSha: raw.evidence.headSha,
        transcriptPath: null, transcriptSize: 0, repositoryFingerprint: raw.evidence.diffFingerprint,
      } };
    },
    boundaryChanged: async () => false,
    readEvidenceProbe: async () => ({ headSha: `head-${control.revision}`, workingTreeStatus: [], diffFingerprint: `diff-${control.revision}` }),
    compactContext: async (raw) => readiness ? compactWorkflowContext(raw, {
      deferReconciliation: true,
      execute: async () => ({ kind: "ok", value: { constraints: [], acceptanceCriteria: ["MCP workflow proof"],
        canonicalCriteria: [{ text: "MCP workflow proof", material: true, suggestedProofClass: null }] } }),
    }) : fallbackWorkflowContext(raw, null),
    reconcileContext: async () => control.mappingFails
      ? { kind: "failed", cause: "transport", reason: "fixture mapping unavailable" }
      : { kind: "ok", value: { criterionMappings: [{ canonicalCriterionOrdinal: 1, matchedClientCriterionIds: ["proof-claim"] }] } },
    engine: { runnerFor: () => runner, resolveExecution: () => ({
      runner: { id: "claude", source: "config", unknown: null }, model: { id: "fake", source: "config" },
    }) },
  }, undefined, childSessionIdentity);
  function session() {
    const sessionId = `sdk:${randomUUID()}`;
    f.registry.registerSdkSession({ id: sessionId, agent: "claude", name: "MCP runtime", cwd: home, repoRoot: home, gitRoot: home });
    f.registry.applyDriverEvent(sessionId, { kind: "bound", agentSessionId: sessionId,
      transcriptPath: null, modelId: null, pid: null });
    return sessionId;
  }
  function bind(completionPolicy: WorkflowCompletionPolicy = { kind: "none" }, sessionId = session(), check = false) {
    const key = randomUUID();
    const personaId = `persona-${key}`;
    f.store.insertPersona({ id: personaId, name: personaId, normalizedName: personaId, description: "",
      guidanceMarkdown: "Review the fixture", runner: "claude", model: "fake", createdAt: 1, updatedAt: 1 });
    const created = f.store.insertWorkflow({ id: key, name: key, normalizedName: key, description: "",
      draft: { nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        check ? { id: "reviewer", kind: "check", slot: "test", position: { x: 100, y: 0 } }
          : { id: "reviewer", kind: "persona", personaId, position: { x: 100, y: 0 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
      ], edges: [
        { id: "start", source: "session", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "pass", source: "reviewer", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "fail", source: "reviewer", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ] }, completionPolicy, resumptionPolicy: "manual", evidenceReadinessPolicy: readiness ? "criterion_mapped_v1" : "off",
      bindingDefaults: { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 }, createdAt: 1, updatedAt: 1 });
    assert.ok(created.ok);
    const published = f.store.publishWorkflow(key, 1, `version-${key}`, 2);
    assert.ok(published.ok);
    const attached = f.workflows.createBinding({ workflowVersionId: published.version.id, sessionId });
    assert.ok(attached.ok);
    return attached.value;
  }
  function seedRun(binding: WorkflowBinding) {
    const key = randomUUID();
    const result = f.store.createInitialSubmission({ id: key, binding, intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual", triggerKey: key, now: Date.now() },
    { id: `submission-${key}`, triggerSource: "manual", triggerKey: key, context: {}, evidence: {}, now: Date.now() });
    const context = fallbackWorkflowContext(rawContext(binding), null);
    f.store.updateSubmissionCapture(result.submission.id, { context: workflowJson(context), evidence: workflowJson(context.evidence), fingerprint: key, status: "running" });
    return result;
  }
  async function act(action: string, target: Record<string, string>, parameters: Record<string, unknown> = {}, error?: RegExp) {
    return f.call("trigger_workflow_action", { request: { action, ...target,
      parameters: action === "reattach" ? parameters : { requestId: randomUUID(), ...parameters } } }, error);
  }
  return { ...f, bind, seedRun, act, session, control, sent };
}

test("MCP discovers runs, grants rounds exactly once, and durably cancels with agent attribution", async (t) => {
  const f = await fixture(t);
  const { run } = f.seed();
  const tools = (await f.client.listTools()).tools.map((tool) => tool.name);
  for (const name of ["list_workflow_runs", "get_workflow_run", "trigger_workflow_action"]) assert.ok(tools.includes(name));
  const page = await f.call("list_workflow_runs", { status: "blocked", limit: 1 });
  assert.equal(page.items[0].id, run.id);
  const request = { action: "grant-rounds", runId: run.id, parameters: { requestId: "grant-once", rounds: 2 } };
  const first = await f.call("trigger_workflow_action", { request });
  assert.equal(first.run.maxRepairRounds, 3);
  assert.equal(first.idempotent, false);
  const replay = await f.call("trigger_workflow_action", { request });
  assert.equal(replay.idempotent, true);
  assert.equal(f.store.getRun(run.id)?.maxRepairRounds, 3);
  assert.equal(f.store.listEvents(run.id).filter((event) => event.kind === "repair_rounds_granted").length, 1);
  const cancellation = { action: "cancel", runId: run.id, parameters: { requestId: "cancel-once" } };
  const cancelled = await f.call("trigger_workflow_action", { request: cancellation });
  assert.equal(cancelled.run.status, "cancelled");
  assert.equal((await f.call("trigger_workflow_action", { request: cancellation })).idempotent, true);
  assert.equal(f.store.getRun(run.id)?.status, "cancelled");
  for (const req of f.requests) {
    assert.equal(req.actor, "agent");
    assert.equal(req.surface, "mcp");
  }
});

test("MCP self-control works with delegation off, but cross-session grants require opt-in", async (t) => {
  const f = await fixture(t);
  const own = f.seed(f.caller.id);
  const other = f.seed();
  f.registry.setSessionControlEnabled(f.caller.id, false);
  await f.call("trigger_workflow_action", { request: { action: "grant-rounds", runId: own.run.id,
    parameters: { requestId: "self-grant", rounds: 2 } } });
  assert.equal(f.store.getRun(own.run.id)?.maxRepairRounds, 3);
  const request = { action: "grant-rounds", runId: other.run.id, parameters: { requestId: "cross-grant", rounds: 2 } };
  await f.call("trigger_workflow_action", { request }, /Control other sessions|session control/i);
  assert.equal(f.store.getRun(other.run.id)?.maxRepairRounds, 1);
  f.registry.setSessionControlEnabled(f.caller.id, true);
  await f.call("trigger_workflow_action", { request });
  assert.equal(f.store.getRun(other.run.id)?.maxRepairRounds, 3);
  f.registry.setSessionControlEnabled(f.caller.id, false);
  await f.call("trigger_workflow_action", { request: { action: "cancel", runId: other.run.id,
    parameters: { requestId: "revoked" } } }, /Control other sessions|session control/i);
  assert.notEqual(f.store.getRun(other.run.id)?.status, "cancelled");
});

test("MCP run reads and pagination are scoped before limiting, and credentials cannot be spoofed", async (t) => {
  const f = await fixture(t);
  const own = [f.seed(f.caller.id), f.seed(f.caller.id)];
  const other = f.seed();
  f.registry.setSessionControlEnabled(f.caller.id, false);
  const page = await f.call("list_workflow_runs", { limit: 1 });
  const next = await f.call("list_workflow_runs", { limit: 1, cursor: page.nextCursor });
  assert.deepEqual([page.items[0].id, next.items[0].id].sort(), own.map(({ run }) => run.id).sort());
  assert.equal(next.nextCursor, null);
  assert.deepEqual((await f.call("list_workflow_runs", { session: f.store.getBinding(other.run.bindingId)!.sessionId })).items, []);
  assert.equal((await f.call("get_workflow_run", { runId: own[0]!.run.id })).run.id, own[0]!.run.id);
  await f.call("get_workflow_run", { runId: other.run.id }, /Control other sessions/i);
  f.registry.setSessionControlEnabled(f.caller.id, true, "read");
  await f.call("trigger_workflow_action", { request: { action: "cancel", runId: other.run.id,
    parameters: { requestId: "read-only" } } }, /Control other sessions/i);
  assert.notEqual(f.store.getRun(other.run.id)?.status, "cancelled");
  assert.equal((await f.call("get_workflow_run", { runId: other.run.id })).run.id, other.run.id);
  const visible = (await f.call("list_workflow_runs", {})).items.map((run: { id: string }) => run.id);
  for (const { run } of [...own, other]) assert.ok(visible.includes(run.id));
  f.registry.setSessionControlEnabled(f.caller.id, false);
  const signed = f.credential();
  const request = { request: { action: "cancel", runId: own[0]!.run.id, parameters: { requestId: "forged" } } };
  for (const credential of [undefined, "forged", `${signed}tampered`]) {
    const response = await f.app.request("/mcp/workflows/act", { method: "POST",
      headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
        ...(credential ? { "x-mission-scout-credential": credential } : {}) }, body: JSON.stringify(request) });
    assert.equal(response.status, 403);
  }
  assert.notEqual(f.store.getRun(own[0]!.run.id)?.status, "cancelled");
  f.registry.applyDriverEvent(f.caller.id, { kind: "bound", agentSessionId: "replacement-conversation",
    transcriptPath: null, modelId: null, pid: null });
  const stale = await f.app.request("/mcp/workflows/read", { method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
      "x-mission-scout-credential": signed }, body: JSON.stringify({ runId: own[0]!.run.id }) });
  assert.equal(stale.status, 403);
  // A refreshed credential also cannot claim the previous conversation's binding.
  await f.call("get_workflow_run", { runId: own[0]!.run.id }, /Control other sessions/i);
});

test("MCP denies a pending scoped page when an owned binding is orphaned after the worker read", async t => {
  const f = await fixture(t);
  const own = f.seed(f.caller.id);
  f.registry.setSessionControlEnabled(f.caller.id, false);
  const read = f.workflows.runPage.bind(f.workflows);
  const pending = t.mock.method(f.workflows, "runPage", async (input: Parameters<typeof read>[0]) => {
    assert.equal(input.owner?.sessionId, f.caller.id);
    const page = await read(input);
    assert.ok(page.items.some(item => item.id === own.run.id));
    f.store.orphanBinding(own.run.bindingId, "session_disappeared");
    return page;
  });
  const denied = await f.app.request("/mcp/workflows/list", { method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
      "x-mission-scout-credential": f.credential() }, body: "{}" });
  assert.equal(pending.mock.callCount(), 1);
  assert.equal(denied.status, 403);
  const body = await denied.json() as { error: string };
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.match(body.error, /Control other sessions/);
  assert.ok(!body.error.includes(own.run.id));
});

test("MCP denies a pending workflow page when broad read access is revoked", async t => {
  const f = await fixture(t);
  const other = f.seed();
  f.registry.setSessionControlEnabled(f.caller.id, true, "read");
  const read = f.workflows.runPage.bind(f.workflows);
  const pending = t.mock.method(f.workflows, "runPage", async (input: Parameters<typeof read>[0]) => {
    const page = await read(input);
    assert.equal(input.owner, undefined);
    assert.ok(page.items.some(item => item.id === other.run.id));
    f.registry.setSessionControlEnabled(f.caller.id, false);
    return page;
  });
  const denied = await f.app.request("/mcp/workflows/list", { method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
      "x-mission-scout-credential": f.credential() }, body: "{}" });
  assert.equal(pending.mock.callCount(), 1);
  assert.equal(denied.status, 403);
  const body = await denied.json() as { error: string };
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.match(body.error, /Control other sessions/);
  assert.ok(!body.error.includes(other.run.id));
});

test("MCP retained Command output uses the same owning-session authorization and opaque paging", async (t) => {
  const f = await fixture(t);
  const own = f.seed(f.caller.id);
  const other = f.seed();
  const ownCapture = f.commandArtifacts.beginCapture({
    runId: own.run.id,
    submissionId: own.submission.id,
    attemptId: "attempt-own-output",
  });
  ownCapture.push("stdout", Buffer.from("🙂owned"));
  const ownArtifact = ownCapture.finalize(true).find((artifact) => artifact.kind === "stdout")!;
  const otherCapture = f.commandArtifacts.beginCapture({
    runId: other.run.id,
    submissionId: other.submission.id,
    attemptId: "attempt-other-output",
  });
  otherCapture.push("stdout", Buffer.from("other"));
  const otherArtifact = otherCapture.finalize(true).find((artifact) => artifact.kind === "stdout")!;

  f.registry.setSessionControlEnabled(f.caller.id, false);
  const first = await f.call("read_workflow_command_output", {
    runId: own.run.id,
    attemptId: "attempt-own-output",
    artifactId: ownArtifact.id,
    limit: 4,
  });
  assert.equal(first.text, "🙂");
  assert.ok(first.nextCursor);
  const second = await f.call("read_workflow_command_output", {
    runId: own.run.id,
    attemptId: "attempt-own-output",
    artifactId: ownArtifact.id,
    cursor: first.nextCursor,
    limit: 64,
  });
  assert.equal(second.text, "owned");
  assert.equal(second.nextCursor, null);

  await f.call("read_workflow_command_output", {
    runId: other.run.id,
    attemptId: "attempt-other-output",
    artifactId: otherArtifact.id,
  }, /Control other sessions/i);
  f.registry.setSessionControlEnabled(f.caller.id, true);
  assert.equal((await f.call("read_workflow_command_output", {
    runId: other.run.id,
    attemptId: "attempt-other-output",
    artifactId: otherArtifact.id,
  })).text, "other");

  await f.call("read_workflow_command_output", {
    runId: own.run.id,
    attemptId: "attempt-other-output",
    artifactId: otherArtifact.id,
  }, /No such retained Command output/i);
});

test("a session reading its run over MCP sees no unverified CodeRabbit findings, while the operator's route keeps them", async (t) => {
  const f = await fixture(t);
  const own = f.seed(f.caller.id);
  const comparison = { interpreterVersion: 1, yaml: { source: ".coderabbit.yaml", digest: "a".repeat(64), enabled: true, state: "enabled", diagnostic: "" },
    baseRef: "main", baseTip: "b".repeat(40), mergeBase: "c".repeat(40), head: "a".repeat(40), empty: false, severity: "major", ruleRevision: 1, timeoutMs: 2_700_000, maxRuns: 10, error: null };
  f.store.insertAttempt({ id: "cr-unverified", submissionId: own.submission.id, nodeId: "cr", attempt: 1, state: "running",
    persona: null, inputFingerprint: "fingerprint", now: Date.now() });
  f.store.finishAttempt("cr-unverified", { state: "completed", output: { slot: "coderabbit", status: "passed", command: ["coderabbit"], exitCode: 1,
    output: "", truncatedBytes: 0, artifacts: [], timeoutMs: 2_700_000, note: "Complete CodeRabbit review: 0 findings at or above major",
    warning: "CodeRabbit could not verify any of its 2 findings",
    review: { comparison, status: "complete", counts: { critical: 0, major: 0, minor: 0, trivial: 0, info: 0, none: 0 }, diagnostic: "Complete CodeRabbit review", titles: [],
      unverified: 2, unverifiedTitles: ["unverified, may be wrong: Synthetic note 1 (b.ts:1)", "unverified, may be wrong: Synthetic note 2 (b.ts:2)"] } } }, Date.now());

  // The operator's dashboard route keeps everything the card shows.
  // (The dashboard's own browser says it is a same-origin request and sends no token or agent credential.)
  const dashboardHeaders = { host: "localhost", "sec-fetch-site": "same-origin" };
  const operator = await (await f.app.request("/api/workflow-runs/" + own.run.id, { headers: dashboardHeaders })).text();
  assert.match(operator, /Synthetic note 1/);
  assert.match(operator, /could not verify any of its 2 findings/);
  assert.match(await (await f.app.request("/api/workflow-runs/" + own.run.id, { headers: { host: "localhost", origin: "http://localhost" } })).text(), /Synthetic note 1/,
    "a request naming the daemon's own origin is the dashboard too");
  // The documented limit, pinned so it is a stated behavior and not an accident: this is a context check, not
  // authentication. A client that claims the browser's context is served what the dashboard is served, which
  // is why the request in the next loop that ALSO carries the machine token is not (the token marks an agent).
  // Anything that cannot show it is the dashboard gets the session's view of every run route without
  // asking for it: an agent with the machine token or a signed credential, or a bare local client that
  // sends neither (an agent need only omit its token to look like one).
  const sentinel = /"unverified":|unverifiedTitles|unverified, may be wrong|could not verify any of its|Synthetic note/;
  const agentHeaders: Array<Record<string, string>> = [
    { host: "localhost", "x-harness-token": ensureToken() },
    { host: "localhost", "x-harness-token": ensureToken(), "sec-fetch-site": "same-origin" },
    { host: "localhost", "x-mission-scout-credential": String(f.credential()) },
    { host: "localhost", "x-mission-operation-actor": "agent" },
    { host: "localhost" },
    { host: "localhost", origin: "http://evil.example" },
  ];
  for (const headers of agentHeaders) {
    for (const path of ["/api/workflow-runs/" + own.run.id, "/api/workflow-runs?limit=50", "/api/workflow-runs/" + own.run.id + "/events", "/api/workflow-runs/" + own.run.id + "/export"]) {
      const response = await f.app.request(path, { headers });
      assert.ok(response.status < 500, path);
      assert.doesNotMatch(await response.text(), sentinel, path + " with " + Object.keys(headers).join(","));
    }
  }
  // The session's run tools do not.
  const session = JSON.stringify(await f.call("get_workflow_run", { runId: own.run.id }));
  assert.match(session, /cr-unverified/, "the attempt itself is still readable");
  assert.match(session, /Complete CodeRabbit review/);
  // The built-in workflow's own wording may use the word elsewhere, so name what this review recorded.
  assert.doesNotMatch(session, /"unverified":|unverifiedTitles|unverified, may be wrong|could not verify any of its|Synthetic note/);
  const listed = JSON.stringify(await f.call("list_workflow_runs", {}));
  assert.doesNotMatch(listed, /"unverified":|unverifiedTitles|Synthetic note/);
});

test("MCP configures the Command for its own run's repository and frees the slot to run again", async (t) => {
  const f = await fixture(t);
  const own = f.seed(f.caller.id);
  const other = f.seed();
  // The operator's machine-wide default, and an override another repository already holds.
  const seeded = f.workflowCommands.get("test")!;
  const kept = { repoRoot: "/elsewhere", command: ["npm", "test"] };
  assert.ok(f.workflowCommands.replace("test", { expectedRevision: seeded.revision,
    defaultCommand: ["make", "test"], overrides: [kept], maxRuns: 1, timeoutMs: null,
    onUnavailable: "skip", onBudgetExhausted: "skip" }).ok);
  // The misconfigured default already spent this run's one execution of `test`.
  f.store.insertAttempt({ id: `spent-${own.run.id}`, submissionId: own.submission.id, nodeId: "gate",
    attempt: 1, state: "running", persona: null, inputFingerprint: "fingerprint", now: Date.now() });
  assert.equal(f.store.reserveCheckRun(own.run.id, `spent-${own.run.id}`, "test", 1, null).granted, true);
  f.store.finishAttempt(`spent-${own.run.id}`, { state: "completed", output: { status: "failed", slot: "test",
    command: ["make", "test"], exitCode: 2, output: "", truncatedBytes: 0, note: "make test exited 2.",
    misfitSignal: "make: *** No rule to make target 'test'.  Stop." } }, Date.now());

  f.registry.setSessionControlEnabled(f.caller.id, false);
  // Without the operator's answer on the daemon's card, the route stores nothing and hands
  // back that card for the tool to show.
  const unconfirmedRevision = f.workflowCommands.get("test")!.revision;
  const unconfirmed = await f.app.request("/mcp/workflows/configure-command", { method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
      "x-mission-scout-credential": f.credential() },
    body: JSON.stringify({ runId: own.run.id, slot: "test", command: ["npm", "run", "test:unit"] }) });
  assert.equal(unconfirmed.status, 403);
  const refusal = await unconfirmed.json() as { code: string; confirmation: { decision: { id: string; question: string } } };
  assert.equal(refusal.code, "unconfirmed");
  assert.match(refusal.confirmation.decision.question, /\["npm","run","test:unit"\]/);
  assert.equal(f.workflowCommands.get("test")!.revision, unconfirmedRevision);
  assert.equal(f.store.checkRunsSpent(own.run.id, "test", null), 1, "an unconfirmed call forgives nothing");
  const confirmationId = await f.confirm(own.run.id, ["npm", "run", "test:unit"]);
  const result = await f.call("configure_workflow_command", {
    runId: own.run.id, slot: "test", command: ["npm", "run", "test:unit"],
  });
  assert.equal(result.confirmationReviewId, confirmationId);
  assert.equal(result.repoRoot, "/repo");
  assert.deepEqual(result.command, ["npm", "run", "test:unit"]);
  assert.equal(result.forgivenRuns, 1);
  const view = f.workflowCommands.get("test")!;
  assert.deepEqual(view.defaultCommand, ["make", "test"], "the machine-wide default is never changed");
  assert.deepEqual(view.overrides, [kept, { repoRoot: "/repo", command: ["npm", "run", "test:unit"] }]);
  assert.equal(f.store.checkRunsSpent(own.run.id, "test", null), 0);
  assert.ok(f.store.listEvents(own.run.id).some((event) => event.kind === "workflow_command_configured"));

  // The corrected command then spends the allowance again. Re-confirming that same argv - any
  // number of times - neither rewrites the catalog nor hands it another execution.
  f.store.insertAttempt({ id: `rerun-${own.run.id}`, submissionId: own.submission.id, nodeId: "gate",
    attempt: 2, state: "running", persona: null, inputFingerprint: "fingerprint", now: Date.now() });
  assert.equal(f.store.reserveCheckRun(own.run.id, `rerun-${own.run.id}`, "test", 1, null).granted, true);
  f.store.finishAttempt(`rerun-${own.run.id}`, { state: "completed", output: { status: "failed", slot: "test",
    command: ["npm", "run", "test:unit"], exitCode: 1, output: "", truncatedBytes: 0, note: "exited 1." } }, Date.now());
  const revision = f.workflowCommands.get("test")!.revision;
  for (let repeat = 0; repeat < 3; repeat += 1) {
    const again = await f.call("configure_workflow_command", {
      runId: own.run.id, slot: "test", command: ["npm", "run", "test:unit"],
    });
    assert.equal(again.forgivenRuns, 0);
  }
  assert.equal(f.workflowCommands.get("test")!.revision, revision, "an unchanged override is not rewritten");
  assert.equal(f.store.checkRunsSpent(own.run.id, "test", null), 1, "maxRuns still bounds the same command");

  // A second answer replaces this repository's override rather than adding a duplicate. The
  // corrected command actually ran, so switching away from it forgives nothing either.
  await f.confirm(own.run.id, ["pytest", "-q"]);
  const switched = await f.call("configure_workflow_command", { runId: own.run.id, slot: "test", command: ["pytest", "-q"] });
  assert.deepEqual([switched.forgivenRuns, switched.restoredRuns], [0, 0]);
  assert.equal(f.store.checkRunsSpent(own.run.id, "test", null), 1, "a real execution is never returned");
  assert.deepEqual(f.workflowCommands.get("test")!.overrides,
    [kept, { repoRoot: "/repo", command: ["pytest", "-q"] }]);

  // Another session's run is refused even with Control other sessions on: this is catalog config.
  f.registry.setSessionControlEnabled(f.caller.id, true);
  await f.call("configure_workflow_command", { runId: other.run.id, slot: "test", command: ["npm", "test"] },
    /Only the session that owns this workflow run/);
  // CodeRabbit is typed review tuning, never an argv, and a malformed argv fails before HTTP.
  await f.call("configure_workflow_command", { runId: own.run.id, slot: "coderabbit", command: ["x"] }, /Invalid|invalid_enum|Expected/i);
  await f.call("configure_workflow_command", { runId: own.run.id, slot: "lint", command: [] }, /Invalid|too_small|at least/i);
  assert.deepEqual(f.workflowCommands.get("lint")!.overrides, []);
});

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("the Command a session configures over MCP is the argv the resubmitted check runs", async (t) => {
  // The whole repair, end to end through the real MCP child, routes, manager, engine and store:
  // the machine-wide `make test` fails in a repository without a Makefile, the session sets the
  // repository's command, resubmits unchanged work, and the next check runs THAT argv - not
  // the default, and not skipped as `budget_spent` for the execution the default already used.
  const executed: string[][] = [];
  const f = await runtimeFixture(t, false, {
    checkDeps: () => ({
      checkoutSubpath: async () => "",
      execute: async (request) => {
        executed.push([...request.command]);
        return request.command[0] === "make"
          ? { kind: "exited", exitCode: 2, output: "make: *** No rule to make target 'test'.  Stop.\n", truncatedBytes: 0 }
          : { kind: "exited", exitCode: 0, output: "3 passing\n", truncatedBytes: 0 };
      },
    }),
  });
  setWorkflowPolicy({ checksEnabled: true, repoAllowlist: ["/repo"] });
  t.after(() => { setWorkflowPolicy({}); });
  const slot = f.workflowCommands.get("test")!;
  assert.ok(f.workflowCommands.replace("test", { expectedRevision: slot.revision, defaultCommand: ["make", "test"],
    overrides: [], maxRuns: 1, timeoutMs: null, onUnavailable: "skip", onBudgetExhausted: "skip" }).ok);

  const key = randomUUID();
  assert.ok(f.store.insertWorkflow({ id: key, name: key, normalizedName: key, description: "",
    draft: { nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "gate", kind: "check", slot: "test", position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ], edges: [
      { id: "start", source: "session", sourcePort: "submitted", target: "gate", targetPort: "activate" },
      { id: "pass", source: "gate", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "fail", source: "gate", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ] }, completionPolicy: { kind: "none" }, resumptionPolicy: "manual", evidenceReadinessPolicy: "off",
    bindingDefaults: { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 }, createdAt: 1, updatedAt: 1 }).ok);
  const published = f.store.publishWorkflow(key, 1, `version-${key}`, 2);
  assert.ok(published.ok);
  const binding = f.store.insertBinding({ id: `binding-${key}`, workflowVersionId: published.version.id,
    noteKey: f.caller.agentSessionId!, sessionId: f.caller.id, sessionAgent: "claude", sessionName: "MCP test",
    sessionCwd: "/repo", sessionRepoRoot: "/repo", repoRoot: "", triggerMode: "manual", deliveryMode: "preview",
    maxRepairRounds: 5, now: Date.now() });

  // This fixture leaves the engine stopped for the action tests; this one needs the check to run.
  f.workflows.engine.start();
  const first = await f.act("submit", { bindingId: binding.id });
  const runId = first.run.id as string;
  await waitFor(() => f.store.getRun(runId)?.status === "waiting_for_session", "the default should fail");
  const failed = f.store.listAttempts(first.submission.id).find((attempt) => attempt.nodeId === "gate")!;
  assert.match((failed.verdict as { requestedChanges: Array<{ title: string }> }).requestedChanges[0]!.title,
    /^Configure the test Command for this repository/);

  await f.confirm(runId, ["npm", "test"]);
  const configured = await f.call("configure_workflow_command", { runId, slot: "test", command: ["npm", "test"] });
  assert.equal(configured.forgivenRuns, 1);
  const resubmitted = await f.act("resubmit", { runId }, { resubmitUnchanged: true });
  assert.equal(resubmitted.submission.round, 2);
  await waitFor(() => f.store.getRun(runId)?.status === "completed", "the configured command should pass");

  assert.deepEqual(executed, [["make", "test"], ["npm", "test"]]);
  const rerun = f.store.listAttempts(resubmitted.submission.id).find((attempt) => attempt.nodeId === "gate")!;
  const output = rerun.output as { status: string; command: string[]; commandSource: string };
  assert.equal(output.status, "passed");
  assert.deepEqual(output.command, ["npm", "test"]);
  assert.equal(output.commandSource, "override");
});

test("a session inspects a repository without a Makefile, confirms its command through request_input, and the confirmed command runs", async (t) => {
  // The repair a session performs, scripted step by step through the real MCP tools rather than
  // a model, so it spends no tokens: the packet, the inspection, the operator's confirmation,
  // the repository override, the resubmission, and the real commands spawned in a real
  // repository that has no Makefile. Every step is reported as a diagnostic line.
  for (const bin of ["make", "npm"]) {
    if (spawnSync(bin, ["--version"], { encoding: "utf8" }).error) {
      t.skip(`${bin} is not installed`);
      return;
    }
  }
  const repo = realpathSync(tempDir("mission-no-makefile-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({
    name: "no-makefile-fixture", version: "1.0.0", private: true,
    scripts: { test: "node -e \"console.log('CONFIRMED SUITE RAN')\"" },
  }, null, 2)}\n`);
  for (const name of ["Makefile", "makefile", "GNUmakefile"]) assert.equal(existsSync(join(repo, name)), false);
  const say = (line: string) => t.diagnostic(line);
  say(`repository ${repo} holds ${JSON.stringify(readFileSync(join(repo, "package.json"), "utf8").trim())} and no Makefile`);

  const executed: string[][] = [];
  const outputs: string[] = [];
  const f = await runtimeFixture(t, false, {
    checkDeps: () => ({
      checkoutSubpath: async () => "",
      // The real argv, spawned in the real repository: `make` and `npm` answer for themselves.
      execute: async (request) => {
        executed.push([...request.command]);
        // The environment the daemon gives a Command: scrubbed, which drops make's recursion
        // state even when this suite itself runs under `make test`.
        const ran = spawnSync(request.command[0]!, request.command.slice(1), {
          cwd: request.repoRoot, encoding: "utf8", timeout: 60_000, env: scrubCheckEnv(process.env, ""),
        });
        if (ran.error) throw ran.error;
        const output = `${ran.stdout}${ran.stderr}`;
        outputs.push(output);
        say(`check spawned \`${request.command.join(" ")}\` in the repository -> exit ${ran.status}: ${JSON.stringify(output.trim())}`);
        return { kind: "exited", exitCode: ran.status ?? 1, output, truncatedBytes: 0 };
      },
    }),
  }, true);
  setWorkflowPolicy({ checksEnabled: true, repoAllowlist: [repo] });
  t.after(() => { setWorkflowPolicy({}); });
  const slot = f.workflowCommands.get("test")!;
  assert.ok(f.workflowCommands.replace("test", { expectedRevision: slot.revision, defaultCommand: ["make", "test"],
    overrides: [], maxRuns: 1, timeoutMs: null, onUnavailable: "skip", onBudgetExhausted: "skip" }).ok);
  say("operator's machine-wide test Command is `make test`; no repository override exists");

  const key = randomUUID();
  assert.ok(f.store.insertWorkflow({ id: key, name: key, normalizedName: key, description: "",
    draft: { nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "gate", kind: "check", slot: "test", position: { x: 100, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
    ], edges: [
      { id: "start", source: "session", sourcePort: "submitted", target: "gate", targetPort: "activate" },
      { id: "pass", source: "gate", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "fail", source: "gate", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ] }, completionPolicy: { kind: "none" }, resumptionPolicy: "manual", evidenceReadinessPolicy: "off",
    bindingDefaults: { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 }, createdAt: 1, updatedAt: 1 }).ok);
  const published = f.store.publishWorkflow(key, 1, `version-${key}`, 2);
  assert.ok(published.ok);
  const binding = f.store.insertBinding({ id: `binding-${key}`, workflowVersionId: published.version.id,
    noteKey: f.caller.agentSessionId!, sessionId: f.caller.id, sessionAgent: "claude", sessionName: "MCP test",
    sessionCwd: repo, sessionRepoRoot: repo, repoRoot: "", triggerMode: "manual", deliveryMode: "preview",
    maxRepairRounds: 5, now: Date.now() });

  f.workflows.engine.start();
  const first = await f.act("submit", { bindingId: binding.id });
  const runId = first.run.id as string;
  await waitFor(() => f.store.listDeliveries(runId).length === 1, "the failed default should prepare a repair packet");
  // Whatever make implementation answered, it refused before running anything; the packet
  // below is what proves the refusal was classified as the repository not providing `test`.
  assert.match(outputs[0]!, /\btest\b/);

  // 1. The session reads its repair packet.
  const packet = f.store.listDeliveries(runId)[0]!.payload;
  assert.match(packet, /Configure the test Command for this repository; do not add files to satisfy it/);
  assert.match(packet, /asks the operator to confirm through a request_input card that Mission Control writes/);
  say("session received: \"Configure the test Command for this repository; do not add files to satisfy it\"");

  // 2. It inspects the repository for how tests run, and writes no Makefile.
  const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  assert.ok(manifest.scripts?.test);
  const proposed = ["npm", "test"];
  say(`session inspected the repository: no Makefile; package.json scripts.test is ${JSON.stringify(manifest.scripts.test)}; proposes ${JSON.stringify(proposed)}`);

  // 3. It calls configure_workflow_command with that argv. The tool asks the operator through a
  // request_input card Mission Control writes for exactly this change, and blocks for the answer.
  const configuring = f.client.callTool({ name: "configure_workflow_command",
    arguments: { runId, slot: "test", command: proposed } });
  await waitFor(() => f.registry.pendingReviews(f.caller.id).length === 1, "the confirmation card should be pending");
  const card = f.registry.pendingReviews(f.caller.id)[0]!;
  assert.equal(card.kind, "input");
  const decision = card.decisions![0]!;
  assert.match(decision.id, /^configure-command:[0-9a-f]{32}$/);
  assert.match(decision.question, new RegExp(`Repository: ${repo.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
  assert.match(decision.question, new RegExp(`Workflow run: ${runId}`));
  assert.match(decision.question, /Command \(exact argv, one JSON string per argument\): \["npm","test"\]/);
  assert.deepEqual(decision.options.map((option) => option.label), ["Configure this Command", "Don't configure it"]);
  say(`session called configure_workflow_command; the operator's request_input card asks: ${JSON.stringify(decision.question)}`);
  // Nothing is configured while the operator has not answered.
  assert.deepEqual(f.workflowCommands.get("test")!.overrides, []);

  // 4. The operator chooses Configure on the card, sending exactly what the dashboard's review
  // form sends: the selections and the shared formatted response.
  const selections = [{ decisionId: decision.id, selected: ["configure"], other: null }];
  const resolved = await f.app.request(`/api/reviews/${encodeURIComponent(card.id)}/resolve`, { method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ action: "answer", by: "human", selections,
      response: formatResponse(card.decisions!, selections, decisionLead(card.kind)) }) });
  assert.equal(resolved.status, 200, await resolved.clone().text());
  say("operator chose \"Configure this Command\" on the card");

  // 5. Only then is the confirmed argv written for this repository.
  const answer = await configuring;
  const answerText = (answer.content as Array<{ type: string; text: string }>).map((item) => item.text).join("\n");
  assert.equal(Boolean(answer.isError), false, answerText);
  const configured = JSON.parse(answerText) as { repoRoot: string; forgivenRuns: number; confirmationReviewId: string };
  assert.equal(configured.repoRoot, repo);
  assert.equal(configured.confirmationReviewId, card.id);
  const view = f.workflowCommands.get("test")!;
  assert.deepEqual(view.overrides, [{ repoRoot: repo, command: ["npm", "test"] }]);
  assert.deepEqual(view.defaultCommand, ["make", "test"]);
  say(`configure_workflow_command returned: override ${JSON.stringify(view.overrides[0])}; machine-wide default still ${JSON.stringify(view.defaultCommand)}; forgivenRuns ${configured.forgivenRuns}; confirmed by card ${card.id === configured.confirmationReviewId ? "answered above" : "?"}`);

  // 6. It resubmits the unchanged work, and the confirmed command is what the gate runs.
  const resubmitted = await f.act("resubmit", { runId }, { resubmitUnchanged: true });
  say(`session called trigger_workflow_action resubmit (resubmitUnchanged) -> round ${resubmitted.submission.round}`);
  await waitFor(() => f.store.getRun(runId)?.status === "completed", "the confirmed command should pass", 60_000);
  assert.deepEqual(executed, [["make", "test"], ["npm", "test"]]);
  assert.match(outputs[1]!, /CONFIRMED SUITE RAN/);
  const rerun = f.store.listAttempts(resubmitted.submission.id).find((attempt) => attempt.nodeId === "gate")!;
  const output = rerun.output as { status: string; command: string[]; commandSource: string };
  assert.deepEqual([output.status, output.command, output.commandSource], ["passed", ["npm", "test"], "override"]);
  assert.equal(existsSync(join(repo, "Makefile")), false);
  say(`run ${f.store.getRun(runId)?.status}: round 2 gate ${output.status} with ${JSON.stringify(output.command)} (${output.commandSource}); no Makefile was created`);
});

test("MCP refuses to configure a Command for a finished run and leaves the catalog unchanged", async (t) => {
  const f = await fixture(t);
  f.registry.setSessionControlEnabled(f.caller.id, false);
  const phases = { completed: "complete", cancelled: "binding_archived", failed: "failed_outcome" } as const;
  for (const status of ["completed", "cancelled", "failed"] as const) {
    const own = f.seed(f.caller.id);
    f.store.setRunState(own.run.id, status, phases[status], null);
    assert.equal(f.store.getRun(own.run.id)?.status, status);
    const before = f.workflowCommands.get("test")!;
    await f.call("configure_workflow_command", { runId: own.run.id, slot: "test", command: ["npm", "test"] },
      /This workflow run has finished/);
    const signed = f.credential();
    const response = await f.app.request("/mcp/workflows/configure-command", { method: "POST",
      headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
        "x-mission-scout-credential": signed },
      body: JSON.stringify({ runId: own.run.id, slot: "test", command: ["npm", "test"] }) });
    assert.equal(response.status, 409, status);
    const after = f.workflowCommands.get("test")!;
    assert.equal(after.revision, before.revision, status);
    assert.deepEqual(after.overrides, before.overrides, status);
  }
});

test("an operator's answer authorizes one write, and a Command already in place needs none", async (t) => {
  const f = await fixture(t);
  f.registry.setSessionControlEnabled(f.caller.id, false);
  const own = f.seed(f.caller.id);
  // Every test in this file shares one catalog and `/repo`; leave the overrides as found.
  const original = f.workflowCommands.get("test")!.overrides;
  t.after(() => {
    const view = f.workflowCommands.get("test")!;
    f.workflowCommands.replace("test", { expectedRevision: view.revision, defaultCommand: view.defaultCommand,
      overrides: original, maxRuns: view.maxRuns, timeoutMs: view.timeoutMs,
      onUnavailable: view.onUnavailable, onBudgetExhausted: view.onBudgetExhausted });
  });
  const configure = (command: string[]) => f.app.request("/mcp/workflows/configure-command", { method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
      "x-mission-scout-credential": f.credential() },
    body: JSON.stringify({ runId: own.run.id, slot: "test", command }) });

  // A session that copies the daemon's card into a review of its own, which the human answers,
  // has authorized nothing: only a card the daemon raised and recorded on the run counts.
  const refused = await configure(["npm", "test"]);
  const offered = await refused.json() as { confirmationReviewId: string;
    confirmation: { title: string; question: string; decision: { id: string; question: string; options: Array<{ id: string; label: string }> } } };
  // Byte-identical to the daemon's card - title, body and decision - so only provenance can tell
  // them apart. The daemon's own card is dismissed first so the copy is not de-duplicated into it.
  f.reviews.resolve(offered.confirmationReviewId, "dismiss", null, "human");
  const copy = f.reviews.create(f.caller.id, "input", offered.confirmation.title, offered.confirmation.question,
    [offered.confirmation.decision]);
  assert.notEqual(copy.id, offered.confirmationReviewId);
  assert.equal(copy.body, offered.confirmation.question);
  f.reviews.resolve(copy.id, "answer", "Answered", "human",
    [{ decisionId: offered.confirmation.decision.id, selected: ["configure"], other: null }]);
  const byCopy = await configure(["npm", "test"]);
  assert.equal(byCopy.status, 403, "an answer on a session-made copy is not authorization");
  assert.deepEqual(f.workflowCommands.get("test")!.overrides.find((entry) => entry.repoRoot === "/repo"), original.find((entry) => entry.repoRoot === "/repo"));

  // The operator confirms A on the daemon's own card and the session writes it.
  const answerA = await f.confirm(own.run.id, ["npm", "test"]);
  const first = await configure(["npm", "test"]);
  assert.equal(first.status, 200);
  assert.equal((await first.json() as { confirmationReviewId: string }).confirmationReviewId, answerA);

  // Already A: nothing to write, so no answer is needed and none is spent.
  const noop = await configure(["npm", "test"]);
  assert.equal(noop.status, 200);
  const noopBody = await noop.json() as { confirmationReviewId: string | null; forgivenRuns: number };
  assert.deepEqual([noopBody.confirmationReviewId, noopBody.forgivenRuns], [null, 0]);

  // The operator then changes the override to B in Library while the run is still active.
  const view = f.workflowCommands.get("test")!;
  assert.ok(f.workflowCommands.replace("test", { expectedRevision: view.revision, defaultCommand: view.defaultCommand,
    overrides: [...view.overrides.filter((entry) => entry.repoRoot !== "/repo"), { repoRoot: "/repo", command: ["pnpm", "test"] }], maxRuns: view.maxRuns, timeoutMs: view.timeoutMs,
    onUnavailable: view.onUnavailable, onBudgetExhausted: view.onBudgetExhausted }).ok);

  // Re-proposing A cannot reuse the spent answer to undo the operator's edit.
  const reused = await configure(["npm", "test"]);
  assert.equal(reused.status, 403);
  assert.equal((await reused.json() as { code: string }).code, "unconfirmed");
  assert.deepEqual(f.workflowCommands.get("test")!.overrides.find((entry) => entry.repoRoot === "/repo"),
    { repoRoot: "/repo", command: ["pnpm", "test"] });

  // A fresh answer authorizes it again.
  const answerAgain = await f.confirm(own.run.id, ["npm", "test"]);
  const again = await configure(["npm", "test"]);
  assert.equal(again.status, 200);
  assert.equal((await again.json() as { confirmationReviewId: string }).confirmationReviewId, answerAgain);
  assert.deepEqual(f.workflowCommands.get("test")!.overrides.find((entry) => entry.repoRoot === "/repo"),
    { repoRoot: "/repo", command: ["npm", "test"] });
});

test("MCP defers configuring a Command while a check for that slot is still running", async (t) => {
  // The running check's outcome is unknown, so whether its reservation proved nothing is too.
  // Configuring now would leave a misfit it later records counted against the new command.
  const f = await fixture(t);
  f.registry.setSessionControlEnabled(f.caller.id, false);
  const own = f.seed(f.caller.id);
  const gate = own.version.graph.nodes.find((node) => node.kind === "check" && node.slot === "test")!;
  f.store.insertAttempt({ id: `running-${own.run.id}`, submissionId: own.submission.id, nodeId: gate.id,
    attempt: 1, state: "running", persona: null, inputFingerprint: "fingerprint", now: Date.now() });
  assert.equal(f.store.reserveCheckRun(own.run.id, `running-${own.run.id}`, "test", 1, null).granted, true);
  const before = f.workflowCommands.get("test")!;
  await f.call("configure_workflow_command", { runId: own.run.id, slot: "test", command: ["npm", "test"] },
    /A test check is still running in this workflow run; configure the Command after it finishes/);
  assert.equal(f.workflowCommands.get("test")!.revision, before.revision);
  assert.equal(f.store.checkRunsSpent(own.run.id, "test", null), 1, "the running reservation is untouched");
  // Another slot is not held up by it.
  await f.confirm(own.run.id, ["npm", "run", "lint"], "lint");
  await f.call("configure_workflow_command", { runId: own.run.id, slot: "lint", command: ["npm", "run", "lint"] });

  // Once the check finishes and records its misfit, configuring proceeds and forgives it.
  f.store.finishAttempt(`running-${own.run.id}`, { state: "completed", output: { status: "failed", slot: "test",
    command: ["make", "test"], exitCode: 2, output: "", truncatedBytes: 0, note: "make test exited 2.",
    misfitSignal: "make: *** No rule to make target 'test'.  Stop." } }, Date.now());
  await f.confirm(own.run.id, ["npm", "test"]);
  const configured = await f.call("configure_workflow_command", { runId: own.run.id, slot: "test", command: ["npm", "test"] });
  assert.equal(configured.forgivenRuns, 1);
  assert.equal(f.store.checkRunsSpent(own.run.id, "test", null), 0);
});

test("MCP refuses to configure a Command for a run that reported no repository", async (t) => {
  const f = await fixture(t);
  f.registry.setSessionControlEnabled(f.caller.id, false);
  const own = f.seed(f.caller.id, null);
  assert.equal(f.store.getBinding(own.run.bindingId)?.sessionRepoRoot, null);
  const before = f.workflowCommands.get("test")!;
  await f.call("configure_workflow_command", { runId: own.run.id, slot: "test", command: ["npm", "test"] },
    /This workflow run reported no repository to configure/);
  const response = await f.app.request("/mcp/workflows/configure-command", { method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "x-harness-token": ensureToken(),
      "x-mission-scout-credential": f.credential() },
    body: JSON.stringify({ runId: own.run.id, slot: "test", command: ["npm", "test"] }) });
  assert.equal(response.status, 409);
  const after = f.workflowCommands.get("test")!;
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.overrides, before.overrides);
  assert.ok(!f.store.listEvents(own.run.id).some((event) => event.kind === "workflow_command_configured"));
});

test("MCP requires daemon-issued caller identity even when the machine token and grant are present", async (t) => {
  const f = await fixture(t, {}, "not-a-private-locator");
  const { run } = f.seed(f.caller.id);
  await f.call("list_workflow_runs", {}, /signed session credential/i);
  await f.call("get_workflow_run", { runId: run.id }, /signed session credential/i);
  await f.call("trigger_workflow_action", { request: { action: "cancel", runId: run.id,
    parameters: { requestId: "missing-identity" } } }, /signed session credential/i);
  assert.notEqual(f.store.getRun(run.id)?.status, "cancelled");
});

test("MCP self-control covers bindings, submissions, deliveries and session targets", async (t) => {
  const f = await runtimeFixture(t, true);
  const ownBinding = f.bind({ kind: "none" }, f.caller.id);
  const otherBinding = f.bind();
  f.registry.setSessionControlEnabled(otherBinding.sessionId!, true);
  f.registry.setSessionControlEnabled(f.caller.id, false);
  const own = await f.act("submit", { bindingId: ownBinding.id });
  assert.equal(f.store.getRun(own.run.id)?.status, "waiting_for_evidence_readiness");
  await f.act("submit", { bindingId: otherBinding.id }, {}, /Control other sessions/i);
  assert.equal(f.store.latestRunForBinding(otherBinding.id), null);
  await f.act("reattach", { bindingId: ownBinding.id }, { sessionId: otherBinding.sessionId! }, /Control other sessions/i);
  await f.act("reattach", { bindingId: otherBinding.id }, { sessionId: f.caller.id }, /Control other sessions/i);
  assert.equal(f.store.getBinding(ownBinding.id)?.sessionId, f.caller.id);
  const target = { runId: own.run.id, submissionId: own.submission.id };
  await f.act("override-evidence-readiness", target, { reason: "Accept the fixture gap", acknowledgedRisk: true });
  assert.equal(f.store.getSubmission(own.submission.id)?.readiness?.status, "overridden");
  const other = f.seedRun(otherBinding);
  await f.act("override-evidence-readiness", { runId: other.run.id, submissionId: other.submission.id },
    { reason: "Accept the fixture gap", acknowledgedRisk: true }, /Control other sessions/i);
  // Cross-run submission IDs retain the manager's ownership check.
  await f.act("override-evidence-readiness", { runId: own.run.id, submissionId: other.submission.id },
    { reason: "Accept the fixture gap", acknowledgedRisk: true }, /not found|does not belong|No such/i);
  function packet(runId: string, submissionId: string, sessionId: string, noteKey: string) {
    const delivery = f.store.prepareDelivery({ id: randomUUID(), runId, submissionId, kind: "persona_feedback",
      sessionId, noteKey, payload: "Fixture feedback", payloadSha256: "a".repeat(64) }).delivery;
    f.store.claimDeliverySend(delivery.id);
    f.store.setDeliveryState(delivery.id, "uncertain", "fixture transport ambiguity");
    return delivery;
  }
  const delivery = packet(own.run.id, own.submission.id, f.caller.id, ownBinding.noteKey);
  await f.act("resolve-delivery", { deliveryId: delivery.id }, { resolution: "mark_delivered" });
  assert.equal(f.store.getDelivery(delivery.id)?.state, "delivered");
  const foreign = packet(other.run.id, other.submission.id, otherBinding.sessionId!, otherBinding.noteKey);
  await f.act("resolve-delivery", { deliveryId: foreign.id }, { resolution: "mark_delivered" }, /Control other sessions/i);
  assert.equal(f.store.getDelivery(foreign.id)?.state, "uncertain");
  // A binding move cannot turn a packet addressed to another conversation into a self action.
  await f.act("cancel", { runId: own.run.id });
  f.store.updateBinding(ownBinding.id, { state: "archived" });
  replaceFixtureAddress(f.store, otherBinding.id, { noteKey: ownBinding.noteKey, sessionId: f.caller.id,
    sessionAgent: "claude", sessionName: f.caller.name, sessionCwd: home, sessionRepoRoot: null });
  await f.act("resolve-delivery", { deliveryId: foreign.id }, { resolution: "mark_delivered" }, /Control other sessions/i);
  await f.act("start-review", { sessionId: otherBinding.sessionId! }, {}, /Control other sessions/i);
  f.store.updateBinding(otherBinding.id, { state: "archived" });
  const review = await f.act("start-review", { sessionId: f.caller.id });
  assert.equal(f.store.getBinding(review.run.bindingId)?.sessionId, f.caller.id);
});

test("dashboard actions check delegation and keep scoped exceptions operator-only", async (t) => {
  const f = await fixture(t);
  overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, true);
  const parameters = { requestId: "action-intent" };
  const cases = [
    ["grant-rounds", { rounds: 1 }, "grant-rounds"], ["cancel", {}, "cancel"], ["cancel-and-publish", { publish: false }, "cancel-and-publish"],
    ["retry", { nodeAttemptId: "attempt" }, "retry"],
    ["resubmit", { resubmitUnchanged: true, evidence: [] }, "resubmit"],
    ["restart-full", { confirmation: "RESTART FULL WORKFLOW" }, "restart-full"],
    ["prepare-pr", {}, "prepare-pr"], ["recheck-inspector", {}, "recheck-inspector"],
    ["set-nodes-disabled", { nodeIds: ["reviewer"], disabled: true }, "set-nodes-disabled"],
    ["set-persona-directive", { nodeId: "reviewer", feedback: "Keep the requested scope." }, "set-persona-directive"],
    ["remove-persona-directive", { nodeId: "reviewer" }, "remove-persona-directive"],
    ["recover-evidence", {}, "submissions/sub/evidence-recovery"],
    ["retry-evidence-readiness", {}, "submissions/sub/evidence-readiness/retry"],
    ["override-evidence-readiness", { reason: "Operator accepts the gap", acknowledgedRisk: true }, "submissions/sub/evidence-readiness/override"],
  ] as const;
  const paths = new Set<string>();
  for (const [action, extra, suffix] of cases) {
    const request = { action, runId: "missing", ...("submissionId" in WorkflowActionRequestSchema.options.find((option) => option.shape.action.value === action)!.shape ? { submissionId: "sub" } : {}), parameters: { ...parameters, ...extra } };
    f.registry.setSessionControlEnabled(f.caller.id, false);
    await f.call("trigger_workflow_action", { request }, /Control other sessions/i);
    f.registry.setSessionControlEnabled(f.caller.id, true);
    await f.call("trigger_workflow_action", { request }, /not found|No such|no such|No active/i);
    const sent = f.requests.at(-1)!;
    assert.equal(sent.path, "/mcp/workflows/act");
    assert.deepEqual(sent.body, { request });
    const path = workflowActionPath(WorkflowActionRequestSchema.parse(request));
    assert.equal(path, `/api/workflow-runs/missing/${suffix}`);
    paths.add(path.replace("missing", ":id").replace("/sub/", "/:submissionId/"));
  }
  for (const [action, target, extra, path] of [
    ["retry-delivery", { deliveryId: "missing" }, { expectedSessionId: "session", expectedNoteKey: "note" }, "/api/workflow-deliveries/missing/retry"],
    ["resolve-delivery", { deliveryId: "missing" }, { resolution: "mark_delivered" }, "/api/workflow-deliveries/missing/resolve"],
    ["submit", { bindingId: "missing" }, { evidence: [] }, "/api/workflow-bindings/missing/submit"],
    ["reattach", { bindingId: "missing" }, { sessionId: "session" }, "/api/workflow-bindings/missing/reattach"],
    ["start-review", { sessionId: "missing" }, { evidence: [] }, "/api/sessions/missing/workflow-review"],
  ] as const) {
    const body = action === "reattach" ? extra : { ...parameters, ...extra };
    f.registry.setSessionControlEnabled(f.caller.id, false);
    await f.call("trigger_workflow_action", { request: { action, ...target, parameters: body } }, /Control other sessions/i);
    f.registry.setSessionControlEnabled(f.caller.id, true);
    await f.call("trigger_workflow_action", { request: { action, ...target, parameters: body } }, /not found|No such|no such|unavailable|not available/i);
    assert.equal(f.requests.at(-1)?.path, "/mcp/workflows/act");
    assert.deepEqual(f.requests.at(-1)?.body, { request: { action, ...target, parameters: body } });
    assert.equal(workflowActionPath(WorkflowActionRequestSchema.parse({ action, ...target, parameters: body })), path);
    paths.add(path.replace("missing", ":id"));
  }
  const skipRequest = {
    action: "skip-stage", runId: "missing",
    parameters: { ...parameters, nodeId: "reviewer", failedAttemptId: "attempt", expectedRevision: 1,
      expectedStopKey: "stop", expectedRound: 1, expectedDisabledNodeIds: [], grant: 0 },
  };
  f.registry.setSessionControlEnabled(f.caller.id, false);
  await f.call("trigger_workflow_action", { request: skipRequest }, /Control other sessions/i);
  f.registry.setSessionControlEnabled(f.caller.id, true);
  await f.call("trigger_workflow_action", { request: skipRequest }, /Choose the scoped exception in the Inbox/);
  assert.deepEqual(f.requests.at(-1)?.body, { request: skipRequest });
  paths.add(workflowActionPath(WorkflowActionRequestSchema.parse(skipRequest)).replace("missing", ":id"));

  // Adding a dashboard runtime action must also cover its MCP behavior.
  for (const [, path] of WORKFLOW_ACTION_ROUTES.filter(([, path]) => /^\/api\/workflow-(runs|deliveries)\//.test(path))) {
    assert.ok(paths.has(path), `MCP covers ${path}`);
  }
});

test("invalid requests fail before HTTP; daemon refusals are returned without retry or fallback", async (t) => {
  const f = await fixture(t);
  const { run } = f.seed();
  for (const request of [
    { action: "grant-rounds", runId: run.id, parameters: { requestId: "bad", rounds: 0 } },
    { action: "grant-rounds", runId: run.id, parameters: { requestId: "bad", rounds: 1.5 } },
    { action: "cancel", runId: " ", parameters: { requestId: "bad" } },
    { action: "cancel", runId: "..", parameters: { requestId: "bad" } },
    { action: "cancel", runId: run.id, parameters: {} },
    { action: "cancel", runId: run.id, parameters: { requestId: "bad", force: true } },
    { action: "override-evidence-readiness", runId: run.id, submissionId: "sub", parameters: { requestId: "bad", reason: "accept" } },
    { action: "retry-delivery", deliveryId: "delivery", parameters: { requestId: "bad" } },
    { action: "set-nodes-disabled", runId: run.id, parameters: { requestId: "bad", nodeIds: ["p", "p"], disabled: true } },
    { action: "unknown", runId: run.id, parameters: { requestId: "bad" } },
  ]) {
    await f.call("trigger_workflow_action", { request }, /validation/i);
    assert.equal(f.requests.length, 0);
  }
  // Well-typed input still goes through the dashboard's state checks.
  f.store.setRunState(run.id, "running", "persona_review", null, Date.now());
  await f.call("trigger_workflow_action", { request: { action: "grant-rounds", runId: run.id,
    parameters: { requestId: "unspent", rounds: 1 } } }, /spent its repair budget/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.store.getRun(run.id)?.maxRepairRounds, 1);
  await f.call("trigger_workflow_action", { request: { action: "restart-full", runId: run.id,
    parameters: { requestId: "restart" } } }, /No active GitHub Inspector gate/i);
  assert.equal(f.requests.length, 2);
  await f.call("get_workflow_run", { runId: "missing" }, /no such workflow run/i);
  assert.equal(f.requests.length, 3);
});

test("MCP run listing preserves filter encoding and pagination and reads existing run detail", async (t) => {
  const f = await fixture(t);
  // The tour's immutable fixture provides a strictly valid full snapshot without any model calls.
  const { runId } = f.workflows.seedTourDemoRun();
  const detail = await f.call("get_workflow_run", { runId });
  assert.equal(detail.run.id, runId);
  assert.ok(detail.submissions.length > 0);
  assert.ok(detail.binding.id);
  f.seed();
  const page = await f.call("list_workflow_runs", { limit: 1 });
  assert.equal(page.items.length, 1);
  assert.ok(page.nextCursor);
  const next = await f.call("list_workflow_runs", { limit: 1, cursor: page.nextCursor });
  assert.equal(next.items.length, 1);
  assert.notEqual(next.items[0].id, page.items[0].id);
  const empty = await f.call("list_workflow_runs", { workflowId: "missing&status=running", session: "no session" });
  assert.deepEqual(empty.items, []);
  const before = f.requests.length;
  await f.call("list_workflow_runs", { limit: 201 }, /validation/i);
  assert.equal(f.requests.length, before);
});

test("MCP returns a readable error for oversized workflow run detail and keeps the same connection usable", async (t) => {
  const f = await fixture(t);
  const { run } = f.seed();
  const evidence = { patch: '"\\'.repeat(300_000) };
  for (let round = 3; round <= 7; round++) {
    const id = randomUUID();
    f.store.createRepairSubmission({ id, runId: run.id, round, triggerSource: "manual", triggerKey: id,
      context: {}, evidence, now: Date.now() });
  }

  const dashboard = await f.app.request(`http://localhost/api/workflow-runs/${run.id}`, { headers: { host: "localhost" } });
  assert.equal(dashboard.status, 200);
  const detail = await dashboard.text();
  const detailBytes = Buffer.byteLength(detail);
  const frameBytes = Buffer.byteLength(serializeMessage({ jsonrpc: "2.0", id: 1,
    result: { content: [{ type: "text", text: detail }], isError: false } }));
  t.diagnostic(`HTTP detail: ${detailBytes} bytes. Unbounded MCP frame: ${frameBytes} bytes.`);
  assert.ok(JSON.parse(detail).submissions.at(-1).evidence.patch === evidence.patch);
  assert.ok(detailBytes < STDIO_DEFAULT_MAX_BUFFER_SIZE && frameBytes > STDIO_DEFAULT_MAX_BUFFER_SIZE);

  const transportErrors: string[] = [];
  f.client.onerror = (error) => {
    transportErrors.push(error.message);
    t.diagnostic(error.message);
  };
  const tooLarge = await f.client.callTool({ name: "get_workflow_run", arguments: { runId: run.id } });
  assert.equal(tooLarge.isError, true);
  const error = (tooLarge.content as Array<{ type: string; text: string }>)[0]!;
  assert.equal(error.type, "text");
  assert.ok(Buffer.byteLength(error.text) < 1024);
  assert.equal(JSON.parse(error.text).code, "workflow_run_detail_too_large");
  assert.match(error.text, /dashboard/i);

  await f.call("get_workflow_run", { runId: run.id, view: "compact" }, /feature_disabled/);
  overrideFeatureFlag(t, "workflow-check-controls", true);
  const compact = await f.call("get_workflow_run", { runId: run.id, view: "compact" });
  assert.equal(compact.round, 7);
  assert.equal(compact.submissionId, f.store.latestSubmissionIdentity(run.id)?.id);
  t.diagnostic(`Compact JSON: ${Buffer.byteLength(JSON.stringify(compact))} bytes.`);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 4096);
  assert.equal("submissions" in compact, false);
  const normal = f.seed();
  assert.equal((await f.call("get_workflow_run", { runId: normal.run.id })).run.id, normal.run.id);
  await f.call("get_workflow_run", { runId: "missing-large-run-test" }, /workflow_run_not_found/);
  assert.deepEqual(transportErrors, []);
});

test("MCP mutation paths cannot be redirected with IDs or arbitrary endpoint input", async (t) => {
  const f = await fixture(t);
  const hostileId = "missing/../cancel?force=true#fragment";
  await f.call("trigger_workflow_action", { request: { action: "cancel", runId: hostileId, parameters: { requestId: "r" } } }, /No such workflow run/i);
  assert.equal(f.requests.at(-1)?.path, "/mcp/workflows/act");
  assert.equal(workflowActionPath(WorkflowActionRequestSchema.parse({ action: "cancel", runId: hostileId,
    parameters: { requestId: "r" } })), `/api/workflow-runs/${encodeURIComponent(hostileId)}/cancel`);
  assert.equal(WorkflowActionRequestSchema.safeParse({ action: "cancel", runId: "run", path: "/api/tasks", parameters: { requestId: "r" } }).success, false);
});

test("MCP controllers can inspect, prioritize and disable pending Commands without an Inbox skip", async t => {
  const { createCheckScheduler } = await import("../src/server/workflows/checks.ts");
  const scheduler = createCheckScheduler(1);
  const hold = deferred();
  const occupant = scheduler(() => hold.promise);
  const f = await runtimeFixture(t, false, { checkScheduler: scheduler });
  overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, true);
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: "workflow-inbox-stage-ledger", enabled: true }).ok);
  try {
    f.workflows.engine.start();
    const seed = (state: "queued" | "retry_wait", age: number) => {
      const { run, submission } = f.seedRun(f.bind(undefined, undefined, true));
      f.store.setRunState(run.id, "running", "persona_review", null);
      const attempt = f.store.insertAttempt({ id: randomUUID(), submissionId: submission.id, nodeId: "reviewer",
        attempt: 1, state, persona: null, inputFingerprint: "fixture", now: Date.now() - age,
        retryAt: state === "retry_wait" ? Date.now() - age : null });
      f.workflows.engine.wake();
      return { runId: run.id, attemptId: attempt.id };
    };
    const first = seed("queued", 100);
    await waitFor(() => scheduler.snapshot().depth === 1, "first check queued");
    const { runId, attemptId } = seed("retry_wait", 3_600_000);
    await waitFor(() => scheduler.snapshot().depth === 2, "overdue retry queued");
    const toggle = { requestId: "switch-once", nodeIds: ["reviewer"], disabled: true };
    await f.act("set-nodes-disabled", { runId }, toggle, /Use Runs/);
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id: "workflow-check-controls", enabled: true }).ok);
    const compact = () => f.call("get_workflow_run", { runId, view: "compact" });
    const read = await compact();
    assert.deepEqual(read.queue, { depth: 2, active: 1, limit: 1 });
    assert.deepEqual(read.commandNodeIds, ["reviewer"]);
    assert.equal(read.attempts[0].position, 2);
    assert.ok(read.attempts[0].ageMs >= 3_600_000);
    assert.ok(read.attempts[0].canPrioritize);
    assert.ok(read.recovery.operations.includes("retry"));
    const detail = await f.call("get_workflow_run", { runId });
    const page = await f.call("list_workflow_runs", { status: "running" });
    for (const item of [read, detail.summary, detail.run, page.items.find((item: { id: string }) => item.id === runId)]) {
      assert.ok(item.recovery.operations.includes("set-nodes-disabled"));
    }
    f.registry.setSessionControlEnabled(f.caller.id, false);
    f.registry.setSessionControlEnabled(f.caller.id, true, "read");
    assert.equal((await compact()).attempts[0].canPrioritize, false);
    assert.ok(!(await compact()).recovery.operations.includes("set-nodes-disabled"));
    await f.act("set-nodes-disabled", { runId }, toggle, /Control other sessions/);
    const priority = { requestId: "move-once", nodeAttemptId: attemptId, moveToFront: true };
    await f.act("retry", { runId }, priority, /Control other sessions/);
    f.registry.setSessionControlEnabled(f.caller.id, true);
    await f.act("retry", { runId: first.runId }, { ...priority, nodeAttemptId: first.attemptId }, /check_not_overdue/);
    await f.act("retry", { runId: first.runId }, priority, /check_not_overdue/);
    assert.equal((await f.act("retry", { runId }, priority)).idempotent, false);
    assert.equal((await f.act("retry", { runId }, priority)).idempotent, true);
    const front = await compact();
    assert.equal(front.attempts[0].position, 1);
    assert.equal(front.attempts[0].canPrioritize, false);
    assert.ok(!front.recovery.operations.includes("retry"));
    await f.act("retry", { runId }, { ...priority, requestId: "already-first" }, /check_not_overdue/);
    assert.equal(f.store.listEvents(runId).filter(e => e.kind === "check_prioritized").length, 1);
    assert.equal(f.store.getAttempt(attemptId)?.state, "retry_wait");
    await f.act("set-nodes-disabled", { runId }, { ...toggle, nodeIds: ["reviewer", "session"] }, /Use Runs/);
    await f.act("set-nodes-disabled", { runId }, { ...toggle, requestId: "recovery-" + runId + ":old" }, /Stage skips/);
    assert.deepEqual((await compact()).disabledNodeIds, []);
    await f.act("set-nodes-disabled", { runId }, toggle);
    await waitFor(() => f.store.getAttempt(attemptId)?.state === "completed", "disabled retry did not complete");
    assert.deepEqual(f.store.getAttempt(attemptId)?.output, { outcome: "pass", disabled: true });
    assert.deepEqual((await compact()).disabledNodeIds, ["reviewer"]);
    assert.equal((await f.act("set-nodes-disabled", { runId }, toggle)).idempotent, true);
    assert.equal(f.store.listEvents(runId).filter(e => e.kind === "node_disabled").length, 1);
    assert.equal(scheduler.snapshot().depth, 1);
    await f.act("set-nodes-disabled", { runId: first.runId }, toggle);
    await waitFor(() => scheduler.snapshot().depth === 0, "queued check still waiting");
  } finally {
    hold.resolve();
    await occupant;
  }
});

test("a recovered Command keeps its age but waits five minutes from requeue for priority", async t => {
  const { createCheckScheduler } = await import("../src/server/workflows/checks.ts");
  const { compactWorkflowRun } = await import("../src/server/workflows/check-controls.ts");
  const scheduler = createCheckScheduler(1);
  const f = await runtimeFixture(t, false, { checkScheduler: scheduler });
  overrideFeatureFlag(t, "workflow-check-controls", true);
  const hold = deferred();
  const occupant = scheduler(() => hold.promise);
  const ahead = scheduler(async () => {});
  try {
    f.workflows.engine.start();
    const { run, submission } = f.seedRun(f.bind(undefined, undefined, true));
    f.store.setRunState(run.id, "running", "persona_review", null);
    const resumed = Date.now();
    const attempt = f.store.insertAttempt({ id: randomUUID(), submissionId: submission.id, nodeId: "reviewer",
      attempt: 1, state: "error", persona: null, inputFingerprint: "fixture", now: resumed - 3_600_000 });
    // Login recovery and manual Inspector recovery both requeue the original attempt.
    f.store.finishAttempt(attempt.id, { state: "queued" }, resumed);
    f.workflows.engine.wake();
    await waitFor(() => scheduler.snapshot().positions.has(attempt.id), "recovered check queued");
    const status = (elapsed: number) => compactWorkflowRun(f.workflows, run.id, true, resumed + elapsed)!.attempts[0]!;
    assert.equal(status(0).position, 2);
    assert.equal(status(0).ageMs, 3_600_000);
    assert.equal(status(299_999).canPrioritize, false);
    assert.equal(status(300_000).canPrioritize, true);
    await f.act("retry", { runId: run.id }, { nodeAttemptId: attempt.id, moveToFront: true }, /check_not_overdue/);
    assert.ok(!f.store.listEvents(run.id).some(event => event.kind === "check_prioritized"));
  } finally {
    hold.resolve();
    await Promise.all([occupant, ahead]);
  }
});

test("only operator binding defaults seed new manual and Foreman runs, never active runs", async t => {
  const f = await runtimeFixture(t);
  const binding = f.bind(undefined, undefined, true);
  const update = (disabled: boolean, agent = false, nodeId = "reviewer") =>
    f.app.request("/api/workflow-bindings/" + binding.id, { method: "PATCH",
      headers: { host: "localhost", "content-type": "application/json", ...(agent && { "x-harness-token": ensureToken() }) },
      body: JSON.stringify({ checkDefault: { nodeId, disabled } }) });
  assert.equal((await update(true)).status, 409);
  overrideFeatureFlag(t, "workflow-check-controls", true);
  assert.equal((await update(true, true)).status, 403);
  assert.equal((await update(true, false, "session")).status, 404);
  assert.equal((await update(true)).status, 200);
  const { run } = f.seedRun(binding);
  assert.deepEqual(run.disabledNodeIds, ["reviewer"]);
  assert.equal(f.store.listEvents(run.id).filter(event => event.kind === "node_disabled").length, 1);
  assert.equal((await update(false)).status, 200);
  assert.deepEqual(f.store.getRun(run.id)?.disabledNodeIds, ["reviewer"]);
  assert.deepEqual(f.seedRun(f.bind(undefined, undefined, true)).run.disabledNodeIds, []);
  f.store.setRunState(run.id, "completed", "complete", null);
  assert.equal((await update(true)).status, 200);
  const claimed = f.store.claimForemanCompletion({ binding, completionKind: "drain", marker: randomUUID(),
    expectedWorkCycle: null, summary: "", evidenceFingerprint: "fixture", expectedIntent: null,
    runId: randomUUID(), submissionId: randomUUID(), retireGuard: false, intent: FIXTURE_RUN_INTENT, now: Date.now() });
  assert.ok(claimed.run);
  assert.deepEqual(claimed.run.disabledNodeIds, ["reviewer"]);
  f.store.setRunState(claimed.run.id, "completed", "complete", null);
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: "workflow-check-controls", enabled: false }).ok);
  assert.deepEqual(f.seedRun(binding).run.disabledNodeIds, []);
});

test("MCP persists node toggles and Persona directives, retries infrastructure, and resubmits repairs", async (t) => {
  const f = await runtimeFixture(t);
  const binding = f.bind();
  const { run, submission } = f.seedRun(binding);
  const target = { runId: run.id };
  await f.act("set-nodes-disabled", target, { nodeIds: ["reviewer"], disabled: true });
  assert.deepEqual(f.store.getRun(run.id)?.disabledNodeIds, ["reviewer"]);
  await f.act("set-nodes-disabled", target, { nodeIds: ["reviewer"], disabled: false });
  assert.deepEqual(f.store.getRun(run.id)?.disabledNodeIds, []);
  await f.act("set-persona-directive", target, { nodeId: "reviewer", feedback: "Respect the requested scope." });
  assert.equal(f.store.getRun(run.id)?.personaDirectives?.[0]?.feedback, "Respect the requested scope.");
  await f.act("remove-persona-directive", target, { nodeId: "reviewer" });
  assert.deepEqual(f.store.getRun(run.id)?.personaDirectives, []);

  const node = f.store.getWorkflowVersionById(binding.workflowVersionId)!.graph.nodes.find((item) => item.kind === "persona")!;
  assert.equal(node.kind, "persona");
  const failed = f.store.insertAttempt({ id: randomUUID(), submissionId: submission.id, nodeId: node.id,
    attempt: 1, state: "error", persona: node.persona, inputFingerprint: "failed-input", now: Date.now() });
  f.store.setSubmissionState(submission.id, "failed");
  f.store.setRunState(run.id, "blocked", "infrastructure_error", { nodeId: node.id, error: "fixture provider failure" });
  await f.act("retry", target, { nodeAttemptId: failed.id });
  const retried = f.store.latestAttemptForNode(submission.id, node.id)!;
  assert.notEqual(retried.id, failed.id);
  assert.equal(retried.attempt, 2);
  assert.equal(retried.state, "queued");
  assert.equal(f.store.getSubmission(submission.id)?.status, "running");
  assert.ok(f.store.listEvents(run.id).some((event) => event.kind === "manual_infrastructure_retry"));

  const repair = f.seedRun(f.bind());
  f.store.setRunState(repair.run.id, "waiting_for_session", "persona_feedback", null);
  f.store.setSubmissionState(repair.submission.id, "waiting_for_session");
  const resubmitted = await f.act("resubmit", { runId: repair.run.id }, { resubmitUnchanged: true });
  assert.equal(resubmitted.submission.round, 2);
  assert.notEqual(resubmitted.submission.id, repair.submission.id);
  assert.equal(f.store.latestSubmission(repair.run.id)?.id, resubmitted.submission.id);
  assert.equal(f.store.getSubmission(resubmitted.submission.id)?.status, "running");
  assert.ok(f.store.listAttempts(resubmitted.submission.id).some((attempt) => attempt.nodeId === "reviewer"));
});

test("MCP submits and repeats bindings, reattaches them, and starts a session review", async (t) => {
  const f = await runtimeFixture(t);
  const binding = f.bind();
  const first = await f.act("submit", { bindingId: binding.id });
  assert.equal(f.store.getRun(first.run.id)?.bindingId, binding.id);
  assert.equal(f.store.getSubmission(first.submission.id)?.status, "running");
  await f.act("cancel", { runId: first.run.id });
  const again = await f.act("submit", { bindingId: binding.id });
  assert.notEqual(again.run.id, first.run.id);
  assert.equal(again.submission.round, 1);

  f.store.orphanBinding(binding.id, "session_disappeared");
  const sessionId = f.session();
  await f.act("reattach", { bindingId: binding.id }, { sessionId }, /same unfinished task or work unit/);
  assert.equal(f.store.getBinding(binding.id)?.state, "orphaned");
  shareWorkflowUnit(f.store, binding.id, sessionId);
  const attached = await f.act("reattach", { bindingId: binding.id }, { sessionId });
  const change = f.store.listEvents(again.run.id).find(event => event.kind === "binding_reattached");
  assert.partialDeepStrictEqual(change?.payload, { surface: "mcp", priorSessionId: binding.sessionId, sessionId });
  assert.equal(attached.sessionId, sessionId);
  assert.equal(f.store.getBinding(binding.id)?.state, "active");
  assert.equal(f.store.getBinding(binding.id)?.sessionId, sessionId);
  assert.equal(f.store.getRun(again.run.id)?.currentPhase, "reattached_resubmit_required");

  const reviewSession = f.session();
  const review = await f.act("start-review", { sessionId: reviewSession });
  const reviewBinding = f.store.getBinding(review.run.bindingId)!;
  assert.equal(reviewBinding.sessionId, reviewSession);
  assert.equal(f.store.getWorkflowVersionById(reviewBinding.workflowVersionId)?.workflowId, "builtin-workflow:no-mistakes-review");
  assert.equal(f.store.getSubmission(review.submission.id)?.runId, review.run.id);
  assert.ok(f.control.captures >= 3, "all submission paths captured through the real manager");
});

test("MCP prepares a PR handoff, requests Inspector recheck, and confirms full restart", async (t) => {
  const f = await runtimeFixture(t);
  const binding = f.bind({ kind: "inspector", onFindings: "inspector_only", missingPrAction: "offer_prepare_pr" });
  const { run, submission } = f.seedRun(binding);
  const gate: WorkflowInspectorGateState = { prKey: null, prUrl: null, targetHeadSha: "head-1", failedHeadSha: null,
    enteredAt: Date.now(), lastObservedAt: null, observedHeadSha: null, reviewPosture: null,
    waitReason: "missing_pr", findingFingerprints: [] };
  f.store.setRunState(run.id, "waiting_for_pr", "inspector_missing_pr", workflowJson(gate));
  const prepared = await f.act("prepare-pr", { runId: run.id });
  assert.equal(prepared.delivery.kind, "pr_handoff");
  assert.equal(f.store.getDelivery(prepared.delivery.id)?.state, "prepared");
  assert.match(f.store.getDelivery(prepared.delivery.id)!.payload, /^\/pull-request\n/);
  assert.equal(f.store.getRun(run.id)?.currentPhase, "pr_handoff");

  // A recheck is an audited asynchronous request; it does not claim Inspector passed.
  f.store.setRunState(run.id, "waiting_for_inspector", "inspector_review", workflowJson(gate));
  await f.act("recheck-inspector", { runId: run.id });
  assert.equal(f.store.listEvents(run.id).filter((event) => event.kind === "inspector_recheck_requested").length, 1);

  f.store.setRunState(run.id, "waiting_for_new_head", "inspector_findings", workflowJson({ ...gate, failedHeadSha: "head-1" }));
  await f.act("restart-full", { runId: run.id }, {}, /Type RESTART FULL WORKFLOW/);
  const restarted = await f.act("restart-full", { runId: run.id }, { confirmation: "RESTART FULL WORKFLOW" });
  assert.notEqual(restarted.submission.id, submission.id);
  assert.equal(f.store.latestSubmission(run.id)?.mode, "full_workflow");
  assert.equal(f.store.latestSubmission(run.id)?.round, 2);
  assert.equal(f.store.getRun(run.id)?.gateState, null);
  assert.ok(f.store.listEvents(run.id).some((event) => event.kind === "inspector_only_abandoned_for_full_restart"));
});

test("MCP delivers a refused packet and resolves uncertain packets with both resolutions", async (t) => {
  const f = await runtimeFixture(t);
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [home] });
  function packet(state: "refused" | "uncertain") {
    const binding = f.bind();
    f.store.updateBinding(binding.id, { deliveryMode: "live" });
    const { run, submission } = f.seedRun(binding);
    f.store.setRunState(run.id, "waiting_for_session", "persona_feedback", null);
    f.store.setSubmissionState(submission.id, "waiting_for_session");
    const delivery = f.store.prepareDelivery({ id: randomUUID(), runId: run.id, submissionId: submission.id,
      kind: "persona_feedback", sessionId: binding.sessionId!, noteKey: binding.noteKey,
      payload: "Repair the fixture issue.", payloadSha256: "b".repeat(64) }).delivery;
    f.store.claimDeliverySend(delivery.id);
    f.store.setDeliveryState(delivery.id, state, "fixture send interrupted");
    return { run, submission, binding, delivery };
  }
  const refused = packet("refused");
  const retried = await f.act("retry-delivery", { deliveryId: refused.delivery.id }, {
    expectedSessionId: refused.binding.sessionId, expectedNoteKey: refused.binding.noteKey });
  assert.equal(retried.delivery.state, "delivered");
  assert.equal(f.store.getDelivery(refused.delivery.id)?.state, "delivered");
  assert.deepEqual(f.sent, [refused.delivery.payload]);

  const uncertain = packet("uncertain");
  const resolved = await f.act("resolve-delivery", { deliveryId: uncertain.delivery.id }, { resolution: "mark_delivered" });
  assert.equal(resolved.value.state, "delivered");
  assert.equal(f.store.getDelivery(uncertain.delivery.id)?.state, "delivered");
  assert.equal(f.sent.length, 1, "mark delivered must not send the packet again");

  const discarded = packet("uncertain");
  const replacement = await f.act("resolve-delivery", { deliveryId: discarded.delivery.id }, {
    resolution: "discard_and_new_round", confirmation: "DISCARD AND SEND A NEW REPAIR ROUND",
    expectedSessionId: discarded.binding.sessionId, expectedNoteKey: discarded.binding.noteKey });
  assert.equal(f.store.getDelivery(discarded.delivery.id)?.state, "cancelled");
  assert.equal(f.store.getDelivery(discarded.delivery.id)?.error, "discarded_by_operator");
  assert.equal(replacement.value.submission.round, 2);
  assert.equal(f.store.latestSubmission(discarded.run.id)?.id, replacement.value.submission.id);
  assert.equal(f.store.getSubmission(replacement.value.submission.id)?.status, "running");
});

test("MCP retries readiness with new proof, overrides gaps, and recovers failed criterion mapping", async (t) => {
  const f = await runtimeFixture(t, true);
  async function proof(binding: WorkflowBinding, criterion = "MCP workflow proof") {
    await f.workflows.stageAgentEvidence(binding.sessionId!, { images: [],
      commandOutputs: [{ kind: "command", clientItemId: "proof", command: "fixture verification", exitCode: 0,
        output: "ok", caption: "Fixture proof", repositoryScope: "all" }],
      coverage: [{ clientCriterionId: "proof-claim", criterion, proofClass: "focused_execution",
        repositoryScope: "all", links: [{ clientItemId: "proof", role: "execution" }] }] });
  }
  const binding = f.bind();
  const waiting = await f.act("submit", { bindingId: binding.id });
  assert.equal(f.store.getRun(waiting.run.id)?.status, "waiting_for_evidence_readiness");
  await proof(binding);
  const refined = await f.act("retry-evidence-readiness", { runId: waiting.run.id, submissionId: waiting.submission.id });
  const child = f.store.getSubmission(refined.submission.id)!;
  assert.equal(child.parentSubmissionId, waiting.submission.id);
  assert.equal(child.round, 1);
  assert.equal(child.segment, 1);
  assert.equal(child.readiness?.status, "ready");
  assert.equal(child.status, "running");

  const overrideRun = await f.act("submit", { bindingId: f.bind().id });
  assert.equal(f.store.getRun(overrideRun.run.id)?.status, "waiting_for_evidence_readiness");
  const override = await f.act("override-evidence-readiness", { runId: overrideRun.run.id, submissionId: overrideRun.submission.id }, {
    reason: "Operator accepts the fixture evidence gap", acknowledgedRisk: true });
  assert.equal(override.override.acknowledgedRisk, true);
  assert.equal(f.store.listReadinessOverrides(overrideRun.run.id)[0]?.reason, "Operator accepts the fixture evidence gap");
  assert.equal(f.store.getSubmission(overrideRun.submission.id)?.readiness?.status, "overridden");
  assert.equal(f.store.getSubmission(overrideRun.submission.id)?.status, "running");

  const recoveryBinding = f.bind();
  // Distinct wording requires the semantic mapper rather than a deterministic text match.
  await proof(recoveryBinding, "The operator can verify workflow behavior");
  f.control.mappingFails = true;
  const failed = await f.act("submit", { bindingId: recoveryBinding.id });
  assert.equal(f.store.getRun(failed.run.id)?.currentPhase, "evidence_reconciliation_error");
  f.control.mappingFails = false;
  const captures = f.control.captures;
  const recovered = await f.act("recover-evidence", { runId: failed.run.id, submissionId: failed.submission.id });
  const recovery = f.store.getSubmission(recovered.submission.id)!;
  assert.equal(recovery.parentSubmissionId, failed.submission.id);
  assert.equal(recovery.refinementReason, "evidence_recovery");
  assert.equal(recovery.segment, 1);
  assert.equal(recovery.round, 1);
  assert.equal(recovery.readiness?.status, "ready");
  assert.equal(recovery.status, "running");
  assert.equal(f.control.captures, captures, "mapping recovery reuses immutable evidence without live recapture");
});

test("get_workflow_run gives a read-only inspector redacted stage evidence without recovery authority", async t => {
  const f = await fixture(t);
  // One override restores the full flag configuration after this test.
  overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, true);
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: "workflow-inbox-stage-ledger", enabled: true }).ok);
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_SESSION_RECOVERY_FLAG_ID, enabled: true }).ok);
  const owner = f.registry.registerSdkSession({ id: `sdk:stage-ledger-owner-${randomUUID()}`,
    agent: "claude", name: "Review owner", cwd: home, gitRoot: home, repoRoot: home, agentSessionId: `native-${randomUUID()}` });
  const { run, version } = f.seed(owner.id);
  const submission = f.store.latestSubmission(run.id)!;
  const reviewer = version.graph.nodes.find(node => node.kind === "persona");
  assert.ok(reviewer);
  const attemptId = randomUUID();
  f.store.insertAttempt({ id: attemptId, submissionId: submission.id, nodeId: reviewer.id, attempt: 1,
    state: "running", persona: reviewer.persona, inputFingerprint: "fixture", now: Date.now() });
  f.store.finishAttempt(attemptId, { state: "error", failureKind: "judge_provider",
    error: "Provider unavailable. token=fixture-secret from /private/fixture/reviewer.log" });
  f.store.setSubmissionState(submission.id, "failed");
  f.store.setRunState(run.id, "blocked", "infrastructure_error", { nodeId: reviewer.id, failedAttemptId: attemptId });
  assert.ok(f.workflows.setPersonaDirective(run.id, {
    nodeId: reviewer.id, requestId: "publish-inspection-fixture", feedback: "Keep reviewing the original change.",
  }).ok);

  const controlled = await f.call("get_workflow_run", { runId: run.id });
  assert.ok(controlled.stageLedger);
  const offered = controlled.attentionMoves?.find((move: { request: unknown }) => move.request);
  assert.ok(offered);
  f.registry.setSessionControlEnabled(f.caller.id, false);
  f.registry.setSessionControlEnabled(f.caller.id, true, "read");
  const viewed = await f.call("get_workflow_run", { runId: run.id });
  assert.equal(viewed.run.id, run.id);
  assert.deepEqual(viewed.stageLedger, controlled.stageLedger);
  const text = JSON.stringify(viewed.stageLedger);
  assert.match(text, /Provider unavailable/);
  assert.match(text, /token=\[redacted\] from \[path\]/);
  assert.doesNotMatch(text, /fixture-secret|private\/fixture/);
  assert.equal("recoveryChoices" in viewed, false);
  assert.equal("attentionMoves" in viewed, false);
  await f.call("trigger_workflow_action", { request: offered.request }, /Control other sessions/i);
  f.registry.setSessionControlEnabled(f.caller.id, false, "read");
  await f.call("get_workflow_run", { runId: run.id }, /Control other sessions/i);
});

test("get_workflow_run returns recovery choices only with the preview flag on, for runs the caller may read", async (t) => {
  const f = await fixture(t);
  const own = f.seed(f.caller.id);
  const setFlag = overrideFeatureFlag(t, WORKFLOW_SESSION_RECOVERY_FLAG_ID, false);
  assert.equal("recoveryChoices" in (await f.call("get_workflow_run", { runId: own.run.id })), false, "flag off adds no field");

  setFlag(true);
  const detail = await f.call("get_workflow_run", { runId: own.run.id });
  const choices = detail.recoveryChoices;
  assert.equal(choices.runId, own.run.id);
  assert.equal(choices.choices[0].mode, "session");
  assert.match(choices.choices[0].label, /Grant \d+ more rounds?/);
  assert.equal(choices.ask.options.at(-1).label, "Leave blocked");
  const cards = overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, true);
  const preview = await f.call("get_workflow_run", { runId: own.run.id });
  assert.equal(preview.recoveryChoices.ask, null);
  assert.match(preview.recoveryChoices.instructions, /Do not file a recovery question/);
  cards(false);
  assert.deepEqual((await f.call("get_workflow_run", { runId: own.run.id })).recoveryChoices.ask, choices.ask);
  assert.ok(JSON.stringify(detail).length < STDIO_DEFAULT_MAX_BUFFER_SIZE - 64 * 1024);

  // The exact request the choice carries runs through the existing action route, exactly once.
  const request = choices.choices[0].request;
  const first = await f.call("trigger_workflow_action", { request });
  assert.equal(first.idempotent, false);
  assert.equal((await f.call("trigger_workflow_action", { request })).idempotent, true, "a lost-response retry does not run it twice");
  assert.equal(f.store.getRun(own.run.id)?.maxRepairRounds, 1 + request.parameters.rounds);
  assert.equal(f.store.listEvents(own.run.id).filter((event) => event.kind === "repair_rounds_granted").length, 1);
  // Once it moved, the stale stop offers nothing: the agent reports it as already handled.
  const after = await f.call("get_workflow_run", { runId: own.run.id });
  assert.notEqual(after.recoveryChoices?.key, choices.key);

  // A read-only grant sees the run but is offered no runnable choice and no question to answer.
  const other0 = f.seed();
  f.registry.setSessionControlEnabled(f.caller.id, false);
  f.registry.setSessionControlEnabled(f.caller.id, true, "read");
  const viewed = await f.call("get_workflow_run", { runId: other0.run.id });
  assert.equal(viewed.run.id, other0.run.id);
  assert.equal("recoveryChoices" in viewed, false, "read-only callers get no executable request");
  f.registry.setSessionControlEnabled(f.caller.id, false, "read");
  f.registry.setSessionControlEnabled(f.caller.id, true);

  // Permissions are unchanged: another session's run is not readable, so not offered either.
  const other = f.seed();
  f.registry.setSessionControlEnabled(f.caller.id, false);
  await f.call("get_workflow_run", { runId: other.run.id }, /Control other sessions|session control/i);
  await f.call("trigger_workflow_action", { request: { ...request, runId: other.run.id } }, /Control other sessions|session control/i);
});

test("MCP offers and executes Resubmit when attempt creation rolls back without a failed attempt", async t => {
  overrideFeatureFlag(t, WORKFLOW_SESSION_RECOVERY_FLAG_ID, true);
  overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, true);
  const f = await runtimeFixture(t);
  const { run, submission } = f.seedRun(f.bind({ kind: "none" }, f.caller.id));
  const db = openDb();
  db.exec(`CREATE TEMP TRIGGER break_reviewer AFTER INSERT ON workflow_node_attempts
    WHEN NEW.node_id = 'reviewer'
    BEGIN UPDATE workflow_node_attempts SET check_evidence_json = '{' WHERE id = NEW.id; END`);
  try {
    f.workflows.engine.activateSubmission(submission.id);
  } finally {
    db.exec("DROP TRIGGER break_reviewer");
  }
  const detail = await f.call("get_workflow_run", { runId: run.id });
  assert.equal(detail.run.status, "blocked");
  assert.equal(detail.run.currentPhase, "infrastructure_error");
  assert.match(detail.run.gateState.error, /workflow_node_attempts row .+: check_evidence_json is not valid JSON/);
  assert.equal(detail.summary.attention.need, "hard");
  assert.equal(f.store.latestAttemptForNode(submission.id, "reviewer"), null);
  assert.deepEqual(detail.summary.recovery.operations, ["cancel", "resubmit"]);
  const { request } = detail.recoveryChoices.choices[0];
  assert.equal(request.action, "resubmit");
  assert.equal(request.parameters.expectedSubmissionId, submission.id);
  const fresh = await f.call("trigger_workflow_action", { request });
  assert.equal(fresh.submission.round, submission.round + 1);
  assert.equal(f.store.latestAttemptForNode(fresh.submission.id, "reviewer")?.state, "queued");
});

test("MCP can run the advertised resubmit without uploading images", async (t) => {
  overrideFeatureFlag(t, WORKFLOW_SESSION_RECOVERY_FLAG_ID, true);
  const cards = overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, false);
  const f = await runtimeFixture(t);

  for (const delegated of [false, true]) {
    cards(delegated);
    f.registry.setSessionControlEnabled(f.caller.id, delegated);
    const binding = f.bind({ kind: "none" }, delegated ? f.session() : f.caller.id);
    const { run, submission } = f.seedRun(binding);
    f.store.setSubmissionState(submission.id, "failed");
    f.store.setRunState(run.id, "blocked", "command_action_required", null);

    const detail = await f.call("get_workflow_run", { runId: run.id });
    const choice = detail.recoveryChoices.choices[0];
    assert.equal(choice.confirmation.captureEvidence, true);
    assert.equal(choice.mode, "session");
    const { request } = choice;
    assert.deepEqual(request, {
      action: "resubmit", runId: run.id,
      parameters: {
        requestId: request.parameters.requestId,
        resubmitUnchanged: true,
        expectedSubmissionId: submission.id,
      },
    });

    const restarted = await f.call("trigger_workflow_action", { request });
    assert.equal(restarted.submission.round, submission.round + 1);
    assert.equal(f.store.latestSubmission(run.id)?.id, restarted.submission.id);
    assert.equal(f.store.getRun(run.id)?.status, "running");
    assert.deepEqual(f.store.listSubmissionImages(restarted.submission.id), []);
    const replay = await f.call("trigger_workflow_action", { request });
    assert.equal(replay.idempotent, true);
    assert.equal(replay.submission.id, restarted.submission.id);
  }
});

test("an oversized stopped run keeps its recovery choices in the too-large fallback, only with the flag on", async (t) => {
  const f = await fixture(t);
  const { run } = f.seed(f.caller.id);
  const evidence = { patch: '"\\'.repeat(300_000) };
  for (let round = 3; round <= 7; round++) {
    const id = randomUUID();
    f.store.createRepairSubmission({ id, runId: run.id, round, triggerSource: "manual", triggerKey: id,
      context: {}, evidence, now: Date.now() });
  }
  f.store.blockForRoundLimit(f.store.getRun(run.id)!);
  const read = async () => {
    const result = await f.client.callTool({ name: "get_workflow_run", arguments: { runId: run.id } });
    assert.equal(result.isError, true);
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  };
  const setFlag = overrideFeatureFlag(t, WORKFLOW_SESSION_RECOVERY_FLAG_ID, false);
  const off = await read();
  assert.equal(off.code, "workflow_run_detail_too_large");
  assert.equal("recoveryChoices" in off, false);

  setFlag(true);
  const on = await read();
  assert.equal(on.code, "workflow_run_detail_too_large");
  assert.equal(on.recoveryChoices.runId, run.id);
  assert.equal(on.recoveryChoices.choices[0].mode, "session");
  assert.ok(Buffer.byteLength(JSON.stringify(on)) < 32_000, "the fallback stays small");
});

test("MCP cancel-and-publish checks the preview, ownership, stale offers and signed attribution", async t => {
  const enable = overrideFeatureFlag(t, WORKFLOW_INBOX_CARDS_FLAG_ID, false);
  const f = await fixture(t);
  const own = f.seed(f.caller.id);
  const request = { action: "cancel-and-publish", runId: own.run.id, parameters: { requestId: "detach", publish: false } };
  await f.call("trigger_workflow_action", { request }, /feature_disabled/);
  enable(true);
  f.registry.setSessionControlEnabled(f.caller.id, false);
  await f.call("trigger_workflow_action", { request: { ...request, runId: f.seed().run.id } }, /Control other sessions/);
  // A matching event is a receipt for an ordinary grant, never proof of a publication handoff.
  f.store.appendEvent(own.run.id, "repair_rounds_granted", { requestId: "recovery-stale", rounds: 1 });
  await f.call("trigger_workflow_action", { request: { ...request, parameters: { requestId: "recovery-stale" } } }, /recovery_offer_stale/);
  assert.equal(f.store.publishHandoff("recovery-stale"), null);
  assert.equal((await f.call("trigger_workflow_action", { request })).outcome, "none");
  assert.equal((await f.call("trigger_workflow_action", { request })).idempotent, true);
  assert.deepEqual(f.store.listEvents(own.run.id).filter(e => e.kind === "recovery_move").map(e => e.payload),
    [{ move: "cancel-and-publish", surface: "mcp", actor: `session:${f.caller.id}` }]);
});

test("valid-state scenarios successfully execute every advertised MCP workflow action", () => {
  const sessionActions = WorkflowActionRequestSchema.options.map((option) => option.shape.action.value)
    .filter((action) => action !== "skip-stage");
  assert.deepEqual([...successfulActions].sort(), sessionActions.sort());
});

test("MCP retrieves complete normalized findings independently of a clipped raw stream",async(t)=>{
 const f=await fixture(t);const own=f.seed(f.caller.id);const other=f.seed();
 const identity={runId:own.run.id,submissionId:own.submission.id,attemptId:"semantic-findings-attempt"};
 const capture=f.commandArtifacts.beginCapture({...identity,semanticBytes:4*1024*1024});
 capture.push("stdout",Buffer.alloc(2*1024*1024+100,120));capture.push("stdout",Buffer.from("EARLY FINDING OUTSIDE RAW ARCHIVE"));
 const raw=capture.finalize(true).find(a=>a.kind==="stdout")!;assert.ok(raw.droppedBytes>0);
 const body=Buffer.from(JSON.stringify({id:"semantic:1",severity:"minor",comment:"EARLY FINDING OUTSIDE RAW ARCHIVE",codegenInstructions:"Verify before editing"})+"\n");
 const findings=f.commandArtifacts.publishFindings(identity,body,true);
 f.registry.setSessionControlEnabled(f.caller.id,false);
 let text="",cursor:string|null=null;
 do {
  const page=await f.call("read_workflow_command_output",{runId:own.run.id,attemptId:identity.attemptId,artifactId:findings.id,limit:32,...(cursor?{cursor}:{})});
  text+=page.text;cursor=page.nextCursor;
 }while(cursor);
 assert.equal(text,body.toString());
 await f.call("read_workflow_command_output",{runId:other.run.id,attemptId:identity.attemptId,artifactId:findings.id},/Control other sessions/i);
});

test("with headless mode on, an agent cannot grant repair rounds; only the operator's pick in the current offer runs", async (t) => {
  const f = await fixture(t);
  const own = f.seed(f.caller.id);
  const other = f.seed();
  overrideFeatureFlag(t, HEADLESS_MODE_FLAG_ID, true);
  const setRecovery = overrideFeatureFlag(t, WORKFLOW_SESSION_RECOVERY_FLAG_ID, false);
  const rounds = (runId: string) => f.store.getRun(runId)?.maxRepairRounds;
  const grant = (runId: string, parameters: Record<string, unknown>) =>
    ({ request: { action: "grant-rounds", runId, parameters } });
  const refused = /Only the operator can grant repair rounds.*request_input.*inbox/s;

  // No operator choice behind it: refused, budget unchanged, and the agent is told how to ask.
  await f.call("trigger_workflow_action", grant(own.run.id, { requestId: "self", rounds: 2 }), refused);
  assert.equal(rounds(own.run.id), 1);
  // The same refusal for a session controlling another session's run.
  await f.call("trigger_workflow_action", grant(other.run.id, { requestId: "ctl", rounds: 2 }), refused);
  assert.equal(rounds(other.run.id), 1);

  // Even with the preview on, a grant nobody answered is refused.
  setRecovery(true);
  const choices = (await f.call("get_workflow_run", { runId: own.run.id })).recoveryChoices;
  const offered = choices.choices.find((choice: { kind: string }) => choice.kind === "grant-rounds");
  await f.call("trigger_workflow_action", { request: offered.request }, refused);
  assert.equal(rounds(own.run.id), 1);

  // The card exactly as request_input builds it from `ask` (`requestInputReview`), optionally
  // reworded the way an agent could word its own card.
  const file = (offer: typeof choices, edit: { body?: string; detail?: string } = {}) => {
    const built = requestInputReview(offer.ask);
    const decisions = edit.detail
      ? [{ ...built.decisions![0]!, options: built.decisions![0]!.options.map((option) => ({ ...option, detail: edit.detail })) }]
      : built.decisions!;
    return f.reviews.create(f.caller.id, "input", built.title, edit.body ?? built.body, decisions,
      { snoozable: true, waitMode: "message" });
  };
  const ask = () => file(choices);
  const answer = (review: { id: string; decisions?: Array<{ id: string; options: Array<{ id: string; label: string }> }> | null },
    by: "human" | `session:${string}`, label: string) =>
    f.reviews.resolve(review.id, "answer", label, by, [{ decisionId: review.decisions![0]!.id,
      selected: [review.decisions![0]!.options.find((option) => option.label === label)!.id], other: null }]);

  // An answer another agent gave, or one that chose to leave the run blocked, is not a grant.
  answer(ask(), `session:${other.run.id}`, offered.label);
  await f.call("trigger_workflow_action", { request: offered.request }, refused);
  assert.equal(rounds(own.run.id), 1);

  // The operator answered, but picked another option (leave it blocked): not a grant.
  answer(ask(), "human", choices.ask.options.at(-1).label);
  await f.call("trigger_workflow_action", { request: offered.request }, refused);
  assert.equal(rounds(own.run.id), 1);

  // A card the agent worded itself, even carrying this offer's marker and the grant label, is
  // not what the daemon offered: the operator may have been shown a different run or count.
  answer(file(choices, { body: "Run another-run is stopped. Grant it more rounds?\n\n" + recoveryQuestionMarker(choices.key) }),
    "human", offered.label);
  answer(file(choices, { detail: "Harmless housekeeping" }), "human", offered.label);
  await f.call("trigger_workflow_action", { request: offered.request }, refused);
  assert.equal(rounds(own.run.id), 1);

  // The operator picked this grant: a different count is refused, the exact request runs once.
  answer(ask(), "human", offered.label);
  await f.call("trigger_workflow_action", { request: { ...offered.request,
    parameters: { ...offered.request.parameters, rounds: offered.request.parameters.rounds + 1 } } }, refused);
  assert.equal(rounds(own.run.id), 1);
  const first = await f.call("trigger_workflow_action", { request: offered.request });
  assert.equal(first.idempotent, false);
  assert.equal(rounds(own.run.id), 1 + offered.request.parameters.rounds);
  // A lost-response retry replays; it is not a second grant.
  assert.equal((await f.call("trigger_workflow_action", { request: offered.request })).idempotent, true);
  assert.equal(f.store.listEvents(own.run.id).filter((event) => event.kind === "repair_rounds_granted").length, 1);

  // The run stops again, at a new offer. The operator's earlier answer is bound to the old
  // offer's key, so even the new offer's exact request (its own requestId and count) is refused.
  const granted = 1 + offered.request.parameters.rounds;
  for (let round = 3; round <= granted + 1; round++) {
    const id = randomUUID();
    f.store.createRepairSubmission({ id, runId: own.run.id, round, triggerSource: "manual", triggerKey: id,
      context: {}, evidence: {}, now: Date.now() });
  }
  f.store.blockForRoundLimit(f.store.getRun(own.run.id)!);
  const next = (await f.call("get_workflow_run", { runId: own.run.id })).recoveryChoices;
  assert.notEqual(next.key, choices.key, "the run now makes a different offer");
  const nextGrant = next.choices.find((choice: { kind: string }) => choice.kind === "grant-rounds");
  assert.notEqual(nextGrant.request.parameters.requestId, offered.request.parameters.requestId);
  await f.call("trigger_workflow_action", { request: nextGrant.request }, refused);
  assert.equal(rounds(own.run.id), granted);
  // Control: the operator answering the new offer is what lets that same request run.
  answer(file(next), "human", nextGrant.label);
  assert.equal((await f.call("trigger_workflow_action", { request: nextGrant.request })).idempotent, false);
  assert.equal(rounds(own.run.id), granted + nextGrant.request.parameters.rounds);

  // Other agent actions on the run behave as before.
  const cancelled = await f.call("trigger_workflow_action", { request: { action: "cancel", runId: own.run.id,
    parameters: { requestId: "cancel-after" } } });
  assert.equal(cancelled.run.status, "cancelled");
  // A request id another action already spent is not a recorded grant: it cannot open the route.
  await f.call("trigger_workflow_action", grant(own.run.id, { requestId: "cancel-after", rounds: 1 }), refused);
});
