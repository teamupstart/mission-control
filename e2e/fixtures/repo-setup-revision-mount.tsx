// Mounts components that read the REAL `useRepoSetupRevision` hook in the running development
// dashboard, one per repository, so a spec can watch a mounted hook re-render when the app's
// event stream delivers `repo_setup_changed`.
//
// Like `dispatch-mount.tsx`, this file is loaded by the development dashboard through Vite's
// `/@fs/` route, never by the app and never by the build. Its import of the signal module
// resolves to the same module the app's `useEventStream` writes to, so nothing here stands in
// for product code: the hook, the store and the event stream are all the app's own.
import { createRoot, type Root } from "react-dom/client";

import { useRepoSetupRevision } from "../../src/web/lib/repo-setup-signal.ts";

function Revision({ label, repoRoot }: { label: string; repoRoot: string }): React.JSX.Element {
  return <output aria-label={label}>{useRepoSetupRevision(repoRoot)}</output>;
}

export interface RepoSetupRevisionMount {
  unmount(): void;
}

/** Render one labelled revision per repository, each through its own hook subscription. */
export function mountRepoSetupRevisions(probes: Array<{ label: string; repoRoot: string }>): RepoSetupRevisionMount {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  root.render(
    <>
      {probes.map((probe) => <Revision key={probe.label} label={probe.label} repoRoot={probe.repoRoot} />)}
    </>,
  );
  return {
    unmount: () => {
      root.unmount();
      host.remove();
    },
  };
}
