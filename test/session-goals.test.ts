import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { HookIngest } from "../src/shared/protocol.ts";
import type { SessionGoal } from "../src/shared/types.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { GOAL_MAX_CHARS } from "../src/shared/goal.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGoal } from "./helpers/goal-seed.ts";

// Isolate the db in a throwaway home before config.ts resolves the state dir.
const home = tempDir("mission-goals-");
process.env.HARNESS_HOME = home;
const { closeDb, openDb, getSessionGoal, loadSessionGoals, upsertSessionGoal, pruneSessionGoals, readSessionGoalSteering } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { foremanStatus } = await import("../src/server/foreman/config.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function mkDiscovered(over: Partial<DiscoveredSession> = {}): DiscoveredSession {
  return {
    syntheticId: "sid",
    agent: "claude",
    name: "n",
    nameSource: "process",
    cwd: "/wt/a",
    gitBranch: null,
    gitRoot: null,
    repoRoot: null,
    pid: 1,
    tty: "ttys1",
    terminals: [mkMuxHandle({ session: "s", windowName: "w", windowIndex: 0, paneId: "%1" })],
    startedAt: 0,
    ...over,
  };
}

function evt(p: Partial<HookIngest> & Pick<HookIngest, "event">): HookIngest {
  return { agent: "claude", sessionId: null, cwd: null, transcriptPath: null, env: {}, ...p };
}

function persistedGoal(noteKey: string, text: string, prompt: string, updatedAt: number): SessionGoal {
  return {
    noteKey,
    text,
    source: "model",
    objective: prompt,
    openingPrompt: null,
    prompt,
    focus: prompt,
    relationship: "initial",
    rationale: "fixture",
    objectiveVersion: 1,
    promptRevision: 1,
    resolvedPromptRevision: 1,
    pendingPrompts: [],
    updatedAt,
  };
}

/** A registry with one live, pane-matched session ready to take hooks. */
function withSession(id: string, pane: string) {
  const r = new Registry();
  r.applyDiscovery([
    mkDiscovered({ syntheticId: id, cwd: `/wt/${id}`, terminals: [mkMuxHandle({ paneId: pane })] }),
  ]);
  const s = r.snapshot().sessions.find((x) => x.id === id)!;
  return { r, s, env: { tmuxPane: pane } };
}

test("a prompt hook captures the full ask, not the 120-char ticker", () => {
  openDb();
  const { r, s, env } = withSession("g1", "%11");
  // Longer than the `activity` trim, which is exactly why the goal can't read that field:
  // the hook spec's `toState` cuts at 120 chars for the ticker; the whole text is only here.
  const prompt = `refactor the registry so that ${"the note key is stable ".repeat(12)}`;
  assert.ok(prompt.length > 120);
  r.applyHook(evt({ event: "UserPromptSubmit", env, prompt }));
  assert.equal(r.getGoal(s.id)?.prompt, prompt.trim());
});

test("accepted prompts share one capture path and refuse a stale conversation owner", () => {
  const r = new Registry();
  const s = r.registerSdkSession({
    id: "sdk:accepted-goal",
    agent: "claude",
    name: "accepted goal",
    cwd: "/wt/accepted-goal",
    agentSessionId: "agent:accepted-goal",
  });

  assert.equal(
    r.captureAcceptedPrompt(s.id, "must not land", "agent:replaced"),
    null,
  );
  assert.equal(r.getGoal(s.id), null);

  const captured = r.captureAcceptedPrompt(
    s.id,
    "  capture SDK prompts after acknowledgement  ",
    "agent:accepted-goal",
  );
  assert.equal(captured?.prompt, "capture SDK prompts after acknowledgement");
  assert.equal(captured?.text, "capture SDK prompts after acknowledgement");
  assert.equal(captured?.promptRevision, 1);
  assert.equal(r.getSession(s.id)?.goal?.text, "capture SDK prompts after acknowledgement");
});

test("a first standalone release records authority without establishing a Goal", () => {
  const { r, s } = withSession("first-handoff-release", "%12");
  const now = Date.now();
  const released = r.captureAcceptedPrompt(s.id, "Resume automatic handoff.", s.id, now);
  assert.equal(released?.handoffReleasedAt, now);
  assert.equal(released?.objective, null);
  assert.equal(released?.promptRevision, 0);
  assert.deepEqual(released?.pendingPrompts, []);
  assert.equal(getSessionGoal(s.id)?.handoffReleasedAt, now);
  assert.equal(r.getSession(s.id)?.goal, null);
  const captured = r.captureAcceptedPrompt(s.id, "Implement heading counts.", s.id, now + 10);
  assert.equal(captured?.openingPrompt, "Implement heading counts.");
  assert.equal(captured?.deliverableUpdatedAt, now + 10);
  assert.equal(captured?.promptRevision, 1);
});

