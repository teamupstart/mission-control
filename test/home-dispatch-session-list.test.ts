// `GET /dispatch/sessions` through the real app: gated like every /dispatch route, validated like
// the dashboard's routes, and shaped by the shared schema `mctl ls` parses.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { runCli } from "../src/cli/index.ts";
import type { ResidentRunSummary } from "../src/shared/residents.ts";
import type { Session } from "../src/shared/types.ts";
import { meta, mkSession, mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = tempDir("mission-home-session-list-");
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { NOT_IN_REPOSITORY_CODE, SessionListSchema } = await import("../src/shared/home-dispatch-sessions.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
});
const authed = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "x-harness-surface": "cli" };
const setFlag = (enabled: boolean) => assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled }).ok, true);

test("with the preview off the route answers the disabled 404 mctl status reports", async () => {
  setFlag(false);
  const res = await app.request("/dispatch/sessions", { headers: authed });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "headless-mode" });
});

test("with the preview on it needs the token, answers the shared schema, and validates its query", async () => {
  setFlag(true);
  const noToken = await app.request("/dispatch/sessions", { headers: { host: "127.0.0.1:7317" } });
  assert.equal(noToken.status, 401);

  const ok = await app.request("/dispatch/sessions?all=1&state=idle&state=working&provider=claude", { headers: authed });
  assert.equal(ok.status, 200);
  assert.deepEqual(SessionListSchema.parse(await ok.json()).sessions.map((r) => r.name), ["Granite"], "the query reaches the handler");

  const emptyHere = await app.request("/dispatch/sessions?here=", { headers: authed });
  assert.equal(emptyHere.status, 400, "an empty here is refused, not read as no filter");

  const badState = await app.request("/dispatch/sessions?state=sleeping", { headers: authed });
  assert.equal(badState.status, 400);

  const here = await app.request(`/dispatch/sessions?here=${encodeURIComponent(home)}`, { headers: authed });
  assert.equal(here.status, 400, "a temp directory is not a repository");
  assert.equal(((await here.json()) as { code?: string }).code, NOT_IN_REPOSITORY_CODE);
});

// The handler over seeded sessions, through the real app: query parsing, repository resolution
// with real git checkouts, the resident-name lookup, ordering and the needs-you marker.
const gitInit = (dir: string) => execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
const repoA = realpathSync(tempDir("mission-session-list-alpha-"));
const repoB = realpathSync(tempDir("mission-session-list-beta-"));
gitInit(repoA);
gitInit(repoB);
mkdirSync(join(repoA, "src", "deep"), { recursive: true });
after(() => { rmSync(repoA, { recursive: true, force: true }); rmSync(repoB, { recursive: true, force: true }); });

const seeded: Session[] = [
  mkSession({
    id: "s-task", name: "task-session", state: "working", agent: "claude", repoRoot: repoA, gitBranch: "feat/x", lastActivity: 5000,
    task: mkTaskSummary({ id: "t-1", title: "Ship the thing", kind: "ship", callSign: "Granite" }),
  }),
  // Awaiting input with nothing else to explain it: the fold's backstop row, so it needs you.
  mkSession({ id: "s-asking", name: "asking-session", state: "awaiting_input", agent: "codex", repoRoot: repoB, gitBranch: "main", lastActivity: 1000 }),
  mkSession({
    id: "s-resident", name: "resident-session", state: "idle", agent: "pi", repoRoot: null, lastActivity: 9000,
    task: mkTaskSummary({ id: "t-res", title: "loop", kind: "resident" }),
  }),
  mkSession({ id: "s-ended", name: "ended-session", state: "exited", agent: "claude", repoRoot: repoA, gitBranch: "old", lastActivity: 100 }),
  mkSession({
    id: "s-recoverable", name: "recoverable-session", state: "exited", agent: "claude", repoRoot: repoB, lastActivity: 200,
    managedEpisode: { state: "recoverable" } as Session["managedEpisode"],
  }),
];
registry.sessionList = () => seeded;
registry.listResidentRuns = () => [{ id: "run-1", taskId: "t-res", profileId: "profile-1", personaName: "Dependency Watcher",
  loopState: "running", pauseReason: null,
  settings: { identity: { name: "Watcher" }, board: { colorId: "amber", label: null, pin: false }, authority: { controlOtherSessions: false } },
} as unknown as ResidentRunSummary];
// An open question on the working task session: a real review the fold turns into an ask.
registry.reviewList = () => [{
  id: "q-open", sessionId: "s-task", kind: "input", title: "Which parser?", body: "Which parser should I use?",
  status: "pending", response: null, createdAt: 1000, resolvedAt: null,
} as unknown as ReturnType<typeof registry.reviewList>[number]];

