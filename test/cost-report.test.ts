/**
 * The `cost_report` agent tool, from a stdio MCP client through the daemon's route to the summary.
 *
 * What is at stake: an agent repeats these figures to a person who can see the dashboard, so the two
 * must agree, and nothing private may travel with them.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { DatabaseSync } from "node:sqlite";
import { tempDir } from "./temp-root.mjs";
import { COST_ESTIMATE_NOTE, CostReportQuerySchema, type CostBreakdown, type CostOverview, type CostPrs, type CostReport } from "../src/shared/cost-query.ts";
import { COST_DASHBOARD_FLAG_ID } from "../src/shared/feature-flag-registry.ts";

const home = tempDir("mission-cost-report-");
process.env.MISSION_HOME = home;
// Reserved before the runtime constants load, so the daemon and its MCP child agree on it.
const reservation = createServer();
await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const { port } = reservation.address() as { port: number };
await new Promise<void>((resolve) => reservation.close(() => resolve()));
process.env.MISSION_PORT = String(port);

const live = await import("../src/server/db.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { recordPrAnswer } = await import("../src/server/cost-summary/copies.ts");
const { COST_REPORT_MAX_BYTES, costReport } = await import("../src/server/cost-summary/report.ts");
const { costReader } = await import("../src/server/cost-summary/service.ts");
const { addTask, bind, charge, followPr, insertRow, mergePr, prKey, settle } = await import("./helpers/cost-fixture.ts");

const NOW = Date.now();
const SIZES = { low: 300, medium: 1200 };
const PRS = 30;
const link = (number: number) => `https://github.com/acme/widgets/pull/${number}`;
/** Everything the answer must never hold, each spelled so a search for it can only find a leak. */
const PRIVATE = ["PRIVATE-title", "private-task", "private-conversation", "s-private"];
let db: DatabaseSync;
let app: ReturnType<typeof buildApp>;
let server: ReturnType<typeof serve>;
const client = new Client({ name: "cost-report", version: "1" });

const enable = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: COST_DASHBOARD_FLAG_ID, enabled });
const dashboard = async <T>(path: string): Promise<T> =>
  await (await app.request(`/api/cost/${path}`, { headers: { host: `127.0.0.1:${port}` } })).json() as T;
const post = (body: unknown, token: string | null = ensureToken()) => app.request("/mcp/cost/report", {
  method: "POST", body: JSON.stringify(body),
  headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", ...(token ? { "x-harness-token": token } : {}) },
});
async function ask(input: object): Promise<{ text: string; isError: boolean; report: CostReport }> {
  const result = await client.callTool({ name: "cost_report", arguments: input as Record<string, unknown> });
  const text = (result.content as { text: string }[]).map((item) => item.text).join("\n");
  const isError = Boolean(result.isError);
  return { text, isError, report: text.startsWith("{") ? JSON.parse(text) as CostReport : null as never };
}

before(async () => {
  db = live.openDb();
  for (let number = 1; number <= PRS; number++) {
    const task = `private-task-${number}`, conversation = `private-conversation-${number}`;
    addTask(db, task, { title: `PRIVATE-title ${number}` });
    bind(db, task, conversation, number);
    followPr(db, number);
    charge(db, { conversation, usd: number, ts: NOW, model_id: number % 2 ? "claude-opus-5-6" : "claude-haiku-5-5" });
    if (number < PRS) mergePr(db, number, NOW - number);
  }
  db.prepare("UPDATE inspector_prs SET state = 'closed', observed_state = 'CLOSED', observed_at = ? WHERE number = ?").run(NOW, PRS);
  charge(db, { role: "workflow:persona", run: "j1", usd: 0.5, ts: NOW });
  insertRow(db, "spend_context", { role: "workflow:persona", run_id: "j1", link: "matched", conversation_key: "private-conversation-1", judge_key: "skeptic", judge_name: "Skeptic", round: 1 });
  charge(db, { conversation: "private-conversation-2", usd: null, ts: NOW, model_id: "mystery" });
  await settle(db);
  for (let number = 1; number <= PRS; number++) {
    recordPrAnswer(db, prKey(number), { state: number < PRS ? "merged" : "closed", settledAt: NOW - number, title: `PRIVATE-title of ${number}`,
      files: [{ path: "src/a.ts", added: number * 100, removed: 0 }] }, NOW);
  }
  await settle(db);

  app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never });
  server = serve({ hostname: "127.0.0.1", port, fetch: app.fetch });
  await new Promise<void>((resolve) => server.listening ? resolve() : server.once("listening", resolve));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: { ...process.env, MISSION_HOME: home, MISSION_API_TOKEN: ensureToken(), MISSION_PORT: String(port) } as Record<string, string>,
    stderr: "pipe",
  }));
  enable(true);
});
after(async () => {
  await client.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  costReader.close();
  live.closeDb();
  rmSync(home, { recursive: true, force: true });
});

test("the tool says what it can be asked, and that its figures are not a bill", async () => {
  const tool = (await client.listTools()).tools.find(({ name }) => name === "cost_report");
  assert.ok(tool);
  assert.match(tool.description!, /API-equivalent estimate, not a bill/);
  const { properties } = tool.inputSchema as { properties: Record<string, { items?: { enum: string[] }; properties?: object; maxItems?: number }> };
  assert.deepEqual(Object.keys(properties).sort(), Object.keys(CostReportQuerySchema.shape).sort());
  assert.ok(properties.by!.items!.enum.includes("judge"));
  assert.equal(properties.by!.maxItems, 2);
  assert.ok("workStream" in properties.filters!.properties!, "an agent can see what it can filter by");
});

