import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { foldAttention } from "../src/shared/inbox/fold.ts";
import { WorkflowRunContent } from "../src/web/components/WorkflowRunCard.tsx";
import { ladderDetail } from "./helpers/workflow-ladder.ts";
import { withWorkflowRecovery } from "./helpers/workflow-recovery.ts";
import { mkSession } from "./helpers/session-fixture.ts";

for (const [need, status, phase, labels] of [
  ["hard", "blocked", "delivery_uncertain", ["Mark delivered", "Discard and send new round"]],
  ["hard", "blocked", "inspector_disabled", ["Open Trust settings"]],
  ["owed", "waiting_for_session", "persona_feedback", ["Continue", "Tell it to push"]],
  ["stall", "waiting_for_pr", "inspector_missing_pr", ["Continue", "for 22 minutes"]],
  ["failed", "failed", "failed_outcome", ["Run again", "Tell it to open a PR"]],
] as const) {
  test(`workflow card: ${need} ${phase} offers the current moves without confirmation`, () => {
    const session = mkSession({ state: "idle" });
    const detail = ladderDetail(phase === "delivery_uncertain" ? "uncertain" : "changes");
    Object.assign(detail.run, { status, currentPhase: phase });
    Object.assign(detail.summary, { status, phase, sessionId: session.id, repoRoot: "/work/api",
      attention: { need, since: Date.now() - 22 * 60_000, cause: "Stopped", stopKey: phase } });
    const resolved = withWorkflowRecovery(detail);
    const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [resolved.summary] }).items;
    assert.ok(item?.kind === "workflow_run");
    const render = (publishable: boolean) => renderToStaticMarkup(
      <WorkflowRunContent item={item} subject={{ name: session.name, colorId: null }}
        moves={item.moves(resolved, { publishable, canMessage: true })}
        onOpenRun={() => {}} onDismiss={() => {}} onLeave={() => {}}
        rules={{ onRemindLater: async () => null, onShowNow: async () => null }} />,
    );
    const html = render(true);
    for (const label of [...labels, session.name, "api", "Stopped", "Remind me later", "Dismiss", "Open run"]) {
      assert.ok(html.includes(label), label);
    }
    assert.doesNotMatch(html, /role="dialog"/);
    if (need !== "failed") {
      assert.match(html, /Cancel and open PR/);
      assert.match(render(false), /Cancel run/);
    }
  });
}
