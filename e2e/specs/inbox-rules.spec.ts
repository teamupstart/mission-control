import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { serveStallPoll } from "../fixtures/stall-poll.ts";
import { dispatchedSdkHookIdentity } from "../fixtures/sdk-hook-identity.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { PipelineRun } from "../../src/shared/pipeline.ts";
import { REVIEW_SNOOZE_DELAYS } from "../../src/shared/review-snooze.ts";
import type { ReportItem } from "../../src/shared/reports.ts";
import type { Stall, StallFacts } from "../../src/shared/stall.ts";
import type { ServerEvent, Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: with the `inbox-title-bar` flag on, the operator decides what reaches the
 * inbox and can set a row aside without resolving it, and every figure follows.
 *
 * - **Settings > Inbox** turns a category off: its rows leave the list, the To answer tab and the
 *   title-bar Inbox mark's action total drop by one, and nothing else moves. Reports off takes
 *   the report and the mark's unread-reports figure out while a Waiting on you row stays. The
 *   mark's figures are read from its accessible name, which gives the full total.
 * - A Stuck row's **Remind me later** moves it to Snoozed. Turning Stuck off and on keeps its
 *   return time. The daemon's sweep brings it back on its own, and **Show now** brings it back
 *   early, each with no other event.
 * - A Stuck row's **Dismiss** holds for its rule whatever the stall later finds, and a second
 *   rule's Dismiss leaves the first in force.
 * - A report's **Dismiss** holds through a `replaces` post.
 * - A report's **Mute** silences notifications only: the muted author's reports, old and new,
 *   stay listed and counted in `to read`, and the card and Settings > Reports say so.
 *
 * Real daemon, real routes, real SSE. The browser's copy of `/api/away/stalls` is served by the
 * spec, as `inbox-stuck-actions.spec.ts` does, so a stall persists for as long as a step needs.
 * A pipeline halt is delivered as the `pipeline_upsert` frame the daemon's watcher sends, because
 * the ai-conductor integration that would observe one is hidden in this build.
 */

const EVIDENCE = artifactsDir("inbox-rules");

async function capture(target: Locator | Page, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-rules/${name}.png`);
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

/** Start one SDK session on a task and wait for its driver to bind it. */
async function startSession(daemon: DaemonHandle, title: string): Promise<Session> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title, intent: title.toLowerCase(), kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session: Session | undefined;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id);
    return Boolean(session?.agentSessionId);
  }, { timeout: 60_000 }).toBe(true);
  return session!;
}

/** Post a report the way the MCP `post_report` tool does. */
async function postReport(daemon: DaemonHandle, cwd: string, body: Record<string, unknown>): Promise<ReportItem> {
  const res = await fetch(`${daemon.baseURL}/mcp/reports`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, cwd, ...body }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json() as { report: ReportItem }).report;
}

/**
 * Park the dispatched SDK session on a permission prompt with the Notification hook alone, as
 * `attention-pills-agree.spec.ts` does: amber, with no terminal pane, so no Parked on a menu row
 * claims it and only the Waiting on you fallback does.
 */
async function parkOnPermissionPrompt(daemon: DaemonHandle): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/hooks/Notification`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      agent: "claude",
      ...await dispatchedSdkHookIdentity(daemon),
      env: {},
      message: "Claude needs your permission to use Bash",
    }),
  });
  expect(res.status, "the daemon accepted the hook").toBe(204);
}

/**
 * Turn the flag on the way an operator does, from Settings > Feature flags > Advanced. The suite's
 * dashboard stores an off for it (`legacyInbox`), as an operator who had switched it off.
 */
async function enablePreview(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  // Default-on, so its row is under Advanced, which starts collapsed.
  await page.getByRole("button", { name: /Advanced/, expanded: false }).click();
  await page.getByRole("button", { name: "Inbox in the title bar: off" }).click();
  await expect(page.getByRole("button", { name: "Inbox in the title bar: on" })).toBeVisible();
  await expect.poll(async () => (await api<{ config: { overrides: Record<string, boolean> } }>(daemon, "/api/feature-flags"))
    .config.overrides["inbox-title-bar"]).toBe(true);
}

