import { mkdirSync } from "node:fs";

import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Archiving and deleting a Recurring Mission from the Missions dashboard.
 *
 * The reported failure: an operator could not find any way to remove a mission. Archive
 * existed, but it sat in the detail's foot below the whole spine, and an archived mission
 * vanished into a list nothing showed. This drives the whole path a person now takes:
 * archive from the detail header and from a rail row, find both under Archived, unarchive
 * one (it comes back paused), and permanently delete one behind a confirmation that says
 * what goes. Each removal must leave the live list through the daemon's `schedule_remove`
 * event, and the task the mission already filed must still open, with its deep link into
 * the mission saying the mission was deleted rather than failing to load.
 *
 * NO AGENT IS DISPATCHED: Run now files a backlog task and stops there.
 */

const EVIDENCE = artifactsDir("mission-archive-delete");

async function shoot(page: Page, name: string, scrollTo?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  if (scrollTo) await scrollTo.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/mission-archive-delete/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

interface StoredSchedule {
  id: string;
  name: string;
  enabled: boolean;
  archivedAt: number | null;
}

interface TaskSnapshot {
  id: string;
  title: string;
  status: string;
  scheduleId: string | null;
}

/** A PAUSED mission, so no clock runs while the spec drives it. */
function seedMission(daemon: DaemonHandle, name: string): Promise<StoredSchedule> {
  return api<StoredSchedule>(daemon, "/api/schedules", {
    name,
    expression: "0 3 * * *",
    timezone: "UTC",
    overlapPolicy: "skip-active",
    missedPolicy: "coalesce-latest",
    enabled: false,
    template: {
      title: `${name} task`,
      intent: `Whatever ${name} is for.`,
      repoRoot: daemon.repo,
      kind: "ship",
    },
  });
}

const AUDIT = "Weekly audit";
const SWEEP = "Inbox sweep";

test("a mission is archived, found under Archived, and deleted; its filed task still opens", async ({
  dashboard,
  daemon,
}) => {
  const audit = await seedMission(daemon, AUDIT);
  const sweep = await seedMission(daemon, SWEEP);
  // The audit files one task before it is retired. That task must survive the deletion.
  await api(daemon, `/api/schedules/${audit.id}/run-now`, {});
  let filed: TaskSnapshot | undefined;
  await expect
    .poll(async () => {
      filed = (await api<TaskSnapshot[]>(daemon, "/api/tasks")).find((t) => t.scheduleId === audit.id);
      return filed?.status ?? null;
    })
    .toBe("backlog");

  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  const missions = dashboard.getByRole("dialog", { name: "Recurring missions" });
  const rail = missions.locator(".rm-catalog-rows");
  // A row's accessible name starts with the mission's name; its Archive action's starts with
  // "Archive", so anchoring keeps the two apart.
  const row = (name: string) => rail.getByRole("button", { name: new RegExp(`^${name}`) });
  await expect(row(AUDIT)).toBeVisible();
  await row(AUDIT).click();

  // Archive sits in the detail header, beside Pause and Edit, without scrolling the spine.
  const header = missions.locator(".rm-detail-actions");
  await expect(header.getByRole("button", { name: "Archive", exact: true })).toBeInViewport();
  await expect(header.getByRole("button", { name: "Delete", exact: true })).toBeInViewport();
  await shoot(dashboard, "01-detail-header-actions", header);

  // Archive from the detail: confirmed in the panel, then gone from the live list.
  await header.getByRole("button", { name: "Archive", exact: true }).click();
  const archiveConfirm = missions.getByRole("alertdialog", { name: `Archive “${AUDIT}”?` });
  await expect(archiveConfirm).toBeVisible();
  await expect(archiveConfirm).toContainText("with its run history kept");
  await expect(archiveConfirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await shoot(dashboard, "02-archive-confirm", archiveConfirm);
  await archiveConfirm.getByRole("button", { name: "Archive mission" }).click();
  await expect(archiveConfirm).toHaveCount(0);
  await expect(row(AUDIT)).toHaveCount(0);

  // Archive from a rail row: the row's own action asks the same question.
  await row(SWEEP).hover();
  await rail.getByRole("button", { name: `Archive ${SWEEP}` }).click();
  const sweepConfirm = missions.getByRole("alertdialog", { name: `Archive “${SWEEP}”?` });
  await sweepConfirm.getByRole("button", { name: "Archive mission" }).click();
  await expect(row(SWEEP)).toHaveCount(0);
  await expect(missions.getByText("No recurring missions yet.", { exact: false })).toBeVisible();
  expect((await api<StoredSchedule[]>(daemon, "/api/schedules")).map((s) => s.id)).toEqual([]);

  // Both are findable under Archived.
  const toggle = missions.getByRole("button", { name: /^Archived/ });
  await expect(toggle).toContainText("2");
  await toggle.click();
  await expect(row(AUDIT)).toBeVisible();
  await expect(row(SWEEP)).toBeVisible();
  await shoot(dashboard, "03-archived-list", rail);

  // Unarchive brings the sweep back to the live list, paused.
  await row(SWEEP).click();
  await missions.getByRole("button", { name: "Unarchive" }).click();
  await expect(missions.getByRole("button", { name: "← Live missions" })).toHaveCount(0);
  await expect(row(SWEEP)).toBeVisible();
  await expect(header.getByRole("button", { name: "Resume" })).toBeVisible();
  await expect
    .poll(async () => (await api<StoredSchedule[]>(daemon, "/api/schedules")).find((s) => s.id === sweep.id))
    .toMatchObject({ archivedAt: null, enabled: false });

  // Delete the archived audit, behind a confirmation that says what is removed.
  await missions.getByRole("button", { name: /^Archived/ }).click();
  await row(AUDIT).click();
  await missions.locator(".rm-detail-actions").getByRole("button", { name: "Delete", exact: true }).click();
  const deleteConfirm = missions.getByRole("alertdialog", { name: `Delete “${AUDIT}” permanently?` });
  await expect(deleteConfirm).toContainText("removes the mission, its schedule and its run history");
  await expect(deleteConfirm).toContainText("It cannot be undone.");
  await expect(deleteConfirm).toContainText("Tasks it already filed keep working");
  await shoot(dashboard, "04-delete-confirm", deleteConfirm);
  await deleteConfirm.getByRole("button", { name: "Delete mission" }).click();
  await expect(deleteConfirm).toHaveCount(0);
  await expect(row(AUDIT)).toHaveCount(0);
  await expect(missions.getByText("No archived missions.")).toBeVisible();
  expect((await api<StoredSchedule[]>(daemon, "/api/schedules/archived")).map((s) => s.id)).toEqual([]);

  // Delete a LIVE mission from its header: it leaves the live list through schedule_remove.
  await missions.getByRole("button", { name: "← Live missions" }).click();
  await row(SWEEP).click();
  await missions.locator(".rm-detail-actions").getByRole("button", { name: "Delete", exact: true }).click();
  await missions
    .getByRole("alertdialog", { name: `Delete “${SWEEP}” permanently?` })
    .getByRole("button", { name: "Delete mission" })
    .click();
  await expect(row(SWEEP)).toHaveCount(0);
  await expect(missions.getByText("No recurring missions yet.", { exact: false })).toBeVisible();
  await missions.getByRole("button", { name: "Close" }).click();

  // The task the deleted mission filed is still on the backlog and still opens.
  await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "board" }),
  });
  await dashboard.reload();
  const card = dashboard.locator("main.board section.board-backlog .bl-card", { hasText: `${AUDIT} task` });
  await expect(card).toBeVisible();

  // Its provenance link lands on a plain "this mission was deleted" state, not a broken page.
  await card.getByRole("button", { name: /^Scheduled · / }).click();
  const history = dashboard.getByRole("dialog", { name: "Recurring missions" });
  await expect(history.getByText("This mission was deleted.")).toBeVisible();
  await expect(history.getByText("History is unavailable for this mission.")).toHaveCount(0);
  await shoot(dashboard, "05-deleted-deep-link", history.getByText("This mission was deleted."));
  await history.getByRole("button", { name: "Close" }).click();

  await card.getByRole("button", { name: `${AUDIT} task`, exact: true }).click();
  const editor = dashboard.getByRole("dialog", { name: "Edit a backlog task" });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("textbox").first()).toBeVisible();
  const still = (await api<TaskSnapshot[]>(daemon, "/api/tasks")).find((t) => t.id === filed!.id);
  expect(still).toMatchObject({ status: "backlog", scheduleId: audit.id });
});

