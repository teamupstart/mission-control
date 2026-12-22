// Headless mode phase 3: home-session registration, the home-session rules every other
// /dispatch route calls, the launcher decision and the dispatch-intent detector.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, mock, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { FIXTURE_GIT_ENV, initRepoNeedingSetup } from "./helpers/fixture-git-env.ts";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-dispatch-sessions-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const shared = await import("../src/shared/home-dispatch.ts");
const repoSetupShared = await import("../src/shared/repo-setup.ts");
const sessions = await import("../src/server/home-dispatch/sessions.ts");
const pendingView = await import("../src/server/repo-setup/pending-view.ts");
const { shouldOfferLauncher } = await import("../src/server/home-dispatch/launcher.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };

function setFlag(enabled: boolean) {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled }).ok, true);
}
beforeEach(() => {
  setFlag(true);
  openDb().exec(`DELETE FROM home_dispatch_sessions`);
});

const repo = join(home, "repo");
mkdirSync(repo);
execFileSync("git", ["init", "-q", repo], { env: FIXTURE_GIT_ENV });
const plain = join(home, "plain");
mkdirSync(plain);

const registration = (over: Record<string, unknown> = {}) => ({
  sessionId: "claude-session-1",
  harness: "claude",
  cwd: repo,
  clientVersion: "1.0.0",
  source: "startup",
  entrypoint: "cli",
  interactive: true,
  beforeFirstPrompt: true,
  launcherDisabled: false,
  ...over,
});
const register = (body: unknown) =>
  app.request("/dispatch/sessions", { method: "POST", headers, body: JSON.stringify(body) });

test("dispatchIntentFor reads ship and scout as orders, never as questions", () => {
  const f = shared.dispatchIntentFor;
  assert.equal(f("Ship this in Mission Control: fix the retry test"), "now");
  assert.equal(f("Scout this in Mission Control: why the test flakes"), "now");
  assert.equal(f("What happens when I ship a change in Mission Control?"), null);
  assert.equal(f("How does Mission Control ship a change?"), null);
  assert.equal(f("Can I ship this in Mission Control?"), null);
  assert.equal(f("Does Mission Control scout before it ships?"), null);
});

test("dispatchIntentFor needs Mission Control by name and a verb, and a schedule word wins", () => {
  const f = shared.dispatchIntentFor;
  assert.equal(f("run this in Mission Control"), "now");
  assert.equal(f("please KICK  OFF the refactor in mission-control"), "now");
  assert.equal(f("hand this to MC"), "now");
  assert.equal(f("delegate it to mission control"), "now");
  assert.equal(f("send this to Mission Control"), "now");
  assert.equal(f("save this to the Mission Control backlog"), "backlog");
  assert.equal(f("run this in Mission Control later"), "backlog");
  assert.equal(f("queue it in MC"), "backlog");
  assert.equal(f("park this in mission control"), "backlog");
  assert.equal(f("schedule that in Mission Control"), "now", "a bare schedule starts now");
  assert.equal(f("schedule that in Mission Control for tomorrow"), "backlog", "a time word after it puts it off");
  assert.equal(f("run the tests"), null, "no Mission Control");
  assert.equal(f("what is Mission Control?"), null, "no verb");
  assert.equal(f("run this in the MCP server"), null, "MC only as a whole word");
  assert.equal(f("start in mcx"), null);
  assert.equal(f("a delegated mission control task"), null, "a verb is a whole word");
  assert.equal(f(""), null);
  assert.equal(sessions.dispatchIntentFor, shared.dispatchIntentFor, "one detector, re-exported");
});

test("dispatchIntentFor ignores work that is only about Mission Control", () => {
  const f = shared.dispatchIntentFor;
  assert.equal(f("users run a retro in headless mode like in the Mission Control Electron app"), null, "the app's own name, not a destination");
  assert.equal(f("Please run the tests. Mission Control is the app we are building."), null, "two unrelated sentences");
  assert.equal(f("Explain how the intent matcher interferes with my prompts in Mission Control"), null);
  assert.equal(f("```\nrun this in Mission Control\n```"), null, "fenced code");
  assert.equal(f("> run this in Mission Control"), null, "quoted line");
  assert.equal(f("the docs say `run this in Mission Control`"), null, "inline code");
  assert.equal(f("```\nx\n```\nrun this in Mission Control"), "now", "text after a fence still counts");
  assert.equal(f("Mission Control, please run this"), "now", "either order");
  assert.equal(f("run one two three four five six in Mission Control"), "now", "no word-gap limit");
  assert.equal(f("run this in Mission Control one two three four five six seven later"), "backlog", "no word-gap limit for the backlog either");
  // Maintenance of the app itself is not a request to hand it work.
  assert.equal(f("Start Mission Control locally and check the logs"), null);
  assert.equal(f("Fix the Mission Control backlog view"), null);
  assert.equal(f("Run the redesign as a task in Mission Control"), "now", "an explicit hand-off still matches");
  assert.equal(f("Put this on the Mission Control backlog"), "backlog", "on, as the backlog's destination");
  assert.equal(f("Put this on Mission Control\u2019s backlog"), "backlog", "curly possessive");
  assert.equal(f("Put this on Mission Control's backlog"), "backlog", "straight possessive");
  assert.equal(f("Work on the Mission Control backlog view"), null, "on without a filing verb is app work");
  assert.equal(f("Schedule this as a Mission Control task"), "now", "the task-filing phrase, with no time word");
  assert.equal(f("Schedule this as a Mission Control task for next week"), "backlog");
  assert.equal(f("Run this as a Mission Control task"), "now");
  assert.equal(f("Fix the bug as a Mission Control developer would"), null, "as a ... without task is not a filing");
  assert.equal(f("Use Mission Control to run this"), "now", "an explicit use-to hand-off");
  assert.equal(f("Use Mission Control and run the tests"), null, "use without to is not a hand-off");
  // Periods inside file names and versions stay inside the sentence.
  assert.equal(f("Run the dispatch.test.ts suite in Mission Control"), "now");
  // Fences close only on a full closing line of the same marker, at least as long.
  assert.equal(f("~~~text\n~~~not-a-close\nrun this in Mission Control\n~~~"), null);
  assert.equal(f("````\n```\nrun this in Mission Control\n````"), null, "a shorter marker does not close");
  assert.equal(f("Explain the `~~~` marker, then run the parser tests in Mission Control"), "now", "an inline marker is not a fence");
  // Inline code opens and closes with equal-length backtick runs.
  assert.equal(f("the docs say ``run the checks in Mission Control``"), null);
  assert.equal(f("a ` stray tick, then run this in Mission Control"), "now", "an unmatched run stays text");
});

