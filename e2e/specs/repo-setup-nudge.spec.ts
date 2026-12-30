import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page, Route } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { seedRepo } from "../fixtures/daemon.ts";
import { writeGhPullRequests } from "../fixtures/fake-agents.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectDashboardReady, waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { test, expect } from "../fixtures/test.ts";

// Agent setup in the new-task form (docs/repo-setup.md, "In the dashboard"). The daemon's view
// decides whether the note shows; the choices and the Settings list are the real routes. The
// receipt rules (what keeps a receipt on screen and what hides it) are driven through stubbed
// answers of `POST /api/repos/setup`, because they are the browser's rule over the shared shapes.
// No agent runs and no model is called.

const EVIDENCE = artifactsDir("repo-setup-nudge");

async function shoot(target: Locator | Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/repo-setup-nudge/${name}.png`);
}

async function openForm(page: Page, repo: string, intent = "tighten the retry loop") {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  return dialog;
}

const note = (dialog: Locator, name: string) => dialog.getByRole("group", { name: `Agent setup for ${name}` });

function setUpRepo(workspace: string, name: string): string {
  const repo = seedRepo(workspace, name);
  mkdirSync(join(repo, ".agents", "memory"), { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
  writeFileSync(join(repo, ".agents", "memory", "MEMORY.md"), "# Memory\n");
  const env = { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.com", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.com" };
  execFileSync("git", ["-C", repo, "add", "-A"], { stdio: "pipe", env });
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "set up for agents"], { stdio: "pipe", env });
  // The check reads the default branch as `origin/HEAD` names it, so the origin has it too.
  execFileSync("git", ["-C", repo, "push", "-q", "origin", "main"], { stdio: "pipe", env });
  return repo;
}

async function post(baseURL: string, repoRoot: string, choice: string) {
  const res = await fetch(`${baseURL}/api/repos/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repoRoot, choice }),
  });
  expect(res.status).toBe(200);
}

const TASK = { id: "setup-task-1", title: "Set up demo-repo for agents" };

/**
 * Answer `POST /api/repos/setup` with a fixed status and body, and record what the page sent, so a
 * spec can assert the choice and repository on the wire.
 */
async function stubChoice(page: Page, status: number, body: unknown, sent: unknown[] = []) {
  await page.route("**/api/repos/setup", async (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
  return sent;
}

/** The main checkout root the daemon names for a repository (what a choice is posted for). */
async function repoKey(baseURL: string, repo: string): Promise<string> {
  const res = await fetch(`${baseURL}/api/repos/setup?repo=${encodeURIComponent(repo)}`);
  return ((await res.json()) as { repoRoot: string }).repoRoot;
}

test("a repository with no AGENTS.md shows the note, and Not now hides it across a reload", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const dialog = await openForm(page, daemon.repo);
  const row = note(dialog, "demo-repo");
  await expect(row).toContainText("demo-repo is not set up for agents: no AGENTS.md · no memory index");
  await expect(row.getByRole("button", { name: "Start agent setup" })).toBeVisible();
  await expect(row.getByRole("button", { name: "Never for this repository" })).toBeVisible();
  await shoot(row, "note");

  // Not now's tooltip is the shared hint, the button's accessible description.
  await expect(row.getByRole("button", { name: "Not now" })).toHaveAccessibleDescription("Hide for 7 days");
  await row.getByRole("button", { name: "Not now" }).click();
  await expect(row).toBeHidden();
  // Nothing touched the form's own fields.
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("tighten the retry loop");

  await page.keyboard.press("Escape");
  await page.reload();
  const again = await openForm(page, daemon.repo);
  // Quiet for 7 days: it stays hidden after a reload, and the check has run (the field is typed).
  await expect(again.getByPlaceholder("What should this agent do?")).toHaveValue("tighten the retry loop");
  await page.waitForTimeout(600);
  await expect(note(again, "demo-repo")).toHaveCount(0);
});

test("Never hides the note, lists the repository in Settings > Dispatch, and Ask again brings it back", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const dialog = await openForm(page, daemon.repo);
  await note(dialog, "demo-repo").getByRole("button", { name: "Never for this repository" }).click();
  await expect(note(dialog, "demo-repo")).toBeHidden();
  await page.keyboard.press("Escape");

  await page.goto(`${daemon.baseURL}/#/settings/dispatch`);
  const heading = page.getByRole("heading", { name: "Repositories that never show the agent setup note" });
  await expect(heading).toBeVisible();
  const list = page.getByRole("group", { name: "Repositories that never show the agent setup note" });
  await expect(list).toContainText("demo-repo");
  await expect(list).toContainText("Marked");
  await shoot(list, "settings-never-list");
  await list.getByRole("button", { name: "Ask again for demo-repo" }).click();
  await expect(list.getByText("No repository is marked Never.")).toBeVisible();

  await page.getByRole("button", { name: "← Fleet" }).click();
  const back = await openForm(page, daemon.repo);
  await expect(note(back, "demo-repo")).toBeVisible();
});

