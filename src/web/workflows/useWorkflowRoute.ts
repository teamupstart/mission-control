import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_SETTINGS_CATEGORY,
  RETIRED_SETTINGS_CATEGORIES,
  isSettingsCategory,
  settingsCategoryInBuild,
  type SettingsCategoryId,
} from "../lib/settings-registry.ts";
import {
  WORKFLOW_CHECK_SLOTS,
  WORKFLOW_ENGINES,
  WORKFLOW_RUN_STATUSES,
  type WorkflowEngine,
  type WorkflowRunStatus,
} from "@shared/workflow.ts";
import {
  ARCHIVE_INDEX_STATUSES,
  ARCHIVE_KINDS,
  parseArchiveKey,
  type ArchiveIndexStatus,
  type ArchiveKind,
} from "@shared/archives.ts";
import { pipelineRepoKey, type PipelineProviderId } from "@shared/pipeline.ts";
import { isKnownUnlockKey } from "@shared/achievements.ts";
import { openTargetHash } from "@shared/home-dispatch-open.ts";
import { costViewParams, parseCostView, type CostView } from "../lib/cost-view.ts";

// The one mission router, despite the name it was born with: every full-screen page the
// dashboard has - fleet, Library, Runs, Ensembles, Settings - is a variant of `MissionRoute`
// here, and `App.tsx` renders whichever one the hash names. A second router would be a second
// answer to "which page is showing", and the dirty-draft gate below only guards one of them.
//
// The Workflows page is GONE. It spent one release as a two-tab holding pen for the execution
// surfaces while the Library took the authoring ones, and both of its tabs are now top-level
// pages hung off the Line. Every `#/workflows/*` spelling still parses - permanently, see
// `parseMissionRoute` - but none of them parses into a `workflows` route, because there is no
// longer such a page to parse into.

/**
 * The Library's six shelves, in the order they are read on the page.
 *
 * Their strings are hash segments, so their names stay stable for saved bookmarks. Reading
 * order is deliberately separate from that URL contract and may change when the Library's
 * organization needs to become clearer.
 */
export const LIBRARY_SHELVES = [
  "missions",
  "workflows",
  "commands",
  "personas",
  "actions",
  "ensembles",
] as const;
export type LibraryShelf = (typeof LIBRARY_SHELVES)[number];

/**
 * The four shelves whose assets are AUTHORED one level deeper, and so the only ones that can
 * appear in a route.
 *
 * Ensembles shelves launchers rather than assets (its cards open Dispatch) and Missions ·
 * Sources links out to surfaces that already own their state, so neither has anything to
 * deep-link into. Typing the route field this narrowly is what stops `#/library/ensembles`
 * from becoming a page that has to be invented later to answer a link.
 */
export const LIBRARY_SURFACES = ["workflows", "personas", "actions", "commands"] as const;
export type LibrarySurface = (typeof LIBRARY_SURFACES)[number];

export function isLibrarySurface(value: string): value is LibrarySurface {
  return (LIBRARY_SURFACES as readonly string[]).includes(value);
}

/**
 * The panes of one run's record, in tab order.
 *
 * `worklist` is first and is the default, and both facts are contracts rather than
 * arrangement: it is the primary object on the page, and it is the pane the initial-selection
 * order below falls back to when nothing else claims the reader.
 *
 * The rest are in bar order rather than in the order they were built, because that is what
 * this list claims to be and the initial-selection order reads "the first blocking pane in TAB
 * ORDER" off the bar itself. Order is arrangement; the STRINGS are the contract. They reach the
 * address bar as `?pane=`, so a durable spelling is what keeps a kept link meaning what it
 * meant, and inserting `evidence` between `deliveries` and `intent` leaves every existing link
 * pointing at the same pane it always did. A value this build does not know takes the default
 * rather than being carried into the hash - the same rule an unknown run status and an unknown
 * Command slot already take, and for the same reason: a parameter naming a surface that does
 * not exist is a link to nowhere.
 *
 * `completion` is the first id here that names a CONDITIONAL pane: a run with no Inspector gate
 * and no Foreman completion claim does not offer it. Being in this list is what makes the
 * spelling durable, not what makes the tab exist - the container decides that, and a link
 * naming it against a run that has neither is ignored for selection and falls through to the
 * blocking-or-worklist order rather than selecting a tab that is not in the bar.
 */
export const RUN_RECORD_PANES = [
  "worklist",
  "deliveries",
  "evidence",
  "intent",
  "completion",
] as const;
export type RunRecordPane = (typeof RUN_RECORD_PANES)[number];

export function isRunRecordPane(value: string): value is RunRecordPane {
  return (RUN_RECORD_PANES as readonly string[]).includes(value);
}

/**
 * The one surface whose asset ids are a CLOSED set that ships with the build.
 *
 * Every other Library surface deep-links to a row an operator created, so its id is opaque
 * here and the surface resolves it. Commands has fixed slots and no way to make a
 * fifth, so an id that is not one of them names nothing that could ever exist - it takes the
 * surface's default rather than being carried into the address bar as a link to nowhere. The
 * same rule makes `/new` inexpressible: there is no blank Command to draft.
 */
function isFixedLibraryAsset(shelf: LibrarySurface, assetId: string): boolean {
  return shelf !== "commands" || (WORKFLOW_CHECK_SLOTS as readonly string[]).includes(assetId);
}

