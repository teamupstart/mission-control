import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { test, expect } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { argvValue, recordsIn } from "../fixtures/records.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";
import { requestInputReview } from "../../src/shared/request-input.ts";
import type { Task } from "../../src/shared/types.ts";

async function request<T>(daemon: DaemonHandle, path: string, body?: unknown, method = "POST"): Promise<T> {
  const response = await fetch(daemon.baseURL + path, body === undefined && method === "GET" ? {} : {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<T>;
}
type Run = { id: string; profile_revision: number; iteration: number; loop_state: string; pause_reason: string | null; next_wake_at: number | null };
function live(daemon: DaemonHandle): Run | undefined {
  return withDaemonDb(daemon, db => db.prepare("SELECT * FROM resident_runs WHERE ended_at IS NULL AND launch_state = 'launched'").get() as Run | undefined);
}
type Surface = "card" | "band" | "dock" | "page";
const RESTART_PROMPT = "Restart ended this session's run and is moving the resident to its new profile revision. This session stays open: complete it now, or cancel to keep it - its band keeps this offer.";
async function surface(page: Page, daemon: DaemonHandle, profile: ResidentProfile, kind: Surface): Promise<Locator> {
  await page.keyboard.press("Escape");
  if (kind === "page") {
    await page.goto(`${daemon.baseURL}/#/residents/${profile.id}`);
    return page.getByRole("region", { name: `Live run of ${profile.name}` });
  }
  await page.goto(`${daemon.baseURL}/#/fleet`);
  if (kind === "card") {
    const card = page.locator(".tile.is-resident");
    await expect(card).toContainText("Native backstop: unavailable");
    await card.getByRole("button", { name: "Resident controls" }).click();
    return page.getByRole("menu", { name: "Resident controls" });
  }
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  const dock = page.getByRole("dialog", { name: "Residents", exact: true });
  if (kind === "dock") return dock;
  await dock.getByRole("button", { name: `Open ${profile.name}` }).click();
  return page.getByRole("group", { name: `Resident ${profile.name}` });
}
async function capture(page: Page, name: string) {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const dir = artifactsDir(process.env.MC_E2E_RESIDENT_EVIDENCE_TOPIC ?? "residents-loop"); mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: `${dir}${name}.png` });
}
/**
 * Select the rail row whose detail shows `band`. Sessions that share a name have no stable
 * order, and a band can render a beat after its row is clicked, so each row gets a moment.
 */
async function selectSessionShowing(rows: Locator, band: Locator): Promise<void> {
  const count = await rows.count();
  // Two passes: right after a reload the dashboard may still be restoring its selection, and a
  // click that lands then is replaced rather than kept.
  for (let attempt = 0; attempt < count * 2; attempt++) {
    await rows.nth(attempt % count).click();
    if (await band.waitFor({ timeout: 5_000 }).then(() => true, () => false)) return;
  }
  await expect(band).toBeVisible();
}
async function expectControlTooltip(page: Page, control: Locator, description: string) {
  await control.hover();
  // A focused menu item can also have a tooltip while another item is hovered.
  const tooltip = page.locator(".tooltip").filter({ hasText: description });
  await expect(tooltip).toHaveText(description);
  await expect(tooltip).toBeVisible();
  await expect(control).toHaveAccessibleDescription(description);
}

test("a human copying a resident wake keeps human attribution after reload", async ({ dashboard: page, daemon }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: "Wake attribution" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
    workspace: { defaultRepoRoot: daemon.repo },
    execution: { model: "claude-fable-5" }, // The fake records measured context for this catalog model.
    loop: { enabled: true, prompt: "Check the fixture status.", delaySeconds: 1, minDelaySeconds: 1, iterationCap: 2 },
  } });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "attribution-launch" });
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("paused");
  expect(live(daemon)?.iteration).toBe(2);
  const wake = `[mission-resident:${live(daemon)!.id}:2]\nCheck the fixture status.`;
  await surface(page, daemon, profile, "band");
  const detail = page.locator(".console-detail");
  const resident = detail.getByRole("article", { name: "resident", exact: true });
  await expect(resident).toHaveCount(1);
  await expect(resident).toContainText("Check the fixture status.");
  const reply = detail.getByPlaceholder(/^Reply to this session/);
  await reply.fill(wake);
  await reply.press("Enter");
  const human = detail.getByRole("article", { name: "you", exact: true }).filter({ hasText: wake });
  await expect(human).toHaveCount(1);
  await expect(resident).toHaveCount(1);
  await page.reload();
  await surface(page, daemon, profile, "band");
  await expect(human).toHaveCount(1);
  await expect(resident).toHaveCount(1);
  await capture(page, "copied-wake-human");
});