test("a reconciled deliverable uses its accepted instruction time after restart", () => {
  const { r, s } = withSession("delayed-deliverable", "%12");
  const now = Date.now();
  r.captureAcceptedPrompt(s.id, "Consider mockups.", s.id, now);
  seedGoal(r, s.id, { objective: "Output: mockups", resolvedPromptRevision: 1, pendingPrompts: [] }, now + 1);
  r.captureAcceptedPrompt(s.id, "Implement heading counts.", s.id, now + 10);

  const reopened = new Registry();
  reopened.applyDiscovery([mkDiscovered({ syntheticId: s.id, cwd: s.cwd! })]);
  assert.deepEqual(reopened.getGoal(s.id)?.pendingPrompts, [
    { revision: 2, prompt: "Implement heading counts.", acceptedAt: now + 10 },
  ]);
  const model = reopened.resolveGoal(s.id, {
    objective: "Implement selected heading counts.",
    relationship: "replace",
    objectiveVersion: 2,
    resolvedPromptRevision: 2,
    pendingPrompts: [],
  }, "Implement heading counts.", now + 30);
  assert.equal(model?.updatedAt, now + 30);
  assert.equal(model?.deliverableUpdatedAt, now + 10);
  assert.equal(getSessionGoal(s.id)?.deliverableUpdatedAt, now + 10);
});

test("replaying an unclear design selection keeps its acceptance time across restart", () => {
  const { r, s } = withSession("replayed-design-selection", "%12");
  const now = Date.now();
  r.captureAcceptedPrompt(s.id, "Output: mockups", s.id, now);
  r.resolveGoal(s.id, {
    relationship: "initial", resolvedPromptRevision: 1, pendingPrompts: [],
  }, "Output: mockups", now + 1);
  const selection = "Implement the selected design.";
  r.captureAcceptedPrompt(s.id, selection, s.id, now + 10);
  r.resolveGoal(s.id, {
    relationship: "unclear", resolvedPromptRevision: 2, pendingPrompts: [],
  }, selection, now + 20);

  const reopened = new Registry();
  reopened.applyDiscovery([mkDiscovered({ syntheticId: s.id, cwd: s.cwd! })]);
  const clarification = "The second mockup.";
  const replay = reopened.captureAcceptedPrompt(s.id, clarification, s.id, now + 30);
  assert.deepEqual(replay?.pendingPrompts, [
    { revision: 2, prompt: selection, acceptedAt: now + 10 },
    { revision: 3, prompt: clarification, acceptedAt: now + 30 },
  ]);
  reopened.resolveGoal(s.id, {
    objective: "Implement heading counts in the second design.",
    relationship: "replace",
    objectiveVersion: 2,
    resolvedPromptRevision: 2,
    pendingPrompts: replay?.pendingPrompts.slice(1),
  }, selection, now + 40);
  reopened.resolveGoal(s.id, {
    relationship: "steer", resolvedPromptRevision: 3, pendingPrompts: [],
  }, clarification, now + 50);
  const goal = getSessionGoal(s.id);
  assert.equal(goal?.deliverableUpdatedAt, now + 10);
  assert.equal(goal?.resolvedPromptRevision, 3);
});

test("a pre-upgrade pending Goal keeps the prior cutoff when its acceptance time is unknown", () => {
  const { s } = withSession("legacy-deliverable-cutoff", "%12");
  const now = Date.now();
  const selection = "Implement the selected design.";
  upsertSessionGoal({
    ...persistedGoal(s.id, "Output: mockups", "Output: mockups", now),
    prompt: selection,
    promptRevision: 2,
    pendingPrompts: [{ revision: 2, prompt: selection }],
  });
  const reopened = new Registry();
  reopened.applyDiscovery([mkDiscovered({ syntheticId: s.id, cwd: s.cwd! })]);
  assert.equal(reopened.getGoal(s.id)?.deliverableUpdatedAt, undefined);
  const resolved = reopened.resolveGoal(s.id, {
    relationship: "replace",
    objective: "Implement heading counts in the selected design.",
    objectiveVersion: 2,
    resolvedPromptRevision: 2,
    pendingPrompts: [],
  }, selection, now + 20);
  assert.equal(resolved?.updatedAt, now + 20);
  assert.equal(resolved?.deliverableUpdatedAt, now);
  assert.equal(getSessionGoal(s.id)?.deliverableUpdatedAt, now);
});

test("a background task reporting in never overwrites the captured ask", () => {
  // The common path: 200 of 396 real UserPromptSubmit events are task notifications. If
  // these landed, a goal would be replaced by machinery every time a task finished.
  const { r, s, env } = withSession("g2", "%12");
  r.applyHook(evt({ event: "UserPromptSubmit", env, prompt: "fix the reset bug" }));
  r.applyHook(
    evt({
      event: "UserPromptSubmit",
      env,
      prompt: "<task-notification>\n<task-id>abc</task-id>\n<status>failed</status>\n</task-notification>",
    }),
  );
  assert.equal(r.getGoal(s.id)?.prompt, "fix the reset bug");
});

test("a goal survives a restart and re-attaches by agent session id", () => {
  const { r, s, env } = withSession("g3", "%13");
  r.applyHook(evt({ event: "UserPromptSubmit", env, sessionId: "agent-g3", prompt: "ship the goal feature" }));
  assert.ok(loadSessionGoals().some((g) => g.noteKey === "agent-g3"));
  assert.equal(getSessionGoal("agent-g3")?.prompt, "ship the goal feature");

  // A fresh Registry is what a daemon restart looks like.
  const r2 = new Registry();
  r2.applyDiscovery([mkDiscovered({ syntheticId: s.id, cwd: `/wt/g3` })]);
  r2.applyHook(evt({ event: "Stop", env: { tmuxPane: "%13" }, sessionId: "agent-g3" }));
  assert.equal(r2.getGoal(s.id)?.prompt, "ship the goal feature");
});

