import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EnsembleRunDetail } from "../../src/shared/ensemble.ts";
import { parseBestOfNComparison } from "../../src/shared/ensemble-strategies/best-of-n.ts";
import type { Session } from "../../src/shared/types.ts";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { ENSEMBLE_LIVE_REVIEW_FLAG_ID } from "../../src/shared/feature-flag-registry.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

// Keep the automatic evidence sweep from collecting the image before the explicit retry.
test.use({ daemonEnv: { MISSION_WORKFLOW_SWEEP_MS: "600000" } });

test("After the winner requires fresh launch review, starts Live on confirmation and offers restaging", async ({
  dashboard: page, daemon,
}) => {
  const capture = async (name: string) => {
    if (!process.env.MC_E2E_EVIDENCE) return;
    const dir = artifactsDir("ensemble-live-review");
    mkdirSync(dir, { recursive: true });
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(dir, name + ".png") });
  };
  const put = async (path: string, data: object) => {
    const response = await page.request.put(daemon.baseURL + path, { data });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await put("/api/foreman/config", { enabled: true });
  await put("/api/workflows/config", { liveEnabled: true, repoAllowlist: [] });
  // Keep pull-request-writing off so this ensemble winner review does not require a staged PR draft.
  await put("/api/feature-flags", { kind: "flag", id: "pull-request-writing", enabled: false });
  // On by default: start from an operator's explicit off, then switch it on below.
  await put("/api/feature-flags", { kind: "flag", id: ENSEMBLE_LIVE_REVIEW_FLAG_ID, enabled: false });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByRole("radio", { name: "Ensemble" }).click();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("Improve the README. E2E_WINNER_LIVE_REVIEW");
  await dialog.getByPlaceholder("summarized from the task if left blank").fill("Review the winning patch");
  await dialog.getByRole("button", { name: "Remove candidate 3" }).click();
  const picker = dialog.getByRole("combobox", { name: /After the winner/ });
  const option = picker.getByRole("option", { name: /^General Review \(v\d+\)/ });
  await picker.selectOption({ label: await option.innerText() });
  await expect(dialog.getByText(/Enable Live review for ensemble winners/, { exact: false }).last()).toBeVisible();
  const setLiveReview = (enabled: boolean) =>
    put("/api/feature-flags", { kind: "flag", id: ENSEMBLE_LIVE_REVIEW_FLAG_ID, enabled });
  await setLiveReview(true);
  await expect(dialog.getByText(/workflow starts automatically/)).toBeVisible();
  await dialog.getByRole("button", { name: "Review launch" }).click();
  await expect(dialog.getByText(/Grant Workflows act for this repository/).first()).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Launch 2 agents" })).toHaveCount(0);
  await put("/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo] });
  await dialog.getByRole("button", { name: "Review launch" }).click();
  await expect(dialog.getByText("foreman_complete · live")).toBeVisible();
  await expectContentClearsBorder(dialog);
  const launch = dialog.getByRole("button", { name: "Launch 2 agents" });
  await expect(launch).toBeEnabled();
  await setLiveReview(false);
  await expect(launch).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Review launch" })).toBeVisible();
  await setLiveReview(true);
  await expect(dialog.getByText(/workflow starts automatically/)).toBeVisible();
  await expect(launch).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Review launch" })).toBeEnabled();
  await capture("review-again");
  await dialog.getByRole("button", { name: "Review launch" }).click();
  await expect(launch).toBeEnabled();
  const create = page.waitForResponse(r => r.url().endsWith("/api/ensembles") && r.request().method() === "POST");
  await launch.click();
  const { run } = await (await create).json() as EnsembleRunDetail;
  const url = daemon.baseURL + "/api/ensembles/" + run.id;
  const detail = async () => (await (await page.request.get(url)).json()) as EnsembleRunDetail;
  await expect.poll(async () => (await detail()).members.filter(m => m.status === "active").length,
    { timeout: 60_000 }).toBe(2);
  const active = await detail();
  for (const member of active.members) {
    const attempt = active.attempts.find(a => a.memberId === member.id)!;
    writeFileSync(join(attempt.worktreePath!, "winner.txt"), member.id);
    writeFileSync(join(attempt.worktreePath!, ".gitignore"), "\nwinner-outcome.png\n", { flag: "a" });
    const response = await page.request.post(url + "/members/" + member.id + "/submit", {
      data: { result: { summary: "Candidate " + member.ordinal, checks: [], testEvidence: null } },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
  // #2 is the comparison rank, which can differ from the member's ordinal.
  const choice = page.getByRole("radio", { name: /^#2 / });
  await choice.check();
  const before = await detail();
  const comparison = parseBestOfNComparison(before.evaluations.find(e => e.status === "succeeded")?.result?.body);
  const second = comparison?.scorecards.find(card => card.rank === 2);
  if (!second) throw new Error("Missing second-ranked submission");
  expect(second.artifactId).not.toBe(comparison!.recommendedArtifactId);
  const artifact = before.artifacts.find(a => a.id === second.artifactId)!;
  const chosen = before.members.find(m => m.selectedAttemptId === artifact.attemptId)!;
  await expect(choice).toHaveAccessibleName(new RegExp(`^#2 Candidate ${chosen.ordinal}\\b`));
  const snapshot = (artifact.locator as { snapshotSha: string }).snapshotSha;
  expect(snapshot).toMatch(/^[0-9a-f]{40}$/);
  await page.getByLabel(/Rationale \(required/).fill("The second patch is easier to maintain.");
  const confirm = page.getByRole("button", { name: "Confirm winner" });
  await expect(confirm).toBeDisabled();
  expect(before.run.workflowHandoff?.bindingId).toBeNull();
  await page.getByRole("checkbox", { name: /other worktrees will be reaped/ }).check();
  await confirm.click();
  const outcome = page.getByRole("region", { name: "Outcome" });
  const open = outcome.getByRole("button", { name: "Open workflow run" });
  await expect.poll(async () => {
    const current = (await detail()).run;
    return current.workflowHandoff?.error ?? current.status;
  }, { timeout: 30_000 }).toBe("completed");
  await expect(open).toBeVisible();
  const winner = await detail();
  const handoff = winner.run.workflowHandoff!;
  const selected = winner.run.outcome;
  if (selected?.kind !== "selected") throw new Error("No selected winner");
  expect(selected.memberIds).toEqual([chosen.id]);
  expect(selected.artifactIds).toEqual([artifact.id]);
  await expect(outcome).toContainText(`Selected member #${chosen.ordinal}.`);
  expect(handoff.expectedHeadSha).toBe(snapshot);
  const taskId = selected.materializedTaskId ?? chosen.taskId;
  const sessions = await (await page.request.get(daemon.baseURL + "/api/sessions")).json() as Session[];
  const session = sessions.find(s => s.task?.id === taskId);
  if (!session?.cwd) throw new Error("No checkout on the winning session");
  expect(readFileSync(join(session.cwd, "winner.txt"), "utf8")).toBe(chosen.id);
  expect(winner.run.status).toBe("completed");
  await expect(outcome).toContainText("General Review v" + handoff.workflowVersion);
  await expect(outcome).toContainText("Foreman complete · Live");
  await expect(outcome).toContainText("Submitted");
  const review = await (await page.request.get(daemon.baseURL + "/api/workflow-runs/" + handoff.runId)).json() as WorkflowRunDetail;
  expect(review.binding).toMatchObject({
    sessionId: session.id, workflowVersionId: run.workflowHandoff!.workflowVersionId,
    triggerMode: "foreman_complete", deliveryMode: "live",
  });
  expect(review.contextState).toBe("captured");
  expect(review.run.triggerSource).toBe("ensemble");
  expect(review.submissions).toHaveLength(1);
  expect(review.submissions[0]).toMatchObject({
    id: handoff.submissionId, round: 1, context: { evidence: { headOid: snapshot, workingTreeDirty: false } },
  });
  await open.scrollIntoViewIfNeeded();
  await capture("winner");
  const outcomeImage = await outcome.screenshot();
  await open.click();
  const header = page.locator("header.wf-run-head");
  await expect(header).toContainText("General Review");
  await expect(header).toContainText(/Live · round 1/i);
  await expect(header).toContainText("Started by Ensemble");
  await capture("workflow");

  // Register an ignored image as the fake winner, then freeze it in this round's preflight.
  await page.getByRole("tab", { name: /^Evidence/ }).click();
  const retry = page.getByRole("button", { name: "Retry evidence preflight" });
  await expect(retry).toBeEnabled();
  writeFileSync(join(session.cwd, "winner-outcome.png"), outcomeImage);
  const staged = await fetch(daemon.baseURL + "/mcp/workflow-evidence", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim(),
    },
    body: JSON.stringify({
      env: {}, sessionId: session.id, cwd: session.cwd,
      images: [{ kind: "agent", path: "winner-outcome.png", clientItemId: "winner-image",
        caption: "Confirmed winner", repositoryScope: "repo-01" }],
    }),
  });
  expect(staged.ok, await staged.text()).toBe(true);
  const refinement = page.waitForResponse(r =>
    r.url().endsWith(`/workflow-runs/${handoff.runId}/submissions/${handoff.submissionId}/evidence-readiness/retry`));
  await retry.click();
  const refined = await refinement;
  expect(refined.ok(), await refined.text()).toBe(true);
  await page.getByRole("button", { name: /^Preview winner-outcome/ }).click();
  const preview = page.getByRole("dialog", { name: /^Preview of winner-outcome/ });
  await expectContentClearsBorder(preview);
  const restage = preview.getByRole("button", { name: "Use in next review" });
  await expect(restage).toBeVisible();
  await expect(restage).toBeEnabled();
  await capture("restage");
  await restage.click();
  await expect(preview.getByRole("button", { name: "Ready for next review" })).toBeVisible();
});
