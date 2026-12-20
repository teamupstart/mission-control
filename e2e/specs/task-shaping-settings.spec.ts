import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { openShaperDetails } from "../fixtures/shaping-details.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

// Settings > Task shaping, end to end against the shipped registry: the category follows its
// flag in every open window with no reload, an import is reviewed and saved switched off, and
// every control writes at once and reaches a second window. The shaper is the unit suite's own
// `command` fixture, run by this Node, so nothing here spends model tokens or reaches a network.

const FAKE_SHAPER = fileURLToPath(new URL("../../test/fixtures/fake-shaper.mjs", import.meta.url));
const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("task-shaping-settings") : null;

function commandShaper(id: string, label: string, extra: Record<string, unknown> = {}) {
  return {
    id, label, stage: "gather",
    transport: { type: "command", command: process.execPath, args: [FAKE_SHAPER, "ok"] },
    timeoutMs: 30_000, ...extra,
  };
}

async function setFlag(daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "task-shaping", enabled }),
  });
  expect(response.ok).toBe(true);
}

async function shapingConfig(daemon: DaemonHandle): Promise<{
  caller: { user: string };
  limits: { deadlineMs: number; totalBytes: number };
  shapers: Array<{ id: string }>;
  overrides: Record<string, boolean>;
  order: string[];
}> {
  const response = await fetch(`${daemon.baseURL}/api/shaping`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { config: Awaited<ReturnType<typeof shapingConfig>> }).config;
}

const rail = (window: Page) => window.getByRole("tablist", { name: "Settings categories" });
const panel = (window: Page) => window.getByRole("region", { name: "Task shaping" });
const row = (window: Page, label: string) => panel(window).getByRole("group", { name: label, exact: true });
const pill = (window: Page, label: string) => window.getByRole("button", { name: new RegExp(`^${label}: (on|off)$`) });
const gatherRows = (window: Page): Locator => panel(window).getByRole("group", { name: "Gather" }).locator(".shaping-row strong");

async function capture(window: Page, name: string): Promise<void> {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await window.screenshot({ path: `${EVIDENCE}${name}.png`, fullPage: true });
}

test("Settings > Task shaping follows its flag live and drives every shaping intent", async ({ dashboard: page, context, daemon }) => {
  test.setTimeout(120_000);
  // A shaper stored while the flag was on, then the flag switched off again: a window opened now
  // must not see it until the flag returns.
  await setFlag(daemon, true);
  const seeded = await fetch(`${daemon.baseURL}/api/shaping`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "upsert", shaper: commandShaper("seeded-notes", "Seeded notes") }),
  });
  expect(seeded.status).toBe(200);
  await setFlag(daemon, false);

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  let peerNavigations = 0;
  peer.on("framenavigated", (frame) => { if (frame === peer.mainFrame()) peerNavigations++; });

  // Off: absent from the rail, the page and search, in both windows.
  await expect(rail(peer).getByRole("tab", { name: "Feature flags" })).toBeVisible();
  await expect(rail(peer).getByRole("tab", { name: "Task shaping" })).toHaveCount(0);
  await expect(peer.getByRole("tab", { name: "Display", selected: true })).toBeVisible();
  await expect(panel(peer)).toHaveCount(0);
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("shaper");
  await expect(page.getByRole("option", { name: "Task shaping settings, panel" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // On, from the other window: the peer's link now opens the panel, filled with what is stored.
  await page.getByRole("button", { name: /^Task shaping:/ }).click();
  await expect(rail(peer).getByRole("tab", { name: "Task shaping" })).toBeVisible();
  await expect(peer.getByRole("tab", { name: "Task shaping", selected: true })).toBeVisible();
  await expect(row(peer, "Seeded notes")).toBeVisible();
  await expect(pill(peer, "Seeded notes")).toHaveAccessibleName("Seeded notes: off");
  await expect(row(peer, "Seeded notes")).toContainText(`Runs: ${process.execPath} ${FAKE_SHAPER} ok`);
  await expect(rail(page).getByRole("tab", { name: "Task shaping" })).toBeVisible();

  // Search finds it now, and lands on it.
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("shaper");
  await page.getByRole("option", { name: "Task shaping settings, panel" }).click();
  await expect(page.getByRole("tab", { name: "Task shaping", selected: true })).toBeVisible();
  await expect(row(page, "Seeded notes")).toBeVisible();

  // Import: a manifest that breaks the credential rule is refused with its reason, and nothing is saved.
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await expect(dialog).toBeVisible();
  const manifest = dialog.getByRole("textbox", { name: "Manifest" });
  await manifest.fill(JSON.stringify({
    id: "leaky", label: "Leaky", stage: "select",
    transport: { type: "http", url: "https://context.example/shape", headers: { authorization: "Bearer sk-live-literal" } },
  }));
  await expect(dialog.getByRole("alert")).toContainText("must be a reference such as {env:NAME}");
  await expect(dialog.getByRole("button", { name: "Save switched off" })).toBeDisabled();

  // A valid manifest asks to start on; the review shows exactly what it runs and says it is saved off.
  await manifest.fill(JSON.stringify({ ...commandShaper("repo-notes", "Repository notes", { transport: {
    type: "command", command: process.execPath, args: [FAKE_SHAPER, "ok"], env: ["REPO_NOTES_TOKEN"],
  } }), enabled: true }, null, 2));
  const review = dialog.getByRole("region", { name: "What this shaper runs or calls" });
  await expect(review).toContainText(`${process.execPath} ${FAKE_SHAPER} ok`);
  await expect(review).toContainText("REPO_NOTES_TOKEN");
  await expect(review).toContainText("Runs on this machine as you");
  await expect(dialog).toContainText("an imported shaper is saved switched off");
  await expectContentClearsBorder(dialog);
  await capture(page, "import-review");
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(pill(page, "Repository notes")).toHaveAccessibleName("Repository notes: off");
  await expect(pill(peer, "Repository notes")).toHaveAccessibleName("Repository notes: off");
  expect((await shapingConfig(daemon)).overrides["repo-notes"]).toBe(false);

  // Enable: at once here, and in the other window.
  await pill(page, "Repository notes").click();
  await expect(pill(page, "Repository notes")).toHaveAccessibleName("Repository notes: on");
  await expect(pill(peer, "Repository notes")).toHaveAccessibleName("Repository notes: on");
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["repo-notes"]).toBe(true);

  // Reorder within the stage, mirrored in the other window.
  await expect(gatherRows(page)).toHaveText(["Seeded notes", "Repository notes"]);
  await openShaperDetails(page, "Repository notes");
  await page.getByRole("button", { name: "Move Repository notes up" }).click();
  await expect(gatherRows(page)).toHaveText(["Repository notes", "Seeded notes"]);
  await expect(gatherRows(peer)).toHaveText(["Repository notes", "Seeded notes"]);
  await expect(page.getByRole("button", { name: "Move Repository notes up" })).toBeDisabled();
  expect((await shapingConfig(daemon)).order).toEqual(["repo-notes", "seeded-notes"]);

  // Dry run against a repository Mission Control knows.
  await page.getByRole("button", { name: "Dry-run Repository notes" }).click();
  const dryRun = page.getByRole("dialog", { name: "Dry-run Repository notes" });
  await expect(dryRun).toBeVisible();
  // The dialog offers the first known repository once the list arrives; wait for it, so typing a
  // path never races that default into the same field.
  await expect(dryRun.getByLabel("Repository")).not.toHaveValue("");
  await dryRun.getByLabel("Repository").fill(daemon.repo);
  await dryRun.getByLabel("Prompt (optional)").click();
  await dryRun.getByRole("button", { name: "Run", exact: true }).click();
  const result = dryRun.getByRole("region", { name: "Dry-run result" });
  await expect(result).toContainText("OK", { timeout: 45_000 });
  await expect(result).toContainText(/\d[\d,]* ms/);
  await expect(result).toContainText("1 entry would be added");
  await expect(result.getByRole("article", { name: "One" })).toContainText("first entry for");
  await expectContentClearsBorder(dryRun);
  await capture(page, "dry-run");
  await dryRun.getByRole("button", { name: "Close" }).click();
  await expect(dryRun).toHaveCount(0);

  // Caller identity and the two budgets.
  await panel(page).getByRole("textbox", { name: "Caller identity" }).fill("  operator@example.test ");
  await panel(page).getByRole("spinbutton", { name: "Step deadline (ms)" }).fill("20000");
  await panel(page).getByRole("spinbutton", { name: "Context budget (KiB)" }).fill("48");
  await panel(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(panel(peer).getByRole("textbox", { name: "Caller identity" })).toHaveValue("operator@example.test");
  await expect(panel(peer).getByRole("spinbutton", { name: "Step deadline (ms)" })).toHaveValue("20000");
  await expect(panel(peer).getByRole("spinbutton", { name: "Context budget (KiB)" })).toHaveValue("48");
  const saved = await shapingConfig(daemon);
  expect(saved.caller.user).toBe("operator@example.test");
  expect(saved.limits).toMatchObject({ deadlineMs: 20_000, totalBytes: 48 * 1024 });
  await expect(panel(page).getByRole("button", { name: "Save", exact: true })).toBeDisabled();

  // A refused write rolls back and says why. The daemon is made to refuse this one write.
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_shaper", reason: "Refused for this test." }) });
  });
  await pill(page, "Seeded notes").click();
  await expect(row(page, "Seeded notes").getByRole("alert")).toHaveText("Refused for this test.");
  await expect(pill(page, "Seeded notes")).toHaveAccessibleName("Seeded notes: off");
  await expect(pill(peer, "Seeded notes")).toHaveAccessibleName("Seeded notes: off");
  expect((await shapingConfig(daemon)).overrides["seeded-notes"]).toBe(false);
  // An import the daemon refuses keeps the dialog open with the reason, and adds no row.
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const refusedImport = page.getByRole("dialog", { name: "Import a shaper" });
  await expect(refusedImport.getByRole("alert")).toHaveCount(0);
  await refusedImport.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(commandShaper("refused-notes", "Refused notes")));
  await refusedImport.getByRole("button", { name: "Save switched off" }).click();
  await expect(refusedImport.getByRole("alert")).toHaveText("Refused for this test.");
  await refusedImport.getByRole("button", { name: "Cancel" }).click();
  await expect(refusedImport).toHaveCount(0);
  await expect(row(page, "Refused notes")).toHaveCount(0);
  await page.unroute("**/api/shaping");

  // Remove asks once more, then goes from both windows.
  await openShaperDetails(page, "Seeded notes");
  await page.getByRole("button", { name: "Remove Seeded notes" }).click();
  await page.getByRole("button", { name: "Confirm removing Seeded notes" }).click();
  await expect(row(page, "Seeded notes")).toHaveCount(0);
  await expect(row(peer, "Seeded notes")).toHaveCount(0);
  await expect(gatherRows(page)).toHaveText(["Repository notes"]);
  expect((await shapingConfig(daemon)).shapers.map((entry) => entry.id)).toEqual(["repo-notes"]);
  await capture(peer, "panel");

  // Off again from the first window: the category leaves the peer's rail, its page and search.
  await page.getByRole("tab", { name: "Feature flags" }).click();
  await page.getByRole("button", { name: /^Task shaping:/ }).click();
  await expect(rail(peer).getByRole("tab", { name: "Task shaping" })).toHaveCount(0);
  await expect(panel(peer)).toHaveCount(0);
  await expect(peer.getByRole("tab", { name: "Display", selected: true })).toBeVisible();
  expect(peerNavigations, "the second window changed without navigating").toBe(0);
});

/**
 * Counts, inside the page, each shaping write whose reply the app has read in full. A response
 * reaching the browser says nothing about the app having handled it; this ticks one macrotask
 * after the app's own read of the body resolves, once the code awaiting it has run.
 */
async function countReadWrites(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const counter = window as unknown as { shapingWritesRead: number };
    counter.shapingWritesRead = 0;
    const original = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await original(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if ((init?.method ?? "GET").toUpperCase() === "PUT" && new URL(url, location.href).pathname === "/api/shaping") {
        const read = response.json.bind(response);
        response.json = async () => {
          try {
            return await read();
          } finally {
            setTimeout(() => { counter.shapingWritesRead += 1; }, 0);
          }
        };
      }
      return response;
    };
  });
  // The dashboard fixture has already loaded the page, and the hash navigation that follows keeps
  // the same document, so the script runs only once the page loads again.
  await page.reload();
}

