// `mctl describe` and the `get_launch_context` MCP tool: one daemon read, `GET /dispatch/launch-context`,
// that names a task by call sign, title or id and prints what Mission Control injected at launch.
// The name resolver is tested bare; the route runs through the real app with the headless-mode flag;
// the command runs through the CLI's injectable fetch against that same app.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-describe-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { provisionScoutSubmissionCredential, provisionSessionScoutCredential } = await import("../src/server/scouts/submission-auth.ts");
const { readFileSync } = await import("node:fs");
const { bindTaskWorkEpisode, closeDb, insertStandingInstructions, recordAgentBinding } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { mkTask, mkMuxHandle } = await import("./helpers/session-fixture.ts");
const { resolveLaunchTask } = await import("../src/server/home-dispatch/launch-context.ts");
const { HomeDispatchTaskLaunchContextSchema } = await import("../src/shared/home-dispatch.ts");
const { command: describe, launchContextPath } = await import("../src/cli/commands/describe.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflowRouter: createTestWorkflowRouter(),
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "x-harness-surface": "cli" };
const setFlag = (enabled: boolean) => assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled }).ok, true);
beforeEach(() => setFlag(true));

/** A directory no task owns: where a hand-started session runs. */
const operatorDir = join(home, "operator");
mkdirSync(operatorDir, { recursive: true });

const discovered: DiscoveredSession[] = [];
function liveSession(id: string): string {
  discovered.push({
    syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: join(home, "w", id), gitBranch: "feature",
    pid: 1, tty: "ttys1", terminals: [mkMuxHandle({ session: id, windowName: "w", windowIndex: 0, paneId: `%${discovered.length + 1}` })],
    startedAt: 0,
  } as DiscoveredSession);
  registry.applyDiscovery(discovered);
  return id;
}

function addTask(over: Parameters<typeof mkTask>[0] & { id: string }): void {
  registry.upsertTask(mkTask({ title: over.id, createdAt: 1_000, updatedAt: 1_000, ...over }));
}

const read = (query: Record<string, string>) => app.request("/dispatch/launch-context?" + new URLSearchParams(query).toString(), { headers });
const body = async (res: Response) => (await res.json()) as Record<string, any>;

// ---- name resolution ----

const t = (id: string, title: string, callSign: string | null = null) => mkTask({ id, title, callSign });

test("a task is named by id, call sign or title, exact in any letter case, in that order", () => {
  const tasks = [t("a1", "Fix the parser", "Quasar"), t("b2", "Quasar rewrite"), t("c3", "Add retries", "Nova")];
  assert.equal((resolveLaunchTask(tasks, "a1") as { task: { id: string } }).task.id, "a1");
  assert.equal((resolveLaunchTask(tasks, "  quasar ") as { task: { id: string } }).task.id, "a1", "a call sign beats a title that is longer");
  assert.equal((resolveLaunchTask(tasks, "ADD RETRIES") as { task: { id: string } }).task.id, "c3");
  assert.equal((resolveLaunchTask(tasks, "parser") as { task: { id: string } }).task.id, "a1", "words in one title name it");
  assert.deepEqual(resolveLaunchTask(tasks, "nope"), { ok: false, reason: "none" });
  assert.deepEqual(resolveLaunchTask(tasks, "  "), { ok: false, reason: "none" });
});

test("a name that fits several tasks lists them all and picks none", () => {
  const tasks = [t("a1", "Fix the parser", "Nova"), t("b2", "Other", "Nova"), t("c3", "Fix the lexer")];
  const match = resolveLaunchTask(tasks, "nova");
  assert.equal(match.ok, false);
  assert.equal(match.ok === false && match.reason === "ambiguous" && match.candidates.map((c) => c.id).join(), "a1,b2");
  const title = resolveLaunchTask(tasks, "fix the");
  assert.equal(title.ok === false && title.reason === "ambiguous" && title.candidates.length, 2);
});

// ---- the route ----

