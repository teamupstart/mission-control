import type { Page } from "@playwright/test";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { evidence, setUiConfig } from "../fixtures/copilot.ts";
import { expectDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";
import type { Session, Task } from "../../src/shared/types.ts";

// A session whose every turn the provider refuses as larger than the model's context window
// (docs/residents.md#when-a-launch-would-not-fit). The fake Claude Code carries 1,500 claude.ai
// connector tools its configuration marks always-load, so every request is about 1.36 million
// tokens against a 1,000,000 limit, and it refuses as the real CLI does: the first refusal says
// why, every later one says only "Prompt is too long". Mission Control explains each one in plain
// words on the Board card, beside the conversation's message box and in the inbox. No tokens are spent.

test.use({ daemonEnv: { MC_E2E_NATIVE_CONNECTOR_TOOLS: "1500", MC_E2E_NATIVE_CONNECTORS_ALWAYS_LOAD: "1" } });

const capture = evidence("prompt-too-long");
const TITLE = "Summarize the release notes";
// The figures the first refusal gave, and what Claude Code's own breakdown says is large, which
// Mission Control measures once after the first refusal and keeps for every later one.
const PLAIN = /^This turn stopped: the request was about 1,357,000 tokens against Sonnet 5\.5's limit of 1,000,000, and only about 7,000 of them are the conversation\. Its connectors' tool definitions take about 1,350,000 tokens: claude\.ai Datadog, claude\.ai Vercel and claude\.ai Slack are the largest\. Remove the servers it does not need from its harness's MCP configuration, or turn off alwaysLoad in those servers' own configuration so their tools load on demand, then start it again\.$/;

async function sessions(daemon: DaemonHandle): Promise<Session[]> {
  return (await fetch(`${daemon.baseURL}/api/sessions`)).json() as Promise<Session[]>;
}

async function refusedSession(page: Page, daemon: DaemonHandle): Promise<Session> {
  const created = await page.request.post(`${daemon.baseURL}/api/tasks`, { data: {
    repoRoot: daemon.repo, title: TITLE, intent: TITLE.toLowerCase(), kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = await created.json() as Task;
  let session!: Session;
  await expect.poll(async () => {
    session = (await sessions(daemon)).find((candidate) => candidate.task?.id === task.id)!;
    return session?.contextNotice?.message ?? null;
  }, { timeout: 60_000 }).toMatch(PLAIN);
  expect(session.contextNotice?.kind).toBe("turn_overflow");
  return session;
}

test("every turn refused as too long is explained in plain words on the card, in the conversation and in the inbox", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const first = await refusedSession(page, daemon);
  expect(first.contextNotice?.message).toMatch(PLAIN);

  // The Board card: a Did not fit line under the title, never the provider's bare words.
  await page.setViewportSize({ width: 1280, height: 800 });
  await setUiConfig(page, daemon, { layout: "board" });
  await page.reload();
  await expectDashboardReady(page);
  await expect(page.locator("main.board")).toBeVisible();
  const tile = page.locator(".tile").filter({ hasText: TITLE });
  const line = tile.locator(".tile-context");
  await expect(line.locator(".tile-context-kind")).toHaveText("Did not fit");
  await expect(line.locator(".tile-context-message")).toHaveText(PLAIN);
  // Clamped to three lines inside the card, with nothing spilling past its edges.
  const [card, box] = await Promise.all([tile.boundingBox(), line.boundingBox()]);
  if (!card || !box) throw new Error("the card was not laid out");
  expect(box.x).toBeGreaterThanOrEqual(card.x);
  expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width);
  const lineHeight = await line.locator(".tile-context-message").evaluate((node) => parseFloat(getComputedStyle(node).lineHeight));
  const messageBox = await line.locator(".tile-context-message").boundingBox();
  expect(messageBox!.height).toBeLessThanOrEqual(lineHeight * 3 + 1);
  await capture(tile, "01-board-card");

  // The conversation: the explanation beside the message box. A second turn is refused with only
  // "Prompt is too long", and it is explained the same way rather than left bare.
  await tile.locator(".tile-name").click();
  await expect(page.locator("textarea.transcript-input")).toBeVisible();
  const notice = page.getByRole("alert").filter({ hasText: "Did not fit" });
  await expect(notice).toContainText("This turn stopped: the request was about 1,357,000 tokens");
  const at = first.contextNotice!.at;
  const box2 = page.locator("textarea.transcript-input");
  await box2.fill("what do you mean?");
  await box2.press("Enter");
  await expect.poll(async () => (await sessions(daemon)).find((s) => s.id === first.id)?.contextNotice?.at ?? 0, { timeout: 30_000 }).toBeGreaterThan(at);
  const second = (await sessions(daemon)).find((s) => s.id === first.id)!;
  expect(second.contextNotice?.message).toMatch(PLAIN);
  // Each refused turn was delivered once and is over: nothing waits in the outbox to be sent again.
  expect(second.pendingTurns).toEqual([]);
  expect(second.state).toBe("idle");
  await expect(notice).toContainText("only about 7,000 of them are the conversation");
  await capture(page, "02-conversation-notice");

  // The inbox: one Did not fit row for the session, carrying the same explanation.
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await page.locator("button.pulse-seg", { hasText: "to answer" }).click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  // The subtitle enumerates the sections, so it names this one too.
  await expect(inbox).toContainText("stuck sessions, turns that did not fit, stuck finalizations");
  const row = inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option").filter({ hasText: "Its last turn did not fit the model's context window" });
  await expect(row).toHaveCount(1);
  await row.click();
  const pane = inbox.getByRole("region", { name: "Selected item" });
  await expect(pane.locator(".inbox-overflow .inbox-line")).toHaveText(PLAIN);
  await expect(pane.getByRole("button", { name: "Open session" })).toBeVisible();
  await capture(inbox, "03-inbox-row");
});

test("an ordinary resident whose first request would not fit does not start, and its Did not start tile says what is large and what to change", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const response = await fetch(`${daemon.baseURL}/api/residents/profiles/${encodeURIComponent("builtin:sidekick")}/launch`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ repoRoot: daemon.repo, requestId: "sidekick-too-long" }),
  });
  const body = await response.json() as { error?: string; run?: { launchError?: string | null } };
  const reason = body.error ?? body.run?.launchError ?? "";
  // Refused before a turn, whether the daemon answers before or after the task exists.
  // About 1,357,000: the start's own 1,357,000, plus Sidekick's opening message its first request carries.
  const REFUSED = /Sidekick did not start: its first request would not fit in the context window \(about 1,357,\d{3} tokens against Sonnet 5\.5's limit of 1,000,000\)\. Its connectors' tool definitions take about 1,350,000 tokens: claude\.ai Datadog, claude\.ai Vercel and claude\.ai Slack are the largest\. Under the Sidekick profile's MCP servers card, choose Pinned at launch and select only the servers it needs, or turn off alwaysLoad in those servers' own configuration so their tools load on demand, then launch it again\./;
  if (reason) expect(reason).toMatch(REFUSED);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const didNotStart = page.getByRole("button", { name: /1\s*did not start/ });
  await expect(didNotStart).toBeVisible({ timeout: 60_000 });
  await didNotStart.click();
  const failure = page.getByRole("list", { name: "Did not start" }).getByRole("listitem").filter({ hasText: "Sidekick" });
  // The whole reason, the fix at its end included.
  await expect(failure).toContainText(REFUSED);
  await expect(failure).toContainText("then launch it again.");
  await expect(failure).not.toContainText("Prompt is too long");
  // The rail clamps a reason to four lines; its tooltip holds the whole one, fix included.
  await expect(failure.locator(".lf-reason")).toHaveAccessibleDescription(/then launch it again\.$/);
  await failure.locator(".lf-reason").hover();
  await expect(page.locator(".tooltip")).toContainText("then launch it again.");
  // It never ran a turn: no session of Sidekick's is live.
  expect((await sessions(daemon)).filter((session) => session.name.includes("Sidekick") && session.state !== "exited")).toEqual([]);
  await capture(failure, "04-sidekick-did-not-start");
});