const facts = (over: Record<string, unknown> = {}, reg: Record<string, unknown> = {}) => ({
  registration: { source: "startup" as const, entrypoint: "cli", interactive: true, beforeFirstPrompt: true, launcherDisabled: false, ...reg },
  alreadyOffered: false,
  promptSetting: true,
  registeredHomeSession: true,
  menuEnabled: false,
  ...over,
});

test("the launcher is offered only when every condition of 7.4 holds", () => {
  assert.equal(shouldOfferLauncher(facts()), true);
  const refused: Array<[string, ReturnType<typeof facts>]> = [
    ["resume", facts({}, { source: "resume" })],
    ["clear", facts({}, { source: "clear" })],
    ["compact", facts({}, { source: "compact" })],
    ["sdk-cli", facts({}, { entrypoint: "sdk-cli" })],
    ["no entrypoint", facts({}, { entrypoint: null })],
    ["not interactive", facts({}, { interactive: false })],
    ["after the first prompt", facts({}, { beforeFirstPrompt: false })],
    ["already offered", facts({ alreadyOffered: true })],
    ["setting off", facts({ promptSetting: false })],
    ["launcher disabled", facts({}, { launcherDisabled: true })],
    ["not a home session", facts({ registeredHomeSession: false })],
  ];
  for (const [why, f] of refused) assert.equal(shouldOfferLauncher(f), false, why);
});

test("a client that draws the modv2 menu is offered it only with Headless mode on", () => {
  assert.equal(shouldOfferLauncher(facts({}, { launcherMenu: true })), false, "flag off");
  assert.equal(shouldOfferLauncher(facts({ menuEnabled: true }, { launcherMenu: true })), true, "flag on");
  assert.equal(shouldOfferLauncher(facts({ menuEnabled: true }, { launcherMenu: true, source: "resume" })), false, "every other condition still holds");
  assert.equal(shouldOfferLauncher(facts({}, { launcherMenu: false })), true, "v1's dialog launcher is not gated by the flag");
});

test("registration answers the 7.2 shape, offers the launcher once, and sets no runtime", async () => {
  const res = await register(registration());
  assert.equal(res.status, 200);
  const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await res.json());
  assert.equal(answer.sessionId, "claude-session-1");
  assert.equal(answer.repoRoot, realpathSync(repo));
  assert.equal(answer.created, true);
  assert.equal(answer.offerLauncher, true);
  assert.deepEqual(answer.counts, { running: 0, waiting: 0 });
  assert.equal(answer.minModApi, shared.HOME_DISPATCH_MIN_MOD_API);
  assert.match(answer.dashboardUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);

  const again = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration())).json());
  assert.equal(again.created, false);
  assert.equal(again.offerLauncher, false, "never offered twice in one session");
  const stored = sessions.getHomeSession("claude-session-1");
  assert.ok(stored, "the registration is persisted");
  assert.equal(stored.sessionId, "claude-session-1");
  assert.equal(stored.harness, "claude");
  assert.equal(stored.cwd, repo);
  assert.equal(stored.repoRoot, realpathSync(repo));
  assert.equal(stored.clientVersion, "1.0.0");
  assert.equal(stored.startSource, "startup");
  assert.equal(stored.entrypoint, "cli");
  assert.equal(stored.launcherDisabled, false);
  assert.equal(typeof stored.launcherOfferedAt, "number", "the offer is recorded with its time");
  assert.equal(stored.launcherOfferedAt, stored.startedAt, "offered at the registration that created the row");

  const columns = (openDb().prepare(`PRAGMA table_info(home_dispatch_sessions)`).all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(!columns.some((c) => c.includes("runtime")), "the session record has no runtime");
  assert.equal(registry.snapshot().sessions.length, 0, "registering adds nothing to the session registry");
});

test("a /clear, a late registration and a disabled launcher do not offer the launcher", async () => {
  const cleared = shared.HomeSessionRegistrationAnswerSchema.parse(
    await (await register(registration({ sessionId: "after-clear", source: "clear" }))).json());
  assert.equal(cleared.offerLauncher, false);
  const late = shared.HomeSessionRegistrationAnswerSchema.parse(
    await (await register(registration({ sessionId: "late", beforeFirstPrompt: false }))).json());
  assert.equal(late.offerLauncher, false);
  const disabled = shared.HomeSessionRegistrationAnswerSchema.parse(
    await (await register(registration({ sessionId: "off", launcherDisabled: true }))).json());
  assert.equal(disabled.offerLauncher, false);
});

test("a session outside a repository registers with no repoRoot and is still offered the launcher", async () => {
  const outside = shared.HomeSessionRegistrationAnswerSchema.parse(
    await (await register(registration({ sessionId: "outside", cwd: plain }))).json());
  assert.equal(outside.repoRoot, null);
  assert.equal(outside.offerLauncher, true, "7.4 has no repository condition");
});

test("re-registering from another repository updates the stored metadata and never offers the launcher again", async () => {
  const other = join(home, "other-repo");
  mkdirSync(other);
  execFileSync("git", ["init", "-q", other], { env: FIXTURE_GIT_ENV });
  const first = shared.HomeSessionRegistrationAnswerSchema.parse(
    await (await register(registration({ sessionId: "moves" }))).json());
  assert.equal(first.offerLauncher, true);
  const before = sessions.getHomeSession("moves");
  assert.ok(before);

  const again = shared.HomeSessionRegistrationAnswerSchema.parse(
    await (await register(registration({
      sessionId: "moves", cwd: other, clientVersion: "2.0.0", launcherDisabled: true, source: "resume",
    }))).json());
  assert.equal(again.created, false);
  assert.equal(again.offerLauncher, false, "never offered twice in one session");
  assert.equal(again.repoRoot, realpathSync(other));

  const after = sessions.getHomeSession("moves");
  assert.ok(after);
  assert.equal(after.cwd, other, "cwd follows the latest registration");
  assert.equal(after.repoRoot, realpathSync(other), "repo_root follows the latest registration");
  assert.equal(after.clientVersion, "2.0.0");
  assert.equal(after.launcherDisabled, true);
  assert.equal(after.launcherOfferedAt, before.launcherOfferedAt, "the first offer time is kept");
  assert.equal(after.startedAt, before.startedAt, "the first start time is kept");
  assert.equal(after.startSource, "startup", "the start source records how the session began");
});

// Same-process repeats only. Isolation between processes is SQLite's (`BEGIN IMMEDIATE`), and the
// daemon is the one writer, so this test does not try to prove it.
test("repeat registrations of one session id in one process create one row and offer the launcher once", async () => {
  const body = registration({ sessionId: "racing" });
  const answers = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const res = await register(body);
      assert.equal(res.status, 200);
      return shared.HomeSessionRegistrationAnswerSchema.parse(await res.json());
    }),
  );
  assert.equal(answers.filter((a) => a.created).length, 1);
  assert.equal(answers.filter((a) => a.offerLauncher).length, 1);
  const rows = openDb().prepare(`SELECT COUNT(*) AS n FROM home_dispatch_sessions WHERE session_id = ?`).get("racing") as { n: number };
  assert.equal(rows.n, 1);
});