test("a dashboard task is readable from a hand-started session with no registry entry and no live worker", async () => {
  // No origin stamp (a dashboard task), another repository, and a worker the registry no longer holds.
  addTask({ id: "gone-1", title: "Rework billing", callSign: "Quasar", status: "done", kind: "ship", repoRoot: join(home, "elsewhere"), sessionId: "ended-worker" });
  insertStandingInstructions({
    noteKey: "ended-worker", text: "Never use an em dash.", mechanism: "claude-append-system-prompt",
    sources: [{ repoPath: join(home, "elsewhere"), matchedKey: null }], createdAt: 1, repoTaskSkills: null,
  });
  const res = await read({ task: "quasar", cwd: operatorDir });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = HomeDispatchTaskLaunchContextSchema.parse(await res.json());
  assert.equal(answer.task.callSign, "Quasar");
  assert.equal(answer.liveSession, false);
  assert.match(answer.notice ?? "", /not live/);
  const byId = Object.fromEntries(answer.launch.sections.map((s) => [s.id, s]));
  assert.deepEqual(answer.launch.sections.map((s) => s.id), ["standing", "skill", "context", "contract"]);
  // Kept: the snapshot's text, exactly as stored.
  assert.equal(byId.standing!.state, "sent");
  assert.equal(byId.standing!.text, "Never use an em dash.");
  // Not kept: turn one is in a transcript only a live session reads. Said plainly, never "none".
  assert.equal(byId.contract!.state, "degraded");
  assert.match(byId.contract!.detail, /^not kept/);
  assert.equal(byId.contract!.text, null);
});

test("a section whose snapshot is gone is not kept, never none", async () => {
  addTask({ id: "gone-2", title: "No snapshot", callSign: "Orbit", status: "done", kind: "ship", sessionId: "never-recorded" });
  const answer = HomeDispatchTaskLaunchContextSchema.parse(await (await read({ task: "Orbit", cwd: operatorDir })).json());
  const byId = Object.fromEntries(answer.launch.sections.map((s) => [s.id, s]));
  assert.equal(byId.standing!.state, "degraded");
  assert.match(byId.standing!.detail, /^not kept/);
  assert.equal(byId.skill!.state, "degraded");
});

test("a live worker's sections are the stored ones and the answer says its session is live", async () => {
  const worker = liveSession("w-live");
  addTask({ id: "live-1", title: "Live task", callSign: "Pulsar", status: "running", kind: "bugfix", sessionId: worker });
  registry.recordStandingInstructions(worker, { text: "Be brief.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/r", matchedKey: null }] }, { included: [], skipped: [] });
  const answer = HomeDispatchTaskLaunchContextSchema.parse(await (await read({ task: "Pulsar", cwd: operatorDir })).json());
  assert.equal(answer.liveSession, true);
  assert.equal(answer.notice, null);
  assert.equal(answer.launch.sections.find((s) => s.id === "standing")!.text, "Be brief.");
});

test("a Mission Control worker is refused, by session id and by working directory", async () => {
  const worker = liveSession("w-asker");
  addTask({ id: "asker", title: "The asker", status: "running", kind: "ship", sessionId: worker, worktreePath: join(home, "worktree-asker") });
  mkdirSync(join(home, "worktree-asker", "src"), { recursive: true });
  const bySession = await read({ task: "Pulsar", session: worker, cwd: operatorDir });
  assert.equal(bySession.status, 403);
  assert.equal((await body(bySession)).code, "worker_refused");
  const byCwd = await read({ task: "Pulsar", cwd: join(home, "worktree-asker", "src") });
  assert.equal(byCwd.status, 403);
  assert.equal((await body(byCwd)).code, "worker_refused");
  // A session id the registry does not know is a hand-started session, not a worker.
  assert.equal((await read({ task: "Pulsar", session: "hand-started", cwd: operatorDir })).status, 200);
});