/**
 * The reported problem, reproduced as a person meets it: a mission that has run a few times
 * has a run history long enough to fill the detail, and the operator looks for a way to
 * remove it. Before the fix this fails at the first assertion - Archive sat in the detail's
 * foot below the spine, out of the viewport, there was no Delete at all, and an archived
 * mission had nowhere to be found. `MC_E2E_EVIDENCE_PHASE` labels the screenshots so the
 * pre-fix and fixed builds can be captured side by side.
 */
test("a mission with run history offers Archive and Delete without scrolling, and archived missions can be found", async ({
  dashboard,
  daemon,
}) => {
  const phase = process.env.MC_E2E_EVIDENCE_PHASE ?? "fixed";
  const mission = await api<StoredSchedule>(daemon, "/api/schedules", {
    name: AUDIT,
    expression: "0 3 * * *",
    timezone: "UTC",
    overlapPolicy: "allow",
    missedPolicy: "coalesce-latest",
    enabled: false,
    template: { title: `${AUDIT} task`, intent: "Audit.", repoRoot: daemon.repo, kind: "ship" },
  });
  for (let run = 0; run < 8; run++) await api(daemon, `/api/schedules/${mission.id}/run-now`, {});

  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  const missions = dashboard.getByRole("dialog", { name: "Recurring missions" });
  await missions.locator(".rm-catalog-rows").getByRole("button", { name: new RegExp(`^${AUDIT}`) }).click();
  await expect(missions.getByText("Filed a backlog task").first()).toBeVisible();
  await shoot(dashboard, `10-${phase}-detail-with-history`);

  // Where an operator looks for it: on screen, without scrolling past the run history.
  await expect(missions.getByRole("button", { name: "Archive", exact: true })).toBeInViewport({ timeout: 5_000 });
  await expect(missions.getByRole("button", { name: "Delete", exact: true })).toBeInViewport({ timeout: 5_000 });

  // And once archived, the mission is still findable.
  await api(daemon, `/api/schedules/${mission.id}/archive`, {});
  await expect(missions.locator(".rm-catalog-rows").getByRole("button", { name: new RegExp(`^${AUDIT}`) })).toHaveCount(0);
  await missions.getByRole("button", { name: /^Archived/ }).click({ timeout: 5_000 });
  await expect(missions.locator(".rm-catalog-rows").getByRole("button", { name: new RegExp(`^${AUDIT}`) })).toBeVisible();
  await expect(missions.getByRole("button", { name: "Unarchive" })).toBeVisible();
  await shoot(dashboard, `11-${phase}-archived-found`);
});

