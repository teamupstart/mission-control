import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";
import {
  createTask,
  createWorkStream,
  enableWorkStreams,
  setSkin,
} from "../fixtures/work-streams.ts";

async function disableWorkStreams(baseURL: string): Promise<void> {
  const res = await fetch(`${baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "work-streams", enabled: false }),
  });
  expect(res.ok, "disable work-streams flag").toBe(true);
}

const PHASE3_EVIDENCE_DIR = artifactsDir("work-streams-phase3");

async function expectSkinsAndCompactLayout(
  page: Page,
  surface: Locator,
  baseName: string,
  options: { checkModalInset?: boolean; compactWidth?: number } = {},
): Promise<void> {
  const prevSkin = await page.evaluate(() => ({
    skin: document.documentElement.dataset.skin ?? null,
    scheme: document.documentElement.style.colorScheme ?? "",
  }));
  const prevViewport = page.viewportSize() ?? { width: 1280, height: 860 };
  const compactWidth = options.compactWidth ?? 390;

  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(PHASE3_EVIDENCE_DIR, { recursive: true });
  }

  for (const [skin, suffix] of [
    ["orca-dark", "dark"],
    ["orca-light", "light"],
  ] as const) {
    await page.setViewportSize(prevViewport);
    await page.evaluate(
      ({ nextSkin, nextScheme }) => {
        document.documentElement.dataset.skin = nextSkin;
        document.documentElement.style.colorScheme = nextScheme;
      },
      { nextSkin: skin, nextScheme: suffix },
    );
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    await expect(surface).toBeVisible();
    const desktopBox = await surface.boundingBox();
    expect(desktopBox?.width ?? 0, `${baseName} (${skin}) desktop width`).toBeGreaterThan(200);
    expect(desktopBox?.height ?? 0, `${baseName} (${skin}) desktop height`).toBeGreaterThan(80);
    if (options.checkModalInset) {
      await expectContentClearsBorder(surface);
    }
    if (process.env.MC_E2E_EVIDENCE) {
      await page.screenshot({
        path: `${PHASE3_EVIDENCE_DIR}${baseName}-${suffix}.png`,
        animations: "disabled",
      });
    }

    // Exercise compact layout unconditionally in both skins.
    await page.setViewportSize({ width: compactWidth, height: 844 });
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    await expect(surface).toBeVisible();
    const compactBox = await surface.boundingBox();
    expect(compactBox?.width ?? 0, `${baseName} (${skin}) compact width`).toBeGreaterThan(150);
    expect(
      (compactBox?.x ?? 0) + (compactBox?.width ?? 0),
      `${baseName} (${skin}) fits compact viewport width`,
    ).toBeLessThanOrEqual(compactWidth + 2);
    if (options.checkModalInset) {
      await expectContentClearsBorder(surface);
    }
  }

  await page.setViewportSize(prevViewport);
  await page.evaluate(({ skin, scheme }) => {
    if (skin === null) delete document.documentElement.dataset.skin;
    else document.documentElement.dataset.skin = skin;
    document.documentElement.style.colorScheme = scheme;
  }, prevSkin);
  await page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );
}

async function completeWorkStreamByApi(baseURL: string, streamId: string): Promise<void> {
  const detailRes = await fetch(`${baseURL}/api/work-streams/${streamId}`);
  expect(detailRes.ok, `get detail ${streamId}`).toBe(true);
  const detail = (await detailRes.json()) as { completion: { revision: string } };
  const res = await fetch(`${baseURL}/api/work-streams/${streamId}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision: detail.completion.revision }),
  });
  expect(res.ok, `complete work stream ${streamId}`).toBe(true);
}

