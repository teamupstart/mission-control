import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

// Settings, Foreman, Intent changes (docs/plans/editable-intent, phase 5), behind the
// `editable-intent` preview flag: the newest intent changes applied without the operator's
// click, across every session, other than opening seeds. The strip filters by origin, a row
// opens its Diff, and a live session's newest unclicked change can be reverted from the list
// and opened in that session's Intent tab.

test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

const OBJECTIVE = "Ship the ledger parser";
const AMEND = "E2E_AMEND_EXTEND also write the changelog";

interface Goal {
  objective: string | null;
  objectiveVersion: number;
  resolvedPromptRevision: number;
}

async function api<T>(daemon: DaemonHandle, path: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`);
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

async function setFlag(page: Page, daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const response = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "editable-intent", enabled },
  });
  expect(response.ok()).toBe(true);
}

interface SeedRow {
  noteKey: string;
  origin: string;
  actor: string;
  clicked: boolean;
  version: number;
  objective: string;
  previous: string | null;
  instruction: string | null;
  agoMs: number;
}

function seed(daemon: DaemonHandle, rows: SeedRow[]): void {
  const now = Date.now();
  withDaemonDb(daemon, (db) => {
    const insert = db.prepare(`INSERT INTO session_intent_changes
        (note_key, session_id, task_id, objective_version, previous_version, objective, previous_objective,
         origin, source, actor, surface, clicked, instruction, review_id, reverted_change_id, created_at)
        VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?)`);
    for (const r of rows) {
      insert.run(r.noteKey, r.version, r.previous === null ? 0 : r.version - 1, r.objective, r.previous, r.origin,
        r.actor, r.clicked ? "browser" : null, r.clicked ? 1 : 0, r.instruction, now - r.agoMs);
    }
  });
}

const SEED: SeedRow[] = [
  { noteKey: "5b1c0a3e-1111-4c4c-8a8a-000000000001", origin: "amend_auto", actor: "classifier", clicked: false, version: 2,
    objective: "Ship the parser\nand the lexer", previous: "Ship the parser", instruction: "also cover the lexer", agoMs: 3_000 },
  { noteKey: "5b1c0a3e-2222-4c4c-8a8a-000000000002", origin: "carry_over", actor: "daemon", clicked: false, version: 1,
    objective: "Ship the release notes", previous: null,
    instruction: "Carried over from version 3 of an earlier conversation for this task.", agoMs: 2_000 },
  { noteKey: "5b1c0a3e-3333-4c4c-8a8a-000000000003", origin: "replace_auto", actor: "classifier", clicked: false, version: 4,
    objective: "Write the migration guide", previous: "Ship the migration", instruction: "actually write the guide", agoMs: 1_000 },
  // Neither of these is listed: an opening seed, and the operator's own click.
  { noteKey: "5b1c0a3e-4444-4c4c-8a8a-000000000004", origin: "opening", actor: "daemon", clicked: false, version: 1,
    objective: "An opening request nobody should see here", previous: null, instruction: "An opening", agoMs: 500 },
  { noteKey: "5b1c0a3e-5555-4c4c-8a8a-000000000005", origin: "operator_edit", actor: "human", clicked: true, version: 2,
    objective: "An edit the operator clicked", previous: "Before", instruction: null, agoMs: 400 },
];

async function openLedger(page: Page, daemon: DaemonHandle) {
  await page.goto(`${daemon.baseURL}/#/settings/foreman`);
  const ledger = page.locator(".sc-ledger-intent");
  await expect(ledger.getByRole("heading", { name: "Intent changes" })).toBeVisible();
  return ledger;
}

