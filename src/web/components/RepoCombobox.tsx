import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GitHubRepositoryRow } from "@shared/repo-clone.ts";
import { repoLeaf } from "../lib/format.ts";
import { githubGroup, githubQueryFor, type GitHubGroup, type GitHubGroupNote, type GitHubQuery } from "../lib/github-picker.ts";
import { CLONE_COPY } from "../lib/repo-clone-copy.ts";
import { useGitHubPicker } from "../useGitHubPicker.ts";
import { CloneRefusal } from "./CloneJobRow.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * A themed combobox for a repo path. Replaces the native <datalist>, whose
 * dropdown is browser-chrome and can't be styled to match the dark UI. Filters
 * the known repos as you type, with arrow/enter/click selection and a dropdown
 * that inherits the app's tokens.
 *
 * Shared: the dispatch form picks a base with it, and the Foreman settings panel
 * picks a repo to trust with it. Both want the same thing - "one of the repos I
 * know, or a path I type" - so it lives here rather than inside either caller.
 *
 * The dropdown is rendered in a body-level portal with fixed positioning, so it
 * escapes any scrollable ancestor: absolutely-positioned, it was clipped by the
 * settings pane's `overflow-y: auto` no matter its z-index.
 *
 * It is exactly as wide as its input, and that is a constraint on CALLERS rather than
 * a limitation here. Sizing the list to its content instead was tried and reverted: it
 * fixed a narrow settings row by making the list overhang the dispatch modal's right
 * edge, which this component cannot know the bounds of. Give the field room in its own
 * layout (`.wf-settings-check-add` and `.ts-add .foreman-repo-add` are the worked
 * examples) rather than letting the menu escape it.
 *
 * That width is why a row draws the checkout's NAME rather than its path - see
 * `repoOptionLabels`. It does not make the constraint go away: a name is short, but a
 * settings column that gives this field a third of 300px will still ellipsize one.
 *
 * Every optional prop is a fact the caller alone knows, and they fall into two
 * groups. Three are what a settings ROW needs and a modal field does not: which
 * sentence the empty box should say, whether the row it sits in is mid-write, and
 * the id an `sr-only` `<label htmlFor>` names - a label outside the widget cannot
 * reach the input by containment the way the dispatch form's wrapping `<label>`
 * does. Three more are what a caller DRIVING this field needs, each because the
 * fact in question stops at this boundary otherwise: which gesture produced a write
 * (`onPick`), that an Escape was swallowed in here (`onEscape`), and where to put
 * the caret (`inputRef`). The guided dispatch pass is the one caller with all
 * three; they are inert for the two callers that pass none.
 *
 * `remote` is a seventh, and the one that adds a second GROUP rather than a fact: Dispatch's
 * Repo field passes it (under the `repository-clone` preview) and nothing else does, so Trust's
 * **Add repositories** and every other caller draw exactly the flat list they always did. With
 * it, the list draws **On this machine** first, from `repos` and with no wait, and **On GitHub**
 * under it from `useGitHubPicker`, whose rules (once per opening, debounced and aborted searches,
 * nothing under two characters) are in `lib/github-picker.ts`. GitHub never gates the local rows.
 */

/**
 * The repos a query offers: by name, and by path only when no name matches.
 *
 * A plain substring match over the whole path is what this used to do, and it made the first
 * keystroke worth nothing. Every checkout in a workspace shares a long leading prefix -
 * `/Users/you/workspace/` is 28 characters on its own - so `a`, `e`, `o`, `r` and `s` each match
 * every path there is, and the list an operator is trying to narrow comes back the length it
 * started. Matching the NAME is what makes typing useful, and it is what the name is for.
 *
 * The full path is a fallback rather than a second mode, which is one rule instead of two and
 * covers both things a name match cannot reach: a typed absolute path resolves (no basename
 * holds a `/`, so nothing matched by name and the fallback takes it), and so does the parent
 * directory an operator files by - `~/work/acme/api` is still found by `acme`. Nothing that
 * used to be findable stopped being findable. What changed is what comes back FIRST when both
 * could, and that is the whole complaint.
 *
 * Exported, and pure, because it is the one part of this widget a test can hold still - the
 * same split `filterSessionFiles` keeps in `FilePicker`.
 */