test("a registration reads, decides and writes while a transaction is open", async () => {
  const db = openDb();
  const originalPrepare = db.prepare.bind(db);
  const openWhenPrepared: Record<string, boolean> = {};
  db.prepare = ((sql: string) => {
    // Every statement of a registration is prepared inside the callback `inTransaction` runs.
    if (/home_dispatch_sessions/.test(sql)) openWhenPrepared[(sql.trim().split(/\s+/)[0] ?? "").toUpperCase()] = db.isTransaction;
    return originalPrepare(sql);
  }) as typeof db.prepare;
  try {
    const res = await register(registration({ sessionId: "in-transaction" }));
    assert.equal(res.status, 200);
  } finally {
    db.prepare = originalPrepare;
  }
  assert.equal(openWhenPrepared.SELECT, true, "the existing-row read runs inside the transaction");
  assert.equal(openWhenPrepared.INSERT, true, "the write runs inside the transaction");
  assert.equal(db.isTransaction, false, "and it is committed afterwards");
  assert.ok(sessions.getHomeSession("in-transaction"), "and the row was written");
});

test("a registered session whose cwd later stops resolving keeps working; re-registering from it is refused", async () => {
  const gone = join(home, "will-vanish");
  mkdirSync(gone);
  assert.equal((await register(registration({ sessionId: "vanishing", cwd: gone }))).status, 200);
  rmSync(gone, { recursive: true });
  const deps = depsWith({});
  assert.equal(sessions.requireHomeSession(deps, "vanishing").ok, true, "a standing session is not locked out by a vanished directory");
  assert.equal((await register(registration({ sessionId: "vanishing", cwd: gone }))).status, 403, "but a registration from it is still refused");
});

test("a malformed registration is a 400 and writes nothing", async () => {
  assert.equal((await register({ sessionId: "x" })).status, 400);
  assert.equal((await register(registration({ source: "weird" }))).status, 400);
  assert.equal(sessions.getHomeSession("x"), null);
});

test("an SDK session is refused with 403 under its Mission id and its harness id, and leaves no row", async () => {
  registry.registerSdkSession({ id: "sdk:worker-1", agent: "claude", name: "worker", cwd: repo, agentSessionId: "harness-worker-1" });
  for (const sessionId of ["sdk:worker-1", "harness-worker-1"]) {
    const res = await register(registration({ sessionId }));
    assert.equal(res.status, 403, sessionId);
    assert.match(((await res.json()) as { error: string }).error, /Mission Control worker/);
    assert.equal(sessions.getHomeSession(sessionId), null);
  }
});

type Deps = Parameters<typeof sessions.workerRefusal>[0];
function depsWith(over: { sessions?: unknown[]; tasks?: unknown[] }): Deps {
  const list = (over.sessions ?? []) as Array<{ id: string; agentSessionId?: string | null; runtime: string }>;
  return {
    registry: {
      getSession: (id: string) => list.find((s) => s.id === id),
      sessionList: () => list,
      listTasks: () => over.tasks ?? [],
    },
  } as unknown as Deps;
}

test("worker rule: a task-bound terminal session is a worker, a discovered one is the person's", () => {
  const terminal = { id: "proc:t:1:1", runtime: "terminal", agentSessionId: "h-1" };
  const bound = depsWith({ sessions: [terminal], tasks: [{ sessionId: "proc:t:1:1", status: "running", worktreePath: null, extraRepos: [] }] });
  assert.match(sessions.workerRefusal(bound, "h-1", undefined)?.reason ?? "", /bound to a Mission Control task/);
  assert.equal(sessions.workerRefusal(depsWith({ sessions: [terminal] }), "h-1", undefined), null);
  for (const status of ["done", "failed", "cancelled"]) {
    const finished = depsWith({ sessions: [terminal], tasks: [{ sessionId: "proc:t:1:1", status, worktreePath: null, extraRepos: [] }] });
    assert.equal(sessions.workerRefusal(finished, "h-1", undefined), null, `a ${status} task no longer binds the session`);
  }
  const sdk = depsWith({ sessions: [{ id: "sdk:old", runtime: "sdk" }], tasks: [{ sessionId: "sdk:old", status: "done", worktreePath: null, extraRepos: [] }] });
  assert.ok(sessions.workerRefusal(sdk, "sdk:old", undefined), "an SDK session stays a worker after its task finishes");
  assert.equal(sessions.workerRefusal(depsWith({}), "never-seen", undefined), null);
});

test("worker rule: a cwd inside a live task worktree is refused by real path, a sibling or finished task is not", () => {
  const tree = join(home, "trees", "add");
  const sibling = join(home, "trees", "add-widgets");
  const extra = join(home, "trees", "extra");
  for (const d of [tree, sibling, extra, join(tree, "src")]) mkdirSync(d, { recursive: true });
  const task = (status: string, worktreePath: string | null, extraTree: string | null = null) => ({
    sessionId: null, status, worktreePath, extraRepos: extraTree ? [{ worktreePath: extraTree }] : [],
  });
  const live = depsWith({ tasks: [task("running", tree, extra)] });
  assert.ok(sessions.workerRefusal(live, "s", join(tree, "src")), "inside the worktree");
  assert.ok(sessions.workerRefusal(live, "s", tree), "the worktree itself");
  assert.ok(sessions.workerRefusal(live, "s", extra), "an attached repository's worktree");
  assert.equal(sessions.workerRefusal(live, "s", sibling), null, "a name prefix is not containment");
  const dotted = join(tree, "..notes");
  mkdirSync(dotted);
  assert.ok(sessions.workerRefusal(live, "s", dotted), "a child whose name begins with two dots is inside the worktree");
  assert.equal(sessions.workerRefusal(live, "s", join(tree, "..")), null, "the parent directory is outside it");
  for (const status of ["done", "failed", "cancelled"]) {
    assert.equal(sessions.workerRefusal(depsWith({ tasks: [task(status, tree)] }), "s", tree), null, status);
  }
});