test("the Settings list follows a choice made elsewhere without a reload", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.goto(`${daemon.baseURL}/#/settings/dispatch`);
  const list = page.getByRole("group", { name: "Repositories that never show the agent setup note" });
  await expect(list.getByText("No repository is marked Never.")).toBeVisible();

  // Another surface (here, the daemon's own route) marks the repository Never: the open page
  // hears `repo_setup_changed` and lists it, with no reload.
  await post(daemon.baseURL, daemon.repo, "never");
  await expect(list).toContainText("demo-repo");
  await expect(list.getByRole("button", { name: "Ask again for demo-repo" })).toBeEnabled();
  await expect(list.getByText("No repository is marked Never.")).toHaveCount(0);

  // And Ask again from elsewhere takes it off the open list the same way.
  await post(daemon.baseURL, daemon.repo, "reset");
  await expect(list.getByText("No repository is marked Never.")).toBeVisible();
  await expect(list).not.toContainText("demo-repo");
});

test("the Settings list says so when no repository is marked Never", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.goto(`${daemon.baseURL}/#/settings/dispatch`);
  await expect(page.getByText("No repository is marked Never.")).toBeVisible();
});

test("a set-up repository, a plain directory and the flag off show nothing", async ({ dashboard: page, daemon }) => {
  const setUp = setUpRepo(daemon.workspace, "ready-repo");
  const plain = join(daemon.workspace, "just-a-folder");
  mkdirSync(plain, { recursive: true });

  // Flag off (the preview's default): no note, and the daemon is never asked.
  const reads: string[] = [];
  page.on("request", (request) => { if (request.url().includes("/api/repos/setup")) reads.push(request.url()); });
  const off = await openForm(page, daemon.repo);
  await page.waitForTimeout(800);
  await expect(off.getByRole("group", { name: /^Agent setup for/ })).toHaveCount(0);
  expect(reads).toEqual([]);
  await page.keyboard.press("Escape");

  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  for (const repo of [setUp, plain]) {
    const dialog = await openForm(page, repo);
    await expect.poll(() => reads.length, { timeout: 5_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(600);
    await expect(dialog.getByRole("group", { name: /^Agent setup for/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
});

test("a receipt with no link hides on a click, and one with an Open link stays", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const dialog = await openForm(page, daemon.repo);
  const row = note(dialog, "demo-repo");

  // A 409 `set-up`: the files were committed after the note showed. Linkless, so a click hides it.
  const key = await repoKey(daemon.baseURL, daemon.repo);
  const sentSetUp = await stubChoice(page, 409, {
    error: "set up", kind: "set-up", receipt: "demo-repo is already set up for agents.",
  });
  await row.getByRole("button", { name: "Start agent setup" }).click();
  expect(sentSetUp).toEqual([{ repoRoot: key, choice: "start" }]);
  const receipt = dialog.getByRole("status").filter({ hasText: "demo-repo is already set up for agents." });
  await expect(receipt).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(receipt.getByRole("button", { name: "Dismiss" })).toBeVisible();
  await expect(receipt.getByRole("link")).toHaveCount(0);
  await page.mouse.move(0, 0);
  await shoot(receipt, "receipt-linkless");
  // A drag that selects the receipt's words, to copy them, is not a click: it stays, with the
  // words selected.
  const words = receipt.getByText("demo-repo is already set up for agents.");
  const box = (await words.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(receipt).toBeVisible();
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toContain("already set up");
  // A plain click on the same words hides it.
  await words.click();
  await expect(receipt).toBeHidden();
  // The answer was stubbed, so the daemon's own view still calls for the note: it returns.
  await expect(note(dialog, "demo-repo")).toBeVisible();
  await page.unroute("**/api/repos/setup");
  await page.keyboard.press("Escape");

  // A 200 `filed` with a task: the receipt keeps an Open link and does not hide on a click.
  const second = await openForm(page, daemon.repo);
  const sentFiled = await stubChoice(page, 200, {
    view: {
      repoRoot: daemon.repo, repoName: "demo-repo",
      check: { state: "needed", ref: "main", baseOid: "abc", reasons: ["no-agents-md", "no-memory-index"] },
      prompt: { show: false, hiddenBecause: "task-open", quietUntil: null, setupTask: { ...TASK, status: "backlog" } },
    },
    outcome: "filed",
    receipt: `Filed "${TASK.title}"; it is waiting in the backlog: Foreman is paused.`,
    task: TASK,
  });
  await note(second, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  expect(sentFiled).toEqual([{ repoRoot: key, choice: "start" }]);
  const filed = second.getByRole("status").filter({ hasText: `Filed "${TASK.title}"` });
  await expect(filed).toContainText("Foreman is paused.");
  const open = filed.getByRole("link", { name: `Open the setup task: ${TASK.title}` });
  await expect(open).toHaveAttribute("href", `#/fleet?task=${TASK.id}`);
  await expect(filed.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
  await filed.getByText(`Filed "${TASK.title}"`).click();
  await expect(filed).toBeVisible();
  // The daemon's own view still says the note should show, but the receipt keeps the place.
  await expect(note(second, "demo-repo")).toHaveCount(0);
  await expect(second.getByPlaceholder("What should this agent do?")).toHaveValue("tighten the retry loop");
  await page.mouse.move(0, 0);
  await shoot(filed, "receipt-filed");
  // Following the link opens the task and gets the form out of the way (its draft is kept).
  await open.click();
  await expect(page).toHaveURL(new RegExp(`#/fleet\\?task=${TASK.id}`));
  await expect(second).toBeHidden();
});

test("an open setup pull request refusal links to the pull request and stays", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const dialog = await openForm(page, daemon.repo);
  const url = "https://github.com/acme/demo-repo/pull/7";
  const sentPr = await stubChoice(page, 409, {
    error: "open pull request", kind: "open-pr", url,
    receipt: `An earlier agent setup pull request for demo-repo is still open: ${url}`,
  });
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  expect(sentPr).toEqual([{ repoRoot: await repoKey(daemon.baseURL, daemon.repo), choice: "start" }]);
  const receipt = dialog.getByRole("status").filter({ hasText: "still open" });
  const link = receipt.getByRole("link", { name: "Open pull request" });
  await expect(link).toHaveAttribute("href", url);
  await expect(link).toHaveAttribute("target", "_blank");
  await receipt.getByText("An earlier agent setup pull request").click();
  await expect(receipt).toBeVisible();
});

test("a start the daemon cannot answer shows the shared receipt with nothing to open", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const dialog = await openForm(page, daemon.repo);
  await stubChoice(page, 503, {
    error: "gh is not signed in", kind: "unavailable",
    receipt: "Agent setup could not start for demo-repo: gh is not signed in.",
  });
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const receipt = dialog.getByRole("status").filter({ hasText: "gh is not signed in" });
  await expect(receipt).toBeVisible();
  await expect(receipt.getByRole("link")).toHaveCount(0);
  await receipt.getByRole("button", { name: "Dismiss" }).click();
  await expect(receipt).toBeHidden();
  await expect(note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" })).toBeEnabled();
});

test("a second window follows a choice made in the first, and a late stale read never undoes a newer one", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const first = await openForm(page, daemon.repo);
  await expect(note(first, "demo-repo")).toBeVisible();

  const other = await page.context().newPage();
  await other.goto(daemon.baseURL);
  await expectDashboardReady(other);
  const second = await openForm(other, daemon.repo);
  await expect(note(second, "demo-repo")).toBeVisible();

  // Not now in the first window hides the note in the second, with no reload.
  await note(first, "demo-repo").getByRole("button", { name: "Not now" }).click();
  await expect(note(second, "demo-repo")).toBeHidden();

  // Ask again from outside brings it back in both. The second window's reread of the Not now is
  // the slow one here: its answer (hidden) is held until after the newer read has landed.
  let held: (() => Promise<void>) | null = null;
  let reads = 0;
  await other.route("**/api/repos/setup?*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    reads += 1;
    if (reads === 1) {
      const stale = await route.fetch();
      // The page aborts a read a newer one supersedes, so answering it late may find it gone.
      held = () => route.fulfill({ response: stale }).catch(() => undefined);
      return;
    }
    await route.fallback();
  });
  await post(daemon.baseURL, daemon.repo, "later"); // an event the held read answers: still quiet
  await expect.poll(() => held !== null).toBe(true);
  await post(daemon.baseURL, daemon.repo, "reset"); // the newer answer: show
  await expect(note(second, "demo-repo")).toBeVisible();
  await held!();
  await other.waitForTimeout(400);
  await expect(note(second, "demo-repo")).toBeVisible();
  await expect(note(first, "demo-repo")).toBeVisible();
});

test("Start through the real route files a separate setup task and leaves the person's own task unchanged", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  // Start needs a GitHub origin to look for an earlier setup pull request; the fake `gh` answers
  // from the file the daemon was started with, which lists none.
  execFileSync("git", ["-C", daemon.repo, "remote", "set-url", "origin", "https://github.com/acme/demo-repo.git"], { stdio: "pipe" });
  writeGhPullRequests(daemon.home, []);
  // The task's workflow delivers live, which a repository must be allowlisted for.
  const live = await fetch(`${daemon.baseURL}/api/workflows/config`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ liveEnabled: true, repoAllowlist: [daemon.repo] }),
  });
  expect(live.ok).toBe(true);
  await page.reload();
  const dialog = await openForm(page, daemon.repo, "keep this exact intent");
  const objective = dialog.getByPlaceholder("What should this agent do?");
  const repoField = dialog.getByPlaceholder("search repos or type a path…");
  const repoBefore = await repoField.inputValue();
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/repos/setup")) sent.push(request.postDataJSON());
  });
  expect(await tasksOf(daemon.baseURL)).toEqual([]);

  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const open = dialog.getByRole("link", { name: /^Open the setup task: / });
  await expect(open).toBeVisible();
  expect(sent).toEqual([{ repoRoot: await repoKey(daemon.baseURL, daemon.repo), choice: "start" }]);

  // The receipt links to the one task Start filed, which the daemon persisted as a setup task.
  const taskId = decodeURIComponent((await open.getAttribute("href"))!.split("task=")[1]!);
  const tasks = await tasksOf(daemon.baseURL);
  expect(tasks.map((task) => task.id)).toEqual([taskId]);
  expect(tasks[0]!.labels).toContain("agent-setup");
  expect(JSON.stringify(tasks[0])).not.toContain("keep this exact intent");
  await expect(note(dialog, "demo-repo")).toHaveCount(0);

  // The person's own draft is untouched, and still theirs to send as a second, separate task.
  await expect(objective).toHaveValue("keep this exact intent");
  await expect(repoField).toHaveValue(repoBefore);
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Add to backlog" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksOf(daemon.baseURL)).length).toBe(2);
  const all = await tasksOf(daemon.baseURL);
  const own = all.filter((task) => task.id !== taskId);
  expect(own).toHaveLength(1);
  expect(JSON.stringify(own[0])).toContain("keep this exact intent");
  expect(own[0]!.labels ?? []).not.toContain("agent-setup");
  // The setup task is still the same single one.
  expect(all.find((task) => task.id === taskId)!.labels).toContain("agent-setup");
});

