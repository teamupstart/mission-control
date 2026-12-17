import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { CONDUCTOR_INTEGRATION_ENABLED } from "../../src/shared/conductor-integration.ts";
import { writeConductorProjects } from "../fixtures/conductor.ts";
import { expectDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { dispatchedSdkHookIdentity } from "../fixtures/sdk-hook-identity.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * What is at stake: every row in the attention inbox can be dismissed, and a dismissed row does
 * not pop back up - not on the next frame, not after a reload, not in another window - even
 * though what it reports has not been resolved.
 *
 * The defect was the Pipeline lifecycle row. It offered "Open Pipeline" and nothing else, so an
 * operator who had read it, and could do nothing about it from here, met it again on every open
 * of the inbox and the `to answer` figure never went down.
 *
 * Everything here is real: a real daemon, the real conductor readiness gate holding a real
 * Pipeline commission, a real dispatched SDK session parked by the real Notification hook, the
 * real dismissal route and its SSE frame, and the real fold rendered in a browser. The only
 * stand-in is the model.
 */

const EVIDENCE = artifactsDir("attention-inbox-dismiss");

async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  // Off every control first: `Tooltip` portals a bubble under a resting pointer.
  await page.mouse.move(0, 0);
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/attention-inbox-dismiss/${name}.png`);
}

async function request(daemon: DaemonHandle, path: string, method = "GET", body?: unknown): Promise<Response> {
  return fetch(`${daemon.baseURL}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** A pulse segment's figure, or 0 when the segment is hidden because it is at zero. */
async function pulseCount(page: Page, label: string): Promise<number> {
  const seg = page.locator(".pulse-seg", { hasText: label });
  if ((await seg.count()) === 0) return 0;
  return Number(await seg.locator(".pulse-n").innerText());
}

/** The `to answer` figure as the topbar draws it: the number, or no segment at all at zero. */
async function expectToAnswer(page: Page, n: number): Promise<void> {
  const seg = page.locator("button.pulse-seg", { hasText: "to answer" });
  if (n === 0) await expect(seg).toHaveCount(0);
  else await expect(seg.locator(".pulse-n")).toHaveText(String(n));
}

/**
 * Open the inbox from `to answer`. Retried as a whole for the reason `attention-pills-agree`
 * gives: an SSE frame re-renders the pulse and REPLACES the segment's node, so a click resolved
 * against the old one can miss.
 */
async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

/** A conductor whose readiness check stays blocked: the row reports a problem nobody fixes. */
const BLOCKED_PIPELINE_ENV = {
  MC_E2E_CONDUCTOR_ENGINEER_MODE: "supported",
  MC_E2E_CONDUCTOR_READINESS: "blocked-until-marker",
  MISSION_PIPELINE_TICK_MS: "500",
};

/**
 * Enable the conductor for this daemon's repository and dispatch a Pipeline task, whose launch
 * the readiness gate blocks - so the inbox holds one Pipeline lifecycle row. Returns its
 * commission id.
 */
async function blockAPipelineLaunch(dashboard: Page, daemon: DaemonHandle): Promise<string> {
  writeConductorProjects(daemon.home, [{ name: "demo-repo", path: daemon.repo }]);
  const configured = await request(daemon, "/api/pipelines/config", "PUT", {
    enabled: true,
    launchRuntime: "agent-sdk",
    foremanMechanicalTriage: false,
    repos: [{ provider: "ai-conductor", repoRoot: daemon.repo, enabled: true }],
  });
  expect(configured.ok, await configured.text()).toBe(true);
  await dashboard.reload();
  await expectDashboardReady(dashboard);

  await dashboard.getByRole("button", { name: "Dispatch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dialog.getByRole("combobox", { name: "Kind", exact: true }).selectOption("pipeline");
  await dialog.getByRole("combobox", { name: "Agent", exact: true }).selectOption("codex");
  await dialog.getByPlaceholder("What should this agent do?").fill("Prove the inbox can let go");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();

  let commissionId: string | null = null;
  await expect.poll(async () => {
    const tasks = await (await request(daemon, "/api/tasks")).json() as Array<{
      kind: string;
      pipelineCommissionId: string | null;
    }>;
    commissionId = tasks.find((task) => task.kind === "pipeline")?.pipelineCommissionId ?? null;
    return commissionId;
  }).toEqual(expect.any(String));
  return commissionId!;
}

/**
 * Post the Notification hook a real Claude install posts when it parks on a permission prompt,
 * for this daemon's one dispatched SDK session. A second call with a different message is the
 * same session now waiting on something else.
 */
async function notify(daemon: DaemonHandle, message: string): Promise<void> {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const hook = await fetch(`${daemon.baseURL}/hooks/Notification`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({
      agent: "claude",
      ...await dispatchedSdkHookIdentity(daemon),
      env: {},
      message,
    }),
  });
  expect(hook.status, "the daemon accepted the hook").toBe(204);
}

/**
 * How many reads of the stored dismissals the page has in flight, so a held answer is released
 * only once nothing else is on its way to repair what it might break.
 */
function trackDismissalReads(page: Page): () => number {
  let inFlight = 0;
  const isRead = (request: { method(): string; url(): string }) =>
    request.method() === "GET" && new URL(request.url()).pathname === "/api/attention/dismissals";
  page.on("request", (request) => { if (isRead(request)) inFlight++; });
  page.on("requestfinished", (request) => { if (isRead(request)) inFlight--; });
  page.on("requestfailed", (request) => { if (isRead(request)) inFlight--; });
  return () => inFlight;
}

/**
 * `holds` must be true on ten consecutive reads a tenth of a second apart. A dismissed row that
 * comes back does so within a frame of the answer that brings it, so a second of steady reads is
 * the honest form of "and it stayed that way".
 */
async function holdsSteady(holds: () => Promise<boolean>, message: string): Promise<void> {
  let steady = 0;
  await expect.poll(async () => {
    steady = (await holds()) ? steady + 1 : 0;
    return steady;
  }, { intervals: [100], timeout: 10_000, message }).toBeGreaterThanOrEqual(10);
}

/** Dispatch the one session these tests use, "Check the Linter Config", and wait for its card. */
async function dispatchASession(dashboard: Page, daemon: DaemonHandle): Promise<void> {
  await dashboard.getByRole("button", { name: "Dispatch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("check the linter config");
  await dialog
    .locator("select")
    .filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  // Dispatch closes once the task exists, which waits on its worktree: under a loaded parallel
  // run that took longer than the default 20 seconds, so it gets the budget other launch waits do.
  await expect(dialog).toBeHidden({ timeout: 60_000 });
  await expect(
    dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: "Check the Linter Config" }),
  ).toBeVisible();
}

/** The checkout of this daemon's one dispatched SDK session, which a question is bound to. */
async function dispatchedCheckout(daemon: DaemonHandle): Promise<string> {
  let cwd: string | null = null;
  await expect.poll(async () => {
    const sessions = await (await request(daemon, "/api/sessions")).json() as {
      runtime: string;
      cwd: string | null;
    }[];
    cwd = sessions.find((session) => session.runtime === "sdk")?.cwd ?? null;
    return cwd;
  }, { message: "the dispatched session has a checkout to bind questions to" }).toBeTruthy();
  return cwd!;
}

/**
 * Raise `titles.length` open questions on that session the way the agent's MCP child does -
 * `POST /mcp/reviews`, bound by checkout - `inFlight` at a time. Returns their review ids.
 */
async function askQuestions(
  daemon: DaemonHandle,
  cwd: string,
  titles: readonly string[],
  inFlight = 1,
): Promise<string[]> {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const ids: string[] = Array.from({ length: titles.length }, () => "");
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < titles.length) {
      const index = next++;
      const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-harness-token": token },
        body: JSON.stringify({ env: {}, cwd, kind: "input", title: titles[index], body: titles[index] }),
      });
      expect(res.status, `the review channel accepted question ${index}`).toBe(200);
      ids[index] = ((await res.json()) as { id: string }).id;
    }
  };
  await Promise.all(Array.from({ length: Math.min(inFlight, titles.length) }, worker));
  return ids;
}

