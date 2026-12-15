import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

// Lease-owned slot state: a native slot keeps only its prepared layer between leases,
// lists it in Settings > Worktrees, and Rebuild layer empties it.

const EVIDENCE = artifactsDir("lease-owned-slot-state");
const FLAG = "lease-owned-slot-state";

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/lease-owned-slot-state/${name}.png`);
}

async function openPool(dashboard: Page, baseURL: string) {
  await dashboard.goto(`${baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  return pool;
}

async function setFlag(dashboard: Page, baseURL: string, enabled: boolean): Promise<void> {
  const response = await dashboard.request.put(`${baseURL}/api/feature-flags`, { data: { kind: "flag", id: FLAG, enabled } });
  expect(response.ok()).toBe(true);
}

/** A setup command that builds an ignored `.tools/compiler`, the slot's prepared layer. */
async function configureSetup(dashboard: Page, baseURL: string, repo: string): Promise<void> {
  appendFileSync(join(repo, ".git/info/exclude"), "\n.tools/\n.local/\n");
  const response = await dashboard.request.put(`${baseURL}/api/worktrees/config`, {
    data: { repositories: { [join(repo, ".git")]: {
      setupArgv: [process.execPath, "-e", 'const fs = require("node:fs"); fs.mkdirSync(".tools", { recursive: true }); fs.appendFileSync(".tools/compiler", "installed\\n");'],
    } } },
  });
  expect(response.ok()).toBe(true);
}