/**
 * The title bar's Inbox mark, which under the preview carries the figures the `to answer`,
 * `to read` and `snoozed` segments carry with the flag off: its accessible name always spells the
 * action total in full ("N to answer"), and names unread reports and snoozed asks while there are
 * any.
 */
const inboxMark = (page: Page) => page.getByRole("button", { name: /^Inbox, / });
const MARK_FIGURES = {
  "to answer": /(\d+) to answer/,
  "to read": /(\d+) unread reports?/,
  snoozed: /(\d+) snoozed/,
} as const;

/**
 * One of the title bar's inbox figures. Under the preview it is read from the mark's accessible
 * name, 0 when the name leaves it out; with the flag off, from its segment, 0 when the segment is
 * hidden at zero.
 */
async function markFigure(page: Page, figure: keyof typeof MARK_FIGURES): Promise<number> {
  // The snapshot can replace the default Inbox mark with the saved legacy segments
  // during reload. Read whichever is present without waiting for a vanished button.
  const segment = page.locator(".pulse-seg", { hasText: figure }).locator(".pulse-n");
  const { label, count } = await inboxMark(page).or(segment).evaluateAll(([node]) => ({
    label: node?.getAttribute("aria-label"),
    count: node?.textContent,
  }));
  return label == null ? Number(count ?? 0) : Number(MARK_FIGURES[figure].exec(label)?.[1] ?? 0);
}

/** What opens the Inbox: the mark under the preview, an inbox segment with the flag off. */
const inboxOpener = (page: Page) =>
  inboxMark(page).or(page.locator("button.pulse-seg").filter({ hasText: /to answer|to read|snoozed/ })).first();

const inboxDialog = (page: Page) => page.getByRole("dialog", { name: "Attention inbox" });
const tabCount = (inbox: Locator, name: "All" | "To answer" | "To read" | "Snoozed") =>
  inbox.getByRole("tab", { name: new RegExp(`^${name}`) }).locator(".inbox-split-count");
const listOption = (inbox: Locator, text: string) =>
  inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option").filter({ hasText: text });

async function openInbox(page: Page): Promise<Locator> {
  const inbox = inboxDialog(page);
  const button = inboxOpener(page);
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  return inbox;
}

async function closeInbox(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(inboxDialog(page)).toBeHidden();
}

/** Go to Settings > Inbox in the same document, so frames already delivered stay in force. */
async function openInboxSettings(page: Page): Promise<void> {
  await page.evaluate(() => { window.location.hash = "#/settings/inbox"; });
  await expect(page.getByRole("heading", { name: "Inbox categories" })).toBeVisible();
}

function stall(sessionId: string, facts: StallFacts, reason: string, fingerprint: string): Stall {
  return { sessionId, kind: facts.kind, forMs: 21 * 60_000, reason, facts, fingerprint };
}
const unfinished = (session: Session, fingerprint: string) =>
  stall(
    session.id,
    { kind: "unfinished-work", task: session.task ? { id: session.task.id, title: session.task.title } : null, queueOpen: 0 },
    "idle 21m with work unfinished",
    fingerprint,
  );
const escalated = (id: string, fingerprint: string) =>
  stall(id, { kind: "escalated", text: "Approve the migration?" }, "escalated to you 6m ago, still unanswered", fingerprint);

/** Wait for the dashboard's next stall poll, so a served change has reached the fold. */
async function nextStallPoll(page: Page): Promise<void> {
  await page.waitForResponse((response) => response.url().endsWith("/api/away/stalls"), { timeout: 15_000 });
}

