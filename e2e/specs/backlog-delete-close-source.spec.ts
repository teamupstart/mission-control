import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { writeGhWritebackScript } from "../fixtures/fake-agents.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { recordsIn } from "../fixtures/records.ts";
import { taskSourcesRevision } from "../fixtures/task-sources.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { Task } from "../../src/shared/types.ts";

const EVIDENCE = artifactsDir("backlog-delete-close-source");

interface RecordedCliCall {
  argv: string[];
  cwd: string;
}

test.use({ daemonEnv: { JIRA_API_TOKEN: "", JIRA_EMAIL: "" } });

async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  const restore = page.viewportSize();
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png` });
  if (restore) await page.setViewportSize(restore);
  console.log(`CAPTURED e2e/.artifacts/backlog-delete-close-source/${name}.png`);
}

async function setDeleteCloseFlag(daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "backlog-delete-close-source", enabled }),
  });
  expect(res.ok, `toggling backlog-delete-close-source=${enabled} returned ${res.status}`).toBe(true);
}

async function useBoardLayout(page: Page, daemon: DaemonHandle): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "board" }),
  });
  expect(res.ok).toBe(true);
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible();
}

async function configureSources(
  page: Page,
  daemon: DaemonHandle,
  sources: unknown[],
): Promise<void> {
  const res = await page.request.put(`${daemon.baseURL}/api/task-sources/config`, {
    data: { revision: await taskSourcesRevision(page, daemon), sources },
  });
  expect(res.ok(), `PUT /api/task-sources/config answered ${res.status()}`).toBe(true);
}

async function sweepSource(page: Page, daemon: DaemonHandle, sourceId: string): Promise<void> {
  const res = await page.request.post(`${daemon.baseURL}/api/task-sources/${sourceId}/sweep`);
  expect(res.ok(), `POST /api/task-sources/${sourceId}/sweep answered ${res.status()}`).toBe(true);
}

async function listTasks(daemon: DaemonHandle): Promise<Task[]> {
  const res = await fetch(`${daemon.baseURL}/api/tasks`);
  expect(res.ok).toBe(true);
  return (await res.json()) as Task[];
}

async function openEditor(page: Page, title: string): Promise<Locator> {
  const card = page.locator(".bl-card", { hasText: title });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit a backlog task" });
  await expect(dialog).toBeVisible();
  return dialog;
}

function ghCalls(daemon: DaemonHandle, verb?: "close" | "comment"): RecordedCliCall[] {
  const all = recordsIn<RecordedCliCall>(daemon.recordDir, (f) => f.startsWith("gh-") && f.endsWith(".json"));
  if (!verb) return all;
  return all.filter((c) => c.argv[0] === "issue" && c.argv[1] === verb);
}

function acliCalls(daemon: DaemonHandle, sub?: "comment" | "transition"): RecordedCliCall[] {
  const all = recordsIn<RecordedCliCall>(daemon.recordDir, (f) => f.startsWith("acli-") && f.endsWith(".json"));
  if (!sub) return all;
  return all.filter((c) => c.argv[0] === "jira" && c.argv[1] === "workitem" && c.argv[2] === sub);
}

function writeAcliState(daemon: DaemonHandle, state: Record<string, unknown>): void {
  writeFileSync(join(daemon.recordDir, "fake-acli-state.json"), JSON.stringify(state, null, 2));
}

test("preview flag gates the confirmation dialog, live toggle applies without reload, and local-only delete never touches upstream or re-imports", async ({
  dashboard,
  daemon,
}) => {
  writeFileSync(
    daemon.ghIssuesPath,
    JSON.stringify([
      {
        number: 101,
        title: "Flag-off issue",
        body: "Swept while preview flag is off",
        url: "https://github.com/acme/demo/issues/101",
        labels: [],
      },
      {
        number: 102,
        title: "Local-only delete issue",
        body: "Delete locally even when auto-writeback resolve is enabled",
        url: "https://github.com/acme/demo/issues/102",
        labels: [],
      },
    ]),
  );
  await configureSources(dashboard, daemon, [
    {
      id: "src-gh",
      kind: "github-issues",
      label: "Acme Issues",
      repoRoot: daemon.repo,
      enabled: false,
      // Auto-writeback resolve ON must NEVER pre-check or silently close on delete.
      writeback: { onPrOpened: true, onCompleted: true, resolve: true },
      config: { repo: "acme/demo" },
    },
  ]);
  await sweepSource(dashboard, daemon, "src-gh");
  await useBoardLayout(dashboard, daemon);

  // 1. Flag explicitly OFF: Delete removes locally immediately with no confirmation modal.
  await setDeleteCloseFlag(daemon, false);
  const editorOff = await openEditor(dashboard, "Flag-off issue");
  await editorOff.getByRole("button", { name: "Delete" }).click();
  await expect(editorOff).toBeHidden();
  await expect(dashboard.getByRole("dialog", { name: "Delete backlog task" })).toHaveCount(0);
  await expect(dashboard.locator(".bl-card", { hasText: "Flag-off issue" })).toHaveCount(0);
  expect(ghCalls(daemon, "close")).toHaveLength(0);
  expect(ghCalls(daemon, "comment")).toHaveLength(0);

  // 2. Toggle preview flag ON live without reloading the page.
  await setDeleteCloseFlag(daemon, true);

  const editorOn = await openEditor(dashboard, "Local-only delete issue");
  await editorOn.getByRole("button", { name: "Delete" }).click();

  const confirm = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("Acme Issues");
  await expect(confirm).toContainText("GitHub issue acme/demo#102");
  await expect(confirm).toContainText("Source-wide automatic write-back settings never pre-select this option");
  await expect(confirm).toContainText("stays open upstream and will not be re-imported automatically");

  const closeCheckbox = confirm.getByRole("checkbox", { name: /Also close GitHub issue acme\/demo#102/ });
  await expect(closeCheckbox).not.toBeChecked();

  await expectContentClearsBorder(confirm);
  await shoot(dashboard, "01-confirm-local-default", confirm);

  // Delete locally only: upstream stays untouched and re-sweeping does not re-import.
  await confirm.getByRole("button", { name: "Cancel" }).focus();
  await dashboard.keyboard.press("Meta+Enter");
  await expect(confirm).toBeHidden();
  await expect(editorOn).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Local-only delete issue" })).toHaveCount(0);
  expect(ghCalls(daemon, "close")).toHaveLength(0);
  expect(ghCalls(daemon, "comment")).toHaveLength(0);

  await sweepSource(dashboard, daemon, "src-gh");
  await expect.poll(async () => (await listTasks(daemon)).map((t) => t.title)).toEqual([]);
});

test("GitHub close works with and without a reason across Backlog editor and Sitrep even with auto-writeback off", async ({
  dashboard,
  daemon,
}) => {
  await setDeleteCloseFlag(daemon, true);
  writeFileSync(
    daemon.ghIssuesPath,
    JSON.stringify([
      {
        number: 201,
        title: "Close with reason",
        body: "Should close as not planned and post comment",
        url: "https://github.com/acme/demo/issues/201",
        labels: [],
      },
      {
        number: 202,
        title: "Close without reason",
        body: "Should close as completed with zero comments",
        url: "https://github.com/acme/demo/issues/202",
        labels: [],
      },
      {
        number: 203,
        title: "Already closed with reason",
        body: "Upstream is already closed; supplied reason should still post once",
        url: "https://github.com/acme/demo/issues/203",
        labels: [],
      },
    ]),
  );
  await configureSources(dashboard, daemon, [
    {
      id: "src-gh",
      kind: "github-issues",
      label: "Acme Issues",
      repoRoot: daemon.repo,
      enabled: false,
      // Auto-writeback OFF must NOT prevent explicit one-time close on delete.
      writeback: { onPrOpened: false, onCompleted: false, resolve: false },
      config: { repo: "acme/demo" },
    },
  ]);
  await sweepSource(dashboard, daemon, "src-gh");
  await useBoardLayout(dashboard, daemon);

  // 1. Close #201 WITH a free-text reason from Backlog editor.
  const seededBefore = await listTasks(daemon);
  const task201Id = seededBefore.find((t) => t.title === "Close with reason")!.id;

  const editor = await openEditor(dashboard, "Close with reason");
  await editor.getByRole("button", { name: "Delete" }).click();
  const confirm = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await expect(confirm).toBeVisible();

  await confirm.getByRole("checkbox", { name: /Also close GitHub issue acme\/demo#201/ }).check();
  await confirm.getByLabel("GitHub close state").selectOption("not-planned");
  await confirm.getByLabel(/Close reason/).fill("Superseded by #205 in the Q4 cleanup.");
  await expect(confirm).toContainText("never deletes the upstream issue");
  await expectContentClearsBorder(confirm);
  await shoot(dashboard, "02-github-checked-with-reason", confirm);

  await confirm.getByLabel(/Close reason/).press("Meta+Enter");
  await expect(confirm).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Close with reason" })).toHaveCount(0);

  await expect.poll(() => ghCalls(daemon, "close").length).toBe(1);
  await expect.poll(() => ghCalls(daemon, "comment").length).toBe(1);
  const close201 = ghCalls(daemon, "close")[0]!;
  expect(close201.argv).toContain("201");
  expect(close201.argv[close201.argv.indexOf("--reason") + 1]).toBe("not planned");
  const comment201 = ghCalls(daemon, "comment")[0]!;
  const body201 = comment201.argv[comment201.argv.indexOf("--body") + 1]!;
  expect(body201).toContain("Superseded by #205 in the Q4 cleanup.");
  expect(body201).not.toContain(task201Id);

  // 2. Close #202 WITHOUT a reason from the Sitrep panel.
  await dashboard.keyboard.press("Shift+P");
  const sitrep = dashboard.getByRole("dialog", { name: "Sitrep" });
  await expect(sitrep).toBeVisible();
  const row202 = sitrep.locator(".report-row", { hasText: "Close without reason" });
  await expect(row202).toBeVisible();
  await row202.getByRole("button", { name: "Delete" }).click();

  const confirm2 = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await expect(confirm2).toBeVisible();
  await confirm2.getByRole("checkbox", { name: /Also close GitHub issue acme\/demo#202/ }).check();
  await confirm2.getByLabel("GitHub close state").selectOption("completed");
  await expect(confirm2).toContainText("without posting a comment");
  await confirm2.getByRole("button", { name: "Close upstream & delete task" }).click();
  await expect(confirm2).toBeHidden();
  await expect(sitrep.locator(".report-row", { hasText: "Close without reason" })).toHaveCount(0);

  await expect.poll(() => ghCalls(daemon, "close").length).toBe(2);
  const close202 = ghCalls(daemon, "close").find((c) => c.argv.includes("202"))!;
  expect(close202.argv[close202.argv.indexOf("--reason") + 1]).toBe("completed");
  // Still only 1 comment total (for #201), zero comments for #202.
  expect(ghCalls(daemon, "comment")).toHaveLength(1);

  // 3. Already-closed GitHub issue #203 WITH a supplied reason preserves upstream closure and posts the comment once.
  writeGhWritebackScript(daemon.home, { close: "already-closed", comment: "ok" });
  const row203 = sitrep.locator(".report-row", { hasText: "Already closed with reason" });
  await expect(row203).toBeVisible();
  await row203.getByRole("button", { name: "Delete" }).click();

  const confirm3 = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await expect(confirm3).toBeVisible();
  await confirm3.getByRole("checkbox", { name: /Also close GitHub issue acme\/demo#203/ }).check();
  await confirm3.getByLabel(/Close reason/).fill("Recorded note on already-closed issue.");
  await confirm3.getByRole("button", { name: "Close upstream & delete task" }).click();
  await expect(confirm3).toBeHidden();
  await expect(sitrep.locator(".report-row", { hasText: "Already closed with reason" })).toHaveCount(0);

  await expect.poll(() => ghCalls(daemon, "close").filter((c) => c.argv.includes("203")).length).toBe(1);
  await expect.poll(() => ghCalls(daemon, "comment").filter((c) => c.argv.includes("203")).length).toBe(1);
  const comment203 = ghCalls(daemon, "comment").find((c) => c.argv.includes("203"))!;
  expect(comment203.argv[comment203.argv.indexOf("--body") + 1]).toContain(
    "Recorded note on already-closed issue.",
  );
});

test("Jira acli uses live project transitions without assuming Done, requires explicit target status when unlisted, and records a supplied reason on already-closed items", async ({
  dashboard,
  daemon,
}) => {
  await setDeleteCloseFlag(daemon, true);
  writeAcliState(daemon, {
    site: "example.atlassian.net",
    status: "In Review",
    transitions: [
      { id: "11", name: "Ready for QA", to: { name: "QA", statusCategory: { key: "indeterminate" } } },
      { id: "41", name: "Won't Do", to: { name: "Cancelled", statusCategory: { key: "done" } } },
    ],
    issues: [
      {
        key: "MC-301",
        self: "https://example.atlassian.net/rest/api/3/issue/301",
        fields: { summary: "Jira live transitions item", description: "Has project-specific transitions" },
      },
      {
        key: "MC-302",
        self: "https://example.atlassian.net/rest/api/3/issue/302",
        fields: { summary: "Jira unlisted transitions item", description: "Must require explicit target status" },
      },
      {
        key: "MC-303",
        self: "https://example.atlassian.net/rest/api/3/issue/303",
        fields: { summary: "Jira already-closed item", description: "Already Done upstream; reason should still post once" },
      },
    ],
  });
  await configureSources(dashboard, daemon, [
    {
      id: "src-jira",
      kind: "jira",
      label: "Platform Jira",
      repoRoot: daemon.repo,
      enabled: false,
      config: { queryVia: "acli", site: "example.atlassian.net", jql: "project = MC", resolveTransition: "" },
    },
  ]);
  await sweepSource(dashboard, daemon, "src-jira");
  await useBoardLayout(dashboard, daemon);

  // 1. Live transitions dropdown (project has "Won't Do (to Cancelled)", no "Done").
  //    Opening the confirmation while unchecked must NOT contact Jira yet (deferred live probe).
  const viewsBeforeOpen = acliCalls(daemon, "view").length;
  const editor1 = await openEditor(dashboard, "Jira live transitions item");
  await editor1.getByRole("button", { name: "Delete" }).click();
  const confirm1 = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await expect(confirm1).toBeVisible();
  const checkbox1 = confirm1.getByRole("checkbox", { name: /Also resolve Jira issue MC-301/ });
  await expect(checkbox1).toBeVisible();
  await expect(checkbox1).not.toBeChecked();
  expect(acliCalls(daemon, "view").length).toBe(viewsBeforeOpen);

  await checkbox1.check();
  await expect(confirm1).toContainText("In Review");
  const transitionSelect = confirm1.getByLabel("Jira transition");
  await expect(transitionSelect).toBeVisible();
  await transitionSelect.selectOption("41");
  await confirm1.getByLabel(/Close reason/).fill("Out of scope for this milestone.");
  await expect(confirm1).toContainText('Moves Jira issue MC-301 (example.atlassian.net) to "Cancelled"');
  await expectContentClearsBorder(confirm1);
  await shoot(dashboard, "03-jira-live-transitions", confirm1);

  await confirm1.getByRole("button", { name: "Resolve upstream & delete task" }).click();
  await expect(confirm1).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Jira live transitions item" })).toHaveCount(0);

  await expect.poll(() => acliCalls(daemon, "comment").length).toBe(1);
  await expect.poll(() => acliCalls(daemon, "transition").length).toBe(1);
  const tr301 = acliCalls(daemon, "transition")[0]!;
  expect(tr301.argv[tr301.argv.indexOf("--key") + 1]).toBe("MC-301");
  expect(tr301.argv[tr301.argv.indexOf("--status") + 1]).toBe("Cancelled");

  // 2. Unlisted transitions (transitions: null): must NOT guess Done; submit disabled until filled.
  writeAcliState(daemon, {
    site: "example.atlassian.net",
    status: "In Review",
    transitions: null,
  });
  const editor2 = await openEditor(dashboard, "Jira unlisted transitions item");
  await editor2.getByRole("button", { name: "Delete" }).click();
  const confirm2 = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await expect(confirm2).toBeVisible();

  await confirm2.getByRole("checkbox", { name: /Also resolve Jira issue MC-302/ }).check();
  const submit2 = confirm2.getByRole("button", { name: "Resolve upstream & delete task" });
  await expect(submit2).toBeDisabled();
  const task302 = (await listTasks(daemon)).find((task) => task.title === "Jira unlisted transitions item")!;
  const deletionRequests: string[] = [];
  dashboard.on("request", (request) => {
    if (request.url().includes(`/api/tasks/${task302.id}`) && ["DELETE", "POST"].includes(request.method())) {
      deletionRequests.push(request.url());
    }
  });
  await confirm2.getByLabel("Target Jira status").press("Meta+Enter");
  await expect(confirm2).toBeVisible();
  await expect(dashboard.locator(".bl-card", { hasText: "Jira unlisted transitions item" })).toHaveCount(1);
  expect(deletionRequests).toHaveLength(0);
  expect(acliCalls(daemon, "transition")).toHaveLength(1);
  await confirm2.getByLabel("Target Jira status").fill("Won't Do");
  await expect(submit2).toBeEnabled();
  await submit2.click();
  await expect(confirm2).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Jira unlisted transitions item" })).toHaveCount(0);

  await expect.poll(() => acliCalls(daemon, "transition").length).toBe(2);
  const tr302 = acliCalls(daemon, "transition").find((c) => c.argv.includes("MC-302"))!;
  expect(tr302.argv[tr302.argv.indexOf("--status") + 1]).toBe("Won't Do");
  // No comment for MC-302 because reason was blank (total comments still 1).
  expect(acliCalls(daemon, "comment")).toHaveLength(1);

  // 3. Already-closed Jira issue WITH a supplied reason: shows existing status, allows entering a
  //    reason, posts that comment exactly once, sends zero transitions, and deletes the local task.
  writeAcliState(daemon, {
    site: "example.atlassian.net",
    status: "Done",
    statusCategory: "done",
    transitions: [],
  });
  const editor3 = await openEditor(dashboard, "Jira already-closed item");
  await editor3.getByRole("button", { name: "Delete" }).click();
  const confirm3 = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await expect(confirm3).toBeVisible();

  await confirm3.getByRole("checkbox", { name: /Also resolve Jira issue MC-303/ }).check();
  await expect(confirm3).toContainText("Current Jira status: Done");
  await expect(confirm3).toContainText('MC-303 is already in “Done”');
  const reason3 = confirm3.getByLabel(/Close reason/);
  await expect(reason3).toBeVisible();
  await reason3.fill("Documenting backlog removal on already-done ticket.");
  await expect(confirm3).toContainText(
    'keeps its current Jira status, posts your reason as a comment, and deletes "Jira already-closed item" from your backlog',
  );
  await expectContentClearsBorder(confirm3);
  await shoot(dashboard, "07-jira-already-closed-with-reason", confirm3);

  await confirm3.getByRole("button", { name: "Confirm closed & delete task" }).click();
  await expect(confirm3).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Jira already-closed item" })).toHaveCount(0);

  await expect.poll(() => acliCalls(daemon, "comment").filter((c) => c.argv.includes("MC-303")).length).toBe(1);
  expect(acliCalls(daemon, "transition").filter((c) => c.argv.includes("MC-303"))).toHaveLength(0);
  const comment303 = acliCalls(daemon, "comment").find((c) => c.argv.includes("MC-303"))!;
  expect(comment303.argv[comment303.argv.indexOf("--body") + 1]).toContain(
    "Documenting backlog removal on already-done ticket.",
  );
});

test("failure preserves local task across reload, retries without duplicate close, handles unknown outcome, and replays repeat events idempotently", async ({
  dashboard,
  daemon,
}) => {
  await setDeleteCloseFlag(daemon, true);
  writeFileSync(
    daemon.ghIssuesPath,
    JSON.stringify([
      {
        number: 401,
        title: "Partial failure retry issue",
        body: "Close succeeds, comment fails, retry completes without re-closing",
        url: "https://github.com/acme/demo/issues/401",
        labels: [],
      },
      {
        number: 402,
        title: "Unknown outcome issue",
        body: "Process dies without reporting outcome",
        url: "https://github.com/acme/demo/issues/402",
        labels: [],
      },
      {
        number: 403,
        title: "Idempotent replay issue",
        body: "Repeat HTTP submission with same operationKey replays safely",
        url: "https://github.com/acme/demo/issues/403",
        labels: [],
      },
      {
        number: 404,
        title: "Unknown outcome retry issue",
        body: "Retry an unconfirmed close after checking upstream",
        url: "https://github.com/acme/demo/issues/404",
        labels: [],
      },
    ]),
  );
  await configureSources(dashboard, daemon, [
    {
      id: "src-gh",
      kind: "github-issues",
      label: "Acme Issues",
      repoRoot: daemon.repo,
      enabled: false,
      config: { repo: "acme/demo" },
    },
  ]);
  await sweepSource(dashboard, daemon, "src-gh");
  await useBoardLayout(dashboard, daemon);

  // 1. Close succeeds, comment fails -> local task preserved with durable recovery.
  writeGhWritebackScript(daemon.home, {
    close: "ok",
    comment: "refused",
    error: "temporary GitHub comment 503",
  });
  const editor401 = await openEditor(dashboard, "Partial failure retry issue");
  await editor401.getByRole("button", { name: "Delete" }).click();
  const dialog401 = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await dialog401.getByRole("checkbox", { name: /Also close GitHub issue acme\/demo#401/ }).check();
  await dialog401.getByLabel(/Close reason/).fill("Duplicate work");
  await dialog401.getByRole("button", { name: "Close upstream & delete task" }).click();

  const recovery401 = dashboard.getByRole("dialog", { name: "Finish or retry source close" });
  await expect(recovery401).toBeVisible();
  await expect(recovery401).toContainText("Closed upstream");
  await expect(recovery401).toContainText("Failed (safe to retry)");
  await expect(recovery401).toContainText("Kept in backlog");
  await expectContentClearsBorder(recovery401);
  await shoot(dashboard, "04-failure-recovery", recovery401);

  // Close modal and reload to prove durable recovery status survives reload on the backlog card.
  await recovery401.getByRole("button", { name: "Close", exact: true }).click();
  await dashboard.reload();
  await expect(dashboard.locator("main.board")).toBeVisible();

  const card401 = dashboard.locator(".bl-card", { hasText: "Partial failure retry issue" });
  await expect(card401).toBeVisible();
  await expect(card401).toContainText(/Could not close acme\/demo#401 upstream/);

  // Fix upstream comment, recover directly from card notice -> skips close, posts comment, deletes task.
  writeGhWritebackScript(daemon.home, { close: "ok", comment: "ok" });
  await card401.getByRole("button", { name: "Finish or retry…" }).click();
  const reopen401 = dashboard.getByRole("dialog", { name: "Finish or retry source close" });
  await expect(reopen401).toBeVisible();
  const retryRequest = dashboard.waitForRequest((request) =>
    request.method() === "POST" && request.url().includes("/delete-with-source-close"),
  );
  await reopen401.getByRole("button", { name: "Keep task" }).focus();
  await dashboard.keyboard.press("Meta+Enter");
  expect((await retryRequest).postDataJSON()).toMatchObject({ recoveryAction: "default" });
  await expect(reopen401).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Partial failure retry issue" })).toHaveCount(0);

  // Verify ZERO duplicate close calls for #401.
  expect(ghCalls(daemon, "close").filter((c) => c.argv.includes("401"))).toHaveLength(1);
  expect(ghCalls(daemon, "comment").filter((c) => c.argv.includes("401"))).toHaveLength(2);

  // 2. Unknown outcome (`no-answer`) -> explicit amber warning + deliberate Delete local task only.
  writeGhWritebackScript(daemon.home, { close: "no-answer" });
  const editor402 = await openEditor(dashboard, "Unknown outcome issue");
  await editor402.getByRole("button", { name: "Delete" }).click();
  const dialog402 = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await dialog402.getByRole("checkbox", { name: /Also close GitHub issue acme\/demo#402/ }).check();
  await dialog402.getByRole("button", { name: "Close upstream & delete task" }).click();

  const recovery402 = dashboard.getByRole("dialog", { name: "Finish or retry source close" });
  await expect(recovery402).toBeVisible();
  await expect(recovery402).toContainText("Upstream outcome unknown");
  await expect(recovery402).toContainText("Unknown - check upstream first");
  await expectContentClearsBorder(recovery402);
  await shoot(dashboard, "05-unknown-outcome-recovery", recovery402);

  await recovery402.getByRole("button", { name: "Delete local task only" }).click();
  await expect(recovery402).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Unknown outcome issue" })).toHaveCount(0);
  expect(ghCalls(daemon, "close").filter((c) => c.argv.includes("402"))).toHaveLength(1);

  // Retry an unknown outcome only through the explicitly selected retry-unknown mode.
  const editor404 = await openEditor(dashboard, "Unknown outcome retry issue");
  await editor404.getByRole("button", { name: "Delete" }).click();
  const dialog404 = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await dialog404.getByRole("checkbox", { name: /Also close GitHub issue acme\/demo#404/ }).check();
  await dialog404.getByRole("button", { name: "Close upstream & delete task" }).click();
  const recovery404 = dashboard.getByRole("dialog", { name: "Finish or retry source close" });
  await expect(recovery404).toContainText("Upstream outcome unknown");
  writeGhWritebackScript(daemon.home, { close: "ok" });
  const unknownRetry = dashboard.waitForRequest((request) =>
    request.method() === "POST" && request.url().includes("/delete-with-source-close"),
  );
  await recovery404.getByRole("button", { name: "Keep task" }).focus();
  await dashboard.keyboard.press("Meta+Enter");
  expect((await unknownRetry).postDataJSON()).toMatchObject({ recoveryAction: "retry-unknown" });
  await expect(recovery404).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Unknown outcome retry issue" })).toHaveCount(0);
  expect(ghCalls(daemon, "close").filter((c) => c.argv.includes("404"))).toHaveLength(2);

  // 3. Repeat HTTP event with the same operationKey replays idempotently with zero extra provider calls.
  writeGhWritebackScript(daemon.home, { close: "ok", comment: "ok" });
  const task403 = (await listTasks(daemon)).find((t) => t.title === "Idempotent replay issue")!;
  const opKey = "e2e-repeat-op-403";
  const firstPost = await dashboard.request.post(
    `${daemon.baseURL}/api/tasks/${task403.id}/delete-with-source-close`,
    { data: { operationKey: opKey, githubCloseReason: "not-planned", reason: "Repeat test" } },
  );
  expect(firstPost.status()).toBe(200);
  const firstJson = await firstPost.json();
  expect(firstJson.idempotentReplay).toBe(false);
  const closesAfterFirst = ghCalls(daemon, "close").filter((c) => c.argv.includes("403")).length;
  const commentsAfterFirst = ghCalls(daemon, "comment").filter((c) => c.argv.includes("403")).length;
  expect(closesAfterFirst).toBe(1);
  expect(commentsAfterFirst).toBe(1);

  const repeatPost = await dashboard.request.post(
    `${daemon.baseURL}/api/tasks/${task403.id}/delete-with-source-close`,
    { data: { operationKey: opKey, githubCloseReason: "not-planned", reason: "Repeat test" } },
  );
  expect(repeatPost.status()).toBe(200);
  const repeatJson = await repeatPost.json();
  expect(repeatJson.idempotentReplay).toBe(true);
  expect(repeatJson.deleted).toBe(true);
  expect(ghCalls(daemon, "close").filter((c) => c.argv.includes("403"))).toHaveLength(1);
  expect(ghCalls(daemon, "comment").filter((c) => c.argv.includes("403"))).toHaveLength(1);
});

test("unsupported read-only source and removed source explain why upstream close is unavailable while still allowing local delete", async ({
  dashboard,
  daemon,
}) => {
  await setDeleteCloseFlag(daemon, true);
  await configureSources(dashboard, daemon, [
    {
      id: "src-uc",
      kind: "jira",
      label: "UpstartClaw Jira",
      repoRoot: daemon.repo,
      enabled: false,
      config: { queryVia: "upstartclaw", site: "example.atlassian.net", jql: "project = MC" },
    },
  ]);

  // Seed one task linked to the read-only UpstartClaw source and one linked to a removed source.
  const seedLinked = async (title: string, source: { sourceId: string; externalId: string; url: string }) => {
    const res = await dashboard.request.post(`${daemon.baseURL}/api/tasks`, {
      data: { repoRoot: daemon.repo, title, intent: "Verify unsupported source handling", backlog: true },
    });
    expect(res.ok()).toBe(true);
    const created = (await res.json()) as { id: string };
    withDaemonDb(daemon, (db) => {
      db.prepare("UPDATE tasks SET source_id = ?, external_id = ?, source_url = ? WHERE id = ?").run(
        source.sourceId,
        source.externalId,
        source.url,
        created.id,
      );
    });
    return created.id;
  };

  await seedLinked("Read-only UpstartClaw task", {
    sourceId: "src-uc",
    externalId: "MC-501",
    url: "https://example.atlassian.net/browse/MC-501",
  });
  await seedLinked("Removed source task", {
    sourceId: "src-deleted",
    externalId: "acme/demo#502",
    url: "https://github.com/acme/demo/issues/502",
  });

  // Restart daemon so its in-memory registry hydrates the linked source columns written to SQLite.
  await daemon.shutdown();
  await daemon.restart();
  await useBoardLayout(dashboard, daemon);

  // 1. Read-only UpstartClaw source.
  const editorUc = await openEditor(dashboard, "Read-only UpstartClaw task");
  await editorUc.getByRole("button", { name: "Delete" }).click();
  const confirmUc = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await expect(confirmUc).toBeVisible();
  await expect(confirmUc).toContainText("Upstream closure unavailable");
  await expect(confirmUc).toContainText(/read-only/i);
  await expect(confirmUc.getByRole("checkbox")).toHaveCount(0);
  await expectContentClearsBorder(confirmUc);
  await shoot(dashboard, "06-unsupported-readonly-source", confirmUc);

  await confirmUc.getByRole("button", { name: "Delete local task", exact: true }).click();
  await expect(confirmUc).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Read-only UpstartClaw task" })).toHaveCount(0);

  // 2. Removed/missing source.
  const editorMissing = await openEditor(dashboard, "Removed source task");
  await editorMissing.getByRole("button", { name: "Delete" }).click();
  const confirmMissing = dashboard.getByRole("dialog", { name: "Delete backlog task" });
  await expect(confirmMissing).toBeVisible();
  await expect(confirmMissing).toContainText("Upstream closure unavailable");
  await expect(confirmMissing).toContainText(/no longer configured/i);
  await expect(confirmMissing.getByRole("checkbox")).toHaveCount(0);

  await confirmMissing.getByRole("button", { name: "Delete local task", exact: true }).click();
  await expect(confirmMissing).toBeHidden();
  await expect(dashboard.locator(".bl-card", { hasText: "Removed source task" })).toHaveCount(0);
});