test("registration from a symlink into a live task worktree is a 403 and leaves no row", async () => {
  const tree = join(home, "trees-link", "live");
  mkdirSync(join(tree, "src"), { recursive: true });
  const link = join(home, "innocent-looking-link");
  symlinkSync(join(tree, "src"), link);
  const liveTask = { sessionId: null, status: "running", worktreePath: tree, extraRepos: [] };
  const original = registry.listTasks;
  registry.listTasks = (() => [liveTask]) as unknown as typeof registry.listTasks;
  try {
    const res = await register(registration({ sessionId: "via-symlink", cwd: link }));
    assert.equal(res.status, 403);
    assert.match(((await res.json()) as { error: string }).error, /inside the worktree/);
    assert.equal(sessions.getHomeSession("via-symlink"), null);
    // The same task no longer holds the path once it is finished.
    liveTask.status = "done";
    assert.equal((await register(registration({ sessionId: "via-symlink", cwd: link }))).status, 200);
  } finally {
    registry.listTasks = original;
  }
});

test("a cwd that cannot be fully resolved is refused: missing, or a dangling symlink into a live worktree", async () => {
  const tree = join(home, "trees-dangling", "live");
  mkdirSync(tree, { recursive: true });
  const dangling = join(home, "dangling-link");
  symlinkSync(join(tree, "will", "exist", "later"), dangling);
  const original = registry.listTasks;
  registry.listTasks = (() => [{ sessionId: null, status: "running", worktreePath: tree, extraRepos: [] }]) as unknown as typeof registry.listTasks;
  try {
    for (const [sessionId, cwd] of [
      ["dangling-last", dangling],
      ["dangling-below", join(dangling, "deeper")],
      ["missing", join(home, "never", "created")],
    ] as const) {
      const res = await register(registration({ sessionId, cwd }));
      assert.equal(res.status, 403, cwd);
      assert.match(((await res.json()) as { error: string }).error, /cannot be resolved/);
      assert.equal(sessions.getHomeSession(sessionId), null);
    }
  } finally {
    registry.listTasks = original;
  }
});

test("a cwd that cannot be resolved (a symlink loop) fails closed instead of comparing its spelling", async () => {
  const a = join(home, "loop-a");
  const b = join(home, "loop-b");
  symlinkSync(b, a);
  symlinkSync(a, b);
  const original = registry.listTasks;
  registry.listTasks = (() => [{ sessionId: null, status: "running", worktreePath: join(home, "trees-link", "live"), extraRepos: [] }]) as unknown as typeof registry.listTasks;
  try {
    const res = await register(registration({ sessionId: "loop", cwd: join(a, "x") }));
    assert.equal(res.status, 403);
    assert.equal(sessions.getHomeSession("loop"), null);
  } finally {
    registry.listTasks = original;
  }
});

test("a session bound to a task while the repository lookup was awaited is refused at the write", async () => {
  const originalTasks = registry.listTasks;
  const originalGet = registry.getSession;
  let calls = 0;
  registry.getSession = ((id: string) => (id === "racer" ? { id: "racer", runtime: "terminal", agentSessionId: null } : undefined)) as unknown as typeof registry.getSession;
  registry.listTasks = (() => (++calls === 1 ? [] : [{ sessionId: "racer", status: "running", worktreePath: null, extraRepos: [] }])) as unknown as typeof registry.listTasks;
  try {
    const res = await register(registration({ sessionId: "racer" }));
    assert.equal(res.status, 403, "the second check, at the write, refuses");
    assert.ok(calls >= 2);
    assert.equal(sessions.getHomeSession("racer"), null, "nothing was recorded");
  } finally {
    registry.listTasks = originalTasks;
    registry.getSession = originalGet;
  }
});

test("task rules: the narrow read rule scopes the worker route and the cli; a home session follows and messages any task", () => {
  const home1 = { surface: "home-session" as const, sessionId: "s", repoRoot: repo };
  const cli = { surface: "cli" as const, repoRoot: repo };
  const own = { originSurface: "home-session" as const, originRepo: repo };
  const other = { originSurface: "home-session" as const, originRepo: plain };
  const mctl = { originSurface: "mctl" as const, originRepo: repo };
  const dashboard = { originSurface: null, originRepo: null };

  // The narrow rule, kept for the worker-id launch-context route and the command line.
  assert.equal(sessions.canReadTask(home1, own), null);
  assert.equal(sessions.canReadTask(home1, mctl), null);
  assert.equal(sessions.canReadTask(home1, other)?.status, 403);
  assert.equal(sessions.canReadTask(home1, dashboard)?.status, 403);
  assert.match(sessions.canReadTask(home1, dashboard)?.reason ?? "", /dashboard task/, "no misleading repository reason");
  assert.match(sessions.canReadTask(home1, other)?.reason ?? "", /different repository/);
  assert.equal(sessions.canReadTask(home1, other, { residentVisible: true }), null, "a resident run the session can see");
  assert.equal(sessions.canAnswerTask(home1, own), null);

  // The follow and message rule: the inbox is global, so a home session reaches every origin.
  for (const task of [own, other, mctl, dashboard]) {
    assert.equal(sessions.canFollowTask(home1, task), null);
    assert.equal(sessions.canMessageTask(home1, task), null);
  }

  assert.equal(sessions.canReadTask(cli, own), null, "the cli reads home-session tasks of the named repository");
  assert.equal(sessions.canReadTask(cli, mctl), null);
  assert.equal(sessions.canReadTask(cli, other)?.status, 403);
  assert.equal(sessions.canReadTask(cli, dashboard)?.status, 403);
  assert.equal(sessions.canFollowTask(cli, dashboard)?.status, 403, "the cli follow rule is its read rule");
  assert.equal(sessions.canFollowTask(cli, other)?.status, 403);
  assert.equal(sessions.canAnswerTask(cli, mctl), null);
  assert.equal(sessions.canAnswerTask(cli, own)?.status, 403, "the cli never answers a home session's task");
  assert.equal(sessions.canMessageTask(cli, mctl)?.status, 403, "the cli never messages a session");
});

test("task rules: a session outside a repository reads its own tasks and not another such session's", () => {
  const bare = { surface: "home-session" as const, sessionId: "s-bare", repoRoot: null };
  const mine = { originSurface: "home-session" as const, originRepo: null, originSessionId: "s-bare" };
  const theirs = { originSurface: "home-session" as const, originRepo: null, originSessionId: "s-other" };
  assert.equal(sessions.canReadTask(bare, mine), null);
  assert.equal(sessions.canAnswerTask(bare, mine), null);
  assert.equal(sessions.canMessageTask(bare, mine), null);
  assert.equal(sessions.canReadTask(bare, theirs)?.status, 403);
  assert.match(sessions.canReadTask(bare, theirs)?.reason ?? "", /outside a repository/);
  assert.equal(sessions.canFollowTask(bare, theirs), null, "a session outside a repository still follows the global inbox");
  assert.equal(sessions.canReadTask(bare, { originSurface: "home-session", originRepo: repo, originSessionId: "s-other" })?.status, 403,
    "another session's repository task is not read from outside a repository");
  assert.equal(sessions.canReadTask(bare, { originSurface: "home-session", originRepo: repo, originSessionId: "s-bare" }), null,
    "its own task is read wherever it is registered");
  assert.equal(sessions.canReadTask({ surface: "cli", repoRoot: null }, mine)?.status, 403, "the cli must name a repository");
});