async function listed(query: string) {
  const res = await app.request("/dispatch/sessions" + query, { headers: authed });
  assert.equal(res.status, 200, query);
  return SessionListSchema.parse(await res.json()).sessions;
}
const namesOf = async (query: string) => (await listed(query)).map((r) => r.name);
const q = encodeURIComponent;

test("the real route lists seeded sessions in order, with names, resident profile and the needs-you marker", async () => {
  setFlag(true);
  const rows = await listed("");
  // Needs you first (an open question, and a session parked on a menu), most recent activity first;
  // then the rest. Ended and recoverable are absent.
  assert.deepEqual(rows.map((r) => r.name), ["Granite", "asking-session", "resident-session"]);
  assert.deepEqual(rows.map((r) => r.needsYou), [true, true, false]);
  assert.equal(rows[2]!.task, "Dependency Watcher", "a resident's TASK is its profile name");
});

test("mctl ls --json shows launch effort on the first read, prefers reported effort, and omits missing effort", async (t) => {
  setFlag(true);
  const launched = mkSession({
    id: "s-launch-effort", agent: "codex", state: "starting", repoRoot: repoA, meta: null,
    task: mkTaskSummary({ id: "t-launch-effort", kind: "ship" }),
  });
  const withoutEffort = mkSession({
    id: "s-no-effort", agent: "codex", repoRoot: repoA, meta: null, task: mkTaskSummary({ id: "t-no-effort", kind: "ship" }),
  });
  registry.upsertTask(mkTask({
    id: "t-launch-effort", agent: "codex", repoRoot: repoA, sessionId: launched.id, status: "running", effort: "low",
  }));
  const start = seeded.length;
  seeded.push(launched, withoutEffort);
  t.after(() => {
    seeded.splice(start, 2);
    registry.removeTask("t-launch-effort");
  });

  const listJson = async () => {
    let stdout = "";
    let stderr = "";
    const exit = await runCli(["ls", "--json"], {
      stdout: (chunk) => { stdout += chunk; },
      stderr: (chunk) => { stderr += chunk; },
      env: { MISSION_API_TOKEN: authed["x-harness-token"] },
      cwd: repoA,
      stdinIsTty: false,
      fetch: async (url, init) => app.request(url, { ...init, headers: { ...init?.headers, host: authed.host } }),
    });
    assert.equal(exit, 0, stderr);
    return SessionListSchema.parse(JSON.parse(stdout)).sessions;
  };

  const firstRead = await listJson();
  assert.equal(firstRead.find((row) => row.sessionId === launched.id)?.effort, "low");
  const missing = firstRead.find((row) => row.sessionId === withoutEffort.id);
  assert.ok(missing);
  assert.equal(Object.hasOwn(missing, "effort"), false);

  launched.meta = meta({ thinkingLevel: null, nativeEffort: "high" });
  const afterReport = await listJson();
  assert.equal(afterReport.find((row) => row.sessionId === launched.id)?.effort, "high");
});

test("the real route filters by repo name, repo path, here, state and provider, combining as AND", async () => {
  setFlag(true);
  const alpha = repoA.split("/").pop()!;
  assert.deepEqual(await namesOf("?repo=" + q(alpha.toUpperCase())), ["Granite"], "a name matches in any case");
  assert.deepEqual(await namesOf("?repo=" + q(repoB)), ["asking-session"], "a path is resolved to its repository");
  assert.deepEqual(await namesOf("?repo=" + q(join(repoA, "src"))), ["Granite"], "a path inside a repository resolves to it");
  assert.deepEqual(await namesOf("?repo=" + q(alpha) + "&repo=" + q(repoB)), ["Granite", "asking-session"], "repeats are OR");
  assert.deepEqual(await namesOf("?here=" + q(join(repoA, "src", "deep"))), ["Granite"], "here resolves a subdirectory to its repository");
  assert.deepEqual(await namesOf("?state=idle"), ["resident-session"]);
  assert.deepEqual(await namesOf("?state=idle&state=working"), ["Granite", "resident-session"]);
  assert.deepEqual(await namesOf("?provider=codex"), ["asking-session"]);
  assert.deepEqual(await namesOf("?here=" + q(repoA) + "&state=idle"), [], "filters intersect");
  assert.deepEqual(await namesOf("?repo=" + q(repoB) + "&provider=codex&state=awaiting_input"), ["asking-session"]);
});

