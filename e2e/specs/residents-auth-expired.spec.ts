import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";

/**
 * Issue #1865: with an expired Claude Code login, a resident dispatch failed at `launch` with
 * "this resident's Claude Code session did not configure its MCP server <name>", and restored
 * resident sessions failed to resume with the same error. The real cause, an expired login, was
 * only in log lines from a different dispatch.
 *
 * These drive the built daemon with the fake `claude`, which answers `claude auth status --json`
 * with a login past its time limit while the spec's `claude-login-expired` marker exists. No model
 * tokens are spent.
 */

const EVIDENCE = artifactsDir("residents-auth-expired");
const LOGIN_EXPIRED = /cannot authenticate to Claude: Claude Code's login reached its time limit at \S+ and cannot be renewed\. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs/;

async function capture(target: Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.page().mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/residents-auth-expired/${name}.png`);
}

function expireLogin(daemon: DaemonHandle): void {
  mkdirSync(daemon.recordDir, { recursive: true });
  writeFileSync(join(daemon.recordDir, "claude-login-expired"), "");
}

function renewLogin(daemon: DaemonHandle): void {
  rmSync(join(daemon.recordDir, "claude-login-expired"), { force: true });
}

async function request<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(daemon.baseURL + path, body === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<T>;
}

type Run = { id: string; loop_state: string; launch_state: string; ended_at: number | null; session_id: string | null };

function latestRun(daemon: DaemonHandle): Run | undefined {
  return withDaemonDb(daemon, (db) => db.prepare("SELECT * FROM resident_runs ORDER BY rowid DESC LIMIT 1").get() as Run | undefined);
}

/** A pinned resident with Mission Control's server only, the set its MCP check must confirm. */
async function createProfile(daemon: DaemonHandle, name: string): Promise<ResidentProfile> {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas");
  return request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name },
    persona: { personaId: personas.find((p) => p.name === "Code Risk Reviewer")!.id },
    workspace: { defaultRepoRoot: daemon.repo },
    loop: { enabled: true, delaySeconds: 3600, minDelaySeconds: 60, maxDelaySeconds: 3600 },
  } });
}

/** Launch a run of `profile`; a launch the daemon refused answers 409 with the run's error. */
async function launch(daemon: DaemonHandle, profile: ResidentProfile, attempt: string): Promise<{ status: number; error: string | null; launchError: string | null }> {
  const response = await fetch(`${daemon.baseURL}/api/residents/profiles/${profile.id}/launch`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ repoRoot: daemon.repo, requestId: `launch-${attempt}` }),
  });
  const body = (await response.json()) as { error?: string; run?: { launchError?: string | null } };
  return { status: response.status, error: body.error ?? null, launchError: body.run?.launchError ?? null };
}

test("a resident dispatched with an expired Claude login does not start, and says to sign in again rather than blaming an MCP server", async ({
  dashboard: page,
  daemon,
}) => {
  const profile = await createProfile(daemon, "Expired Login Resident");
  expireLogin(daemon);
  const refused = await launch(daemon, profile, "expired");
  // The run records the login error and its remedy as its launch error - the issue's task error.
  expect(refused.status).toBe(409);
  expect(refused.launchError).toMatch(new RegExp(`^this resident's Claude Code session ${LOGIN_EXPIRED.source}$`));
  expect(refused.error).toBe(refused.launchError);
  console.log(`DISPATCH OUTCOME status=${refused.status} launchError=${refused.launchError}`);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  const didNotStart = page.getByRole("button", { name: /1\s*did not start/ });
  await expect(didNotStart).toBeVisible({ timeout: 60_000 });
  await didNotStart.click();
  const failure = page.getByRole("list", { name: "Did not start" }).getByRole("listitem").filter({ hasText: "Expired Login Resident" });
  await expect(failure).toContainText(LOGIN_EXPIRED);
  await expect(failure).not.toContainText("MCP server");
  await capture(failure, "01-dispatch-refused-login-expired");

  // The refusal came before a Claude session was started for the resident.
  expect(daemon.readLog()).not.toMatch(/did not configure its MCP server/);

  // Signed in again: the next launch starts, and its start answers the failure.
  renewLogin(daemon);
  expect((await launch(daemon, profile, "renewed")).status).toBe(200);
  await expect.poll(() => latestRun(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");
  await expect(page.getByRole("button", { name: /did not start/ })).toHaveCount(0, { timeout: 30_000 });
});

test("a resident session restored after its Claude login expired is refused with the login error and remedy", async ({
  dashboard: page,
  daemon,
}) => {
  const profile = await createProfile(daemon, "Restored Resident");
  expect((await launch(daemon, profile, "healthy")).status).toBe(200);
  await expect.poll(() => latestRun(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");

  // The login lapses while the daemon is down; the restart resumes the resident's SDK session.
  await daemon.shutdown();
  expireLogin(daemon);
  await daemon.restart();

  await expect.poll(() => daemon.readLog().match(/\[sdk\] could not resume (\S+): (.*)/)?.[2] ?? null, { timeout: 60_000 })
    .toMatch(new RegExp(`^this resident's Claude Code session ${LOGIN_EXPIRED.source}`));
  const resumeLine = daemon.readLog().split("\n").find((line) => line.includes("[sdk] could not resume")) ?? "";
  expect(resumeLine).not.toContain("MCP server");
  console.log(`RESUME OUTCOME ${resumeLine}`);

  // The session the daemon could not resume is marked failed rather than left to look live.
  const sessionId = resumeLine.match(/could not resume (\S+):/)?.[1];
  expect(sessionId).toBeTruthy();
  const status = withDaemonDb(daemon, (db) => (db.prepare("SELECT status FROM sdk_sessions WHERE id = ?").get(sessionId) as { status: string } | undefined)?.status);
  expect(status).toBe("failed");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("button", { name: "Residents - 0 live", exact: true })).toBeVisible({ timeout: 60_000 });
});