test("Phase 3 automation: schedules, archived-reference recovery, task sources, Delete refusal -> Reassign -> Delete loop, and Orca Dark/Light skins", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  await enableWorkStreams(daemon.baseURL);
  await setSkin(daemon.baseURL, "orca-dark");

  const billingSync = await createWorkStream(daemon.baseURL, "Billing sync", "#7b7ef0");
  const q3Cleanup = await createWorkStream(daemon.baseURL, "Q3 Cleanup", "#19b3b8");
  const paymentsV2 = await createWorkStream(daemon.baseURL, "Payments v2", "#e0714a");

  // Seed a recurring mission referencing Q3 Cleanup, then archive Q3 Cleanup to exercise Views 25 & 26.
  const createQ3Mission = await fetch(`${daemon.baseURL}/api/schedules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Nightly retry audit",
      expression: "0 8 * * 1",
      timezone: "America/New_York",
      overlapPolicy: "skip-active",
      missedPolicy: "coalesce-latest",
      completionPolicy: "auto-on-conclusion",
      enabled: false,
      template: {
        title: "Audit retry policies",
        intent: "Inspect webhook retry backoff across services.",
        repoRoot: daemon.repo,
        kind: "ship",
        agent: "claude",
        priority: null,
        labels: [],
        model: null,
        effort: null,
        workflowId: null,
        workStreamId: q3Cleanup.id,
      },
    }),
  });
  expect(createQ3Mission.ok, "create Q3 Cleanup schedule").toBe(true);

  await completeWorkStreamByApi(daemon.baseURL, q3Cleanup.id);

  // Seed a paused mission referencing Billing sync.
  const createBillingMission = await fetch(`${daemon.baseURL}/api/schedules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Nightly billing audit",
      expression: "0 9 * * 1",
      timezone: "America/New_York",
      overlapPolicy: "skip-active",
      missedPolicy: "coalesce-latest",
      completionPolicy: "auto-on-conclusion",
      enabled: false,
      template: {
        title: "Audit billing sync",
        intent: "Check invoice synchronization jobs.",
        repoRoot: daemon.repo,
        kind: "ship",
        agent: "claude",
        priority: null,
        labels: [],
        model: null,
        effort: null,
        workflowId: null,
        workStreamId: billingSync.id,
      },
    }),
  });
  expect(createBillingMission.ok, "create Billing sync schedule").toBe(true);

  // Seed a DISABLED GitHub source referencing Billing sync and an active Jira source referencing Payments v2.
  const currentSourcesRes = await fetch(`${daemon.baseURL}/api/task-sources/config`);
  expect(currentSourcesRes.ok, "fetch current task sources revision").toBe(true);
  const currentSources = (await currentSourcesRes.json()) as { revision: string };
  const seedSources = await fetch(`${daemon.baseURL}/api/task-sources/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      revision: currentSources.revision,
      sources: [
        {
          id: "gh-billing",
          kind: "github-issues",
          label: "GitHub: billing-issues",
          enabled: false,
          repoRoot: daemon.repo,
          intervalMs: 15 * 60_000,
          keepUpdated: false,
          maxPerSweep: 20,
          defaults: {
            kind: "bugfix",
            agent: null,
            priority: null,
            labels: [],
            enabled: false,
            workStreamId: billingSync.id,
          },
          writeback: { onPrOpened: false, onCompleted: false, resolve: false },
          config: { repo: "org/billing" },
        },
        {
          id: "jira-payments",
          kind: "jira",
          label: "Jira: Payments Triage",
          enabled: true,
          repoRoot: daemon.repo,
          intervalMs: 15 * 60_000,
          keepUpdated: false,
          maxPerSweep: 20,
          defaults: {
            kind: "bugfix",
            agent: null,
            priority: null,
            labels: [],
            enabled: false,
            workStreamId: paymentsV2.id,
          },
          writeback: { onPrOpened: false, onCompleted: false, resolve: false },
          config: { site: "example.atlassian.net", jql: "project = PAY" },
        },
      ],
    }),
  });
  expect(seedSources.ok, "seed GitHub + Jira task sources").toBe(true);

  // ---- View 26 (Schedule detail) & View 25 (Recurring mission editor) ----
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("navigation", { name: /Work streams/i })).toBeVisible();
  await page.getByRole("button", { name: "Recurring missions" }).click();
  const missionsDialog = page.getByRole("dialog", { name: "Recurring missions" });
  await expect(missionsDialog).toBeVisible();

  await missionsDialog.getByRole("button", { name: /^Nightly retry audit/ }).click();
  await expect(missionsDialog.getByText("Q3 Cleanup (archived)")).toBeVisible();
  await expect(
    missionsDialog.getByText(
      /Retained archived work stream: “Q3 Cleanup” is archived\. Next run will reopen it unless reassigned\./,
    ),
  ).toBeVisible();
  await expect(missionsDialog.getByRole("button", { name: "Reassign in Edit" })).toBeVisible();
  await expect(missionsDialog.getByRole("button", { name: "View stream" })).toBeVisible();
  await expectSkinsAndCompactLayout(page, missionsDialog, "26-schedule-detail", { checkModalInset: false });

  // Click Reassign in Edit -> View 25 Option A (Work stream combobox beside Repo + inline amber warning).
  await missionsDialog.getByRole("button", { name: "Reassign in Edit" }).click();
  const wsCombo = missionsDialog.getByRole("button", { name: "Work stream for future runs" });
  await expect(wsCombo).toBeVisible();
  await expect(wsCombo).toContainText("Q3 Cleanup");
  await expect(wsCombo).toContainText("Archived");
  await expect(
    missionsDialog.getByText(
      /Q3 Cleanup is archived\. Keeping it will automatically reopen that stream the next time this mission runs/,
    ),
  ).toBeVisible();
  await expectSkinsAndCompactLayout(page, missionsDialog, "25-recurring-mission-editor", { checkModalInset: false });

  // Return to detail and verify View stream navigates to Completed work streams.
  await missionsDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await missionsDialog.getByRole("button", { name: "View stream" }).click();
  await expect(page).toHaveURL(/#\/work-streams\?section=completed/);
  await expect(page.getByText("Q3 Cleanup", { exact: true })).toBeVisible();

  // ---- ArchivedScheduleDetail (View 26 for archived missions) ----
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Recurring missions" }).click();
  const archivedCheckDialog = page.getByRole("dialog", { name: "Recurring missions" });
  await expect(archivedCheckDialog).toBeVisible();
  await archivedCheckDialog.getByRole("button", { name: /^Nightly retry audit/ }).click();
  await archivedCheckDialog.getByRole("button", { name: "Archive", exact: true }).click();
  const archiveConfirm = page.getByRole("alertdialog");
  await expect(archiveConfirm).toBeVisible();
  await archiveConfirm.getByRole("button", { name: "Archive mission", exact: true }).click();
  await expect(archiveConfirm).toBeHidden();

  await archivedCheckDialog.getByRole("button", { name: /^Archived/ }).click();
  await archivedCheckDialog.getByRole("button", { name: /^Nightly retry audit/ }).click();
  await expect(archivedCheckDialog.locator(".rm-detail-chips")).toContainText("Q3 Cleanup (archived)");
  await expect(
    archivedCheckDialog.locator(".rm-banner-attention").getByText(/Retained archived work stream:/),
  ).toBeVisible();
  await expect(archivedCheckDialog.getByRole("button", { name: "Unarchive" })).toBeVisible();
  await expect(archivedCheckDialog.getByRole("button", { name: "View stream" })).toBeVisible();
  await archivedCheckDialog.locator("details.rm-config > summary").click();
  await expect(archivedCheckDialog.locator("dl.rm-kv")).toContainText("Work stream");
  await expect(archivedCheckDialog.locator("dl.rm-kv")).toContainText("Q3 Cleanup (archived)");
  await archivedCheckDialog.getByRole("button", { name: "View stream" }).click();
  await expect(page).toHaveURL(/#\/work-streams\?section=completed/);
  await expect(page.getByText("Q3 Cleanup", { exact: true })).toBeVisible();

  // ---- View 17 (Delete references modal) -> Reassign -> View 27 (Task source settings) -> Delete ----
  await page.goto(`${daemon.baseURL}/#/work-streams`);
  await expect(page.getByRole("heading", { name: "Work streams", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Delete Billing sync" }).click();
  const deleteDialog = page.getByRole("dialog", { name: /Delete “Billing sync”/ });
  await expectContentClearsBorder(deleteDialog);
  await deleteDialog.getByRole("button", { name: "Delete stream" }).click();

  const refusedDialog = page.getByRole("dialog", { name: /Can't delete “Billing sync”/ });
  await expect(refusedDialog).toBeVisible();
  await expect(
    refusedDialog.getByText(
      /Still selected by 2 sources\. Reassign them first - Mission Control never silently moves them to Default\./,
    ),
  ).toBeVisible();
  await expect(refusedDialog.getByText("Nightly billing audit", { exact: true })).toBeVisible();
  await expect(refusedDialog.getByText("(paused mission)", { exact: true })).toBeVisible();
  await expect(refusedDialog.getByText("GitHub: billing-issues", { exact: true })).toBeVisible();
  await expect(refusedDialog.getByText("(disabled source)", { exact: true })).toBeVisible();
  await expectSkinsAndCompactLayout(page, refusedDialog, "17-delete-references", { checkModalInset: true });

  // Click Reassign -> next to GitHub: billing-issues -> jumps to Task sources with reassignment highlight (View 27).
  const ghRefItem = refusedDialog.getByRole("listitem").filter({ hasText: "GitHub: billing-issues" });
  await ghRefItem.getByRole("button", { name: "Reassign →" }).click();

  await expect(page).toHaveURL(/#\/settings\/task-sources/);
  await expect(page.getByText("Needs reassignment", { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      /Retained while disabled so re-enabling keeps routing intact\. Change to Default or another open stream to allow deleting “Billing sync”\./,
    ),
  ).toBeVisible();
  const sourceWsCombo = page.getByRole("button", { name: "Default work stream" });
  await expect(sourceWsCombo).toContainText("Billing sync");
  await expectSkinsAndCompactLayout(page, page.locator(".ts-card.is-hl").first(), "27-task-source-settings", { checkModalInset: false });

  // Reassign GitHub: billing-issues to Default.
  await sourceWsCombo.click();
  await page.getByRole("option", { name: "Default", exact: true }).click();
  await expect(sourceWsCombo).toContainText("Default");
  await expect(page.getByText("Needs reassignment")).toHaveCount(0);

  // Verify Jira: Payments Triage also displays its Default work stream combobox.
  await page.getByRole("button", { name: /^Jira: Payments Triage/ }).click();
  await expect(page.getByRole("button", { name: "Default work stream" })).toContainText("Payments v2");

  // Return to Work streams -> Delete Billing sync -> now only Nightly billing audit blocks -> click Reassign →.
  await page.goto(`${daemon.baseURL}/#/work-streams`);
  await page.getByRole("button", { name: "Delete Billing sync" }).click();
  await page.getByRole("button", { name: "Delete stream" }).click();
  const oneRefDialog = page.getByRole("dialog", { name: /Can't delete “Billing sync”/ });
  await expect(oneRefDialog.getByText(/Still selected by 1 source/)).toBeVisible();
  await oneRefDialog.getByRole("button", { name: "Reassign →" }).click();

  // ScheduleEditor opens directly on Nightly billing audit -> switch to Default & Save paused.
  const editorDialog = page.getByRole("dialog", { name: "Recurring missions" });
  const editCombo = editorDialog.getByRole("button", { name: "Work stream for future runs" });
  await expect(editCombo).toContainText("Billing sync");
  await editCombo.click();
  await page.getByRole("option", { name: "Default", exact: true }).click();
  await editorDialog.getByRole("button", { name: "Save paused" }).click();
  await expect(editorDialog.getByRole("button", { name: "Edit" })).toBeVisible();
  await editorDialog.getByRole("button", { name: "Close" }).click();

  // Delete Billing sync now succeeds permanently!
  await page.getByRole("button", { name: "Delete Billing sync" }).click();
  const finalDelete = page.getByRole("dialog", { name: /Delete “Billing sync”/ });
  await finalDelete.getByRole("button", { name: "Delete stream" }).click();
  await expect(finalDelete).toBeHidden();
  await expect(page.getByText("Billing sync", { exact: true })).toHaveCount(0);

  // ---- Preview flag off -> on transition preserves saved Phase 3 references ----
  // Save Nightly billing audit with Payments v2 first, then toggle the preview flag off and back on.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Recurring missions" }).click();
  const flagMissions = page.getByRole("dialog", { name: "Recurring missions" });
  await flagMissions.getByRole("button", { name: /^Nightly billing audit/ }).click();
  await flagMissions.getByRole("button", { name: "Edit", exact: true }).click();
  const assignCombo = flagMissions.getByRole("button", { name: "Work stream for future runs" });
  await assignCombo.click();
  await page.getByRole("option", { name: /Payments v2/ }).click();
  await flagMissions.getByRole("button", { name: "Save paused" }).click();
  await expect(flagMissions.locator(".rm-detail-chips")).toContainText("Payments v2");
  await flagMissions.getByRole("button", { name: "Close" }).click();

  await disableWorkStreams(daemon.baseURL);

  // With work-streams OFF: schedule editor hides Work stream field, task sources hide Default work stream, palette omits Work stream rows.
  // Save an unrelated edit in BOTH editors while the preview flag is disabled so regressions that wipe hidden stream references fail here.
  await page.getByRole("button", { name: "Recurring missions" }).click();
  await expect(flagMissions.locator(".rm-detail-chips")).not.toContainText("Payments v2");
  await flagMissions.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(flagMissions.getByRole("button", { name: "Work stream for future runs" })).toHaveCount(0);
  await flagMissions.getByLabel("Mission name").fill("Nightly billing audit v2");
  await flagMissions.getByRole("button", { name: "Save paused" }).click();
  await expect(flagMissions.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
  await expect(flagMissions.getByRole("heading", { name: "Nightly billing audit v2" })).toBeVisible();
  await flagMissions.getByRole("button", { name: "Close" }).click();

  await page.goto(`${daemon.baseURL}/#/settings/task-sources`);
  await page.getByRole("button", { name: /^Jira: Payments Triage/ }).click();
  await expect(page.getByRole("button", { name: "Default work stream" })).toHaveCount(0);
  const labelsInput = page.getByLabel("Labels on every swept task");
  const saveConfigPromise = page.waitForResponse(
    (res) => res.url().includes("/api/task-sources/config") && res.request().method() === "PUT",
  );
  await labelsInput.fill("triage-off");
  await labelsInput.blur();
  const saveConfigRes = await saveConfigPromise;
  expect(saveConfigRes.ok(), "save unrelated task source edit while work-streams flag is off").toBe(true);

  await page.keyboard.press("Meta+k");
  const offPalette = page.getByRole("dialog", { name: "Search everything" });
  await expect(offPalette).toBeVisible();
  await offPalette.getByRole("combobox", { name: "Search everything" }).fill("Payments v2");
  await expect(offPalette.getByRole("option", { name: /Filter to Payments v2, Work stream/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Re-enable work-streams -> saved references AND unrelated edits on recurring mission, task source, and palette all return intact.
  await enableWorkStreams(daemon.baseURL);

  await page.goto(`${daemon.baseURL}/#/settings/task-sources`);
  await page.getByRole("button", { name: /^Jira: Payments Triage/ }).click();
  await expect(page.getByRole("button", { name: "Default work stream" })).toContainText("Payments v2");
  await expect(page.getByLabel("Labels on every swept task")).toHaveValue("triage-off");

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Recurring missions" }).click();
  await flagMissions.getByRole("button", { name: /^Nightly billing audit v2/ }).click();
  await expect(flagMissions.locator(".rm-detail-chips")).toContainText("Payments v2");
  await flagMissions.getByRole("button", { name: "Close" }).click();

  await page.keyboard.press("Meta+k");
  const onPalette = page.getByRole("dialog", { name: "Search everything" });
  await expect(onPalette).toBeVisible();
  await onPalette.getByRole("combobox", { name: "Search everything" }).fill("Payments v2");
  await expect(onPalette.getByRole("option", { name: /Filter to Payments v2, Work stream/ })).toBeVisible();
  await page.keyboard.press("Escape");
});

test("Phase 3 command palette provider (View 24), Tab kind chip, >50 open streams, and mctl open stream handoff", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  await enableWorkStreams(daemon.baseURL);
  await setSkin(daemon.baseURL, "orca-dark");

  // Create Onboarding first, then Payments v2 with a live session requesting operator permission
  // so Payments v2 carries `1 need you` and demonstrates attention hoisting ahead of Onboarding.
  const onboarding = await createWorkStream(daemon.baseURL, "Onboarding", "#19b3b8");
  const payments = await createWorkStream(daemon.baseURL, "Payments v2", "#e0714a");
  await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Onboarding checklist",
    intent: "Onboarding checklist",
    workStreamId: onboarding.id,
    backlog: false,
  });
  const payTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Fix retry backoff",
    intent: "Fix retry backoff",
    workStreamId: payments.id,
    backlog: false,
  });

  // Wait for Payments v2's session to settle idle, then trigger a pending operator permission ask
  // so Payments v2 shows `1 need you` in amber and hoists above Onboarding in the palette.
  let paySessionId = "";
  await expect.poll(async () => {
    const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
      id: string;
      state: string;
      task?: { id: string } | null;
    }>;
    const hit = sessions.find((s) => s.task?.id === payTask.id && s.state === "idle");
    if (hit) paySessionId = hit.id;
    return paySessionId.length > 0;
  }, { timeout: 30_000 }).toBe(true);

  const askRes = await fetch(
    `${daemon.baseURL}/api/sessions/${encodeURIComponent(paySessionId)}/send`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "ask permission to run the suite" }),
    },
  );
  expect(askRes.ok, "trigger pending attention on Payments v2 session").toBe(true);

  await expect.poll(async () => {
    const res = await fetch(`${daemon.baseURL}/api/work-streams?status=open&limit=50`);
    const body = (await res.json()) as { streams: Array<{ id: string; needsYou: number; counts: { active: number } }> };
    const found = body.streams.find((s) => s.id === payments.id);
    return (found?.needsYou ?? 0) >= 1 && (found?.counts.active ?? 0) >= 1;
  }, { timeout: 25_000 }).toBe(true);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("navigation", { name: /Work streams/i })).toBeVisible();

  // State A (before adding 49 filler streams): both Jump to and Do groups fit in the palette viewport at once,
  // with Payments v2 carrying amber `1 need you` attention hoisted above Onboarding.
  await page.keyboard.press("Meta+k");
  const palette = page.getByRole("dialog", { name: "Search everything" });
  await expect(palette).toBeVisible();
  const searchInput = palette.getByRole("combobox", { name: "Search everything" });

  await searchInput.fill("work stream");
  await expect(palette.getByRole("group", { name: "Jump to" })).toBeVisible();
  await expect(palette.getByRole("group", { name: "Do" })).toBeVisible();
  await expect(palette.getByRole("option", { name: /New work stream…, command/ })).toBeVisible();
  await expect(palette.getByRole("option", { name: /Filter to Payments v2, Work stream/ })).toContainText("1 need you");
  await expectSkinsAndCompactLayout(page, palette, "24-command-palette-groups", { checkModalInset: true });

  // State B: active Tab kind filter ("Work stream only") with Payments v2 (`1 need you`) hoisted first above Onboarding.
  await searchInput.fill("filter");
  for (let i = 0; i < 6; i++) {
    const filterText = await palette.locator(".pal-filter").textContent();
    if (filterText?.includes("Work stream only")) break;
    await searchInput.press("Tab");
  }
  await expect(palette.locator(".pal-filter")).toContainText("Work stream only");
  const firstFilteredOpt = palette.getByRole("option").first();
  await expect(firstFilteredOpt).toContainText("Filter to Payments v2");
  await expect(firstFilteredOpt).toContainText("1 need you");
  await expect(palette.getByRole("option", { name: /Filter to Onboarding, Work stream/ })).toBeVisible();
  await expectSkinsAndCompactLayout(page, palette, "24-command-palette-filtered", { checkModalInset: true });
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();

  // Now create 50+ open streams (archiving and auto-reopening Payments audit beyond the 50 manual cap)
  // to verify pagination beyond page 1 in the Command Palette and mctl open cold-load handoff.
  const streamBeyond = await createWorkStream(daemon.baseURL, "Payments audit", "#cc66e0");
  const schRes = await fetch(`${daemon.baseURL}/api/schedules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Auto reopen 51st",
      expression: "0 8 * * 1",
      timezone: "UTC",
      overlapPolicy: "allow",
      missedPolicy: "coalesce-latest",
      completionPolicy: "auto-on-conclusion",
      enabled: false,
      template: {
        title: "Reopen payments audit",
        intent: "Reopen archived stream beyond 50 cap",
        repoRoot: daemon.repo,
        kind: "ship",
        agent: "claude",
        priority: null,
        labels: [],
        model: null,
        effort: null,
        workflowId: null,
        workStreamId: streamBeyond.id,
      },
    }),
  });
  expect(schRes.ok, "create schedule for 51st stream").toBe(true);
  const schBody = (await schRes.json()) as { id?: string; schedule?: { id: string } };
  const schId = schBody.id ?? schBody.schedule?.id;
  expect(schId).toBeTruthy();
  await completeWorkStreamByApi(daemon.baseURL, streamBeyond.id);
  for (let i = 1; i <= 48; i++) {
    await createWorkStream(
      daemon.baseURL,
      `Stream ${String(i).padStart(2, "0")}`,
      "#19b3b8",
    );
  }
  expect(
    (
      await fetch(`${daemon.baseURL}/api/schedules/${schId}/run-now`, {
        method: "POST",
      })
    ).ok,
    "run-now auto-reopens 51st stream",
  ).toBe(true);

  // Confirm directly from the daemon's paginated API which open stream falls outside the initial 50-row page.
  const page1Res = await fetch(`${daemon.baseURL}/api/work-streams?status=open&limit=50`);
  expect(page1Res.ok, "fetch open work streams page 1").toBe(true);
  const page1 = (await page1Res.json()) as {
    streams: Array<{ id: string; name: string }>;
    nextCursor: string | null;
  };
  expect(page1.streams.length, "initial open page has 50 streams").toBe(50);
  expect(page1.nextCursor, "open streams pagination cursor exists beyond 50").toBeTruthy();
  const page2Res = await fetch(
    `${daemon.baseURL}/api/work-streams?status=open&limit=50&cursor=${encodeURIComponent(page1.nextCursor!)}`,
  );
  expect(page2Res.ok, "fetch open work streams page 2").toBe(true);
  const page2 = (await page2Res.json()) as { streams: Array<{ id: string; name: string }> };
  expect(page2.streams.length, "second open page holds stream beyond initial 50").toBeGreaterThan(0);
  const firstPageIds = new Set(page1.streams.map((item) => item.id));
  const beyondFirstPage = page2.streams[0]!;
  expect(firstPageIds.has(beyondFirstPage.id), "selected stream is confirmed absent from page 1").toBe(false);

  // Reopen Command Palette via Cmd+K -> automatically loads page 2 and discovers the stream beyond row 50.
  await page.keyboard.press("Meta+k");
  await expect(palette).toBeVisible();
  await searchInput.fill(beyondFirstPage.name);
  const beyondOption = palette.getByRole("option", {
    name: new RegExp(`Filter to ${beyondFirstPage.name}, Work stream`),
  });
  await expect(beyondOption).toBeVisible();
  await beyondOption.click();
  await expect(palette).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/fleet\\?stream=${beyondFirstPage.id}`));

  // Reopen Command Palette to verify filtering to Payments v2 routes cleanly.
  await page.keyboard.press("Meta+k");
  await expect(palette).toBeVisible();
  await searchInput.fill("Payments v2");
  await palette.getByRole("option", { name: /Filter to Payments v2, Work stream/ }).click();
  await expect(palette).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/fleet\\?stream=${payments.id}`));

  // Direct `mctl open` Fleet stream handoff URL works cleanly on a cold load.
  await page.goto(`${daemon.baseURL}/#/fleet?stream=${streamBeyond.id}`);
  await expect(page).toHaveURL(new RegExp(`#/fleet\\?stream=${streamBeyond.id}`));
  await expect(page.getByText("Payments audit").first()).toBeVisible();
});
