import assert from "node:assert/strict";
import test from "node:test";
import type { EngineInterface } from "claude-code";
import {
  INBOX_STATES, SCOPED_STAGE_FIX_CONTRACT, type HomeDispatchFix, type HomeDispatchInboxItem,
  type HomeSessionRegistrationAnswer,
} from "../src/shared/home-dispatch.ts";
import {
  startWorkflowFix, stopWorkflowFix, workflowFixPromptSubmitted, workflowFixRegistered, workflowFixTool,
} from "../src/modv2/hooks/workflow-fix.ts";
import { CONFIRM_TOO_SOON, CONFIRM_UNKNOWN, confirmRefusal } from "../src/modv2/hooks/launcher-tool.ts";
import {
  WORKFLOW_FIX_TOOL_DESCRIPTION,
  WORKFLOW_FIX_TOOL_SCHEMA,
  confirmedRequest,
  fixConfirmCodeFrom,
  fixApprovalRefusal,
  fixProposalText,
  noteReply,
  proposeFix,
  type PendingFix,
} from "../src/modv2/hooks/workflow-fix-tool.ts";

const GRANT: HomeDispatchFix = {
  id: "grant-rounds", requestId: "req-1", role: "primary", label: "Give it more repair rounds", explanation: "Adds repair rounds so the run can keep fixing.",
  confirmation: null, runnable: true, grant: { suggested: 2, min: 1, max: 3 },
};
const RESTART: HomeDispatchFix = {
  id: "restart", role: "alternative", label: "Restart the run", explanation: "Starts over.", confirmation: null, runnable: false,
  reason: "Restarting discards the run's progress.",
};
const PHRASED: HomeDispatchFix = {
  id: "force", requestId: "req-2", role: "alternative", label: "Force it through", explanation: "Skips the check.",
  confirmation: { title: "Force", body: "b", confirmLabel: "Force", confirmHint: "h", requirePhrase: "FORCE IT" }, runnable: true,
};

function item(title: string, taskId: string, fixes?: HomeDispatchFix[], runId = "run-1", inThisRepo = true): HomeDispatchInboxItem {
  return { taskId, title, inThisRepo, ...(fixes ? { run: { blockedReason: "spent", reviewers: [], runId, fixes } } : {}) } as unknown as HomeDispatchInboxItem;
}
const inboxOf = (...items: HomeDispatchInboxItem[]) => ({ items });
const AUTH = item("Auth refactor", "t-auth", [GRANT, RESTART, PHRASED]);
const CALLER = { sessionId: "s1", cwd: "/work/mission-control" };

function proposed(input: Record<string, unknown>, inbox = inboxOf(AUTH)) {
  const out = proposeFix(inbox, input);
  assert.ok("offer" in out, `expected a proposal, got: ${"answer" in out ? out.answer : ""}`);
  return out;
}
function answered(input: Record<string, unknown>, inbox = inboxOf(AUTH)): string {
  const out = proposeFix(inbox, input);
  assert.ok("answer" in out, "expected no proposal");
  return out.answer;
}
function pendingOf(offer: PendingFix["offer"], replies: string[] = ["yes"]): PendingFix {
  const pending: PendingFix = { code: "mcfix-1", offer, replied: false, approved: false, phraseTyped: false };
  for (const reply of replies) noteReply(pending, reply);
  return pending;
}

test("two more rounds proposes the grant by the task's title, with the count, and runs nothing", () => {
  const { offer, fix } = proposed({ task: "auth refactor", rounds: 2 });
  assert.deepEqual(offer, { taskId: "t-auth", title: "Auth refactor", runId: "run-1", fixId: "grant-rounds", label: GRANT.label, requestId: "req-1", rounds: 2 });
  const words = fixProposalText(offer, fix, "mcfix-1");
  assert.match(words, /^Not run yet\./);
  assert.match(words, /Task: "Auth refactor"/);
  assert.match(words, /add 2 repair rounds/);
  assert.doesNotMatch(words, /t-auth|run-1|req-1/, "the task is named by title, never an id");
});

test("a grant with no count asks for one, with the range, and proposes nothing", () => {
  const words = answered({ task: "Auth refactor", fix: "Give it more repair rounds" });
  assert.match(words, /needs a count[\s\S]*from 1 to 3[\s\S]*Nothing was run/);
});

