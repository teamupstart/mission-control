import { useEffect, useRef, useSyncExternalStore } from "react";
import { fetchGitHubRepositories } from "./lib/api.ts";
import {
  createGitHubPickerRequests,
  type GitHubPickerRequests,
  type GitHubPickerState,
  type GitHubQuery,
} from "./lib/github-picker.ts";

function createRequests(): GitHubPickerRequests {
  return createGitHubPickerRequests({
    fetchRecent: (signal) => fetchGitHubRepositories(null, signal),
    fetchSearch: (text, signal) => fetchGitHubRepositories(text, signal),
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
  });
}

/**
 * The GitHub group's requests for one picker. `active` is whether this picker has a GitHub group
 * at all (only Dispatch's Repo field does); `open` is whether its list is showing. The rules
 * (once per opening, 300 ms debounce, abort, nothing under two characters) live in
 * `createGitHubPickerRequests`; this only feeds them the picker's state.
 */
export function useGitHubPicker({ active, open, query }: { active: boolean; open: boolean; query: GitHubQuery }): {
  state: GitHubPickerState;
  retry: () => void;
} {
  const requests = useRef<GitHubPickerRequests | null>(null);
  requests.current ??= createRequests();
  const picker = requests.current;
  const state = useSyncExternalStore(picker.subscribe, picker.state, picker.state);

  const listening = active && open;
  useEffect(() => {
    if (listening) picker.open();
    else picker.close();
  }, [picker, listening]);
  useEffect(() => () => picker.close(), [picker]);

  const searchText = listening && query.kind === "search" ? query.text : null;
  useEffect(() => {
    picker.search(searchText);
  }, [picker, searchText]);

  return { state, retry: () => picker.retry() };
}
