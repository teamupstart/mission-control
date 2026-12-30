import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { tempDir } from "../../test/temp-root.mjs";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { seedRepo, type DaemonHandle } from "../fixtures/daemon.ts";
import { expectDashboardReady, waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

const EVIDENCE = artifactsDir("dispatch-trust-card");

/**
 * The indexed folder, OUTSIDE the daemon's state home.
 *
 * The fixture's own workspace lives inside its `MISSION_HOME`, and a folder inside Mission
 * Control's state directory is exactly what the trusted-folder routes refuse - so the card would
 * rightly never offer it. An operator's `~/code` sits beside `~/.mission-control`, not inside it,
 * and this folder stands in for that: the only indexed directory, holding two repositories.
 * Seeded at load, before any daemon starts, because the repository scan is cached behind a TTL.
 */
const code = join(realpathSync(tempDir("mc-e2e-trust-card-")), "code");
const alpha = seedRepo(code, "alpha");
const beta = seedRepo(code, "beta");
const FOLDER_BUTTON = `Trust ${code} (2 repositories)`;
// A real repository outside every indexed directory, so the repository picker never lists it.
const gamma = seedRepo(join(dirname(code), "unindexed"), "gamma");
// A linked worktree of beta outside beta's own checkout and outside the index. Trusting it trusts
// beta, the main checkout, and no allowlist entry for beta is a prefix of this path.
const betaWorktree = join(dirname(code), "worktrees", "beta-feature");
execFileSync("git", ["-C", beta, "worktree", "add", "-q", "-b", "beta-feature", betaWorktree], { stdio: "pipe" });

test.use({ daemonEnv: { MISSION_WORKSPACE_DIRS: code } });

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

/** The three allowlists a Dispatch trust card writes, read from their own owners. */
async function allowlists(daemon: DaemonHandle): Promise<Record<"foreman" | "workflows" | "inspector", string[]>> {
  const read = async (path: string) => (await api<{ repoAllowlist: string[] }>(daemon, path)).repoAllowlist;
  return {
    foreman: await read("/api/foreman/config"),
    workflows: await read("/api/workflows/config"),
    inspector: await read("/api/inspector/config"),
  };
}

async function turnOnTrustedFolders(page: Page, daemon: DaemonHandle): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "trusted-folders", enabled: true }, "PUT");
  await page.reload();
  // The first stream snapshot applies the seeded flag offs and redraws the topbar. A click before
  // it can press Dispatch and release over the Residents button that slides under the pointer.
  await expectDashboardReady(page);
}

/**
 * Review evidence, captured only when a run explicitly asks for it. The window, with the card
 * scrolled into view, because the dialog is taller than the viewport and a shot of the dialog
 * alone clips the card it is meant to show.
 */