test("the real route hides ended and recoverable sessions until all=1, and labels their state", async () => {
  setFlag(true);
  assert.deepEqual(await namesOf(""), ["Granite", "asking-session", "resident-session"]);
  const states = Object.fromEntries((await listed("?all=1")).map((r) => [r.name, r.state]));
  assert.equal(states["ended-session"], "ended");
  assert.equal(states["recoverable-session"], "recoverable");
  assert.deepEqual(await namesOf("?all=1&state=ended"), ["ended-session"]);
  assert.deepEqual(await namesOf("?state=ended"), [], "ended needs all, whatever the state filter says");
});

test("the real route exposes settlement only for sessionless terminal task rows", async (t) => {
  setFlag(true);
  t.mock.method(registry, "listTasks", () => [
    mkTask({ id: "settled-task", status: "failed", completedAt: 300, updatedAt: 400 }),
    mkTask({ id: "legacy-task", status: "cancelled", completedAt: null, updatedAt: 500 }),
    mkTask({ id: "saved-task", status: "backlog" }),
  ]);
  const rows = await listed("?all=1&tasks=1");
  const settled = rows.find((row) => row.taskId === "settled-task");
  assert.equal(settled?.state, "ended");
  assert.deepEqual(settled?.taskSettlement, { status: "failed", endedAt: 300 });
  assert.deepEqual(rows.find((row) => row.taskId === "legacy-task")?.taskSettlement, { status: "cancelled", endedAt: 500 });
  const saved = rows.find((row) => row.taskId === "saved-task");
  assert.equal(saved?.state, "backlog");
  assert.equal(saved?.taskSettlement, undefined);
  const lingering = rows.find((row) => row.sessionId === "s-ended");
  assert.equal(lingering?.state, "ended");
  assert.equal(lingering?.taskSettlement, undefined);
});

test("the stream route is gated, needs the token, validates its query, and opens with a snapshot then sends upserts and removals", async () => {
  const { SessionStreamEventSchema } = await import("../src/shared/home-dispatch-sessions.ts");
  setFlag(false);
  const off = await app.request("/dispatch/sessions/stream", { headers: authed });
  assert.equal(off.status, 404);
  assert.deepEqual(await off.json(), { error: "This feature is disabled.", feature: "headless-mode" });

  setFlag(true);
  assert.equal((await app.request("/dispatch/sessions/stream", { headers: { host: "127.0.0.1:7317" } })).status, 401);
  assert.equal((await app.request("/dispatch/sessions/stream?state=sleeping", { headers: authed })).status, 400);

  const res = await app.request("/dispatch/sessions/stream?provider=claude", { headers: authed });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async (): Promise<ReturnType<typeof SessionStreamEventSchema.parse>> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (data) return SessionStreamEventSchema.parse(JSON.parse(data));
        continue;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false, "the stream stays open");
      buffer += decoder.decode(value, { stream: true });
    }
  };
  try {
    const first = await next();
    assert.ok(first.type === "snapshot" && first.sessions.every((row) => row.agent === "claude" && row.name !== "streamed"), "a snapshot of the seeded claude sessions");

    // The registry's list is stubbed above, so the test changes `seeded` and nudges the registry with a
    // session event, as a real change would.
    const nudge = (id: string) => registry.registerSdkSession({ id, agent: "claude", name: id, cwd: "/repo/" + id, agentSessionId: "conv:" + id });
    const streamed = mkSession({ id: "s-streamed", name: "streamed", state: "working", agent: "claude", lastActivity: 7000 });
    seeded.push(streamed);
    nudge("sdk:nudge-1");
    let added = await next();
    while (!(added.type === "upsert" && added.session.name === "streamed")) added = await next();
    assert.ok(added.type === "upsert" && added.session.state === "working");

    seeded[seeded.indexOf(streamed)] = mkSession({ id: "s-streamed", name: "streamed", state: "exited", agent: "claude", lastActivity: 7000 });
    nudge("sdk:nudge-2");
    let ended = await next();
    while (!(ended.type === "upsert" && ended.session.name === "streamed")) ended = await next();
    assert.ok(ended.type === "upsert" && ended.session.state === "ended", "an exit is an update, not a removal");

    seeded.splice(seeded.findIndex((row) => row.id === "s-streamed"), 1);
    nudge("sdk:nudge-3");
    let removed = await next();
    while (removed.type !== "remove") removed = await next();
    assert.deepEqual(removed, { type: "remove", sessionId: "s-streamed" });

    // Dismissing the last ask changes needsYou without a session event, and with the inbox flag off
    // report-counts invalidation stays quiet, so the dismissal event itself must wake the stream.
    const real = registry.sessionsNeedingYou.bind(registry);
    registry.sessionsNeedingYou = () => new Set();
    try {
      registry.emitAttentionDismissalsChanged();
      let cleared = await next();
      while (!(cleared.type === "upsert" && cleared.session.name === "Granite")) cleared = await next();
      assert.ok(cleared.type === "upsert" && cleared.session.needsYou === false, "the marker cleared live");
    } finally {
      registry.sessionsNeedingYou = real;
    }
  } finally {
    await reader.cancel();
  }
});

