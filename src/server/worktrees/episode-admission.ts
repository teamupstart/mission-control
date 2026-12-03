import type { TaskRepoRef } from "@shared/task-repos.ts";

/** Phase 3 supplies the provider/configuration proof for guarded return of this exact checkout. */
export function supportsGuardedEpisodeReturn(_checkout: TaskRepoRef): boolean {
  return false;
}
