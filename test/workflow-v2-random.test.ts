import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import type { V2CardChoice } from "../src/shared/workflow-v2/cards.ts";
import type { V2MemberKind } from "../src/shared/workflow-v2/lists.ts";
import type { MemberOutcome, RoundContext, StageMember } from "../src/server/workflows-v2/members/member.ts";
import type { ResultRow } from "../src/server/workflows-v2/store.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { createV2Fixture } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

// A thousand orders of submissions, results, failures, restarts and answers, over the real engine
// and the real database. After every event the run has something to wait for, and once everything
// around it works again, it ends. The seed is fixed. A failure prints the order that led to it.

const ORDERS = 1_000;
const EVENTS = 16;

const home = tempDir("mission-workflow-v2-random-");
process.env.MISSION_HOME = home;
const { closeDb, openDb } = await import("../src/server/db.ts");
const { submitWork } = await import("../src/server/workflows-v2/submit.ts");
const { retryAt } = await import("../src/server/workflows-v2/outage.ts");
const { REPEATED } = await import("../src/server/workflows-v2/instructions.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The same numbers every time (mulberry32). */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A judge or a step that waits until the test answers for it, and is asked again when it is due. */
class Member implements StageMember {
  readonly calls = new Map<string, { row: ResultRow; round: RoundContext }>();
  constructor(readonly kind: V2MemberKind, private readonly due: (row: ResultRow) => boolean, private readonly started: (row: ResultRow, round: RoundContext) => void) {}
  start(row: ResultRow, round: RoundContext): void {
    if (this.calls.has(row.id)) return;
    this.started(row, round);
    this.calls.set(row.id, { row, round });
  }
  check(row: ResultRow, round: RoundContext): void { if (this.due(row)) this.start(row, round); }
  async cancel(row: ResultRow): Promise<void> { this.calls.delete(row.id); }
  answer(id: string, outcome: MemberOutcome): void {
    const { row, round } = this.calls.get(id)!;
    this.calls.delete(id);
    round.settle(row, outcome);
  }
}

test("a thousand random orders: a run always waits for something, and always ends", async () => {
  const random = numbers(20_261_229);
  const below = (count: number): number => Math.floor(random() * count);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)]!;

  let copies = true;
  let work = true;
  const isDue = (row: ResultRow): boolean => row.state === "running" || (row.state === "retry" && (row.nextAt ?? 0) <= Date.now());
  const judge = new Member("judge", isDue, (row) => { f.store.results.update(row.id, { state: "running", nextAt: null }); });
  const step = new Member("step", isDue, (_row, round) => {
    if (round.run.acceptedAt !== null) return;
    const objecting = f.store.resultsOf(round.run.id).filter((item) => item.round === round.run.round && item.kind === "judge"
      && item.outcome !== "passed" && item.outcome !== "skipped" && !round.run.members[item.nodeId]!.off);
    assert.deepEqual(objecting.map((item) => item.nodeId), [], "a step started while a judge still wanted changes");
  });
  const fixture = () => createV2Fixture({
    frozen: true,
    parts: {
      members: { judge, step },
      takeCopy: async ({ after: afterStep }) => {
        if (!copies) throw new Error("disk is full");
        return { after: afterStep, takenAt: Date.now(), repos: [] };
      },
      tend: { hasWork: async () => work },
    },
  });
  const pr = { id: "Open", kind: "session_action" } as const;
  let f = await fixture();
  let workflows: Array<{ versionId: string }> = [];
  openDb().exec("PRAGMA synchronous = OFF");
  const ended: Record<string, number> = {};
  const seen = new Set<string>();

  for (let order = 0; order < ORDERS; order += 1) {
    if (order % 25 === 0) {
      // Everything a session leaves behind slows the next one down, so now and then it starts over.
      openDb().exec("DELETE FROM tasks");
      f = await fixture();
      workflows = [
        f.publish([["Ann"]], `One ${order}`), f.publish([["Ann", "Bob"], ["Cy"]], `Two ${order}`), f.publish([["Ann", "Bob"], [pr], ["Cy"]], `Three ${order}`),
      ];
    }
    const { registry } = f;
    const said: string[] = [];
    let sessions = 0;
    let sessionId = "";
    let holdUntil = 0;
    const started = Date.now();
    copies = true;
    work = true;
    f.said.end = { failure: null, stopped: false, at: 1 };
    f.terminal.answer = { ok: true };
    f.terminal.log.length = 0;

    const present = (): boolean => { const session = registry.getSession(sessionId); return session !== undefined && session.state !== "exited"; };
    const hook = (event: string, prompt?: string): void => registry.applyHook({
      agent: "claude", event, sessionId: `native-${sessionId}`, cwd: f.repo, transcriptPath: null, env: {}, ...(prompt ? { prompt } : {}),
    } as Parameters<typeof registry.applyHook>[0]);
    const arrive = (id: string): void => {
      sessionId = id;
      registry.applyDiscovery([f.discovered({ syntheticId: id, agentSessionId: `native-${id}`, tty: `ttys-${id}`, name: id, pid: 5_000 })]);
      hook("Stop");
    };
    const task = (status: string) => mkTask({
      id: `task-${order}`, status: status as never, sessionId, repoRoot: f.repo, worktreePath: f.repo, agent: "claude",
    });
    const nextSession = (): void => {
      arrive(`o${order}-${sessions += 1}`);
      registry.upsertTask(task("running"));
    };
    nextSession();
    const made = f.v2.bind({
      sessionId, workflowVersionId: pick(workflows).versionId, maxRepairRounds: below(4), deliveryMode: "live",
    } as Parameters<typeof f.v2.bind>[0]);
    assert.ok(made.ok, JSON.stringify(made));
    const bindingId = made.value.id;
    const binding = () => f.store.bindings.get(bindingId)!;
    const run = () => f.store.latestRunOf(bindingId);
    const open = () => f.store.openRunOf(bindingId);
    const calls = (): Array<[Member, string]> => [judge, step].flatMap((member) => [...member.calls.keys()].map((id): [Member, string] => [member, id]));
    const goneFor = (): void => { registry.applyDiscovery([]); f.v2.bound.left(sessionId); };

    /** The session has a turn. It does what it was told, or forgets to submit. */
    const events: Record<string, () => unknown> = {
      submit: () => (present() ? submitWork(f.v2.run, registry.getSession(sessionId)!, { summary: "Done." }, () => "") : null),
      turnStarts: () => { if (present()) hook("UserPromptSubmit", f.typed.at(-1) ?? "Go."); },
      turnEnds: () => { if (present()) { f.said.end = { failure: null, stopped: false, at: Date.now() }; hook("Stop"); } },
      turnFails: () => {
        if (!present()) return;
        hook("Stop");
        f.said.end = { failure: { kind: pick(["failed", "exhausted", "capacity", "context_overflow"]), message: "it failed" }, stopped: false, at: Date.now() };
      },
      youWrite: () => { if (present()) hook("UserPromptSubmit", `Do ${below(99)} more.`); },
      youStop: () => { if (present()) { hook("Stop"); registry.noteTurnStopped(sessionId); } },
      pause: () => { if (present()) registry.setSessionPause(sessionId, random() < 0.5 ? { phase: "frozen", stopped: true } as never : null); },
      blocker: () => {
        if (!present() || holdUntil > Date.now()) return;
        if (random() < 0.5) registry.clearBlocker(sessionId, "human");
        else registry.reportBlocker(sessionId, { kind: "person", reason: "A review", waitingOn: "Kim", resumeWhen: "Kim answers" } as never);
      },
      awaiting: () => {
        if (!present()) return;
        holdUntil = Date.now() + HOUR;
        registry.reportAwaiting(sessionId, { what: "a build", wakeSource: "command", expectedBy: holdUntil, referenceUrl: null, details: null } as never);
      },
      leaves: goneFor,
      comesBack: () => arrive(sessionId),
      replaced: nextSession,
      judge: () => {
        const [member, id] = calls().length > 0 ? pick(calls()) : [null, ""];
        if (!member) return;
        const row = f.store.results.get(id)!;
        const tries = row.tries + 1;
        const at = retryAt(tries, Date.now());
        const kind = member === step ? "passed" : pick(["passed", "failed", "failed", "down"] as const);
        if (kind === "down") f.store.results.update(id, { tries });
        member.answer(id, kind === "passed" ? { is: "passed", summary: "Fine." }
          : kind === "failed" ? { is: "failed", summary: "No.", findings: [{ title: `Fix ${below(99)}`, detail: "Why." }] }
            : at === null ? { is: "skipped", note: "It couldn't run.", unavailable: true } : { is: "retry", at, error: "down" });
      },
      allDown: () => {
        const asked = [...judge.calls.keys()];
        for (const id of asked) judge.answer(id, { is: "skipped", note: "It couldn't run.", unavailable: true });
      },
      copies: () => { copies = !copies; },
      work: () => { work = !work; },
      terminal: () => { f.terminal.answer = pick([{ ok: true }, { ok: false, pasted: false, error: "busy" }, { ok: false, pasted: true, error: "no answer" }]); },
      card: async () => {
        const reviewId = open()?.cardReviewId;
        const review = reviewId ? registry.getReview(reviewId) : null;
        if (!review) return;
        const result = f.answerCard(review.id, pick(review.decisions![0]!.options).id as V2CardChoice);
        assert.equal(result.kind, "committed", JSON.stringify(result));
      },
      member: () => {
        const current = open();
        if (current) f.v2.run.setMember(current, pick(Object.keys(current.members)), random() < 0.5);
      },
      rounds: () => { const current = open(); if (current) f.v2.run.addRounds(current, 1, null); },
      restart: async () => {
        judge.calls.clear();
        step.calls.clear();
        await f.restart(random() < 0.3);
      },
      diesTyping: async () => {
        f.terminal.hangs = true;
        f.later(11 * SECOND);
        f.v2.run.sweep();
        await new Promise(setImmediate);
        f.terminal.hangs = false;
        judge.calls.clear();
        step.calls.clear();
        await f.restart();
      },
      seconds: () => f.pass(below(30) * SECOND),
      minutes: () => f.pass(below(15) * MINUTE),
      hours: () => f.pass(below(5) * HOUR),
    };
    /** Most orders are mostly ordinary: the session works, judges answer, time passes. */
    const often = ["submit", "turnStarts", "turnEnds", "judge", "judge", "judge", "seconds", "minutes", "minutes", "card"];

    const check = (): void => {
      const current = run();
      if (current) assert.ok(current.round <= 1 + binding().maxRepairRounds + current.extraRounds, "more rounds than allowed");
      // Typed again to the same session only after a copy that may not have arrived.
      const last = new Map<string, boolean>();
      for (const { sessionId: to, text, ok } of f.terminal.log) {
        const key = `${to}\n${text.replace(REPEATED, "").trim()}`;
        assert.notEqual(last.get(key), true, "a message that had arrived was sent again");
        last.set(key, ok);
      }
      if (!current || current.state === "finished" || current.state === "stopped" || binding().state !== "active") return;
      const rows = f.store.resultsOf(current.id).filter((row) => row.round === current.round && row.state !== "done");
      if (current.state === "asking") {
        assert.equal(registry.getReview(current.cardReviewId!)?.status, "pending", "a run that asks has its card");
        seen.add(`card ${current.cardKind}`);
        return;
      }
      const wait = f.v2.run.details(current.id)!.waiting;
      seen.add(wait?.for ?? "judge");
      if (current.state === "judging" || current.state === "step") {
        if (rows.length === 0) return assert.ok(current.waitKind === "copy" && current.nextAt !== null, "a copy that failed has its next try");
        for (const row of rows) {
          assert.ok(row.state === "retry" ? row.nextAt !== null : judge.calls.has(row.id) || step.calls.has(row.id), `nobody is working on ${row.nodeId}`);
        }
        return;
      }
      assert.ok(wait, "a run that has the session at work says what it waits for");
      if (wait.until !== null) return;
      const session = registry.getSession(sessionId);
      const reasons: Record<string, () => boolean> = {
        session_work: () => session?.state === "working",
        message: () => f.v2.run.messages.open(binding()) !== null && session?.state === "idle",
        failed_turn: () => f.v2.run.messages.open(binding())?.kind === "continue",
        session_blocker: () => session?.blocker != null,
        // You see these: in the inbox, or because you chose them.
        session_question: () => true, conversation_too_long: () => true, session_paused: () => true, session_unseen: () => true, preview_delivery: () => true,
      };
      assert.ok(reasons[wait.for]?.(), `nothing ends "${wait.for}": ${wait.text}`);
    };

    try {
      for (let count = 0; count < EVENTS; count += 1) {
        const name = random() < 0.6 ? pick(often) : pick(Object.keys(events));
        said.push(name);
        await events[name]!();
        await f.settled();
        check();
        if (binding().state !== "active") break;
      }
      // Now everything works, judges are happy, and the session says nothing. The run ends anyway.
      copies = true;
      work = true;
      f.terminal.answer = { ok: true };
      if (!present()) nextSession();
      registry.setSessionPause(sessionId, null);
      registry.clearBlocker(sessionId, "human");
      hook("Stop");
      f.said.end = { failure: null, stopped: false, at: Date.now() };
      for (let count = 0; count < 40 && (!run() || open()); count += 1) {
        said.push("calm");
        for (const [member, id] of calls()) member.answer(id, { is: "passed", summary: "Fine." });
        const reviewId = open()?.cardReviewId;
        if (reviewId) f.answerCard(reviewId, run()!.cardKind === "judge_limit" ? "switch_off" : run()!.cardKind === "no_judge" ? "continue" : "accept");
        await f.settled();
        check();
        await f.pass(11 * MINUTE);
        check();
      }
      const last = run();
      assert.ok(last && !open(), `it never ended: ${last && f.v2.run.details(last.id)!.sentence}`);
      ended[last.result ?? last.state] = (ended[last.result ?? last.state] ?? 0) + 1;
    } catch (error) {
      const story = f.store.events.all("binding_id = ? ORDER BY created_at, rowid", bindingId).map((event) => `${event.createdAt - started}ms ${event.kind}: ${event.text}`);
      throw new Error(`order ${order}: ${said.join(", ")}\n${story.join("\n")}\n${JSON.stringify(run())}`, { cause: error });
    }
    judge.calls.clear();
    step.calls.clear();
    f.v2.reset(binding().noteKey, "apply");
    registry.upsertTask(task("cancelled"));
  }

  // The orders got to everything they are meant to try.
  for (const outcome of ["passed", "passed_with_notes", "accepted", "not_reviewed", "stopped"]) assert.ok(ended[outcome]! > 5, `${outcome}: ${JSON.stringify(ended)}`);
  for (const wait of [
    "copy", "judge", "message", "failed_turn", "no_session", "session_work", "session_wait", "session_blocker", "session_paused",
    "conversation_too_long", "card rounds_used_up", "card no_judge",
  ]) assert.ok(seen.has(wait), `${wait}: ${[...seen].join(", ")}`);
});