// A resident whose start measured as fitting, because its connectors had not connected yet when it
// was measured, and whose turns are then refused: its status on the Residents page carries the
// same plain explanation as its card, under the status line.
test.describe("a resident whose turn is refused after it started", () => {
  test.use({ daemonEnv: { MC_E2E_NATIVE_CONNECTOR_TOOLS: "1500", MC_E2E_NATIVE_CONNECTORS_ALWAYS_LOAD: "1", MC_E2E_CONTEXT_USAGE_MISSES_CONNECTORS: "1" } });

  test("its Residents page status shows the plain explanation under the live run's status line", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    const response = await fetch(`${daemon.baseURL}/api/residents/profiles/${encodeURIComponent("builtin:sidekick")}/launch`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoRoot: daemon.repo, requestId: "sidekick-refused-turn" }),
    });
    expect(response.ok, await response.clone().text()).toBe(true);
    let session: Session | undefined;
    await expect.poll(async () => {
      session = (await sessions(daemon)).find((candidate) => candidate.task?.kind === "resident" && candidate.contextNotice?.kind === "turn_overflow");
      return session?.contextNotice?.message ?? null;
    }, { timeout: 60_000 }).toMatch(/^This turn stopped: the request was about 1,357,000 tokens/);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${daemon.baseURL}/#/residents`);
    await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button").filter({ hasText: "Sidekick" }).first().click();
    const live = page.getByRole("region", { name: "Live run of Sidekick" });
    const status = live.getByLabel("Resident loop status");
    await expect(status).toBeVisible();
    const notice = live.getByRole("alert");
    await expect(notice).toContainText("Did not fit");
    await expect(notice).toContainText(session!.contextNotice!.message);
    await expect(notice).toContainText("then launch it again.");
    // A line of its own under the status line, inside the run's band.
    const [band, line, box] = await Promise.all([live.boundingBox(), status.boundingBox(), notice.boundingBox()]);
    if (!band || !line || !box) throw new Error("the live run was not laid out");
    expect(box.y).toBeGreaterThanOrEqual(line.y + line.height);
    expect(box.x + box.width).toBeLessThanOrEqual(band.x + band.width);
    await capture(live, "05-resident-status");
  });
});
