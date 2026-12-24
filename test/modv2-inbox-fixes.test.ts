import assert from "node:assert/strict";
import test from "node:test";
import type { DaemonResult } from "../src/mod/client.ts";
import { SCOPED_STAGE_FIX_CONTRACT, type HomeDispatchFix, type HomeDispatchFixResult, type HomeDispatchInbox } from "../src/shared/home-dispatch.ts";
import { spansText } from "../src/mod/pane/roles.ts";
import { needsYouCard, roundsLine, sessionCard } from "../src/modv2/hooks/inbox-card.ts";
import { createInboxController, type InboxControllerDeps } from "../src/modv2/hooks/inbox-controller.ts";
import { FIX_STALE_TEXT, fixDoneText, grantCount, type FixTarget } from "../src/modv2/hooks/inbox-fixes.ts";
import { groupInbox } from "../src/modv2/hooks/inbox-model.ts";
import { inboxNodes, type InboxActions, type InboxNode, type InboxSnapshot } from "../src/modv2/hooks/inbox-view.ts";
import { proposeFix } from "../src/modv2/hooks/workflow-fix-tool.ts";
import { inbox, item, run } from "./helpers/modv2-inbox-fixtures.ts";

// The pane's workflow fixes: what a blocked run's card draws, and what pressing a control sends.
// The pane draws only what the daemon offered, so every fixture here is an offer.

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};
const ok = <T,>(value: T): DaemonResult<T> => ({ kind: "ok", value });

const GRANT: HomeDispatchFix = {
  id: "grant-rounds",
  role: "primary",
  label: "Grant 2 more rounds",
  explanation: "This run used every repair round its budget allowed, so it stopped.",
  confirmation: { title: "Grant 2 more repair rounds", body: "Granting 2 more lets the review carry on.", confirmLabel: "Grant the rounds", confirmHint: "Raises this run's budget only", danger: false },
  runnable: true,
  requestId: "recovery-run-1:review:15-grant-rounds",
  grant: { suggested: 2, min: 1, max: 5 },
};

const RESTART: HomeDispatchFix = {
  id: "restart",
  role: "alternative",
  label: "Restart the workflow",
  explanation: "Starts the whole workflow again from its first stage.",
  confirmation: null,
  runnable: false,
  reason: "Restarting is done from the dashboard.",
};

const PLAIN: HomeDispatchFix = {
  id: "retry",
  role: "alternative",
  label: "Retry the stage",
  explanation: "Runs the last stage again.",
  confirmation: null,
  runnable: true,
  requestId: "recovery-run-1:review:15-retry",
};

const PHRASE: HomeDispatchFix = {
  ...PLAIN,
  id: "danger",
  label: "Discard the evidence",
  requestId: "recovery-run-1:review:15-danger",
  confirmation: { title: "Discard the evidence", body: "This cannot be undone.", confirmLabel: "Discard", confirmHint: "Final", danger: true, requirePhrase: "discard it" },
};

function blocked(fixes: HomeDispatchFix[], overrides: Partial<ReturnType<typeof run>> = {}) {
  return item({
    taskId: "t1",
    title: "fix-auth-bug",
    state: "blocked",
    run: run({ status: "blocked", step: 15, of: 15, blockedReason: "no repair rounds left", runId: "run-1", fixes, ...overrides }),
  });
}

const target = (fix: HomeDispatchFix): FixTarget => ({ taskId: "t1", runId: "run-1", fixId: fix.id, requestId: fix.requestId! });

/** The pane as a person reads it, one line a node; a card's controls are indented under it. */
function read(nodes: readonly InboxNode[]): string[] {
  return nodes.flatMap((node) => {
    switch (node.kind) {
      case "text":
        return [spansText(node.line.spans)];
      case "button":
        return [`[${node.button.spans ? spansText(node.button.spans) : node.button.label}]`];
      case "card":
        return [spansText(node.card.heading), ...node.card.lines.map((line) => `  ${spansText(line)}`), ...read(node.controls ?? []).map((line) => `  ${line}`)];
      case "input":
        return [`<${node.input.placeholder}>`];
      default:
        return [];
    }
  });
}