/** Waits until the app has handled `count` shaping write replies, then for two frames to paint. */
async function writesHandled(page: Page, count: number): Promise<void> {
  await expect.poll(() => page.evaluate(() => (window as unknown as { shapingWritesRead: number }).shapingWritesRead)).toBe(count);
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function putShaping(daemon: DaemonHandle, intent: unknown): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/shaping`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(intent),
  });
  expect(response.status).toBe(200);
}

/** A fixture shaper running one mode of the unit suite's fake shaper, with its extra arguments. */
function modeShaper(id: string, label: string, mode: string, ...args: string[]) {
  return commandShaper(id, label, { transport: { type: "command", command: process.execPath, args: [FAKE_SHAPER, mode, ...args] } });
}

test("the panel's other paths: switching off, keeping a shaper, a file import, the identity and budget bounds, Reset, a refused save, and dry runs that fail or are closed", async ({ dashboard: page, context, daemon }) => {
  // Many steps, each opening a row's Details first: under a loaded parallel run it has taken over
  // two minutes, so its budget leaves room for that.
  test.setTimeout(180_000);
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("on-notes", "On notes") });
  await putShaping(daemon, { kind: "enable", id: "on-notes", enabled: true });
  await putShaping(daemon, { kind: "upsert", shaper: modeShaper("broken-notes", "Broken notes", "fail") });
  // Slow enough that the dialog is closed long before it answers, inside its own 30 s timeout.
  // A marker of this run's own, which the fixture ignores, so the process check below finds the
  // shaper this test started and never one another run in the same checkout started.
  const slowMarker = "run-" + randomUUID();
  await putShaping(daemon, { kind: "upsert", shaper: modeShaper("slow-notes", "Slow notes", "slow", "25000", slowMarker) });

  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(row(page, "On notes")).toBeVisible();
  await expect(row(peer, "On notes")).toBeVisible();

  // Switching an on shaper off, at once in both windows.
  await expect(pill(page, "On notes")).toHaveAccessibleName("On notes: on");
  await pill(page, "On notes").click();
  await expect(pill(page, "On notes")).toHaveAccessibleName("On notes: off");
  await expect(pill(peer, "On notes")).toHaveAccessibleName("On notes: off");
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["on-notes"]).toBe(false);

  // Keep, at the removal prompt, removes nothing.
  await openShaperDetails(page, "On notes");
  await page.getByRole("button", { name: "Remove On notes" }).click();
  await expect(page.getByRole("button", { name: "Confirm removing On notes" })).toBeVisible();
  await row(page, "On notes").getByRole("button", { name: "Keep" }).click();
  await expect(page.getByRole("button", { name: "Confirm removing On notes" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove On notes" })).toBeVisible();
  await expect(row(page, "On notes")).toBeVisible();
  await expect(row(peer, "On notes")).toBeVisible();
  expect((await shapingConfig(daemon)).shapers.map((entry) => entry.id)).toContain("on-notes");

  // Import through the file chooser: the chosen file fills the manifest, is reviewed, and is saved off.
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const fromFile = page.getByRole("dialog", { name: "Import a shaper" });
  await fromFile.getByLabel("Choose a manifest file").setInputFiles({
    name: "file-notes.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(modeShaper("file-notes", "File notes", "ok"), null, 2)),
  });
  await expect(fromFile.getByRole("textbox", { name: "Manifest" })).toHaveValue(/"id": "file-notes"/);
  const fileReview = fromFile.getByRole("region", { name: "What this shaper runs or calls" });
  await expect(fileReview).toContainText("File notes");
  await expect(fileReview).toContainText(`${process.execPath} ${FAKE_SHAPER} ok`);
  await fromFile.getByRole("button", { name: "Save switched off" }).click();
  await expect(fromFile).toHaveCount(0);
  await expect(pill(page, "File notes")).toHaveAccessibleName("File notes: off");
  await expect(pill(peer, "File notes")).toHaveAccessibleName("File notes: off");
  expect((await shapingConfig(daemon)).overrides["file-notes"]).toBe(false);

  // The budgets: inside and at both bounds Save is offered; just outside, empty, or not a whole
  // number of milliseconds, it is not, and the field says why.
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  const deadline = form.getByRole("spinbutton", { name: "Step deadline (ms)" });
  const budget = form.getByRole("spinbutton", { name: "Context budget (KiB)" });
  const save = form.getByRole("button", { name: "Save", exact: true });
  const reset = form.getByRole("button", { name: "Reset" });
  const deadlineProblem = form.getByText("A whole number of milliseconds from 100 to 60,000.");
  const budgetProblem = form.getByText("From 1 to 64 KiB.");
  await expect(deadline).toHaveValue("10000");
  await expect(budget).toHaveValue("32");
  await expect(save).toBeDisabled();
  // Each bound saves, stores the exact byte count, and reaches the other window, as does a deadline
  // that is not a multiple of 100 and a fractional budget. The last pair puts back the defaults
  // the checks below start from.
  const peerDeadline = panel(peer).getByRole("spinbutton", { name: "Step deadline (ms)" });
  const peerBudget = panel(peer).getByRole("spinbutton", { name: "Context budget (KiB)" });
  const savedPairs = [["100", "1", 1024], ["60000", "64", 65_536], ["101", "1.5", 1536], ["10000", "32", 32_768]] as const;
  for (const [deadlineMs, kib, totalBytes] of savedPairs) {
    await deadline.fill(deadlineMs);
    await budget.fill(kib);
    await expect(deadlineProblem).toHaveCount(0);
    await expect(budgetProblem).toHaveCount(0);
    await expect(save).toBeEnabled();
    await save.click();
    await expect.poll(async () => (await shapingConfig(daemon)).limits)
      .toMatchObject({ deadlineMs: Number(deadlineMs), totalBytes });
    await expect(peerDeadline).toHaveValue(deadlineMs);
    await expect(peerBudget).toHaveValue(kib);
    await expect(deadline).toHaveValue(deadlineMs);
    await expect(budget).toHaveValue(kib);
    await expect(save).toBeDisabled();
  }
  for (const bad of ["99", "60001", "", "150.5"]) {
    await deadline.fill(bad);
    await expect(deadlineProblem).toBeVisible();
    await expect(save).toBeDisabled();
  }
  await deadline.fill("20000");
  // 64.0001 KiB rounds to the maximum in bytes, but is above the field's own bound, so it is refused too.
  for (const bad of ["0.5", "65", "", "64.0001"]) {
    await budget.fill(bad);
    await expect(budgetProblem).toBeVisible();
    await expect(save).toBeDisabled();
  }
  // Reset puts back the confirmed values.
  await reset.click();
  await expect(deadline).toHaveValue("10000");
  await expect(budget).toHaveValue("32");
  await expect(deadlineProblem).toHaveCount(0);
  await expect(budgetProblem).toHaveCount(0);
  await expect(save).toBeDisabled();
  await expect(reset).toBeDisabled();

  // The caller identity is at most 256 characters: 257 is refused before it is sent, 256 saves.
  const identity = form.getByRole("textbox", { name: "Caller identity" });
  const identityProblem = form.getByText("At most 256 characters.");
  await identity.fill("a".repeat(257));
  await expect(identityProblem).toBeVisible();
  await expect(save).toBeDisabled();
  await identity.fill("a".repeat(256));
  await expect(identityProblem).toHaveCount(0);
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("a".repeat(256));
  await expect(panel(peer).getByRole("textbox", { name: "Caller identity" })).toHaveValue("a".repeat(256));
  await expect(save).toBeDisabled();

  // A budget stored through the API that is not a whole number of KiB survives a save of another
  // setting: the field shows it rounded, and the stored bytes are kept, not read back from that text.
  await putShaping(daemon, { kind: "settings", limits: { totalBytes: 1025 } });
  await expect(budget).toHaveValue("1.001");
  await identity.fill("precise");
  await save.click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("precise");
  expect((await shapingConfig(daemon)).limits.totalBytes).toBe(1025);
  await putShaping(daemon, { kind: "settings", limits: { totalBytes: 32_768 } });
  await expect(budget).toHaveValue("32");

  // A refused settings save shows the daemon's reason and the fields go back to the stored values.
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_shaper", reason: "Settings refused for this test." }) });
  });
  await deadline.fill("20000");
  await budget.fill("48");
  await save.click();
  await expect(form.getByRole("alert")).toHaveText("Settings refused for this test.");
  await expect(deadline).toHaveValue("10000");
  await expect(budget).toHaveValue("32");
  await page.unroute("**/api/shaping");
  expect((await shapingConfig(daemon)).limits).toMatchObject({ deadlineMs: 10_000, totalBytes: 32 * 1024 });
  await expect(panel(peer).getByRole("spinbutton", { name: "Step deadline (ms)" })).toHaveValue("10000");

  // A dry-run request that fails shows its reason and no result.
  const openDryRun = async (label: string) => {
    await openShaperDetails(page, `${label}`);
    await page.getByRole("button", { name: `Dry-run ${label}` }).click();
    const dialog = page.getByRole("dialog", { name: `Dry-run ${label}` });
    await expect(dialog.getByLabel("Repository")).not.toHaveValue("");
    await dialog.getByLabel("Repository").fill(daemon.repo);
    await dialog.getByLabel("Prompt (optional)").click();
    return dialog;
  };
  await page.route("**/api/shaping/test", (route) => route.fulfill({
    status: 400, contentType: "application/json", body: JSON.stringify({ error: "unknown_repository", reason: "Dry run refused for this test." }),
  }));
  let dialog = await openDryRun("On notes");
  await dialog.getByRole("button", { name: "Run", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Dry run refused for this test.");
  await expect(dialog.getByRole("region", { name: "Dry-run result" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).click();
  await page.unroute("**/api/shaping/test");

  // A success reply missing its fields is an error, never drawn as a run that would add nothing.
  await page.route("**/api/shaping/test", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ summary: null }),
  }));
  dialog = await openDryRun("On notes");
  await dialog.getByRole("button", { name: "Run", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("The daemon's dry-run reply was incomplete, so its result cannot be shown.");
  await expect(dialog.getByRole("region", { name: "Dry-run result" })).toHaveCount(0);
  await expect(dialog.getByText("Nothing would be added.")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).click();
  await page.unroute("**/api/shaping/test");

  // A shaper that fails is an outcome in a successful reply, not a request error.
  dialog = await openDryRun("Broken notes");
  await dialog.getByRole("button", { name: "Run", exact: true }).click();
  const result = dialog.getByRole("region", { name: "Dry-run result" });
  await expect(result.locator(".shaping-outcome strong")).toHaveText("Failed", { timeout: 45_000 });
  await expect(result).toContainText("the shaper broke");
  await expect(result).toContainText("Nothing would be added.");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await capture(page, "dry-run-failed");
  await dialog.getByRole("button", { name: "Close" }).click();

  // Another window replaces On notes, with the same id and label, while its dry-run dialog is open:
  // the dialog says so and will not run the replacement under the name it opened with.
  dialog = await openDryRun("On notes");
  await putShaping(daemon, { kind: "upsert", shaper: modeShaper("on-notes", "On notes", "degraded") });
  await expect(dialog.getByRole("alert")).toContainText("was replaced in another window since this dialog opened");
  await expect(dialog.getByRole("button", { name: "Run", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Close" }).click();

  // The same for a removal awaiting confirmation: it was opened for the earlier definition, so it
  // closes rather than deleting the replacement.
  await openShaperDetails(page, "On notes");
  await page.getByRole("button", { name: "Remove On notes" }).click();
  await expect(page.getByRole("button", { name: "Confirm removing On notes" })).toBeVisible();
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("on-notes", "On notes") });
  await expect(page.getByRole("button", { name: "Confirm removing On notes" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove On notes" })).toBeVisible();
  expect((await shapingConfig(daemon)).shapers.map((entry) => entry.id)).toContain("on-notes");

  // Closing the dialog while a dry run is still going cancels its request, and the daemon stops
  // the shaper with it: the process is gone long before the 25 s it would otherwise take.
  dialog = await openDryRun("Slow notes");
  await dialog.getByRole("button", { name: "Run", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Running Slow notes…");
  await expect.poll(() => slowShaperRunning(slowMarker), { timeout: 15_000 }).toBe(true);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => slowShaperRunning(slowMarker), { timeout: 10_000 }).toBe(false);
});

/** Whether the slow fixture shaper this test registered, named by its marker, is a live process. */
function slowShaperRunning(marker: string): boolean {
  return execFileSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" })
    .split("\n").some((line) => line.includes(`${FAKE_SHAPER} slow 25000 ${marker}`));
}

// The race the settings hook exists for: this window's write commits, but its HTTP answer is held
// while the peer writes something newer. The event stream already said the first write landed, so
// the peer's later write stays authoritative here: the held answer never draws the older state.
test("a peer's newer write wins while this window's own write answer is still held", async ({ dashboard: page, context, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("race-notes", "Race notes") });
  await countReadWrites(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Race notes")).toHaveAccessibleName("Race notes: off");
  await expect(pill(peer, "Race notes")).toHaveAccessibleName("Race notes: off");

  // Let this window's write reach the daemon, and hold its answer until the peer has written.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let committed!: () => void;
  const reachedDaemon = new Promise<void>((resolve) => { committed = resolve; });
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    const response = await route.fetch();
    committed();
    await held;
    await route.fulfill({ response });
  });

  await pill(page, "Race notes").click();
  await reachedDaemon;
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["race-notes"]).toBe(true);
  await expect(pill(peer, "Race notes")).toHaveAccessibleName("Race notes: on");
  // The stream's frame already showed the write, so the panel takes other edits at once; the same
  // switch waits for its own answer, so no second write on it can be undone by the first.
  await expect(pill(page, "Race notes")).toHaveAccessibleName("Race notes: on");
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled();
  await expect(pill(page, "Race notes")).toBeDisabled();

  // The peer writes the newer state while the first answer is still held.
  await pill(peer, "Race notes").click();
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["race-notes"]).toBe(false);
  await expect(pill(peer, "Race notes")).toHaveAccessibleName("Race notes: off");
  // Already shown here before the held answer arrives: the stream's frame beats this window's optimism.
  await expect(pill(page, "Race notes")).toHaveAccessibleName("Race notes: off");

  // The older answer lands, and changes nothing either window shows.
  release();
  // The held answer has been read and handled before anything is checked, so the checks below
  // see what it left behind, not the state from before it arrived.
  await writesHandled(page, 1);
  await expect(pill(page, "Race notes")).toBeEnabled();
  await expect(pill(page, "Race notes")).toHaveAccessibleName("Race notes: off");
  await expect(pill(peer, "Race notes")).toHaveAccessibleName("Race notes: off");
  await expect(row(page, "Race notes").getByRole("alert")).toHaveCount(0);
  expect((await shapingConfig(daemon)).overrides["race-notes"]).toBe(false);
  await page.unroute("**/api/shaping");
});

// A frame can show what this window asked for when a peer wrote it. This window's enable is held
// before it reaches the daemon while a peer replaces the shaper and switches the replacement on:
// the frame shows "on" and frees the controls, then the daemon refuses the held enable because
// the definition it named is gone. The HTTP answer decides the outcome, so the refusal is shown.
test("a refused write is shown even after a peer's frame already showed what it asked for", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("swap-notes", "Swap notes") });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Swap notes")).toHaveAccessibleName("Swap notes: off");

  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let sent!: () => void;
  const requested = new Promise<void>((resolve) => { sent = resolve; });
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    sent();
    await held;
    await route.continue();
  });
  const answer = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  await pill(page, "Swap notes").click();
  await requested;
  // The peer replaces the definition this window showed, then switches the replacement on.
  // A peer switches the same definition on: that frame is this click's outcome and frees the
  // row. Only then does it replace the definition, so the held click names one that is gone.
  await putShaping(daemon, { kind: "enable", id: "swap-notes", enabled: true });
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled();
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("swap-notes", "Swap notes", { timeoutMs: 20_000 }) });
  await putShaping(daemon, { kind: "enable", id: "swap-notes", enabled: true });
  await expect(pill(page, "Swap notes")).toHaveAccessibleName("Swap notes: on");
  // The switch that sent the held request waits for its answer.
  await expect(pill(page, "Swap notes")).toBeDisabled();

  release();
  expect((await answer).status()).toBe(409);
  await expect(row(page, "Swap notes").getByRole("alert"))
    .toHaveText("\"swap-notes\" changed in another window since it was shown here, so nothing was done. Review it again first.");
  // The peer's switch stays: the refusal changed nothing the daemon stores.
  await expect(pill(page, "Swap notes")).toHaveAccessibleName("Swap notes: on");
  expect((await shapingConfig(daemon)).overrides["swap-notes"]).toBe(true);
  await page.unroute("**/api/shaping");
});

test("the import dialog offers Save only for a file it has read and reviewed", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  // Every file read waits until the test finishes it or fails it.
  await page.evaluate(() => {
    const read = Blob.prototype.text;
    const hooks = window as unknown as { finishRead?: (fail: boolean) => void };
    Blob.prototype.text = function (this: Blob) {
      return new Promise<string>((resolve, reject) => {
        hooks.finishRead = (fail) => {
          if (fail) reject(new Error("The disk went away."));
          else read.call(this).then(resolve, reject);
        };
      });
    };
  });
  const finishRead = (fail: boolean) => page.evaluate((value) => {
    (window as unknown as { finishRead: (fail: boolean) => void }).finishRead(value);
  }, fail);
  const file = (id: string, label: string) => ({
    name: id + ".json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(commandShaper(id, label))),
  });

  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  const manifest = dialog.getByRole("textbox", { name: "Manifest" });
  const save = dialog.getByRole("button", { name: "Save switched off" });
  const chooser = dialog.getByLabel("Choose a manifest file");
  const pasted = JSON.stringify(commandShaper("pasted-notes", "Pasted notes"));
  await manifest.fill(pasted);
  await expect(save).toBeEnabled();

  // While a chosen file is read, what was reviewed before is gone and nothing can be saved.
  await chooser.setInputFiles(file("chosen-notes", "Chosen notes"));
  await expect(dialog.getByRole("status")).toHaveText("Reading chosen-notes.json…");
  await expect(manifest).toHaveValue("");
  await expect(save).toBeDisabled();
  await finishRead(false);
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await expect(manifest).toHaveValue(/"id":"chosen-notes"/);
  await expect(dialog.getByRole("region", { name: "What this shaper runs or calls" })).toContainText("Chosen notes");
  await expect(save).toBeEnabled();

  // A file that fails to read leaves nothing to save, not the file reviewed before it.
  await chooser.setInputFiles(file("lost-notes", "Lost notes"));
  await expect(save).toBeDisabled();
  await finishRead(true);
  await expect(dialog.getByRole("alert")).toHaveText("Could not read lost-notes.json: The disk went away.");
  await expect(manifest).toHaveValue("");
  await expect(save).toBeDisabled();

  // Nor does one too large to read, chosen over a pasted manifest.
  await manifest.fill(pasted);
  await expect(save).toBeEnabled();
  await chooser.setInputFiles({ name: "huge.json", mimeType: "application/json", buffer: Buffer.alloc(70_000, 0x20) });
  await expect(dialog.getByRole("alert")).toContainText("huge.json is 70,000 bytes.");
  await expect(manifest).toHaveValue("");
  await expect(save).toBeDisabled();

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await shapingConfig(daemon)).shapers).toEqual([]);
});

// The peer's frame frees the panel while this window's first switch is held; the operator switches
// another shaper, which lands, and then the held switch is refused. That refusal is the first
// click's, so it says so instead of reading as the outcome of the switch just made.
test("a refusal that lands after a newer write names the earlier action", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("late-notes", "Late notes") });
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("next-notes", "Next notes") });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Late notes")).toHaveAccessibleName("Late notes: off");
  const reached = gate();
  const goes = gate();
  let first: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || first) return route.fallback();
    first = route.request();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  await pill(page, "Late notes").click();
  await reached.opened;
  // A peer switches it on, then replaces it, so the held click names a definition that is gone.
  await putShaping(daemon, { kind: "enable", id: "late-notes", enabled: true });
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled();
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("late-notes", "Late notes", { timeoutMs: 20_000 }) });
  // The newer write, on another row, lands first; the held switch's own row still waits.
  await expect(pill(page, "Late notes")).toBeDisabled();
  const second = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  await pill(page, "Next notes").click();
  expect((await second).status()).toBe(200);
  await expect(pill(page, "Next notes")).toHaveAccessibleName("Next notes: on");
  goes.open();
  expect((await first!.response())?.status()).toBe(409);
  await expect(row(page, "Late notes").getByRole("alert")).toHaveText(
    "An earlier change, switching late-notes on, was refused: \"late-notes\" changed in another window since it was shown here, so nothing was done. Review it again first.",
  );
  await expect(pill(page, "Late notes")).toBeEnabled();
  await expect(row(page, "Next notes").getByRole("alert")).toHaveCount(0);
  await page.unroute("**/api/shaping");
});

// Entries no import can produce, seeded the way a settings restore from another build leaves
// them: a second entry repeating an id, and an id that names an inherited object property.
test("a repeated id is listed without controls, and an id like constructor still sends its revision", async ({ dashboard: page, daemon }) => {
  withDaemonDb(daemon, (db) => {
    db.prepare(`INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run("shaping", JSON.stringify({
        shapers: [
          commandShaper("twin-notes", "Twin notes"),
          commandShaper("twin-notes", "Twin copy", { timeoutMs: 20_000 }),
          commandShaper("constructor", "Constructor notes"),
        ],
      }));
  });
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);

  const owner = row(page, "Twin notes");
  const copy = panel(page).getByRole("group", { name: "Twin copy (repeated id)" });
  await expect(owner).toContainText("Another stored entry repeats the id twin-notes. Removing this shaper removes it too.");
  await expect(copy).toContainText('Another stored shaper already has the id "twin-notes".');
  await expect(copy).toContainText("It never runs. Removing the shaper that owns the id twin-notes removes this entry too.");
  await expect(copy.getByRole("button")).toHaveCount(0);

  // The constructor row's Remove carries the daemon's own revision for it. The request is awaited
  // before anything is checked: the row goes with the drawn removal, before the request is seen.
  const revisions = async () => {
    const response = await fetch(`${daemon.baseURL}/api/shaping`);
    return ((await response.json()) as { config: { revisions: Record<string, string> } }).config.revisions;
  };
  const constructorRevision = (await revisions()).constructor;
  expect(constructorRevision).toMatch(/^[0-9a-f]{16}$/);
  await openShaperDetails(page, "Constructor notes");
  await page.getByRole("button", { name: "Remove Constructor notes" }).click();
  const removal = page.waitForRequest((request) => request.method() === "PUT" && request.url().endsWith("/api/shaping"));
  await page.getByRole("button", { name: "Confirm removing Constructor notes" }).click();
  expect((await removal).postDataJSON()).toEqual({ kind: "remove", id: "constructor", expect: constructorRevision });
  await expect(row(page, "Constructor notes")).toHaveCount(0);

  // Removing the owner removes its repeat with it.
  await openShaperDetails(page, "Twin notes");
  await page.getByRole("button", { name: "Remove Twin notes" }).click();
  await page.getByRole("button", { name: "Confirm removing Twin notes" }).click();
  await expect(owner).toHaveCount(0);
  await expect(copy).toHaveCount(0);
  // The rows go with the drawn removal, before the daemon stores it: read storage until it has.
  await expect.poll(async () => (await shapingConfig(daemon)).shapers).toEqual([]);
});