async function shoot(page: Page, card: Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/dispatch-trust-card/${name}.png`);
}

/** Open Dispatch and fill the repository and the task, leaving After work at its default. */
async function fillDispatch(page: Page, repo: string, intent: string): Promise<Locator> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(repo);
  // RepoCombobox portals its list over the form. Close it before reaching the fields below.
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  return dialog;
}

/**
 * The daemon's default After work is the built-in review, which delivers Live, and the
 * Workflows allowlist starts empty, so the first dispatch is refused.
 */
test("a Live-delivery refusal offers to trust the repository in place, and the next dispatch goes", async ({
  dashboard,
  daemon,
}) => {
  await turnOnTrustedFolders(dashboard, daemon);
  const dialog = await fillDispatch(dashboard, alpha, "Rename the flexbox helper and update its callers.");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();

  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText(
    "This workflow uses Live delivery, which is not granted for this repository.",
  );
  await expect(dialog.getByRole("button", { name: "Grant it in Trust" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
  const onlyThis = card.getByRole("button", { name: "Trust only this repository" });
  await expect(onlyThis).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
  await expectContentClearsBorder(dialog);
  await shoot(dashboard, card, "live-delivery-refusal-card");

  await onlyThis.click();

  await expect.poll(() => allowlists(daemon)).toEqual({
    foreman: [alpha],
    workflows: [alpha],
    inspector: [alpha],
  });
  await expect(card).toBeHidden();
  await expect(dialog.locator(".dispatch-error")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeFocused();
  await expect(dialog.getByPlaceholder("What should this agent do?"))
    .toHaveValue("Rename the flexbox helper and update its callers.");

  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
});

test("an autopilot hold is offered before submit, and trusting the folder clears it", async ({
  dashboard,
  daemon,
}) => {
  await api(daemon, "/api/foreman/config", {
    enabled: true,
    mode: "live",
    autoBacklog: true,
    repoAllowlist: [],
  }, "PUT");
  await api(daemon, "/api/foreman/heartbeat", { workerId: "e2e-dispatch-trust-card" });
  await turnOnTrustedFolders(dashboard, daemon);

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");

  // Backlog details stays folded, as on every fresh form.
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText(
    `Autopilot cannot schedule this task: ${basename(beta)} is not trusted for Foreman. Manual launch still works.`,
  );
  await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
  const folderButton = card.getByRole("button", { name: FOLDER_BUTTON });
  await expect(folderButton).toBeVisible();
  await expect(card.getByRole("button", { name: "Trust only this repository" })).toBeVisible();
  await expectContentClearsBorder(dialog);
  await shoot(dashboard, card, "autopilot-hold-card");

  await dialog.getByRole("button", { name: /^Backlog details/ }).click();
  const autopilot = dialog.getByRole("switch", { name: "Allow backlog autopilot to schedule this task" });
  await autopilot.click();
  await expect(card).toBeHidden();
  await autopilot.click();
  await expect(card).toBeVisible();

  await folderButton.click();

  await expect.poll(() => allowlists(daemon)).toEqual({
    foreman: [code],
    workflows: [code],
    inspector: [code],
  });
  await expect(card).toBeHidden();
  // Focus lands on Add to backlog, never the primary: a key press after trusting must not
  // launch an agent the operator meant to shelve.
  await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeFocused();
});

/**
 * Editing a backlog task and pressing Dispatch now saves the row before it launches, so the
 * Live-delivery refusal arrives as "saved, but ...".
 */
test("a refusal after the task was saved says the saved task can launch from the backlog", async ({
  dashboard,
  daemon,
}) => {
  await turnOnTrustedFolders(dashboard, daemon);
  const title = "Trust after the save";
  const dialog = await fillDispatch(dashboard, alpha, "Tidy the README badges.");
  await dialog.getByRole("button", { name: /^Backlog details/ }).click();
  await dialog.getByPlaceholder("summarized from the task if left blank").fill(title);
  await dialog.getByRole("button", { name: "Add to backlog" }).click();
  await expect(dialog).toBeHidden();

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  const backlogCard = dashboard.locator(".bl-card", { hasText: title });
  await backlogCard.getByRole("button", { name: title, exact: true }).click();
  const editor = dashboard.getByRole("dialog", { name: "Edit a backlog task" });
  await expect(editor).toBeVisible();
  await editor.getByRole("button", { name: "Dispatch now" }).click();

  const card = editor.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText(
    "saved, but This workflow uses Live delivery, which is not granted for this repository.",
  );
  await card.getByRole("button", { name: "Trust only this repository" }).click();

  await expect.poll(() => allowlists(daemon)).toEqual({
    foreman: [alpha],
    workflows: [alpha],
    inspector: [alpha],
  });
  await expect(card).toBeHidden();
  const notice = editor.getByRole("status").filter({ hasText: "Trusted. The saved task can launch from the backlog." });
  await expect(notice).toBeVisible();
  await expect(editor.locator(".dispatch-error")).toHaveCount(0);
  await shoot(dashboard, notice, "saved-task-trusted-notice");
});

/**
 * Replace the Workflows allowlist through its legacy whole-config route.
 *
 * Read-modify-write over the route's own body, because `PUT /api/workflows/config` takes the
 * whole legacy config object: a hand-built body would pin every other field to a guess.
 */
async function setWorkflowsAllowlist(daemon: DaemonHandle, repoAllowlist: string[]): Promise<void> {
  const config = await api<Record<string, unknown>>(daemon, "/api/workflows/config");
  await api(daemon, "/api/workflows/config", { ...config, repoAllowlist }, "PUT");
}

/**
 * A real refusal rather than a stubbed one: the Workflows allowlist is filled to its 500-entry
 * cap, then one entry is freed for the retry.
 */
test("a refused trust write is shown in the card, leaves dispatch alone, and succeeds on retry", async ({
  dashboard,
  daemon,
}) => {
  // Paths outside the home directory and the state home, so the broad-entry rule accepts them.
  const elsewhere = join(dirname(code), "elsewhere");
  const full = Array.from({ length: 500 }, (_, i) => join(elsewhere, String(i)));
  await setWorkflowsAllowlist(daemon, full);
  await turnOnTrustedFolders(dashboard, daemon);

  const dialog = await fillDispatch(dashboard, alpha, "Bump the lint config.");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const onlyThis = card.getByRole("button", { name: "Trust only this repository" });
  await onlyThis.click();

  await expect(card.getByRole("alert")).toHaveText(
    `The Workflows allowlist already holds 500 entries, so "${alpha}" was not trusted anywhere. Remove an entry in Trust first.`,
  );
  expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: full, inspector: [] });
  await expect(card).toContainText("This workflow uses Live delivery, which is not granted for this repository.");
  await expect(onlyThis).toBeVisible();
  await expect(onlyThis).not.toHaveAttribute("aria-disabled", "true");
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
  await shoot(dashboard, card, "refused-trust-write");

  await setWorkflowsAllowlist(daemon, full.slice(1));
  await onlyThis.click();

  await expect.poll(() => allowlists(daemon)).toEqual({
    foreman: [alpha],
    workflows: [...full.slice(1), alpha],
    inspector: [alpha],
  });
  await expect(card).toBeHidden();
  await expect(dialog.locator(".dispatch-error")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeFocused();
});

test("a failed folder-offer read hides only the folder button, and the repository button still trusts", async ({
  dashboard,
  daemon,
}) => {
  await turnOnTrustedFolders(dashboard, daemon);
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "workspace scan unavailable: the scan stalled" }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, alpha, "Bump the lint config.");
  const failedOffer = dashboard.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/trust/repositories"
    && response.request().method() === "GET");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toBeVisible();
  // The browser received the 503, and the card has processed it: it stops announcing the read
  // as in flight. Only then is a missing folder button the claim under test.
  expect((await failedOffer).status()).toBe(503);
  await expect(card).toHaveAttribute("aria-busy", "false");
  await expect(card.getByRole("button", { name: /^Trust .*repositor(y|ies)\)$/ })).toHaveCount(0);
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toHaveCount(0);
  await expect(card.getByRole("alert")).toHaveCount(0);
  const onlyThis = card.getByRole("button", { name: "Trust only this repository" });
  await expect(onlyThis).toBeVisible();
  await shoot(dashboard, card, "failed-folder-offer");

  await onlyThis.click();

  await expect.poll(() => allowlists(daemon)).toEqual({
    foreman: [alpha],
    workflows: [alpha],
    inspector: [alpha],
  });
  await expect(card).toBeHidden();
});

test("an autopilot hold over two repositories moves to the second after the first is trusted", async ({
  dashboard,
  daemon,
}) => {
  await api(daemon, "/api/foreman/config", {
    enabled: true,
    mode: "live",
    autoBacklog: true,
    repoAllowlist: [],
  }, "PUT");
  await api(daemon, "/api/foreman/heartbeat", { workerId: "e2e-dispatch-trust-card" });
  await turnOnTrustedFolders(dashboard, daemon);

  const dialog = await fillDispatch(dashboard, alpha, "Share the lint preset across both repositories.");
  await dialog.getByRole("button", { name: "Add another repo" }).click();
  await dialog.getByPlaceholder("repo to attach…").fill(beta);
  await dashboard.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Attach repo" }).click();

  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText(
    `Autopilot cannot schedule this task: ${basename(alpha)} and ${basename(beta)} are not trusted for Foreman. Manual launch still works.`,
  );
  const first = card.getByRole("button", { name: `Trust only ${basename(alpha)}` });
  await expect(first).toBeVisible();
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
  await shoot(dashboard, card, "autopilot-hold-two-repositories");

  await first.focus();
  await dashboard.keyboard.press("Enter");

  await expect.poll(async () => (await allowlists(daemon)).foreman).toEqual([alpha]);
  await expect(card).toContainText(
    `Autopilot cannot schedule this task: ${basename(beta)} is not trusted for Foreman. Manual launch still works.`,
  );
  await expect(card).toHaveAttribute("aria-busy", "false");
  await expect(card.getByRole("button", { name: `Trust only ${basename(alpha)}` })).toHaveCount(0);
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
  // The same card moved on, so focus stays on it rather than going to Add to backlog.
  const second = card.getByRole("button", { name: "Trust only this repository" });
  await expect(second).toBeFocused();

  await dashboard.keyboard.press("Enter");

  await expect.poll(() => allowlists(daemon)).toEqual({
    foreman: [alpha, beta],
    workflows: [alpha, beta],
    inspector: [alpha, beta],
  });
  await expect(card).toBeHidden();
  await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeFocused();
});

/**
 * Every draft repository's offer is read again after a trust write. alpha's re-read is held at the
 * network until the card has moved to beta and drawn beta's; its late answer names a folder no
 * real offer would, so it is recognisable if it is drawn.
 */
test("a folder offer that answers after the card moved to the next repository is ignored", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);

  const STALE_BUTTON = "Trust /stale-folder (9 repositories)";
  let releaseAlpha!: () => void;
  const alphaHeld = new Promise<void>((resolve) => { releaseAlpha = resolve; });
  let alphaReads = 0;
  const offerFor = (url: string): string | null => {
    const parsed = new URL(url);
    return parsed.pathname === "/api/trust/repositories" ? parsed.searchParams.get("path") : null;
  };
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      if (route.request().method() !== "GET" || offerFor(route.request().url()) !== alpha) {
        return route.fallback();
      }
      alphaReads += 1;
      if (alphaReads === 1) return route.fallback();
      await alphaHeld;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          repoRoot: alpha,
          grants: { foreman: true, workflows: true, inspector: true },
          folder: { path: "/stale-folder", displayPath: "/stale-folder", repoCount: 9 },
        }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, alpha, "Share the lint preset across both repositories.");
  await dialog.getByRole("button", { name: "Add another repo" }).click();
  await dialog.getByPlaceholder("repo to attach…").fill(beta);
  await dashboard.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Attach repo" }).click();

  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText(`${basename(alpha)} and ${basename(beta)} are not trusted for Foreman`);

  const betaReread = dashboard.waitForResponse((response) =>
    offerFor(response.url()) === beta && response.request().method() === "GET");
  await card.getByRole("button", { name: `Trust only ${basename(alpha)}` }).click();

  // The card moved to beta and beta's re-read landed while alpha's is still held.
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);
  expect((await betaReread).status()).toBe(200);
  await expect.poll(() => alphaReads).toBe(2);
  await expect(card).toHaveAttribute("aria-busy", "false");
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();

  const alphaLate = dashboard.waitForResponse((response) =>
    offerFor(response.url()) === alpha && response.request().method() === "GET");
  releaseAlpha();
  expect((await alphaLate).status()).toBe(200);
  // Let the page parse and settle the late answer before asserting it changed nothing.
  await dashboard.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150)));
  }));
  await expect(card.getByRole("button", { name: STALE_BUTTON })).toHaveCount(0);
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);
  await shoot(dashboard, card, "late-offer-ignored");
});

/**
 * The flag is turned on and off under the open form, so the card's absence is checked against
 * a draft that does raise it, after Foreman's posture has certainly loaded.
 */
test("with trusted folders off, an autopilot hold draws no card and Add to backlog stays available", async ({
  dashboard,
  daemon,
}) => {
  const setFlag = (enabled: boolean) =>
    api(daemon, "/api/feature-flags", { kind: "flag", id: "trusted-folders", enabled }, "PUT");
  await api(daemon, "/api/foreman/config", {
    enabled: true,
    mode: "live",
    autoBacklog: true,
    repoAllowlist: [],
  }, "PUT");
  await api(daemon, "/api/foreman/heartbeat", { workerId: "e2e-dispatch-trust-card" });
  await setFlag(false);
  await dashboard.reload();

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const shelve = dialog.getByRole("button", { name: "Add to backlog" });
  await expect(shelve).toBeEnabled();
  await expect(card).toHaveCount(0);

  await setFlag(true);
  await expect(card).toContainText(
    `Autopilot cannot schedule this task: ${basename(beta)} is not trusted for Foreman. Manual launch still works.`,
  );

  await setFlag(false);
  await expect(card).toHaveCount(0);
  await expect(shelve).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
  expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: [], inspector: [] });
});

test("a path typed key by key is read once when it settles, and raises no card unless it is a repository", async ({
  dashboard,
  daemon,
}) => {
  await api(daemon, "/api/foreman/config", {
    enabled: true,
    mode: "live",
    autoBacklog: true,
    repoAllowlist: [],
  }, "PUT");
  await api(daemon, "/api/foreman/heartbeat", { workerId: "e2e-dispatch-trust-card" });
  await turnOnTrustedFolders(dashboard, daemon);
  const offerReads: string[] = [];
  dashboard.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/trust/repositories" && request.method() === "GET") {
      offerReads.push(url.searchParams.get("path") ?? "");
    }
  });

  await dashboard.getByRole("button", { name: "Dispatch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("What should this agent do?").fill("Add a changelog entry for the new flag.");
  const repoField = dialog.getByPlaceholder("search repos or type a path…");
  const partial = beta.slice(0, -1);
  // The last keys are typed well inside the settle window, so only the value they leave is read.
  await repoField.fill(partial.slice(0, -3));
  const settledRead = dashboard.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/trust/repositories"
    && new URL(response.url()).searchParams.get("path") === partial);
  await repoField.pressSequentially(partial.slice(-3), { delay: 50 });
  expect((await settledRead).status()).toBe(400);
  expect(offerReads).toEqual([partial]);
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toHaveCount(0);

  // The listed repository is judged at once, with no settle wait.
  await repoField.pressSequentially(beta.slice(-1));
  await dashboard.keyboard.press("Escape");
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);
  await expect(card).toHaveAttribute("aria-busy", "false");
  expect(offerReads).toEqual([partial, beta]);
});

test("a trust write that answers after a newer refusal leaves that refusal in place", async ({
  dashboard,
  daemon,
}) => {
  await turnOnTrustedFolders(dashboard, daemon);
  let releaseWrite!: () => void;
  const writeHeld = new Promise<void>((resolve) => { releaseWrite = resolve; });
  let heldWrites = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      if (route.request().method() !== "POST" || heldWrites > 0) return route.fallback();
      heldWrites += 1;
      await writeHeld;
      await route.fallback();
    },
  );

  const dialog = await fillDispatch(dashboard, alpha, "Bump the lint config.");
  const dispatchNow = dialog.getByRole("button", { name: "Dispatch now" });
  await dispatchNow.click();
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const refusal = "This workflow uses Live delivery, which is not granted for this repository.";
  await expect(card).toContainText(refusal);
  await card.getByRole("button", { name: "Trust only this repository" }).click();
  await expect.poll(() => heldWrites).toBe(1);

  // The write is held before it reaches the daemon, so this second press is refused again.
  const secondRefusal = dashboard.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/tasks" && response.request().method() === "POST");
  await dispatchNow.click();
  expect((await secondRefusal).status()).toBe(409);
  await expect(card).toContainText(refusal);

  const lateWrite = dashboard.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/trust/repositories" && response.request().method() === "POST");
  releaseWrite();
  expect((await lateWrite).status()).toBe(200);
  await expect.poll(async () => (await allowlists(daemon)).workflows).toEqual([alpha]);
  // Let the page settle the late answer before asserting it changed nothing.
  await dashboard.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150)));
  }));
  await expect(card).toContainText(refusal);
  await expect(dialog).toBeVisible();
});

/**
 * On a paused page clock, prove the next read happens exactly `interval` ms after the last
 * answer was processed: one millisecond short of it reads nothing, and the last millisecond reads
 * once. `answered` counts answers the page has received, so the timer is known to be armed (after
 * `settlePage`) before the clock moves at all.
 */
async function expectNextReadAfter(
  page: Page,
  interval: number,
  reads: () => number,
  answered: () => number,
): Promise<void> {
  const before = reads();
  await expect.poll(answered).toBe(before);
  await settlePage(page);
  await page.clock.runFor(interval - 1);
  await settlePage(page);
  expect(reads(), `no read before ${interval} ms`).toBe(before);
  await page.clock.runFor(1);
  await expect.poll(reads).toBe(before + 1);
}

/** Yield a few page macrotasks the fake clock does not control, so queued answers are processed. */
async function settlePage(page: Page): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await page.evaluate(() => new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => resolve();
      channel.port2.postMessage(0);
    }));
  }
}

/**
 * A third repository added to the indexed folder mid-test, under a name no other case in this
 * worker has used: the folder and the bare origins beside it are shared by the worker's cases,
 * and seeding a reused name pushes to an origin an earlier case already filled. Removed, origin
 * and all, by `removeIndexedRepo` so later cases see two repositories again.
 */
let addedRepos = 0;
function addIndexedRepo(): string {
  addedRepos += 1;
  return seedRepo(code, ["epsilon", process.pid, addedRepos].join("-"));
}
function removeIndexedRepo(repo: string): void {
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(dirname(code), "origins", basename(repo) + ".git"), { recursive: true, force: true });
}

async function armAutopilot(daemon: DaemonHandle): Promise<void> {
  await api(daemon, "/api/foreman/config", {
    enabled: true,
    mode: "live",
    autoBacklog: true,
    repoAllowlist: [],
  }, "PUT");
  await api(daemon, "/api/foreman/heartbeat", { workerId: "e2e-dispatch-trust-card" });
}

test("a typed repository outside the index is offered trust once the daemon confirms it", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);

  const dialog = await fillDispatch(dashboard, gamma, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText(
    `Autopilot cannot schedule this task: ${basename(gamma)} is not trusted for Foreman. Manual launch still works.`,
  );
  await expect(card).toHaveAttribute("aria-busy", "false");
  // No indexed directory covers it, so there is no folder to offer: the repository button is
  // the card's only control, whatever a folder button would have been called.
  await expect(card.getByRole("button")).toHaveCount(1);
  await expect(card.getByRole("button")).toHaveAccessibleName("Trust only this repository");
  await shoot(dashboard, card, "unindexed-repository-hold");

  await card.getByRole("button", { name: "Trust only this repository" }).click();

  await expect.poll(() => allowlists(daemon)).toEqual({ foreman: [gamma], workflows: [gamma], inspector: [gamma] });
  await expect(card).toBeHidden();
});

test("Add to backlog files the task while the hold card is shown, without trusting anything", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  const title = "Shelved while untrusted";

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  await dialog.getByRole("button", { name: /^Backlog details/ }).click();
  await dialog.getByPlaceholder("summarized from the task if left blank").fill(title);
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);

  const created = dashboard.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/tasks" && response.request().method() === "POST");
  await dialog.getByRole("button", { name: "Add to backlog" }).click();
  expect((await created).ok()).toBe(true);
  await expect(dialog).toBeHidden();

  const tasks = await api<{ title: string; status: string; repoRoot: string; enabled: boolean }[]>(daemon, "/api/tasks");
  expect(tasks.filter((task) => task.title === title)).toEqual([
    expect.objectContaining({ status: "backlog", repoRoot: beta, enabled: true }),
  ]);
  expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: [], inspector: [] });
});

test("a linked worktree outside its main checkout is held as that checkout, and trusting it clears the card", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);

  const dialog = await fillDispatch(dashboard, betaWorktree, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  // Named as the main checkout the task will carry, not as the worktree typed.
  await expect(card).toContainText(
    `Autopilot cannot schedule this task: ${basename(beta)} is not trusted for Foreman. Manual launch still works.`,
  );
  await expect(card).toHaveAttribute("aria-busy", "false");
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();

  await card.getByRole("button", { name: "Trust only this repository" }).click();

  await expect.poll(() => allowlists(daemon)).toEqual({ foreman: [beta], workflows: [beta], inspector: [beta] });
  await expect(card).toBeHidden();
  await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeFocused();
});

test("an offer read the daemon could not answer is retried, and the card appears without any edit", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  let betaReads = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (route.request().method() !== "GET" || path !== beta) return route.fallback();
      betaReads += 1;
      if (betaReads > 1) return route.fallback();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "could not tell whether it is a git repository" }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect.poll(() => betaReads).toBe(1);
  await expect(card).toHaveCount(0);

  // No edit and no allowlist change: the retry alone brings the card.
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`, { timeout: 10_000 });
  expect(betaReads).toBe(2);
  await expect(card.getByRole("button", { name: "Trust only this repository" })).toBeVisible();
});

