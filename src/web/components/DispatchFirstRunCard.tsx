import { useState } from "react";
import type { RepoCloneErrorCode, RepoCloneJob } from "@shared/repo-clone.ts";
import { REPOSITORY_CLONE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { firstRunCardVisible } from "../lib/first-run-clone.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { useRepoIndex } from "../useRepoIndex.ts";
import { FirstRunCloneCard } from "./FirstRunCloneCard.tsx";

/**
 * The index count Dispatch's Repo step knows: null while the picker's read is loading or could
 * not answer, which is never an empty index.
 */
export function dispatchRepoCount(input: { repos: readonly string[]; loading: boolean; unavailable: boolean }): number | null {
  return input.loading || input.unavailable ? null : input.repos.length;
}

/**
 * The card in Dispatch's Repo step, in Guided and plain modes, in place of phase 1's "No
 * repositories on this machine yet." note. It reads the repository index only while it is
 * mounted, so an install with repositories pays nothing. Once it holds a clone it stays mounted
 * whatever the index says, so the clone's own success does not take away the done row and its
 * agent-config notice (G6); it goes when the form closes.
 */
export function DispatchFirstRunCard({
  repoCount,
  onHandBack,
  onOpenSetup,
}: {
  repoCount: number | null;
  /** The clone landed: make its checkout the draft's repository. */
  onHandBack: (job: RepoCloneJob) => void;
  onOpenSetup?: (code: RepoCloneErrorCode) => void;
}): React.JSX.Element | null {
  const flagOn = useFeatureFlag(REPOSITORY_CLONE_FLAG_ID);
  const [holding, setHolding] = useState(false);
  if (!firstRunCardVisible({ flagOn, repoCount, holdsClone: holding })) return null;
  return <MountedCard onHolding={setHolding} onHandBack={onHandBack} onOpenSetup={onOpenSetup} />;
}

function MountedCard({
  onHolding,
  onHandBack,
  onOpenSetup,
}: {
  onHolding: (holding: boolean) => void;
  onHandBack: (job: RepoCloneJob) => void;
  onOpenSetup?: (code: RepoCloneErrorCode) => void;
}): React.JSX.Element {
  const index = useRepoIndex(true);
  return (
    <div className="dispatch-first-run">
      <FirstRunCloneCard index={index} onHolding={onHolding} onDone={onHandBack} onOpenSetup={onOpenSetup} />
    </div>
  );
}
