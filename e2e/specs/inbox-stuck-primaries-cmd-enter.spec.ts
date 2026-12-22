import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page, Request } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { serveStallPoll } from "../fixtures/stall-poll.ts";
import type { Stall, StallFacts } from "../../src/shared/stall.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: a stuck-session row's primary button is the Inbox entry's default, so Cmd+Enter
 * presses it exactly as a click does. Each primary a stall can offer is driven by keyboard here and
 * its real effect observed: Continue and Push send the agent their fixed message through the
 * daemon, and Resubmit asks the daemon to reopen the parked run. An empty message box on the row
 * swallows the shortcut instead of letting it reach the primary.
 *
 * Real daemon, routes and SSE, the built dashboard and the suite's fake agent. The stall list is
 * served by the spec (`serveStallPoll`) so each rule is raised without waiting out the detector;
 * the session is parked on a blocker, which is what puts Idle's rules in front as Stuck rows.
 */

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

const stall = (sessionId: string, facts: StallFacts, reason: string, fingerprint: string): Stall =>
  ({ sessionId, kind: facts.kind, forMs: 21 * 60_000, reason, facts, fingerprint });

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const button = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

/** One idle session parked on a blocker, the served stall list, and the helpers to show a row and press its primary. */
async function stuckSetup(page: Page, daemon: DaemonHandle) {
  const title = "Fix the parser";
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title, intent: "fix the parser", kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  const id = session.id;
  // Out of Idle's Stalled span, so each rule renders as a Stuck row in the Inbox.
  const blocked = await fetch(`${daemon.baseURL}/mcp/blocker`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, sessionId: id, kind: "dependency", reason: "waiting on schema review", waitingOn: "platform", resumeWhen: "review lands" }),
  });
  expect(blocked.status, await blocked.clone().text()).toBe(200);

  let served: Stall[] = [];
  await serveStallPoll(page, () => served);
  const posts: Array<{ path: string; kind?: string }> = [];
  page.on("request", (request: Request) => {
    if (request.method() !== "POST") return;
    const body = request.postDataJSON() as { kind?: string } | null;
    posts.push({ path: decodeURIComponent(new URL(request.url()).pathname), kind: body?.kind });
  });
  /** What the daemon was asked to tell the agent: free-form messages and the fixed ones (Continue, Push). */
  const sends = () => posts.filter((post) => post.path === `/api/sessions/${id}/send` || post.path === `/api/sessions/${id}/inbox-message`).length;
  const fixedKinds = () => posts.filter((post) => post.path === `/api/sessions/${id}/inbox-message`).map((post) => post.kind);
  const row = () => page.getByRole("dialog", { name: "Attention inbox" }).getByRole("region", { name: `${title} is stuck` });
  /** Serve one stall and open the Inbox on its row. */
  const show = async (next: Stall, reason: string) => {
    served = [next];
    await expect(async () => {
      await openInbox(page);
      await expect(row()).toContainText(reason, { timeout: 3000 });
    }).toPass({ timeout: 45_000 });
  };
  /** Press the row's primary from the keyboard. Whether it is the row's default is recorded softly, so the press is always made. */
  const pressPrimary = async (button: string) => {
    const primary = row().getByRole("button", { name: button, exact: true });
    await expect.soft(primary).toHaveAttribute("data-dialog-default", "keep-open");
    await primary.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
  };
  return { id, task, title, row, show, pressPrimary, sends, fixedKinds };
}

// Nudge is the primary of a silent session that is still working, and the Inbox never lists a
// working session, so no Inbox row can offer it; its default marker is asserted in test/stuck-card.test.ts.

test("Cmd+Enter presses Continue on a stuck row, and the row's empty message box swallows it", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const { id, task, title, row, show, pressPrimary, sends, fixedKinds } = await stuckSetup(page, daemon);
  await show(
    stall(id, { kind: "unfinished-work", task: { id: task.id, title }, queueOpen: 0 }, "idle 21m with work unfinished", "unfinished-1"),
    "idle 21m with work unfinished",
  );
  await row().getByRole("textbox", { name: `Message ${title}` }).click();
  const before = sends();
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.waitForTimeout(500);
  expect(sends(), "an empty message box swallows the shortcut").toBe(before);
  await pressPrimary("Continue");
  await expect.poll(sends).toBe(before + 1);
  expect(fixedKinds()).toEqual(["continue"]);
});

test("Cmd+Enter presses Push on a review waiting for a pushed head", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const { id, show, pressPrimary, sends, fixedKinds } = await stuckSetup(page, daemon);
  await show(
    stall(id, {
      kind: "workflow-parked", runId: "run-push", workflowName: "No-Mistakes Review", status: "waiting_for_new_head",
      round: 2, resubmittable: false, unpushedCommits: 2, externalSource: null,
    }, "review waiting on a pushed head", "parked-push"),
    "review waiting on a pushed head",
  );
  const before = sends();
  await pressPrimary("Tell it to push");
  await expect.poll(sends).toBe(before + 1);
  expect(fixedKinds()).toEqual(["push"]);
});

test("Cmd+Enter presses Resubmit on a parked run, and the request names that run", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const { id, show, pressPrimary } = await stuckSetup(page, daemon);
  await page.route("**/api/workflow-runs/run-resubmit/resubmit", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await show(
    stall(id, {
      kind: "workflow-parked", runId: "run-resubmit", workflowName: "No-Mistakes Review", status: "waiting_for_session",
      round: 2, resubmittable: true, unpushedCommits: 0, externalSource: null,
    }, "review round ready to resubmit", "parked-resubmit"),
    "review round ready to resubmit",
  );
  // Started once the row is ready, so the wait's own clock does not run down while the row loads.
  const resubmitted = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/workflow-runs/run-resubmit/resubmit"), { timeout: 20_000 });
  await pressPrimary("Resubmit");
  await resubmitted;
});