test("a caller that is not mctl needs a registered home session, so the list and the stream never show every repository", async () => {
  setFlag(true);
  const mod = { host: "127.0.0.1:7317", "x-harness-token": ensureToken() };
  for (const path of ["/dispatch/sessions", "/dispatch/sessions/stream"]) {
    const none = await app.request(path, { headers: mod });
    assert.equal(none.status, 400, path + " without a session");
    const stranger = await app.request(path + "?session=not-registered", { headers: mod });
    assert.ok(stranger.status === 403 || stranger.status === 404 || stranger.status === 400, path + " with an unknown session: " + stranger.status);
    assert.equal(((await stranger.json()) as { sessions?: unknown }).sessions, undefined, "no rows leak");
  }
});

test("a failing needs-you fold leaves the list readable, with no row marked", async () => {
  setFlag(true);
  const real = registry.sessionsNeedingYou.bind(registry);
  const logged = console.error;
  console.error = () => {};
  try {
    // The real method, with its fold failing underneath it.
    const broken = Object.create(registry) as typeof registry;
    broken.sessionsNeedingYou = Registry.prototype.sessionsNeedingYou;
    Object.defineProperty(broken, "inboxFiguresInputs", { value: () => { throw new Error("fold failed"); } });
    assert.deepEqual([...broken.sessionsNeedingYou()], []);
  } finally {
    console.error = logged;
    registry.sessionsNeedingYou = real;
  }
});

test("a registered home session reads only its own repository, in the list and in the stream, including later changes", async () => {
  setFlag(true);
  const { openDb } = await import("../src/server/db.ts");
  const { SessionStreamEventSchema } = await import("../src/shared/home-dispatch-sessions.ts");
  openDb().prepare(
    "INSERT OR REPLACE INTO home_dispatch_sessions (session_id, harness, cwd, repo_root, started_at) VALUES (?, ?, ?, ?, ?)",
  ).run("home-a", "claude", repoA, repoA, Date.now());
  const mod = { host: "127.0.0.1:7317", "x-harness-token": ensureToken() };

  const list = await app.request("/dispatch/sessions?session=home-a&all=1", { headers: mod });
  assert.equal(list.status, 200);
  const rows = ((await list.json()) as { sessions: { name: string; repoRoot?: string }[] }).sessions;
  assert.ok(rows.length > 0 && rows.every((r) => r.repoRoot === repoA), "only repository A rows: " + JSON.stringify(rows.map((r) => r.name)));
  assert.ok(!rows.some((r) => r.name === "asking-session"), "repository B's session is absent");

  const res = await app.request("/dispatch/sessions/stream?session=home-a", { headers: mod });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async () => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (data) return SessionStreamEventSchema.parse(JSON.parse(data));
        continue;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false);
      buffer += decoder.decode(value, { stream: true });
    }
  };
  const extra = [
    mkSession({ id: "s-b-new", name: "b-new", state: "working", agent: "claude", repoRoot: repoB, lastActivity: 8000 }),
    mkSession({ id: "s-a-new", name: "a-new", state: "working", agent: "claude", repoRoot: repoA, lastActivity: 8001 }),
  ];
  try {
    const first = await next();
    assert.ok(first.type === "snapshot" && first.sessions.every((r) => r.repoRoot === repoA));
    seeded.push(...extra);
    registry.registerSdkSession({ id: "sdk:scope-nudge", agent: "claude", name: "n", cwd: "/repo/n", agentSessionId: "conv:n" });
    const seen: string[] = [];
    for (;;) {
      const event = await next();
      if (event.type === "upsert") {
        seen.push(event.session.name);
        assert.equal(event.session.repoRoot, repoA, "a later update is still repository A only");
        if (event.session.name === "a-new") break;
      }
    }
    assert.ok(!seen.includes("b-new"), "repository B's new session never arrives");
  } finally {
    seeded.splice(seeded.length - extra.length, extra.length);
    await reader.cancel();
  }
});