async function launchBoardSearchResident(page: Page, daemon: DaemonHandle): Promise<Locator> {
  const name = "Board watcher";
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name }, persona: { personaId: personas.find((p) => p.name === "Code Risk Reviewer")!.id },
    board: { label: "ZXQ" }, workspace: { defaultRepoRoot: daemon.repo },
    execution: { model: "claude-fable-5" }, loop: { enabled: true, delaySeconds: 3600, minDelaySeconds: 60, maxDelaySeconds: 3600 },
  } });
  await request(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.reload();
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "board-card-filter" });
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");

  return page.locator(".tile").filter({ has: page.getByRole("button", { name: `Open ${name}`, exact: true }) });
}

test("the fleet filter searches the resident chip and loop text on the Board", async ({ dashboard: page, daemon }) => {
  const card = await launchBoardSearchResident(page, daemon);
  const filter = page.getByRole("textbox", { name: /Filter sessions/ });
  await expect(card).toContainText("ZXQ");
  await expect(card).toContainText("iteration 1");
  await page.locator(".filter-box").click();
  await filter.fill("zxq iteration");
  await expect(card).toBeVisible();
  await capture(page, "filtered-board-resident-card");
  await filter.fill("backstop: unavailable.");
  await expect(card).toBeVisible();
  await filter.fill("zxq absent");
  await expect(card).toHaveCount(0);
  await filter.press("Escape");
  await expect(card).toBeVisible();
});

async function boardResidentControlsSearch(page: Page, daemon: DaemonHandle) {
  const card = await launchBoardSearchResident(page, daemon);
  await request(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Fleet neighbour", intent: "settle and wait", workflowId: null,
  });
  const unrelated = page.getByRole("button", { name: "Open Fleet neighbour", exact: true });
  await expect(unrelated).toBeVisible({ timeout: 60_000 });
  const controls = card.getByRole("button", { name: "Resident controls", exact: true });
  await controls.click();
  return { card, unrelated, controls, menu: page.getByRole("menu", { name: "Resident controls", exact: true }) };
}

test("the fleet filter searches the Board resident's conditional control label", async ({ dashboard: page, daemon }) => {
  const { card, unrelated, controls, menu } = await boardResidentControlsSearch(page, daemon);
  await menu.getByRole("menuitem", { name: "Pause", exact: true }).click();
  const resume = menu.getByRole("menuitem", { name: "Resume", exact: true });
  await expect(resume).toBeVisible();

  await page.locator(".filter-box").click();
  await page.getByRole("textbox", { name: /Filter sessions/ }).fill("Resume");
  await expect(card).toBeVisible();
  await expect(unrelated).toHaveCount(0);
  await controls.click();
  await expect(resume).toBeVisible();
  await capture(page, "filtered-board-resident-resume");
});

test("the fleet filter searches the Board resident's action alert", async ({ dashboard: page, daemon }) => {
  const { card, unrelated, controls, menu } = await boardResidentControlsSearch(page, daemon);
  const path = "**/api/residents/runs/*/run-now";
  const message = "Wake quota unavailable";
  const runNow = menu.getByRole("menuitem", { name: "Run now", exact: true });
  const alert = menu.getByRole("alert");
  await page.route(path, (route) => route.fulfill({ status: 503, json: { error: message } }), { times: 1 });
  await runNow.click();
  await expect(alert).toHaveText(message);

  const filter = page.getByRole("textbox", { name: /Filter sessions/ });
  await page.locator(".filter-box").click();
  await filter.fill("wake quota");
  await expect(card).toBeVisible();
  await expect(unrelated).toHaveCount(0);
  await filter.fill("quota neighbour");
  await expect(card).toHaveCount(0);
  await filter.fill("wake quota");
  await expect(card).toBeVisible();
  await controls.click();
  await expect(alert).toHaveText(message);
  await capture(page, "filtered-board-resident-alert");

  const [retry] = await Promise.all([page.waitForResponse(path), runNow.click()]);
  expect(retry.ok()).toBe(true);
  await expect(card).toHaveCount(0);
  await page.locator(".filter-box").click();
  await filter.press("Escape");
  await expect(card).toBeVisible();
  await controls.click();
  await expect(alert).toHaveCount(0);
});

