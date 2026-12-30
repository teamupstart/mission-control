import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { tempDir } from "../../test/temp-root.mjs";

import { artifactsDir } from "../fixtures/artifacts.ts";
import { seedRepo, type DaemonHandle } from "../fixtures/daemon.ts";
import { writeGhCloneScript, type FakeGhCloneScript } from "../fixtures/fake-agents.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";
import { setupCards } from "../fixtures/voice-cards.ts";
import { offered } from "../fixtures/voice-form.ts";
import { beListener, sayAccepted } from "../fixtures/voice.ts";
import { VOICE_FORM_CLAIM_HEADER } from "../../src/shared/voice-form-targets.ts";

/**
 * Clone from Dispatch's Repo field, for an install that already has repositories: a GitHub name
 * typed or pasted there resolves through `gh` into a row under the field, the footer's buttons
 * become Clone and dispatch and Clone and add to backlog, and the task is filed only once the
 * clone is on disk, against the checkout it landed in. A clone that configures agents stops at its
 * done row first (G6).
 *
 * The daemon's `gh` is the fake in `fake-agents.ts`: `repo clone` performs a real `git clone` of a
 * fixture bare repository. Nothing here reaches GitHub, and no model runs.
 */

test.describe.configure({ timeout: 120_000 });
// The OS home sits outside Mission Control's state, as on a real machine, so the seeded workspace
// (the one indexed directory, holding demo-repo and second-repo) can be the clone folder.
test.use({ daemonEnv: { MC_E2E_HOME_OUTSIDE_STATE: "1" } });

const EVIDENCE = artifactsDir("clone-from-repo-field");
const ROOT = realpathSync(tempDir("mc-e2e-clone-from-repo-field-"));
const REPO_FIELD = "search repos or type a path…";
const TASK_FIELD = "What should this agent do?";
const GITHUB_NOTE = "That is a GitHub repository. Mission Control dispatches into a checkout on this machine.";

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/clone-from-repo-field/${name}.png`);
}

const bares = new Map<string, string>();

/** A bare repository for `gh repo clone` to copy; `configured` adds an AGENTS.md and a Claude hook. */
function makeBare(name: string, configured: boolean): string {
  const key = `${name}-${configured}`;
  const made = bares.get(key);
  if (made) return made;
  const work = join(ROOT, `${key}-work`);
  mkdirSync(work, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.com", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.com" };
  execFileSync("git", ["init", "-q", "-b", "main", work], { stdio: "pipe" });
  writeFileSync(join(work, "README.md"), `# ${name}\n`);
  if (configured) {
    mkdirSync(join(work, ".claude"), { recursive: true });
    writeFileSync(join(work, "AGENTS.md"), "Run the tests before you finish.\n");
    writeFileSync(
      join(work, ".claude", "settings.json"),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo ready" }] }] } }),
    );
  }
  execFileSync("git", ["-C", work, "add", "-A"], { stdio: "pipe" });
  execFileSync("git", ["-C", work, "commit", "-qm", "base"], { stdio: "pipe", env });
  const bare = join(ROOT, `${key}.git`);
  execFileSync("git", ["clone", "-q", "--bare", work, bare], { stdio: "pipe" });
  bares.set(key, bare);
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

interface TaskRow {
  id: string;
  title: string;
  intent: string;
  repoRoot: string;
  status: string;
  workflowId: string | null;
  dependencies: { type: string; taskId?: string }[];
}

async function tasksFor(daemon: DaemonHandle, intent: string): Promise<TaskRow[]> {
  return (await api<TaskRow[]>(daemon, "/api/tasks")).filter((task) => task.intent === intent);
}

/**
 * Cloning as it ships (on by default, so the flag is left alone; `flag: false` switches it off), `gh` scripted, the workspace saved as the clone folder,
 * and every task the dashboard posts recorded, so a spec can say none ever named a reference.
 */
async function start(
  page: Page,
  daemon: DaemonHandle,
  over: FakeGhCloneScript = {},
  { flag = true, configured = false }: { flag?: boolean; configured?: boolean } = {},
): Promise<{ folder: string; posted: string[] }> {
  if (!flag) await api(daemon, "/api/feature-flags", { kind: "flag", id: "repository-clone", enabled: false }, "PUT");
  writeGhCloneScript(daemon.home, {
    known: ["ada/widgets"],
    orgs: ["acme"],
    bare: makeBare("widgets", configured),
    ...over,
  });
  const folder = realpathSync(daemon.workspace);
  if (flag) await api(daemon, "/api/repos/clone/config", { directory: folder }, "PUT");
  const posted: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/tasks") return;
    const body = request.postDataJSON() as { repoRoot?: string } | null;
    posted.push(body?.repoRoot ?? "");
  });
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  return { folder, posted };
}

async function openDispatch(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  // The install has repositories, so the first-run card is not the clone surface here.
  await expect(dialog.getByText(/repos found - type to filter/)).toBeVisible();
  return dialog;
}

const row = (dialog: Locator): Locator => dialog.getByRole("group", { name: "Clone from GitHub" });

test("a typed owner/name resolves under the Repo field, and Clone and dispatch files the task against the clone in one action", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1280, height: 1400 });
  const { folder, posted } = await start(dashboard, daemon);
  const dialog = await openDispatch(dashboard);
  const intent = "Add a changelog entry for the clone preview.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);

  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  const clone = row(dialog);
  await expect(clone.getByText(/^ada\/widgets · public · 120 KB$/)).toBeVisible();
  const destination = join(folder, "widgets");
  await expect(clone.getByText(`Will be cloned to ${destination}.`, { exact: true })).toBeVisible();
  // Where it lands, with a change control, and the one repository's trust box, ticked for the owner.
  await expect(clone.getByText(folder, { exact: true })).toBeVisible();
  await expect(clone.getByRole("button", { name: "change", exact: true })).toBeVisible();
  await expect(clone.getByRole("checkbox", { name: "Trust this repository" })).toBeChecked();
  // The row replaces phase 1's note, and the footer says what pressing it does.
  await expect(dialog.getByText(GITHUB_NOTE)).toHaveCount(0);
  const go = dialog.getByRole("button", { name: "Clone and dispatch" });
  await expect(go).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Clone and add to backlog" })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toHaveCount(0);
  await expectContentClearsBorder(dialog);
  await shoot(dashboard, "01-resolved");

  await go.click();
  // The clone carries no agent configuration, so the dispatch follows it at once.
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => ({ repo: realpathSync(task.repoRoot), workflow: task.workflowId })))
    .toEqual([{ repo: realpathSync(destination), workflow: "builtin-workflow:no-mistakes-review" }]);
  expect(existsSync(join(destination, "README.md"))).toBe(true);
  // Nothing was ever posted naming the reference: one task, against the checkout.
  expect(posted).toEqual([destination]);
  // The clone was trusted as one repository (the box was ticked for the owner), which is why the
  // default ship dispatch was accepted rather than refused for Live delivery.
  const { jobs } = await api<{ jobs: { owner: string; name: string; state: string; trust: string; trusted: boolean }[] }>(daemon, "/api/repos/clones");
  expect(jobs.map(({ owner, name, state, trust, trusted }) => ({ owner, name, state, trust, trusted })))
    .toEqual([{ owner: "ada", name: "widgets", state: "done", trust: "repository", trusted: true }]);
});

