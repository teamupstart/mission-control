import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { tempDir } from "../../test/temp-root.mjs";

import { setupInstallerShell } from "../../src/server/setup/install.ts";
import { shellCommand } from "../../src/server/terminal/shell.ts";
import type { SetupChecksSnapshot } from "../../src/shared/setup-catalog.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { seedRepo, type DaemonHandle } from "../fixtures/daemon.ts";
import { writeGhCloneScript, type FakeGhCloneScript } from "../fixtures/fake-agents.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { recordsIn } from "../fixtures/records.ts";
import { expectRowStatus, openSetupFamily, openRepositorySetup, setupRow } from "../fixtures/setup-panel.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * The first run for a user with no repositories: Dispatch, Setup and the empty fleet lead to one
 * card that clones a GitHub repository by name, asks for the clone folder as a required choice,
 * offers trust in the same click, shows progress, failure and retry, says what the new repository
 * configures for agents, and hands the checkout back to the Repo step.
 *
 * The daemon's `gh` is the fake in `fake-agents.ts`: `repo clone` performs a real `git clone` of a
 * fixture bare repository, so what lands on disk is a genuine checkout. Nothing here reaches
 * GitHub, and no model runs.
 */

test.describe.configure({ timeout: 120_000 });

const EVIDENCE = artifactsDir("first-run-clone-card");
const ROOT = realpathSync(tempDir("mc-e2e-first-run-clone-card-"));
/** Indexed and empty: the install has a directory, and nothing in it. */
const EMPTY_CODE = join(ROOT, "empty", "code");
mkdirSync(EMPTY_CODE, { recursive: true });

const REPO_FIELD = "search repos or type a path…";
const TASK_FIELD = "What should this agent do?";
const CARD = "Clone your first repository";
const EMPTY_NOTE = "No repositories on this machine yet.";
const CLONE_BUTTON = { name: "Clone", exact: true } as const;

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/first-run-clone-card/${name}.png`);
}

const bares = new Map<string, string>();

/** A bare repository `gh repo clone` copies: a README, an AGENTS.md and a Claude settings file with a hook. */
function makeBare(name: string): string {
  const made = bares.get(name);
  if (made) return made;
  const work = join(ROOT, `${name}-work`);
  mkdirSync(join(work, ".claude"), { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.com", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.com" };
  execFileSync("git", ["init", "-q", "-b", "main", work], { stdio: "pipe" });
  writeFileSync(join(work, "README.md"), `# ${name}\n`);
  writeFileSync(join(work, "AGENTS.md"), "Run the tests before you finish.\n");
  writeFileSync(
    join(work, ".claude", "settings.json"),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo ready" }] }] } }),
  );
  execFileSync("git", ["-C", work, "add", "-A"], { stdio: "pipe" });
  execFileSync("git", ["-C", work, "commit", "-qm", "base"], { stdio: "pipe", env });
  const bare = join(ROOT, `${name}.git`);
  execFileSync("git", ["clone", "-q", "--bare", work, bare], { stdio: "pipe" });
  bares.set(name, bare);
  return bare;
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

/** Replace the indexed directories with `paths`, as Setup's editor saves them. */
async function indexDirectories(daemon: DaemonHandle, paths: string[]): Promise<void> {
  const { revision } = await api<{ revision: number }>(daemon, "/api/repo-index");
  await api(daemon, "/api/repo-index", { revision, directories: paths.map((path) => ({ path })) }, "PUT");
}

const script = (daemon: DaemonHandle, over: FakeGhCloneScript): void => {
  writeGhCloneScript(daemon.home, { known: ["ada/widgets"], orgs: ["acme"], bare: makeBare("widgets"), ...over });
};

let folders = 0;

/**
 * The preview on, an index holding one empty folder, and the dashboard reading that install.
 *
 * `folder: true` saves a clone folder of the test's own first. The daemon's suggestion in this
 * fixture is the seeded workspace inside its state directory, which a clone is rightly refused
 * (and Trust refuses to cover), so a spec that clones names a real folder, as an operator would.
 */
async function startEmpty(
  page: Page,
  daemon: DaemonHandle,
  over: FakeGhCloneScript = {},
  { folder = false }: { folder?: boolean } = {},
): Promise<string> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "repository-clone", enabled: true }, "PUT");
  script(daemon, over);
  await indexDirectories(daemon, [EMPTY_CODE]);
  const chosen = join(ROOT, `clones-${++folders}`);
  if (folder) await api(daemon, "/api/repos/clone/config", { directory: chosen }, "PUT");
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  return chosen;
}

/** Hidden staging folders a clone leaves in `folder` (`.<name>.mission-clone-<id>`); none once it is cancelled or has failed. */
function stagingLeft(folder: string): string[] {
  return existsSync(folder) ? readdirSync(folder).filter((entry) => entry.includes(".mission-clone-")) : [];
}

/**
 * Wait until the page has had the chance to apply an answer: the response body has been delivered,
 * and two frames and a beat have passed. A negative assertion after this is not racing the answer.
 */
async function applied(page: Page, answered: Promise<unknown>): Promise<void> {
  await ((await answered) as { finished(): Promise<unknown> }).finished();
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100)))));
}

/** Change the clone folder from the card, the way a first run does: **change**, type it, **Save folder**. */
async function changeFolder(scope: Locator, path: string): Promise<void> {
  await scope.getByRole("button", { name: "change", exact: true }).click();
  await scope.getByLabel("Clone folder").fill(path);
  await scope.getByRole("button", { name: "Save folder" }).click();
  await expect(scope.getByText(path, { exact: true })).toBeVisible();
}