/**
 * The path segment that means "open a blank draft here" rather than an asset id.
 *
 * Reserved, so no asset whose id is literally `new` can be deep-linked - ids are UUIDs or
 * `builtin:`-prefixed, so nothing real collides.
 */
export const LIBRARY_NEW_SEGMENT = "new";

export interface WorkflowRunFilters {
  status?: WorkflowRunStatus;
  workflowId?: string;
  session?: string;
  /** Only the runs of one workflow engine. */
  engine?: WorkflowEngine;
}

/**
 * One pipeline run, as an address rather than as an id.
 *
 * There is no Mission Control id to link to: a pipeline run is the engine's own feature,
 * keyed `(provider, repoRoot, slug)`, and the projection it comes from is rebuildable from
 * that engine's files at any moment - so an id of ours would be the one field a rebuild
 * could not reproduce. `repoKey` is `pipelineRepoKey(provider, repoRoot)`, which carries the
 * provider with the path in one path segment. Both halves of the pair, because a second
 * provider observing the same checkout would otherwise share one link with the first.
 *
 * The pair is the WHOLE address, and nothing here validates it: whether a run exists is a
 * question for the projection, and a link to a run that has been torn down should land on
 * the Pipelines tab saying so rather than on the fleet.
 */
export interface PipelineRunAddress {
  repoKey: string;
  slug: string;
}

/**
 * The Scouts page's bounded search, as the address bar carries it.
 *
 * These are the SAME names `ScoutSearchQuerySchema` validates on the way into
 * `GET /api/scouts`, `status` included. The approved plan wrote that one filter as `state`
 * in both its route sketch and its route table, but phase 1 shipped `status`, and one
 * spelling in the hash with another on the wire would mean a translation step in the page
 * whose only job is to keep two names for one filter agreeing forever.
 *
 * `cursor` and `limit` are deliberately NOT here: a cursor continues the current result
 * window rather than naming a destination, so it must not survive a copied link - pasting
 * page three of a search into a fresh tab would otherwise open on a window with no first
 * page above it.
 */
export interface ScoutFilters {
  session?: string;
  kind?: ArchiveKind;
  /** Literal substring search, server-side, over every indexed segment. */
  q?: string;
  producer?: string;
  repo?: string;
  agent?: string;
  status?: ArchiveIndexStatus;
  /** Epoch ms, inclusive, bounding the archive's sort time. */
  from?: number;
  to?: number;
}