test("a pasted GitHub URL resolves the same way, and Clone and add to backlog files a backlog task against the clone", async ({ dashboard, daemon }) => {
  const { folder, posted } = await start(dashboard, daemon);
  const dialog = await openDispatch(dashboard);
  const intent = "Shelve this until the clone is reviewed.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("https://github.com/ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  await shoot(dashboard, "02-pasted-url");

  await dialog.getByRole("button", { name: "Clone and add to backlog" }).click();
  await expect(dialog).toBeHidden();
  const destination = join(folder, "widgets");
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => ({ repo: realpathSync(task.repoRoot), status: task.status })))
    .toEqual([{ repo: realpathSync(destination), status: "backlog" }]);
  expect(posted).toEqual([destination]);
});

test("a clone that configures agents stops at its done row with the notice, and files the task only on Dispatch now", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1280, height: 1500 });
  const { folder, posted } = await start(dashboard, daemon, { clone: "progress" }, { configured: true });
  const dialog = await openDispatch(dashboard);
  const intent = "Read the hooks, then fix the flaky test.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();

  const destination = join(folder, "widgets");
  await expect(dialog.getByText(`Cloned to ${destination}.`, { exact: true })).toBeVisible();
  const notice = dialog.getByLabel("Agent configuration this repository carries");
  await expect(notice).toContainText("This repository configures agents");
  await expect(notice).toContainText(".claude/settings.json");
  await expect(notice).toContainText("defines hooks, which run shell commands");
  await expect(notice).toContainText(join(destination, "AGENTS.md"));
  await expect(dialog.getByText("It is now the Repo for this dispatch.")).toBeVisible();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(destination);
  // A pause, not a gate: the button is back to its own label, and nothing has been filed yet.
  const go = dialog.getByRole("button", { name: "Dispatch now" });
  await expect(go).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toHaveCount(0);
  expect(await tasksFor(daemon, intent)).toEqual([]);
  expect(posted).toEqual([]);
  await expectContentClearsBorder(dialog);
  await shoot(dashboard, "03-paused-at-done");

  await go.click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(destination)]);
  expect(posted).toEqual([destination]);
});