/** A GitHub origin, live delivery for the repository, and a fake `gh` that lists the given open pull requests. */
async function readyToStart(baseURL: string, home: string, repo: string, prs: Parameters<typeof writeGhPullRequests>[1] = []) {
  execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://github.com/acme/demo-repo.git"], { stdio: "pipe" });
  writeGhPullRequests(home, prs);
  const live = await fetch(`${baseURL}/api/workflows/config`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ liveEnabled: true, repoAllowlist: [repo] }),
  });
  expect(live.ok).toBe(true);
}

test("a Start whose answer is lost after the daemon filed the task shows the task, not 'did not go through'", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  await page.reload();
  const dialog = await openForm(page, daemon.repo, "my own task stays mine");
  // The request reaches the daemon and files the task; the answer never reaches the page.
  await page.route("**/api/repos/setup", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();

  const tasks = await expect.poll(async () => (await tasksOf(daemon.baseURL)).length).toBe(1).then(() => tasksOf(daemon.baseURL));
  const open = dialog.getByRole("link", { name: /^Open the setup task: / });
  await expect(open).toBeVisible();
  await expect(open).toHaveAttribute("href", `#/fleet?task=${tasks[0]!.id}`);
  const receipt = dialog.getByRole("status").filter({ hasText: "is already open" });
  await expect(receipt).toBeVisible();
  await expect(dialog.getByText("the request did not go through")).toHaveCount(0);
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("my own task stays mine");
});

