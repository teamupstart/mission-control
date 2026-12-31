import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// A task's call sign (contract C of the voice plan): an optional spoken name on every task-writing
// schema, the dispatch form's, an update's and the MCP tools'. It is annotation, like priority:
// nothing is provisioned from it, so it can be set or taken off while the agent runs, where a
// provisioning field is refused.

const home = tempDir("mission-voice-call-sign-");
process.env.HARNESS_HOME = home;

const {
  DispatchSchema,
  UpdateTaskSchema,
  McpTaskConfigurationSchema,
  McpUpdateTaskSchema,
  isAnnotationOnlyUpdate,
} = await import("../src/shared/protocol.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager, RESIDENT_LAUNCH_TASK_CREATE, TaskKindBacklogError, TaskCallSignReservedError } = await import("../src/server/tasks.ts");
const { closeDb, getTask, upsertTask } = await import("../src/server/db.ts");
const { RESIDENT_CALL_SIGN_REFUSAL } = await import("../src/shared/voice-names.ts");
const { TOUR_DEMO_LABEL } = await import("../src/shared/protocol.ts");
const { heldPracticeCallSign, isReservedCallSign, VOICE_PRACTICE_IDENTITY_REFUSAL, VOICE_PRACTICE_LABEL, VOICE_PRACTICE_RESERVED_CALL_SIGNS, VOICE_PRACTICE_TITLES, reservedCallSignRefusal, voicePracticeIntent } =
  await import("../src/shared/voice-practice.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setVoiceConfig } = await import("../src/server/voice/config.ts");
const { VOICE_WAKE_WORD_FLAG } = await import("../src/shared/voice-wake-word.ts");
const { allocateCallSign } = await import("../src/server/voice/call-sign-allocation.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const dispatch = (over: Record<string, unknown>) => DispatchSchema.safeParse({ repoRoot: "/repo", intent: "fix it", ...over });

test("the dispatch schema takes an optional call sign, trimmed, of 1 to 40 characters", () => {
  assert.equal(dispatch({}).data?.callSign, undefined, "omitted is none");
  assert.equal(dispatch({ callSign: "  Atlas  Prime " }).data?.callSign, "Atlas Prime");
  assert.equal(dispatch({ callSign: "   " }).success, false, "blank is refused: omit it instead");
  assert.equal(dispatch({ callSign: "x".repeat(41) }).success, false);
  assert.equal(dispatch({ callSign: "x".repeat(40) }).success, true);
});

test("an update takes a call sign or null, and a call sign alone is annotation", () => {
  assert.equal(UpdateTaskSchema.parse({ callSign: " Alice " }).callSign, "Alice");
  assert.equal(UpdateTaskSchema.parse({ callSign: null }).callSign, null);
  assert.ok(isAnnotationOnlyUpdate({ callSign: "Alice" }));
  assert.ok(isAnnotationOnlyUpdate({ callSign: null, priority: "high", labels: [] }));
  assert.equal(isAnnotationOnlyUpdate({ callSign: "Alice", title: "Renamed" }), false);
});

test("both MCP task tools accept a call sign, and describe it as a spoken name", () => {
  assert.ok("callSign" in McpTaskConfigurationSchema.shape, "create_task");
  assert.ok("callSign" in McpUpdateTaskSchema.shape, "update_task");
  assert.equal(McpUpdateTaskSchema.parse({ callSign: null }).callSign, null);
  assert.match(McpTaskConfigurationSchema.shape.callSign.description ?? "", /spoken name/);
});

test("a task is created with its call sign, and one may be set or taken off while it runs", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const created = tasks.create({
    repoRoot: "/repo", intent: "fix the parser", title: "Fix the parser", kind: "ship", agent: "claude",
    workflowId: null, backlog: true, callSign: "Alice",
  });
  assert.equal(created.callSign, "Alice");
  assert.equal(getTask(created.id)!.callSign, "Alice", "stored");
  const plain = tasks.create({
    repoRoot: "/repo", intent: "no name", title: "No name", kind: "ship", agent: "claude", workflowId: null, backlog: true,
  });
  assert.equal("callSign" in plain, false, "a task with none carries no key");

  registry.upsertTask({ ...getTask(created.id)!, status: "running", dispatchedAt: 5 });
  const renamed = await tasks.update(created.id, { callSign: "Atlas" });
  assert.equal(renamed.ok, true, renamed.error);
  assert.equal(getTask(created.id)!.callSign, "Atlas");
  assert.equal(registry.getTask(created.id)!.callSign, "Atlas", "the Registry holds the change, and its frame went out");

  const cleared = await tasks.update(created.id, { callSign: null });
  assert.equal(cleared.ok, true, cleared.error);
  assert.equal(getTask(created.id)!.callSign ?? null, null);

  const provisioning = await tasks.update(created.id, { callSign: "Atlas", title: "Renamed" });
  assert.equal(provisioning.ok, false, "a title still cannot change once the task has left the backlog");
  assert.match(provisioning.error ?? "", /not in the backlog/);
});

test("an edit that does not name the call sign leaves it alone", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  registry.upsertTask(mkTask({ id: "t-keep", callSign: "Alice", status: "backlog" }));
  const result = await tasks.update("t-keep", { priority: "high" });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.task?.callSign, "Alice");
});

