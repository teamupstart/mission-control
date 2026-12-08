import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import type { Task } from "../../src/shared/types.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Settings → Models with Gemini as an offline provider, behind the `gemini-integration` flag.
 *
 * One continuous story, because each step's claim depends on the state the last one left:
 *
 * 1. Flag off: no Gemini option on any provider row and no Gemini transport group.
 * 2. Flag on in another window: both appear on the open Models page without a reload.
 * 3. A per-job Gemini provider, the app-wide provider and the transport persist across a load.
 * 4. A background title call really runs on Gemini: the untitled task's card takes the fake
 *    CLI's answer, and the fake recorded the headless one-shot shape with every tool off.
 * 5. Flag off again: the transport group goes, the row says why it is inheriting, the daemon
 *    resolves away from Gemini, and the stored choices are all still there.
 *
 * NO MODEL TOKENS. `gemini` is `e2e/fixtures/fake-gemini.mjs`, located through
 * `MISSION_GEMINI_BIN`, and `GEMINI_CLI_HOME` is the fixture's disposable home.
 */

const EVIDENCE = artifactsDir("settings-models-gemini");

const geminiFlagToggle = (window: Page) =>
  window.getByRole("button", { name: /^Gemini CLI and SDK:/ });

async function shoot(page: Page, name: string, into: string | Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  const target = typeof into === "string" ? page.locator(`[data-anchor="${into}"]`) : into;
  await target.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/settings-models-gemini/${name}.png`);
}

async function openModels(page: Page, baseURL: string): Promise<void> {
  await page.goto(`${baseURL}/#/settings/models`);
  await expect(page.getByRole("combobox", { name: "Task title provider" })).toBeEnabled();
}

async function llmConfig(daemon: DaemonHandle): Promise<{
  runner: string;
  runners: Record<string, string>;
  models: Record<string, string>;
  geminiTransport: string;
}> {
  return (await (await fetch(`${daemon.baseURL}/api/llm/config`)).json()) as never;
}

async function llmStatus(daemon: DaemonHandle): Promise<{
  runner: { id: string; unknown: string | null };
  jobRunners: Record<string, { id: string; unknown: string | null }>;
  geminiTransport: string;
  runners: Array<{ id: string; available?: boolean }>;
}> {
  return (await (await fetch(`${daemon.baseURL}/api/llm/status`)).json()) as never;
}

interface GeminiInvocation {
  argv: string[];
  cwd: string;
  prompt?: string;
  systemSettings?: { tools?: { core?: unknown[]; exclude?: string[] } } | null;
  headless?: string | null;
}

/** Every headless one-shot the fake CLI answered, oldest first. */
function headlessRuns(daemon: DaemonHandle): GeminiInvocation[] {
  const dir = join(daemon.recordDir, "gemini");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as GeminiInvocation)
    .filter((run) => run.argv.includes("-p"));
}

