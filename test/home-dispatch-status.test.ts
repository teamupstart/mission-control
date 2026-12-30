// Headless mode: the global block of the inbox, the shared status formatter and `mctl status`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-dispatch-status-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { HomeDispatchInboxSchema, HomeDispatchGlobalSchema } = await import("../src/shared/home-dispatch.ts");
const { statusLine, statusLines } = await import("../src/shared/home-dispatch-status.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { runCli } = await import("../src/cli/index.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflowRouter: createTestWorkflowRouter(),
});
const token = ensureToken();
const headers = { host: "127.0.0.1:7317", "x-harness-token": token, "content-type": "application/json" };
const cliHeaders = { ...headers, "x-harness-surface": "cli" };

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
});

function addTask(over: Parameters<typeof mkTask>[0] & { id: string }, origin: { repo: string; session: string } | null): void {
  registry.upsertTask(mkTask({ title: over.id, createdAt: 1_000, updatedAt: 1_000, ...over }));
  openDb()
    .prepare(`UPDATE tasks SET origin_surface = ?, origin_repo = ?, origin_session_id = ? WHERE id = ?`)
    .run(origin ? "home-session" : null, origin?.repo ?? null, origin?.session ?? null, over.id);
}

const sample = { running: 3, waiting: 1, blocked: 0, queued: 0, ready: 0, slots: { used: 4, ceiling: 20 } };

test("statusLine words the compact string once, hiding empty extras and keeping slots last", () => {
  assert.equal(statusLine(sample), "Mission Control  3 running · 1 waiting · 4/20 slots");
  assert.equal(
    statusLine({ ...sample, blocked: 2, ready: 5, queued: 7 }),
    "Mission Control  3 running · 1 waiting · 2 blocked · 5 ready · 7 queued · 4/20 slots",
  );
  assert.equal(statusLine({ ...sample, running: 0, waiting: 0 }), "Mission Control  0 running · 0 waiting · 4/20 slots");
  assert.deepEqual(statusLines(sample).slice(0, 3), ["Mission Control", "  running  3", "  waiting  1"]);
  assert.equal(statusLines(sample).at(-1), "  slots    4/20");
});

test("the inbox lists every task, and its global block and counts come from that one list", async () => {
  const dir = join(home, "repo");
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  const reg = await app.request("/dispatch/sessions", {
    method: "POST", headers,
    body: JSON.stringify({
      sessionId: "home-1", harness: "claude", cwd: dir, clientVersion: "1.0.0", source: "startup", entrypoint: "cli",
      interactive: true, beforeFirstPrompt: true, launcherDisabled: false,
    }),
  });
  assert.equal(reg.status, 200, await reg.clone().text());
  const repo = realpathSync(dir);
  const now = Date.now();
  addTask({ id: "mine", status: "running", dispatchedAt: now - 1_000 }, { repo, session: "home-1" });
  addTask({ id: "dash-run", status: "running", dispatchedAt: now - 1_000 }, null);
  addTask({ id: "dash-run-2", status: "running", dispatchedAt: now - 1_000 }, null);
  addTask({ id: "dash-q", status: "backlog", enabled: true, backlogRank: 1 }, null);
  addTask({ id: "dash-done", status: "done", completedAt: now - 1_000, updatedAt: now - 1_000 }, null);

  const res = await app.request(`/dispatch/inbox?session=home-1&repo=${encodeURIComponent(repo)}`, { headers });
  assert.equal(res.status, 200, await res.clone().text());
  const inbox = HomeDispatchInboxSchema.parse(await res.json());
  assert.deepEqual(inbox.items.map((i) => i.taskId).sort(), ["dash-done", "dash-q", "dash-run", "dash-run-2", "mine"], "every origin is listed");
  assert.deepEqual(inbox.items.filter((i) => i.inThisRepo).map((i) => i.taskId), ["mine"], "only the session's own is this repository's");
  assert.equal(inbox.counts.running, 3, "the counts are the global counts");
  assert.deepEqual(inbox.global, {
    running: 3, waiting: 0, blocked: 0, queued: 1, ready: 1, slots: inbox.slots,
  });
  for (const state of ["running", "waiting", "blocked", "queued", "ready"] as const) {
    assert.equal(inbox.global?.[state], inbox.counts[state], state);
  }

  // Every caller of the route gets the same global block, whatever it names.
  const cli = HomeDispatchInboxSchema.parse(await (await app.request("/dispatch/inbox?repo=*", { headers: cliHeaders })).json());
  assert.deepEqual(cli.global, inbox.global);
  assert.ok(HomeDispatchGlobalSchema.safeParse(cli.global).success);
});

