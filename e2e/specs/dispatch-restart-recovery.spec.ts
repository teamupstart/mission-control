import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";

const TITLE = "Retry the dispatch after restart";
const LIVE_FAILURE_TITLE = "Retry the dispatch after git fetch recovers";
const STILL_CLONING_TITLE = "Retry the dispatch once the clone finishes";
const RECOVERY =
  "Dispatch was interrupted before a worktree or agent was created. It is back in the backlog and safe to launch again.";
const EVIDENCE = artifactsDir("dispatch-restart-recovery");

async function captureRecovery(page: Page): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.locator("main.board").screenshot({
    path: join(EVIDENCE, "restart-recovery-backlog.png"),
  });
  console.log("OBSERVED the interrupted dispatch visible in Backlog with its retry explanation and launch control");
  console.log(
    "CAPTURED e2e/.artifacts/dispatch-restart-recovery/restart-recovery-backlog.png",
  );
}

async function captureLiveFailure(page: Page): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: viewport?.width ?? 1280, height: 900 });
  try {
    await page.locator("main.board").screenshot({
      path: join(EVIDENCE, "git-preflight-recovery-backlog.png"),
    });
  } finally {
    if (viewport) await page.setViewportSize(viewport);
  }
  console.log("OBSERVED the failed git preflight visible in Backlog with its error and launch control");
  console.log(
    "CAPTURED e2e/.artifacts/dispatch-restart-recovery/git-preflight-recovery-backlog.png",
  );
}

async function captureRefRaceRecovery(page: Page): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.locator("main.board").screenshot({
    path: join(EVIDENCE, "git-ref-race-retried.png"),
  });
  console.log("OBSERVED the task running after Mission Control retried a stale-ref fetch race");
  console.log("CAPTURED e2e/.artifacts/dispatch-restart-recovery/git-ref-race-retried.png");
}

async function captureStillCloning(page: Page): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  // Tall enough for the whole card: the notice is several lines of a narrow column.
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: viewport?.width ?? 1280, height: 900 });
  try {
    await page.locator("main.board").screenshot({
      path: join(EVIDENCE, "still-cloning-backlog-card.png"),
    });
  } finally {
    if (viewport) await page.setViewportSize(viewport);
  }
  console.log("OBSERVED the dispatch into a clone with no refs yet back in Backlog, naming the clone");
  console.log("CAPTURED e2e/.artifacts/dispatch-restart-recovery/still-cloning-backlog-card.png");
}

