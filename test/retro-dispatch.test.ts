import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentType, Task } from "../src/shared/types.ts";
import type { RequiredSkillCommand } from "../src/server/skills/invoke.ts";
import type { CreateTaskInput, TaskManager } from "../src/server/tasks.ts";
import { runRetro, type RetroDeps } from "../src/server/retro.ts";
import { mkSession } from "./helpers/session-fixture.ts";

// Which harness a DISPATCHED retro is filed against, and what happens when none of them can run
// it. The route test proves the two arms over HTTP; this proves the selection underneath, which
// needs harnesses a real machine may not have installed.

function deps(over: Partial<RetroDeps> = {}): RetroDeps & { filed: CreateTaskInput[] } {
  const filed: CreateTaskInput[] = [];
  return {
    filed,
    tasks: {
      create(input: CreateTaskInput): Task {
        filed.push(input);
        return { id: `task-${filed.length}`, ...input } as unknown as Task;
      },
    } as unknown as TaskManager,
    promptBlocker: () => null,
    resolveRepoRoot: async () => ({ ok: true as const, repoRoot: "/repo" }),
    skillForAgent: () => ({ ok: true as const, command: "/retro" }),
    requireSkill: () => ({ ok: true as const, command: "/retro" }),
    remember: () => {},
    // No session has a retro task linked yet, and linking one writes nowhere.
    retroTaskIdForSession: () => null,
    recordRetroTask: () => {},
    ...over,
  };
}

/** A session nothing can be typed into - the fallback's ordinary input. */
function dead(agent: AgentType) {
  return mkSession({
    agent,
    runtime: "terminal",
    terminals: [],
    cwd: "/repo/wt",
    repoRoot: "/repo",
    gitBranch: "feature/x",
  });
}

/** A session a turn CAN reach, so the live arm runs and its delivery is what decides. */
function live(agent: AgentType) {
  return mkSession({
    agent,
    runtime: "sdk",
    state: "idle",
    cwd: "/repo/wt",
    repoRoot: "/repo",
    gitBranch: "feature/x",
  });
}

/**
 * Every shipped harness declares a skills directory - Pi included, which is easy to get wrong
 * because Pi is the one that loads no repository FILES. So the selection asks whether a
 * harness can actually invoke the skill, and the session's own is asked first and once.
 */
test("the session's own harness is asked first, and asked about the right skill", async () => {
  const asked: Array<[AgentType, string]> = [];
  const d = deps({
    skillForAgent: (agent, id): RequiredSkillCommand => {
      asked.push([agent, id]);
      return { ok: true, command: "/retro" };
    },
  });
  const result = await runRetro(dead("pi"), d);

  assert.equal(result.kind, "dispatched");
  assert.deepEqual(asked, [["pi", "retro"]], "the shipped action's own required skill, once");
  assert.equal(d.filed[0]!.agent, "pi");
});

test("a session's own harness is preferred when it can run the skill", async () => {
  const d = deps();
  const result = await runRetro(dead("claude"), d);

  assert.equal(result.kind, "dispatched");
  assert.equal(d.filed[0]!.agent, "claude");
  assert.equal(d.filed[0]!.backlog, true, "a retro never jumps the queue it was filed behind");
  assert.equal(d.filed[0]!.repoRoot, "/repo");
});

test("a harness that cannot run the skill hands the retro to one that can", async () => {
  const d = deps({
    skillForAgent: (agent): RequiredSkillCommand =>
      agent === "codex"
        ? { ok: false, message: "codex's link drifted" }
        : { ok: true, command: "/retro" },
  });
  const result = await runRetro(dead("codex"), d);

  assert.equal(result.kind, "dispatched");
  assert.equal(d.filed[0]!.agent, "claude");
});

/**
 * The Inspector's finding, pinned: the dispatch arm types nothing, so it looks like it has
 * nothing to gate - but the skill is where the human-approval ceremony lives, and a task filed
 * without it names a procedure the agent it reaches cannot load.
 */