test("task rules: a session reads its own task after registering from another repository", () => {
  const moved = { surface: "home-session" as const, sessionId: "s-moved", repoRoot: plain };
  const started = { originSurface: "home-session" as const, originRepo: repo, originSessionId: "s-moved" };
  assert.equal(sessions.canReadTask(moved, started), null, "origin session is its own allowed path");
  assert.equal(sessions.canAnswerTask(moved, started), null);
  assert.equal(sessions.canMessageTask(moved, started), null);
  const someoneElses = { ...started, originSessionId: "s-other" };
  assert.equal(sessions.canReadTask(moved, someoneElses)?.status, 403, "the repository rule still applies to others' tasks");
  assert.equal(sessions.canReadTask({ ...moved, repoRoot: repo }, someoneElses), null, "same repository still reads");
  assert.equal(sessions.canReadTask({ surface: "cli", repoRoot: plain }, started)?.status, 403, "the cli is unchanged");
});

test("requireHomeSession refuses an unregistered id and a registered session that became a worker", async () => {
  const deps = depsWith({});
  const unknown = sessions.requireHomeSession(deps, "ghost");
  assert.equal(unknown.ok, false);
  await register(registration({ sessionId: "reg-1" }));
  assert.equal(sessions.requireHomeSession(deps, "reg-1").ok, true);
  const bound = depsWith({ sessions: [{ id: "reg-1", runtime: "sdk" }] });
  const refused = sessions.requireHomeSession(bound, "reg-1");
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.refusal.status, 403);
});

test("flag off: registration is the disabled 404 and writes nothing", async () => {
  setFlag(false);
  const res = await register(registration({ sessionId: "off-flag" }));
  assert.equal(res.status, 404);
  assert.equal(sessions.getHomeSession("off-flag"), null);
});

test("registration auto-trusts the session's repository once, and says so only that time", async () => {
  const { setWorkflowPolicy, getWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [], autoTrustRepos: true });
  const root = realpathSync(repo);

  const first = await (await register(registration())).json();
  assert.deepEqual(first.trust, { repoTrusted: true, autoTrusted: true, liveEnabled: true });
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [root]);

  const again = await (await register(registration({ sessionId: "claude-session-2" }))).json();
  assert.deepEqual(again.trust, { repoTrusted: true, autoTrusted: false, liveEnabled: true });
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [root], "no duplicate entry");
});

test("re-registering an existing session never restores a repository the operator removed", async () => {
  const { setWorkflowPolicy, getWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [], autoTrustRepos: true });
  const first = await (await register(registration({ sessionId: "revoke-1" }))).json();
  assert.equal(first.trust.autoTrusted, true);

  // The operator takes the repository back while auto-trust stays on.
  setWorkflowPolicy({ repoAllowlist: [] });
  const retry = await (await register(registration({ sessionId: "revoke-1" }))).json();
  assert.equal(retry.created, false);
  assert.deepEqual(retry.trust, { repoTrusted: false, autoTrusted: false, liveEnabled: true });
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [], "a retry or a poll after a restart grants nothing");

  // A different, new session in the same repository is a first registration and trusts it again.
  const fresh = await (await register(registration({ sessionId: "revoke-2" }))).json();
  assert.equal(fresh.trust.autoTrusted, true);
});

test("auto-trust leaves the allowlist alone when it is off, and never turns Live delivery back on", async () => {
  const { setWorkflowPolicy, getWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [], autoTrustRepos: false });
  const off = await (await register(registration())).json();
  assert.deepEqual(off.trust, { repoTrusted: false, autoTrusted: false, liveEnabled: true });
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);

  openDb().exec(`DELETE FROM home_dispatch_sessions`);
  setWorkflowPolicy({ liveEnabled: false, repoAllowlist: [], autoTrustRepos: true });
  const liveOff = await (await register(registration())).json();
  assert.deepEqual(liveOff.trust, { repoTrusted: true, autoTrusted: true, liveEnabled: false });
  assert.equal(getWorkflowPolicy().liveEnabled, false);
});

test("a session outside a repository trusts nothing and its answer carries no trust block", async () => {
  const { setWorkflowPolicy, getWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [], autoTrustRepos: true });
  const answer = await (await register(registration({ cwd: plain }))).json();
  assert.equal(answer.trust, undefined);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);
});

test("registration tells the mod the launcher menu and shortcuts follow headless-mode alone", async () => {
  const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "one-flag" }))).json());
  assert.equal(answer.launcherMenu, true);
  assert.equal(answer.keyboardShortcuts, true);
});

test("a fresh interactive v2 session is offered the startup menu with only headless-mode on", async () => {
  const answer = shared.HomeSessionRegistrationAnswerSchema.parse(
    await (await register(registration({ sessionId: "v2-startup", launcherMenu: true }))).json(),
  );
  assert.equal(answer.offerLauncher, true);
  assert.equal(answer.launcherMenu, true);
});

/* ------------------------------------------------ the agent setup block (docs/repo-setup.md) */

const setRepoSetup = (enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "repo-setup", enabled }).ok, true);

/** A checkout with one commit and neither setup file, so its view says `show`. */
function needsSetup(name: string): string {
  const dir = join(home, name);
  mkdirSync(dir);
  return initRepoNeedingSetup(dir);
}

test("the repoSetup block rides only a created, interactive startup registration before its first prompt", async () => {
  const dir = needsSetup("needs-setup");
  setRepoSetup(false);
  // This test is about which registrations carry the block, not about the 500 ms budget, which
  // the slow-git test below covers: a loaded machine must not turn the block into a timeout.
  sessions.setRepoSetupRegistrationBudgetForTesting(30_000);
  try {
    const off = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "setup-off", cwd: dir }))).json());
    assert.equal(off.repoSetup, undefined, "flag off: no block");

    setRepoSetup(true);
    const on = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "setup-on", cwd: dir }))).json());
    assert.deepEqual(on.repoSetup, {
      repoName: "needs-setup",
      reasons: ["no-agents-md", "no-memory-index"],
      line: "needs-setup is not set up for agents: no AGENTS.md · no memory index",
    });

    const again = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "setup-on", cwd: dir }))).json());
    assert.equal(again.created, false);
    assert.equal(again.repoSetup, undefined, "a re-registration draws no second row");

    for (const [id, over] of [
      ["setup-resume", { source: "resume" }],
      ["setup-clear", { source: "clear" }],
      ["setup-print", { interactive: false }],
      ["setup-prompted", { beforeFirstPrompt: false }],
      ["setup-plain", { cwd: plain }],
    ] as const) {
      const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: id, cwd: dir, ...over }))).json());
      assert.equal(answer.repoSetup, undefined, id);
    }
  } finally {
    setRepoSetup(false);
    sessions.setRepoSetupRegistrationBudgetForTesting(null);
  }
});