/** Reads one epoch-ms bound, or undefined when it is not a value the API would accept. */
function scoutBound(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw);
  // Matches the server's `z.coerce.number().int().nonnegative()`. A bound the route accepts
  // but the route's own API would refuse is a link that lands on a 400 instead of a page.
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
export type MissionRoute =
  | {
      page: "fleet";
      /** Active Work stream filter for this window: `"default"` or a `ws_...` id. Absent is All streams. */
      stream?: string;
      /** A session to select on arrival (`mctl open`); consumed once, then the address is plain `#/fleet`. */
      session?: string;
      /** A task whose editor opens over the fleet on arrival (`mctl open`); consumed the same way. */
      task?: string;
    }
  | { page: "voice-card"; placement: "pill" | "popover" }
  /** Voice practice: the hands-on voice tour, run by its own page rather than spotlight stops. */
  | { page: "voice-practice" }
  | {
      page: "library";
      /** Absent on the shelves index; present when an authoring surface is mounted. */
      shelf?: LibrarySurface;
      /** The asset that surface has open. Never set together with `creating`. */
      assetId?: string;
      /** Open the surface on a new draft instead of an existing asset. */
      creating?: true;
    }
  | {
      /**
       * The Runs page: the rail and its reader, the Line's Review stage one click deeper.
       *
       * One page with two surfaces behind a kind tab, rather than two pages, because that
       * is what they are to an operator: both answer "what is executing", and a second
       * top-level destination for the second engine would put the answer in two places.
       * Workflow runs are Mission Control's own execution and keep the bare spellings;
       * `kind: "pipelines"` addresses the surface that watches an external engine.
       */
      page: "runs";
      /** Which surface is showing. Absent is the workflow rail - every link kept from before. */
      kind?: "pipelines";
      /** The open workflow run. Meaningless on the pipelines surface, which has no run ids. */
      runId?: string;
      /** The open pipeline run. Implies the pipelines surface, and never set with `runId`. */
      pipelineRun?: PipelineRunAddress;
      /**
       * Which pane of the open run's record is showing.
       *
       * Only ever set together with `runId`: a pane names a region of ONE run's record, so
       * on the bare rail there is nothing for it to name. Absent means "let the run decide",
       * which is not the same as `worklist` - a run whose blocking state is not in the
       * worklist opens on the pane holding it, and an explicit `worklist` overrules that.
       */
      pane?: RunRecordPane;
      filters?: WorkflowRunFilters;
    }
  | {
      /** Ensemble runs: the list and the full decision dossier. */
      page: "ensembles";
      /** The selected Ensemble run, mirroring `runId` for `runs`. */
      ensembleId?: string;
    }
  | {
      /**
       * The Ship log: the Inspector's adoption ledger read as a cross-repo record of what
       * the fleet landed.
       *
       * Stateless, and deliberately so. Its range and its repository filter are both
       * answers to "what am I looking at right now" rather than to "where am I", and
       * neither survives a reload in the address bar - the same call `runs` made the other
       * way for its status filter, which IS in the hash because notifications and the
       * Line link INTO a filtered run list. Nothing links into a filtered ship log.
       */
      page: "shipped";
    }
  | {
      /**
       * The scout archive: a searchable history of what the fleet investigated, read long
       * after the agent, task, transcript and worktree that produced it are gone.
       *
       * Its filters ARE in the hash, unlike the Ship log's, because this page's whole job
       * is recovering one old answer and handing the link to someone else. Nothing about
       * a task or session appears here - a bundle outlives both, so joining a route to
       * either would make a permanent record addressable only while a transient one lives.
       */
      page: "scouts";
      /** The selected archive, as its portable `<producerId>~<archiveId>` key. */
      archiveKey?: string;
      filters?: ScoutFilters;
    }
  | {
      page: "settings";
      category: SettingsCategoryId;
      /**
       * One setting to scroll to and flash, `#/settings/<category>?anchor=<id>`. Copilot's
       * `copilot_show` and its `#/` links use it; the page takes it once and the app drops it
       * from the address, so a reload does not flash the setting again. Kept only when the anchor
       * belongs to the category (`<category>/<name>`).
       */
      anchor?: string;
      /**
       * What Settings > Cost shows, `#/settings/cost?period=90d&model=<id>`, so a view of the cost
       * dashboard can be linked. Kept whatever its `cost-dashboard` flag says, because the flags are
       * not known until the first snapshot. Absent for the default view.
       */
      cost?: CostView;
    }
  | {
      /**
       * The Achievements page, the Career track. Reached from the ✦ title-bar glyph, the palette,
       * Settings > Achievements and every celebration's View link, which names the item
       * (`#/achievements?item=line-by-line`) so the page scrolls to it and it glows once.
       *
       * Parsed whatever the `achievements` flag says, like a flagged settings category: the flags
       * are not known until the first snapshot, so App withholds the page, live, while the flag
       * is off rather than the parser forgetting a link someone kept.
       */
      page: "achievements";
      /** An unlock key the catalogue defines: a one-off's id or a ladder tier's `<ladder>:<tier>`. */
      item?: string;
    }
  | {
      /**
       * Resident profiles: the rail of profiles and the editor beside it. A route rather than
       * a top-bar segment - it is reached from Dispatch's Resident mode, the ⌘K palette and its
       * shortcut, so the title bar keeps its four pages.
       */
      page: "residents";
      skillSources?: true;
      /** The custom MCP servers panel. */
      mcpServers?: true;
      /** The profile the editor has open. Absent shows the rail with nothing selected. */
      profileId?: string;
      /** A new profile is being authored. Never set together with `profileId`. */
      creating?: true;
    }
  | {
      /**
       * Work streams management page (View 14 Option D): single scrolling view with Default
       * summary, paged Open streams, and collapsible Completed history. Reached from the Fleet
       * left rail, filtered Board strip, invalid-filter notice, and command palette; not a
       * top-bar page segment.
       */
      page: "work-streams";
      /** Scroll to and expand the Completed section on arrival (`View in Completed` link). */
      section?: "completed";
    }
  | {
      /**
       * Pages the operator's plugins add. Parsed whatever the `plugins` flag says, like
       * `achievements`, and withheld by App while it is off. A plugin that is gone or off keeps
       * its address, so the page can say why it is not showing.
       */
      page: "plugins";
      /** Absent lists every plugin page. Always set together with `screen`. */
      pluginId?: string;
      screen?: string;
    };

/**
 * The route a direct page shortcut navigates to, or `null` when it must stand down.
 *
 * Fleet, Library, Runs and Scouts each own a chord. None doubles as a toggle, so the key means
 * the same destination from every page. The common guards stay pure and shared with App's
 * global keydown handler: a letter types, renames, or leaves an overlay in control instead of
 * navigating behind it.
 *
 * Scouts navigates to the BARE page, dropping any filters the operator last had. A shortcut
 * is "take me to that page", and a chord that reopened someone's stale search would be the
 * one page whose key does not mean the same thing twice.
 */
export function pageShortcutRoute(state: {
  /** The page whose resolved shortcut matched, or null when no page chord matched. */
  target: "fleet" | "library" | "runs" | "scouts" | null;
  typing: boolean;
  renaming: boolean;
  overlayOpen: boolean;
}): MissionRoute | null {
  if (!state.target || state.typing || state.renaming || state.overlayOpen) return null;
  return { page: state.target };
}

/** The cost dashboard's view, or nothing when the address asks for the default one. */
function costViewOf(params: URLSearchParams): { cost?: CostView } {
  const cost = parseCostView(params);
  return costViewParams(cost) ? { cost } : {};
}

/**
 * One path segment as a plain string, or null when no decoder can read it.
 *
 * `decodeURIComponent` THROWS a `URIError` on a lone or truncated escape - `#/settings/%`,
 * `#/workflows/runs/%E0%A4%A` - and every caller of `parseMissionRoute` is somewhere a
 * throw cannot be caught usefully: a `useState` initializer, and a `hashchange` listener.
 * An unreadable segment is the same thing as an unknown one, so it takes the same
 * already-tested fallback rather than leaving the app on no route at all, for a link
 * anyone can paste.
 */