test("no harness can run the skill, so nothing is filed at all", async () => {
  const d = deps({
    skillForAgent: (): RequiredSkillCommand => ({
      ok: false,
      message: "Enable Skills and the retro skill before sending this instruction.",
    }),
  });
  const result = await runRetro(dead("claude"), d);

  assert.equal(result.kind, "refused");
  if (result.kind !== "refused") return;
  assert.equal(result.status, 409);
  assert.match(result.error, /Enable Skills and the retro skill/);
  assert.match(result.error, /cannot load the procedure/);
  assert.equal(d.filed.length, 0, "a retro with no procedure is not a retro");
});

/** Every candidate is tried before giving up, so one drifted link does not sink the retro. */
test("a refusal is reported only after every harness has been asked", async () => {
  const asked: AgentType[] = [];
  const d = deps({
    skillForAgent: (agent): RequiredSkillCommand => {
      asked.push(agent);
      return { ok: false, message: `${agent} link drifted` };
    },
  });
  const result = await runRetro(dead("claude"), d);

  assert.equal(result.kind, "refused");
  assert.deepEqual(asked, ["claude", "codex", "pi", "gemini"], "the session's own harness first");
  assert.equal(d.filed.length, 0);
});

/**
 * A live session is not a promise of delivery, and the two ways the write fails are opposite
 * problems. Delivery is a paste followed by a submit, so a submit that fails leaves the packet
 * in the composer (`pasted: true`) and retrying appends a second retro under the first.
 *
 * Documented in `docs/repository-memory.md`, so these pin the sentence rather than leaving it
 * as prose that could quietly stop being true.
 */
test("a delivery that never reached the composer is reported as retryable", async () => {
  const d = deps({
    inject: async () => ({ ok: false, error: "pane is busy", pasted: false, submitVerified: false }),
  });
  const result = await runRetro(live("claude"), d);

  assert.equal(result.kind, "refused");
  if (result.kind !== "refused") return;
  assert.equal(result.status, 503);
  assert.equal(result.pasted, false);
  assert.match(result.error, /pane is busy/);
});

test("a delivery whose SUBMIT failed says the text is already in the composer", async () => {
  const d = deps({
    // The one refusal that must not be retried from the top: `injectPromptLocked` returns
    // `pasted: true` whatever the submit did, because the bytes are in the composer.
    inject: async () => ({ ok: false, error: "submit not verified", pasted: true, submitVerified: false }),
  });
  const result = await runRetro(live("claude"), d);

  assert.equal(result.kind, "refused");
  if (result.kind !== "refused") return;
  assert.equal(result.status, 503);
  assert.equal(result.pasted, true, "a caller that retried this would type a second retro");
});

test("a refusal that attempted no write carries no pasted claim at all", async () => {
  const d = deps({
    skillForAgent: (): RequiredSkillCommand => ({ ok: false, message: "skills are off" }),
  });
  const result = await runRetro(dead("claude"), d);

  assert.equal(result.kind, "refused");
  if (result.kind !== "refused") return;
  // Absent, not `false`: the field is a report about a write, and no write was attempted.
  assert.equal(result.pasted, undefined);
});

test("the repository is resolved to a main checkout, and a refusal files nothing", async () => {
  const d = deps({
    resolveRepoRoot: async () => ({ ok: false as const, error: "not a git repository: /repo/wt" }),
  });
  const result = await runRetro(dead("claude"), d);

  assert.equal(result.kind, "refused");
  if (result.kind !== "refused") return;
  assert.equal(result.status, 409);
  assert.match(result.error, /not a git repository/);
  assert.equal(d.filed.length, 0);
});