for (const kind of ["card", "band", "dock", "page"] as const) test(`${kind}: loop, guardrail, Pause, Resume, Run now and Restart on new profile`, async ({ dashboard: page, daemon }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const persona = personas.find(p => p.name === "Code Risk Reviewer")!;
  expect(persona).toBeTruthy();
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: `Loop ${kind}` }, persona: { personaId: persona.id }, workspace: { defaultRepoRoot: daemon.repo },
    execution: { model: "claude-fable-5" },
    loop: { enabled: true, delaySeconds: 2, minDelaySeconds: 1, maxDelaySeconds: 3600, iterationCap: 3 },
  } });
  await request(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.reload();
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: `launch-${kind}` });
  // Real built daemon and fake CLI: each completion schedules the next turn, then cap three stops it.
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("paused");
  expect(live(daemon)?.iteration).toBe(3); expect(live(daemon)?.pause_reason).toContain("Iteration guardrail");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toContainText("Iteration guardrail");
  await expectContentClearsBorder(inbox);
  await page.keyboard.press("Escape");
  let host = await surface(page, daemon, profile, kind);
  const role = kind === "card" ? "menuitem" as const : "button" as const;
  if (kind !== "card") await expect(host).toContainText("Iteration guardrail");
  await expectControlTooltip(page, host.getByRole(role, { name: "Resume", exact: true }), "Resume automatic resident iterations when guardrails allow");
  await capture(page, `${kind}-resume-tooltip`);
  await host.getByRole(role, { name: "Resume", exact: true }).click();
  await expect(host.getByRole("alert")).toContainText("Resume after");
  if (kind === "dock") {
    const row = host.locator(".residents-pop-row").filter({ has: page.getByRole("button", { name: `Open ${profile.name}`, exact: true }) });
    const name = await row.locator(".residents-pop-name").boundingBox();
    const status = await row.getByLabel("Resident loop status").boundingBox();
    const bounds = await row.boundingBox();
    expect(name!.width, "the live resident's name keeps readable room").toBeGreaterThan(80);
    expect(status!.width, "status spans the dock row rather than squeezing the name").toBeGreaterThan(bounds!.width * 0.9);
    expect(status!.y).toBeGreaterThanOrEqual(name!.y + name!.height);
  }
  await capture(page, `${kind}-guardrail`);
  // Move only the disposable fixture's counted window, then exercise the real control route.
  withDaemonDb(daemon, db => db.prepare("UPDATE resident_iterations SET claimed_at = ?").run(Date.now() - 86_400_001));
  await host.getByRole(role, { name: "Resume", exact: true }).click();
  await expect(host.getByRole(role, { name: "Pause", exact: true })).toBeEnabled();
  await expectControlTooltip(page, host.getByRole(role, { name: "Pause", exact: true }), "Pause automatic resident iterations after the current turn");
  await host.getByRole(role, { name: "Pause", exact: true }).click();
  await expect.poll(() => live(daemon)?.loop_state).toBe("paused");
  const before = live(daemon)!.iteration;
  await expectControlTooltip(page, host.getByRole(role, { name: "Run now", exact: true }), "Request the next resident iteration now, subject to guardrails. A busy resident runs it once idle");
  await host.getByRole(role, { name: "Run now", exact: true }).click();
  await expect.poll(() => live(daemon)?.iteration).toBe(before + 1);
  if (kind === "card") host = await surface(page, daemon, profile, kind);
  await host.getByRole(role, { name: "Pause", exact: true }).click();
  await expect.poll(() => live(daemon)?.loop_state).toBe("paused");
  await page.keyboard.press("Escape");

  // An actual editor save exercises the loop fields as well as the pinned-revision notice.
  await page.goto(`${daemon.baseURL}/#/residents/${profile.id}`);
  const editor = page.getByRole("region", { name: `Resident profile ${profile.name}`, exact: true });
  await expect(editor).toContainText("Native backstop: unavailable on this harness");
  await editor.getByLabel("Wake cadence (seconds)").fill("300");
  await editor.getByLabel("Iterations per 24 hours").fill("200");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toContainText("Revision 2");
  expect(live(daemon)?.profile_revision).toBe(1);
  // All four places expose the same restart on the old revision, before exercising this one.
  for (const check of ["card", "band", "dock", "page"] as const) {
    const view = await surface(page, daemon, profile, check);
    await expect(view.getByRole(check === "card" ? "menuitem" : "button", { name: "Restart on new profile", exact: true })).toBeVisible();
    if (check === "card") await page.keyboard.press("Escape");
  }
  host = await surface(page, daemon, profile, kind);
  const old = live(daemon)!.id;
  await expectControlTooltip(page, host.getByRole(role, { name: "Restart on new profile", exact: true }), "Start a fresh resident run using the latest profile revision");
  const oldTaskId = (await request<Task[]>(daemon, "/api/tasks", undefined, "GET")).find(task => task.kind === "resident" && task.status === "running")!.id;
  await host.getByRole(role, { name: "Restart on new profile", exact: true }).click();
  // Wherever Restart was clicked, it ends by offering to complete the session it replaced.
  const prompt = page.getByRole("dialog", { name: "Complete task and close session" });
  await expect(prompt).toBeVisible();
  await expect(prompt.getByRole("status")).toHaveText(RESTART_PROMPT);
  await expectContentClearsBorder(prompt);
  await capture(page, `${kind}-restart-prompt`);
  // Declining is a real answer: the original task stays open.
  await prompt.getByRole("button", { name: "Cancel" }).click();
  await expect(prompt).toHaveCount(0);
  await expect.poll(() => live(daemon)?.profile_revision, { timeout: 60_000 }).toBe(2);
  expect(live(daemon)!.id).not.toBe(old);
  expect((await request<Task[]>(daemon, "/api/tasks", undefined, "GET")).find(task => task.id === oldTaskId)?.status).toBe("running");
  await expect.poll(() => live(daemon)?.loop_state).toBe("waiting");
  expect(live(daemon)?.iteration).toBe(1);
  host = await surface(page, daemon, profile, kind);
  await expect(host.getByRole(role, { name: "Restart on new profile", exact: true })).toHaveCount(0);
  if (kind === "card") await page.keyboard.press("Escape");
  else await expect(host).toContainText("next in");
  await capture(page, `${kind}-restarted`);
  // Leave the fixture paused at the end of the page scenario.
  if (kind === "page") {
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await request(daemon, `/api/residents/runs/${live(daemon)!.id}/pause`);
  }
});

