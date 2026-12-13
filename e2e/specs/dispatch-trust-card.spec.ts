import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { tempDir } from "../../test/temp-root.mjs";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { seedRepo, type DaemonHandle } from "../fixtures/daemon.ts";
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
 * alpha's offer read is held at the network until beta's has landed. The late answer names a
 * folder no real offer would, so it is recognisable if it is drawn.
 */
test("a folder offer that answers after the card moved to the next repository is ignored", async ({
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
      await alphaHeld;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          repoRoot: alpha,
          grants: { foreman: false, workflows: false, inspector: false },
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
  // Wait until alpha's read is actually held before moving the card on.
  await expect.poll(() => alphaReads).toBe(1);
  await expect(card).toHaveAttribute("aria-busy", "true");

  const betaOffer = dashboard.waitForResponse((response) =>
    offerFor(response.url()) === beta && response.request().method() === "GET");
  await card.getByRole("button", { name: `Trust only ${basename(alpha)}` }).click();

  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);
  expect((await betaOffer).status()).toBe(200);
  await expect(card).toHaveAttribute("aria-busy", "false");
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();

  const alphaOffer = dashboard.waitForResponse((response) =>
    offerFor(response.url()) === alpha && response.request().method() === "GET");
  releaseAlpha();
  expect((await alphaOffer).status()).toBe(200);
  // Let the page parse and settle the late answer before asserting it changed nothing.
  await dashboard.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150)));
  }));
  await expect(card.getByRole("button", { name: STALE_BUTTON })).toHaveCount(0);
  await expect(card.getByRole("button", { name: FOLDER_BUTTON })).toBeVisible();
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);
  await expect(card.getByRole("button", { name: "Trust only this repository" })).toBeVisible();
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

test("a repository path typed key by key raises no card or offer read until it names a listed repository", async ({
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
  // The field commits every keystroke; stop one character short of beta's path.
  await repoField.pressSequentially(beta.slice(0, -1));
  await expect(repoField).toHaveValue(beta.slice(0, -1));
  const card = dialog.getByRole("group", { name: "Fix repository trust" });
  await expect(card).toHaveCount(0);
  expect(offerReads).toEqual([]);

  await repoField.pressSequentially(beta.slice(-1));
  await dashboard.keyboard.press("Escape");
  await expect(card).toContainText(`${basename(beta)} is not trusted for Foreman`);
  await expect(card).toHaveAttribute("aria-busy", "false");
  expect(offerReads).toEqual([beta]);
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