test("a resident's task takes no call sign: it is addressed by its profile's names", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  registry.upsertTask(mkTask({ id: "t-resident", kind: "resident", status: "running", dispatchedAt: 5 }));
  const named = await tasks.update("t-resident", { callSign: "Will" });
  assert.equal(named.ok, false, "the roster would leave it out while the card printed it");
  assert.equal(named.error, RESIDENT_CALL_SIGN_REFUSAL);
  assert.equal(getTask("t-resident")?.callSign ?? null, null, "nothing was stored");
  assert.equal((await tasks.update("t-resident", { callSign: "Will", priority: "high" })).ok, false, "not even beside other annotation");
  const cleared = await tasks.update("t-resident", { callSign: null });
  assert.equal(cleared.ok, true, cleared.error);
  const priority = await tasks.update("t-resident", { priority: "high" });
  assert.equal(priority.ok, true, priority.error);
});

test("nor can a resident's task be created with one, by any creator", () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const input = {
    repoRoot: "/repo", intent: "watch the release", title: "Release Captain", kind: "resident" as const,
    agent: "claude" as const, workflowId: null, backlog: false, callSign: "Will",
  };
  assert.throws(
    () => tasks.create(input, { id: "t-resident-new", resident: { runId: "run-1" } }, RESIDENT_LAUNCH_TASK_CREATE),
    (error) => error instanceof TaskKindBacklogError && error.message === RESIDENT_CALL_SIGN_REFUSAL,
    "the resident launch is the one creator of a resident's task, and it is refused one",
  );
  assert.equal(registry.getTask("t-resident-new"), undefined, "nothing was stored");
  // The dispatch route's and MCP's schemas refuse a resident kind before create is reached.
  assert.deepEqual(dispatch({ kind: "resident", callSign: "Will" }).error?.issues.map((issue) => issue.path), [["kind"]]);
  assert.deepEqual(McpTaskConfigurationSchema.safeParse({ kind: "resident", callSign: "Will" }).error?.issues.map((issue) => issue.path), [["kind"]]);
});

// ---- voice practice call signs ----

const ordinary = (callSign: string) => ({
  repoRoot: "/repo", intent: "fix the parser", title: "Fix the parser", kind: "ship" as const, agent: "claude" as const,
  workflowId: null, backlog: true, callSign,
});

test("every voice practice call sign is refused to a task that is not a practice agent, by any creator", () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  for (const name of VOICE_PRACTICE_RESERVED_CALL_SIGNS) {
    for (const spelled of [name, name.toLowerCase(), ` ${name.toUpperCase()} `]) {
      assert.throws(
        () => tasks.create(ordinary(spelled)),
        (error) => error instanceof TaskCallSignReservedError && error.message === reservedCallSignRefusal(spelled),
        `${JSON.stringify(spelled)} is refused`,
      );
    }
  }
  assert.equal(registry.listTasks().some((task) => task.title === "Fix the parser" && task.callSign), false, "nothing was stored");
  assert.equal(reservedCallSignRefusal(" Echo "), "Echo is reserved for the voice practice agents, so no other agent can take it. Choose another call sign.");
  // A name that only contains one, or a namesake that merely sounds alike, is the operator's to use.
  assert.equal(tasks.create(ordinary("Echo Base")).callSign, "Echo Base");
});

