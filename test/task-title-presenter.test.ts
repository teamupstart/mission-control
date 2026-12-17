import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkSession, mkTask } from "./helpers/session-fixture.ts";
import type { MissionReport, ReviewItem, ServerEvent, SessionBlocker, TranscriptMessage } from "../src/shared/types.ts";
import type { PipelineCommission } from "../src/shared/pipeline.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import { tempDir } from "./temp-root.mjs";

// Throwaway state dir, set before anything opens the DB - see tasks-db.test.ts.
const home = tempDir("mission-task-title-presenter-");
process.env.MISSION_HOME = home;
const { closeDb, deleteTask, getTaskTitles, openDb, upsertTask } = await import("../src/server/db.ts");
const { TaskTitlePresenter, distinctLabels, taskTitlePresenter } = await import("../src/server/task-titles.ts");
const { streamRegistryEvents } = await import("../src/server/sse.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { buildReport, renderReportMarkdown } = await import("../src/server/report.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

// What an agent writes reaches the browser with every task id shown as the task's title -
// one the registry holds live, and one finished long enough ago to live only in the durable
// table. What is stored, and what agents and Foreman read, keeps the agent's own words.

const LIVE = "11111111-1111-4111-8111-111111111111";
const ARCHIVED = "22222222-2222-4222-8222-222222222222";
const STRANGER = "33333333-3333-4333-8333-333333333333";
const TWIN = "44444444-4444-4444-8444-444444444444";
upsertTask(mkTask({ id: ARCHIVED, title: "Retire the old table", status: "done" }));
// Two live tasks that share a title, which is allowed: titles are not unique.
const live = { getTask: (id: string) => (id === LIVE || id === TWIN ? { title: "Add the schema" } : undefined) };
const presenter = () => new TaskTitlePresenter(live);

const blocker = (over: Partial<SessionBlocker> = {}): SessionBlocker => ({
  id: "b1", kind: "dependency", reason: "nothing", waitingOn: "nothing", resumeWhen: "later",
  details: null, referenceUrl: null, startedAt: 1, updatedAt: 1, checkedAt: null, reply: null,
  ...over,
} as SessionBlocker);

const review = (over: Partial<ReviewItem> = {}): ReviewItem => ({
  id: "r1", sessionId: "s1", kind: "input", title: "Question", body: "", status: "pending",
  response: null, createdAt: 1, resolvedAt: null, ...over,
} as ReviewItem);

test("text names live and archived tasks and leaves every other id-shaped token as written", () => {
  assert.equal(
    presenter().text(`After ${LIVE} and ${ARCHIVED}, not ${STRANGER}.`),
    `After "Add the schema" and "Retire the old table", not ${STRANGER}.`,
  );
  assert.equal(presenter().text("no ids"), "no ids");
  assert.equal(
    presenter().text(`Capitalised: ${LIVE.toUpperCase()} and ${ARCHIVED.toUpperCase()}.`),
    `Capitalised: "Add the schema" and "Retire the old table".`,
    "a live and an archived task are both found by their stored lowercase id",
  );
});

test("a saved-title read that fails costs only the archived titles, never the frame, and is retried", (t) => {
  t.mock.method(console, "warn", () => {});
  let failing = true;
  let reads = 0;
  const flaky = new TaskTitlePresenter(live, (ids) => {
    reads += 1;
    if (failing) throw new Error("SQLITE_BUSY: database is locked");
    return new Map(ids.filter((id) => id === ARCHIVED).map((id) => [id, "Retire the old table"]));
  });
  const text = `${LIVE} replaces ${ARCHIVED}.`;
  assert.equal(flaky.text(text), `"Add the schema" replaces ${ARCHIVED}.`, "live tasks are still named");
  const session = mkSession({ activity: text });
  assert.equal(
    flaky.event({ type: "session_upsert", session }).type,
    "session_upsert",
    "an event frame is still produced while the database cannot be read",
  );
  failing = false;
  assert.equal(
    flaky.text(text),
    `"Add the schema" replaces "Retire the old table".`,
    "a failed read cached nothing, so the next one names the archived task",
  );
  assert.equal(reads, 3);
});

test("unchanged prose skips scanning and rendering while still picking up live title changes", (t) => {
  let title = "First title";
  const show = new TaskTitlePresenter({ getTask: () => ({ title }) });
  const match = t.mock.method(String.prototype, "match");
  const replace = t.mock.method(String.prototype, "replace");
  const input = `Waiting for ${LIVE}.`;
  assert.equal(show.text(input), 'Waiting for "First title".');
  assert.equal(show.text(input), 'Waiting for "First title".');
  title = "New title";
  assert.equal(show.text(input), 'Waiting for "New title".');
  assert.equal(match.mock.calls.filter((call) => call.this === input).length, 1);
  assert.equal(replace.mock.calls.filter((call) => call.this === input).length, 2);
});

test("the prose cache bounds entry count and both input and rendered lengths", (t) => {
  const show = new TaskTitlePresenter({ getTask: () => ({ title: "x".repeat(35) }) });
  const match = t.mock.method(String.prototype, "match");
  const scans = (input: string) => match.mock.calls.filter((call) => call.this === input).length;
  const atLimit = "a".repeat(4096);
  const overLimit = atLimit + "a";
  const expanded = LIVE.padEnd(4096);
  for (const input of [atLimit, overLimit, expanded]) {
    const output = show.text(input);
    assert.equal(show.text(input), output);
  }
  assert.equal(scans(atLimit), 1);
  assert.equal(scans(overLimit), 2);
  assert.equal(show.text(expanded).length, 4097);
  assert.equal(scans(expanded), 3);

  const retained = "retained prose";
  show.text(retained);
  for (let i = 0; i < 1022; i++) show.text(`Filler ${i}`);
  show.text(atLimit);
  assert.equal(scans(atLimit), 1, "the oldest entry still hits at capacity");
  show.text("one more entry");
  show.text(retained);
  assert.equal(scans(retained), 1);
  show.text(atLimit);
  assert.equal(scans(atLimit), 2, "the oldest entry is evicted");
});

function observeTitleQueries(t: TestContext, db: ReturnType<typeof openDb>) {
  const prepare = db.prepare.bind(db);
  const lookups: unknown[][] = [];
  const prepares = t.mock.method(db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    if (/SELECT id, title FROM tasks/i.test(sql)) {
      const all = statement.all.bind(statement);
      t.mock.method(statement, "all", (...args: Parameters<typeof all>) => {
        lookups.push(args);
        return all(...args);
      });
    }
    return statement;
  });
  return { lookups, prepares };
}

