import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";
import { beSpeaker } from "../fixtures/voice.ts";
import {
  api, enable, prepare, repliesGroup, replyState, send, setFlag, test as voiceRepliesTest,
} from "../fixtures/voice-replies.ts";
import type { ReportBrief, ReportItem } from "../../src/shared/reports.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * Report briefs (`report-briefs`), the preview that replaces the Caveats and References boxes.
 *
 * - A report leads with what its agent wrote: what happened, what the operator has to do, and a
 *   warning when there is one. The full report is one press away and reading it marks nothing.
 * - A report without a brief, and a single Reply, show their own text in order. Only a long one is
 *   clipped, and **Show the rest** opens it.
 * - Turning the preview off brings the previous cards back without a reload.
 */

const EVIDENCE = artifactsDir("report-briefs");

async function capture(target: Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.page().mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
}

const machine = (daemon: DaemonHandle) => ({
  "content-type": "application/json",
  "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim(),
});

async function guidance(daemon: DaemonHandle): Promise<{ brief?: boolean }> {
  const response = await fetch(`${daemon.baseURL}/mcp/reports/guidance`, { headers: machine(daemon) });
  expect(response.status).toBe(200);
  return await response.json() as { brief?: boolean };
}

async function postReport(
  daemon: DaemonHandle,
  cwd: string,
  report: { title: string; body: string; brief?: { outcome: string; needsYou: string; watchOut?: string } },
): Promise<ReportItem> {
  const response = await fetch(`${daemon.baseURL}/mcp/reports`, {
    method: "POST", headers: machine(daemon), body: JSON.stringify({ env: {}, cwd, ...report }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json() as { report: ReportItem }).report;
}

async function startSession(daemon: DaemonHandle, name: string): Promise<Session> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: name, intent: name.toLowerCase(), kind: "ship",
    agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session: Session | undefined;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id);
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return session!;
}

async function openToRead(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: /^Inbox, / }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeVisible();
  await inbox.getByRole("tab", { name: /To read/ }).click();
  return inbox;
}

const readAt = async (daemon: DaemonHandle, session: Session, id: string) =>
  (await api<{ reports: ReportItem[] }>(daemon, `/api/sessions/${encodeURIComponent(session.id)}/reports`))
    .reports.find((report) => report.id === id)?.readAt;

// The report the operator complained about: a short opening, then five sentences whose wording
// the old preview takes for caveats.
const IMPORT_BODY = [
  "Fixed the nightly import. It had been dropping rows since Tuesday.",
  "However, the retry path was not changed.",
  "The old job failed twice last week before anyone noticed.",
  "It does not affect exports.",
  "The staging copy remains on the previous version.",
  "The warning in the log is expected.",
].join(" ");
const IMPORT_BRIEF = {
  outcome: "The nightly import works again. It had been dropping rows since Tuesday.",
  needsYou: "Merge [pull request 42](https://example.com/pr/42) before 6pm.",
  watchOut: "Tonight's run still uses the old code until it is merged.",
} satisfies ReportBrief;

const LONG_BODY = [
  "## Dependency audit",
  ...Array.from({ length: 14 }, (_, i) => `Finding ${i + 1}: package ${i + 1} is up to date, and its advisory list was read in full for this audit.`),
  "[The last finding's source](https://example.com/audit)",
].join("\n\n");