// A save sends only what this window typed. With an unsaved identity edit open here, the peer
// changes both limits; this window's untouched fields follow the peer at once, and saving the
// identity keeps the peer's newer limits rather than writing back this window's stale copy.
test("saving one setting keeps another window's newer change to the fields left alone", async ({ dashboard: page, context, daemon }) => {
  await setFlag(daemon, true);
  await countReadWrites(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const fields = (window: Page) => {
    const form = window.getByRole("form", { name: "Caller identity and budgets" });
    return {
      identity: form.getByRole("textbox", { name: "Caller identity" }),
      deadline: form.getByRole("spinbutton", { name: "Step deadline (ms)" }),
      budget: form.getByRole("spinbutton", { name: "Context budget (KiB)" }),
      save: form.getByRole("button", { name: "Save", exact: true }),
    };
  };
  const here = fields(page);
  const there = fields(peer);
  await expect(here.deadline).toHaveValue("10000");
  await expect(there.deadline).toHaveValue("10000");

  // An unsaved identity edit here.
  await here.identity.fill("first-window");
  await expect(here.save).toBeEnabled();

  // The peer changes both limits and saves.
  await there.deadline.fill("20000");
  await there.budget.fill("48");
  await there.save.click();
  await expect.poll(async () => (await shapingConfig(daemon)).limits).toMatchObject({ deadlineMs: 20_000, totalBytes: 48 * 1024 });

  // This window shows the peer's limits in the fields it did not touch, and keeps its own draft.
  await expect(here.deadline).toHaveValue("20000");
  await expect(here.budget).toHaveValue("48");
  await expect(here.identity).toHaveValue("first-window");

  // Saving the identity sends the identity alone, so the peer's newer limits stay.
  await here.save.click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("first-window");
  const saved = await shapingConfig(daemon);
  expect(saved.limits).toMatchObject({ deadlineMs: 20_000, totalBytes: 48 * 1024 });
  for (const window of [here, there]) {
    await expect(window.identity).toHaveValue("first-window");
    await expect(window.deadline).toHaveValue("20000");
    await expect(window.budget).toHaveValue("48");
    await expect(window.save).toBeDisabled();
  }

  // A save whose reply is held after it commits: the stream frees the form first, and an edit
  // typed in that interval survives the late reply instead of being cleared with the saved draft.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await here.identity.fill("second-window-save");
  await here.save.click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("second-window-save");
  await expect(here.budget).toBeEnabled();
  await here.budget.fill("40");
  release();
  // The identity save above was this window's first write; the held one is its second.
  await writesHandled(page, 2);
  await expect(here.budget).toHaveValue("40");
  await expect(here.identity).toHaveValue("second-window-save");
  await expect(here.save).toBeEnabled();
  await page.unroute("**/api/shaping");
});

// A move is an intent the daemon applies to the order as stored. A shaper the list does not draw
// keeps its slot between the two it sat between, moves from two windows in different stages both
// stick, and a daemon that never answers a save stops holding the panel after a bounded wait.
test("a move keeps a hidden shaper's slot and composes with another window's move, and a save that is never answered stops waiting", async ({ dashboard: page, context, daemon }) => {
  test.setTimeout(90_000);
  await setFlag(daemon, true);
  for (const [id, label, stage] of [["a-notes", "A notes", "gather"], ["b-notes", "B notes", "gather"], ["s1-notes", "S1 notes", "select"], ["s2-notes", "S2 notes", "select"]] as const) {
    await putShaping(daemon, { kind: "upsert", shaper: commandShaper(id, label, { stage }) });
  }
  // Stored order A, X, B, with X a shaper the list does not draw.
  await putShaping(daemon, { kind: "reorder", order: ["a-notes", "hidden-x", "b-notes"] });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(gatherRows(page)).toHaveText(["A notes", "B notes"]);
  const selectRows = (window: Page) => panel(window).getByRole("group", { name: "Select" }).locator(".shaping-row strong");
  await expect(selectRows(peer)).toHaveText(["S1 notes", "S2 notes"]);

  // This window moves B up; the peer moves S2 up. Each sends where its shaper goes, not an order.
  await openShaperDetails(page, "B notes");
  await page.getByRole("button", { name: "Move B notes up" }).click();
  await openShaperDetails(peer, "S2 notes");
  await peer.getByRole("button", { name: "Move S2 notes up" }).click();
  for (const window of [page, peer]) {
    await expect(gatherRows(window)).toHaveText(["B notes", "A notes"]);
    await expect(selectRows(window)).toHaveText(["S2 notes", "S1 notes"]);
  }
  // X kept its slot between them, rather than being pushed to run first.
  const order = (await shapingConfig(daemon)).order;
  expect(order.slice(0, 3)).toEqual(["b-notes", "hidden-x", "a-notes"]);
  expect(order).toEqual(expect.arrayContaining(["s2-notes", "s1-notes"]));
  expect(order.indexOf("s2-notes")).toBeLessThan(order.indexOf("s1-notes"));

  // A move the daemon refuses because the order is full draws nothing, and that unchanged view is
  // not taken for done: the refusal's reason reaches the row.
  await putShaping(daemon, { kind: "reorder", order: Array.from({ length: 128 }, (_, n) => `gone-${n}`) });
  await expect(gatherRows(page)).toHaveText(["A notes", "B notes"]);
  await page.route("**/api/shaping", (route) => route.request().method() !== "PUT" ? route.fallback() : route.fulfill({
    status: 400, contentType: "application/json",
    body: JSON.stringify({ error: "order_full", reason: "The stored run order is full: it holds at most 128 shaper ids. This move needs 130." }),
  }));
  await page.getByRole("button", { name: "Move B notes up" }).click();
  await expect(row(page, "B notes").getByRole("alert")).toHaveText("The stored run order is full: it holds at most 128 shaper ids. This move needs 130.");
  await expect(gatherRows(page)).toHaveText(["A notes", "B notes"]);
  await expect(page.getByRole("button", { name: "Move B notes up" })).toBeEnabled();
  await page.unroute("**/api/shaping");

  // A save the daemon never answers, and never receives: after its bounded wait the panel stops
  // waiting, says so, and shows the daemon's settings again.
  await page.route("**/api/shaping", (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    // Held without an answer until the browser gives up on it.
  });
  await pill(page, "A notes").click();
  await expect(pill(page, "A notes")).toHaveAccessibleName("A notes: on");
  await expect(row(page, "A notes").getByRole("alert")).toContainText("did not answer within 15 seconds", { timeout: 25_000 });
  await expect(pill(page, "A notes")).toHaveAccessibleName("A notes: off");
  await expect(pill(page, "A notes")).toBeEnabled();
  expect((await shapingConfig(daemon)).overrides["a-notes"]).toBe(false);
  await page.unroute("**/api/shaping");
});

/** A gate a route handler waits on, opened by the test. */
function gate(): { open: () => void; opened: Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

test("an imported row is not offered a dry run until the daemon has answered for it", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  // The import never reaches the daemon until the test lets it: no frame can bring a revision.
  const reached = gate();
  const answer = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await answer.opened;
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "save_failed", message: "Held by the test." }) });
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(commandShaper("held-notes", "Held notes")));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // Drawn at once, but with no revision of the daemon's yet, so nothing can be run against it.
  await expect(row(page, "Held notes")).toBeVisible();
  // The import dialog still covers the list, so its Details cannot be clicked open: the button is
  // read where it is, inside the row's closed Details.
  await expect(row(page, "Held notes").getByRole("button", { name: "Dry-run Held notes", includeHidden: true })).toBeDisabled();
  answer.open();
  await expect(row(page, "Held notes")).toHaveCount(0);
  await page.unroute("**/api/shaping");
});