const calls: unknown[] = [];
const actions = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => void calls.push({ [String(name)]: args }) }) as InboxActions;

function snapshot(items: ReturnType<typeof blocked>[], extra: Partial<InboxSnapshot> = {}): InboxSnapshot {
  return {
    health: "live",
    sections: groupInbox(inbox(items, items.map((i) => i.taskId)), []),
    dashboardUrl: "http://127.0.0.1:7317/",
    tab: "needs-you",
    now: 10_000,
    chat: null,
    notice: null,
    answering: null,
    answerDrafts: new Map(),
    changing: null,
    changeDrafts: new Map(),
    acting: null,
    shortcuts: { chords: new Map(), sheet: false },
    ...extra,
  };
}

const buttons = (nodes: readonly InboxNode[]) =>
  nodes.flatMap((node) => (node.kind === "card" ? (node.controls ?? []) : [node])).flatMap((node) => (node.kind === "button" ? [node.button] : []));

test("A run blocked at 15 of 15 shows the grant first with its suggested count, then the other fixes, each explained", () => {
  const lines = read(inboxNodes(snapshot([blocked([GRANT, PLAIN, RESTART])]), 60, actions));
  const grant = lines.findIndex((line) => line.includes("Fix Grant 2 more rounds"));
  const retry = lines.findIndex((line) => line.includes("Or  Retry the stage"));
  assert.ok(grant !== -1 && retry > grant, lines.join("\n"));
  assert.ok(lines.some((line) => line.includes("This run used every repair round")), "the explanation is read before it is run");
  assert.ok(lines.some((line) => line.includes("Rounds to add: 2 (1 to 5)")));
  assert.ok(lines.some((line) => line.includes("[Grant 2 rounds]")));
  assert.ok(lines.some((line) => line.includes("rounds ●●●●●●●●●●●●●●● R15/15 · no repairs left")), "a spent budget with a fix to run needs attention");
});

test("A dashboard-only fix shows its reason and the pointer, and has no control", () => {
  const nodes = inboxNodes(snapshot([blocked([GRANT, RESTART])]), 60, actions);
  const lines = read(nodes);
  assert.ok(lines.some((line) => line.includes("Restart the workflow")));
  assert.ok(lines.some((line) => line.includes("Restarting is done from the dashboard.")));
  assert.ok(lines.some((line) => line.includes("Do this one in Mission Control ↗")));
  assert.ok(!buttons(nodes).some((button) => button.label.includes("Restart")), "nothing to press");
});

test("The pane and conversation agree on guidance for unavailable fixes", () => {
  const update = "Update Mission Control and the session client to choose this scoped workflow fix.";
  const cases = [
    { fix: { ...RESTART, link: "Open Workflow Settings" }, reason: RESTART.reason!, dashboard: true },
    { fix: { ...PLAIN, id: "skip-stage:build" }, reason: update, dashboard: false },
    { fix: { ...PLAIN, id: "recover-check", contract: "scoped-stage-v99" }, reason: update, dashboard: false },
    { fix: { ...RESTART, id: "recover-check", contract: SCOPED_STAGE_FIX_CONTRACT,
      reason: "This fix requires a newer session client." }, reason: "This fix requires a newer session client.", dashboard: false },
  ];
  for (const { fix, reason, dashboard } of cases) {
    const task = { ...blocked([fix]), inThisRepo: true };
    const nodes = inboxNodes(snapshot([task]), 100, actions);
    const pane = read(nodes).map(line => line.trim());
    assert.ok(pane.includes(reason), fix.id);
    assert.equal(pane.includes("Open Workflow Settings"), dashboard, fix.id);
    assert.ok(!pane.includes("Do this one in Mission Control ↗"), fix.id);
    assert.ok(!buttons(nodes).some(button => button.key?.startsWith("fix:")), fix.id);

    const reading = inbox([task]);
    for (const input of [{ task: task.title }, { task: task.title, fix: fix.id }]) {
      const reply = proposeFix(reading, input);
      assert.ok("answer" in reply, fix.id);
      assert.ok(reply.answer.includes(reason), fix.id);
      assert.equal(reply.answer.includes("dashboard only"), dashboard, fix.id);
      assert.equal(reply.answer.includes("Open the run in the Mission Control dashboard."), dashboard && !!input.fix, fix.id);
    }
  }
});

