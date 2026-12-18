// The GitHub group in Dispatch's Repo picker, as rules (`repository-clone` preview). Pure, so the
// request budget of plan section 7.1 is pinned without a browser: the recent list is fetched once
// per time the list opens; a search starts 300 ms after typing stops, ends the one before it, and
// never starts for text under two characters; and nothing here waits for the local group, which
// the combobox draws from props before any GitHub answer exists.
import {
  GITHUB_GROUP_ROWS,
  GITHUB_SEARCH_MIN_CHARS,
  type GitHubRepositoriesView,
  type GitHubRepositoryRow,
  type GitHubSsoNote,
  type RepoCloneErrorCode,
} from "@shared/repo-clone.ts";

export const GITHUB_SEARCH_DEBOUNCE_MS = 300;

/** What the picker does with the Repo field's text: show GitHub's recent list, search, or stay out of it. */
export type GitHubQuery =
  | { kind: "none" }
  | { kind: "recent"; text: string }
  | { kind: "search"; text: string };

const NAME_TEXT = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]*)?$/;

/**
 * What the field's text asks of GitHub. Empty text, and text that is exactly an indexed repository
 * (the form opens on the last dispatch's repo), show the recent list. Text shaped like a name or
 * `owner/name-so-far` searches once it has two characters. A path, a URL or anything with spaces
 * or other punctuation is not a name, so GitHub is left out. The `picked` text, one this group
 * just wrote into the field, shows the recent list rather than searching for itself.
 */
export function githubQueryFor(input: { value: string; repos: readonly string[]; picked: string | null }): GitHubQuery {
  const text = input.value.trim();
  // A repository this group just wrote into the field is an answer, not a question: reopening the
  // list shows the recent rows again, with no search for the name it holds.
  if (input.picked !== null && text.toLowerCase() === input.picked.toLowerCase()) return { kind: "recent", text: "" };
  if (text === "" || input.repos.includes(input.value) || input.repos.includes(text)) return { kind: "recent", text: "" };
  if (!NAME_TEXT.test(text)) return { kind: "none" };
  const name = text.slice(text.lastIndexOf("/") + 1);
  return name.length >= GITHUB_SEARCH_MIN_CHARS ? { kind: "search", text } : { kind: "recent", text: name };
}

export interface GitHubFailure {
  message: string;
  code: RepoCloneErrorCode | null;
  authorizeUrl: string | null;
}

export type GitHubSlot =
  | { status: "idle" }
  | { status: "loading"; previous: GitHubRepositoriesView | null }
  | { status: "ok"; view: GitHubRepositoriesView }
  | { status: "error"; error: GitHubFailure };

export interface GitHubPickerState {
  recent: GitHubSlot;
  /** The search for the text now in the field, once it has two characters. */
  search: { text: string; slot: GitHubSlot } | null;
}

export type GitHubAnswer =
  | { ok: true; value: GitHubRepositoriesView }
  | { ok: false; error: string; code?: RepoCloneErrorCode; authorizeUrl?: string };