test("Guided dispatch accepts a resolved GitHub name at its Repo question, and the clone runs at the final submit", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1280, height: 1400 });
  const { folder, posted } = await start(dashboard, daemon);
  const dialog = await openDispatch(dashboard);
  await dialog.getByRole("switch", { name: "Guided" }).click();
  await expect(dialog.getByText("Which repo is this for?")).toBeVisible();
  const repo = dialog.getByPlaceholder(REPO_FIELD);
  await repo.fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  // ↵ answers the question as a picked repository would; nothing is cloned yet.
  await repo.press("Enter");
  await expect(dialog.getByText("What kind of run is this?")).toBeVisible();
  await expect(row(dialog).getByText(`Will be cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
  expect((await api<{ jobs: unknown[] }>(daemon, "/api/repos/clones")).jobs).toEqual([]);
  // The row is part of the Repo field: dimmed with it while another question stands.
  await expect(row(dialog)).toHaveCSS("opacity", "0.34");
  await shoot(dashboard, "08-guided");

  // Leave the pass, describe the task, and the final submit clones, then dispatches.
  await dashboard.keyboard.press("Escape");
  await expect(dialog.getByText("What kind of run is this?")).toHaveCount(0);
  await expect(row(dialog)).toHaveCSS("opacity", "1");
  const intent = "Guided: clone, then dispatch.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog).toBeHidden();
  const destination = join(folder, "widgets");
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(destination)]);
  expect(posted).toEqual([destination]);
});

test("a repository already on this machine is offered with Use it, never cloned again", async ({ dashboard, daemon }) => {
  // An indexed checkout whose origin is the GitHub repository being asked about, which is how the
  // daemon recognises it. It sits in the indexed workspace under the `<owner>-<name>` folder.
  const existing = seedRepo(daemon.workspace, "ada-widgets");
  execFileSync("git", ["-C", existing, "remote", "set-url", "origin", "https://github.com/ada/widgets.git"], { stdio: "pipe" });
  const { folder } = await start(dashboard, daemon);
  await expect.poll(async () => (await api<string[]>(daemon, "/api/repos?rescan=1")).map((path) => realpathSync(path)))
    .toContain(existing);
  const dialog = await openDispatch(dashboard);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  const clone = row(dialog);
  await expect(clone.getByText(`Already on this machine at ${existing}.`, { exact: true })).toBeVisible();
  await expect(clone.getByText(/Will be cloned to/)).toHaveCount(0);
  // Nothing to clone, so neither Clone button can go; Use it is the way on.
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toBeDisabled();
  await shoot(dashboard, "04-already-on-disk");

  await clone.getByRole("button", { name: "Use it" }).click();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(existing);
  await expect(row(dialog)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeVisible();
  expect(existsSync(join(folder, "widgets"))).toBe(false);
  expect((await api<{ jobs: unknown[] }>(daemon, "/api/repos/clones")).jobs).toEqual([]);
});

test("a checkout indexed under a folder name of its own is still recognised and offered with Use it, never cloned again", async ({ dashboard, daemon }) => {
  // Neither `widgets` nor `ada-widgets`: the operator keeps it under a name of their own.
  const existing = seedRepo(daemon.workspace, "my-project");
  execFileSync("git", ["-C", existing, "remote", "set-url", "origin", "https://github.com/ada/widgets.git"], { stdio: "pipe" });
  const { folder } = await start(dashboard, daemon);
  await expect.poll(async () => (await api<string[]>(daemon, "/api/repos?rescan=1")).map((path) => realpathSync(path)))
    .toContain(existing);
  const dialog = await openDispatch(dashboard);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  const clone = row(dialog);
  await expect(clone.getByText(`Already on this machine at ${existing}.`, { exact: true })).toBeVisible();
  await expect(clone.getByText(/Will be cloned to/)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toBeDisabled();
  await shoot(dashboard, "23-renamed-on-disk");

  await clone.getByRole("button", { name: "Use it" }).click();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(existing);
  await expect(row(dialog)).toHaveCount(0);
  expect(existsSync(join(folder, "widgets"))).toBe(false);
  expect((await api<{ jobs: unknown[] }>(daemon, "/api/repos/clones")).jobs).toEqual([]);
});

test("a destination taken by something else offers the owner-and-name folder, and the clone lands there", async ({ dashboard, daemon }) => {
  const { folder, posted } = await start(dashboard, daemon);
  const taken = join(folder, "widgets");
  mkdirSync(taken, { recursive: true });
  writeFileSync(join(taken, "keep.txt"), "mine");
  const dialog = await openDispatch(dashboard);
  const intent = "Ship it into the other folder.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  const clone = row(dialog);
  await expect(clone.getByText(/already holds something else, which is never overwritten/)).toBeVisible();
  const go = dialog.getByRole("button", { name: "Clone and dispatch" });
  await expect(go).toBeDisabled();
  const alternative = join(folder, "ada-widgets");
  await shoot(dashboard, "05-collision");

  await clone.getByRole("button", { name: `Clone into ${alternative} instead` }).click();
  await expect(clone.getByText(`Will be cloned to ${alternative}.`, { exact: true })).toBeVisible();
  await expect(go).toBeEnabled();
  await go.click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(alternative)]);
  expect(posted).toEqual([alternative]);
  expect(readFileSync(join(taken, "keep.txt"), "utf8")).toBe("mine");
  expect(existsSync(join(taken, "README.md"))).toBe(false);
});

test("closing the form mid-clone leaves the clone running; reopening shows its progress, then its done row, and dispatches nothing by itself", async ({ dashboard, daemon }) => {
  const hold = join(ROOT, `hold-${Date.now()}`);
  const { folder, posted } = await start(dashboard, daemon, { clone: "hold", holdFile: hold });
  let dialog = await openDispatch(dashboard);
  const intent = "Pick this up after the clone.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toBeVisible();
  // While it runs, nothing can be sent: the button says so.
  await expect(dialog.getByRole("button", { name: "Cloning…" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();

  dialog = await openDispatch(dashboard);
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue("ada/widgets");
  await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toBeVisible();
  await expect(dialog.getByText(/^Receiving objects [1-9]\d*%$/)).toBeVisible();
  await shoot(dashboard, "06-reopened-mid-clone");

  writeFileSync(hold, "go");
  const destination = join(folder, "widgets");
  await expect(dialog.getByText(`Cloned to ${destination}.`, { exact: true })).toBeVisible();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(destination);
  // The press that started it belonged to the form that was closed: this one waits for its own.
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
  expect(await tasksFor(daemon, intent)).toEqual([]);
  expect(posted).toEqual([]);
});

/** Clone and dispatch, then close the form while the clone is held, and let it finish while closed. */
async function cloneWhileClosed(dashboard: Page, daemon: DaemonHandle, hold: string, intent: string): Promise<void> {
  const dialog = await openDispatch(dashboard);
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  writeFileSync(hold, "go");
  await expect.poll(async () => (await api<{ jobs: { name: string; state: string }[] }>(daemon, "/api/repos/clones")).jobs
    .filter((job) => job.name === "widgets").map((job) => job.state)).toEqual(["done"]);
}

test("a clone that finished while the form was closed is picked up on reopen while it is still where it landed", async ({ dashboard, daemon }) => {
  const hold = join(ROOT, `hold-closed-done-${Date.now()}`);
  const { folder, posted } = await start(dashboard, daemon, { clone: "hold", holdFile: hold });
  const intent = "Pick up the clone that finished while the form was closed.";
  await cloneWhileClosed(dashboard, daemon, hold, intent);
  const destination = join(folder, "widgets");

  const dialog = await openDispatch(dashboard);
  await expect(dialog.getByText(`Cloned to ${destination}.`, { exact: true })).toBeVisible();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(destination);
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
  expect(posted).toEqual([]);
});

test("a finished clone whose checkout was replaced by another repository is not handed back on reopen: the name resolves afresh", async ({ dashboard, daemon }) => {
  const hold = join(ROOT, `hold-replaced-${Date.now()}`);
  const { folder, posted } = await start(dashboard, daemon, { clone: "hold", holdFile: hold });
  const intent = "Never dispatch into what replaced the clone.";
  await cloneWhileClosed(dashboard, daemon, hold, intent);
  const destination = join(folder, "widgets");

  // While the form is closed, the checkout is swapped for a different repository at the same path.
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", destination], { stdio: "pipe" });
  execFileSync("git", ["-C", destination, "remote", "add", "origin", "https://github.com/acme/other.git"], { stdio: "pipe" });

  const dialog = await openDispatch(dashboard);
  const field = dialog.getByPlaceholder(REPO_FIELD);
  // The draft still names ada/widgets; the old clone's destination is not put in the field.
  const clone = row(dialog);
  await expect(clone.getByText(/already holds something else, which is never overwritten/)).toBeVisible();
  await settle(dashboard);
  await expect(field).toHaveValue("ada/widgets");
  await expect(dialog.getByText(`Cloned to ${destination}.`, { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toBeDisabled();
  expect(posted).toEqual([]);
  expect(await tasksFor(daemon, intent)).toEqual([]);
  await shoot(dashboard, "24-reopen-replaced");
});

test("with cloning switched off, a GitHub name keeps the GitHub-name note and the footer is unchanged", async ({ dashboard, daemon }) => {
  await start(dashboard, daemon, {}, { flag: false });
  const dialog = await openDispatch(dashboard);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  await expect(dialog.getByText(GITHUB_NOTE)).toBeVisible();
  await expect(row(dialog)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeVisible();
  await shoot(dashboard, "07-flag-off");
});

test("a failed clone files nothing; the row's Retry clones only, and the task goes out on the next press", async ({ dashboard, daemon }) => {
  const { folder, posted } = await start(dashboard, daemon, { clone: "network" });
  const dialog = await openDispatch(dashboard);
  const intent = "Dispatch after a failed clone.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();

  // The failure is said on the row, the draft is untouched, and nothing was filed.
  await expect(row(dialog).getByText("Could not reach GitHub for ada/widgets. Check the connection and retry.")).toBeVisible();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue("ada/widgets");
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toBeEnabled();
  await expect(dialog).toBeVisible();
  expect(await tasksFor(daemon, intent)).toEqual([]);
  expect(posted).toEqual([]);
  await shoot(dashboard, "09-failed");

  // The network is back. Retry on the row clones and stops at its done row: the press that asked
  // for a dispatch belonged to the clone that failed, so this one waits for its own.
  const destination = join(folder, "widgets");
  writeGhCloneScript(daemon.home, { known: ["ada/widgets"], orgs: ["acme"], bare: makeBare("widgets", false) });
  await row(dialog).getByRole("button", { name: "Retry" }).click();
  await expect(dialog.getByText(`Cloned to ${destination}.`, { exact: true })).toBeVisible();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(destination);
  const go = dialog.getByRole("button", { name: "Dispatch now" });
  await expect(go).toBeEnabled();
  expect(await tasksFor(daemon, intent)).toEqual([]);
  expect(posted).toEqual([]);

  await go.click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(destination)]);
  expect(posted).toEqual([destination]);
});

test("a cancelled clone files nothing, and pressing Clone and dispatch again clones and dispatches", async ({ dashboard, daemon }) => {
  const hold = join(ROOT, `hold-cancel-${Date.now()}`);
  const { folder, posted } = await start(dashboard, daemon, { clone: "hold", holdFile: hold });
  const dialog = await openDispatch(dashboard);
  const intent = "Dispatch after a cancelled clone.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toBeVisible();

  await row(dialog).getByRole("button", { name: "Cancel clone" }).click();
  await expect(row(dialog).getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(row(dialog).getByText("Nothing was left behind.")).toBeVisible();
  const destination = join(folder, "widgets");
  expect(existsSync(destination)).toBe(false);
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue("ada/widgets");
  expect(await tasksFor(daemon, intent)).toEqual([]);
  expect(posted).toEqual([]);
  await shoot(dashboard, "10-cancelled");

  // The footer button starts the clone again in front of its operation, which then goes out.
  writeFileSync(hold, "go");
  const again = dialog.getByRole("button", { name: "Clone and dispatch" });
  await expect(again).toBeEnabled();
  await again.click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(destination)]);
  expect(posted).toEqual([destination]);
});

test("a late answer for an earlier name never replaces the row for the name now in the field, nor what is cloned", async ({ dashboard, daemon }) => {
  const heldWidgets = join(ROOT, `hold-view-widgets-${Date.now()}`);
  const { folder, posted } = await start(dashboard, daemon, { known: ["ada/widgets", "ada/gadgets"], viewHolds: { "ada/widgets": heldWidgets } });
  const dialog = await openDispatch(dashboard);
  const intent = "Dispatch into the name typed last.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  const field = dialog.getByPlaceholder(REPO_FIELD);
  const resolveFor = (slug: string) => (r: import("@playwright/test").Response): boolean =>
    r.url().endsWith("/api/repos/clone/resolve") && (r.request().postDataJSON() as { repository: string }).repository === slug;

  // The older lookup is asked first and answers last; the newer one answers at once.
  const widgetsAsked = dashboard.waitForRequest((r) => r.url().endsWith("/api/repos/clone/resolve") && r.postDataJSON().repository === "ada/widgets");
  const widgetsAnswered = dashboard.waitForResponse(resolveFor("ada/widgets"));
  await field.fill("ada/widgets");
  await widgetsAsked;
  await field.fill("ada/gadgets");
  await expect(row(dialog).getByText(/^ada\/gadgets · public/)).toBeVisible();

  writeFileSync(heldWidgets, "go");
  await (await widgetsAnswered).finished();
  await dashboard.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100)))));
  // The late answer for ada/widgets changed nothing on screen.
  await expect(row(dialog).getByText(/^ada\/gadgets · public/)).toBeVisible();
  await expect(row(dialog).getByText(/ada\/widgets/)).toHaveCount(0);
  await expect(row(dialog).getByText(`Will be cloned to ${join(folder, "gadgets")}.`, { exact: true })).toBeVisible();

  // And the clone and the task are the name in the field.
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog).toBeHidden();
  const destination = join(folder, "gadgets");
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(destination)]);
  expect(posted).toEqual([destination]);
  expect(existsSync(join(folder, "widgets"))).toBe(false);
});

/** A backlog task in demo-repo, made the way the daemon's own callers make one. */
function backlogTask(daemon: DaemonHandle, title: string): Promise<TaskRow> {
  return api<TaskRow>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title, intent: title, kind: "ship", agent: "claude", backlog: true, workflowId: null, enabled: false,
  });
}

test("editing a backlog task, Clone and save clones first and saves the task against the checkout", async ({ dashboard, daemon }) => {
  const { folder } = await start(dashboard, daemon);
  const task = await backlogTask(daemon, "Move this to the widgets repository");
  const patched: string[] = [];
  dashboard.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === `/api/tasks/${task.id}/update`) {
      patched.push((request.postDataJSON() as { repoRoot?: string } | null)?.repoRoot ?? "");
    }
  });
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.goto(`${daemon.baseURL}/`);
  await dashboard.locator(".bl-card", { hasText: task.title }).getByRole("button", { name: task.title, exact: true }).click();
  const editor = dashboard.getByRole("dialog", { name: "Edit a backlog task" });
  await expect(editor).toBeVisible();

  await editor.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  await expect(row(editor).getByText(/^ada\/widgets · public/)).toBeVisible();
  const save = editor.getByRole("button", { name: "Clone and save" });
  await expect(save).toBeEnabled();
  await shoot(dashboard, "11-clone-and-save");
  await save.click();
  await expect(editor).toBeHidden();

  const destination = join(folder, "widgets");
  await expect.poll(async () => (await api<TaskRow[]>(daemon, "/api/tasks")).filter((row) => row.id === task.id).map((row) => ({ repo: realpathSync(row.repoRoot), status: row.status })))
    .toEqual([{ repo: realpathSync(destination), status: "backlog" }]);
  // One save, naming the checkout: never the reference.
  expect(patched).toEqual([destination]);
});

test("with a dependency still open, Clone and schedule after dependencies clones first and files the task waiting on it", async ({ dashboard, daemon }) => {
  const { folder, posted } = await start(dashboard, daemon);
  const parent = await backlogTask(daemon, "Widgets groundwork first");
  const dialog = await openDispatch(dashboard);
  const intent = "Build on the widgets groundwork.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  await dialog.getByRole("button", { name: "Backlog details" }).click();
  const add = dialog.getByRole("combobox", { name: "Add dependency" });
  let value = "";
  await expect.poll(async () => {
    value = await add.evaluate((element, title) =>
      [...(element as HTMLSelectElement).options].find((option) => option.textContent?.includes(title))?.value ?? "", parent.title);
    return value;
  }).not.toBe("");
  await add.selectOption(value);

  const schedule = dialog.getByRole("button", { name: "Clone and schedule after dependencies" });
  await expect(schedule).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toHaveCount(0);
  await schedule.click();
  await expect(dialog).toBeHidden();

  const destination = join(folder, "widgets");
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => ({
    repo: realpathSync(task.repoRoot),
    status: task.status,
    waitsOn: task.dependencies.map((dependency) => dependency.taskId ?? null),
  }))).toEqual([{ repo: realpathSync(destination), status: "backlog", waitsOn: [parent.id] }]);
  expect(posted).toEqual([destination]);
});

test("an Ensemble's Review launch clones first, reviews the plan against the checkout, and Launch sends that plan", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1440, height: 1200 });
  const { folder } = await start(dashboard, daemon);
  const reviewed: string[] = [];
  const launched: string[] = [];
  dashboard.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "POST") return;
    const repoRoot = (request.postDataJSON() as { repoRoot?: string } | null)?.repoRoot ?? "";
    if (path === "/api/ensembles/preview") reviewed.push(repoRoot);
    if (path === "/api/ensembles") launched.push(repoRoot);
  });
  await dashboard.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: "Ensemble" }).click();
  await dialog.getByPlaceholder(TASK_FIELD).fill("Ensemble: improve the widgets README.");
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  const destination = join(folder, "widgets");
  await expect(row(dialog).getByText(`Will be cloned to ${destination}.`, { exact: true })).toBeVisible();
  await expect(dialog.getByText(GITHUB_NOTE)).toHaveCount(0);
  const go = dialog.getByRole("button", { name: "Clone and review launch" });
  await expect(go).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Review launch", exact: true })).toHaveCount(0);
  await shoot(dashboard, "13-ensemble-resolved");

  await go.click();
  // The clone landed, the plan was reviewed against it, and the launch waits for its own press.
  await expect(dialog.getByText("Reviewed ✓")).toBeVisible();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(destination);
  const launch = dialog.getByRole("button", { name: /^Launch \d+ agents$/ });
  await expect(launch).toBeEnabled();
  expect(reviewed).toEqual([destination]);
  expect(launched).toEqual([]);
  await shoot(dashboard, "14-ensemble-reviewed");

  await launch.click();
  await expect(dialog).toBeHidden();
  expect(launched).toEqual([destination]);
});

test("a clone Mission Control refuses to start says why under the row, files nothing, and the next press goes through", async ({ dashboard, daemon }) => {
  const { folder, posted } = await start(dashboard, daemon);
  const dialog = await openDispatch(dashboard);
  const intent = "Dispatch after a refused start.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  const isStart = (url: URL): boolean => url.pathname === "/api/repos/clone";
  await dashboard.route(isStart, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "The clone folder is busy (test refusal).", code: "directory" }) })
    : route.fallback());
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();

  await expect(row(dialog).getByRole("alert").filter({ hasText: "The clone folder is busy (test refusal)." })).toBeVisible();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue("ada/widgets");
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toBeEnabled();
  expect((await api<{ jobs: unknown[] }>(daemon, "/api/repos/clones")).jobs).toEqual([]);
  expect(await tasksFor(daemon, intent)).toEqual([]);
  expect(posted).toEqual([]);
  await shoot(dashboard, "15-start-refused");

  await dashboard.unroute(isStart);
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog).toBeHidden();
  const destination = join(folder, "widgets");
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(destination)]);
  expect(posted).toEqual([destination]);
});

/** Wait until a clone job for `owner/name` is done in the daemon. */
async function cloneDone(daemon: DaemonHandle, reference: string): Promise<void> {
  await expect.poll(async () => (await api<{ jobs: { owner: string; name: string; state: string }[] }>(daemon, "/api/repos/clones")).jobs
    .filter((job) => `${job.owner}/${job.name}` === reference).map((job) => job.state)).toEqual(["done"]);
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 300)))));
}

test("changing the Repo field while a clone is starting lets go of it: the clone lands, but neither fills the field nor files the task", async ({ dashboard, daemon }) => {
  const { folder, posted } = await start(dashboard, daemon, { known: ["ada/widgets", "ada/gadgets"] });
  const dialog = await openDispatch(dashboard);
  const intent = "The name was changed while the clone started.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  const field = dialog.getByPlaceholder(REPO_FIELD);
  await field.fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();

  // The start request reaches the daemon, and its answer is held back until the field has moved on.
  let release!: () => void;
  const released = new Promise<void>((done) => { release = done; });
  const isStart = (url: URL): boolean => url.pathname === "/api/repos/clone";
  await dashboard.route(isStart, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    await released;
    await route.fulfill({ response });
  });
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog.getByRole("button", { name: "Cloning…" })).toBeDisabled();
  await field.fill("ada/gadgets");
  await expect(row(dialog).getByText(/^ada\/gadgets · public/)).toBeVisible();
  // The hardest order: the clone has already finished by the time its start is answered, so the
  // jobs list says done in the same moment the form first hears of the job.
  await cloneDone(daemon, "ada/widgets");
  release();
  await settle(dashboard);

  // The widgets clone landed (and is listed in Setup), but the form is about gadgets now.
  expect(existsSync(join(folder, "widgets", "README.md"))).toBe(true);
  await expect(field).toHaveValue("ada/gadgets");
  await expect(row(dialog).getByText(`Will be cloned to ${join(folder, "gadgets")}.`, { exact: true })).toBeVisible();
  await expect(row(dialog).getByText(/Cloned to/)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toBeEnabled();
  expect(await tasksFor(daemon, intent)).toEqual([]);
  expect(posted).toEqual([]);
  await dashboard.unroute(isStart);
});

test("changing the Repo field away and back while a clone is starting still lets go of that press: nothing is filed until a new one", async ({ dashboard, daemon }) => {
  const { folder, posted } = await start(dashboard, daemon, { known: ["ada/widgets", "ada/gadgets"] });
  const dialog = await openDispatch(dashboard);
  const intent = "The name went away and came back while the clone started.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  const field = dialog.getByPlaceholder(REPO_FIELD);
  await field.fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();

  let release!: () => void;
  const released = new Promise<void>((done) => { release = done; });
  const isStart = (url: URL): boolean => url.pathname === "/api/repos/clone";
  let startsSent = 0;
  await dashboard.route(isStart, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    startsSent += 1;
    const response = await route.fetch();
    if (startsSent === 1) await released;
    await route.fulfill({ response });
  });
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog.getByRole("button", { name: "Cloning…" })).toBeDisabled();
  // Away to another repository, and back to the same name, before the start is answered.
  await field.fill("ada/gadgets");
  await expect(row(dialog).getByText(/^ada\/gadgets · public/)).toBeVisible();
  await field.fill("ada/widgets");
  await expect(field).toHaveValue("ada/widgets");
  // The clone has already finished when its start is answered: the order that would hand it back
  // and send its operation at once if the press were still kept.
  await cloneDone(daemon, "ada/widgets");
  release();
  await settle(dashboard);
  await dashboard.evaluate(() => new Promise<void>((done) => setTimeout(done, 700)));

  // The press was let go: the form is open, the field still holds the name, and nothing was filed.
  await expect(dialog).toBeVisible();
  await expect(field).toHaveValue("ada/widgets");
  expect(posted).toEqual([]);
  expect(await tasksFor(daemon, intent)).toEqual([]);
  await shoot(dashboard, "22-field-away-and-back");

  // A new press is the confirmation: the checkout that landed is used, and the task goes out.
  const destination = join(folder, "widgets");
  await expect(row(dialog).getByText(`Already on this machine at ${destination}.`, { exact: true }).or(
    row(dialog).getByText(`Will be cloned to ${destination}.`, { exact: true }))).toBeVisible();
  expect(startsSent).toBe(1);
  await dashboard.unroute(isStart);
});

test("changing the Repo field while a clone is running lets go of it: the clone finishes, but neither fills the field nor files the task", async ({ dashboard, daemon }) => {
  const hold = join(ROOT, `hold-moved-${Date.now()}`);
  const { folder, posted } = await start(dashboard, daemon, { known: ["ada/widgets", "ada/gadgets"], clone: "hold", holdFile: hold });
  const dialog = await openDispatch(dashboard);
  const intent = "The name was changed while the clone ran.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  const field = dialog.getByPlaceholder(REPO_FIELD);
  await field.fill("ada/widgets");
  await expect(row(dialog).getByText(/^ada\/widgets · public/)).toBeVisible();
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toBeVisible();

  await field.fill("ada/gadgets");
  await expect(row(dialog).getByText(/^ada\/gadgets · public/)).toBeVisible();
  await expect(dialog.getByRole("progressbar", { name: "Clone progress for ada/widgets" })).toHaveCount(0);
  await shoot(dashboard, "16-field-moved-mid-clone");
  writeFileSync(hold, "go");
  await cloneDone(daemon, "ada/widgets");
  await settle(dashboard);

  expect(existsSync(join(folder, "widgets", "README.md"))).toBe(true);
  await expect(field).toHaveValue("ada/gadgets");
  await expect(row(dialog).getByText(`Will be cloned to ${join(folder, "gadgets")}.`, { exact: true })).toBeVisible();
  await expect(row(dialog).getByText(/Cloned to/)).toHaveCount(0);
  expect(await tasksFor(daemon, intent)).toEqual([]);
  expect(posted).toEqual([]);
});

test("the row's change control saves another clone folder (a refused one says why and stays open), and the clone and task land there", async ({ dashboard, daemon }) => {
  const { folder, posted } = await start(dashboard, daemon);
  const dialog = await openDispatch(dashboard);
  const intent = "Dispatch into the team folder.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  const clone = row(dialog);
  await expect(clone.getByText(`Will be cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
  await clone.getByRole("button", { name: "change", exact: true }).click();
  const input = clone.getByLabel("Clone folder");
  await expect(input).toHaveValue(folder);
  // While the folder is being chosen, nothing may be sent.
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toBeDisabled();

  // The environment manages the index, so a folder outside it is refused, with the daemon's sentence,
  // and the editor stays open with what was typed, to correct it.
  const outside = join(ROOT, `outside-the-index-${Date.now()}`);
  await input.fill(outside);
  await clone.getByRole("button", { name: "Save folder" }).click();
  await expect(clone.getByRole("alert")).toContainText("is not inside the indexed directories, which MISSION_WORKSPACE_DIRS sets");
  await expect(input).toHaveValue(outside);
  await expect(clone.getByRole("button", { name: "Save folder" })).toBeEnabled();
  expect((await api<{ directory: string }>(daemon, "/api/repos/clone/config")).directory).toBe(folder);
  await shoot(dashboard, "17-folder-refused");

  // A folder inside the indexed workspace is saved, and the row is asked about it again.
  const team = join(folder, "team");
  await input.fill(team);
  await clone.getByRole("button", { name: "Save folder" }).click();
  await expect(input).toHaveCount(0);
  await expect(clone.getByText(team, { exact: true })).toBeVisible();
  const destination = join(team, "widgets");
  await expect(clone.getByText(`Will be cloned to ${destination}.`, { exact: true })).toBeVisible();
  expect(await api<{ directory: string; source: string }>(daemon, "/api/repos/clone/config")).toMatchObject({ directory: team, source: "saved" });

  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(destination)]);
  expect(posted).toEqual([destination]);
  expect(existsSync(join(destination, "README.md"))).toBe(true);
  expect(existsSync(join(folder, "widgets"))).toBe(false);
});