test("the mod-facing schema still parses an answer with no global block", () => {
  const counts = { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 };
  const legacy = { items: [], needsYou: [], counts, slots: { used: 0, ceiling: 3 }, dashboardOnly: 0 };
  assert.equal(HomeDispatchInboxSchema.safeParse(legacy).success, true);
});

// ---- mctl status ------------------------------------------------------------------------

function capture(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const io = {
    stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t),
    env: { MISSION_API_TOKEN: "tok", MISSION_PORT: "7999" }, cwd: "/fake", stdinIsTty: false,
    fetch: async (url: string, init?: RequestInit) => { calls.push({ url, init }); return fetchImpl(url, init); },
  };
  return { io, out, err, calls };
}
const answer = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

test("mctl status prints human, --json and --line forms from one daemon read", async () => {
  const human = capture(answer({ global: sample }));
  assert.equal(await runCli(["status"], human.io), 0);
  assert.equal(human.out.join(""), `${statusLines(sample).join("\n")}\n`);
  assert.equal(human.calls[0]!.url, "http://127.0.0.1:7999/dispatch/inbox?repo=*");
  const sent = human.calls[0]!.init!.headers as Record<string, string>;
  assert.equal(sent["x-harness-token"], "tok");
  assert.equal(sent["x-harness-surface"], "cli");

  const json = capture(answer({ global: sample }));
  assert.equal(await runCli(["status", "--json"], json.io), 0);
  assert.deepEqual(JSON.parse(json.out.join("")), sample);

  const line = capture(answer({ global: sample }));
  assert.equal(await runCli(["status", "--line"], line.io), 0);
  assert.equal(line.out.join(""), "Mission Control  3 running · 1 waiting · 4/20 slots\n");
});

// The inbox's own counts and `sessions` block, as a daemon that sends the figures answers.
const inboxCounts = { waiting: 1, blocked: 1, ready: 0, running: 4, queued: 2, shelved: 1, failed: 0 };
const sessionsBlock = { total: 7, kinds: { ship: 2, scout: 1, plan: 0, bugfix: 1, document: 0, resident: 1, pipeline: 0, copilot: 1, chat: 0, other: 1 } };
const globalBlock = { ...sample, ready: 2, queued: 2 };
const withFigures = { global: globalBlock, counts: inboxCounts, sessions: sessionsBlock };

test("mctl status shows the banner's session figures when the daemon sends them, and keeps ready, queued and slots", async () => {
  const human = capture(answer(withFigures));
  assert.equal(await runCli(["status"], human.io), 0);
  assert.equal(human.out.join(""), [
    "Mission Control",
    "  sessions   7",
    "  needs you  2",
    "  ship       2",
    "  scout      1",
    "  plan       0",
    "  bugfix     1",
    "  residents  1",
    "  copilot    1",
    "  other      1",
    "",
    "  backlog    3",
    "  ready      2",
    "  queued     2",
    "  slots      4/20",
    "",
  ].join("\n"));

  const line = capture(answer(withFigures));
  assert.equal(await runCli(["status", "--line"], line.io), 0);
  assert.equal(
    line.out.join(""),
    "Mission Control  7 sessions · 2 needs you · ship 2 · scout 1 · plan 0 · bugfix 1 · residents 1 · copilot 1 · other 1 │ backlog 3 · 2 ready · 2 queued · 4/20 slots\n",
  );
});

test("mctl status --json is still the global block, whatever else the daemon sends", async () => {
  const json = capture(answer(withFigures));
  assert.equal(await runCli(["status", "--json"], json.io), 0);
  assert.deepEqual(JSON.parse(json.out.join("")), globalBlock);
});