test.describe("Inbox categories", () => {
  test.use({ daemonEnv: { MC_E2E_HOLD_FIRST_TURN: "1" } });

  test("a category turned off leaves the list and its counts, and nothing else moves", async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    // Flag off: there is no Inbox category to open.
    await page.goto(`${daemon.baseURL}/#/settings/inbox`);
    await expect(page.getByRole("heading", { name: "Inbox categories" })).toHaveCount(0);
    await enablePreview(page, daemon);

    // Capture the event stream so the spec can deliver the watcher's frame for a halted run, and
    // note when the daemon's snapshot has reached it: the snapshot replaces every pipeline run
    // the dashboard holds, so a frame delivered before it is wiped as soon as it lands.
    type StreamWindow = Window & { inboxRulesStream?: EventSource; inboxRulesSnapshot?: boolean };
    await page.addInitScript(() => {
      const Native = window.EventSource;
      window.EventSource = class extends Native {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          if (String(url) !== "/events") return;
          const stream = window as StreamWindow;
          stream.inboxRulesStream = this;
          stream.inboxRulesSnapshot = false;
          this.addEventListener("message", (event) => {
            if (stream.inboxRulesStream !== this) return;
            try {
              if ((JSON.parse(event.data) as { type?: string }).type === "snapshot") stream.inboxRulesSnapshot = true;
            } catch { /* not a frame this spec reads */ }
          });
        }
      };
    });
    await page.reload();

    const title = "Check the Linter Config";
    const session = await startSession(daemon, title);
    await parkOnPermissionPrompt(daemon);
    const report = await postReport(daemon, session.cwd!, { title: "Lint rules audited", body: "Two rules disagree." });
    const run: PipelineRun = {
      provider: "ai-conductor", repoRoot: daemon.repo, slug: "fix-the-thing", worktree: null, tier: "L", track: "technical",
      steps: [], lastStep: "build_review", halt: { class: "needs-human", reason: "the build review found two blocking defects" },
      group: "building", prUrl: null, costTokens: null, updatedAt: Date.now(),
    };
    await expect.poll(() => page.evaluate(() => (window as StreamWindow).inboxRulesSnapshot === true)).toBe(true);
    await page.evaluate((event: ServerEvent) => {
      (window as StreamWindow).inboxRulesStream!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
    }, { type: "pipeline_upsert", run } as ServerEvent);

    await expect.poll(() => markFigure(page, "to answer")).toBe(2);
    await expect.poll(() => markFigure(page, "to read")).toBe(1);
    let inbox = await openInbox(page);
    await expect(tabCount(inbox, "To answer")).toHaveText("2");
    await expect(tabCount(inbox, "To read")).toHaveText("1");
    await expect(listOption(inbox, "the build review found two blocking defects")).toBeVisible();
    // The session is claimed only by the Waiting on you fallback: no parked menu row.
    await expect(listOption(inbox, "Claude needs your permission to use Bash")).toContainText("Waiting on you");
    await expect(inbox.getByRole("group", { name: "Parked on a menu" })).toHaveCount(0);
    await expect(listOption(inbox, report.title)).toBeVisible();
    await capture(inbox, "01-categories-all-on", page);
    await closeInbox(page);

    // Pipelines off: the halt leaves, and only the answer figures drop.
    await openInboxSettings(page);
    const pipelines = page.getByRole("checkbox", { name: "Pipelines", exact: true });
    await expect(pipelines).toBeChecked();
    await capture(page.locator(".settings-section", { has: page.getByRole("heading", { name: "Inbox categories" }) }), "02-settings-inbox", page);
    await pipelines.uncheck();
    await expect.poll(() => markFigure(page, "to answer")).toBe(1);
    expect(await markFigure(page, "to read")).toBe(1);
    inbox = await openInbox(page);
    await expect(tabCount(inbox, "To answer")).toHaveText("1");
    await expect(tabCount(inbox, "To read")).toHaveText("1");
    await expect(listOption(inbox, "the build review found two blocking defects")).toHaveCount(0);
    await closeInbox(page);

    // Reports off: the report and the to read figure go; the Waiting on you row and the answer
    // figures stay exactly as they were.
    await page.getByRole("checkbox", { name: "Reports", exact: true }).uncheck();
    await expect.poll(() => markFigure(page, "to read")).toBe(0);
    expect(await markFigure(page, "to answer")).toBe(1);
    inbox = await openInbox(page);
    await expect(listOption(inbox, report.title)).toHaveCount(0);
    await expect(inbox.locator(".modal-head")).not.toContainText("to read");
    await expect(tabCount(inbox, "To answer")).toHaveText("1");
    await expect(listOption(inbox, "Claude needs your permission to use Bash")).toContainText("Waiting on you");
    await capture(inbox, "03-reports-off", page);
    await closeInbox(page);

    // Reports on again: the report returns, unread.
    await page.getByRole("checkbox", { name: "Reports", exact: true }).check();
    await expect.poll(() => markFigure(page, "to read")).toBe(1);
    inbox = await openInbox(page);
    await expect(listOption(inbox, report.title)).toBeVisible();
    await expect(inbox.locator(".modal-head")).toContainText("1 to read");
    await closeInbox(page);

    // The category is the daemon's: a reload reads it back.
    const stored = await api<{ config: { inbox: { categories: Record<string, boolean> } } }>(daemon, "/api/ui/config");
    expect(stored.config.inbox.categories).toMatchObject({ pipelines: false, reports: true, stuck: true });
  });
});

