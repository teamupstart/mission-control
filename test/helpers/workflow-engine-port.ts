import assert from "node:assert/strict";
import { test } from "node:test";
import type { CreateWorkflowBinding } from "../../src/shared/protocol.ts";
import type { Session } from "../../src/shared/types.ts";
import type { WorkflowEngine } from "../../src/shared/workflow.ts";
import type { WorkflowEnginePort } from "../../src/server/workflow-engines/port.ts";

export interface WorkflowEnginePortFixture {
  readonly engine: WorkflowEngine;
  readonly port: WorkflowEnginePort;
  /** Primary published workflow owned by this engine. */
  readonly workflowId: string;
  readonly workflowVersionId: string;
  /** Second distinct published workflow owned by this engine (for assignment conflict tests). */
  readonly otherWorkflowId: string;
  /** Live source conversation to bind and inspect. */
  readonly session: Session;
  readonly noteKey: string;
  /** Live session sharing the same conversation identity (for Continue-in-Terminal move). */
  readonly transferTarget: Session;
  /** Second live session sharing the same conversation identity (for Hibernation wake move). */
  readonly wakeTarget: Session;
  /** Build a CreateWorkflowBinding input for the given session and version. */
  bindingInput(overrides?: Partial<CreateWorkflowBinding>): CreateWorkflowBinding;
  /** Seed an open run on the given binding and return its run id. */
  seedOpenRun(bindingId: string): string;
  /** Optional: seed a condition that blocks `reset(noteKey, "check")`. */
  seedResetBlocker?(bindingId: string, runId: string): void;
  /** Execute a synchronous callback inside the caller's ownership transaction (for move.move). */
  inTransaction<T>(fn: () => T): T;
  /** Optional: seed a pending or spent merge gate on the given PR key. */
  seedGatedPr?(prKey: string): Promise<void> | void;
  /** How this engine lets go of a session while keeping the binding. By default, by pausing it. */
  pause?(bindingId: string): void;
  cleanup(): Promise<void> | void;
}

/** What an engine can't do yet. It has to say so in a sentence. */
export interface NotYet {
  launching?: boolean;
  moving?: boolean;
}

/**
 * Shared contract test suite for any `WorkflowEnginePort` implementation.
 *
 * Phase 1 runs this suite against `V1WorkflowEngineAdapter`; later phases run the exact same
 * suite against V2 so both engines uphold the same router contract.
 */