// The kinds model: the daemon classifies each row and `kind` selects, with Copilot and Sidekick read
// from the built-in registry's category and never from a profile id.
const { BUILTIN_RESIDENTS, builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");

function kindFixture(t: import("node:test").TestContext) {
  const profiles = new Map(BUILTIN_RESIDENTS.map((b) => [b.id, { id: b.id, name: b.settings.identity.name, settings: b.settings }]));
  const residentTask = (id: string) => mkTaskSummary({ id, title: id, kind: "resident" });
  const sessions: Session[] = [
    mkSession({ id: "k-task", name: "k-task", state: "working", agent: "claude", repoRoot: repoA, lastActivity: 9000,
      task: mkTaskSummary({ id: "kt-1", title: "Running task", kind: "ship", callSign: "Runner" }) }),
    mkSession({ id: "k-user", name: "k-user", state: "idle", agent: "claude", repoRoot: null, lastActivity: 8000, task: residentTask("kt-user") }),
    mkSession({ id: "k-shepherd", name: "k-shepherd", state: "idle", agent: "claude", repoRoot: null, lastActivity: 7000, task: residentTask("kt-shepherd") }),
    mkSession({ id: "k-copilot", name: "k-copilot", state: "idle", agent: "claude", repoRoot: null, lastActivity: 6000, task: residentTask("kt-copilot") }),
    mkSession({ id: "k-sidekick", name: "k-sidekick", state: "idle", agent: "claude", repoRoot: null, lastActivity: 5000, task: residentTask("kt-sidekick") }),
    mkSession({ id: "k-adhoc", name: "k-adhoc", state: "idle", agent: "claude", repoRoot: repoA, lastActivity: 4000 }),
    // Foreman has no session of its own today. If it ever ran as one it carries no task, like this.
    mkSession({ id: "k-foreman", name: "Foreman", state: "working", agent: "claude", repoRoot: null, lastActivity: 3000 }),
    mkSession({ id: "k-ended", name: "k-ended", state: "exited", agent: "claude", repoRoot: repoA, lastActivity: 2000,
      task: mkTaskSummary({ id: "kt-ended", title: "Ended task", kind: "ship", callSign: "Spent" }) }),
  ];
  const runOf = (taskId: string, profileId: string) => ({ id: "run-" + taskId, taskId, profileId, personaName: null,
    settings: { identity: { name: taskId }, board: { colorId: "amber", label: null, pin: false }, authority: { controlOtherSessions: false } } }) as unknown as ResidentRunSummary;
  t.mock.method(registry, "sessionList", () => sessions);
  t.mock.method(registry, "reviewList", () => []);
  t.mock.method(registry, "getResidentProfile", (id: string) => profiles.get(id));
  const runs = [
    runOf("kt-user", "operator-profile"),
    runOf("kt-shepherd", builtinResidentProfileId("agent-shepherd")),
    runOf("kt-copilot", builtinResidentProfileId("copilot")),
    runOf("kt-sidekick", builtinResidentProfileId("sidekick")),
  ];
  t.mock.method(registry, "listResidentRuns", () => runs);
  t.mock.method(registry, "listTasks", () => [mkTask({ id: "kt-backlog", title: "Saved idea", status: "backlog" })]);
  return { sessions, runs, runOf, residentTask };
}

test("kind classifies a task, a user resident, Agent Shepherd, Copilot, Sidekick and an ad-hoc session", async (t) => {
  setFlag(true);
  kindFixture(t);
  const kinds = Object.fromEntries((await listed("?kind=task&kind=resident&kind=copilot&kind=ad-hoc")).map((r) => [r.name, r.kind]));
  assert.equal(kinds["Runner"], "task");
  assert.equal(kinds["k-user"], "resident", "a user resident is a resident");
  assert.equal(kinds["k-shepherd"], "resident", "a shipped resident that is not a copilot stays a resident");
  assert.equal(kinds["k-copilot"], "copilot");
  assert.equal(kinds["k-sidekick"], "copilot");
  assert.equal(kinds["k-adhoc"], "ad-hoc");
});

test("an absent kind returns today's rows, and a present kind narrows them (criterion 6)", async (t) => {
  setFlag(true);
  kindFixture(t);
  const bare = await listed("");
  assert.deepEqual(bare.map((r) => r.sessionId).sort(), ["k-adhoc", "k-copilot", "k-foreman", "k-shepherd", "k-sidekick", "k-task", "k-user"],
    "ad-hoc, residents and copilots all stay, with no backlog row and no ended row");
  const bySession = new Map(bare.map((r) => [r.sessionId, r.kind]));
  assert.equal(bySession.get("k-copilot"), "resident", "legacy reads keep the kinds an older client's schema parses");
  assert.equal(bySession.get("k-sidekick"), "resident");
  const labels = new Map(bare.map((r) => [r.sessionId, r.task]));
  assert.equal(labels.get("k-copilot"), "Copilot", "the profile label is kept on a read without kind");
  const withKind = new Map((await listed("?kind=copilot")).map((r) => [r.sessionId, r.task]));
  assert.equal(withKind.get("k-sidekick"), "Sidekick", "and on a copilot row");
  assert.equal((await listed("?state=ended")).length, 0, "without kind, ended still needs all");

  const ids = async (query: string) => (await listed(query)).map((r) => r.sessionId).sort();
  assert.deepEqual(await ids("?kind=resident"), ["k-shepherd", "k-user"]);
  assert.deepEqual(await ids("?kind=copilot"), ["k-copilot", "k-sidekick"]);
  assert.deepEqual(await ids("?kind=resident&kind=copilot"), ["k-copilot", "k-shepherd", "k-sidekick", "k-user"]);
  assert.deepEqual(await ids("?kind=task&kind=resident&kind=copilot"),
    ["k-copilot", "k-shepherd", "k-sidekick", "k-task", "k-user", "kt-backlog"], "no ad-hoc, no Foreman, no ended");
  assert.equal((await app.request("/dispatch/sessions?kind=nope", { headers: authed })).status, 400, "an unknown kind is refused");
});

test("kind=task includes backlog tasks, and a kind without task does not", async (t) => {
  setFlag(true);
  kindFixture(t);
  const task = await listed("?kind=task");
  assert.deepEqual(task.map((r) => r.sessionId).sort(), ["k-task", "kt-backlog"]);
  const backlog = task.find((r) => r.sessionId === "kt-backlog")!;
  assert.deepEqual([backlog.kind, backlog.state], ["task", "backlog"]);
  assert.equal((await listed("?kind=resident")).some((r) => r.state === "backlog"), false);
});

test("a state that names ended waives the live-only filter for a request with kind", async (t) => {
  setFlag(true);
  kindFixture(t);
  assert.deepEqual((await listed("?kind=task&state=ended")).map((r) => r.sessionId), ["k-ended"]);
  assert.deepEqual((await listed("?kind=task&kind=resident&kind=copilot&state=ended")).map((r) => r.sessionId), ["k-ended"]);
  assert.equal((await listed("?kind=task")).some((r) => r.state === "ended"), false, "live only unless named");
});

test("Foreman and ad-hoc sessions yield no row under any kind a mctl request names", async (t) => {
  setFlag(true);
  kindFixture(t);
  for (const query of ["?kind=task", "?kind=resident", "?kind=copilot", "?kind=task&kind=resident&kind=copilot", "?kind=task&kind=resident&kind=copilot&state=ended"]) {
    const names = (await listed(query)).map((r) => r.name);
    assert.equal(names.includes("Foreman"), false, query);
    assert.equal(names.includes("k-adhoc"), false, query);
  }
});

test("the stream applies kind to its snapshot and to later changes", async (t) => {
  setFlag(true);
  const fixture = kindFixture(t);
  const { SessionStreamEventSchema } = await import("../src/shared/home-dispatch-sessions.ts");
  assert.equal((await app.request("/dispatch/sessions/stream?kind=nope", { headers: authed })).status, 400);
  const res = await app.request("/dispatch/sessions/stream?kind=copilot", { headers: authed });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async () => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (data) return SessionStreamEventSchema.parse(JSON.parse(data));
        continue;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false, "the stream stays open");
      buffer += decoder.decode(value, { stream: true });
    }
  };
  const nudge = (id: string) => registry.registerSdkSession({ id, agent: "claude", name: id, cwd: "/repo/" + id, agentSessionId: "conv:" + id });
  try {
    const first = await next();
    assert.ok(first.type === "snapshot");
    assert.deepEqual(first.sessions.map((r) => r.sessionId).sort(), ["k-copilot", "k-sidekick"]);

    // An unselected task session and a selected copilot arrive together; only the copilot is sent.
    fixture.sessions.push(
      mkSession({ id: "k-late-task", name: "late-task", state: "working", agent: "claude", lastActivity: 9500,
        task: mkTaskSummary({ id: "kt-late", title: "Late task", kind: "ship" }) }),
      mkSession({ id: "k-late-copilot", name: "late-copilot", state: "idle", agent: "claude", lastActivity: 9400, task: fixture.residentTask("kt-late-copilot") }),
    );
    fixture.runs.push(fixture.runOf("kt-late-copilot", builtinResidentProfileId("sidekick")));
    nudge("sdk:nudge-kind-1");
    const seen: string[] = [];
    for (let event = await next(); ; event = await next()) {
      if (event.type === "upsert") seen.push(event.session.sessionId);
      if (event.type === "upsert" && event.session.sessionId === "k-late-copilot") break;
    }
    assert.deepEqual(seen, ["k-late-copilot"], "the copilot joins and the task session never does");

    // The copilot leaves the registry: a removal reaches the stream, again with no task event.
    fixture.sessions.splice(fixture.sessions.findIndex((row) => row.id === "k-late-copilot"), 1);
    nudge("sdk:nudge-kind-2");
    const between: string[] = [];
    let gone = await next();
    while (!(gone.type === "remove" || gone.type === "leave")) {
      if (gone.type === "upsert") between.push(gone.session.sessionId);
      gone = await next();
    }
    assert.ok(gone.type === "remove" && gone.sessionId === "k-late-copilot");
    assert.equal(between.includes("k-late-task"), false, "the unselected task session never reached the stream");
    assert.deepEqual(between.filter((id) => id !== "k-late-copilot"), [], "nothing but the selected kind arrives");
  } finally {
    await reader.cancel();
  }
});

