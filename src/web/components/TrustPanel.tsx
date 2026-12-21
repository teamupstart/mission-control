import { Fragment, useRef, useState } from "react";
import { X } from "lucide-react";
import { Icon } from "./Icon.tsx";
import { cwdAllowlisted, stripTrailingSlash } from "@shared/allowlist.ts";
import { TRUSTED_FOLDERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  TRUSTED_FOLDER_GRANTS,
  type TrustGrantChangesResult,
  type TrustedFolderGrant,
  type TrustedFolderView,
  type TrustedFolderWriteResult,
} from "@shared/trusted-folders.ts";
import type { ForemanState } from "../useForeman.ts";
import type { InspectorState } from "../useInspector.ts";
import type { ShippingState } from "../useShipping.ts";
import type { WorkflowSettingsState } from "../useWorkflowSettings.ts";
import { useUiConfig, updateUiConfig } from "../lib/uiConfig.ts";
import {
  changeTrustGrants,
  markTrustedFolderArrivalsSeen,
  resolveRepo,
  trustFolder,
  untrustFolder,
  type TrustedFoldersResult,
} from "../lib/api.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { useIndexedRepos } from "../useIndexedRepos.ts";
import { useRepoIndex } from "../useRepoIndex.ts";
import { useTrustedFolders } from "../useTrustedFolders.ts";
import {
  addGroups,
  addRepositoriesPatch,
  allMatrixRows,
  candidateRepos,
  checkExecutionGrants,
  createWriteQueue,
  DEFAULT_ADD_GRANTS,
  folderCheckExecutionGrants,
  folderRevokeImpact,
  grantFailureMessage,
  arrivalTimes,
  grantPatch,
  markArrivalsSeenInBatches,
  visibleMatrixRows,
  shownArrivals,
  typedPathIsFolder,
  mergeBlindSpots,
  mergeGrantTitle,
  planBatchAdd,
  sameRepoPath,
  trustMatrix,
  type AddGroup,
  type ChecksArmedReading,
  type GrantColumn,
  type TrustFolderRow,
  type TrustMatrixRow,
} from "../lib/trust.ts";
import type { SettingsNavigate } from "../lib/settings-registry.ts";
import { repoLeaf } from "../lib/format.ts";
import { useTourTargetRef } from "../tour/target-context.tsx";
import { filterRepos, repoOptionLabels } from "./RepoCombobox.tsx";
import { RepositoryName } from "./RepositoryName.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { SessionSettingsAccessToggle } from "./SessionSettingsAccessToggle.tsx";

// Trust: one repository x grant matrix over the four existing allowlists.
//
// It stores NOTHING of its own about who may act where - each column is a subsystem's own
// `repoAllowlist`, and a cell click patches that subsystem's config through the exact route
// its panel used to. The daemon's four consent gates are untouched; this is a view that
// happens to be able to write to what it shows. The one piece of state it does own is the
// staged list (`UiConfig.trustStaged`): a repo in the table that holds no grant lives in no
// allowlist, so without a home of its own it would vanish on the next reload. Adding grants
// `DEFAULT_ADD_GRANTS` straight away, so a repo lands there only when none of those writes
// could be made - or because an older build staged it ungranted.
//
// The page is two panes side by side, so adding never sits below a long table: the left
// pane picks any number of the workspace's repositories (or a typed path) and adds them in
// one batch, the right pane is the matrix with a filter of its own. Each pane scrolls inside
// itself.
//
// Two combinations are flagged amber, and they are different kinds of thing. The merge
// blind spot is a CONTRADICTION - a repo YOLO may merge but the Inspector may not review
// can never qualify, so nothing happens and the reason is invisible - and both the trapped
// merge cell and the empty inspector cell that would fix it go amber, with a footnote
// offering the two fixes in place. Armed check execution is not broken at all; it is
// flagged because it is the heaviest grant here and the one whose weight the cell cannot
// show on its own. See `checkExecutionGrants`.
//
// Behind the `trusted-folders` preview, a trusted folder (one entry in the Foreman, Workflows
// and GitHub Inspector lists that the shared matcher lets cover every repository beneath it) is
// drawn as what it is. The add pane groups its repositories under each indexed directory, with a
// switch that trusts the whole directory, and a typed folder path trusts and indexes it. The
// matrix draws each trusted folder as one collapsible row, collapsed by default, with the
// repositories it covers nested under it: their folder-granted cells are dashed and not
// toggles, their own cells and YOLO merges work as on any row. With the flag off, none of this
// renders and nothing extra is read. See `trustMatrix` and `addGroups`.

/**
 * The four columns, left to right, each naming the grant by what it permits.
 *
 * `label` is the grant's full name, which every cell's accessible name and the header's
 * tooltip carry. `short` is what the header prints: the matrix shares its row with the add
 * pane, and the full names would not fit four columns of pills beside it.
 */
const COLUMNS = [
  {
    key: "foreman",
    label: "Foreman sends live",
    short: "Foreman",
    title: "Foreman answers prompts in this repo's sessions without asking you.",
  },
  {
    // Second, not last: the columns run local-blast-radius first (Foreman, Workflows) and
    // GitHub second (Inspector, YOLO), so the two halves of the "Acts on GitHub" badge the
    // rail draws over this category are contiguous rather than interleaved.
    key: "workflows",
    label: "Workflows act",
    short: "Workflows",
    // ONE cell, both capabilities, because it is one stored list - said in full here since
    // this tooltip is the only place the second one is visible from the matrix.
    //
    // It no longer says the two are "armed separately in Workflows settings". Both switches
    // now ship ON, so on a machine nobody has reconfigured this cell is the LAST gate for
    // both, and describing the grant as half a decision would understate it at exactly the
    // moment it is being made.
    //
    // But it must not overstate it either, and "both are on unless you turned them off" did:
    // a policy stored before `checksEnabled` existed is held OFF by `getWorkflowPolicy`, so
    // an upgraded machine can grant this cell and still run no Command. Pointing at the
    // Workflows panel rather than asserting a state is the honest form - that panel says
    // which way each switch actually is, and this tooltip cannot know. The double dagger
    // below the matrix answers it for real, naming the repositories where Commands are live.
    title:
      "Workflows may act in this repo: Live repairs typed into its sessions, and workflow "
      + "Commands run against branch code with the daemon's filesystem authority. New "
      + "installations ship both on; Workflows settings shows where yours stand.",
  },
  {
    key: "inspector",
    label: "GitHub Inspector posts reviews",
    short: "GitHub Inspector",
    title: "Publishes review comments on this repo's PRs under your GitHub account.",
  },
  {
    key: "merge",
    label: "YOLO merges",
    short: "YOLO merges",
  },
] as const;

/**
 * Compact repository names inside a warning, except where compacting would make two entries
 * read as the same repository. In that collision only, the full paths stay visible as well
 * as available on hover; `api, api` would otherwise look like a rendering error and leave the
 * reader unable to tell which grant each occurrence names.
 */
function WarningRepositoryList({ repos }: { repos: string[] }): React.JSX.Element {
  const leafCounts = new Map<string, number>();
  for (const repo of repos) {
    const leaf = repoLeaf(repo);
    leafCounts.set(leaf, (leafCounts.get(leaf) ?? 0) + 1);
  }

  return (
    <>
      {repos.map((repo, index) => {
        const ambiguous = (leafCounts.get(repoLeaf(repo)) ?? 0) > 1;
        return (
          <Fragment key={repo}>
            {index > 0 ? ", " : null}
            {ambiguous ? (
              <Tooltip label={repo}>
                <span className="trust-warning-repo">{repo}</span>
              </Tooltip>
            ) : (
              <RepositoryName path={repo} className="trust-warning-repo" />
            )}
          </Fragment>
        );
      })}
    </>
  );
}