async function openDispatch(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Type a repository into the card and wait for `gh`'s answer to be on screen. */
async function resolve(scope: Locator, reference: string, summary: RegExp | string): Promise<void> {
  await scope.getByLabel("GitHub repository").fill(reference);
  await expect(scope.getByText(summary)).toBeVisible();
}

test.describe("on an install with no repositories", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("the card asks for the folder, clones, trusts the folder, hands back to the Repo step, and a default ship dispatch is accepted", async ({
    dashboard,
    daemon,
  }) => {
    await dashboard.setViewportSize({ width: 1280, height: 1500 });
    await startEmpty(dashboard, daemon, { clone: "progress" });
    const folder = join(ROOT, "clones-main");
    const dialog = await openDispatch(dashboard);

    // The card stands in for phase 1's note; the Repo field is still there above it.
    await expect(dialog.getByRole("heading", { name: CARD })).toBeVisible();
    await expect(dialog.getByText(EMPTY_NOTE)).toHaveCount(0);
    await expect(dialog.getByPlaceholder(REPO_FIELD)).toBeVisible();
    await expectContentClearsBorder(dialog);
    await shoot(dashboard, "01-dispatch-card");

    // The folder is a required choice: the suggestion is shown, and Clone waits for it.
    const clone = dialog.getByRole("button", CLONE_BUTTON);
    await expect(dialog.getByText("suggested, not saved yet")).toBeVisible();
    await expect(clone).toBeDisabled();
    await expect(clone).toHaveAccessibleDescription(/Choose where clones go before cloning/);
    await expect(dialog.getByRole("button", { name: "Use this folder" })).toBeVisible();
    // This fixture's suggestion sits inside the daemon's state directory, which is refused with a
    // sentence beside the control; the operator picks a folder of their own instead.
    await dialog.getByRole("button", { name: "Use this folder" }).click();
    await expect(dialog.getByRole("alert").filter({ hasText: "inside Mission Control's state directory" })).toBeVisible();
    await shoot(dashboard, "02-folder-required");
    await changeFolder(dialog, folder);
    await expect(dialog.getByText("suggested, not saved yet")).toHaveCount(0);
    expect((await api<{ source: string; directory: string }>(daemon, "/api/repos/clone/config"))).toMatchObject({ source: "saved", directory: folder });

    await resolve(dialog, "ada/widgets", /ada\/widgets · public · 120 KB/);
    await expect(dialog.getByText(`Will be cloned to ${join(folder, "widgets")}.`)).toBeVisible();
    // Owned by the signed-in account, so the trust box starts ticked, and offers the folder.
    await expect(dialog.getByRole("checkbox", { name: `Trust every repository in ${folder} (Trusted folders)` })).toBeChecked();
    await expect(clone).toBeEnabled();
    await shoot(dashboard, "02b-form-folder-saved-trust-ticked");

    await clone.click();
    // Progress, then done: where it landed, what was trusted, and what the repository configures.
    await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toBeVisible();
    await shoot(dashboard, "03-cloning");
    const destination = join(folder, "widgets");
    await expect(dialog.getByText(`Cloned to ${destination}.`, { exact: true })).toBeVisible();
    await expect(dialog.getByText("Trusted for Foreman, Workflows and GitHub Inspector")).toBeVisible();
    const notice = dialog.getByLabel("Agent configuration this repository carries");
    await expect(notice).toContainText("This repository configures agents");
    await expect(notice).toContainText(".claude/settings.json");
    await expect(notice).toContainText("defines hooks, which run shell commands");
    await expect(notice).toContainText(join(destination, "AGENTS.md"));
    await expect(dialog.getByText("It is now the Repo for this dispatch.")).toBeVisible();

    // Handed back: the Repo field holds the checkout, and the notice is still on screen under it.
    await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(destination);
    await expectContentClearsBorder(dialog);
    await shoot(dashboard, "04-handed-back");
    expect(existsSync(join(destination, "README.md"))).toBe(true);

    // The folder is trusted, the clone is indexed, and nothing else changed.
    const trusted = await api<{ folders: { path: string }[] }>(daemon, "/api/trust/folders");
    expect(trusted.folders.map((entry) => realpathSync(entry.path))).toContain(realpathSync(folder));
    await expect.poll(async () => (await api<string[]>(daemon, "/api/repos?rescan=1")).map((path) => realpathSync(path)))
      .toContain(realpathSync(destination));

    // The default ship dispatch (no Workflow pinned) is accepted into the trusted clone.
    await dialog.getByPlaceholder(TASK_FIELD).fill("Add a changelog entry for the new flag.");
    const go = dialog.getByRole("button", { name: "Dispatch now" });
    await expect(go).toBeEnabled();
    await go.click();
    await expect(dialog).toBeHidden();
    // Accepted, not refused for an unallowlisted repository: the task is filed against the clone,
    // with the default Workflow, and nothing in it names a refusal. (The clone's origin is a GitHub
    // address with no network behind it, so whether its worktree finishes provisioning is not
    // this spec's question.)
    await expect.poll(async () => (await api<{ intent: string; repoRoot: string; workflowId: string | null; status: string; launchFailure: unknown }[]>(daemon, "/api/tasks"))
      .filter((task) => task.intent === "Add a changelog entry for the new flag.")
      .map((task) => ({ repo: realpathSync(task.repoRoot), workflow: task.workflowId, refused: task.status === "failed" || task.launchFailure !== null })))
      .toEqual([{ repo: realpathSync(destination), workflow: "builtin-workflow:no-mistakes-review", refused: false }]);
  });

  test("Guided dispatch carries the card in its Repo question, and the checkout answers it", async ({ dashboard, daemon }) => {
    await dashboard.setViewportSize({ width: 1280, height: 1500 });
    await startEmpty(dashboard, daemon, {}, { folder: true });
    const dialog = await openDispatch(dashboard);
    await dialog.getByRole("switch", { name: "Guided" }).click();
    await expect(dialog.getByText("Which repo is this for?")).toBeVisible();
    await expect(dialog.getByRole("heading", { name: CARD })).toBeVisible();
    await expect(dialog.getByText(EMPTY_NOTE)).toHaveCount(0);
    await shoot(dashboard, "05-guided");

    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText(/^Cloned to /)).toBeVisible();
    // Guided resumes at Kind, and the done row and its notice stay.
    await expect(dialog.getByText("What kind of run is this?")).toBeVisible();
    await expect(dialog.getByText("Which repo is this for?")).toHaveCount(0);
    await expect(dialog.getByLabel("Agent configuration this repository carries")).toBeVisible();
  });

  test("a clone can be cancelled, leaves nothing behind, and a Retry finishes it", async ({ dashboard, daemon }) => {
    const hold = join(ROOT, "hold-cancel");
    const folder = await startEmpty(dashboard, daemon, { clone: "hold", holdFile: hold }, { folder: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await dialog.getByRole("button", CLONE_BUTTON).click();

    await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toBeVisible();
    // Held mid-clone, so what is on screen is stable: git's own percentage and a filled bar.
    await expect(dialog.getByText(/^Receiving objects [1-9]\d*%$/)).toBeVisible();
    await shoot(dashboard, "03b-cloning-held");
    await dialog.getByRole("button", { name: "Cancel clone" }).click();
    await expect(dialog.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Nothing was left behind.")).toBeVisible();
    expect(existsSync(join(folder, "widgets"))).toBe(false);
    expect(stagingLeft(folder)).toEqual([]);
    await shoot(dashboard, "06-cancelled");

    // Release the fake and start it again from the row.
    writeFileSync(hold, "go");
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect(dialog.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
  });

  test("a failed clone says why and Retry runs it again", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, { clone: "network" }, { folder: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await dialog.getByRole("button", CLONE_BUTTON).click();

    await expect(dialog.getByText("Could not reach GitHub for ada/widgets. Check the connection and retry.")).toBeVisible();
    await expect(dialog.getByText("Check the connection, then retry.")).toBeVisible();
    expect(existsSync(join(folder, "widgets"))).toBe(false);
    expect(stagingLeft(folder)).toEqual([]);
    await shoot(dashboard, "07-failed");

    writeGhCloneScript(daemon.home, { known: ["ada/widgets"], orgs: ["acme"], bare: makeBare("widgets"), clone: "ok" });
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect(dialog.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
  });

  test("a refused start says why beside Clone, leaves it pressable, and the next press clones", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    const refuse = (route: import("@playwright/test").Route): Promise<void> | void =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "The daemon refused to start this clone (test)." }) })
        : route.continue();
    const isStart = (url: URL): boolean => url.pathname === "/api/repos/clone";
    await dashboard.route(isStart, refuse);

    const clone = dialog.getByRole("button", CLONE_BUTTON);
    await clone.click();
    await expect(dialog.getByRole("alert").filter({ hasText: "The daemon refused to start this clone (test)." })).toBeVisible();
    // Nothing started, the form is still there, and Clone can be pressed again.
    await expect(dialog.getByRole("progressbar")).toHaveCount(0);
    await expect(clone).toBeEnabled();
    expect(existsSync(join(folder, "widgets"))).toBe(false);
    expect(stagingLeft(folder)).toEqual([]);

    await dashboard.unroute(isStart, refuse);
    await clone.click();
    await expect(dialog.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
    await expect(dialog.getByText("The daemon refused to start this clone (test).")).toHaveCount(0);
  });

  test("a refused cancel says why on the row, leaves Cancel pressable, and the next press cancels", async ({ dashboard, daemon }) => {
    const hold = join(ROOT, "hold-cancel-refused");
    const folder = await startEmpty(dashboard, daemon, { clone: "hold", holdFile: hold }, { folder: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toBeVisible();

    const refuse = (route: import("@playwright/test").Route): Promise<void> =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "The daemon could not cancel this clone (test)." }) });
    const isCancel = (url: URL): boolean => /^\/api\/repos\/clones\/[^/]+\/cancel$/.test(url.pathname);
    await dashboard.route(isCancel, refuse);

    const cancel = dialog.getByRole("button", { name: "Cancel clone" });
    await cancel.click();
    await expect(dialog.getByRole("alert").filter({ hasText: "The daemon could not cancel this clone (test)." })).toBeVisible();
    // Still cloning, and the control is live again rather than stuck on "acting".
    await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toBeVisible();
    await expect(cancel).toBeEnabled();

    await dashboard.unroute(isCancel, refuse);
    await cancel.click();
    await expect(dialog.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(dialog.getByText("The daemon could not cancel this clone (test).")).toHaveCount(0);
    expect(existsSync(join(folder, "widgets"))).toBe(false);
  });

  test("a refused Retry says why on the row, leaves Retry pressable, and the next press clones", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, { clone: "network" }, { folder: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText("Could not reach GitHub for ada/widgets. Check the connection and retry.")).toBeVisible();

    script(daemon, { clone: "ok" });
    const isStart = (url: URL): boolean => url.pathname === "/api/repos/clone";
    const refuse = (route: import("@playwright/test").Route): Promise<void> | void =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "The daemon refused to retry this clone (test)." }) })
        : route.continue();
    await dashboard.route(isStart, refuse);

    const retry = dialog.getByRole("button", { name: "Retry" });
    await retry.click();
    await expect(dialog.getByRole("alert").filter({ hasText: "The daemon refused to retry this clone (test)." })).toBeVisible();
    // The failed row is still there, and Retry is live again.
    await expect(dialog.getByText("Could not reach GitHub for ada/widgets. Check the connection and retry.")).toBeVisible();
    await expect(retry).toBeEnabled();

    await dashboard.unroute(isStart, refuse);
    await retry.click();
    await expect(dialog.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
  });

  test("a repository owned by someone else starts unticked and clones untrusted", async ({ dashboard, daemon }) => {
    await startEmpty(dashboard, daemon, { known: ["torvalds/linux"] }, { folder: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "https://github.com/torvalds/linux", /torvalds\/linux · public/);
    const trust = dialog.getByRole("checkbox", { name: /^Trust every repository in / });
    await expect(trust).not.toBeChecked();
    await expect(dialog.getByText("You are not a member of torvalds")).toBeVisible();
    await shoot(dashboard, "08-not-a-member");

    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText("Not trusted. Trust it from Trust when you are ready.")).toBeVisible();
    const trusted = await api<{ folders: unknown[] }>(daemon, "/api/trust/folders");
    expect(trusted.folders).toEqual([]);
  });

  test("a repository owned by one of the account's organizations starts ticked, and one from an organization it is not in does not", async ({ dashboard, daemon }) => {
    await startEmpty(dashboard, daemon, { orgs: ["acme"], known: ["acme/tools", "globex/tools"] }, { folder: true });
    const dialog = await openDispatch(dashboard);
    const trust = dialog.getByRole("checkbox", { name: /^Trust every repository in / });

    // The signed-in account is ada, a member of acme: an organization's repository is the user's own.
    await resolve(dialog, "acme/tools", /acme\/tools · public/);
    await expect(trust).toBeChecked();
    await expect(dialog.getByText(/You are not a member of/)).toHaveCount(0);

    // The opposite boundary: an organization ada is not in.
    await resolve(dialog, "globex/tools", /globex\/tools · public/);
    await expect(trust).not.toBeChecked();
    await expect(dialog.getByText("You are not a member of globex")).toBeVisible();

    // And the organization's repository really is trusted when cloned with the default ticked.
    await resolve(dialog, "acme/tools", /acme\/tools · public/);
    await expect(trust).toBeChecked();
    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText("Trusted for Foreman, Workflows and GitHub Inspector")).toBeVisible();
  });

  test("a folder that is already trusted is not asked about again", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    mkdirSync(folder, { recursive: true });
    await api(daemon, "/api/trust/folders", { path: folder });
    await dashboard.reload();
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await expect(dialog.getByText(/^Covered by the trusted folder /)).toBeVisible();
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);

    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText(/^Cloned to /)).toBeVisible();
    await expect(dialog.getByText(/Covered by the trusted folder/).first()).toBeVisible();
  });

  test("a signed-out gh offers Sign in with gh in the card, and an SSO organization offers its authorize link", async ({
    dashboard,
    daemon,
  }) => {
    await startEmpty(dashboard, daemon, { signedOut: true });
    const dialog = await openDispatch(dashboard);
    await dialog.getByLabel("GitHub repository").fill("ada/widgets");
    await expect(dialog.getByText("Not signed in to github.com.")).toBeVisible();
    const signIn = dialog.getByRole("button", { name: "Sign in with gh" });
    await expect(signIn).toBeVisible();
    await shoot(dashboard, "09-signed-out");
    // The same Setup action the gh-auth row runs: the daemon opens `gh auth login --web`.
    const request = dashboard.waitForRequest((r) => r.url().endsWith("/api/setup/install") && r.method() === "POST");
    await signIn.click();
    expect((await request).postDataJSON()).toMatchObject({ id: "gh-auth" });

    // Signed in again, to an account whose organization enforces SAML.
    script(daemon, { sso: ["acme"], known: ["ada/widgets"] });
    await dialog.getByLabel("GitHub repository").fill("acme/secret");
    const link = dialog.getByRole("link", { name: "Authorize on GitHub" });
    await expect(link).toHaveAttribute("href", /^https:\/\/github\.com\/orgs\/acme\/sso\?authorization_request=/);
    await shoot(dashboard, "10-sso");
  });

  test("an answer for text no longer in the field never comes back, whether it was replaced or cleared", async ({ dashboard, daemon }) => {
    await startEmpty(dashboard, daemon, {}, { folder: true });
    const dialog = await openDispatch(dashboard);
    const field = dialog.getByLabel("GitHub repository");
    const resolveRequest = (): Promise<unknown> => dashboard.waitForRequest((r) => r.url().endsWith("/api/repos/clone/resolve"));
    const resolveAnswer = (): Promise<unknown> => dashboard.waitForResponse((r) => r.url().endsWith("/api/repos/clone/resolve"));

    // Replaced by text that cannot be a repository while GitHub is still being asked.
    const heldA = join(ROOT, "hold-view-a");
    script(daemon, { viewHoldFile: heldA });
    let asked = resolveRequest();
    let answered = resolveAnswer();
    await field.fill("ada/widgets");
    await asked;
    await field.fill("https://gitlab.com/ada/widgets");
    await expect(dialog.getByText(/That is not a github\.com repository/)).toBeVisible();
    writeFileSync(heldA, "go");
    await applied(dashboard, answered);
    await expect(dialog.getByText(/ada\/widgets · public/)).toHaveCount(0);
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await expect(dialog.getByText(/That is not a github\.com repository/)).toBeVisible();
    await expect(dialog.getByRole("button", CLONE_BUTTON)).toBeDisabled();

    // Cleared while GitHub is still being asked.
    const heldB = join(ROOT, "hold-view-b");
    script(daemon, { viewHoldFile: heldB });
    asked = resolveRequest();
    answered = resolveAnswer();
    await field.fill("ada/widgets");
    await asked;
    await field.fill("");
    writeFileSync(heldB, "go");
    await applied(dashboard, answered);
    await expect(dialog.getByText(/ada\/widgets · public/)).toHaveCount(0);
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await expect(dialog.getByRole("button", CLONE_BUTTON)).toBeDisabled();
  });

  test("when two lookups answer out of order, the newer repository stays and Clone targets it", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    const dialog = await openDispatch(dashboard);
    const field = dialog.getByLabel("GitHub repository");
    const heldWidgets = join(ROOT, "hold-view-widgets");
    script(daemon, { known: ["ada/widgets", "ada/gadgets"], viewHolds: { "ada/widgets": heldWidgets } });
    const resolveFor = (slug: string) => (r: import("@playwright/test").Response): boolean =>
      r.url().endsWith("/api/repos/clone/resolve") && (r.request().postDataJSON() as { repository: string }).repository === slug;

    // The older lookup is asked first and answers last; the newer one answers at once.
    const widgetsAsked = dashboard.waitForRequest((r) => r.url().endsWith("/api/repos/clone/resolve") && r.postDataJSON().repository === "ada/widgets");
    const widgetsAnswered = dashboard.waitForResponse(resolveFor("ada/widgets"));
    await field.fill("ada/widgets");
    await widgetsAsked;
    await field.fill("ada/gadgets");
    await expect(dialog.getByText(/ada\/gadgets · public/)).toBeVisible();
    const trust = dialog.getByRole("checkbox", { name: `Trust every repository in ${folder} (Trusted folders)` });
    await expect(trust).toBeChecked();

    writeFileSync(heldWidgets, "go");
    await applied(dashboard, widgetsAnswered);
    // The late answer for ada/widgets changed nothing.
    await expect(dialog.getByText(/ada\/gadgets · public/)).toBeVisible();
    await expect(dialog.getByText(/ada\/widgets · public/)).toHaveCount(0);
    await expect(trust).toBeChecked();
    await expect(field).toHaveValue("ada/gadgets");

    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText(`Cloned to ${join(folder, "gadgets")}.`, { exact: true })).toBeVisible();
    expect(existsSync(join(folder, "gadgets", "README.md"))).toBe(true);
    expect(existsSync(join(folder, "widgets"))).toBe(false);
  });

  test("a clone refused for its folder offers Change folder, which brings the form back and a retry lands in the new folder", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    mkdirSync(folder, { recursive: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await expect(dialog.getByRole("button", CLONE_BUTTON)).toBeEnabled();

    // Something else takes the destination after GitHub was asked, so the job fails on the folder.
    const taken = join(folder, "widgets");
    mkdirSync(taken, { recursive: true });
    writeFileSync(join(taken, "keep.txt"), "mine");
    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText(/already exists and holds something else, which is never overwritten/)).toBeVisible();
    await expect(dialog.getByText("Choose another folder, or clone it under the other name.")).toBeVisible();
    await shoot(dashboard, "17-folder-refused");

    // Change folder puts the form back, with what was typed, and the folder editor open.
    await dialog.getByRole("button", { name: "Change folder" }).click();
    await expect(dialog.getByLabel("GitHub repository")).toHaveValue("ada/widgets");
    const other = join(ROOT, "other-clones");
    await dialog.getByLabel("Clone folder").fill(other);
    await dialog.getByRole("button", { name: "Save folder" }).click();
    await expect(dialog.getByText(other, { exact: true })).toBeVisible();
    await expect(dialog.getByText(/ada\/widgets · public/)).toBeVisible();
    const clone = dialog.getByRole("button", CLONE_BUTTON);
    await expect(clone).toBeEnabled();
    await clone.click();
    await expect(dialog.getByText(`Cloned to ${join(other, "widgets")}.`, { exact: true })).toBeVisible();
    expect(existsSync(join(other, "widgets", "README.md"))).toBe(true);
    // The folder that refused it is exactly as it was.
    expect(readFileSync(join(taken, "keep.txt"), "utf8")).toBe("mine");
  });

  test("a name collision is cloned into the alternative folder, and the existing folder is never touched", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    const taken = join(folder, "widgets");
    mkdirSync(taken, { recursive: true });
    writeFileSync(join(taken, "keep.txt"), "mine");
    const alternative = join(folder, "ada-widgets");
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await expect(dialog.getByText(/already holds something else, which is never overwritten/)).toBeVisible();
    const clone = dialog.getByRole("button", CLONE_BUTTON);
    // The default name is taken, so cloning there is not offered.
    await expect(clone).toBeDisabled();
    await shoot(dashboard, "15-collision");

    await dialog.getByRole("button", { name: `Clone into ${alternative} instead` }).click();
    await expect(clone).toBeEnabled();
    // The row now describes where the clone will go, not the taken name.
    await expect(dialog.getByText(`Will be cloned to ${alternative}.`, { exact: true })).toBeVisible();
    await expect(dialog.getByText(/never overwritten/)).toHaveCount(0);
    await clone.click();
    await expect(dialog.getByText(`Cloned to ${alternative}.`, { exact: true })).toBeVisible();
    expect(existsSync(join(alternative, "README.md"))).toBe(true);
    expect(readFileSync(join(taken, "keep.txt"), "utf8")).toBe("mine");
    expect(existsSync(join(taken, "README.md"))).toBe(false);
  });

  test("a failed clone into the alternative destination is retried into the alternative, never the taken name", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, { clone: "network" }, { folder: true });
    const taken = join(folder, "widgets");
    const alternative = join(folder, "ada-widgets");
    mkdirSync(taken, { recursive: true });
    writeFileSync(join(taken, "keep.txt"), "mine");
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await dialog.getByRole("button", { name: `Clone into ${alternative} instead` }).click();
    await dialog.getByRole("button", CLONE_BUTTON).click();

    // The alternative is the destination that fails, so it is the one Retry must use again.
    await expect(dialog.getByText("Could not reach GitHub for ada/widgets. Check the connection and retry.")).toBeVisible();
    expect(existsSync(alternative)).toBe(false);
    script(daemon, { clone: "ok" });
    const retry = dashboard.waitForRequest((r) => r.url().endsWith("/api/repos/clone") && r.method() === "POST");
    await dialog.getByRole("button", { name: "Retry" }).click();
    expect((await retry).postDataJSON()).toMatchObject({ repository: "ada/widgets", directory: folder, layout: "owner-name" });
    await expect(dialog.getByText(`Cloned to ${alternative}.`, { exact: true })).toBeVisible();
    expect(existsSync(join(alternative, "README.md"))).toBe(true);
    expect(readFileSync(join(taken, "keep.txt"), "utf8")).toBe("mine");
    expect(existsSync(join(taken, "README.md"))).toBe(false);
  });

  test("a repository already indexed on this machine is handed back as it is, never cloned again", async ({ dashboard, daemon }) => {
    const folder = join(ROOT, "clones-on-disk");
    const existingRoot = join(ROOT, "existing-checkouts");
    mkdirSync(existingRoot, { recursive: true });
    const existing = seedRepo(existingRoot, "widgets");
    // Its origin is the GitHub repository being asked about, which is how the daemon recognises it.
    execFileSync("git", ["-C", existing, "remote", "set-url", "origin", "https://github.com/ada/widgets.git"], { stdio: "pipe" });
    writeFileSync(join(existing, "mine.txt"), "uncommitted work");
    const headBefore = execFileSync("git", ["-C", existing, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // The picker's list is stale - it still reads empty - while the daemon's index already holds the
    // checkout, so the card is on screen and the daemon's own answer is the real one.
    await dashboard.route((url) => url.pathname === "/api/repos", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
    await startEmpty(dashboard, daemon, {}, { folder: false });
    await api(daemon, "/api/repos/clone/config", { directory: folder }, "PUT");
    await indexDirectories(daemon, [EMPTY_CODE, existingRoot]);
    await expect.poll(async () => (await api<string[]>(daemon, "/api/repos?rescan=1")).map((path) => realpathSync(path)))
      .toContain(realpathSync(existing));
    await dashboard.reload();
    const dialog = await openDispatch(dashboard);
    await expect(dialog.getByRole("heading", { name: CARD })).toBeVisible();

    await dialog.getByLabel("GitHub repository").fill("ada/widgets");
    await expect(dialog.getByText(`Already on this machine at ${realpathSync(existing)}.`, { exact: true })).toBeVisible();
    await expect(dialog.getByText(/Will be cloned to/)).toHaveCount(0);
    await shoot(dashboard, "18-already-on-disk");
    const clone = dialog.getByRole("button", CLONE_BUTTON);
    await expect(clone).toBeEnabled();
    await clone.click();

    // Continuing hands back the checkout that was already there: said as such, and not downloaded again.
    await expect(dialog.getByText(`Already on this machine at ${realpathSync(existing)}.`, { exact: true })).toBeVisible();
    await expect(dialog.getByText(/^Cloned to /)).toHaveCount(0);
    await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(realpathSync(existing));
    expect(existsSync(join(folder, "widgets"))).toBe(false);
    expect(existsSync(join(folder, "ada-widgets"))).toBe(false);
    expect(existsSync(folder) ? readdirSync(folder) : []).toEqual([]);
    expect(execFileSync("git", ["-C", existing, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(headBefore);
    expect(readFileSync(join(existing, "mine.txt"), "utf8")).toBe("uncommitted work");
  });

  test("a folder that already holds the repository, not indexed yet, is used and indexed rather than cloned over", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    const held = seedRepo(folder, "widgets");
    execFileSync("git", ["-C", held, "remote", "set-url", "origin", "https://github.com/ada/widgets.git"], { stdio: "pipe" });
    writeFileSync(join(held, "mine.txt"), "uncommitted work");
    const headBefore = execFileSync("git", ["-C", held, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await expect(dialog.getByText("Already cloned here. Cloning will use that checkout and add it to the index.")).toBeVisible();
    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText(`Cloned to ${held}.`, { exact: true })).toBeVisible();
    await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(held);
    expect(existsSync(join(folder, "ada-widgets"))).toBe(false);
    expect(execFileSync("git", ["-C", held, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(headBefore);
    expect(readFileSync(join(held, "mine.txt"), "utf8")).toBe("uncommitted work");
    await expect.poll(async () => (await api<string[]>(daemon, "/api/repos?rescan=1")).map((path) => realpathSync(path)))
      .toContain(realpathSync(held));
  });

  test("a started clone stays on the card when the jobs list cannot be read, and Clone cannot start it twice", async ({ dashboard, daemon }) => {
    const hold = join(ROOT, "hold-jobs-unreadable");
    const folder = await startEmpty(dashboard, daemon, { clone: "hold", holdFile: hold }, { folder: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);

    let starts = 0;
    dashboard.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).pathname === "/api/repos/clone") starts += 1;
    });
    const isJobs = (url: URL): boolean => url.pathname === "/api/repos/clones";
    const unreadable = (route: import("@playwright/test").Route): Promise<void> =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "jobs unreadable (test)" }) });
    await dashboard.route(isJobs, unreadable);

    await dialog.getByRole("button", CLONE_BUTTON).click();
    // The daemon accepted the clone; the list cannot say so, yet the card still shows that clone.
    await expect(dialog.getByRole("button", { name: "Cancel clone" })).toBeVisible();
    await expect(dialog.getByText("ada/widgets", { exact: true })).toBeVisible();
    await dashboard.evaluate(() => new Promise((done) => setTimeout(done, 400)));
    await expect(dialog.getByRole("button", { name: "Cancel clone" })).toBeVisible();
    // The form is gone, so there is no Clone to press a second time, and only one start was sent.
    await expect(dialog.getByLabel("GitHub repository")).toHaveCount(0);
    await expect(dialog.getByRole("button", CLONE_BUTTON)).toHaveCount(0);
    expect(starts).toBe(1);

    // Once the list can be read again, the same clone reports its progress and its end.
    await dashboard.unroute(isJobs, unreadable);
    writeFileSync(hold, "go");
    await expect(dialog.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
    expect(starts).toBe(1);
  });

  test("a cancelled clone reads as cancelled, with Retry, even when the jobs list can no longer be refreshed", async ({ dashboard, daemon }) => {
    const hold = join(ROOT, "hold-cancel-stale-list");
    const folder = await startEmpty(dashboard, daemon, { clone: "hold", holdFile: hold }, { folder: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await dialog.getByRole("button", CLONE_BUTTON).click();
    // The list is readable here and says the clone is cloning, with git's own progress.
    await expect(dialog.getByText(/^Receiving objects \d+%$/)).toBeVisible();

    // From now on the list cannot be refreshed, so the card holds the old "cloning" entry.
    const isJobs = (url: URL): boolean => url.pathname === "/api/repos/clones";
    await dashboard.route(isJobs, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "jobs unreadable (test)" }) }));

    await dialog.getByRole("button", { name: "Cancel clone" }).click();
    // The cancel succeeded; its answer, not the stale entry, is what the card shows.
    await expect(dialog.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Nothing was left behind.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel clone" })).toHaveCount(0);
    await expect(dialog.getByRole("progressbar")).toHaveCount(0);
    // Still so after the refresh the cancel triggered has had time to fail.
    await dashboard.evaluate(() => new Promise((done) => setTimeout(done, 400)));
    await expect(dialog.getByText("Cancelled", { exact: true })).toBeVisible();
    expect(existsSync(join(folder, "widgets"))).toBe(false);
    expect(stagingLeft(folder)).toEqual([]);
  });

  test("Setup's Clones list keeps a successful cancel when the list cannot be refreshed", async ({ dashboard, daemon }) => {
    const hold = join(ROOT, "hold-setup-cancel");
    const folder = await startEmpty(dashboard, daemon, { clone: "hold", holdFile: hold }, { folder: true });
    // A clone the card is not holding, so it is the Clones list that draws it.
    await api(daemon, "/api/repos/clone", { repository: "ada/widgets", directory: folder, trust: "none" });
    await openRepositorySetup(dashboard, daemon.baseURL);
    const clones = dashboard.locator(".ri-clones");
    await expect(clones.getByText(/^Receiving objects \d+%$/)).toBeVisible();

    const isJobs = (url: URL): boolean => url.pathname === "/api/repos/clones";
    await dashboard.route(isJobs, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "jobs unreadable (test)" }) }));
    await clones.getByRole("button", { name: "Cancel clone" }).click();

    await expect(clones.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(clones.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(clones.getByRole("button", { name: "Cancel clone" })).toHaveCount(0);
    await expect(clones.getByRole("progressbar")).toHaveCount(0);
    await dashboard.evaluate(() => new Promise((done) => setTimeout(done, 400)));
    await expect(clones.getByText("Cancelled", { exact: true })).toBeVisible();
    expect(existsSync(join(folder, "widgets"))).toBe(false);
    expect(stagingLeft(folder)).toEqual([]);
  });

  test("Setup's Clones list follows a Retry's new job, and puts the failed attempt away, while the list cannot be refreshed", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, { clone: "network" }, { folder: true });
    await api(daemon, "/api/repos/clone", { repository: "ada/widgets", directory: folder, trust: "none" });
    await openRepositorySetup(dashboard, daemon.baseURL);
    const clones = dashboard.locator(".ri-clones");
    await expect(clones.getByText("Could not reach GitHub for ada/widgets. Check the connection and retry.")).toBeVisible();

    script(daemon, { clone: "hold", holdFile: join(ROOT, "hold-setup-retry") });
    const isJobs = (url: URL): boolean => url.pathname === "/api/repos/clones";
    await dashboard.route(isJobs, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "jobs unreadable (test)" }) }));
    await clones.getByRole("button", { name: "Retry" }).click();

    // The retry's job is what the row shows now; the failed attempt, and its Retry, are gone.
    await expect(clones.getByRole("button", { name: "Cancel clone" })).toBeVisible();
    await expect(clones.getByText("Could not reach GitHub for ada/widgets. Check the connection and retry.")).toHaveCount(0);
    await expect(clones.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await dashboard.evaluate(() => new Promise((done) => setTimeout(done, 400)));
    await expect(clones.getByRole("button", { name: "Cancel clone" })).toBeVisible();
    await expect(clones.getByRole("button", { name: "Retry" })).toHaveCount(0);
  });

  test("a clone that failed on its folder in Setup's Clones list can be pointed at another folder and retried, keeping its trust and layout", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    // The destination is taken by something else, so the job fails on its folder.
    const taken = join(folder, "widgets");
    mkdirSync(taken, { recursive: true });
    writeFileSync(join(taken, "keep.txt"), "mine");
    await api(daemon, "/api/repos/clone", { repository: "ada/widgets", directory: folder, trust: "repository" });
    await openRepositorySetup(dashboard, daemon.baseURL);
    const clones = dashboard.locator(".ri-clones");
    await expect(clones.getByText(/already exists and holds something else, which is never overwritten/)).toBeVisible();
    // Setup passes the row no handler of its own, and the row still offers a way forward.
    await shoot(dashboard, "20-setup-folder-failure");

    await clones.getByRole("button", { name: "Change folder" }).click();
    await expect(clones.getByLabel("Clone folder")).toHaveValue(folder);
    const other = join(ROOT, "setup-retry-folder");
    await clones.getByLabel("Clone folder").fill(other);
    const retry = dashboard.waitForRequest((r) => r.url().endsWith("/api/repos/clone") && r.method() === "POST");
    await clones.getByRole("button", { name: "Retry in this folder" }).click();
    // The repository, layout and trust it was started with are kept; only the folder changed.
    expect((await retry).postDataJSON()).toEqual({ repository: "ada/widgets", directory: other, layout: "name", trust: "repository" });

    await expect(clones.getByText(`Cloned to ${join(other, "widgets")}.`, { exact: true })).toBeVisible();
    await expect(clones.getByText("Trusted for Foreman, Workflows and GitHub Inspector")).toBeVisible();
    expect(existsSync(join(other, "widgets", "README.md"))).toBe(true);
    expect(readFileSync(join(taken, "keep.txt"), "utf8")).toBe("mine");
    // The failed attempt is put away now that its retry is under way and done.
    await expect(clones.getByText(/already exists and holds something else/)).toHaveCount(0);
  });

  for (const tick of [false, true]) {
    test(`a folder-trusted clone retried in a different folder ${tick ? "trusts it only when that is ticked" : "is not trusted unless that is ticked"}`, async ({ dashboard, daemon }) => {
      const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
      const taken = join(folder, "widgets");
      mkdirSync(taken, { recursive: true });
      writeFileSync(join(taken, "keep.txt"), "mine");
      // Started trusting the clone folder; it failed before that was ever applied.
      await api(daemon, "/api/repos/clone", { repository: "ada/widgets", directory: folder, trust: "folder" });
      await openRepositorySetup(dashboard, daemon.baseURL);
      const clones = dashboard.locator(".ri-clones");
      await expect(clones.getByText(/already exists and holds something else/)).toBeVisible();

      const other = join(ROOT, `trust-replacement-${tick ? "yes" : "no"}`);
      await clones.getByRole("button", { name: "Change folder" }).click();
      // Same folder as the consent was for: nothing new to ask.
      await expect(clones.getByRole("checkbox")).toHaveCount(0);
      await clones.getByLabel("Clone folder").fill(other);
      // A different folder: what trusting it means is said, and the choice is the person's, unticked.
      const trust = clones.getByRole("checkbox", { name: `Trust every repository in ${other} (Trusted folders)` });
      await expect(trust).not.toBeChecked();
      await expect(clones.getByText(/Trusting this one is a separate choice/)).toBeVisible();
      await shoot(dashboard, `21-replacement-folder-trust-${tick ? "yes" : "no"}`);
      if (tick) await trust.check();

      const retry = dashboard.waitForRequest((r) => r.url().endsWith("/api/repos/clone") && r.method() === "POST");
      await clones.getByRole("button", { name: "Retry in this folder" }).click();
      expect((await retry).postDataJSON()).toEqual({ repository: "ada/widgets", directory: other, layout: "name", trust: tick ? "folder" : "none" });
      await expect(clones.getByText(`Cloned to ${join(other, "widgets")}.`, { exact: true })).toBeVisible();
      const trusted = (await api<{ folders: { path: string }[] }>(daemon, "/api/trust/folders")).folders.map((entry) => realpathSync(entry.path));
      if (tick) {
        await expect(clones.getByText("Trusted for Foreman, Workflows and GitHub Inspector")).toBeVisible();
        expect(trusted).toContain(realpathSync(other));
      } else {
        await expect(clones.getByText("Not trusted. Trust it from Trust when you are ready.")).toBeVisible();
        expect(trusted).not.toContain(realpathSync(other));
      }
      expect(trusted).not.toContain(realpathSync(folder));
    });
  }

  test("trust ticked for one replacement folder is not carried to another when the path is edited", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    const taken = join(folder, "widgets");
    mkdirSync(taken, { recursive: true });
    writeFileSync(join(taken, "keep.txt"), "mine");
    await api(daemon, "/api/repos/clone", { repository: "ada/widgets", directory: folder, trust: "folder" });
    await openRepositorySetup(dashboard, daemon.baseURL);
    const clones = dashboard.locator(".ri-clones");
    await expect(clones.getByText(/already exists and holds something else/)).toBeVisible();

    const first = join(ROOT, "carry-trust-first");
    const second = join(ROOT, "carry-trust-second");
    await clones.getByRole("button", { name: "Change folder" }).click();
    await clones.getByLabel("Clone folder").fill(first);
    const trustFirst = clones.getByRole("checkbox", { name: `Trust every repository in ${first} (Trusted folders)` });
    await trustFirst.check();
    await expect(trustFirst).toBeChecked();

    // The path is edited to another folder: the consent given for the first is gone.
    await clones.getByLabel("Clone folder").fill(second);
    const trustSecond = clones.getByRole("checkbox", { name: `Trust every repository in ${second} (Trusted folders)` });
    await expect(trustSecond).not.toBeChecked();
    // And going back to the first does not bring it back: the choice is made again, or not at all.
    await clones.getByLabel("Clone folder").fill(first);
    await expect(clones.getByRole("checkbox", { name: `Trust every repository in ${first} (Trusted folders)` })).not.toBeChecked();
    await clones.getByLabel("Clone folder").fill(second);
    await shoot(dashboard, "23-trust-reset-on-edit");

    const retry = dashboard.waitForRequest((r) => r.url().endsWith("/api/repos/clone") && r.method() === "POST");
    await clones.getByRole("button", { name: "Retry in this folder" }).click();
    expect((await retry).postDataJSON()).toEqual({ repository: "ada/widgets", directory: second, layout: "name", trust: "none" });
    await expect(clones.getByText(`Cloned to ${join(second, "widgets")}.`, { exact: true })).toBeVisible();
    await expect(clones.getByText("Not trusted. Trust it from Trust when you are ready.")).toBeVisible();
    const trusted = (await api<{ folders: { path: string }[] }>(daemon, "/api/trust/folders")).folders.map((entry) => realpathSync(entry.path));
    expect(trusted).not.toContain(realpathSync(second));
    // Never created, so compared as written (ROOT is already a real path).
    expect(trusted).not.toContain(first);
  });

  test("a folder-trusted clone whose Retry is refused because Trusted folders went off can be retried without trusting", async ({ dashboard, daemon }) => {
    const folder = await startEmpty(dashboard, daemon, { clone: "network" }, { folder: true });
    await api(daemon, "/api/repos/clone", { repository: "ada/widgets", directory: folder, trust: "folder" });
    await openRepositorySetup(dashboard, daemon.baseURL);
    const clones = dashboard.locator(".ri-clones");
    await expect(clones.getByText("Could not reach GitHub for ada/widgets. Check the connection and retry.")).toBeVisible();

    // Trusted folders is switched off before the retry, and the network is back.
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "trusted-folders", enabled: false }, "PUT");
    script(daemon, { clone: "ok" });
    await clones.getByRole("button", { name: "Retry" }).click();
    await expect(clones.getByRole("alert").filter({ hasText: /Trusting the clone folder needs the Trusted folders feature/ })).toBeVisible();
    // A plain Retry would be refused the same way, so the way out is offered.
    const untrusted = clones.getByRole("button", { name: "Retry without trusting" });
    await expect(untrusted).toBeEnabled();
    await shoot(dashboard, "24-retry-without-trusting");

    const retry = dashboard.waitForRequest((r) => r.url().endsWith("/api/repos/clone") && r.method() === "POST");
    await untrusted.click();
    expect((await retry).postDataJSON()).toEqual({ repository: "ada/widgets", directory: folder, layout: "name", trust: "none" });
    await expect(clones.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
    await expect(clones.getByText("Not trusted. Trust it from Trust when you are ready.")).toBeVisible();
    expect(existsSync(join(folder, "widgets", "README.md"))).toBe(true);
  });

  test("a full index sends Open Setup to the indexed directories, not the GitHub CLI row", async ({ dashboard, daemon }) => {
    await startEmpty(dashboard, daemon, {}, { folder: true });
    const failed = {
      id: "full-1", owner: "ada", name: "widgets", directory: "/clones", destination: "/clones/widgets", state: "failed",
      percent: null, phaseText: "", trust: "none", trusted: false, trustError: null, agentConfig: [], requestIds: [], startedAt: 1, endedAt: 2,
      error: { code: "index-full", message: "The index cannot take another folder (test)." },
    };
    await dashboard.route((url) => url.pathname === "/api/repos/clones", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ jobs: [failed] }) }));
    await openRepositorySetup(dashboard, daemon.baseURL);
    const clones = dashboard.locator(".ri-clones");
    await expect(clones.getByText("The index cannot take another folder (test).")).toBeVisible();

    // Room can be made in the index, and then this clone can be started again from its row.
    await expect(clones.getByRole("button", { name: "Retry" })).toBeEnabled();
    await clones.getByRole("button", { name: "Open Setup" }).click();
    await expect(dashboard.locator('[data-anchor="setup/repositories-directories"]')).toHaveClass(/settings-flash/);
    // Still on the Repositories family, where a folder can be removed - not on the GitHub family.
    const rail = dashboard.getByRole("navigation", { name: "Setup families" });
    await expect(rail.getByRole("button", { name: /^Repositories(:|$)/ })).toHaveAttribute("aria-current", "true");
  });

  test("a failed read of the clone folder says so and Retry reads it again", async ({ dashboard, daemon }) => {
    const isConfig = (url: URL): boolean => url.pathname === "/api/repos/clone/config";
    const failing = (route: import("@playwright/test").Route): Promise<void> | void =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "folder unreadable (test)" }) })
        : route.continue();
    await dashboard.route(isConfig, failing);
    await startEmpty(dashboard, daemon);
    const dialog = await openDispatch(dashboard);

    await expect(dialog.getByRole("alert").filter({ hasText: "Could not read the clone folder: folder unreadable (test)" })).toBeVisible();
    await expect(dialog.getByText("Reading the clone folder...")).toHaveCount(0);
    await expect(dialog.getByRole("button", CLONE_BUTTON)).toBeDisabled();
    await shoot(dashboard, "19-folder-unreadable");

    await dashboard.unroute(isConfig, failing);
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect(dialog.getByText("suggested, not saved yet")).toBeVisible();
    await expect(dialog.getByRole("alert").filter({ hasText: "Could not read the clone folder" })).toHaveCount(0);
    // And the flow works from there.
    await changeFolder(dialog, join(ROOT, "clones-after-retry"));
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    await expect(dialog.getByRole("button", CLONE_BUTTON)).toBeEnabled();
  });

  test("a checkout already on this machine is offered trust as that repository, not covered by the clone folder's trust", async ({ dashboard, daemon }) => {
    const folder = join(ROOT, "clones-trusted-elsewhere");
    mkdirSync(folder, { recursive: true });
    const existingRoot = join(ROOT, "existing-untrusted");
    mkdirSync(existingRoot, { recursive: true });
    // Named `<owner>-<name>`, a folder name the daemon also recognises, and distinct from the other
    // test's `widgets` so the two fixtures never share a fixture origin.
    const existing = seedRepo(existingRoot, "ada-widgets");
    execFileSync("git", ["-C", existing, "remote", "set-url", "origin", "https://github.com/ada/widgets.git"], { stdio: "pipe" });
    await dashboard.route((url) => url.pathname === "/api/repos", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
    await startEmpty(dashboard, daemon);
    await api(daemon, "/api/repos/clone/config", { directory: folder }, "PUT");
    // The clone folder is trusted; the checkout, which lives elsewhere, is not.
    await api(daemon, "/api/trust/folders", { path: folder });
    await indexDirectories(daemon, [EMPTY_CODE, existingRoot]);
    await expect.poll(async () => (await api<string[]>(daemon, "/api/repos?rescan=1")).map((path) => realpathSync(path)))
      .toContain(realpathSync(existing));
    await dashboard.reload();
    const dialog = await openDispatch(dashboard);

    await dialog.getByLabel("GitHub repository").fill("ada/widgets");
    await expect(dialog.getByText(`Already on this machine at ${realpathSync(existing)}.`, { exact: true })).toBeVisible();
    // Not "covered": the clone folder's trust does not reach it, so trust is offered for the repository.
    await expect(dialog.getByText(/^Covered by the trusted folder/)).toHaveCount(0);
    const trust = dialog.getByRole("checkbox", { name: "Trust this repository" });
    await expect(trust).toBeChecked();
    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText("Trusted for Foreman, Workflows and GitHub Inspector")).toBeVisible();
    await expect(dialog.getByText(/was not trusted|trust was not applied/)).toHaveCount(0);
  });

  test("a mistyped name is refused before GitHub is asked, and not-found names the account", async ({ dashboard, daemon }) => {
    await startEmpty(dashboard, daemon);
    const dialog = await openDispatch(dashboard);
    await dialog.getByLabel("GitHub repository").fill("https://gitlab.com/ada/widgets");
    await expect(dialog.getByText(/That is not a github\.com repository/)).toBeVisible();
    await dialog.getByLabel("GitHub repository").fill("ada/missing");
    await expect(dialog.getByText(/ada\/missing was not found, or ada cannot read it/)).toBeVisible();
    await expect(dialog.getByRole("button", CLONE_BUTTON)).toBeDisabled();
  });

  test("My checkouts are elsewhere indexes a folder, and the card leaves once it holds a repository", async ({ dashboard, daemon }) => {
    await startEmpty(dashboard, daemon);
    const dialog = await openDispatch(dashboard);
    await expect(dialog.getByRole("heading", { name: CARD })).toBeVisible();
    const elsewhere = join(ROOT, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    seedRepo(elsewhere, "mine");

    await dialog.getByRole("button", { name: "My checkouts are elsewhere" }).click();
    await dialog.getByLabel("Folder that holds your checkouts").fill("relative/path");
    await dialog.getByRole("button", { name: "Index this folder" }).click();
    await expect(dialog.getByRole("alert").filter({ hasText: /./ }).first()).toBeVisible();
    await dialog.getByLabel("Folder that holds your checkouts").fill(elsewhere);
    await dialog.getByRole("button", { name: "Index this folder" }).click();
    await expect(dialog.getByRole("heading", { name: CARD })).toHaveCount(0, { timeout: 20_000 });
    await expect(dialog.getByText(/repos? found/)).toBeVisible();
  });

  test("Setup > Repositories leads with the card above the directories, and keeps the done row until dismissed", async ({
    dashboard,
    daemon,
  }) => {
    await dashboard.setViewportSize({ width: 1280, height: 1500 });
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    await openRepositorySetup(dashboard, daemon.baseURL);
    const card = dashboard.getByRole("region", { name: CARD });
    await expect(card).toBeVisible();
    // The card leads the add slot, above the add-directory form, inside the anchor the Repo field links to.
    const anchor = dashboard.locator('[data-anchor="setup/repositories-add"]');
    await expect(anchor).toHaveCount(1);
    await expect(anchor.getByRole("region", { name: CARD })).toBeVisible();
    const cardBox = (await card.boundingBox())!;
    const form = (await dashboard.getByLabel("Directory to index").boundingBox())!;
    expect(cardBox.y).toBeLessThan(form.y);
    await shoot(dashboard, "11-setup-card");

    await resolve(card, "ada/widgets", /ada\/widgets · public/);
    await card.getByRole("button", CLONE_BUTTON).click();
    await expect(card.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
    // The index now holds the repository, and the card still holds its done row.
    await expect(card.getByLabel("Agent configuration this repository carries")).toBeVisible();
    await shoot(dashboard, "12-setup-done");
    await card.getByRole("button", { name: "Dismiss" }).click();
    await expect(card).toHaveCount(0);
    // After that the row stays in the Clones list.
    const clones = dashboard.getByRole("heading", { name: "Clones" });
    await expect(clones).toBeVisible();
    await expect(dashboard.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
  });

  test("the fleet's Set up repositories lands on the card, and the anchor flashes it", async ({ dashboard, daemon }) => {
    await startEmpty(dashboard, daemon);
    await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
    await dashboard.getByRole("button", { name: "Set up repositories" }).click();
    await expect(dashboard).toHaveURL(/#\/settings\/setup$/);
    const anchor = dashboard.locator('[data-anchor="setup/repositories-add"]');
    await expect(anchor).toHaveClass(/settings-flash/);
    await expect(anchor.getByRole("region", { name: CARD })).toBeVisible();
    await expect(anchor.getByLabel("Directory to index")).toBeVisible();
  });

  test("the empty fleet's Dispatch your first agent button opens Dispatch on the card", async ({ dashboard, daemon }) => {
    await startEmpty(dashboard, daemon);
    await expect(dashboard.getByText("No agent sessions detected")).toBeVisible();
    await dashboard.getByRole("button", { name: "Dispatch your first agent" }).click();
    const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
    await expect(dialog.getByRole("heading", { name: CARD })).toBeVisible();
  });

  test("Sign in with gh in Setup's gh-auth row opens the daemon's own sign-in", async ({ dashboard, daemon }) => {
    await dashboard.setViewportSize({ width: 1440, height: 1100 });
    await startEmpty(dashboard, daemon, { signedOut: true });
    await dashboard.goto(`${daemon.baseURL}/#/settings/setup`);
    await openSetupFamily(dashboard, "github");
    const auth = setupRow(dashboard, "dependency-gh-auth");
    await expectRowStatus(dashboard, "dependency-gh-auth", "Needs setup");
    await expect(auth).toContainText("gh auth login --web --hostname github.com");
    await auth.getByLabel("Terminal for GitHub authentication").selectOption("cmux");
    const request = dashboard.waitForRequest((r) => r.url().endsWith("/api/setup/install") && r.method() === "POST");
    await auth.getByRole("button", { name: "Sign in with gh" }).click();
    expect((await request).postDataJSON()).toEqual({ id: "gh-auth", backend: "cmux" });
    await expect(auth.getByRole("status")).toContainText("cmux opened the sign-in.");
    await shoot(dashboard, "13-setup-gh-sign-in");

    // The terminal runs the gh the daemon resolved, with the daemon's own HOME.
    await expect.poll(() => recordsIn<{ argv: string[] }>(daemon.recordDir, (file) => file.startsWith("cmux-")).length).toBe(1);
    const argv = recordsIn<{ argv: string[] }>(daemon.recordDir, (file) => file.startsWith("cmux-"))[0]?.argv ?? [];
    const checks = await (await dashboard.request.get(`${daemon.baseURL}/api/setup/checks`)).json() as SetupChecksSnapshot;
    const cli = checks.rows.find((row) => row.rowId.id === "gh-cli")?.status;
    const resolved = cli?.state === "satisfied" ? cli.evidence : "";
    expect(resolved).toMatch(/gh$/);
    expect(argv[argv.indexOf("--command") + 1]).toBe(shellCommand([
      "/bin/sh",
      "-c",
      setupInstallerShell(["/usr/bin/env", `HOME=${daemon.home}`, resolved, "auth", "login", "--web", "--hostname", "github.com"], "sign-in"),
    ]));
  });
});

test.describe("on an install whose OS home is outside its state directory", () => {
  // The suggestion (the seeded workspace under that home) is a folder a clone may use, so
  // confirming it with Use this folder succeeds, which the state-directory fixture cannot show.
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1", MC_E2E_HOME_OUTSIDE_STATE: "1" } });

  test("Use this folder saves the suggestion, enables Clone, and the clone lands in it", async ({ dashboard, daemon }) => {
    await startEmpty(dashboard, daemon);
    const suggested = (await api<{ suggested: { path: string }; source: string }>(daemon, "/api/repos/clone/config"));
    expect(suggested.source).toBe("suggested");
    const folder = suggested.suggested.path;
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    const clone = dialog.getByRole("button", CLONE_BUTTON);
    await expect(clone).toBeDisabled();
    await expect(dialog.getByText("suggested, not saved yet")).toBeVisible();

    await dialog.getByRole("button", { name: "Use this folder" }).click();
    await expect(dialog.getByText("suggested, not saved yet")).toHaveCount(0);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(clone).toBeEnabled();
    expect(await api(daemon, "/api/repos/clone/config")).toMatchObject({ source: "saved", directory: folder });

    await clone.click();
    await expect(dialog.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
    expect(existsSync(join(folder, "widgets", "README.md"))).toBe(true);
  });
});

const ENV_CODE = join(ROOT, "env-indexed", "code");
mkdirSync(ENV_CODE, { recursive: true });

test.describe("on an install whose index MISSION_WORKSPACE_DIRS sets", () => {
  test.use({ daemonEnv: { MISSION_WORKSPACE_DIRS: ENV_CODE } });

  test("a clone folder inside the indexed directories clones, and one outside them is refused in a sentence", async ({ dashboard, daemon }) => {
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "repository-clone", enabled: true }, "PUT");
    script(daemon, {});
    await dashboard.reload();
    const dialog = await openDispatch(dashboard);
    await expect(dialog.getByRole("heading", { name: CARD })).toBeVisible();
    await expect(dialog.getByText("The environment sets the indexed directories, so the clone folder must be one of them or inside one.")).toBeVisible();

    // Outside the indexed directories: refused beside the control, and nothing is saved.
    await dialog.getByRole("button", { name: "change", exact: true }).click();
    await dialog.getByLabel("Clone folder").fill(join(ROOT, "not-indexed"));
    await dialog.getByRole("button", { name: "Save folder" }).click();
    await expect(dialog.getByRole("alert").filter({ hasText: "would be invisible" })).toBeVisible();
    expect((await api<{ source: string }>(daemon, "/api/repos/clone/config")).source).toBe("suggested");
    await shoot(dashboard, "16-environment-index");

    // Inside one: saved, and the clone is allowed and lands there.
    await dialog.getByLabel("Clone folder").fill(ENV_CODE);
    await dialog.getByRole("button", { name: "Save folder" }).click();
    await expect(dialog.getByText("suggested, not saved yet")).toHaveCount(0);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);
    const clone = dialog.getByRole("button", CLONE_BUTTON);
    await expect(clone).toBeEnabled();
    await clone.click();
    await expect(dialog.getByText(`Cloned to ${join(ENV_CODE, "widgets")}.`, { exact: true })).toBeVisible();
    expect(existsSync(join(ENV_CODE, "widgets", "README.md"))).toBe(true);
  });
});