test("a report opens on its agent's brief, one without a brief is shown as written, and the flag turns off live", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(20_000);
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", true);
  // On by default without toggling anything.
  expect((await guidance(daemon)).brief).toBe(true);
  const session = await startSession(daemon, "Import Repair");

  // Listed under Advanced, already on.
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await page.getByRole("button", { name: /Advanced/ }).click();
  await expect(page.getByRole("button", { name: "Report briefs: on" })).toBeVisible();

  await page.goto(`${daemon.baseURL}/#/settings/reports`);
  await expect(page.getByText(/Also added while Report briefs is on: Every report carries a brief/)).toBeVisible();
  // With Reply briefs off, Settings > Inbox shows the Report-briefs-only wording.
  await setFlag(daemon, "reply-briefs", false);
  await page.goto(`${daemon.baseURL}/#/settings/inbox?anchor=inbox/written-detail`);
  await expect(page.getByText(/Reports open on the agent's brief, and replies and older reports show as written/)).toBeVisible();
  await expect(page.getByRole("radio", { name: "Concise" })).toHaveAccessibleDescription(/^Shorter list rows and conversation summaries\./);

  const briefed = await postReport(daemon, session.cwd, { title: "Nightly import fixed", body: IMPORT_BODY, brief: IMPORT_BRIEF });
  await postReport(daemon, session.cwd, {
    title: "Export audit finished", body: "Read all nine exporters. None drops rows.", brief: { outcome: "No exporter drops rows.", needsYou: "" },
  });
  const plain = await postReport(daemon, session.cwd, { title: "Dependency audit", body: LONG_BODY });
  await postReport(daemon, session.cwd, { title: "Short note", body: IMPORT_BODY });

  await page.goto(`${daemon.baseURL}/#/fleet`);
  const inbox = await openToRead(page);
  await expectContentClearsBorder(inbox);

  // The list says what each report wants before it is opened.
  const row = (name: RegExp) => inbox.getByRole("option", { name });
  await expect(row(/Nightly import fixed/)).toContainText("For you: Merge pull request 42 before 6pm.");
  await expect(row(/Export audit finished/)).toContainText("No exporter drops rows.");

  await row(/Nightly import fixed/).click();
  const card = inbox.getByRole("article", { name: /Report: Nightly import fixed/ });
  await expect(card).toContainText(IMPORT_BRIEF.outcome);
  await expect(card.getByRole("definition").first()).toHaveText("Merge pull request 42 before 6pm.");
  await expect(card.getByRole("link", { name: "pull request 42" })).toHaveAttribute("href", "https://example.com/pr/42");
  await expect(card.getByRole("term")).toHaveText(["For you", "Watch out"]);
  await expect(card).toContainText(IMPORT_BRIEF.watchOut);
  await expect(card.getByRole("region", { name: "Exceptions and caveats" })).toHaveCount(0);
  await expect(card.getByRole("region", { name: "References" })).toHaveCount(0);
  await expect(card).not.toContainText("retry path was not changed");
  await capture(inbox, "brief");

  // The full report opens under the brief from the keyboard, keeps focus, and reads nothing.
  await card.getByRole("button", { name: "Full report", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(card).toContainText("However, the retry path was not changed.");
  await expect(card).toContainText(IMPORT_BRIEF.outcome);
  await expect(card.getByRole("button", { name: "Hide full report" })).toBeFocused();
  await capture(inbox, "brief-full-report");
  expect(await readAt(daemon, session, briefed.id)).toBeNull();
  await page.keyboard.press("Enter");
  await expect(card).not.toContainText("retry path was not changed");

  // Nothing to do is said, and there is no warning line to fill.
  await row(/Export audit finished/).click();
  const quiet = inbox.getByRole("article", { name: /Report: Export audit finished/ });
  await expect(quiet.getByRole("definition")).toHaveText(["Nothing needed."]);
  await capture(inbox, "brief-nothing-needed");

  // A short report without a brief is simply its text.
  await row(/Short note/).click();
  const short = inbox.getByRole("article", { name: /Report: Short note/ });
  await expect(short).toContainText(IMPORT_BODY);
  await expect(short.getByRole("button", { name: /Show the rest|Full report|Show full text/ })).toHaveCount(0);
  await expect(short.getByRole("region", { name: "Exceptions and caveats" })).toHaveCount(0);
  await capture(inbox, "as-written-short");

  // A long one is clipped, and opens in place.
  await row(/Dependency audit/).click();
  const long = inbox.getByRole("article", { name: /Report: Dependency audit/ });
  const last = long.getByRole("link", { name: "The last finding's source" });
  const rest = long.getByRole("button", { name: "Show the rest" });
  await expect(rest).toHaveAttribute("aria-expanded", "false");
  await expect(last).not.toBeInViewport();
  await expect(long.locator(".inbox-as-written")).toHaveCSS("mask-image", /linear-gradient/);
  await capture(inbox, "as-written-clipped");
  await rest.click();
  await expect(long.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  await expect(long.locator(".inbox-as-written")).toHaveCSS("mask-image", "none");
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await capture(inbox, "as-written-open");
  await long.getByRole("button", { name: "Show less" }).click();
  await expect(last).not.toBeInViewport();
  // Reaching a link under the clip opens the text and keeps the link in view.
  await last.focus();
  await expect(long.getByRole("button", { name: "Show less" })).toBeVisible();
  await expect(last).toBeInViewport();
  expect(await readAt(daemon, session, plain.id)).toBeNull();

  // Narrow: the labels keep their column and nothing spills sideways.
  await row(/Nightly import fixed/).click();
  await page.setViewportSize({ width: 620, height: 800 });
  await expect(card).toContainText(IMPORT_BRIEF.watchOut);
  expect(await card.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  await capture(inbox, "brief-narrow");
  await page.setViewportSize({ width: 1280, height: 800 });

  // Content that grows after it is drawn, as an image that arrives late does, is measured again.
  // The text's own element is the one measured throughout.
  await row(/Short note/).click();
  const text = short.locator(".inbox-as-written > .markdown");
  await expect(text).toHaveCount(1);
  const drawn = await text.elementHandle();
  await expect(short.getByRole("button", { name: "Show the rest" })).toHaveCount(0);
  await drawn!.evaluate((node: HTMLElement) => { node.style.paddingBottom = "600px"; });
  await expect(short.getByRole("button", { name: "Show the rest" })).toBeVisible();
  expect(await text.evaluate((node, first) => node === first, drawn)).toBe(true);
  await row(/Nightly import fixed/).click();

  // Off: the same open card goes back to the extracted preview, without a reload.
  await setFlag(daemon, "report-briefs", false);
  await expect(card.getByRole("region", { name: "Exceptions and caveats" })).toBeVisible();
  await expect(card.getByRole("term")).toHaveCount(0);
  await expect(row(/Nightly import fixed/)).not.toContainText("For you:");
  await capture(inbox, "preview-off");
  expect((await guidance(daemon)).brief).toBeUndefined();
});

voiceRepliesTest("a single reply is shown as its agent wrote it", async ({ dashboard: page, daemon }) => {
  voiceRepliesTest.setTimeout(180_000);
  await enable(daemon);
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "reply-briefs", false);
  await api(daemon, "/api/voice/config", { spokenReplies: { replyFiling: "always", replyScope: "all" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    const { session } = await prepare(page, daemon);
    const id = await send(daemon, session, "Fix CI for the spoken adapter probe. Include full verification notes.");
    await expect.poll(() => replyState(daemon, id), { timeout: 30_000 }).toBe("filed");
    await page.goto(`${daemon.baseURL}/#/fleet`);
    const inbox = await openToRead(page);
    await repliesGroup(inbox).getByRole("option").click();
    const card = inbox.getByRole("article", { name: "Reply: The probe passed." });
    await expect(card).toContainText("Concise preview · 2 of 4 sentences");

    await setFlag(daemon, "report-briefs", true);
    await expect(card).toContainText("Every unit check finished cleanly. Staging smoke verification ran across all shards.");
    await expect(card).toContainText("nightly archival still needs manual review.");
    await expect(card).not.toContainText("Concise preview");
    await expect(card.getByRole("region", { name: "Exceptions and caveats" })).toHaveCount(0);
    await expect(card.getByRole("button", { name: /Show full text|Show the rest/ })).toHaveCount(0);
    await capture(inbox, "reply-as-written");
  } finally {
    await speaker.exit();
  }
});