test("a save that answers late closes only the import dialog that sent it", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await countReadWrites(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  // The import reaches the daemon at once; only its answer is held, so the frame frees the dialog.
  const answer = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    const response = await route.fetch();
    await answer.opened;
    await route.fulfill({ response });
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  const manifest = dialog.getByRole("textbox", { name: "Manifest" });
  await manifest.fill(JSON.stringify(commandShaper("first-notes", "First notes")));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(pill(page, "First notes")).toHaveAccessibleName("First notes: off");
  // Freed by the frame: closed, opened again, and a second manifest under review.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const second = JSON.stringify(commandShaper("second-notes", "Second notes"));
  await manifest.fill(second);
  answer.open();
  // The app has read and handled the first save's answer before anything is checked.
  await writesHandled(page, 1);
  await expect(dialog).toBeVisible();
  await expect(manifest).toHaveValue(second);
  await page.unroute("**/api/shaping");
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(pill(page, "Second notes")).toHaveAccessibleName("Second notes: off");
});

test("the import dialog says whether an unsupported entry's id can be replaced, as the daemon decides", async ({ dashboard: page, daemon }) => {
  withDaemonDb(daemon, (db) => {
    db.prepare(`INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run("shaping", JSON.stringify({
        shapers: [
          // A literal token in an argument: stored with it emptied, so it no longer runs as written.
          commandShaper("leaked-notes", "Leaked notes", {
            transport: { type: "command", command: process.execPath, args: [FAKE_SHAPER, "ok", "ghp_" + "a".repeat(36)] },
          }),
          { id: "future-notes", label: "Future notes", stage: "route", transport: { type: "grpc" } },
        ],
      }));
  });
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(row(page, "Leaked notes")).toContainText("A literal credential was removed");

  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  const manifest = dialog.getByRole("textbox", { name: "Manifest" });
  await manifest.fill(JSON.stringify(commandShaper("future-notes", "Future replacement")));
  await expect(dialog).toContainText('A shaper this build cannot run already has the id "future-notes". It can only be switched off or removed, so this import will be refused.');
  await manifest.fill(JSON.stringify(commandShaper("leaked-notes", "Leaked notes")));
  await expect(dialog).toContainText('This replaces the registered shaper "Leaked notes" and switches it off.');
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row(page, "Leaked notes")).not.toContainText("A literal credential was removed");
  await expect(pill(page, "Leaked notes")).toHaveAccessibleName("Leaked notes: off");
});

test("a save's late answer keeps an edit made after it, even one that types the submitted text again", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await countReadWrites(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  const identity = form.getByRole("textbox", { name: "Caller identity" });
  const answer = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    const response = await route.fetch();
    await answer.opened;
    await route.fulfill({ response });
  });
  await identity.fill("alice");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  // The frame frees the form before the answer: the operator types away and back again.
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("alice");
  await expect(identity).toBeEnabled();
  await identity.fill("bob");
  await identity.fill("alice");
  // Another window then changes the identity.
  await putShaping(daemon, { kind: "settings", caller: { user: "carol" } });
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("carol");
  answer.open();
  await writesHandled(page, 1);
  await expect(identity).toHaveValue("alice");
  await expect(form.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  await page.unroute("**/api/shaping");
});

test("a save that answers late keeps a manifest pasted into the same dialog after it", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await countReadWrites(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  // The import reaches the daemon at once; only its answer is held, so the frame frees the dialog.
  const answer = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    const response = await route.fetch();
    await answer.opened;
    await route.fulfill({ response });
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  const manifest = dialog.getByRole("textbox", { name: "Manifest" });
  await manifest.fill(JSON.stringify(commandShaper("saved-notes", "Saved notes")));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(pill(page, "Saved notes")).toHaveAccessibleName("Saved notes: off");
  // Freed by the frame, the same dialog takes the next manifest before the answer lands.
  await expect(manifest).toBeEnabled();
  const next = JSON.stringify(commandShaper("next-notes", "Next notes"));
  await manifest.fill(next);
  answer.open();
  await writesHandled(page, 1);
  await expect(dialog).toBeVisible();
  await expect(manifest).toHaveValue(next);
  await expect(dialog.getByRole("region", { name: "What this shaper runs or calls" })).toContainText("Next notes");
  await page.unroute("**/api/shaping");
  // Unchanged since its own save, the dialog closes when that one lands.
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(pill(page, "Next notes")).toHaveAccessibleName("Next notes: off");
});

test("a refusal stays under its own row while another control writes", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("kept-notes", "Kept notes") });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  // The switch is refused once, by the test standing in for the daemon.
  await page.route("**/api/shaping", (route) => route.request().method() !== "PUT" ? route.fallback() : route.fulfill({
    status: 409, contentType: "application/json", body: JSON.stringify({ error: "shaper_changed", reason: "Refused for this test." }),
  }));
  await pill(page, "Kept notes").click();
  const alert = row(page, "Kept notes").getByRole("alert");
  await expect(alert).toHaveText("Refused for this test.");
  await page.unroute("**/api/shaping");
  // A save in the settings form neither clears nor replaces it.
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  await form.getByRole("textbox", { name: "Caller identity" }).fill("other-control");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("other-control");
  await expect(form.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(alert).toHaveText("Refused for this test.");
  // Acting on the row again dismisses it, and the switch goes through.
  await pill(page, "Kept notes").click();
  await expect(alert).toHaveCount(0);
  await expect(pill(page, "Kept notes")).toHaveAccessibleName("Kept notes: on");
});

test("an import whose answer is lost is reported unconfirmed, never refused", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  const manifest = dialog.getByRole("textbox", { name: "Manifest" });
  const save = dialog.getByRole("button", { name: "Save switched off" });

  // Stored, and shown by the stream, but the answer never arrives. Only the answer ties an
  // outcome to this request, so the dialog stays open and says what the stream showed.
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    await route.fetch();
    // Only once a frame has brought the stored row: Dry run waits for the daemon's revision. The
    // dialog covers the list, so the button is read inside the row's closed Details.
    await expect(row(page, "Lost answer").getByRole("button", { name: "Dry-run Lost answer", includeHidden: true })).toBeEnabled();
    await route.abort("connectionreset");
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  await manifest.fill(JSON.stringify(commandShaper("lost-answer", "Lost answer")));
  await save.click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "The daemon's answer did not arrive. An update from the daemon showed this change stored, but no answer confirmed it. The list shows what is stored now.",
  );
  await expect(dialog).toBeVisible();
  await expect(pill(page, "Lost answer")).toHaveAccessibleName("Lost answer: off");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await page.unroute("**/api/shaping");

  // Never reaching the daemon, the outcome is unknown: the dialog stays open and says so.
  await page.route("**/api/shaping", (route) => route.request().method() !== "PUT" ? route.fallback() : route.abort("connectionreset"));
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  await manifest.fill(JSON.stringify(commandShaper("never-sent", "Never sent")));
  await save.click();
  const outcome = dialog.getByRole("alert");
  await expect(outcome).toHaveText("The daemon's answer did not arrive. Whether this change was stored is unknown: this shows the daemon's current settings, so make the change again if it is missing.");
  await expect(outcome).not.toContainText("refused");
  await expect(dialog).toBeVisible();
  await page.unroute("**/api/shaping");
  expect((await shapingConfig(daemon)).shapers.map((entry) => entry.id)).toEqual(["lost-answer"]);
});

test("an import refused after its dialog was closed is shown beside the import button", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  // The test stands in for the daemon's answer, and holds it until the dialog has been closed.
  const reached = gate();
  const answer = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await answer.opened;
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_shaper", reason: "Refused late for this test." }) });
  });
  const shaper = commandShaper("late-import", "Late import");
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // Another window imports the same definition, so the frame shows this one stored and frees the dialog.
  await putShaping(daemon, { kind: "upsert", shaper });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  const outcome = panel(page).getByRole("group", { name: "Last import" });
  await expect(outcome).toHaveCount(0);
  answer.open();
  await expect(outcome.getByRole("alert")).toHaveText("Refused late for this test.");
  await expect(outcome.locator("code")).toHaveText("late-import");
  await capture(page, "late-import-refusal");
  // While the dialog is open again the outcome is not repeated beside the button; closing the
  // dialog brings it back until the next import is sent.
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  await expect(outcome).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(outcome.getByRole("alert")).toHaveText("Refused late for this test.");
  await page.unroute("**/api/shaping");
});

test("a settings save never clears a draft it left out of its intent", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await countReadWrites(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  const identity = form.getByRole("textbox", { name: "Caller identity" });
  const budget = form.getByRole("spinbutton", { name: "Context budget (KiB)" });
  // A budget draft that another window then happens to store: it matches, so a save leaves it out.
  await budget.fill("48");
  await putShaping(daemon, { kind: "settings", limits: { totalBytes: 48 * 1024 } });
  await expect.poll(async () => (await shapingConfig(daemon)).limits.totalBytes).toBe(48 * 1024);
  // The browser has seen that frame once Save turns off: the draft now matches what is stored.
  await expect(form.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  const answer = gate();
  const sent: unknown[] = [];
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    sent.push(route.request().postDataJSON());
    const response = await route.fetch();
    await answer.opened;
    await route.fulfill({ response });
  });
  await identity.fill("identity-only");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("identity-only");
  expect(sent).toEqual([{ kind: "settings", caller: { user: "identity-only" } }]);
  // The other window changes the budget again before this save's answer lands.
  await putShaping(daemon, { kind: "settings", limits: { totalBytes: 56 * 1024 } });
  await expect.poll(async () => (await shapingConfig(daemon)).limits.totalBytes).toBe(56 * 1024);
  answer.open();
  await writesHandled(page, 1);
  // The budget draft was never sent, so the identity save's answer leaves it as typed.
  await expect(budget).toHaveValue("48");
  await expect(identity).toHaveValue("identity-only");
  await page.unroute("**/api/shaping");
});

test("a newer write keeps an earlier import's stream receipt for when that import's answer is lost", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  // The import is stored and its answer held; the test later cuts that answer off. Every other
  // write goes straight through.
  const cut = gate();
  let puts = 0;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || ++puts !== 1) return route.fallback();
    await route.fetch();
    await cut.opened;
    await route.abort("connectionreset");
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(commandShaper("receipt-notes", "Receipt notes")));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  // The frame shows it stored and frees the dialog, which is closed; then a settings save goes out.
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  await form.getByRole("textbox", { name: "Caller identity" }).fill("newer-write");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("newer-write");
  await expect(form.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  // The import's answer is lost now. The stream showed it stored, and the newer write did not erase that.
  cut.open();
  await expect(panel(page).getByRole("group", { name: "Last import" }).getByRole("alert")).toHaveText(
    "An earlier change, importing receipt-notes, is unconfirmed: The daemon's answer did not arrive. An update from the daemon showed this change stored, but no answer confirmed it. The list shows what is stored now.",
  );
  await page.unroute("**/api/shaping");
});

test("a reopened import dialog shows a refusal that arrives while it is open, and keeps its draft", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const reached = gate();
  const answer = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await answer.opened;
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_shaper", reason: "Refused while reopened." }) });
  });
  const shaper = commandShaper("reopen-notes", "Reopen notes");
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  const manifest = dialog.getByRole("textbox", { name: "Manifest" });
  await manifest.fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // Another window imports the same definition, so the frame frees the dialog; it is closed and opened again.
  await putShaping(daemon, { kind: "upsert", shaper });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const draft = JSON.stringify(commandShaper("draft-notes", "Draft notes"));
  await manifest.fill(draft);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  answer.open();
  // The open dialog covers the list, so the refusal is shown in it, beside the draft it keeps, and
  // names the shaper whose save it answers, which is not the draft's.
  await expect(dialog.getByRole("alert")).toHaveText("Refused while reopened.");
  await expect(dialog.getByText("The save of reopen-notes answered:")).toBeVisible();
  await expect(manifest).toHaveValue(draft);
  await page.unroute("**/api/shaping");
});

test("an import dialog's Save waits for its own save's answer, though a frame frees the panel", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await countReadWrites(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  // The save reaches the daemon at once; only its answer is held, so the frame frees the panel.
  const answer = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    const response = await route.fetch();
    await answer.opened;
    await route.fulfill({ response });
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  const manifest = dialog.getByRole("textbox", { name: "Manifest" });
  const save = dialog.getByRole("button", { name: "Save switched off" });
  const text = JSON.stringify(commandShaper("twice-notes", "Twice notes"));
  await manifest.fill(text);
  await save.click();
  await expect(pill(page, "Twice notes")).toHaveAccessibleName("Twice notes: off");
  // Freed by the frame, the dialog can be closed, but the same save is not offered again until
  // its answer arrives: a second one could be answered first and then overwritten by the first.
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await expect(save).toBeDisabled();
  answer.open();
  await writesHandled(page, 1);
  await expect(dialog).toHaveCount(0);
  await page.unroute("**/api/shaping");
});

test("a refused removal of a shaper another window removed first is shown above the list", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("gone-notes", "Gone notes") });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(row(page, "Gone notes")).toBeVisible();
  // This window's Remove is held before it reaches the daemon.
  const reached = gate();
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    held = route.request();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  await openShaperDetails(page, "Gone notes");
  await page.getByRole("button", { name: "Remove Gone notes" }).click();
  await page.getByRole("button", { name: "Confirm removing Gone notes" }).click();
  await reached.opened;
  // Another window removes it first, and the frame takes the row away.
  await putShaping(daemon, { kind: "remove", id: "gone-notes" });
  await expect(row(page, "Gone notes")).toHaveCount(0);
  goes.open();
  expect((await held!.response())?.status()).toBe(400);
  // The row is gone, so the refusal is shown above the list instead of vanishing with it.
  const orphans = panel(page).getByRole("group", { name: "Shapers no longer listed" });
  await expect(orphans.getByRole("alert")).toHaveText("No registered shaper has the id \"gone-notes\".");
  // Its row is gone, so the outcome names the shaper itself.
  await expect(orphans.getByRole("group", { name: "Outcome for gone-notes" })).toContainText("gone-notes");
  await expect(orphans.getByRole("group", { name: "Outcome for gone-notes" }).locator("code")).toHaveText("gone-notes");
  await capture(page, "orphan-outcome");
  // The operator clears it: nothing else changes, and the group goes with its last outcome.
  await orphans.getByRole("button", { name: "Dismiss the outcome for gone-notes" }).click();
  await expect(orphans).toHaveCount(0);
  await page.unroute("**/api/shaping");
});

test("an enable whose answer is lost is not credited by a frame for a replacement", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("credit-notes", "Credit notes") });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Credit notes")).toHaveAccessibleName("Credit notes: off");
  // The click is held before the daemon. Let through, the daemon refuses it, and that answer is lost.
  const reached = gate();
  const goes = gate();
  let refusal = 0;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await goes.opened;
    refusal = (await route.fetch()).status();
    await route.abort("connectionreset");
  });
  await pill(page, "Credit notes").click();
  await reached.opened;
  // A peer replaces the definition and switches the replacement on: the switch matches, the definition does not.
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("credit-notes", "Credit notes", { timeoutMs: 20_000 }) });
  // The page has read the replacement (stored off), then the replacement switched on, before the
  // held answer is dropped: the receipt logic sees the enabled frame it must not credit.
  await expect(pill(page, "Credit notes")).toHaveAccessibleName("Credit notes: off");
  await putShaping(daemon, { kind: "enable", id: "credit-notes", enabled: true });
  await expect(pill(page, "Credit notes")).toHaveAccessibleName("Credit notes: on");
  goes.open();
  const alert = row(page, "Credit notes").getByRole("alert");
  await expect(alert).toHaveText(
    "The daemon's answer did not arrive. Whether this change was stored is unknown: this shows the daemon's current settings, so make the change again if it is missing.",
  );
  expect(refusal, "the daemon refused it, though no answer reached the window").toBe(409);
  await page.unroute("**/api/shaping");
});

test("an import matching what is stored is not taken as saved when its answer is lost", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  const shaper = commandShaper("same-notes", "Same notes");
  await putShaping(daemon, { kind: "upsert", shaper });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Same notes")).toHaveAccessibleName("Same notes: off");
  // The import is held before the daemon; meanwhile another window replaces the shaper; then the
  // import never arrives.
  const reached = gate();
  const goes = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await goes.opened;
    await route.abort("connectionreset");
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("same-notes", "Same notes", { timeoutMs: 20_000 }) });
  goes.open();
  // The config matched before the write went out, which is no receipt: the dialog stays, and says so.
  await expect(dialog.getByRole("alert")).toHaveText(
    "The daemon's answer did not arrive. Whether this change was stored is unknown: this shows the daemon's current settings, so make the change again if it is missing.",
  );
  await expect(dialog).toBeVisible();
  await page.unroute("**/api/shaping");
});

test("a view without revisions, as a rolled-back daemon sends, turns revision-bound actions off and asks for a reload", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("older-notes", "Older notes") });
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("older-next", "Older next") });
  await simulateOlderDaemon(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(row(page, "Older notes")).toBeVisible();
  await expect(panel(page).getByRole("status").filter({ hasText: "did not say which definition" })).toHaveText(
    "The daemon did not say which definition each shaper is, so switching, removing and dry runs are unavailable here. Reload the page to load the dashboard that matches it.",
  );
  await expect(pill(page, "Older notes")).toBeDisabled();
  await openShaperDetails(page, "Older notes");
  await expect(page.getByRole("button", { name: "Remove Older notes" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Dry-run Older notes" })).toBeDisabled();
  // A move from an outdated row could place a replacement, so the arrows are off too.
  await expect(page.getByRole("button", { name: "Move Older notes down" })).toBeDisabled();
  await openShaperDetails(page, "Older next");
  await expect(page.getByRole("button", { name: "Move Older next up" })).toBeDisabled();
  // The rest of the panel still works.
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled();
});

test("a frame from an unrelated write never stands in for a lost import answer", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  const shaper = commandShaper("resaved-notes", "Resaved notes");
  await putShaping(daemon, { kind: "upsert", shaper });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Resaved notes")).toHaveAccessibleName("Resaved notes: off");
  // The same manifest saved again is held before the daemon, then never arrives.
  const reached = gate();
  const goes = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await goes.opened;
    await route.abort("connectionreset");
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // Another window changes an unrelated setting: its frame still shows the manifest stored.
  await putShaping(daemon, { kind: "settings", caller: { user: "unrelated-write" } });
  // The page has read that frame: the form behind the dialog shows the new identity. It is no
  // receipt for the import, whose shaper's revision did not move, so the dialog is still held.
  await expect(page.getByRole("textbox", { name: "Caller identity" })).toHaveValue("unrelated-write");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  goes.open();
  // That frame frees the dialog, but is no evidence of this save: the shaper's revision never moved
  // on, so the import is reported as unknown, not as shown stored, and the dialog stays open.
  await expect(dialog.getByRole("alert")).toHaveText(
    "The daemon's answer did not arrive. Whether this change was stored is unknown: this shows the daemon's current settings, so make the change again if it is missing.",
  );
  await expect(dialog).toBeVisible();
  await page.unroute("**/api/shaping");
});

test("a settings save whose answer is lost keeps what the operator entered, to retry", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  const identity = form.getByRole("textbox", { name: "Caller identity" });
  const budget = form.getByRole("spinbutton", { name: "Context budget (KiB)" });
  const save = form.getByRole("button", { name: "Save", exact: true });
  // The connection drops before the daemon stores anything.
  await page.route("**/api/shaping", (route) => route.request().method() !== "PUT" ? route.fallback() : route.abort("connectionreset"));
  await identity.fill("kept-identity");
  await budget.fill("40");
  await save.click();
  await expect(form.getByRole("alert")).toHaveText(
    "The daemon's answer did not arrive. Whether this change was stored is unknown: this shows the daemon's current settings, so make the change again if it is missing.",
  );
  // What was entered is still there, against what is stored, and can be sent again as it is.
  await expect(identity).toHaveValue("kept-identity");
  await expect(budget).toHaveValue("40");
  expect((await shapingConfig(daemon)).caller.user).toBe("");
  await page.unroute("**/api/shaping");
  await save.click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("kept-identity");
  await expect.poll(async () => (await shapingConfig(daemon)).limits.totalBytes).toBe(40 * 1024);
  await expect(save).toBeDisabled();
});

/**
 * Stands in for a daemon older than this dashboard: every shaping view the page receives arrives
 * without `revisions`, and without `replaceable` on any entry, as that daemon sends them.
 */
async function simulateOlderDaemon(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Native = window.EventSource;
    type View = { revisions?: unknown; shapers?: Array<{ replaceable?: unknown }> };
    const older = (view: View | undefined): void => {
      if (!view) return;
      delete view.revisions;
      for (const entry of view.shapers ?? []) delete entry.replaceable;
    };
    const strip = (data: string): string => {
      try {
        const msg = JSON.parse(data) as { type?: string; shaping?: View; config?: View };
        if (msg.type === "snapshot") older(msg.shaping);
        if (msg.type === "shaping_config") older(msg.config);
        return JSON.stringify(msg);
      } catch {
        return data;
      }
    };
    class OlderDaemonEvents extends Native {
      set onmessage(handler: ((event: MessageEvent) => void) | null) {
        super.onmessage = handler && ((event: MessageEvent) => handler(new MessageEvent("message", { data: strip(event.data as string) })));
      }
      get onmessage(): ((event: MessageEvent) => void) | null { return super.onmessage; }
    }
    window.EventSource = OlderDaemonEvents;
  });
  // The dashboard fixture has already loaded the page; the script runs once it loads again.
  await page.reload();
}

test("with a daemon older than the replacement flag, the import dialog does not predict its answer", async ({ dashboard: page, daemon }) => {
  withDaemonDb(daemon, (db) => {
    db.prepare(`INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run("shaping", JSON.stringify({
        shapers: [commandShaper("stripped-notes", "Stripped notes", {
          transport: { type: "command", command: process.execPath, args: [FAKE_SHAPER, "ok", "ghp_" + "a".repeat(36)] },
        })],
      }));
  });
  await setFlag(daemon, true);
  await simulateOlderDaemon(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(row(page, "Stripped notes")).toContainText("A literal credential was removed");
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(commandShaper("stripped-notes", "Stripped notes")));
  // That daemon sends no replacement flag at all, so its absence is no refusal: the copy is neutral.
  await expect(dialog).toContainText('A shaper this build cannot run already has the id "stripped-notes". The daemon decides whether this import replaces it.');
  await expect(dialog).not.toContainText("will be refused");
  await expect(dialog.getByRole("button", { name: "Save switched off" })).toBeEnabled();
});

test("a pending switch is not drawn on a replacement another window left off", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("drawn-notes", "Drawn notes") });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Drawn notes")).toHaveAccessibleName("Drawn notes: off");
  const reached = gate();
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    held = route.request();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  await pill(page, "Drawn notes").click();
  await reached.opened;
  // Drawn at once, for the definition it was sent for.
  await expect(pill(page, "Drawn notes")).toHaveAccessibleName("Drawn notes: on");
  // Another window replaces it and leaves the replacement off: the pending click no longer applies to it.
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("drawn-notes", "Drawn notes", { timeoutMs: 20_000 }) });
  // From the replacement's frame, well inside the write's own 15 s timeout, which would also end the drawing.
  await expect(pill(page, "Drawn notes")).toHaveAccessibleName("Drawn notes: off", { timeout: 3_000 });
  goes.open();
  expect((await held!.response())?.status()).toBe(409);
  await expect(row(page, "Drawn notes").getByRole("alert")).toContainText("changed in another window");
  await expect(pill(page, "Drawn notes")).toHaveAccessibleName("Drawn notes: off");
  expect((await shapingConfig(daemon)).overrides["drawn-notes"]).toBe(false);
  await page.unroute("**/api/shaping");
});

