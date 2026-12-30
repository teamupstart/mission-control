import assert from "node:assert/strict";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { PASSES, USAGE_LIMIT, boundV2, nextSession, sessionGone, taskOfV2, withProviders } from "./helpers/workflow-v2-trouble.ts";
import { tempDir } from "./temp-root.mjs";

// The 48 causes behind the 810 times V1's runs stopped between December 8 and 29, 2026, by name
// (docs/plans/workflows-v2/phase-3-runs-itself.md, section 7). Each is played against V2, or V2 has
// no such step. A cause marked `open` belongs to the phase that builds what it needs. Phase 8
// removes `open` from this file, so none can be left.

const home = tempDir("mission-workflow-v2-replays-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { createCopies, LAST_COMMIT_NOTE, NO_COPY_NOTE } = await import("../src/server/workflows-v2/copy.ts");
const { StackDiffBaseError } = await import("../src/server/stacking/diff-base.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const NO_STEP = "V2 has no such step";
type End = typeof NO_STEP | { open: 5 } | (() => Promise<void>);
interface Group { stops: number; causes: Record<string, End> }

/** The round goes on as if nothing had happened. */
function reviewed(f: V2Fixture, round = 1): void {
  assert.deepEqual([f.run().state, f.run().round, f.judges.open], ["judging", round, ["Ann"]]);
  assert.equal(f.registry.pendingReviews(f.session().id).length, 0, "nobody is asked anything");
}
const noteOf = (f: V2Fixture): string | null => f.store.roundOf(f.run().id, f.run().round)!.copies.at(-1)!.repos[0]!.note;
/** Everything a copy may take before it settles for less. */
const waitForCopy = async (f: V2Fixture): Promise<void> => { for (let tries = 0; tries < 13; tries += 1) await f.pass(10 * SECOND); };

const CLEAN = JSON.stringify({ summary: "Fine.", findings: [], resolved: [] });
/** Local Inspector in front of Ann, over a provider that answers from the test. */
async function inspected(say: () => string | Error): Promise<V2Fixture> {
  const { InspectorConfigSchema } = await import("../src/shared/protocol.ts");
  const f = await createV2Fixture({
    stages: [[{ id: "inspector", kind: "check", slot: "inspector" }], ["Ann"]],
    parts: { inspector: {
      config: () => InspectorConfigSchema.parse({ enabled: true, localReview: true }), previewOn: () => true, fallback: () => null,
      execution: async () => ({ runner: { id: "claude" }, model: { id: "a-model" }, effort: null }),
      runner: (id) => ({ id, label: "Claude", sandbox: null, run: async () => {
        const reply = say();
        if (reply instanceof Error) throw reply;
        return reply;
      } }) as never,
    } },
  });
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  f.bind();
  await f.submit();
  await f.commandsDone();
  return f;
}
/** It never answers: it is tried for an hour, then the round goes on with a note and without a card. */
async function inspectorNever(reply: string | Error): Promise<void> {
  const f = await inspected(() => reply);
  assert.equal(f.row("inspector").state, "retry");
  for (let tries = 0; tries < 10 && f.row("inspector").state !== "done"; tries += 1) {
    await f.pass(16 * MINUTE);
    await f.commandsDone();
  }
  assert.match(f.row("inspector").note!, /It couldn't run/);
  reviewed(f);
}

const GROUPS: Record<string, Group> = {
  "Repair rounds used up": {
    stops: 89,
    causes: {
      "Rounds used up": async () => {
        const f = await boundV2({ repairRounds: 1 });
        await f.submit();
        f.judges.fail("Ann");
        await f.pass(11 * SECOND);
        await f.submit();
        f.judges.fail("Ann");
        await f.pass(HOUR);
        assert.deepEqual([f.run().state, f.run().cardKind], ["asking", "rounds_used_up"]);
        assert.equal(f.registry.pendingReviews(f.session().id).length, 1, "one card");
      },
    },
  },
  "Evidence": {
    stops: 63,
    causes: {
      "Evidence file changed": async () => {
        const f = await boundV2();
        writeFileSync(join(f.repo, "a.txt"), "first");
        writeFileSync(join(f.repo, "b.txt"), "first");
        await f.submit("Done.", [{ path: "a.txt" }, { path: "b.txt" }]);
        writeFileSync(join(f.repo, "a.txt"), "changed");
        rmSync(join(f.repo, "b.txt"));
        reviewed(f);
        const kept = f.v2.run.deps.evidence.forRound(f.run(), 1);
        assert.deepEqual(kept.map((item) => f.v2.files.read(item.sha256)?.toString()), ["first", "first"]);
      },
      "Evidence mapping unreadable": async () => {
        const f = await boundV2();
        const reply = await f.submit("Done.", [{ path: "never-made.txt", caption: "criterion ???" }, { command: "npm test", exitCode: 0, output: "ok" }]);
        reviewed(f);
        assert.deepEqual(reply.evidence.map((item) => item.attached), [false, true]);
      },
      "Unchanged evidence": async () => {
        const f = await boundV2();
        const same = [{ command: "npm test", exitCode: 0, output: "ok" }];
        await f.submit("Done.", same);
        f.judges.fail("Ann");
        await f.pass(11 * SECOND);
        await f.submit("Done.", same);
        reviewed(f, 2);
      },
    },
  },
  "Taking the review copy": {
    stops: 56,
    causes: {
      "Base, GitHub or git fetch": async () => {
        const f = await boundV2();
        f.registry.upsertTask({ ...taskOfV2(f, f.session().id), stackBaseBranch: "parent" });
        f.v2.run.deps.takeCopy = createCopies({
          registry: f.registry, files: f.v2.files, stackBase: async () => { throw new StackDiffBaseError("git fetch failed"); },
        });
        await f.submit();
        reviewed(f);
        assert.match(noteOf(f)!, /parent branch couldn't be read/);
      },
      "Disk full": async () => {
        const f = await boundV2();
        const real = f.v2.run.deps.takeCopy;
        let full = true;
        f.v2.run.deps.takeCopy = (input) => (full ? Promise.reject(new Error("ENOSPC: no space left on device")) : real(input));
        await f.submit();
        await f.pass(MINUTE);
        assert.equal(f.run().waitKind, "copy");
        full = false;
        await f.pass(10 * SECOND);
        reviewed(f);
        assert.equal(noteOf(f), null, "with room again, nothing is missing");
      },
      "Checkout moved": async () => {
        const f = await boundV2();
        renameSync(f.repo, `${f.repo}-moved`);
        await f.submit();
        await waitForCopy(f);
        reviewed(f);
        assert.equal(noteOf(f), NO_COPY_NOTE);
      },
      "Daemon restart during the copy": async () => {
        const f = await boundV2();
        f.v2.run.deps.takeCopy = () => new Promise(() => {});
        f.v2.run.startRound(f.store.bindings.get(f.v2.bindings()[0]!.id)!, "session", "Done.");
        assert.deepEqual([f.run().waitKind, f.judges.open], ["copy", []]);
        await f.restart();
        reviewed(f);
      },
      "Transcript too long": async () => {
        const f = await boundV2({ parts: { readRequest: () => { throw new Error("the transcript is too long to read"); } } });
        await f.submit();
        reviewed(f);
        assert.match(f.store.roundOf(f.run().id, 1)!.requestText, /No request was recorded/);
      },
      "File missing": async () => {
        const f = await boundV2();
        rmSync(join(f.repo, "app.txt"));
        writeFileSync(join(f.repo, ".git", "index"), "broken");
        await f.submit();
        await waitForCopy(f);
        reviewed(f);
        assert.equal(noteOf(f), LAST_COMMIT_NOTE);
      },
    },
  },
  "Session ended": {
    stops: 56,
    causes: {
      "Session disappeared": async () => {
        const repairing = async (): Promise<V2Fixture> => {
          const f = await boundV2();
          await f.submit();
          f.judges.fail("Ann");
          await f.pass(11 * SECOND);
          f.registry.upsertTask(taskOfV2(f, f.session().id));
          await sessionGone(f);
          return f;
        };
        const followed = await repairing();
        nextSession(followed);
        await followed.pass(11 * SECOND);
        assert.equal(followed.store.bindings.get(followed.run().bindingId)!.sessionId, "next");
        assert.equal(followed.typed.length, 2, "the next session gets the findings");

        const closed = await repairing();
        closed.registry.upsertTask(taskOfV2(closed, null, "done"));
        assert.deepEqual([closed.run().state, closed.run().endedReason], ["stopped", "Its task ended."]);
      },
      "Session lost during a pull request step": { open: 5 },
    },
  },
  "AI provider at its limit": {
    stops: 10,
    causes: {
      "Provider quota": async () => {
        const { f, calls, ...go } = await withProviders([["Ann"], ["Bob"]], (id) => (id === "claude" ? new Error(USAGE_LIMIT) : PASSES));
        await go.submit();
        assert.deepEqual([f.run().result, calls], ["passed", ["claude", "codex", "claude", "codex"]], "Codex takes over");

        const out = await withProviders([["Ann"], ["Bob"]], (id, name) => (name === "Bob" ? PASSES : new Error(id === "claude" ? USAGE_LIMIT : "provider is down")));
        await out.submit();
        assert.equal(out.f.run().state, "judging");
        for (let tries = 0; tries < 8; tries += 1) await out.pass(16 * MINUTE);
        assert.equal(out.f.run().result, "passed_with_notes");
        assert.match(out.f.run().notes.join("\n"), /Ann was skipped/);
      },
    },
  },
  "Instruction not delivered": {
    stops: 2,
    causes: {
      "Delivery refused": async () => {
        const f = await boundV2();
        await f.submit();
        f.judges.fail("Ann");
        f.terminal.answer = { ok: false, pasted: false, error: "refused" };
        await f.pass(11 * SECOND);
        f.terminal.answer = { ok: true };
        await f.pass(11 * SECOND);
        assert.equal(f.typed.length, 1);
        assert.equal(f.run().state, "working");
      },
      "Skill reload": { open: 5 },
    },
  },
  "Local Inspector couldn't finish": {
    stops: 75,
    causes: {
      "Local Inspector: provider unavailable": () => inspectorNever(new Error("provider is down")),
      "Local Inspector: authentication": () => inspectorNever(new Error("Not logged in. Run /login")),
      "Local Inspector: deadline": () => inspectorNever(new Error("timed out after 600000ms")),
      "Local Inspector: invalid verdict": () => inspectorNever("It looks fine to me."),
      // V1's reviewer asked for more of the repository than its budget allowed. V2's opens files itself.
      "Local Inspector: requested": async () => {
        const f = await inspected(() => CLEAN);
        assert.equal(f.row("inspector").outcome, "passed");
        reviewed(f);
      },
      "Local Inspector: size": async () => {
        const f = await inspected(() => new Error("prompt is too long: 250000 tokens > 200000 maximum"));
        assert.match(f.row("inspector").note!, /too long/);
        reviewed(f);
      },
    },
  },
  "Local Inspector's own checks": {
    stops: 138,
    causes: {
      "Local Inspector: redaction": NO_STEP,
      "Local Inspector: quota": NO_STEP,
      "Local Inspector: saturation": NO_STEP,
      "Local Inspector: capability": NO_STEP,
      "Local Inspector: resolution": NO_STEP,
      "Local Inspector: query budget": NO_STEP,
      "Local Inspector: policy": NO_STEP,
      "Local Inspector: binary": NO_STEP,
      "Local Inspector: incompatible": NO_STEP,
      "Local Inspector: assignment": NO_STEP,
      "Local Inspector: unreconciled": NO_STEP,
      "Local Inspector: allowance": NO_STEP,
      // The report counts these two without naming them.
      "Local Inspector: other (1)": NO_STEP,
      "Local Inspector: other (2)": NO_STEP,
    },
  },
  "Command timed out": { stops: 29, causes: {
    "Command timeout": async () => {
      const f = await createV2Fixture({ stages: [[{ id: "test", kind: "check", slot: "test" }], ["Ann"]] });
      f.setCommand("test", ["sh", "-c", "grep -q fast app.txt || sleep 60"], { timeoutMs: 1_000 });
      writeFileSync(join(f.repo, "app.txt"), "slow\n");
      f.bind();
      await f.submit();
      await f.commandsDone();
      await f.pass(11 * SECOND);
      assert.deepEqual([f.run().state, f.run().cardKind], ["working", null]);
      assert.match(f.typed.at(-1)!, /didn't finish within 1 second/, "the session gets it like any other failure");
      writeFileSync(join(f.repo, "app.txt"), "fast\n");
      await f.submit();
      await f.commandsDone();
      reviewed(f, 2);
    },
  } },
  "Pull request draft": {
    stops: 173,
    causes: {
      "Draft: not staged": { open: 5 },
      "Draft: preflight unverified": { open: 5 },
      "Draft: wants changes": { open: 5 },
      "Draft: quota": { open: 5 },
      "Draft: other episode": { open: 5 },
    },
  },
  "Published pull request": {
    stops: 109,
    causes: {
      "Published pull request: readback": { open: 5 },
      "Published pull request: text differs": { open: 5 },
      "Published pull request: head not recovered": { open: 5 },
      "Published pull request: files differ": { open: 5 },
      "Published pull request: base moved": { open: 5 },
      "Published pull request: checkout changed": { open: 5 },
    },
  },
  "Pull request over before the last check": { stops: 10, causes: { "Pull request closed or merged before the gate": { open: 5 } } },
};

test("every cause is here once, and only later phases have open ones", () => {
  const names = Object.values(GROUPS).flatMap((group) => Object.keys(group.causes));
  assert.deepEqual([names.length, new Set(names).size], [48, 48]);
  assert.equal(Object.values(GROUPS).reduce((sum, group) => sum + group.stops, 0), 810);
});

for (const [group, { causes }] of Object.entries(GROUPS)) {
  for (const [cause, end] of Object.entries(causes)) {
    if (typeof end === "function") test(`${group}: ${cause}`, end);
    else if (typeof end === "object") test(`${group}: ${cause}`, { todo: `phase ${end.open}` }, () => {});
  }
}