export function filterRepos(repos: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...repos];
  const byName = repos.filter((r) => repoLeaf(r).toLowerCase().includes(q));
  return byName.length > 0 ? byName : repos.filter((r) => r.toLowerCase().includes(q));
}

/**
 * What each offered repo is CALLED in the list, and what (if anything) has to be said
 * beside it to tell it from another row.
 *
 * The list used to draw the whole path in every row, which is precisely the thing an
 * operator cannot read: repos under one workspace root share a long leading prefix, the
 * menu is only as wide as its input, and the ellipsis therefore lands AFTER the shared
 * part and BEFORE the directory name - so eight rows come back reading
 * `/Users/jordanma…` and the one fact that distinguishes them is the part that got cut.
 * The name is what an operator picks by, so the name is what the row leads with; the
 * full path stays in the row's tooltip and in the input's own value, which is still the
 * absolute path this widget writes.
 *
 * **Nothing here is ever a path**, including the hint. Two checkouts can share a basename
 * (`~/a/api` and `~/b/api`), so a name alone is not always an identity - and where it is
 * not, the row carries ONE MORE FOLDER NAME rather than the directory it sits in spelled
 * out. A first pass did print that directory, and the case that killed it is the one a
 * fixture reaches first: under a temp root the two rows read
 * `/private/var/folders/1c/djbypfjn…/workspace/alpha`, which is the exact wall of shared
 * prefix this function exists to get rid of, reintroduced one line lower.
 *
 * WHICH folder is chosen rather than assumed. The immediate parent is the usual answer and
 * the one to picture, but `~/x/shared/api` and `~/y/shared/api` both sit in `shared`, so a
 * hint fixed at one level would print the same word on both rows and disambiguate nothing.
 * So the colliding group walks up together and stops at the first ancestor level whose
 * names are all different, and every row in that group is labelled from that same level -
 * one level for the group, so two rows are always comparing like with like.
 *
 * A row with no folder at that level carries NO HINT, rather than something standing in for
 * one. `/api` beside `/srv/api` is the case: the second is `api` under `srv`, the first is
 * `api` under nothing, and printing `/` for it would be a path on a row that must not hold
 * one. Where a group cannot be separated at any level the walk simply ends and the hints are
 * whatever the immediate parent gives - a weaker answer, and still never a path. The full
 * path is one hover away, and that is what the tooltip is for.
 *
 * Computed against the OFFERED set rather than the whole known list: a collision the
 * current query has already filtered away is not one the operator can see, and hinting it
 * anyway would put a second line on rows that do not need one.
 *
 * Exported and pure for the same reason `filterRepos` is - it is the part of this widget
 * a test can hold still.
 */
export function repoOptionLabels(
  repos: readonly string[],
): { repo: string; name: string; hint: string | null }[] {
  const groups = new Map<string, string[]>();
  for (const r of repos) {
    const name = repoLeaf(r);
    const group = groups.get(name);
    if (group) group.push(r);
    else groups.set(name, [r]);
  }

  const hints = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const segments = group.map((r) => r.replace(/\/+$/, "").split("/").filter(Boolean));
    // How far up the shallowest member of the group can be asked to go. `- 1` because the
    // last segment is the name itself, which is the thing that already matched.
    const reach = Math.max(...segments.map((s) => s.length - 1));
    let level = 1;
    for (let up = 1; up <= reach; up++) {
      const names = segments.map((s) => ancestor(s, up));
      if (new Set(names).size === names.length) {
        level = up;
        break;
      }
    }
    group.forEach((repo, i) => {
      // A checkout sitting at the filesystem root has no folder above it to be named by, so
      // it gets NO hint rather than a stand-in. `/` was that stand-in and it is a path, not
      // a folder name - which is the one thing a row here may never draw. The row is still
      // the more distinguishable of the pair for it: one `api` carries a folder and the
      // other carries nothing, which is itself the difference between them.
      const hint = ancestor(segments[i]!, level);
      if (hint) hints.set(repo, hint);
    });
  }

  return repos.map((repo) => ({
    repo,
    name: repoLeaf(repo),
    hint: hints.get(repo) ?? null,
  }));
}