test("a switch superseded by another window's replacement releases the panel, and its answer still shows", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("held-switch", "Held switch") });
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("other-switch", "Other switch") });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Held switch")).toHaveAccessibleName("Held switch: off");
  const reached = gate();
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route.request();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  await pill(page, "Held switch").click();
  await reached.opened;
  // While it waits, the panel takes no other write.
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeDisabled();
  await expect(pill(page, "Other switch")).toBeDisabled();
  // Another window replaces that shaper: the held click can no longer reach what is stored.
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("held-switch", "Held switch", { timeoutMs: 20_000 }) });
  // The panel is released at once, well inside the write's 15 s timeout.
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled({ timeout: 3_000 });
  await expect(pill(page, "Other switch")).toBeEnabled({ timeout: 3_000 });
  await pill(page, "Other switch").click();
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["other-switch"]).toBe(true);
  // The held request's answer is still awaited and shown under its row.
  goes.open();
  expect((await held!.response())?.status()).toBe(409);
  await expect(row(page, "Held switch").getByRole("alert")).toContainText("changed in another window");
  await expect(pill(page, "Held switch")).toHaveAccessibleName("Held switch: off");
  await page.unroute("**/api/shaping");
});

test("a held switch never applies to the same definition imported again after a replacement", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  const original = commandShaper("revived-notes", "Revived notes");
  await putShaping(daemon, { kind: "upsert", shaper: original });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Revived notes")).toHaveAccessibleName("Revived notes: off");
  const reached = gate();
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route.request();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  await pill(page, "Revived notes").click();
  await reached.opened;
  // Another window replaces it, which releases the panel, and then imports the original
  // definition again, stored off. (This window's own import would wait for the held switch.)
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("revived-notes", "Revived notes", { timeoutMs: 20_000 }) });
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled({ timeout: 3_000 });
  await putShaping(daemon, { kind: "upsert", shaper: original });
  // The held switch, for the first time that definition was stored, now reaches the daemon.
  goes.open();
  expect((await held!.response())?.status()).toBe(409);
  await expect(pill(page, "Revived notes")).toHaveAccessibleName("Revived notes: off");
  expect((await shapingConfig(daemon)).overrides["revived-notes"]).toBe(false);
  await page.unroute("**/api/shaping");
});

