import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { WorkflowStore } from "./store.ts";
import { readWorkflow, serializeWorkflowReadError, type WorkflowRead, type WorkflowReadReply } from "./read-query.ts";

const { path, workflows } = workerData as ReturnType<WorkflowStore["readSource"]>;
if (!path || !parentPort) throw new Error("Missing workflow reader database or message port");
function readSnapshot(file: string, request: WorkflowRead) {
  // No openDb(), migration, writer transaction or long-lived WAL snapshot.
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("BEGIN");
    const result = readWorkflow(new WorkflowStore(db, undefined, workflows), request);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

const port = parentPort;
port.on("message", (request: WorkflowRead) => {
  // One reply per request, in receipt order. A failed snapshot must not
  // terminate the thread or discard unrelated reads already in its queue.
  try {
    port.postMessage({ ok: true, result: readSnapshot(path, request) } satisfies WorkflowReadReply);
  } catch (error) {
    port.postMessage({ ok: false, error: serializeWorkflowReadError(error) } satisfies WorkflowReadReply);
  }
});
