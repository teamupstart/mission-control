import { join } from "node:path";

import { expect, test } from "../fixtures/test.ts";
import { WORKFLOWS_V2_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { recordsIn } from "../fixtures/records.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { stagedGraph } from "../../test/helpers/workflow-v2-graph.ts";
import { V2_DOORS } from "../../src/shared/workflow-v2/doors.ts";
import { V2_FAST, allowV2, askForWork, bindV2, capturer, detailsOf, openRun, publishV2 } from "../fixtures/workflow-v2.ts";

/**
 * One loop of Workflows V2, end to end, against the real daemon and the real `submit_work`:
 * the session hands in its work, a judge sends it back, the findings arrive in the session as one
 * message, the session repairs its work and hands it in again, and the judge passes it.
 *
 * The judge passes only when the repaired file is in the work it is shown. Nobody presses a
 * button after the first request, and no model runs.
 */

test.use({ daemonEnv: V2_FAST });
const capture = capturer("workflows-v2-loop");

test("work goes back once with its findings, is repaired, and passes, all on the run's page", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const session = await bindV2(daemon, "Loop session", {
    name: "One loop",
    stages: [[{ name: "Repair judge", marker: "E2E_PASS_WHEN_REPAIRED" }, { name: "Easy judge", marker: "E2E_PASS_VERDICT" }]],
  });
  // A session must not wait for a permission to hand in its work.
  const launch = recordsIn<{ cwd: string; argv: string[] }>(join(daemon.recordDir, "claude")).find((record) => record.cwd === session.cwd);
  expect(launch!.argv.join(" ")).toMatch(/--allowed-?[tT]ools\S*[ =]\S*mcp__mission-control__submit_work/);
  await askForWork(daemon, session);

  // The run is in the list before it is done, and its page follows it to the end by itself.
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const run = await openRun(page, daemon, "One loop");
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 2.", { timeout: 60_000 });
  await expect(run.getByText("Passed", { exact: true }).first()).toBeVisible();
  const stages = run.getByRole("region", { name: "Stages" });
  await expect(stages.getByRole("listitem").filter({ hasText: "Repair judge" })).toContainText("The repair is in the work");
  await expect(stages.getByRole("listitem").filter({ hasText: "Easy judge" })).toContainText("Passed");
  await expect(run.getByRole("region", { name: "Open findings" })).toHaveCount(0);
  await capture(page, page, "passed");

  // Both judges in one message, sent once.
  const details = await detailsOf(page, daemon);
  expect(details.rounds.map((round) => round.round)).toEqual([2, 1]);
  const findings = details.messages.filter((message) => message.kind === "findings");
  expect(findings.map((message) => message.state)).toEqual(["sent"]);
  expect(findings[0]!.text).toContain("E2E requested change");
  expect(findings[0]!.text).toContain("Easy judge: passed");

  // The session's own conversation shows the message and the second hand-in.
  await run.getByRole("button", { name: "Loop session" }).click();
  await expect(page.getByText(/submit_work answered:/).first()).toBeVisible();
  await expect(page.getByText(/looked at your work and wants changes from Repair judge/).first()).toBeVisible();
  await capture(page, page, "conversation");
});