/** How many actionable pending reviews and open questions the dispatched session reports. */
async function sessionAskCounts(daemon: DaemonHandle): Promise<{ pendingReviews: number; openQuestions: number }> {
  const sessions = await (await request(daemon, "/api/sessions")).json() as {
    runtime: string;
    pendingReviews: number;
    openQuestions: number;
  }[];
  const session = sessions.find((s) => s.runtime === "sdk");
  return session ? { pendingReviews: session.pendingReviews, openQuestions: session.openQuestions } : { pendingReviews: -1, openQuestions: -1 };
}

/** Pending review ids still unanswered on the daemon, whether hidden in the Inbox or not. */
async function pendingReviewIds(daemon: DaemonHandle): Promise<string[]> {
  const reviews = await (await request(daemon, "/api/reviews")).json() as { id: string; status: string }[];
  return reviews.filter((r) => r.status === "pending").map((r) => r.id).sort();
}

/** Raise message-mode `request_input` questions (the shape workflow recovery questions use). */
async function askMessageQuestions(
  daemon: DaemonHandle,
  cwd: string,
  titles: readonly string[],
): Promise<string[]> {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const ids: string[] = [];
  for (const title of titles) {
    const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": token },
      body: JSON.stringify({
        env: {},
        cwd,
        kind: "input",
        snoozable: true,
        asyncCapable: true,
        title,
        body: title,
      }),
    });
    expect(res.status, `the review channel accepted message-mode question ${title}`).toBe(200);
    const body = (await res.json()) as { id: string; wait: string };
    expect(body.wait).toBe("message");
    ids.push(body.id);
  }
  return ids;
}

/**
 * Dispatch a session and park it on a permission prompt through the real Notification hook,
 * so the inbox holds one more `Waiting on you` row. Returns both figures as they stood before
 * the prompt: deltas, not absolutes, because process discovery is machine-wide and a developer
 * box running real agents adds its own sessions to both.
 */
async function parkASession(
  dashboard: Page,
  daemon: DaemonHandle,
): Promise<{ beforeAmber: number; beforeOwed: number }> {
  await dispatchASession(dashboard, daemon);

  const beforeAmber = await pulseCount(dashboard, "need you");
  const beforeOwed = await pulseCount(dashboard, "to answer");

  await notify(daemon, "Claude needs your permission to use Bash");
  await expectToAnswer(dashboard, beforeOwed + 1);
  return { beforeAmber, beforeOwed };
}

test.describe("a Pipeline lifecycle row", () => {
  test.skip(!CONDUCTOR_INTEGRATION_ENABLED, "the ai-conductor integration is temporarily hidden");
  test.use({ daemonEnv: BLOCKED_PIPELINE_ENV });

  test("is dismissed without being resolved, and stays dismissed across a reload", async ({
    dashboard,
    daemon,
  }) => {
    const commissionId = await blockAPipelineLaunch(dashboard, daemon);

    const inbox = await openInbox(dashboard);
    const row = inbox.locator("section.inbox-item").filter({ hasText: "GitHub authentication is required" });
    await expect(inbox.getByRole("heading", { name: "Pipeline lifecycle" })).toBeVisible();
    await expect(row).toBeVisible();
    // It still opens the Pipeline, and now it also has a way out of the inbox.
    await expect(row.getByRole("button", { name: "Open Pipeline" })).toBeVisible();
    const dismiss = row.getByRole("button", { name: /^Dismiss .+ from the inbox$/ });
    await expect(dismiss).toHaveText("Dismiss");
    // The one way a dismissed row comes back, in the words the attention guide uses.
    await expect(dismiss).toHaveAccessibleDescription(
      "Remove this from the inbox without resolving it. It stays dismissed until it reports something new",
    );
    // The new control sits in the row's header: it must clear the modal's border like the rest.
    await expectContentClearsBorder(inbox);
    await shoot(dashboard, "pipeline-row-before-dismiss", inbox);

    const owed = await pulseCount(dashboard, "to answer");
    expect(owed, "the lifecycle row is counted").toBeGreaterThan(0);
    await dismiss.click();

    await expect(row).toHaveCount(0);
    await expect(inbox.getByRole("heading", { name: "Pipeline lifecycle" })).toHaveCount(0);
    await expectToAnswer(dashboard, owed - 1);
    await expect(inbox.getByText(owed - 1 > 0 ? `${owed - 1} to answer` : "Nothing to answer")).toBeVisible();
    await shoot(dashboard, "pipeline-row-after-dismiss", inbox);

    // Dismissed is not resolved: the commission is exactly as blocked as it was.
    const tasks = await (await request(daemon, "/api/tasks")).json() as Array<{ kind: string; status: string }>;
    expect(tasks.find((task) => task.kind === "pipeline")?.status).toBe("running");

    // The daemon keeps it under the row's own id.
    const stored = await (await request(daemon, "/api/attention/dismissals")).json() as {
      dismissals: { itemId: string }[];
    };
    expect(stored.dismissals.map((entry) => entry.itemId)).toEqual([`pipeline-commission:${commissionId}`]);

    // And it does not pop back up. A reload re-reads everything: the commission frame, the
    // fold, and the dismissal the daemon kept.
    await dashboard.keyboard.press("Escape");
    await expect(inbox).toBeHidden();
    await dashboard.reload();
    await expectDashboardReady(dashboard);
    await expectToAnswer(dashboard, owed - 1);
    if (owed - 1 > 0) {
      const reopened = await openInbox(dashboard);
      await expect(reopened.getByRole("heading", { name: "Pipeline lifecycle" })).toHaveCount(0);
      await expect(reopened).not.toContainText("GitHub authentication is required");
    }
    await shoot(dashboard, "pipeline-row-after-reload");
  });
});