export function defineWorkflowEnginePortTests(
  label: string,
  createFixture: () => Promise<WorkflowEnginePortFixture> | WorkflowEnginePortFixture,
  notYet: NotYet = {},
): void {
  test(`${label}: facts and launchBlock report workflow metadata and reject unknown ids`, async () => {
    const f = await createFixture();
    try {
      const facts = f.port.facts(f.workflowId);
      assert.ok(facts, "published workflow returns facts");
      assert.equal(facts.engine, f.engine);
      assert.equal(typeof facts.name, "string");
      assert.ok(facts.name.length > 0);
      assert.equal(facts.versionId, f.workflowVersionId);
      assert.equal(facts.archived, false);
      assert.equal(typeof facts.acceptsEvidence, "boolean");
      assert.equal(typeof facts.opensPullRequest, "boolean");
      assert.equal(typeof facts.needsLiveDelivery, "boolean");

      assert.equal(f.port.facts("workflow-does-not-exist"), null);

      const okLaunch = f.port.launchBlock(f.workflowId, {
        agent: f.session.agent,
        repoRoot: f.session.repoRoot,
      });
      if (notYet.launching) assert.match(okLaunch?.message ?? "", /\.$/);
      else assert.equal(okLaunch, null);

      const missingLaunch = f.port.launchBlock("workflow-does-not-exist", {
        agent: f.session.agent,
        repoRoot: f.session.repoRoot,
      });
      assert.ok(missingLaunch, "unknown workflow id produces a launch block");
      assert.equal(typeof missingLaunch.message, "string");
    } finally {
      await f.cleanup();
    }
  });

  test(`${label}: bind, ownership, checkout, updateBinding, assignmentBlock and unbind lifecycle`, async () => {
    const f = await createFixture();
    try {
      assert.equal(f.port.assignmentBlock(f.workflowId, f.session), null);
      assert.equal(f.port.ownership(f.noteKey), null);
      assert.equal(f.port.checkout("binding-does-not-exist"), null);

      const created = f.port.bind(f.bindingInput());
      assert.equal(created.ok, true);
      const binding = created.value;

      const owner = f.port.ownership(f.noteKey);
      assert.ok(owner);
      assert.equal(owner.engine, f.engine);
      assert.equal(owner.bindingId, binding.id);
      assert.equal(owner.workflowId, f.workflowId);
      assert.equal(owner.workflowVersionId, f.workflowVersionId);
      assert.equal(owner.state, "active");
      assert.ok(Array.isArray(owner.ownSkillIds));

      assert.ok(f.port.bindings().some((b) => b.id === binding.id));
      assert.ok(f.port.bindingSummaries().some((b) => b.id === binding.id));
      assert.equal(f.port.checkout(binding.id), f.session.cwd);

      assert.ok(
        f.port.assignmentBlock(f.otherWorkflowId, f.session),
        "active binding blocks assigning a different workflow",
      );

      if (f.pause) f.pause(binding.id);
      else assert.equal(f.port.updateBinding(binding.id, { state: "paused" }).ok, true);
      assert.equal(f.port.ownership(f.noteKey)?.state, "paused");

      const unbound = f.port.unbind(binding.id);
      assert.equal(unbound.ok, true);
      assert.equal(f.port.ownership(f.noteKey), null);
    } finally {
      await f.cleanup();
    }
  });

  test(`${label}: claimCompletion, planOwner, ownsLastPrompt and pullRequests satisfy the port contract`, async () => {
    const f = await createFixture();
    try {
      const created = f.port.bind(f.bindingInput());
      assert.equal(created.ok, true);

      const claim = await f.port.claimCompletion(f.session.id, {
        completionKind: "drain",
        marker: "a".repeat(64),
        expectedWorkCycle: null,
        summary: "Finished work",
        evidenceFingerprint: "b".repeat(64),
        expectedIntent: null,
      });
      assert.equal(typeof claim.claimed, "boolean");
      if (claim.claimed) {
        assert.equal(typeof claim.runId, "string");
      } else {
        assert.ok(claim.reason === "no_binding" || claim.reason === "manual_trigger");
      }

      const planCtx = f.port.planOwner({ sessionId: f.session.id });
      assert.ok(
        planCtx.owner === "workflow" || planCtx.owner === "skill" || planCtx.owner === "unavailable",
      );

      assert.equal(
        f.port.ownsLastPrompt({
          runId: "run-does-not-exist",
          sessionId: f.session.id,
          episodeId: "ep-1",
          promptedAt: Date.now(),
          promptRevision: 1,
        }),
        false,
      );

      assert.equal(
        f.port.pullRequests.createProblem(f.session, "primary"),
        null,
      );
      assert.ok(Array.isArray(f.port.submittedSessions()));
      assert.ok(Array.isArray(f.port.repeatOffenders()));
    } finally {
      await f.cleanup();
    }
  });

  test(`${label}: reset check and apply clear bindings and honor reset blockers`, async () => {
    const f = await createFixture();
    try {
      const created = f.port.bind(f.bindingInput());
      assert.equal(created.ok, true);

      assert.equal(f.port.reset(f.noteKey, "check"), null);
      assert.equal(f.port.reset(f.noteKey, "apply"), null);
      assert.equal(f.port.ownership(f.noteKey), null);

      if (f.seedResetBlocker) {
        const rebound = f.port.bind(f.bindingInput());
        assert.equal(rebound.ok, true);
        const runId = f.seedOpenRun(rebound.value.id);
        f.seedResetBlocker(rebound.value.id, runId);
        const blocker = f.port.reset(f.noteKey, "check");
        assert.ok(blocker && blocker.length > 0, "reset blocker prevents conversation reset");
      }
    } finally {
      await f.cleanup();
    }
  });

  if (!notYet.moving) test(`${label}: move port pins, validates, transfers, wakes and abandons bindings`, async () => {
    const f = await createFixture();
    try {
      const created = f.port.bind(f.bindingInput());
      assert.equal(created.ok, true);
      const binding = created.value;

      const pinned = f.port.move.pinned(f.noteKey);
      assert.equal(pinned.length, 1);
      assert.equal(pinned[0]!.engine, f.engine);
      assert.equal(pinned[0]!.bindingId, binding.id);
      assert.equal(f.port.move.unchanged(f.noteKey, pinned), true);
      assert.equal(f.port.move.messageInFlight(f.noteKey), false);
      await f.port.move.beforeMove(f.noteKey);

      // Continue-in-Terminal: transfer pinned binding onto a new live session with the same noteKey.
      const publishTransfer = f.inTransaction(() =>
        f.port.move.move(
          { sessionId: f.session.id, noteKey: f.noteKey },
          f.transferTarget,
          pinned,
        ),
      );
      publishTransfer();

      const transferred = f.port.bindings().find((b) => b.id === binding.id);
      assert.ok(transferred);
      assert.equal(transferred.sessionId, f.transferTarget.id);
      assert.equal(f.port.move.unchanged(f.noteKey, pinned), false);

      // Hibernation wake: move without pinned bindings onto a resumed session of the same conversation.
      const publishWake = f.inTransaction(() =>
        f.port.move.move(
          { sessionId: f.transferTarget.id, noteKey: f.noteKey },
          f.wakeTarget,
        ),
      );
      publishWake();

      const woken = f.port.bindings().find((b) => b.id === binding.id);
      assert.ok(woken);
      assert.equal(woken.sessionId, f.wakeTarget.id);
      assert.equal(woken.state, "active");

      // Abandoning a pinned set is safe to call.
      const wokenPinned = f.port.move.pinned(f.noteKey);
      f.port.move.abandon(wokenPinned);
    } finally {
      await f.cleanup();
    }
  });

  test(`${label}: runs filter, cancel and mergeGate`, async () => {
    const f = await createFixture();
    try {
      const created = f.port.bind(f.bindingInput());
      assert.equal(created.ok, true);
      const runId = f.seedOpenRun(created.value.id);

      assert.ok(f.port.runs().some((r) => r.id === runId));
      assert.ok(f.port.runs({ noteKey: f.noteKey }).some((r) => r.id === runId));
      assert.ok(f.port.runs({ sessionId: f.session.id }).some((r) => r.id === runId));
      assert.equal(f.port.runs({ noteKey: "nk-unmatched-filter" }).length, 0);
      assert.equal(f.port.runs({ sessionId: "session-unmatched-filter" }).length, 0);
      assert.equal(
        f.port.runs({ noteKey: "nk-unmatched-filter", sessionId: "session-unmatched-filter" }).length,
        0,
      );
      assert.ok(
        f.port.runs({ noteKey: f.noteKey, sessionId: "session-unmatched-filter" }).some((r) => r.id === runId),
      );
      assert.ok(
        f.port.runs({ noteKey: "nk-unmatched-filter", sessionId: f.session.id }).some((r) => r.id === runId),
      );

      const missing = f.port.cancel("run-does-not-exist", "req-missing");
      assert.equal(missing.ok, false);
      assert.equal(missing.reason, "not_found");

      const cancelled = f.port.cancel(runId, "req-cancel-port");
      assert.equal(cancelled.ok, true);

      assert.equal(
        await f.port.mergeGate("https://github.com/example/repo/pull/9999"),
        "none",
      );
      if (f.seedGatedPr) {
        const prKey = "https://github.com/example/repo/pull/42";
        await f.seedGatedPr(prKey);
        const standing = await f.port.mergeGate(prKey);
        assert.ok(standing === "pending" || standing === "spent");
      }
    } finally {
      await f.cleanup();
    }
  });
}