test("after an identical reimport an open window's next switch still goes through", async ({ dashboard: page, context, daemon }) => {
  await setFlag(daemon, true);
  const shaper = commandShaper("same-import", "Same import");
  await putShaping(daemon, { kind: "upsert", shaper });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const peer = await context.newPage();
  await countShapingFrames(peer);
  await peer.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(peer, "Same import")).toHaveAccessibleName("Same import: off");
  const framesBefore = await shapingFramesSeen(peer);
  // This window imports the same definition again: nothing stored changes but its revision.
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(dialog).toHaveCount(0);
  // Nothing the peer draws changes, so it is checked to have read the frame with the new revision
  // before it acts: an HTTP answer here can land before the peer's stream does.
  await expect.poll(() => shapingFramesSeen(peer)).toBeGreaterThan(framesBefore);
  // Both windows' next action uses the new revision, so neither is refused as out of date.
  const switched = peer.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  await pill(peer, "Same import").click();
  expect((await switched).status()).toBe(200);
  await expect(pill(page, "Same import")).toHaveAccessibleName("Same import: on");
  const switchedBack = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  await pill(page, "Same import").click();
  expect((await switchedBack).status()).toBe(200);
  await expect(pill(peer, "Same import")).toHaveAccessibleName("Same import: off");
  await expect(row(peer, "Same import").getByRole("alert")).toHaveCount(0);
});

/**
 * Counts, in a page not yet navigated, every `shaping_config` frame its event stream delivers, so
 * a spec can wait for a frame that changes nothing the page draws, such as a new revision alone.
 */
async function countShapingFrames(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Native = window.EventSource;
    const counter = window as unknown as { shapingFrames: number };
    counter.shapingFrames = 0;
    class CountingEvents extends Native {
      set onmessage(handler: ((event: MessageEvent) => void) | null) {
        super.onmessage = handler && ((event: MessageEvent) => {
          handler(event);
          try {
            if ((JSON.parse(event.data as string) as { type?: string }).type === "shaping_config") counter.shapingFrames += 1;
          } catch { /* Not JSON: not a shaping frame. */ }
        });
      }
      get onmessage(): ((event: MessageEvent) => void) | null { return super.onmessage; }
    }
    window.EventSource = CountingEvents;
  });
}

/** How many `shaping_config` frames the page has handled, once `countShapingFrames` is installed. */
function shapingFramesSeen(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { shapingFrames: number }).shapingFrames);
}

test("a switch whose answer is delayed keeps its control locked, so it never undoes a newer switch", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("delayed-notes", "Delayed notes") });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Delayed notes")).toHaveAccessibleName("Delayed notes: off");
  // The switch on is delayed before it reaches the daemon.
  const reached = gate();
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route.request();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  await pill(page, "Delayed notes").click();
  await reached.opened;
  // Another window switches it on: the frame frees the panel, but not this switch.
  await putShaping(daemon, { kind: "enable", id: "delayed-notes", enabled: true });
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled();
  await expect(pill(page, "Delayed notes")).toHaveAccessibleName("Delayed notes: on");
  await expect(pill(page, "Delayed notes")).toBeDisabled();
  // The delayed switch lands; only then can the operator switch it off, and that stands.
  goes.open();
  expect((await held!.response())?.status()).toBe(200);
  await expect(pill(page, "Delayed notes")).toBeEnabled();
  await pill(page, "Delayed notes").click();
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["delayed-notes"]).toBe(false);
  await expect(pill(page, "Delayed notes")).toHaveAccessibleName("Delayed notes: off");
  await page.unroute("**/api/shaping");
});

test("a pending import and a write on its shaper's row never overtake each other", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  const shaper = commandShaper("exclusive-notes", "Exclusive notes");
  await putShaping(daemon, { kind: "upsert", shaper });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Exclusive notes")).toHaveAccessibleName("Exclusive notes: off");
  const reached = gate();
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route.request();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  // This window's import of the shaper is held before it reaches the daemon.
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // Another window imports the same manifest: its frame frees the panel and the dialog.
  await putShaping(daemon, { kind: "upsert", shaper });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  // The shaper's row waits for that import's answer, so no switch on can be undone by it.
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled();
  await expect(pill(page, "Exclusive notes")).toBeDisabled();
  goes.open();
  expect((await held!.response())?.status()).toBe(200);
  await expect(pill(page, "Exclusive notes")).toBeEnabled();
  await pill(page, "Exclusive notes").click();
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["exclusive-notes"]).toBe(true);
  await page.unroute("**/api/shaping");

  // The other way round: while a switch on that row awaits its answer, an import of it waits.
  const switchReached = gate();
  const switchGoes = gate();
  let switching: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || switching) return route.fallback();
    switching = route.request();
    switchReached.open();
    await switchGoes.opened;
    await route.continue();
  });
  await pill(page, "Exclusive notes").click();
  await switchReached.opened;
  await putShaping(daemon, { kind: "enable", id: "exclusive-notes", enabled: false });
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled();
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await expect(dialog.getByRole("status")).toHaveText(
    "A change to exclusive-notes is still waiting for the daemon's answer. This can be saved once it arrives.",
  );
  await expect(dialog.getByRole("button", { name: "Save switched off" })).toBeDisabled();
  switchGoes.open();
  expect((await switching!.response())?.status()).toBe(200);
  await expect(dialog.getByRole("button", { name: "Save switched off" })).toBeEnabled();
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await page.unroute("**/api/shaping");
});

test("a delayed move keeps its stage's moves locked, so another row's move never gets undone", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("first-row", "First row") });
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("second-row", "Second row") });
  await putShaping(daemon, { kind: "reorder", order: ["first-row", "second-row"] });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(gatherRows(page)).toHaveText(["First row", "Second row"]);
  const reached = gate();
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route.request();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  // Moving the first row down is held before the daemon.
  await openShaperDetails(page, "First row");
  await page.getByRole("button", { name: "Move First row down" }).click();
  await reached.opened;
  // Another window puts the second row first: its frame frees the panel.
  await putShaping(daemon, { kind: "move", id: "second-row", after: null });
  await expect(panel(page).getByRole("button", { name: "Import manifest…" })).toBeEnabled();
  await expect(gatherRows(page)).toHaveText(["Second row", "First row"]);
  // No move in that stage is offered until the held one is answered.
  await openShaperDetails(page, "Second row");
  await expect(page.getByRole("button", { name: "Move Second row down" })).toBeDisabled();
  goes.open();
  expect((await held!.response())?.status()).toBe(200);
  // The held move lands, idempotently, and only then can the other row move.
  await expect(page.getByRole("button", { name: "Move Second row down" })).toBeEnabled();
  await page.getByRole("button", { name: "Move Second row down" }).click();
  await expect.poll(async () => (await shapingConfig(daemon)).order.filter((id) => id.endsWith("-row"))).toEqual(["first-row", "second-row"]);
  await expect(gatherRows(page)).toHaveText(["First row", "Second row"]);
  await page.unroute("**/api/shaping");
});

