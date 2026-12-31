import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { Task } from "../src/shared/types.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Automatic call signs: a task dispatched without one takes a distinctive name from a curated
// dictionary as it launches, chosen against every name already spoken for, inside the launch's
// synchronous claim so simultaneous dispatches cannot take the same name.

const home = tempDir("mission-voice-call-sign-allocation-");
process.env.HARNESS_HOME = home;
// A binary that exists, so agent-binary resolution is never what stops a launch here (CI has no
// `claude` on PATH): the launches below must reach the provisioning seam each test stubs.
process.env.MISSION_CLAUDE_BIN = "/bin/echo";

const { AUTO_CALL_SIGN_DICTIONARY, chooseAutoCallSign } = await import("../src/shared/voice-call-signs.ts");
const { answeringCallSign, heldPracticeCallSign, isReservedCallSign, VOICE_PRACTICE_LABEL, VOICE_PRACTICE_RESERVED_CALL_SIGNS, VOICE_PRACTICE_TITLES, voicePracticeIntent } =
  await import("../src/shared/voice-practice.ts");
const { TOUR_DEMO_LABEL } = await import("../src/shared/protocol.ts");
const { isVoiceInboxName } = await import("../src/shared/voice-inbox-command.ts");
const { namesSoundAlike, validateSpokenName } = await import("../src/shared/voice-names.ts");
const { allocateCallSign, callSignClaims } = await import("../src/server/voice/call-sign-allocation.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setVoiceConfig } = await import("../src/server/voice/config.ts");
const { VOICE_WAKE_WORD_FLAG } = await import("../src/shared/voice-wake-word.ts");
const { Registry } = await import("../src/server/registry.ts");
const { Dispatcher } = await import("../src/server/dispatcher.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { closeDb, getTask } = await import("../src/server/db.ts");

after(() => {
  delete process.env.MISSION_CLAUDE_BIN;
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function entry(over: Partial<SpokenName> & Pick<SpokenName, "name">): SpokenName {
  return {
    key: `task:${over.name}`, kind: "session", taskId: null, sessionId: null, role: "", colorId: null,
    agent: "claude", state: "running", ...over,
  };
}

const claim = (name: string, displaceable = false) => ({ name, displaceable });

test("the dictionary holds at least 100 distinctive, unreserved names", () => {
  assert.ok(AUTO_CALL_SIGN_DICTIONARY.length >= 100, `${AUTO_CALL_SIGN_DICTIONARY.length} names`);
  for (const name of AUTO_CALL_SIGN_DICTIONARY) {
    assert.equal(isVoiceInboxName(name), false, `${name} is not a voice inbox name`);
    assert.deepEqual(validateSpokenName(name), [], `${name} draws no warning on its own`);
  }
  for (const [i, a] of AUTO_CALL_SIGN_DICTIONARY.entries()) {
    for (const b of AUTO_CALL_SIGN_DICTIONARY.slice(i + 1)) {
      assert.equal(namesSoundAlike(a, b), false, `${a} and ${b} sound alike`);
    }
  }
});

test("the choice is fixed by the seed, and different seeds spread over the dictionary", () => {
  assert.equal(chooseAutoCallSign([], "task-a"), chooseAutoCallSign([], "task-a"));
  const picks = new Set(Array.from({ length: 40 }, (_, i) => chooseAutoCallSign([], `task-${i}`)));
  assert.ok(picks.size >= 15, `40 seeds chose ${picks.size} different names`);
});

test("a name heard as any agent's is skipped: the same name, a sound-alike, a resident's reference name", () => {
  const dictionary = ["Atlas", "Raven", "Mango"];
  for (const taken of ["atlas", "Atlass", "Atlases"]) {
    const name = chooseAutoCallSign([claim(taken)], "seed", ["Atlas"]);
    assert.equal(name, null, `Atlas is heard as ${taken}`);
  }
  const chosen = chooseAutoCallSign([claim("Ravens"), claim("Atlas"), { name: "Mango", isReferenceName: true, displaceable: false }], "seed", [...dictionary, "Topaz"]);
  assert.equal(chosen, "Topaz");
});

test("with every name held, a finished task's exact name is reused before the task goes unnamed", () => {
  const dictionary = ["Atlas", "Raven"];
  assert.equal(chooseAutoCallSign([claim("Atlas"), claim("Raven", true)], "seed", dictionary), "Raven", "a finished task's name is reused");
  assert.equal(chooseAutoCallSign([claim("Atlas"), claim("Ravens", true)], "seed", dictionary), null,
    "a finished task only heard like it keeps its own name, so reusing it would leave two on the roster");
  assert.equal(chooseAutoCallSign([claim("Atlas"), claim("Raven")], "seed", dictionary), null, "exhausted: no name at all");
  assert.equal(chooseAutoCallSign(AUTO_CALL_SIGN_DICTIONARY.map((name) => claim(name)), "seed"), null, "the whole dictionary held");
});

test("a long run allocates every safe name and keeps going as tasks finish", () => {
  const claims: ReturnType<typeof claim>[] = [];
  const capacity = AUTO_CALL_SIGN_DICTIONARY.length;
  for (let i = 0; i < capacity; i++) {
    const name = chooseAutoCallSign(claims, `task-${i}`);
    assert.ok(name, `task ${i} receives a name before exhaustion`);
    assert.deepEqual(validateSpokenName(name, claims), []);
    claims.push(claim(name));
  }
  assert.equal(new Set(claims.map(({ name }) => name)).size, capacity);
  assert.equal(chooseAutoCallSign(claims, "overflow"), null);

  for (let i = 0; i < capacity; i++) {
    const finished = claims[i]!;
    finished.displaceable = true;
    const replacement = chooseAutoCallSign(claims, `replacement-${i}`);
    assert.equal(replacement, finished.name);
    assert.deepEqual(validateSpokenName(replacement, claims.filter((holder) => !holder.displaceable)), []);
    claims[i] = claim(replacement);
  }
});

test("Inbox is skipped by automatic allocation even if it is the only free name", () => {
  assert.equal(chooseAutoCallSign([], "task", [" INBOX "]), null);
  assert.equal(chooseAutoCallSign([], "task", ["Inbox", "Maple"]), "Maple");
});

test("a voice practice call sign is never chosen, not even when it is the only free name", () => {
  assert.deepEqual([...VOICE_PRACTICE_RESERVED_CALL_SIGNS], ["Echo", "Nova"]);
  assert.equal((AUTO_CALL_SIGN_DICTIONARY as readonly string[]).some((entry) => isReservedCallSign(entry)), false, "none is in the dictionary");
  for (const name of VOICE_PRACTICE_RESERVED_CALL_SIGNS) {
    assert.equal(chooseAutoCallSign([], "seed", [name]), null, `${name} alone is not chosen`);
    assert.equal(chooseAutoCallSign([], "seed", [name.toLowerCase()]), null, "in any spelling");
  }
  assert.equal(chooseAutoCallSign([claim("Atlas")], "seed", ["Atlas", "Echo", "Nova"]), null, "the only free names are reserved: none");
  assert.equal(chooseAutoCallSign([claim("Atlas", true)], "seed", ["Echo", "Atlas"]), "Atlas", "a finished task's name before a reserved one");
  for (let i = 0; i < 500; i++) {
    const name = chooseAutoCallSign([], `task-${i}`);
    assert.ok(name && !isReservedCallSign(name), `task-${i} took ${name}`);
  }
});

test("with every unreserved name held, a launch goes unnamed even though Echo and Nova are free", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const roster = AUTO_CALL_SIGN_DICTIONARY.map((name, i) => entry({ key: `resident:q${i}`, kind: "resident", name, isReferenceName: true }));
  const dispatcher = new Dispatcher(registry, undefined, {
    assignCallSign: (task) => allocateCallSign(task, roster, [task]),
    resolveBases: async () => { throw new Error("stopped before provisioning"); },
  });
  const unnamed = tasks.create({
    repoRoot: "/repo", intent: "work", title: "Work", kind: "ship", agent: "claude", workflowId: null, backlog: true,
  });
  const launch = dispatcher.dispatch(unnamed.id);
  assert.equal(registry.getTask(unnamed.id)!.status, "dispatching", "the launch is under way");
  await launch.catch(() => {});
  assert.equal(getTask(unnamed.id)!.callSign, undefined, "launched without a call sign");
});

test("ordinary work holding a practice call sign from before keeps it, answers to nothing, and is renamed only when the operator asks", async (t) => {
  const info = t.mock.method(console, "info", () => {});
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const listed = new Set(["rel-practice", "rel-running", "rel-hibernated", "rel-plain"]);
  tasks.useCallSignAllocation((task) => allocateCallSign(task, [], registry.listTasks().filter((other) => listed.has(other.id))));
  const practice = mkTask({
    id: "rel-practice", title: VOICE_PRACTICE_TITLES.agent, intent: voicePracticeIntent("agent", "Echo"),
    labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], callSign: "Echo", kind: "chat", status: "running", dispatchedAt: 5,
  });
  for (const task of [
    practice,
    mkTask({ id: "rel-running", title: "Fix the parser", callSign: "Echo", status: "running", dispatchedAt: 5, sessionId: "s-1" }),
    mkTask({ id: "rel-hibernated", title: "Trim the log", callSign: "nova", status: "hibernated", dispatchedAt: 5 }),
    mkTask({ id: "rel-plain", title: "Plain", callSign: "Marlowe", status: "running", dispatchedAt: 5 }),
  ]) registry.upsertTask(task);
  const now = (id: string) => registry.getTask(id)!.callSign ?? null;

  // Nothing renames on its own: the stored names stay, and only the practice agent answers to one.
  assert.equal(heldPracticeCallSign(registry.getTask("rel-running")!), "Echo");
  assert.equal(heldPracticeCallSign(registry.getTask("rel-hibernated")!), "nova");
  assert.equal(heldPracticeCallSign(practice), null, "the practice agent's name is its own");
  assert.equal(heldPracticeCallSign(registry.getTask("rel-plain")!), null);
  assert.equal(answeringCallSign(registry.getTask("rel-running")!), null, "it does not answer to Echo");
  assert.equal(answeringCallSign(practice), "Echo");
  assert.equal(answeringCallSign(registry.getTask("rel-plain")!), "Marlowe");

  // The operator's "New call sign": a fresh automatic name, the work itself untouched.
  const replaced = await tasks.replacePracticeCallSign("rel-running");
  assert.equal(replaced.ok, true);
  const fresh = now("rel-running");
  assert.ok(fresh && (AUTO_CALL_SIGN_DICTIONARY as readonly string[]).includes(fresh) && !isReservedCallSign(fresh), `took ${fresh}`);
  assert.equal(replaced.from, "Echo");
  assert.equal(replaced.callSign, fresh);
  assert.equal(registry.getTask("rel-running")!.status, "running", "the work itself is untouched");
  assert.equal(now("rel-hibernated"), "nova", "another holder is left as it was until asked");
  assert.match(String(info.mock.calls.at(-1)?.arguments[0]), /"Fix the parser" gave up Echo, which is kept for voice practice; it now answers to \w+/);

  const second = await tasks.replacePracticeCallSign("rel-hibernated");
  assert.equal(second.ok, true);
  assert.notEqual(now("rel-hibernated"), fresh, "each fresh name avoids the others");
  assert.notEqual(now("rel-hibernated"), "Marlowe");

  // Only a holder of a practice name can be given one this way.
  assert.deepEqual(await tasks.replacePracticeCallSign("rel-practice"), { ok: false, error: `${VOICE_PRACTICE_TITLES.agent} does not hold a voice practice call sign.` });
  assert.deepEqual(await tasks.replacePracticeCallSign("rel-plain"), { ok: false, error: "Plain does not hold a voice practice call sign." });
  assert.deepEqual(await tasks.replacePracticeCallSign("rel-missing"), { ok: false, error: "no such task" });
  assert.equal(now("rel-practice"), "Echo");
  assert.equal(now("rel-plain"), "Marlowe");
});

test("two New call signs pressed at once never give both holders the same name", async (t) => {
  t.mock.method(console, "info", () => {});
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  // The first free name in a fixed order, so both replacements choose the same one up front.
  tasks.useCallSignAllocation((task) => {
    const held = new Set(registry.listTasks().filter((other) => other.id !== task.id && other.callSign).map((other) => other.callSign!.toLowerCase()));
    return ["Atlas", "Basil"].find((name) => !held.has(name.toLowerCase())) ?? null;
  });
  registry.upsertTask(mkTask({ id: "race-a", title: "A", callSign: "Echo", status: "running", dispatchedAt: 5 }));
  registry.upsertTask(mkTask({ id: "race-b", title: "B", callSign: "Nova", status: "running", dispatchedAt: 5 }));

  const [a, b] = await Promise.all([tasks.replacePracticeCallSign("race-a"), tasks.replacePracticeCallSign("race-b")]);
  assert.equal(a.ok, true, a.error);
  assert.equal(b.ok, true, b.error);
  const names = [registry.getTask("race-a")!.callSign, registry.getTask("race-b")!.callSign];
  assert.deepEqual(names.toSorted(), ["Atlas", "Basil"], "the second rechecked its name at the write and took the next one");
  assert.deepEqual([a.callSign, b.callSign].toSorted(), ["Atlas", "Basil"], "each reports the name it stored");
});

test("the claims are every unfinished task's name and the roster's, less the task's own", () => {
  const tasks: Task[] = [
    mkTask({ id: "self", status: "dispatching" }),
    mkTask({ id: "launching", status: "dispatching", callSign: "Raven" }),
    mkTask({ id: "shelved", status: "backlog", callSign: "Mango" }),
    mkTask({ id: "done", status: "done", callSign: "Lotus" }),
  ];
  const roster = [
    entry({ key: "resident:r1", kind: "resident", name: "Sage", isReferenceName: true }),
    entry({ key: "task:self", name: "Self" }),
    entry({ key: "task:launching", name: "Raven", taskId: "launching" }),
    entry({ key: "task:done", name: "Lotus", taskId: "done", state: "not-running" }),
    entry({ key: "task:hib", name: "Comet", taskId: "hib", state: "hibernated" }),
  ];
  assert.deepEqual(callSignClaims(tasks[0]!, roster, tasks), [
    { name: "Raven", displaceable: false },
    { name: "Mango", displaceable: false },
    { name: "Sage", isReferenceName: true, displaceable: false },
    { name: "Lotus", displaceable: true },
    { name: "Comet", displaceable: false },
  ]);
});

test("an explicit call sign is kept, and a resident's task is never named", () => {
  assert.equal(allocateCallSign(mkTask({ id: "x", callSign: "Captain" }), [], []), null);
  assert.equal(allocateCallSign(mkTask({ id: "y", kind: "resident" }), [], []), null);
  assert.ok(allocateCallSign(mkTask({ id: "z" }), [], []));
});

test("simultaneous dispatches each take a different, distinctive name in their claim, stored on the task", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const roster = [entry({ key: "resident:r1", kind: "resident", name: "Atlas", isReferenceName: true })];
  const dispatcher = new Dispatcher(registry, undefined, {
    assignCallSign: (task) => allocateCallSign(task, roster, registry.listTasks()),
    // Every launch stops before provisioning: only the claim is under test.
    resolveBases: async () => { throw new Error("stopped before provisioning"); },
  });
  const created = Array.from({ length: 8 }, (_, i) => tasks.create({
    repoRoot: "/repo", intent: `work ${i}`, title: `Work ${i}`, kind: "ship", agent: "claude", workflowId: null, backlog: true,
  }));
  const explicit = tasks.create({
    repoRoot: "/repo", intent: "named", title: "Named", kind: "ship", agent: "claude", workflowId: null, backlog: true, callSign: "Captain",
  });
  const launches = [...created, explicit].map((task) => dispatcher.dispatch(task.id));
  // Read before any launch has awaited anything: each claim already holds its name.
  const names = created.map((task) => registry.getTask(task.id)!.callSign!);
  assert.equal(registry.getTask(explicit.id)!.callSign, "Captain", "an operator's own call sign is kept");
  await Promise.allSettled(launches);

  assert.equal(new Set(names).size, names.length, `distinct: ${names.join(", ")}`);
  for (const [i, name] of names.entries()) {
    assert.ok((AUTO_CALL_SIGN_DICTIONARY as readonly string[]).includes(name), `${name} is from the dictionary`);
    assert.equal(namesSoundAlike(name, "Atlas"), false, "never heard as the resident's reference name");
    assert.equal(namesSoundAlike(name, "Captain"), false);
    for (const other of names.slice(i + 1)) assert.equal(namesSoundAlike(name, other), false, `${name} and ${other}`);
    assert.equal(getTask(created[i]!.id)!.callSign, name, "persisted on the task row");
  }

  // Launched again, a task keeps the name its first launch gave it.
  await dispatcher.dispatch(created[0]!.id).catch(() => {});
  assert.equal(getTask(created[0]!.id)!.callSign, names[0]);
});

test("the task manager hands its launches the installed choice, and none is named without one", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const make = (title: string) => tasks.create({
    repoRoot: join(home, "missing-repo"), intent: title, title, kind: "ship", agent: "claude", workflowId: null, backlog: true,
  });
  const unnamed = make("Unnamed");
  await tasks.dispatch(unnamed.id);
  assert.equal(getTask(unnamed.id)!.callSign, undefined, "no choice installed: no name");

  tasks.useCallSignAllocation((task) => allocateCallSign(task, [], registry.listTasks()));
  const named = make("Named");
  await tasks.dispatch(named.id);
  const sign = getTask(named.id)!.callSign;
  assert.ok(sign && (AUTO_CALL_SIGN_DICTIONARY as readonly string[]).includes(sign), `took ${sign}`);
});

