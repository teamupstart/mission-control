import { rmSync } from "node:fs";
import { after } from "node:test";
import { defineWorkflowEnginePortTests } from "./helpers/workflow-engine-port.ts";
import { createV2Fixture } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-v2-port-");
process.env.MISSION_HOME = home;
const { closeDb, openDb } = await import("../src/server/db.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

// The same contract V1's adapter answers to. Launching a task comes with phase 5, and moving a
// conversation with phase 6.
defineWorkflowEnginePortTests("WorkflowsV2", async () => {
  const f = await createV2Fixture();
  const other = f.publish([["Cat"]], `Other ${f.workflow.workflowId}`);
  const session = f.session();
  return {
    engine: "v2",
    port: f.v2,
    workflowId: f.workflow.workflowId,
    workflowVersionId: f.workflow.versionId,
    otherWorkflowId: other.workflowId,
    session,
    noteKey: f.noteKey,
    transferTarget: session,
    wakeTarget: session,
    bindingInput: (over) => ({ sessionId: session.id, workflowVersionId: f.workflow.versionId, triggerMode: "manual", deliveryMode: "live", maxRepairRounds: 3, ...over }),
    seedOpenRun: (bindingId) => f.v2.run.startRound(f.store.bindings.get(bindingId)!, "operator", "Done.").id,
    // The one thing that holds a reset up: a message is being typed right now.
    seedResetBlocker: (bindingId) => { (f.v2.run.messages as unknown as { typing: Map<string, Promise<void>> }).typing.set(bindingId, Promise.resolve()); },
    inTransaction: (fn) => {
      openDb().exec("BEGIN IMMEDIATE");
      try {
        const value = fn();
        openDb().exec("COMMIT");
        return value;
      } catch (error) {
        openDb().exec("ROLLBACK");
        throw error;
      }
    },
    // V2 lets go when a run finishes. Nobody pauses a binding by hand.
    pause: (bindingId) => {
      const run = f.v2.run.startRound(f.store.bindings.get(bindingId)!, "operator", "Done.");
      f.store.runs.update(run.id, { state: "finished", result: "passed" });
    },
    cleanup: () => f.stop(),
  };
}, { launching: true, moving: true });
