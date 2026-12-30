import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { writeGhCloneScript, type FakeGhCloneScript } from "../fixtures/fake-agents.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * The On GitHub group in Dispatch's Repo picker (`repository-clone`, on by default): the account's
 * recently pushed repositories when the list opens, a scoped search as the user types, a pick that
 * hands `owner/name` to the field's clone row, and a call budget that holds (one GitHub call per
 * cache window, none under two characters, none while paused). The local group is drawn first and
 * never waits for GitHub. The daemon's `gh` is the fake in `fake-agents.ts`; nothing reaches GitHub.
 */

test.describe.configure({ timeout: 120_000 });
test.use({ daemonEnv: { MC_E2E_HOME_OUTSIDE_STATE: "1" } });

const EVIDENCE = artifactsDir("github-group-in-picker");
const REPO_FIELD = "search repos or type a path…";

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/github-group-in-picker/${name}.png`);
}

async function api(daemon: DaemonHandle, path: string, body: unknown, method: "POST" | "PUT" = "POST"): Promise<void> {
  const response = await fetch(`${daemon.baseURL}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
}

const calls = (daemon: DaemonHandle): string[] => {
  const path = join(daemon.home, "graphql.log");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
};

async function start(page: Page, daemon: DaemonHandle, over: FakeGhCloneScript = {}): Promise<string> {
  const bare = join(daemon.home, "unused.git");
  writeGhCloneScript(daemon.home, {
    known: ["ada/widgets"],
    orgs: ["acme"],
    bare,
    graphqlLog: join(daemon.home, "graphql.log"),
    repositories: [
      { slug: "ada/widgets", visibility: "PRIVATE" },
      { slug: "acme/gadgets", fork: true },
      { slug: "acme/legacy", archived: true },
      "mc-e2e-fixture/demo-repo",
    ],
    ...over,
  });
  const folder = realpathSync(daemon.workspace);
  await api(daemon, "/api/repos/clone/config", { directory: folder }, "PUT");
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  return folder;
}

async function openPicker(page: Page): Promise<{ dialog: Locator; field: Locator }> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/repos found - type to filter/)).toBeVisible();
  const field = dialog.getByPlaceholder(REPO_FIELD);
  await field.click();
  return { dialog, field };
}

const github = (page: Page): Locator => page.getByRole("group", { name: /^On GitHub/ });
const local = (page: Page): Locator => page.getByRole("group", { name: "On this machine" });

test("the local group is drawn first and never waits for GitHub; recent rows follow with badges and where each would land", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1280, height: 1100 });
  const hold = join(daemon.home, "graphql.hold");
  const folder = await start(dashboard, daemon, { graphqlHoldFile: hold });
  const { field } = await openPicker(dashboard);

  // GitHub has not answered (its call is held), and the local rows are already there.
  await expect(local(dashboard).getByRole("option", { name: /demo-repo/ })).toBeVisible();
  await expect(github(dashboard).getByText("Asking GitHub…")).toBeVisible();
  await expect(github(dashboard).getByRole("option")).toHaveCount(0);
  await shoot(dashboard, "01-github-held");

  writeFileSync(hold, "go");
  const rows = github(dashboard).getByRole("option");
  await expect(rows).toHaveCount(4);
  await expect(github(dashboard)).toContainText("signed in as ada");
  const widgets = github(dashboard).getByRole("option", { name: /ada\/widgets/ });
  await expect(widgets).toContainText("private");
  await expect(widgets).toContainText("clone to");
  await expect(widgets).toContainText("/widgets");
  await expect(github(dashboard).getByRole("option", { name: /acme\/gadgets/ })).toContainText("fork");
  await expect(github(dashboard).getByRole("option", { name: /acme\/legacy/ })).toContainText("archived");
  // A repository whose folder-named checkout has that origin is already here. The daemon gives its
  // on-disk marks two seconds and sends the rows without them when git is slower (a loaded runner),
  // never holding the GitHub rows back. The marks are worked out again on every opening, from the
  // cached GitHub answer, so a row that arrived unmarked is looked at again by reopening the list.
  const demoRow = github(dashboard).getByRole("option", { name: /mc-e2e-fixture\/demo-repo/ });
  let looks = 0;
  await expect(async () => {
    if (looks++ > 0) {
      await dashboard.keyboard.press("Escape");
      await field.blur();
      await field.click();
    }
    await expect(demoRow).toContainText("already on disk", { timeout: 4_000 });
  }).toPass({ timeout: 40_000 });
  expect(folder.length).toBeGreaterThan(0);
  await shoot(dashboard, "02-recent");

  // One GitHub call for the opening, however often the list is opened again.
  expect(calls(daemon)).toEqual(["recent"]);
  await dashboard.keyboard.press("Escape");
  await field.blur();
  await field.click();
  await expect(rows).toHaveCount(4);
  expect(calls(daemon)).toEqual(["recent"]);
});