test.describe("A Stuck row set aside", () => {
  test("Remind me later, Snoozed, the Stuck category, Show now, and Dismiss for a rule", async ({ dashboard: page, daemon }) => {
    test.setTimeout(240_000);
    const title = "Fix the Parser";
    const session = await startSession(daemon, title);
    const id = session.id;
    // Place the session out of Idle's Stalled span via a blocker so both `unfinished-work` and
    // `escalated` render as Stuck rows in the Inbox for rule-scoped snooze and dismissal checks.
    const blocked = await fetch(`${daemon.baseURL}/mcp/blocker`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
      body: JSON.stringify({
        env: {},
        sessionId: id,
        kind: "dependency",
        reason: "waiting on schema review",
        waitingOn: "platform",
        resumeWhen: "review lands",
      }),
    });
    expect(blocked.status, await blocked.clone().text()).toBe(200);
    // A report keeps the `to read` segment up, so the inbox can be opened from the title bar
    // while every answer figure is zero.
    await postReport(daemon, session.cwd!, { title: "Parser notes", body: "Kept open on purpose." });
    let served: Stall[] = [unfinished(session, "unfinished-1")];
    await serveStallPoll(page, () => served);
    const row = () => inboxDialog(page).getByRole("region", { name: `${title} is stuck` });

    // Flag off: the row has Dismiss and no Remind me later.
    await expect.poll(() => markFigure(page, "to answer"), { timeout: 20_000 }).toBe(1);
    let inbox = await openInbox(page);
    await expect(row()).toContainText("Idle with work open");
    await expect(row().getByRole("button", { name: /Remind me later/ })).toHaveCount(0);
    await closeInbox(page);

    await enablePreview(page, daemon);
    await expect.poll(() => markFigure(page, "to answer"), { timeout: 20_000 }).toBe(1);
    inbox = await openInbox(page);
    await expect(tabCount(inbox, "To answer")).toHaveText("1");
    const later = row().getByRole("button", { name: "Remind me later ▾" });
    await expect(later).toHaveAttribute("aria-expanded", "false");
    await later.click();
    const presets = row().getByRole("group", { name: "Remind me later" });
    await expect(presets.getByRole("button")).toHaveText(REVIEW_SNOOZE_DELAYS.map((delay) => delay.label));
    await capture(row(), "04-remind-me-later", page);
    await presets.getByRole("button", { name: "1 hour", exact: true }).click();

    // On Snoozed, with its return time; out of To answer and the title bar.
    await expect(tabCount(inbox, "Snoozed")).toHaveText("1");
    await expect(tabCount(inbox, "To answer")).toHaveText("0");
    await expect.poll(() => markFigure(page, "to answer")).toBe(0);
    await inbox.getByRole("tab", { name: /^Snoozed/ }).click();
    const snoozedRow = inbox.getByRole("region", { name: `Snoozed: ${title} is stuck` });
    await expect(snoozedRow).toContainText("Idle with work open");
    const returnTime = (await snoozedRow.locator(".snooze-when").innerText()).split(" · ")[0];
    expect(returnTime).toMatch(/^back /);
    await capture(inbox, "05-snoozed-tab", page);
    const stored = await api<{ snoozes: Array<{ itemId: string; rule: string }> }>(daemon, "/api/attention/snoozes");
    expect(stored.snoozes.map((s) => [s.itemId, s.rule])).toEqual([[`stuck:${id}`, "unfinished-work"]]);
    await closeInbox(page);

    // Stuck off: the entry leaves Snoozed and its count, and the snooze is kept.
    await openInboxSettings(page);
    await page.getByRole("checkbox", { name: "Stuck sessions", exact: true }).uncheck();
    await expect.poll(() => markFigure(page, "snoozed")).toBe(0);
    inbox = await openInbox(page);
    await expect(tabCount(inbox, "Snoozed")).toHaveText("0");
    await closeInbox(page);
    expect((await api<{ snoozes: unknown[] }>(daemon, "/api/attention/snoozes")).snoozes).toHaveLength(1);
    // Stuck on: the same entry, with the same return time.
    await page.getByRole("checkbox", { name: "Stuck sessions", exact: true }).check();
    await expect.poll(() => markFigure(page, "snoozed")).toBe(1);
    inbox = await openInbox(page);
    await expect(tabCount(inbox, "Snoozed")).toHaveText("1");
    await inbox.getByRole("tab", { name: /^Snoozed/ }).click();
    expect((await snoozedRow.locator(".snooze-when").innerText()).split(" · ")[0]).toBe(returnTime);

    // Show now: the stall persists and nothing else happens, and the row is back to answer.
    // Show now is the snoozed row's dialog default, so the keyboard presses it.
    const showNow = snoozedRow.getByRole("button", { name: "Show now", exact: true });
    await expect.soft(showNow).toHaveAttribute("data-dialog-default", "true");
    await test.step("Cmd+Enter presses the snoozed row's Show now: Snoozed drops to 0, To answer rises to 1 and the snooze is gone", async () => {
      await showNow.focus();
      await page.keyboard.press("ControlOrMeta+Enter");
      await expect(tabCount(inbox, "Snoozed")).toHaveText("0");
      await expect(tabCount(inbox, "To answer")).toHaveText("1");
      await expect.poll(() => markFigure(page, "to answer")).toBe(1);
      expect((await api<{ snoozes: unknown[] }>(daemon, "/api/attention/snoozes")).snoozes).toHaveLength(0);
    });

    // Dismiss for the rule: the row goes, and the same rule finding something new stays gone.
    await inbox.getByRole("tab", { name: /^To answer/ }).click();
    const dismiss = row().getByRole("button", { name: `Dismiss ${title} from the inbox` });
    await expect(dismiss).toHaveAccessibleDescription(
      "Remove this from the inbox without resolving it. It does not come back for this session under the Idle with work open rule",
    );
    await dismiss.click();
    await expect(row()).toHaveCount(0);
    await expect.poll(() => markFigure(page, "to answer")).toBe(0);
    served = [unfinished(session, "unfinished-2")];
    await nextStallPoll(page);
    await nextStallPoll(page);
    await expect(row()).toHaveCount(0);
    expect(await markFigure(page, "to answer")).toBe(0);

    // A second rule shows at once, and dismissing it leaves the first rule's in force. The
    // dismissal above moved on to the report, so the new row is chosen from the list.
    served = [escalated(id, "escalated-1")];
    await inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option", { name: /Foreman escalation unanswered/ })
      .click({ timeout: 15_000 });
    await expect(row()).toContainText("Foreman escalated: Approve the migration?", { timeout: 15_000 });
    await row().getByRole("button", { name: `Dismiss ${title} from the inbox` }).click();
    await expect(row()).toHaveCount(0);
    served = [unfinished(session, "unfinished-3")];
    await nextStallPoll(page);
    await nextStallPoll(page);
    await expect(row()).toHaveCount(0);
    expect(await markFigure(page, "to answer")).toBe(0);
    const dismissals = await api<{ dismissals: Array<{ itemId: string; occurrence: string }> }>(daemon, "/api/attention/dismissals");
    expect(dismissals.dismissals.map((d) => d.itemId).sort()).toEqual([
      `stuck:${id}:rule:escalated`,
      `stuck:${id}:rule:unfinished-work`,
    ]);
    await capture(inbox, "06-both-rules-dismissed", page);
  });
});

