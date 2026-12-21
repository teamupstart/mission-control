import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { EventSource } from "eventsource";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { REPORT_COUNTS_EVENT } from "../../src/shared/daemon-protocol.ts";
import type { Stall } from "../../src/shared/stall.ts";
import type { MissionReport, Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: with the `inbox-title-bar` flag on, the daemon computes the Inbox figure
 * itself, so the desktop tray and dock can show it with no dashboard window open, and it is the
 * same number the dashboard's Inbox counts.
 *
 * - **No dashboard window.** The daemon's real stall detector raises an unanswered escalation stall, a
 *   Stuck row. Subscribed to `/events` as the tray is, the spec snoozes that row: a counts event
 *   arrives one lower. Then, with no other request from the spec, the daemon's sweep clears the
 *   expired snooze and a counts event arrives one higher again.
 * - **Dashboard agreement.** The Inbox's **To answer** tab count equals `/api/report/counts`
 *   `inbox.asks`, with the dashboard's dismissals readable and the daemon not held.
 *
 * Real daemon, real detector, real sweep, real routes and the built dashboard; the agent is the
 * suite's fake, settled idle with an unanswered Foreman escalation so the Stuck row belongs to the
 * Inbox.
 */

// A sweep every quarter second and three-second snoozes let the spec wait out an automatic expiry.
test.use({
  daemonEnv: {
    MISSION_SNOOZE_SWEEP_MS: "250",
    MISSION_ATTENTION_SNOOZE_DELAY_MS: "3000",
  },
});

const EVIDENCE = artifactsDir("inbox-daemon-figures");

async function capture(target: Locator, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-daemon-figures/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

type Counts = MissionReport["counts"];

/** The daemon's counts stream, read the way the tray reads it. */
function countsStream(daemon: DaemonHandle) {
  const frames: Counts[] = [];
  const source = new EventSource(`${daemon.baseURL}/events?${REPORT_COUNTS_EVENT}=1`);
  source.addEventListener(REPORT_COUNTS_EVENT, (event) => frames.push(JSON.parse(event.data) as Counts));
  return { frames, close: () => source.close() };
}

const inboxDialog = (page: Page) => page.getByRole("dialog", { name: "Attention inbox" });

/** Open the Inbox from the title bar: the pulse segments, or the Inbox mark once it replaces them. */
async function openInbox(page: Page): Promise<Locator> {
  const inbox = inboxDialog(page);
  const entry = page.locator("button.pulse-seg").filter({ hasText: /to answer|to read|snoozed/ })
    .or(page.getByRole("button", { name: /^Inbox\b/ }))
    .first();
  await expect(async () => {
    if (!(await inbox.isVisible())) await entry.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

test("the daemon's Inbox figure follows a snooze and its automatic expiry on /events, and equals the To answer tab", async ({ daemon, browser }) => {
  test.setTimeout(300_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "inbox-title-bar", enabled: true }, "PUT");
  await api(daemon, "/api/away", { detectStalls: true, stallEscalationMinutes: 1 }, "PUT");

  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Quiet parser rewrite", intent: "quiet parser rewrite", kind: "ship",
    agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session: Session | undefined;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id);
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  const id = session!.id;
  await api(daemon, `/api/sessions/${encodeURIComponent(id)}/note`, {
    disposition: "escalated",
    brief: "Approve the parser rewrite?",
  }, "PUT");

  // The real detector raises the escalation stall once the threshold's floor has passed.
  await expect.poll(async () => {
    const stalls = await api<Stall[]>(daemon, "/api/away/stalls");
    return stalls.find((s) => s.sessionId === id)?.kind ?? null;
  }, { timeout: 200_000, intervals: [2_000] }).toBe("escalated");

  // No page is open in this step: only the counts stream, as the tray subscribes to it.
  const stream = countsStream(daemon);
  try {
    await expect.poll(() => stream.frames.at(-1)?.inbox?.asks ?? null, { timeout: 15_000 }).not.toBeNull();
    const before = stream.frames.at(-1)!.inbox!;
    expect(before.held).toBe(false);
    expect(before.asks).toBeGreaterThanOrEqual(1);

    await api(daemon, "/api/attention/snoozes", { itemId: `stuck:${id}`, rule: "escalated", delay: "15m" });
    await expect.poll(() => stream.frames.at(-1)?.inbox?.asks, { timeout: 15_000 }).toBe(before.asks - 1);
    const snoozedAt = stream.frames.length;

    // Nothing from the spec from here on: the sweep clears the expired snooze, its broadcast
    // invalidates the counts, and the stream carries the figure back up.
    await expect.poll(() => stream.frames.at(-1)?.inbox?.asks, { timeout: 30_000 }).toBe(before.asks);
    expect(stream.frames.length).toBeGreaterThan(snoozedAt);
    const stored = await api<{ snoozes: unknown[] }>(daemon, "/api/attention/snoozes");
    expect(stored.snoozes, "the daemon's sweep deleted the expired snooze").toHaveLength(0);
  } finally {
    stream.close();
  }

  // Dashboard agreement: the To answer tab counts what the daemon publishes.
  const page = await browser.newPage();
  try {
    await page.goto(`${daemon.baseURL}/#/fleet`);
    const inbox = await openInbox(page);
    const tab = inbox.getByRole("tab", { name: /^To answer/ }).locator(".inbox-split-count");
    await expect(inbox.getByRole("listbox", { name: "Inbox items" }).getByRole("option").filter({ hasText: "Quiet parser rewrite" }))
      .toBeVisible({ timeout: 20_000 });
    await expect(async () => {
      const counts = await api<Counts>(daemon, "/api/report/counts");
      expect(counts.inbox?.held).toBe(false);
      expect(Number(await tab.innerText())).toBe(counts.inbox?.asks);
    }).toPass({ timeout: 20_000 });
    await capture(inbox, "01-to-answer-equals-daemon", page);
  } finally {
    await page.close();
  }
});