test("only the practice start may write the practice identity, so copying it does not claim Echo", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const forged = {
    repoRoot: "/repo", title: VOICE_PRACTICE_TITLES.agent, intent: voicePracticeIntent("agent", "Echo"), kind: "ship" as const, agent: "claude" as const,
    workflowId: null, backlog: true, labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL],
  };
  // Any ordinary creator copying the labels, title and intent is refused, with or without the name.
  for (const input of [{ ...forged, callSign: "Echo" }, forged]) {
    assert.throws(
      () => tasks.create(input),
      (error) => error instanceof TaskCallSignReservedError && error.message === VOICE_PRACTICE_IDENTITY_REFUSAL,
    );
  }
  // Judged on what would be stored: a padded title is trimmed into the identity, so it is refused too.
  for (const title of [` ${VOICE_PRACTICE_TITLES.agent} `, `${VOICE_PRACTICE_TITLES.agent}\n`]) {
    assert.throws(
      () => tasks.create({ ...forged, title }),
      (error) => error instanceof TaskCallSignReservedError && error.message === VOICE_PRACTICE_IDENTITY_REFUSAL,
      JSON.stringify(title),
    );
  }
  assert.equal(registry.listTasks().some((task) => task.title === VOICE_PRACTICE_TITLES.agent), false, "nothing was stored");

  // Nor can an edit turn ordinary work, or a task holding Echo from before, into a practice agent.
  registry.upsertTask(mkTask({ id: "t-old-echo", title: "Old Echo", callSign: "Echo", status: "backlog" }));
  const edited = await tasks.update("t-old-echo", { labels: forged.labels, title: forged.title, intent: forged.intent });
  assert.deepEqual(edited, { ok: false, error: VOICE_PRACTICE_IDENTITY_REFUSAL });
  const padded = await tasks.update("t-old-echo", { labels: forged.labels, title: `  ${forged.title}  `, intent: forged.intent });
  assert.deepEqual(padded, { ok: false, error: VOICE_PRACTICE_IDENTITY_REFUSAL }, "a padded title is trimmed before it is judged");
  assert.equal(heldPracticeCallSign(registry.getTask("t-old-echo")!), "Echo", "still ordinary work that does not answer to Echo");
  registry.upsertTask(mkTask({ id: "t-plain", title: "Plain", labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], status: "backlog" }));
  const relabelled = await tasks.update("t-plain", { callSign: "Echo" });
  assert.deepEqual(relabelled, { ok: false, error: reservedCallSignRefusal("Echo") }, "the label alone is not the identity");

  // The practice start's own creator takes the identity and its name; it refuses anything else.
  const practice = tasks.createVoicePracticeAgent({ ...forged, callSign: "Echo" });
  assert.equal(practice.callSign, "Echo");
  assert.equal(heldPracticeCallSign(practice), null, "it answers to Echo");
  assert.throws(() => tasks.createVoicePracticeAgent(ordinary("Echo")), /does not carry the voice practice identity/);
});

test("an edit cannot give a task a practice call sign, but one held from before the names were kept survives other edits", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  registry.upsertTask(mkTask({ id: "t-named", callSign: "Marlowe", status: "running", dispatchedAt: 5 }));
  const refused = await tasks.update("t-named", { callSign: "Nova" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, reservedCallSignRefusal("Nova"));
  assert.equal(registry.getTask("t-named")!.callSign, "Marlowe", "the name is unchanged");

  // Named Echo before Echo was kept for practice: never renamed by Mission Control.
  registry.upsertTask(mkTask({ id: "t-legacy", callSign: "Echo", status: "backlog" }));
  const resaved = await tasks.update("t-legacy", { callSign: "echo", priority: "high" });
  assert.equal(resaved.ok, true, "the editor re-sends the name it read back: that is not giving it one");
  assert.equal((await tasks.update("t-legacy", { priority: "low" })).ok, true);
  assert.equal((await tasks.update("t-legacy", { callSign: "Nova" })).ok, false, "nor may it move to the other practice name");
  const renamed = await tasks.update("t-legacy", { callSign: "Marlowe" });
  assert.equal(renamed.ok, true, renamed.error);
  assert.equal((await tasks.update("t-legacy", { callSign: "Echo" })).ok, false, "once given up, it cannot be taken back");
});

test("Inbox is refused on task creation and on the call-sign patch route", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  assert.throws(() => tasks.create(ordinary(" INBOX ")), (error) => error instanceof TaskCallSignReservedError &&
    error.message === "INBOX is reserved for the voice command that opens the Inbox. Choose another call sign.");
  registry.upsertTask(mkTask({ id: "t-named", callSign: "Marlowe", status: "running", dispatchedAt: 5 }));
  const app = buildApp({ registry, tasks, reviews: {} as never, queues: {} as never });
  const response = await app.request("/api/tasks/t-named/update", {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ callSign: " InBox " }),
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, error: "InBox is reserved for the voice command that opens the Inbox. Choose another call sign." });
  assert.equal(registry.getTask("t-named")?.callSign, "Marlowe");
});

test("an unrelated task edit preserves a legacy Inbox call sign", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const legacy = mkTask({ id: "t-legacy-inbox", status: "backlog", callSign: "Inbox" });
  upsertTask(legacy);
  registry.upsertTask(legacy);
  const saved = await tasks.update(legacy.id, { priority: "high", callSign: legacy.callSign });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(getTask(legacy.id)?.priority, "high");
  assert.equal(getTask(legacy.id)?.callSign, "Inbox");
});

