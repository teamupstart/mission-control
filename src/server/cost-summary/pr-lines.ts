import { asGitHubComponent, gitHubQuota, transientRetryAt } from "../github/quota.ts";
import { openDb } from "../db.ts";
import { fetchPrFiles, parsePrUrl } from "../inspector/github.ts";
import { backoffMs } from "../inspector/worker.ts";
import { recordPrAnswer } from "./copies.ts";
import { bumpGeneration } from "./state.ts";
import { atomically, prepared } from "./statements.ts";

const BATCH = 20;

/**
 * Ask GitHub what settled pull requests changed: once each, unless the request fails or the pull
 * request is reopened. New ones and past ones are the same work, so this also fills in history.
 *
 * Runs at the end of each Inspector sweep, which is the daemon's one GitHub loop. It stops at the
 * first failure, because the next request would usually fail the same way, and pull requests that
 * have failed before go last so one that no longer exists cannot hold up the rest.
 */
export async function sizeSettledPrs(
  mayContinue: () => boolean,
  read: typeof fetchPrFiles = fetchPrFiles,
  now: () => number = Date.now,
): Promise<void> {
  const db = openDb();
  const due = prepared(db, `SELECT pr_key AS key, url FROM cost_prs WHERE sized_at IS NULL AND state <> 'open' AND size_after <= ?
    ORDER BY size_failures, settled_at DESC LIMIT ${BATCH}`).all(now()) as unknown as { key: string; url: string }[];
  for (const { key, url } of due) {
    if (!mayContinue() || gitHubQuota.pause(["api", "graphql"])) return;
    const pr = parsePrUrl(url);
    if (!pr) continue;
    const answer = await asGitHubComponent("cost", () => read(pr.owner, pr.repo, pr.number));
    if (!db.isOpen) return;
    if (!answer.ok || !answer.value) {
      if (answer.transient) {
        prepared(db, "UPDATE cost_prs SET size_after = ? WHERE pr_key = ?")
          .run(transientRetryAt(answer.transient, now()), key);
        return;
      }
      const failures = Number(prepared(db, "SELECT size_failures AS n FROM cost_prs WHERE pr_key = ?").get(key)?.n ?? 0) + 1;
      prepared(db, "UPDATE cost_prs SET size_failures = ?, size_after = ? WHERE pr_key = ?")
        .run(failures, now() + backoffMs(failures), key);
      console.warn(`[cost] could not read what ${key} changed: ${answer.error ?? "no answer"}`);
      return;
    }
    const { state, settledAt, title, files } = answer.value;
    atomically(db, () => {
      recordPrAnswer(db, key, { state: state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open", settledAt, title, files }, now());
      bumpGeneration(db);
    });
  }
}