test.describe("a blocked session row", () => {
  // Pins the dispatched session's first turn open, so the synthetic permission prompt below
  // parks the same turn a real one would (see `attention-pills-agree.spec.ts`).
  test.use({ daemonEnv: { MC_E2E_HOLD_FIRST_TURN: "1" } });

  test("leaves the inbox in every open window, while the session is still waiting", async ({
    dashboard,
    daemon,
  }) => {
    const { beforeAmber, beforeOwed } = await parkASession(dashboard, daemon);

    // A second window, open before the dismissal: it has to hear about it, not just reload into it.
    const other = await dashboard.context().newPage();
    await other.goto(dashboard.url());
    await expectDashboardReady(other);
    await expectToAnswer(other, beforeOwed + 1);

    const inbox = await openInbox(dashboard);
    // Listed among the rows answered elsewhere, and drawn in the pane once selected.
    const listed = inbox.getByRole("listbox", { name: "Inbox items" })
      .getByRole("group", { name: "Opens elsewhere" })
      .getByRole("option")
      .filter({ hasText: "Claude needs your permission to use Bash" });
    await expect(listed).toContainText("Waiting on you");
    await listed.click();
    const row = inbox.getByRole("region", { name: "Selected item" }).locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    await expect(row.getByText("Waiting on you: Claude needs your permission to use Bash")).toBeVisible();
    await shoot(dashboard, "blocked-row-before-dismiss", inbox);
    await row.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expect(row).toHaveCount(0);
    await expect(listed).toHaveCount(0);

    await expectToAnswer(dashboard, beforeOwed);
    await expectToAnswer(other, beforeOwed);
    // The session is still blocked, and the topbar still says so. Only the inbox let go.
    await expect(dashboard.locator(".pulse-seg", { hasText: "need you" }).locator(".pulse-n")).toHaveText(
      String(beforeAmber + 1),
    );
    await dashboard.keyboard.press("Escape");
    await expect(inbox).toBeHidden();
    await shoot(dashboard, "blocked-row-after-dismiss");

    await other.reload();
    await expectDashboardReady(other);
    await expectToAnswer(other, beforeOwed);
    await other.close();
  });

  test("comes back with the reason when the daemon refuses the dismissal, and a retry still works", async ({
    dashboard,
    daemon,
  }) => {
    const { beforeOwed } = await parkASession(dashboard, daemon);

    // The daemon refuses the write - but only once the test has watched the row leave, so the
    // optimistic hide and the restore are both observed rather than raced past.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await dashboard.route("**/api/attention/dismissals", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await held;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "attention dismissals are unavailable" }),
      });
    });

    const inbox = await openInbox(dashboard);
    const row = inbox.locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    const dismiss = row.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" });
    await expect(row).toBeVisible();
    await dismiss.click();

    // Gone at once, before the daemon has answered.
    await expect(row).toHaveCount(0);
    await expectToAnswer(dashboard, beforeOwed);

    release();
    // Refused: the row is back, the count is back, and the inbox says why beneath the row.
    await expect(row).toBeVisible();
    await expect(row.getByText("Waiting on you: Claude needs your permission to use Bash")).toBeVisible();
    await expectToAnswer(dashboard, beforeOwed + 1);
    const refusal = inbox.getByRole("alert");
    await expect(refusal).toHaveText("Could not dismiss: attention dismissals are unavailable");
    await shoot(dashboard, "blocked-row-dismiss-refused", inbox);
    // And nothing was stored behind the operator's back.
    const stored = await (await fetch(`${daemon.baseURL}/api/attention/dismissals`)).json() as {
      dismissals: unknown[];
    };
    expect(stored.dismissals).toEqual([]);

    // The session moves on to a new question. That reason was about the refused dismissal of
    // the OLD question, which the operator has not tried to dismiss again, so it must not sit
    // beneath the new one.
    await notify(daemon, "Claude needs your permission to use Edit");
    await expect(row.getByText("Waiting on you: Claude needs your permission to use Edit")).toBeVisible();
    await expect(inbox.getByRole("alert")).toHaveCount(0);

    // A retry once the daemon accepts dismisses for real.
    await dashboard.unroute("**/api/attention/dismissals");
    await dismiss.click();
    await expect(row).toHaveCount(0);
    await expect(inbox.getByRole("alert")).toHaveCount(0);
    await expectToAnswer(dashboard, beforeOwed);
    const kept = await (await fetch(`${daemon.baseURL}/api/attention/dismissals`)).json() as {
      dismissals: { itemId: string }[];
    };
    expect(kept.dismissals.map((entry) => entry.itemId)).toEqual([expect.stringMatching(/^blocked:/)]);
  });

  test("a reload never shows a dismissed row, even when the first reads of the dismissals fail", async ({
    dashboard,
    daemon,
  }) => {
    const { beforeOwed } = await parkASession(dashboard, daemon);
    const inbox = await openInbox(dashboard);
    const row = inbox.locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    await row.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expect(row).toHaveCount(0);
    await expectToAnswer(dashboard, beforeOwed);
    await dashboard.keyboard.press("Escape");

    // After the reload the snapshot arrives at once, but the dashboard's first three reads of the
    // stored dismissals fail. Until one succeeds the dashboard does not know the row is dismissed,
    // and must not count it - nor give up after the first failure.
    //
    // The reads keep failing until this spec has SEEN that held state, rather than for a fixed
    // three. Retries back off at half a second, one and two, so three fixed failures were over
    // in about three and a half seconds - and on a loaded runner the reload's own readiness
    // wait could outlast them, leaving the unavailable pulse already gone by the time it was
    // looked for. The state was right; the spec just arrived after it.
    let reads = 0;
    let failing = true;
    await dashboard.route("**/api/attention/dismissals", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      reads++;
      if (failing) {
        await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"not yet"}' });
        return;
      }
      await route.continue();
    });
    await dashboard.reload();
    await expectDashboardReady(dashboard);

    // Held, not hidden in silence: while the reads fail the pulse says the inbox is unavailable,
    // so an empty pulse is never mistaken for nothing waiting.
    const unavailable = dashboard.locator(".pulse-seg", { hasText: "inbox unavailable" });
    await expect(unavailable).toBeVisible();
    // ...and it does not give up after the first failure.
    await expect.poll(() => reads, { message: "the dashboard retried a failed read" }).toBeGreaterThanOrEqual(3);
    await shoot(dashboard, "inbox-unavailable-while-retrying", dashboard.locator(".pulse"));
    let counted = (await pulseCount(dashboard, "to answer")) === beforeOwed + 1;
    const failedReads = reads;
    failing = false;

    // The next retry is the first read allowed through; until it lands the row stays uncounted.
    await expect.poll(async () => {
      if ((await pulseCount(dashboard, "to answer")) === beforeOwed + 1) counted = true;
      return reads;
    }, { intervals: [100], timeout: 30_000, message: "the dashboard retried until a read succeeded" })
      .toBeGreaterThan(failedReads);
    expect(counted, "the dismissed row was counted while its dismissal was unknown").toBe(false);
    await expect(unavailable).toHaveCount(0);
    await holdsSteady(
      async () => (await pulseCount(dashboard, "to answer")) === beforeOwed,
      "after the retried read the dismissed row is still out of the count",
    );
    await dashboard.unroute("**/api/attention/dismissals");
  });

  test("a window whose refresh fails keeps retrying until it learns another window's dismissal", async ({
    dashboard,
    daemon,
  }) => {
    const { beforeOwed } = await parkASession(dashboard, daemon);
    const other = await dashboard.context().newPage();
    await other.goto(dashboard.url());
    await expectDashboardReady(other);
    // This window has read the dismissals (none yet) and counts the row.
    await expectToAnswer(dashboard, beforeOwed + 1);

    // From here on, this window's next two reads of the dismissals fail - including the one the
    // other window's dismissal prompts. It must keep trying rather than wait for another event.
    let failing = 2;
    let reads = 0;
    await dashboard.route("**/api/attention/dismissals", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      reads++;
      if (failing > 0) {
        failing--;
        await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"not now"}' });
        return;
      }
      await route.continue();
    });

    const otherInbox = await openInbox(other);
    const otherRow = otherInbox.locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    await otherRow.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expect(otherRow).toHaveCount(0);

    await expect.poll(() => reads, { timeout: 30_000, message: "this window retried its failed refresh" })
      .toBeGreaterThanOrEqual(3);
    await holdsSteady(
      async () => (await pulseCount(dashboard, "to answer")) === beforeOwed,
      "this window still counts the row the other window dismissed",
    );
    await dashboard.unroute("**/api/attention/dismissals");
    await other.close();
  });

  test("keeps the newer dismissal when the row changes and the older write lands last", async ({
    dashboard,
    daemon,
  }) => {
    const { beforeOwed } = await parkASession(dashboard, daemon);
    const readsInFlight = trackDismissalReads(dashboard);

    // The FIRST dismissal is held before it reaches the daemon; every later one goes straight
    // through. Unserialized, the newer dismissal is stored first and this one overwrites it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let writes = 0;
    await dashboard.route("**/api/attention/dismissals", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      if (++writes === 1) await held;
      await route.continue();
    });

    const inbox = await openInbox(dashboard);
    const row = inbox.locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    const dismiss = row.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" });
    await dismiss.click();
    await expect(row).toHaveCount(0);

    // The session now waits on something else: the same row reporting something new, which the
    // first dismissal does not cover - so it is shown again, and dismissed again.
    await notify(daemon, "Claude needs your permission to use Edit");
    await expect(row.getByText("Waiting on you: Claude needs your permission to use Edit")).toBeVisible();
    await dismiss.click();
    await expect(row).toHaveCount(0);
    await expectToAnswer(dashboard, beforeOwed);
    await expect.poll(readsInFlight, { intervals: [100] }).toBe(0);

    // Now the older write reaches the daemon.
    release();
    await expect.poll(() => writes, { message: "both dismissals were sent" }).toBe(2);
    await expect.poll(readsInFlight, { intervals: [100] }).toBe(0);
    await holdsSteady(
      async () => (await row.count()) === 0 && (await pulseCount(dashboard, "to answer")) === beforeOwed,
      "the row came back saying what the newer dismissal covered",
    );

    // And the daemon kept the newer one: a reload knows nothing but what it stored.
    await dashboard.unroute("**/api/attention/dismissals");
    await dashboard.keyboard.press("Escape");
    await dashboard.reload();
    await expectDashboardReady(dashboard);
    await holdsSteady(
      async () => (await pulseCount(dashboard, "to answer")) === beforeOwed,
      "after a reload the row is back: the daemon kept the older dismissal",
    );
  });
});

