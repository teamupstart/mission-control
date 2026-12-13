import assert from "node:assert/strict";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { tempDir } from "./temp-root.mjs";

// `copilot_show` and the wake refusal (Phase 3 of `docs/plans/copilot/`, C9 and C10): the route's
// caller, flag and id checks; the window's report settling the call; the per-turn origin each
// resident path records; and the gate refusing the tool on a wake turn while allowing it on a
// human one, however the two interleave on one run.

const home = realpathSync(tempDir("mission-copilot-show-"));
process.env.MISSION_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { CopilotShowReports, registerCopilotShowRoutes } = await import("../src/server/copilot/routes.ts");
const { copilotToolGate } = await import("../src/server/copilot/tool-gate.ts");
const { COPILOT_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { COPILOT_PAGE_TARGETS, COPILOT_SHOW_TOURS, COPILOT_WAKE_CANNOT_ACT, copilotShowTarget } = await import("../src/shared/copilot-show.ts");
const { TOUR_TARGET_IDS } = await import("../src/web/tour/target-registry.ts");
const { TOUR_ENTRIES } = await import("../src/web/tour/entries.ts");
const { COPILOT_MISSION_MCP_TOOLS, COPILOT_WAKE_REFUSED_TOOLS } = await import("../src/server/mission-mcp.ts");
const { MISSION_MCP_TOOL_HEADER } = await import("../src/shared/mission-mcp-calls.ts");
const db = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { claimResidentWake, humanResidentTurn, residentTurnOrigin } = await import("../src/server/residents/loop-store.ts");

const registry = new Registry();
const reports = new CopilotShowReports();
const app = new Hono();
app.use("*", copilotToolGate(registry));
registerCopilotShowRoutes(app, registry, reports);
const stopCredentials = maintainScoutSessionCredentials(registry);
const shown: unknown[] = [];
registry.subscribe((event) => { if (event.type === "copilot_show") shown.push(event); });

after(() => {
  stopCredentials();
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const setFlag = (enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: COPILOT_FLAG_ID, enabled }).ok, true);
beforeEach(() => {
  setFlag(true);
  shown.length = 0;
});

/** A live SDK session on a running task, its run (Copilot's by default), and its MCP headers. */
function liveCaller(name: string, profileId?: string | null): { headers: Record<string, string>; runId: string | null } {
  const session = registry.registerSdkSession({ id: `sdk:${name}`, agent: "claude", name, cwd: `/wt/${name}`, agentSessionId: `agent:${name}` });
  const resident = profileId !== null;
  registry.upsertTask(mkTask({ id: `task-${name}`, sessionId: session.id, status: "running", worktreePath: session.cwd, ...(resident ? { kind: "resident" as const } : {}) }));
  const runId = resident ? seedResidentRun(`task-${name}`, ...(profileId ? [profileId] : [])) : null;
  const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(session.id)}`), "utf8").trim();
  return {
    runId,
    headers: {
      "content-type": "application/json",
      "x-harness-token": ensureToken(),
      "x-mission-scout-credential": credential,
      [MISSION_MCP_TOOL_HEADER]: "copilot_show",
    },
  };
}

const copilot = liveCaller("copilot");
const post = (body: unknown, headers: Record<string, string> = copilot.headers) =>
  app.request("/mcp/copilot/show", { method: "POST", headers, body: JSON.stringify(body) });

test("every page target names a registered tour target, and every tour is a real tour", () => {
  for (const [id, spec] of Object.entries(COPILOT_PAGE_TARGETS)) {
    assert.ok((TOUR_TARGET_IDS as readonly string[]).includes(spec.tourTarget), `${id} -> ${spec.tourTarget}`);
  }
  const tours = TOUR_ENTRIES.map((entry) => entry.id as string);
  for (const tour of COPILOT_SHOW_TOURS) assert.ok(tours.includes(tour), tour);
  assert.deepEqual(copilotShowTarget("settings:voice/mode")?.kind, "setting");
  assert.equal(copilotShowTarget("settings:voice/nowhere"), null);
  assert.equal(copilotShowTarget("nowhere"), null);
});

test("copilot_show is in Copilot's list, and refused on a wake turn (C2, C10)", () => {
  assert.ok((COPILOT_MISSION_MCP_TOOLS as readonly string[]).includes("copilot_show"));
  // Phase 4 adds spoken_reply: a wake never speaks either. Phase 5 appends its self-edit and the
  // Act group, after them: the list is append only.
  assert.deepEqual([...COPILOT_WAKE_REFUSED_TOOLS].slice(0, 2), ["copilot_show", "spoken_reply"]);
});

test("only Copilot's own live run may call it, only with the flag on", async () => {
  humanResidentTurn(copilot.runId!);
  const ordinary = liveCaller("ordinary", null);
  const shepherd = liveCaller("shepherd", "builtin:agent-shepherd");
  assert.equal((await post({ route: "#/library" }, ordinary.headers)).status, 403);
  assert.equal((await post({ route: "#/library" }, shepherd.headers)).status, 403);
  const { "x-mission-scout-credential": _credential, ...tokenOnly } = copilot.headers;
  assert.equal((await post({ route: "#/library" }, tokenOnly)).status, 403);
  setFlag(false);
  assert.equal((await post({ route: "#/library" })).status, 404);
  assert.deepEqual(shown, []);
});

test("an unknown target or tour is refused to Copilot and still shown as not found", async () => {
  humanResidentTurn(copilot.runId!);
  const target = await post({ target: "the-moon" });
  assert.equal(target.status, 404);
  const body = await target.json() as { error: string; outcome: string; message: string };
  assert.equal(body.error, "unknown_target");
  assert.equal(body.outcome, "not_found");
  assert.match(body.message, /couldn't find that on this screen/);
  const tour = await post({ tour: "moonwalk" });
  assert.equal(tour.status, 404);
  assert.equal(((await tour.json()) as { error: string }).error, "unknown_tour");
  assert.equal(shown.length, 2);
  assert.ok(shown.every((event) => (event as { unknown: boolean }).unknown));
  // Malformed input is refused before anything is published.
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ route: "https://example.com" })).status, 400);
  assert.equal(shown.length, 2);
});

test("a known target is published and the first window's report answers the tool call", async () => {
  humanResidentTurn(copilot.runId!);
  const pending = post({ target: "settings:voice/mode" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const event = shown.at(-1) as { requestId: string; target: string; unknown: boolean };
  assert.equal(event.target, "settings:voice/mode");
  assert.equal(event.unknown, false);
  // An agent cannot settle its own request; a dashboard window can.
  const agentReport = await app.request(`/api/copilot/show/${event.requestId}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": ensureToken() },
    body: JSON.stringify({ outcome: "shown" }),
  });
  assert.equal(agentReport.status, 403);
  const report = await app.request(`/api/copilot/show/${event.requestId}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ outcome: "shown" }),
  });
  assert.deepEqual(await report.json(), { settled: true });
  const answer = await pending;
  assert.equal(answer.status, 200);
  assert.equal(((await answer.json()) as { outcome: string }).outcome, "shown");
});

test("turn origin: a wake turn refuses copilot_show, a human turn allows it, interleaved on one run", async () => {
  const runId = copilot.runId!;
  const refusedOnWake = async () => {
    const res = await post({ route: "#/library" });
    if (res.status !== 403) return false;
    return ((await res.json()) as { code: string }).code === COPILOT_WAKE_CANNOT_ACT;
  };
  const answerSoon = () => setTimeout(() => {
    const event = shown.at(-1) as { requestId: string } | undefined;
    if (event) reports.report(event.requestId, "navigated");
  }, 20);

  // A run's opening turn has no recorded origin: for a system resident that reads as a wake.
  db.openDb().prepare("UPDATE resident_runs SET turn_origin = NULL WHERE id = ?").run(runId);
  assert.equal(residentTurnOrigin(runId), "wake");
  assert.equal(await refusedOnWake(), true);

  assert.ok(claimResidentWake(runId, "loop", null, Date.now()));
  assert.equal(residentTurnOrigin(runId), "wake");
  assert.equal(await refusedOnWake(), true);

  // A person's message delivered mid-wake makes the rest of that turn a human one.
  humanResidentTurn(runId);
  assert.equal(residentTurnOrigin(runId), "human");
  answerSoon();
  assert.equal((await post({ route: "#/library" })).status, 200);

  // The next wake is a wake again.
  db.openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(runId);
  assert.ok(claimResidentWake(runId, "loop", null, Date.now()));
  assert.equal(residentTurnOrigin(runId), "wake");
  assert.equal(await refusedOnWake(), true);
});

test("an ordinary resident with no recorded origin reads as human", () => {
  const shepherd = liveCaller("shepherd-origin", "builtin:agent-shepherd");
  db.openDb().prepare("UPDATE resident_runs SET turn_origin = NULL WHERE id = ?").run(shepherd.runId);
  assert.equal(residentTurnOrigin(shepherd.runId!), "human");
  assert.equal(residentTurnOrigin("no-such-run"), "wake");
});

test("the Copilot Persona teaches copilot_show, and names only targets the tool resolves", async () => {
  // The guidance Copilot launches with is the shipped Persona. A tool on Copilot's allowlist that
  // its role never mentions is one the model has no reason to call when a person asks to be shown.
  const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
  const guidance = BUILTIN_PERSONAS.find((persona) => persona.id === "builtin:copilot")!.guidanceMarkdown;
  assert.ok(COPILOT_MISSION_MCP_TOOLS.includes("copilot_show"));
  assert.match(guidance, /call `copilot_show`/);
  for (const ask of ["show me", "where is", "take me to"]) assert.ok(guidance.includes(ask), `the Persona names the ask "${ask}"`);
  // It no longer says every tool it has is read-only, and it states the wake refusal the gate enforces.
  assert.doesNotMatch(guidance, /You read; you do not act/);
  assert.match(guidance, /never on a wake/);
  for (const field of ["`target`", "`route`", "`tour`"]) assert.ok(guidance.includes(field), `the Persona explains ${field}`);
  // Every target id the Persona cites as an example resolves, so its examples cannot rot.
  const cited = [...guidance.matchAll(/`((?:settings:)?[a-z][a-z0-9/-]*)`/g)].map((m) => m[1]!)
    .filter((id) => Object.hasOwn(COPILOT_PAGE_TARGETS, id) || id.startsWith("settings:"));
  assert.ok(cited.length >= 2, `the Persona cites example targets: ${cited.join(", ")}`);
  for (const id of cited) assert.ok(copilotShowTarget(id), `the Persona's example target ${id} resolves`);
});
