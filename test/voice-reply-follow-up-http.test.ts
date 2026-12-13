import { after, test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ServerEvent, Task } from "../src/shared/types.ts";
import type { VoiceReplyItem } from "../src/shared/voice-replies.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { QueueManager } from "../src/server/queue.ts";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// `POST /api/voice/replies/:id/follow-up` (`voice-inbox-replies`, Phase 4): Start a follow-up task
// from a voice Reply whose standard session has ended, on the follow-up state machine reports
// share (`src/server/follow-ups.ts`), through the real task manager and the same port the report
// route uses. A Reply is seeded as `ReplyManager` files one, so these tests exercise the follow-up,
// not filing. One task per Reply however often the route is called; only a dispatch that succeeds
// handles the Reply; a failed one leaves it listed and naming its task, so Retry dispatches that
// task; the Reply follows its task, back to the inbox when it is cancelled, but only inside its cap.

const home = tempDir("mission-reply-follow-up-");
process.env.MISSION_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ReplyManager } = await import("../src/server/voice-replies.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { REPLY_DAY_MS } = await import("../src/shared/voice-replies.ts");

setWorkflowPolicy({ kindWorkflowDefaults: { ship: null, bugfix: null, scout: null, document: null } });
const FLAGS = ["voice", "voice-spoken-replies", "voice-inbox-replies"] as const;
const setFlags = (enabled: boolean) => { for (const id of FLAGS) applyFeatureFlagIntent({ kind: "flag", id, enabled }); };
setFlags(true);
after(() => setFlags(false));
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

let serial = 0;

function mkRepo(): string {
  const repo = join(home, `repo-${++serial}`);
  seedGitRepo(repo, { branch: "main", files: { "f.txt": "x\n" }, message: "first" });
  return realpathSync(repo);
}

const NEVER = { set: () => 0, clear: () => {} };

function setup() {
  openDb().exec("DELETE FROM voice_replies");
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const dispatched: string[] = [];
  (tasks as unknown as { dispatcher: { dispatch(id: string): Promise<void> } }).dispatcher = {
    dispatch: async (id: string) => { dispatched.push(id); },
  };
  let failDispatch: string | null = null;
  const realDispatch = tasks.dispatch.bind(tasks);
  tasks.dispatch = (async (id, options) => (failDispatch ? { ok: false, error: failDispatch } : realDispatch(id, options))) as typeof tasks.dispatch;
  const clock = { now: Date.now() };
  // The hourly sweep never fires here: a Reply past its cap is still present, as it is until the next sweep.
  const options = { now: () => clock.now, timers: NEVER };
  let replies = new ReplyManager(registry, options);
  after(() => replies.stop());
  const events: ServerEvent[] = [];
  after(registry.subscribe(event => events.push(event)));
  const app = buildApp({ registry, reviews: {} as unknown as ReviewManager, tasks, queues: {} as unknown as QueueManager, replies });
  const followUp = async (id: string, text?: string, headers: Record<string, string> = {}) => {
    const res = await app.request(`/api/voice/replies/${encodeURIComponent(id)}/follow-up`, {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...headers },
      body: JSON.stringify(text === undefined ? {} : { text }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return {
    registry, tasks, dispatched, events, clock, followUp,
    replies: () => replies,
    /** A daemon restart: the manager stops, then a new one reads the table. */
    restart: () => { replies.stop(); replies = new ReplyManager(registry, options); return replies; },
    failDispatches: (error: string | null) => { failDispatch = error; },
    followUpTasks: (repo: string) => registry.listTasks().filter(task => task.repoRoot === repo && task.title.startsWith("Follow up:")),
  };
}

interface Seed { sessionId?: string; repository?: string | null; residentProfileId?: string | null; taskId?: string | null; filedAt?: number }

/** A filed Reply from a session that is not in the registry: it has ended, so only the Reply records its repository. */
function seed(f: ReturnType<typeof setup>, over: Seed = {}): string {
  const id = `reply-${++serial}`;
  const sessionId = over.sessionId ?? `sdk:gone-${serial}`;
  const at = over.filedAt ?? f.clock.now;
  openDb().prepare(`INSERT INTO voice_replies (request_id, session_id, speaker_key, voice_id, author_name, author_resident_profile_id,
    task_id, repository, channel, written_text, takeaway, state, staged_at, confirmed_at, filed_at)
    VALUES (?, ?, ?, 'supertonic-3/F1', 'Finch', ?, ?, ?, 'voice', ?, 'CI passed.', 'filed', ?, ?, ?)`)
    .run(id, sessionId, "session:" + sessionId, over.residentProfileId ?? null, over.taskId ?? null,
      over.repository === undefined ? null : over.repository, "CI passed on the branch.\n\nThe flaky shard was the clock.", at, at, at);
  return id;
}

function row(id: string) {
  const found = openDb().prepare("SELECT state, handled_by, follow_up_task_id FROM voice_replies WHERE request_id = ?").get(id) as
    { state: string; handled_by: string | null; follow_up_task_id: string | null } | undefined;
  return found && { ...found };
}
const listed = (f: ReturnType<typeof setup>) => f.replies().list().map(reply => reply.id);

test("a follow-up from a Reply after its session ended is one new task in the recorded repository, and handles the Reply", async () => {
  const f = setup();
  const repo = mkRepo();
  f.registry.upsertTask(mkTask({ id: `orig-${serial}`, kind: "bugfix", agent: "claude", repoRoot: repo, status: "done" }));
  const id = seed(f, { repository: repo, taskId: `orig-${serial}` });
  assert.deepEqual(listed(f), [id]);

  const started = await f.followUp(id, "Pin the clock in the retry loop.");
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const task = f.registry.getTask(String(started.body.taskId))!;
  assert.equal(task.repoRoot, repo);
  assert.equal(task.kind, "bugfix", "the Reply's own task's kind");
  assert.equal(task.title, "Follow up: CI passed on the branch.");
  assert.ok(task.intent.startsWith("Pin the clock in the retry loop.\n"), "the operator's words lead");
  assert.match(task.intent, /CI passed on the branch\.\n\nThe flaky shard was the clock\./, "then the written reply");
  assert.deepEqual(f.dispatched, [task.id]);
  assert.deepEqual(row(id), { state: "handled", handled_by: "follow-up", follow_up_task_id: task.id });
  assert.deepEqual(listed(f), []);
  assert.ok(f.events.some(event => event.type === "voice_reply_remove" && event.id === id), "every window drops the row");

  // Called again, as a report's is, it answers with that task and creates and dispatches nothing.
  const again = await f.followUp(id, "And again");
  assert.equal(again.status, 200);
  assert.equal(again.body.taskId, task.id);
  assert.equal(f.followUpTasks(repo).length, 1);
  assert.deepEqual(f.dispatched, [task.id]);
});

test("a failed dispatch leaves one task and the Reply listed naming it; a wordless Retry dispatches that task", async () => {
  const f = setup();
  const repo = mkRepo();
  const id = seed(f, { repository: repo });
  f.failDispatches("the fleet is paused");
  const failed = await f.followUp(id, "Look into it");
  assert.equal(failed.status, 409);
  assert.equal(failed.body.error, "the fleet is paused");
  const taskId = String(failed.body.taskId);
  assert.equal((failed.body.reply as VoiceReplyItem).followUpTaskId, taskId, "the card draws Retry");
  assert.deepEqual(listed(f), [id]);
  const published = f.events.filter((event): event is Extract<ServerEvent, { type: "voice_reply_upsert" }> => event.type === "voice_reply_upsert").at(-1);
  assert.equal(published?.reply.followUpTaskId, taskId, "every window learns the task once the dispatch settled");

  assert.equal((await f.followUp(id)).status, 409, "a retry that fails again creates nothing");
  assert.equal(f.followUpTasks(repo).length, 1);
  f.failDispatches(null);
  const retried = await f.followUp(id);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.taskId, taskId, "the same task");
  assert.deepEqual(f.dispatched, [taskId]);
  assert.equal(f.followUpTasks(repo).length, 1);
  assert.equal(row(id)?.handled_by, "follow-up");
});

test("two follow-ups at the same moment create one task", async () => {
  const f = setup();
  const repo = mkRepo();
  const id = seed(f, { repository: repo });
  const [a, b] = await Promise.all([f.followUp(id, "one"), f.followUp(id, "two")]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(a.body.taskId, b.body.taskId);
  assert.equal(f.followUpTasks(repo).length, 1);
  assert.equal(f.dispatched.length, 1);
});

test("a follow-up is refused without words, while the session runs, with no repository, for a resident, and for a handled Reply", async () => {
  const f = setup();
  const repo = mkRepo();
  assert.match(String((await f.followUp(seed(f, { repository: repo }), "  ")).body.error), /Write what the follow-up task should do/);

  f.registry.registerSdkSession({ id: "sdk:live-finch", agent: "claude", name: "Finch", cwd: repo, agentSessionId: "live-finch" });
  const live = await f.followUp(seed(f, { sessionId: "sdk:live-finch", repository: repo }), "Go");
  assert.equal(live.status, 409);
  assert.equal(live.body.error, "Finch is still running: reply to it instead of starting a follow-up task.");

  const bare = await f.followUp(seed(f, { repository: null }), "Go");
  assert.equal(bare.status, 409);
  assert.match(String(bare.body.error), /recorded no repository/);

  const resident = await f.followUp(seed(f, { repository: repo, residentProfileId: "watcher" }), "Go");
  assert.equal(resident.status, 409);
  assert.equal(resident.body.error, "Finch is a resident: launch it again from the Residents drawer and reply to it there.");

  const read = seed(f, { repository: repo });
  f.replies().markRead(read);
  assert.equal((await f.followUp(read, "Go")).status, 409);
  assert.equal((await f.followUp("no-such-reply", "Go")).status, 404);
  assert.equal(f.followUpTasks(repo).length, 0, "nothing was filed");
});

test("the route acts only for the operator, reads its body strictly, and answers 404 while the feature is off", async t => {
  const f = setup();
  const repo = mkRepo();
  const id = seed(f, { repository: repo });
  assert.equal((await f.followUp(id, "Go", { "x-harness-token": "agent" })).status, 403);
  assert.equal((await f.followUp(id, "Go", { "x-mission-operation-actor": "foreman" })).status, 403);
  assert.equal((await f.followUp(id, "Go", { origin: "https://evil.example" })).status, 403);
  const app = buildApp({ registry: f.registry, reviews: {} as unknown as ReviewManager, tasks: f.tasks, queues: {} as unknown as QueueManager, replies: f.replies() });
  const raw = await app.request(`/api/voice/replies/${id}/follow-up`, { method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json" }, body: "Go" });
  assert.equal(raw.status, 400);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true }));
  assert.equal((await f.followUp(id, "Go")).status, 404);
  assert.equal(f.followUpTasks(repo).length, 0);
});

test("a cancelled follow-up reopens its Reply with the box back, and a deleted task that never started is forgotten", async () => {
  const f = setup();
  const repo = mkRepo();
  const id = seed(f, { repository: repo });
  const started = await f.followUp(id, "Go");
  const taskId = String(started.body.taskId);
  assert.equal(row(id)?.state, "handled");
  f.registry.upsertTask({ ...f.registry.getTask(taskId)!, status: "cancelled" });
  assert.deepEqual(row(id), { state: "filed", handled_by: null, follow_up_task_id: null }, "back in the inbox, naming no task");
  assert.equal(f.replies().get(id)?.followUpTaskId, null, "the card offers the instructions box, not Retry");

  // Created, its dispatch failed, then deleted: never started, so the Reply forgets it.
  f.failDispatches("held");
  const held = await f.followUp(id, "Again");
  const heldTask = String(held.body.taskId);
  assert.equal(f.replies().get(id)?.followUpTaskId, heldTask);
  f.registry.removeTask(heldTask);
  assert.deepEqual(row(id), { state: "filed", handled_by: null, follow_up_task_id: null });

  // A dispatched follow-up later deleted did its work: the Reply stays handled.
  f.failDispatches(null);
  const done = await f.followUp(id, "Once more");
  f.registry.removeTask(String(done.body.taskId));
  assert.equal(row(id)?.handled_by, "follow-up");
});

test("a launch that fails with no session reopens the Reply naming its task, so Retry relaunches it", async () => {
  const f = setup();
  const repo = mkRepo();
  const id = seed(f, { repository: repo });
  const started = await f.followUp(id, "Go");
  const task = f.registry.getTask(String(started.body.taskId))!;
  const failed: Task = { ...task, status: "failed", sessionId: null,
    launchFailure: { at: f.clock.now + 1, phase: "launch", dismissedAt: null, reportTaskId: null, residentProfileId: null, sessionKept: false } as Task["launchFailure"] };
  f.registry.upsertTask(failed);
  assert.deepEqual(row(id), { state: "filed", handled_by: null, follow_up_task_id: task.id });
  assert.equal(f.replies().get(id)?.followUpTaskId, task.id, "Retry");
});

test("past its cap a cancelled follow-up leaves the Reply handled: the sweep deletes it, and the task outlives it", async () => {
  const f = setup();
  const repo = mkRepo();
  const id = seed(f, { repository: repo });
  const started = await f.followUp(id, "Go");
  const taskId = String(started.body.taskId);
  f.clock.now += 8 * REPLY_DAY_MS;
  f.registry.upsertTask({ ...f.registry.getTask(taskId)!, status: "cancelled" });
  assert.deepEqual(row(id), { state: "handled", handled_by: "follow-up", follow_up_task_id: null }, "not back in the inbox");
  assert.deepEqual(listed(f), []);
  f.replies().sweep();
  assert.equal(row(id), undefined, "deleted at its cap");
  assert.ok(f.registry.getTask(taskId), "the task is not the Reply's to delete");
});

test("after a restart a recorded follow-up is found again by id: one cancelled while the daemon was down reopens its Reply", async () => {
  const f = setup();
  const repo = mkRepo();
  const id = seed(f, { repository: repo });
  const started = await f.followUp(id, "Go");
  const taskId = String(started.body.taskId);
  f.replies().stop();
  // Changed while no Replies owner was watching.
  f.registry.upsertTask({ ...f.registry.getTask(taskId)!, status: "cancelled" });
  assert.equal(row(id)?.state, "handled");
  f.restart();
  assert.deepEqual(row(id), { state: "filed", handled_by: null, follow_up_task_id: null });

  // A held follow-up survives a restart naming its task, and Retry dispatches that same task.
  f.failDispatches("held");
  const held = String((await f.followUp(id, "Again")).body.taskId);
  f.restart();
  assert.equal(f.replies().get(id)?.followUpTaskId, held);
  f.failDispatches(null);
  const retried = await f.followUp(id);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.taskId, held);
});