test("a Start whose answer is lost with no task filed keeps the unavailable receipt, which can be dismissed and the Start tried again", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  await page.reload();
  const dialog = await openForm(page, daemon.repo, "my own task stays mine");
  // The request never reaches the daemon, so nothing is filed and the next view has no setup task.
  let blocked = true;
  await page.route("**/api/repos/setup", async (route) => {
    if (route.request().method() !== "POST" || !blocked) return route.fallback();
    await route.abort();
  });
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const receipt = dialog.getByRole("status").filter({ hasText: "the request did not go through" });
  await expect(receipt).toBeVisible();
  // The view is read again after the failure; with no setup task it leaves the receipt as it is.
  await page.waitForTimeout(800);
  await expect(receipt).toBeVisible();
  await expect(receipt.getByRole("link")).toHaveCount(0);
  expect(await tasksOf(daemon.baseURL)).toEqual([]);

  await receipt.getByRole("button", { name: "Dismiss" }).click();
  await expect(receipt).toBeHidden();
  const choices = note(dialog, "demo-repo");
  await expect(choices.getByRole("button", { name: "Start agent setup" })).toBeEnabled();
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("my own task stays mine");

  // The daemon is reachable again: the same form's Start now files the task.
  blocked = false;
  await choices.getByRole("button", { name: "Start agent setup" }).click();
  await expect(dialog.getByRole("link", { name: /^Open the setup task: / })).toBeVisible();
  expect(await tasksOf(daemon.baseURL)).toHaveLength(1);
});

test("following a setup task's Open link while the person's own dispatch is in flight leaves the form open to report it", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  await page.reload();
  const dialog = await openForm(page, daemon.repo, "dispatch me while I look at the setup task");
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const open = dialog.getByRole("link", { name: /^Open the setup task: / });
  await expect(open).toBeVisible();
  const href = (await open.getAttribute("href"))!;
  const setupTaskId = decodeURIComponent(href.split("task=")[1]!);

  // Hold the person's own dispatch in flight: its request is answered only when released.
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  await page.route("**/api/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    held = true;
    await released;
    await route.fallback();
  });
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect.poll(() => held).toBe(true);

  // Following Open now moves the address to the task but does not close the form, which is
  // still waiting on the dispatch's outcome.
  await open.click();
  await expect(page).toHaveURL(new RegExp(`#/fleet\\?task=${setupTaskId}`));
  await page.waitForTimeout(500);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("dispatch me while I look at the setup task");

  // The dispatch completes and the form reports it by closing; both tasks exist, and the
  // setup task is not the person's own.
  release();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksOf(daemon.baseURL)).length).toBe(2);
  const own = (await tasksOf(daemon.baseURL)).filter((task) => task.id !== setupTaskId);
  expect(JSON.stringify(own[0])).toContain("dispatch me while I look at the setup task");
});

test("a dispatch that fails after Open was followed leaves the form open with the draft and the failure", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  await page.reload();
  const dialog = await openForm(page, daemon.repo, "this dispatch will be refused");
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const open = dialog.getByRole("link", { name: /^Open the setup task: / });
  await expect(open).toBeVisible();
  const setupTaskId = decodeURIComponent((await open.getAttribute("href"))!.split("task=")[1]!);

  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  await page.route("**/api/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    held = true;
    await released;
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Launches are held for this test" }) });
  });
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect.poll(() => held).toBe(true);
  await open.click();
  await expect(page).toHaveURL(new RegExp(`#/fleet\\?task=${setupTaskId}`));
  await page.waitForTimeout(500);
  await expect(dialog).toBeVisible();

  // The refusal arrives after Open was followed: the form is still here to show it, and the
  // person's draft is still theirs to fix or send again.
  release();
  await expect(dialog.getByText("Launches are held for this test")).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("this dispatch will be refused");
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
  // The refused dispatch filed nothing of the person's own; the setup task is the only task.
  expect((await tasksOf(daemon.baseURL)).map((task) => task.id)).toEqual([setupTaskId]);
});