test("refusals: unknown, not launched, no caller, and the flag off; an ambiguous name lists its candidates", async () => {
  addTask({ id: "dup-1", title: "Twin one", callSign: "Twin", status: "done", kind: "ship", sessionId: "s-dup-1" });
  addTask({ id: "dup-2", title: "Twin two", callSign: "Twin", status: "done", kind: "ship", sessionId: "s-dup-2" });
  addTask({ id: "idle-1", title: "Idle backlog", callSign: "Idle", status: "backlog", kind: "ship", sessionId: null as never });
  const none = await read({ task: "does-not-exist", cwd: operatorDir });
  assert.equal(none.status, 404);
  assert.equal((await body(none)).code, "no_such_task");
  // A name that fits several tasks is not an error: the answer lists them, and picks none. These two
  // finished, so with nothing running they are offered as the most recently finished.
  const twin = await read({ task: "Twin", cwd: operatorDir });
  assert.equal(twin.status, 200);
  const twinBody = await body(twin);
  assert.equal(twinBody.reason, "ambiguous");
  assert.equal(twinBody.finished, true);
  assert.deepEqual(twinBody.candidates.map((c: { id: string }) => c.id).sort(), ["dup-1", "dup-2"]);
  assert.equal((await body(await read({ task: "dup-2", cwd: operatorDir }))).task.id, "dup-2", "the id settles it");
  const idle = await read({ task: "Idle", cwd: operatorDir });
  assert.equal(idle.status, 409);
  assert.equal((await body(idle)).code, "not_launched");
  assert.equal((await read({ task: "Twin" })).status, 400, "neither session nor cwd: fail closed");
  setFlag(false);
  const off = await read({ task: "Twin", cwd: operatorDir });
  assert.equal(off.status, 404);
  assert.equal((await body(off)).feature, "headless-mode");
});

// ---- the command ----

function run(args: string[], env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const seen: string[] = [];
  const io = {
    stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), env: { MISSION_API_TOKEN: ensureToken(), ...env },
    cwd: operatorDir, stdinIsTty: false,
    fetch: async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      seen.push(u.pathname + u.search);
      return app.request(u.pathname + u.search, { method: init?.method ?? "GET", headers: { ...headers, ...(init?.headers as Record<string, string>) } });
    },
  };
  return describe.run(args, io as never).then((code) => ({ code, out: out.join(""), err: err.join(""), seen }));
}

test("mctl describe prints each section as the daemon stored it, and --json prints the raw answer", async () => {
  addTask({ id: "cmd-1", title: "Rework billing 2", callSign: "Vega", status: "done", kind: "ship", sessionId: "cmd-worker" });
  insertStandingInstructions({
    noteKey: "cmd-worker", text: "Line one.\nLine two.", mechanism: "claude-append-system-prompt",
    sources: [{ repoPath: "/r", matchedKey: null }], createdAt: 1, repoTaskSkills: null,
  });
  const plain = await run(["vega", "--no-color"]);
  assert.equal(plain.code, 0, plain.err);
  assert.match(plain.out, /^Rework billing 2 "Vega"/);
  assert.match(plain.out, /Standing {2}system prompt · machine-wide default/);
  assert.match(plain.out, /\nLine one\.\nLine two\.\n/, "the stored text, byte for byte");
  assert.match(plain.out, /Contract {2}degraded · not kept/);
  assert.match(plain.out, /not live/);

  const json = await run(["Vega", "--json"]);
  assert.equal(json.code, 0);
  const raw = JSON.parse(json.out) as { launch: { sections: { id: string; text: string | null }[] } };
  assert.equal(raw.launch.sections[0]!.text, "Line one.\nLine two.");
  assert.equal(json.out.trim().split("\n").length, 1, "one line of JSON, nothing else");
});

