import { expect, test } from "../fixtures/test.ts";
import { api, seedRoundLimitedRun } from "../fixtures/round-limited-run.ts";
import { stand } from "../fixtures/inbox-pane-stand.ts";

/**
 * What is at stake: after an operator binds a different workflow to a task, the inbox card must
 * describe the workflow bound now. Before this, a run that spent every repair round and was then
 * replaced kept the card in the attention style (`cancelled · R15/15 · no repairs left`) and the new
 * workflow was invisible.
 *
 * Everything behind the pane is real: the built daemon, a run driven into its repair limit through
 * the dashboard's routes, the rebind through the same route the dashboard uses, and the mod's own
 * controller, view and drawing. The page only stands in for the terminal's paint. No model is called.
 */

async function publishedVersion(daemon: Parameters<typeof api>[0], name: string): Promise<string> {
  const reviewer = await api<{ id: string }>(daemon, "/api/personas", { name: name + " reviewer", guidanceMarkdown: "# Reviewer\n\nE2E_FAIL_VERDICT" });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name,
    draft: {
      nodes: [
        { id: "session-node", kind: "session", position: { x: 0, y: 0 } },
        { id: "reviewer", kind: "persona", personaId: reviewer.id, position: { x: 220, y: 0 } },
        { id: "end-node", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "e-submit", source: "session-node", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "e-pass", source: "reviewer", sourcePort: "pass", target: "end-node", targetPort: "terminal" },
        { id: "e-fail", source: "reviewer", sourcePort: "fail", target: "session-node", targetPort: "return_for_changes" },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 });
  return published.version.id;
}

test("after a rebind the card names the new workflow, waits, shows one history line, and then follows the new run", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");
  const spent = await seedRoundLimitedRun(page, daemon);
  const { ctl } = await stand(page, daemon, "e2e-rebind-card");
  ctl.setShown(true);
  ctl.selectTab("needs-you");
  const pane = page.getByLabel("Mission Control inbox");

  // Before the rebind the spent run needs the operator, and says so with the dashboard's count.
  await expect(pane.getByText(/R\d+\/1 · no repairs left/)).toBeVisible({ timeout: 30_000 });

  const replacement = await publishedVersion(daemon, "E2E replacement review");
  const bound = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: replacement,
    sessionId: spent.sessionId,
    deliveryMode: "preview",
    maxRepairRounds: 3,
    replaceBindingId: spent.bindingId,
  });

  // The old run is over, so nothing is owed: the task is no longer under Needs you, and its card is
  // under Running, naming the workflow bound now and saying it has not started.
  ctl.selectTab("sessions");
  await expect(pane.getByText("e2e-replacement-review · waiting to start")).toBeVisible({ timeout: 30_000 });
  await expect(pane.getByText(/Replaced e2e-workflow-fixes after round \d+/)).toBeVisible();
  await expect(pane.getByText("no repairs left")).toHaveCount(0);
  await expect(pane.getByText(/cancelled/)).toHaveCount(0);
  ctl.selectTab("needs-you");
  await expect(pane.getByText(/e2e-replacement-review/)).toHaveCount(0);

  // Once the replacement starts, the card shows that run's progress, and the history line stays. In preview
  // mode its first round parks on the scripted failing reviewer, which is a run the operator owes, so the
  // card now sits under Needs you.
  await api(daemon, `/api/workflow-bindings/${bound.id}/submit`, { requestId: "e2e-rebind-submit" });
  ctl.selectTab("needs-you");
  await expect(pane.getByText(/rounds .*R\d+\/3/)).toBeVisible({ timeout: 40_000 });
  await expect(pane.getByText("waiting to start")).toHaveCount(0);
  await expect(pane.getByText(/Replaced e2e-workflow-fixes after round \d+/)).toHaveCount(1);
});
