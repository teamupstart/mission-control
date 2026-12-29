import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import type { PrSizeLimits } from "@shared/cost-parts.ts";
import { costRange } from "@shared/cost-query.ts";
import { answerCost, type CostAnswers, type CostQuestion, type CostQuestions } from "./questions.ts";
import { costState } from "./state.ts";
import { prepared } from "./statements.ts";

const IDLE_MS = 30_000;
const KEPT_ANSWERS = 64;

export type CostReadReply = { ok: true; answer: CostAnswers[keyof CostAnswers] } | { ok: false; error: string };

interface Job {
  resolve: (answer: never) => void;
  reject: (error: Error) => void;
}

/**
 * Answers the dashboard's questions in one worker, so a long period never holds up the daemon.
 *
 * An answer is kept until the summary changes. The worker keeps its connection, and with it the
 * pages it has read, until nobody has asked anything for a while.
 */
export class CostReader {
  private worker?: Worker;
  private path?: string;
  private pending: Job[] = [];
  private idle?: NodeJS.Timeout;
  private version = "";
  private readonly answers = new Map<string, Promise<unknown>>();

  constructor(private readonly db: () => DatabaseSync) {}

  ask<Kind extends keyof CostQuestions>(kind: Kind, query: CostQuestions[Kind], sizes: PrSizeLimits, now = new Date()): Promise<CostAnswers[Kind]> {
    const db = this.db(), { generation } = costState(db);
    // An answer carries names, and renaming a work stream changes nothing else.
    const version = `${generation} ${prepared(db, "SELECT MAX(named_at) AS at FROM cost_names").get()!.at}`;
    if (version !== this.version) this.answers.clear();
    this.version = version;
    // The question holds the period's days, so an answer about "today" is not reused tomorrow.
    const question = { kind, query, scope: { range: costRange(query, localDay(now)), sizes } } as CostQuestion;
    const key = JSON.stringify(question);
    const kept = this.answers.get(key) as Promise<CostAnswers[Kind]> | undefined;
    if (kept) return kept;
    const answer = this.read<Kind>(db, question);
    // Recalculation still waiting changes the status without changing the summary.
    if (kind === "status") return answer;
    this.answers.set(key, answer);
    if (this.answers.size > KEPT_ANSWERS) this.answers.delete(this.answers.keys().next().value!);
    answer.catch(() => { if (this.answers.get(key) === answer) this.answers.delete(key); });
    return answer;
  }

  private async read<Kind extends keyof CostQuestions>(db: DatabaseSync, question: CostQuestion): Promise<CostAnswers[Kind]> {
    const path = db.location();
    // A private in-memory database has no path for a second connection.
    if (!path) return answerCost(db, question) as CostAnswers[Kind];
    if (path !== this.path) this.close();
    clearTimeout(this.idle);
    const worker = this.worker ??= this.start(path);
    return new Promise((resolve, reject) => {
      worker.postMessage(question);
      worker.ref();
      this.pending.push({ resolve, reject });
    });
  }

  private start(path: string): Worker {
    this.path = path;
    const worker = new Worker(new URL("./cost-read-worker.mjs", import.meta.url), { execArgv: [], workerData: { path } });
    worker.on("message", (reply: CostReadReply) => {
      if (worker !== this.worker) return;
      const job = this.pending.shift()!;
      if (reply.ok) job.resolve(reply.answer as never);
      else job.reject(new Error(reply.error));
      if (this.pending.length > 0) return;
      worker.unref();
      this.idle = setTimeout(() => this.close(), IDLE_MS).unref();
    });
    worker.once("error", (error) => {
      if (worker === this.worker) this.close(error as Error);
    });
    worker.once("exit", (code) => {
      if (worker === this.worker) this.close(new Error(`The cost reader exited (code ${code})`));
    });
    return worker;
  }

  close(error = new Error("The cost reader stopped")): void {
    clearTimeout(this.idle);
    void this.worker?.terminate();
    this.worker = undefined;
    for (const job of this.pending.splice(0)) job.reject(error);
  }
}

/** Days in the summary are the daemon's local days. */
function localDay(now: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}
