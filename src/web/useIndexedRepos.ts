import { useEffect, useState } from "react";
import { fetchReposAnswer, onCachedReposDropped } from "./lib/api.ts";
import { createIndexedReposController, type IndexedRepos } from "./lib/indexed-repos.ts";

export type { IndexedRepos } from "./lib/indexed-repos.ts";

/**
 * The repository index, kept current while the caller is mounted.
 *
 * No server event fires when a repository is cloned into an indexed directory, so a list read
 * once on mount goes stale while the page stays open. This reads on mount (the cached list and
 * a rescan), rescans when the window regains focus or becomes visible - the moment an operator
 * who cloned something in a terminal comes back - and reads again when the window drops its
 * list because the indexed directories changed.
 *
 * The rules (revision, dropped and failed answers, the rescan queue) live in
 * `createIndexedReposController`; this hook only connects it to React and the window.
 * Answers are ordered by `fetchReposAnswer`'s newest-scan rule, so a slow plain read never
 * puts an older list back over a rescan.
 */
export function useIndexedRepos(): IndexedRepos {
  const [state, setState] = useState<IndexedRepos>({ repos: null, revision: 0 });

  useEffect(() => {
    const controller = createIndexedReposController({
      read: (rescan) => fetchReposAnswer(rescan ? { rescan: true } : {}),
      publish: setState,
    });
    const onFocus = (): void => controller.rescan();
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") controller.rescan();
    };

    controller.readAll();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    const stopListening = onCachedReposDropped(() => controller.dropped());

    return () => {
      controller.dispose();
      stopListening();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return state;
}