test("following a setup task's Open link while an Ensemble launch is in flight leaves the form open to report it", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  await page.reload();
  const dialog = await openForm(page, daemon.repo, "compare two approaches to the retry loop");
  await dialog.getByRole("radio", { name: "Ensemble" }).click();
  await dialog.getByRole("button", { name: "Remove candidate 3" }).click();
  // The note belongs to the repository, whatever the form is about to launch.
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const open = dialog.getByRole("link", { name: /^Open the setup task: / });
  await expect(open).toBeVisible();
  const setupTaskId = decodeURIComponent((await open.getAttribute("href"))!.split("task=")[1]!);

  await dialog.getByRole("button", { name: "Review launch" }).click();
  const launch = dialog.getByRole("button", { name: "Launch 2 agents" });
  await expect(launch).toBeEnabled();

  // Hold the Ensemble's own creation request in flight.
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  await page.route("**/api/ensembles", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    held = true;
    await released;
    await route.fallback();
  });
  await launch.click();
  await expect.poll(() => held).toBe(true);

  // Following Open moves the address to the setup task, but the form stays: it is still waiting
  // on the launch's outcome and must be there to report it.
  await open.click();
  await expect(page).toHaveURL(new RegExp(`#/fleet\\?task=${setupTaskId}`));
  await page.waitForTimeout(500);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("compare two approaches to the retry loop");

  // The launch completes and the form reports it by leaving; the Ensemble exists beside the
  // setup task, which is still the only setup task.
  release();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => ((await (await fetch(`${daemon.baseURL}/api/ensembles`)).json()) as { total: number }).total).toBe(1);
  expect((await tasksOf(daemon.baseURL)).filter((task) => task.id === setupTaskId)).toHaveLength(1);
});

test("an Ensemble launch refused after Open was followed leaves the form open, with the draft and the refusal, ready to retry", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  await page.reload();
  const dialog = await openForm(page, daemon.repo, "compare two approaches, the first launch is refused");
  await dialog.getByRole("radio", { name: "Ensemble" }).click();
  await dialog.getByRole("button", { name: "Remove candidate 3" }).click();
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const open = dialog.getByRole("link", { name: /^Open the setup task: / });
  await expect(open).toBeVisible();
  const setupTaskId = decodeURIComponent((await open.getAttribute("href"))!.split("task=")[1]!);
  await dialog.getByRole("button", { name: "Review launch" }).click();
  const launch = dialog.getByRole("button", { name: "Launch 2 agents" });
  await expect(launch).toBeEnabled();

  // The first creation request is held, then refused; the next one goes through to the daemon.
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  let refuse = true;
  await page.route("**/api/ensembles", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    if (!refuse) return route.fallback();
    held = true;
    await released;
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Launches are held for this test" }) });
  });
  await launch.click();
  await expect.poll(() => held).toBe(true);
  await open.click();
  await expect(page).toHaveURL(new RegExp(`#/fleet\\?task=${setupTaskId}`));
  await page.waitForTimeout(500);
  await expect(dialog).toBeVisible();

  // The refusal arrives after Open was followed: the form is still here to show it, keeps the
  // draft, and the launch can be sent again.
  release();
  await expect(dialog.getByRole("alert").filter({ hasText: "Launches are held for this test" })).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("compare two approaches, the first launch is refused");
  await expect(launch).toBeEnabled();
  expect(((await (await fetch(`${daemon.baseURL}/api/ensembles`)).json()) as { total: number }).total).toBe(0);

  refuse = false;
  await launch.click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => ((await (await fetch(`${daemon.baseURL}/api/ensembles`)).json()) as { total: number }).total).toBe(1);
  expect((await tasksOf(daemon.baseURL)).filter((task) => task.id === setupTaskId)).toHaveLength(1);
});