test("the list shows unclicked changes, filters by origin, and opens a row's Diff", async ({ page, daemon }) => {
  await setFlag(page, daemon, true);
  seed(daemon, SEED);
  const ledger = await openLedger(page, daemon);
  const rows = ledger.locator(".sc-scroll > .sc-row");
  await expect(rows).toHaveCount(3);
  // Newest first, and neither the opening seed nor the clicked edit.
  await expect(rows.nth(0)).toContainText("Replaced by the classifier");
  await expect(rows.nth(1)).toContainText("Carried over");
  await expect(rows.nth(2)).toContainText("Amended by the classifier");
  await expect(ledger).not.toContainText("An opening request nobody should see here");
  await expect(ledger).not.toContainText("An edit the operator clicked");
  // No live session holds these conversations: nothing to open, nothing to revert.
  await expect(ledger.getByRole("button", { name: "Revert" })).toHaveCount(0);
  await expect(ledger.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);

  // The strip is the filter.
  const strip = ledger.locator(".sc-strip");
  await expect(strip.getByRole("button", { name: /classifier/ })).toContainText("2");
  await strip.getByRole("button", { name: /carried over/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Carried over");
  await ledger.getByRole("button", { name: "carried over only - show all" }).click();
  await expect(rows).toHaveCount(3);

  // Diff shows what went and what came.
  const amended = ledger.getByRole("group", { name: /^Amended by the classifier, version 2/ });
  await amended.getByRole("button", { name: "Diff" }).click();
  const diff = ledger.locator(".sc-detail .intent-diff");
  await expect(diff.locator(".intent-diff-added")).toContainText("and the lexer");
  await expect(diff.locator(".intent-diff-kept")).toContainText("Ship the parser");
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("intent-changes-ledger");
    mkdirSync(dir, { recursive: true });
    await ledger.screenshot({ path: `${dir}ledger-diff.png` });
  }
});

test("with the flag off there is no Intent changes list", async ({ page, daemon }) => {
  await setFlag(page, daemon, false);
  seed(daemon, SEED);
  await page.goto(`${daemon.baseURL}/#/settings/foreman`);
  await expect(page.locator(".sc-ledger").getByRole("heading", { name: "Decisions" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Intent changes" })).toHaveCount(0);
  const read = await page.request.get(`${daemon.baseURL}/api/intent-changes`);
  expect(read.status()).toBe(404);
});

test("a live session's unclicked change is reverted from the list, and Open lands on its Intent tab", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon, true);
  const known = new Set((await api<Array<{ id: string }>>(daemon, "/api/sessions")).map((s) => s.id));
  await dashboard.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(OBJECTIVE);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const live = sessions.find((s) => s.state !== "exited" && !known.has(s.id));
    sessionId = live?.id ?? "";
    return live?.state ?? "";
  }, { message: "the dispatched session should settle" }).toBe("idle");
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).resolvedPromptRevision).toBe(1);

  // A follow-up the classifier reads as an amendment: a change nobody clicked.
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const reply = dashboard.locator(".console-detail").getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled();
  await reply.fill(AMEND);
  await reply.press("Enter");
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).objectiveVersion,
    { message: "the classifier's amendment should land as version 2" }).toBe(2);

  const ledger = await openLedger(dashboard, daemon);
  const amended = ledger.getByRole("group", { name: /^Amended by the classifier, version 2/ });
  await expect(amended).toBeVisible();
  await expect(amended).toContainText("the classifier");
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("intent-changes-ledger");
    mkdirSync(dir, { recursive: true });
    await ledger.screenshot({ path: `${dir}live-revertable.png` });
  }
  // A Revert whose request never gets an answer may still have been saved, so the list says it
  // does not know rather than that nothing changed. Here the request never left the browser.
  const intentRoute = `**/api/sessions/${encodeURIComponent(sessionId)}/intent`;
  await dashboard.route(intentRoute, (route) => (route.request().method() === "PUT" ? route.abort() : route.fallback()));
  await amended.getByRole("button", { name: "Revert" }).click();
  await expect(ledger.getByRole("alert")).toContainText("No answer came back");
  await expect(ledger.getByRole("alert")).toContainText("the revert may or may not have been saved");
  await expect(ledger.getByRole("alert")).not.toContainText("not reverted");
  expect((await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).objectiveVersion).toBe(2);
  await expect(amended.getByRole("button", { name: "Revert" })).toBeVisible();
  await dashboard.unroute(intentRoute);

  await amended.getByRole("button", { name: "Revert" }).click();
  await expect(ledger.getByRole("alert")).toHaveCount(0);
  // The revert is the operator's click, so the row stays listed but is no longer the newest change.
  await expect(amended.getByRole("button", { name: "Revert" })).toHaveCount(0);
  const goal = await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`);
  expect(goal.objective).toBe(OBJECTIVE);
  expect(goal.objectiveVersion).toBe(3);

  // Open lands on the fleet with that session's Intent tab, whose History shows the revert.
  await amended.getByRole("button", { name: "Open", exact: true }).click();
  const detail = dashboard.locator(".console-detail");
  const history = detail.getByRole("region", { name: "History" });
  await expect(history.locator(".intent-change").first()).toContainText("Reverted");
  await expect(history.locator(".intent-change").first()).toContainText("your click");
  await expect(detail.getByRole("region", { name: "Intent" }).locator(".intent-version")).toHaveText("v3");
});