test.describe("A Stuck snooze coming back on its own", () => {
  // A sweep every quarter second and three-second snoozes, so the spec waits out an expiry.
  test.use({ daemonEnv: { MISSION_SNOOZE_SWEEP_MS: "250", MISSION_ATTENTION_SNOOZE_DELAY_MS: "3000" } });

  test("returns to the list with no click, reload or other event", async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    const title = "Fix the Parser";
    const session = await startSession(daemon, title);
    await serveStallPoll(page, () => [escalated(session.id, "escalated-1")]);
    await enablePreview(page, daemon);
    await expect.poll(() => markFigure(page, "to answer"), { timeout: 20_000 }).toBe(1);
    const inbox = await openInbox(page);
    const row = inbox.getByRole("region", { name: `${title} is stuck` });
    await row.getByRole("button", { name: "Remind me later ▾" }).click();
    await row.getByRole("group", { name: "Remind me later" }).getByRole("button", { name: "15 minutes", exact: true }).click();
    await expect(tabCount(inbox, "Snoozed")).toHaveText("1");
    await expect(tabCount(inbox, "To answer")).toHaveText("0");
    expect(await markFigure(page, "to answer")).toBe(0);

    // Nothing is touched from here: the daemon's sweep deletes the expired snooze and tells the
    // window, and the window's refetch is what brings the row back.
    await expect(tabCount(inbox, "Snoozed")).toHaveText("0", { timeout: 15_000 });
    await expect(tabCount(inbox, "To answer")).toHaveText("1");
    await expect.poll(() => markFigure(page, "to answer")).toBe(1);
    await expect(listOption(inbox, "Foreman escalation unanswered")).toBeVisible();
    await capture(inbox, "07-snooze-expired", page);
  });
});