test("a repository whose view is hidden carries no block", async () => {
  const dir = needsSetup("said-never");
  const { recordRepoSetupChoice } = await import("../src/server/repo-setup/state.ts");
  recordRepoSetupChoice(dir, "never");
  setRepoSetup(true);
  try {
    const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "setup-never", cwd: dir }))).json());
    assert.equal(answer.repoSetup, undefined);
  } finally {
    setRepoSetup(false);
  }
});

/**
 * Run `body` with a `git` first on PATH that forwards every call to the real one except the setup
 * check's tree listing, which runs `onListing` (a shell fragment) first. Restores the environment.
 */
async function withListingShim(onListing: string, body: () => Promise<void>): Promise<void> {
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const bin = join(home, `bin-${++shimCounter}`);
  mkdirSync(bin);
  const { chmodSync, writeFileSync } = await import("node:fs");
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *" ls-tree "*) ${onListing} ;; esac\nexec '${realGit}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  const override = process.env.MISSION_GIT_BIN;
  process.env.PATH = `${bin}:${path ?? ""}`;
  process.env.MISSION_GIT_BIN = join(bin, "git");
  try {
    await body();
  } finally {
    process.env.PATH = path;
    if (override === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = override;
  }
}
let shimCounter = 0;

const pendingRead = (body: unknown) =>
  app.request("/dispatch/repo-setup/pending", { method: "POST", headers, body: JSON.stringify(body) });

test("a setup check slower than 500 ms answers repoSetupPending promptly, and the pending read then returns the block", async () => {
  const dir = needsSetup("slow-then-block");
  // Every listing takes 1 s, so the view misses the 500 ms deadline and still finishes.
  await withListingShim("sleep 1", async () => {
    setRepoSetup(true);
    pendingView.setRepoSetupPendingTimingForTesting({ readWaitMs: 30_000 });
    try {
      const started = Date.now();
      const res = await register(registration({ sessionId: "setup-slow", cwd: dir }));
      const elapsed = Date.now() - started;
      assert.equal(res.status, 200);
      const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await res.json());
      assert.equal(answer.repoSetup, undefined, "the inline block is omitted");
      assert.equal(answer.repoSetupPending, true);
      assert.equal(answer.created, true, "registration itself succeeded");
      assert.ok(elapsed < 2_500, `registration answered in ${elapsed} ms`);

      const read = await pendingRead({ sessionId: "setup-slow" });
      assert.equal(read.status, 200);
      assert.deepEqual(repoSetupShared.HomeRepoSetupPendingAnswerSchema.parse(await read.json()), {
        repoSetup: {
          repoName: "slow-then-block",
          reasons: ["no-agents-md", "no-memory-index"],
          line: "slow-then-block is not set up for agents: no AGENTS.md · no memory index",
        },
      });
    } finally {
      pendingView.setRepoSetupPendingTimingForTesting(null);
      setRepoSetup(false);
    }
  });
});

/** A promise a test settles by hand. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/**
 * Register a session whose setup view is a promise the test settles, with the daemon's `setTimeout`
 * (so the registration's real 500 ms budget timer) under the test's control, and return the answer.
 * `tickMs` of mock time pass first; `finishAtTick` says whether the view finishes before that
 * deadline fires (it finishes at `tickMs - 1` of 500) or only after it.
 */
async function registerOnControlledClock(id: string, dir: string, view: unknown, finishBeforeDeadline: boolean) {
  const gate = deferred<unknown>();
  const started = deferred<void>();
  // The view starts synchronously before the budget timer is set, so the clock is mocked in time for it.
  sessions.setRepoSetupRegistrationViewForTesting({
    view: () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      started.resolve();
      return gate.promise as never;
    },
  });
  const response = register(registration({ sessionId: id, cwd: dir }));
  await started.promise;
  try {
    if (finishBeforeDeadline) {
      mock.timers.tick(499);
      gate.resolve(view);
    } else {
      mock.timers.tick(500);
    }
    return { answer: shared.HomeSessionRegistrationAnswerSchema.parse(await (await response).json()), release: () => gate.resolve(view) };
  } finally {
    mock.timers.reset();
  }
}

test("registration applies the real 500 ms deadline: a view at 499 ms is inline, one at 500 ms is pending", async () => {
  assert.equal((await import("../src/server/repo-setup/state.ts")).REPO_SETUP_REGISTRATION_BUDGET_MS, 500);
  const dir = needsSetup("deadline-edges");
  const { repoSetupView } = await import("../src/server/repo-setup/state.ts");
  const real = await repoSetupView(dir);
  assert.equal(real.prompt.show, true);
  setRepoSetup(true);
  pendingView.setRepoSetupPendingTimingForTesting({ readWaitMs: 30_000, lifetimeMs: 60_000 });
  try {
    const before = await registerOnControlledClock("edge-before", dir, real, true);
    assert.equal(before.answer.repoSetup?.repoName, "deadline-edges", "a view that finished at 499 ms is inline");
    assert.equal(before.answer.repoSetupPending, undefined);
    assert.equal(pendingView.hasPendingRepoSetupView("edge-before"), false);

    const after = await registerOnControlledClock("edge-after", dir, real, false);
    assert.equal(after.answer.repoSetup, undefined, "a view still running at 500 ms is not inline");
    assert.equal(after.answer.repoSetupPending, true);
    assert.equal(after.answer.created, true, "registration answered at the deadline without waiting for the view");
    assert.equal(pendingView.hasPendingRepoSetupView("edge-after"), true);
    // The view was not aborted: the read gets it once it finishes.
    after.release();
    const read = repoSetupShared.HomeRepoSetupPendingAnswerSchema.parse(await (await pendingRead({ sessionId: "edge-after" })).json());
    assert.equal(read.repoSetup?.repoName, "deadline-edges");
  } finally {
    mock.timers.reset();
    sessions.setRepoSetupRegistrationViewForTesting(null);
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("edge-after");
    setRepoSetup(false);
  }
});