test("a preview run shows the message to pass on, and Submit now, Stop and Review again work from its page", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const session = await bindV2(daemon, "Preview session", {
    name: "By hand", deliveryMode: "preview",
    stages: [[{ name: "Never satisfied", marker: "E2E_FAIL_VERDICT" }]],
  });
  await askForWork(daemon, session);
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const run = await openRun(page, daemon, "By hand");

  const message = run.getByRole("region", { name: "Message for the session" });
  await expect(message).toContainText("E2E requested change", { timeout: 60_000 });
  await expect(message).toContainText("Nothing is typed into this session.");
  await expect(run.getByRole("status")).toContainText("The findings are ready below.");
  await expect(run.getByRole("region", { name: "Open findings" })).toContainText("Never satisfied, round 1");
  await capture(page, page, "preview");
  expect((await detailsOf(page, daemon)).messages.map((item) => item.state)).toEqual(["preview"]);

  await run.getByRole("button", { name: "Submit now" }).click();
  await expect(run.getByRole("region", { name: "Open findings" })).toContainText("Never satisfied, round 2", { timeout: 30_000 });

  await run.getByRole("button", { name: "Stop", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Stop this run?" });
  await expectContentClearsBorder(confirm);
  await capture(page, confirm, "stop");
  await confirm.getByRole("button", { name: "Stop the run" }).click();
  await expect(confirm).toBeHidden();
  await expect(run.getByRole("status")).toHaveText("The run was stopped. You stopped it.");
  const stopped = page.url();

  // A new run of the same work, and the page goes to it.
  await run.getByRole("button", { name: "Review again" }).click();
  await expect(page).not.toHaveURL(stopped);
  await expect(run.getByRole("region", { name: "Open findings" })).toContainText("Never satisfied, round 1", { timeout: 30_000 });
});

test("with the preview off nothing of V2 can be started, and its flag brings it back", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await allowV2(daemon);
  const workflowVersionId = await publishV2(daemon, { name: "Switched off", stages: [[{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]] });
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, false);
  const session = await dispatch(daemon, "Without V2");

  const bind = () => fetch(`${daemon.baseURL}/api/workflow-bindings`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ workflowVersionId, sessionId: session.id }),
  });
  const refused = await bind();
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(await refused.text()).toContain("Workflows V2");
  await page.goto(`${daemon.baseURL}/#/runs`);
  await expect(page.getByRole("heading", { name: "No workflow runs yet" })).toBeVisible();
  expect(JSON.stringify(await api(daemon, "/api/workflows"))).not.toContain("Switched off (V2)");

  // The switch a person uses.
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await page.getByRole("button", { name: "Workflows V2: off" }).click();
  await expect.poll(async () => (await bind()).status).toBe(201);
});

test("what later phases open is refused in one sentence, and the dashboard doesn't offer V2 workflows", async ({ dashboard: page, daemon }) => {
  await allowV2(daemon);
  const ask = async (path: string, method: string, body: unknown) => {
    const response = await fetch(`${daemon.baseURL}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };

  // Publishing a Command or a step.
  const [action] = (await api(daemon, "/api/session-actions") as Array<{ id: string }>);
  for (const [member, sentence] of [
    [{ id: "member", kind: "check", slot: "test" }, V2_DOORS.publishCommand],
    [{ id: "member", kind: "session_action", sessionActionId: action!.id }, V2_DOORS.publishStep],
  ] as const) {
    const graph = stagedGraph([[{ id: member.id, kind: member.kind }]]);
    const created = await api(daemon, "/api/workflows", {
      name: `With a ${member.kind}`, engine: "v2",
      draft: {
        nodes: graph.nodes.map((node, index) => ({
          ...node, position: { x: index * 220, y: 0 }, ...(node.id === member.id ? member : {}), ...(node.kind === "end" ? { outcome: "Approved" } : {}),
        })),
        edges: graph.edges,
      },
    }) as { workflow: { id: string } };
    const published = await ask(`/api/workflows/${created.workflow.id}/publish`, "POST", { expectedDraftRevision: 1 });
    expect(published.status).toBeGreaterThanOrEqual(400);
    expect(published.text).toContain(sentence);
  }

  // Giving a task a V2 workflow: at launch, in the backlog, and on a task that is there already.
  await publishV2(daemon, { name: "Judges only", stages: [[{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]] });
  const listed = await api(daemon, "/api/workflows") as Array<{ id: string; name: string }>;
  const workflowId = listed.find((workflow) => workflow.name === "Judges only")!.id;
  const task = { repoRoot: daemon.repo, intent: "write a haiku", title: "A task", kind: "ship", agent: "claude" };
  const waiting = await api(daemon, "/api/tasks", { ...task, workflowId: null, backlog: true }) as { id: string };
  for (const refused of [
    await ask("/api/tasks", "POST", { ...task, workflowId }),
    await ask("/api/tasks", "POST", { ...task, workflowId, backlog: true }),
    await ask(`/api/tasks/${waiting.id}/update`, "POST", { workflowId }),
  ]) {
    expect(refused.status).toBe(409);
    expect(refused.text).toContain(V2_DOORS.taskLaunch);
  }

  // The dashboard's own lists.
  await api(daemon, "/api/workflows", { name: "An ordinary one" });
  await page.goto(`${daemon.baseURL}/#/library/workflows`);
  await expect(page.getByText("An ordinary one").first()).toBeVisible();
  await expect(page.getByText("Judges only")).toHaveCount(0);
});
