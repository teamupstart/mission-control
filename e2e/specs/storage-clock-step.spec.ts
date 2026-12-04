import { linkSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StorageView } from "../../src/shared/storage-health.ts";
import { formatBytes } from "../../src/web/lib/format.ts";
import { expect, test } from "../fixtures/test.ts";

test.use({ daemonEnv: { NODE_OPTIONS: "--import=" + new URL("../fixtures/daemon-wall-clock-step.mjs", import.meta.url).href } });

test("Measure again shows the new total on the open Storage page after the daemon clock steps back", async ({dashboard, daemon}) => {
  const archives = join(daemon.home, "archives");
  mkdirSync(archives, {recursive: true});
  // Measure root files explicitly so the fixture daemon's active WAL can change
  // size without making the directory breakdown ambiguous.
  const shared = join(daemon.home, "shared-file");
  writeFileSync(shared, "fixture");
  linkSync(shared, join(archives, "shared-file"));
  const payload = join(archives, "clock-step-payload");
  writeFileSync(payload, Buffer.alloc(16 * 1024 * 1024, 1));
  expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: {kind: "flag", id: "storage-ledger", enabled: true},
  })).ok()).toBe(true);
  const usage = async () => {
    const response = await dashboard.request.get(daemon.baseURL + "/api/storage");
    expect(response.ok()).toBe(true);
    return ((await response.json()) as StorageView).health.usage;
  };

  await dashboard.goto(daemon.baseURL + "/#/settings/storage");
  await dashboard.getByRole("button", {name: "Measure now"}).click();
  await expect(dashboard.getByText(/^Updated/)).toBeVisible();
  const first = await usage();
  await expect(dashboard.getByLabel(`Mission Control uses ${formatBytes(first.totalBytes!)}`, {exact: true})).toBeVisible();

  unlinkSync(payload);
  writeFileSync(join(daemon.home, "step-daemon-clock-back"), "");
  await dashboard.getByRole("button", {name: "Measure again"}).click();
  await expect.poll(async () => (await usage()).totalBytes).toBeLessThan(first.totalBytes!);
  const second = await usage();
  expect(second.startedAt!).toBeLessThan(first.startedAt!);
  expect(second.measuredAt!).toBeLessThan(first.measuredAt!);
  await expect(dashboard.getByLabel(`Mission Control uses ${formatBytes(second.totalBytes!)}`, {exact: true})).toBeVisible();
});