test("a daemon crash rearms one overdue wake and a second restart preserves the guardrail pause", async ({ daemon, dashboard: page }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: "Restart watcher" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
    execution: { model: "claude-fable-5" },
    loop: { enabled: true, delaySeconds: 3, minDelaySeconds: 1, iterationCap: 2 },
  } });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "restart-probe" });
  await expect.poll(() => live(daemon)?.loop_state).toBe("waiting");
  expect(live(daemon)!.iteration).toBe(1);
  await daemon.crash();
  withDaemonDb(daemon, db => db.prepare("UPDATE resident_runs SET next_wake_at = ? WHERE ended_at IS NULL").run(Date.now() - 1));
  await daemon.restart();
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("paused");
  expect(live(daemon)!.iteration).toBe(2);
  const deliveries = withDaemonDb(daemon, db => db.prepare("SELECT seq, delivery FROM resident_iterations ORDER BY seq").all());
  expect(deliveries).toEqual([{ seq: 1, delivery: "sent" }, { seq: 2, delivery: "sent" }]);
  await daemon.crash(); await daemon.restart();
  await page.goto(`${daemon.baseURL}/#/residents/${profile.id}`);
  await expect(page.getByRole("region", { name: "Live run of Restart watcher" })).toContainText("paused · iteration 2");
  expect(live(daemon)!.iteration).toBe(2);
  await capture(page, "daemon-restart-paused");
});

test("unknown context pauses before a wake and explains how to resume", async ({ daemon, dashboard: page }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: "Unknown context" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
    // The default fake model writes no context measurement.
    loop: { enabled: true, delaySeconds: 1, minDelaySeconds: 1 },
  } });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "unknown-context" });
  await expect.poll(() => live(daemon)?.pause_reason).toBe("Context cannot be measured. Resume after the context reading is available.");
  expect(live(daemon)?.iteration).toBe(1);
  expect(withDaemonDb(daemon, db => db.prepare("SELECT seq FROM resident_iterations").all())).toEqual([{ seq: 1 }]);
  const host = await surface(page, daemon, profile, "band");
  await expect(host).toContainText("Context cannot be measured. Resume after the context reading is available.");
  await expect(host.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await capture(page, "unknown-context-paused");
});