test("with the trust box unticked, the clone is granted nothing, and the default Live dispatch is refused rather than filed", async ({ dashboard, daemon }) => {
  const { folder, posted } = await start(dashboard, daemon);
  const dialog = await openDispatch(dashboard);
  const intent = "Dispatch into an untrusted clone.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  const box = row(dialog).getByRole("checkbox", { name: "Trust this repository" });
  await expect(box).toBeChecked();
  await box.uncheck();
  await expect(box).not.toBeChecked();
  const starts: { trust?: string }[] = [];
  dashboard.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/repos/clone") starts.push(request.postDataJSON() as { trust?: string });
  });
  await dialog.getByRole("button", { name: "Clone and dispatch" }).click();

  // The clone landed and asked for no trust, so it holds none of the three grants.
  const destination = join(folder, "widgets");
  await expect.poll(async () => (await api<{ jobs: { name: string; state: string; trust: string; trusted: boolean }[] }>(daemon, "/api/repos/clones")).jobs
    .map(({ name, state, trust, trusted }) => ({ name, state, trust, trusted })))
    .toEqual([{ name: "widgets", state: "done", trust: "none", trusted: false }]);
  expect(starts.map((body) => body.trust)).toEqual(["none"]);
  const allowlisted = async (path: string): Promise<boolean> =>
    (await api<{ repoAllowlist: string[] }>(daemon, path)).repoAllowlist.some((entry) => realpathSync(entry) === realpathSync(destination) || destination.startsWith(`${entry}/`));
  expect(await allowlisted("/api/workflows/config")).toBe(false);
  expect(await allowlisted("/api/foreman/config")).toBe(false);
  expect(await allowlisted("/api/inspector/config")).toBe(false);

  // The dispatch went out against the checkout and the daemon refused its Live delivery, as for
  // any untrusted repository: the refusal and its trust door are in the form, and nothing is filed.
  await expect(dialog.getByText("This workflow uses Live delivery, which is not granted for this repository.")).toBeVisible();
  await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue(destination);
  expect(posted).toEqual([destination]);
  expect(await tasksFor(daemon, intent)).toEqual([]);
  await shoot(dashboard, "18-untrusted-refused");
});