test.describe("one row dismissed from two windows", () => {
  test.use({ daemonEnv: { MC_E2E_HOLD_FIRST_TURN: "1" } });

  test("the newer dismissal stands when another window's older one reaches the daemon last", async ({
    dashboard,
    daemon,
  }) => {
    const { beforeOwed } = await parkASession(dashboard, daemon);
    const other = await dashboard.context().newPage();
    await other.goto(dashboard.url());
    await expectDashboardReady(other);
    await expectToAnswer(other, beforeOwed + 1);

    // This window's dismissal is held before it reaches the daemon. Routes are per page, so
    // the other window's writes go straight through.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let forwarded!: () => void;
    const reachedDaemon = new Promise<void>((resolve) => (forwarded = resolve));
    await dashboard.route("**/api/attention/dismissals", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await held;
      await route.continue();
      forwarded();
    });

    const inbox = await openInbox(dashboard);
    const row = inbox.locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    await row.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expect(row).toHaveCount(0);

    // The session moves on to a new question, and the OTHER window dismisses that one.
    await notify(daemon, "Claude needs your permission to use Edit");
    const otherInbox = await openInbox(other);
    const otherRow = otherInbox.locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    await expect(otherRow.getByText("Waiting on you: Claude needs your permission to use Edit")).toBeVisible();
    await otherRow.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expect(otherRow).toHaveCount(0);
    await expect.poll(async () =>
      ((await (await request(daemon, "/api/attention/dismissals")).json()) as { dismissals: unknown[] }).dismissals.length,
    ).toBe(1);

    // Now this window's older dismissal - of the question the session has moved past - lands.
    release();
    await reachedDaemon;

    const bothHidden = async () =>
      (await row.count()) === 0 &&
      (await otherRow.count()) === 0 &&
      (await pulseCount(dashboard, "to answer")) === beforeOwed &&
      (await pulseCount(other, "to answer")) === beforeOwed;
    await holdsSteady(bothHidden, "the newer question came back after the older dismissal landed");

    // A reload in each window knows nothing but what the daemon kept.
    await dashboard.unroute("**/api/attention/dismissals");
    await dashboard.keyboard.press("Escape");
    await other.keyboard.press("Escape");
    await Promise.all([dashboard.reload(), other.reload()]);
    await expectDashboardReady(dashboard);
    await expectDashboardReady(other);
    await holdsSteady(
      async () =>
        (await pulseCount(dashboard, "to answer")) === beforeOwed &&
        (await pulseCount(other, "to answer")) === beforeOwed,
      "after a reload the newer question is back: the daemon kept the older dismissal",
    );
    await other.close();
  });

  test("a click queued behind this window's own write is not upgraded by what another window did meanwhile", async ({
    dashboard,
    daemon,
  }) => {
    const { beforeOwed } = await parkASession(dashboard, daemon);
    const other = await dashboard.context().newPage();
    await other.goto(dashboard.url());
    await expectDashboardReady(other);

    // This window's FIRST write is held before it reaches the daemon, so its second click on the
    // same row waits in the queue behind it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let writes = 0;
    await dashboard.route("**/api/attention/dismissals", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      if (++writes === 1) await held;
      await route.continue();
    });

    const inbox = await openInbox(dashboard);
    const row = inbox.locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    const dismiss = row.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" });
    await dismiss.click();
    await expect(row).toHaveCount(0);
    // The question changes and this window dismisses it again: queued, not yet sent.
    await notify(daemon, "Claude needs your permission to use Edit");
    await expect(row.getByText("Waiting on you: Claude needs your permission to use Edit")).toBeVisible();
    await dismiss.click();
    await expect(row).toHaveCount(0);

    // Then it changes once more, and the OTHER window dismisses that newest question. This window
    // hears about it through the change event while its second click is still waiting.
    await notify(daemon, "Claude needs your permission to use Write");
    const otherInbox = await openInbox(other);
    const otherRow = otherInbox.locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    await expect(otherRow.getByText("Waiting on you: Claude needs your permission to use Write")).toBeVisible();
    // This window's OWN read of the other window's dismissal - the one its hook learns the newer
    // revision from - registered before the click so it cannot be missed. A fetch made from the
    // test instead would prove the daemon has it, not that this window's ledger does, and a
    // regression that raised the basis at send time could then pass on timing alone.
    const learned = dashboard.waitForResponse(async (response) =>
      new URL(response.url()).pathname === "/api/attention/dismissals" &&
      response.request().method() === "GET" &&
      ((await response.json()) as { dismissals: unknown[] }).dismissals.length === 1,
    );
    await otherRow.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expect(otherRow).toHaveCount(0);
    await expect.poll(async () =>
      ((await (await request(daemon, "/api/attention/dismissals")).json()) as { dismissals: unknown[] }).dismissals.length,
    ).toBe(1);
    await (await learned).finished();
    // One turn of the page's own event loop, so the hook has applied the body it just received.
    await dashboard.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));

    // Release this window's writes. Both were clicks made before the other window's dismissal,
    // so neither may replace it - however much this window learned while they waited.
    release();
    await expect.poll(() => writes, { message: "this window sent both of its writes" }).toBe(2);

    const bothHidden = async () =>
      (await row.count()) === 0 &&
      (await otherRow.count()) === 0 &&
      (await pulseCount(dashboard, "to answer")) === beforeOwed &&
      (await pulseCount(other, "to answer")) === beforeOwed;
    await holdsSteady(bothHidden, "the newest question came back: a queued older click replaced its dismissal");

    await dashboard.unroute("**/api/attention/dismissals");
    await dashboard.keyboard.press("Escape");
    await other.keyboard.press("Escape");
    await Promise.all([dashboard.reload(), other.reload()]);
    await expectDashboardReady(dashboard);
    await expectDashboardReady(other);
    await holdsSteady(
      async () =>
        (await pulseCount(dashboard, "to answer")) === beforeOwed &&
        (await pulseCount(other, "to answer")) === beforeOwed,
      "after a reload the newest question is back: the daemon kept an older click",
    );
    await other.close();
  });
});