test("typing narrows with one scoped search after the pause, and under two characters asks GitHub for nothing", async ({ dashboard, daemon }) => {
  await start(dashboard, daemon);
  const { field } = await openPicker(dashboard);
  await expect(github(dashboard).getByRole("option")).toHaveCount(4);

  await field.fill("g");
  // One character narrows the recent rows locally.
  await expect(github(dashboard).getByRole("option")).toHaveCount(3); // widgets, gadgets and legacy hold a g; demo-repo does not
  expect(calls(daemon)).toEqual(["recent"]);

  await field.pressSequentially("ad");
  await expect(github(dashboard).getByRole("option", { name: /acme\/gadgets/ })).toBeVisible();
  await expect(github(dashboard).getByRole("option")).toHaveCount(1);
  expect(calls(daemon)).toEqual(["recent", "search gad in:name fork:true user:ada org:acme"]);
  await shoot(dashboard, "03-search");

  // Typed past a result: only the last text is ever searched once typing pauses.
  await field.fill("");
  await field.pressSequentially("wid", { delay: 40 });
  await expect(github(dashboard).getByRole("option", { name: /ada\/widgets/ })).toBeVisible();
  // The whole sequence: typing "wid" 40 ms apart sends one search, for the text the typing ended on.
  await expect.poll(() => calls(daemon)).toEqual([
    "recent",
    "search gad in:name fork:true user:ada org:acme",
    "search wid in:name fork:true user:ada org:acme",
  ]);
});

test("picking a GitHub row hands owner/name to the clone row, and picking one already on disk uses the checkout", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1280, height: 1300 });
  await start(dashboard, daemon);
  const { dialog, field } = await openPicker(dashboard);
  await github(dashboard).getByRole("option", { name: /ada\/widgets/ }).click();
  await expect(field).toHaveValue("ada/widgets");
  // Phase 4's row resolves it; the footer says what pressing it does.
  await expect(dialog.getByRole("group", { name: "Clone from GitHub" }).getByText(/^ada\/widgets · public/)).toBeVisible();
  // (Enabled once the task has text, as in clone-from-repo-field.spec.ts.)
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toBeVisible();
  await shoot(dashboard, "04-picked");

  // Reopening the list after a pick shows the recent rows again, without editing the field first.
  await field.blur();
  await field.focus();
  await expect(github(dashboard).getByRole("option")).toHaveCount(4);
  await expect(field).toHaveValue("ada/widgets");
  await github(dashboard).getByRole("option", { name: /mc-e2e-fixture\/demo-repo/ }).click();
  await expect(field).toHaveValue(realpathSync(daemon.repo));
  await expect(dialog.getByRole("group", { name: "Clone from GitHub" })).toHaveCount(0);
});

test("editing the field after a GitHub pick makes the same owner/name a search again", async ({ dashboard, daemon }) => {
  await start(dashboard, daemon);
  const { field } = await openPicker(dashboard);
  await github(dashboard).getByRole("option", { name: /ada\/widgets/ }).click();
  await expect(field).toHaveValue("ada/widgets");
  expect(calls(daemon)).toEqual(["recent"]);

  // The user clears the field and types the same name: it is a question again, so it is searched.
  await field.fill("");
  await field.fill("ada/widgets");
  await expect.poll(() => calls(daemon)).toEqual(["recent", "search widgets in:name fork:true user:ada"]);
  await expect(github(dashboard).getByRole("option", { name: /ada\/widgets/ })).toBeVisible();
});

test("the arrow keys run one highlight across both groups, skip the labels and the status row, and Enter hands the pick to the clone row", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1280, height: 1300 });
  // GitHub holds more than it returned, so the group ends with a "keep typing to narrow" status row.
  await start(dashboard, daemon, { total: 212 });
  const { dialog, field } = await openPicker(dashboard);
  const options = dashboard.getByRole("listbox").getByRole("option");
  await expect(github(dashboard).getByRole("option")).toHaveCount(4);
  const note = github(dashboard).getByText("keep typing to narrow");
  await expect(note).toBeVisible();
  // Two local rows, then four GitHub rows: six options, the highlight starting on the first.
  await expect(options).toHaveCount(6);
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");

  // Past the last option the highlight stays on it: the status row below is not a stop.
  for (let press = 0; press < 9; press += 1) await field.press("ArrowDown");
  await expect(options.nth(5)).toHaveAttribute("aria-selected", "true");
  await expect(note).toBeVisible();
  await expect(dashboard.getByRole("listbox").locator('[aria-selected="true"]')).toHaveCount(1);

  // Back up over the GitHub rows to ada/widgets, crossing no label on the way.
  for (let press = 0; press < 3; press += 1) await field.press("ArrowUp");
  await expect(options.nth(2)).toHaveAttribute("aria-selected", "true");
  await expect(options.nth(2)).toContainText("ada/widgets");
  // And across the boundary from the local group into the GitHub one, and back.
  await field.press("ArrowUp");
  await expect(options.nth(1)).toContainText("second-repo");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await field.press("ArrowDown");
  await expect(options.nth(2)).toHaveAttribute("aria-selected", "true");
  await shoot(dashboard, "07-keyboard");

  await field.press("Enter");
  await expect(field).toHaveValue("ada/widgets");
  await expect(dialog.getByRole("group", { name: "Clone from GitHub" }).getByText(/^ada\/widgets · public/)).toBeVisible();
});