test("kind=task lists only work still to start: a finished or hibernated task with no session is not a row, but tasks=1 keeps every one", async (t) => {
  setFlag(true);
  kindFixture(t);
  t.mock.method(registry, "listTasks", () => [
    mkTask({ id: "kt-backlog", title: "Saved idea", status: "backlog" }),
    mkTask({ id: "kt-dispatching", title: "Starting", status: "dispatching" }),
    mkTask({ id: "kt-done", title: "Finished", status: "done", completedAt: 100 }),
    mkTask({ id: "kt-failed", title: "Broken", status: "failed", completedAt: 100 }),
    mkTask({ id: "kt-asleep", title: "Asleep", status: "hibernated" }),
  ]);
  const ids = async (query: string) => (await listed(query)).map((r) => r.sessionId).filter((id) => id.startsWith("kt-")).sort();
  assert.deepEqual(await ids("?kind=task"), ["kt-backlog", "kt-dispatching"]);
  assert.deepEqual(await ids("?kind=task&state=ended"), [], "naming ended does not turn finished tasks into rows either");
  assert.deepEqual(await ids("?all=1&tasks=1"), ["kt-asleep", "kt-backlog", "kt-dispatching", "kt-done", "kt-failed"], "the existing tasks=1 read is unchanged");
});

