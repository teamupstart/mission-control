import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { dropCopies } from "./copy.ts";
import type { V2Engine } from "./engine.ts";
import type { V2Files } from "./files.ts";
import { getWorkflowRetentionForSweep } from "./library.ts";
import type { RunRow } from "./store.ts";

// What V2 keeps, and for how long: the same two Settings > Workflows limits V1 follows. Copies and
// attached files go with raw evidence, whole runs with run history. Open runs keep everything.

const DAY = 24 * 60 * 60 * 1_000;

export async function cleanUp(engine: V2Engine, files: V2Files, retention = getWorkflowRetentionForSweep()): Promise<void> {
  // The saved limits can't be read, so nothing is removed until you correct them.
  if (!retention) return;
  const { store } = engine;
  const now = engine.now();
  const { rawEvidenceDays, completedRunDays, maxCompletedRuns } = retention.limits;
  const ended = store.allRuns().filter((run) => !v2RunIsOpen(run.state));
  const endedAt = (run: RunRow): number => run.endedAt ?? run.updatedAt;

  for (const run of ended) {
    if (endedAt(run) >= now - rawEvidenceDays * DAY || store.openRunOf(run.bindingId)) continue;
    await removeRaw(engine, run);
  }
  for (const [index, run] of ended.entries()) {
    const old = endedAt(run) < now - completedRunDays * DAY;
    const beyond = retention.mode === "legacy" && maxCompletedRuns > 0 && index >= maxCompletedRuns;
    if (!old && !beyond) continue;
    // Whether a workflow still owns its session is read off its newest run, so that one stays.
    const active = store.bindings.get(run.bindingId)?.state === "active";
    if (active && (store.latestRunOf(run.bindingId)?.id === run.id || store.openRunOf(run.bindingId))) continue;
    await removeRaw(engine, run);
    store.removeRun(run.id);
    engine.forget(run.id);
  }
  for (const binding of store.bindings.all("state = 'archived' AND updated_at < ?", now - completedRunDays * DAY)) {
    if (store.latestRunOf(binding.id)) continue;
    store.bindings.remove("id = ?", binding.id);
    engine.deps.registry.removeWorkflowBinding(binding.id);
  }
  files.sweep(keptFiles(engine), now);
}

async function removeRaw(engine: V2Engine, run: RunRow): Promise<void> {
  const { store } = engine;
  for (const round of store.roundsOf(run.id)) {
    if (round.copies.every((copy) => copy.removed)) continue;
    await dropCopies(round.copies.flatMap((copy) => copy.repos));
    store.rounds.update(round.id, {
      copies: round.copies.map((copy) => ({ ...copy, removed: true, repos: copy.repos.map((repo) => ({ ...repo, diffSha: null })) })),
    });
  }
  store.db.prepare("UPDATE workflow2_evidence SET sha256 = NULL WHERE run_id = ? AND sha256 IS NOT NULL").run(run.id);
  store.db.prepare("UPDATE workflow2_results SET output_ref = NULL WHERE run_id = ? AND output_ref IS NOT NULL").run(run.id);
}

function keptFiles({ store }: V2Engine): Set<string> {
  const kept = new Set<string>();
  const add = (sha: string | null): void => { if (sha) kept.add(sha); };
  for (const row of store.evidence.all("sha256 IS NOT NULL")) add(row.sha256);
  for (const row of store.results.all("output_ref IS NOT NULL")) add(row.outputRef);
  for (const round of store.rounds.all("1")) for (const copy of round.copies) for (const repo of copy.repos) add(repo.diffSha);
  return kept;
}
