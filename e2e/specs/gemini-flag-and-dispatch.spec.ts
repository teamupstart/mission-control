import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Session, Task } from "../../src/shared/types.ts";
import { test, expect } from "../fixtures/test.ts";
import { recordsIn } from "../fixtures/records.ts";
import { openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";

/**
 * The `gemini-integration` preview flag, and a Gemini dispatch once it is on.
 *
 * Gemini sessions run on the Antigravity CLI (`agy acp`), the suite's `fake-agy.mjs`: no model
 * tokens, no Google API, and nothing read from or written to the operator's `~/.gemini`.
 */

test.use({
  daemonEnv: {
    MISSION_POLL_MS: "100",
    MISSION_DISPATCH_HOOK_READY_MS: "50",
    MISSION_DISPATCH_SETTLE_MS: "0",
  },
});

const FLAG = "Gemini via Antigravity CLI";
const EVIDENCE = artifactsDir("gemini-flag-and-dispatch");

async function shoot(window: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await window.mouse.move(0, 0);
  await window.screenshot({ path: join(EVIDENCE, `${name}.png`) });
}
const geminiFlagToggle = (window: Page) => window.getByRole("button", { name: new RegExp(`^${FLAG}:`) });

test("the Gemini flag defaults off, propagates live across windows, and gates Harnesses, Setup, and task creation", async ({
  dashboard: page,
  context,
  daemon,
}) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/harnesses`);
  let peerNavigations = 0;
  peer.on("framenavigated", (frame) => {
    if (frame === peer.mainFrame()) peerNavigations++;
  });

  // 1. Default off: toggle is off, Harnesses omits Gemini, Setup omits agy, task creation returns 400.
  await expect(page.getByText(FLAG, { exact: true })).toBeVisible();
  await expect(geminiFlagToggle(page)).toHaveAttribute("aria-pressed", "false");
  await expect(peer.locator('[data-anchor="harnesses/gemini"]')).toHaveCount(0);
  await expect(peer.getByText(/Gemini/)).toHaveCount(0);

  const setupOff = (await (await fetch(`${daemon.baseURL}/api/setup/checks`)).json()) as {
    rows: Array<{ rowId: { source: string; id: string } }>;
  };
  for (const id of ["agy-cli", "agy-auth", "gemini-cli"]) {
    expect(setupOff.rows.some((row) => row.rowId.source === "dependency" && row.rowId.id === id), id).toBe(false);
  }

  const createTask = (title: string) =>
    fetch(`${daemon.baseURL}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, intent: "Summarize README.md", repoRoot: daemon.repo, agent: "gemini", backlog: true, workflowId: null }),
    });
  expect((await createTask("Flagged off Gemini task")).status).toBe(400);

  // 2. Toggle on in Window A -> Window B reveals the Gemini (Antigravity) card live, without reload.
  const liveCatalog = peer.waitForResponse(async (response) =>
    response.url().endsWith("/api/harnesses/models") && response.ok() &&
    (await response.json()).gemini.source === "live",
  );
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName(`${FLAG}: on`);

  const geminiCard = peer.locator('[data-anchor="harnesses/gemini"]');
  await expect(geminiCard).toBeVisible();
  await liveCatalog;
  await expect(geminiCard.getByText("Gemini (Antigravity)", { exact: true })).toBeVisible();
  await expect(geminiCard.locator(".harness-card-note")).toContainText("questions answered from the card");
  await expect(geminiCard.locator(".harness-card-note")).not.toContainText("Continue in terminal");
  const model = geminiCard.getByRole("combobox", { name: "Default model for dispatched Gemini (Antigravity) sessions" });
  await expect(model).toBeVisible();
  // agy's own model ids, not the Gemini CLI's.
  await expect(model.locator('option[value="gemini-4-neon-high"]')).toHaveCount(1);
  await expect(model.locator('option[value="gemini-2.5-pro"]')).toHaveCount(0);
  await expect(
    geminiCard.getByRole("combobox", { name: "Default effort for dispatched Gemini (Antigravity) sessions" }),
  ).toHaveCount(0);
  // agy acp is Gemini's only runtime, so its card offers no runtime choice; Codex still has one.
  await expect(
    geminiCard.getByRole("combobox", { name: "Session runtime for dispatched Gemini (Antigravity) sessions" }),
  ).toHaveCount(0);
  await expect(
    peer.locator('[data-anchor="harnesses/codex"]').getByRole("combobox", { name: "Session runtime for dispatched Codex sessions" }),
  ).toBeVisible();

  await geminiCard.scrollIntoViewIfNeeded();
  await shoot(peer, "gemini-runtime-note");

  // The auto-mode row names Gemini, and says its posture goes through the driver alone: there is
  // no terminal dispatch for a harness that runs only on agy acp. Codex keeps its terminal clause.
  const autoRow = peer.locator('[data-anchor="harnesses/auto-mode"]');
  await expect(autoRow).toContainText(
    "For Gemini (Antigravity), embedded dispatches apply that posture through the driver.",
  );
  await expect(autoRow).not.toContainText(/For Gemini \(Antigravity\)[^.]*terminal dispatches/);
  await expect(autoRow).toContainText(
    "For Codex, embedded dispatches apply that posture through the driver; terminal dispatches use the harness's own launch treatment instead.",
  );
  expect(peerNavigations, "Harnesses updated live without navigating").toBe(0);
  await autoRow.scrollIntoViewIfNeeded();
  await shoot(peer, "harnesses-auto-mode");

  // 3. Setup exposes the Antigravity CLI row, satisfied by fake-agy.
  await peer.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(peer, "agents");
  const agyRow = setupRow(peer, "dependency-agy-cli");
  await expect(agyRow).toBeVisible();
  await expect(agyRow.getByText("Antigravity CLI", { exact: true })).toBeVisible();
  await expect(agyRow.getByRole("img", { name: "Ready" })).toBeVisible();

  // 4. Toggle back off -> Gemini disappears from Harnesses and task creation is refused again.
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName(`${FLAG}: off`);
  await peer.goto(`${daemon.baseURL}/#/settings/harnesses`);
  await expect(peer.locator('[data-anchor="harnesses/gemini"]')).toHaveCount(0);
  expect((await createTask("Flagged off again")).status).toBe(400);
});

