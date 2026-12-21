import { SETUP_REPOSITORY_ANCHORS, setupRowAnchor } from "@shared/setup-catalog.ts";
import type { RepoCloneErrorCode } from "@shared/repo-clone.ts";
import { missionRouteHash } from "../workflows/useWorkflowRoute.ts";

/** Setup, at the GitHub CLI row: where a missing or outdated `gh` is repaired. */
export function githubSetupHash(): string {
  return missionRouteHash({
    page: "settings",
    category: "setup",
    anchor: setupRowAnchor({ source: "dependency", id: "gh-cli" }),
  });
}

/** Setup > Repositories, at the indexed directories: where a full index is made room in. */
export function repositoriesSetupHash(): string {
  return missionRouteHash({ page: "settings", category: "setup", anchor: SETUP_REPOSITORY_ANCHORS.directories });
}

/**
 * Where a failure's **Open Setup** goes: the indexed directories for a full index, whose
 * recovery is removing one, and the GitHub CLI row for everything else it is offered for
 * (a missing or outdated `gh`).
 */
export function setupHashFor(code: RepoCloneErrorCode): string {
  return code === "index-full" ? repositoriesSetupHash() : githubSetupHash();
}

/** Go to the Setup row a failure's recovery lives at. */
export function openSetupFor(code: RepoCloneErrorCode): void {
  window.location.hash = setupHashFor(code);
}