test("a repository whose offer stays unavailable does not hide the card for the other one", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (route.request().method() !== "GET" || path !== alpha) return route.fallback();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "could not tell whether it is a git repository" }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, alpha, "Share the lint preset across both repositories.");
  await dialog.getByRole("button", { name: "Add another repo" }).click();
  await dialog.getByPlaceholder("repo to attach…").fill(beta);
  await dashboard.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Attach repo" }).click();

  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText(
    `Autopilot cannot schedule this task: ${basename(beta)} is not trusted for Foreman. Manual launch still works.`,
  );
  await card.getByRole("button", { name: "Trust only this repository" }).click();
  await expect.poll(async () => (await allowlists(daemon)).foreman).toEqual([beta]);
});

test("an offer read still failing after the whole backoff recovers once the daemon does, with no edit", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  // The page's own timers, so the backoff and the steady retry can be stepped through without
  // waiting half a minute of real time.
  await dashboard.clock.install();
  await turnOnTrustedFolders(dashboard, daemon);
  let failing = true;
  let betaReads = 0;
  let betaAnswers = 0;
  dashboard.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname === "/api/trust/repositories" && url.searchParams.get("path") === beta) betaAnswers += 1;
  });
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (route.request().method() !== "GET" || path !== beta) return route.fallback();
      betaReads += 1;
      if (!failing) return route.fallback();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "could not tell whether it is a git repository" }),
      });
    },
  );

  // Time stands still from here; only the steps below move it.
  await dashboard.clock.pauseAt(Date.now() + 1_000);
  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect.poll(() => betaReads).toBe(1);
  // One retry exactly 1, 2, 4, 8 and 16 s after each failed answer, then the steady 30 s.
  for (const interval of [1_000, 2_000, 4_000, 8_000, 16_000]) {
    await expectNextReadAfter(dashboard, interval, () => betaReads, () => betaAnswers);
  }
  expect(betaReads).toBe(6);
  await expect(card).toHaveCount(0);

  // The daemon recovers after the backoff is spent. One steady interval later the card is back.
  failing = false;
  await expectNextReadAfter(dashboard, 30_000, () => betaReads, () => betaAnswers);
  expect(betaReads).toBe(7);
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);
  await expect(card.getByRole("button", { name: "Trust only this repository" })).toBeVisible();
});