test("No fix button takes a hotkey, so no single key runs a fix", () => {
  const withConfirm = snapshot([blocked([GRANT, PLAIN, PHRASE])], { fixes: { counts: new Map(), confirming: GRANT.requestId!, phrase: "", running: null } });
  for (const shown of [snapshot([blocked([GRANT, PLAIN])]), withConfirm]) {
    for (const button of buttons(inboxNodes(shown, 60, actions)).filter((candidate) => candidate.key?.startsWith("fix"))) {
      assert.equal(button.hotkey, undefined, button.key);
    }
  }
});

test("The count buttons dim at the ends of the range the daemon offered", () => {
  const at = (n: number) => buttons(inboxNodes(snapshot([blocked([GRANT])], { fixes: { counts: new Map([[GRANT.requestId!, n]]), confirming: null, phrase: "", running: null } }), 60, actions));
  assert.equal(at(1).find((b) => b.key?.startsWith("fix-less"))?.dim, true);
  assert.equal(at(1).find((b) => b.key?.startsWith("fix-more"))?.dim, undefined);
  assert.equal(at(5).find((b) => b.key?.startsWith("fix-more"))?.dim, true);
  assert.equal(grantCount(GRANT, 99), 5);
  assert.equal(grantCount(GRANT, 0), 1);
});

test("A fix with a confirmation shows it, with Cancel; a phrase fix draws the field and says the phrase", () => {
  const open = (fix: HomeDispatchFix) => read(inboxNodes(snapshot([blocked([fix])], { fixes: { counts: new Map(), confirming: fix.requestId!, phrase: "", running: null } }), 60, actions));
  const grant = open(GRANT);
  assert.ok(grant.some((line) => line.includes("Grant 2 rounds")), "titled for the count the request sends");
  assert.ok(grant.some((line) => line.includes("[Grant the rounds]")));
  assert.ok(grant.some((line) => line.includes("[Cancel]")));
  const phrase = open(PHRASE);
  assert.ok(phrase.some((line) => line.includes('Type "discard it" to confirm.')));
  assert.ok(phrase.some((line) => line.includes("<Type the phrase>")));
});

test("While a fix is on its way it reads Running… and dims", () => {
  const nodes = inboxNodes(snapshot([blocked([PLAIN])], { fixes: { counts: new Map(), confirming: null, phrase: "", running: PLAIN.requestId! } }), 60, actions);
  const button = buttons(nodes).find((candidate) => candidate.key?.startsWith("fix:"));
  assert.equal(button?.label, "Running…");
  assert.equal(button?.dim, true);
});

test("A result is one Dismiss button under its card, and a notice with no card is drawn at the top", () => {
  const underCard = inboxNodes(snapshot([blocked([PLAIN])], { notice: { tone: "error", text: "Nope.", taskId: "t1" } }), 60, actions);
  assert.equal(underCard.filter((node) => node.kind === "button" && node.button.key === "notice:dismiss").length, 0, "not at the top");
  const inCard = buttons(underCard).find((button) => button.key === "notice:dismiss");
  assert.ok(inCard, "inside the card");
  assert.equal(inCard.label, "Dismiss");
  assert.match(spansText(inCard.spans ?? []), /^Nope\./);
  void inCard.press();
  assert.deepEqual(calls.at(-1), { dismissNotice: [] });
  const top = inboxNodes(snapshot([blocked([PLAIN])], { tab: "sessions", notice: { tone: "ok", text: "Done.", taskId: "t1" } }), 60, actions);
  assert.ok(top.some((node) => node.kind === "button" && node.button.key === "notice:dismiss"));
  // Every notice is a status notice, so a settled send is dismissible too, with no opt-in.
  const sent = inboxNodes(snapshot([blocked([PLAIN])], { tab: "sessions", notice: { tone: "ok", text: "Sent." } }), 60, actions);
  assert.ok(sent.some((node) => node.kind === "button" && node.button.key === "notice:dismiss"));
});

