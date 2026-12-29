import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { dispatch, intentRead, resolvedIntent, sendReplace, setFlag } from "../fixtures/intent.ts";

// The intent card says what a proposal changes without opening Advanced. The operator met cards that
// said only "Update the session intent with the proposed wording.": the model had summarized the
// change well, and the English check refused it for its version numbers and lists.

test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

const filler = Array.from({ length: 70 }, (_, i) =>
  `Keep service ${i + 1} on its current schedule and report its status to the release channel every day.`).join(" ");

interface Proposal {
  current: string;
  proposed: string;
  /** The fake model's reply. Null is the model abstaining. */
  reply: string | null;
  /** File through Foreman's route: the classifier shortens a long message before a card exists. */
  foreman?: boolean;
}

interface Scenario extends Proposal {
  name: string;
  label: "AI summary" | "What changes";
  shown: string;
  strong: string[];
}

const TECHNICAL = {
  current: "Open a new draft PR in demo-iam-actions that allows the Sonnet 5.6 and Opus 5.6 model ids for the batch runtime.",
  proposed: "Use existing PR #101 in demo-iam-actions to allow the Sonnet 5.6 model id only. Keep Opus 5.6 in draft PR #102 until the load test passes. Do not push again or request reviewers.",
};

const SCENARIOS: Scenario[] = [
  {
    name: "technical", ...TECHNICAL, label: "AI summary",
    reply: "Replaces opening a new draft PR for Sonnet 5.6 and Opus 5.6 with **existing PR #101 for Sonnet 5.6 only**, moves Opus 5.6 to **draft PR #102** pending the load test, and adds **no further pushes or reviewer requests**.",
    shown: "Replaces opening a new draft PR for Sonnet 5.6 and Opus 5.6 with existing PR #101 for Sonnet 5.6 only, moves Opus 5.6 to draft PR #102 pending the load test, and adds no further pushes or reviewer requests.",
    strong: ["existing PR #101 for Sonnet 5.6 only", "draft PR #102", "no further pushes or reviewer requests"],
  },
  {
    name: "removal", label: "AI summary",
    current: "Rotate the deploy keys. Update the runbook. Notify the on-call channel.",
    proposed: "Rotate the deploy keys. Update the runbook.",
    reply: "Removes the requirement to **notify the on-call channel**.",
    shown: "Removes the requirement to notify the on-call channel.",
    strong: ["notify the on-call channel"],
  },
  {
    name: "rewording", label: "AI summary",
    current: "Retry failed uploads three times.",
    proposed: "Retry failed uploads five times with exponential backoff.",
    reply: "Raises the retry limit from three to **five** and adds **exponential backoff**.",
    shown: "Raises the retry limit from three to five and adds exponential backoff.",
    strong: ["five", "exponential backoff"],
  },
  {
    name: "long", label: "AI summary", foreman: true,
    current: `${filler} Deploy with Node 22.11 and Postgres 16.2.`,
    proposed: `${filler} Deploy with Node 24.2 and Postgres 17.1 behind a canary.`,
    reply: "Upgrades the deploy from Node 22.11 and Postgres 16.2 to **Node 24.2 and Postgres 17.1**, and adds **a canary**.",
    shown: "Upgrades the deploy from Node 22.11 and Postgres 16.2 to Node 24.2 and Postgres 17.1, and adds a canary.",
    strong: ["Node 24.2 and Postgres 17.1", "a canary"],
  },
  {
    name: "content-free", label: "What changes",
    current: "Retry failed uploads three times.",
    proposed: "Retry failed uploads five times.",
    reply: "Update the session intent with the **proposed wording**.",
    shown: "Changes “Retry failed uploads three times” to “Retry failed uploads five times”.",
    strong: ["five"],
  },
  {
    name: "names-only-the-subject", label: "What changes",
    current: "Deploy the parser on Friday.",
    proposed: "Deploy the parser on Monday.",
    reply: "Updates the **deploy** intent.",
    shown: "Changes “Deploy the parser on Friday” to “Deploy the parser on Monday”.",
    strong: ["Monday"],
  },
  {
    name: "repeats-the-old-wording", label: "What changes",
    current: "Deploy the parser on Friday.",
    proposed: "Deploy the parser on Monday.",
    reply: "Deploys the parser on **Friday**.",
    shown: "Changes “Deploy the parser on Friday” to “Deploy the parser on Monday”.",
    strong: ["Monday"],
  },
  {
    name: "code-punctuation", label: "What changes",
    current: "Match files with glob `report`.",
    proposed: "Match files with glob `report?`.",
    reply: null,
    shown: "Changes “Match files with glob report” to “Match files with glob report?”.",
    strong: ["report?"],
  },
  {
    name: "no-cue-word", label: "AI summary",
    current: "Deploy with Node 22.11.",
    proposed: "Deploy with Node 24.2.1.",
    reply: "**Node 24.2.1** supersedes Node 22.11.",
    shown: "Node 24.2.1 supersedes Node 22.11.",
    strong: ["Node 24.2.1"],
  },
  {
    name: "command-name", label: "AI summary",
    current: "Run tests before deployment.",
    proposed: "Run jest before deployment.",
    reply: "Run **jest** before deployment instead of tests.",
    shown: "Run jest before deployment instead of tests.",
    strong: ["jest"],
  },
  {
    name: "command-name-abstained", label: "What changes",
    current: "Run the tests before deployment.",
    proposed: "Run `jest` before deployment.",
    reply: null,
    shown: "Changes “Run the tests before deployment” to “Run jest before deployment”.",
    strong: ["jest"],
  },
  {
    name: "symbol-only-code", label: "What changes",
    current: "Match files with this glob:\n`*`",
    proposed: "Match files with this glob:\n`?`",
    reply: null,
    shown: "Replaces “*” with “?”.",
    strong: ["?"],
  },
  {
    name: "generic-for-generic-words", label: "What changes",
    current: "Use the current wording.",
    proposed: "Use the proposed wording.",
    reply: "Update the session intent with the **proposed wording**.",
    shown: "Changes “Use the current wording” to “Use the proposed wording”.",
    strong: ["proposed"],
  },
  {
    name: "new-order", label: "What changes",
    current: "Run tests. Deploy to production.",
    proposed: "Deploy to production. Run tests.",
    reply: null,
    shown: "Moves “Run tests” to after “Deploy to production”.",
    strong: [],
  },
  {
    name: "checked-off", label: "What changes",
    current: "- [ ] Obtain release approval",
    proposed: "- [x] Obtain release approval",
    reply: null,
    shown: "Changes “Obtain release approval” to “[x] Obtain release approval”.",
    strong: ["[x]"],
  },
  {
    name: "vague-about-a-ticket", label: "What changes",
    current: "Enviar el informe al ticket #101.",
    proposed: "Enviar el informe al ticket #102.",
    reply: "Updates the intent for accuracy and consistency.",
    shown: "Changes “Enviar el informe al ticket #101” to “Enviar el informe al ticket #102”.",
    strong: ["#102"],
  },
  {
    name: "mixed-language", label: "What changes",
    current: "Ship the parser.",
    proposed: "Ship the parser. Send report avec details to #101.",
    reply: null,
    shown: "Adds “Send report avec details to #101”.",
    strong: ["Send report avec details to #101"],
  },
  {
    name: "mostly-english", label: "What changes",
    current: "Ship the parser.",
    proposed: "Ship the parser. Daily alerts restent actifs for release #101.",
    reply: "Adds **daily alerts restent actifs** for release #101.",
    shown: "Adds “Daily alerts restent actifs for release #101”.",
    strong: ["Daily alerts restent actifs for release #101"],
  },
  {
    name: "tool-names", label: "AI summary",
    current: "Use managed node groups.",
    proposed: "Enable karpenter nodepools.",
    reply: "Enable **karpenter nodepools**.",
    shown: "Enable karpenter nodepools.",
    strong: ["karpenter nodepools"],
  },
  {
    name: "tool-names-abstained", label: "What changes",
    current: "Use managed node groups.",
    proposed: "Enable karpenter nodepools.",
    reply: null,
    shown: "Replaces “Use managed node groups” with “Enable karpenter nodepools”.",
    strong: ["Enable karpenter nodepools"],
  },
  {
    name: "not-english", label: "What changes",
    current: "Enviar el informe de ventas a los equipos cada viernes.",
    proposed: "Enviar el informe de ventas a los equipos cada lunes y adjuntar el archivo CSV.",
    reply: 'Sends the sales report on Monday ("cada lunes") instead of Friday, and **attaches a CSV file**.',
    shown: "Changes “… los equipos cada viernes” to “… los equipos cada lunes y adjuntar el archivo CSV”.",
    strong: ["lunes y adjuntar el archivo CSV"],
  },
  {
    name: "abstained", label: "What changes", ...TECHNICAL, reply: null,
    shown: "Changes “Open a new draft PR in demo-iam-actions that allows the Sonnet 5.6…” to “Use existing PR #101 in demo-iam-actions to allow the Sonnet 5.6 model id only”. Adds “Keep Opus 5.6 in draft PR #102 until the load test passes”. Adds “Do not push again or request reviewers”.",
    strong: ["Use existing", "#101", "to allow", "id only", "Keep Opus 5.6 in draft PR #102 until the load test passes", "Do not push again or request reviewers"],
  },
];