/**
 * The name of the folder `up` levels above a checkout, or null once the walk runs out.
 *
 * Null rather than a placeholder, because every non-null answer this returns is rendered and
 * the invariant is that a rendered label is a FOLDER NAME. There is no string that stands in
 * for "no folder" without breaking that - `/` was tried and it is a path.
 *
 * Null also participates in the distinctness test above, and correctly: two rows that both
 * ran out at the same level are not told apart by it and the walk continues, while one that
 * ran out beside one that did not is genuinely distinguishable and the walk can stop.
 */
function ancestor(segments: string[], up: number): string | null {
  return segments[segments.length - 1 - up] ?? null;
}

/** Gap in px between the input and the dropdown. */
const LIST_GAP = 4;
/** Tallest the dropdown ever gets, when the viewport has room for it. */
const LIST_MAX_HEIGHT = 220;
/** Tallest when the list holds two groups (On this machine and On GitHub), which need the room for their labels. */
const GROUPED_LIST_MAX_HEIGHT = 360;
/** Breathing room kept between the dropdown and the viewport's edge. */
const VIEWPORT_MARGIN = 8;

/** Where the fixed dropdown sits: anchored by `top` below the input, or by `bottom` above it. */
export type ListPlacement = { left: number; width: number; maxHeight: number } & (
  | { top: number; bottom?: undefined }
  | { bottom: number; top?: undefined }
);

/**
 * Below the input when the list fits there, above it when it does not and above has more room.
 *
 * Fixed means the list cannot be scrolled into view, so it is capped to the room on the side it
 * opens toward. Below-only was what this used to do, and a field near the viewport's bottom - the
 * Trust page's add row under a long matrix - opened a list a few pixels tall with no readable
 * row in it. Opening upward is anchored by `bottom`, so a short match list still hugs the input
 * instead of floating at the top of a tall reserved box.
 *
 * Exported and pure, like `filterRepos`, so a test can hold the geometry still.
 */
export function placeList(
  input: { top: number; bottom: number; left: number; width: number },
  viewportHeight: number,
  listMaxHeight: number = LIST_MAX_HEIGHT,
): ListPlacement {
  const below = viewportHeight - input.bottom - LIST_GAP - VIEWPORT_MARGIN;
  const above = input.top - LIST_GAP - VIEWPORT_MARGIN;
  const { left, width } = input;
  if (below >= listMaxHeight || below >= above) {
    return {
      top: input.bottom + LIST_GAP,
      left,
      width,
      maxHeight: Math.min(listMaxHeight, below),
    };
  }
  return {
    bottom: viewportHeight - input.top + LIST_GAP,
    left,
    width,
    maxHeight: Math.min(listMaxHeight, above),
  };
}

/** One selectable row of the list: a checkout on this machine, or a repository on GitHub. */
type SelectableRow = { kind: "local"; repo: string } | { kind: "github"; row: GitHubRepositoryRow };

/** `<folder>/<name>` for a row's "clone to", short enough for a menu as narrow as its input; the tooltip has the whole path. */
function cloneTarget(folder: string | null, name: string): string {
  if (!folder) return name;
  const parts = folder.replace(/\/+$/, "").split("/").filter(Boolean);
  const tail = parts.slice(-2).join("/");
  return `${parts.length > 2 ? "…/" : "/"}${tail}/${name}`;
}

function githubRowDetail(row: GitHubRepositoryRow, cloneFolder: string | null): string {
  return row.onDisk ? "already on disk" : `clone to ${cloneTarget(cloneFolder, row.name)}`;
}