test("a held move never places the shaper again once it is reimported into another stage", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("gather-x", "Gather X") });
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("moved-y", "Moved Y") });
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("select-s", "Select S", { stage: "select" }) });
  await putShaping(daemon, { kind: "reorder", order: ["gather-x", "moved-y", "select-s"] });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(gatherRows(page)).toHaveText(["Gather X", "Moved Y"]);
  const selectRows = panel(page).getByRole("group", { name: "Select" }).locator(".shaping-row strong");
  const reached = gate();
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route.request();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  // Moving it to the top of Gather is held before the daemon.
  await openShaperDetails(page, "Moved Y");
  await page.getByRole("button", { name: "Move Moved Y up" }).click();
  await reached.opened;
  // Another window imports it again into Select, where it already sorts first: the panel is freed.
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("moved-y", "Moved Y", { stage: "select" }) });
  await expect(selectRows).toHaveText(["Moved Y", "Select S"]);
  await openShaperDetails(page, "Select S");
  await expect(page.getByRole("button", { name: "Move Select S up" })).toBeEnabled({ timeout: 3_000 });
  // The operator moves another Select row to the top, and that move is answered.
  const second = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  await page.getByRole("button", { name: "Move Select S up" }).click();
  expect((await second).status()).toBe(200);
  await expect(selectRows).toHaveText(["Select S", "Moved Y"]);
  // The held move names a definition that is gone, so it is refused and places nothing.
  goes.open();
  expect((await held!.response())?.status()).toBe(409);
  await expect(selectRows).toHaveText(["Select S", "Moved Y"]);
  await expect.poll(async () => (await shapingConfig(daemon)).order.filter((id) => id === "select-s" || id === "moved-y"))
    .toEqual(["select-s", "moved-y"]);
  await expect(row(page, "Moved Y").getByRole("alert")).toContainText("changed in another window");
  await page.unroute("**/api/shaping");
});

test("a late import outcome beside an edited draft of the same shaper names the save it answers", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const reached = gate();
  const answer = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await answer.opened;
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_shaper", reason: "Refused after an edit." }) });
  });
  const shaper = commandShaper("edited-notes", "Edited notes");
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  const manifest = dialog.getByRole("textbox", { name: "Manifest" });
  await manifest.fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // A peer's identical import frees the dialog; the operator edits the manifest, keeping its id.
  await putShaping(daemon, { kind: "upsert", shaper });
  await expect(manifest).toBeEnabled();
  await manifest.fill(JSON.stringify({ ...shaper, label: "Edited notes, changed" }));
  answer.open();
  await expect(dialog.getByRole("alert")).toHaveText("Refused after an edit.");
  // Not the edited draft's outcome: it says which save it answers.
  await expect(dialog.getByText("The save of edited-notes answered:")).toBeVisible();
  await page.unroute("**/api/shaping");
});

test("a save that timed out never overwrites a newer save made after it in the same window", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  const identity = form.getByRole("textbox", { name: "Caller identity" });
  const save = form.getByRole("button", { name: "Save", exact: true });
  // The first save is held on its way to the daemon past the panel's 15 s wait, and arrives late.
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  let late: number | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route.request();
    await goes.opened;
    // Delivered to the daemon as it was sent, though the page stopped waiting for it.
    const response = await route.fetch();
    late = response.status();
    await route.abort("connectionreset").catch(() => {});
  });
  await identity.fill("first-save");
  await save.click();
  await expect(form.getByRole("alert")).toContainText("did not answer within 15 seconds", { timeout: 25_000 });
  // Unlocked, the operator saves a newer identity, which lands.
  await identity.fill("second-save");
  await save.click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("second-save");
  // The first save now reaches the daemon, and is refused rather than undoing the second.
  goes.open();
  await expect.poll(() => late).toBe(409);
  expect((await shapingConfig(daemon)).caller.user).toBe("second-save");
  await page.unroute("**/api/shaping");
});

test("a save delayed across a daemon restart never overwrites a newer save made before it", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  const identity = form.getByRole("textbox", { name: "Caller identity" });
  const save = form.getByRole("button", { name: "Save", exact: true });
  // The first save is held on its way to the daemon until after the restart.
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  let late: number | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route.request();
    await goes.opened;
    const response = await route.fetch();
    late = response.status();
    await route.abort("connectionreset").catch(() => {});
  });
  await identity.fill("before-restart-first");
  await save.click();
  await expect(form.getByRole("alert")).toContainText("did not answer within 15 seconds", { timeout: 25_000 });
  // The newer save lands with the daemon that is running now.
  await identity.fill("before-restart-second");
  await save.click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("before-restart-second");
  // The daemon restarts, forgetting the order it had seen, and the first save then arrives.
  await daemon.crash();
  await daemon.restart();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("before-restart-second");
  goes.open();
  await expect.poll(() => late, { timeout: 15_000 }).toBe(409);
  expect((await shapingConfig(daemon)).caller.user).toBe("before-restart-second");
  await page.unroute("**/api/shaping");
});

test("a save delayed past ten reloads of its tab never overwrites a newer save made after them", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  const identity = form.getByRole("textbox", { name: "Caller identity" });
  const save = form.getByRole("button", { name: "Save", exact: true });
  // The first save is held on its way to the daemon until after the tab has reloaded.
  const reached = gate();
  const goes = gate();
  let held: import("@playwright/test").Request | undefined;
  let late: number | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route.request();
    reached.open();
    await goes.opened;
    // Delivered to the daemon as it was sent, though its page is gone.
    late = (await route.fetch()).status();
    await route.abort("connectionreset").catch(() => {});
  });
  await identity.fill("before-reload");
  await save.click();
  await reached.opened;
  // The operator reloads the tab ten times, then saves a newer identity, which lands.
  for (let reload = 0; reload < 10; reload++) {
    await page.reload();
    await expect(identity).toHaveValue("");
  }
  await identity.fill("after-reload");
  await save.click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("after-reload");
  // The save from before the reloads now arrives: the tab kept its identity through all of them, so it is refused.
  goes.open();
  await expect.poll(() => late, { timeout: 15_000 }).toBe(409);
  expect((await shapingConfig(daemon)).caller.user).toBe("after-reload");
  await page.unroute("**/api/shaping");
});

/**
 * Holds every shaping_config frame the page's event stream delivers until the spec releases them,
 * so an HTTP answer can be made to arrive before the frame that carries the same write.
 */
async function holdShapingFrames(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Native = window.EventSource;
    const hooks = window as unknown as {
      holdShapingFrames: boolean;
      releaseShapingFrames: (count?: number) => void;
      shapingFramesDelivered: number;
      shapingFramesQueued: () => number;
    };
    const queued: Array<() => void> = [];
    hooks.holdShapingFrames = false;
    hooks.shapingFramesDelivered = 0;
    hooks.shapingFramesQueued = () => queued.length;
    // With a count, delivers that many of the held frames, oldest first, and keeps holding the rest.
    hooks.releaseShapingFrames = (count) => {
      if (count === undefined) hooks.holdShapingFrames = false;
      for (const deliver of queued.splice(0, count ?? queued.length)) deliver();
    };
    class HeldEvents extends Native {
      set onmessage(handler: ((event: MessageEvent) => void) | null) {
        super.onmessage = handler && ((event: MessageEvent) => {
          let shaping = false;
          try { shaping = (JSON.parse(event.data as string) as { type?: string }).type === "shaping_config"; } catch { /* Not JSON. */ }
          const deliver = () => {
            handler(event);
            if (shaping) hooks.shapingFramesDelivered += 1;
          };
          if (shaping && hooks.holdShapingFrames) queued.push(deliver);
          else deliver();
        });
      }
      get onmessage(): ((event: MessageEvent) => void) | null { return super.onmessage; }
    }
    window.EventSource = HeldEvents;
  });
  await page.reload();
}

test("after an identical reimport answers before its frame, the row waits for the revision it now has", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  const shaper = commandShaper("answered-first", "Answered first");
  await putShaping(daemon, { kind: "upsert", shaper });
  await holdShapingFrames(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Answered first")).toHaveAccessibleName("Answered first: off");
  // The import's frame is held, so its answer lands first, while the view still shows the old revision.
  await page.evaluate(() => { (window as unknown as { holdShapingFrames: boolean }).holdShapingFrames = true; });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(dialog).toHaveCount(0);
  // Anything sent now would name the old revision and be refused, so nothing is offered.
  await expect(pill(page, "Answered first")).toBeDisabled();
  await openShaperDetails(page, "Answered first");
  await expect(page.getByRole("button", { name: "Dry-run Answered first" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Remove Answered first" })).toBeDisabled();
  // The frame arrives with the new revision, and the switch then goes through.
  await page.evaluate(() => { (window as unknown as { releaseShapingFrames: () => void }).releaseShapingFrames(); });
  await expect(pill(page, "Answered first")).toBeEnabled();
  const switched = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  await pill(page, "Answered first").click();
  expect((await switched).status()).toBe(200);
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["answered-first"]).toBe(true);
});

test("a tab keeps its write identity across reloads, and a duplicate of it shares that identity", async ({ dashboard: page, context, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(panel(page)).toBeVisible();
  await expect.poll(() => writeIdentity(page)).toMatch(/^[0-9a-f-]{36}$/);
  const original = await writeIdentity(page);
  await page.reload();
  await expect(panel(page)).toBeVisible();
  expect(await writeIdentity(page)).toBe(original);
  // A duplicate starts with a copy of the tab's session storage, and writes under the same identity.
  const duplicate = await duplicateTab(page, context);
  await duplicate.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(panel(duplicate)).toBeVisible();
  expect(await writeIdentity(duplicate)).toBe(original);
});

test("an import whose row another writer moved on meanwhile holds the row until the stream reaches the import", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  const shaper = commandShaper("passed-by", "Passed by");
  await putShaping(daemon, { kind: "upsert", shaper });
  await holdShapingFrames(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Passed by")).toHaveAccessibleName("Passed by: off");
  const delivered = () => page.evaluate(() => (window as unknown as { shapingFramesDelivered: number }).shapingFramesDelivered);
  // The import is held on its way to the daemon.
  const reached = gate();
  const goes = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // Meanwhile another writer imports the same manifest: its frame reaches this tab and moves the
  // row's revision on, though not to the one this tab's import is about to make.
  const before = await delivered();
  await putShaping(daemon, { kind: "upsert", shaper });
  await expect.poll(delivered).toBeGreaterThan(before);
  // The import's own frame is held, so its answer lands first.
  await page.evaluate(() => { (window as unknown as { holdShapingFrames: boolean }).holdShapingFrames = true; });
  const answered = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  goes.open();
  expect((await answered).status()).toBe(200);
  await page.unroute("**/api/shaping");
  await expect(dialog).toHaveCount(0);
  // The view shows the other writer's revision, which the daemon has moved past: nothing is offered.
  await expect(pill(page, "Passed by")).toBeDisabled();
  await openShaperDetails(page, "Passed by");
  await expect(page.getByRole("button", { name: "Dry-run Passed by" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Remove Passed by" })).toBeDisabled();
  // The stream reaches the import's commit, and the switch then goes through.
  await page.evaluate(() => { (window as unknown as { releaseShapingFrames: () => void }).releaseShapingFrames(); });
  await expect(pill(page, "Passed by")).toBeEnabled();
  const switched = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  await pill(page, "Passed by").click();
  expect((await switched).status()).toBe(200);
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["passed-by"]).toBe(true);
});

test("a save delayed past a newer save in a duplicate of its tab is refused, and says the newer change may be the duplicate's", async ({ dashboard: page, context, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const form = (target: Page) => target.getByRole("form", { name: "Caller identity and budgets" });
  const identity = (target: Page) => form(target).getByRole("textbox", { name: "Caller identity" });
  const save = (target: Page) => form(target).getByRole("button", { name: "Save", exact: true });
  await expect.poll(() => writeIdentity(page)).toMatch(/^[0-9a-f-]{36}$/);
  // The original tab's save is held on its way to the daemon.
  const reached = gate();
  const goes = gate();
  let late: number | undefined;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || late !== undefined) return route.fallback();
    late = 0;
    reached.open();
    await goes.opened;
    const response = await route.fetch();
    late = response.status();
    await route.fulfill({ response });
  });
  await identity(page).fill("older-from-original");
  await save(page).click();
  await reached.opened;
  // A duplicate of the tab saves a newer identity, which lands.
  const duplicate = await duplicateTab(page, context);
  await duplicate.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await identity(duplicate).fill("newer-from-duplicate");
  await save(duplicate).click();
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("newer-from-duplicate");
  // The original's older save then arrives: it is refused, the newer edit stands, and the refusal
  // says where the newer change may have come from.
  goes.open();
  await expect.poll(() => late, { timeout: 15_000 }).toBe(409);
  await expect(form(page).getByText("A newer change made in this tab, or in one duplicated from it, was applied first, so this earlier one was not.")).toBeVisible();
  expect((await shapingConfig(daemon)).caller.user).toBe("newer-from-duplicate");
  await page.unroute("**/api/shaping");
});

/** A page's shaping write identity, as its tab's session storage holds it. */
function writeIdentity(target: Page): Promise<string | null> {
  return target.evaluate(() => sessionStorage.getItem("mission.shaping.write-identity"));
}

/** A new page that starts with a copy of `page`'s session storage, as a duplicated tab does. */
async function duplicateTab(page: Page, context: import("@playwright/test").BrowserContext): Promise<Page> {
  const copied = await page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage)));
  const duplicate = await context.newPage();
  await duplicate.addInitScript((storage) => {
    if (sessionStorage.length > 0) return;
    for (const [key, value] of Object.entries(storage)) sessionStorage.setItem(key, value);
  }, copied);
  return duplicate;
}