test("an agent gets the figures the dashboard shows for the same question", async () => {
  const { report } = await ask({ period: "7d", by: ["model", "part"] });
  const shown = await dashboard<CostBreakdown>("breakdown?period=7d&by=model,part");
  const { cost, prs, perPr, medianPerPr } = shown.total;
  assert.ok(cost.usd! > 400 && prs === PRS - 1, "the fixture has figures to agree on");
  assert.deepEqual(report.total, shown.total);
  assert.deepEqual(report.rows.map((row) => "model" in row && row.model && "part" in row ? [row.model.value, row.part!.value, row.cost] : null),
    shown.rows.map((row) => [...row.values, row.cost]));
  assert.equal(report.note, COST_ESTIMATE_NOTE);
  assert.ok(report.quality.unpricedShare > 0 && report.quality.estimatedShare > 0);

  const listed = await ask({ view: "prs", period: "7d", limit: 5 });
  const page = await dashboard<CostPrs>("prs?period=7d&limit=5");
  const overview = await dashboard<CostOverview>("overview?period=7d");
  assert.deepEqual(listed.report.rows.map((row) => "url" in row ? [row.url, row.cost] : null), page.rows.map((row) => [row.url, row.cost]));
  assert.equal((listed.report.rows[0] as { url: string }).url, link(PRS - 1));
  assert.deepEqual(listed.report.total, { cost: overview.cost, prs, perPr, medianPerPr, perLine: overview.perLine });
});

test("a filter and the parts that count narrow the tool as they narrow the dashboard", async () => {
  const { report } = await ask({ period: "7d", by: ["judge"], filters: { model: ["claude-opus-5-6"] }, parts: ["reviews"] });
  const shown = await dashboard<CostBreakdown>("breakdown?period=7d&by=judge&model=claude-opus-5-6&parts=reviews");
  assert.deepEqual(report.total, shown.total);
  assert.equal((report.total as CostBreakdown["total"]).cost.usd, 0.5);
  assert.deepEqual((report.rows[0] as { judge: object }).judge, { value: "skeptic", label: "Skeptic" });
});

test("titles and the ids of tasks and sessions never leave", async () => {
  const texts = [(await ask({ view: "prs", limit: 100 })).text, (await ask({ view: "prs", state: "closed" })).text];
  for (const by of CostReportQuerySchema.shape.by.unwrap().element.options) texts.push((await ask({ by: [by], basis: "spent" })).text);
  assert.ok(texts[0]!.includes(link(1)), "the pull request itself is named");
  for (const text of texts) for (const secret of PRIVATE) assert.ok(!text.includes(secret), `${secret} is in ${text.slice(0, 200)}`);
});

test("a long answer is cut to the limit, says so, and pages to every row", async () => {
  const first = (await ask({ view: "prs", limit: 10 })).report;
  assert.deepEqual([first.rows.length, first.matching, first.nextOffset], [10, PRS - 1, 10]);
  assert.match(first.cut!, /Shows 10 of 29 rows/);

  const query = (input: object) => costReport(costReader, CostReportQuerySchema.parse(input), SIZES, 3000);
  const seen = new Set<string>();
  for (let offset: number | null = 0; offset !== null;) {
    const report: CostReport = await query({ view: "prs", limit: 100, offset });
    assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 3000, "the answer fits");
    assert.ok(report.rows.length > 0 && (report.nextOffset === null) === (report.cut === null));
    for (const row of report.rows) seen.add((row as { url: string }).url);
    offset = report.nextOffset;
  }
  assert.equal(seen.size, PRS - 1, "no row is lost between pages");

  const whole = await query({ by: ["model"] }), rows = await query({ by: ["model"], limit: 1 });
  assert.equal(whole.cut, null);
  assert.match(rows.cut!, /Shows 1 of 3 rows.*Filter to see the rest/);
  assert.equal(rows.nextOffset, null, "a breakdown has no pages");
  assert.deepEqual(rows.total, whole.total, "the total covers what was cut");
  assert.ok(Buffer.byteLength((await ask({ view: "prs", limit: 100 })).text) <= COST_REPORT_MAX_BYTES);
});

test("a question it does not know is refused, not answered as another", async () => {
  for (const input of [{ filters: { task: ["t"] } }, { by: ["title"] }, { by: ["model", "judge", "size"] }, { period: "custom" }, { sinceDays: 7 }]) {
    assert.equal((await post(input)).status, 400, JSON.stringify(input));
  }
  assert.equal((await ask({ by: ["title"] })).isError, true);
});

test("it needs the token, and with the flag off it is unavailable", async () => {
  assert.equal((await post({}, null)).status, 401);
  assert.equal((await post({}, "wrong")).status, 401);
  enable(false);
  try {
    assert.equal((await post({})).status, 404);
    const { text } = await ask({});
    assert.match(text, /^Unavailable: /);
    assert.doesNotMatch(text, /usd/);
  } finally {
    enable(true);
  }
});