test("a second form's Start finds the first form's open setup task and shows the existing receipt", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  await page.reload();
  const first = await openForm(page, daemon.repo);
  const other = await page.context().newPage();
  await other.goto(daemon.baseURL);
  await expectDashboardReady(other);
  const second = await openForm(other, daemon.repo);
  await expect(note(second, "demo-repo")).toBeVisible();

  // Hold the second form's reread, so its note stays up when the first form's Start lands.
  await other.route("**/api/repos/setup?*", async (route) => { await new Promise((resolve) => setTimeout(resolve, 3_000)); await route.fallback(); });
  await note(first, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const filed = first.getByRole("link", { name: /^Open the setup task: / });
  await expect(filed).toBeVisible();
  const taskId = decodeURIComponent((await filed.getAttribute("href"))!.split("task=")[1]!);

  await expect(note(second, "demo-repo")).toBeVisible();
  await note(second, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const existing = second.getByRole("status").filter({ hasText: "is already open" });
  await expect(existing).toBeVisible();
  await expect(existing.getByRole("link", { name: /^Open the setup task: / })).toHaveAttribute("href", `#/fleet?task=${taskId}`);
  expect((await tasksOf(daemon.baseURL)).map((task) => task.id)).toEqual([taskId]);
});

test("files committed after the note showed make Start answer set-up, a linkless receipt that hides on click", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  await page.reload();
  const dialog = await openForm(page, daemon.repo);
  await expect(note(dialog, "demo-repo")).toBeVisible();
  // A commit emits no event, so the note stays; the daemon's own check at Start decides.
  mkdirSync(join(daemon.repo, ".agents", "memory"), { recursive: true });
  writeFileSync(join(daemon.repo, "AGENTS.md"), "# Agents\n");
  writeFileSync(join(daemon.repo, ".agents", "memory", "MEMORY.md"), "# Memory\n");
  const env = { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.com", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.com" };
  execFileSync("git", ["-C", daemon.repo, "add", "-A"], { stdio: "pipe", env });
  execFileSync("git", ["-C", daemon.repo, "commit", "-q", "-m", "set up"], { stdio: "pipe", env });
  execFileSync("git", ["-C", daemon.repo, "update-ref", "refs/remotes/origin/main", "HEAD"], { stdio: "pipe", env });
  await expect(note(dialog, "demo-repo")).toBeVisible();
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const receipt = dialog.getByRole("status").filter({ hasText: "is already set up for agents." });
  await expect(receipt).toBeVisible();
  await expect(receipt.getByRole("link")).toHaveCount(0);
  await receipt.getByText("is already set up for agents.").click();
  await expect(receipt).toBeHidden();
  expect(await tasksOf(daemon.baseURL)).toEqual([]);
});

test("an open setup pull request on GitHub refuses Start with its link and files nothing", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  const url = "https://github.com/acme/demo-repo/pull/7";
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo, [{
    cwd: realpathSync(daemon.repo), url, number: 7, state: "OPEN", headRefName: "harness/set-up-agent-context-in-demo-repo-1a2b3c",
    body: "mission-control-agent-setup", files: [{ path: "AGENTS.md" }], changedFiles: 1,
  } as never]);
  await page.reload();
  const dialog = await openForm(page, daemon.repo);
  await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const receipt = dialog.getByRole("status").filter({ hasText: "still open" });
  await expect(receipt.getByRole("link", { name: "Open pull request" })).toHaveAttribute("href", url);
  await expect(receipt.getByRole("link")).toHaveCount(1);
  expect(await tasksOf(daemon.baseURL)).toEqual([]);
});

test("a failed choice can be tried again from the same form after its receipt is dismissed", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const dialog = await openForm(page, daemon.repo);
  await page.route("**/api/repos/setup", (route) => route.request().method() === "POST" ? route.abort() : route.fallback());
  await note(dialog, "demo-repo").getByRole("button", { name: "Not now" }).click();
  const receipt = dialog.getByRole("status").filter({ hasText: "the request did not go through" });
  await receipt.getByRole("button", { name: "Dismiss" }).click();
  await expect(receipt).toBeHidden();
  await page.unroute("**/api/repos/setup");
  // The daemon is back: the same form's Not now now goes through and the note leaves.
  await note(dialog, "demo-repo").getByRole("button", { name: "Not now" }).click();
  await expect(note(dialog, "demo-repo")).toBeHidden();
  const view = await (await fetch(`${daemon.baseURL}/api/repos/setup?repo=${encodeURIComponent(daemon.repo)}`)).json() as { prompt: { hiddenBecause: string } };
  expect(view.prompt.hiddenBecause).toBe("quiet");
});