/** A task manager that remembers what it filed, as the real one does, and a link table standing in for the database. */
function linkedDeps(over: Partial<RetroDeps> = {}) {
  const links = new Map<string, string>();
  const tasks = new Map<string, Task>();
  let dispatches = 0;
  const holds: Array<boolean | undefined> = [];
  const d = deps({
    tasks: {
      create(input: CreateTaskInput): Task {
        const task = { id: `task-${tasks.size + 1}`, status: "backlog", ...input } as unknown as Task;
        tasks.set(task.id, task);
        return task;
      },
      get: (id: string) => tasks.get(id),
      async dispatch(id: string, options?: { overridePauseHold?: boolean }) {
        dispatches += 1;
        holds.push(options?.overridePauseHold);
        // A launch takes a moment: the second ask arrives while the first is still in flight.
        await new Promise((resolve) => setTimeout(resolve, 20));
        const task = { ...tasks.get(id)!, status: "running" } as Task;
        tasks.set(id, task);
        return { ok: true as const, task };
      },
      async remove(id: string) {
        tasks.delete(id);
        return { ok: true as const };
      },
    } as unknown as TaskManager,
    retroTaskIdForSession: (sessionId: string) => links.get(sessionId) ?? null,
    recordRetroTask: (sessionId: string, taskId: string) => void links.set(sessionId, taskId),
    ...over,
  });
  return { d, links, tasks, holds, dispatches: () => dispatches };
}

test("the retro task is linked to its session as it is created, so nothing has to be guessed from its intent", async () => {
  const f = linkedDeps();
  const session = dead("claude");
  const result = await runRetro(session, f.d, { startNow: true });
  assert.equal(result.kind, "started");
  assert.equal(f.links.get(session.id), result.kind === "started" ? result.task.id : null);
});

test("two asks at once for the same session start one retro task, and the second reuses the first", async () => {
  const f = linkedDeps();
  const session = dead("claude");
  const [first, second] = await Promise.all([runRetro(session, f.d, { startNow: true }), runRetro(session, f.d, { startNow: true })]);
  assert.equal(f.tasks.size, 1, "one task was filed");
  assert.equal(f.dispatches(), 1, "and launched once");
  assert.equal(first.kind, "started");
  assert.equal(second.kind, "started");
  assert.equal(first.kind === "started" && second.kind === "started" ? first.task.id === second.task.id : false, true);
});

test("a retro task already filed in the backlog is the one that starts, never a second", async () => {
  const f = linkedDeps();
  const session = dead("claude");
  const filed = await runRetro(session, f.d);
  assert.equal(filed.kind, "dispatched");
  const started = await runRetro(session, f.d, { startNow: true });
  assert.equal(started.kind, "started");
  assert.equal(f.tasks.size, 1);
  assert.equal(f.dispatches(), 1);
});

test("a refused start takes back only the task it filed; a task that was already in the backlog stays", async () => {
  const refuse = { async dispatch() { return { ok: false as const, error: "no slot" }; } };
  const f = linkedDeps();
  Object.assign(f.d.tasks as unknown as object, refuse);
  const session = dead("claude");
  const filed = await runRetro(session, f.d);
  assert.equal(filed.kind, "dispatched");
  const asked = await runRetro(session, f.d, { startNow: true });
  assert.equal(asked.kind, "queued", "refused, so it waits where it was");
  assert.equal(f.tasks.size, 1, "the task the person filed is still there");
  const fresh = linkedDeps();
  Object.assign(fresh.d.tasks as unknown as object, refuse);
  const nothing = await runRetro(dead("claude"), fresh.d, { startNow: true });
  assert.equal(nothing.kind, "refused");
  assert.equal(fresh.tasks.size, 0, "a task filed just now for a launch that failed is taken back");
});

test("only an operator's explicit start lifts the launch hold; any other caller's start honours it", async () => {
  const seen: Array<boolean | undefined> = [];
  for (const options of [{ startNow: true }, { startNow: true, overridePauseHold: false }, { startNow: true, overridePauseHold: true }]) {
    const f = linkedDeps();
    await runRetro(dead("claude"), f.d, options);
    seen.push(...f.holds);
  }
  assert.deepEqual(seen, [false, false, true]);
});