test("a pending read answers nothing when the session re-registered from another repository while it waited", async () => {
  const dirA = needsSetup("moved-from");
  const dirB = needsSetup("moved-to");
  const { repoSetupView } = await import("../src/server/repo-setup/state.ts");
  const real = await repoSetupView(dirA);
  const open = deferred<unknown>();
  setRepoSetup(true);
  pendingView.setRepoSetupPendingTimingForTesting({ readWaitMs: 30_000, lifetimeMs: 60_000 });
  sessions.setRepoSetupRegistrationViewForTesting({ view: () => open.promise as never });
  try {
    const first = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "moves", cwd: dirA }))).json());
    assert.equal(first.repoSetupPending, true);
    const read = pendingRead({ sessionId: "moves" });
    // The session registers again from the other repository (a plain re-registration: no second entry).
    const again = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "moves", cwd: dirB, source: "resume" }))).json());
    assert.equal(again.created, false);
    assert.equal(again.repoRoot?.endsWith("moved-to"), true, "the stored session now belongs to the other repository");
    open.resolve(real);
    assert.deepEqual(await (await read).json(), {}, "the first repository's block is not answered for the moved session");
  } finally {
    open.resolve(real);
    sessions.setRepoSetupRegistrationViewForTesting(null);
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("moves");
    setRepoSetup(false);
  }
});

test("the pending read's real wait fits the mod's request deadline, and the lifetime outlasts a read waiting on it", async () => {
  const { REQUEST_DEADLINE_MS } = await import("../src/modv2/hooks/daemon.ts");
  assert.ok(pendingView.REPO_SETUP_PENDING_READ_WAIT_MS > 3_000, "the wait is longer than the old 3 s, which dropped slow views");
  assert.ok(
    pendingView.REPO_SETUP_PENDING_READ_WAIT_MS + pendingView.REPO_SETUP_PENDING_STOP_WAIT_MS <= REQUEST_DEADLINE_MS - 1_000,
    `the read answers at its cap, ${pendingView.REPO_SETUP_PENDING_READ_WAIT_MS} ms, plus the stop wait, with a second to spare inside the mod's ${REQUEST_DEADLINE_MS} ms deadline`,
  );
  assert.ok(
    pendingView.REPO_SETUP_PENDING_LIFETIME_MS >= pendingView.REPO_SETUP_PENDING_READ_WAIT_MS + 30_000,
    "a read that began 30 s after the deadline still has its whole wait before the entry leaves",
  );
});

test("a view slower than the old 3 s read wait but under the cap still answers the block, and nothing is left running", async () => {
  const dir = needsSetup("slower-than-3s");
  const { repoSetupView } = await import("../src/server/repo-setup/state.ts");
  const real = await repoSetupView(dir);
  const open = deferred<unknown>();
  const signals: AbortSignal[] = [];
  setRepoSetup(true);
  // The real timing stays: no override of the read wait or the lifetime.
  sessions.setRepoSetupRegistrationViewForTesting({
    view: (_root, options) => {
      if (options.signal) signals.push(options.signal);
      return open.promise as never;
    },
  });
  const opener = setTimeout(() => open.resolve(real), 3_500);
  try {
    const first = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "slower", cwd: dir }))).json());
    assert.equal(first.repoSetupPending, true);
    const started = Date.now();
    const read = await pendingRead({ sessionId: "slower" });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 2_500 && elapsed < pendingView.REPO_SETUP_PENDING_READ_WAIT_MS, `the read waited for the view, ${elapsed} ms`);
    assert.equal(
      repoSetupShared.HomeRepoSetupPendingAnswerSchema.parse(await read.json()).repoSetup?.repoName,
      "slower-than-3s",
      "a view slower than 3 s is not lost",
    );
    assert.equal(signals.some((signal) => signal.aborted), false, "the read does not stop a view that finished");
    pendingView.dropPendingRepoSetupView("slower");
    assert.ok(signals.length > 0 && signals.every((signal) => signal.aborted), "the entry's end stops everything the view started");
  } finally {
    clearTimeout(opener);
    open.resolve(real);
    sessions.setRepoSetupRegistrationViewForTesting(null);
    pendingView.dropPendingRepoSetupView("slower");
    setRepoSetup(false);
  }
});

test("a view still running at the read's cap answers {}, and its git calls stop with the read", async () => {
  const dir = needsSetup("past-the-cap");
  const { repoSetupView } = await import("../src/server/repo-setup/state.ts");
  const real = await repoSetupView(dir);
  assert.equal(real.prompt.show, true);
  const never = deferred<unknown>();
  const signals: AbortSignal[] = [];
  setRepoSetup(true);
  // A short cap stands in for the real 8 s, which the constants test above pins.
  pendingView.setRepoSetupPendingTimingForTesting({ readWaitMs: 400, lifetimeMs: 60_000 });
  sessions.setRepoSetupRegistrationViewForTesting({
    view: (_root, options) => {
      if (options.signal) signals.push(options.signal);
      return never.promise as never;
    },
  });
  try {
    const first = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "capped", cwd: dir }))).json());
    assert.equal(first.repoSetupPending, true);
    // A valid, showing view that arrives just after the 400 ms cap, which the read has already answered {} for.
    const late = setTimeout(() => never.resolve(real), 600);
    const started = Date.now();
    const read = await pendingRead({ sessionId: "capped" });
    clearTimeout(late);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 350 && elapsed < 2_000, `the read waited its 400 ms cap, then answered: ${elapsed} ms`);
    assert.deepEqual(await read.json(), {});
    assert.equal(pendingView.hasPendingRepoSetupView("capped"), false, "the read that reached its cap ended the entry");
    assert.ok(signals.length > 0 && signals.every((signal) => signal.aborted), "no git call outlives the read that waited on it");
    never.resolve(real);
    assert.deepEqual(await (await pendingRead({ sessionId: "capped" })).json(), {}, "a result that arrives after the cap is not answered");
  } finally {
    never.resolve(null);
    sessions.setRepoSetupRegistrationViewForTesting(null);
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("capped");
    setRepoSetup(false);
  }
});

test("registration returns at the real 500 ms budget while the setup view is still running", async () => {
  const dir = needsSetup("real-budget");
  // Each tree listing takes 4 s, so a registration that waited for the view could not answer in 2 s.
  await withListingShim("sleep 4", async () => {
    setRepoSetup(true);
    try {
      const started = Date.now();
      const res = await register(registration({ sessionId: "setup-real-budget", cwd: dir }));
      const elapsed = Date.now() - started;
      const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await res.json());
      assert.equal(answer.repoSetupPending, true);
      assert.equal(answer.repoSetup, undefined);
      assert.ok(elapsed >= 450 && elapsed < 2_000, `registration answered in ${elapsed} ms`);
      assert.equal(pendingView.hasPendingRepoSetupView("setup-real-budget"), true);
    } finally {
      pendingView.dropPendingRepoSetupView("setup-real-budget");
      setRepoSetup(false);
    }
  });
});