async function pauseFleet(baseURL: string, paused: boolean): Promise<void> {
  const res = await fetch(`${baseURL}/api/pause/fleet${paused ? "" : "/resume"}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  expect(res.ok).toBe(true);
}

async function taskOf(baseURL: string, id: string): Promise<{ id: string; status: string; error?: string | null; labels?: string[] }> {
  const found = (await tasksOf(baseURL)).find((task) => task.id === id) as { id: string; status: string; error?: string | null; labels?: string[] } | undefined;
  expect(found).toBeDefined();
  return found!;
}

test("with the launch hold on, Start files the task into the backlog and the receipt names the hold", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  await pauseFleet(daemon.baseURL, true);
  try {
    await page.reload();
    const dialog = await openForm(page, daemon.repo, "my own task stays mine");
    await note(dialog, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
    const receipt = dialog.getByRole("status").filter({ hasText: "it is waiting in the backlog" });
    await expect(receipt).toContainText("paused");
    const open = receipt.getByRole("link", { name: /^Open the setup task: / });
    const taskId = decodeURIComponent((await open.getAttribute("href"))!.split("task=")[1]!);
    const task = await taskOf(daemon.baseURL, taskId);
    expect(task.status).toBe("backlog");
    expect(task.labels).toContain("agent-setup");
    await receipt.getByText("it is waiting in the backlog").click();
    await expect(receipt).toBeVisible();
    await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("my own task stays mine");
  } finally {
    await pauseFleet(daemon.baseURL, false);
  }
});

test("a setup task whose launch recheck fails keeps its receipt, frees other forms' notes, and a requeue closes them again", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await readyToStart(daemon.baseURL, daemon.home, daemon.repo);
  const first = await openForm(page, daemon.repo);
  const other = await page.context().newPage();
  await other.goto(daemon.baseURL);
  await expectDashboardReady(other);
  const second = await openForm(other, daemon.repo);
  await expect(note(second, "demo-repo")).toBeVisible();

  // Filed under the launch hold, so it waits in the backlog; a pull request then opens on GitHub.
  await pauseFleet(daemon.baseURL, true);
  await note(first, "demo-repo").getByRole("button", { name: "Start agent setup" }).click();
  const link = first.getByRole("link", { name: /^Open the setup task: / });
  await expect(link).toBeVisible();
  const taskId = decodeURIComponent((await link.getAttribute("href"))!.split("task=")[1]!);
  await expect(note(second, "demo-repo")).toBeHidden(); // a setup task is open
  const url = "https://github.com/acme/demo-repo/pull/9";
  writeGhPullRequests(daemon.home, [{
    cwd: realpathSync(daemon.repo), url, number: 9, state: "OPEN", headRefName: "harness/set-up-agent-context-in-demo-repo-ffeedd",
    body: "mission-control-agent-setup", files: [{ path: "AGENTS.md" }], changedFiles: 1,
  } as never]);
  await pauseFleet(daemon.baseURL, false);

  const dispatch = async () => {
    const res = await fetch(`${daemon.baseURL}/api/tasks/${taskId}/dispatch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ overrideDisabled: true }) });
    const body = await res.text();
    // Launched by hand, as the card's own button does: a task filed under a hold is disabled for Foreman.
    expect(res.status, body).toBeLessThan(500);
  };
  await dispatch();
  await expect.poll(async () => (await taskOf(daemon.baseURL, taskId)).status, { timeout: 30_000 }).toBe("failed");
  expect((await taskOf(daemon.baseURL, taskId)).error ?? "").toContain(url);

  // The form that pressed Start keeps its receipt and Open link, with no controls; the other form,
  // with no reload, shows the note again because the failed task no longer holds it back.
  await expect(first.getByRole("status").filter({ hasText: "Started" }).or(first.getByRole("status").filter({ hasText: "Filed" }))).toBeVisible();
  await expect(link).toBeVisible();
  await expect(note(first, "demo-repo")).toHaveCount(0);
  await expect(note(second, "demo-repo")).toBeVisible();

  // A requeue puts the failed task back in the backlog, an open setup task again: the note leaves.
  const requeue = await fetch(`${daemon.baseURL}/api/tasks/${taskId}/requeue`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  expect(requeue.ok).toBe(true);
  await expect.poll(async () => (await taskOf(daemon.baseURL, taskId)).status).toBe("backlog");
  await expect(note(second, "demo-repo")).toBeHidden();
  // Its next launch finds the pull request still open and fails it again; the note returns.
  await dispatch();
  await expect.poll(async () => (await taskOf(daemon.baseURL, taskId)).status, { timeout: 30_000 }).toBe("failed");
  await expect(note(second, "demo-repo")).toBeVisible();
  await expect(link).toBeVisible();
  expect((await tasksOf(daemon.baseURL)).map((task) => task.id)).toEqual([taskId]);
});

async function tasksOf(baseURL: string): Promise<Array<{ id: string; title?: string; intent?: string; labels?: string[] }>> {
  const res = await fetch(`${baseURL}/api/tasks`);
  expect(res.status).toBe(200);
  return (await res.json()) as Array<{ id: string; title?: string; intent?: string; labels?: string[] }>;
}

test("a failed or malformed view read shows no note and leaves the form usable, and the next good read brings it back", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const answers: Array<[string, (route: Route) => Promise<void>]> = [
    ["a 500", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" })],
    ["a body that is not the contract's view", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ repoRoot: "/x", prompt: {} }) })],
    ["an unparseable body", (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "not json" })],
    ["a request that never reaches the daemon", (route) => route.abort()],
  ];
  const reads: string[] = [];
  page.on("request", (request) => { if (request.method() === "GET" && request.url().includes("/api/repos/setup?")) reads.push(request.url()); });
  for (const [, answer] of answers) {
    await page.route("**/api/repos/setup?*", (route) => answer(route));
    reads.length = 0;
    const dialog = await openForm(page, daemon.repo, "still usable");
    await expect.poll(() => reads.length).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    await expect(dialog.getByRole("group", { name: /^Agent setup for/ })).toHaveCount(0);
    await expect(dialog.getByRole("status")).toHaveCount(0);
    await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("still usable");
    await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
    await page.unroute("**/api/repos/setup?*");
    await page.keyboard.press("Escape");
  }
  // A later good read draws the note: a failed one is "no view", never a remembered "hidden".
  const dialog = await openForm(page, daemon.repo);
  await expect(note(dialog, "demo-repo")).toBeVisible();
});