test("every rapid pending instruction survives a restart in capture order", () => {
  const { r, s, env } = withSession("g15", "%25");
  r.applyHook(
    evt({
      event: "UserPromptSubmit",
      env,
      sessionId: "agent-rapid",
      prompt: "ship durable goal reconciliation",
    }),
  );
  seedGoal(r, s.id, {
    objective: "Ship durable goal reconciliation",
    text: "Ship durable goal reconciliation",
    source: "model",
    relationship: "initial",
    objectiveVersion: 1,
    resolvedPromptRevision: 1,
    pendingPrompts: [],
  });
  for (const prompt of [
    "also show the effective objective in the drawer",
    "then add the focused regression test",
  ]) {
    r.applyHook(
      evt({ event: "UserPromptSubmit", env, sessionId: "agent-rapid", prompt }),
    );
  }

  const r2 = new Registry();
  r2.applyDiscovery([mkDiscovered({ syntheticId: s.id, cwd: "/wt/g15" })]);
  r2.applyHook(evt({ event: "Stop", env, sessionId: "agent-rapid" }));
  assert.deepEqual(r2.getGoal(s.id)?.pendingPrompts.map(({ revision, prompt }) => ({ revision, prompt })), [
    { revision: 2, prompt: "also show the effective objective in the drawer" },
    { revision: 3, prompt: "then add the focused regression test" },
  ]);
});

test("upsertGoal merges: capturing a new prompt keeps the sentence already derived", () => {
  const { r, s } = withSession("g4", "%14");
  r.upsertGoal(s.id, { text: "Ship the Goal feature.", source: "model", prompt: "old ask" });
  r.upsertGoal(s.id, { prompt: "a newer ask" });
  const g = r.getGoal(s.id);
  assert.equal(g?.prompt, "a newer ask");
  assert.equal(g?.text, "Ship the Goal feature.", "the sentence survives a prompt-only patch");
  assert.equal(g?.source, "model");
});

test("updatedAt tracks the sentence, not every write", () => {
  const { r, s } = withSession("g5", "%15");
  r.upsertGoal(s.id, { text: "Fix the flaky test.", source: "heuristic" }, 1000);
  // Re-deriving the SAME sentence is the common case - most follow-ups refine rather than
  // redefine - and must not read as a session changing course.
  r.upsertGoal(s.id, { text: "Fix the flaky test.", source: "model" }, 2000);
  assert.equal(r.getGoal(s.id)?.updatedAt, 1000, "an unchanged sentence moved the stamp");
  r.upsertGoal(s.id, { text: "Fix the OTHER flaky test." }, 3000);
  assert.equal(r.getGoal(s.id)?.updatedAt, 3000, "a changed sentence did not move the stamp");
});

test("a goal is denormalized onto its card, without the prompt behind it", () => {
  const { r, s } = withSession("g6", "%16");
  assert.equal(r.snapshot().sessions.find((x) => x.id === s.id)!.goal, null);
  r.upsertGoal(s.id, { text: "Ship it.", source: "model", prompt: "x".repeat(3000) });
  const card = r.snapshot().sessions.find((x) => x.id === s.id)!;
  assert.equal(card.goal?.text, "Ship it.");
  assert.equal(card.goal?.source, "model");
  // The prompt is the refiner's input, up to 4KB. It rides no snapshot.
  assert.equal(JSON.stringify(card.goal).includes("xxx"), false, "the prompt leaked onto the card");
});

test("a prompt puts a goal on the card immediately, with no model involved", () => {
  // Tier 1. The card is never blank waiting on a model: the human's own words go up at once,
  // and `source: "heuristic"` is what tells the refiner to come back and improve them.
  const { r, s, env } = withSession("g7", "%17");
  r.applyHook(evt({ event: "UserPromptSubmit", env, prompt: "fix the worktree cleanup on Reset" }));
  const card = r.snapshot().sessions.find((x) => x.id === s.id)!;
  assert.equal(card.goal?.text, "fix the worktree cleanup on Reset");
  assert.equal(card.goal?.source, "heuristic");
});

test("a later instruction becomes focus without replacing the durable objective", () => {
  const { r, s, env } = withSession("g14", "%24");
  r.applyHook(evt({ event: "UserPromptSubmit", env, prompt: "build objective-aware Foreman completion" }));
  seedGoal(r, s.id, {
    text: "Build objective-aware Foreman completion",
    objective: "Build objective-aware Foreman completion",
    focus: "Build objective-aware Foreman completion",
    relationship: "initial",
    rationale: "This is the first instruction.",
    source: "model",
    resolvedPromptRevision: 1,
    pendingPrompts: [],
  });

  r.applyHook(evt({ event: "UserPromptSubmit", env, prompt: "first add the drawer regression test" }));
  const stored = r.getGoal(s.id)!;
  const card = r.snapshot().sessions.find((x) => x.id === s.id)!.goal!;

  assert.equal(stored.objective, "Build objective-aware Foreman completion");
  assert.equal(stored.text, "Build objective-aware Foreman completion");
  assert.equal(stored.prompt, "first add the drawer regression test");
  assert.equal(stored.relationship, null, "the relationship is unknown until reconciliation");
  assert.equal(stored.promptRevision, 2);
  assert.equal(stored.resolvedPromptRevision, 1);
  assert.deepEqual(stored.pendingPrompts.map(({ revision, prompt }) => ({ revision, prompt })), [
    { revision: 2, prompt: "first add the drawer regression test" },
  ]);
  assert.equal(card.text, "Build objective-aware Foreman completion");
  assert.equal(card.promptRevision, 2);
  assert.equal(card.resolvedPromptRevision, 1);
});

