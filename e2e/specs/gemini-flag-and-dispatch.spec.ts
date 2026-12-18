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
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName(`${FLAG}: on`);

  const geminiCard = peer.locator('[data-anchor="harnesses/gemini"]');
  await expect(geminiCard).toBeVisible();
  await expect(geminiCard.getByText("Gemini (Antigravity)", { exact: true })).toBeVisible();
  await expect(geminiCard.locator(".harness-card-note")).toContainText("questions answered from the card");
  await expect(geminiCard.locator(".harness-card-note")).not.toContainText("Continue in terminal");
  const model = geminiCard.getByRole("combobox", { name: "Default model for dispatched Gemini (Antigravity) sessions" });
  await expect(model).toBeVisible();
  // The installed model list collapses agy's effort-suffixed rows into one base model per
  // family, leaving effort to the separate Effort picker.
  await expect(model.locator('option[value="gemini-4-neon"]')).toHaveCount(1);
  await expect(model.locator('option[value="gemini-4-neon"]')).toHaveText("Gemini 4 Neon");
  await expect(model.locator('option[value="gemini-4-carbon"]')).toHaveCount(1);
  await expect(model.locator('option[value="gemini-4-neon-high"]')).toHaveCount(0);
  await expect(model.locator('option[value="gemini-4-neon-medium"]')).toHaveCount(0);
  await expect(model.locator('option[value="gemini-4-carbon-medium"]')).toHaveCount(0);
  await expect(model.locator('option[value="gemini-2.5-pro"]')).toHaveCount(0);
  const effort = geminiCard.getByRole("combobox", { name: "Default effort for dispatched Gemini (Antigravity) sessions" });
  await expect(effort).toBeVisible();
  await expect(effort.locator('option[value="high"]')).toHaveCount(1);
  await model.selectOption("gemini-4-neon");
  await expect(effort.locator('option[value="xhigh"]')).toHaveCount(1);
  await model.selectOption("gemini-4-carbon");
  await expect(effort.locator('option[value="xhigh"]')).toHaveCount(0);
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

  // The account reading is visible even before dispatch, then retired live with the preview.
  const spend = page.getByRole("button", { name: /^Spend -/ });
  await spend.click();
  const weekly = page.getByRole("dialog", { name: "Spend today" }).getByText(/Gemini Models · weekly/);
  await expect(weekly).toBeVisible();
  await page.keyboard.press("Escape");
  // 4. Toggle back off -> Gemini disappears from Harnesses and task creation is refused again.
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName(`${FLAG}: off`);
  await expect(spend).toHaveCount(0);
  await peer.goto(`${daemon.baseURL}/#/settings/harnesses`);
  await expect(peer.locator('[data-anchor="harnesses/gemini"]')).toHaveCount(0);
  expect((await createTask("Flagged off again")).status).toBe(400);
});

