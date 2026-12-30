import { getInspectorPr } from "../db.ts";
import { fetchPr, parsePrUrl } from "../inspector/github.ts";
import { adoptVerifiedPr } from "../inspector/worker.ts";
import type { Registry } from "../registry.ts";
import { repoRootOfSlot } from "./checkouts.ts";
import type { StepParts } from "./members/step.ts";

/**
 * Hand a pull request to Inspector. It adopts one it saw being opened by itself, so this is for one
 * that was opened outside the session.
 */
export function createAdoption(registry: Registry): NonNullable<StepParts["adopt"]> {
  return async (pr, { binding, root, task }) => {
    const target = parsePrUrl(pr.url);
    if (!target || getInspectorPr(target.key)) return;
    const startedAt = Date.now();
    const read = await fetchPr(root, target.owner, target.repo, target.number);
    if (!read.ok || !read.value) throw new Error(read.error ?? "the pull request could not be read");
    const session = binding.sessionId ? registry.getSession(binding.sessionId) : undefined;
    const episodeId = task ? registry.workEpisodeForTask(task.id)?.episodeId ?? null : null;
    adoptVerifiedPr(pr.url, {
      sessionId: binding.sessionId, noteKey: binding.noteKey, cwd: root, repoRoot: repoRootOfSlot(task, pr.repoSlot) ?? session?.repoRoot ?? root,
    }, read.value, startedAt, task?.stackPrUrl && pr.repoSlot === "repo-01" ? { task, episodeId } : null);
  };
}