test("Gemini is an offline provider in Settings > Models only while its preview flag is on", async ({
  dashboard: page,
  context,
  daemon,
}) => {
  test.setTimeout(90_000);
  await openModels(page, daemon.baseURL);
  let navigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations++;
  });

  // 1. Off: the picker does not offer it, the transport group is not drawn, and the daemon
  //    reports it unavailable.
  const titleProvider = page.getByRole("combobox", { name: "Task title provider" });
  const appWide = page.getByRole("combobox", { name: "Default provider" });
  await expect(appWide).toBeEnabled();
  await expect(titleProvider.getByRole("option", { name: "Gemini" })).toHaveCount(0);
  await expect(appWide.getByRole("option", { name: "Gemini" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Gemini transport" })).toHaveCount(0);
  expect((await llmStatus(daemon)).runners.find((r) => r.id === "gemini")?.available).toBe(false);

  // 2. On, from a second window: the open Models page gains both without a reload.
  const flags = await context.newPage();
  await flags.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await geminiFlagToggle(flags).click();
  await expect(geminiFlagToggle(flags)).toHaveAccessibleName("Gemini CLI and SDK: on");

  await expect(titleProvider.getByRole("option", { name: "Gemini" })).toHaveCount(1);
  await expect(appWide.getByRole("option", { name: "Gemini" })).toHaveCount(1);
  const transport = page.getByRole("combobox", { name: "Gemini transport" });
  await expect(transport).toBeVisible();
  await expect(transport.getByRole("option").first()).toHaveText("Default - Gemini CLI (headless)");
  await expect(page.getByText("Running as: Gemini CLI (headless)")).toBeVisible();
  expect(navigations, "Models updated live without navigating").toBe(0);

  // 3. Per-job and app-wide selections, and the transport, persist across a fresh load.
  await titleProvider.selectOption("gemini");
  await expect.poll(async () => (await llmConfig(daemon)).runners["task-title"]).toBe("gemini");
  await transport.selectOption("headless");
  await expect.poll(async () => (await llmConfig(daemon)).geminiTransport).toBe("headless");
  await appWide.selectOption("gemini");
  await expect.poll(async () => (await llmConfig(daemon)).runner).toBe("gemini");
  await expect(page.getByText("Running as: Gemini", { exact: true })).toBeVisible();

  await openModels(page, daemon.baseURL);
  await expect(page.getByRole("combobox", { name: "Task title provider" })).toHaveValue("gemini");
  await expect(page.getByRole("combobox", { name: "Default provider" })).toHaveValue("gemini");
  await expect(page.getByRole("combobox", { name: "Gemini transport" })).toHaveValue("headless");
  await expect(
    page.getByRole("combobox", { name: "Goal provider" }).getByRole("option").first(),
  ).toHaveText("Inherit - Gemini");
  await shoot(page, "00-default-provider-gemini", page.getByRole("combobox", { name: "Default provider" }));
  const on = await llmStatus(daemon);
  expect(on.runner).toMatchObject({ id: "gemini", unknown: null });
  expect(on.jobRunners["task-title"]).toMatchObject({ id: "gemini", unknown: null });
  await shoot(page, "01-gemini-on", "models/gemini-transport");

  // 4. A background title call runs on the fake Gemini CLI, and its answer reaches the card.
  const before = headlessRuns(daemon).length;
  const seeded = await fetch(`${daemon.baseURL}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      repoRoot: daemon.repo,
      intent: "we should look at the flaky worktree cleanup when reset runs twice",
      backlog: true,
    }),
  });
  expect(seeded.ok).toBe(true);
  const task = (await seeded.json()) as Task;
  await expect
    .poll(
      async () =>
        ((await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[])
          .find((row) => row.id === task.id)?.title,
      { timeout: 30_000 },
    )
    .toBe("Gemini Named This Task");

  const runs = headlessRuns(daemon).slice(before);
  const titleRun = runs.find((run) => run.prompt?.includes("You name coding tasks"));
  expect(titleRun, "the title call reached the gemini CLI").toBeTruthy();
  expect(titleRun!.argv).toEqual(expect.arrayContaining(["-p", "--output-format", "json", "--extensions", "none"]));
  expect(titleRun!.headless).toBe("1");
  expect(basename(titleRun!.cwd)).toBe("mission-control-gemini-headless");
  expect(titleRun!.systemSettings?.tools?.core, "every built-in tool is off").toEqual([]);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByText("Gemini Named This Task").first()).toBeVisible();

  // 5. Off again: Gemini stops resolving, the page says why, and nothing stored is erased.
  await geminiFlagToggle(flags).click();
  await expect(geminiFlagToggle(flags)).toHaveAccessibleName("Gemini CLI and SDK: off");

  await openModels(page, daemon.baseURL);
  await expect(page.getByRole("combobox", { name: "Gemini transport" })).toHaveCount(0);
  // The page re-read the daemon on the flip: an inheriting row now names what it really runs
  // on, rather than the Gemini answer it had while the flag was on.
  await expect(
    page.getByRole("combobox", { name: "Goal provider" }).getByRole("option").first(),
  ).toHaveText("Inherit - Claude Code");
  // The saved app-wide choice is still selected, and says what runs in its place.
  await expect(page.getByRole("combobox", { name: "Default provider" })).toHaveValue("gemini");
  await expect(
    page.getByText('"gemini" is turned off by its preview feature flag, so every Inherit row is running on Claude Code instead.'),
  ).toBeVisible();
  // The row that saved Gemini keeps showing that choice, but its model list is the provider
  // it really runs on: no Gemini catalog warnings are left on the jobs table.
  const jobs = page.locator('[data-anchor="models/jobs"]');
  await expect(jobs.getByText("Retry Gemini CLI models")).toHaveCount(0);
  await expect(
    page.getByText('"gemini" is turned off by its preview feature flag, so this row is inheriting instead.').first(),
  ).toBeVisible();
  const off = await llmStatus(daemon);
  expect(off.runner).toMatchObject({ id: "claude", unknown: "gemini" });
  expect(off.jobRunners["task-title"].id).not.toBe("gemini");
  expect(off.runners.find((r) => r.id === "gemini")?.available).toBe(false);
  const stored = await llmConfig(daemon);
  expect(stored.runner).toBe("gemini");
  expect(stored.runners["task-title"]).toBe("gemini");
  expect(stored.geminiTransport).toBe("headless");
  await shoot(page, "02-gemini-off", "models/jobs");

  // 6. Picking a model on that row offers the provider it really runs on, and saves the pick
  // WITH that provider: a model-only write would leave a Gemini row holding a Claude model.
  const titleModel = page.getByRole("combobox", { name: "Task title model" });
  await expect(titleModel.getByRole("option", { name: /gemini/i })).toHaveCount(0);
  const written = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/llm/config" && response.request().method() === "PUT",
  );
  await titleModel.selectOption("claude-opus-5");
  await written;
  await expect.poll(async () => {
    const config = await llmConfig(daemon);
    return [config.runners["task-title"], config.models["task-title"]];
  }).toEqual(["claude", "claude-opus-5"]);
  await expect(page.getByRole("combobox", { name: "Task title provider" })).toHaveValue("claude");
  // The app-wide preference, which nobody edited, is still Gemini.
  expect((await llmConfig(daemon)).runner).toBe("gemini");
});