test.describe("two rows dismissed back to back", () => {
  // One of the two rows is a Pipeline lifecycle row, which needs the hidden ai-conductor
  // integration to commission.
  test.skip(!CONDUCTOR_INTEGRATION_ENABLED, "the ai-conductor integration is temporarily hidden");
  test.use({ daemonEnv: { ...BLOCKED_PIPELINE_ENV, MC_E2E_HOLD_FIRST_TURN: "1" } });

  test("both stay dismissed when the first dismissal's answer arrives last", async ({
    dashboard,
    daemon,
  }) => {
    // Session first: its dispatch takes the modal's defaults, and the Pipeline dispatch after it
    // starts no session, so the hook still has exactly one SDK session to name.
    const { beforeOwed } = await parkASession(dashboard, daemon);
    const commissionId = await blockAPipelineLaunch(dashboard, daemon);
    await expectToAnswer(dashboard, beforeOwed + 2);

    const readsInFlight = trackDismissalReads(dashboard);

    // The FIRST dismissal reaches the daemon and is stored at once, but the dashboard hears back
    // about it only after the second one has been stored and answered.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let delivered!: () => void;
    const lateAnswer = new Promise<void>((resolve) => (delivered = resolve));
    let writes = 0;
    await dashboard.route("**/api/attention/dismissals", async (route) => {
      if (route.request().method() !== "POST" || ++writes > 1) return route.continue();
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
      delivered();
    });

    const stored = async () =>
      ((await (await request(daemon, "/api/attention/dismissals")).json()) as {
        dismissals: { itemId: string }[];
      }).dismissals.map((entry) => entry.itemId).sort();

    const inbox = await openInbox(dashboard);
    const pipelineRow = inbox.locator("section.inbox-item").filter({ hasText: "GitHub authentication is required" });
    const sessionRow = inbox.locator(".inbox-blocked").filter({ hasText: "Check the Linter Config" });
    await pipelineRow.getByRole("button", { name: /^Dismiss .+ from the inbox$/ }).click();
    await expect.poll(stored).toEqual([`pipeline-commission:${commissionId}`]);
    await sessionRow.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expect.poll(stored).toEqual([expect.stringMatching(/^blocked:/), `pipeline-commission:${commissionId}`]);
    await expectToAnswer(dashboard, beforeOwed);
    await expect.poll(readsInFlight, { intervals: [100] }).toBe(0);

    // Now the stale answer - the stored set as it stood before the second dismissal.
    release();
    await lateAnswer;

    // Both rows must stay gone, with the count where both dismissals left it.
    await holdsSteady(
      async () =>
        (await pipelineRow.count()) === 0 &&
        (await sessionRow.count()) === 0 &&
        (await pulseCount(dashboard, "to answer")) === beforeOwed,
      "a dismissed row came back when the older answer landed",
    );
    expect(await stored()).toHaveLength(2);
  });
});

test.describe("a session's agent questions", () => {
  test.use({ daemonEnv: { MC_E2E_HOLD_FIRST_TURN: "1" } });

  test("each question's Dismiss hides it, leaves it unanswered, and keeps it out after a reload", async ({
    dashboard,
    daemon,
  }) => {
    await dispatchASession(dashboard, daemon);
    const beforeOwed = await pulseCount(dashboard, "to answer");
    const ids = await askQuestions(daemon, await dispatchedCheckout(daemon), [
      "Which parser should I use?",
      "Which lexer should I use?",
      "Which printer should I use?",
    ]);
    // A session's questions count one each.
    await expectToAnswer(dashboard, beforeOwed + 3);

    const inbox = await openInbox(dashboard);
    // Each question is its own row, and the pane draws the selected one alone.
    const questions = inbox.getByRole("listbox", { name: "Inbox items" })
      .getByRole("group", { name: "Questions from agents" })
      .getByRole("option");
    await expect(questions).toHaveCount(3);
    const card = inbox.getByRole("region", { name: "Selected item" }).locator(".inbox-reviews").filter({ hasText: "Check the Linter Config" });
    await expect(card.locator("section.review")).toHaveCount(1);
    for (let left = 3; left > 0; left--) {
      // The card's own Dismiss, named for the session - not the question's Dismiss, which answers.
      // The pane moves on to the next question each time.
      await card.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
      await expect(questions).toHaveCount(left - 1);
      await expectToAnswer(dashboard, beforeOwed + left - 1);
    }
    await expect(card).toHaveCount(0);
    // One key per question, each stored by its own click.
    await expect.poll(async () =>
      ((await (await request(daemon, "/api/attention/dismissals")).json()) as { dismissals: { itemId: string }[] })
        .dismissals.map((entry) => entry.itemId).sort(),
    ).toEqual(ids.map((id) => `review:${id}`).sort());
    // Hidden, not answered: the reviews remain pending on the daemon, while the session's
    // actionable attention indicator clears in step with the Inbox.
    expect(await pendingReviewIds(daemon)).toEqual([...ids].sort());
    await expect.poll(async () => (await sessionAskCounts(daemon)).pendingReviews).toBe(0);

    await dashboard.keyboard.press("Escape");
    await dashboard.reload();
    await expectDashboardReady(dashboard);
    await holdsSteady(
      async () => (await pulseCount(dashboard, "to answer")) === beforeOwed,
      "a dismissed question came back after the reload",
    );
    expect(await pendingReviewIds(daemon)).toEqual([...ids].sort());
    expect((await sessionAskCounts(daemon)).pendingReviews).toBe(0);

    // Dismissed call-mode questions stay recoverable from the session conversation via Reopen.
    await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: "Check the Linter Config" }).first().click();
    const callCard = dashboard.locator(".console-detail").getByRole("note", { name: "Asked: Which parser should I use?" });
    await expect(callCard).toContainText("Dismissed from inbox, not answered");
    await expect(callCard.getByRole("button", { name: "Answer" })).toHaveCount(0);
    await callCard.getByRole("button", { name: "Reopen" }).click();
    const callModal = dashboard.getByRole("dialog", { name: "Review request" });
    await expect(callModal).toBeVisible();
    await expect(callModal).toContainText("Which parser should I use?");
    await dashboard.keyboard.press("Escape");
    await expect(callModal).toBeHidden();
  });
});