test("With Headless mode off a notice stays the plain text line it was, with no Dismiss button", () => {
  const off = snapshot([blocked([PLAIN])], { tab: "sessions", shortcuts: null, notice: { tone: "ok", text: "Sent to Steve." } });
  const nodes = inboxNodes(off, 60, actions);
  assert.ok(!buttons(nodes).some((button) => button.key === "notice:dismiss"), "no dismiss control");
  assert.ok(read(nodes).includes("Sent to Steve."), "the text is still there");
  assert.ok(!read(nodes).some((line) => line.includes("Dismiss")));
});

test("A spent budget on a cancelled run shows its result and no warning, and a fix-less card draws nothing extra", () => {
  const cancelled = item({ taskId: "t2", title: "old", state: "blocked", run: run({ status: "cancelled", step: 3, of: 3 }) });
  const lines = needsYouCard(cancelled, 60, 10_000, true).lines.map((line) => spansText(line));
  assert.ok(lines.includes("rounds ●●● R3/3 · cancelled"));
  assert.ok(!lines.some((line) => line.includes("no repairs left")));
  assert.deepEqual(read(inboxNodes(snapshot([cancelled]), 60, actions)).filter((line) => /^\s+(Fix|Or ) /.test(line)), []);
});

// ── The controller ──────────────────────────────────────────────────────────

function harness(options: { inboxes?: HomeDispatchInbox[]; fix?: InboxControllerDeps["fix"]; headless?: boolean } = {}) {
  const sent: Parameters<InboxControllerDeps["fix"]>[0][] = [];
  const reads = options.inboxes ?? [inbox([blocked([GRANT, PLAIN, PHRASE])], ["t1"])];
  let read = 0;
  const deps: InboxControllerDeps = {
    register: async () => ok({ sessionId: "s", repoRoot: null, created: true, offerLauncher: false, counts: { running: 0, waiting: 0 }, daemonVersion: "2", minModApi: 1, dashboardUrl: "http://127.0.0.1:7317/", keyboardShortcuts: options.headless ?? true }),
    inbox: async () => ok(reads[Math.min(read++, reads.length - 1)]!),
    residents: async () => ok({ residents: [] }),
    transcript: async () => ({ kind: "error", status: 404 }),
    launchContext: async () => ({ kind: "error", status: 404 }),
    send: async () => ok({ ok: true as const, at: 1 }),
    answer: async () => ({ kind: "error", status: 500 }),
    residentAction: async () => ok({}),
    fix: async (request) => {
      sent.push(request);
      return options.fix ? options.fix(request) : ok<HomeDispatchFixResult>({ ok: true, fixId: request.fixId, runId: request.runId, idempotent: false, status: "running", phase: "review", ...(request.rounds !== undefined ? { rounds: request.rounds as number } : {}) });
    },
    after: () => ({ cancel: () => undefined }),
    now: async () => 50_000,
    redraw: () => undefined,
    log: () => undefined,
  };
  const ctl = createInboxController(deps);
  return { ctl, sent, start: async () => { ctl.setShown(true); await settle(); } };
}

const running = (): HomeDispatchInbox => inbox([item({ taskId: "t1", title: "fix-auth-bug", state: "running", run: run({ status: "running", step: 15, of: 18, runId: "run-1" }) })], []);