test("the Live-delivery card's folder button returns once a failed offer read is retried", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.clock.install();
  await turnOnTrustedFolders(dashboard, daemon);
  let alphaReads = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (route.request().method() !== "GET" || path !== alpha) return route.fallback();
      alphaReads += 1;
      if (alphaReads > 1) return route.fallback();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "could not tell whether it is a git repository" }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, alpha, "Bump the lint config.");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText("This workflow uses Live delivery, which is not granted for this repository.");
  await expect.poll(() => alphaReads).toBe(1);
  await expect(card).toHaveAttribute("aria-busy", "false");
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toHaveCount(0);

  await dashboard.clock.runFor(1_000);
  await expect.poll(() => alphaReads).toBe(2);
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
});

test("a read that fails after the form closed schedules no retry", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await dashboard.clock.install();
  await turnOnTrustedFolders(dashboard, daemon);
  let releaseRead!: () => void;
  const readHeld = new Promise<void>((resolve) => { releaseRead = resolve; });
  let betaReads = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (route.request().method() !== "GET" || path !== beta) return route.fallback();
      betaReads += 1;
      await readHeld;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "could not tell whether it is a git repository" }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  await expect.poll(() => betaReads).toBe(1);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();

  const failed = dashboard.waitForResponse((response) =>
    new URL(response.url()).searchParams.get("path") === beta && response.request().method() === "GET");
  releaseRead();
  expect((await failed).status()).toBe(503);
  // Well past the whole backoff and two steady intervals: a closed form asks nothing more.
  for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) await dashboard.clock.runFor(wait);
  await dashboard.evaluate(() => new Promise<void>((resolve) => { queueMicrotask(resolve); }));
  expect(betaReads).toBe(1);
});

