import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { handOver, hasTmux, PANE_AGENT_DAEMON, paneSession, sessionIdle, startPaneAgent } from "../fixtures/pane-agent.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Task shaping at dispatch, from the Dispatch button to what the session shows.
 *
 * Only this layer connects the pieces: a click files the task, the daemon provisions it and
 * calls a real `command` shaper process, the pending tile names the step while it runs, the
 * worker's turn one carries the section, the record lands on the task over SSE, and the conversation
 * line, its viewer, the header mark and the board marker draw it - or, for a launch whose record names another
 * session, draw nothing.
 *
 * A backlog task handed over to an agent that is already running (`TaskManager.assign`) is
 * shaped too, and its record has to land on the session that took the turn: the last block
 * hands two tasks in turn to one live pane agent and reads what each showed.
 *
 * No model tokens: the agents are the suite's fakes, and the shaper is
 * `e2e/fixtures/fake-shaper.mjs`, which answers from a fixed script.
 */

const SHAPER = fileURLToPath(new URL("../fixtures/fake-shaper.mjs", import.meta.url));
const EVIDENCE = artifactsDir("task-shaping");

async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/task-shaping/${name}.png`);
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

/** The flag on, and one enabled `command` shaper, at the select stage unless a router is named. */
async function registerShaper(
  daemon: DaemonHandle,
  id: string,
  label: string,
  args: string[],
  timeoutMs = 30_000,
  stage: "select" | "route" = "select",
): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  // A long step, so a held shaper is released by the spec rather than by the deadline.
  await api(daemon, "/api/shaping", { kind: "settings", limits: { deadlineMs: 60_000 } }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: { id, label, stage, timeoutMs, transport: { type: "command", command: process.execPath, args: [SHAPER, ...args] } },
  }, "PUT");
  await api(daemon, "/api/shaping", { kind: "enable", id, enabled: true }, "PUT");
}

async function useLayout(page: Page, daemon: DaemonHandle, layout: "board" | "console"): Promise<void> {
  await api(daemon, "/api/ui/config", { layout }, "PUT");
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
}

/** Dispatch from the modal, as an operator does, and return the task it filed. */
async function dispatch(page: Page, daemon: DaemonHandle, intent: string, title: string): Promise<{ id: string }> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: /^Backlog details/ }).click();
  await dialog.getByPlaceholder("summarized from the task if left blank").fill(title);
  const created = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/api/tasks");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const response = await created;
  expect(response.ok(), `dispatching answered ${response.status()}`).toBe(true);
  await expect(dialog).toBeHidden();
  return await response.json() as { id: string };
}

/** Every user turn the fake Claude recorded under this daemon's home. */
function recordedUserTurns(daemon: DaemonHandle): string[] {
  const root = join(daemon.home, ".claude", "projects");
  if (!existsSync(root)) return [];
  const turns: string[] = [];
  for (const project of readdirSync(root)) {
    for (const file of readdirSync(join(root, project)).filter((name) => name.endsWith(".jsonl"))) {
      for (const line of readFileSync(join(root, project, file), "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
          if (record.type !== "user") continue;
          const content = record.message?.content;
          turns.push(typeof content === "string" ? content : JSON.stringify(content));
        } catch {
          // A line still being written; the next poll reads it whole.
        }
      }
    }
  }
  return turns;
}

/**
 * The daemon's worktree occupancy check refusing on a loaded host: it found a process that was
 * exiting as it listed them (`src/server/worktrees/occupancy.ts`, "cwd listing omitted N ps-listed
 * PID"), so it would not release or acquire the worktree. That exact refusal is the only failure the
 * relaunch below retries; anything else, a 409 for another reason or a launch that fell back to the
 * backlog for another reason, fails the test.
 */
const OCCUPANCY_REFUSAL = /native worktree (release refused|acquisition outcome is unknown)[^]*cwd listing omitted \d+ ps-listed PIDs?/;

function isOccupancyRefusal(error: unknown): boolean {
  return error instanceof Error && OCCUPANCY_REFUSAL.test(error.message);
}

function sessionRail(page: Page, title: string): Locator {
  return page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: title });
}

test("a shaped dispatch shows Shaping context, then the context its session received", async ({ dashboard, daemon }) => {
  const gate = join(daemon.home, "release-shaper");
  await registerShaper(daemon, "acme-guidance", "Acme guidance", ["ok", "--wait", gate]);
  await useLayout(dashboard, daemon, "console");
  const title = "Add idempotent charges";
  const task = await dispatch(dashboard, daemon, "Make charging idempotent.", title);

  // While the shaper is held, the pending row names the step.
  const starting = dashboard.getByRole("list", { name: "Starting" });
  const row = starting.getByRole("listitem").filter({ hasText: title });
  await expect(row).toContainText("Shaping context", { timeout: 30_000 });
  await shoot(dashboard, "shaping-context-pending", starting);
  writeFileSync(gate, "");

  // The worker's first prompt ends with the Task context section, after the operator's words.
  const turnOne = () => recordedUserTurns(daemon).find((turn) => turn.includes("Make charging idempotent.")) ?? "";
  await expect.poll(turnOne, { timeout: 60_000 })
    .toMatch(/Make charging idempotent\.[\s\S]*## Task context[\s\S]*### Acme guidance: Idempotent charges[\s\S]*### Acme guidance: Retry budget/);
  const sentSection = turnOne().slice(turnOne().indexOf("## Task context"));

  await sessionRail(dashboard, title).click();
  // The review opens from the "details" link that ends the card's line in the conversation. The
  // header carries no Context chip: an OK launch draws nothing there.
  const detail = dashboard.locator(".console-detail");
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  const card = yours.getByRole("group", { name: "Task context" });
  const detailsLink = yours.getByRole("button", { name: "details", exact: true });
  await expect(detailsLink).toBeVisible({ timeout: 30_000 });
  await expect(detail.getByRole("button", { name: /^Context/ })).toHaveCount(0);
  await shoot(dashboard, "context-details-link", detail);
  await detailsLink.click();
  const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
  await expect(viewer).toBeVisible();
  // It opens on the delivered text: the section exactly as turn one carried it, shown whole
  // rather than split back into entries.
  await expect(viewer.getByRole("tab", { name: "Delivered text" })).toHaveAttribute("aria-selected", "true");
  const delivered = viewer.getByRole("region", { name: "Delivered in turn one" });
  await expect(delivered).toContainText("## Task context");
  const deliveredText = await delivered.locator("pre").innerText();
  expect(deliveredText.trim()).toBe(sentSection.trim());
  // The text scrolls on its own, so it is a named region a keyboard can tab into.
  const deliveredScroll = delivered.getByRole("region", { name: "Delivered text" });
  await deliveredScroll.focus();
  await expect(deliveredScroll).toBeFocused();
  await expectContentClearsBorder(viewer);
  await shoot(dashboard, "context-viewer", viewer);
  // The per-shaper facts are one tab over.
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await expect(viewer.getByRole("listitem", { name: "Acme guidance: Answered" })).toContainText("version e2e-1");
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();
  // A mouse click on "details" opened the dialog and left the card closed: the button is the
  // disclosure's sibling, so it never toggles it.
  expect(await card.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  // The keyboard reaches it the same way: Enter and Space open the dialog, and the card stays closed.
  for (const key of ["Enter", "Space"]) {
    await detailsLink.focus();
    await dashboard.keyboard.press(key);
    await expect(viewer).toBeVisible();
    await viewer.getByRole("button", { name: "Close" }).click();
    await expect(viewer).toBeHidden();
    expect(await card.evaluate((el) => (el as HTMLDetailsElement).open), `${key} left the card closed`).toBe(false);
  }

  // In the conversation the launch turn still reads exactly the request, and the section it
  // carried is one collapsed line under it that says who answered and what came back, and opens
  // to the viewer's text.
  await expect(yours).toHaveCount(1);
  await expect(yours.locator(".turn-text")).toHaveText("Make charging idempotent.");
  await expect(card.locator("summary")).toHaveText(/^Task context · Acme guidance e2e-1 added 2 entries · \d+(\.\d)? (B|KiB) · \d+(\.\d)? (ms|s)$/);
  const cardText = card.getByRole("region", { name: "Task context as delivered" });
  await expect(cardText).toBeHidden();
  await shoot(dashboard, "conversation-card-collapsed", detail);
  await card.locator("summary").click();
  await expect(cardText).toContainText("### Acme guidance: Idempotent charges");
  expect((await cardText.innerText()).trim()).toBe(deliveredText.trim());
  await shoot(dashboard, "conversation-card-open", detail);
  // Per-shaper outcomes stay in the viewer, one click from the card.
  await expect(card.getByRole("button", { name: "Open details" })).toHaveCount(0);
  await detailsLink.click();
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await expect(viewer.getByRole("listitem", { name: "Acme guidance: Answered" })).toBeVisible();
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();

  // The terminal rendering draws the same card under the same command line.
  const conversationView = detail.getByRole("button", { name: "Conversation view" });
  await conversationView.click();
  await dashboard.getByRole("menuitemradio", { name: "Terminal" }).click();
  await expect(detail.getByRole("region", { name: "Conversation terminal" })).toBeVisible();
  await expect(yours.locator(".pty-command")).toHaveText("Make charging idempotent.");
  await expect(yours.getByRole("group", { name: "Task context" }).locator("summary")).toHaveText(/^Task context · Acme guidance e2e-1 added 2 entries/);
  // The terminal rendering ends its line with the same button.
  await expect(yours.getByRole("button", { name: "details", exact: true })).toBeVisible();
  await shoot(dashboard, "conversation-card-terminal", detail);
  await conversationView.click();
  await dashboard.getByRole("menuitemradio", { name: "Chat" }).click();

  // Task reads carry the same record, for the session it describes.
  const read = (await api<Array<{ id: string; sessionId: string | null; shaping?: { state: string; sessionId: string } }>>(daemon, "/api/tasks"))
    .find((entry) => entry.id === task.id);
  expect(read?.shaping).toMatchObject({ state: "ok", sessionId: read?.sessionId });

  // Switched off live, the card leaves with its details button, with no reload, and the turn is unchanged.
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: false }, "PUT");
  await expect(detailsLink).toHaveCount(0);
  await expect(yours.getByRole("group", { name: "Task context" })).toHaveCount(0);
  await expect(yours.locator(".turn-text")).toHaveText("Make charging idempotent.");
});

test("context read from files, each ending in a newline, still folds into the card under a Claude launch turn", async ({ dashboard, daemon }) => {
  // Claude's transcript parser trims each user turn and cuts runs of three or more newlines to
  // two. A section that kept a file's own newlines never matched the parsed turn, so the whole
  // composed prompt was drawn as the turn's text, with no card.
  await registerShaper(daemon, "repo-files", "Repository files", ["file"]);
  await useLayout(dashboard, daemon, "console");
  const title = "Follow the repository guidance";
  await dispatch(dashboard, daemon, "Tidy the payment helpers.", title);

  const turnOne = () => recordedUserTurns(daemon).find((turn) => turn.includes("Tidy the payment helpers.")) ?? "";
  await expect.poll(turnOne, { timeout: 60_000 }).toContain("### Repository files: docs/style.md");
  // What the worker received has no gap the parser would fold, and does not end in a newline.
  expect(turnOne()).not.toMatch(/\n{3,}/);
  expect(turnOne()).toMatch(/Name things plainly\.$/);

  await sessionRail(dashboard, title).click();
  const detail = dashboard.locator(".console-detail");
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  await expect(yours).toHaveCount(1, { timeout: 30_000 });
  const card = yours.getByRole("group", { name: "Task context" });
  await expect(card.locator("summary")).toHaveText(/^Task context · Repository files e2e-file-1 added 2 entries · /, { timeout: 30_000 });
  // The turn reads exactly the request: neither the launch contract nor the section is prose.
  await expect(yours.locator(".turn-text")).toHaveText("Tidy the payment helpers.");
  await expect(yours.locator(".turn-text")).not.toContainText("## Task context");
  await shoot(dashboard, "file-context-card-collapsed", detail);
  await card.locator("summary").click();
  const cardText = card.getByRole("region", { name: "Task context as delivered" });
  await expect(cardText).toContainText("### Repository files: AGENTS.md");
  await expect(cardText).toContainText("Prefer small functions.");
  await expect(cardText).toContainText("Name things plainly.");
  await shoot(dashboard, "file-context-card-open", detail);
});

test("a launch whose delivered text cannot be loaded still shows its card, saying so, until the route answers again", async ({ dashboard, daemon }) => {
  await registerShaper(daemon, "acme-guidance", "Acme guidance", ["ok"]);
  await useLayout(dashboard, daemon, "console");
  // The card's one read fails, as it would across a daemon restart. The fetch resolves to no view
  // rather than rejecting, so the card must leave loading and say the text is unavailable.
  const shapingRoute = "**/api/tasks/*/shaping";
  let refused = 0;
  await dashboard.route(shapingRoute, async (route) => {
    refused += 1;
    await route.fulfill({ status: 500, contentType: "application/json", body: "{\"error\":\"unavailable\"}" });
  });
  const title = "Charge once";
  await dispatch(dashboard, daemon, "Charge each key once.", title);
  // Select the session only once it took its launch turn: before that the rail row is the
  // launch placeholder, and a click on it can land on a row the adopted session replaces.
  const turnOne = () => recordedUserTurns(daemon).find((turn) => turn.includes("Charge each key once.")) ?? "";
  await expect.poll(turnOne, { timeout: 60_000 }).toContain("## Task context");

  await sessionRail(dashboard, title).click();
  const detail = dashboard.locator(".console-detail");
  await expect(detail).toBeVisible();
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  await expect(yours).toHaveCount(1, { timeout: 60_000 });
  await expect(yours.locator(".turn-text")).toHaveText("Charge each key once.");
  const card = yours.getByRole("group", { name: "Task context" });
  await expect(card.locator("summary")).toHaveText(/^Task context · Acme guidance e2e-1 added 2 entries/, { timeout: 30_000 });
  expect(refused, "the card asked for the delivered text").toBeGreaterThan(0);
  await card.locator("summary").click();
  await expect(card.getByRole("note")).toHaveText("The delivered text could not be loaded for this launch.");
  await expect(card.getByRole("region", { name: "Task context as delivered" })).toHaveCount(0);

  // Not stuck: once the route answers, the next read shows the text.
  await dashboard.unroute(shapingRoute);
  await dashboard.reload();
  await sessionRail(dashboard, title).click();
  const again = dashboard.locator(".console-detail").locator('.transcript-log article[aria-label="you"]').getByRole("group", { name: "Task context" });
  await again.locator("summary").click();
  await expect(again.getByRole("region", { name: "Task context as delivered" })).toContainText("### Acme guidance: Idempotent charges");
});

test("a skills-only launch whose text cannot be loaded keeps its card, and its viewer never says nothing was added", async ({ dashboard, daemon }) => {
  await registerShaper(daemon, "skill-router", "Skill router", ["route", "lint-fix:during,wrap-notes:after-work"], 30_000, "route");
  await useLayout(dashboard, daemon, "console");
  // A skills-only launch counts no entries but delivered its skills section, so a failed read of
  // it is unavailable rather than a launch that added nothing.
  const shapingRoute = "**/api/tasks/*/shaping";
  let refused = 0;
  await dashboard.route(shapingRoute, async (route) => {
    refused += 1;
    await route.fulfill({ status: 500, contentType: "application/json", body: "{\"error\":\"unavailable\"}" });
  });
  const title = "Fix the lint";
  await dispatch(dashboard, daemon, "Fix the lint.", title);

  await sessionRail(dashboard, title).click();
  const detail = dashboard.locator(".console-detail");
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  await expect(yours).toHaveCount(1, { timeout: 60_000 });
  const card = yours.getByRole("group", { name: "Task context" });
  await expect(card.locator("summary")).toHaveText(/^Task context · Skill router e2e-route-1 routed 2 skills \(lint-fix, wrap-notes\)/, { timeout: 30_000 });
  expect(refused, "the card asked for the delivered text").toBeGreaterThan(0);
  await card.locator("summary").click();
  await expect(card.getByRole("note")).toHaveText("The delivered text could not be loaded for this launch.");

  await yours.getByRole("button", { name: "details", exact: true }).click();
  const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
  await expect(viewer.getByRole("note").filter({ hasText: "could not be loaded" })).toBeVisible();
  await expect(viewer).not.toContainText("No context was added to turn one.");
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();
});

test("a slow shaper still launches and shows Context degraded, and a redispatch without it shows nothing", async ({ dashboard, daemon }) => {
  // Two dispatches and a restart of the launch in one test: the default 120 s ran out on a loaded host.
  test.setTimeout(180_000);
  await registerShaper(daemon, "slow-guidance", "Slow guidance", ["slow", "20000"], 1500);
  await useLayout(dashboard, daemon, "board");
  const title = "Tune the retry worker";
  const task = await dispatch(dashboard, daemon, "Tune the retry worker's backoff.", title);

  // The launch is not held by the shaper: the session lands, and its card says what happened.
  const tile = dashboard.locator("section.board-col .tile:not(.pend-tile)", { hasText: title });
  await expect(tile).toBeVisible({ timeout: 60_000 });
  const marker = tile.getByText("context degraded");
  await expect(marker).toBeVisible({ timeout: 30_000 });
  // The flag is only a tooltip trigger, and the tooltip gives it the tab stop a keyboard needs.
  await expect(marker).toHaveAttribute("tabindex", "0");
  // The whole board: a live tile re-renders as its session reports, so a frame of the element
  // alone can be taken from a node that was just replaced.
  await shoot(dashboard, "degraded-board-marker");

  await useLayout(dashboard, daemon, "console");
  await sessionRail(dashboard, title).click();
  await expect(sessionRail(dashboard, title).getByRole("img", { name: "Context degraded" })).toBeVisible();
  const detail = dashboard.locator(".console-detail");
  const mark = detail.getByRole("button", { name: "Context degraded", exact: true });
  await expect(mark).toBeVisible();
  await expect(mark).toHaveText("◬");
  await shoot(dashboard, "degraded-head-mark", detail);
  // The launch delivered nothing, but its line is still a card: the mark takes the reader to it,
  // flashes the turn and opens it, without opening a dialog.
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  const line = yours.getByRole("group", { name: "Task context" });
  await expect(line.locator("summary")).toContainText("nothing was added to this turn");
  expect(await line.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await mark.click();
  await expect(yours).toHaveClass(/is-flashed/);
  await expect(line).toHaveAttribute("open", "");
  await expect(line.getByRole("note")).toContainText("Nothing was added to this turn.");
  await expect(line).toBeInViewport();
  await expect(dashboard.getByRole("dialog", { name: "Context this session received" })).toHaveCount(0);
  await yours.getByRole("button", { name: "details", exact: true }).click();
  const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
  await expect(viewer.getByText("No context was added to turn one.")).toBeVisible();
  await expectContentClearsBorder(viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await expect(viewer.getByRole("listitem", { name: "Slow guidance: Timed out" })).toContainText("Timed out after 1.5 s.");
  await shoot(dashboard, "degraded-viewer", viewer);
  await viewer.getByRole("button", { name: "Close" }).click();

  // Back to the backlog, the shaper switched off, and the same task dispatched again.
  const firstSession = (await api<Array<{ id: string; sessionId: string | null }>>(daemon, "/api/tasks"))
    .find((entry) => entry.id === task.id)?.sessionId;
  // Requeueing releases the cancelled session's worktree. On a loaded host the daemon's occupancy
  // check can find a process that was exiting as it listed them and answer 409 "resources remain
  // tracked", even after its own retry; the operator's answer is to click again, so the test does.
  await expect.poll(async () => {
    try {
      await api(daemon, `/api/tasks/${task.id}/requeue`, {});
      return "requeued";
    } catch (error) {
      if (!isOccupancyRefusal(error)) throw error;
      return "retry";
    }
  }, { timeout: 60_000, intervals: [1_000] }).toBe("requeued");
  await api(daemon, "/api/shaping", { kind: "enable", id: "slow-guidance", enabled: false }, "PUT");
  // The operator launching it by hand: a requeued task is held from autopilot until then. Acquiring
  // the worktree can fail the same way releasing it can on a loaded host (see above): the task then
  // lands back in the backlog with the reason on its card, and the operator launches it again.
  const launched = async (): Promise<string | null> => {
    const current = (await api<Array<{ id: string; status: string; sessionId: string | null; error?: string | null; launchFailure?: unknown }>>(daemon, "/api/tasks"))
      .find((entry) => entry.id === task.id);
    if (current?.status === "running" && current.sessionId !== firstSession) return current.sessionId;
    // Back in the backlog with no recorded failure is the moment before the launch starts. With one,
    // launch again only if it is the occupancy refusal; any other launch failure is a real failure.
    if (current?.status === "backlog" && (current.launchFailure || current.error)) {
      if (!OCCUPANCY_REFUSAL.test(current.error ?? "")) {
        throw new Error(`the relaunch failed for a reason other than the occupancy refusal: ${current.error ?? "(no reason recorded)"}`);
      }
      await api(daemon, `/api/tasks/${task.id}/dispatch`, { overrideDisabled: true }).catch((error: unknown) => {
        if (!isOccupancyRefusal(error)) throw error;
      });
    }
    return null;
  };
  await api(daemon, `/api/tasks/${task.id}/dispatch`, { overrideDisabled: true });
  await expect.poll(launched, { timeout: 90_000, intervals: [1_000] }).not.toBeNull();
  await sessionRail(dashboard, title).first().click();
  await expect(dashboard.locator(".console-detail")).toBeVisible();
  await expect(dashboard.locator(".console-detail").getByRole("button", { name: /^Context/ })).toHaveCount(0);
  await expect(sessionRail(dashboard, title).getByRole("img", { name: "Context degraded" })).toHaveCount(0);
  const read = (await api<Array<{ id: string; shaping?: unknown }>>(daemon, "/api/tasks")).find((entry) => entry.id === task.id);
  expect(read && "shaping" in read).toBe(false);
  await shoot(dashboard, "redispatch-no-chip", dashboard.locator(".console-detail"));
});

test("the degraded mark shows the card and opens it, from another tab too, and survives the header's last rung", async ({ dashboard, daemon }) => {
  // A degraded shaper that still answered one entry, so the launch has a card that opens.
  await registerShaper(daemon, "stale-guidance", "Stale guidance", ["degraded"]);
  await useLayout(dashboard, daemon, "console");
  const title = "Refresh the stale index";
  await dispatch(dashboard, daemon, "Refresh the stale guidance index.", title);
  await sessionRail(dashboard, title).click();
  const detail = dashboard.locator(".console-detail");
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  const card = yours.getByRole("group", { name: "Task context" });
  const mark = detail.getByRole("button", { name: "Context degraded", exact: true });
  await expect(mark).toBeVisible({ timeout: 60_000 });
  // The amber line names the failing shaper and why, then what still came back.
  await expect(card.locator("summary")).toHaveText(/^Task context degraded · Stale guidance: .* · Stale guidance added 1 entry · /, { timeout: 30_000 });
  expect(await card.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await expect(mark).toHaveAccessibleDescription(/Context degraded\. Stale guidance: /);

  // One click: the card is shown, flashed and open, and no dialog stands in its place.
  await mark.click();
  await expect(card).toHaveAttribute("open", "");
  await expect(yours).toHaveClass(/is-flashed/);
  await expect(card).toBeInViewport();
  await expect(dashboard.getByRole("dialog", { name: "Context this session received" })).toHaveCount(0);
  await shoot(dashboard, "degraded-mark-revealed-card", detail);

  // From another tab it switches to the conversation first, then shows the card.
  await detail.getByRole("tab", { name: /Files/ }).click();
  await expect(detail.getByRole("tab", { name: /Files/ })).toHaveAttribute("aria-selected", "true");
  await mark.click();
  await expect(detail.getByRole("tab", { name: /Conversation/ })).toHaveAttribute("aria-selected", "true");
  await expect(yours.getByRole("group", { name: "Task context" })).toHaveAttribute("open", "", { timeout: 30_000 });

  // Past the header's last rung every other chip is gone, and the mark is still drawn.
  const head = detail.locator("header.detail-head");
  let width = 640;
  for (; width >= 360; width -= 20) {
    await dashboard.setViewportSize({ width, height: 900 });
    await dashboard.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    if (((await head.getAttribute("data-rung")) ?? "").split(" ").includes("7")) break;
  }
  await expect(head, "the header never reached its last rung").toHaveAttribute("data-rung", /(^| )7( |$)/);
  await expect(mark).toBeVisible();
  const box = await mark.boundingBox();
  expect(box?.width ?? 0, "the mark was hidden by the ladder").toBeGreaterThan(8);
  await shoot(dashboard, "degraded-mark-narrow", head);
});

test("with the launch turn paged out the mark opens the dialog instead", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  await registerShaper(daemon, "slow-guidance", "Slow guidance", ["slow", "20000"], 1500);
  await useLayout(dashboard, daemon, "console");
  const title = "Trace the distant ledger";
  // The fake agent follows this launch with a long tail of turns, so the conversation opens
  // without the launch turn in it, and no card is drawn for the mark to reveal.
  await dispatch(dashboard, daemon, "E2E_DISTANT_BACKGROUND_AGENTS trace the distant ledger", title);
  await sessionRail(dashboard, title).click();
  const detail = dashboard.locator(".console-detail");
  const mark = detail.getByRole("button", { name: "Context degraded", exact: true });
  await expect(mark).toBeVisible({ timeout: 60_000 });
  await expect(detail.getByRole("button", { name: "Load older messages" })).toBeVisible({ timeout: 60_000 });
  await expect(detail.getByRole("group", { name: "Task context" })).toHaveCount(0);
  await mark.click();
  const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await expect(viewer.getByRole("listitem", { name: "Slow guidance: Timed out" })).toBeVisible();
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();
});

/**
 * Hold every read of the delivered text until `release` runs, as a slow daemon would. It then
 * lets the read through, or with "fail" answers it with a 500, as a daemon that went away would.
 */
async function holdDeliveredText(page: Page): Promise<{ release: (outcome?: "continue" | "fail") => void; held: () => number }> {
  let release!: (outcome?: "continue" | "fail") => void;
  const gate = new Promise<"continue" | "fail">((resolve) => { release = (outcome = "continue") => resolve(outcome); });
  let held = 0;
  await page.route("**/api/tasks/*/shaping", async (route) => {
    held += 1;
    if ((await gate) === "fail") {
      await route.fulfill({ status: 500, contentType: "application/json", body: "{\"error\":\"unavailable\"}" });
    } else {
      await route.continue();
    }
  });
  return { release, held: () => held };
}

test("a mark clicked while the context text is still loading opens the card once it arrives", async ({ dashboard, daemon }) => {
  test.setTimeout(150_000);
  await registerShaper(daemon, "stale-guidance", "Stale guidance", ["degraded"]);
  await useLayout(dashboard, daemon, "console");
  const title = "Refresh the loading index";
  await dispatch(dashboard, daemon, "Refresh the loading guidance index.", title);
  await sessionRail(dashboard, title).click();
  const detail = dashboard.locator(".console-detail");
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  const mark = detail.getByRole("button", { name: "Context degraded", exact: true });
  await expect(yours.getByRole("group", { name: "Task context" })).toBeVisible({ timeout: 60_000 });
  await expect(mark).toBeVisible();

  // Leave the conversation, then hold the text's next read: the click returns to a conversation
  // whose card is still waiting for it, so the reveal has to be remembered, not dropped.
  await detail.getByRole("tab", { name: /Files/ }).click();
  await expect(detail.getByRole("tab", { name: /Files/ })).toHaveAttribute("aria-selected", "true");
  const text = await holdDeliveredText(dashboard);
  await mark.click();
  await expect(detail.getByRole("tab", { name: /Conversation/ })).toHaveAttribute("aria-selected", "true");
  await expect.poll(text.held, { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(yours.getByRole("group", { name: "Task context" })).toHaveCount(0);
  await expect(dashboard.getByRole("dialog", { name: "Context this session received" })).toHaveCount(0);

  text.release();
  const card = yours.getByRole("group", { name: "Task context" });
  await expect(card).toHaveAttribute("open", "", { timeout: 30_000 });
  await expect(card).toBeInViewport();
  await expect(dashboard.getByRole("dialog", { name: "Context this session received" })).toHaveCount(0);
});

test("a mark clicked while the context text is loading opens the card, saying it could not be loaded, when the read fails", async ({ dashboard, daemon }) => {
  test.setTimeout(150_000);
  await registerShaper(daemon, "stale-guidance", "Stale guidance", ["degraded"]);
  await useLayout(dashboard, daemon, "console");
  const title = "Refresh the failing index";
  await dispatch(dashboard, daemon, "Refresh the failing guidance index.", title);
  await sessionRail(dashboard, title).click();
  const detail = dashboard.locator(".console-detail");
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  const card = yours.getByRole("group", { name: "Task context" });
  const mark = detail.getByRole("button", { name: "Context degraded", exact: true });
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(mark).toBeVisible();

  await detail.getByRole("tab", { name: /Files/ }).click();
  await expect(detail.getByRole("tab", { name: /Files/ })).toHaveAttribute("aria-selected", "true");
  const text = await holdDeliveredText(dashboard);
  await mark.click();
  await expect(detail.getByRole("tab", { name: /Conversation/ })).toHaveAttribute("aria-selected", "true");
  await expect.poll(text.held, { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(card).toHaveCount(0);

  // The read fails. The record still says what was added, so the card is drawn and says the text
  // is unavailable; it is revealed and opened, and the dialog is not the fallback.
  text.release("fail");
  await expect(card).toHaveAttribute("open", "", { timeout: 30_000 });
  await expect(card.getByRole("note")).toHaveText("The delivered text could not be loaded for this launch.");
  await expect(card).toBeInViewport();
  await expect(dashboard.getByRole("dialog", { name: "Context this session received" })).toHaveCount(0);
});

test("a mark clicked while the context text is loading opens the review when no card turns out to be drawn", async ({ dashboard, daemon }) => {
  test.setTimeout(150_000);
  await registerShaper(daemon, "slow-guidance", "Slow guidance", ["slow", "20000"], 1500);
  await useLayout(dashboard, daemon, "console");
  const title = "Trace the distant loading ledger";
  // The launch turn is paged out, so once the text has loaded there is still no card to reveal.
  await dispatch(dashboard, daemon, "E2E_DISTANT_BACKGROUND_AGENTS trace the distant loading ledger", title);
  await sessionRail(dashboard, title).click();
  const detail = dashboard.locator(".console-detail");
  const mark = detail.getByRole("button", { name: "Context degraded", exact: true });
  await expect(mark).toBeVisible({ timeout: 60_000 });
  await expect(detail.getByRole("button", { name: "Load older messages" })).toBeVisible({ timeout: 60_000 });

  await detail.getByRole("tab", { name: /Files/ }).click();
  await expect(detail.getByRole("tab", { name: /Files/ })).toHaveAttribute("aria-selected", "true");
  const text = await holdDeliveredText(dashboard);
  await mark.click();
  await expect(detail.getByRole("tab", { name: /Conversation/ })).toHaveAttribute("aria-selected", "true");
  await expect.poll(text.held, { timeout: 15_000 }).toBeGreaterThan(0);
  const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
  // Still waiting: neither the card nor the fallback has been decided.
  await expect(viewer).toHaveCount(0);

  text.release();
  await expect(viewer).toBeVisible({ timeout: 30_000 });
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await expect(viewer.getByRole("listitem", { name: "Slow guidance: Timed out" })).toBeVisible({ timeout: 30_000 });
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();
});

test("a dashboard that connected with shaping off shows the saved context as soon as the flag is turned back on", async ({ dashboard, daemon }) => {
  await registerShaper(daemon, "acme-guidance", "Acme guidance", ["ok"]);
  await useLayout(dashboard, daemon, "console");
  const title = "Retry the ledger sync";
  const task = await dispatch(dashboard, daemon, "Make the ledger sync retry safely.", title);
  await sessionRail(dashboard, title).click();
  const detail = dashboard.locator(".console-detail");
  const chip = detail.locator('.transcript-log article[aria-label="you"]').getByRole("button", { name: "details", exact: true });
  await expect(chip).toBeVisible({ timeout: 60_000 });

  // The flag goes off, and this window reconnects while it is off: the card arrives without
  // its record, so there is no card and no details button.
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: false }, "PUT");
  await dashboard.reload();
  await sessionRail(dashboard, title).click();
  await expect(detail).toBeVisible();
  await expect(chip).toHaveCount(0);
  // Let the worker finish its turn and go quiet, so no later session update could carry the
  // record by accident: the flag change itself has to bring it back.
  const sessionId = (await api<Array<{ id: string; sessionId: string | null }>>(daemon, "/api/tasks"))
    .find((entry) => entry.id === task.id)?.sessionId;
  let previous = "";
  await expect.poll(async () => {
    const current = JSON.stringify((await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions"))
      .find((session) => session.id === sessionId) ?? null);
    const quiet = current === previous && current.includes('"state":"idle"');
    previous = current;
    return quiet;
  }, { timeout: 60_000, intervals: [2_000] }).toBe(true);

  // Back on, with no reload and no change to the session: the saved context is there again.
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  await expect(chip).toBeVisible({ timeout: 15_000 });
  await chip.click();
  const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
  await expect(viewer.getByRole("region", { name: "Delivered in turn one" })).toContainText("## Task context");
  await shoot(dashboard, "flag-reenabled-chip", viewer);
});

test.describe("handed over to a running agent", () => {
  // Only a discovered terminal agent can take a handover; see `fixtures/pane-agent.ts`.
  test.use(PANE_AGENT_DAEMON);
  test.skip(!hasTmux(), "tmux is not installed on this machine");

  test("a handover shows exactly the context that agent received in its turn, not the previous task's", async ({ dashboard, daemon }) => {
    // One entry per task, named for it, so two tasks' sections can be told apart.
    await registerShaper(daemon, "task-briefs", "Task briefs", ["brief"]);
    await useLayout(dashboard, daemon, "console");
    const pane = startPaneAgent(daemon, { prefix: "mc-e2e-shaped-handover", turns: true, transcript: true });
    try {
      const sessionId = await paneSession(daemon, pane);
      const backlogTask = (title: string, intent: string) => api<{ id: string }>(daemon, "/api/tasks", {
        repoRoot: daemon.repo, title, intent, kind: "ship", agent: "claude", workflowId: null, backlog: true,
      });
      /** The section the pane agent was typed in the turn carrying this intent. */
      const sectionFor = (intent: string): string => {
        const turn = pane.turns().find((text) => text.includes(intent)) ?? "";
        const at = turn.indexOf("## Task context");
        return at === -1 ? "" : turn.slice(at).trim();
      };
      const detail = dashboard.locator(".console-detail");
      const chip = detail.getByRole("button", { name: "details", exact: true });
      const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
      const delivered = viewer.getByRole("region", { name: "Delivered in turn one" });

      // The previous task: handed to this agent, shaped, and shown on its header, so the record
      // a later handover must not show is really there on this session first.
      const previousTitle = "Reconcile the ledger";
      const previousIntent = "Reconcile the ledger every night.";
      const previous = await backlogTask(previousTitle, previousIntent);
      await handOver(daemon, previous.id, sessionId);
      await expect.poll(() => sectionFor(previousIntent), { timeout: 60_000 }).toContain(`### Task briefs: Brief for ${previousTitle}`);
      await sessionRail(dashboard, previousTitle).click();
      await expect(chip).toBeVisible({ timeout: 30_000 });
      await chip.click();
      await expect(delivered).toContainText(`Brief for ${previousTitle}`);
      await viewer.getByRole("button", { name: "Close" }).click();
      await expect(viewer).toBeHidden();
      await sessionIdle(daemon, sessionId);
      await api(daemon, `/api/tasks/${previous.id}/complete`, { outcome: "Reconciled." });
      await sessionIdle(daemon, sessionId);

      // This task, handed to the same agent. Its turn carries its own section and nothing of the last one.
      const title = "Cap the retry budget";
      const intent = "Cap the retry worker at five attempts.";
      const task = await backlogTask(title, intent);
      await handOver(daemon, task.id, sessionId);
      await expect.poll(() => sectionFor(intent), { timeout: 60_000 }).toContain(`### Task briefs: Brief for ${title}`);
      const received = sectionFor(intent);
      expect(received).not.toContain(previousTitle);

      // The details button on that session's card, and its viewer showing that section exactly.
      // The handover's clear started a new transcript, and an open conversation reads the one it
      // connected to, so the session is opened afresh before its card is read. That is how it was
      // before the header chip went; see the pull request for the consequence.
      await dashboard.reload();
      await sessionRail(dashboard, title).click();
      await expect(detail).toContainText(title);
      await expect(chip).toBeVisible({ timeout: 30_000 });
      await shoot(dashboard, "handover-chip", detail);
      await chip.click();
      await expect(viewer).toBeVisible();
      await expect(delivered).toContainText(`Brief for ${title}`);
      expect((await delivered.locator("pre").innerText()).trim()).toBe(received);
      await expect(viewer).not.toContainText(previousTitle);
      await expectContentClearsBorder(viewer);
      await shoot(dashboard, "handover-viewer", viewer);
      await viewer.getByRole("tab", { name: "Shapers" }).click();
      await expect(viewer.getByRole("listitem", { name: "Task briefs: Answered" })).toContainText("version e2e-brief-1");
      await expect(viewer).not.toContainText(previousTitle);
      await viewer.getByRole("button", { name: "Close" }).click();
      await expect(viewer).toBeHidden();

      // In the conversation the handed-over turn is drawn literally, with no launch marker, so
      // its section is cut out of the prose by exact match and drawn as the card instead. The
      // handover's clear started a new transcript, which the reload above already picked up.
      const turn = detail.locator(".transcript-log article").filter({ hasText: intent });
      await expect(turn).toHaveCount(1, { timeout: 30_000 });
      const card = turn.getByRole("group", { name: "Task context" });
      await expect(card.locator("summary")).toHaveText(/^Task context · Task briefs e2e-brief-1 added 1 entry · /, { timeout: 30_000 });
      const prose = turn.locator(".turn-text");
      await expect(prose).toContainText(intent);
      await expect(prose).not.toContainText(`Brief for ${title}`);
      await expect(prose).not.toContainText("Mission Control added this context for the task");
      await shoot(dashboard, "handover-conversation-card", detail);
      await card.locator("summary").click();
      const cardText = card.getByRole("region", { name: "Task context as delivered" });
      expect((await cardText.innerText()).trim()).toBe(received);

      // Find on a word inside the section draws the turn whole and literal, so the match it
      // counts is visible; closing find puts the card back.
      await detail.locator(".detail-body").focus();
      await dashboard.keyboard.press("Meta+f");
      const findBox = detail.getByRole("searchbox", { name: "Find in conversation" });
      await findBox.fill(`Brief for ${title}`);
      await expect(turn.locator("mark.find-hit").first()).toBeVisible();
      await expect(turn.getByRole("group", { name: "Task context" })).toHaveCount(0);
      await expect(turn.locator(".turn-text")).toContainText("Mission Control added this context for the task");
      await findBox.press("Escape");
      await expect(findBox).toHaveCount(0);
      await expect(card).toBeVisible();

      // The terminal rendering cuts it the same way.
      const conversationView = detail.getByRole("button", { name: "Conversation view" });
      await conversationView.click();
      await dashboard.getByRole("menuitemradio", { name: "Terminal" }).click();
      await expect(detail.getByRole("region", { name: "Conversation terminal" })).toBeVisible();
      await expect(turn.locator(".pty-command")).toContainText(intent);
      await expect(turn.locator(".pty-command")).not.toContainText(`Brief for ${title}`);
      await expect(turn.getByRole("group", { name: "Task context" })).toBeVisible();
      await shoot(dashboard, "handover-conversation-card-terminal", detail);
      await conversationView.click();
      await dashboard.getByRole("menuitemradio", { name: "Chat" }).click();

      // Every task read agrees: this task's record names the session that took the turn, and the
      // previous task's, which named the same session, is no longer shown by any reader.
      const shaping = await api<{ summary: { sessionId: string }; text: string | null }>(daemon, `/api/tasks/${task.id}/shaping`);
      expect(shaping.summary.sessionId).toBe(sessionId);
      expect(shaping.text?.trim()).toBe(received);
      const reads = await api<Array<{ id: string; sessionId: string | null; shaping?: { state: string; sessionId: string } }>>(daemon, "/api/tasks");
      expect(reads.find((entry) => entry.id === task.id)?.shaping).toMatchObject({ state: "ok", sessionId });
      expect(reads.find((entry) => entry.id === previous.id)?.shaping).toBeUndefined();
    } finally {
      pane.cleanup();
    }
  });

  test("a review opened from the header mark stays open for its launch and closes when the session takes a new one", async ({ dashboard, daemon }) => {
    test.setTimeout(180_000);
    await registerShaper(daemon, "stale-guidance", "Stale guidance", ["degraded"]);
    await useLayout(dashboard, daemon, "console");
    // No transcript, so the conversation draws no card and the mark opens the review itself.
    const pane = startPaneAgent(daemon, { prefix: "mc-e2e-mark-review", turns: true });
    try {
      const sessionId = await paneSession(daemon, pane);
      const title = "Keep the review honest";
      const task = await api<{ id: string }>(daemon, "/api/tasks", {
        repoRoot: daemon.repo, title, intent: "Keep the mark review honest.", kind: "ship", agent: "claude", workflowId: null, backlog: true,
      });
      const recordAt = async () => (await api<Array<{ id: string; shaping?: { at: number } }>>(daemon, "/api/tasks"))
        .find((entry) => entry.id === task.id)?.shaping?.at ?? null;
      await handOver(daemon, task.id, sessionId);
      await expect.poll(recordAt, { timeout: 60_000 }).not.toBeNull();
      const first = await recordAt();

      await sessionRail(dashboard, title).click();
      const detail = dashboard.locator(".console-detail");
      const mark = detail.getByRole("button", { name: "Context degraded", exact: true });
      await expect(mark).toBeVisible({ timeout: 30_000 });
      await mark.click();
      const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
      await viewer.getByRole("tab", { name: "Shapers" }).click();
      await expect(viewer.getByRole("listitem", { name: "Stale guidance: Reported degraded" })).toBeVisible();

      // The same launch: the session keeps reporting while the review is open, and the review stays.
      await sessionIdle(daemon, sessionId);
      await dashboard.waitForTimeout(1500);
      await expect(viewer).toBeVisible();
      expect(await recordAt()).toBe(first);

      // Task shaping switched off and back on, with the launch unchanged: the mark and its review
      // go with the flag, and the review does not come back by itself with the record.
      await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: false }, "PUT");
      await expect(mark).toHaveCount(0);
      await expect(viewer).toHaveCount(0);
      await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
      await expect(mark).toBeVisible({ timeout: 30_000 });
      await dashboard.waitForTimeout(1500);
      await expect(viewer).toHaveCount(0);
      expect(await recordAt()).toBe(first);
      await mark.click();
      await expect(viewer).toBeVisible();

      // A new launch to the same session writes a new record under the mounted mark: the old
      // review closes rather than showing the earlier launch's dialog over the new one.
      await api(daemon, `/api/tasks/${task.id}/complete`, { outcome: "Done." });
      await sessionIdle(daemon, sessionId);
      const next = await api<{ id: string }>(daemon, "/api/tasks", {
        repoRoot: daemon.repo, title: `${title} again`, intent: "Keep the mark review honest, again.", kind: "ship", agent: "claude", workflowId: null, backlog: true,
      });
      await handOver(daemon, next.id, sessionId);
      await expect.poll(async () => (await api<Array<{ id: string; shaping?: { at: number } }>>(daemon, "/api/tasks"))
        .find((entry) => entry.id === next.id)?.shaping?.at ?? null, { timeout: 60_000 }).not.toBeNull();
      await expect(viewer).toBeHidden({ timeout: 30_000 });
      await expect(mark).toBeVisible();
      await dashboard.waitForTimeout(1500);
      await expect(viewer).toHaveCount(0);
    } finally {
      pane.cleanup();
    }
  });
});
