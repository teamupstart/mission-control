/**
 * What is at stake: pull request sizes are read at the end of the Inspector's sweep. If a sweep
 * with nothing to review ended early, everyone who has the Inspector off would see Unknown size
 * for good.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Registry } from "../src/server/registry.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-cost-pr-size-sweep-");
const gh = join(home, "gh");
const calls = join(home, "calls");
process.env.MISSION_HOME = home;
process.env.MISSION_INSPECTOR_POLL_MS = "25";
process.env.MISSION_GH_BIN = gh;
appendFileSync(calls, "");
// Answers only the size request. Anything else the sweep asks is recorded and refused.
writeFileSync(gh, `#!${process.execPath}
const args = process.argv.slice(2);
const sizes = args.some((arg) => arg.includes("files(first:100"));
const number = args.find((arg) => arg.startsWith("number="))?.slice(7);
require("node:fs").appendFileSync(${JSON.stringify(calls)}, (sizes ? "size " + number : "other " + args.join(" ").slice(0, 80)) + "\\n");
if (!sizes) process.exit(1);
console.log(JSON.stringify({ data: { repository: { pullRequest: { state: "MERGED", title: "Done", mergedAt: "2026-06-10T12:00:00Z",
  closedAt: "2026-06-10T12:00:00Z", files: { nodes: [{ path: "src/a.ts", additions: 7, deletions: 5 }], pageInfo: { hasNextPage: false, endCursor: null } } } } } }));
`);
chmodSync(gh, 0o755);

const { closeDb, openDb } = await import("../src/server/db.ts");
const { startInspector } = await import("../src/server/inspector/worker.ts");
const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { codeRabbitEnabled, setShippingConfig } = await import("../src/server/shipping/config.ts");
const { sizeSettledPrs } = await import("../src/server/cost-summary/pr-lines.ts");
const { addTask, bind, followPr, prKey, settle } = await import("./helpers/cost-fixture.ts");
const db = openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const registry = {
  onPrOpened: () => () => {}, onPipelineRun: () => () => {}, refreshInspections: () => {}, snapshot: () => ({ sessions: [] }),
} as unknown as Registry;

async function sizedBySweep(number: number): Promise<unknown> {
  const lines = () => db.prepare("SELECT code_lines AS n FROM cost_prs WHERE pr_key = ?").get(prKey(number))?.n;
  assert.equal(lines(), null, "unknown before the sweep");
  const stop = startInspector(registry, { afterSweep: sizeSettledPrs });
  try {
    for (let wait = 0; wait < 400 && lines() === null; wait++) await sleep(25);
  } finally {
    stop();
  }
  return lines();
}

test("a merged pull request is sized with the Inspector and CodeRabbit both off", async () => {
  assert.equal(setInspectorConfig({ enabled: false }).enabled, false);
  setShippingConfig({ codeRabbitAutoResolve: false });
  assert.equal(codeRabbitEnabled(), false);
  addTask(db, "t");
  bind(db, "t", "conversation", 1);
  // Followed, but never looked at by the Inspector, which is what off means.
  followPr(db, 1, { observed_state: null, observed_at: null });
  await settle(db);
  assert.equal(db.prepare("SELECT state FROM cost_prs").get()!.state, "open");
  // The pull request poller, which does not depend on the Inspector, records the merge on the task.
  db.prepare("UPDATE historical_task_work_episode_bindings SET merged_at = ?").run(Date.parse("2026-06-10T12:00:00Z"));
  await settle(db);
  assert.equal(await sizedBySweep(1), 12);
  assert.equal(getInspectorConfig().enabled, false);
  assert.deepEqual([...new Set(readFileSync(calls, "utf8").trim().split("\n"))], ["size 1"], "nothing else is asked of GitHub");
});

test("a merged pull request is sized with the Inspector on and nothing open to review", async () => {
  assert.equal(setInspectorConfig({ enabled: true }).enabled, true);
  db.exec("UPDATE inspector_prs SET state = 'closed'");
  followPr(db, 2, { state: "closed", observed_state: "MERGED", merged_at: 5 });
  await settle(db);
  assert.equal(await sizedBySweep(2), 12);
});

test("GitHub quota stops cost reads for other PRs until reset and preserves size failures", async t => {
  const { gitHubQuota } = await import("../src/server/github/quota.ts");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const number of [3, 4]) followPr(db, number, { state: "closed", observed_state: "MERGED", merged_at: number });
  await settle(db);
  const reset = Math.ceil(now / 1000) + 200;
  let reads = 0;
  const read = async () => {
    reads++;
    const failed = await gitHubQuota.execute("cost", ["api", "graphql"], process.env, async () => ({
      code: 1, stderr: "API rate limit exceeded", stdout: `HTTP/2.0 403 Forbidden\nX-RateLimit-Reset: ${reset}\n\n`,
    }), () => assert.fail("unexpected request during pause"));
    return { ok: false, transient: failed.transient };
  };
  await sizeSettledPrs(() => true, read);
  now += 90_000;
  await sizeSettledPrs(() => true, read);
  assert.equal(reads, 1);
  assert.equal(db.prepare("SELECT sum(size_failures) AS n FROM cost_prs").get()!.n, 0);
  now = reset * 1000;
  await sizeSettledPrs(() => true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM cost_prs WHERE sized_at IS NULL").get()!.n, 0);
});