test("a clone folder that cannot be read says so with Retry, holds every button, and Retry lets the row resolve and dispatch", async ({ dashboard, daemon }) => {
  const isConfig = (url: URL): boolean => url.pathname === "/api/repos/clone/config";
  const unreadable = (route: import("@playwright/test").Route): Promise<void> => route.request().method() === "GET"
    ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "clone folder unreadable (test)" }) })
    : route.fallback();
  // Before the page loads, so the window's first read of the clone folder is the one that fails.
  await dashboard.route(isConfig, unreadable);
  const { folder, posted } = await start(dashboard, daemon);
  const starts: unknown[] = [];
  const resolves: unknown[] = [];
  dashboard.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/repos/clone") starts.push(request.postDataJSON());
    if (path === "/api/repos/clone/resolve") resolves.push(request.postDataJSON());
  });
  const dialog = await openDispatch(dashboard);
  const intent = "Dispatch once the clone folder can be read.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
  const clone = row(dialog);
  await expect(clone.getByRole("alert")).toContainText("Could not read the clone folder");
  await expect(clone.getByRole("alert")).toContainText("clone folder unreadable (test)");
  // Where it would land is not known, so it is not asked about and nothing can be sent.
  await expect(dialog.getByRole("button", { name: "Clone and dispatch" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Clone and add to backlog" })).toBeDisabled();
  await dashboard.evaluate(() => new Promise<void>((done) => setTimeout(done, 500)));
  expect(resolves).toEqual([]);
  expect(starts).toEqual([]);
  expect(posted).toEqual([]);
  expect(await tasksFor(daemon, intent)).toEqual([]);
  await shoot(dashboard, "20-folder-unreadable");

  await dashboard.unroute(isConfig, unreadable);
  await clone.getByRole("button", { name: "Retry" }).click();
  await expect(clone.getByRole("alert")).toHaveCount(0);
  const destination = join(folder, "widgets");
  await expect(clone.getByText(`Will be cloned to ${destination}.`, { exact: true })).toBeVisible();
  const go = dialog.getByRole("button", { name: "Clone and dispatch" });
  await expect(go).toBeEnabled();
  await go.click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(destination)]);
  expect(posted).toEqual([destination]);
});