test("a long prompt is shortened to one line for the card", () => {
  // Prompts run to a 5,515-char p90. Unbounded, one card would push the rest off screen.
  const { r, s, env } = withSession("g11", "%21");
  const long = `refactor the registry so that ${"the note key stays stable across a restart ".repeat(20)}`;
  r.applyHook(evt({ event: "UserPromptSubmit", env, prompt: long }));
  const card = r.snapshot().sessions.find((x) => x.id === s.id)!;
  assert.ok(card.goal!.text!.length <= GOAL_MAX_CHARS, `goal was ${card.goal!.text!.length} chars`);
  assert.ok(card.goal!.text!.startsWith("refactor the registry"), "lost the front of the ask");
  assert.ok(card.goal!.text!.endsWith("…"), "truncation is not marked");
  // The refiner still gets the whole thing - the card's bound is a display concern.
  assert.ok(r.getGoal(s.id)!.prompt!.length > GOAL_MAX_CHARS, "the stored prompt was truncated too");
});

test("a goal row carrying only a prompt reports no goal", () => {
  // The refiner writes {text, source} and the hook writes {prompt}; a row that somehow has
  // only the latter must render nothing rather than an empty line.
  const { r, s } = withSession("g12", "%22");
  r.upsertGoal(s.id, { prompt: "raw material only" });
  assert.equal(r.snapshot().sessions.find((x) => x.id === s.id)!.goal, null);
});

// `/clear` and `/compact` are decided behaviour: a clear wipes the goal, a compact must not
// touch it. Neither fires UserPromptSubmit (0 of 403 real events, though 198 transcripts hold
// a /clear) - Claude Code reports built-ins as lifecycle events instead. So the outcome rides
// entirely on whether the AGENT SESSION ID rotates, which is what these pin.

test("/clear wipes the goal", () => {
  const { r, s, env } = withSession("g9", "%19");
  r.applyHook(evt({ event: "UserPromptSubmit", env, sessionId: "agent-before", prompt: "the old ask" }));
  r.upsertGoal(s.id, { text: "The old goal.", source: "model" });
  assert.equal(
    r.snapshot().sessions.find((x) => x.id === s.id)!.goal?.text,
    "The old goal.",
    "precondition: the goal is on the card",
  );

  // A /clear ends the session and starts a fresh one carrying a NEW agent session id. That
  // rotates noteKeyFor, so the goal orphans with the note and queue - no wipe code, which is
  // exactly why this test exists: nothing in the goal path says "clear", and a change to
  // how ids rotate would silently resurrect a stale goal on a cleared card.
  r.applyHook(evt({ event: "SessionEnd", env, sessionId: "agent-before", reason: "clear" }));
  r.applyHook(evt({ event: "SessionStart", env, sessionId: "agent-after", source: "clear" }));
  assert.equal(r.snapshot().sessions.find((x) => x.id === s.id)!.goal, null, "the goal survived a /clear");
});

test("/compact leaves the goal alone", () => {
  const { r, s, env } = withSession("g10", "%20");
  r.applyHook(evt({ event: "UserPromptSubmit", env, sessionId: "agent-c", prompt: "the ask" }));
  r.upsertGoal(s.id, { text: "Ship the Goal feature.", source: "model" });

  // A compact fires PreCompact and then SessionStart(source=compact) - but with the SAME
  // session id, verified directly: this repo's own compacted session kept one transcript file
  // holding both the /compact and everything after it. Same id, same key, same goal.
  r.applyHook(evt({ event: "PreCompact", env, sessionId: "agent-c" }));
  r.applyHook(evt({ event: "SessionStart", env, sessionId: "agent-c", source: "compact" }));

  const card = r.snapshot().sessions.find((x) => x.id === s.id)!;
  assert.equal(card.goal?.text, "Ship the Goal feature.", "a /compact wiped the goal");
  assert.equal(r.getGoal(s.id)?.prompt, "the ask", "a /compact clobbered the refiner's input");
});

test("having a goal does not make a session look like a Foreman draft", () => {
  // The reason goals are their own row rather than columns on session_notes. Sharing it
  // would force a goal-only write to invent a `disposition` (defaulting to "pending" =
  // "Foreman drafted a reply it hasn't sent") and to bump the `updatedAt` that
  // foremanStatus reports as `lastActionAt` - so a dashboard of goal-carrying sessions would
  // report N phantom drafts in ForemanBar and a Foreman that just acted on every keystroke.
  const { r, s, env } = withSession("g8", "%18");
  r.applyHook(evt({ event: "UserPromptSubmit", env, prompt: "a real human ask" }));
  assert.equal(r.getGoal(s.id)?.prompt, "a real human ask", "precondition: the goal was stored");

  assert.equal(r.getNote(s.id), null, "a goal write fabricated a Foreman note");
  const status = foremanStatus(r);
  assert.equal(status.counts.pending, 0, "a goal write invented a pending draft");
  assert.equal(status.lastActionAt, null, "a goal write made Foreman claim it acted");
});