test("mctl describe names this process for the daemon, joins a multi-word name, and lists an ambiguous one", async () => {
  // Its own fixtures, so it runs alone as well as after the others.
  addTask({ id: "own-words", title: "Polish the launch card", status: "done", kind: "ship", sessionId: "own-words-session" });
  addTask({ id: "own-twin-1", title: "Own twin one", callSign: "OwnTwin", status: "done", kind: "ship", sessionId: "own-twin-1-s" });
  addTask({ id: "own-twin-2", title: "Own twin two", callSign: "OwnTwin", status: "done", kind: "ship", sessionId: "own-twin-2-s" });
  assert.equal(launchContextPath("Vega", { env: { MISSION_SESSION_ID: " s-1 " }, cwd: "/x y" }), "/dispatch/launch-context?task=Vega&cwd=%2Fx+y&session=s-1");
  const words = await run(["Polish", "the", "launch", "card"]);
  assert.equal(words.code, 0, words.err);
  assert.match(words.seen[0]!, /task=Polish\+the\+launch\+card/);

  const twin = await run(["OwnTwin"]);
  assert.equal(twin.code, 2, "an ambiguous name is not an answer");
  assert.match(twin.out, /2 tasks fit "OwnTwin"/);
  assert.match(twin.out, /id own-twin-1/);
  assert.match(twin.out, /id own-twin-2/);

  const missing = await run(["zzz"]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /no task named zzz/);
  assert.equal((await run([])).code, 0, "no task lists the candidates");
});

test("a worker's own --json answer is the daemon body, and each section keeps its stored text", async () => {
  addTask({ id: "own-json", title: "Own json", callSign: "OwnJson", status: "done", kind: "ship", sessionId: "own-json-s" });
  insertStandingInstructions({ noteKey: "own-json-s", text: "Stored.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/r", matchedKey: null }], createdAt: 1, repoTaskSkills: null });
  const json = await run(["OwnJson", "--json"]);
  assert.equal(json.code, 0, json.err);
  assert.equal((JSON.parse(json.out) as { launch: { sections: { text: string | null }[] } }).launch.sections[0]!.text, "Stored.");
});

test("mctl describe run inside a worker is refused by the daemon's worker rule", async () => {
  const worker = liveSession("w-cmd-asker");
  addTask({ id: "cmd-asker", title: "Cmd asker", status: "running", kind: "ship", sessionId: worker });
  const refused = await run(["Vega"], { MISSION_SESSION_ID: worker });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /not available inside a Mission Control worker/);
  assert.equal(refused.out, "");
});

// ---- where the launch record is kept ----

test("an ended task whose snapshot is keyed by its agent session id still shows it", async () => {
  addTask({ id: "agent-key", title: "Agent keyed", callSign: "Keyed", status: "done", kind: "ship", sessionId: "mission-id-1" });
  recordAgentBinding("mission-id-1", "agent-uuid-1", 1);
  insertStandingInstructions({ noteKey: "agent-uuid-1", text: "Kept under the agent id.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/r", matchedKey: null }], createdAt: 1, repoTaskSkills: null });
  const answer = HomeDispatchTaskLaunchContextSchema.parse(await (await read({ task: "Keyed", cwd: operatorDir })).json());
  const standing = answer.launch.sections.find((s) => s.id === "standing")!;
  assert.equal(standing.state, "sent");
  assert.equal(standing.text, "Kept under the agent id.");
});

test("a launched task whose session pointer moved on is read through its work-episode binding, not reported as never launched", async () => {
  addTask({ id: "moved-on", title: "Moved on", callSign: "Drifter", status: "done", kind: "ship", sessionId: null as never });
  bindTaskWorkEpisode({
    taskId: "moved-on", episodeId: "ep-1", sessionId: "moved-session", agentSessionId: "moved-agent", branch: null, prUrl: null,
    prHeadSha: null, mergedAt: null, boundAt: 1, updatedAt: 1,
  });
  insertStandingInstructions({ noteKey: "moved-agent", text: "Still here.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/r", matchedKey: null }], createdAt: 1, repoTaskSkills: null });
  const res = await read({ task: "Drifter", cwd: operatorDir });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = HomeDispatchTaskLaunchContextSchema.parse(await res.json());
  assert.equal(answer.launch.sessionId, "moved-session");
  assert.equal(answer.launch.sections.find((s) => s.id === "standing")!.text, "Still here.");
});

