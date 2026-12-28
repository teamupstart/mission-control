import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

/**
 * What is at stake: an Ensemble run parked on a human decision is an Inbox entry whose one button,
 * Open dossier, is the entry's default, so Cmd+Enter (or Ctrl+Enter) opens the run's decision
 * dossier on the Ensembles page and leaves the Inbox, exactly as the button does.
 *
 * Real daemon, routes and SSE, and the built dashboard. A run that awaits a decision is seeded in
 * the daemon's database, because producing one for real takes a full multi-agent run; the daemon
 * reads it back as it would any run it restarted over.
 */

const RUN_ID = "e2e-inbox-dossier-run";

const PLAN = {
  planVersion: 1,
  strategyKey: "best_of_n@1",
  budget: { maxMembers: 2, maxConcurrentMembers: 2, maxWaves: 1, maxStageAttempts: 2, deadlineMs: null },
  information: { kind: "isolated" },
  roles: [],
  stages: [],
};

async function openInbox(page: Page) {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

for (const chord of ["ControlOrMeta+Enter", "Control+Enter"]) {
  test(`${chord} opens the decision dossier of a run awaiting a decision`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1400, height: 900 });
    await daemon.shutdown();
    const now = Date.now();
    withDaemonDb(daemon, (db) => db.prepare(`INSERT INTO ensemble_runs (id, source_kind, source_key, source_id, strategy_id, strategy_version,
        strategy_key, strategy_label, title, intent, repo_root, base_branch, base_sha, compiled_plan_json, strategy_config_json, status,
        active_stage_id, created_at, updated_at)
      VALUES (?, 'manual', ?, NULL, 'best_of_n', 1, 'best_of_n@1', 'Best of N', 'Compare parser recovery strategies',
        'Keep streaming recovery bounded.', ?, 'main', 'abcdef0123456789', ?, '{}', 'awaiting_decision', 'stage-3-decision', ?, ?)`)
      .run(RUN_ID, `${RUN_ID}-key`, daemon.repo, JSON.stringify(PLAN), now - 600_000, now - 60_000));
    await daemon.restart();
    await page.goto(daemon.baseURL + "/#/fleet");

    const inbox = await openInbox(page);
    const list = inbox.getByRole("listbox", { name: "Inbox items" });
    const pane = inbox.getByRole("region", { name: "Selected item" });
    await expect(list.getByRole("option")).toHaveCount(1);
    await list.getByRole("option").first().click();
    const dossier = pane.getByRole("button", { name: "Open dossier" });
    await expect(dossier).toBeVisible();
    await expect.soft(dossier).toHaveAttribute("data-dialog-default", "true");

    await page.keyboard.press(chord);
    await expect(inbox).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`ensembles.*${RUN_ID}|${RUN_ID}.*ensembles`));
  });
}