test("durable task lookups reuse one statement and refresh cached titles and misses after writes", (t) => {
  const id = "55555555-5555-4555-8555-555555555555";
  const task = mkTask({ id, title: "Finished task", status: "done" });
  const show = presenter();
  closeDb();
  const db = openDb();
  const { lookups, prepares } = observeTitleQueries(t, db);

  assert.equal(show.text(`${id} and ${STRANGER}`), `${id} and ${STRANGER}`);
  upsertTask(task);
  assert.equal(show.text(id), '"Finished task"');
  assert.equal(show.text(`See ${id}`), 'See "Finished task"');
  assert.equal(lookups.length, 2, "one missing lookup and one read after creation");
  upsertTask({ ...task, title: "Renamed task" });
  assert.equal(show.text(id), '"Renamed task"');
  assert.equal(show.text(`See ${id}`), 'See "Renamed task"');
  assert.equal(lookups.length, 3, "the renamed task is read once");

  const readsBeforeBatch = lookups.length;
  const batch = getTaskTitles([id, STRANGER, ARCHIVED]);
  assert.deepEqual(batch, new Map([[id, "Renamed task"], [ARCHIVED, "Retire the old table"]]));
  assert.equal(batch.has(STRANGER), false);
  assert.deepEqual(lookups.slice(readsBeforeBatch), [[JSON.stringify([ARCHIVED])]],
    "SQLite receives only the uncached ID");

  const readsBeforeTransaction = lookups.length;
  db.exec("BEGIN");
  try {
    assert.equal(show.text(id), '"Renamed task"');
    assert.deepEqual(lookups.slice(readsBeforeTransaction), [[JSON.stringify([id])]],
      "a transaction reads SQLite even while the title is cached");
    upsertTask({ ...task, title: "Uncommitted title" });
    assert.equal(show.text(id), '"Uncommitted title"');
  } finally {
    db.exec("ROLLBACK");
  }
  assert.equal(show.text(id), '"Renamed task"', "the cache cannot retain a rolled back title");

  const readsBeforeCommit = lookups.length;
  db.exec("BEGIN");
  try {
    upsertTask({ ...task, title: "Caller-committed title" });
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
  assert.equal(show.text(id), '"Caller-committed title"');
  assert.deepEqual(lookups.slice(readsBeforeCommit), [[JSON.stringify([id])]],
    "the committed edit invalidates the warmed title");

  const readsBeforeDelete = lookups.length;
  deleteTask(id);
  assert.equal(show.text(id), id);
  assert.equal(show.text(id), id);
  assert.equal(lookups.length, readsBeforeDelete + 1, "the deleted task is read once");
  assert.equal(prepares.mock.calls.filter((call) => /SELECT id, title FROM tasks/i.test(call.arguments[0])).length, 1);
});

test("a burst of task title misses evicts old misses without evicting a warmed title", (t) => {
  closeDb();
  const { lookups } = observeTitleQueries(t, openDb());
  const misses = Array.from({ length: 4096 }, (_, i) =>
    `99999999-9999-4999-8999-${i.toString(16).padStart(12, "0")}`);
  const title = "Retire the old table";

  assert.equal(getTaskTitles([ARCHIVED]).get(ARCHIVED), title);
  assert.equal(getTaskTitles(misses).size, 0);
  assert.equal(getTaskTitles([ARCHIVED, misses[0]!]).get(ARCHIVED), title);
  assert.equal(lookups.length, 2, "the warmed title and miss both hit at capacity");
  assert.equal(getTaskTitles([STRANGER]).size, 0);
  assert.equal(getTaskTitles([ARCHIVED, misses[1]!]).get(ARCHIVED), title);
  assert.equal(lookups.length, 3, "only the new miss reaches SQLite");
  assert.equal(getTaskTitles([ARCHIVED, misses[0]!]).get(ARCHIVED), title);
  assert.deepEqual(lookups.slice(3), [[JSON.stringify([misses[0]])]], "only the evicted miss is reread");
});

test("durable title cache evicts at capacity and prepares a fresh lookup after reopen", (t) => {
  closeDb();
  const db = openDb();
  const fillers = Array.from({ length: 4096 }, (_, i) => `cache-filler-${i}`);
  db.prepare(`INSERT INTO tasks (id, title, intent, kind, agent, repo_root, status, created_at, updated_at)
    SELECT value, 'Saved title', '', 'ship', 'claude', '/repo', 'done', 1, 1 FROM json_each(?)`)
    .run(JSON.stringify(fillers));
  t.after(() => {
    openDb().prepare("DELETE FROM tasks WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(fillers));
  });
  const { lookups } = observeTitleQueries(t, db);
  const title = "Retire the old table";
  const batch = getTaskTitles([ARCHIVED, ...fillers.slice(0, -1)]);
  assert.equal(batch.size, 4096);
  assert.equal(batch.get(ARCHIVED), title);
  assert.equal(getTaskTitles([ARCHIVED]).get(ARCHIVED), title);
  assert.equal(lookups.length, 1, "the warmed title still hits at capacity");
  assert.equal(getTaskTitles([fillers.at(-1)!]).size, 1);
  assert.equal(getTaskTitles([fillers[0]!]).get(fillers[0]!), "Saved title");
  assert.equal(lookups.length, 2, "the retained entry still hits after overflow");
  assert.equal(getTaskTitles([ARCHIVED]).get(ARCHIVED), title);
  assert.equal(lookups.length, 3, "the evicted title is read again");

  closeDb();
  const reopened = openDb();
  assert.notEqual(reopened, db);
  const fresh = observeTitleQueries(t, reopened);
  assert.equal(getTaskTitles([ARCHIVED]).get(ARCHIVED), title);
  assert.equal(getTaskTitles([ARCHIVED]).get(ARCHIVED), title);
  assert.equal(fresh.lookups.length, 1, "the reopened connection reads the title once");
  assert.equal(fresh.prepares.mock.callCount(), 1, "the statement is prepared on the reopened connection");
});

test("JSON and Markdown report routes title only included activity and reasons", async (t) => {
  const registry = new Registry();
  const sessions = [
    mkSession({ id: "working", state: "working", stateConfirmed: true, activity: `Finishing ${ARCHIVED}` }),
    mkSession({ id: "blocked", state: "awaiting_input", stateConfirmed: true, activity: null, blocker: blocker({ reason: LIVE }) }),
    mkSession({ id: "exited", state: "exited", activity: STRANGER }),
  ];
  const commission: PipelineCommission = {
    id: "commission-1", taskId: "pipeline-task", provider: "ai-conductor",
    repoRoot: "/repo", correlationId: "commission-1", lifecycle: "failed",
    attempts: [], activeAttempt: 1, steps: [], currentStep: null,
    tier: null, track: null, project: null, authoringWorktree: null, authoringBranch: null,
    planSlug: null, handoff: null, linkedRun: null, blocker: null,
    error: `Waiting for ${ARCHIVED}`, createdAt: 1, updatedAt: 1,
  };
  registry.initializePipelineCommissions([commission]);
  const pending = review({ title: `Review ${LIVE}`, body: TWIN });
  t.mock.method(registry, "sessionList", () => sessions);
  const titled = taskTitlePresenter(registry);
  const baseline = { ...registry.snapshot(), reviews: [pending] };
  const expected = buildReport(titled.snapshot(baseline), 0);
  const rawReason = `Pipeline needs attention: Waiting for ${ARCHIVED}`;
  const titledReason = 'Pipeline needs attention: Waiting for "Retire the old table"';
  const pipelineItem = expected.needsYou.find((item) => item.sessionId === `pipeline:${commission.id}`)!;
  assert.equal(pipelineItem.reason, rawReason, "the commission contributes a task reference to a rendered reason");
  pipelineItem.reason = titledReason;
  const snapshot = t.mock.method(registry, "snapshot", () => baseline);
  const presentReview = t.mock.method(titled, "review");
  const presentText = t.mock.method(titled, "text");
  const app = buildApp({
    registry,
    reviews: {} as ReviewManager,
    queues: {} as QueueManager,
    tasks: {} as TaskManager,
  });
  const headers = { host: "127.0.0.1:7317" };
  const json = await app.request("/api/report", { headers });
  assert.equal(json.status, 200);
  const report = await json.json() as MissionReport;
  assert.deepEqual({ ...report, generatedAt: 0 }, expected);
  assert.equal(report.working[0]?.activity, 'Finishing "Retire the old table"');
  assert.equal(report.needsYou.find((item) => item.sessionId === pipelineItem.sessionId)?.reason, titledReason);
  const markdown = await app.request("/api/report.md", { headers });
  assert.equal(markdown.status, 200);
  const body = await markdown.text();
  assert.match(body, /^# Mission bearings - \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n/);
  assert.ok(body.includes(titledReason));
  assert.deepEqual(body.split("\n").slice(1), renderReportMarkdown(expected).split("\n").slice(1));
  assert.equal(snapshot.mock.callCount(), 0);
  assert.equal(presentReview.mock.callCount(), 0);
  const renderedFields = [sessions[0]?.activity, "needs input", rawReason];
  assert.deepEqual(presentText.mock.calls.map((call) => call.arguments[0]), [...renderedFields, ...renderedFields]);
});

test("a session's status line and blocker are titled on a copy, never on the registry's object", () => {
  const original = mkSession({
    activity: `waiting for ${LIVE}`,
    blocker: blocker({ reason: `${ARCHIVED} must land`, waitingOn: LIVE, details: `see ${ARCHIVED}` }),
  });
  const shown = presenter().session(original);
  assert.equal(shown.activity, `waiting for "Add the schema"`);
  assert.equal(shown.blocker?.reason, `"Retire the old table" must land`);
  assert.equal(shown.blocker?.waitingOn, `"Add the schema"`);
  assert.equal(shown.blocker?.details, `see "Retire the old table"`);
  assert.equal(original.activity, `waiting for ${LIVE}`, "the stored session keeps the agent's words");
  const quiet = mkSession({ activity: "Editing a file", blocker: null });
  assert.equal(presenter().session(quiet), quiet, "nothing to name, nothing copied");
});

test("a review's title, prose and choices are titled, colliding labels numbered; a diff body is not", () => {
  const shown = presenter().review(review({
    kind: "plan-decisions",
    title: `Order ${LIVE}?`,
    body: `${ARCHIVED} is done.`,
    decisions: [
      {
        id: "d1",
        question: `Which goes before ${LIVE}?`,
        options: [
          { id: "o1", label: `Start ${ARCHIVED}`, detail: `then ${LIVE}` },
          { id: "o2", label: "Neither" },
        ],
      },
      {
        id: "d2",
        question: "Pick one",
        options: [{ id: "x", label: LIVE }, { id: "y", label: `"Add the schema"` }],
      },
    ],
  }));
  assert.equal(shown.title, `Order "Add the schema"?`);
  assert.equal(shown.body, `"Retire the old table" is done.`);
  assert.equal(shown.decisions?.[0]?.question, `Which goes before "Add the schema"?`);
  assert.deepEqual(shown.decisions?.[0]?.options[0], {
    id: "o1", label: `Start "Retire the old table"`, detail: `then "Add the schema"`,
  });
  assert.deepEqual(
    shown.decisions?.[1]?.options.map((option) => option.label),
    [`"Add the schema" (2)`, `"Add the schema"`],
    "the id is titled, numbered so the two choices stay distinct, and the agent's own label is kept",
  );
  assert.deepEqual(shown.decisions?.[1]?.options.map((option) => option.id), ["x", "y"]);

  const diff = review({ kind: "diff", title: `Ship ${LIVE}`, body: `+const id = "${LIVE}";` });
  const shownDiff = presenter().review(diff);
  assert.equal(shownDiff.title, `Ship "Add the schema"`);
  assert.equal(shownDiff.body, diff.body, "an id in a patch is code under review");
});

test("distinct labels: a titled label is numbered past every label already taken, never shown as an id", () => {
  const original = [LIVE, TWIN, "Add the schema (2)", "Something else"];
  const titled = original.map((label) => presenter().text(label));
  assert.deepEqual(titled.slice(0, 2), [`"Add the schema"`, `"Add the schema"`], "two tasks, one title");
  assert.deepEqual(distinctLabels(original, titled), [
    `"Add the schema"`,
    `"Add the schema" (2)`,
    "Add the schema (2)",
    "Something else",
  ]);
  const keys = distinctLabels(original, titled).map((label) => label.trim().toLowerCase());
  assert.equal(new Set(keys).size, keys.length, "the card can tell every choice apart");
  // Case and surrounding space are how the card compares labels, so they are how this does too.
  assert.deepEqual(distinctLabels([LIVE, ` "add THE schema" `], [`"Add the schema"`, ` "add THE schema" `]), [
    `"Add the schema" (2)`,
    ` "add THE schema" `,
  ]);
});

test("Foreman's plan prose names any saved task it cites, not only the backlog it planned", () => {
  const plan = {
    entries: [
      { taskId: "a", dependsOn: [], reason: `Unblocks ${LIVE}.` },
      { taskId: "b", dependsOn: ["a"], reason: null },
    ],
    // A task the backlog never listed, cited because another task's intent mentions it.
    note: `${LIVE} goes first; it replaces ${ARCHIVED}.`,
    generatedAt: 1,
  };
  const shown = presenter().plan(plan);
  assert.equal(shown?.entries[0]?.reason, `Unblocks "Add the schema".`);
  assert.equal(shown?.entries[1], plan.entries[1]);
  assert.equal(shown?.note, `"Add the schema" goes first; it replaces "Retire the old table".`);
  assert.deepEqual(shown?.entries[1]?.dependsOn, ["a"], "the plan's ids themselves are untouched");
  assert.equal(plan.note, `${LIVE} goes first; it replaces ${ARCHIVED}.`, "the stored plan is untouched");
  assert.equal(presenter().plan(null), null);
});

test("only an agent's turns are titled; the human's are shown as typed", () => {
  const turn = (id: string, role: TranscriptMessage["role"], text: string): TranscriptMessage =>
    ({ id, role, text, tools: [], ts: 0 });
  const messages = [turn("u", "user", `What about ${LIVE}?`), turn("a", "assistant", `${LIVE} waits.`)];
  const shown = presenter().transcript(messages);
  assert.equal(shown[0], messages[0]);
  assert.equal(shown[1]?.text, `"Add the schema" waits.`);
  assert.equal(shown[1]?.id, "a");
  const quiet = [turn("b", "assistant", "Done.")];
  assert.equal(presenter().transcript(quiet), quiet);
});

test("the dashboard's event stream carries titled sessions and reviews, in its snapshot and its events", async () => {
  const session = mkSession({ id: "s1", activity: `blocked on ${ARCHIVED}` });
  const pending = review({ title: `Approve ${LIVE}?` });
  let listener: ((event: ServerEvent) => void) | null = null;
  const registry = {
    getTask: live.getTask,
    snapshotForStream: async () => ({ sessions: [session], reviews: [pending] }),
    subscribe: (fn: (event: ServerEvent) => void) => {
      listener = fn;
      return () => {};
    },
  } as unknown as InstanceType<typeof Registry>;
  const delivered: ServerEvent[] = [];
  let aborted = false;
  let abort: (() => void) | null = null;
  await streamRegistryEvents(registry, {
    get aborted() {
      return aborted;
    },
    onAbort(callback) {
      abort = callback;
    },
    async writeSSE(message) {
      delivered.push(JSON.parse(message.data) as ServerEvent);
      if (delivered.length === 1) listener?.({ type: "session_upsert", session: { ...session, activity: `now ${LIVE}` } });
      else {
        aborted = true;
        abort?.();
      }
    },
  });
  const [snapshot, upsert] = delivered;
  assert.equal(snapshot?.type, "snapshot");
  if (snapshot?.type === "snapshot") {
    assert.equal(snapshot.sessions[0]?.activity, `blocked on "Retire the old table"`);
    assert.equal(snapshot.reviews[0]?.title, `Approve "Add the schema"?`);
  }
  assert.equal(upsert?.type === "session_upsert" ? upsert.session.activity : null, `now "Add the schema"`);
  assert.equal(session.activity, `blocked on ${ARCHIVED}`, "the registry's session is untouched");
});