test.describe("A report dismissed", () => {
  test("stays gone through a replaces post, unread, while another report is listed", async ({ dashboard: page, daemon }) => {
    test.setTimeout(150_000);
    const title = "Diagnose the Flaky Build";
    const session = await startSession(daemon, title);
    await enablePreview(page, daemon);
    const first = await postReport(daemon, session.cwd!, { title: "Build failure diagnosed", body: "Stale cache." });
    await expect.poll(() => markFigure(page, "to read")).toBe(1);
    const inbox = await openInbox(page);
    const card = inbox.getByRole("article", { name: `Report: ${first.title}` });
    await expect(card.getByRole("button", { name: first.title, exact: true })).toHaveAttribute("aria-expanded", "true");
    const dismiss = card.getByRole("button", { name: `Dismiss the report ${first.title} from the inbox` });
    await capture(card, "08-report-dismiss", page);
    await dismiss.click();
    await expect(listOption(inbox, first.title)).toHaveCount(0);
    await expect.poll(() => markFigure(page, "to read")).toBe(0);
    const stored = await api<{ dismissals: Array<{ itemId: string; occurrence: string }> }>(daemon, "/api/attention/dismissals");
    expect(stored.dismissals.map((d) => [d.itemId, d.occurrence])).toEqual([[`report:${first.rootId}`, "forever"]]);

    // A later version replaces it: still gone. Another report, posted after it, is listed, which
    // shows the window has taken in everything up to and including the replacement.
    const second = await postReport(daemon, session.cwd!, { title: "Build failure fixed", body: "Keyed the cache.", replaces: first.id });
    expect(second.rootId).toBe(first.rootId);
    const other = await postReport(daemon, session.cwd!, { title: "Unrelated finding", body: "Something else." });
    await expect.poll(() => markFigure(page, "to read")).toBe(1);
    await expect(listOption(inbox, other.title)).toBeVisible();
    await expect(listOption(inbox, second.title)).toHaveCount(0);
    // Not marked read: the daemon still holds it unread.
    const reports = await api<{ reports: ReportItem[] }>(daemon, `/api/sessions/${encodeURIComponent(session.id)}/reports`);
    const replacement = reports.reports.find((r) => r.id === second.id);
    expect(replacement, "the replacement report is stored").toBeDefined();
    expect(replacement!.readAt).toBeNull();
  });
});