test("ArrowDown pressed while GitHub is still loading leaves the first result highlighted when it arrives, so Enter picks it", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1280, height: 1300 });
  const hold = join(daemon.home, "graphql.hold");
  await start(dashboard, daemon, { graphqlHoldFile: hold });
  const { dialog, field } = await openPicker(dashboard);
  // Nothing on this machine matches "wid", and GitHub has not answered: the list holds only its status row.
  await field.fill("wid");
  await expect(github(dashboard).getByText("Asking GitHub…")).toBeVisible();
  await expect(dashboard.getByRole("listbox").getByRole("option")).toHaveCount(0);
  await field.press("ArrowDown");

  writeFileSync(hold, "go");
  const widgets = github(dashboard).getByRole("option", { name: /ada\/widgets/ });
  await expect(widgets).toBeVisible();
  await expect(widgets).toHaveAttribute("aria-selected", "true");
  await field.press("Enter");
  await expect(field).toHaveValue("ada/widgets");
  await expect(dialog.getByRole("group", { name: "Clone from GitHub" })).toBeVisible();
});

test("under 50 requests remaining the group says when search resumes and asks GitHub for nothing", async ({ dashboard, daemon }) => {
  await start(dashboard, daemon, { rate: { remaining: 12, resetAt: "2999-01-01T00:00:00Z" } });
  const { field } = await openPicker(dashboard);
  await expect(github(dashboard).getByText(/^GitHub search paused until /)).toBeVisible();
  await field.fill("zzz");
  await expect(github(dashboard).getByText(/^GitHub search paused until /)).toBeVisible();
  await dashboard.waitForTimeout(600);
  // The budget is read first, free of charge, and 12 is under the floor: not one GraphQL call is made.
  expect(calls(daemon)).toEqual([]);
  await shoot(dashboard, "05-paused");
  // The local group is untouched.
  await field.fill("");
  await expect(local(dashboard).getByRole("option", { name: /demo-repo/ })).toBeVisible();
});

test("a signed-out gh is one error row in the GitHub group with Sign in with gh, and the local group stays", async ({ dashboard, daemon }) => {
  await start(dashboard, daemon, { signedOut: true });
  await openPicker(dashboard);
  await expect(local(dashboard).getByRole("option", { name: /demo-repo/ })).toBeVisible();
  await expect(github(dashboard).getByText(/Not signed in to github\.com/)).toBeVisible();
  await expect(github(dashboard).getByRole("button", { name: "Retry" })).toBeVisible();
  await shoot(dashboard, "06-signed-out");
});

test("an SSO note names the organization and its Authorize link works with the list open", async ({ dashboard, daemon }) => {
  await start(dashboard, daemon, { listSso: "acme" });
  // The link opens GitHub in a new tab; nothing here reaches the network.
  await dashboard.context().route("https://github.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>authorize</title>" }));
  const { field } = await openPicker(dashboard);
  // The rows that were readable are still listed, and the organization that was withheld is named.
  await expect(github(dashboard).getByRole("option")).toHaveCount(4);
  await expect(github(dashboard).getByText("acme needs SSO authorization to be listed.")).toBeVisible();
  const authorize = github(dashboard).getByRole("link", { name: "Authorize on GitHub" });
  await expect(authorize).toHaveAttribute("href", "https://github.com/orgs/acme/sso?authorization_request=abc123");
  await shoot(dashboard, "08-sso-note");

  const popup = dashboard.waitForEvent("popup");
  await authorize.click();
  expect((await popup).url()).toBe("https://github.com/orgs/acme/sso?authorization_request=abc123");
  // The press did not move focus off the field, so the list is still open.
  await expect(field).toBeFocused();
  await expect(github(dashboard).getByText("acme needs SSO authorization to be listed.")).toBeVisible();
});

test("with cloning switched off the Repo list is the flat local list, and Settings > Trust's Add repositories never asks GitHub", async ({ dashboard, daemon }) => {
  await start(dashboard, daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "repository-clone", enabled: false }, "PUT");
  await dashboard.reload();
  const { field } = await openPicker(dashboard);
  await expect(dashboard.getByRole("listbox").getByRole("option", { name: /demo-repo/ })).toBeVisible();
  await expect(dashboard.getByText("On GitHub")).toHaveCount(0);
  await expect(dashboard.getByText("On this machine")).toHaveCount(0);
  await shoot(dashboard, "09-switched-off");
  await field.blur();

  await api(daemon, "/api/feature-flags", { kind: "flag", id: "repository-clone", enabled: true }, "PUT");
  await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
  const add = dashboard.getByRole("group", { name: "Add repositories" });
  await expect(add.getByRole("list", { name: "Repositories to add" }).getByRole("checkbox", { name: `Select ${daemon.repo}` })).toBeVisible();
  await expect(add.getByText("On GitHub")).toHaveCount(0);
  expect(calls(daemon)).toEqual([]);
});