/**
 * The confirmation's other answers, and the Archived list's other failure modes: Cancel
 * changes nothing; a delete the daemon refuses keeps the dialog open with the error and
 * succeeds on retry; an Archived read that fails says so and offers Retry instead of claiming
 * there are no archived missions; a delete from another window leaves this one's Archived
 * list and count; and a mission created while Archived is open lands in the live list.
 */
test("cancel, a failed delete, a failed archived read, and another window's delete all leave the panel truthful", async ({
  dashboard,
  daemon,
}) => {
  const audit = await seedMission(daemon, AUDIT);
  const sweep = await seedMission(daemon, SWEEP);

  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  const missions = dashboard.getByRole("dialog", { name: "Recurring missions" });
  const rail = missions.locator(".rm-catalog-rows");
  const row = (name: string) => rail.getByRole("button", { name: new RegExp(`^${name}`) });
  const header = missions.locator(".rm-detail-actions");
  await row(AUDIT).click();

  // Cancel writes nothing.
  await header.getByRole("button", { name: "Delete", exact: true }).click();
  const confirm = missions.getByRole("alertdialog", { name: `Delete “${AUDIT}” permanently?` });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row(AUDIT)).toBeVisible();
  expect((await api<StoredSchedule[]>(daemon, "/api/schedules")).map((s) => s.id)).toContain(audit.id);

  // A refused delete keeps the dialog and says why; the retry goes through.
  await dashboard.route("**/api/schedules/*/delete", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "disk is full" }) }),
  );
  await header.getByRole("button", { name: "Delete", exact: true }).click();
  await confirm.getByRole("button", { name: "Delete mission" }).click();
  await expect(confirm.getByRole("alert")).toContainText("disk is full");
  await expect(row(AUDIT)).toBeVisible();
  expect((await api<StoredSchedule[]>(daemon, "/api/schedules")).map((s) => s.id)).toContain(audit.id);
  await shoot(dashboard, "06-delete-failed", confirm);
  await dashboard.unroute("**/api/schedules/*/delete");
  await confirm.getByRole("button", { name: "Delete mission" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row(AUDIT)).toHaveCount(0);

  // An Archived read that fails is reported with a Retry, never as an empty list.
  await api(daemon, `/api/schedules/${sweep.id}/archive`, {});
  await expect(row(SWEEP)).toHaveCount(0);
  await dashboard.route("**/api/schedules/archived", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) }),
  );
  await missions.getByRole("button", { name: /^Archived/ }).click();
  const failure = missions.getByRole("alert").filter({ hasText: "Archived missions could not be loaded." });
  await expect(failure).toBeVisible();
  await expect(missions.getByText("No archived missions.")).toHaveCount(0);
  await shoot(dashboard, "07-archived-load-failed", failure);
  await dashboard.unroute("**/api/schedules/archived");
  await failure.getByRole("button", { name: "Retry" }).click();
  await expect(failure).toHaveCount(0);
  await expect(row(SWEEP)).toBeVisible();

  // Another window deletes the archived mission: this panel drops it too.
  await api(daemon, `/api/schedules/${sweep.id}/delete`, { confirm: true });
  await expect(row(SWEEP)).toHaveCount(0);
  await expect(missions.getByText("No archived missions.")).toBeVisible();

  // A mission created while Archived is open is shown, selected, in the live list.
  const created = "Fresh mission";
  await missions.getByRole("button", { name: "Create mission" }).click();
  await dashboard.getByPlaceholder("e.g. Dependency audit").fill(created);
  await dashboard.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dashboard.getByPlaceholder("e.g. Run dependency audit and update unsafe packages").fill("Fresh task");
  await dashboard.getByPlaceholder("What should the agent do each run?").fill("Do the fresh thing.");
  await dashboard.getByRole("button", { name: "Save paused" }).click();
  await expect(row(created)).toBeVisible();
  await expect(row(created)).toHaveAttribute("aria-current", "true");
  await expect(missions.getByRole("button", { name: "← Live missions" })).toHaveCount(0);
  await expect(missions.getByRole("button", { name: /^Archived/ })).toBeVisible();
});