test("a real stream with kind=task sends an upsert when a backlog task is created and a remove when it is deleted", async (t) => {
  setFlag(true);
  kindFixture(t);
  t.mock.method(registry, "listTasks", () => [...backlogNow]);
  const backlogNow: ReturnType<typeof mkTask>[] = [];
  const { SessionStreamEventSchema } = await import("../src/shared/home-dispatch-sessions.ts");
  const res = await app.request("/dispatch/sessions/stream?kind=task", { headers: authed });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async () => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (data) return SessionStreamEventSchema.parse(JSON.parse(data));
        continue;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false);
      buffer += decoder.decode(value, { stream: true });
    }
  };
  try {
    const first = await next();
    assert.ok(first.type === "snapshot" && first.sessions.map((r) => r.sessionId).join() === "k-task");
    const task = mkTask({ id: "kt-new-backlog", title: "Fresh idea", status: "backlog" });
    backlogNow.push(task);
    registry.upsertTask(task);
    let added = await next();
    while (!(added.type === "upsert" && added.session.sessionId === "kt-new-backlog")) added = await next();
    assert.ok(added.type === "upsert" && added.session.state === "backlog");
    backlogNow.length = 0;
    registry.removeTask("kt-new-backlog");
    let removed = await next();
    while (!(removed.type === "remove" && removed.sessionId === "kt-new-backlog")) removed = await next();
  } finally {
    await reader.cancel();
    registry.removeTask("kt-new-backlog");
  }
});