test("Restart on new profile preserves a resident's no-repository workspace mode", async ({ daemon, dashboard: page }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
    identity: { name: "Workspace watcher" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
  } });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: null, requestId: "workspace-restart" });
  await expect.poll(() => live(daemon)?.loop_state).toBe("waiting");
  const old = live(daemon)!.id;
  await request(daemon, `/api/residents/runs/${old}/pause`);
  const oldTask = (await request<Task[]>(daemon, "/api/tasks", undefined, "GET")).find(task => task.kind === "resident")!;
  expect(oldTask.workspaceKind).toBe("resident-workspace");
  await page.goto(`${daemon.baseURL}/#/residents/${profile.id}`);
  const editor = page.getByRole("region", { name: "Resident profile Workspace watcher", exact: true });
  await editor.getByLabel("Wake cadence (seconds)").fill("600");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toContainText("Revision 2");
  const host = page.getByRole("region", { name: "Live run of Workspace watcher" });
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/runs/${old}/restart`)),
    host.getByRole("button", { name: "Restart on new profile", exact: true }).click(),
  ]);
  expect(response.ok(), await response.text()).toBeTruthy();
  const prompt = page.getByRole("dialog", { name: "Complete task and close session" });
  await expect(prompt.getByRole("status")).toHaveText(RESTART_PROMPT);
  await prompt.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => live(daemon)?.profile_revision).toBe(2);
  const tasks = await request<Task[]>(daemon, "/api/tasks", undefined, "GET");
  const fresh = tasks.find(task => task.kind === "resident" && task.status === "running" && task.id !== oldTask.id)!;
  expect(fresh.workspaceKind).toBe("resident-workspace");
  expect(fresh.repoRoot).not.toBe(oldTask.repoRoot);
  expect(fresh.branch).toBeNull();
  // Restart ends the old run but leaves completing its session to the operator.
  expect(tasks.find(task => task.id === oldTask.id)?.status).toBe("running");
  await expect(host).toContainText("iteration 1");
  await capture(page, "workspace-restarted");

  await page.goto(`${daemon.baseURL}/#/fleet`);
  const rows = page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Workspace watcher/ });
  await expect(rows).toHaveCount(2);
  const detail = page.locator(".console-detail");
  const replacedBand = detail.getByRole("group", { name: "Replaced resident Workspace watcher" });
  const openReplaced = () => selectSessionShowing(rows, replacedBand);
  await openReplaced();
  await expect(replacedBand.getByRole("status")).toHaveText("Restarted on revision 2 in a new session. This session no longer wakes.");
  await expect(detail.getByRole("group", { name: "Resident Workspace watcher", exact: true })).toHaveCount(0);
  await capture(page, "workspace-replaced-band");

  // Open new session goes to the replacement, which wears the live band and no offer.
  await expectControlTooltip(page, replacedBand.getByRole("button", { name: "Open new session" }), "Open the session now running revision 2");
  await replacedBand.getByRole("button", { name: "Open new session" }).click();
  await expect(detail.getByRole("group", { name: "Resident Workspace watcher", exact: true })).toContainText("revision 2");
  await expect(replacedBand).toHaveCount(0);

  // Back on the replaced session, Complete & close is the ordinary Complete dialog.
  await openReplaced();
  await replacedBand.getByRole("button", { name: "Complete & close" }).click();
  const dialog = page.getByRole("dialog", { name: "Complete task and close session" });
  await expect(dialog).toBeVisible();
  await capture(page, "workspace-replaced-complete");
  await dialog.getByRole("button", { name: "End without shipping", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await request<Task[]>(daemon, "/api/tasks", undefined, "GET"))
    .find(task => task.id === oldTask.id)?.status).toBe("done");
  await expect.poll(async () => (await request<Array<{ id: string }>>(daemon, "/api/sessions", undefined, "GET"))
    .map(session => session.id), { timeout: 30_000 }).toEqual([fresh.sessionId]);
  expect(live(daemon)?.profile_revision, "completing the replaced session leaves the replacement running").toBe(2);
});

test("a replaced session keeps its Complete offer after its replacement has ended", async ({ daemon, dashboard: page }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const settings = {
    loop: { enabled: true }, identity: { name: "Short-lived watcher" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
  };
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: null, requestId: "short-lived" });
  await expect.poll(() => live(daemon)?.loop_state).toBe("waiting");
  const old = live(daemon)!.id;
  const oldTask = (await request<Task[]>(daemon, "/api/tasks", undefined, "GET")).find(task => task.kind === "resident")!;
  await request(daemon, `/api/residents/profiles/${profile.id}`, { expectedRevision: 1, settings: { ...settings, loop: { delaySeconds: 600 } } }, "PATCH");
  await request(daemon, `/api/residents/runs/${old}/restart`);
  await expect.poll(() => live(daemon)?.profile_revision).toBe(2);
  // The replacement ends before anyone completes the session it replaced.
  const replacement = (await request<Task[]>(daemon, "/api/tasks", undefined, "GET"))
    .find(task => task.kind === "resident" && task.id !== oldTask.id)!;
  await request(daemon, `/api/tasks/${replacement.id}/complete`, { outcome: "Stood down" });
  await expect.poll(() => live(daemon)).toBeUndefined();

  // Read back after a reload: the offer is durable, not a memory of the live replacement.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
  const rows = page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Short-lived watcher/ });
  const detail = page.locator(".console-detail");
  const band = detail.getByRole("group", { name: "Replaced resident Short-lived watcher" });
  // The replacement completed without a worktree, so its session is still listed beside it.
  await expect(rows).toHaveCount(2);
  await selectSessionShowing(rows, band);
  await expect(band.getByRole("status")).toHaveText("Restarted on revision 2, but that session is no longer running. This session no longer wakes.");
  await expect(band.getByRole("button", { name: "Open new session" })).toHaveCount(0);
  await capture(page, "replaced-after-replacement-ended");
  await band.getByRole("button", { name: "Complete & close" }).click();
  const dialog = page.getByRole("dialog", { name: "Complete task and close session" });
  await dialog.getByRole("button", { name: "End without shipping", exact: true }).click();
  await expect.poll(async () => (await request<Task[]>(daemon, "/api/tasks", undefined, "GET"))
    .find(task => task.id === oldTask.id)?.status).toBe("done");
  await expect(band).toHaveCount(0);
});