export interface GitHubPickerDeps {
  fetchRecent(signal: AbortSignal): Promise<GitHubAnswer>;
  fetchSearch(text: string, signal: AbortSignal): Promise<GitHubAnswer>;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface GitHubPickerRequests {
  state(): GitHubPickerState;
  subscribe(listener: () => void): () => void;
  /** The list opened. Fetches the recent list, once per opening. */
  open(): void;
  /** The list closed: every request in flight ends, and a search is forgotten. */
  close(): void;
  /** The text the field now asks GitHub to search for, or null for none (under two characters, or not a name). */
  search(text: string | null): void;
  /** Ask again after a failure, for the slots that failed. */
  retry(): void;
}

const IDLE: GitHubPickerState = { recent: { status: "idle" }, search: null };

function failure(answer: Extract<GitHubAnswer, { ok: false }>): GitHubFailure {
  return { message: answer.error, code: answer.code ?? null, authorizeUrl: answer.authorizeUrl ?? null };
}

export function createGitHubPickerRequests(deps: GitHubPickerDeps, debounceMs = GITHUB_SEARCH_DEBOUNCE_MS): GitHubPickerRequests {
  let current: GitHubPickerState = IDLE;
  let isOpen = false;
  /** The last recent answer, kept across openings so the list shows it while the next one is asked for. */
  let lastRecent: GitHubRepositoriesView | null = null;
  let recentRequest: AbortController | null = null;
  let searchRequest: AbortController | null = null;
  let searchTimer: unknown = null;
  /** Advances for every request started; an answer that is not the latest one's is dropped. */
  let recentToken = 0;
  let searchToken = 0;
  const listeners = new Set<() => void>();
  const set = (next: GitHubPickerState): void => {
    current = next;
    for (const listener of listeners) listener();
  };

  function stopSearch(): void {
    if (searchTimer !== null) deps.clearTimer(searchTimer);
    searchTimer = null;
    searchRequest?.abort();
    searchRequest = null;
    searchToken += 1;
  }

  function askRecent(): void {
    recentRequest?.abort();
    const controller = new AbortController();
    recentRequest = controller;
    const token = ++recentToken;
    set({ ...current, recent: { status: "loading", previous: lastRecent } });
    void deps.fetchRecent(controller.signal).then((answer) => {
      if (token !== recentToken || controller.signal.aborted) return;
      recentRequest = null;
      if (answer.ok) lastRecent = answer.value;
      set({ ...current, recent: answer.ok ? { status: "ok", view: answer.value } : { status: "error", error: failure(answer) } });
    });
  }

  function askSearch(text: string): void {
    const controller = new AbortController();
    searchRequest = controller;
    const token = ++searchToken;
    void deps.fetchSearch(text, controller.signal).then((answer) => {
      if (token !== searchToken || controller.signal.aborted) return;
      searchRequest = null;
      set({
        ...current,
        search: { text, slot: answer.ok ? { status: "ok", view: answer.value } : { status: "error", error: failure(answer) } },
      });
    });
  }

  return {
    state: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    open() {
      if (isOpen) return;
      isOpen = true;
      askRecent();
    },
    close() {
      if (!isOpen) return;
      isOpen = false;
      recentToken += 1;
      recentRequest?.abort();
      recentRequest = null;
      stopSearch();
      set({ recent: lastRecent ? { status: "ok", view: lastRecent } : { status: "idle" }, search: null });
    },
    search(text) {
      if (!isOpen) return;
      const wanted = text !== null && text.trim().length >= GITHUB_SEARCH_MIN_CHARS ? text.trim() : null;
      if (wanted === null) {
        if (current.search === null && searchTimer === null && searchRequest === null) return;
        stopSearch();
        set({ ...current, search: null });
        return;
      }
      if (current.search?.text === wanted) return;
      stopSearch();
      set({ ...current, search: { text: wanted, slot: { status: "loading", previous: null } } });
      searchTimer = deps.setTimer(() => {
        searchTimer = null;
        askSearch(wanted);
      }, debounceMs);
    },
    retry() {
      if (!isOpen) return;
      if (current.recent.status === "error") askRecent();
      if (current.search?.slot.status === "error") {
        const { text } = current.search;
        stopSearch();
        set({ ...current, search: { text, slot: { status: "loading", previous: null } } });
        askSearch(text);
      }
    },
  };
}

// ---- what the group draws ----

export type GitHubGroupNote =
  | { kind: "loading" }
  | { kind: "error"; error: GitHubFailure }
  | { kind: "paused"; until: string }
  | { kind: "scope"; omitted: number }
  | { kind: "sso"; note: GitHubSsoNote }
  | { kind: "more" }
  | { kind: "empty" }
  /** A one-character filter matched no recent repository: nothing was asked of GitHub. */
  | { kind: "type-more" };

export interface GitHubGroup {
  /** "signed in as <login>", once any answer says who. */
  login: string | null;
  /** At most `GITHUB_GROUP_ROWS`. */
  rows: GitHubRepositoryRow[];
  notes: GitHubGroupNote[];
}

function matches(row: GitHubRepositoryRow, text: string): boolean {
  const needle = text.toLowerCase();
  return needle === "" || `${row.owner}/${row.name}`.toLowerCase().includes(needle);
}

/**
 * The group for the field's text: null when GitHub is not part of this question. Under two
 * characters the recent list is narrowed locally (no request); from two, the search answers, and
 * until it does the group says it is searching rather than showing rows that no longer match.
 */
export function githubGroup(state: GitHubPickerState, query: GitHubQuery): GitHubGroup | null {
  if (query.kind === "none") return null;
  const searching = query.kind === "search";
  // A stored search answers the text it was asked for: for any other text (the field has moved on
  // and the next search has not been stored yet) the group is loading, not showing the old rows.
  const stored = state.search !== null && state.search.text === (query.kind === "search" ? query.text.trim() : "") ? state.search.slot : null;
  const slot: GitHubSlot = searching ? (stored ?? { status: "loading", previous: null }) : state.recent;
  const text = searching ? "" : query.text;
  const recent = state.recent.status === "ok" ? state.recent.view : state.recent.status === "loading" ? state.recent.previous : null;
  const view = slot.status === "ok" ? slot.view : slot.status === "loading" ? slot.previous : null;

  const all = view ? view.repositories.filter((row) => matches(row, text)) : [];
  const rows = all.slice(0, GITHUB_GROUP_ROWS);
  const notes: GitHubGroupNote[] = [];
  if (slot.status === "loading" && rows.length === 0) notes.push({ kind: "loading" });
  if (slot.status === "error") notes.push({ kind: "error", error: slot.error });
  if (view?.paused) notes.push({ kind: "paused", until: view.paused.until });
  if (view && view.omittedOwners > 0) notes.push({ kind: "scope", omitted: view.omittedOwners });
  for (const note of view?.sso ?? []) notes.push({ kind: "sso", note });
  if (all.length > GITHUB_GROUP_ROWS || (view?.hasMore && rows.length > 0)) notes.push({ kind: "more" });
  else if (slot.status === "ok" && rows.length === 0 && !view?.paused) notes.push({ kind: searching ? "empty" : text !== "" ? "type-more" : "empty" });
  return { login: view?.login ?? recent?.login ?? null, rows, notes };
}