test("an exited session that lingers in the registry is read from the stored records, not as live", async () => {
  const worker = liveSession("w-exited");
  addTask({ id: "exited-1", title: "Exited one", callSign: "Ghost", status: "done", kind: "ship", sessionId: worker });
  discovered.pop();
  registry.applyDiscovery(discovered);
  // Departed from discovery: the registry keeps the card, greyed out, until its linger ends.
  assert.equal(registry.getSession(worker)?.state, "exited", "still held by the registry, in the exited state");
  insertStandingInstructions({ noteKey: worker, text: "Kept for the exited worker.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/r", matchedKey: null }], createdAt: 1, repoTaskSkills: null });
  const answer = HomeDispatchTaskLaunchContextSchema.parse(await (await read({ task: "Ghost", cwd: operatorDir })).json());
  assert.equal(answer.liveSession, false);
  assert.match(answer.notice ?? "", /not live/);
  assert.equal(answer.launch.sections.find((s) => s.id === "standing")!.text, "Kept for the exited worker.", "read from the stored record, not the lingering session");
});

test("a live session on a newer conversation is not read as an older task's launch", async () => {
  const worker = liveSession("w-newer");
  addTask({ id: "older-conv", title: "Older conversation", callSign: "Elder", status: "done", kind: "ship", sessionId: null as never });
  // The task launched in agent conversation "conv-old"; the Mission session has since moved to another.
  bindTaskWorkEpisode({
    taskId: "older-conv", episodeId: "ep-old", sessionId: worker, agentSessionId: "conv-old", branch: null, prUrl: null,
    prHeadSha: null, mergedAt: null, boundAt: 1, updatedAt: 1,
  });
  insertStandingInstructions({ noteKey: "conv-old", text: "From the old conversation.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/r", matchedKey: null }], createdAt: 1, repoTaskSkills: null });
  registry.recordStandingInstructions(worker, { text: "From the NEW conversation.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/r", matchedKey: null }] }, { included: [], skipped: [] });
  const answer = HomeDispatchTaskLaunchContextSchema.parse(await (await read({ task: "Elder", cwd: operatorDir })).json());
  assert.equal(answer.liveSession, false, "the live session is another conversation");
  assert.equal(answer.launch.sections.find((s) => s.id === "standing")!.text, "From the old conversation.");
});

test("a credential that does not verify is refused, not read as no credential", async () => {
  const res = await app.request("/dispatch/launch-context?" + new URLSearchParams({ task: "Elder", cwd: operatorDir }).toString(), {
    headers: { ...headers, "x-mission-mcp-caller": "forged.credential" },
  });
  assert.equal(res.status, 403);
  assert.equal((await body(res)).code, "worker_refused");
  assert.match((await body(await app.request("/dispatch/launch-context?" + new URLSearchParams({ task: "Elder", cwd: operatorDir }).toString(), { headers: { ...headers, "x-mission-mcp-caller": "forged.credential" } }))).error, /did not verify/);
});

