import { Worker } from "node:worker_threads";
import type { WorkflowStore } from "./store.ts";
import { deserializeWorkflowReadError, readWorkflow, type WorkflowRead, type WorkflowReadReply, type WorkflowReadResults } from "./read-query.ts";

/** One queue per daemon, so concurrent dashboard reads cannot launch a
 * worker per request. An idle reader holds neither a snapshot nor a handle. */
export class WorkflowReader {
  private worker?: Worker;
  private readonly pending: Array<{ resolve: (result: WorkflowReadResults[keyof WorkflowReadResults]) => void; reject: (error: Error) => void }> = [];
  private idle?: NodeJS.Timeout;

  constructor(private readonly store: WorkflowStore) {}

  async read<T extends WorkflowRead>(request: T): Promise<WorkflowReadResults[T["kind"]]> {
    const source = this.store.readSource();
    // A private in-memory database has no path for a second connection.
    if (!source.path) return readWorkflow(this.store, request) as WorkflowReadResults[T["kind"]];
    clearTimeout(this.idle);
    const worker = this.worker ??= this.start(source);
    return new Promise((resolve, reject) => {
      worker.postMessage(request);
      worker.ref();
      this.pending.push({ resolve: result => resolve(result as WorkflowReadResults[T["kind"]]), reject });
    });
  }

  private start(source: ReturnType<WorkflowStore["readSource"]>) {
    const worker = new Worker(new URL("./read-worker.mjs", import.meta.url), { execArgv: [], workerData: source });
    worker.on("message", (reply: WorkflowReadReply) => {
      if (worker !== this.worker) return;
      const job = this.pending.shift()!;
      if (reply.ok) job.resolve(reply.result);
      else job.reject(deserializeWorkflowReadError(reply.error));
      if (!this.pending.length) {
        worker.unref();
        this.idle = setTimeout(() => this.close(), 30_000).unref();
      }
    });
    worker.once("error", error => {
      if (worker === this.worker) this.close(error);
    });
    worker.once("exit", code => {
      if (worker === this.worker) this.close(new Error(`Workflow reader exited (code ${code})`));
    });
    return worker;
  }

  close(error = new Error("Workflow reader stopped")) {
    clearTimeout(this.idle);
    void this.worker?.terminate();
    this.worker = undefined;
    for (const job of this.pending.splice(0)) job.reject(error);
  }
}
