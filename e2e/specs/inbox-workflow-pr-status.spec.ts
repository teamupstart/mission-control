import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { configureFixtureGitHubOrigin, writeGhPullRequests } from "../fixtures/fake-agents.ts";
import { api, seedRoundLimitedRun } from "../fixtures/round-limited-run.ts";

// The Inspector stays off, so no review round runs: each verdict here is written to its ledger.
test.use({ legacyInbox: false, daemonEnv: { MISSION_PR_POLL_MS: "1000" } });

const URL = "https://github.com/owner/repo/pull/41";

async function capture(page: Page, name: string, target: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  await page.mouse.move(page.viewportSize()!.width - 1, page.viewportSize()!.height - 1);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await target.screenshot({ path: artifactsDir("inbox-workflow-pr-status") + name + ".png" });
}

/** The daemon re-reads rows it did not write when the Inspector's config is saved. */
async function writeReview(daemon: DaemonHandle, write: Parameters<typeof withDaemonDb>[1]): Promise<void> {
  withDaemonDb(daemon, write);
  const { mode } = await api<{ mode: string }>(daemon, "/api/inspector/config");
  await api(daemon, "/api/inspector/config", { mode }, "PUT");
}

test("a workflow card shows its pull request, CI and GitHub Inspector status", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  const { runId, sessionId } = await seedRoundLimitedRun(page, daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-cards", enabled: true }, "PUT");
  await api(daemon, `/api/workflow-runs/${runId}/set-persona-directive`, {
    nodeId: "reviewer", requestId: "publish-card", feedback: "E2E_DIRECTIVE_PASS_VERDICT",
  });
  await page.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = page.getByRole("region", { name: "Workflow run: E2E workflow fixes" });
  const status = card.getByRole("group", { name: "Pull request status" });
  const inspector = status.getByRole("link", { name: /GitHub Inspector: / });

  await expect(status).toHaveText("No pull request yet");
  await expect(status.getByRole("link")).toHaveCount(0);
  await capture(page, "no-pull-request", card);

  // Publish: the hook the harness fires, and the pull request `gh` then reports.
  const session = (await api<Session[]>(daemon, "/api/sessions")).find(item => item.id === sessionId)!;
  const git = (...args: string[]) => execFileSync("git", ["-C", session.cwd, ...args], { encoding: "utf8" }).trim();
  const pr = {
    cwd: session.cwd, number: 41, url: URL, createdAt: new Date().toISOString(), mergedAt: null as string | null,
    headRefName: git("branch", "--show-current"), headRefOid: git("rev-parse", "HEAD"), headRepository: "owner/repo",
  };
  const report = (state: "OPEN" | "CLOSED" | "MERGED", ...checks: Array<[name: string, conclusion: string]>) =>
    writeGhPullRequests(daemon.home, [{ ...pr, state, mergedAt: state === "MERGED" ? new Date().toISOString() : null,
      statusCheckRollup: checks.map(([name, conclusion]) => ({
      __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion,
    })) }]);
  configureFixtureGitHubOrigin(daemon.repo, session.cwd, "owner/repo");
  report("OPEN", ["build", ""]);
  await api(daemon, "/api/inspector/config", { mode: "live" }, "PUT");
  const hook = await page.request.post(`${daemon.baseURL}/hooks/Stop`, {
    headers: { "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
    data: { agent: session.agent, sessionId: session.agentSessionId ?? session.id, cwd: session.cwd,
      prCreated: true, prUrl: URL },
  });
  expect(hook.ok()).toBe(true);

  const link = status.getByRole("link", { name: "#41 · Open" });
  await expect(link).toHaveAttribute("href", URL);
  await expect(status.getByText("CI running")).toBeVisible();
  await expect(inspector).toHaveAccessibleName(/^Queued\. GitHub Inspector: .*adopted for review, not looked at yet/);
  await expect(inspector).toContainText("Queued");
  await capture(page, "checks-running", card);

  report("OPEN", ["build", "FAILURE"], ["lint", "SUCCESS"]);
  const alarm = status.getByRole("button", { name: "CI failing · 1 check. 1 CI check reported failure - view check results" });
  await expect(alarm).toHaveText("CI failing · 1 check");
  await writeReview(daemon, db => {
    db.prepare(`UPDATE inspector_prs SET round = 2, last_reviewed_at = ?, review_posture = 'live',
      head_sha = ?, observed_head_sha = ?, observed_state = 'OPEN' WHERE state = 'open'`)
      .run(Date.now(), pr.headRefOid, pr.headRefOid);
    const { key } = db.prepare("SELECT key FROM inspector_prs WHERE state = 'open'").get() as { key: string };
    db.prepare(`INSERT INTO inspector_comments (id, pr_key, fingerprint, path, line, title, body, severity,
      round, status, replies, created_at, updated_at)
      VALUES ('finding-1', ?, 'fp-1', 'src/example.ts', 1, 'A finding', 'Body', 'blocker', 2, 'open', 0, ?, ?)`)
      .run(key, Date.now(), Date.now());
  });
  await expect(inspector).toContainText("1 finding");
  await expect(inspector).toHaveClass(/insp-findings/);
  await capture(page, "checks-failing-findings", card);
  await alarm.click();
  const results = page.getByRole("dialog", { name: "Pull request checks" });
  await expect(results).toContainText("build: FAILURE");
  await results.getByRole("button", { name: "Close" }).click();
  await expect(results).toBeHidden();

  report("OPEN", ["build", "SUCCESS"], ["lint", "SUCCESS"]);
  await expect(status.getByText("CI passing")).toBeVisible();
  await expect(alarm).toHaveCount(0);
  await writeReview(daemon, db => {
    db.prepare("UPDATE inspector_comments SET status = 'resolved'").run();
    db.prepare("UPDATE inspector_prs SET clean_review_head_sha = head_sha WHERE state = 'open'").run();
  });
  await expect(inspector).toContainText("Clean");
  await expect(inspector).toHaveClass(/insp-clean/);
  await capture(page, "checks-passing-clean", card);

  report("CLOSED", ["build", "SUCCESS"]);
  await expect(status.getByRole("link", { name: "#41 · Closed" })).toHaveClass(/pr-closed/);
  await expect(status.getByText("CI passing")).toHaveCount(0);
  await capture(page, "closed", card);

  report("MERGED", ["build", "SUCCESS"]);
  await expect(status.getByRole("link", { name: "#41 · Merged" })).toHaveClass(/pr-merged/);
  await expect(status.getByText("CI passing")).toHaveCount(0);
  await capture(page, "merged", card);
});