test("a live session that moved on to another task is not read as the first task's launch", async () => {
  const worker = liveSession("w-moved");
  addTask({ id: "task-a", title: "Task A", callSign: "Alpha", status: "done", kind: "ship", sessionId: null as never });
  bindTaskWorkEpisode({ taskId: "task-a", episodeId: "ep-a", sessionId: worker, agentSessionId: "conv-a", branch: null, prUrl: null, prHeadSha: null, mergedAt: null, boundAt: 1, updatedAt: 1 });
  addTask({ id: "task-b", title: "Task B", callSign: "Bravo", status: "running", kind: "ship", sessionId: worker });
  registry.recordStandingInstructions(worker, { text: "Task B's text.", mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/r", matchedKey: null }] }, { included: [], skipped: [] });
  const a = HomeDispatchTaskLaunchContextSchema.parse(await (await read({ task: "Alpha", cwd: operatorDir })).json());
  assert.equal(a.liveSession, false);
  const standingA = a.launch.sections.find((s) => s.id === "standing")!;
  assert.notEqual(standingA.text, "Task B's text.");
  assert.equal(standingA.state, "degraded", "conversation A kept no snapshot: not kept, not B's");
  const b = HomeDispatchTaskLaunchContextSchema.parse(await (await read({ task: "Bravo", cwd: operatorDir })).json());
  assert.equal(b.liveSession, true);
  assert.equal(b.launch.sections.find((s) => s.id === "standing")!.text, "Task B's text.");
});

// ---- the caller's signed credential ----

const withCredential = (task: string, credential: string) =>
  app.request("/dispatch/launch-context?" + new URLSearchParams({ task, cwd: operatorDir }).toString(), { headers: { ...headers, "x-mission-mcp-caller": credential } });

test("a verified credential bound to a task is refused as a worker, whatever session and cwd the request claims", async () => {
  addTask({ id: "cred-target", title: "Cred target", callSign: "CredTarget", status: "done", kind: "ship", sessionId: "cred-target-s" });
  const taskBound = provisionScoutSubmissionCredential("some-task", operatorDir);
  const res = await withCredential("CredTarget", taskBound);
  assert.equal(res.status, 403);
  const answer = await body(res);
  assert.equal(answer.code, "worker_refused");
  assert.match(answer.error, /bound to a Mission Control task/);
});

test("a verified credential naming a live worker session is refused, and one naming an unknown session reads", async () => {
  addTask({ id: "cred-target-2", title: "Cred target two", callSign: "CredTwo", status: "done", kind: "ship", sessionId: "cred-target-2-s" });
  const worker = liveSession("w-cred");
  addTask({ id: "cred-worker", title: "Cred worker", status: "running", kind: "ship", sessionId: worker });
  const tokenFor = (sessionId: string) => {
    const [path] = provisionSessionScoutCredential({ taskId: null, sessionId, episodeId: "ep-cred", pid: 0, agentSessionId: null, cwd: operatorDir });
    return readFileSync(path!, "utf8").trim();
  };
  const refused = await withCredential("CredTwo", tokenFor(worker));
  assert.equal(refused.status, 403);
  assert.equal((await body(refused)).code, "worker_refused");
  const hand = await withCredential("CredTwo", tokenFor("hand-started-unknown"));
  assert.equal(hand.status, 200, await hand.clone().text());
  assert.equal((await body(hand)).task.id, "cred-target-2");
});

test("a task that recorded its conversation reads that conversation's records, not the session's newer one", async () => {
  addTask({ id: "cleared-1", title: "Cleared once", callSign: "Cleared", status: "done", kind: "ship", sessionId: "cleared-session" });
  bindTaskWorkEpisode({ taskId: "cleared-1", episodeId: "ep-cl", sessionId: "cleared-session", agentSessionId: "conv-first", branch: null, prUrl: null, prHeadSha: null, mergedAt: null, boundAt: 1, updatedAt: 1 });
  // After /clear the session's latest binding, and the records under it, are the newer conversation's.
  recordAgentBinding("cleared-session", "conv-second", 2);
  const snapshot = (noteKey: string, text: string) => insertStandingInstructions({ noteKey, text, mechanism: "claude-append-system-prompt", sources: [{ repoPath: "/r", matchedKey: null }], createdAt: 1, repoTaskSkills: null });
  snapshot("conv-second", "From the second conversation.");
  snapshot("conv-first", "From the first conversation.");
  const answer = HomeDispatchTaskLaunchContextSchema.parse(await (await read({ task: "Cleared", cwd: operatorDir })).json());
  assert.equal(answer.launch.sections.find((s) => s.id === "standing")!.text, "From the first conversation.");
});