test("The count moves one at a time and never leaves 1 to the allowed maximum", async () => {
  const { ctl, start } = harness();
  await start();
  const count = () => ctl.snapshot().fixes!.counts.get(GRANT.requestId!);
  for (let i = 0; i < 10; i++) ctl.fixCount(target(GRANT), -1);
  assert.equal(count(), 1);
  for (let i = 0; i < 10; i++) ctl.fixCount(target(GRANT), 1);
  assert.equal(count(), 5);
});

test("Changing the count to 3 and confirming the grant sends 3 rounds, then the card shows the run active and the fixes gone", async () => {
  const { ctl, sent, start } = harness({ inboxes: [inbox([blocked([GRANT, PLAIN])], ["t1"]), running()] });
  await start();
  ctl.fixCount(target(GRANT), 1);
  assert.equal(ctl.snapshot().fixes!.counts.get(GRANT.requestId!), 3);
  await ctl.fixAsk(target(GRANT));
  assert.deepEqual(sent, [], "asking opens the confirmation and sends nothing");
  assert.equal(ctl.snapshot().fixes!.confirming, GRANT.requestId);
  await ctl.fixRun(target(GRANT), null);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { taskId: "t1", runId: "run-1", fixId: "grant-rounds", requestId: GRANT.requestId, rounds: 3 });
  const snap = ctl.snapshot();
  assert.equal(snap.notice?.tone, "ok");
  assert.match(snap.notice?.text ?? "", /Added 3 rounds to "fix-auth-bug"\. The run is active again\./);
  assert.equal(snap.sections?.items[0]?.run?.fixes, undefined, "the fixes disappear with the next read");
  assert.equal(snap.fixes!.confirming, null);
});

test("Backing out of a confirmation sends nothing", async () => {
  const { ctl, sent, start } = harness();
  await start();
  await ctl.fixAsk(target(GRANT));
  ctl.fixCancel();
  assert.equal(ctl.snapshot().fixes!.confirming, null);
  assert.deepEqual(sent, []);
});

test("A fix without a confirmation runs on the one deliberate press, with no count", async () => {
  const { ctl, sent, start } = harness();
  await start();
  await ctl.fixAsk(target(PLAIN));
  assert.deepEqual(sent, [{ taskId: "t1", runId: "run-1", fixId: "retry", requestId: PLAIN.requestId }]);
});

test("A fix that asks for a phrase is not sent until exactly that phrase is typed", async () => {
  const { ctl, sent, start } = harness();
  await start();
  await ctl.fixAsk(target(PHRASE));
  assert.deepEqual(sent, []);
  await ctl.fixRun(target(PHRASE), "discard");
  await ctl.fixRun(target(PHRASE), null);
  assert.deepEqual(sent, [], "a wrong or empty phrase sends nothing");
  assert.match(ctl.snapshot().notice?.text ?? "", /Type the phrase "discard it" exactly/);
  ctl.setFixPhrase("discard it");
  await ctl.fixRun(target(PHRASE), null);
  // `assert.deepEqual` above narrowed `sent` to never[]; read it back as what it is.
  const requests = sent as Parameters<InboxControllerDeps["fix"]>[0][];
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.confirmPhrase, "discard it");
});

test("A second press while a fix is in flight sends nothing more", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { ctl, sent, start } = harness({
    fix: async (request) => {
      await gate;
      return ok<HomeDispatchFixResult>({ ok: true, fixId: request.fixId, runId: request.runId, idempotent: false, status: "running", phase: null });
    },
  });
  await start();
  const first = ctl.fixAsk(target(PLAIN));
  await settle();
  assert.equal(ctl.snapshot().fixes!.running, PLAIN.requestId);
  await ctl.fixAsk(target(PLAIN));
  await ctl.fixRun(target(PLAIN), null);
  assert.equal(sent.length, 1);
  release?.();
  await first;
  assert.equal(ctl.snapshot().fixes!.running, null);
});