test("a Gemini dispatch runs on agy acp even with a terminal runtime saved, and reads its transcript", async ({
  dashboard: page,
  daemon,
}) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName(`${FLAG}: on`);

  // A `terminal` runtime saved for Gemini (as an older build could) is resolved to the SDK
  // runtime at launch: agy acp is the only engine a Gemini session has.
  const saved = await page.request.put(`${daemon.baseURL}/api/harnesses/config`, { data: { sessionRuntime: { gemini: "terminal" } } });
  expect(saved.ok(), await saved.text()).toBe(true);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption("gemini");
  await expect(dialog.getByLabel("Agent").locator('option[value="gemini"]')).toHaveText("Gemini (Antigravity)");
  await dialog.getByPlaceholder("What should this agent do?").fill("summarize the health module");
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await expectContentClearsBorder(dialog);

  const created = page.waitForResponse(
    (response) => response.url().endsWith("/api/tasks") && response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const response = await created;
  expect(response.ok()).toBe(true);
  const task = (await response.json()) as Task;
  expect(task.agent).toBe("gemini");
  await expect(dialog).toBeHidden();

  const getTask = async (): Promise<Task | undefined> =>
    ((await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[]).find((row) => row.id === task.id);
  await expect.poll(async () => (await getTask())?.status, { timeout: 30_000 }).toBe("running");
  const running = (await getTask())!;
  const getSession = async (): Promise<Session | undefined> =>
    ((await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Session[]).find((s) => s.id === running.sessionId);
  await expect.poll(async () => (await getSession())?.agentSessionId ?? null, { timeout: 30_000 }).toBeTruthy();
  const session = (await getSession())!;
  expect(session.runtime).toBe("sdk");

  // One `agy acp --disable-telemetry` process, and no terminal pane or hook bridge.
  const launches = recordsIn<{ argv: string[] }>(join(daemon.recordDir, "agy"), () => true).filter((r) => r.argv[0] === "acp");
  expect(launches).toHaveLength(1);
  expect(launches[0]!.argv).toContain("--disable-telemetry");
  expect(existsSync(join(daemon.home, "terminal-boundary.json"))).toBe(false);

  // agy keeps the conversation in its own store under the daemon's home, where the dashboard
  // reads it back.
  const transcript = join(daemon.home, ".gemini", "antigravity-cli", "brain", session.agentSessionId!, ".system_generated", "logs", "transcript.jsonl");
  await expect.poll(() => existsSync(transcript) && readFileSync(transcript, "utf8").includes("agy answered")).toBe(true);

  const row = page
    .getByRole("navigation", { name: "Sessions" })
    .locator("button.rail-row", { hasText: running.title });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator(".console-detail").getByText("agy answered: summarize the health module")).toBeVisible();
  await shoot(page, "dispatched-on-agy");
});