test("a view within the budget carries the block inline and leaves nothing to read", async () => {
  const dir = needsSetup("inline-block");
  setRepoSetup(true);
  sessions.setRepoSetupRegistrationBudgetForTesting(30_000);
  try {
    const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "setup-inline", cwd: dir }))).json());
    assert.equal(answer.repoSetup?.repoName, "inline-block");
    assert.equal(answer.repoSetupPending, undefined);
    assert.deepEqual(await (await pendingRead({ sessionId: "setup-inline" })).json(), {}, "no stored result");
  } finally {
    sessions.setRepoSetupRegistrationBudgetForTesting(null);
    setRepoSetup(false);
  }
});

test("the pending read answers no block when the late view says hide, and for sessions that were never eligible", async () => {
  const hidden = needsSetup("late-never");
  const { recordRepoSetupChoice } = await import("../src/server/repo-setup/state.ts");
  recordRepoSetupChoice(hidden, "never");
  const dir = needsSetup("not-eligible");
  await withListingShim("sleep 1", async () => {
    setRepoSetup(true);
    pendingView.setRepoSetupPendingTimingForTesting({ readWaitMs: 30_000 });
    try {
      const late = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "late-hidden", cwd: hidden }))).json());
      assert.equal(late.repoSetupPending, true, "the daemon cannot know yet that the view will hide");
      assert.deepEqual(await (await pendingRead({ sessionId: "late-hidden" })).json(), {}, "the view says hide");

      // Registered, but not an eligible first registration: no entry, so `{}`, with no pending flag.
      for (const [id, over] of [
        ["pending-resume", { source: "resume" }],
        ["pending-print", { interactive: false }],
        ["pending-prompted", { beforeFirstPrompt: false }],
        ["pending-plain", { cwd: plain }],
      ] as const) {
        const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: id, cwd: dir, ...over }))).json());
        assert.equal(answer.repoSetupPending, undefined, id);
        const read = await pendingRead({ sessionId: id });
        assert.equal(read.status, 200, id);
        assert.deepEqual(await read.json(), {}, id);
      }
      // A re-registration of a session that has an entry draws no second one, and the entry is the first's.
      const again = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "late-hidden", cwd: dir }))).json());
      assert.equal(again.created, false);
      assert.equal(again.repoSetupPending, undefined);
      assert.equal(pendingView.hasPendingRepoSetupView("late-hidden"), true, "a plain re-registration leaves the first's entry alone");
      pendingView.dropPendingRepoSetupView("late-hidden");
    } finally {
      pendingView.setRepoSetupPendingTimingForTesting(null);
      setRepoSetup(false);
    }
  });
});

test("the pending read answers {} for an unknown session, refuses a bad body, and answers 404 with repo-setup off", async () => {
  const dir = needsSetup("read-refusals");
  assert.equal((await register(registration({ sessionId: "read-known", cwd: dir }))).status, 200);
  setRepoSetup(true);
  try {
    const unknown = await pendingRead({ sessionId: "nobody" });
    assert.equal(unknown.status, 200, "an unregistered session behaves like an ineligible one");
    assert.deepEqual(await unknown.json(), {});
    assert.equal((await pendingRead({})).status, 400);
    assert.equal((await pendingRead({ sessionId: "read-known" })).status, 200);
  } finally {
    setRepoSetup(false);
  }
  const off = await pendingRead({ sessionId: "read-known" });
  assert.equal(off.status, 404);
  assert.deepEqual(await off.json(), { error: "This feature is disabled.", feature: "repo-setup" });
  const noSuch = await pendingRead({ sessionId: "nobody" });
  assert.equal(noSuch.status, 404, "an unknown session answers the same 404 with the flag off");
  setFlag(false);
  const headless = await pendingRead({ sessionId: "read-known" });
  assert.equal(headless.status, 404);
  assert.equal(((await headless.json()) as { feature: string }).feature, "headless-mode");
});

test("the pending read answers the stored session's result only", async () => {
  const dir = needsSetup("owner-only");
  await withListingShim("sleep 1", async () => {
    setRepoSetup(true);
    pendingView.setRepoSetupPendingTimingForTesting({ readWaitMs: 30_000, lifetimeMs: 60_000 });
    try {
      const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "pending-owner", cwd: dir }))).json());
      assert.equal(answer.repoSetupPending, true);
      // Another registered session (same repository) has no entry of its own.
      assert.equal((await register(registration({ sessionId: "pending-other", cwd: dir, source: "resume" }))).status, 200);
      assert.deepEqual(await (await pendingRead({ sessionId: "pending-other" })).json(), {});
      const own = repoSetupShared.HomeRepoSetupPendingAnswerSchema.parse(await (await pendingRead({ sessionId: "pending-owner" })).json());
      assert.equal(own.repoSetup?.repoName, "owner-only");
      pendingView.dropPendingRepoSetupView("pending-owner");
    } finally {
      pendingView.setRepoSetupPendingTimingForTesting(null);
      setRepoSetup(false);
    }
  });
});

test("no git call outlives the stored result", async () => {
  const dir = needsSetup("no-leak");
  const pidFile = join(home, "listing.pid");
  const { existsSync, readFileSync } = await import("node:fs");
  const waitFor = async (check: () => boolean, ms: number): Promise<boolean> => {
    for (let waited = 0; waited < ms; waited += 50) {
      if (check()) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return check();
  };
  // The tree listing hangs for 30 s, as a real child that records its pid and keeps it.
  await withListingShim(`echo $$ > '${pidFile}'; exec sleep 30`, async () => {
    setRepoSetup(true);
    // A deadline long enough that the check has reached the listing before it passes, so the
    // lifetime that follows always has a running git call to stop.
    sessions.setRepoSetupRegistrationBudgetForTesting(5_000);
    pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 2_000 });
    try {
      const answer = shared.HomeSessionRegistrationAnswerSchema.parse(await (await register(registration({ sessionId: "setup-leak", cwd: dir }))).json());
      assert.equal(answer.repoSetupPending, true);
      assert.equal(await waitFor(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8").trim()) > 0, 10_000), true, "the listing started");
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      const alive = (): boolean => {
        try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
      };
      assert.equal(alive(), true, "the git listing runs while its result is stored");
      assert.equal(await waitFor(() => !pendingView.hasPendingRepoSetupView("setup-leak"), 10_000), true, "the stored result expired");
      assert.equal(await waitFor(() => !alive(), 10_000), true, `the git listing (pid ${pid}) was stopped with the result`);
      assert.deepEqual(await (await pendingRead({ sessionId: "setup-leak" })).json(), {}, "an expired result answers nothing");
    } finally {
      pendingView.setRepoSetupPendingTimingForTesting(null);
      sessions.setRepoSetupRegistrationBudgetForTesting(null);
      setRepoSetup(false);
    }
  });
});