test("A run fixed elsewhere first answers stale: the pane says it moved on, reads again, and grants nothing", async () => {
  const { ctl, sent, start } = harness({
    inboxes: [inbox([blocked([GRANT])], ["t1"]), running()],
    fix: async () => ({ kind: "error", status: 409, code: "stale", message: "This run has moved on since the fix was offered." }),
  });
  await start();
  await ctl.fixAsk(target(GRANT));
  await ctl.fixRun(target(GRANT), null);
  assert.equal(sent.length, 1);
  const snap = ctl.snapshot();
  assert.equal(snap.notice?.text, FIX_STALE_TEXT);
  assert.equal(snap.sections?.items[0]?.run?.fixes, undefined, "the card is read again");
});

test("Any other refusal shows the daemon's reason in place", async () => {
  const { ctl, start } = harness({ fix: async () => ({ kind: "error", status: 400, code: "bad_count", message: "Rounds must be a whole number from 1 to 5. Nothing was changed." }) });
  await start();
  await ctl.fixAsk(target(GRANT));
  await ctl.fixRun(target(GRANT), null);
  const { notice } = ctl.snapshot();
  assert.equal(notice?.tone, "error");
  assert.equal(notice?.text, "Rounds must be a whole number from 1 to 5. Nothing was changed.");
  assert.equal(notice?.taskId, "t1", "drawn under the card it is about");
  ctl.dismissNotice();
  assert.equal(ctl.snapshot().notice, null);
});

test("A fix no longer on the list is not sent", async () => {
  const { ctl, sent, start } = harness({ inboxes: [running()] });
  await start();
  await ctl.fixAsk(target(PLAIN));
  await ctl.fixRun(target(PLAIN), null);
  assert.deepEqual(sent, []);
  assert.match(ctl.snapshot().notice?.text ?? "", /no longer on offer/);
});

test("A dashboard-only fix cannot be sent even if asked for", async () => {
  const { ctl, sent, start } = harness({ inboxes: [inbox([blocked([GRANT, RESTART])], ["t1"])] });
  await start();
  await ctl.fixAsk({ taskId: "t1", runId: "run-1", fixId: "restart", requestId: "anything" });
  assert.deepEqual(sent, []);
});

test("A grant that leaves the run blocked on something else says so instead of reading as a failure", () => {
  const done = (status: HomeDispatchFixResult["status"], idempotent = false) =>
    fixDoneText("fix-auth-bug", GRANT, { ok: true, fixId: "grant-rounds", runId: "run-1", idempotent, rounds: 3, status, phase: "review" });
  assert.match(done("blocked"), /^Added 3 rounds to "fix-auth-bug"\. The run is still blocked; its card shows what it offers now\.$/);
  assert.match(done("completed"), /The run is completed\.$/);
  assert.match(done("running", true), /already run, so nothing more was applied\. The run is active again\.$/);
});

test("With Headless mode off nothing about the cards changes: no rounds line on Needs you, and a spent budget keeps its warning", () => {
  const off = snapshot([blocked([GRANT])], { shortcuts: null });
  const lines = read(inboxNodes(off, 60, actions));
  assert.ok(!lines.some((line) => /rounds [●○]/.test(line)), "Needs you gains no rounds line");
  assert.deepEqual(needsYouCard(blocked([]), 60, 10_000).lines.map((line) => spansText(line)).filter((line) => line.startsWith("rounds")), []);
  // The line itself, unaware of fixes, is what it was: always the warning when spent, never a result word.
  assert.equal(spansText(roundsLine({ step: 3, of: 3 })!), "rounds ●●● R3/3 · no repairs left");
  assert.equal(spansText(roundsLine({ step: 3, of: 3, status: "cancelled" })!), "rounds ●●● R3/3 · no repairs left");
  // And a Running card is unchanged too.
  const running = item({ taskId: "r", title: "r", state: "running", run: run({ status: "running", step: 3, of: 3 }) });
  assert.ok(sessionCard(running, 60).lines.some((line) => spansText(line) === "rounds ●●● R3/3 · no repairs left"));
});