test.describe("on an install whose gh goes missing", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1", MC_E2E_GH_STARTS_MISSING: "1" } });

  test("a clone that failed because gh is missing is retried from its row once gh is repaired", async ({ dashboard, daemon }) => {
    daemon.installFakeGh();
    const folder = await startEmpty(dashboard, daemon, {}, { folder: true });
    const dialog = await openDispatch(dashboard);
    await resolve(dialog, "ada/widgets", /ada\/widgets · public/);

    // gh disappears after it was asked, so the clone job itself fails on it.
    daemon.removeFakeGh();
    await dialog.getByRole("button", CLONE_BUTTON).click();
    await expect(dialog.getByText(/The GitHub CLI \(gh\) is not installed/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Open Setup" })).toBeVisible();
    const retry = dialog.getByRole("button", { name: "Retry" });
    await expect(retry).toBeEnabled();
    await shoot(dashboard, "22-gh-missing");

    // Repaired in Setup, then the same row starts it again.
    daemon.installFakeGh();
    await retry.click();
    await expect(dialog.getByText(`Cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
    expect(existsSync(join(folder, "widgets", "README.md"))).toBe(true);
    await expect(dialog.getByText(/The GitHub CLI \(gh\) is not installed/)).toHaveCount(0);
  });
});

test.describe("on an install with repositories", () => {
  // The saved index (not `MISSION_WORKSPACE_DIRS`), so the clone folder is editable.
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("the card never shows, and the Clone folder row is in Setup with a change control", async ({ dashboard, daemon }) => {
    await dashboard.setViewportSize({ width: 1280, height: 1500 });
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "repository-clone", enabled: true }, "PUT");
    script(daemon, {});
    await dashboard.reload();
    const dialog = await openDispatch(dashboard);
    await expect(dialog.getByText(/\d+ repos? found/)).toBeVisible();
    await expect(dialog.getByRole("heading", { name: CARD })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await openRepositorySetup(dashboard, daemon.baseURL);
    await expect(dashboard.getByRole("region", { name: CARD })).toHaveCount(0);
    const row = dashboard.locator('[data-anchor="setup/repositories-clone-folder"]');
    await expect(row).toBeVisible();
    await expect(row.getByText("suggested, not saved yet")).toBeVisible();
    await shoot(dashboard, "14-clone-folder-row");

    // A folder that cannot be used is refused in a sentence beside the control.
    await row.getByRole("button", { name: "Change clone folder" }).click();
    await row.getByLabel("Clone folder").fill("relative/path");
    await row.getByRole("button", { name: "Save folder" }).click();
    await expect(row.getByRole("alert")).toBeVisible();

    const chosen = join(ROOT, "chosen", "clones");
    await row.getByLabel("Clone folder").fill(chosen);
    await row.getByRole("button", { name: "Save folder" }).click();
    await expect(row.getByText(chosen)).toBeVisible();
    await expect(row.getByText("suggested, not saved yet")).toHaveCount(0);
    expect((await api<{ directory: string; source: string }>(daemon, "/api/repos/clone/config"))).toMatchObject({ directory: chosen, source: "saved" });

    // Settings search finds the control from another category and lands on its row.
    await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
    await expect(row).toHaveCount(0);
    await dashboard.keyboard.press("Meta+k");
    await dashboard.getByRole("combobox", { name: "Search everything" }).fill("clone folder");
    await dashboard.getByRole("option", { name: /Clone folder/ }).first().click();
    const rail = dashboard.getByRole("navigation", { name: "Setup families" });
    await expect(rail.getByRole("button", { name: /^Repositories(:|$)/ })).toHaveAttribute("aria-current", "true");
    await expect(row).toBeVisible();
    await expect(row).toHaveClass(/settings-flash/);
  });

  test("with the preview off there is no Clone folder row, and a signed-out gh-auth row keeps its guide link and has no sign-in button", async ({ dashboard, daemon }) => {
    await dashboard.setViewportSize({ width: 1440, height: 1100 });
    // Signed out, so the row has a remedy to show; and the preview explicitly off.
    script(daemon, { signedOut: true });
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "repository-clone", enabled: false }, "PUT");
    // The page was loaded, and Setup's rows first read, before gh was scripted signed out: a hash
    // change alone would keep that answer, so read the install again, as the other specs here do.
    await dashboard.reload();
    await dashboard.goto(`${daemon.baseURL}/#/settings/setup`);
    await openSetupFamily(dashboard, "repositories");
    await expect(dashboard.locator('[data-anchor="setup/repositories-clone-folder"]')).toHaveCount(0);
    await openSetupFamily(dashboard, "github");
    const auth = setupRow(dashboard, "dependency-gh-auth");
    await expectRowStatus(dashboard, "dependency-gh-auth", "Needs setup");
    await expect(auth.getByRole("link", { name: /Open GitHub authentication guide/ })).toBeVisible();
    await expect(auth.getByRole("button", { name: "Sign in with gh" })).toHaveCount(0);
  });
});