test("disabling work-streams during a --stream default watch closes the stream without leaking named-stream tasks and refuses reconnect", async (t) => {
  setFlag(true);
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { WORK_STREAMS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { SessionStreamEventSchema } = await import("../src/shared/home-dispatch-sessions.ts");
  const { openDb } = await import("../src/server/db.ts");
  const { workStreamNameKey } = await import("../src/shared/work-stream.ts");
  const { insertWorkStreamRow, mintWorkStreamId } = await import("../src/server/work-streams/store.ts");
  const { filterRows, taskRow } = await import("../src/server/home-dispatch/session-list.ts");

  applyFeatureFlagIntent({ kind: "flag", id: WORK_STREAMS_FLAG_ID, enabled: true });
  const now = Date.now();
  const namedStreamId = mintWorkStreamId(now);
  insertWorkStreamRow(openDb(), {
    id: namedStreamId,
    name: "Watch Isolation Stream",
    nameKey: workStreamNameKey("Watch Isolation Stream"),
    color: "#e0714a",
    status: "open",
    firstTaskAt: null,
    createdAt: now,
    archivedAt: null,
    updatedAt: now,
  });

  const defaultTask = mkTask({ id: "ws-default-task", title: "Default task", status: "backlog", workStreamId: null });
  const namedTask = mkTask({ id: "ws-named-task", title: "Named task", status: "backlog", workStreamId: namedStreamId });

  // Unit guard: filterRows must never treat omitted workStreamId (undefined) as Default (null).
  const omittedRow = taskRow(namedTask, undefined);
  assert.equal(omittedRow.workStreamId, undefined);
  assert.deepEqual(
    filterRows([omittedRow], { all: true }, null, null, new Set([null])),
    [],
    "omitted stream metadata fails closed under a Default stream filter",
  );

  t.mock.method(registry, "sessionList", () => []);
  t.mock.method(registry, "listTasks", () => [defaultTask, namedTask]);
  t.mock.method(registry, "listResidentRuns", () => []);
  t.mock.method(registry, "sessionsNeedingYou", () => new Set<string>());

  const res = await app.request("/dispatch/sessions/stream?kind=task&stream=default", { headers: authed });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const readEvent = async (): Promise<ReturnType<typeof SessionStreamEventSchema.parse> | null> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (data) return SessionStreamEventSchema.parse(JSON.parse(data));
        continue;
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
  };

  try {
    const snapshot = await readEvent();
    assert.ok(snapshot !== null && snapshot.type === "snapshot");
    assert.deepEqual(
      snapshot.sessions.map((row) => row.sessionId),
      ["ws-default-task"],
      "initial snapshot includes only Default task, excluding named-stream task",
    );

    // Disable work-streams live while the filtered watch is active.
    applyFeatureFlagIntent({ kind: "flag", id: WORK_STREAMS_FLAG_ID, enabled: false });

    // The stream must close cleanly without ever emitting the named-stream task as an upsert.
    const trailing: ReturnType<typeof SessionStreamEventSchema.parse>[] = [];
    for (;;) {
      const ev = await readEvent();
      if (ev === null) break;
      trailing.push(ev);
    }
    assert.equal(
      trailing.some((ev) => ev.type === "upsert" && ev.session.sessionId === "ws-named-task"),
      false,
      "named-stream task must never leak into --stream default after flag disable",
    );

    // Reconnecting with the same stream filter while the preview is off is refused with 404.
    const reconnect = await app.request("/dispatch/sessions/stream?kind=task&stream=default", { headers: authed });
    assert.equal(reconnect.status, 404);
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: WORK_STREAMS_FLAG_ID, enabled: false });
    await reader.cancel();
  }
});