test("a name gh cannot find is refused under the field with Retry, files nothing, and Retry resolves it once it can be read", async ({ dashboard, daemon }) => {
  // ada/private is not readable by the signed-in account yet.
  const { folder, posted } = await start(dashboard, daemon, { known: ["ada/widgets"] });
  const starts: unknown[] = [];
  dashboard.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/repos/clone") starts.push(request.postDataJSON());
  });
  const dialog = await openDispatch(dashboard);
  const intent = "Dispatch once gh can read the repository.";
  await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
  await dialog.getByPlaceholder(REPO_FIELD).fill("ada/private");
  const clone = row(dialog);
  await expect(clone.getByRole("alert")).toBeVisible();
  // The daemon's sentence, then the next step for a name gh cannot find.
  await expect(clone.getByText("Check the spelling and that the signed-in account can read it, then retry.")).toBeVisible();
  await expect(clone.getByText(/Will be cloned to/)).toHaveCount(0);
  const go = dialog.getByRole("button", { name: "Clone and dispatch" });
  await expect(go).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Clone and add to backlog" })).toBeDisabled();
  // Neither the button nor the keyboard sends the reference.
  await dialog.getByPlaceholder(TASK_FIELD).press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
  await dashboard.evaluate(() => new Promise<void>((done) => setTimeout(done, 500)));
  await expect(dialog).toBeVisible();
  expect(starts).toEqual([]);
  expect(posted).toEqual([]);
  expect(await tasksFor(daemon, intent)).toEqual([]);
  await shoot(dashboard, "21-resolve-refused");

  // Access granted; Retry asks gh again and the row resolves.
  writeGhCloneScript(daemon.home, { known: ["ada/widgets", "ada/private"], orgs: ["acme"], bare: makeBare("widgets", false) });
  await clone.getByRole("button", { name: "Retry" }).click();
  const destination = join(folder, "private");
  await expect(clone.getByText(/^ada\/private · public/)).toBeVisible();
  await expect(clone.getByText(`Will be cloned to ${destination}.`, { exact: true })).toBeVisible();
  await expect(go).toBeEnabled();
  await go.click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
    .toEqual([realpathSync(destination)]);
  expect(posted).toEqual([destination]);
  expect(starts).toHaveLength(1);
});

