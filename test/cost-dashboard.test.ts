/** The cost dashboard's routes, its reader and its two settings, over a real database. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tempDir } from "./temp-root.mjs";
import type { CostBreakdown, CostInsights, CostOverview, CostPrs, CostStatus } from "../src/shared/cost-query.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import { COST_DASHBOARD_FLAG_ID } from "../src/shared/feature-flag-registry.ts";

const home = tempDir("mission-cost-dashboard-");
process.env.MISSION_HOME = home;

const live = await import("../src/server/db.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { recordPrAnswer } = await import("../src/server/cost-summary/copies.ts");
const { CostReader } = await import("../src/server/cost-summary/reader.ts");
const { costReader, PerMergedPr, startCostSummaries } = await import("../src/server/cost-summary/service.ts");
const { CostQuerySchema } = await import("../src/shared/cost-query.ts");
const { updateWorkStreamRow } = await import("../src/server/work-streams/store.ts");
const { addTask, bind, charge, followPr, insertRow, mergePr, prKey, settle } = await import("./helpers/cost-fixture.ts");

const NOW = Date.now();
const HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };
const DEFAULT_SIZES = { low: 300, medium: 1200 };
let db: DatabaseSync;
let app: ReturnType<typeof buildApp>;

before(async () => {
  db = live.openDb();
  app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never });
  addTask(db, "t1");
  bind(db, "t1", "a", 1);
  followPr(db, 1);
  charge(db, { conversation: "a", usd: 5, ts: NOW });
  mergePr(db, 1, NOW);
  await settle(db);
  recordPrAnswer(db, prKey(1), { state: "merged", settledAt: NOW, title: "Add it", files: [
    { path: "src/a.ts", added: 100, removed: 0 }, { path: "fixtures/big.json", added: 5000, removed: 0 }] }, NOW);
  await settle(db);
});
after(() => {
  costReader.close();
  live.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const enable = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: COST_DASHBOARD_FLAG_ID, enabled });
const get = async <T>(path: string): Promise<{ status: number; body: T }> => {
  const response = await app.request(path, { headers: HEADERS });
  return { status: response.status, body: await response.json() as T };
};
const put = (body: unknown) => app.request("/api/cost/dashboard", { method: "PUT", headers: HEADERS, body: JSON.stringify(body) });

test("everything is off with the flag, and Settings > Cost itself is not", async () => {
  enable(false);
  for (const path of ["overview", "spending", "breakdown", "prs", "insights", "status", "dashboard"]) {
    assert.equal((await get(`/api/cost/${path}`)).status, 404, path);
  }
  assert.equal((await put({ ignoredPaths: [] })).status, 404);
  assert.equal((await get("/api/cost/config")).status, 200);
  enable(true);
});

test("a read that fails says so without its cause, which goes to the log", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  t.mock.method(costReader, "ask", async () => { throw new Error("SQLITE_CORRUPT: /Users/someone/harness.db"); });
  const failed = await get<{ error: string }>("/api/cost/overview");
  assert.equal(failed.status, 500);
  assert.equal(failed.body.error, "The daemon could not read the costs. Its log says why.");
  assert.match(String(logged.mock.calls[0]!.arguments[1]), /SQLITE_CORRUPT/);
});

test("the routes answer from the worker, and refuse what they do not know", async () => {
  const overview = await get<CostOverview>("/api/cost/overview?period=7d");
  assert.deepEqual([overview.status, overview.body.perPr, overview.body.merged], [200, 5, 1]);
  assert.equal((await get<CostPrs>("/api/cost/prs")).body.rows[0]!.size, "high");
  assert.deepEqual((await get<CostStatus>("/api/cost/status")).body.options.repository, ["acme/widgets"]);
  assert.equal((await get("/api/cost/breakdown?by=size,model&basis=spent")).status, 200);
  assert.equal((await get("/api/cost/spending?provider=claude&provider=codex")).status, 200);
  const insights = await get<CostInsights>("/api/cost/insights?period=7d");
  assert.deepEqual([insights.status, insights.body.findings], [200, []], "one pull request is nothing to compare");
  const refused = await get<{ error: string }>("/api/cost/breakdown?by=password");
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /^by\.0: /);
  assert.equal((await get("/api/cost/overview?period=custom&from=2026-02-31&to=2026-03-01")).status, 400);
});

test("an answer is kept until the summary changes, and asked for once at a time", async () => {
  const reader = new CostReader(() => db), query = CostQuerySchema.parse({});
  try {
    const first = reader.ask("overview", query, DEFAULT_SIZES);
    assert.equal(reader.ask("overview", query, DEFAULT_SIZES), first, "a second reader waits for the same answer");
    assert.notEqual(reader.ask("overview", query, { low: 1, medium: 2 }), first, "the size limits are part of the question");
    assert.notEqual(reader.ask("overview", query, DEFAULT_SIZES, new Date(NOW + 86_400_000)), first, "so is the day");
    assert.equal((await first).perPr, 5);
    assert.equal(reader.ask("overview", query, DEFAULT_SIZES), first);
    // The page asks for its figures again when the status names a new day, so the day is this machine's.
    const lastDay = async (now: Date) => (await reader.ask("status", query, DEFAULT_SIZES, now)).range.to;
    assert.equal(await lastDay(new Date(2026, 5, 10, 23, 59)), "2026-06-10");
    assert.equal(await lastDay(new Date(2026, 5, 11, 0, 1)), "2026-06-11");
    charge(db, { conversation: "a", usd: 1, ts: NOW });
    await settle(db);
    assert.equal((await reader.ask("overview", query, DEFAULT_SIZES)).perPr, 6);
  } finally {
    reader.close();
  }
});

test("a renamed work stream has its new name in the next answer", async () => {
  insertRow(db, "work_streams", { id: "s1", name: "Checkout", name_key: "checkout", color: "#e0714a", status: "open", created_at: 1, updated_at: 1 });
  db.exec("UPDATE tasks SET work_stream_id = 's1' WHERE id = 't1'");
  await settle(db);
  const name = async () => (await get<CostBreakdown>("/api/cost/breakdown?by=workStream")).body.names.workStream?.s1;
  assert.equal(await name(), "Checkout");
  updateWorkStreamRow(db, "s1", { name: "Payments", nameKey: "payments", color: "#e0714a", updatedAt: NOW });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cost_dirty").get()!.n, 0, "nothing has to be recalculated for it");
  assert.equal(await name(), "Payments");
});

test("stopping the reader ends what it was asked, and the next question starts it again", async () => {
  const reader = new CostReader(() => db), query = CostQuerySchema.parse({ period: "90d" });
  try {
    const asked = reader.ask("overview", query, DEFAULT_SIZES);
    reader.close();
    await assert.rejects(asked, /stopped/);
    assert.equal((await reader.ask("overview", query, DEFAULT_SIZES)).merged, 1);
  } finally {
    reader.close();
  }
});

test("the 7-day figure is the dashboard's own, read once a minute and only while the dashboard is on", async (t) => {
  enable(false);
  const published: unknown[] = [];
  let asked = 0;
  const reader = new CostReader(() => db);
  const figure = new PerMergedPr((value) => published.push(value), {
    ask: (...question) => { asked += 1; return reader.ask(...question); },
  });
  try {
    await figure.refresh(db, NOW);
    assert.deepEqual([asked, published], [0, []], "off, nothing is asked or said");
    enable(true);
    figure.followFlag();
    assert.deepEqual(published, [null], "on, and not known yet");
    await figure.refresh(db, NOW);
    const { perPr, merged } = (await get<CostOverview>("/api/cost/overview?period=7d")).body;
    assert.deepEqual(published.at(-1), { usd: perPr, merged, unpriced: 0 });
    await figure.refresh(db, NOW + 59_000);
    assert.equal(asked, 1);
    await figure.refresh(db, NOW + 60_000);
    assert.equal(asked, 2);

    // History that is still being read is not a low cost.
    enable(false);
    figure.followFlag();
    assert.equal(published.at(-1), undefined);
    enable(true);
    db.exec("UPDATE cost_state SET history_through = history_through + 1");
    await figure.refresh(db, NOW + 61_000);
    assert.deepEqual([asked, published.at(-1)], [2, null]);
    db.exec("UPDATE cost_state SET history_through = history_through - 1");
    await figure.refresh(db, NOW + 63_000);
    assert.equal(asked, 3);

    // A failed read keeps the last figure, and says why in the log.
    const logged = t.mock.method(console, "error", () => {}), known = published.length;
    t.mock.method(reader, "ask", async () => { throw new Error("worker gone"); });
    await figure.refresh(db, NOW + 200_000);
    assert.deepEqual([published.length, logged.mock.callCount()], [known, 1]);
  } finally {
    reader.close();
  }
});

test("a figure asked for before the dashboard went off and on again is not shown", async () => {
  enable(true);
  const published: unknown[] = [], answers: ((value: never) => void)[] = [];
  const figure = new PerMergedPr((value) => published.push(value), { ask: () => new Promise<never>((resolve) => { answers.push(resolve); }) });
  const answer = (index: number, perPr: number) => answers[index]!({ perPr, merged: 1, cost: { unpriced: 0 } } as never);
  const before = figure.refresh(db, NOW);
  enable(false);
  figure.followFlag();
  enable(true);
  figure.followFlag();
  const after = figure.refresh(db, NOW + 1_000);
  assert.equal(answers.length, 2, "back on, it asks at once");
  answer(1, 6);
  await after;
  answer(0, 5);
  await before;
  assert.deepEqual(published, [null, undefined, null, { usd: 6, merged: 1, unpriced: 0 }]);
});

test("once stopped, nothing publishes the 7-day figure again", async () => {
  enable(false);
  const published: unknown[] = [];
  const stop = startCostSummaries((value) => published.push(value));
  enable(true);
  enable(false);
  assert.deepEqual(published, [null, undefined], "running, it follows the flag at once");
  stop();
  enable(true);
  assert.equal(published.length, 2, "stopped, it no longer listens to the flag");

  // A read that was on its way when it stopped says nothing either.
  const late: unknown[] = [];
  let answer = (_: never): void => {};
  const asked = new Promise<never>((resolve) => { answer = resolve; });
  const figure = new PerMergedPr((value) => late.push(value), { ask: () => asked });
  const reading = figure.refresh(db, NOW);
  figure.stop();
  answer({ perPr: 5, merged: 1, cost: { unpriced: 0 } } as never);
  await reading;
  assert.deepEqual(late, [null]);
});

test("a poll of the fleet's cost reads the stored figure and asks nothing", (t) => {
  const registry = new Registry(), frames: ServerEvent[] = [];
  registry.on("event", (event: ServerEvent) => { if (event.type === "cost_fleet") frames.push(event); });
  const ask = t.mock.method(costReader, "ask");
  assert.equal("perMergedPr" in registry.snapshot().fleetCost!, false, "off, the field is not there");
  const figure = { usd: 7, merged: 3, unpriced: 0 };
  registry.setPerMergedPr(figure);
  registry.setPerMergedPr({ ...figure });
  assert.deepEqual(frames.map((frame) => frame.type === "cost_fleet" && frame.fleet.perMergedPr), [figure], "the same figure again is not news");
  for (let poll = 0; poll < 5; poll++) assert.deepEqual(registry.snapshot().fleetCost!.perMergedPr, figure);
  assert.equal(ask.mock.callCount(), 0);
  registry.setPerMergedPr(null);
  assert.equal(registry.snapshot().fleetCost!.perMergedPr, null);
  registry.setPerMergedPr(undefined);
  assert.equal("perMergedPr" in registry.snapshot().fleetCost!, false);
});

test("the size limits apply at once, and ignored files after a recount", async () => {
  assert.equal((await put({ sizeBands: { low: 500, medium: 500 } })).status, 400);
  assert.equal((await put({ sizeBands: { low: 6000, medium: 7000 } })).status, 200);
  assert.equal((await get<CostPrs>("/api/cost/prs")).body.rows[0]!.size, "low");

  const saved = await put({ ignoredPaths: ["fixtures/"] });
  assert.deepEqual(await saved.json(), { sizeBands: { low: 6000, medium: 7000 }, ignoredPaths: ["fixtures/"] });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cost_dirty").get()!.n, 1);
  await settle(db);
  const [row] = (await get<CostPrs>("/api/cost/prs")).body.rows;
  assert.deepEqual(row!.lines, { code: 100, documentation: 0, ignored: 5000 });
  assert.equal(row!.cost.usd, 6, "counting lines again changes no cost");

  await put({ ignoredPaths: ["fixtures/"] });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cost_dirty").get()!.n, 0, "saving the same list counts nothing again");
  assert.equal((await put({ ignoredPaths: ["*a*b*c*d*e*"] })).status, 400);
  assert.equal((await put({})).status, 400);
});