test("The confirmation names the count the request will send, and says when its text was written for another", () => {
  const open = (count: number) => read(inboxNodes(snapshot([blocked([GRANT])], { fixes: { counts: new Map([[GRANT.requestId!, count]]), confirming: GRANT.requestId!, phrase: "", running: null } }), 60, actions));
  const three = open(3);
  assert.ok(three.some((line) => line.includes("Grant 3 rounds")), "title follows the chosen count");
  assert.ok(!three.some((line) => line.includes("Grant 2 more repair rounds")), "the daemon's count-bearing title is not shown for another count");
  assert.match(three.join(" ").replace(/\s+/g, " "), /written for 2 rounds\. This adds 3 rounds\./);
  assert.ok(!open(2).some((line) => line.includes("written for")), "no note at the suggested count");
});

test("With Headless mode off no fix is drawn or sent, even from a read kept from before it went off", async () => {
  const kept = snapshot([blocked([GRANT, PLAIN])], { shortcuts: null });
  assert.ok(!read(inboxNodes(kept, 60, actions)).some((line) => line.includes("Grant 2 rounds") || line.includes("Fix ")));
  const { ctl, sent, start } = harness({ headless: false });
  await start();
  await ctl.fixAsk(target(PLAIN));
  await ctl.fixRun(target(GRANT), null);
  assert.deepEqual(sent, []);
});

test("A list poll that began before a fix cannot put its older inbox back over the post-fix read", async () => {
  const older = inbox([blocked([GRANT, PLAIN])], ["t1"]);
  const newer = running();
  const held: Array<(value: DaemonResult<HomeDispatchInbox>) => void> = [];
  const timers: Array<() => void> = [];
  let calls = 0;
  const deps: InboxControllerDeps = {
    register: async () => ok({ sessionId: "s", repoRoot: null, created: true, offerLauncher: false, counts: { running: 0, waiting: 0 }, daemonVersion: "2", minModApi: 1, dashboardUrl: "http://127.0.0.1:7317/", keyboardShortcuts: true }),
    inbox: () => {
      calls += 1;
      // Read 1 paints the card, read 2 is a scheduled poll held in flight, read 3 follows the fix.
      if (calls === 2) return new Promise((resolve) => held.push(resolve));
      return Promise.resolve(ok(calls === 1 ? older : newer));
    },
    residents: async () => ok({ residents: [] }),
    transcript: async () => ({ kind: "error", status: 404 }),
    launchContext: async () => ({ kind: "error", status: 404 }),
    send: async () => ok({ ok: true as const, at: 1 }),
    answer: async () => ({ kind: "error", status: 500 }),
    residentAction: async () => ok({}),
    fix: async (request) => ok<HomeDispatchFixResult>({ ok: true, fixId: request.fixId, runId: request.runId, idempotent: false, status: "running", phase: "review" }),
    after: (_ms, fn) => {
      timers.push(fn);
      return { cancel: () => undefined };
    },
    now: async () => 50_000,
    redraw: () => undefined,
    log: () => undefined,
  };
  const ctl = createInboxController(deps);
  ctl.setShown(true);
  await settle();
  assert.ok(ctl.snapshot().sections?.items[0]?.run?.fixes, "the first read shows the fixes");
  timers.shift()?.();
  await settle();
  assert.equal(held.length, 1, "the scheduled poll is in flight");
  await ctl.fixRun(target(GRANT), null);
  assert.equal(ctl.snapshot().sections?.items[0]?.run?.fixes, undefined, "the post-fix read took hold");
  held[0]!(ok(older));
  await settle();
  assert.equal(ctl.snapshot().sections?.items[0]?.run?.fixes, undefined, "the older poll was dropped");
});