test.describe("by voice", () => {
  test.beforeEach(async ({ dashboard, daemon }) => {
    await setupCards(dashboard, daemon);
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-form-fill", enabled: true }, "PUT");
  });

  test("a spoken send cannot dispatch a GitHub name still to clone: nothing is cloned or filed, and the form's own button still clones and dispatches", async ({ dashboard, daemon }) => {
    const { folder, posted } = await start(dashboard, daemon);
    const ready = offered(dashboard);
    const listener = await beListener(daemon);
    try {
      await ready;
      const starts: unknown[] = [];
      const claimed: (string | undefined)[] = [];
      dashboard.on("request", (request) => {
        if (request.method() !== "POST") return;
        const path = new URL(request.url()).pathname;
        if (path === "/api/repos/clone") starts.push(request.postDataJSON());
        if (path === "/api/tasks") claimed.push(request.headers()[VOICE_FORM_CLAIM_HEADER]);
      });
      const intent = "Fix the widgets login timeout";
      await sayAccepted(daemon, "Dispatch submission fixture " + intent);
      const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
      await expect(dialog.getByRole("status", { name: "Voice form fill" })).toContainText("Voice fill active");
      await expect(dialog.getByPlaceholder(TASK_FIELD)).toHaveValue(intent);
      await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
      await expect(row(dialog).getByText(`Will be cloned to ${join(folder, "widgets")}.`, { exact: true })).toBeVisible();
      const go = dialog.getByRole("button", { name: "Clone and dispatch" });
      await expect(go).toBeEnabled();

      // The spoken send is refused: its claim would be over the draft with the name in it, which the
      // daemon must never receive, and the clone is the form's to run.
      await sayAccepted(daemon, "send it");
      await expect(dialog.getByRole("status", { name: "Dispatch voice submission" })).toContainText("could not be verified");
      await dashboard.evaluate(() => new Promise<void>((done) => setTimeout(done, 500)));
      await expect(dialog).toBeVisible();
      await expect(dialog.getByPlaceholder(REPO_FIELD)).toHaveValue("ada/widgets");
      expect(starts).toEqual([]);
      expect(posted).toEqual([]);
      expect((await api<{ jobs: unknown[] }>(daemon, "/api/repos/clones")).jobs).toEqual([]);
      expect(await tasksFor(daemon, intent)).toEqual([]);
      await shoot(dashboard, "19-voice-refused");

      // Pressing the button is still the way: it clones, then dispatches the checkout, unclaimed.
      await expect(go).toBeEnabled();
      await go.click();
      await expect(dialog).toBeHidden();
      const destination = join(folder, "widgets");
      await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
        .toEqual([realpathSync(destination)]);
      expect(posted).toEqual([destination]);
      expect(claimed).toEqual([undefined]);
      expect(starts).toHaveLength(1);
    } finally {
      listener.stop();
    }
  });
});