async function seedBacklogTask(
  daemon: DaemonHandle,
  title = TITLE,
  repoRoot = daemon.repo,
): Promise<string> {
  const response = await fetch(`${daemon.baseURL}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      repoRoot,
      title,
      intent: "Make this launch safe to retry when it stops before provisioning.",
      kind: "ship",
      agent: "claude",
      workflowId: null,
      backlog: true,
    }),
  });
  expect(response.ok, `task seed answered ${response.status}`).toBe(true);
  const task = (await response.json()) as { id?: string };
  expect(task.id).toBeTruthy();
  return task.id!;
}

async function taskState(
  daemon: DaemonHandle,
  id: string,
): Promise<{ status: string; error: string | null } | null> {
  const response = await fetch(`${daemon.baseURL}/api/tasks`);
  expect(response.ok, `/api/tasks answered ${response.status}`).toBe(true);
  const tasks = (await response.json()) as Array<{
    id: string;
    status: string;
    error: string | null;
  }>;
  return tasks.find((task) => task.id === id) ?? null;
}

async function useBoardLayout(page: Page, daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "board" }),
  });
  expect(response.ok, `Board layout update answered ${response.status}`).toBe(true);
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible();
}

test("a pre-provision dispatch interrupted by restart stays visible and retries", async ({
  dashboard,
  daemon,
}) => {
  const taskId = await seedBacklogTask(daemon);

  // Arrange the exact durable boundary from the incident while the daemon is down: the
  // dispatch was accepted, but no worktree or launch resource was ever recorded. Restart
  // recovery itself remains real, as do the dashboard snapshot, retry route and fake launch.
  await daemon.crash();
  withDaemonDb(daemon, (db) => {
    db.prepare(
      `UPDATE tasks
         SET status = 'dispatching',
             worktree_path = NULL,
             branch = 'harness/stale-restart-metadata',
             provider = NULL,
             base_sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
             home_name = NULL,
             terminal_resource_id = NULL,
             session_id = NULL,
             error = NULL,
             dispatched_at = ?
       WHERE id = ?`,
    ).run(Date.now(), taskId);
  });
  await daemon.restart();

  await expect
    .poll(async () => {
      const task = await taskState(daemon, taskId);
      return task ? { status: task.status, error: task.error } : null;
    })
    .toEqual({ status: "backlog", error: RECOVERY });
  await useBoardLayout(dashboard, daemon);

  const card = dashboard.locator(".bl-card", { hasText: TITLE });
  await expect(card).toBeVisible();
  await expect(card.getByRole("status")).toHaveText(RECOVERY);
  const retry = card.getByRole("button", { name: "launch new agent" });
  await expect(retry).toBeEnabled();
  await captureRecovery(dashboard);
  await retry.click();

  await expect(dashboard.getByRole("button", { name: `Open ${TITLE}`, exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await expect.poll(async () => (await taskState(daemon, taskId))?.status ?? null).toBe(
    "running",
  );
});

test("a live git preflight failure returns to Backlog with its error and retries there", async ({
  dashboard,
  daemon,
}) => {
  const taskId = await seedBacklogTask(daemon, LIVE_FAILURE_TITLE);
  await useBoardLayout(dashboard, daemon);

  // The configured value, not `get-url`'s: that applies the fixture's `insteadOf` rewrite.
  const originalOrigin = execFileSync(
    "git",
    ["-C", daemon.repo, "config", "--get", "remote.origin.url"],
    { encoding: "utf8" },
  ).trim();
  execFileSync(
    "git",
    ["-C", daemon.repo, "remote", "set-url", "origin", join(daemon.home, "missing-origin")],
    { stdio: "pipe" },
  );

  const card = dashboard.locator(".bl-card", { hasText: LIVE_FAILURE_TITLE });
  const retry = card.getByRole("button", { name: "launch new agent" });
  try {
    await expect(card).toBeVisible();
    await retry.click();

    await expect.poll(async () => (await taskState(daemon, taskId))?.status ?? null).toBe(
      "backlog",
    );
    await expect(card).toBeVisible();
    await expect(card.getByRole("status")).toContainText("could not freeze");
    await expect(card.getByRole("status")).toContainText("git fetch origin failed");
    await expect(card.getByText("next up", { exact: true })).toHaveCount(0);
    await expect(retry).toBeVisible();
    await expect(retry).toBeEnabled();
    await captureLiveFailure(dashboard);
  } finally {
    execFileSync(
      "git",
      ["-C", daemon.repo, "remote", "set-url", "origin", originalOrigin],
      { stdio: "pipe" },
    );
  }

  await retry.click();
  await expect(
    dashboard.getByRole("button", { name: `Open ${LIVE_FAILURE_TITLE}`, exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => (await taskState(daemon, taskId))?.status ?? null).toBe(
    "running",
  );
});

test("a dispatch into a clone that is still downloading says so and retries once it lands", async ({
  dashboard,
  daemon,
}) => {
  // The incident: a large `git clone --bare` had written its config and `origin` but no
  // refs yet. Dispatch started a second full-history fetch beside it, was killed at the
  // fetch limit, and the card read "git fetch origin failed: exit 1". This is that state
  // exactly - a bare repository with an origin and nothing else - reached from the card.
  const origin = execFileSync("git", ["-C", daemon.repo, "remote", "get-url", "origin"], {
    encoding: "utf8",
  }).trim();
  const cloning = join(daemon.home, "still-cloning.git");
  execFileSync("git", ["init", "-q", "--bare", cloning], { stdio: "pipe" });
  execFileSync("git", ["-C", cloning, "remote", "add", "origin", origin], { stdio: "pipe" });

  const taskId = await seedBacklogTask(daemon, STILL_CLONING_TITLE, cloning);
  await useBoardLayout(dashboard, daemon);

  const card = dashboard.locator(".bl-card", { hasText: STILL_CLONING_TITLE });
  const retry = card.getByRole("button", { name: "launch new agent" });
  await expect(card).toBeVisible();
  await retry.click();

  await expect.poll(async () => (await taskState(daemon, taskId))?.status ?? null).toBe(
    "backlog",
  );
  const notice = card.getByRole("status");
  await expect(notice).toContainText("this repository has no commits yet");
  await expect(notice).toContainText("If a clone into it is still running, let it finish");
  await expect(notice).toContainText("nothing was provisioned, so this can be retried");
  await expect(notice).not.toContainText("exit 1");
  // The reason opens with the repository's absolute path, one unbroken word far wider than
  // a Backlog card. It wraps inside the card rather than running out across its border.
  expect(
    await card.evaluate((el) => el.scrollWidth - el.clientWidth),
    "the launch error should not overflow its card",
  ).toBe(0);
  await expect(retry).toBeEnabled();
  // Refused before fetching: the dispatch downloaded nothing into the clone's object store.
  expect(execFileSync("git", ["-C", cloning, "for-each-ref"], { encoding: "utf8" })).toBe("");
  await captureStillCloning(dashboard);

  // The clone finishes: its branches arrive, as `clone --bare` writes them.
  execFileSync("git", ["-C", cloning, "fetch", "-q", "origin", "+refs/heads/*:refs/heads/*"], {
    stdio: "pipe",
  });

  await retry.click();
  await expect(
    dashboard.getByRole("button", { name: `Open ${STILL_CLONING_TITLE}`, exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => (await taskState(daemon, taskId))?.status ?? null).toBe(
    "running",
  );
});

test("a moving default exhausts three attempts and the same Backlog card can launch again", async ({
  dashboard,
  daemon,
}) => {
  const title = "Start once the default branch settles";
  const taskId = await seedBacklogTask(daemon, title);
  await useBoardLayout(dashboard, daemon);

  // Advance the fixture's bare origin after serving each Git request. The next
  // advertisement is always newer than the successful fetch, without a timer.
  const uploadPack = join(daemon.home, "moving-default");
  writeFileSync(uploadPack, `#!/bin/sh
set -eu
git upload-pack "$1"
cd "$1"
next=$(git -c user.name=e2e -c user.email=e2e@example.com commit-tree 'HEAD^{tree}' -p HEAD -m advance)
git update-ref HEAD "$next"
`, { mode: 0o755 });
  const config = (...args: string[]) => execFileSync("git", ["-C", daemon.repo, "config", ...args]);
  config("remote.origin.uploadpack", `'${uploadPack.replaceAll("'", "'\\''")}'`);
  const card = dashboard.locator(".bl-card", { hasText: title });
  const launch = card.getByRole("button", { name: "launch new agent" });
  try {
    await launch.click();
    await expect(card.getByRole("status")).toContainText("the remote moved during the observation on all 3 attempts");
    await expect(card.getByRole("status")).toContainText("nothing was provisioned, so this can be retried");
    await expect(launch).toBeEnabled();
    expect((await taskState(daemon, taskId))?.status).toBe("backlog");
    if (process.env.MC_E2E_EVIDENCE) {
      mkdirSync(EVIDENCE, { recursive: true });
      await card.screenshot({ path: join(EVIDENCE, "moving-default.png") });
    }
  } finally {
    config("--unset", "remote.origin.uploadpack");
  }
  await launch.click();
  await expect.poll(async () => (await taskState(daemon, taskId))?.status, { timeout: 60_000 }).toBe("running");
  await expect(dashboard.getByRole("button", { name: `Open ${title}`, exact: true })).toBeVisible();
});

test.describe("transient Git ref contention", () => {
  test.use({ daemonEnv: { MC_E2E_GIT_FETCH_REF_RACE: "1" } });

  test("a stale-ref fetch race is retried without returning the task to Backlog", async ({
    dashboard,
    daemon,
  }) => {
    const title = "Start after a concurrent fetch";
    const taskId = await seedBacklogTask(daemon, title);
    await useBoardLayout(dashboard, daemon);
    daemon.failNextGitFetchWithRefRace();

    const card = dashboard.locator(".bl-card", { hasText: title });
    await card.getByRole("button", { name: "launch new agent" }).click();

    await expect(
      dashboard.getByRole("button", { name: `Open ${title}`, exact: true }),
    ).toBeVisible({ timeout: 60_000 });
    await expect.poll(async () => (await taskState(daemon, taskId))?.status ?? null).toBe(
      "running",
    );
    // Running alone would also be the outcome of a race that never fired, or of one an
    // earlier `ls-remote` used up before the dispatch fetched.
    const calls = daemon.gitFetchRefRaceCalls();
    const met = calls.findIndex((call) => call.consumed);
    expect(calls[met]?.caller ?? "the race was never met", "a fetch met the race").toMatch(/\sfetch origin\b/);
    expect(
      calls.slice(met + 1).some((call) => /\sfetch origin\b/.test(call.caller)),
      "the fetch that met the race was retried",
    ).toBe(true);
    await captureRefRaceRecovery(dashboard);
  });
});