test("a path refused before its repository existed is read afresh when it is entered again", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  const later = join(dirname(code), "later", "delta");
  const reads: { path: string; status: number }[] = [];
  dashboard.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname === "/api/trust/repositories" && response.request().method() === "GET") {
      reads.push({ path: url.searchParams.get("path") ?? "", status: response.status() });
    }
  });

  const dialog = await fillDispatch(dashboard, later, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect.poll(() => reads.filter((read) => read.path === later)).toEqual([{ path: later, status: 400 }]);
  await expect(card).toHaveCount(0);

  // The repository appears while the form is open, and the operator re-enters the same path.
  seedRepo(dirname(later), "delta");
  const repoField = dialog.getByPlaceholder("search repos or type a path…");
  await repoField.fill("");
  await repoField.fill(later);
  await dashboard.keyboard.press("Escape");

  await expect(card).toContainText(`${basename(later)} is not trusted for Foreman`);
  expect(reads.filter((read) => read.path === later)).toEqual([
    { path: later, status: 400 },
    { path: later, status: 200 },
  ]);
});

test("an offer read from before a path was removed and entered again is never drawn", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  const STALE_BUTTON = "Trust /stale-folder (9 repositories)";
  const releases: (() => void)[] = [];
  let betaReads = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (route.request().method() !== "GET" || path !== beta) return route.fallback();
      const read = ++betaReads;
      await new Promise<void>((resolve) => { releases.push(resolve); });
      if (read > 1) return route.fallback();
      // The first entry's answer, recognisable if it is ever drawn.
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          repoRoot: beta,
          grants: { foreman: false, workflows: false, inspector: false },
          folder: { path: "/stale-folder", displayPath: "/stale-folder", repoCount: 9 },
        }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  await expect.poll(() => betaReads).toBe(1);
  // Removed and entered again while the first read is still held.
  const repoField = dialog.getByPlaceholder("search repos or type a path…");
  await repoField.fill("");
  await repoField.fill(beta);
  await dashboard.keyboard.press("Escape");
  await expect.poll(() => betaReads).toBe(2);

  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const firstAnswered = dashboard.waitForResponse((response) =>
    new URL(response.url()).searchParams.get("path") === beta && response.request().method() === "GET");
  releases[0]!();
  expect((await firstAnswered).status()).toBe(200);
  // Let the page parse and settle the old answer before asserting it changed nothing.
  await dashboard.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150)));
  }));
  await expect(card).toHaveCount(0);

  releases[1]!();
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
  await expect(card.getByRole("button", { name: STALE_BUTTON })).toHaveCount(0);
});