test.describe("on a first run, with nothing indexed", () => {
  test.use({ daemonEnv: { MC_E2E_USE_REPO_INDEX_DEFAULTS: "1" } });

  test("the Repo field clones and dispatches in one action beside the first-run card", async ({ dashboard, daemon }) => {
    await dashboard.setViewportSize({ width: 1280, height: 1500 });
    writeGhCloneScript(daemon.home, { known: ["ada/widgets"], orgs: ["acme"], bare: makeBare("widgets", false) });
    const empty = join(ROOT, `first-run-empty-${Date.now()}`);
    mkdirSync(empty, { recursive: true });
    const { revision } = await api<{ revision: number }>(daemon, "/api/repo-index");
    await api(daemon, "/api/repo-index", { revision, directories: [{ path: empty }] }, "PUT");
    // A folder of the operator's own: this fixture's suggestion sits inside the state directory.
    const folder = join(ROOT, `first-run-clones-${Date.now()}`);
    await api(daemon, "/api/repos/clone/config", { directory: folder }, "PUT");
    const posted: string[] = [];
    dashboard.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/tasks") {
        posted.push((request.postDataJSON() as { repoRoot?: string } | null)?.repoRoot ?? "");
      }
    });
    await dashboard.reload();
    await waitForDashboardReady(dashboard);
    await dashboard.getByRole("button", { name: "Dispatch", exact: true }).click();
    const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Clone your first repository" })).toBeVisible();

    const intent = "First run: clone from the Repo field.";
    await dialog.getByPlaceholder(TASK_FIELD).fill(intent);
    await dialog.getByPlaceholder(REPO_FIELD).fill("ada/widgets");
    const destination = join(folder, "widgets");
    await expect(row(dialog).getByText(`Will be cloned to ${destination}.`, { exact: true })).toBeVisible();
    await expect(dialog.getByText(GITHUB_NOTE)).toHaveCount(0);
    // The row is the Repo field's own: directly under the field, ahead of the first-run card.
    const rowTop = (await row(dialog).boundingBox())?.y ?? Number.POSITIVE_INFINITY;
    const cardTop = (await dialog.getByRole("region", { name: "Clone your first repository" }).boundingBox())?.y ?? 0;
    expect(rowTop).toBeLessThan(cardTop);
    const go = dialog.getByRole("button", { name: "Clone and dispatch" });
    await expect(go).toBeEnabled();
    await expectContentClearsBorder(dialog);
    await shoot(dashboard, "12-first-run");

    await go.click();
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await tasksFor(daemon, intent)).map((task) => realpathSync(task.repoRoot)))
      .toEqual([realpathSync(destination)]);
    expect(posted).toEqual([destination]);
  });
});
