import { readFileSync } from "node:fs";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { api } from "../fixtures/session-control.ts";
import {
  V2_FAST, allowV2, capturer, createV2, detailsOf, dispatchV2, openInbox, openRun, type V2Workflow,
} from "../fixtures/workflow-v2.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * A task with a V2 workflow, from dispatch to an open pull request in every repository it changed,
 * without a click. The launch prompt, the binding, `submit_work`, the judges, the step's message and
 * the look at GitHub are all the daemon's own. The agent, the judges and GitHub are fakes.
 */

test.use({ daemonEnv: { ...V2_FAST, MISSION_PR_POLL_MS: "400" } });
const capture = capturer("workflows-v2-task");

const PULL_REQUEST = { name: "Pull Request", action: "builtin:pull-request" };
const REVIEWED = (name: string): V2Workflow => ({
  name, stages: [[{ name: "Repair judge", marker: "E2E_PASS_WHEN_REPAIRED" }], [PULL_REQUEST]],
});

test("one repository: reviewed, repaired and published by itself, and the run links its pull request", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const { workflowId } = await createV2(daemon, REVIEWED("To a pull request"));
  const task = await dispatchV2(daemon, "One repository", workflowId);

  const run = await openRunOnce(page, daemon, "To a pull request");
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 2.", { timeout: 60_000 });
  const pullRequests = run.getByRole("region", { name: "Pull requests" });
  await expect(pullRequests.getByRole("link", { name: "mc-e2e-fixture/demo-repo #41" })).toHaveAttribute("href", "https://github.com/mc-e2e-fixture/demo-repo/pull/41");
  await expect(pullRequests).toContainText("Open");
  await expect(run.getByRole("region", { name: "Stages" }).getByRole("listitem").filter({ hasText: "Pull Request" })).toContainText("Done");
  await capture(page, page, "one-repository");

  // The step was asked for once, in words that name its repository.
  const details = await detailsOf(page, daemon);
  const steps = details.messages.filter((message) => message.kind === "step" || message.kind === "step_reminder");
  expect(steps.map((message) => [message.kind, message.state])).toEqual([["step", "sent"]]);
  expect(steps[0]!.text).toContain("repo-01");

  // The session has its pull request too, so the rest of Mission Control follows it from here.
  const sessionOf = async (): Promise<Session> => {
    const [{ sessionId }] = (await api(daemon, "/api/tasks") as Task[]).filter((item) => item.id === task.id) as [Task];
    return (await api(daemon, "/api/sessions") as Session[]).find((item) => item.id === sessionId)!;
  };
  await expect.poll(async () => (await sessionOf()).prUrl).toBe("https://github.com/mc-e2e-fixture/demo-repo/pull/41");

  // Its first prompt told it how to hand in its work, and never named the tool V2 refuses.
  const said = readFileSync((await sessionOf()).transcriptPath!, "utf8");
  expect(said).toContain("## How this work is reviewed");
  expect(said).not.toContain("submit_workflow_evidence");
});

test("two repositories: one run, one message, and a pull request in each", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  await api(daemon, "/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo, daemon.secondRepo] }, "PUT");
  const { workflowId } = await createV2(daemon, REVIEWED("To two pull requests"));
  const task = await dispatchV2(daemon, "Two repositories", workflowId, { also: "E2E_CHANGE_EVERY_REPOSITORY", extraRepoRoots: [daemon.secondRepo] });

  const run = await openRunOnce(page, daemon, "To two pull requests");
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 2.", { timeout: 60_000 });
  const pullRequests = run.getByRole("region", { name: "Pull requests" });
  await expect(pullRequests.getByRole("listitem")).toHaveCount(2);
  await expect(pullRequests.getByRole("link", { name: "mc-e2e-fixture/demo-repo #41" })).toBeVisible();
  await expect(pullRequests.getByRole("link", { name: "mc-e2e-fixture/second-repo #42" })).toBeVisible();
  await capture(page, page, "two-repositories");
  const { messages } = await detailsOf(page, daemon);
  expect(messages.filter((message) => message.kind === "step")).toHaveLength(1);

  // The list of repositories in its first prompt left the pull requests to that message.
  const { sessionId } = (await api(daemon, "/api/tasks") as Task[]).find((item) => item.id === task.id)!;
  const session = (await api(daemon, "/api/sessions") as Session[]).find((item) => item.id === sessionId)!;
  const said = readFileSync(session.transcriptPath!, "utf8");
  expect(said).toContain("once Mission Control asks you for");
  expect(said).not.toContain("open ONE pull request per repository");
});

test("without its pull request the run finishes, a card says so, and the session can be asked again", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const { workflowId } = await createV2(daemon, REVIEWED("Never published"));
  await dispatchV2(daemon, "No pull request", workflowId, { also: "E2E_WITHOUT_PULL_REQUEST" });

  const run = await openRunOnce(page, daemon, "Never published");
  await expect(run.getByRole("status")).toContainText("No pull request", { timeout: 60_000 });
  await expect(run.getByText("Pull Request: No pull request appeared for demo-repo.")).toBeVisible();
  await expect(run.getByRole("region", { name: "Pull requests" })).toHaveCount(0);
  await capture(page, page, "no-pull-request");
  const reminders = (await detailsOf(page, daemon)).messages.filter((message) => message.kind === "step_reminder");
  expect(reminders).toHaveLength(2);

  const inbox = await openInbox(page);
  await expect(inbox).toContainText("No pull request");
  await capture(page, inbox, "card");
  await inbox.getByRole("radio", { name: "Ask the session again" }).check();
  await inbox.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(inbox).toBeHidden();
  await expect.poll(async () => (await detailsOf(page, daemon)).messages.map((message) => message.kind).filter((kind) => kind.startsWith("step"))).toHaveLength(4);
  await expect(run.getByRole("status")).not.toContainText("Answer the card");
});

test("Skip this step ends a step that hangs, with a note", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const { workflowId } = await createV2(daemon, REVIEWED("Skipped step"));
  await dispatchV2(daemon, "Hangs at its step", workflowId, { also: "E2E_HOLDS_ITS_STEP" });

  const run = await openRunOnce(page, daemon, "Skipped step");
  const skip = run.getByRole("button", { name: "Skip this step" });
  await expect(run.getByRole("status")).toHaveText("The session is doing the step Pull Request.", { timeout: 60_000 });
  await capture(page, page, "at-its-step");
  await skip.click();
  await expect(run.getByRole("status")).toContainText("Passed with notes");
  await expect(run.getByText(/Pull Request: .*skipped/i).first()).toBeVisible();
  await expect(skip).toHaveCount(0);
});

/** The run is in the list as soon as the task has handed in its work. */
async function openRunOnce(page: Parameters<typeof openRun>[0], daemon: DaemonHandle, name: string): ReturnType<typeof openRun> {
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  return openRun(page, daemon, name);
}