async function capture(page: Page, target: Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("intent-change-summary");
  mkdirSync(dir, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0);
  for (const scheme of ["dark", "light"] as const) {
    await page.evaluate((next) => {
      document.documentElement.dataset.skin = `orca-${next}`;
      document.documentElement.style.colorScheme = next;
    }, scheme);
    await target.screenshot({ path: `${dir}${name}-${scheme}.png`, animations: "disabled" });
  }
}

async function openCard(page: Page, daemon: DaemonHandle, { current, proposed, reply, foreman }: Proposal) {
  await page.setViewportSize({ width: 1280, height: 720 });
  writeFileSync(join(daemon.recordDir, "intent-summary-replies.json"), JSON.stringify([{ proposed, first: reply }]));
  await setFlag(page, daemon, "inbox-title-bar", true);
  const id = await dispatch(page, daemon, current);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  if (foreman) {
    const filed = await page.request.post(`${daemon.baseURL}/api/sessions/${encodeURIComponent(id)}/intent/mismatch`, {
      headers: { "x-mission-operation-actor": "foreman" },
      data: {
        expectedIntent: await resolvedIntent(daemon, id), trigger: "stale", proposedIntent: proposed,
        reason: "The platform moved.", gaps: ["The runtime is old."],
      },
    });
    expect(filed.status(), await filed.text()).toBe(201);
  } else {
    await sendReplace(page, daemon, id, proposed);
  }
  await expect.poll(async () => (await intentRead(daemon, id)).proposal?.proposed).toBe(proposed);
  await page.locator("body").click({ position: { x: 5, y: 300 } });
  await page.keyboard.press("i");
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const card = inbox.getByRole("region", { name: "Selected item" });
  // Takes focus off the list row, whose tooltip would cover the card.
  await card.getByRole("heading", { name: /intent/i }).click();
  await expect(card.locator("details").filter({ hasText: "Advanced" })).toHaveJSProperty("open", false);
  await expect(card.getByText("Summarizing the change…")).toBeHidden();
  return { id, card };
}