test.describe("message-mode questions dismissed in the Inbox sync with the session page and card", () => {
  test("clears actionable session indicators across windows and reloads, while keeping independent and reopened questions active", async ({
    dashboard,
    daemon,
  }) => {
    test.setTimeout(150_000);
    await dispatchASession(dashboard, daemon);
    const cwd = await dispatchedCheckout(daemon);
    // Wait until the dispatched session settles to idle so open questions turn it amber.
    await expect.poll(async () => {
      const sessions = await (await request(daemon, "/api/sessions")).json() as { runtime: string; state: string }[];
      return sessions.find((s) => s.runtime === "sdk")?.state ?? null;
    }, { timeout: 60_000 }).toBe("idle");

    const beforeOwed = await pulseCount(dashboard, "to answer");
    const [q1, q2] = await askMessageQuestions(daemon, cwd, [
      "Recover blocked workflow run?",
      "Confirm release target?",
    ]);
    await expectToAnswer(dashboard, beforeOwed + 2);
    await expect.poll(async () => (await sessionAskCounts(daemon)).openQuestions).toBe(2);

    // Second client viewing the session page directly.
    const other = await dashboard.context().newPage();
    await other.goto(dashboard.url());
    await expectDashboardReady(other);
    await other.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: "Check the Linter Config" }).first().click();
    const detail = other.locator(".console-detail");
    const header = detail.locator("header.detail-head");
    await expect(header.getByRole("button", { name: /waiting on your answer/i })).toBeVisible();
    const q1Card = detail.getByRole("note", { name: "Asked: Recover blocked workflow run?" });
    const q2Card = detail.getByRole("note", { name: "Asked: Confirm release target?" });
    await expect(q1Card).toContainText("Stopped, waiting on this answer");
    await expect(q1Card.getByRole("button", { name: "Answer" })).toBeVisible();
    await expect(q2Card).toContainText("Stopped, waiting on this answer");
    await expect(q2Card.getByRole("button", { name: "Answer" })).toBeVisible();
    await shoot(other, "session-page-before-inbox-dismiss", detail);

    // Dismiss Q1 from the Inbox on the first window.
    const inbox = await openInbox(dashboard);
    const pane = inbox.getByRole("region", { name: "Selected item" }).locator(".inbox-reviews").filter({ hasText: "Check the Linter Config" });
    await expect(pane).toContainText("Recover blocked workflow run?");
    await pane.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();

    await expectToAnswer(dashboard, beforeOwed + 1);
    await expect.poll(async () => (await sessionAskCounts(daemon)).openQuestions).toBe(1);
    // Live propagation to the second client: Q1 clears while independent Q2 stays active.
    await expect(q1Card).toContainText("Dismissed from inbox, not answered");
    await expect(q1Card).not.toContainText("Stopped, waiting on this answer");
    await expect(q1Card.getByRole("button", { name: "Answer" })).toHaveCount(0);
    await expect(q2Card).toContainText("Stopped, waiting on this answer");
    await expect(q2Card.getByRole("button", { name: "Answer" })).toBeVisible();
    await expect(header.getByRole("button", { name: /waiting on your answer/i })).toBeVisible();

    // Opening the review modal from the session page shows ONLY the remaining active question Q2.
    await header.getByRole("button", { name: /waiting on your answer/i }).click();
    const modal = other.getByRole("dialog", { name: "Review request" });
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("1 pending");
    await expect(modal).toContainText("Confirm release target?");
    await expect(modal).not.toContainText("Recover blocked workflow run?");
    await other.keyboard.press("Escape");
    await expect(modal).toBeHidden();

    // Dismiss Q2 from the Inbox too: the session page clears completely without answering either question.
    await expect(pane).toContainText("Confirm release target?");
    await pane.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expect(pane).toHaveCount(0);
    await expectToAnswer(dashboard, beforeOwed);
    await expect.poll(async () => (await sessionAskCounts(daemon)).openQuestions).toBe(0);

    await expect(header.getByRole("button", { name: /waiting on your answer/i })).toHaveCount(0);
    await expect(header.locator(".badge")).toContainText("idle");
    await expect(q2Card).toContainText("Dismissed from inbox, not answered");
    await expect(q2Card.getByRole("button", { name: "Answer" })).toHaveCount(0);
    await shoot(other, "session-page-after-inbox-dismiss", detail);

    // Both reviews stay pending on the daemon (hidden, NOT answered or approved).
    expect(await pendingReviewIds(daemon)).toEqual([q1!, q2!].sort());

    // Consistent across full reloads in both windows.
    await dashboard.keyboard.press("Escape");
    await expect(inbox).toBeHidden();
    await Promise.all([dashboard.reload(), other.reload()]);
    await expectDashboardReady(dashboard);
    await expectDashboardReady(other);
    await holdsSteady(
      async () => (await pulseCount(dashboard, "to answer")) === beforeOwed,
      "dismissed message-mode questions came back in Inbox after reload",
    );
    await other.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: "Check the Linter Config" }).first().click();
    const reloadedDetail = other.locator(".console-detail");
    const reloadedQ1Card = reloadedDetail.getByRole("note", { name: "Asked: Recover blocked workflow run?" });
    const reloadedQ2Card = reloadedDetail.getByRole("note", { name: "Asked: Confirm release target?" });
    await expect(reloadedDetail.locator("header.detail-head").getByRole("button", { name: /waiting on your answer/i })).toHaveCount(0);
    await expect(reloadedDetail.locator("header.detail-head .badge")).toContainText("idle");
    await expect(reloadedQ1Card).toContainText("Dismissed from inbox, not answered");
    await expect(reloadedQ1Card.getByRole("button", { name: "Reopen" })).toBeVisible();
    await expect(reloadedQ2Card).toContainText("Dismissed from inbox, not answered");
    await expect(reloadedQ2Card.getByRole("button", { name: "Reopen" })).toBeVisible();
    expect(await pendingReviewIds(daemon)).toEqual([q1!, q2!].sort());

    // Recover Q2 directly from the dashboard via Reopen and answer it without any API shortcut.
    await reloadedQ2Card.getByRole("button", { name: "Reopen" }).click();
    const recoverQ2Modal = other.getByRole("dialog", { name: "Review request" });
    await expect(recoverQ2Modal).toBeVisible();
    await expect(recoverQ2Modal).toContainText("Confirm release target?");
    await expect(recoverQ2Modal).not.toContainText("Recover blocked workflow run?");
    await recoverQ2Modal.getByRole("textbox").fill("v2.6.0");
    await recoverQ2Modal.getByRole("button", { name: "Send answer" }).click();
    await expect(recoverQ2Modal).toBeHidden();
    await expect.poll(async () => pendingReviewIds(daemon)).toEqual([q1!]);
    await expect(reloadedQ2Card).toContainText("Answered");
    await expect(reloadedQ2Card.getByRole("button", { name: "Reopen" })).toHaveCount(0);

    // Recover Q1 directly from the dashboard via Reopen to set a reminder, then wake it from the Inbox.
    await reloadedQ1Card.getByRole("button", { name: "Reopen" }).click();
    const recoverQ1Modal = other.getByRole("dialog", { name: "Review request" });
    await expect(recoverQ1Modal).toBeVisible();
    await expect(recoverQ1Modal).toContainText("Recover blocked workflow run?");
    await recoverQ1Modal.getByRole("button", { name: /Remind me later/ }).click();
    const snoozeSheet = recoverQ1Modal.getByRole("group", { name: "Remind me later" });
    await snoozeSheet.getByRole("button", { name: /^Remind me / }).click();
    await expect(recoverQ1Modal).toBeHidden();

    // Wake Q1 from its Snoozed card in the conversation via Answer now: Q1 returns to both Inbox and session page.
    const snoozedCard = reloadedDetail.getByRole("note", { name: "Snoozed: Recover blocked workflow run?" });
    await expect(snoozedCard).toBeVisible();
    await snoozedCard.getByRole("button", { name: "Answer now" }).click();

    await expectToAnswer(dashboard, beforeOwed + 1);
    await expect.poll(async () => (await sessionAskCounts(daemon)).openQuestions).toBe(1);
    await expect(reloadedDetail.locator("header.detail-head").getByRole("button", { name: /waiting on your answer/i })).toBeVisible();
    await expect(reloadedQ1Card).toContainText("Stopped, waiting on this answer");
    await expect(reloadedQ1Card.getByRole("button", { name: "Answer" })).toBeVisible();
    await expect(reloadedQ1Card.getByRole("button", { name: "Reopen" })).toHaveCount(0);
    await other.close();
  });

  test("does not flash Answer or expose dismissed questions in the review modal while stored dismissals are loading", async ({
    dashboard,
    daemon,
  }) => {
    test.setTimeout(150_000);
    await dispatchASession(dashboard, daemon);
    const cwd = await dispatchedCheckout(daemon);
    await expect.poll(async () => {
      const sessions = await (await request(daemon, "/api/sessions")).json() as { runtime: string; state: string }[];
      return sessions.find((s) => s.runtime === "sdk")?.state ?? null;
    }, { timeout: 60_000 }).toBe("idle");

    const beforeOwed = await pulseCount(dashboard, "to answer");
    await askMessageQuestions(daemon, cwd, [
      "Dismissed before reload?",
      "Still active after reload?",
    ]);
    await expectToAnswer(dashboard, beforeOwed + 2);

    // Dismiss Q1 in the Inbox while leaving Q2 active.
    const inbox = await openInbox(dashboard);
    const pane = inbox.getByRole("region", { name: "Selected item" }).locator(".inbox-reviews").filter({ hasText: "Check the Linter Config" });
    await expect(pane).toContainText("Dismissed before reload?");
    await pane.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expectToAnswer(dashboard, beforeOwed + 1);
    await expect.poll(async () => (await sessionAskCounts(daemon)).openQuestions).toBe(1);
    await dashboard.keyboard.press("Escape");

    // Open a fresh window where GET /api/attention/dismissals is delayed in flight.
    const refreshed = await dashboard.context().newPage();
    let releaseDismissals!: () => void;
    const heldDismissals = new Promise<void>((resolve) => (releaseDismissals = resolve));
    let heldCount = 0;
    await refreshed.route("**/api/attention/dismissals", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      heldCount++;
      await heldDismissals;
      await route.continue();
    });

    await refreshed.goto(dashboard.url());
    await expectDashboardReady(refreshed);
    await expect.poll(() => heldCount).toBeGreaterThanOrEqual(1);
    await refreshed.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: "Check the Linter Config" }).first().click();

    const detail = refreshed.locator(".console-detail");
    const q1Card = detail.getByRole("note", { name: "Asked: Dismissed before reload?" });
    const q2Card = detail.getByRole("note", { name: "Asked: Still active after reload?" });
    // Before dismissals arrive: neither card may flash "Stopped, waiting on this answer", Answer, or Reopen.
    await expect(q1Card).toContainText("Checking inbox status…");
    await expect(q1Card).not.toContainText("Stopped, waiting on this answer");
    await expect(q1Card.getByRole("button", { name: "Answer" })).toHaveCount(0);
    await expect(q1Card.getByRole("button", { name: "Reopen" })).toHaveCount(0);
    await expect(q2Card).toContainText("Checking inbox status…");
    await expect(q2Card.getByRole("button", { name: "Answer" })).toHaveCount(0);
    await expect(q2Card.getByRole("button", { name: "Reopen" })).toHaveCount(0);

    // Clicking the header review badge while dismissals are still loading must not open the modal with dismissed Q1.
    await detail.locator("header.detail-head").getByRole("button", { name: /waiting on your answer/i }).click();
    const modal = refreshed.getByRole("dialog", { name: "Review request" });
    await expect(modal).toHaveCount(0);

    // Once stored dismissals arrive: Q1 stays dismissed (never showed Answer), while Q2 opens in the modal and conversation.
    releaseDismissals();
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("1 pending");
    await expect(modal).toContainText("Still active after reload?");
    await expect(modal).not.toContainText("Dismissed before reload?");
    await refreshed.keyboard.press("Escape");
    await expect(modal).toBeHidden();
    await expect(q1Card).toContainText("Dismissed from inbox, not answered");
    await expect(q1Card.getByRole("button", { name: "Answer" })).toHaveCount(0);
    await expect(q1Card.getByRole("button", { name: "Reopen" })).toBeVisible();
    await expect(q2Card).toContainText("Stopped, waiting on this answer");
    await expect(q2Card.getByRole("button", { name: "Answer" })).toBeVisible();
    await expect(q2Card.getByRole("button", { name: "Reopen" })).toHaveCount(0);
    await refreshed.unroute("**/api/attention/dismissals");
    await refreshed.close();
  });

  test("dismissing a question clears its Board card and session indicators while keeping a separate genuinely blocked workflow visible", async ({
    dashboard,
    daemon,
  }) => {
    test.setTimeout(180_000);
    await dispatchASession(dashboard, daemon);
    let sessionId = "";
    let cwd = "";
    await expect.poll(async () => {
      const sessions = await (await request(daemon, "/api/sessions")).json() as {
        id: string;
        runtime: string;
        state: string;
        cwd: string | null;
      }[];
      const live = sessions.find((s) => s.runtime === "sdk");
      sessionId = live?.id ?? "";
      cwd = live?.cwd ?? "";
      return live?.state ?? null;
    }, { timeout: 60_000 }).toBe("idle");

    // Drive a real separate workflow run on this session into `status: "blocked"` (round_limit).
    const reviewer = await (await request(daemon, "/api/personas", "POST", {
      name: "Strict blocker",
      guidanceMarkdown: "# Strict blocker\n\nE2E_FAIL_VERDICT",
    })).json() as { id: string };
    const wf = await (await request(daemon, "/api/workflows", "POST", {
      name: "Separate Blocked Review",
      draft: {
        nodes: [
          { id: "session-node", kind: "session", position: { x: 0, y: 0 } },
          { id: "reviewer", kind: "persona", personaId: reviewer.id, position: { x: 220, y: 0 } },
          { id: "end-node", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
        ],
        edges: [
          { id: "e-submit", source: "session-node", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
          { id: "e-pass", source: "reviewer", sourcePort: "pass", target: "end-node", targetPort: "terminal" },
          { id: "e-fail", source: "reviewer", sourcePort: "fail", target: "session-node", targetPort: "return_for_changes" },
        ],
      },
    })).json() as { workflow: { id: string } };
    const published = await (await request(daemon, `/api/workflows/${wf.workflow.id}/publish`, "POST", {
      expectedDraftRevision: 1,
    })).json() as { version: { id: string } };
    const binding = await (await request(daemon, "/api/workflow-bindings", "POST", {
      workflowVersionId: published.version.id,
      sessionId,
      deliveryMode: "preview",
      maxRepairRounds: 1,
    })).json() as { id: string };
    const submitted = await (await request(daemon, `/api/workflow-bindings/${binding.id}/submit`, "POST", {
      requestId: "e2e-separate-blocked-1",
    })).json() as { run: { id: string } };
    const blockedRunId = submitted.run.id;
    const runStatus = async () =>
      ((await (await request(daemon, `/api/workflow-runs/${blockedRunId}`)).json()) as { run: { status: string } }).run.status;
    await expect.poll(runStatus, { timeout: 40_000 }).toBe("waiting_for_session");
    const r2 = await request(daemon, `/api/workflow-runs/${blockedRunId}/resubmit`, "POST", {
      requestId: "e2e-separate-blocked-2",
      resubmitUnchanged: true,
    });
    expect(r2.status, await r2.text()).toBe(200);
    await expect.poll(runStatus, { timeout: 40_000 }).toBe("waiting_for_session");
    const r3 = await request(daemon, `/api/workflow-runs/${blockedRunId}/resubmit`, "POST", {
      requestId: "e2e-separate-blocked-3",
      resubmitUnchanged: true,
    });
    expect(r3.status).toBe(409);
    await expect.poll(runStatus, { timeout: 20_000 }).toBe("blocked");

    // File a message-mode recovery question on the same session for a different run.
    const beforeOwed = await pulseCount(dashboard, "to answer");
    const [recoveryQuestionId] = await askMessageQuestions(daemon, cwd, [
      "Recover unrelated workflow run?",
    ]);
    await expectToAnswer(dashboard, beforeOwed + 1);
    await expect.poll(async () => (await sessionAskCounts(daemon)).openQuestions).toBe(1);

    // Switch to Board view to verify the Board card before and after Inbox dismissal.
    const layoutRes = await request(daemon, "/api/ui/config", "PUT", { layout: "board" });
    expect(layoutRes.ok, await layoutRes.text()).toBe(true);
    await dashboard.reload();
    await expectDashboardReady(dashboard);
    await expect(dashboard.locator("main.board")).toBeVisible();

    const tile = dashboard.locator(".tile").filter({ hasText: "Check the Linter Config" });
    await expect(tile).toHaveClass(/tone-attention/);
    await expect(tile.locator(".tile-flag.tf-question")).toHaveText("1 question open");
    await expect(tile).toContainText("Separate Blocked Review");

    // Dismiss the question in the Inbox.
    const inbox = await openInbox(dashboard);
    const pane = inbox.getByRole("region", { name: "Selected item" }).locator(".inbox-reviews").filter({ hasText: "Check the Linter Config" });
    await expect(pane).toContainText("Recover unrelated workflow run?");
    await pane.getByRole("button", { name: "Dismiss Check the Linter Config from the inbox" }).click();
    await expect(pane).toHaveCount(0);
    await expectToAnswer(dashboard, beforeOwed);
    await expect.poll(async () => (await sessionAskCounts(daemon)).openQuestions).toBe(0);
    await dashboard.keyboard.press("Escape");
    await expect(inbox).toBeHidden();

    // Board card clears the dismissed question flag and leaves amber Needs you, while keeping the
    // separate genuinely blocked workflow visibly shown.
    await expect(tile.locator(".tile-flag.tf-question")).toHaveCount(0);
    await expect(tile).toHaveClass(/tone-idle/);
    await expect(tile).toContainText("Separate Blocked Review");
    await expect(tile).toContainText("Workflow blocked");
    await shoot(dashboard, "board-card-separate-blocked-workflow-after-dismiss", tile);

    // Open the session page: question badge cleared, Asked card muted, header and Workflows tab still show the blocked run.
    await tile.locator(".tile-name").click();
    const detail = dashboard.locator(".cdetail");
    await expect(detail.locator("header.detail-head").getByRole("button", { name: /waiting on your answer/i })).toHaveCount(0);
    await expect(detail.locator("header.detail-head .badge")).toContainText("idle");
    await expect(detail.locator("header.detail-head")).toContainText("Workflow blocked");
    await expect(detail.getByRole("note", { name: "Asked: Recover unrelated workflow run?" })).toContainText("Dismissed from inbox, not answered");
    await shoot(dashboard, "session-page-separate-blocked-workflow-after-dismiss", detail);
    await detail.getByRole("tab", { name: /Workflows/i }).click();
    await expect(detail).toContainText("Separate Blocked Review");
    await expect(detail.getByText("Blocked", { exact: true })).toBeVisible();
    await shoot(dashboard, "session-workflows-tab-separate-blocked-after-dismiss", detail);

    // Underlying review stays pending and separate blocked workflow remains blocked (not restarted).
    expect(await pendingReviewIds(daemon)).toEqual([recoveryQuestionId!]);
    expect(await runStatus()).toBe("blocked");
  });
});
