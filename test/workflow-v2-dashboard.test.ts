import assert from "node:assert/strict";
import { existsSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkflowV2RunDetails } from "../src/shared/workflow-v2/details.ts";
import type { WorkflowRunSummary } from "../src/shared/workflow.ts";
import { tempDir } from "./temp-root.mjs";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";

const home = tempDir("mission-workflow-v2-dashboard-");
process.env.MISSION_HOME = home;

const { closeDb } = await import("../src/server/db.ts");
const { cleanUp } = await import("../src/server/workflows-v2/cleanup.ts");
const { workflowAttentionStops } = await import("../src/shared/alerts.ts");
const { workflowInboxRows } = await import("../src/shared/inbox/fold.ts");
const { snoozableAsk, snoozeMeanwhileSince } = await import("../src/shared/review-snooze.ts");
const { V2_RUN_SECTIONS } = await import("../src/web/workflows-v2/sections.ts");
const { WorkflowBoundWait } = await import("../src/web/components/session-bits.tsx");
const { memberStatus } = await import("../src/web/workflows-v2/ladder.ts");

const fixture = createV2Fixture;
after(async () => {
  await (await fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const details = (f: V2Fixture): WorkflowV2RunDetails => f.v2.run.details(f.run().id)!;

/** The run page as text: every section, in order, without its tags. */
function page(f: V2Fixture): string {
  const props = { details: details(f), session: f.session(), busy: null, refused: null, clearRefused: () => {}, act: async () => true, onOpenSession: () => {} };
  return V2_RUN_SECTIONS.map(({ Section }) => renderToStaticMarkup(createElement(Section, props))).join("\n")
    .replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
}

test("the run page says where the run stands, with the buttons that work now", async () => {
  const f = await fixture({ stages: [["Ann", "Bob"], ["Cy"]], repairRounds: 1 });
  f.bind();
  await f.submit("First.");
  let text = page(f);
  assert.match(text, /Round 1 is being reviewed by Ann and Bob\./);
  assert.match(text, /Ann .*Reviewing/);
  assert.match(text, /Cy .*Not yet/);
  assert.match(text, /Stop/);
  assert.doesNotMatch(text, /Submit now|Review again|Open findings|Message for the session/);

  f.judges.fail("Ann");
  f.judges.pass("Bob");
  await f.pass();
  text = page(f);
  assert.match(text, /The session has just stopped\. If it doesn't submit, it is reminded once\./);
  assert.match(text, /Open findings Fix Ann Ann, round 1 app\.txt:1 Ann says why\./);
  assert.match(text, /Changes asked/);
  assert.match(text, /Submit now/);
  assert.match(text, /What happened .*The findings of round 1 go back to the session\./);
  f.hook("UserPromptSubmit", f.typed[0]!);
  assert.match(page(f), /The session is making the changes from round 1\. It submits when it is done/);
  f.hook("Stop");

  await f.submit("Second.");
  assert.equal(memberStatus(details(f).stages[0]![1]!, true).label, "Passed in round 1");
  f.judges.fail("Ann");
  assert.match(page(f), /Repair rounds used up\. Answer the card in the inbox\./);
  await f.choose("accept");
  text = page(f);
  assert.match(text, /Accepted by you after round 2\./);
  assert.match(text, /Notes/);
  assert.match(text, /Review again/);
  assert.doesNotMatch(text, /Submit now/);

  // After the end only a step you asked for again is shown, by the rule the daemon sends it by.
  const over = details(f);
  assert.deepEqual(over.rounds.map((round) => round.round), [2, 1]);
  assert.equal(over.endedAt, f.run().endedAt);
  const Messages = V2_RUN_SECTIONS.find(({ Section }) => Section.name === "MessagesSection")!.Section;
  const shown = (createdAt: number, kind: "step" | "findings" = "step") => renderToStaticMarkup(createElement(Messages, {
    details: { ...over, messages: [{ ...over.messages[0]!, kind, state: "preview", createdAt }] },
    session: f.session(), busy: null, refused: null, clearRefused: () => {}, act: async () => true, onOpenSession: () => {},
  }));
  assert.equal(shown(over.endedAt! - 1), "", "sent before the end of a run that is over");
  assert.match(shown(over.endedAt!), /Message for the session/, "sent in the millisecond it ended");
  assert.equal(shown(over.endedAt! + 1, "findings"), "", "only a step can be asked for again");
});

test("the run page shows what each Command ran, how it ended, and its last answer when it isn't run again", async () => {
  const f = await fixture({ stages: [[{ id: "test", kind: "check", slot: "test" }], ["Ann"]] });
  f.setCommand("test", ["sh", "-c", "cat app.txt; ! grep -q bad app.txt"], { maxRuns: 2 });
  writeFileSync(join(f.repo, "app.txt"), "bad\n");
  f.bind();
  const submit = async (): Promise<string> => {
    await f.submit();
    assert.match(page(f), /Test Command is running in round \d\..*Test Command Running/);
    await f.commandsDone();
    if (f.run().state === "working") await f.pass(11_000);
    return page(f);
  };
  let text = await submit();
  assert.match(text, /Test Command Failed/);
  assert.match(text, /Exit code 1 · Under a second/);
  assert.match(text, /Open findings .* exited 1 Test Command, round 1 .* bad /);
  assert.match(text, /Show output/);

  writeFileSync(join(f.repo, "app.txt"), "good\n");
  text = await submit();
  assert.match(text, /Commands Test Command Passed sh -c [^·]*Exit code 0 · Under a second/);
  f.judges.fail("Ann");
  await f.pass(11_000);
  await f.submit();
  await f.commandsDone();
  assert.match(page(f), /Test Command Skipped It already ran twice in this run, and 2 runs are allowed\. This is what it said in round 2: sh -c [^·]*Exit code 0/);
});

test("the session's card says what its workflow waits for, before a run and when a run can't go on", async () => {
  const f = await fixture({ stages: [["Ann"]] });
  f.bind();
  const card = () => renderToStaticMarkup(createElement(WorkflowBoundWait, { binding: f.v2.bindingSummaries()[0]! }))
    .replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
  assert.match(card(), /^Reviews \S+ The session has just stopped\. If it doesn't submit, it is reminded once\. That is in 2m\.$/);
  f.registry.setSessionPause(f.session().id, { phase: "frozen", stopped: true } as never);
  assert.match(card(), /You paused the session\.$/);
  f.registry.setSessionPause(f.session().id, null);
  await f.submit();
  assert.equal(card(), "", "the run has a page of its own");
  f.judges.fail("Ann");
  await f.pass(11_000);
  assert.equal(card(), "");
  f.said.end = "unseen";
  await f.pass(1_000);
  assert.match(card(), /can't see how this session's turns end/);
});

test("a run that asks is in the inbox once, as its card", async () => {
  const f = await fixture({ stages: [["Ann"]], repairRounds: 0 });
  f.bind();
  await f.submit();
  f.judges.fail("Ann");
  const [summary] = f.v2.runs();
  assert.equal(summary!.attention?.need, "hard");
  const asOnV1: WorkflowRunSummary = { ...summary!, engine: undefined };
  const sessions = [f.session()];
  const rows = (run: WorkflowRunSummary) =>
    workflowInboxRows({ workflowRuns: [run] }, new Map(sessions.map((session) => [session.id, session]))).workflowRows.length;
  assert.deepEqual([rows(summary!), rows(asOnV1)], [0, 1]);
  const alerts = (run: WorkflowRunSummary) => workflowAttentionStops({ sessions, workflowRuns: [run] } as Parameters<typeof workflowAttentionStops>[0]).size;
  assert.deepEqual([alerts(summary!), alerts(asOnV1)], [0, 1]);

  const card = f.card()!;
  assert.equal(snoozableAsk(card), true);
  assert.equal(snoozeMeanwhileSince(card, { mode: "hold", optionId: null }), "The run has waited for your answer.");
});

test("cleanup follows the workflow retention limits, and leaves open runs and the newest run alone", async () => {
  const f = await fixture({ stages: [["Ann"]] });
  f.bind();
  const limits = { rawEvidenceDays: 2, completedRunDays: 5, maxCompletedRuns: 0 };
  const clean = () => cleanUp(f.v2.run, f.v2.files, { mode: "smart", limits } as unknown as Parameters<typeof cleanUp>[2]);
  await f.submit("First.", [{ command: "npm test", exitCode: 0, output: "all good" }]);
  const first = f.run();
  const kept = f.store.evidence.all("1")[0]!.sha256!;
  const old = () => utimesSync(f.v2.files.path(kept), new Date(0), new Date(0));
  old();
  await f.pass(3 * 86_400_000);
  await clean();
  assert.ok(existsSync(f.v2.files.path(kept)), "an open run keeps everything, however old");

  f.judges.pass("Ann");
  await f.pass(3 * 86_400_000);
  old();
  await clean();
  assert.equal(existsSync(f.v2.files.path(kept)), false, "its raw evidence went");
  assert.equal(f.store.roundOf(first.id, 1)!.copies.every((copy) => copy.removed), true);
  await f.pass(3 * 86_400_000);
  await clean();
  assert.ok(f.store.runs.get(first.id), "the newest run says who owns the session, so it stays");

  f.v2.unbind(f.v2.bindings()[0]!.id);
  await clean();
  assert.equal(f.store.runs.get(first.id), null);
});

test("the dashboard lists V2 workflows next to V1 ones", async () => {
  const f = await fixture();
  const summary = { id: "same", name: "Ship" } as Parameters<typeof f.registry.upsertWorkflow>[0];
  const sent: string[] = [];
  const stop = f.registry.subscribe((event) => {
    if (event.type === "workflow_upsert") sent.push(`${event.workflow.id}:${event.workflow.engine}`);
    if (event.type === "workflow_remove") sent.push(`removed:${event.id}`);
  });
  f.registry.upsertWorkflow({ ...summary, engine: "v2" });
  assert.equal(f.registry.snapshot().workflowSummaries.find((workflow) => workflow.id === "same")?.engine, "v2");
  assert.deepEqual(sent, ["same:v2"]);
  stop();
});