test("with every safe name taken a launch still claims its task and proceeds, unnamed, leaving every holder's name alone", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  // Every dictionary name answered to by a resident: none can be displaced.
  const roster = AUTO_CALL_SIGN_DICTIONARY.map((name, i) =>
    entry({ key: `resident:r${i}`, kind: "resident", name, isReferenceName: true }));
  let reachedProvisioning = 0;
  const dispatcher = new Dispatcher(registry, undefined, {
    assignCallSign: (task) => allocateCallSign(task, roster, registry.listTasks()),
    // Reaching the base lookup proves the launch went on past the claim; it stops here.
    resolveBases: async () => { reachedProvisioning++; throw new Error("stopped before provisioning"); },
  });
  const unnamed = tasks.create({
    repoRoot: "/repo", intent: "work", title: "Work", kind: "ship", agent: "claude", workflowId: null, backlog: true,
  });
  // The file shares one database, so earlier cases' tasks are in this catalog with their names.
  const namesBefore = () => registry.listTasks().filter((task) => task.id !== unnamed.id)
    .map((task) => [task.id, task.callSign ?? null] as const).sort();
  const before = namesBefore();
  const launch = dispatcher.dispatch(unnamed.id);
  const claimed = registry.getTask(unnamed.id)!;
  assert.equal(claimed.status, "dispatching", "the claim is written");
  assert.ok(claimed.dispatchedAt, "the launch is under way");
  assert.equal(claimed.callSign, undefined, "no name rather than one heard as another agent's");
  await launch.catch(() => {});
  assert.equal(reachedProvisioning, 1, "the launch proceeded past the claim");
  assert.equal(getTask(unnamed.id)!.callSign, undefined, "nothing stored");
  assert.equal(getTask(unnamed.id)!.error, "stopped before provisioning", "it failed only where this test stopped it");
  assert.deepEqual(namesBefore(), before, "no other task's name was touched");
});