function GitHubNote({ note, onRetry }: { note: GitHubGroupNote; onRetry: () => void }): React.JSX.Element {
  switch (note.kind) {
    case "loading":
      return <div className="combobox-note" role="status">Asking GitHub…</div>;
    case "more":
      return <div className="combobox-note">keep typing to narrow</div>;
    case "empty":
      return <div className="combobox-note">No matching repositories on GitHub.</div>;
    case "type-more":
      return <div className="combobox-note">No recent repository matches. Type two characters to search GitHub.</div>;
    case "paused":
      return (
        <div className="combobox-note" role="status">
          GitHub search paused until {new Date(note.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
        </div>
      );
    case "scope":
      return (
        <div className="combobox-note">
          {note.omitted} {note.omitted === 1 ? "organization was" : "organizations were"} not searched. Type owner/name to search one.
        </div>
      );
    case "sso":
      return (
        // The press must not move focus off the input, or the list closes before the click lands.
        <div className="combobox-note is-warn" role="presentation" onMouseDown={(event) => event.preventDefault()}>
          {note.note.org ? `${note.note.org} needs SSO authorization to be listed.` : "An organization needs SSO authorization to be listed."}{" "}
          {note.note.authorizeUrl && (
            <Tooltip label="Open GitHub to authorize this token for the organization, then type again">
              <a href={note.note.authorizeUrl} target="_blank" rel="noreferrer">{CLONE_COPY.authorize}</a>
            </Tooltip>
          )}
        </div>
      );
    case "error":
      return (
        // Its own mousedown never reaches the input's blur, so Sign in with gh and Retry can be pressed with the list open.
        <div className="combobox-note combobox-note-refusal" role="presentation" onMouseDown={(event) => event.preventDefault()}>
          <CloneRefusal error={{ code: note.error.code ?? "unknown", message: note.error.message, authorizeUrl: note.error.authorizeUrl ?? undefined }} onRetry={onRetry} />
        </div>
      );
  }
}

export function RepoCombobox({
  repos,
  value,
  onChange,
  onPick,
  onEscape,
  id,
  inputRef: externalInputRef,
  placeholder = "search repos or type a path…",
  disabled = false,
  remote,
}: {
  repos: string[];
  value: string;
  onChange: (v: string) => void;
  /**
   * A repo was taken FROM THE LIST - clicked, or ↵ on the highlighted row - rather than typed.
   *
   * `onChange` fires either way and cannot tell the two apart, and a caller that has to is the
   * guided dispatch pass: taking a row from this list ANSWERS its Repo question and moves it
   * on, whereas typing a fifth character is still deciding. Every write still goes through
   * `onChange`; this only says which gesture produced one.
   */
  onPick?: (repo: string) => void;
  /**
   * Escape was SWALLOWED here, closing the list instead of reaching the dialog around it.
   *
   * That swallowing is deliberate and predates any caller (an open list over half a form must
   * not let one press close the whole thing), which leaves a caller with its own meaning for
   * Escape unable to see the press at all - the guided dispatch pass, whose Repo question ends
   * on the same press that dismisses this list. Announcing it here rather than letting that
   * caller read the key on the way down is not a preference: taking it early ends the pass
   * mid-dispatch, which moves the caret out of this field, and the blur closes this list before
   * the handler below runs - so the press reaches the dialog after all and closes it.
   *
   * Fires only when the press was actually taken. An Escape that falls through - the list was
   * already shut - is not reported, because nothing here happened to it.
   */
  onEscape?: () => void;
  /** Set when an `sr-only <label htmlFor>` outside the widget names this input. */
  id?: string;
  /**
   * The input itself, for a caller that has to put the caret in it - the guided pass, whose
   * Repo step is a question whose control is this field. Additive: a caller that does not
   * pass one gets the ref this widget has always held internally.
   */
  inputRef?: React.RefObject<HTMLInputElement | null>;
  placeholder?: string;
  /** A row mid-write. The list closes with the input rather than floating over a dead field. */
  disabled?: boolean;
  /**
   * Adds the **On GitHub** group under **On this machine**. Present only on Dispatch's Repo
   * field. `cloneFolder` is where a clone lands (the saved folder, else the suggestion), for
   * each row's "clone to <folder>/<name>"; null until the daemon has said.
   */
  remote?: { cloneFolder: string | null };
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<ListPlacement | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const ownInputRef = useRef<HTMLInputElement>(null);
  const inputRef = externalInputRef ?? ownInputRef;
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const matches = filterRepos(repos, value);
  // Names, plus one disambiguating folder name on the rows a name alone cannot tell apart.
  // Derived from `matches` and not from `repos`, so the hint answers the list on screen.
  const options = repoOptionLabels(matches);

  // The GitHub group: only with `remote`, and only for text that is a name (or empty). `picked` is
  // the `owner/name` this group last wrote into the field, which is an answer and asks nothing.
  const pickedRef = useRef<string | null>(null);
  const remoteOn = remote !== undefined && !disabled;
  const query: GitHubQuery = remoteOn ? githubQueryFor({ value, repos, picked: pickedRef.current }) : { kind: "none" };
  const picker = useGitHubPicker({ active: remoteOn, open, query });
  const group: GitHubGroup | null = remoteOn ? githubGroup(picker.state, query) : null;
  const grouped = group !== null;
  const hasGroup = group !== null && (group.rows.length > 0 || group.notes.length > 0);
  // One highlight runs across both groups: the local rows, then the GitHub rows. Status rows
  // (loading, an error, a pause, "keep typing") are never selectable.
  const selectable: SelectableRow[] = [
    ...matches.map((repo): SelectableRow => ({ kind: "local", repo })),
    ...(group?.rows ?? []).map((row): SelectableRow => ({ kind: "github", row })),
  ];
  // Nothing to offer once the text already equals the only remaining match. `disabled` is
  // read here too, but only to cover the single render before the effect below lands: it
  // stops a live dropdown being painted over a field that has just stopped taking input.
  // Suppressing the render is NOT what keeps it shut - see that effect.
  const showList =
    open && !disabled && selectable.length + (hasGroup ? 1 : 0) > 0 && !(matches.length === 1 && matches[0] === value && !hasGroup);

  // Track the input so the portaled list stays glued to it. The scroll listener
  // captures, so an ancestor pane scrolling - not just the window - repositions.
  useLayoutEffect(() => {
    if (!showList) return;
    function place(): void {
      const r = inputRef.current?.getBoundingClientRect();
      if (r) setPos(placeList(r, window.innerHeight, grouped ? GROUPED_LIST_MAX_HEIGHT : LIST_MAX_HEIGHT));
    }
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
    // `inputRef` is either the caller's ref object or this widget's own, both stable; it is
    // listed so a caller swapping refs re-places the list against the new input.
  }, [showList, inputRef, grouped]);

  // Collapse when focus/click leaves the widget. The list is portaled outside
  // rootRef, so it has to count as "inside" or picking an option would close
  // the dropdown before the choice registered.
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent): void {
      const t = e.target as Node;
      if (!rootRef.current?.contains(t) && !listRef.current?.contains(t)) setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // A row that goes busy CLOSES the list, rather than merely stopping it being drawn.
  // Hiding it on `disabled` alone leaves `open` true underneath, so the dropdown comes
  // back by itself the moment the row is enabled again - over a field nobody touched.
  //
  // The click-away closer above does not cover this, and the settings row is the case
  // that proves it: its submit button can be reached by the KEYBOARD, and an activation
  // that way dispatches click with no mousedown, so nothing tells this widget the pointer
  // ever left. Measured before this effect existed: type a repo, activate Add command
  // without a pointer, and when the write lands the list reappears with all 202 options -
  // full width, because a successful add clears the field and an empty field matches
  // every repo.
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  // Keep the highlighted row in range as the match list shrinks.
  useEffect(() => {
    setActive((a) => Math.max(0, Math.min(a, selectable.length - 1)));
  }, [selectable.length]);

  // Keep the highlighted row visible while arrowing through a long repo list.
  useEffect(() => {
    if (!showList) return;
    // The options, not the list's children: a group label or a status row is a child too.
    const el = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[active];
    el?.scrollIntoView({ block: "nearest" });
  }, [active, showList]);

  function choose(r: string): void {
    onChange(r);
    onPick?.(r);
    setActive(0);
    setOpen(false);
  }

  /** A GitHub row writes `owner/name` for the clone row to resolve; one already on disk writes its path. */
  function chooseRow(row: GitHubRepositoryRow): void {
    if (row.onDisk) {
      pickedRef.current = null;
      choose(row.onDisk.path);
      return;
    }
    pickedRef.current = `${row.owner}/${row.name}`;
    choose(pickedRef.current);
  }

  function chooseSelectable(item: SelectableRow): void {
    if (item.kind === "local") chooseLocal(item.repo);
    else chooseRow(item.row);
  }

  /** A checkout from the list: whatever GitHub row was picked before no longer describes the field. */
  function chooseLocal(repo: string): void {
    pickedRef.current = null;
    choose(repo);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>): void {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!showList) setOpen(true);
      else setActive((a) => Math.max(0, Math.min(a + 1, selectable.length - 1)));
    } else if (e.key === "ArrowUp") {
      if (!showList) return;
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      if (showList && selectable[active]) {
        e.preventDefault();
        chooseSelectable(selectable[active]);
      }
    } else if (e.key === "Escape" && open) {
      // Close only the dropdown; keep the surrounding modal/popover open. The caller hears
      // about it through `onEscape`, which is the only way it can - this press stops here.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      onEscape?.();
    }
  }

  function renderLocal(repo: string, name: string, hint: string | null, i: number): React.JSX.Element {
    return (
      <Tooltip key={repo} label={repo}>
        <div
          role="option"
          // Focus stays in the input while the arrow keys move the highlight; -1 keeps
          // the option out of the tab order, and its prevented mousedown never focuses it.
          tabIndex={-1}
          aria-selected={i === active}
          className={`combobox-option${i === active ? " is-active" : ""}`}
          onMouseEnter={() => setActive(i)}
          onMouseDown={(e) => {
            // Pick before the input's blur fires, so the click registers.
            e.preventDefault();
            chooseLocal(repo);
          }}
        >
          <span className="combobox-option-name">{name}</span>
          {hint && <span className="combobox-option-hint">{hint}</span>}
        </div>
      </Tooltip>
    );
  }

  function renderGitHub(row: GitHubRepositoryRow, i: number): React.JSX.Element {
    const full = `${row.owner}/${row.name}`;
    return (
      <Tooltip key={full} label={row.onDisk ? row.onDisk.path : remote?.cloneFolder ? `${full} - clones into ${remote.cloneFolder}` : full}>
        <div
          role="option"
          tabIndex={-1}
          aria-selected={i === active}
          className={`combobox-option${i === active ? " is-active" : ""}`}
          onMouseEnter={() => setActive(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            chooseRow(row);
          }}
        >
          <span className="combobox-option-name">{full}</span>
          <span className="combobox-option-hint combobox-gh-detail">
            {row.visibility !== "public" && <span className="combobox-badge">{row.visibility}</span>}
            {row.isFork && <span className="combobox-badge">fork</span>}
            {row.archived && <span className="combobox-badge">archived</span>}
            <span>{githubRowDetail(row, remote?.cloneFolder ?? null)}</span>
          </span>
        </div>
      </Tooltip>
    );
  }

  return (
    <div className="combobox" ref={rootRef}>
      <input
        ref={inputRef}
        id={id}
        className="field-input mono"
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        placeholder={placeholder}
        disabled={disabled}
        value={value}
        onChange={(e) => {
          // Typing makes the field the user's again: a GitHub row picked before is no longer its answer.
          pickedRef.current = null;
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        // Focus leaving the widget closes it, which the click-away effect above cannot do on
        // its own: it listens for a mousedown, and focus moves without one every time the
        // keyboard is what is driving. The case that made this visible is ⇥ out of the guided
        // pass's Repo question - the caret jumps to the task box and, before this, left a
        // dropdown hanging over the form nobody could dismiss without reaching for the mouse.
        // Choosing an option does not blur: its mousedown is prevented for exactly that reason.
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      {showList &&
        pos &&
        createPortal(
          <div
            id={listId}
            className="combobox-list"
            role="listbox"
            ref={listRef}
            style={pos}
          >
            {group ? (
              <>
                {options.length > 0 && (
                  <div role="group" aria-labelledby={`${listId}-local`}>
                    <div className="combobox-group-label" id={`${listId}-local`}>On this machine</div>
                    {options.map(({ repo, name, hint }, i) => renderLocal(repo, name, hint, i))}
                  </div>
                )}
                <div role="group" aria-labelledby={`${listId}-github`}>
                  <div className="combobox-group-label" id={`${listId}-github`}>
                    On GitHub
                    {group.login && <span className="combobox-group-sub"> signed in as {group.login}</span>}
                  </div>
                  {group.rows.map((row, i) => renderGitHub(row, options.length + i))}
                  {group.notes.map((note, i) => <GitHubNote key={`${note.kind}-${i}`} note={note} onRetry={picker.retry} />)}
                </div>
              </>
            ) : (
              options.map(({ repo, name, hint }, i) => renderLocal(repo, name, hint, i))
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