test("the dispatch route answers 400 with the reason, and creates nothing", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, tasks, reviews: {} as never, queues: {} as never });
  const repo = join(home, "repo");
  execFileSync("git", ["init", "-q", repo]);
  const response = await app.request("/api/tasks", {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ repoRoot: repo, intent: "fix it", kind: "ship", agent: "claude", workflowId: null, backlog: true, callSign: "Echo" }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: reservedCallSignRefusal("Echo") });
  assert.equal(registry.listTasks().some((task) => task.intent === "fix it"), false);
});

test("New call sign renames only a holder of a practice name, and only when asked", async (t) => {
  t.mock.method(console, "info", () => {});
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  tasks.useCallSignAllocation((task) => allocateCallSign(task, [], registry.listTasks()));
  const app = buildApp({ registry, tasks, reviews: {} as never, queues: {} as never });
  registry.upsertTask(mkTask({ id: "t-holder", title: "Fix the parser", callSign: "Echo", status: "running", dispatchedAt: 5, sessionId: "s-holder" }));
  registry.upsertTask(mkTask({ id: "t-plain", title: "Plain", callSign: "Marlowe", status: "running", dispatchedAt: 5 }));
  const replace = (id: string) => app.request(`/api/tasks/${id}/call-sign/replace`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317" },
  });

  assert.equal(registry.getTask("t-holder")!.callSign, "Echo", "nothing renamed it on its own");
  const response = await replace("t-holder");
  assert.equal(response.status, 200);
  const body = await response.json() as { ok: boolean; from: string; callSign: string | null };
  assert.equal(body.ok, true);
  assert.equal(body.from, "Echo");
  assert.ok(body.callSign && !isReservedCallSign(body.callSign) && body.callSign !== "Marlowe", `took ${body.callSign}`);
  assert.equal(registry.getTask("t-holder")!.callSign, body.callSign);
  assert.equal(registry.getTask("t-holder")!.status, "running", "the work itself is untouched");

  const again = await replace("t-holder");
  assert.equal(again.status, 409, "a second press finds no practice name to give up");
  assert.deepEqual(await again.json(), { ok: false, error: "Fix the parser does not hold a voice practice call sign." });
  assert.equal((await replace("t-plain")).status, 409);
  assert.equal(registry.getTask("t-plain")!.callSign, "Marlowe");
  assert.equal((await replace("t-missing")).status, 404);
});

const WAKE_REFUSAL = (name: string) =>
  `“${name}” sounds the same as the wake word “Houston”. Choose another call sign, or change the wake word in Settings > Voice > Listening.`;
const wakeWord = (enabled: boolean, wakeWordRequired: boolean) => {
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled }).ok);
  setVoiceConfig({ wakeWord: "Houston", wakeWordRequired });
};

test("a new call sign that sounds like the required wake word is refused, by create, edit and the route", async (t) => {
  t.after(() => wakeWord(false, false));
  wakeWord(true, true);
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  for (const name of ["Houston", "hueston", "Houston Two"]) {
    assert.throws(() => tasks.create(ordinary(name)), (error) => error instanceof TaskCallSignReservedError && error.message === WAKE_REFUSAL(name));
  }
  registry.upsertTask(mkTask({ id: "t-wake", callSign: "Marlowe", status: "running", dispatchedAt: 5 }));
  const app = buildApp({ registry, tasks, reviews: {} as never, queues: {} as never });
  const response = await app.request("/api/tasks/t-wake/update", {
    method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json" }, body: JSON.stringify({ callSign: "Houston" }),
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, error: WAKE_REFUSAL("Houston") });
  assert.equal(registry.getTask("t-wake")!.callSign, "Marlowe");
  assert.equal((await tasks.update("t-wake", { callSign: "Juniper" })).ok, true);
});

test("a task that already sounds like the wake word still saves an unrelated edit", async (t) => {
  t.after(() => wakeWord(false, false));
  wakeWord(true, true);
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  registry.upsertTask(mkTask({ id: "t-held", callSign: "Houston", status: "backlog" }));
  const saved = await tasks.update("t-held", { callSign: "Houston", priority: "high" });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(registry.getTask("t-held")!.callSign, "Houston");
});

test("with the flag or the switch off no call sign is refused for the wake word", (t) => {
  t.after(() => wakeWord(false, false));
  for (const [flag, required] of [[false, true], [true, false]] as const) {
    wakeWord(flag, required);
    assert.equal(new TaskManager(new Registry()).create(ordinary("Houston")).callSign, "Houston", `flag ${flag}, switch ${required}`);
  }
});