test("when the card leaves while Add to backlog is disabled, focus goes to the Task field", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);

  await dashboard.getByRole("button", { name: "Dispatch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(beta);
  await dashboard.keyboard.press("Escape");
  // No task written yet, so Add to backlog is disabled while the hold is already shown.
  await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeDisabled();
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);

  await card.getByRole("button", { name: "Trust only this repository" }).click();

  await expect(card).toBeHidden();
  await expect(dialog.getByPlaceholder("What should this agent do?")).toBeFocused();
});

test("an allowlist that changes and changes back leaves one retry chain, not two", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await dashboard.clock.install();
  await turnOnTrustedFolders(dashboard, daemon);
  let betaReads = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (route.request().method() !== "GET" || path !== beta) return route.fallback();
      betaReads += 1;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "could not tell whether it is a git repository" }),
      });
    },
  );
  // Through the trust routes, which announce the change, so the open form re-reads Foreman's
  // allowlist at once rather than on its next poll (which the paused clock never reaches).
  const grantAlpha = () => api(daemon, "/api/trust/repositories", { path: alpha });
  const revokeAlpha = () => api(daemon, "/api/trust/folders", { path: alpha }, "DELETE");

  // Time stands still from here; only the steps below move it.
  await dashboard.clock.pauseAt(Date.now() + 1_000);
  await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  await expect.poll(() => betaReads).toBe(1);
  await settlePage(dashboard);

  // The allowlist goes A -> B -> A while every read fails, each change starting a fresh read.
  await grantAlpha();
  await expect.poll(() => betaReads).toBe(2);
  await settlePage(dashboard);
  await revokeAlpha();
  await expect.poll(() => betaReads).toBe(3);
  await settlePage(dashboard);

  // Three retry timers are now armed one second out. Only the current chain's may read again.
  await dashboard.clock.runFor(1_000);
  await expect.poll(() => betaReads).toBe(4);
  await settlePage(dashboard);
  expect(betaReads).toBe(4);
});

test("a rescan that changes the repository list while the card is open reads the folder offer again", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  // The form reads the daemon's last scan at once and a fresh rescan behind it. The rescan is held
  // until the card has drawn from the first list, so the list then changes under an open form.
  let releaseRescan!: () => void;
  const rescanHeld = new Promise<void>((resolve) => { releaseRescan = resolve; });
  let rescans = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/repos" && url.searchParams.get("rescan") === "1",
    async (route) => {
      rescans += 1;
      if (rescans === 1) await rescanHeld;
      await route.fallback();
    },
  );
  const betaOfferReads: number[] = [];
  dashboard.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname === "/api/trust/repositories" && url.searchParams.get("path") === beta) {
      betaOfferReads.push(response.status());
    }
  });

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
  expect(betaOfferReads).toEqual([200]);

  // A third repository lands in the indexed folder; the held rescan then answers with it. It is
  // removed afterwards because the folder is shared with this worker's other cases.
  const epsilon = addIndexedRepo();
  try {
    releaseRescan();
    await expect(card.getByRole("button", { name: `Trust ${code} (3 repositories)` })).toBeVisible();
    expect(betaOfferReads).toEqual([200, 200]);
    await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Add to backlog" })).toBeEnabled();
  } finally {
    removeIndexedRepo(epsilon);
  }
});