test.describe("A report's author muted", () => {
  test("silences notifications only: the author's reports stay listed and counted", async ({ dashboard: page, daemon }) => {
    test.setTimeout(150_000);
    const title = "Audit the Lint Rules";
    const session = await startSession(daemon, title);
    await enablePreview(page, daemon);
    const first = await postReport(daemon, session.cwd!, { title: "Lint rules audited", body: "Two rules overlap." });
    await expect.poll(() => markFigure(page, "to read")).toBe(1);
    const inbox = await openInbox(page);
    const card = inbox.getByRole("article", { name: `Report: ${first.title}` });
    await expect(card.getByRole("button", { name: first.title, exact: true })).toHaveAttribute("aria-expanded", "true");
    await card.getByRole("button", { name: `Mute ${title}'s reports` }).click();

    // The daemon holds the mute, and the card says what it does under the preview.
    await expect.poll(async () => (await api<{ mutes: Array<{ authorKey: string }> }>(daemon, "/api/reports/mutes")).mutes
      .map((m) => m.authorKey)).toEqual([first.author.key]);
    await expect(card.getByText(`${title}'s reports are muted, so they raise no notification. Unmute in Settings > Reports.`, { exact: true }))
      .toBeVisible();
    await expect(card.getByRole("button", { name: `Mute ${title}'s reports` })).toHaveCount(0);
    await capture(card, "09-report-muted-still-listed", page);

    // Still listed and still counted, and a new report from the muted author joins it.
    await expect(listOption(inbox, first.title)).toBeVisible();
    await expect(tabCount(inbox, "To read")).toHaveText("1");
    expect(await markFigure(page, "to read")).toBe(1);
    const second = await postReport(daemon, session.cwd!, { title: "Overlap removed", body: "Dropped the duplicate rule." });
    await expect(listOption(inbox, second.title)).toBeVisible();
    await expect(tabCount(inbox, "To read")).toHaveText("2");
    await expect.poll(() => markFigure(page, "to read")).toBe(2);
    await closeInbox(page);

    // Settings > Reports describes a mute as notification-only and lists the muted agent.
    await page.evaluate(() => { window.location.hash = "#/settings/reports"; });
    const reports = page.getByRole("region", { name: "Reports" });
    await expect(reports.getByText("its reports raise no notification, and they stay listed in the inbox and in its conversation.", { exact: false }))
      .toBeVisible();
    await expect(page.getByRole("list", { name: "Muted agents" }).getByText(title, { exact: false })).toBeVisible();
  });
});