/**
 * Unarchive selects the mission before its live row arrives, and holds that selection
 * through the gap. If another window deletes it in that gap, the row never arrives: the
 * hold must end and fall back to a mission that exists, not leave an empty detail.
 */
test("a restored selection whose mission is deleted in the gap falls back to a live mission", async ({
  dashboard,
  daemon,
}) => {
  const audit = await seedMission(daemon, AUDIT);
  await seedMission(daemon, SWEEP);
  await api(daemon, `/api/schedules/${audit.id}/archive`, {});

  await dashboard.getByRole("button", { name: "Recurring missions" }).click();
  const missions = dashboard.getByRole("dialog", { name: "Recurring missions" });
  const rail = missions.locator(".rm-catalog-rows");
  const row = (name: string) => rail.getByRole("button", { name: new RegExp(`^${name}`) });
  await missions.getByRole("button", { name: /^Archived/ }).click();
  await row(AUDIT).click();

  // The daemon unarchives (its upsert reaches the page), then another window deletes the
  // mission, and only then does this window's unarchive response land.
  await dashboard.route("**/api/schedules/*/unarchive", async (route) => {
    const response = await route.fetch();
    await api(daemon, `/api/schedules/${audit.id}/delete`, { confirm: true });
    await expect(row(AUDIT)).toHaveCount(0);
    await route.fulfill({ response });
  });
  await missions.getByRole("button", { name: "Unarchive" }).click();

  await expect(row(SWEEP)).toHaveAttribute("aria-current", "true", { timeout: 10_000 });
  await expect(missions.locator(".rm-detail-actions").getByRole("button", { name: "Resume" })).toBeVisible();
});
