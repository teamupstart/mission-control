import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { ReviewItem, Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: an operator who cannot decide a filed `request_plan_decisions` form yet
 * chooses "Remind me later", exactly as for a `request_input` question. The sheet offers when,
 * and no "meanwhile" choice: the plan
 * stays unapproved and its agent keeps holding, and the agent is told so once, as a message. The form leaves the
 * queue and the session's amber, waits in the inbox's Snoozed section and in the conversation,
 * keeps what was picked on it, comes back as a reminder through Answer now (the wake path the
 * daemon's clock takes), can be snoozed again with a new delay, and its answer reaches the agent
 * as the filed form's message.
 *
 * Real daemon, real routes, real SSE and the real built dashboard. The form is posted on the
 * exact channel the MCP tool uses, with the `asyncCapable` marker it sends; the agent is the
 * suite's fake, so no model tokens are spent.
 */

const EVIDENCE = artifactsDir("plan-form-remind-later");

async function capture(target: Locator | Page, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  // Best effort: a tooltip still showing must not fail the spec, but is said so the capture can be read.
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch((error: unknown) => {
    console.log(`capture ${name}: a tooltip was still visible (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`);
  });
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/plan-form-remind-later/${name}.png`);
}

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

const PLAN_TITLE = "Linter rollout plan";
const MEANWHILE = "do only read-only preparation and hold everything that depends on the plan";

function linterPlan(title = PLAN_TITLE): Record<string, unknown> {
  return {
    kind: "plan-decisions",
    title,
    body: "# Linter rollout\n\nAdd one linter to CI, then fix what it reports.",
    decisions: [
      {
        id: "linter", question: "Which linter?", options: [
          { id: "biome", label: "biome", detail: "lint + format in one fast binary" },
          { id: "eslint", label: "eslint", detail: "type-aware rules", recommended: true },
        ],
      },
      {
        id: "rollout", question: "How should it roll out?", options: [
          { id: "warn", label: "Warn first" },
          { id: "block", label: "Block CI at once" },
        ],
      },
    ],
  };
}

type Filed = { id: string; wait: "call" | "message"; receipt?: string };

/** File a plan the way the MCP `request_plan_decisions` tool does; `asyncCapable: false` is an older child's call-mode form. */
async function filePlan(daemon: DaemonHandle, cwd: string, body: Record<string, unknown>, asyncCapable = true): Promise<Filed> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, cwd, ...(asyncCapable ? { asyncCapable: true } : {}), ...body }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as Filed;
}

async function review(daemon: DaemonHandle, id: string): Promise<ReviewItem> {
  return (await api<ReviewItem[]>(daemon, "/api/reviews")).find((r) => r.id === id)!;
}

/** A dispatched plan task whose fake agent has finished its first turn and is idle. */
async function idleTask(daemon: DaemonHandle): Promise<{ task: Task; session: Session }> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Roll out a linter", intent: "roll out a linter",
    kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return { task, session };
}

/** Open the attention inbox from one pulse segment, retried as a whole across SSE re-renders. */
async function openInbox(page: Page, segment: "to answer" | "snoozed"): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const button = page.locator("button.pulse-seg", { hasText: segment });
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  return inbox;
}

/** The footer's left-to-right order and spacing, so the button sits exactly where a question's does. */
async function expectFooterOrder(footer: Locator): Promise<void> {
  const dismiss = (await footer.getByRole("button", { name: "Dismiss", exact: true }).boundingBox())!;
  const later = (await footer.getByRole("button", { name: "Remind me later…" }).boundingBox())!;
  const submit = (await footer.getByRole("button", { name: /^Submit/ }).boundingBox())!;
  // Beside Dismiss, the footer's 9px gap apart, on one line, with Submit keeping the far edge.
  expect(Math.round(later.x - (dismiss.x + dismiss.width))).toBe(9);
  expect(Math.abs((later.y + later.height / 2) - (dismiss.y + dismiss.height / 2))).toBeLessThan(1);
  expect(Math.abs((later.y + later.height / 2) - (submit.y + submit.height / 2))).toBeLessThan(1);
  expect(submit.x).toBeGreaterThan(later.x + later.width + 9);
}

test("Remind me later parks a filed plan unapproved, tells its agent it is not approved, and brings it back as a reminder", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const { session } = await idleTask(daemon);
  const filed = await filePlan(daemon, session.cwd!, linterPlan());
  expect(filed.wait).toBe("message");
  expect(filed.receipt).toContain("If the operator chooses Remind me later, the plan stays unapproved");

  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: session.name }).first().click();
  const detail = page.locator(".console-detail");
  const badge = detail.locator(".badge", { has: page.locator(".badge-dot") }).first();
  await expect(badge).toHaveText(/to review/);

  // The inbox card: Remind me later beside Dismiss, as on a question.
  const inbox = await openInbox(page, "to answer");
  const card = inbox.getByRole("region", { name: "Selected item" });
  await expect(card.locator(".review-wait")).toContainText("Waiting on your decisions");
  const footer = card.locator(".decisions-actions");
  await expect(footer.getByRole("button", { name: "Remind me later…" })).toBeVisible();
  await expectFooterOrder(footer);
  // A choice made before deferring stays in the draft.
  await card.getByRole("radio", { name: /eslint/ }).check();
  await footer.getByRole("button", { name: "Remind me later…" }).scrollIntoViewIfNeeded();
  await capture(inbox, "01-inbox-button", page);

  await footer.getByRole("button", { name: "Remind me later…" }).click();
  const sheet = inbox.getByRole("group", { name: "Remind me later" });
  await expect(sheet).toBeVisible();
  // When, and no meanwhile choice: a plan is held until it is approved.
  await expect(sheet.getByRole("radio")).toHaveCount(5);
  await expect(sheet.getByRole("radio", { name: /^Go with|best judgment|Hold work|Keep doing/ })).toHaveCount(0);
  await expect(sheet.locator(".snooze-sheet-note")).toHaveText(
    `Meanwhile, the agent should ${MEANWHILE}. It is told so, and that nothing is approved.`,
  );
  await sheet.getByRole("radio", { name: "2 hours" }).check();
  await capture(inbox, "02-inbox-sheet", page);
  await sheet.getByRole("button", { name: /^Remind me (at|tomorrow)/ }).click();

  // Parked: held, not approved, not answered.
  await expect.poll(async () => (await review(daemon, filed.id)).status).toBe("snoozed");
  const parked = await review(daemon, filed.id);
  expect(parked.snooze).toMatchObject({ mode: "hold", optionId: null, remindedAt: null });
  expect(parked.snooze!.instructed).toBeUndefined();
  expect(parked.snooze!.until - parked.snooze!.at).toBe(2 * 60 * 60_000);
  expect(parked.selections).toBeNull();
  await expect.poll(async () => {
    const s = (await api<Session[]>(daemon, "/api/sessions")).find((x) => x.id === session.id)!;
    return { pendingReviews: s.pendingReviews, snoozedPlanForms: s.snoozedPlanForms };
  }).toEqual({ pendingReviews: 0, snoozedPlanForms: 1 });

  // Off the queue, into the Snoozed section as a plan, counted apart.
  await expect(inbox.getByText("Nothing to answer")).toBeVisible();
  const snoozedRow = inbox.getByRole("listbox", { name: "Inbox items" })
    .getByRole("group", { name: "Snoozed" }).getByRole("option").filter({ hasText: PLAN_TITLE });
  await expect(snoozedRow).toHaveAttribute("aria-selected", "true");
  const row = inbox.getByRole("region", { name: "Selected item" }).getByRole("region", { name: `Snoozed: ${PLAN_TITLE}` });
  await expect(row.locator(".inbox-head-fact").first()).toHaveText("Snoozed plan");
  await expect(row).toContainText(`Meanwhile: ${MEANWHILE}`);
  await expect(row).toContainText(/back .* · in \dh/);
  await expect(page.locator("button.pulse-seg", { hasText: "to answer" })).toHaveCount(0);
  await expect(page.locator("button.pulse-seg", { hasText: "snoozed" }).locator(".pulse-n")).toHaveText("1");
  await capture(inbox, "03-inbox-snoozed", page);
  await page.keyboard.press("Escape");
  await expect(inbox).toBeHidden();

  // The session is no longer amber; the conversation shows the blue Snoozed entry, and the Plan
  // filed entry says how it stands, with no Open.
  await expect(badge).not.toHaveClass(/badge-attention/);
  // The agent's call returned at filing, so the receipt reached it as a message. The fake agent
  // replies with the prompt it received, so its reply is the delivered receipt, word for word.
  const receipt = detail.locator(".turn-assistant", { hasText: `[mission-control:remind-later review=${filed.id}]` });
  await expect(receipt).toHaveCount(1, { timeout: 30_000 });
  const told = await receipt.innerText();
  expect(told).toContain(`Your filed plan "${PLAN_TITLE}" (Mission Control review ${filed.id}) is not answered yet`);
  expect(told).toMatch(/Not approved: the operator chose "Remind me later" for this plan/);
  expect(told).toContain("a snooze is never approval");
  expect(told).toContain(`Meanwhile, the operator chose: ${MEANWHILE}.`);
  expect(told).toContain("Do not file this plan again and do not poll for it");
  expect(told).toContain("The answer arrives as a message in this conversation");
  // Mission Control's message, drawn as the Snoozed entry, never as a turn the operator typed.
  await expect(detail.locator(".turn-user", { hasText: "Not approved: the operator chose" })).toHaveCount(0);
  await expect(detail.getByRole("note", { name: `Snoozed: ${PLAN_TITLE}` })).toHaveCount(1);
  await expect(badge).not.toHaveClass(/badge-attention/);
  const snoozedEntry = detail.getByRole("note", { name: `Snoozed: ${PLAN_TITLE}` });
  await expect(snoozedEntry).toContainText(`meanwhile: ${MEANWHILE}`);
  await expect(snoozedEntry.getByRole("button", { name: "Answer now" })).toBeVisible();
  // The long meanwhile line wraps beside the clock, with Answer now on the same row at the right.
  const clock = (await snoozedEntry.locator(".review-snoozed-foot .clock-glyph").boundingBox())!;
  const line = (await snoozedEntry.locator(".review-snoozed-line").boundingBox())!;
  const answerNow = (await snoozedEntry.getByRole("button", { name: "Answer now" }).boundingBox())!;
  expect(line.x).toBeGreaterThan(clock.x + clock.width);
  expect(answerNow.x).toBeGreaterThanOrEqual(line.x + line.width);
  expect(clock.y).toBeGreaterThanOrEqual(line.y - 1);
  expect(clock.y + clock.height).toBeLessThanOrEqual(line.y + line.height + 1);
  // The line fills the row up to Answer now (the footer's 8px gap), rather than sharing it.
  expect(Math.round(answerNow.x - (line.x + line.width))).toBe(8);
  // Answer now keeps one line: as tall as the inbox's own Answer now, not squeezed to wrap.
  expect(answerNow.height).toBeLessThan(32);
  // The entry on its own, for a like-for-like look beside request_input's (`conversation-snoozed-entry`).
  await snoozedEntry.scrollIntoViewIfNeeded();
  await capture(snoozedEntry, "04b-snoozed-entry", page);
  const filedEntry = detail.getByRole("note", { name: `Plan filed: ${PLAN_TITLE}` });
  await expect(filedEntry).toContainText("Snoozed: it comes back to you later");
  await expect(filedEntry.getByRole("button", { name: "Open" })).toHaveCount(0);
  await capture(detail, "04-conversation-snoozed", page);

  // Answer now brings it back as a reminder, amber again, with the draft intact.
  const again = await openInbox(page, "snoozed");
  await again.getByRole("region", { name: `Snoozed: ${PLAN_TITLE}` }).getByRole("button", { name: "Answer now" }).click();
  const returned = again.getByRole("region", { name: "Selected item" });
  await expect(returned.locator(".kind-reminder")).toHaveText("reminder");
  await expect(returned.getByRole("note")).toContainText("You snoozed this at");
  await expect(returned.getByRole("note")).toContainText("The plan is still not approved.");
  await expect(returned.getByRole("radio", { name: /eslint/ })).toBeChecked();
  await expect(page.locator("button.pulse-seg", { hasText: "to answer" }).locator(".pulse-n")).toHaveText("1");
  await expect(page.locator("button.pulse-seg", { hasText: "snoozed" })).toHaveCount(0);
  await expect(badge).toHaveClass(/badge-attention/);
  await capture(again, "05-inbox-reminder", page);

  // A second snooze applies its own delay.
  await returned.getByRole("button", { name: "Remind me later…" }).click();
  const resheet = again.getByRole("group", { name: "Remind me later" });
  await resheet.getByRole("radio", { name: "15 minutes" }).check();
  await resheet.getByRole("button", { name: /^Remind me (at|tomorrow)/ }).click();
  await expect.poll(async () => {
    const r = await review(daemon, filed.id);
    return r.status === "snoozed" && r.snooze!.until - r.snooze!.at;
  }).toBe(15 * 60_000);
  await again.getByRole("region", { name: `Snoozed: ${PLAN_TITLE}` }).getByRole("button", { name: "Answer now" }).click();

  // The answer reaches the agent as the filed form's message.
  await again.getByRole("radio", { name: /Warn first/ }).check();
  await again.getByRole("button", { name: /^Submit/ }).click();
  await expect(again.getByText("Nothing to answer")).toBeVisible();
  await page.keyboard.press("Escape");
  const reply = detail.locator(".turn-assistant", { hasText: `answer to your filed plan ${filed.id}` });
  await expect(reply).toHaveCount(1, { timeout: 30_000 });
  const delivered = await reply.innerText();
  expect(delivered).toMatch(/Which linter\?\s+→ eslint/);
  expect(delivered).toMatch(/How should it roll out\?\s+→ Warn first/);
  expect(delivered).toContain("The gate is lifted for what was decided");
  await expect(filedEntry).toContainText("Answered");
  // Told once: the second snooze moved only the time.
  await expect(detail.locator(".turn-assistant", { hasText: "[mission-control:remind-later" })).toHaveCount(1);
  expect(await review(daemon, filed.id)).toMatchObject({ status: "answered", waitMode: "message" });
});

test("the review modal offers it on a filed plan, and never on a plan form waiting in its call", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  const { session } = await idleTask(daemon);
  const filed = await filePlan(daemon, session.cwd!, linterPlan());
  const blocking = await filePlan(daemon, session.cwd!, linterPlan("Blocking plan"), false);
  expect(filed.wait).toBe("message");
  expect(blocking.wait).toBe("call");

  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: session.name }).first().click();
  await page.locator(".console-detail").getByRole("button", { name: /to review/ }).click();
  const dialog = page.getByRole("dialog", { name: "Review request" });
  await expectContentClearsBorder(dialog);
  const filedCard = dialog.locator("section.review", { hasText: PLAN_TITLE });
  const blockingCard = dialog.locator("section.review", { hasText: "Blocking plan" });
  await expect(filedCard.getByRole("button", { name: "Dismiss", exact: true })).toBeVisible();
  // The filed plan has the button; the one waiting inside its call does not.
  await expect(filedCard.getByRole("button", { name: "Remind me later…" })).toBeVisible();
  await expect(blockingCard.getByRole("button", { name: "Dismiss", exact: true })).toBeVisible();
  await expect(blockingCard.getByRole("button", { name: /Remind me later/ })).toHaveCount(0);
  await expectFooterOrder(filedCard.locator(".decisions-actions"));
  await filedCard.getByRole("radio", { name: /biome/ }).check();
  await filedCard.getByRole("button", { name: "Remind me later…" }).click();
  const sheet = filedCard.getByRole("group", { name: "Remind me later" });
  await expect(sheet.locator(".snooze-sheet-note")).toContainText(MEANWHILE);
  await expectContentClearsBorder(dialog);
  await sheet.scrollIntoViewIfNeeded();
  await capture(dialog, "06-modal-sheet", page);
  // Back returns to the form with what was picked.
  await sheet.getByRole("button", { name: "Back" }).click();
  await expect(filedCard.getByRole("radio", { name: /biome/ })).toBeChecked();
  await filedCard.getByRole("button", { name: "Remind me later…" }).click();
  await sheet.getByRole("radio", { name: "1 day" }).check();
  await sheet.getByRole("button", { name: /^Remind me (at|tomorrow)/ }).click();
  await expect(filedCard).toHaveCount(0);
  await expect(blockingCard).toBeVisible();
  const parked = await review(daemon, filed.id);
  expect(parked).toMatchObject({ status: "snoozed", snooze: { mode: "hold" } });
  expect(parked.snooze!.until - parked.snooze!.at).toBe(24 * 60 * 60_000);
  expect((await review(daemon, blocking.id)).status).toBe("pending");
});