for (const scenario of SCENARIOS) {
  test(`the closed card says what changed: ${scenario.name}`, async ({ dashboard, daemon }) => {
    const { card } = await openCard(dashboard, daemon, scenario);
    const summary = card.getByRole("group", { name: scenario.label });
    await expect(summary.getByRole("paragraph")).toHaveText(scenario.shown);
    await expect(summary.locator("strong")).toHaveText(scenario.strong);
    await expect(card).not.toContainText("Update the session intent");
    await expect(card.getByText("AI summary unavailable")).toHaveCount(scenario.label === "What changes" ? 1 : 0);
    await expect(card.getByRole("button", { name: "Approve change" })).toBeInViewport();
    await capture(dashboard, card, scenario.name);
  });
}

/** How many comparisons the fake model was asked for. */
const comparisons = (daemon: DaemonHandle) =>
  readFileSync(join(daemon.recordDir, "intent-summary-calls.jsonl"), "utf8").trim().split("\n").length;

test("editing the draft describes the edit without a model call, and undoing it brings the AI summary back", async ({ dashboard, daemon }) => {
  const current = "Retry failed uploads three times.";
  const proposed = "Retry failed uploads five times.";
  const { id, card } = await openCard(dashboard, daemon, {
    current, proposed, reply: "Raises the retry limit from three to **five**.",
  });
  const ai = card.getByRole("group", { name: "AI summary" });
  await expect(ai).toBeVisible();
  const asked = comparisons(daemon);
  expect(asked).toBe(1);
  await card.getByText("Advanced", { exact: true }).click();
  const editor = card.getByRole("textbox", { name: "Proposed intent" });
  await editor.fill("Retry failed uploads nine times. Log <b>each</b> failure.");
  await expect(ai).toHaveCount(0);
  await expect(card.getByText("You edited the proposal. Approval will use your wording.")).toBeVisible();
  const changes = card.getByRole("group", { name: "What changes" });
  await expect(changes.getByRole("paragraph")).toHaveText(
    "Changes “Retry failed uploads three times” to “Retry failed uploads nine times”. Adds “Log <b>each</b> failure”.");
  await expect(changes.locator("strong")).toHaveText(["nine", "Log <b>each</b> failure"]);
  await expect(changes.locator("b")).toHaveCount(0);
  await expect(card.getByText("AI summary unavailable")).toHaveCount(0);
  await dashboard.setViewportSize({ width: 1280, height: 1000 });
  await capture(dashboard, card, "edited");

  await editor.fill(current);
  await expect(card.getByText("No wording has changed. Open Advanced to edit the proposed intent.")).toBeVisible();
  await expect(changes).toHaveCount(0);
  await editor.fill(proposed);
  await expect(ai).toBeVisible();
  expect(comparisons(daemon)).toBe(asked);

  const approved = "Retry failed uploads nine times.";
  await editor.fill(approved);
  await card.getByRole("button", { name: "Approve change" }).click();
  await expect.poll(async () => (await intentRead(daemon, id)).goal.objective).toBe(approved);
});

test.describe("a model that never answers", () => {
  test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20", MISSION_INTENT_SUMMARY_TIMEOUT_MS: "6000" } });

  test("a comparison that times out leaves a description of the change", async ({ dashboard, daemon }) => {
    // The marker makes the fake model hold the comparison until this file is released, which it never is.
    const { card } = await openCard(dashboard, daemon, {
      current: "Deploy the parser on Friday.", proposed: "Deploy the parser on Monday with E2E_HOLD_INTENT_SUMMARY.", reply: "Never sent.",
    });
    // Written by the model's own process, so the limit above leaves it time to start on a busy machine.
    await expect.poll(() => existsSync(join(daemon.recordDir, "intent-summary-started"))).toBe(true);
    expect(existsSync(join(daemon.recordDir, "intent-summary-calls.jsonl"))).toBe(false);
    const summary = card.getByRole("group", { name: "What changes" });
    await expect(card.getByText("AI summary unavailable")).toBeVisible();
    await expect(summary.getByRole("paragraph")).toHaveText(
      "Changes “Deploy the parser on Friday” to “Deploy the parser on Monday with E2E_HOLD_INTENT_SUMMARY”.");
    await capture(dashboard, card, "timed-out");
  });
});