test("a failed or malformed choice request shows the shared unavailable receipt, and the row can be dismissed", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const fallback = "Agent setup could not start for demo-repo: the request did not go through.";
  const cases: Array<[string, (route: Route) => Promise<void>]> = [
    ["a 200 that is not the contract's answer", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" })],
    ["a refusal that is not the contract's shape", (route) => route.fulfill({ status: 503, contentType: "text/plain", body: "gateway down" })],
    ["a request that never reaches the daemon", (route) => route.abort()],
  ];
  for (const [, answer] of cases) {
    const dialog = await openForm(page, daemon.repo);
    await page.route("**/api/repos/setup", (route) => route.request().method() === "POST" ? answer(route) : route.fallback());
    await note(dialog, "demo-repo").getByRole("button", { name: "Never for this repository" }).click();
    const receipt = dialog.getByRole("status").filter({ hasText: fallback });
    await expect(receipt).toBeVisible();
    await expect(receipt.getByRole("link")).toHaveCount(0);
    await receipt.getByRole("button", { name: "Dismiss" }).click();
    await expect(receipt).toBeHidden();
    // The choices are back, so the request can be tried again from this same form.
    await expect(note(dialog, "demo-repo").getByRole("button", { name: "Never for this repository" })).toBeEnabled();
    await page.unroute("**/api/repos/setup");
    await page.keyboard.press("Escape");
  }
  // None of the failed Nevers was recorded.
  const never = await (await fetch(`${daemon.baseURL}/api/repos/setup/never`)).json() as { repos: unknown[] };
  expect(never.repos).toEqual([]);
});

test("an unreadable Never list says so, and a failed Ask again keeps the repository listed", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.route("**/api/repos/setup/never", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
  await page.goto(`${daemon.baseURL}/#/settings/dispatch`);
  await expect(page.getByText("The list could not be read.")).toBeVisible();
  await page.unroute("**/api/repos/setup/never");

  await post(daemon.baseURL, daemon.repo, "never");
  await page.reload();
  const list = page.getByRole("group", { name: "Repositories that never show the agent setup note" });
  await expect(list).toContainText("demo-repo");

  // A refusal in the contract's shape shows its own receipt.
  await page.route("**/api/repos/setup", (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({
      error: "busy", kind: "unavailable", receipt: "Agent setup could not start for demo-repo: the daemon is busy.",
    }) })
    : route.fallback());
  await list.getByRole("button", { name: "Ask again for demo-repo" }).click();
  await expect(list.getByRole("alert")).toHaveText("Agent setup could not start for demo-repo: the daemon is busy.");
  await expect(list).toContainText("demo-repo");
  await expect(list.getByRole("button", { name: "Ask again for demo-repo" })).toBeEnabled();

  // Anything else falls back to the shared unavailable receipt.
  await page.unroute("**/api/repos/setup");
  await page.route("**/api/repos/setup", (route) => route.request().method() === "POST" ? route.abort() : route.fallback());
  await list.getByRole("button", { name: "Ask again for demo-repo" }).click();
  await expect(list.getByRole("alert")).toHaveText("Agent setup could not start for demo-repo: the request did not go through.");
  await expect(list).toContainText("demo-repo");
  const never = await (await fetch(`${daemon.baseURL}/api/repos/setup/never`)).json() as { repos: Array<{ repoName: string }> };
  expect(never.repos.map((repo) => repo.repoName)).toEqual(["demo-repo"]);
});

test("two attached repositories each get their own row, and a choice for one leaves the other", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  await page.reload();
  const dialog = await openForm(page, daemon.repo);
  await dialog.getByRole("button", { name: "Add another repo" }).click();
  await dialog.getByPlaceholder("repo to attach…").fill(daemon.secondRepo);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Attach repo" }).click();

  const first = note(dialog, "demo-repo");
  const second = note(dialog, "second-repo");
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  await expect(dialog.getByRole("group", { name: /^Agent setup for/ })).toHaveCount(2);

  await second.getByRole("button", { name: "Not now" }).click();
  await expect(second).toBeHidden();
  await expect(first).toBeVisible();
  await expect(first.getByRole("button", { name: "Start agent setup" })).toBeEnabled();

  // The other repository's own Never is recorded for it alone.
  await first.getByRole("button", { name: "Never for this repository" }).click();
  await expect(first).toBeHidden();
  const never = await (await fetch(`${daemon.baseURL}/api/repos/setup/never`)).json() as { repos: Array<{ repoName: string }> };
  expect(never.repos.map((repo) => repo.repoName)).toEqual(["demo-repo"]);
});

test("the note and the Settings list read in the light and the dark skin", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "repo-setup", true);
  const skin = async (value: "daylight" | "default") => {
    const stored = await fetch(`${daemon.baseURL}/api/ui/config`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ skin: value }),
    });
    expect(stored.ok).toBe(true);
  };
  const skins = [["light", "daylight"], ["dark", "default"]] as const;
  for (const [name, value] of skins) {
    await skin(value);
    await page.goto(daemon.baseURL);
    await expectDashboardReady(page);
    const dialog = await openForm(page, daemon.repo);
    await expect(note(dialog, "demo-repo")).toBeVisible();
    await page.mouse.move(0, 0);
    await shoot(note(dialog, "demo-repo"), `note-${name}`);
    await page.keyboard.press("Escape");
  }
  await post(daemon.baseURL, daemon.repo, "never");
  for (const [name, value] of skins) {
    await skin(value);
    await page.goto(`${daemon.baseURL}/#/settings/dispatch`);
    await expectDashboardReady(page);
    const list = page.getByRole("group", { name: "Repositories that never show the agent setup note" });
    await expect(list).toContainText("demo-repo");
    await page.mouse.move(0, 0);
    await shoot(list, `settings-never-${name}`);
  }
});