/** A folder outline, the same weight as the matrix's other glyphs. */
function FolderGlyph(): React.JSX.Element {
  return (
    <svg className="trust-folder-glyph" viewBox="0 0 16 16" width="13" height="13" aria-hidden>
      <path
        d="M1.75 3.5h4.1l1.5 1.6h6.9v7.4a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const noun = (n: number): string => `${n} ${n === 1 ? "repository" : "repositories"}`;

/**
 * The **new** tag. On a repository a trusted folder covers that arrived since the operator last
 * marked arrivals seen, it says when a walk first found it. `recent` (the batch just added) draws
 * the same tag without a time, since it marks this page's own add rather than an arrival.
 */
function NewTag({ firstSeenAt }: { firstSeenAt: number | null }): React.JSX.Element {
  const tag = <span className="trust-new-tag">new</span>;
  if (firstSeenAt === null) return tag;
  return <Tooltip label={`First seen ${new Date(firstSeenAt).toLocaleString()}`}>{tag}</Tooltip>;
}

/** Where a revoke confirmation was opened from, so it is drawn beside the control that opened it. */
type RevokeOrigin = "matrix" | "group";

/** A folder grant by the name the matrix's columns use for it. */
const FOLDER_GRANT_NAMES: Record<TrustedFolderGrant, string> = {
  foreman: "Foreman",
  workflows: "Workflows",
  inspector: "GitHub Inspector",
};

/**
 * The confirmation before a folder stops being trusted, shared by the folder row's remove
 * button and switching its group off. It names every repository the folder covers - including
 * ones the matrix nests under a deeper trusted folder - by what it loses: all trust, some grants
 * (and which), or nothing, because the folder grants all of them at once and a single click
 * would otherwise revoke trust in repositories the operator never looked at.
 */
export function FolderRevokeConfirm({
  folder,
  rows,
  folders,
  busy,
  onStop,
  onKeep,
  onCancel,
  coverageUnknown = false,
  coverageMayBeOutdated = false,
}: {
  folder: TrustedFolderView;
  /** Every repository row in the matrix, nested or not; the ones `folder` covers are read. */
  rows: readonly TrustMatrixRow[];
  folders: readonly TrustedFolderView[];
  busy: boolean;
  onStop: () => void;
  onKeep: () => void;
  onCancel: () => void;
  /**
   * The repository scan behind the folder view could not run, so which repositories the folder
   * covers is unknown. The lists would be incomplete, and an empty one would read as "covers
   * nothing", so the confirmation says it does not know instead.
   */
  coverageUnknown?: boolean;
  /**
   * The newest read of the folders failed, so the retained view may miss repositories the index
   * has gained since. The lists are still drawn, with a note that they may be incomplete.
   */
  coverageMayBeOutdated?: boolean;
}): React.JSX.Element {
  const shown = folder.displayPath;
  const { lose, partial, keep } = coverageUnknown
    ? { lose: [], partial: [], keep: [] }
    : folderRevokeImpact(folder, rows, folders);
  // Converting a folder that was too broad to save today into one grant per repository would
  // keep exactly the reach that makes it unsafe, so that entry is only ever removed. With its
  // coverage unknown there is nothing to convert to, and the daemon refuses it until a scan answers.
  const canKeep = !coverageUnknown && lose.length + partial.length > 0 && !folder.unsafe;
  // Sessions only stop getting live Foreman answers or Live repairs where Foreman or Workflows is
  // actually lost - not where only GitHub Inspector goes, or every repository keeps its grants.
  const stops = (grant: "foreman" | "workflows"): boolean => folder.grants[grant] && (
    coverageUnknown || lose.length > 0 || partial.some(({ grants }) => grants.includes(grant))
  );
  const stopped = [stops("foreman") && "live Foreman answers", stops("workflows") && "Live repairs"]
    .filter((x): x is string => Boolean(x));
  // G. Keep each converts only repositories the daemon's scan lists, so any other repository the
  // confirmation counts loses the folder's grants either way - said, so Keep does not promise it.
  const indexed = new Set(folder.coveredRepos.map((c) => stripTrailingSlash(c.path)));
  const unreached = [...lose, ...partial.map((p) => p.repo)].filter((repo) => !indexed.has(stripTrailingSlash(repo)));
  // Keep each converts the folder into an entry per repository in each list that holds the folder.
  const keptGrants = TRUSTED_FOLDER_GRANTS.filter((g) => folder.grants[g]).map((g) => FOLDER_GRANT_NAMES[g]);
  return (
    <div className="settings-warn trust-revoke" role="group" aria-label={`Stop trusting ${shown}?`}>
      <p className="trust-revoke-title">
        <strong>Stop trusting {shown}?</strong>
      </p>
      {lose.length > 0 && (
        <p>
          {lose.length === 1 ? "Loses" : "These lose"} all trust: <WarningRepositoryList repos={lose} />.
        </p>
      )}
      {partial.length > 0 && (
        <p>
          {partial.length === 1 ? "Loses" : "These lose"} some grants:{" "}
          {partial.map(({ repo, grants }, i) => (
            <Fragment key={repo}>
              {i > 0 ? "; " : null}
              <RepositoryName path={repo} className="trust-warning-repo" /> (
              {grants.map((g) => FOLDER_GRANT_NAMES[g]).join(", ")})
            </Fragment>
          ))}
          . The rest of their grants stay.
        </p>
      )}
      {keep.length > 0 && (
        <p>
          {keep.length === 1 ? "Keeps" : "These keep"} every grant, from grants of their own or
          another trusted folder: <WarningRepositoryList repos={keep} />.
        </p>
      )}
      {coverageUnknown ? (
        <p>
          The repository scan did not answer, so which repositories are inside {shown} is unknown
          right now. Every repository inside it loses the trust this folder gives.
        </p>
      ) : (
        lose.length + partial.length + keep.length === 0 && <p>No indexed repository is inside it.</p>
      )}
      {coverageMayBeOutdated && !coverageUnknown && (
        <p>
          The newest read of the folders failed, so this list may be missing repositories added
          inside {shown} since. Every repository inside it loses the trust this folder gives.
        </p>
      )}
      {stopped.length > 0 && (
        <p>Sessions running there stop getting {stopped.join(" and ")} from their next prompt.</p>
      )}
      {canKeep && unreached.length > 0 && (
        <p>
          Keep each as its own grant does not reach <WarningRepositoryList repos={unreached} />:{" "}
          {unreached.length === 1 ? "it is" : "they are"} outside the indexed directories, so{" "}
          {unreached.length === 1 ? "it loses" : "they lose"} the folder's grants either way.
        </p>
      )}
      <div className="trust-revoke-actions">
        <Tooltip label={`Remove ${shown} from the Foreman, Workflows and GitHub Inspector allowlists`}>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={onStop}>
            Stop trusting {shown}
          </button>
        </Tooltip>
        {canKeep && (
          <Tooltip label={`Give each repository in the folder its own ${keptGrants.join(", ")} ${keptGrants.length === 1 ? "grant" : "grants"}, then stop trusting the folder`}>
            <button type="button" className="btn" disabled={busy} onClick={onKeep}>
              Keep each as its own grant instead
            </button>
          </Tooltip>
        )}
        <Tooltip label="Keep trusting the folder">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
        </Tooltip>
      </div>
    </div>
  );
}


/**
 * One trusted folder's row in the matrix: a disclosure with the folder's path and how many
 * repositories it covers, its three grants as dashed pills (never toggles: the folder grants
 * them to every repository beneath it), "per repo" under YOLO merges, which a folder never
 * grants, and a remove button that opens the revoke confirmation. Expanded, the nested rows
 * follow it. Collapsed by default: the panel opens a folder only on a click or a filter match.
 */
export function FolderMatrixRow({
  row,
  nested,
  open,
  busy,
  checksArmed,
  localReview,
  onToggle,
  onRemove,
  renderNested,
  listedDeeper = 0,
  coverageUnknown = false,
  onMarkSeen,
}: {
  row: TrustFolderRow;
  /** The nested rows to draw when open: all of them, or the ones the matrix filter keeps. */
  nested: readonly TrustMatrixRow[];
  open: boolean;
  /** A trusted-folder write is in flight, so removing waits. */
  busy: boolean;
  checksArmed: boolean;
  localReview: boolean;
  onToggle: () => void;
  onRemove: () => void;
  renderNested: (row: TrustMatrixRow) => React.JSX.Element;
  /**
   * Repositories this folder covers that the matrix lists under a trusted folder inside it, so
   * an empty row can say where they went instead of reading as covering nothing.
   */
  listedDeeper?: number;
  /** The repository scan could not run: the count is unknown, never drawn as zero. */
  coverageUnknown?: boolean;
  /**
   * Mark every arrival the matrix is showing as seen. The row draws its "+N new" chip, and this as
   * **Mark seen**, only while a repository nested under it, among those the filter keeps, is new.
   */
  onMarkSeen?: () => void;
}): React.JSX.Element {
  const { folder } = row;
  // Counted over what the filter keeps (`nested`, open or not), so the chip counts exactly what
  // Mark seen would mark.
  const arrivals = nested.filter((r) => r.isNew).length;
  const shown = folder.displayPath;
  // Every repository the folder reaches, including ones the matrix lists under a trusted folder
  // inside it, so the collapsed row says what the folder covers at a glance.
  const countText = coverageUnknown ? "repositories unknown" : noun(row.rows.length + listedDeeper);
  const columnTitle = (col: (typeof COLUMNS)[number]): string =>
    col.key === "merge" ? mergeGrantTitle(localReview) : col.title;

  function folderCell(col: (typeof COLUMNS)[number]): React.JSX.Element {
    if (col.key === "merge") {
      return (
        <div key={col.key} className="trust-c trust-folder-c">
          <Tooltip label="A trusted folder never grants YOLO merges. Grant them on a repository's own row.">
            <span className="trust-per-repo">per repo</span>
          </Tooltip>
        </div>
      );
    }
    const on = folder.grants[col.key];
    const arms = col.key === "workflows" && on && checksArmed;
    return (
      <div key={col.key} className={`trust-c trust-folder-c${arms ? " is-trap" : ""}`}>
        <Tooltip
          label={on
            ? `Every repository in ${shown}, at any depth: ${columnTitle(col)}`
            : `${shown} is not in the ${col.short} allowlist.`}
        >
          <span
            role="img"
            className={`settings-grant ${on ? "is-folder" : "is-off is-static"}${arms ? " is-armed" : ""}`}
            aria-label={`${col.label} for every repository in ${shown}: ${on ? "granted" : "not granted"}`}
          >
            <span className="settings-grant-dot" aria-hidden />
            {on ? `folder${arms ? " ‡" : ""}` : "off"}
          </span>
        </Tooltip>
      </div>
    );
  }

  return (
    <>
      <div className={`trust-c trust-repo trust-folder-c${folder.unsafe ? " is-trap" : ""}`}>
        <Tooltip label={folder.resolvedNow ?? `${folder.path} no longer exists`}>
          <button
            type="button"
            className="trust-folder-toggle"
            aria-expanded={open}
            aria-label={`${shown}, ${countText}`}
            onClick={onToggle}
          >
            <span className="trust-folder-caret" aria-hidden>{open ? "▾" : "▸"}</span>
            <FolderGlyph />
            <span className="trust-repo-path">{shown}</span>
            <span className="trust-folder-count">{countText}</span>
          </button>
        </Tooltip>
        {arrivals > 0 && (
          <span className="trust-folder-arrivals">
            <Tooltip label={`${noun(arrivals)} arrived in ${shown} and ${arrivals === 1 ? "is" : "are"} not marked seen yet. The folder already trusts ${arrivals === 1 ? "it" : "them"}.`}>
              <span className="trust-new-tag trust-new-count">+{arrivals} new</span>
            </Tooltip>
            {onMarkSeen && (
              <Tooltip label="Mark every repository tagged new in Trust as seen">
                <button type="button" className="settings-link trust-mark-seen" onClick={onMarkSeen}>
                  Mark seen
                </button>
              </Tooltip>
            )}
          </span>
        )}
      </div>
      {COLUMNS.map(folderCell)}
      <div className={`trust-c trust-remove-c trust-folder-c${folder.unsafe ? " is-trap" : ""}`}>
        <Tooltip label={`Stop trusting ${shown} - asks first, naming every repository that loses trust`}>
          <button
            type="button"
            className="trust-remove"
            aria-label={`Stop trusting ${shown}`}
            disabled={busy}
            onClick={onRemove}
          >
            <Icon icon={X} size="sm" />
          </button>
        </Tooltip>
      </div>
      {folder.unsafe && (
        <p className="settings-warn trust-folder-warn">
          {shown} is broader than a trusted folder may be (the filesystem root, your home
          directory or above, or around Mission Control's own state), and it still grants every
          repository beneath it. Stop trusting it, then trust the folders inside it you mean.
        </p>
      )}
      {folder.drift && (
        <p className="settings-warn trust-folder-warn">
          {shown} now resolves to {folder.resolvedNow}. Trust stays on {folder.path}, so
          repositories at the new location are not covered.
        </p>
      )}
      {open && nested.map(renderNested)}
      {open && nested.length === 0 && (
        <p className="settings-hint trust-folder-empty">
          {coverageUnknown
            ? "Which repositories are inside it is unknown: the repository scan did not answer."
            : listedDeeper > 0
              ? `${noun(listedDeeper)} inside it ${listedDeeper === 1 ? "is" : "are"} listed under a trusted folder within it.`
              : "No indexed repository is inside it yet."}
        </p>
      )}
    </>
  );
}

export function TrustPanel({
  foreman,
  workflows,
  inspector,
  shipping,
  checks,
}: {
  /**
   * The four subsystem states, OWNED ELSEWHERE and passed in: Foreman by App (the topbar
   * shares it), Workflows, the Inspector and Shipping by `SettingsPage`. Trust must not
   * instantiate a second `useForeman`/`useWorkflowSettings`/`useInspector`/`useShipping` -
   * that would double-poll the same routes App and the page already poll, and let a cell
   * and a panel disagree about a list.
   */
  foreman: ForemanState;
  workflows: WorkflowSettingsState;
  inspector: InspectorState;
  shipping: ShippingState;
  /**
   * Whether a Check node may run branch-authored code, and whether that is confirmed.
   *
   * PASSED IN, not derived from `workflows.config` here, because it has to survive a failed
   * poll: `useWorkflowSettings` nulls its config on any read that fails, and this panel
   * unmounts whenever another category is open, so a memory kept here would reset every
   * time you navigated away. `SettingsPage` is mounted for the whole settings session and
   * owns it, which is also what keeps this footnote and the rail dot saying the same thing.
   */
  checks: ChecksArmedReading;
}): React.JSX.Element {
  // The two spotlights the Setup tour's Trust half points at: the whole matrix, and the pane
  // that adds repositories to it. The matrix rather than a cell or a column - which grants a
  // machine needs depends on which repositories it works in, and a row may not exist yet.
  const matrixTourRef = useTourTargetRef<HTMLDivElement>("setup:trust-matrix");
  const addTourRef = useTourTargetRef<HTMLDivElement>("setup:trust-add");
  const ui = useUiConfig();
  /**
   * The workspace's repositories, or null until the first read lands. Kept current while the
   * page is open: a repository cloned with Settings on screen appears when the window regains
   * focus, without leaving the page.
   */
  const { repos, revision } = useIndexedRepos();
  const foldersOn = useFeatureFlag(TRUSTED_FOLDERS_FLAG_ID);
  // Both read nothing while the preview is off, so the pane costs exactly what it did before.
  const repoIndex = useRepoIndex(foldersOn);
  /**
   * The three lists as `POST /api/trust/grants` last answered them, each held only over the
   * config that subsystem's hook had when the answer landed. A grant change is not a hook's own
   * write, so the hooks learn of it only by re-reading - and Foreman's re-read waits on its status,
   * plan and ledger reads too, so one slow answer there would leave a grant the daemon has already
   * saved off the matrix. The daemon's answer is drawn at once instead, and each hook's own list
   * takes over again the moment that hook reads a new config.
   */
  const [answeredLists, setAnsweredLists] = useState<{
    lists: TrustGrantChangesResult["lists"];
    over: Record<TrustedFolderGrant, unknown>;
  } | null>(null);
  const grantConfigs: Record<TrustedFolderGrant, { repoAllowlist: string[] } | null> = {
    foreman: foreman.config,
    workflows: workflows.config,
    inspector: inspector.config,
  };
  const grantConfigsRef = useRef(grantConfigs);
  grantConfigsRef.current = grantConfigs;
  /** Grant writes, sent one at a time so their answers are adopted in commit order. */
  const grantWrites = useRef(createWriteQueue());
  /** A subsystem's list as the page holds it: the daemon's last answer over its config, or the config's own. */
  const heldList = (grant: TrustedFolderGrant): string[] | null => {
    const config = grantConfigs[grant];
    if (!config) return null;
    return foldersOn && answeredLists && answeredLists.over[grant] === config ? answeredLists.lists[grant] : config.repoAllowlist;
  };
  // The three folder-bearing lists as the page holds them, each by name and contents: the folder
  // view is read against these, and is stale once any one moves on - a new entry it never saw, or
  // a path already in one list added to another, which changes the grants a folder gives.
  const listsKey = foldersOn
    ? JSON.stringify(Object.fromEntries(TRUSTED_FOLDER_GRANTS.map((grant) => {
      const list = heldList(grant);
      return [grant, list ? [...new Set(list.map(stripTrailingSlash))].sort() : null];
    })))
    : "";
  const trusted = useTrustedFolders(foldersOn, revision, listsKey);
  const folders = trusted.view?.folders ?? [];
  /** The folders as they stand now, for an add that resolves its paths before it plans. */
  const foldersRef = useRef(folders);
  foldersRef.current = folders;
  /**
   * The preview is on but no folder view can classify the allowlists as the page holds them: none
   * has answered yet, or the lists have changed since the one held was read (an entry saved by
   * anything outside this page) and no read against them has answered. Until one does, an entry
   * the view never saw cannot be told apart as a folder or a repository, so it is drawn as a
   * repository row - and a click on it would edit a folder entry, granting or revoking across
   * every repository beneath it, as if it were one repository. Every control that writes a grant
   * is held until the folders are known.
   */
  const foldersUnknown = foldersOn && (trusted.view === null || trusted.stale);
  /** The same, as an add reads it after its paths resolve. */
  const foldersUnknownRef = useRef(foldersUnknown);
  foldersUnknownRef.current = foldersUnknown;
  /** Folder rows the operator has opened. Every folder row starts collapsed. */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * Folders the operator closed while the filter held them open. Kept apart from `expanded`, so
   * clearing the filter puts each folder back as it was, and reset whenever the filter changes.
   */
  const [filterClosed, setFilterClosed] = useState<ReadonlySet<string>>(() => new Set());
  /** The folder whose revoke confirmation is open, and where it was opened from. */
  const [revoking, setRevoking] = useState<{ path: string; origin: RevokeOrigin } | null>(null);
  /** A trusted-folder write in flight. One at a time: each answers with the whole view. */
  const [folderBusy, setFolderBusy] = useState(false);
  /** Why the last cell, remove or review grant change was refused: the daemon's sentence. */
  const [grantError, setGrantError] = useState<string | null>(null);
  /** The last trusted-folder write's refusal, shown beside the control that sent it. */
  const [folderError, setFolderError] = useState<{ origin: RevokeOrigin; message: string } | null>(null);
  /** The add pane's search over repositories not yet in the matrix. */
  const [pickQuery, setPickQuery] = useState("");
  /** Picked repositories, kept across searches so a batch can be built from several. */
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  /** A path typed by hand, for a checkout the workspace scan did not find. */
  const [pathDraft, setPathDraft] = useState("");
  /** The matrix pane's filter over repositories already in it. */
  const [trustedQuery, setTrustedQuery] = useState("");
  /** Why the last Mark seen did not save, or null. */
  const [seenError, setSeenError] = useState<string | null>(null);
  /** The last batch added, tagged "new" in the matrix so the rows can be found again. */
  const [recent, setRecent] = useState<ReadonlySet<string>>(() => new Set());
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const foremanList = heldList("foreman") ?? [];
  const workflowsList = heldList("workflows") ?? [];
  const inspectorList = heldList("inspector") ?? [];
  const shippingList = shipping.config?.repoAllowlist ?? [];
  const staged = ui.trustStaged;
  const yolo = shipping.config?.autoMerge ?? false;
  const checksArmed = checks.armed;

  // The stale-closure guard the panels use, five times over: every write does a server
  // round-trip while the configs poll every 4-5s underneath it, so a cell click must
  // extend whatever is in force when it lands, not what was on screen when it was clicked.
  const foremanRef = useRef(foremanList);
  foremanRef.current = foremanList;
  const workflowsRef = useRef(workflowsList);
  workflowsRef.current = workflowsList;
  const inspectorRef = useRef(inspectorList);
  inspectorRef.current = inspectorList;
  const shippingRef = useRef(shippingList);
  shippingRef.current = shippingList;
  const stagedRef = useRef(staged);
  stagedRef.current = staged;
  // Workflows' route is a PUT of the WHOLE config, not a patch like the other three, so a
  // write here has to spread a config object - and spreading the render-time one would post
  // a stale `liveEnabled`/`checksEnabled`/retention back over whatever a poll or another tab
  // changed in the meantime. Held as a ref for the same reason the lists are.
  const workflowConfigRef = useRef(workflows.config);
  workflowConfigRef.current = workflows.config;

  // With no trusted folders (always, while the preview is off) this is `trustRows` exactly.
  const matrix = trustMatrix({
    foreman: foremanList,
    workflows: workflowsList,
    inspector: inspectorList,
    shipping: shippingList,
    staged,
  }, folders);
  const rows = matrix.rows;
  const everyRow = allMatrixRows(matrix);
  /** When each arrival tagged new was first found, for its tag's tooltip. */
  const firstSeenAt = arrivalTimes(folders);
  /** Repositories tagged new, by path, so the add pane tags and orders them as the matrix does. */
  const arrivals = new Map(everyRow.filter((r) => r.isNew).map((r) => [stripTrailingSlash(r.repo), r]));
  const arrivalOf = (repo: string): TrustMatrixRow | undefined => arrivals.get(stripTrailingSlash(repo));
  /** New arrivals first, each part otherwise in its own order. */
  const arrivalsFirst = (list: readonly string[]): string[] =>
    [...list.filter((r) => arrivalOf(r)), ...list.filter((r) => !arrivalOf(r))];

  /**
   * Mark seen: mark every arrival the matrix is showing as seen - every row the filter keeps,
   * inside a collapsed folder or not - which clears every tag the chips count. Each arrival is
   * acknowledged by itself, so one the filter hides, or the pane is not showing at all, stays new.
   * The tags clear when the daemon's answer is drawn, through the same queue as the folder writes;
   * a refusal leaves them and says so, so an arrival is never cleared without being stored.
   */
  async function markArrivalsSeen(): Promise<void> {
    const arrivals = shownArrivals(visibleMatrixRows(shownFolders, shownRows), folders);
    if (arrivals.length === 0) return;
    setSeenError(null);
    // In batches the daemon accepts, in order through the folder-write queue; the first refusal
    // stops the rest, and whatever is still new stays tagged.
    const result = await markArrivalsSeenInBatches(arrivals, (batch) => trusted.write(() => markTrustedFolderArrivalsSeen(batch)));
    if (!result.ok) {
      const reason = /[.!?]$/.test(result.error.trim()) ? result.error.trim() : `${result.error.trim()}.`;
      setSeenError(`Couldn't mark the new repositories seen, so they are still tagged. ${reason} Try Mark seen again.`);
    }
  }
  // Read from the EFFECTIVE grants: YOLO on a repository whose folder grants GitHub Inspector
  // is not a blind spot.
  const blindSpots = mergeBlindSpots(everyRow, yolo);
  const localReview = inspector.config?.localReview === true;
  const columnTitle = (col: (typeof COLUMNS)[number]): string =>
    col.key === "merge" ? mergeGrantTitle(localReview) : col.title;
  const blindRepos = blindSpots.map((r) => r.repo);
  // The ‡ note names a folder once rather than every repository it covers: the repositories
  // listed by name are the ones whose own Workflows cell arms Commands.
  const checkGrants = checkExecutionGrants(everyRow.filter((r) => r.source.workflows === "own"), checksArmed);
  const checkRepos = checkGrants.map((r) => r.repo);
  // Confirmed readings only, like the repositories: while Workflows is unreachable the
  // unconfirmed ‡ note below speaks for every grant, folders included.
  const checkFolders = folderCheckExecutionGrants(matrix.folders, checksArmed && checks.confirmed);

  /** The trusted folder whose `col` grant reaches `repo`, for a dashed cell's tooltip. */
  const grantingFolder = (repo: string, col: GrantColumn): TrustedFolderView | undefined =>
    folders.find((f) => col !== "merge" && f.grants[col] && cwdAllowlisted(repo, [f.path]));

  /**
   * Send one trusted-folder write and take its answer as the folder view. A write answers with
   * the whole view, so the pane redraws from it at once; the allowlist hooks re-read on the
   * `settings_config_changed` the daemon sends. When the scan behind the answer could not run,
   * its coverage is unknown rather than empty, so it is read again.
   */
  async function writeFolder(
    origin: RevokeOrigin,
    send: () => Promise<TrustedFoldersResult<TrustedFolderWriteResult>>,
  ): Promise<boolean> {
    setFolderBusy(true);
    setFolderError(null);
    // Queued behind any folder write still in flight (a typed folder's, say), and adopted in
    // order; an answer whose scan could not run is drawn, then read again.
    const result = await trusted.write(send);
    setFolderBusy(false);
    if (!result.ok) {
      setFolderError({ origin, message: result.error });
      return false;
    }
    return true;
  }

  async function trustGroup(group: AddGroup): Promise<void> {
    setAddError(null);
    await writeFolder("group", () => trustFolder(group.root.resolved));
  }

  async function stopTrusting(path: string, keepRepositories: boolean): Promise<void> {
    const origin = revoking?.origin ?? "matrix";
    const ok = await writeFolder(origin, () => untrustFolder(path, { keepRepositories }));
    if (ok) {
      setRevoking(null);
      setExpanded((prev) => {
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
    }
  }

  function toggleExpanded(path: string): void {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  // "Unknown, not off" (D7): a null config is an unreachable daemon, which is not evidence
  // the grant is absent. Name which subsystems we cannot read rather than drawing their
  // columns as if empty were fact.
  const unknown = [
    !foreman.config && "Foreman",
    !workflows.config && "Workflows",
    !inspector.config && "GitHub Inspector",
    !shipping.config && "Shipping",
  ].filter((x): x is string => Boolean(x));

  /**
   * With trusted folders on, every change Trust makes to the Foreman, Workflows or GitHub
   * Inspector list goes to the daemon as additions and removals it applies to the lists as it
   * holds them, in one transaction (`POST /api/trust/grants`). Replacing a whole list with the
   * page's copy instead could drop an entry another tab or client saved since the page read it -
   * a folder's, whose loss would revoke its grant for every repository inside it - and no queue
   * in this page could stop that. The allowlist hooks re-read on the `settings_config_changed`
   * the daemon sends. With the preview off, the lists are written whole, as before.
   */
  async function changeGrants(changes: readonly { grant: TrustedFolderGrant; add?: string[]; remove?: string[] }[]) {
    // One at a time, each answer adopted before the next write is sent, so the lists drawn are
    // always the latest committed ones (`createWriteQueue`).
    return grantWrites.current(async () => {
      const result = await changeTrustGrants(changes.map((c) => ({ grant: c.grant, add: c.add ?? [], remove: c.remove ?? [] })));
      if (result.ok) {
        const over = grantConfigsRef.current;
        setAnsweredLists({ lists: result.lists, over: { foreman: over.foreman, workflows: over.workflows, inspector: over.inspector } });
      }
      return result;
    });
  }

  /** `changeGrants` for a cell, a row or the review fix: a refusal is shown under the matrix. */
  async function changeGrantsShown(changes: readonly { grant: TrustedFolderGrant; add?: string[]; remove?: string[] }[]): Promise<boolean> {
    const result = await changeGrants(changes);
    setGrantError(result.ok ? null : result.error);
    return result.ok;
  }

  async function grant(key: GrantColumn, repo: string, on: boolean): Promise<void> {
    // The decision - owning subsystem, full new list, staged prune - is a pure function so
    // it can be tested without a click; the refs feed it whatever is in force right now.
    const plan = grantPatch(key, repo, on, {
      foreman: foremanRef.current,
      workflows: workflowsRef.current,
      inspector: inspectorRef.current,
      shipping: shippingRef.current,
      staged: stagedRef.current,
    });
    let ok: boolean;
    if (foldersOn && plan.subsystem !== "shipping") {
      if (!configPresent[key]) return;
      ok = await changeGrantsShown([{ grant: plan.subsystem, ...(on ? { remove: [repo] } : { add: [repo] }) }]);
    } else if (plan.subsystem === "foreman") {
      if (!foreman.config) return;
      ok = await foreman.update({ repoAllowlist: plan.repoAllowlist });
    } else if (plan.subsystem === "workflows") {
      const config = workflowConfigRef.current;
      if (!config) return;
      ok = await workflows.update({ repoAllowlist: plan.repoAllowlist });
    } else if (plan.subsystem === "inspector") {
      if (!inspector.config) return;
      ok = await inspector.update({ repoAllowlist: plan.repoAllowlist });
    } else {
      if (!shipping.config) return;
      // A row stands for every spelling of its path once folders are on (`trustMatrix`), so a
      // revoke takes them all rather than leaving one granting unseen.
      const next = foldersOn && on ? shippingRef.current.filter((p) => !sameRepoPath(p, repo)) : plan.repoAllowlist;
      ok = await shipping.update({ repoAllowlist: next });
    }
    // Retire the staged entry ONLY after the grant write is confirmed: pruning it
    // eagerly would, on a rejected write, leave the repo in no allowlist AND no longer
    // staged - vanishing the row despite the operator's click. A failed grant keeps the
    // staged row, so the ungranted repo stays visible to try again.
    // With folders on, a row stands for every spelling of its path, so a first grant retires
    // every staged spelling of it, not only an exact one.
    const staged = foldersOn && !on
      ? (stagedRef.current.some((p) => sameRepoPath(p, repo)) ? stagedRef.current.filter((p) => !sameRepoPath(p, repo)) : null)
      : plan.trustStaged;
    if (ok && staged !== null) {
      void updateUiConfig({ trustStaged: staged });
    }
  }

  /** Revoke every grant the repository holds ITSELF. A trusted folder's grants stay: they are the folder's. */
  async function removeRow(row: TrustMatrixRow): Promise<void> {
    if (foldersOn) {
      // One change for all three lists: every removal lands, or none does and the pane says why.
      const owned = TRUSTED_FOLDER_GRANTS.filter((g) => row.source[g] === "own" && configPresent[g]);
      // Refused, the row is left exactly as it was - its YOLO merges and staged entry included -
      // so the daemon's "nothing was changed" holds and a retry starts from the same row.
      if (owned.length > 0 && !(await changeGrantsShown(owned.map((g) => ({ grant: g, remove: [row.repo] }))))) return;
    } else {
      if (row.source.foreman === "own" && foreman.config) {
        void foreman.update({ repoAllowlist: foremanRef.current.filter((p) => p !== row.repo) });
      }
      if (row.source.workflows === "own" && workflowConfigRef.current) {
        void workflows.update({
          repoAllowlist: workflowsRef.current.filter((p) => p !== row.repo),
        });
      }
      if (row.source.inspector === "own" && inspector.config) {
        void inspector.update({ repoAllowlist: inspectorRef.current.filter((p) => p !== row.repo) });
      }
    }
    if (row.source.merge === "own" && shipping.config) {
      if (foldersOn) {
        // Said plainly if it does not land, since the other grants already went.
        const merged = await shipping.update({ repoAllowlist: shippingRef.current.filter((p) => !sameRepoPath(p, row.repo)) });
        if (!merged) setGrantError("Removed the other grants, but YOLO merges could not be revoked. Click its cell to try again.");
      } else {
        void shipping.update({ repoAllowlist: shippingRef.current.filter((p) => p !== row.repo) });
      }
    }
    const stagedHere = foldersOn
      ? (p: string): boolean => sameRepoPath(p, row.repo)
      : (p: string): boolean => p === row.repo;
    if (stagedRef.current.some(stagedHere)) {
      void updateUiConfig({ trustStaged: stagedRef.current.filter((p) => !stagedHere(p)) });
    }
  }

  // The dagger's two fixes, applied in place - the operator is already on Trust, so there is
  // nowhere to navigate. Grant the review adds the trapped repos to the Inspector's list;
  // revoke the merge drops them from Shipping's. Either one resolves the blind spot.
  async function grantReview(): Promise<void> {
    if (!inspector.config) return;
    if (foldersOn) {
      if (blindRepos.length > 0) await changeGrantsShown([{ grant: "inspector", add: blindRepos }]);
      return;
    }
    const add = blindRepos.filter((r) => !inspectorRef.current.includes(r));
    if (add.length === 0) return;
    void inspector.update({ repoAllowlist: [...inspectorRef.current, ...add] });
  }

  function revokeMerge(): void {
    if (!shipping.config) return;
    void shipping.update({
      repoAllowlist: shippingRef.current.filter((p) => !blindRepos.includes(p)),
    });
  }

  /**
   * Disarm check execution everywhere, from the footnote that named it.
   *
   * The ONE fix offered, deliberately, though the double dagger has two. Revoking the
   * workflow grants would also silence Live delivery in those repos - a strictly larger
   * change than the operator asked for, applied to every flagged repo at once - so that
   * half stays a sentence pointing at the cells, which are right there and already know how
   * to revoke one repo at a time.
   */
  function disarmChecks(): void {
    const config = workflowConfigRef.current;
    if (!config) return;
    void workflows.update({ checksEnabled: false });
  }

  /**
   * Add every picked repository, plus a typed path, in one batch - each with the default
   * grants (`DEFAULT_ADD_GRANTS`), and YOLO merges left for a deliberate cell click.
   *
   * One write per owning allowlist rather than one per repository: each config route takes
   * the whole list, so writing them repo by repo would race every write against the last.
   */
  async function add(): Promise<void> {
    const typed = pathDraft.trim();
    const chosen = candidates.filter((r) => picked.has(r));
    if ((chosen.length === 0 && !typed) || adding || folderBusy || awaiting.length > 0) return;
    setAdding(true);
    setAddError(null);
    // Resolve + canonicalize server-side - picked repos as well as the typed path - so every
    // grant is written against the realpath the daemon gates on.
    const asked = typed ? [...chosen, typed] : chosen;
    const resolved = await Promise.all(asked.map((path) => resolveRepo(path)));
    // The folders changed while the paths resolved and no read against the new lists has
    // answered: planning now could grant a repository a folder covers, leaving it trusted after
    // the folder goes. Nothing is written; the picks and path stay for a retry.
    if (foldersOn && foldersUnknownRef.current) {
      setAdding(false);
      setAddError("Trusted folders changed while adding, so nothing was added. Add again once they have been read.");
      return;
    }
    // A typed path that is not a repository root is a folder to trust, with the preview on,
    // including a folder inside another repository's work tree: the daemon validates it,
    // indexes it when nothing indexed covers it, and answers with its own refusal sentence
    // otherwise. Everything else in the batch is a repository, as before.
    const typedIsFolder = foldersOn && typed !== "" && typedPathIsFolder(resolved[resolved.length - 1]!);
    const repoAsked = typedIsFolder ? asked.slice(0, -1) : asked;
    const repoResolved = typedIsFolder ? resolved.slice(0, -1) : resolved;
    // Duplicate-checked against the whole matrix - the allowlists AND the staged list - so a
    // repo already in it is never added twice, nor one a trusted folder already covers.
    const { roots, refused, errors } = planBatchAdd(repoAsked, repoResolved, new Set(currentRepos()), foldersRef.current);
    let stagingFailed = false;

    if (roots.length > 0) {
      let written: boolean[];
      if (foldersOn) {
        // One change for the three lists, applied by the daemon to the lists as it holds them
        // (`changeGrants`): all three grants land, or none does and the daemon's sentence says why.
        const result = await changeGrants(DEFAULT_ADD_GRANTS.map((grant) => ({ grant, add: roots })));
        if (!result.ok) errors.push(result.error);
        written = DEFAULT_ADD_GRANTS.map(() => result.ok);
      } else {
        const patch = addRepositoriesPatch(roots, {
          foreman: foremanRef.current,
          workflows: workflowsRef.current,
          inspector: inspectorRef.current,
          shipping: shippingRef.current,
          staged: stagedRef.current,
        });
        const workflowConfig = workflowConfigRef.current;
        written = await Promise.all([
          foreman.config ? foreman.update({ repoAllowlist: patch.foreman }) : false,
          workflowConfig
            ? workflows.update({ repoAllowlist: patch.workflows })
            : false,
          inspector.config ? inspector.update({ repoAllowlist: patch.inspector }) : false,
        ]);
      }
      const failed = ["Foreman", "Workflows", "GitHub Inspector"].filter((_, i) => !written[i]);
      if (failed.length === DEFAULT_ADD_GRANTS.length) {
        // Nothing landed, so the new repos sit in no allowlist. Stage them so the rows still
        // show, and their cells can be granted once the daemon answers again - and say so
        // plainly if even that write fails, because then there is no row to click.
        stagingFailed = !(await updateUiConfig({ trustStaged: [...stagedRef.current, ...roots] }));
      }
      const message = grantFailureMessage(failed, roots.length, stagingFailed);
      if (message) errors.push(message);
      if (!stagingFailed) setRecent(new Set(roots));
    }

    let folderRefused = false;
    if (typedIsFolder) {
      // Through the same queue as the switches and the remove button, so answers land in order.
      const result = await trusted.write(() => trustFolder(typed));
      if (!result.ok) {
        errors.push(result.error);
        folderRefused = true;
      }
    }

    // Keep only what was refused, so a failed pick or path can be corrected and retried. A
    // refused pick that is already in the matrix drops out of the list by itself. When the
    // whole add was lost, keep everything, so trying again is one click.
    const keep = (i: number): boolean => stagingFailed || refused.includes(i);
    setPicked(new Set(chosen.filter((_, i) => keep(i))));
    const typedKept = typedIsFolder ? folderRefused : keep(asked.length - 1);
    if (!typed || !typedKept) setPathDraft("");
    setAdding(false);
    setAddError(errors.length > 0 ? errors.join(" ") : null);
  }

  /** Every repository the matrix holds, in any allowlist or staged. */
  function currentRepos(): string[] {
    return [
      ...foremanRef.current,
      ...workflowsRef.current,
      ...inspectorRef.current,
      ...shippingRef.current,
      ...stagedRef.current,
    ];
  }

  /** Whether each column's owning daemon has answered, so a cell can disable rather than lie. */
  const configPresent: Record<GrantColumn, boolean> = {
    foreman: Boolean(foreman.config),
    workflows: Boolean(workflows.config),
    inspector: Boolean(inspector.config),
    merge: Boolean(shipping.config),
  };

  function cell(row: TrustMatrixRow, col: (typeof COLUMNS)[number]): React.JSX.Element {
    const source = row.source[col.key];
    // `on` is the EFFECTIVE grant (the repository's own entry or a trusted folder), which is
    // what the amber rules read; only the repository's own entry is a toggle.
    const on = row[col.key];
    const blind = yolo && row.merge && !row.inspector;
    // The merge cell that is trapped, and the empty inspector cell that would untrap it,
    // both go amber - the second is where the fix goes.
    const trapCell = (col.key === "merge" && blind) || (col.key === "inspector" && blind);
    const trappedPill = col.key === "merge" && blind;
    // Armed check execution. Only ever the workflows cell, and only when it is granted:
    // unlike the merge trap there is no second cell that would fix it, because the fix is
    // either this grant or a switch that lives on another page.
    const arms = col.key === "workflows" && on && checksArmed;
    // The marker the pill flies, or none. Kept as one expression so the two amber states
    // cannot both claim the same pill - they are on different columns, and this says so.
    const marker = trappedPill ? " †" : arms ? " ‡" : "";
    if (source === "folder") {
      const by = grantingFolder(row.repo, col.key)?.displayPath ?? "a trusted folder";
      return (
        <div key={col.key} className={`trust-c${arms ? " is-trap" : ""}`}>
          <Tooltip label={`Granted by ${by}. Stop trusting the folder to revoke it.`}>
            <span
              role="img"
              className={`settings-grant is-folder${arms ? " is-armed" : ""}`}
              aria-label={`${col.label} for ${row.repo}: granted by ${by}`}
            >
              <span className="settings-grant-dot" aria-hidden />
              {`folder${marker}`}
            </span>
          </Tooltip>
        </div>
      );
    }
    const own = source === "own";
    return (
      <div key={col.key} className={`trust-c${trapCell || arms ? " is-trap" : ""}`}>
        <Tooltip label={columnTitle(col)}>
          <button
            type="button"
            className={`settings-grant ${own ? "is-on" : "is-off"}${
              trappedPill ? " is-trapped" : ""
            }${arms ? " is-armed" : ""}`}
            disabled={!configPresent[col.key] || foldersUnknown}
            aria-pressed={own}
            aria-label={`${own ? "Revoke" : "Grant"}: ${col.label} for ${row.repo}`}
            onClick={() => void grant(col.key, row.repo, own)}
          >
            <span className="settings-grant-dot" aria-hidden />
            {own ? `allowed${marker}` : "grant"}
          </button>
        </Tooltip>
      </div>
    );
  }

  const present = [...foremanList, ...workflowsList, ...inspectorList, ...shippingList, ...staged];
  const candidates = candidateRepos(repos ?? [], present, folders);
  // The add pane's list, narrowed by its own search. Picks survive a search that hides them,
  // so the count and the button read from every candidate rather than only the shown ones.
  const shownCandidates = filterRepos(candidates, pickQuery);
  const pickedCount = candidates.filter((r) => picked.has(r)).length;
  const typedPath = pathDraft.trim() !== "";
  const addCount = pickedCount + (typedPath ? 1 : 0);
  // With the preview on, the add pane is grouped under each indexed directory that exists. Until
  // the index answers it is drawn flat, as before.
  const indexRoots = (repoIndex.view?.directories ?? []).flatMap((d) =>
    d.status === "ok" && d.resolved ? [{ path: d.path, resolved: d.resolved }] : []);
  const grouping = foldersOn && repoIndex.view
    ? addGroups(repos ?? [], indexRoots, candidates, folders)
    : null;
  const shownSet = new Set(shownCandidates);
  // Repositories a group lists without offering them: covered by a folder, or in the matrix already.
  const shownCovered = new Set(filterRepos(grouping?.groups.flatMap((g) => [...g.covered, ...g.inMatrix]) ?? [], pickQuery));
  const labels = new Map(
    repoOptionLabels([...shownCandidates, ...shownCovered]).map((label) => [label.repo, label]),
  );
  // The subsystems whose default grant an add would have to skip right now. An add waits for
  // every one of them to answer rather than writing what it can: a subsystem that has not
  // loaded yet is not one that refused, and adding before it does would quietly hand a new
  // repository two grants out of three - which is exactly what a quick add after opening the
  // page used to do.
  const awaiting = [
    !foreman.config && "Foreman",
    !workflows.config && "Workflows",
    !inspector.config && "GitHub Inspector",
    // An add checks what trusted folders already cover, which it cannot do before they are known.
    foldersUnknown && "Trusted folders",
  ].filter((x): x is string => Boolean(x));
  // The matrix pane's filter, by the same name-first rule as every repository picker. A folder
  // row stays while its own path or any repository nested under it matches, and a match inside
  // a collapsed folder opens it, so a filtered repository is never hidden behind a disclosure.
  const filtering = trustedQuery.trim() !== "";
  const keepRows = new Set(filterRepos(everyRow.map((r) => r.repo), trustedQuery));
  const shownRows = rows.filter((r) => keepRows.has(r.repo));
  const shownFolders = matrix.folders.flatMap((f) => {
    const nested = f.rows.filter((r) => keepRows.has(r.repo));
    const selfMatch = filterRepos([f.folder.path], trustedQuery).length > 0;
    if (filtering && !selfMatch && nested.length === 0) return [];
    // Open by the filter when a repository inside matches, unless closed while filtering.
    const forced = filtering && nested.length > 0 && !expanded.has(f.folder.path);
    return [{
      row: f,
      nested: filtering && !selfMatch ? nested : f.rows,
      forced,
      open: forced ? !filterClosed.has(f.folder.path) : expanded.has(f.folder.path),
    }];
  });
  const matrixCount = rows.length + matrix.folders.length;
  const revokingRow = revoking ? matrix.folders.find((f) => f.folder.path === revoking.path) ?? null : null;

  function togglePick(repo: string): void {
    setAddError(null);
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(repo)) next.delete(repo);
      else next.add(repo);
      return next;
    });
  }

  /** The add pane's **new** tag for a repository the matrix tags new, or nothing. */
  function arrivalTag(repo: string): React.JSX.Element | null {
    const row = arrivalOf(repo);
    return row ? <NewTag firstSeenAt={firstSeenAt.get(stripTrailingSlash(repo)) ?? null} /> : null;
  }

  /** One pickable repository in the add pane. */
  function pickItem(repo: string): React.JSX.Element {
    const on = picked.has(repo);
    const label = labels.get(repo);
    return (
      <li key={repo}>
        <Tooltip label={repo}>
          <label className={`trust-pick${on ? " is-picked" : ""}`}>
            <input
              type="checkbox"
              checked={on}
              aria-label={`Select ${repo}`}
              onChange={() => togglePick(repo)}
            />
            <span className="trust-pick-name">{label?.name ?? repo}</span>
            {arrivalTag(repo)}
            {label?.hint && <span className="trust-pick-hint">{label.hint}</span>}
          </label>
        </Tooltip>
      </li>
    );
  }

  /** One repository a trusted folder already covers: listed in its group, never pickable. */
  function coveredItem(repo: string): React.JSX.Element {
    const by = folders.find((f) => cwdAllowlisted(repo, [f.path]));
    return (
      <li key={repo}>
        <Tooltip label={`${repo} - trusted by ${by?.displayPath ?? "a trusted folder"}`}>
          <div className="trust-pick is-covered">
            <span className="trust-pick-name">{labels.get(repo)?.name ?? repo}</span>
            {arrivalTag(repo)}
            <span className="trust-pick-hint">trusted by folder</span>
          </div>
        </Tooltip>
      </li>
    );
  }

  /**
   * One repository that already has a matrix row of its own, under a folder that does not give
   * it every grant: listed so its group still counts it, never pickable. Its missing grants are
   * the cells on its row.
   */
  function inMatrixItem(repo: string): React.JSX.Element {
    return (
      <li key={repo}>
        <Tooltip label={`${repo} - already in the matrix; grant what it lacks from its row`}>
          <div className="trust-pick is-covered is-in-matrix">
            <span className="trust-pick-name">{labels.get(repo)?.name ?? repo}</span>
            {arrivalTag(repo)}
            <span className="trust-pick-hint">in the matrix</span>
          </div>
        </Tooltip>
      </li>
    );
  }

  function revokeConfirm(origin: RevokeOrigin): React.JSX.Element | null {
    if (!revokingRow || revoking?.origin !== origin) return null;
    return (
      <FolderRevokeConfirm
        folder={revokingRow.folder}
        rows={everyRow}
        folders={folders}
        busy={folderBusy || foldersUnknown}
        coverageUnknown={trusted.coverageUnknown}
        coverageMayBeOutdated={trusted.error !== null}
        onStop={() => void stopTrusting(revokingRow.folder.path, false)}
        onKeep={() => void stopTrusting(revokingRow.folder.path, true)}
        onCancel={() => {
          setRevoking(null);
          setFolderError(null);
        }}
      />
    );
  }

  /** One indexed directory's group: its switch, then its repositories. */
  function groupItem(group: AddGroup): React.JSX.Element | null {
    // New arrivals lead each part of the group, so a clone is the first thing read under its folder.
    const groupCandidates = arrivalsFirst(group.candidates.filter((r) => shownSet.has(r)));
    const groupCovered = arrivalsFirst(group.covered.filter((r) => shownCovered.has(r)));
    const groupInMatrix = arrivalsFirst(group.inMatrix.filter((r) => shownCovered.has(r)));
    if (pickQuery.trim() && groupCandidates.length + groupCovered.length + groupInMatrix.length === 0) return null;
    const { on } = group;
    // The directory's own entry is what switching off removes: only when it alone is the full
    // grant. An entry that holds only some grants reads off, and switching on completes it.
    const selfFull = on && group.coveredBy === null && group.folder !== null;
    const total = group.candidates.length + group.covered.length + group.inMatrix.length;
    const label = `Trust every repository in ${group.root.path}`;
    const partly = group.folder !== null && !on
      ? TRUSTED_FOLDER_GRANTS.filter((g) => group.folder!.grants[g]).map((g) => FOLDER_GRANT_NAMES[g])
      : null;
    const tip = group.coveredBy
      ? `Already trusted by ${group.coveredBy.displayPath}, which holds this folder.`
      : selfFull
        ? `Stop trusting ${group.folder!.displayPath}`
        : partly
          ? `${group.folder!.displayPath} grants only ${partly.join(" and ")}. Switch on to give every repository in it Foreman, Workflows and GitHub Inspector.`
          : `${label}, at any depth, with Foreman, Workflows and GitHub Inspector. YOLO merges stay per repository.`;
    return (
      <li key={group.root.resolved} className="trust-group">
        <div className={`trust-group-head${on ? " is-trusted" : ""}`}>
          <FolderGlyph />
          <Tooltip label={group.root.resolved}>
            <span className="trust-group-path">{group.root.path}</span>
          </Tooltip>
          <span className="trust-group-count">{total}</span>
          <Tooltip label={tip}>
            <button
              type="button"
              role="switch"
              className="trust-folder-switch"
              aria-checked={on}
              aria-label={label}
              disabled={folderBusy || adding || foldersUnknown || group.coveredBy !== null}
              onClick={() => {
                setFolderError(null);
                if (selfFull) setRevoking({ path: group.folder!.path, origin: "group" });
                else void trustGroup(group);
              }}
            >
              <span className="trust-folder-knob" aria-hidden />
            </button>
          </Tooltip>
        </div>
        {group.folder && revoking?.path === group.folder.path && revokeConfirm("group")}
        {groupCandidates.length + groupCovered.length + groupInMatrix.length > 0 && (
          <ul className="trust-group-list" aria-label={`Repositories in ${group.root.path}`}>
            {groupCandidates.map(pickItem)}
            {groupCovered.map(coveredItem)}
            {groupInMatrix.map(inMatrixItem)}
          </ul>
        )}
      </li>
    );
  }

  /** One repository row of the matrix, top-level or nested under its folder. */
  function repoRow(row: TrustMatrixRow, nested: boolean): React.JSX.Element {
    const ownsSomething = Object.values(row.source).includes("own") || staged.includes(row.repo);
    const by = row.folder ? folders.find((f) => f.path === row.folder)?.displayPath : undefined;
    return (
      <Fragment key={row.repo}>
        <div className={`trust-c trust-repo${nested ? " is-nested" : ""}`}>
          <RepositoryName path={row.repo} className="trust-repo-path" />
          {row.isNew
            ? <NewTag firstSeenAt={firstSeenAt.get(stripTrailingSlash(row.repo)) ?? null} />
            : recent.has(row.repo) && <NewTag firstSeenAt={null} />}
        </div>
        {COLUMNS.map((c) => cell(row, c))}
        <div className="trust-c trust-remove-c">
          {(!nested || ownsSomething) && (
            <Tooltip
              label={by
                ? `Remove ${row.repo}'s own grants - it stays trusted by ${by}`
                : `Remove ${row.repo} - revokes every grant it holds`}
            >
              <button
                type="button"
                className="trust-remove"
                aria-label={`Remove every grant for ${row.repo}`}
                disabled={foldersUnknown}
                onClick={() => void removeRow(row)}
              >
                <Icon icon={X} size="sm" />
              </button>
            </Tooltip>
          )}
        </div>
      </Fragment>
    );
  }

  const addLabel = adding
    ? "Adding…"
    : !foldersOn
      ? addCount === 0
        ? "Add repositories"
        : `Add ${noun(addCount)}`
      : pickedCount === 0
        ? typedPath ? "Add path" : "Add repositories"
        : `Add ${noun(pickedCount)}${typedPath ? " and path" : ""}`;

  return (
    <section className="settings-section trust-section">
      <SessionSettingsAccessToggle />
      <p className="settings-hint">
        Every grant that lets Mission Control act outside this app, in one table. Each column
        is its subsystem's own allowlist - clicking a cell writes there, and the Foreman,
        Workflows, GitHub Inspector and Shipping panels keep working against the same lists.
        Worktrees of a trusted repo count too, wherever they live on disk.
      </p>
      {foldersOn && (
        <p className="settings-hint trust-folders-hint">
          Trusting a folder gives every repository inside it, at any depth, Foreman, Workflows
          and GitHub Inspector. YOLO merges stay per repository. Not the same as Trust
          repositories Claude Code starts in.
        </p>
      )}

      {unknown.length > 0 && (
        <p className="settings-warn trust-unknown">
          Can't reach the daemon for {unknown.join(", ")}, so those grants are unknown, not
          off. The cells below are showing what was last cached, not current state.
        </p>
      )}
      {trusted.error && (
        <p className="settings-warn trust-unknown">
          {foldersUnknown
            ? `Can't read the trusted folders (${trusted.error}), so a folder entry cannot be told from a repository. Grant controls are paused until they can be read, so no folder is edited as if it were one repository.`
            : `Can't read the trusted folders (${trusted.error}). Folder rows show what was last read, not current state.`}
        </p>
      )}

      <div className="trust-split">
        <div
          className="trust-pane trust-add"
          data-anchor="trust/add"
          ref={addTourRef}
          role="group"
          aria-labelledby="trust-add-title"
        >
          <div className="settings-pane-head">
            <div className="settings-pane-title-row">
              <h3 className="settings-pane-title" id="trust-add-title">
                Add repositories
              </h3>
              <span className="settings-pane-count">{candidates.length} available</span>
            </div>
            <input
              type="search"
              className="settings-search"
              placeholder="Search repositories…"
              aria-label="Search repositories to add"
              value={pickQuery}
              onChange={(e) => setPickQuery(e.target.value)}
            />
            <div className="trust-pick-actions">
              <Tooltip label="Tick every repository the search is showing">
                <button
                  type="button"
                  className="btn"
                  disabled={shownCandidates.length === 0}
                  onClick={() => setPicked((prev) => new Set([...prev, ...shownCandidates]))}
                >
                  Select all shown
                </button>
              </Tooltip>
              <Tooltip label="Untick every picked repository, including ones the search hides">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={pickedCount === 0}
                  onClick={() => setPicked(new Set())}
                >
                  Clear
                </button>
              </Tooltip>
              <span className="settings-pane-count trust-picked-count">{pickedCount} selected</span>
            </div>
          </div>

          {/* One list either way, so the checkboxes stay inside "Repositories to add". With the
              preview on it holds one group per indexed directory, then any repository outside
              every indexed directory, flat as before. */}
          <ul
            className="trust-pick-list"
            aria-label="Repositories to add"
            data-anchor={foldersOn ? "trust/folders" : undefined}
          >
            {grouping ? (
              <>
                {grouping.groups.map(groupItem)}
                {grouping.ungrouped.filter((r) => shownSet.has(r)).map(pickItem)}
              </>
            ) : (
              shownCandidates.map(pickItem)
            )}
          </ul>
          {shownCandidates.length === 0 && (
            <p className="settings-hint trust-pick-empty">
              {repos === null
                ? "Looking for repositories…"
                : repos.length === 0
                  ? "No repositories found in your workspace. Type a path below to add one."
                  : candidates.length === 0
                    ? "Every repository in your workspace is already trusted. Type a path below to add another."
                    : "No repositories match that search."}
            </p>
          )}

          <div className="trust-pane-foot">
            <input
              className="trust-path"
              placeholder={foldersOn ? "or type a repository or folder path…" : "or type a path…"}
              aria-label={foldersOn ? "Repository or folder path" : "Repository path"}
              value={pathDraft}
              onChange={(e) => {
                setPathDraft(e.target.value);
                setAddError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void add();
              }}
            />
            <p className="trust-defaults">
              <span>New repositories get</span>
              {COLUMNS.map((c) => {
                const on = (DEFAULT_ADD_GRANTS as readonly GrantColumn[]).includes(c.key);
                return (
                  <span
                    key={c.key}
                    className={`settings-grant trust-default ${on ? "is-on" : "is-off"}`}
                  >
                    <span className="settings-grant-dot" aria-hidden />
                    {on ? c.short : `${c.short} off`}
                  </span>
                );
              })}
            </p>
            <Tooltip
              label={foldersOn
                ? "Add the picked repositories, each with Foreman, Workflows and GitHub Inspector granted. A typed folder path trusts the whole folder and indexes it."
                : "Add the picked repositories and the typed path, each with Foreman, Workflows and GitHub Inspector granted"}
            >
              <button
                type="button"
                className="btn btn-primary trust-add-btn"
                disabled={addCount === 0 || adding || folderBusy || awaiting.length > 0}
                onClick={() => void add()}
              >
                {addLabel}
              </button>
            </Tooltip>
            {awaiting.length > 0 && (
              <p className="settings-hint trust-add-waiting">
                Waiting for {awaiting.join(", ")} to answer before adding, so a new repository
                gets every default grant.
              </p>
            )}
            {addError && <p className="settings-error trust-add-error">{addError}</p>}
            {folderError?.origin === "group" && (
              <p className="settings-error trust-add-error">{folderError.message}</p>
            )}
          </div>
        </div>

        <div className="trust-pane trust-matrix" data-anchor="trust/matrix" ref={matrixTourRef}>
          <div className="settings-pane-head trust-matrix-head">
            <h3 className="settings-pane-title">Trusted</h3>
            <span className="settings-pane-count">{matrixCount}</span>
            <input
              type="search"
              className="settings-search"
              placeholder="Filter trusted…"
              aria-label="Filter trusted repositories"
              value={trustedQuery}
              onChange={(e) => {
                setTrustedQuery(e.target.value);
                setFilterClosed(new Set());
              }}
            />
          </div>
          <div className="trust-grid" role="table" aria-label="Repository trust grants">
            <div className="trust-h trust-h-repo">Repository</div>
            {COLUMNS.map((c) => (
              <Tooltip key={c.key} label={`${c.label}: ${columnTitle(c)}`}>
                <div className="trust-h">{c.short}</div>
              </Tooltip>
            ))}
            <div className="trust-h" aria-hidden />
            {shownFolders.map(({ row, nested, open, forced }) => (
              <FolderMatrixRow
                key={row.folder.path}
                row={row}
                nested={nested}
                open={open}
                busy={folderBusy || foldersUnknown}
                checksArmed={checksArmed}
                localReview={localReview}
                onToggle={() => {
                  if (!forced) {
                    toggleExpanded(row.folder.path);
                    return;
                  }
                  setFilterClosed((prev) => {
                    const next = new Set(prev);
                    if (next.has(row.folder.path)) next.delete(row.folder.path);
                    else next.add(row.folder.path);
                    return next;
                  });
                }}
                onRemove={() => {
                  setFolderError(null);
                  setRevoking({ path: row.folder.path, origin: "matrix" });
                }}
                renderNested={(r) => repoRow(r, true)}
                listedDeeper={everyRow.filter((r) => r.folder !== row.folder.path && cwdAllowlisted(r.repo, [row.folder.path])).length}
                coverageUnknown={trusted.coverageUnknown}
                onMarkSeen={() => void markArrivalsSeen()}
              />
            ))}
            {shownRows.map((row) => repoRow(row, false))}
          </div>
          {revokeConfirm("matrix")}
          {grantError && <p className="settings-error trust-folder-error">{grantError}</p>}
          {seenError && <p className="settings-error trust-folder-error" role="alert">{seenError}</p>}
          {folderError?.origin === "matrix" && (
            <p className="settings-error trust-folder-error">{folderError.message}</p>
          )}
          {matrixCount === 0 ? (
            <p className="settings-hint trust-empty">
              No repositories yet. Pick some on the left and add them.
            </p>
          ) : (
            shownRows.length === 0 && shownFolders.length === 0 && (
              <p className="settings-hint trust-empty">No trusted repositories match that filter.</p>
            )
          )}
        </div>
      </div>

      {blindSpots.length > 0 && (
        <p className="settings-warn trust-trap-note">
          † YOLO may merge in <WarningRepositoryList repos={blindRepos} />, but GitHub Inspector
          may not review there
          - so no pull request will ever qualify.{" "}
          <Tooltip label="Add these repos to GitHub Inspector's allowlist">
            <button type="button" className="settings-link" disabled={foldersUnknown} onClick={() => void grantReview()}>
              Grant the review
            </button>
          </Tooltip>
          , or{" "}
          <Tooltip label="Remove these repos from the merge allowlist">
            <button type="button" className="settings-link" disabled={foldersUnknown} onClick={revokeMerge}>
              revoke the merge
            </button>
          </Tooltip>
          .
        </p>
      )}

      {(checkGrants.length > 0 || checkFolders.length > 0) && (
        <p className="settings-warn trust-arm-note">
          ‡ Workflow Commands are on, so a workflow may run <strong>branch-authored code</strong>{" "}
          in {checkRepos.length > 0 && <WarningRepositoryList repos={checkRepos} />}
          {checkRepos.length > 0 && checkFolders.length > 0 && " and "}
          {checkFolders.length > 0 && (
            <>every repository in {checkFolders.map((f) => f.displayPath).join(", ")}</>
          )}{" "}
          with this daemon's filesystem
          authority. It is not a
          sandbox.{" "}
          <Tooltip label="Switch off workflow Commands everywhere">
            <button type="button" className="settings-link" onClick={disarmChecks}>
              Turn Commands off
            </button>
          </Tooltip>
          , or revoke a repo's Workflows cell in the matrix
          {checkFolders.length > 0 && " or stop trusting its folder"} - which also stops Live
          delivery there.
        </p>
      )}


      {/* The same warning, for the window where the daemon has stopped answering.
          `checkGrants` is empty here whatever the arming says - the rows come from the
          Workflows allowlist, and an unreadable config contributes none - so the confirmed
          note above cannot cover this case, and letting it fall through to nothing is the
          exact self-retiring warning this reading exists to prevent. It names no repository
          because it genuinely does not know which; what it will not do is go quiet. */}
      {checks.armed && !checks.confirmed && (
        <p className="settings-warn trust-arm-note trust-arm-unconfirmed">
          ‡ Workflow Commands were <strong>on</strong> at the last reading, so a workflow may be
          able to run <strong>branch-authored code</strong> with this daemon's filesystem
          authority. Which repositories cannot be listed while Workflows is unreachable, and
          nothing here has been disarmed - only rendered unverifiable.
        </p>
      )}
    </section>
  );
}

/**
 * The grant-count summary the three grant-consuming panels show where their repo editor used
 * to be, plus the deep-link into Trust. Colocated here because "how many repos hold this grant,
 * and where do you change it" is the matrix's vocabulary, not each panel's.
 */
export function TrustGrantSummary({
  configured,
  count,
  subject,
  onNavigate,
}: {
  /** Whether the daemon has answered. False renders "unknown", never "0 repositories". */
  configured: boolean;
  count: number;
  /**
   * The clause the count is the object of, e.g. "Foreman may send live in". Phrased this
   * way so the count reads correctly at one ("...in 1 repository") as well as many, which a
   * verb-after-the-count phrasing ("1 repository grant...") cannot.
   */
  subject: string;
  onNavigate: SettingsNavigate;
}): React.JSX.Element {
  return (
    <p className="settings-hint trust-summary">
      {!configured
        ? "Unknown - the daemon hasn't said which repos are trusted. "
        : count === 0
          ? `${subject} no repositories yet. `
          : `${subject} ${count} ${count === 1 ? "repository" : "repositories"}. `}
      Grants live in one place now -{" "}
      <Tooltip label="Open the Trust matrix to change these grants">
        <button
          type="button"
          className="settings-link"
          onClick={() => onNavigate("trust", "trust/matrix")}
        >
          Manage in Trust
        </button>
      </Tooltip>
      .
    </p>
  );
}