test("the prune drops orphaned goals and only orphaned goals", () => {
  // Every /clear rotates noteKeyFor and strands a row for good, and the table is read
  // wholesale into memory at boot - so without a sweep the daemon's start cost grows with
  // every /clear ever typed. Both conditions matter: age alone would blank a live card.
  const { r, s, env } = withSession("g13", "%23");
  r.applyHook(evt({ event: "UserPromptSubmit", env, sessionId: "agent-live", prompt: "the live ask" }));
  assert.equal(r.getGoal(s.id)?.prompt, "the live ask", "precondition: the live goal was stored");

  // Explicit low timestamps, and a cutoff below what every other test in this file writes:
  // they share one db, so a sweep with a realistic cutoff would reach their rows too and the
  // count below would be measuring its neighbours.
  const CUTOFF = 2000;
  // The /clear leftovers: keys no session carries any more.
  upsertSessionGoal(persistedGoal("orphan-old", "an abandoned goal", "old", 1000));
  upsertSessionGoal(persistedGoal("orphan-recent", "a recent goal", "recent", 9000));
  // The live session's own row, aged past the cutoff: a card open longer than the retention.
  // Written through the registry, not straight at the table, so the Map and the row agree -
  // which is what makes the getGoal assertion below mean anything.
  r.upsertGoal(s.id, { text: "the live goal", source: "model" }, 1500);

  assert.equal(r.pruneGoals(CUTOFF), 1, "the prune took something other than the one orphan");
  assert.equal(getSessionGoal("orphan-old"), undefined, "a stale orphan survived");
  assert.ok(getSessionGoal("orphan-recent"), "a recent orphan was dropped before its retention ran out");
  assert.ok(getSessionGoal("agent-live"), "a live session's goal was deleted out from under its card");
  assert.equal(r.getGoal(s.id)?.text, "the live goal", "the live card lost its goal to the sweep");
});

test("the prune clears the registry's in-memory goals too, not just the table", () => {
  // The table is only half the accumulation: `goals` is a Map that a table-only sweep would
  // leave growing for the daemon's whole life - and `upsertGoal` reads it before the db, so
  // a stale entry would outlive the row and quietly rewrite it.
  //
  // A band below the test above, for the same shared-db reason: one db, so a wider cutoff
  // would reach the neighbours' rows and the count would be measuring them.
  upsertSessionGoal(persistedGoal("orphan-mem", "stranded", "p", 100));

  // A fresh Registry loads every row into the Map, which is what a restart does - and the
  // discovery comes FIRST, because the sweep refuses to judge a key until the sessions is known.
  const r2 = new Registry();
  r2.applyDiscovery([mkDiscovered({ syntheticId: "g14", cwd: "/wt/g14", terminals: [mkMuxHandle({ paneId: "%24" })] })]);
  assert.ok(loadSessionGoals().some((g) => g.noteKey === "orphan-mem"), "precondition: the row is on disk");
  assert.equal(r2.pruneGoals(200), 1, "the sweep reached past its own orphan");
  assert.ok(!loadSessionGoals().some((g) => g.noteKey === "orphan-mem"), "the row survived the sweep");

  // The Map is private, so read it the way the daemon would: a session that adopts the swept
  // key must see no goal. A table-only sweep answers "stranded" here, from memory alone.
  r2.applyHook(evt({ event: "Stop", env: { tmuxPane: "%24" }, sessionId: "orphan-mem" }));
  assert.equal(r2.getGoal("g14"), null, "the swept goal outlived its row in memory");
});

test("a sweep before the first discovery deletes nothing", () => {
  // The boot race, and the reason the sweep is gated on `sessionsObserved`. The constructor
  // loads the whole goal table while `sessions` is still empty, and the refiner ticks
  // synchronously while the poller's first sweep is still awaiting I/O - so an ungated sweep
  // reads "no session holds this key" off a map nobody has filled in yet and deletes every
  // goal past the window, live sessions included. A parked session never rebuilds one: only a
  // new prompt does, and a parked session is parked.
  //
  // A band above every other cutoff in this file so no neighbour's sweep can reach this row.
  upsertSessionGoal(persistedGoal("boot-orphan", "old but unjudged", "p", 500_000));

  const r2 = new Registry();
  assert.equal(r2.sessionsObserved(), false, "precondition: no sweep has happened yet");
  assert.equal(r2.pruneGoals(600_000), 0, "the boot sweep judged keys before the sessions was known");
  assert.ok(getSessionGoal("boot-orphan"), "a goal was deleted before a single session was discovered");

  // And once the sessions ARE known, the same row is fair game - the guard delays the sweep, it
  // does not disable it. Asserted on the key rather than a count: this cutoff is above every
  // band in the file, so it reaches the rows the tests above left behind too.
  r2.applyDiscovery([mkDiscovered({ syntheticId: "g15", cwd: "/wt/g15", terminals: [mkMuxHandle({ paneId: "%25" })] })]);
  r2.pruneGoals(600_000);
  assert.equal(getSessionGoal("boot-orphan"), undefined, "the sweep never ran even after discovery");
});

test("an empty live-key set means liveness unknown, not nothing is live", () => {
  // Defense in depth beneath pruneGoals' guard: the helper is one await away from an empty
  // set at every callsite, so it must refuse rather than read the absence of keys as a fact.
  // A caller that forgets the guard should get a no-op, not a table wipe.
  upsertSessionGoal(persistedGoal("db-orphan", "old", "p", 10));

  assert.equal(pruneSessionGoals([], 20), 0, "an empty live set was read as 'nothing is live'");
  assert.ok(getSessionGoal("db-orphan"), "a row was deleted with no liveness information at all");

  // A real set still prunes: the refusal is about the empty case, not the helper.
  assert.equal(pruneSessionGoals(["some-other-session"], 20), 1, "a real live set stopped pruning");
  assert.equal(getSessionGoal("db-orphan"), undefined);
});