test("a refresh that fails keeps the offer already shown, and its retry updates it", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await dashboard.clock.install();
  await turnOnTrustedFolders(dashboard, daemon);
  // As above, the form's rescan is held so the repository list changes under an open card. The
  // refresh that change triggers answers 503 once; its retry then reaches the daemon.
  let releaseRescan!: () => void;
  const rescanHeld = new Promise<void>((resolve) => { releaseRescan = resolve; });
  let rescans = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/repos" && url.searchParams.get("rescan") === "1",
    async (route) => {
      rescans += 1;
      if (rescans === 1) await rescanHeld;
      await route.fallback();
    },
  );
  let betaReads = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (route.request().method() !== "GET" || path !== beta) return route.fallback();
      betaReads += 1;
      if (betaReads !== 2) return route.fallback();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "could not tell whether it is a git repository" }),
      });
    },
  );
  const betaAnswers: number[] = [];
  dashboard.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname === "/api/trust/repositories" && url.searchParams.get("path") === beta) {
      betaAnswers.push(response.status());
    }
  });

  // Time stands still from here; only the step below moves it.
  await dashboard.clock.pauseAt(Date.now() + 1_000);
  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
  expect(betaAnswers).toEqual([200]);

  const epsilon = addIndexedRepo();
  try {
    releaseRescan();
    await expect.poll(() => betaAnswers).toEqual([200, 503]);
    await settlePage(dashboard);
    // The failed refresh keeps the offer the card already shows rather than hiding the card.
    await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
    await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);

    // One retry interval later the retry reaches the daemon and the card takes its answer.
    await dashboard.clock.runFor(1_000);
    await expect(card.getByRole("button", { name: `Trust ${code} (3 repositories)` })).toBeVisible();
    expect(betaAnswers).toEqual([200, 503, 200]);
  } finally {
    removeIndexedRepo(epsilon);
  }
});

test("pressing a folder button whose count is out of date trusts nothing until the new scope is confirmed", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await dashboard.clock.install();
  await turnOnTrustedFolders(dashboard, daemon);
  let releaseRescan!: () => void;
  const rescanHeld = new Promise<void>((resolve) => { releaseRescan = resolve; });
  let rescans = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/repos" && url.searchParams.get("rescan") === "1",
    async (route) => {
      rescans += 1;
      if (rescans === 1) await rescanHeld;
      await route.fallback();
    },
  );
  // beta's offer reads: 1 the first offer, 2 the refresh after the index change (fails, so the
  // card keeps the old count), 3 the first press's re-read (fails), 4 the second press's re-read,
  // 5 the third press's re-read (unchanged, so it trusts), then the refresh the grant causes.
  let betaReads = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories",
    async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (route.request().method() !== "GET" || path !== beta) return route.fallback();
      betaReads += 1;
      if (betaReads !== 2 && betaReads !== 3) return route.fallback();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "could not tell whether it is a git repository" }),
      });
    },
  );

  // Time stands still, so no retry interferes with the presses below.
  await dashboard.clock.pauseAt(Date.now() + 1_000);
  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const stale = card.getByRole("button", { name: FOLDER_BUTTON });
  await expect(stale).toBeVisible();

  const epsilon = addIndexedRepo();
  try {
    releaseRescan();
    await expect.poll(() => betaReads).toBe(2);
    await settlePage(dashboard);
    // The card still says two repositories, though the folder now holds three.
    await expect(stale).toBeVisible();

    await stale.click();
    await expect(card.getByRole("alert")).toContainText("Could not confirm what");
    expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: [], inspector: [] });

    await stale.click();
    const current = card.getByRole("button", { name: `Trust ${code} (3 repositories)` });
    await expect(current).toBeVisible();
    await expect(card.getByRole("alert")).toContainText("now covers 3 repositories, so nothing was trusted yet");
    expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: [], inspector: [] });

    expect(betaReads).toBe(4);
    await current.click();
    await expect.poll(() => allowlists(daemon)).toEqual({ foreman: [code], workflows: [code], inspector: [code] });
  } finally {
    removeIndexedRepo(epsilon);
  }
});

test("the Live-delivery card reads its folder offer again when the repository list changes", async ({
  dashboard,
  daemon,
}) => {
  await turnOnTrustedFolders(dashboard, daemon);
  let releaseRescan!: () => void;
  const rescanHeld = new Promise<void>((resolve) => { releaseRescan = resolve; });
  let rescans = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/repos" && url.searchParams.get("rescan") === "1",
    async (route) => {
      rescans += 1;
      if (rescans === 1) await rescanHeld;
      await route.fallback();
    },
  );

  const dialog = await fillDispatch(dashboard, alpha, "Bump the lint config.");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toContainText("This workflow uses Live delivery, which is not granted for this repository.");
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();

  const epsilon = addIndexedRepo();
  try {
    releaseRescan();
    await expect(card.getByRole("button", { name: `Trust ${code} (3 repositories)` })).toBeVisible();
  } finally {
    removeIndexedRepo(epsilon);
  }
});

