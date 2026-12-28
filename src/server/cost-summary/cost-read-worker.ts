import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { answerCost, type CostQuestion } from "./questions.ts";
import type { CostReadReply } from "./reader.ts";

const { path } = workerData as { path: string };
if (!path || !parentPort) throw new Error("Missing the cost reader's database or message port");

// No openDb(), so no migration and no writer.
const db = new DatabaseSync(path, { readOnly: true });
// 64 MB holds the indexes of three years, so that each answer does not read them again.
db.exec("PRAGMA cache_size = -65536");

/** One question sees one state of the summary, and holds no snapshot once it is answered. */
function answer(question: CostQuestion): CostReadReply {
  try {
    db.exec("BEGIN");
    const result = answerCost(db, question);
    db.exec("COMMIT");
    return { ok: true, answer: result };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const port = parentPort;
port.on("message", (question: CostQuestion) => port.postMessage(answer(question)));