test("the first accepted opening prompt survives steering, amendments, replacement, and restart", () => {
  const { r, s } = withSession("opening-provenance", "%50");
  const key = s.agentSessionId ?? s.id;
  const opening = "\n  Fix the spinner\n" + "Keep keyboard access.\n".repeat(300) + "  \n";
  r.captureAcceptedPrompt(s.id, opening, key);
  assert.equal(r.getGoal(s.id)?.openingPrompt, opening);
  for (const relationship of ["steer", "amend", "replace"] as const) {
    r.captureAcceptedPrompt(s.id, `${relationship} instruction`, key);
    seedGoal(r, s.id, { objective: `${relationship} objective`, relationship });
    assert.equal(r.getGoal(s.id)?.openingPrompt, opening);
    assert.equal(getSessionGoal(key)?.openingPrompt, opening);
  }
  // Storage enforces write-once even if an internal caller passes a changed copy.
  upsertSessionGoal({ ...r.getGoal(s.id)!, openingPrompt: "overwrite attempt" });
  assert.equal(getSessionGoal(key)?.openingPrompt, opening);
  const restarted = new Registry();
  restarted.applyDiscovery([mkDiscovered({ syntheticId: s.id })]);
  assert.equal(restarted.getGoal(s.id)?.openingPrompt, opening);
});

test("a legacy goal does not mistake a new instruction for its missing opening request", () => {
  const { r, s } = withSession("legacy-opening", "%51");
  r.upsertGoal(s.id, { prompt: "an older ask", promptRevision: 1 });
  r.captureAcceptedPrompt(s.id, "continue", s.agentSessionId ?? s.id);
  assert.equal(r.getGoal(s.id)?.openingPrompt, null);
});

// ---- Accept objective as is: a person's exit from a paused goal ----

/** An SDK session whose first instruction resolved as the objective, then took `later`. */
function acceptFixture(id: string, later: string[]) {
  const r = new Registry();
  const s = r.registerSdkSession({
    id: `sdk:${id}`,
    agent: "claude",
    name: id,
    cwd: `/wt/${id}`,
    agentSessionId: `agent:${id}`,
  });
  const key = `agent:${id}`;
  r.captureAcceptedPrompt(s.id, "ship the accept control", key);
  r.resolveGoal(s.id, {
    objective: "Ship the accept control in the Foreman drawer",
    text: "Ship the accept control",
    source: "model",
    relationship: "initial",
    rationale: "opening request",
    objectiveVersion: 1,
    resolvedPromptRevision: 1,
    pendingPrompts: [],
  }, "ship the accept control");
  for (const prompt of later) r.captureAcceptedPrompt(s.id, prompt, key);
  return { r, s, key };
}

test("accepting the objective records every pending instruction as steering, in order", () => {
  const { r, s, key } = acceptFixture("accept-order", [
    "B",
    "B, but rename the heading to Advisor Overrides",
  ]);
  const before = r.getGoal(s.id)!;
  assert.equal(before.resolvedPromptRevision, 1);
  assert.equal(before.promptRevision, 3);

  const result = r.acceptGoalObjective(s.id, 5_000);
  assert.ok(result && result.accepted);
  const goal = result.goal;
  assert.equal(goal.relationship, "steer");
  assert.equal(goal.resolvedPromptRevision, goal.promptRevision);
  assert.equal(goal.promptRevision, 3);
  assert.deepEqual(goal.pendingPrompts, []);
  assert.equal(goal.focus, "B, but rename the heading to Advisor Overrides");
  assert.match(goal.rationale ?? "", /^Accepted by you: the current objective is the completion contract\. 2 instructions were recorded as steering\.$/);
  // The contract is confirmed, never rewritten.
  assert.equal(goal.objective, before.objective);
  assert.equal(goal.text, before.text);
  assert.equal(goal.source, before.source);
  assert.equal(goal.objectiveVersion, before.objectiveVersion);
  assert.equal(goal.openingPrompt, before.openingPrompt);
  assert.equal(goal.updatedAt, before.updatedAt, "a confirmed contract has not changed course");

  assert.deepEqual(readSessionGoalSteering(key, goal.resolvedPromptRevision), [
    { revision: 2, instruction: "B", relationship: "steer",
      rationale: "Accepted by you: the current objective is the completion contract.", timestamp: 5_000 },
    { revision: 3, instruction: "B, but rename the heading to Advisor Overrides", relationship: "steer",
      rationale: "Accepted by you: the current objective is the completion contract.", timestamp: 5_000 },
  ]);
  // Durable, not just in memory.
  assert.deepEqual(getSessionGoal(key)?.pendingPrompts, []);
  assert.equal(getSessionGoal(key)?.resolvedPromptRevision, 3);
  // The card now reads a resolved, steering intent.
  assert.equal(r.getSession(s.id)?.goal?.relationship, "steer");
  assert.equal(r.getSession(s.id)?.goal?.resolvedPromptRevision, 3);
});