test("a repository cloned after the last scan is counted when the folder button is pressed", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  // The form's own rescan on open has answered before the clone, so nothing has scanned since.
  const formRescan = dashboard.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/repos" && url.searchParams.get("rescan") === "1";
  });
  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  await formRescan;
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const shown = card.getByRole("button", { name: FOLDER_BUTTON });
  await expect(shown).toBeVisible();

  const epsilon = addIndexedRepo();
  try {
    // The card still says two; the press checks against a new scan and finds three.
    await shown.click();
    const current = card.getByRole("button", { name: `Trust ${code} (3 repositories)` });
    await expect(current).toBeVisible();
    await expect(card.getByRole("alert")).toContainText("now covers 3 repositories, so nothing was trusted yet");
    await shoot(dashboard, card, "folder-scope-changed");
    expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: [], inspector: [] });

    await current.click();
    await expect.poll(() => allowlists(daemon)).toEqual({ foreman: [code], workflows: [code], inspector: [code] });
  } finally {
    removeIndexedRepo(epsilon);
  }
});

test("a fresh read that answers with an unknown count cannot confirm a shown count, and trusts nothing", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  // The press-time read succeeds, but the daemon's fresh scan could not count the folder: the
  // offer comes back with `repoCount: null`, which cannot confirm the two the card shows.
  let freshReads = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories" && url.searchParams.get("fresh") === "1",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      freshReads += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          repoRoot: beta,
          grants: { foreman: false, workflows: false, inspector: false },
          folder: { path: code, displayPath: code, repoCount: null },
        }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const shown = card.getByRole("button", { name: FOLDER_BUTTON });
  await expect(shown).toBeVisible();

  await shown.click();

  await expect(card.getByRole("alert")).toContainText(`Could not confirm what ${code} covers right now, so nothing was trusted`);
  expect(freshReads).toBe(1);
  expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: [], inspector: [] });
  // The card keeps the count it can stand behind rather than adopting an unknown one.
  await expect(shown).toBeVisible();
  await expect(card.getByRole("button", { name: `Trust ${code}`, exact: true })).toHaveCount(0);
});

/** Answer every press-time fresh offer read for beta with `folder`, and count those reads. */
async function stubFreshOffer(page: Page, folder: { path: string; displayPath: string; repoCount: number | null } | null) {
  const reads = { count: 0 };
  await page.route(
    (url) => url.pathname === "/api/trust/repositories" && url.searchParams.get("fresh") === "1",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      reads.count += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ repoRoot: beta, grants: { foreman: false, workflows: false, inspector: false }, folder }),
      });
    },
  );
  return reads;
}

test("a fresh read that offers a different folder shows it to press and trusts nothing", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  const other = join(dirname(code), "elsewhere-folder");
  const reads = await stubFreshOffer(dashboard, { path: other, displayPath: other, repoCount: 2 });

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const shown = card.getByRole("button", { name: FOLDER_BUTTON });
  await expect(shown).toBeVisible();

  await shown.click();

  // Same count, different folder: still a different scope, so nothing is written.
  await expect(card.getByRole("alert")).toContainText(`${other} now covers 2 repositories, so nothing was trusted yet`);
  await expect(card.getByRole("button", { name: `Trust ${other} (2 repositories)` })).toBeVisible();
  await expect(shown).toHaveCount(0);
  expect(reads.count).toBe(1);
  expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: [], inspector: [] });
});

test("a fresh read that no longer offers the folder says so and trusts nothing", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  const reads = await stubFreshOffer(dashboard, null);

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const shown = card.getByRole("button", { name: FOLDER_BUTTON });
  await expect(shown).toBeVisible();

  await shown.click();

  await expect(card.getByRole("alert")).toHaveText("That folder can no longer be offered, so nothing was trusted.");
  // The folder button leaves with the offer; trusting the repository alone is still offered.
  await expect(card.getByRole("button")).toHaveCount(1);
  await expect(card.getByRole("button")).toHaveAccessibleName("Trust only this repository");
  expect(reads.count).toBe(1);
  expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: [], inspector: [] });
});

test("a folder shown without a count is trusted as shown when the fresh scan still cannot count it", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  // Every offer read, the first and the press-time fresh one, reports the folder uncounted.
  let reads = 0;
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories" && url.searchParams.get("path") === beta,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      reads += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          repoRoot: beta,
          grants: { foreman: false, workflows: false, inspector: false },
          folder: { path: code, displayPath: code, repoCount: null },
        }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const uncounted = card.getByRole("button", { name: `Trust ${code}`, exact: true });
  await expect(uncounted).toBeVisible();

  await uncounted.click();

  // No count was offered, so none is contradicted: the folder the card named is trusted.
  await expect.poll(() => allowlists(daemon)).toEqual({ foreman: [code], workflows: [code], inspector: [code] });
  expect(reads).toBeGreaterThanOrEqual(2);
});

test("a press-time read the daemon refuses shows its reason and does not ask to try again", async ({
  dashboard,
  daemon,
}) => {
  await armAutopilot(daemon);
  await turnOnTrustedFolders(dashboard, daemon);
  // The preview turned off while the dialog was open: the gate answers the same on every press.
  await dashboard.route(
    (url) => url.pathname === "/api/trust/repositories" && url.searchParams.get("fresh") === "1",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "This feature is disabled.", feature: "trusted-folders" }),
      });
    },
  );

  const dialog = await fillDispatch(dashboard, beta, "Add a changelog entry for the new flag.");
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  const shown = card.getByRole("button", { name: FOLDER_BUTTON });
  await expect(shown).toBeVisible();

  await shown.click();

  const alert = card.getByRole("alert");
  await expect(alert).toHaveText(
    `Could not confirm what ${code} covers right now, so nothing was trusted. The daemon answered: This feature is disabled.`,
  );
  await expect(alert).not.toContainText("Try again");
  expect(await allowlists(daemon)).toEqual({ foreman: [], workflows: [], inspector: [] });
});