test("Open new session reaches the replacement even when the fleet filter hides it", async ({ daemon, dashboard: page }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const settings = {
    loop: { enabled: true }, identity: { name: "Filtered watcher" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
  };
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: null, requestId: "filtered" });
  await expect.poll(() => live(daemon)?.loop_state).toBe("waiting");
  const old = live(daemon)!.id;
  const oldTask = (await request<Task[]>(daemon, "/api/tasks", undefined, "GET")).find(task => task.kind === "resident")!;
  // A name only the original carries, so a filter on it shows the original and hides its replacement.
  await request(daemon, `/api/sessions/${encodeURIComponent(oldTask.sessionId!)}/rename`, { name: "Original wrangler" });
  await request(daemon, `/api/residents/profiles/${profile.id}`, { expectedRevision: 1, settings: { ...settings, loop: { delaySeconds: 600 } } }, "PATCH");
  await request(daemon, `/api/residents/runs/${old}/restart`);
  await expect.poll(() => live(daemon)?.profile_revision).toBe(2);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  const rows = page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /wrangler|watcher/i });
  await expect(rows).toHaveCount(2);
  await page.keyboard.press("/");
  const filter = page.getByRole("textbox", { name: "Filter sessions and resident cards" });
  await filter.fill("Original wrangler");
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  const detail = page.locator(".console-detail");
  const band = detail.getByRole("group", { name: /^Replaced resident / });
  const open = band.getByRole("button", { name: "Open new session" });
  await expect(open).toBeEnabled();
  await open.click();
  // The filter is cleared so the replacement can be listed, and its detail is what opens.
  await expect(filter).toHaveValue("");
  await expect(detail.getByRole("group", { name: "Resident Filtered watcher", exact: true })).toContainText("revision 2");
  await capture(page, "open-new-session-through-filter");
});

test("Restart's prompt completes the replaced session in one step", async ({ daemon, dashboard: page }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const settings = {
    loop: { enabled: true }, identity: { name: "Prompted watcher" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
  };
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: null, requestId: "prompted" });
  await expect.poll(() => live(daemon)?.loop_state).toBe("waiting");
  const oldTask = (await request<Task[]>(daemon, "/api/tasks", undefined, "GET")).find(task => task.kind === "resident")!;
  await request(daemon, `/api/residents/profiles/${profile.id}`, { expectedRevision: 1, settings: { ...settings, loop: { delaySeconds: 600 } } }, "PATCH");
  // From the Residents page, nowhere near the original session's Console detail.
  await page.goto(`${daemon.baseURL}/#/residents/${profile.id}`);
  await page.getByRole("region", { name: "Live run of Prompted watcher" }).getByRole("button", { name: "Restart on new profile", exact: true }).click();
  const prompt = page.getByRole("dialog", { name: "Complete task and close session" });
  await expect(prompt.getByRole("status")).toHaveText(RESTART_PROMPT);
  await expect(prompt).toContainText("Prompted watcher");
  await capture(page, "restart-prompt-from-residents-page");
  await prompt.getByRole("button", { name: "End without shipping", exact: true }).click();
  await expect(prompt).toHaveCount(0);
  await expect.poll(async () => (await request<Task[]>(daemon, "/api/tasks", undefined, "GET"))
    .find(task => task.id === oldTask.id)?.status).toBe("done");
  await expect.poll(() => live(daemon)?.profile_revision, { timeout: 60_000 }).toBe(2);
  await expect.poll(async () => (await request<Array<{ id: string; task: { id: string } | null }>>(daemon, "/api/sessions", undefined, "GET"))
    .some(session => session.task?.id === oldTask.id), { timeout: 30_000 }).toBe(false);
});