test("a late answer for another row's write never lowers the commit an imported row waits for", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  const a = commandShaper("waits-a", "Waits A");
  await putShaping(daemon, { kind: "upsert", shaper: a });
  await putShaping(daemon, { kind: "upsert", shaper: commandShaper("waits-b", "Waits B") });
  // Installed before the reload `holdShapingFrames` makes, so both apply to the page under test.
  await countReadWrites(page);
  await holdShapingFrames(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Waits B")).toHaveAccessibleName("Waits B: off");
  const delivered = () => page.evaluate(() => (window as unknown as { shapingFramesDelivered: number }).shapingFramesDelivered);
  const hold = () => page.evaluate(() => { (window as unknown as { holdShapingFrames: boolean }).holdShapingFrames = true; });
  const release = (count?: number) => page.evaluate((n) => { (window as unknown as { releaseShapingFrames: (count?: number) => void }).releaseShapingFrames(n); }, count);
  // B's switch is held before the daemon, and later its answer on the way back.
  const reached = gate();
  const goes = gate();
  const answers = gate();
  let routed = false;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || routed) return route.fallback();
    routed = true;
    reached.open();
    await goes.opened;
    const response = await route.fetch();
    await answers.opened;
    await route.fulfill({ response });
  });
  await pill(page, "Waits B").click();
  await reached.opened;
  // Another window switches B on first. Its frame shows B's switch stored, which frees the panel.
  const first = await delivered();
  await putShaping(daemon, { kind: "enable", id: "waits-b", enabled: true });
  await expect.poll(delivered).toBeGreaterThan(first);
  // From here frames are held. That window switches B off again and imports A again, moving A's
  // revision on; then B's switch applies, and its answer, which shows A at that revision, is held.
  const held = await delivered();
  await hold();
  await putShaping(daemon, { kind: "enable", id: "waits-b", enabled: false });
  await putShaping(daemon, { kind: "upsert", shaper: a });
  goes.open();
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["waits-b"]).toBe(true);
  // This window's own identical import of A is answered first: A waits for the commit it made.
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(a));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(pill(page, "Waits A")).toBeDisabled();
  // B's answer arrives late, naming an earlier commit at which A had the other window's revision.
  const bAnswered = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  answers.open();
  expect((await bAnswered).status()).toBe(200);
  // Both answers, the import's and B's, have been read by the panel: the late one has been handled.
  await writesHandled(page, 2);
  await page.unroute("**/api/shaping");
  // The stream reaches B's commit but not the import's: A still shows a revision the daemon moved past.
  // B's answer can come before its frames do, so the three are waited for before they are released.
  const queued = () => page.evaluate(() => (window as unknown as { shapingFramesQueued: () => number }).shapingFramesQueued());
  await expect.poll(queued).toBeGreaterThanOrEqual(3);
  await release(3);
  await expect.poll(delivered).toBe(held + 3);
  await expect(pill(page, "Waits B")).toHaveAccessibleName("Waits B: on");
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(pill(page, "Waits A")).toBeDisabled();
  // The import's frame arrives, and A's switch then goes through.
  await release();
  await expect(pill(page, "Waits A")).toBeEnabled();
  const switched = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  await pill(page, "Waits A").click();
  expect((await switched).status()).toBe(200);
  await expect.poll(async () => (await shapingConfig(daemon)).overrides["waits-a"]).toBe(true);
});

test("with a daemon that sends no revisions, an unrelated frame never stands in for a lost identical import", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  const shaper = commandShaper("rolled-notes", "Rolled notes");
  await putShaping(daemon, { kind: "upsert", shaper });
  await simulateOlderDaemon(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(row(page, "Rolled notes")).toBeVisible();
  // The same manifest saved again is held before the daemon, then never arrives.
  const reached = gate();
  const goes = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await goes.opened;
    await route.abort("connectionreset");
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // Another window changes an unrelated setting. Its frame shows the manifest stored, with no
  // revision to tell it from the one shown before the import went out.
  await putShaping(daemon, { kind: "settings", caller: { user: "rolled-unrelated" } });
  await expect(page.getByRole("textbox", { name: "Caller identity" })).toHaveValue("rolled-unrelated");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  goes.open();
  // Only the daemon's answer could settle it, and it never came: the outcome is unknown.
  await expect(dialog.getByRole("alert")).toHaveText(
    "The daemon's answer did not arrive. Whether this change was stored is unknown: this shows the daemon's current settings, so make the change again if it is missing.",
  );
  await expect(dialog).toBeVisible();
  await page.unroute("**/api/shaping");
});

test("after a save is refused as waiting too long, the tab's next save is numbered above the daemon's floor", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const form = page.getByRole("form", { name: "Caller identity and budgets" });
  const identity = form.getByRole("textbox", { name: "Caller identity" });
  const save = form.getByRole("button", { name: "Save", exact: true });
  // The daemon's floor is half a minute ahead of this clock, as once the clock was set back after it:
  // inside the lead the daemon accepts, which a tab raised past its floor always is.
  const floor = (Date.now() + 30_000) * 1000;
  const reason = "This change waited too long to be applied, so it was not: a newer change may have been made since it was sent. Check what is shown now, and make it again if it is missing.";
  let refused = false;
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT" || refused) return route.fallback();
    refused = true;
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "expired", reason, floor }) });
  });
  await identity.fill("refused-as-expired");
  await save.click();
  await expect(form.getByText(reason)).toBeVisible();
  // Made again, it is numbered above the floor, so the daemon applies it.
  await identity.fill("refused-as-expired");
  const sent = page.waitForRequest((request) => request.url().endsWith("/api/shaping") && request.method() === "PUT");
  await save.click();
  const sequence = Number(((await sent).headers()["x-mission-shaping-order"] ?? "").split(" ")[1]);
  expect(sequence).toBeGreaterThan(floor);
  await expect.poll(async () => (await shapingConfig(daemon)).caller.user).toBe("refused-as-expired");
  await page.unroute("**/api/shaping");
});

test("a restarted daemon's snapshot never stands in for a lost identical import", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await setFlag(daemon, true);
  const shaper = commandShaper("restarted-notes", "Restarted notes");
  await putShaping(daemon, { kind: "upsert", shaper });
  // Counts the snapshots the page's event stream delivers, one per connection.
  await page.addInitScript(() => {
    const Native = window.EventSource;
    const counter = window as unknown as { shapingSnapshots: number };
    counter.shapingSnapshots = 0;
    class CountingSnapshots extends Native {
      set onmessage(handler: ((event: MessageEvent) => void) | null) {
        super.onmessage = handler && ((event: MessageEvent) => {
          handler(event);
          try {
            if ((JSON.parse(event.data as string) as { type?: string }).type === "snapshot") counter.shapingSnapshots += 1;
          } catch { /* Not JSON: not a snapshot. */ }
        });
      }
      get onmessage(): ((event: MessageEvent) => void) | null { return super.onmessage; }
    }
    window.EventSource = CountingSnapshots;
  });
  await page.reload();
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Restarted notes")).toHaveAccessibleName("Restarted notes: off");
  const snapshots = () => page.evaluate(() => (window as unknown as { shapingSnapshots: number }).shapingSnapshots);
  // The same manifest saved again is held before the daemon, then never arrives.
  const reached = gate();
  const goes = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await goes.opened;
    await route.abort("connectionreset");
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // The daemon restarts, and the page reconnects: the new process's snapshot shows the manifest
  // stored under a revision of its own, which is no evidence of this import.
  const before = await snapshots();
  await daemon.crash();
  await daemon.restart();
  await expect.poll(snapshots, { timeout: 30_000 }).toBeGreaterThan(before);
  goes.open();
  await expect(dialog.getByRole("alert")).toHaveText(
    "The daemon's answer did not arrive. Whether this change was stored is unknown: this shows the daemon's current settings, so make the change again if it is missing.",
  );
  await expect(dialog).toBeVisible();
  await page.unroute("**/api/shaping");
});

test("an open dry run waits with its row for the revision an accepted import made", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, true);
  const shaper = commandShaper("dry-waits", "Dry waits");
  await putShaping(daemon, { kind: "upsert", shaper });
  await holdShapingFrames(page);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(pill(page, "Dry waits")).toHaveAccessibleName("Dry waits: off");
  // This window's identical import is held on its way to the daemon.
  const reached = gate();
  const goes = gate();
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    reached.open();
    await goes.opened;
    await route.continue();
  });
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify(shaper));
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await reached.opened;
  // A peer's identical import reaches the tab and frees the dialog, which the operator closes, and
  // they open a dry run of the row it shows.
  await putShaping(daemon, { kind: "upsert", shaper });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await openShaperDetails(page, "Dry waits");
  await page.getByRole("button", { name: "Dry-run Dry waits" }).click();
  const dryRun = page.getByRole("dialog", { name: "Dry-run Dry waits" });
  await dryRun.getByLabel("Repository").fill(daemon.repo);
  const run = dryRun.getByRole("button", { name: "Run", exact: true });
  await expect(run).toBeEnabled();
  // The import's frame is held, so its answer lands first: the revision the dialog shows is behind.
  await page.evaluate(() => { (window as unknown as { holdShapingFrames: boolean }).holdShapingFrames = true; });
  const answered = page.waitForResponse((response) => response.url().endsWith("/api/shaping") && response.request().method() === "PUT");
  goes.open();
  expect((await answered).status()).toBe(200);
  await page.unroute("**/api/shaping");
  await expect(run).toBeDisabled();
  await expect(dryRun.getByRole("status")).toHaveText("Waiting for the update that carries Dry waits's latest change.");
  // The frame arrives: the definition the dialog opened on is no longer the stored one.
  await page.evaluate(() => { (window as unknown as { releaseShapingFrames: () => void }).releaseShapingFrames(); });
  await expect(dryRun.getByRole("alert")).toContainText("was replaced");
  await expect(run).toBeDisabled();
});

test("a manifest that signs in states its sign-in in the review and in its saved row", async ({ dashboard: page, daemon }) => {
  // Task shaping on and Shaper sign-in left off: the schema accepts the marker either way.
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await panel(page).getByRole("button", { name: "Import manifest…" }).click();
  const dialog = page.getByRole("dialog", { name: "Import a shaper" });
  const signsIn = "OAuth, scope mcp:context, at https://login.acme.example";
  // A placeholder host: a marked shaper is never called, so nothing here reaches a network.
  await dialog.getByRole("textbox", { name: "Manifest" }).fill(JSON.stringify({
    id: "signed-guidance", label: "Signed guidance", stage: "select",
    transport: {
      type: "mcp", tool: "get_guidance",
      server: {
        type: "http", url: "https://tools.acme.example/mcp", headers: { "x-acme-user": "{caller.user}" },
        auth: { type: "oauth", scope: "mcp:context", issuer: "https://login.acme.example/oauth2/default" },
      },
    },
  }, null, 2));
  const review = dialog.getByRole("region", { name: "What this shaper runs or calls" });
  await expect(review.getByRole("term").filter({ hasText: /^Signs in$/ })).toBeVisible();
  await expect(review.getByRole("definition").filter({ hasText: signsIn })).toHaveText(signsIn);
  await expect(review.getByRole("listitem").filter({ hasText: "access token" }))
    .toHaveText("An access token from your sign-in, sent only to the server's origin");
  await expect(review).toContainText("every credential except the header references above and the access token from your sign-in");
  await expectContentClearsBorder(dialog);
  await review.getByRole("listitem").filter({ hasText: "access token" }).scrollIntoViewIfNeeded();
  await capture(page, "sign-in-review");
  await dialog.getByRole("button", { name: "Save switched off" }).click();
  await expect(dialog).toHaveCount(0);

  // Saved as a known shaper, with the marker exactly as written, and its row states the same line.
  await expect(pill(page, "Signed guidance")).toHaveAccessibleName("Signed guidance: off");
  await openShaperDetails(page, "Signed guidance");
  await expect(row(page, "Signed guidance").getByText(`Signs in: ${signsIn}`, { exact: true })).toBeVisible();
  const stored = (await shapingConfig(daemon)).shapers.find((shaper) => shaper.id === "signed-guidance") as
    { unsupported?: string; transport?: { server?: { auth?: unknown } } } | undefined;
  expect(stored?.unsupported).toBeUndefined();
  expect(stored?.transport?.server?.auth).toEqual({ type: "oauth", scope: "mcp:context", issuer: "https://login.acme.example/oauth2/default" });
  await capture(page, "sign-in-row");
});
