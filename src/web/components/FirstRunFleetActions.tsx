import { useEffect, useRef } from "react";

import { useIndexedRepos } from "../useIndexedRepos.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * App mounts this only while Setup's reading says nothing is indexed, so an install with
 * repositories never pays for the index reads below and keeps the fleet it always had. That
 * reading is taken at startup, though, and the usual first move here is to clone something in a
 * terminal and come back. So the doors also read the index themselves, rescanning when the
 * window regains focus, and stand down the moment it holds a repository, asking Setup to read
 * again so the banner and its row catch up too. Until the index has answered, they trust
 * Setup's reading rather than flicker.
 */
export function FirstRunFleetActions({
  onDispatch,
  onSetUpRepositories,
  onRepositoriesFound,
}: {
  onDispatch: () => void;
  onSetUpRepositories: () => void;
  onRepositoriesFound: () => void;
}): React.JSX.Element | null {
  const { repos } = useIndexedRepos();
  const found = repos !== null && repos.length > 0;
  const reported = useRef(false);
  useEffect(() => {
    if (!found || reported.current) return;
    reported.current = true;
    onRepositoriesFound();
  }, [found, onRepositoriesFound]);
  if (found) return null;
  return (
    <>
      <p className="empty-sub empty-first-run">No repositories on this machine yet.</p>
      <div className="empty-actions">
        <Tooltip label="Open the Dispatch form the toolbar's Dispatch button opens">
          <button type="button" className="btn btn-primary" onClick={onDispatch}>
            Dispatch your first agent
          </button>
        </Tooltip>
        <Tooltip label="Open Settings, Setup, at the indexed repository directories">
          <button type="button" className="btn btn-ghost" onClick={onSetUpRepositories}>
            Set up repositories
          </button>
        </Tooltip>
      </div>
    </>
  );
}