test("a finished task's outcome reads from the left of its pill, whole", async ({ daemon, dashboard: page }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
    identity: { name: "Outcome watcher" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
  } });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: null, requestId: "outcome-pill" });
  await expect.poll(() => live(daemon)?.loop_state).toBe("waiting");
  const task = (await request<Task[]>(daemon, "/api/tasks", undefined, "GET")).find(candidate => candidate.kind === "resident")!;
  // Ordinary completion of a repo-less task leaves its session up, which is the state the pill
  // is drawn in with nothing but an outcome to say: the session is named after the task.
  const outcome = "Stood down after the release review finished";
  await request(daemon, `/api/tasks/${task.id}/complete`, { outcome });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Outcome watcher/ }).click();
  const detail = page.locator(".console-detail");
  const text = detail.getByText(outcome, { exact: true });
  await expect(text).toBeVisible();
  const chip = text.locator("xpath=..");
  const [textBox, chipBox] = [await text.boundingBox(), await chip.boundingBox()];
  expect(textBox!.x - chipBox!.x, "the outcome starts at the pill's left edge").toBeLessThan(16);
  expect(await text.evaluate(el => el.scrollWidth <= el.clientWidth), "the outcome is not cut off").toBe(true);
  await text.hover();
  await expect(page.locator(".tooltip").filter({ hasText: `Outcome: ${outcome}` })).toBeVisible();
  await capture(page, "outcome-pill");
});

/**
 * The resident's pacing request, through `schedule_next_iteration` on the exact Mission Control
 * MCP server its launch was handed (`--mcp-config`, as the fake `claude` recorded it), started
 * from its own workspace so the call is signed as that session.
 */
async function scheduleNextIteration(daemon: DaemonHandle, session: { id: string; cwd: string }, delaySeconds: number): Promise<void> {
  type Launch = { argv: string[]; cwd: string };
  const find = () => recordsIn<Launch>(join(daemon.recordDir, "claude"))
    .findLast((record) => record.cwd === session.cwd && argvValue(record.argv, "--mcp-config") !== undefined);
  await expect.poll(() => find() !== undefined, { message: "the resident launched the fake claude" }).toBe(true);
  const raw = argvValue(find()!.argv, "--mcp-config")!;
  const config = JSON.parse(raw.trimStart().startsWith("{") ? raw : readFileSync(raw, "utf8")) as {
    mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
  };
  const descriptor = config.mcpServers["mission-control"]!;
  const client = new Client({ name: "e2e-resident-pacing", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: descriptor.command,
      args: descriptor.args,
      cwd: session.cwd,
      env: { ...(process.env as Record<string, string>), ...descriptor.env, MISSION_PORT: new URL(daemon.baseURL).port },
      stderr: "pipe",
    }));
    const result = await client.callTool({ name: "schedule_next_iteration", arguments: {
      callId: "resident-review-before", delaySeconds, reason: "Review cadence" } });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  } finally {
    await client.close();
  }
}

/**
 * A question that waits in its call: posted on the MCP review channel without `asyncCapable`,
 * the way an MCP child from an older build asks. `request_input` from the current child is
 * filed instead, and a filed question never holds a resident (`waitingOnOpenQuestion` exempts
 * it); only a review the agent waits inside, which `pendingReviews` counts, holds its loop.
 * While `attached`, the spec long-polls the answer as that child does, so the agent is inside
 * its call; a daemon restart drops the poll, as it drops the child's.
 */
