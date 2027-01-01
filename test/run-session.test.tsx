import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReviewItem, Session, Task } from "../src/shared/types.ts";
import type { Stall } from "../src/shared/stall.ts";
import type { TaskHibernation } from "../src/shared/hibernation.ts";
import { foldAttention } from "../src/shared/inbox/fold.ts";
import { V2_CARD_TITLES, WORKFLOW_V2_DECISION, v2CardDecision } from "../src/shared/workflow-v2/cards.ts";
import { V2_CARD_KINDS } from "../src/shared/workflow-v2/lists.ts";
import { AttentionInbox } from "../src/web/components/AttentionInbox.tsx";
import { RunSessionButton } from "../src/web/components/RunSessionButton.tsx";
import { SnoozedInboxRow, SnoozedReminderInboxRow } from "../src/web/components/ReviewSnooze.tsx";
import { api } from "../src/web/lib/api.ts";
import { cardRunSession, findRunSession, type RunSession } from "../src/web/lib/run-session.ts";
import { LADDER_SUMMARY } from "./helpers/workflow-ladder.ts";
import { mkSession, mkTask } from "./helpers/session-fixture.ts";
import { mkReportControls } from "./helpers/report-fixture.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";

const hibernation = (over: Partial<TaskHibernation> = {}): TaskHibernation => ({
  sessionId: "asleep", runtime: "sdk", agentSessionId: "conv-asleep", noteKey: "conv-asleep",
  permissionMode: null, checkout: null, hibernatedAt: 1, blocker: null, failure: null, ...over,
});
const sleeping = mkTask({ id: "task-asleep", status: "hibernated", hibernation: hibernation() });

test("a run's session is found by id or conversation, hibernated by its record, and otherwise ended", () => {
  const live = mkSession({ id: "s1", agentSessionId: "conv-1", state: "idle" });
  const found = (key: string, sessions: Session[] = [live], tasks: Task[] = [sleeping]) =>
    findRunSession([key], sessions, tasks);

  assert.deepEqual(found("s1"), { state: "live", sessionId: "s1" });
  assert.deepEqual(found("conv-1"), { state: "live", sessionId: "s1" });
  assert.deepEqual(found("asleep"), { state: "hibernated", taskId: "task-asleep" });
  assert.deepEqual(found("conv-asleep"), { state: "hibernated", taskId: "task-asleep" });
  assert.deepEqual(found("nobody"), { state: "ended" });
  assert.deepEqual(found("s1", [{ ...live, state: "exited" }]), { state: "ended" }, "an exited session is closed");
  assert.deepEqual(found("asleep", [], [{ ...sleeping, status: "running" }]), { state: "ended" });
});

test("a V2 card opens the session its run is in now, not the one it was filed on", () => {
  const filedOn = mkSession({ id: "first", state: "idle" });
  const wentOn = mkSession({ id: "second", state: "idle" });
  const run = {
    ...LADDER_SUMMARY, sessionId: "second", noteKey: "second",
    attention: { need: "hard" as const, stopKey: "card-1", since: 1, cause: "Repair rounds used up" },
  };
  const card = { id: "card-1", sessionId: "first" };

  assert.deepEqual(cardRunSession(card, [run], [filedOn, wentOn], []), { state: "live", sessionId: "second" });
  assert.deepEqual(cardRunSession(card, [], [filedOn, wentOn], []), { state: "live", sessionId: "first" });
  assert.deepEqual(cardRunSession(card, [], [], []), { state: "ended" });

  // The run's session has ended while the one that asked is still here: never fall back to it.
  const gone = mkSession({ id: "second", state: "exited" });
  assert.deepEqual(cardRunSession(card, [run], [filedOn, gone], []), { state: "ended" });
  assert.deepEqual(cardRunSession(card, [{ ...run, sessionId: null }], [filedOn], []), { state: "ended" });
});

test("the session button opens, resumes, or says why it cannot", () => {
  const draw = (target: RunSession, resuming: string[] = []) => renderToStaticMarkup(
    <RunSessionButton target={target} onOpenSession={() => {}}
      resume={{ resume: () => {}, resuming: new Set(resuming), refused: new Map() }} />,
  );

  const live = draw({ state: "live", sessionId: "s1" });
  assert.match(live, />Open session</);
  assert.doesNotMatch(live, /disabled|Session ended|Hibernated/);

  const asleep = draw({ state: "hibernated", taskId: "t1" });
  assert.match(asleep, />Hibernated<.*>Resume session</s);
  assert.doesNotMatch(asleep, /disabled=""/);
  assert.match(draw({ state: "hibernated", taskId: "t1" }, ["t1"]), /<button[^>]*disabled=""[^>]*>Resuming…</);

  assert.match(draw({ state: "ended" }), />Session ended<.*<button[^>]*disabled=""[^>]*>Open session</s);
});