test("with every name held but one finished task's, a launch reuses that exact name before going unnamed", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const [freed, ...held] = AUTO_CALL_SIGN_DICTIONARY;
  const roster = [
    ...held.map((name, i) => entry({ key: `resident:r${i}`, kind: "resident", name, isReferenceName: true })),
    entry({ key: "task:finished", name: freed!, taskId: "finished", state: "not-running" }),
  ];
  const dispatcher = new Dispatcher(registry, undefined, {
    // All other holders in this scenario are on its roster. Earlier tests share the database.
    assignCallSign: (task) => allocateCallSign(task, roster, [task]),
    resolveBases: async () => { throw new Error("stopped before provisioning"); },
  });
  const unnamed = tasks.create({
    repoRoot: "/repo", intent: "work", title: "Work", kind: "ship", agent: "claude", workflowId: null, backlog: true,
  });
  await dispatcher.dispatch(unnamed.id).catch(() => {});
  assert.equal(getTask(unnamed.id)!.callSign, freed, "the finished task's name is taken over");
});

test("a name that sounds like the required wake word is skipped for the next one", (t) => {
  const setup = (enabled: boolean, wakeWordRequired: boolean) => {
    assert.ok(applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled }).ok);
    setVoiceConfig({ wakeWord: "Juniper", wakeWordRequired });
  };
  t.after(() => { setup(false, false); setVoiceConfig({ wakeWord: "Houston" }); });
  assert.equal(chooseAutoCallSign([], "seed", ["Juniper", "Maple"], "Juniper"), "Maple");
  assert.equal(chooseAutoCallSign([], "seed", ["Juniper"], "Juniper"), null, "even when it is the only name left");
  // A task whose own walk of the dictionary starts at the word.
  const id = Array.from({ length: 5000 }, (_, i) => `wake-${i}`).find((seed) => chooseAutoCallSign([], seed) === "Juniper")!;
  assert.ok(id);
  setup(true, true);
  const next = allocateCallSign(mkTask({ id }), [], []);
  assert.ok(next && next !== "Juniper");
  for (const [flag, required] of [[false, true], [true, false]] as const) {
    setup(flag, required);
    assert.equal(allocateCallSign(mkTask({ id }), [], []), "Juniper", `flag ${flag}, switch ${required}`);
  }
});