test("accepting a legacy revision whose text was lost records it as (not captured)", () => {
  const { r, s, key } = acceptFixture("accept-legacy", []);
  r.upsertGoal(s.id, {
    promptRevision: 2,
    relationship: "unclear",
    pendingPrompts: [{ revision: 2, prompt: null }],
  });
  const result = r.acceptGoalObjective(s.id, 6_000);
  assert.ok(result && result.accepted);
  assert.equal(result.goal.resolvedPromptRevision, 2);
  // Nothing to show for a lost prompt, so the focus it had stays.
  assert.equal(result.goal.focus, "ship the accept control");
  assert.match(result.goal.rationale ?? "", /1 instruction was recorded as steering\.$/);
  assert.deepEqual(
    readSessionGoalSteering(key, 2).map((n) => [n.revision, n.instruction]),
    [[2, "(not captured)"]],
  );
});

test("an unclear verdict with nothing pending accepts its latest prompt at its own revision", () => {
  const { r, s, key } = acceptFixture("accept-unclear", ["maybe also restyle it"]);
  // The refiner's genuine `unclear` verdict resolves the revision but writes no steering.
  r.resolveGoal(s.id, {
    relationship: "unclear",
    rationale: "Could mean a new requirement or a passing remark.",
    resolvedPromptRevision: 2,
    pendingPrompts: [],
  }, "maybe also restyle it");
  assert.deepEqual(readSessionGoalSteering(key, 2), []);
  const versionBefore = r.getGoal(s.id)!.objectiveVersion;

  const result = r.acceptGoalObjective(s.id, 7_000);
  assert.ok(result && result.accepted);
  assert.equal(result.goal.relationship, "steer");
  assert.equal(result.goal.resolvedPromptRevision, 2);
  assert.equal(result.goal.promptRevision, 2);
  assert.equal(result.goal.objectiveVersion, versionBefore);
  assert.deepEqual(
    readSessionGoalSteering(key, 2).map((n) => [n.revision, n.instruction, n.rationale]),
    [[2, "maybe also restyle it", "Accepted by you: the current objective is the completion contract."]],
  );
});

test("a later prompt re-queues an unclear instruction, so accepting records both", () => {
  const { r, s, key } = acceptFixture("accept-unclear-then-more", ["maybe also restyle it"]);
  r.resolveGoal(s.id, {
    relationship: "unclear",
    rationale: "Could mean a new requirement or a passing remark.",
    resolvedPromptRevision: 2,
    pendingPrompts: [],
  }, "maybe also restyle it");

  // Revision 3 arrives before anyone presses Accept. Without the re-queue, capture would
  // overwrite both the verdict and the only copy of revision 2's text.
  r.captureAcceptedPrompt(s.id, "then add the regression test", key);
  const reopened = r.getGoal(s.id)!;
  assert.equal(reopened.resolvedPromptRevision, 1);
  assert.equal(reopened.promptRevision, 3);
  assert.equal(reopened.relationship, null);
  assert.deepEqual(reopened.pendingPrompts.map(({ revision, prompt }) => ({ revision, prompt })), [
    { revision: 2, prompt: "maybe also restyle it" },
    { revision: 3, prompt: "then add the regression test" },
  ]);
  // Durable: a restart reads the same queue back.
  assert.deepEqual(getSessionGoal(key)?.pendingPrompts, reopened.pendingPrompts);

  const result = r.acceptGoalObjective(s.id, 7_500);
  assert.ok(result && result.accepted);
  assert.equal(result.goal.resolvedPromptRevision, 3);
  assert.equal(result.goal.objectiveVersion, reopened.objectiveVersion);
  assert.deepEqual(readSessionGoalSteering(key, 3).map((n) => [n.revision, n.instruction]), [
    [2, "maybe also restyle it"],
    [3, "then add the regression test"],
  ]);
});

test("an unclear verdict with a newer instruction queued is kept as steering, never dropped", () => {
  const { r, s, key } = acceptFixture("unclear-with-queue", ["maybe also restyle it", "then add the test"]);
  const before = r.getGoal(s.id)!;
  // The refiner judges revision 2 while revision 3 already waits.
  r.resolveGoal(s.id, {
    objective: before.objective,
    text: before.text,
    source: "model",
    relationship: "unclear",
    rationale: "Could mean a new requirement or a passing remark.",
    objectiveVersion: before.objectiveVersion,
    resolvedPromptRevision: 2,
    pendingPrompts: [{ revision: 3, prompt: "then add the test" }],
  }, "maybe also restyle it", 8_100);
  const kept = r.getGoal(s.id)!;
  assert.equal(kept.relationship, "steer");
  assert.equal(kept.rationale,
    "Kept as steering: a newer instruction arrived before this one was clear. Could mean a new requirement or a passing remark.");
  assert.equal(kept.objective, before.objective);
  assert.equal(kept.objectiveVersion, before.objectiveVersion);
  assert.deepEqual(readSessionGoalSteering(key, 2).map((n) => [n.revision, n.instruction]),
    [[2, "maybe also restyle it"]]);

  // Accepting now records the rest; nothing typed is missing from the steering log.
  const result = r.acceptGoalObjective(s.id, 8_200);
  assert.ok(result && result.accepted);
  assert.deepEqual(readSessionGoalSteering(key, 3).map((n) => [n.revision, n.instruction]), [
    [2, "maybe also restyle it"],
    [3, "then add the test"],
  ]);
});

test("a final unclear verdict, with nothing newer queued, still pauses", () => {
  const { r, s, key } = acceptFixture("unclear-final", ["maybe also restyle it"]);
  r.resolveGoal(s.id, {
    relationship: "unclear", rationale: "ambiguous", resolvedPromptRevision: 2, pendingPrompts: [],
  }, "maybe also restyle it");
  assert.equal(r.getGoal(s.id)!.relationship, "unclear");
  assert.deepEqual(readSessionGoalSteering(key, 2), []);
});