const stuck = (kind: Stall["kind"]): Stall => ({ sessionId: "s1", kind, forMs: 60_000, reason: `${kind} reason` });
const reminder = (kind: Stall["kind"]) => renderToStaticMarkup(
  <SnoozedReminderInboxRow onOpenSession={() => {}}
    row={{ kind: "session_stuck", id: "stuck:s1", session: mkSession({ id: "s1" }), stall: stuck(kind), until: Date.now() + 60_000 }} />,
);

const question = (decisionId: string): ReviewItem => ({
  id: "q1", sessionId: "s1", kind: "input", title: "Repair rounds used up", body: "", response: null,
  status: "snoozed", waitMode: "message", createdAt: 1, resolvedAt: null,
  decisions: [{ id: decisionId, question: "What now?", multiSelect: false, options: [{ id: "stop", label: "Stop the run" }] }],
  snooze: { at: 1, until: Date.now() + 60_000, mode: "hold", optionId: null, remindedAt: null, instructed: true },
} as unknown as ReviewItem);

test("every snoozed row about a workflow offers Open session, and no other row gains it", () => {
  const run = renderToStaticMarkup(
    <SnoozedReminderInboxRow onOpenSession={() => {}} onShowNow={async () => null}
      row={{
        kind: "workflow_run", id: "workflow:r1:k", session: mkSession({ id: "s1" }), until: Date.now() + 60_000,
        run: LADDER_SUMMARY, attention: { need: "hard", stopKey: "k", since: 1, cause: "Out of rounds" },
      }} />,
  );
  assert.match(run, />Open session<.*Show now/s);
  assert.match(reminder("workflow-parked"), />Open session</);
  assert.match(reminder("workflow-unstarted"), />Open session</);
  assert.doesNotMatch(reminder("unfinished-work"), /Open session/);
  assert.doesNotMatch(reminder("escalated"), /Open session/);

  const row = (decisionId: string) => renderToStaticMarkup(
    <SnoozedInboxRow review={question(decisionId)} session={mkSession({ id: "s1" })} onOpenSession={() => {}} />,
  );
  assert.match(row(WORKFLOW_V2_DECISION), />Open session<.*Answer now/s);
  assert.doesNotMatch(row("which-linter"), /Open session/);
});

test("a snoozed V2 row follows its run into the session it is in now", () => {
  const draw = (runSession: RunSession, refused = new Map<string, string>()) => renderToStaticMarkup(
    <SnoozedInboxRow review={question(WORKFLOW_V2_DECISION)} session={mkSession({ id: "s1" })} runSession={runSession}
      resume={{ resume: () => {}, resuming: new Set(), refused }} onOpenSession={() => {}} />,
  );

  assert.match(draw({ state: "live", sessionId: "s2" }), />Open session<.*Answer now/s);
  assert.match(draw({ state: "hibernated", taskId: "t1" }), />Resume session<.*Answer now/s);
  assert.match(draw({ state: "hibernated", taskId: "t1" }, new Map([["t1", "Not now"]])), /role="alert">Not now</);
});

test("every V2 card type shows its run's session state, with or without the session that asked", () => {
  const asking = mkSession({ id: "s1", state: "idle" });
  const states: Array<[RunSession, RegExp]> = [
    [{ state: "live", sessionId: "s2" }, /<button type="button" class="btn btn-ghost" aria-describedby="[^"]+">Open session</],
    [{ state: "hibernated", taskId: "t1" }, />Hibernated<.*>Resume session</s],
    [{ state: "ended" }, />Session ended<.*<button[^>]*disabled=""[^>]*>Open session</s],
  ];
  for (const kind of V2_CARD_KINDS) {
    const card = {
      ...question(WORKFLOW_V2_DECISION), title: V2_CARD_TITLES[kind], status: "pending", snooze: undefined,
      decisions: [v2CardDecision(kind, "What now?")],
    } as ReviewItem;
    for (const sessions of [[asking], []]) {
      for (const [target, shown] of states) {
        const html = renderToStaticMarkup(withOverlayHost(createElement(AttentionInbox, {
          fold: foldAttention({ sessions, reviews: [card], ensembles: [] }), onClose: () => {}, onDismiss: async () => null,
          onOpenEnsemble: () => {}, onOpenSession: () => {}, reports: mkReportControls(null).controls, runSessionFor: () => target,
        })));
        assert.match(html, shown, `${kind}, ${target.state}, asking session ${sessions.length ? "here" : "gone"}`);
      }
    }
  }
});

test("a resume the daemon never answers comes back as a refusal instead of rejecting", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("fetch failed"); });
  assert.deepEqual(await api.resumeHibernatedTask("t1"), { ok: false, error: "fetch failed" });
});