async function askInCall(daemon: DaemonHandle, session: { id: string; cwd: string }, attached: boolean): Promise<void> {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({
      env: {}, sessionId: session.id, cwd: session.cwd, snoozable: true,
      ...requestInputReview({ question: "Continue resident triage?", options: [{ label: "Continue" }, { label: "Defer" }] }),
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const created = await res.json() as { id: string; wait: string };
  expect(created.wait).toBe("call");
  if (!attached) return;
  void (async () => {
    for (;;) {
      const waited = await fetch(`${daemon.baseURL}/mcp/reviews/${created.id}/wait`, { headers: { "x-harness-token": token } })
        .then(async (r) => r.ok ? await r.json() as { status: string } : null, () => null);
      if (!waited || waited.status !== "pending") return;
    }
  })();
}

for (const detached of [false, true]) for (const resolution of ["answer", "dismiss"] as const) test(`resident review ${resolution} ${detached ? "after restart" : "attached"} releases its hold and wakes again`, async ({ dashboard: page, daemon }) => {
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: "Review watcher" }, instructions: { markdown: "Triage the fixture inbox." }, execution: { model: "claude-fable-5" },
    loop: { enabled: true, delaySeconds: 30, minDelaySeconds: 1, iterationCap: 2 },
  } });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: null,
    requestId: `review-${resolution}` });
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");
  await surface(page, daemon, profile, "band");
  const [session] = await request<Array<{ id: string; cwd: string }>>(daemon, "/api/sessions", undefined, "GET");
  // The question holds the loop first, so the 2s pacing that follows cannot wake it meanwhile.
  await askInCall(daemon, session!, !detached);
  await expect.poll(async () => (await request<Array<{ pendingReviews: number }>>(daemon, "/api/sessions", undefined, "GET"))[0]?.pendingReviews,
    { timeout: 60_000 }).toBe(1);
  await scheduleNextIteration(daemon, session!, 2);
  if (detached) {
    await daemon.crash();
    await daemon.restart();
    // The original conversation must still hold its question after managed recovery.
    await expect.poll(async () => (await request<Array<{ id: string; pendingReviews: number }>>(
      daemon, "/api/sessions", undefined, "GET",
    )).find(candidate => candidate.id === session!.id)?.pendingReviews, { timeout: 60_000 }).toBe(1);
    await page.reload();
  }
  // Visit every resident surface while the real review is pending.
  await request(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.reload();
  for (const kind of ["page", "dock", "card", "band"] as const) {
    if (kind === "band") {
      await request(daemon, "/api/ui/config", { layout: "console" }, "PUT");
      await page.reload();
    }
    const host = await surface(page, daemon, profile, kind);
    const status = kind === "card" ? page.locator(".tile.is-resident").getByLabel("Resident loop status") : host.getByLabel("Resident loop status");
    await expect(status).toContainText("waiting on you");
    await expect(status).not.toContainText("next in");
    await capture(page, `review-${resolution}-${detached ? "detached" : "attached"}-${kind}-held`);
  }
  expect(live(daemon)?.loop_state).not.toBe("paused");
  expect(live(daemon)?.iteration).toBe(1);
  const detail = page.locator(".console-detail");
  await detail.getByRole("button", { name: /to review/ }).click();
  const modal = page.getByRole("dialog", { name: "Review request" });
  await expectContentClearsBorder(modal);
  if (resolution === "answer") {
    await modal.getByRole("radio", { name: /Continue/ }).check();
    await modal.getByRole("button", { name: "Submit", exact: true }).click();
  } else {
    await modal.getByRole("button", { name: "Dismiss", exact: true }).click();
  }
  // Requested 2s pacing must win over the 30s profile default; no Resume or Run now.
  await expect.poll(() => live(daemon)?.iteration, { timeout: 15_000 }).toBe(2);
  await expect(detail.getByLabel("Resident loop status")).not.toContainText("waiting on you");
  await expect(detail.getByRole("article", { name: "resident", exact: true })).toHaveCount(1);
  await capture(page, `review-${resolution}-${detached ? "detached" : "attached"}-woke`);
});

test("card: clicking the live loop status or the empty middle opens the session, the controls menu does not", async ({ daemon, dashboard: page }) => {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: "Card click" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
    workspace: { defaultRepoRoot: daemon.repo }, execution: { model: "claude-fable-5" },
    loop: { enabled: true, delaySeconds: 1, minDelaySeconds: 1, iterationCap: 1 },
  } });
  await request(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.reload();
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "card-click" });
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("paused");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const board = page.locator("main.board");
  const card = page.locator(".tile.is-resident");
  const status = card.getByLabel("Resident loop status");
  await expect(status).toContainText("Native backstop: unavailable");
  await expect(board).toHaveAttribute("data-focus", "none");

  await card.getByRole("button", { name: "Resident controls" }).click();
  await expect(page.getByRole("menu", { name: "Resident controls" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: "Resident controls" })).toHaveCount(0);
  await expect(board).toHaveAttribute("data-focus", "none");

  const conversation = page.getByRole("tab", { name: /Conversation$/ });
  const expectOpened = async () => {
    await expect(board).not.toHaveAttribute("data-focus", "none");
    await expect(page.locator("section.board-col.is-rail")).toBeVisible();
    await expect(conversation).toHaveAttribute("aria-selected", "true");
  };

  const statusBox = (await status.boundingBox())!;
  const menuBox = (await card.getByRole("button", { name: "Resident controls" }).boundingBox())!;
  expect(menuBox.x - (statusBox.x + statusBox.width), "the loop row leaves space between its status and menu").toBeGreaterThan(2);
  const gap = { x: (statusBox.x + statusBox.width + menuBox.x) / 2, y: menuBox.y + menuBox.height / 2 };
  expect(await page.evaluate(({ x, y }) => {
    const hit = document.elementFromPoint(x, y);
    return hit?.classList.contains("resident-card-loop") ?? false;
  }, gap), "the click lands on the row's empty space, not on its text or menu").toBe(true);
  await page.mouse.click(gap.x, gap.y);
  await expectOpened();
  await capture(page, "card-middle-opens-session");

  await page.getByRole("button", { name: "Back to the board" }).click();
  await expect(board).toHaveAttribute("data-focus", "none");

  await status.click();
  await expectOpened();
  await capture(page, "card-status-opens-session");
});