test("only an unclear verdict is re-queued; a settled instruction stays resolved", () => {
  const { r, s, key } = acceptFixture("no-requeue-after-steer", ["use the existing helper"]);
  r.resolveGoal(s.id, {
    relationship: "steer", rationale: "method", resolvedPromptRevision: 2, pendingPrompts: [],
  }, "use the existing helper");
  r.captureAcceptedPrompt(s.id, "then add the regression test", key);
  const goal = r.getGoal(s.id)!;
  assert.equal(goal.resolvedPromptRevision, 2);
  assert.deepEqual(goal.pendingPrompts.map(({ revision, prompt }) => ({ revision, prompt })), [
    { revision: 3, prompt: "then add the regression test" },
  ]);
});

test("accepting is idempotent: a settled goal comes back unchanged", () => {
  const { r, s, key } = acceptFixture("accept-idempotent", ["then add a test"]);
  const first = r.acceptGoalObjective(s.id, 8_000);
  assert.ok(first && first.accepted);
  const second = r.acceptGoalObjective(s.id, 9_000);
  assert.ok(second && second.accepted);
  assert.deepEqual(second.goal, first.goal);
  assert.equal(readSessionGoalSteering(key, 2).length, 1);
  assert.equal(readSessionGoalSteering(key, 2)[0]!.timestamp, 8_000);
});

test("accepting needs a goal and an objective", () => {
  const r = new Registry();
  assert.equal(r.acceptGoalObjective("no-such-session"), null);
  const s = r.registerSdkSession({
    id: "sdk:accept-none",
    agent: "claude",
    name: "accept none",
    cwd: "/wt/accept-none",
    agentSessionId: "agent:accept-none",
  });
  assert.equal(r.acceptGoalObjective(s.id), null, "no goal yet");
  // A legacy row: a revision recorded, no objective ever derived.
  r.upsertGoal(s.id, { promptRevision: 1, pendingPrompts: [{ revision: 1, prompt: null }] });
  assert.deepEqual(r.acceptGoalObjective(s.id), { accepted: false });
  assert.equal(r.getGoal(s.id)?.resolvedPromptRevision, 0, "a refused accept writes nothing");
});

test("a Goal written before the recent-instruction record seeds what it knows and no more", async () => {
  const { promptDigest, promptProvenance } = await import("../src/server/goal/prompt.ts");
  const { s } = withSession("legacy-recent-prompts", "%12");
  const accepted = Date.now() - 5_000;
  // The row an earlier build left: two revisions, the latest's text and capture time, no record.
  const legacy: SessionGoal = {
    noteKey: s.id, text: "Investigate the cap", source: "model", objective: "Investigate the cap",
    openingPrompt: "What is the cap?", prompt: "ok go ahead", focus: "Proceed", relationship: "unclear",
    rationale: "Not visible.", objectiveVersion: 1, promptRevision: 2, resolvedPromptRevision: 2,
    pendingPrompts: [], latestPromptAcceptedAt: accepted, updatedAt: accepted,
  };
  upsertSessionGoal(legacy);
  const reopened = new Registry();
  reopened.applyDiscovery([mkDiscovered({ syntheticId: s.id, cwd: s.cwd! })]);
  assert.equal(reopened.getGoal(s.id)?.recentPrompts, undefined);
  // Its two revisions are both accounted for - the opening question and the latest approval -
  // so its history is complete without the record, and nothing else used the approval's words.
  assert.deepEqual(promptProvenance(reopened.getGoal(s.id)!, { revision: 2, prompt: "ok go ahead" }), { repeats: [] });
  // A revision it cannot account for leaves its history unknown.
  assert.equal(promptProvenance({ ...reopened.getGoal(s.id)!, promptRevision: 3, prompt: "ok go ahead" },
    { revision: 3, prompt: "ok go ahead" }).completeAfter, Number.POSITIVE_INFINITY);
  // An accounted-for revision with the same words, and no capture time, is a repeat.
  assert.deepEqual(promptProvenance({ ...reopened.getGoal(s.id)!, openingPrompt: "ok go ahead" },
    { revision: 2, prompt: "ok go ahead" }), { repeats: [null] });

  const now = accepted + 5_000;
  const captured = reopened.captureAcceptedPrompt(s.id, "ok go ahead", s.id, now);
  // Its latest instruction is seeded, and history is complete only after its capture instant:
  // another revision captured in that same millisecond would be unrecorded.
  assert.deepEqual(captured?.recentPrompts, [
    { revision: 2, digest: promptDigest("ok go ahead"), acceptedAt: accepted },
    { revision: 3, digest: promptDigest("ok go ahead"), acceptedAt: now },
  ]);
  assert.equal(captured?.recentPromptsSince, accepted);
  assert.deepEqual(promptProvenance(captured!, { revision: 3, prompt: "ok go ahead" }),
    { repeats: [accepted], completeAfter: accepted });
  // Durable across a restart.
  const again = new Registry();
  again.applyDiscovery([mkDiscovered({ syntheticId: s.id, cwd: s.cwd! })]);
  assert.deepEqual(again.getGoal(s.id)?.recentPrompts, captured?.recentPrompts);
  assert.equal(again.getGoal(s.id)?.recentPromptsSince, accepted);
});
