import { mkdirSync, statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { multiGbHistory, peerNotes, seedHistory, workflowCount } from "../../test/helpers/daemon-history-fixture.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test, waitForSeededFlagsBeforePress } from "../fixtures/test.ts";

test.use({ daemonEnv: { NODE_DEBUG: "worker" } });

test("Settings renders and the connected dashboard receives the packaged fleet worker's totals under history load", async ({ daemon, page }) => {
  await daemon.shutdown();
  const bytes = withDaemonDb(daemon, db => {
    seedHistory(db);
    db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    expect(db.prepare("SELECT COUNT(*) n FROM workflow_runs").get()?.n).toBe(workflowCount);
    return statSync(db.location()!).size;
  });
  if (multiGbHistory) expect(bytes).toBeGreaterThan(2_300_000_000);

  await daemon.restart();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expect(await page.request.put(daemon.baseURL + "/api/telemetry/config", { data: { enabled: true } })).toBeOK();
  let streams = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/events") streams++;
  });
  await page.goto(daemon.baseURL + "/#/fleet");
  const spend = page.getByRole("button", { name: /^Spend -/ });
  await expect(spend).toContainText("$24,576");

  // Each report adopts the corresponding retained session. Issue them together
  // so the daemon refreshes the fleet while other attributions are still pending.
  const reports = peerNotes.slice(1).map(async runId => {
    const response = await page.request.post(daemon.baseURL + "/api/usage/automation", { data: {
      runner: "claude", role: "foreman:review", runId, ts: Date.now(),
      models: [{ modelId: "fixture-model", input: 1, output: 0, reasoningOutput: 0,
        cacheRead: 0, cacheWrite: 0, reportedCostUsd: 0.25 }],
    } });
    expect(response.status()).toBe(204);
  });
  const storage = page.getByText(/^Using [\d.]+ MB of /);
  const start = performance.now();
  await Promise.all([Promise.all(reports), (async () => {
    await page.getByRole("button", { name: /^Settings(?:$| -)/ }).click();
    await page.getByRole("tab", { name: /Telemetry/ }).click();
    await expect(storage).toBeVisible();
    const renderMs = performance.now() - start;
    console.log(`Telemetry Settings rendered in ${renderMs.toFixed(1)} ms during concurrent review reports on a ${bytes}-byte database.`);
    expect(renderMs).toBeLessThan(5000);
  })()]);

  const observedAt = performance.now();
  await expect(spend).toContainText("$1,024");
  expect(/dist\/server\/fleet-ledger-worker\.mjs/.test(daemon.readLog()), "the built daemon launched the packaged fleet worker").toBe(true);
  expect(streams).toBe(1);
  console.log(`Observed corrected fleet spend of $1,024 after ${(performance.now() - observedAt).toFixed(1)} ms of polling, with one dashboard stream and the packaged fleet worker.`);
  if (process.env.MC_E2E_EVIDENCE === "1") {
    const dir = artifactsDir("daemon-history-load");
    mkdirSync(dir, { recursive: true });
    await storage.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: dir + "settings-fleet.png", animations: "disabled" });
  }
});

test("Settings stays usable when the initial dashboard snapshot has no fleet totals", async ({ daemon, page }) => {
  await page.goto(daemon.baseURL);
  const snapshot = await page.evaluate(() => new Promise<Record<string, unknown>>((resolve, reject) => {
    const source = new EventSource("/events");
    source.onmessage = event => {
      source.close();
      resolve(JSON.parse(event.data));
    };
    source.onerror = () => { source.close(); reject(new Error("Missing dashboard snapshot")); };
  }));
  expect(snapshot.type).toBe("snapshot");
  await page.route("**/events", route => route.fulfill({ contentType: "text/event-stream",
    body: `data: ${JSON.stringify({ ...snapshot, fleetCost: null })}\n\n` }));
  await page.reload();
  // This stream is one frame and then closed, so the bar never reads as live: wait for the
  // snapshot's flags instead, which is what stops the gear moving under the press.
  await page.getByRole("button", { name: "Dispatch", exact: true }).waitFor();
  await waitForSeededFlagsBeforePress(page);
  await page.getByRole("button", { name: /^Settings(?:$| -)/ }).click();
  await page.getByRole("tab", { name: /Telemetry/ }).click();
  await expect(page.getByText("Collect telemetry on this machine")).toBeVisible();
});