function segment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function parseMissionRoute(hash: string): MissionRoute {
  const withoutHash = hash.replace(/^#/, "");
  const [rawPath, rawQuery = ""] = withoutHash.split("?", 2);
  const path = rawPath!.replace(/\/+$/, "");
  const params = new URLSearchParams(rawQuery);
  // Query parameters belong to the route that declares them - three to `runs` here, seven to
  // `scouts` in its own branch below - and every other one is dropped. A `MissionRoute` is a
  // typed value rather than a URL: it is serialized back out of its own fields by
  // `missionRouteHash`, so a parameter with no field to land in cannot survive the round trip
  // and never has - `#/runs?source=x` loses it exactly as `#/workflows/runs?source=x` does.
  // That is worth saying here because the legacy redirects make it look like a property of
  // REDIRECTING, and it is not; carrying an arbitrary query through would mean parking an
  // opaque bag on every route and printing meaningless parameters in the address bar forever.
  //
  // The four below are read unconditionally because `runs` has two spellings to reach; the
  // scouts filters are read inside the scouts branch, where `status` means something else
  // entirely and must not be confused with a workflow run status.
  const rawStatus = params.get("status");
  const rawEngine = params.get("engine");
  const filters: WorkflowRunFilters = {
    ...(rawStatus && (WORKFLOW_RUN_STATUSES as readonly string[]).includes(rawStatus)
      ? { status: rawStatus as WorkflowRunStatus }
      : {}),
    ...(params.get("workflowId") ? { workflowId: params.get("workflowId")! } : {}),
    ...(params.get("session") ? { session: params.get("session")! } : {}),
    ...(rawEngine && (WORKFLOW_ENGINES as readonly string[]).includes(rawEngine) ? { engine: rawEngine as WorkflowEngine } : {}),
  };
  const withFilters = Object.keys(filters).length > 0 ? filters : undefined;
  // Read here beside the filters because `runs` has two spellings to reach, and DROPPED when
  // this build does not know the name: the container would otherwise select a tab that is not
  // in its own bar and draw nothing.
  const rawPane = params.get("pane");
  const pane = rawPane && isRunRecordPane(rawPane) ? rawPane : undefined;
  if (path === "/scouts" || path.startsWith("/scouts/")) {
    const rawStatusFilter = params.get("status");
    const rawFrom = scoutBound(params.get("from"));
    const rawTo = scoutBound(params.get("to"));
    const rawKind = params.get("kind");
    const scoutFilters: ScoutFilters = {
      ...(params.get("session") ? { session: params.get("session")! } : {}),
      ...(rawKind && (ARCHIVE_KINDS as readonly string[]).includes(rawKind) ? { kind: rawKind as ArchiveKind } : {}),
      ...(params.get("q") ? { q: params.get("q")! } : {}),
      ...(params.get("producer") ? { producer: params.get("producer")! } : {}),
      ...(params.get("repo") ? { repo: params.get("repo")! } : {}),
      ...(params.get("agent") ? { agent: params.get("agent")! } : {}),
      // An unknown status is DROPPED rather than carried, exactly as an unknown run status
      // is: the page would have to refuse it at the API anyway, and a filter chip naming a
      // state this build does not have is a control nothing can clear.
      ...(rawStatusFilter && (ARCHIVE_INDEX_STATUSES as readonly string[]).includes(rawStatusFilter)
        ? { status: rawStatusFilter as ArchiveIndexStatus }
        : {}),
      ...(rawFrom !== undefined ? { from: rawFrom } : {}),
      ...(rawTo !== undefined ? { to: rawTo } : {}),
    };
    const withScoutFilters =
      Object.keys(scoutFilters).length > 0 ? scoutFilters : undefined;
    if (path === "/scouts") {
      return { page: "scouts", ...(withScoutFilters ? { filters: withScoutFilters } : {}) };
    }
    const scout = /^\/scouts\/([^/]+)$/.exec(path);
    // A key nothing can decode, a key that is not a well-formed `<producerId>~<archiveId>`
    // pair, and a deeper path all name no archive, so they land on the filtered list rather
    // than on a blank reader - the same rule a bad run id takes. Validating the SHAPE here
    // keeps a malformed key from reaching a route that would ask the daemon about it.
    const archiveKey = scout ? segment(scout[1]!) : null;
    return {
      page: "scouts",
      ...(archiveKey && parseArchiveKey(archiveKey) ? { archiveKey } : {}),
      ...(withScoutFilters ? { filters: withScoutFilters } : {}),
    };
  }
  if (path === "/fleet") {
    // `mctl open` links here. At most one of `session`/`task` names an item, and the session
    // wins, so the address is never a link to two things. `stream` scopes the Fleet view to
    // `"default"` or one work stream id (validated in App so deleted/archived links show the
    // fallback notice before rewriting to `#/fleet`).
    const rawStream = params.get("stream")?.trim() ?? "";
    const stream = rawStream.length > 0 ? rawStream : undefined;
    const session = params.get("session");
    const task = params.get("task");
    if (session) return { page: "fleet", ...(stream ? { stream } : {}), session };
    if (task) return { page: "fleet", ...(stream ? { stream } : {}), task };
    return stream ? { page: "fleet", stream } : { page: "fleet" };
  }
  if (path === "/work-streams") {
    return params.get("section") === "completed"
      ? { page: "work-streams", section: "completed" }
      : { page: "work-streams" };
  }
  if (path === "/voice/pill" || path === "/voice/popover") return { page: "voice-card", placement: path === "/voice/pill" ? "pill" : "popover" };
  if (path === "/voice/practice") return { page: "voice-practice" };
  if (path === "/library") return { page: "library" };
  const library = /^\/library\/([^/]+)(?:\/([^/]+))?$/.exec(path);
  if (library) {
    const shelf = segment(library[1]!);
    // An unreadable or retired shelf lands on the shelves index rather than on a blank pane,
    // the same rule an unknown settings category takes.
    if (shelf === null || !isLibrarySurface(shelf)) return { page: "library" };
    if (library[2] === undefined) return { page: "library", shelf };
    if (library[2] === LIBRARY_NEW_SEGMENT) {
      // A fixed catalog has nothing to draft, so `/new` is not "open a blank one" there - it
      // is an id naming no slot, and takes the same fallback every other unusable id takes.
      return shelf === "commands"
        ? { page: "library", shelf }
        : { page: "library", shelf, creating: true };
    }
    // An id nothing can decode names no asset, so it opens the surface on whatever that
    // surface would have opened by itself.
    const assetId = segment(library[2]);
    return assetId && isFixedLibraryAsset(shelf, assetId)
      ? { page: "library", shelf, assetId }
      : { page: "library", shelf };
  }
  // `/runs` and `/workflows/runs` are ONE rule, and so are the two ensembles spellings. The
  // legacy prefix is stripped before matching rather than handled by a parallel pair of
  // branches, because a redirect that is a second copy of the parse is a redirect that stops
  // agreeing with it: the day `?status=` grows a sibling, the copy nobody remembered would
  // silently drop it from every kept bookmark. Redirected permanently ON PARSE rather than by
  // a component that would have to mount first - `useWorkflowRoute` then rewrites the address
  // bar to the canonical spelling, so a kept link both lands and stops being legacy.
  const execution = path.startsWith("/workflows/") ? path.slice("/workflows".length) : path;
  if (execution === "/runs") {
    return { page: "runs", ...(withFilters ? { filters: withFilters } : {}) };
  }
  // BEFORE the bare `/runs/:id` rule below, which would otherwise read `pipeline` as a
  // workflow run id. Nothing is lost by claiming the word: workflow run ids are UUIDs, so
  // `#/runs/pipeline` never named one, and a bookmark carrying it always landed on a rail
  // with nothing selected.
  //
  // The filters are deliberately NOT carried onto either of these. They are workflow run
  // filters - a workflow id, a session, a run status this surface does not have - and a
  // pipelines link that kept them would print parameters no control on the page can clear.
  if (execution === "/runs/pipeline") return { page: "runs", kind: "pipelines" };
  const pipelineRun = /^\/runs\/pipeline\/([^/]+)\/([^/]+)$/.exec(execution);
  if (pipelineRun) {
    const repoKey = segment(pipelineRun[1]!);
    const slug = segment(pipelineRun[2]!);
    // Half an address is no address, so an undecodable segment lands on the Pipelines tab
    // with nothing open - the same rule an undecodable run id takes one branch down.
    return repoKey && slug
      ? { page: "runs", kind: "pipelines", pipelineRun: { repoKey, slug } }
      : { page: "runs", kind: "pipelines" };
  }
  const run = /^\/runs\/([^/]+)$/.exec(execution);
  if (run) {
    // An id nothing can decode names no run, so it lands on the runs list - the same
    // place an id that names a deleted run lands.
    const runId = segment(run[1]!);
    return {
      page: "runs",
      ...(runId ? { runId } : {}),
      // Carried only with a run to name it. An undecodable id lands on the rail, where a
      // pane means nothing, so the two travel together or not at all.
      ...(runId && pane ? { pane } : {}),
      ...(withFilters ? { filters: withFilters } : {}),
    };
  }
  if (execution === "/ensembles") return { page: "ensembles" };
  const ensemble = /^\/ensembles\/([^/]+)$/.exec(execution);
  if (ensemble) {
    // Same rule as a run id: an undecodable or deleted-run id lands on the ensembles list
    // rather than on a blank pane, for a link anyone can paste.
    const ensembleId = segment(ensemble[1]!);
    return { page: "ensembles", ...(ensembleId ? { ensembleId } : {}) };
  }
  // The three legacy AUTHORING routes. Below the execution pair because `/workflows` bare is
  // the builder tab's old hash and must not be read as a prefix of anything.
  if (path === "/workflows") return { page: "library" };
  if (path === "/workflows/personas") return { page: "library", shelf: "personas" };
  // `actions`, not `session-actions`: the shelf is called Actions on screen, and the hash a
  // person copies out of the address bar has to be the word they read.
  if (path === "/workflows/actions") return { page: "library", shelf: "actions" };
  // ANYTHING else under the retired page's prefix, and this is a catch-all on purpose.
  //
  // Five spellings ever shipped under `#/workflows` and all five are answered exactly above.
  // Every other one still has to go somewhere better than the fleet: the prefix named ONE
  // page, so a hash carrying it is a link to that page however it is misspelled, mistyped, or
  // half-remembered - and `#/fleet` is the one destination that tells its holder nothing about
  // where the thing they wanted went.
  //
  // The Library, because that is where `#/workflows` bare now lands: an unrecognized sub-path
  // cannot say whether the authoring half or the execution half was meant, so it takes the
  // front door the whole page's front door took. Exactly the rule `#/library/<unknown-shelf>`
  // already follows a few lines up.
  if (path.startsWith("/workflows/")) return { page: "library" };
  // On `path` rather than on `execution`, exactly as `/settings` below is. The Ship log
  // never lived under the retired `#/workflows` prefix, so reading it off the stripped
  // spelling would invent `#/workflows/shipped` as a second address for a page that has
  // never had one - and the catch-all above has already sent that hash to the Library,
  // which is where every unrecognized legacy sub-path goes.
  if (path === "/shipped") return { page: "shipped" };
  if (path === "/achievements") {
    // An item this build's catalogue does not define is dropped, as an unknown run status is:
    // the page would have nothing to scroll to, and the address bar would name it forever.
    const item = params.get("item");
    return item && isKnownUnlockKey(item) ? { page: "achievements", item } : { page: "achievements" };
  }
  if (path === "/plugins") return { page: "plugins" };
  const plugin = /^\/plugins\/([^/]+)\/([^/]+)$/.exec(path);
  if (plugin) {
    const pluginId = segment(plugin[1]!);
    const screen = segment(plugin[2]!);
    return pluginId && screen ? { page: "plugins", pluginId, screen } : { page: "plugins" };
  }
  if (path === "/residents") return { page: "residents" };
  if (path === "/residents/skill-sources") return { page: "residents", skillSources: true };
  if (path === "/residents/mcp-servers") return { page: "residents", mcpServers: true };
  if (path === `/residents/${LIBRARY_NEW_SEGMENT}`) return { page: "residents", creating: true };
  const resident = /^\/residents\/([^/]+)$/.exec(path);
  if (resident) {
    const profileId = segment(resident[1]!);
    return profileId ? { page: "residents", profileId } : { page: "residents" };
  }
  if (path === "/settings") return { page: "settings", category: DEFAULT_SETTINGS_CATEGORY };
  const settings = /^\/settings\/([^/]+)$/.exec(path);
  if (settings) {
    // A RUNTIME membership check, which is why the registry is imported for its values
    // rather than its type: these hashes are links people keep, and a category this build
    // no longer has must land on the default panel rather than on a blank pane. A category
    // behind a feature flag is kept: the flags are not known until the first snapshot, and
    // the page withholds it, live, while its flag is off (`settingsCategoryInBuild`).
    const id = segment(settings[1]!);
    const category: SettingsCategoryId = id === null
      ? DEFAULT_SETTINGS_CATEGORY
      : isSettingsCategory(id) && settingsCategoryInBuild(id)
        ? id
        : Object.hasOwn(RETIRED_SETTINGS_CATEGORIES, id)
          ? RETIRED_SETTINGS_CATEGORIES[id]!
          : DEFAULT_SETTINGS_CATEGORY;
    const anchor = params.get("anchor");
    return {
      page: "settings",
      category,
      ...(anchor && anchor.startsWith(`${category}/`) ? { anchor } : {}),
      ...(category === "cost" ? costViewOf(params) : {}),
    };
  }
  return { page: "fleet" };
}

export function missionRouteHash(route: MissionRoute): string {
  if (route.page === "voice-card") return `#/voice/${route.placement}`;
  if (route.page === "voice-practice") return "#/voice/practice";
  if (route.page === "fleet") {
    const stream = route.stream?.trim();
    if (!stream) {
      if (route.session) return openTargetHash("session", route.session);
      if (route.task) return openTargetHash("task", route.task);
      return "#/fleet";
    }
    const params = new URLSearchParams();
    params.set("stream", stream);
    if (route.session) params.set("session", route.session);
    else if (route.task) params.set("task", route.task);
    return `#/fleet?${params.toString()}`;
  }
  if (route.page === "work-streams") {
    return route.section === "completed" ? "#/work-streams?section=completed" : "#/work-streams";
  }
  // Always spelled out with its category, so every settings link is a deep link and
  // back/forward steps between categories rather than collapsing them into one entry.
  if (route.page === "settings") {
    const cost = route.cost && !route.anchor ? costViewParams(route.cost) : "";
    if (cost) return `#/settings/${route.category}?${cost}`;
    return route.anchor
      ? `#/settings/${route.category}?anchor=${encodeURIComponent(route.anchor)}`
      : `#/settings/${route.category}`;
  }
  if (route.page === "library") {
    if (!route.shelf) return "#/library";
    // The `creating` guard is the parser's rule stated on the way out too. `parseMissionRoute`
    // cannot produce a creating Commands route, but a hand-built one would otherwise serialize
    // to a hash that parses back to something else - and a codec that does not round-trip is
    // how the address bar starts disagreeing with the page.
    if (route.creating && route.shelf !== "commands") {
      return `#/library/${route.shelf}/${LIBRARY_NEW_SEGMENT}`;
    }
    return route.assetId && isFixedLibraryAsset(route.shelf, route.assetId)
      ? `#/library/${route.shelf}/${encodeURIComponent(route.assetId)}`
      : `#/library/${route.shelf}`;
  }
  // BEFORE the ensembles tail, which is unguarded: this function ends in a return rather
  // than in a switch, so a page member that never names its own hash does not fail to
  // compile - it silently serializes to `#/ensembles`, and `navigate({page:"shipped"})`
  // lands on the wrong page with no error anywhere.
  if (route.page === "shipped") return "#/shipped";
  if (route.page === "achievements") {
    // The item is emitted only when the parser would keep it, so the codec round-trips.
    return route.item && isKnownUnlockKey(route.item)
      ? `#/achievements?${new URLSearchParams({ item: route.item }).toString()}`
      : "#/achievements";
  }
  if (route.page === "plugins") {
    return route.pluginId && route.screen
      ? `#/plugins/${encodeURIComponent(route.pluginId)}/${encodeURIComponent(route.screen)}`
      : "#/plugins";
  }
  if (route.page === "residents") {
    if (route.skillSources) return "#/residents/skill-sources";
    if (route.mcpServers) return "#/residents/mcp-servers";
    if (route.creating) return `#/residents/${LIBRARY_NEW_SEGMENT}`;
    return route.profileId ? `#/residents/${encodeURIComponent(route.profileId)}` : "#/residents";
  }
  if (route.page === "scouts") {
    // The key is emitted only when it is well formed, mirroring the parser. A hand-built
    // route carrying a malformed key would otherwise serialize to a hash that parses back
    // without it, and a codec that does not round-trip is how the address bar starts
    // disagreeing with the page.
    const path =
      route.archiveKey && parseArchiveKey(route.archiveKey)
        ? `#/scouts/${encodeURIComponent(route.archiveKey)}`
        : "#/scouts";
    const params = new URLSearchParams();
    // Fixed order, so the same filter set always produces the same bytes and two links to
    // one search compare equal.
    if (route.filters?.session) params.set("session", route.filters.session);
    if (route.filters?.kind) params.set("kind", route.filters.kind);
    if (route.filters?.q) params.set("q", route.filters.q);
    if (route.filters?.producer) params.set("producer", route.filters.producer);
    if (route.filters?.repo) params.set("repo", route.filters.repo);
    if (route.filters?.agent) params.set("agent", route.filters.agent);
    if (route.filters?.status) params.set("status", route.filters.status);
    if (route.filters?.from !== undefined) params.set("from", String(route.filters.from));
    if (route.filters?.to !== undefined) params.set("to", String(route.filters.to));
    const query = params.toString();
    return query ? `${path}?${query}` : path;
  }
  if (route.page === "runs") {
    // The pipelines surface first, and `pipelineRun` alone is enough to reach it: a
    // hand-built route naming a run is unambiguous about which surface draws it, and
    // requiring both fields would serialize that route to the workflow rail - the address
    // bar disagreeing with the page, which is the failure the Library's `creating` guard a
    // few lines up exists to prevent.
    if (route.pipelineRun) {
      return `#/runs/pipeline/${encodeURIComponent(route.pipelineRun.repoKey)}/${encodeURIComponent(route.pipelineRun.slug)}`;
    }
    if (route.kind === "pipelines") return "#/runs/pipeline";
    const path = route.runId ? `#/runs/${encodeURIComponent(route.runId)}` : "#/runs";
    const params = new URLSearchParams();
    // Guarded on the run for the reason the parse arm is: a pane with no run to hold it is a
    // parameter no control on the page can clear.
    if (route.runId && route.pane) params.set("pane", route.pane);
    if (route.filters?.status) params.set("status", route.filters.status);
    if (route.filters?.workflowId) params.set("workflowId", route.filters.workflowId);
    if (route.filters?.session) params.set("session", route.filters.session);
    if (route.filters?.engine) params.set("engine", route.filters.engine);
    const query = params.toString();
    return query ? `${path}?${query}` : path;
  }
  return route.ensembleId
    ? `#/ensembles/${encodeURIComponent(route.ensembleId)}`
    : "#/ensembles";
}

/**
 * The route that opens one pipeline run, built from the engine's own identity for it.
 *
 * The one place the address is assembled. Every surface that links to a pipeline run - the
 * rail here, and later a session card, an attention item and a hosted console - goes through
 * this, so none of them has to know that the repository half of the address is a composite
 * key rather than a path. Pass a `PipelineRun` straight in: it structurally satisfies the
 * argument, so no caller has to destructure one.
 */
export function pipelineRunRoute(run: {
  provider: PipelineProviderId;
  repoRoot: string;
  slug: string;
}): MissionRoute {
  return {
    page: "runs",
    kind: "pipelines",
    pipelineRun: { repoKey: pipelineRepoKey(run.provider, run.repoRoot), slug: run.slug },
  };
}

/** The same address as a hash, for a link that is an `href` rather than a `navigate`. */
export function pipelineRunHash(run: {
  provider: PipelineProviderId;
  repoRoot: string;
  slug: string;
}): string {
  return missionRouteHash(pipelineRunRoute(run));
}

export interface MissionRouter {
  route: MissionRoute;
  /**
   * Ask to move. `false` means a dirty draft is holding the move (see `pendingRoute`).
   * Asking for the current route succeeds without navigating. The optional callback receives
   * the final decision, including cancellation or replacement of a held request.
   */
  navigate: (route: MissionRoute, onDecision?: (allowed: boolean) => void) => boolean;
  /**
   * Record a move the operator has ALREADY made inside the page they are on, without a
   * history entry and without the dirty-draft gate.
   *
   * The one caller is a Library authoring surface reporting which asset it has open, so the
   * address bar names it and the link is shareable. It bypasses the gate deliberately and
   * safely: the surface owns that selection, it has already asked its own "discard unsaved
   * changes?" question before switching, and this is called AFTER it switched - so the gate
   * would raise a second dialog about a draft the operator just answered for, on a page they
   * are not leaving. `navigate` remains the only way to change pages.
   */
  replace: (route: MissionRoute) => void;
  /**
   * The route a dirty draft is holding up, or null. App renders the confirm dialog for it;
   * the router does not import a component, so this hook stays testable without a DOM.
   */
  pendingRoute: MissionRoute | null;
  /** Leave anyway: drop the draft and apply the held route. */
  confirmPending: () => void;
  /** Stay put, and forget the held route. */
  cancelPending: () => void;
}

/** Hash routing without a router dependency, with one dirty-draft gate for links and back/forward. */
export function useWorkflowRoute(dirty: boolean): MissionRouter {
  const initial = parseMissionRoute(window.location.hash);
  const [route, setRoute] = useState<MissionRoute>(initial);
  const accepted = useRef(initial);
  const allowHash = useRef<string | null>(null);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  /**
   * The route the gate is holding, raised as an overlay-hosted dialog instead of the
   * `window.confirm` this replaced.
   *
   * A native dialog answers synchronously, which is what let both branches below read like
   * ordinary control flow - but it is invisible to the overlay registry, so `anyOpen` stayed
   * false and the fleet's global key handler was live behind it: `k` while the browser
   * dialog was up reached the card underneath. The cost of the swap is that the decision is
   * now deferred, so "what to do once they answer" has to be held somewhere, and this is it.
   */
  const [pendingRoute, setPendingRouteState] = useState<MissionRoute | null>(null);
  // Mirrored in a ref so `confirmPending` can read what is held without navigating from
  // inside a state updater - React may call an updater twice, and "set the location" is
  // not a thing to do twice.
  const pendingRef = useRef<MissionRoute | null>(null);
  const pendingDecision = useRef<((allowed: boolean) => void) | undefined>(undefined);
  const setPendingRoute = useCallback((next: MissionRoute | null, onDecision?: (allowed: boolean) => void): void => {
    pendingDecision.current?.(false);
    pendingDecision.current = onDecision;
    pendingRef.current = next;
    setPendingRouteState(next);
  }, []);

  const applyRoute = useCallback((next: MissionRoute): void => {
    const hash = missionRouteHash(next);
    allowHash.current = hash;
    window.location.hash = hash;
  }, []);

  const navigate = useCallback((next: MissionRoute, onDecision?: (allowed: boolean) => void): boolean => {
    const hash = missionRouteHash(next);
    if (hash !== missionRouteHash(accepted.current)) {
      if (dirtyRef.current) {
        setPendingRoute(next, onDecision);
        return false;
      }
      applyRoute(next);
    }
    if (pendingRef.current) setPendingRoute(null);
    onDecision?.(true);
    return true;
  }, [applyRoute, setPendingRoute]);

  const replace = useCallback((next: MissionRoute): void => {
    const hash = missionRouteHash(next);
    if (hash === missionRouteHash(accepted.current)) return;
    // `replaceState`, not `location.hash`: selecting your way down a Persona list must not
    // build a history entry per click, or Back stops meaning "the page I came from".
    history.replaceState(null, "", hash);
    accepted.current = next;
    setRoute(next);
  }, []);

  // A legacy hash lands on its new route (see `parseMissionRoute`), and the address bar is
  // rewritten to say so. Without this the redirect is invisible: the page would be the
  // Library while the URL still read `#/workflows/personas`, and the next copy of that link
  // would keep the old spelling alive forever. `replaceState` fires no `hashchange`, so this
  // cannot loop through the listener below.
  useEffect(() => {
    const current = window.location.hash;
    if (!current) return;
    const canonical = missionRouteHash(parseMissionRoute(current));
    if (canonical !== current) history.replaceState(null, "", canonical);
  }, []);

  useEffect(() => {
    const onHash = (): void => {
      const hash = window.location.hash || "#/fleet";
      const next = parseMissionRoute(hash);
      if (allowHash.current === hash) {
        allowHash.current = null;
      } else if (
        dirtyRef.current &&
        missionRouteHash(next) !== missionRouteHash(accepted.current)
      ) {
        // Back/forward has ALREADY moved the address bar, so the URL is put back before
        // the question is asked rather than after it is answered: a dialog floating over
        // the page you were on, above an address bar naming the page you were leaving, is
        // two answers to "where am I" while the one that matters is still undecided.
        history.replaceState(null, "", missionRouteHash(accepted.current));
        setPendingRoute(next);
        return;
      }
      if (pendingRef.current) setPendingRoute(null);
      accepted.current = next;
      setRoute(next);
      // Same canonicalization the mount effect does, for a legacy link followed mid-session
      // (a bookmark opened into this tab, or Back onto one).
      const canonical = missionRouteHash(next);
      if (canonical !== hash) history.replaceState(null, "", canonical);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
    // `setPendingRoute` is stable; the listener is still subscribed exactly once.
  }, [setPendingRoute]);

  const confirmPending = useCallback((): void => {
    const held = pendingRef.current;
    const onDecision = pendingDecision.current;
    pendingDecision.current = undefined;
    setPendingRoute(null);
    if (held) {
      applyRoute(held);
      onDecision?.(true);
    }
  }, [applyRoute, setPendingRoute]);

  const cancelPending = useCallback((): void => setPendingRoute(null), [setPendingRoute]);

  return { route, navigate, replace, pendingRoute, confirmPending, cancelPending };
}