test("only a fix the daemon offers is proposed; anything else is explained", () => {
  assert.match(answered({ task: "Auth refactor", fix: "delete the branch" }), /does not offer "delete the branch"[\s\S]*Give it more repair rounds/);
  assert.match(answered({ task: "Nothing like it", rounds: 2 }), /No task called "Nothing like it"/);
  assert.match(answered({ task: "Docs", rounds: 1 }, inboxOf(item("Docs", "t-docs"))), /no blocked workflow run that offers a fix/);
});

test("a request with no fix lists the offer and proposes nothing", () => {
  const listed = answered({ task: "Auth refactor" });
  assert.match(listed, /Give it more repair rounds \(from 1 to 3 rounds, 2 suggested\)/);
  assert.match(listed, /Restart the run: dashboard only/);
});

test("a count outside the range is explained and never adjusted", () => {
  for (const rounds of [0, 4, 2.5, "two"]) assert.match(answered({ task: "Auth refactor", rounds }), /whole number from 1 to 3/, String(rounds));
  assert.match(answered({ task: "Auth refactor", rounds: 1 }, inboxOf(item("Auth refactor", "t", [{ ...GRANT, grant: { suggested: 0, min: 1, max: 0 } }]))), /limit is already reached/);
});

test("a dashboard-only fix gets its reason and the pointer to the dashboard", () => {
  const words = answered({ task: "Auth refactor", fix: "restart the run" });
  assert.match(words, /Restarting discards the run's progress\./);
  assert.match(words, /dashboard/);
});

test("a count is refused for a fix that takes none", () => {
  assert.match(answered({ task: "Auth refactor", fix: "Force it through", rounds: 2 }), /does not take a count/);
});

test("two tasks with the same words are asked about, not guessed", () => {
  const inbox = inboxOf(item("Auth refactor", "a", [GRANT]), item("Auth refactor docs", "b", [GRANT]));
  assert.match(answered({ task: "auth", rounds: 1 }, inbox), /More than one task matches/);
  assert.equal(proposed({ task: "Auth refactor", rounds: 1 }, inbox).offer.taskId, "a", "an exact title wins");
});

test("the tool is described as operator-initiated and never unprompted, and takes no phrase", () => {
  assert.match(WORKFLOW_FIX_TOOL_DESCRIPTION, /Never offer or run a fix unprompted/);
  assert.match(WORKFLOW_FIX_TOOL_DESCRIPTION, /you cannot supply it/);
  assert.deepEqual(Object.keys(WORKFLOW_FIX_TOOL_SCHEMA.properties).sort(), ["confirm", "fix", "rounds", "task"], "no phrase, token or id can be passed");
  assert.equal(fixConfirmCodeFrom({ confirm: " mcfix-3 " }), "mcfix-3");
  assert.equal(fixConfirmCodeFrom({}), undefined);
});

test("the typed-message guard is the launch proposal's own, worded for a fix", () => {
  assert.equal(confirmRefusal(null, "x", "run"), CONFIRM_UNKNOWN.replace("created", "run"));
  assert.equal(confirmRefusal({ code: "a", replied: false }, "a", "run"), CONFIRM_TOO_SOON.replace("created", "run"));
  assert.equal(confirmRefusal({ code: "a", replied: true }, "a", "run"), null);
  assert.equal(confirmRefusal(null, "x"), CONFIRM_UNKNOWN, "a launch proposal keeps its words");
});

test("a confirm that matches the offer sends the daemon's own identity, the count and the calling session", () => {
  const { offer } = proposed({ task: "Auth refactor", rounds: 2 });
  const out = confirmedRequest(pendingOf(offer), inboxOf(AUTH), CALLER);
  assert.deepEqual(out, { request: { ...CALLER, taskId: "t-auth", runId: "run-1", fixId: "grant-rounds", requestId: "req-1", rounds: 2 } });
});

test("a proposal cannot be confirmed once the offer changed or the run moved on", () => {
  const { offer } = proposed({ task: "Auth refactor", rounds: 2 });
  const pending = pendingOf(offer);
  const movedOn = /has moved on[\s\S]*nothing was run or granted/;
  // Fixed elsewhere: the run offers nothing now.
  assert.match((confirmedRequest(pending, inboxOf(item("Auth refactor", "t-auth")), CALLER) as { refusal: string }).refusal, movedOn);
  // Stopped somewhere else: a new request id.
  assert.match((confirmedRequest(pending, inboxOf(item("Auth refactor", "t-auth", [{ ...GRANT, requestId: "req-9" }])), CALLER) as { refusal: string }).refusal, movedOn);
  // A rebound run.
  assert.match((confirmedRequest(pending, inboxOf(item("Auth refactor", "t-auth", [GRANT], "run-2")), CALLER) as { refusal: string }).refusal, movedOn);
  // The range shrank under the count.
  assert.match((confirmedRequest(pending, inboxOf(item("Auth refactor", "t-auth", [{ ...GRANT, grant: { suggested: 1, min: 1, max: 1 } }])), CALLER) as { refusal: string }).refusal, movedOn);
  // The task left the inbox.
  assert.match((confirmedRequest(pending, inboxOf(), CALLER) as { refusal: string }).refusal, movedOn);
});

test("a fix with a confirmation phrase runs only when the person's own message contains it exactly", () => {
  const { offer } = proposed({ task: "Auth refactor", fix: "Force it through" });
  assert.equal(offer.phrase, "FORCE IT");
  assert.match(fixProposalText(offer, PHRASED, "mcfix-1"), /type exactly: FORCE IT/);
  for (const replies of [["yes"], ["force it"], ["FORCE  IT"], []]) {
    const out = confirmedRequest(pendingOf(offer, replies), inboxOf(AUTH), CALLER);
    assert.ok("refusal" in out && /exact phrase "FORCE IT"/.test(out.refusal), JSON.stringify(replies));
  }
  const ok = confirmedRequest(pendingOf(offer, ["ok", "FORCE IT"]), inboxOf(AUTH), CALLER);
  assert.ok("request" in ok);
  assert.equal(ok.request.confirmPhrase, "FORCE IT");
});

test("a phrase that changed since the proposal is not confirmable", () => {
  const { offer } = proposed({ task: "Auth refactor", fix: "Force it through" });
  const changed = item("Auth refactor", "t-auth", [{ ...PHRASED, confirmation: { ...PHRASED.confirmation!, requirePhrase: "SOMETHING ELSE" } }]);
  const out = confirmedRequest(pendingOf(offer, ["FORCE IT"]), inboxOf(changed), CALLER);
  assert.ok("refusal" in out && out.movedOn === true);
});

test("a task in another repository is neither proposed nor run, even if the daemon lists its fixes", () => {
  const other = item("Billing rewrite", "t-bill", [GRANT], "run-9", false);
  assert.match(answered({ task: "Billing rewrite", rounds: 1 }, inboxOf(AUTH, other)), /different repository than this session/);
  assert.match(answered({ task: "billing", rounds: 1 }, inboxOf(AUTH, other)), /different repository/);
  // A proposal made while the task was in this repository cannot be confirmed once it is not.
  const { offer } = proposed({ task: "Auth refactor", rounds: 2 });
  const out = confirmedRequest(pendingOf(offer), inboxOf(item("Auth refactor", "t-auth", [GRANT], "run-1", false)), CALLER);
  assert.ok("refusal" in out && out.movedOn === true);
  // An item the daemon did not mark as this repository's is treated as elsewhere.
  const unmarked = { ...AUTH, inThisRepo: undefined } as unknown as HomeDispatchInboxItem;
  assert.match(answered({ task: "Auth refactor", rounds: 1 }, inboxOf(unmarked)), /different repository|No task called/);
});

test("an exact title in another repository is not replaced by a partial match here", () => {
  const inbox = inboxOf(item("Billing rewrite docs", "t-docs", [GRANT]), item("Billing rewrite", "t-bill", [GRANT], "run-9", false));
  assert.match(answered({ task: "Billing rewrite", rounds: 1 }, inbox), /different repository/);
  // A real local exact match still wins over a longer local title.
  assert.equal(proposed({ task: "Billing rewrite docs", rounds: 1 }, inbox).offer.taskId, "t-docs");
});

test("only an affirmative reply approves, and the latest reply governs", () => {
  const { offer } = proposed({ task: "Auth refactor", rounds: 2 });
  for (const no of ["leave it blocked", "no", "don't", "wait, make it 3", "not yet", "cancel that", "hmm what does it do?"]) {
    const pending = pendingOf(offer, [no]);
    assert.ok(pending.replied, no);
    assert.notEqual(fixApprovalRefusal(pending), null, `"${no}" is a reply but not an approval`);
  }
  for (const yes of ["yes", "Yes, go ahead", "ok do it", "sounds good", "please do"]) assert.equal(fixApprovalRefusal(pendingOf(offer, [yes])), null, yes);
  assert.notEqual(fixApprovalRefusal(pendingOf(offer, ["yes", "actually wait"])), null, "a later no withdraws it");
  assert.equal(fixApprovalRefusal(pendingOf(offer, ["leave it", "yes go ahead"])), null, "a later yes approves");
});

test("a phrase counts without a negative, and no message text is kept on the proposal", () => {
  const { offer } = proposed({ task: "Auth refactor", fix: "Force it through" });
  assert.equal(pendingOf(offer, ["FORCE IT"]).approved, true, "typing the phrase is itself the approval");
  const withdrawn = pendingOf(offer, ["FORCE IT", "no, don't FORCE IT"]);
  assert.equal(withdrawn.phraseTyped, false);
  assert.equal(withdrawn.approved, false);
  assert.deepEqual(Object.keys(pendingOf(offer, ["secret words FORCE IT"])).sort(), ["approved", "code", "offer", "phraseTyped", "replied"]);
  assert.ok(!JSON.stringify(pendingOf(offer, ["secret words FORCE IT"])).includes("secret words"));
});

test("a reply that revises the count or asks a question does not approve the proposal for another", () => {
  const { offer } = proposed({ task: "Auth refactor", rounds: 2 });
  for (const revised of ["Okay, make it three rounds", "ok but 3", "yes, 4 rounds", "yes, add three more rounds", "sure, how about one more?", "yes, but only one", "ok, once"]) {
    assert.notEqual(fixApprovalRefusal(pendingOf(offer, [revised])), null, revised);
  }
  // The proposed count itself, or no count, is still an approval.
  for (const fine of ["yes, 2 rounds", "ok, two", "go ahead", "Yes, add two more rounds"]) assert.equal(fixApprovalRefusal(pendingOf(offer, [fine])), null, fine);
  assert.match(fixApprovalRefusal(pendingOf(offer, ["ok make it three"]))!, /make the first call again with the change/);
});

test("a question that holds a yes or the phrase is discussion, not approval", () => {
  const { offer } = proposed({ task: "Auth refactor", fix: "Force it through" });
  for (const asking of ["What happens if I say yes?", "What does FORCE IT do?", "should I type FORCE IT?"]) {
    const pending = pendingOf(offer, [asking]);
    assert.equal(pending.approved, false, asking);
    assert.equal(pending.phraseTyped, false, asking);
  }
  assert.equal(pendingOf(offer, ["FORCE IT"]).approved, true);
});

test("a conditional or qualified yes is not an approval: only a plain yes is", () => {
  const { offer } = proposed({ task: "Auth refactor", rounds: 2 });
  for (const conditional of ["Yes, after CI passes", "yes when CI is green", "ok, but only after review", "go ahead tomorrow", "yes, if it is safe", "sure, later", "yes and then restart it"]) {
    assert.notEqual(fixApprovalRefusal(pendingOf(offer, [conditional])), null, conditional);
  }
  for (const plain of ["yes", "Yes!", "go ahead", "ok, do it", "please do", "sounds good", "yes, add two more rounds", "Go for it."]) {
    assert.equal(fixApprovalRefusal(pendingOf(offer, [plain])), null, plain);
  }
});

test("the phrase counts only in a message that is otherwise a plain yes", () => {
  const { offer } = proposed({ task: "Auth refactor", fix: "Force it through" });
  assert.equal(pendingOf(offer, ["yes, FORCE IT"]).phraseTyped, true);
  assert.equal(pendingOf(offer, ["FORCE IT after CI passes"]).phraseTyped, false);
  assert.equal(pendingOf(offer, ["FORCE IT after CI passes"]).approved, false);
});

test("a question without a question mark and a decimal count are not approvals", () => {
  const { offer } = proposed({ task: "Auth refactor", rounds: 2 });
  for (const asking of ["do you approve this fix", "do I approve this fix", "you approve this fix", "yes 2.2 rounds", "yes, 2.5 rounds", "yes, 1,2 rounds", "yes, 20 rounds", "yes, .2 rounds", "yes .2"]) {
    assert.notEqual(fixApprovalRefusal(pendingOf(offer, [asking])), null, asking);
  }
  for (const fine of ["yes, two rounds", "yes, 2 rounds.", "yes, 2.", "Thank you, go ahead", "yes, add 2 more rounds!"]) {
    assert.equal(fixApprovalRefusal(pendingOf(offer, [fine])), null, fine);
  }
});

test("the conversation handler submits one exact scoped request and relays the daemon's receipt or refusal", async t => {
  t.after(stopWorkflowFix);
  const fix: HomeDispatchFix = {
    id: "skip-stage:build", requestId: "recovery-run-1:stage-attempt-1",
    contract: SCOPED_STAGE_FIX_CONTRACT, label: "Skip Build and rerun", role: "primary",
    explanation: "Starts round 4 and grants one repair round. Skips Build for the rest of this run.",
    confirmation: null, runnable: true,
  };
  const candidate = {
    taskId: "t-auth", title: "Auth refactor", inThisRepo: true, kind: "ship", state: "blocked",
    origin: "dashboard", changedAt: 1, canMessage: false, agent: "claude", runtime: null,
    run: { workflowId: "wf", slug: "review", version: 1, status: "blocked", phase: "infrastructure_error",
      step: 3, of: 2, checks: [], blockedReason: "Command timed out", reviewers: [], runId: "run-1", fixes: [fix] },
  };
  const registration: HomeSessionRegistrationAnswer = {
    sessionId: CALLER.sessionId, repoRoot: CALLER.cwd, created: true, offerLauncher: false, launcherMenu: true,
    counts: { running: 0, waiting: 1 }, daemonVersion: "2.7.0", minModApi: 1, dashboardUrl: "http://127.0.0.1:7317",
  };
  const inbox = { items: [candidate], needsYou: [candidate.taskId], dashboardOnly: 0,
    counts: Object.fromEntries(INBOX_STATES.map(state => [state, Number(state === "blocked")])),
    slots: { used: 0, ceiling: 20 } };
  const receipt = "Round 4 queued. Build skipped for the remaining rounds of this run.";
  const reason = "The checkout or staged evidence changed. Nothing was changed.";
  let response = { status: 200, text: JSON.stringify({
    ok: true, fixId: fix.id, runId: "run-1", idempotent: false, status: "capturing", phase: "capturing", receipt,
  }) };
  const requests: unknown[] = [];
  const engine = {
    tool: { register: async () => ({ tool: "workflow_fix" }) },
    env: { get: async (name: string) => name === "MISSION_API_TOKEN" ? "fixture-token" : undefined },
    clock: { after: () => ({ cancel() {} }) },
    http: {
      async fetch(url: string, init: { method: string; body?: string }) {
        const path = new URL(url);
        if (path.pathname === "/dispatch/inbox") {
          assert.equal(path.searchParams.get("fixContract"), SCOPED_STAGE_FIX_CONTRACT);
          assert.equal(path.searchParams.get("session"), CALLER.sessionId);
          return { status: 200, text: JSON.stringify(inbox) };
        }
        assert.equal(path.pathname, "/dispatch/workflow-fixes");
        assert.equal(init.method, "POST");
        requests.push(JSON.parse(init.body!));
        return response;
      },
    },
  } as unknown as EngineInterface;
  startWorkflowFix({
    fetcher: { baseUrl: registration.dashboardUrl, fetch: async () => assert.fail("Use the engine transport") },
    session: CALLER,
    register: async () => ({ kind: "ok", value: registration }),
  });
  await workflowFixRegistered(engine, registration);

  for (const expected of [receipt, `${reason} Tell the person; do not try another way.`]) {
    const count = requests.length;
    const proposal = await workflowFixTool(engine, { task: candidate.title, fix: fix.id });
    assert.ok(proposal.includes(fix.explanation));
    const confirm = /confirm: "(mcfix-\d+)"/.exec(proposal)?.[1];
    assert.ok(confirm);
    assert.match(await workflowFixTool(engine, { confirm }), /has not replied/);
    assert.equal(requests.length, count);
    workflowFixPromptSubmitted({ text: "yes, go ahead", origin: { kind: "composer" } });
    assert.equal(await workflowFixTool(engine, { confirm }), expected);
    assert.deepEqual(requests.slice(count), [{
      ...CALLER, taskId: candidate.taskId, runId: candidate.run.runId,
      fixId: fix.id, requestId: fix.requestId, contract: SCOPED_STAGE_FIX_CONTRACT,
    }]);
    response = { status: 409, text: JSON.stringify({ code: "refused", error: reason }) };
  }
});