test("Gemini Dispatch with Default effort launches Neon at saved xhigh and Carbon at its own medium", async ({ dashboard: page, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName(`${FLAG}: on`);

  // A legacy effort-suffixed Gemini default normalizes to its base model while keeping the
  // explicit effort separate, so Dispatch shows "Default - Gemini 4 Neon" beside "Default - xhigh".
  const saved = await page.request.put(`${daemon.baseURL}/api/harnesses/config`, {
    data: {
      defaultModel: { gemini: "gemini-4-neon-high" },
      defaultEffort: { gemini: "xhigh" },
      kindDefaults: { ship: { agent: null, model: null, effort: null } },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  expect(await saved.json()).toMatchObject({
    defaultModel: { gemini: "gemini-4-neon" },
    defaultEffort: { gemini: "xhigh" },
    kindDefaults: { ship: { effort: null } },
  });

  await page.goto(`${daemon.baseURL}/#/fleet`);
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  const model = dialog.getByRole("combobox", { name: /^Model/ });
  const effort = dialog.getByRole("combobox", { name: /^Effort for dispatched Gemini/ });
  const selectedDefaultModel = model.locator('option[value=""]:checked');
  const selectedDefault = effort.locator('option[value=""]:checked');
  const neon = "gemini-4-neon";
  for (const [modelId, expected] of [[neon, "xhigh"], ["gemini-4-carbon", "medium"]] as const) {
    await page.getByRole("button", { name: "Dispatch" }).click();
    await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
    await page.keyboard.press("Escape");
    await dialog.getByLabel("Kind").selectOption("ship");
    await dialog.getByLabel("Agent").selectOption("gemini");
    await expect(selectedDefaultModel).toHaveText("Default - Gemini 4 Neon");
    await expect(model.locator("option", { hasText: /\((Low|Medium|High|XHigh|Max)\)/i })).toHaveCount(0);
    if (modelId === neon) await shoot(page, "default-normalized-crew");
    await dialog.getByPlaceholder("What should this agent do?").fill(`AGY_EFFORT check ${modelId}`);
    await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
    // Keep Effort on Default while switching from a compatible model to an incompatible one.
    await model.selectOption(neon);
    await expect(selectedDefault).toHaveText("Default - xhigh");
    if (modelId !== neon) {
      await model.selectOption(modelId);
      await expect(selectedDefault).toHaveText("Default - whatever the harness is set to");
    }
    await expectContentClearsBorder(dialog);
    await shoot(page, `default-choice-${modelId}`);

    const created = page.waitForResponse(r => r.url().endsWith("/api/tasks") && r.request().method() === "POST");
    await dialog.getByRole("button", { name: "Dispatch now" }).click();
    const response = await created;
    expect(response.ok(), await response.text()).toBe(true);
    const task = (await response.json()) as Task;
    await expect(dialog).toBeHidden();
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
    const reply = page.locator(".console-detail").getByText(`agy effort: ${expected} on ${modelId}`, { exact: true });
    await expect(reply.first()).toBeVisible();
    await shoot(page, `default-first-prompt-${modelId}`);
  }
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
  // reads the untruncated `transcript_full.jsonl` back.
  const transcript = join(daemon.home, ".gemini", "antigravity-cli", "brain", session.agentSessionId!, ".system_generated", "logs", "transcript_full.jsonl");
  await expect.poll(() => existsSync(transcript) && readFileSync(transcript, "utf8").includes("agy answered")).toBe(true);

  const row = page
    .getByRole("navigation", { name: "Sessions" })
    .locator("button.rail-row", { hasText: running.title });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator(".console-detail").getByText("agy answered: summarize the health module")).toBeVisible();
  await shoot(page, "dispatched-on-agy");
});

test("a Gemini dispatch with a >4 KiB composed prompt hides injected instructions and renders untruncated history from transcript_full.jsonl", async ({
  dashboard: page,
  daemon,
}) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName(`${FLAG}: on`);

  // Long enough that, together with the ship task contract and execution authorization sections,
  // agy's compact `transcript.jsonl` middle-truncates step 0 with `<truncated N bytes>`, matching
  // the real-world failure mode.
  const humanRequest = [
    "Investigate truncated Gemini task context and verify the conversation shows only my typed request.",
    ...Array.from({ length: 24 }, (_, idx) => `Requirement ${idx + 1}: preserve every user detail and keep injected platform contracts hidden.`),
  ].join("\n");

  const created = await page.request.post(`${daemon.baseURL}/api/tasks`, {
    data: {
      title: "Gemini launch presentation over 4 KiB",
      intent: humanRequest,
      repoRoot: daemon.repo,
      agent: "gemini",
      kind: "ship",
      workflowId: null,
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()) as Task;

  const getTask = async (): Promise<Task | undefined> =>
    ((await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[]).find((row) => row.id === task.id);
  await expect.poll(async () => (await getTask())?.status, { timeout: 30_000 }).toBe("running");
  const running = (await getTask())!;
  const getSession = async (): Promise<Session | undefined> =>
    ((await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Session[]).find((s) => s.id === running.sessionId);
  await expect.poll(async () => (await getSession())?.agentSessionId ?? null, { timeout: 30_000 }).toBeTruthy();
  const session = (await getSession())!;

  const logsDir = join(daemon.home, ".gemini", "antigravity-cli", "brain", session.agentSessionId!, ".system_generated", "logs");
  const compactPath = join(logsDir, "transcript.jsonl");
  const fullPath = join(logsDir, "transcript_full.jsonl");
  await expect.poll(() => existsSync(compactPath) && existsSync(fullPath) && readFileSync(fullPath, "utf8").includes("agy answered")).toBe(true);

  // Confirm the fixture genuinely reproduced agy's compact truncation on disk while keeping the
  // full prompt untruncated in `transcript_full.jsonl` (proving the agent received it whole).
  const compactText = readFileSync(compactPath, "utf8");
  const fullText = readFileSync(fullPath, "utf8");
  expect(compactText).toContain("<truncated ");
  expect(compactText).toContain('"truncated_fields":["content"]');
  expect(fullText).not.toContain("<truncated ");
  expect(fullText).toContain("## Mission Control execution authorization");
  expect(fullText).toContain("## Ship task completion handoff");

  await page.goto(`${daemon.baseURL}/#/fleet`);
  const row = page
    .getByRole("navigation", { name: "Sessions" })
    .locator("button.rail-row", { hasText: running.title });
  await expect(row).toBeVisible();
  await row.click();

  const detail = page.locator(".console-detail");
  const log = detail.locator(".transcript-log");
  const yourTurns = log.locator('article[aria-label="you"]');
  await expect(yourTurns).toHaveCount(1);
  // 1. Only the operator's own typed request renders in the user turn - no injected sections and
  //    no `<truncated N bytes>` marker anywhere in the rendered conversation.
  await expect(yourTurns.first().locator(".turn-text")).toHaveText(humanRequest);
  await expect(detail).not.toContainText("<truncated ");

  // 2. Find-in-conversation under "You" cannot reach the hidden platform contract or truncation
  //    marker, while still finding the operator's request.
  await detail.locator(".detail-body").focus();
  await page.keyboard.press("Meta+f");
  const box = detail.getByRole("searchbox", { name: "Find in conversation" });
  const results = detail.getByRole("complementary", { name: "Search results" });
  await box.fill("Mission Control execution authorization");
  await results.getByRole("button", { name: "You", exact: true }).click();
  await expect(results).toContainText("Nothing matches");
  await box.fill("Requirement 24:");
  await expect(results).not.toContainText("Nothing matches");
  await box.press("Escape");
  await expect(box).toHaveCount(0);

  // 3. The Yours rail indexes only the human request, not the platform contract.
  const rail = detail.getByRole("region", { name: "Conversation rail" });
  await rail.getByRole("tab", { name: "Yours" }).click();
  await expect(rail).not.toContainText("Mission Control execution authorization");
  await expect(rail).not.toContainText("<truncated ");
  await expect(rail.getByRole("button", { name: /Investigate truncated Gemini task context/ })).toBeVisible();

  await shoot(page, "gemini-long-launch-projected");

  // 4. A >4 KiB follow-up message (which agy also truncates in `transcript.jsonl`) and its >4 KiB
  //    assistant reply both render intact without `<truncated N bytes>`.
  const followUpMarker = "FOLLOW_UP_MIDDLE_SENTINEL_UNCLIPPED";
  const longFollowUp = `${"Alpha context line. ".repeat(140)}\n${followUpMarker}\n${"Omega context line. ".repeat(140)}`;
  const sendRes = await page.request.post(`${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/send`, {
    data: { text: longFollowUp },
  });
  expect(sendRes.ok(), await sendRes.text()).toBe(true);
  await expect(yourTurns).toHaveCount(2, { timeout: 30_000 });
  const followUpTurn = yourTurns.nth(1).locator(".turn-text");
  await expect(followUpTurn).toContainText(followUpMarker);
  await expect(detail).not.toContainText("<truncated ");
  await followUpTurn.scrollIntoViewIfNeeded();
  await shoot(page, "gemini-long-followup-untruncated");
});