async function leaseAndReturn(dashboard: Page, baseURL: string, repo: string): Promise<string> {
  const acquire = await dashboard.request.post(`${baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: repo, label: "lease-owned slot" },
  });
  expect(acquire.status()).toBe(201);
  const lease = await acquire.json() as { path: string; leaseId: string };
  expect(readFileSync(join(lease.path, ".tools/compiler"), "utf8")).toBe("installed\n");
  // What the lease leaves behind: ignored output that is not part of the layer.
  mkdirSync(join(lease.path, ".local"));
  writeFileSync(join(lease.path, ".local/diagnostic.txt"), "lease output");
  const returned = await dashboard.request.post(`${baseURL}/api/worktrees/manual/return`, { data: { leaseId: lease.leaseId } });
  expect(returned.ok()).toBe(true);
  return lease.path;
}

test("by default Rebuild layer clears the recorded install and keeps saved paths", async ({ dashboard, daemon }) => {
  await configureSetup(dashboard, daemon.baseURL, daemon.repo);
  const path = await leaseAndReturn(dashboard, daemon.baseURL, daemon.repo);
  expect(existsSync(join(path, ".local"))).toBe(false);
  expect(readFileSync(join(path, ".tools/compiler"), "utf8")).toBe("installed\n");

  const pool = await openPool(dashboard, daemon.baseURL);
  const layerSettings = pool.getByRole("group", { name: "Prepared layer", exact: true });
  await expect(layerSettings).toContainText("Other ignored files outside the layer are deleted when a lease returns.");
  await expect(pool.getByRole("group", { name: "Setup argv for new slots and layer rebuilds" })).toBeVisible();
  await layerSettings.scrollIntoViewIfNeeded();
  await shoot(dashboard, "prepared-layer-settings");
  const card = pool.getByRole("article", { name: "Slot 1" });
  const layer = card.getByRole("list", { name: "Prepared layer of slot 1" });
  await expect(layer.getByRole("listitem")).toHaveText([".tools"]);
  const savedPath = join(path, ".tools/saved");
  writeFileSync(savedPath, "keep this file");
  await layerSettings.getByRole("textbox", { name: /Preserved dependency paths/ }).fill(".tools/saved");
  const [saved] = await Promise.all([
    dashboard.waitForResponse(response => response.url().endsWith("/api/worktrees/config") && response.request().method() === "PUT"),
    layerSettings.getByRole("button", { name: "Save paths" }).click(),
  ]);
  expect(saved.ok()).toBe(true);
  const rebuild = card.getByRole("button", { name: "Rebuild layer" });
  await expect(rebuild).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await shoot(dashboard, "slot-layer");

  await rebuild.click();
  const preview = dashboard.getByRole("dialog", { name: "rebuildLayer worktree preview" });
  await expect(preview.getByRole("heading", { name: "Rebuild prepared layer" })).toBeVisible();
  await expect(preview).toContainText("Clears the prepared layer (.tools) and keeps saved preservation paths.");
  await expectContentClearsBorder(preview);
  await shoot(dashboard, "rebuild-preview");
  await preview.getByRole("button", { name: "Execute" }).click();

  await expect(layer).toHaveCount(0, { timeout: 30_000 });
  await expect(card.getByLabel("Prepared layer of slot 1")).toContainText("Not recorded");
  await expect(rebuild).toHaveCount(0);
  expect(existsSync(join(path, ".tools/compiler"))).toBe(false);
  expect(readFileSync(savedPath, "utf8")).toBe("keep this file");
  await shoot(dashboard, "layer-rebuilt");

  const sweep = await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "pooled-ignored-sweep", enabled: false },
  });
  expect(sweep.ok()).toBe(true);
  await openPool(dashboard, daemon.baseURL);
  await expect(layerSettings.getByRole("textbox", { name: /Preserved dependency paths/ })).toBeVisible();
});

test("with the flag off, a slot shows no layer and no Rebuild layer button", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon.baseURL, false);
  await configureSetup(dashboard, daemon.baseURL, daemon.repo);
  await leaseAndReturn(dashboard, daemon.baseURL, daemon.repo);

  const pool = await openPool(dashboard, daemon.baseURL);
  const card = pool.getByRole("article", { name: "Slot 1" });
  await expect(card).toBeVisible();
  await expect(card.getByLabel("Prepared layer of slot 1")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Rebuild layer" })).toHaveCount(0);
});

test("a preservation path saved during a lease keeps its files through return and reuse", async ({ dashboard, daemon }) => {
  appendFileSync(join(daemon.repo, ".git/info/exclude"), "\n.cache/\n");
  const acquire = async () => {
    const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label: "cache preservation" },
    });
    expect(response.status()).toBe(201);
    return await response.json() as { path: string; leaseId: string };
  };
  const lease = await acquire();
  const cache = join(lease.path, ".cache/compiler/kept");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "index"), "warm cache");
  writeFileSync(join(lease.path, ".cache/compiler/diagnostic"), "lease output");

  const pool = await openPool(dashboard, daemon.baseURL);
  const settings = pool.getByRole("group", { name: "Prepared layer", exact: true });
  const paths = settings.getByRole("textbox", { name: /Preserved dependency paths/ });
  await paths.fill(".cache/*/kept");
  const [saved] = await Promise.all([
    dashboard.waitForResponse(response => response.url().endsWith("/api/worktrees/config") && response.request().method() === "PUT"),
    settings.getByRole("button", { name: "Save paths" }).click(),
  ]);
  expect(saved.ok()).toBe(true);
  const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, { data: { leaseId: lease.leaseId } });
  expect(returned.ok()).toBe(true);
  expect(readFileSync(join(cache, "index"), "utf8")).toBe("warm cache");
  expect(existsSync(join(lease.path, ".cache/compiler/diagnostic"))).toBe(false);

  const reused = await acquire();
  expect(reused.path).toBe(lease.path);
  expect(readFileSync(join(cache, "index"), "utf8")).toBe("warm cache");
  const card = pool.getByRole("article", { name: "Slot 1" });
  await expect(card.getByRole("list", { name: "Prepared layer of slot 1" }).getByRole("listitem")).toHaveText([".cache/compiler/kept"]);
  await card.scrollIntoViewIfNeeded();
  await shoot(dashboard, "preserved-path-reused");
});

/** Quarantine slot `ordinal` the way a failed proof leaves it, behind the daemon's back. */
function quarantineSlot(
  daemon: Parameters<typeof withDaemonDb>[0],
  ordinal: number,
  fields: { category: string; reason: string; ownerKind?: string; ownerKey?: string; heldReason?: string },
): void {
  withDaemonDb(daemon, (db) => {
    const now = Date.now();
    const changed = db.prepare(
      `UPDATE worktree_slots SET state = 'quarantined', quarantine_category = ?, quarantine_reason = ?,
         quarantined_at = ?, last_released_owner_kind = COALESCE(?, last_released_owner_kind),
         last_released_owner_key = COALESCE(?, last_released_owner_key), held_reason = ?,
         version = version + 1, updated_at = ?
       WHERE ordinal = ?`,
    ).run(fields.category, fields.reason, now, fields.ownerKind ?? null, fields.ownerKey ?? null,
      fields.heldReason ?? null, now, ordinal);
    expect(changed.changes).toBe(1);
  });
}

test.describe("self-healing slots", () => {
  // The rebuild runs in the background maintenance sweep; 30 s is the shortest cadence it takes.
  test.use({ daemonEnv: { MISSION_WORKTREE_SWEEP_MS: "30000" } });

  test("a lease-free slot that fails its proof is rebuilt in the background and the pool says so", async ({ dashboard, daemon }) => {
    test.setTimeout(240_000);
    await configureSetup(dashboard, daemon.baseURL, daemon.repo);
    const path = await leaseAndReturn(dashboard, daemon.baseURL, daemon.repo);
    // Two rebuilds earlier today, so this one is the third and the pool notice appears.
    withDaemonDb(daemon, (db) => {
      const earlier = Date.now() - 3_600_000;
      const history = [1, 2].map((n) => ({ at: earlier + n, ordinal: 90 + n, finding: "a state quarantine: seeded" }));
      db.prepare("UPDATE worktree_pools SET recent_rebuilds = ?").run(JSON.stringify(history));
    });
    // A process in the slot holds the rebuild off (a rebuild never runs beside one), so the
    // sweep cannot take slot 1 before the card is read, whenever the sweep happens to run.
    const occupant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: path, stdio: "ignore" });
    let pool: Awaited<ReturnType<typeof openPool>>;
    try {
      quarantineSlot(daemon, 1, { category: "state", reason: "its HEAD could not be proved" });
      pool = await openPool(dashboard, daemon.baseURL);
      const quarantined = pool.getByRole("article", { name: "Slot 1" });
      await expect(quarantined).toContainText("Rebuilt automatically in the background");
      await expect(quarantined).not.toContainText("Needs operator action");
      await quarantined.scrollIntoViewIfNeeded();
      await shoot(dashboard, "slot-rebuilding");
    } finally {
      occupant.kill("SIGKILL");
    }

    // No click: once the process leaves, the sweep removes slot 1 and provisions slot 2 in its
    // place, and slot 2 ends warm and available, not provisioning or quarantined.
    const replacement = pool.getByRole("article", { name: "Slot 2" });
    await expect(replacement.getByText("available", { exact: true })).toBeVisible({ timeout: 150_000 });
    await expect(pool.getByRole("article", { name: "Slot 1" })).toHaveCount(0);
    expect(existsSync(path)).toBe(false);
    const notice = pool.locator(".wt-rebuild-notice");
    await expect(notice).toHaveText(
      "3 slots rebuilt automatically in the last day. Nothing needs doing. The daemon log records the finding behind each rebuild.",
    );
    await notice.scrollIntoViewIfNeeded();
    await shoot(dashboard, "slot-rebuilt-notice");
  });

  test("a task slot whose archive is not saved yet is held, and says it uses no capacity", async ({ dashboard, daemon }) => {
    await setFlag(dashboard, daemon.baseURL, true);
    await configureSetup(dashboard, daemon.baseURL, daemon.repo);
    await leaseAndReturn(dashboard, daemon.baseURL, daemon.repo);
    // A real task that is never dispatched: a slot whose task no longer exists is rebuilt, not held.
    const created = await dashboard.request.post(`${daemon.baseURL}/api/tasks`, {
      data: { repoRoot: daemon.repo, title: "Held slot owner", intent: "Held slot owner", backlog: true, workflowId: null, enabled: false },
    });
    expect(created.ok()).toBe(true);
    const task = await created.json() as { id: string };
    quarantineSlot(daemon, 1, {
      category: "state",
      reason: "its task exited with work on it",
      ownerKind: "task",
      ownerKey: `${task.id}:0`,
      heldReason: "the archive volume is not mounted",
    });

    const pool = await openPool(dashboard, daemon.baseURL);
    const card = pool.getByRole("article", { name: "Slot 1" });
    const held = card.getByRole("status").filter({ hasText: "Held until" });
    await expect(held).toHaveText(
      "Held until its task\u2019s archive is saved, and retried automatically. It uses none of the pool\u2019s capacity. the archive volume is not mounted",
    );
    await card.scrollIntoViewIfNeeded();
    await shoot(dashboard, "slot-archive-held");
  });

  test("a slot whose task was deleted shows no archive hold and is rebuilt", async ({ dashboard, daemon }) => {
    await setFlag(dashboard, daemon.baseURL, true);
    await configureSetup(dashboard, daemon.baseURL, daemon.repo);
    const path = await leaseAndReturn(dashboard, daemon.baseURL, daemon.repo);
    // A process in the slot holds the rebuild off, so the card is read before the slot goes.
    const occupant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: path, stdio: "ignore" });
    try {
      quarantineSlot(daemon, 1, {
        category: "state",
        reason: "its task exited with work on it",
        ownerKind: "task",
        ownerKey: "deleted-task-e2e:0",
        heldReason: "the archive volume is not mounted",
      });
      const pool = await openPool(dashboard, daemon.baseURL);
      const card = pool.getByRole("article", { name: "Slot 1" });
      await expect(card).toContainText("Rebuilt automatically in the background");
      await expect(card).not.toContainText("Held until");
      await expect(card).not.toContainText("the archive volume is not mounted");
    } finally {
      occupant.kill("SIGKILL");
    }
  });

  test("a quarantined slot a manual lease still holds asks for its operator, not a rebuild", async ({ dashboard, daemon }) => {
    await setFlag(dashboard, daemon.baseURL, true);
    await configureSetup(dashboard, daemon.baseURL, daemon.repo);
    const acquire = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label: "held by hand" },
    });
    expect(acquire.status()).toBe(201);
    // The manual lease stays active: quarantine leaves it in place, and no rebuild clears it.
    quarantineSlot(daemon, 1, { category: "state", reason: "its HEAD could not be proved" });

    const pool = await openPool(dashboard, daemon.baseURL);
    const card = pool.getByRole("article", { name: "Slot 1" });
    await expect(card).toContainText("Needs operator action");
    await expect(card).not.toContainText("Rebuilt automatically");
    await card.scrollIntoViewIfNeeded();
    await shoot(dashboard, "slot-manual-lease-quarantined");
  });

  test("with the flag off, a quarantined slot still needs operator action and stays", async ({ dashboard, daemon }) => {
    await setFlag(dashboard, daemon.baseURL, false);
    await configureSetup(dashboard, daemon.baseURL, daemon.repo);
    await leaseAndReturn(dashboard, daemon.baseURL, daemon.repo);
    quarantineSlot(daemon, 1, { category: "state", reason: "its HEAD could not be proved" });

    const pool = await openPool(dashboard, daemon.baseURL);
    const card = pool.getByRole("article", { name: "Slot 1" });
    await expect(card).toContainText("Needs operator action");
    await expect(card).not.toContainText("Rebuilt automatically");
    await expect(pool.locator(".wt-rebuild-notice")).toHaveCount(0);
  });
});

test("by default a manual lease returns without its copied .env.local even when a preservation rule matches", async ({ dashboard, daemon }) => {
  await configureSetup(dashboard, daemon.baseURL, daemon.repo);
  appendFileSync(join(daemon.repo, ".git/info/exclude"), "\n.env\n.env.*\n");
  writeFileSync(join(daemon.repo, ".env.local"), "API_URL=http://localhost:4000\n");

  const acquire = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "env lease" },
  });
  expect(acquire.status()).toBe(201);
  const lease = await acquire.json() as { path: string; leaseId: string };
  expect(readFileSync(join(lease.path, ".env.local"), "utf8")).toBe("API_URL=http://localhost:4000\n");

  const pool = await openPool(dashboard, daemon.baseURL);
  const settings = pool.getByRole("group", { name: "Prepared layer", exact: true });
  await expect(settings.getByText("Env files copied from the main checkout leave with the lease, even when a rule matches.")).toBeVisible();
  const paths = settings.getByRole("textbox", { name: /Preserved dependency paths/ });
  await paths.fill(".env.local");
  const [saved] = await Promise.all([
    dashboard.waitForResponse(response => response.url().endsWith("/api/worktrees/config") && response.request().method() === "PUT"),
    settings.getByRole("button", { name: "Save paths" }).click(),
  ]);
  expect(saved.ok()).toBe(true);

  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await paths.focus();
    await settings.screenshot({ path: `${EVIDENCE}env-copy-preservation-help.png`, animations: "disabled" });
  }

  const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, { data: { leaseId: lease.leaseId } });
  expect(returned.ok()).toBe(true);
  expect(existsSync(join(lease.path, ".env.local"))).toBe(false);
  expect(readFileSync(join(daemon.repo, ".env.local"), "utf8")).toBe("API_URL=http://localhost:4000\n");

  // The copy was lease output: Settings > Worktrees lists only what setup produced as the layer.
  const card = pool.getByRole("article", { name: "Slot 1" });
  await expect(card.getByRole("list", { name: "Prepared layer of slot 1" }).getByRole("listitem")).toHaveText([".tools"]);
  await card.scrollIntoViewIfNeeded();
  await shoot(dashboard, "env-lease-returned");
});

test("with the flag off, a manual lease receives no env file", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon.baseURL, false);
  appendFileSync(join(daemon.repo, ".git/info/exclude"), "\n.env\n.env.*\n");
  writeFileSync(join(daemon.repo, ".env.local"), "API_URL=http://localhost:4000\n");
  const acquire = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "env lease off" },
  });
  expect(acquire.status()).toBe(201);
  const lease = await acquire.json() as { path: string };
  expect(existsSync(join(lease.path, ".env.local"))).toBe(false);
});
