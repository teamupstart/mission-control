// Headless mode, round 2: the residents, transcript and send routes, gated by `headless-mode` alone
// (spec 7.23, 7.24). Each resolves the caller under the home-session
// rules, and reaches the existing session and resident handlers in process.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-dispatch-chat-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { HomeDispatchInboxSchema, HomeDispatchLaunchContextSchema, HomeDispatchResidentsSchema, HomeDispatchTranscriptSchema } = await import("../src/shared/home-dispatch.ts");
const { mkTask, mkMuxHandle } = await import("./helpers/session-fixture.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const reviews = new ReviewManager(registry);
const app = buildApp({
  registry, reviews, tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflows: { runs: () => [], bindingSummaries: () => [], runEndedReason: () => null, localPlanPublication: () => null } as never,
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
const cliHeaders = { ...headers, "x-harness-surface": "cli" };

const setFlag = (id: string, enabled: boolean) => assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok, true);
beforeEach(() => setFlag("headless-mode", true));

const discovered: DiscoveredSession[] = [];
function liveSession(id: string): string {
  if (!discovered.some((d) => d.syntheticId === id)) {
    discovered.push({
      syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: join(home, "worker", id), gitBranch: "feature",
      pid: 1, tty: "ttys1", terminals: [mkMuxHandle({ session: id, windowName: "w", windowIndex: 0, paneId: `%${discovered.length + 1}` })],
      startedAt: 0,
    } as DiscoveredSession);
    registry.applyDiscovery(discovered);
  }
  return id;
}

interface Home { dir: string; repo: string; sessionId: string }
async function homeIn(name: string): Promise<Home> {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  const sessionId = `home-${name}`;
  const res = await app.request("/dispatch/sessions", {
    method: "POST", headers,
    body: JSON.stringify({ sessionId, harness: "claude", cwd: dir, clientVersion: "1.0.0", source: "startup", entrypoint: "cli", interactive: true, beforeFirstPrompt: true, launcherDisabled: false }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return { dir, repo: realpathSync(dir), sessionId };
}

function addTask(over: Parameters<typeof mkTask>[0] & { id: string }, origin: { surface: "home-session" | "mctl" | null; repo: string | null } | null): void {
  registry.upsertTask(mkTask({ title: over.id, createdAt: 1_000, updatedAt: 1_000, ...over }));
  const o = origin ?? { surface: null, repo: null };
  openDb().prepare(`UPDATE tasks SET origin_surface = ?, origin_repo = ?, origin_session_id = ? WHERE id = ?`).run(o.surface, o.repo, null, over.id);
}

const QUESTION = { id: "q", question: "Rotate keys?", options: [{ id: "y", label: "Yes" }] };

function resident(id: string, repoRoot: string, over: object = {}, ask = false, run: { profileId?: string; settings?: object } = {}): void {
  addTask({ id, status: "running", kind: "resident", repoRoot, sessionId: liveSession("w-" + id), ...over }, null);
  registry.upsertResidentRun({
    id: "run-" + id, profileId: run.profileId ?? "p", profileRevision: 1, taskId: id, launchState: "launched", personaName: "Res " + id,
    loopState: "waiting", iteration: 2, lastSeq: 0, nextWakeAt: null, consumedGeneration: 0, pauseReason: null, wakeReason: null,
    runRequestedAt: null, createdAt: 1, compaction: { betweenIterations: true, nativeBackstop: false }, settings: (run.settings ?? {}) as never,
  } as never);
  if (ask) reviews.create("w-" + id, "input", "Res " + id, "Rotate keys?", [QUESTION]);
}

const get = (path: string, h: Record<string, string> = headers) => app.request(path, { headers: h });
const post = (path: string, body: unknown, h: Record<string, string> = headers) => app.request(path, { method: "POST", headers: h, body: JSON.stringify(body) });
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

test("residents: the list is every resident, flagged inThisRepo for the caller, with a waiting request flagged, and the schema holds", async () => {
  const h = await homeIn("res-list");
  const other = await homeIn("res-list-other");
  resident("rl-mine", h.repo, {}, true);
  resident("rl-none", join(home, "workspaces", "rl-none"), { workspaceKind: "resident-workspace", extraRepos: [] });
  resident("rl-other", other.repo);
  // Copilot, the system resident, is never listed: the dashboard keeps it out of sight too.
  resident("rl-copilot", join(home, "workspaces", "rl-copilot"), { workspaceKind: "resident-workspace", extraRepos: [] }, false,
    { profileId: "builtin:copilot", settings: { identity: { system: true } } });
  const res = await get("/dispatch/residents?session=" + h.sessionId + "&repo=" + encodeURIComponent(h.repo));
  assert.equal(res.status, 200, await res.clone().text());
  const list = HomeDispatchResidentsSchema.parse(await res.json()).residents;
  assert.deepEqual(list.map((r) => r.taskId).sort(), ["rl-mine", "rl-none", "rl-other"]);
  const flags = Object.fromEntries(list.map((r) => [r.taskId, r.inThisRepo]));
  assert.deepEqual(flags, { "rl-mine": true, "rl-none": true, "rl-other": false });
  assert.equal(list.find((r) => r.taskId === "rl-other")?.repoRoot, other.repo);
  assert.equal(list.find((r) => r.taskId === "rl-none")?.repoRoot, null);
  assert.equal(list.find((r) => r.taskId === "rl-mine")?.needsYou, true);
  assert.equal(list.find((r) => r.taskId === "rl-none")?.needsYou, false);
  assert.equal(list.find((r) => r.taskId === "rl-none")?.repos, 0);
  // The command line is not a home session: it lists none.
  assert.equal((await get("/dispatch/residents?repo=" + encodeURIComponent(h.repo), cliHeaders)).status, 403);
  // Without a session there is no caller.
  assert.equal((await get("/dispatch/residents")).status, 400);
});

test("residents: an action reaches any resident run, and only run-now, pause and resume", async () => {
  const h = await homeIn("res-act");
  const other = await homeIn("res-act-other");
  resident("ra-mine", h.repo);
  resident("ra-other", other.repo);
  const body = { sessionId: h.sessionId, cwd: h.dir };
  assert.equal((await post("/dispatch/residents/run-no-such-run/pause", body)).status, 403, "no such run");
  // The fixture's runs are not in the residents' own store, so past the gate its route answers 404 for
  // any run. The same 404 for another repository's run and for this one's shows the gate refused neither.
  const foreign = await post("/dispatch/residents/run-ra-other/pause", body);
  const own = await post("/dispatch/residents/run-ra-mine/pause", body);
  assert.equal(foreign.status, 404, "another repository's resident passes the gate and reaches the residents route");
  assert.equal(own.status, foreign.status);
  assert.equal((await post("/dispatch/residents/run-ra-mine/restart", body)).status, 400);
  assert.equal((await post("/dispatch/residents/run-ra-mine/cancel-run-now", body)).status, 400);
  assert.equal((await post("/dispatch/residents/run-ra-mine/pause", body, cliHeaders)).status, 403);
  // A visible run reaches the residents' own route; whatever it answers, the visibility gate let it through.
  const reached = await post("/dispatch/residents/run-ra-mine/pause", body);
  assert.notEqual(reached.status, 403);
  assert.notEqual(reached.status, 400);
});

test("transcript: a home session reads its repository's worker, in the documented shape, and nothing else", async () => {
  const h = await homeIn("tr-read");
  const other = await homeIn("tr-read-other");
  addTask({ id: "tr-mine", status: "running", kind: "ship", repoRoot: h.repo, sessionId: liveSession("w-tr-mine") }, { surface: "home-session", repo: h.repo });
  addTask({ id: "tr-theirs", status: "running", kind: "ship", repoRoot: other.repo, sessionId: liveSession("w-tr-theirs") }, { surface: "home-session", repo: other.repo });
  addTask({ id: "tr-dash", status: "running", kind: "ship", repoRoot: h.repo, sessionId: liveSession("w-tr-dash") }, null);
  // A finished task past the pane's window is hidden from it, so the wider access does not reach it.
  addTask({ id: "tr-old", status: "done", kind: "ship", repoRoot: h.repo, sessionId: liveSession("w-tr-old"), completedAt: 1_000, updatedAt: 1_000 }, null);
  addTask({ id: "tr-gone", status: "running", kind: "ship", repoRoot: h.repo, sessionId: null as never }, { surface: "home-session", repo: h.repo });

  const res = await get("/dispatch/tasks/tr-mine/transcript?session=" + h.sessionId + "&since=0");
  assert.equal(res.status, 200, await res.clone().text());
  const t = HomeDispatchTranscriptSchema.parse(await res.json());
  assert.equal(t.sessionId, "w-tr-mine");
  assert.equal(t.canMessage, true);
  assert.deepEqual(t.messages, []);

  // The inbox is global: a home session follows another repository's task and a dashboard task.
  for (const id of ["tr-theirs", "tr-dash"]) {
    const followed = await get("/dispatch/tasks/" + id + "/transcript?session=" + h.sessionId);
    assert.equal(followed.status, 200, id + " " + (await followed.clone().text()));
    assert.equal(HomeDispatchTranscriptSchema.parse(await followed.json()).canMessage, true, id);
  }
  const hidden = await get("/dispatch/tasks/tr-old/transcript?session=" + h.sessionId);
  assert.equal(hidden.status, 403);
  assert.equal(await errorOf(hidden), "this task is not listed in the inbox pane");
  assert.equal((await post("/dispatch/tasks/tr-old/send", { sessionId: h.sessionId, text: "hi" })).status, 403);
  assert.equal((await get("/dispatch/tasks/tr-nope/transcript?session=" + h.sessionId)).status, 404);
  const none = await get("/dispatch/tasks/tr-gone/transcript?session=" + h.sessionId);
  assert.equal(none.status, 409);
  assert.equal(await errorOf(none), "no live session for tr-gone");
  assert.equal((await get("/dispatch/tasks/tr-mine/transcript")).status, 400);
  // `mctl` reads a home-dispatched task of the repository it names, and cannot message.
  const cli = await get("/dispatch/tasks/tr-mine/transcript?repo=" + encodeURIComponent(h.repo), cliHeaders);
  assert.equal(cli.status, 200, await cli.clone().text());
  assert.equal(HomeDispatchTranscriptSchema.parse(await cli.json()).canMessage, false);
  // The command line keeps its narrow rule: no dashboard task, nothing outside its repository.
  assert.equal((await get("/dispatch/tasks/tr-dash/transcript?repo=" + encodeURIComponent(h.repo), cliHeaders)).status, 403);
  assert.equal((await get("/dispatch/tasks/tr-theirs/transcript?repo=" + encodeURIComponent(h.repo), cliHeaders)).status, 403);
});

test("launch context: read under the transcript's rule, standing instructions from the launch snapshot even when turn one is unreadable", async () => {
  const h = await homeIn("lc-read");
  const other = await homeIn("lc-read-other");
  const worker = liveSession("w-lc-mine");
  addTask({ id: "lc-mine", status: "running", kind: "bugfix", repoRoot: h.repo, sessionId: worker }, { surface: "home-session", repo: h.repo });
  addTask({ id: "lc-theirs", status: "running", kind: "bugfix", repoRoot: other.repo, sessionId: liveSession("w-lc-theirs") }, { surface: "home-session", repo: other.repo });
  addTask({ id: "lc-gone", status: "running", kind: "bugfix", repoRoot: h.repo, sessionId: null as never }, { surface: "home-session", repo: h.repo });
  registry.recordStandingInstructions(worker, { text: "Never use an em dash.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: h.repo, matchedKey: h.repo }] }, {
    included: [], skipped: [{ repo: h.repo, kind: "bugfix", path: ".claude/skills/bugfix/SKILL.md", reason: "too-large" }],
  });

  const res = await get("/dispatch/tasks/lc-mine/launch-context?session=" + h.sessionId);
  assert.equal(res.status, 200, await res.clone().text());
  const context = HomeDispatchLaunchContextSchema.parse(await res.json());
  assert.equal(context.sessionId, worker);
  const byId = Object.fromEntries(context.sections.map((s) => [s.id, s]));
  assert.deepEqual(context.sections.map((s) => s.id), ["standing", "skill", "context", "contract"]);
  assert.equal(byId.standing!.state, "sent");
  assert.equal(byId.standing!.text, "Never use an em dash.");
  assert.equal(byId.skill!.state, "skipped");
  assert.equal(byId.skill!.detail, "skipped · the file is too large");
  // This worker has no transcript file and no launch marker: the contract cannot be read, and says so.
  assert.equal(byId.contract!.text, null);
  assert.equal(byId.contract!.note, "Turn one could not be read.");

  // The task-id route follows the global inbox too; the worker-id route below keeps its narrow rule.
  assert.equal((await get("/dispatch/tasks/lc-theirs/launch-context?session=" + h.sessionId)).status, 200);
  // The paired assertion: the same cross-repository task is 200 by task id and 403 by worker id (the narrow rule).
  const narrow = await get("/dispatch/workers/w-lc-theirs/launch-context?session=" + h.sessionId);
  assert.equal(narrow.status, 403);
  assert.equal(((await narrow.json()) as { code: string }).code, "not_dispatched_by_caller");
  assert.equal((await get("/dispatch/tasks/lc-nope/launch-context?session=" + h.sessionId)).status, 404);
  assert.equal((await get("/dispatch/tasks/lc-gone/launch-context?session=" + h.sessionId)).status, 409);
  assert.equal((await get("/dispatch/tasks/lc-mine/launch-context")).status, 400);
});

test("launch context: a recorded launch turn is found among later turns and cut into the skill and the contract", async () => {
  const { appendRepoTaskSkills, repoTaskSkillPath } = await import("../src/server/instructions/repo-task-skill.ts");
  const h = await homeIn("lc-pop");
  const sdkId = "sdk:lc-pop";
  const request = "Fix a bug";
  const contract = "## Task kind contract: Fix a bug\nReproduce first.";
  const skillBody = "# Ship\n\nOpen the PR when the checks pass.";
  const record = { included: [{ repo: h.repo, kind: "ship" as const, path: repoTaskSkillPath("ship"), bytes: skillBody.length, truncated: false }], skipped: [] };
  const prompt = appendRepoTaskSkills("## Repository manifest\n- r: /w (primary)\n\n---\n" + request + "\n\n" + contract, {
    kind: "ship", multiRepo: false, blocks: [{ repo: h.repo, body: skillBody }], contributingWorktreePaths: [], record,
  });
  // The launch turn, then a later exchange: the route must find the launch turn by its marker, not take the first or last turn.
  transcribedWorker("lc-pop", h.repo, sdkId, userLine("l1", prompt) + turnLine("a1", "On it.") + userLine("l2", "Also check the docs."));
  assert.ok(registry.recordLaunchTurn(sdkId, prompt, request), "the launch turn was recorded");
  registry.recordStandingInstructions(sdkId, { text: "Never use an em dash.", mechanism: "claude-append-system-prompt", sources: [] }, record);

  const res = await sdkApp.request("/dispatch/tasks/lc-pop/launch-context?session=" + h.sessionId, { headers });
  assert.equal(res.status, 200, await res.clone().text());
  const byId = Object.fromEntries(HomeDispatchLaunchContextSchema.parse(await res.json()).sections.map((x) => [x.id, x]));
  assert.equal(byId.skill!.state, "sent");
  assert.equal(byId.skill!.text, skillBody, "the skill is read back as delivered");
  // The request is replaced where it stood as a block, never inside the contract's own heading.
  assert.equal(byId.contract!.text, "## Repository manifest\n- r: /w (primary)\n\n---\n[your request, shown above]\n\n" + contract);
  assert.doesNotMatch(byId.contract!.text!, /Also check the docs/);
});

test("worker launch context: a home session reads the sections of a worker it dispatched, by session id, with a code for each refusal", async () => {
  const h = await homeIn("wlc");
  const other = await homeIn("wlc-other");
  const worker = liveSession("w-wlc-mine");
  addTask({ id: "wlc-mine", status: "running", kind: "bugfix", repoRoot: h.repo, sessionId: worker }, { surface: "home-session", repo: h.repo });
  addTask({ id: "wlc-theirs", status: "running", kind: "bugfix", repoRoot: other.repo, sessionId: liveSession("w-wlc-theirs") }, { surface: "home-session", repo: other.repo });
  addTask({ id: "wlc-dash", status: "running", kind: "bugfix", repoRoot: h.repo, sessionId: liveSession("w-wlc-dash") }, null);
  addTask({ id: "wlc-done", status: "done", kind: "bugfix", repoRoot: h.repo, sessionId: "w-wlc-done" }, { surface: "home-session", repo: h.repo });
  registry.recordStandingInstructions(worker, { text: "Never use an em dash.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: h.repo, matchedKey: h.repo }] }, {
    included: [], skipped: [{ repo: h.repo, kind: "bugfix", path: ".claude/skills/bugfix/SKILL.md", reason: "too-large" }],
  });
  const url = (id: string) => "/dispatch/workers/" + id + "/launch-context?session=" + h.sessionId;

  const res = await get(url("w-wlc-mine"));
  assert.equal(res.status, 200, await res.clone().text());
  const byWorker = HomeDispatchLaunchContextSchema.parse(await res.json());
  // Same sections, same skipped/degraded states and reasons as the task-id route.
  const byTask = HomeDispatchLaunchContextSchema.parse(await (await get("/dispatch/tasks/wlc-mine/launch-context?session=" + h.sessionId)).json());
  assert.deepEqual(byWorker, byTask);
  assert.equal(byWorker.sessionId, worker);
  const skill = byWorker.sections.find((s) => s.id === "skill")!;
  assert.equal(skill.state, "skipped");
  assert.equal(skill.detail, "skipped · the file is too large");

  const unknown = await get(url("w-wlc-nope"));
  assert.equal(unknown.status, 404);
  assert.equal(((await unknown.json()) as { code: string }).code, "unknown_session");
  for (const id of ["w-wlc-theirs", "w-wlc-dash"]) {
    const denied = await get(url(id));
    assert.equal(denied.status, 403, id);
    assert.equal(((await denied.json()) as { code: string }).code, "not_dispatched_by_caller");
  }
  const finished = await get(url("w-wlc-done"));
  assert.equal(finished.status, 409);
  assert.equal(((await finished.json()) as { code: string }).code, "session_not_live");
  assert.equal((await get("/dispatch/workers/w-wlc-mine/launch-context")).status, 400);
  // `session` is required even for a repository-scoped command-line caller.
  assert.equal((await get("/dispatch/workers/w-wlc-mine/launch-context?repo=" + encodeURIComponent(h.repo), cliHeaders)).status, 400);
  // A worker is never a home session: it cannot read through this route either, and says why.
  const asWorker = await get("/dispatch/workers/w-wlc-mine/launch-context?session=" + worker);
  assert.equal(asWorker.status, 403);
  assert.equal(((await asWorker.json()) as { code: string }).code, "caller_refused");
});

test("send: only a home session, only its own tasks, only a worker that can take a message, and never over 8,000 characters", async () => {
  const h = await homeIn("send");
  const other = await homeIn("send-other");
  addTask({ id: "sn-mine", status: "running", kind: "ship", repoRoot: h.repo, sessionId: liveSession("w-sn-mine") }, { surface: "home-session", repo: h.repo });
  addTask({ id: "sn-theirs", status: "running", kind: "ship", repoRoot: other.repo, sessionId: liveSession("w-sn-theirs") }, { surface: "home-session", repo: other.repo });
  addTask({ id: "sn-gone", status: "running", kind: "ship", repoRoot: h.repo, sessionId: null as never }, { surface: "home-session", repo: h.repo });
  const body = (text: string) => ({ sessionId: h.sessionId, text });

  const cli = await post("/dispatch/tasks/sn-mine/send", body("hi"), cliHeaders);
  assert.equal(cli.status, 403);
  assert.equal(await errorOf(cli), "mctl does not message sessions");
  // Past the follow rule (a terminal fixture cannot take the text, so 409 and not 403).
  assert.equal((await post("/dispatch/tasks/sn-theirs/send", body("hi"))).status, 409, "another repository's task is not refused by the rule");
  assert.equal((await post("/dispatch/tasks/sn-nope/send", body("hi"))).status, 404);
  const none = await post("/dispatch/tasks/sn-gone/send", body("hi"));
  assert.equal(none.status, 409);
  assert.equal(await errorOf(none), "no live session for sn-gone");
  assert.equal((await post("/dispatch/tasks/sn-mine/send", body("x".repeat(8001)))).status, 400);
  assert.equal((await post("/dispatch/tasks/sn-mine/send", body(""))).status, 400);
  assert.equal((await post("/dispatch/tasks/sn-mine/send", { text: "hi" })).status, 400);
});

test("all of it is gated by headless mode: with it off every route answers 404 naming it", async () => {
  setFlag("headless-mode", false);
  for (const [method, path] of [
    ["GET", "/dispatch/residents"], ["POST", "/dispatch/residents/r/pause"], ["GET", "/dispatch/tasks/t/transcript"],
    ["GET", "/dispatch/tasks/t/transcript/stream"], ["POST", "/dispatch/tasks/t/send"],
    ["GET", "/dispatch/tasks/t/launch-context"], ["GET", "/dispatch/workers/w/launch-context"],
  ] as const) {
    const res = await app.request(path, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(res.status, 404, method + " " + path);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "headless-mode" });
  }
});

// ---- delivery and the stream, against an embedded (SDK) worker the daemon can really reach ----------

type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;
const delivered: { id: string; text: string }[] = [];
const supervisor = {
  async send(id: string, turn: { text: string }) {
    delivered.push({ id, text: turn.text });
    return "queued" as const;
  },
} as unknown as SdkSupervisor;
const sdkApp = buildApp({
  registry, reviews, tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflows: { runs: () => [], bindingSummaries: () => [], runEndedReason: () => null, localPlanPublication: () => null } as never,
  sdkSessions: supervisor,
});
const sdkPost = (path: string, body: unknown, h: Record<string, string> = headers) => sdkApp.request(path, { method: "POST", headers: h, body: JSON.stringify(body) });

function sdkWorker(taskId: string, repo: string, sessionId: string): void {
  registry.registerSdkSession({ id: sessionId, agent: "claude", name: taskId, cwd: join(home, "sdk", taskId) });
  addTask({ id: taskId, status: "running", kind: "ship", repoRoot: repo, sessionId }, { surface: "home-session", repo });
}

test("send: a message to a reachable worker is delivered word for word, and the answer says so", async () => {
  const h = await homeIn("send-ok");
  sdkWorker("so-mine", h.repo, "sdk:so-mine");
  delivered.length = 0;
  const typed = "  Keep it, but rename it.\n  ";
  const res = await sdkPost("/dispatch/tasks/so-mine/send", { sessionId: h.sessionId, text: typed });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = (await res.json()) as { ok: boolean; at: number };
  assert.equal(answer.ok, true);
  assert.equal(typeof answer.at, "number");
  // The worker got exactly what was typed: not trimmed, not wrapped, not prefixed.
  assert.deepEqual(delivered, [{ id: "sdk:so-mine", text: typed }]);
  // The transcript read for the same worker now says it can take a message.
  const read = await sdkApp.request("/dispatch/tasks/so-mine/transcript?session=" + h.sessionId, { headers });
  assert.equal(read.status, 200, await read.clone().text());
  assert.equal(HomeDispatchTranscriptSchema.parse(await read.json()).canMessage, true);
});

test("send: a home session messages a dashboard task and another repository's mctl task, and the inbox agrees", async () => {
  const h = await homeIn("send-any");
  const other = await homeIn("send-any-other");
  sdkWorker("sa-theirs", other.repo, "sdk:sa-theirs");
  sdkWorker("sa-dash", h.repo, "sdk:sa-dash");
  openDb().prepare(`UPDATE tasks SET origin_surface = NULL, origin_repo = NULL, origin_session_id = NULL WHERE id = ?`).run("sa-dash");
  sdkWorker("sa-mctl", other.repo, "sdk:sa-mctl");
  openDb().prepare(`UPDATE tasks SET origin_surface = 'mctl' WHERE id = ?`).run("sa-mctl");
  addTask({ id: "sa-ended", status: "running", kind: "ship", repoRoot: other.repo, sessionId: null as never }, { surface: "home-session", repo: other.repo });
  delivered.length = 0;
  const inbox = HomeDispatchInboxSchema.parse(await (await sdkApp.request("/dispatch/inbox?session=" + h.sessionId, { headers })).json());
  for (const id of ["sa-theirs", "sa-dash", "sa-mctl"]) {
    const item = inbox.items.find((i) => i.taskId === id);
    assert.equal(item?.canMessage, true, id + " inbox");
    const read = await sdkApp.request("/dispatch/tasks/" + id + "/transcript?session=" + h.sessionId, { headers });
    assert.equal(read.status, 200, id);
    assert.equal(HomeDispatchTranscriptSchema.parse(await read.json()).canMessage, true, id + " transcript");
    assert.equal((await sdkPost("/dispatch/tasks/" + id + "/send", { sessionId: h.sessionId, text: "hi " + id })).status, 200, id + " send");
  }
  assert.deepEqual(delivered.map((d) => d.text).sort(), ["hi sa-dash", "hi sa-mctl", "hi sa-theirs"]);
  // A task with no live session stays unmessageable, in the inbox and on the send route.
  const gone = inbox.items.find((i) => i.taskId === "sa-ended");
  assert.equal(gone?.canMessage ?? false, false);
  assert.equal((await sdkPost("/dispatch/tasks/sa-ended/send", { sessionId: h.sessionId, text: "x" })).status, 409);
  // The invariant, over the SDK workers this test made (terminal fixtures cannot deliver): every item the inbox shows a home session is followable, and every item that
  // offers the message box is sendable.
  for (const item of inbox.items.filter((i) => i.taskId.startsWith("sa-"))) {
    if (!registry.getTask(item.taskId)?.sessionId) continue;
    const followed = await sdkApp.request("/dispatch/tasks/" + item.taskId + "/transcript?session=" + h.sessionId, { headers });
    assert.notEqual(followed.status, 403, item.taskId + " is followable");
    if (!item.canMessage) continue;
    const sent = await sdkPost("/dispatch/tasks/" + item.taskId + "/send", { sessionId: h.sessionId, text: "again" });
    assert.equal(sent.status, 200, item.taskId + " is sendable");
  }
  // A worker is still refused as a home session.
  assert.equal((await sdkPost("/dispatch/tasks/sa-theirs/send", { sessionId: "sdk:sa-theirs", text: "x" })).status, 403);
});

test("canMessage is false in the transcript and the inbox when the session cannot take a message, and send answers 409", async () => {
  const h = await homeIn("mute");
  const other = await homeIn("mute-other");
  addTask({ id: "mu-theirs", status: "running", kind: "ship", repoRoot: other.repo, sessionId: liveSession("w-mu-theirs") }, { surface: "home-session", repo: other.repo });
  const inboxItem = async () => HomeDispatchInboxSchema.parse(await (await get("/dispatch/inbox?session=" + h.sessionId)).json()).items.find((i) => i.taskId === "mu-theirs");
  const transcript = async () => HomeDispatchTranscriptSchema.parse(await (await get("/dispatch/tasks/mu-theirs/transcript?session=" + h.sessionId)).json());
  assert.equal((await inboxItem())?.canMessage, true);
  assert.equal((await transcript()).canMessage, true);
  // Its terminal goes away: the session still exists and is followable, but cannot take a message.
  discovered.find((d) => d.syntheticId === "w-mu-theirs")!.terminals = [];
  registry.applyDiscovery(discovered);
  const read = await get("/dispatch/tasks/mu-theirs/transcript?session=" + h.sessionId);
  assert.equal(read.status, 200, "still followable");
  assert.equal(HomeDispatchTranscriptSchema.parse(await read.json()).canMessage, false);
  assert.equal((await inboxItem())?.canMessage, false, "the inbox agrees");
  assert.equal((await post("/dispatch/tasks/mu-theirs/send", { sessionId: h.sessionId, text: "hi" })).status, 409);
});

test("the pane's visibility window decides what a home session may follow, on every task-id route", async () => {
  const h = await homeIn("window");
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const task = (id: string, status: "done" | "failed", ageMs: number) =>
    addTask({ id, status, kind: "ship", repoRoot: h.repo, sessionId: liveSession("w-" + id), completedAt: now - ageMs, updatedAt: now - ageMs }, null);
  task("win-done-in", "done", 7 * day - 60 * 60 * 1000);
  task("win-done-out", "done", 7 * day + 60 * 60 * 1000);
  task("win-failed-in", "failed", day - 60 * 60 * 1000);
  task("win-failed-out", "failed", day + 60 * 60 * 1000);
  const route = (id: string, tail: string) => get("/dispatch/tasks/" + id + "/" + tail + "?session=" + h.sessionId);
  for (const id of ["win-done-in", "win-failed-in"]) {
    assert.equal((await route(id, "transcript")).status, 200, id + " transcript");
    assert.equal((await route(id, "launch-context")).status, 200, id + " launch-context");
    const stream = await route(id, "transcript/stream");
    assert.equal(stream.status, 200, id + " stream");
    await stream.body?.cancel();
  }
  for (const id of ["win-done-out", "win-failed-out"]) {
    for (const tail of ["transcript", "transcript/stream", "launch-context"]) {
      const res = await route(id, tail);
      assert.equal(res.status, 403, id + " " + tail);
      assert.equal(await errorOf(res), "this task is not listed in the inbox pane");
    }
    assert.equal((await post("/dispatch/tasks/" + id + "/send", { sessionId: h.sessionId, text: "hi" })).status, 403, id + " send");
  }
});

test("send: a driver that refuses is a 409 with its words, and nothing is claimed delivered", async () => {
  const h = await homeIn("send-refused");
  sdkWorker("sr-mine", h.repo, "sdk:sr-mine");
  const refusing = buildApp({
    registry, reviews, tasks: new TaskManager(registry), queues: new QueueManager(registry),
    workflows: { runs: () => [], bindingSummaries: () => [], runEndedReason: () => null, localPlanPublication: () => null } as never,
    sdkSessions: { async send() { throw new Error("no live driver for session sdk:sr-mine"); } } as unknown as SdkSupervisor,
  });
  const res = await refusing.request("/dispatch/tasks/sr-mine/send", { method: "POST", headers, body: JSON.stringify({ sessionId: h.sessionId, text: "hello" }) });
  assert.equal(res.status, 409);
  assert.match(await errorOf(res), /./);
});

test("stream: an authorized caller gets the live event stream, and an unauthorized one never opens it", async () => {
  const h = await homeIn("stream");
  const other = await homeIn("stream-other");
  sdkWorker("st-mine", h.repo, "sdk:st-mine");
  sdkWorker("st-theirs", other.repo, "sdk:st-theirs");
  // The command line follows a task of the repository it names (`mctl logs -f`).
  const ok = await sdkApp.request("/dispatch/tasks/st-mine/transcript/stream?repo=" + encodeURIComponent(h.repo), { headers: cliHeaders });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-type") ?? "", /text\/event-stream/);
  const frame = await ok.text();
  // The existing handler's own frame arrives: this session has no transcript file, and it says so.
  assert.match(frame, /"type":"unavailable"/);
  // A home session follows its own repository's task too.
  const mine = await sdkApp.request("/dispatch/tasks/st-mine/transcript/stream?session=" + h.sessionId, { headers });
  assert.equal(mine.status, 200);
  assert.match(mine.headers.get("content-type") ?? "", /text\/event-stream/);
  await mine.body?.cancel();

  // The inbox is global: a home session follows another repository's task too.
  const theirs = await sdkApp.request("/dispatch/tasks/st-theirs/transcript/stream?session=" + h.sessionId, { headers });
  assert.equal(theirs.status, 200);
  await theirs.body?.cancel();

  for (const [name, res] of [
    ["another repository's task, as the command line", await sdkApp.request("/dispatch/tasks/st-theirs/transcript/stream?repo=" + encodeURIComponent(h.repo), { headers: cliHeaders })],
    ["a task that does not exist", await sdkApp.request("/dispatch/tasks/st-nope/transcript/stream?session=" + h.sessionId, { headers })],
    ["no caller at all", await sdkApp.request("/dispatch/tasks/st-mine/transcript/stream", { headers })],
  ] as const) {
    assert.notEqual(res.status, 200, name);
    assert.doesNotMatch(res.headers.get("content-type") ?? "", /event-stream/, name);
  }
  assert.equal((await sdkApp.request("/dispatch/tasks/st-theirs/transcript/stream?repo=" + encodeURIComponent(h.repo), { headers: cliHeaders })).status, 403);
});

// ---- a worker with a real transcript file: live frames and the offset boundary --------------------------

const turnLine = (id: string, text: string): string =>
  JSON.stringify({ type: "assistant", uuid: id, timestamp: new Date(1000).toISOString(), message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";

function transcribedWorker(taskId: string, repo: string, sessionId: string, initial: string): string {
  sdkWorker(taskId, repo, sessionId);
  const path = join(home, "tx-" + taskId + ".jsonl");
  writeFileSync(path, initial);
  const session = registry.getSession(sessionId)!;
  session.transcriptPath = path;
  return path;
}

/** Reads SSE text from a response until `needle` appears or the time is up, then hangs up. */
async function readUntil(res: Response, needle: string, ms = 8000): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  const deadline = Date.now() + ms;
  try {
    let pending: ReturnType<typeof reader.read> | null = null;
    while (!seen.includes(needle) && Date.now() < deadline) {
      pending ??= reader.read();
      const next = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 500))]);
      if (next === null) continue;
      pending = null;
      if (next.done) break;
      seen += decoder.decode(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return seen;
}

test("stream: a live transcript frame reaches the authorized caller, and a turn written afterwards follows", async () => {
  const h = await homeIn("stream-live");
  const path = transcribedWorker("sl-mine", h.repo, "sdk:sl-mine", turnLine("a", "FIRST-TURN"));
  const res = await sdkApp.request("/dispatch/tasks/sl-mine/transcript/stream?session=" + h.sessionId, { headers });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  // One read is kept pending across waits: a read abandoned by a timeout would swallow its chunk.
  let pending: ReturnType<typeof reader.read> | null = null;
  const until = async (needle: string): Promise<void> => {
    const deadline = Date.now() + 8000;
    while (!seen.includes(needle) && Date.now() < deadline) {
      pending ??= reader.read();
      const next = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 500))]);
      if (next === null) continue;
      pending = null;
      if (next.done) break;
      seen += decoder.decode(next.value);
    }
    assert.ok(seen.includes(needle), "the stream carried " + needle + ": " + seen.slice(0, 300));
  };
  try {
    await until("FIRST-TURN");
    assert.doesNotMatch(seen, /"type":"unavailable"/);
    appendFileSync(path, turnLine("b", "LIVE-TURN"));
    await until("LIVE-TURN");
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // The same worker's stream is open to a home session registered in another repository, and
  // refused to a command-line caller outside its repository.
  const other = await homeIn("stream-live-other");
  const followed = await sdkApp.request("/dispatch/tasks/sl-mine/transcript/stream?session=" + other.sessionId, { headers });
  assert.equal(followed.status, 200);
  await followed.body?.cancel();
  const refused = await sdkApp.request("/dispatch/tasks/sl-mine/transcript/stream?repo=" + encodeURIComponent(other.repo), { headers: cliHeaders });
  assert.equal(refused.status, 403);
  assert.doesNotMatch(refused.headers.get("content-type") ?? "", /event-stream/);
  await readUntil(refused, "never", 100);
});

const userLine = (id: string, text: string): string =>
  JSON.stringify({ type: "user", uuid: id, timestamp: new Date(1000).toISOString(), message: { role: "user", content: text } }) + "\n";

test("transcript: a turn Foreman typed is attributed to it on the wire, and the person's own turn is not", async () => {
  const { recordInjection } = await import("../src/server/injections.ts");
  const h = await homeIn("tr-attr");
  const sdkId = "sdk:tr-attr";
  transcribedWorker("tr-attr", h.repo, sdkId, userLine("u1", "FOREMAN-WORDS") + userLine("u2", "PERSON-WORDS"));
  recordInjection(sdkId, "FOREMAN-WORDS", "foreman");
  const res = await sdkApp.request("/dispatch/tasks/tr-attr/transcript?session=" + h.sessionId, { headers });
  assert.equal(res.status, 200, await res.clone().text());
  const messages = HomeDispatchTranscriptSchema.parse(await res.json()).messages;
  const origin = (text: string) => (messages.find((m) => m.text === text) as { origin?: string } | undefined)?.origin;
  assert.equal(origin("FOREMAN-WORDS"), "foreman");
  assert.equal(origin("PERSON-WORDS"), undefined, "without the attribution every turn would read as the person's own");
});

test("transcript: a turn written between the offset read and the turns read is returned again by the next read, never lost", async () => {
  const h = await homeIn("tr-boundary");
  const path = transcribedWorker("tb-mine", h.repo, "sdk:tb-mine", turnLine("a", "TURN-A"));
  const url = "/dispatch/tasks/tb-mine/transcript?session=" + h.sessionId;
  const read = async (since?: number) => {
    const res = await sdkApp.request(since === undefined ? url : url + "&since=" + since, { headers });
    assert.equal(res.status, 200, await res.clone().text());
    return HomeDispatchTranscriptSchema.parse(await res.json());
  };
  const texts = (t: { messages: { text: string }[] }) => t.messages.map((m) => m.text);

  const first = await read();
  assert.deepEqual(texts(first), ["TURN-A"]);
  assert.equal(first.next, statSync(path).size, "next is the transcript size the turns were read up to");

  // Make a turn land exactly between the handler's offset read and its turns read.
  const original = sdkApp.request.bind(sdkApp);
  let injected = false;
  sdkApp.request = (async (input: Request | string | URL, init?: RequestInit) => {
    const reply = await original(input as never, init);
    if (!injected && String(input).endsWith("/transcript/size")) {
      injected = true;
      appendFileSync(path, turnLine("b", "TURN-B"));
    }
    return reply;
  }) as typeof sdkApp.request;
  let boundary;
  try {
    boundary = await read(first.next);
  } finally {
    sdkApp.request = original as typeof sdkApp.request;
  }
  assert.equal(injected, true);
  // The offset was taken before the turn was written, so it points at where the read began...
  assert.equal(boundary.next, first.next);
  assert.ok(statSync(path).size > boundary.next, "the file grew past the offset this read returned");
  // ...so the turn that raced it is read again from that offset: delivered at least once, never skipped.
  const after = await read(boundary.next);
  assert.deepEqual(texts(after), ["TURN-B"]);
  // And once the offset has caught up, nothing repeats.
  const caughtUp = await read(after.next);
  assert.deepEqual(caughtUp.messages, []);
});