test("mctl status prints exactly today's output against a daemon without the block, or with one it cannot read", async () => {
  const today = { line: "Mission Control  3 running · 1 waiting · 4/20 slots\n", human: `${statusLines(sample).join("\n")}\n` };
  for (const body of [
    { global: sample },
    { global: sample, counts: inboxCounts },
    { global: sample, sessions: sessionsBlock },
    { global: sample, counts: inboxCounts, sessions: { total: "7", kinds: {} } },
    { global: sample, counts: { waiting: 1 }, sessions: sessionsBlock },
  ]) {
    const line = capture(answer(body));
    assert.equal(await runCli(["status", "--line"], line.io), 0);
    assert.equal(line.out.join(""), today.line, JSON.stringify(body));
    const human = capture(answer(body));
    assert.equal(await runCli(["status"], human.io), 0);
    assert.equal(human.out.join(""), today.human, JSON.stringify(body));
  }
});

test("a single session reads singular, and the sometimes kinds stay out while zero", async () => {
  const quiet = { total: 1, kinds: { ...sessionsBlock.kinds, ship: 1, scout: 0, bugfix: 0, resident: 0, copilot: 0, other: 0 } };
  const line = capture(answer({ ...withFigures, sessions: quiet }));
  assert.equal(await runCli(["status", "--line"], line.io), 0);
  assert.equal(line.out.join(""), "Mission Control  1 session · 2 needs you · ship 1 · scout 0 · plan 0 · bugfix 0 · residents 0 │ backlog 3 · 2 ready · 2 queued · 4/20 slots\n");
});

test("mctl status fails quietly for a program, and says why for a person", async () => {
  const down = async () => { throw new Error("ECONNREFUSED"); };
  for (const flag of ["--line", "--json"]) {
    const c = capture(down);
    assert.equal(await runCli(["status", flag], c.io), 1, flag);
    assert.deepEqual([c.out, c.err], [[], []], `${flag} prints nothing`);
  }
  const person = capture(down);
  assert.equal(await runCli(["status"], person.io), 1);
  assert.deepEqual(person.out, []);
  assert.match(person.err.join(""), /did not answer/);

  // A refusal, an older daemon with no global block, and a body that is not JSON all fail the same way.
  for (const reply of [answer({ error: "no" }, 404), answer({ items: [] }), async () => new Response("<html>", { status: 200 })]) {
    const c = capture(reply);
    assert.equal(await runCli(["status", "--line"], c.io), 1);
    assert.deepEqual([c.out, c.err], [[], []]);
  }
});

test("mctl status tells a person which of its failures happened, so the fix is the right one", async () => {
  const cases: Array<[string, () => Promise<Response>, RegExp]> = [
    ["down", async () => { throw new Error("ECONNREFUSED"); }, /did not answer at http:\/\/127\.0\.0\.1:7999 \(is the app running\?\)/],
    ["flag off", answer({ error: "This feature is disabled.", feature: "headless-mode" }, 404), /headless mode is off \(run `mctl setup`/],
    ["bad token", answer({ error: "unauthorized" }, 401), /the daemon refused the token \(run `mctl doctor`\)/],
    ["other status", answer({ error: "boom" }, 500), /the daemon answered HTTP 500/],
    ["no global block", answer({ items: [] }), /not one this mctl reads/],
    ["not JSON", async () => new Response("<html>", { status: 200 }), /not one this mctl reads/],
  ];
  for (const [name, reply, says] of cases) {
    const c = capture(reply);
    assert.equal(await runCli(["status"], c.io), 1, name);
    assert.deepEqual(c.out, [], name);
    assert.match(c.err.join(""), says, name);
  }
});

test("mctl status gives up within its short timeout instead of hanging a statusline", async () => {
  const hang = capture((_url, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
  }));
  const started = Date.now();
  assert.equal(await runCli(["status", "--line"], hang.io), 1);
  assert.ok(Date.now() - started < 4_000, "returns shortly after the timeout");
  assert.deepEqual([hang.out, hang.err], [[], []]);
});

test("mctl status refuses unknown arguments and conflicting forms with a usage error", async () => {
  const bad = capture(answer({ global: sample }));
  assert.equal(await runCli(["status", "--watch"], bad.io), 2);
  assert.equal(await runCli(["status", "--json", "--line"], bad.io), 2);
  assert.equal(bad.calls.length, 0);
  assert.match(bad.err.join(""), /usage: mctl status/);
});
