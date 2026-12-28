// What Settings > Task shaping shows, as pure functions over the config view the event stream
// holds. No React and no fetches, so the render tests and the panel read the same answers.
//
// The rules themselves are not restated here. Which shapers are on and in what order come from
// `shaperSwitchedOn` and `compareShapingOrder` in `@shared/shaping.ts`, the functions the
// daemon's resolver runs, so the list can never disagree with a launch. What a write does is
// the daemon's: `previewShapingIntent` only draws a click before its answer arrives.

import { z } from "zod";
import { SHAPER_SIGN_IN_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { residentMcpLoopbackHost } from "@shared/resident-mcp.ts";
import { SHAPING_STAGES } from "@shared/shaping-registry.ts";
import { signInExpiryPhrase } from "@shared/shaping-sign-in.ts";
import {
  canonicalJson,
  compareShapingOrder,
  currentShaping,
  SHAPER_OUTCOME_WORDS,
  shapingCountsLabel,
  shapingSummaryLine,
  moveInShapingOrder,
  ShaperManifestSchema,
  ShaperSchema,
  shaperIsLocal,
  shaperSignInTarget,
  shaperSwitchedOn,
  shapingReferences,
  shapingViewHasRevisions,
  shapingViewDefinition,
  shapingViewRevision,
  ShapingSkillSummarySchema,
  TaskShapingSchema,
  type DiscoveredShaper,
  type Shaper,
  type ShapingConfigView,
  type ShapingFolderStatus,
  type ShapingIntent,
  type ShapingReferenceStatus,
  type ShapingRun,
  type ShapingShaperSummary,
  type ShapingSignInView,
  type ShapingStage,
  type TaskShaping,
  type UnsupportedShaperView,
} from "@shared/shaping.ts";
import type { Task } from "@shared/types.ts";
import { relativeTime } from "./format.ts";

/**
 * What became of one write: the daemon stored it, refused it (or the panel refused to send it),
 * its answer never arrived so the daemon may or may not have stored it, or it was not sent because
 * another write was in flight or the panel had no connection. A control keeps what the operator
 * entered unless the write was saved or refused, so an unconfirmed one can be compared and retried.
 */
export type ShapingWriteOutcome = "saved" | "refused" | "unconfirmed" | "not_sent";

/** An entry this build cannot run, as the view carries it: id, label and reason only. */
export function isUnsupportedShaper(entry: Shaper | UnsupportedShaperView): entry is UnsupportedShaperView {
  return "unsupported" in entry;
}

/** One shaper's row in the list, registered or found in the shapers folder. */
export interface ShapingListRow {
  id: string;
  label: string;
  /** Registered in Settings or the API, or found on disk in the shapers folder. */
  origin: "registered" | "discovered";
  /** The folder a discovered shaper was read from. Null for a registered one. */
  path: string | null;
  /** What the folder scan said about a discovered shaper. Null for a registered one. */
  folderState: DiscoveredShaper["state"] | null;
  /** The SHA-256 of a discovered shaper's manifest, sent with a switch so it acts on what was shown. */
  manifest: string | null;
  /** A discovered shaper whose manifest asks to start switched off, with no stored choice yet. */
  startsOff: boolean;
  /** The definition, or null for an entry that cannot run. */
  shaper: Shaper | null;
  /**
   * Whether it is switched on, by the resolver's own rule. For an entry that cannot run, its
   * stored choice: it never runs either way, but a stored on can still be switched off.
   */
  on: boolean;
  /** Why it cannot run, or null when it can. */
  problem: string | null;
  /**
   * The daemon's revision of the stored definition, sent as `expect` with any intent that acts on
   * what this row shows. Null only while an optimistic import awaits the frame that brings it.
   */
  revision: string | null;
  /**
   * A later stored entry with an id an earlier one already owns. It never runs and has no
   * revision of its own, so it is drawn for information only: every intent naming its id acts
   * on the owning row, and removing that row removes this entry too.
   */
  duplicate: boolean;
  /** How many later stored entries repeat this row's id: removing this row removes them too. */
  repeats: number;
}

/**
 * Rows for one stage, in run order, or the stored entries this build cannot run (`stage: null`),
 * or the folder's shapers that are not run (`stage: null, folder: true`).
 */
export interface ShapingListGroup {
  stage: ShapingStage | null;
  folder?: true;
  rows: ShapingListRow[];
}

const REGISTERED = { origin: "registered", path: null, folderState: null, manifest: null, startsOff: false } as const;

/** A manifest's definition, as the list shows it: without the manifest's own `enabled`. */
function manifestDefinition(manifest: NonNullable<DiscoveredShaper["shaper"]>): Shaper {
  const { enabled: _enabled, ...shaper } = manifest;
  return shaper;
}

/**
 * The list Settings draws: one group per stage in stage order, each in the order a launch runs
 * it, registered and found-on-disk shapers together, then the entries this build cannot run, in
 * stored order, then the folder's shapers that are not run, by id. Every stage is listed, empty
 * or not, so the operator can see where a new shaper will land.
 */
export function shapingList(view: ShapingConfigView, discovered: readonly DiscoveredShaper[] = []): ShapingListGroup[] {
  const known: Array<ShapingListRow & { position: number; stage: string }> = [];
  const unsupported: ShapingListRow[] = [];
  const owners = new Map<string, ShapingListRow>();
  view.shapers.forEach((entry, position) => {
    const owner = owners.get(entry.id);
    if (owner) {
      // The daemon classifies a repeat as unsupported; it is drawn without controls of its own.
      owner.repeats += 1;
      unsupported.push({
        id: entry.id, label: entry.label, ...REGISTERED, shaper: null, on: false,
        problem: isUnsupportedShaper(entry) ? entry.unsupported : null, revision: null, duplicate: true, repeats: 0,
      });
      return;
    }
    const revision = shapingViewRevision(view, entry.id);
    if (isUnsupportedShaper(entry)) {
      const row: ShapingListRow = {
        id: entry.id, label: entry.label, ...REGISTERED, shaper: null,
        on: view.overrides[entry.id] === true, problem: entry.unsupported, revision, duplicate: false, repeats: 0,
      };
      owners.set(entry.id, row);
      unsupported.push(row);
      return;
    }
    const row = {
      id: entry.id, label: entry.label, ...REGISTERED, shaper: entry, stage: entry.stage as string, position,
      on: shaperSwitchedOn(view, entry.id, "registered"), problem: null, revision, duplicate: false, repeats: 0,
    };
    owners.set(entry.id, row);
    known.push(row);
  });
  const blocked: ShapingListRow[] = [];
  for (const entry of discovered) {
    const shaper = entry.shaper ? manifestDefinition(entry.shaper) : null;
    const stored = Object.hasOwn(view.overrides, entry.id);
    const base = {
      id: entry.id, label: shaper?.label ?? entry.id, origin: "discovered" as const, path: entry.path, folderState: entry.state,
      manifest: entry.sha256, shaper, revision: null, duplicate: false, repeats: 0,
    };
    // A registered id shadows it, and owns the id's stored choice: there is nothing to switch here.
    if (entry.state === "shadowed" || owners.has(entry.id)) {
      blocked.push({ ...base, folderState: "shadowed", on: false, startsOff: false,
        problem: entry.problem ?? `A registered shaper has the id "${entry.id}", so it runs instead and this one does not.` });
      continue;
    }
    if (entry.state !== "ok" || !shaper) {
      // It never runs, but a stored on can still be switched off.
      blocked.push({ ...base, on: view.overrides[entry.id] === true, startsOff: false, problem: entry.problem ?? "It cannot run." });
      continue;
    }
    known.push({
      ...base, stage: shaper.stage, position: Number.MAX_SAFE_INTEGER, problem: null,
      on: shaperSwitchedOn(view, entry.id, "discovered", entry.shaper?.enabled),
      startsOff: !stored && entry.shaper?.enabled === false,
    });
  }
  known.sort(compareShapingOrder(view.order));
  const strip = ({ position: _position, stage: _stage, ...row }: (typeof known)[number]): ShapingListRow => row;
  const groups: ShapingListGroup[] = SHAPING_STAGES.map((stage) => ({
    stage, rows: known.filter((row) => row.stage === stage).map(strip),
  }));
  if (unsupported.length > 0) groups.push({ stage: null, rows: unsupported });
  if (blocked.length > 0) groups.push({ stage: null, folder: true, rows: blocked.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) });
  return groups;
}

/**
 * The intent that moves one shaper a step within its stage, or null when it cannot move that way
 * (already first or last, or not a row the list draws). It names where the shaper goes - right
 * after a neighbour, or first - rather than a whole order, and the daemon applies it to the order
 * as stored when it arrives. So a move made in another window meanwhile is kept, a repeated
 * intent changes nothing, a shaper the list does not draw keeps its slot, and the daemon, which
 * knows the folder's shapers, decides what may make room when the order is full.
 */
export function moveIntent(view: ShapingConfigView, id: string, offset: -1 | 1): Extract<ShapingIntent, { kind: "place" }> | null {
  // Only registered shapers are placed: the daemon refuses a move relative to a folder's shaper.
  const group = shapingList(view).find((candidate) => candidate.stage !== null && candidate.rows.some((row) => row.id === id));
  if (!group) return null;
  const rows = group.rows.filter((row) => row.origin === "registered").map((row) => row.id);
  const at = rows.indexOf(id);
  if (at === -1) return null;
  const to = at + offset;
  if (to < 0 || to >= rows.length) return null;
  const others = rows.filter((row) => row !== id);
  // Bound to the definition shown, like a switch: a replacement written meanwhile is not moved.
  // A row with no revision, as from a daemon older than this dashboard, offers no move at all.
  const expect = shapingViewRevision(view, id);
  if (expect === null) return null;
  return { kind: "place", id, after: to === 0 ? null : others[to - 1]!, expect };
}

/**
 * The view as it will look once the daemon applies `intent`, so a click shows at once. It is a
 * drawing, never the rule: the daemon's own `applyShapingIntent` decides, and the next frame
 * replaces this either way. An upsert that this build would refuse draws nothing.
 */
export function previewShapingIntent(view: ShapingConfigView, intent: ShapingIntent): ShapingConfigView {
  // An intent bound to a revision applies only to that definition. Once another window has
  // replaced it, drawing the click by id would show the replacement switched or removed, which the
  // daemon will refuse: the view is drawn as stored while the request's answer is awaited.
  if (shapingIntentSuperseded(view, intent)) return view;
  const overrides = { ...view.overrides };
  switch (intent.kind) {
    case "upsert": {
      const parsed = ShaperSchema.safeParse(intent.shaper);
      if (!parsed.success) return view;
      const at = view.shapers.findIndex((entry) => entry.id === parsed.data.id);
      const shapers = [...view.shapers];
      if (at === -1) shapers.push(parsed.data);
      else shapers[at] = parsed.data;
      overrides[parsed.data.id] = false;
      // The stored definition's revision is the daemon's to derive; it arrives with the frame.
      return { ...view, shapers, overrides, ...withoutRevision(view, parsed.data.id) };
    }
    case "remove": {
      delete overrides[intent.id];
      return {
        ...view,
        ...withoutRevision(view, intent.id),
        shapers: view.shapers.filter((entry) => entry.id !== intent.id),
        overrides,
        order: view.order.filter((id) => id !== intent.id),
      };
    }
    case "enable":
      overrides[intent.id] = intent.enabled;
      return { ...view, overrides };
    case "reorder":
      return { ...view, order: [...new Set(intent.order)] };
    case "move":
    case "place": {
      const group = shapingList(view).find((candidate) => candidate.stage !== null && candidate.rows.some((row) => row.id === intent.id));
      if (!group) return view;
      // No pruning here: only the daemon knows which stored ids still name a shaper. A move it
      // has to make room for draws nothing until its frame arrives.
      const rows = group.rows.filter((row) => row.origin === "registered").map((row) => row.id);
      const placed = moveInShapingOrder({ rows, order: view.order, id: intent.id, after: intent.after });
      return placed.ok ? { ...view, order: placed.order } : view;
    }
    case "settings":
      return {
        ...view,
        caller: { ...view.caller, ...intent.caller },
        limits: { ...view.limits, ...intent.limits },
      };
  }
}

/** The view's revisions without `id`'s, or nothing at all for a view that carries none. */
function withoutRevision(view: ShapingConfigView, id: string): Partial<Pick<ShapingConfigView, "revisions">> {
  if (!shapingViewHasRevisions(view)) return {};
  const { [id]: _dropped, ...revisions } = view.revisions;
  return { revisions: revisions as Record<string, string> };
}

/**
 * Whether `view` shows that `intent` can no longer apply: it is bound to a revision, and the
 * definition it was sent for has since been replaced or removed. The daemon will refuse it, and
 * nothing it does can reach what is stored now, so the panel need not wait on it to take the next
 * edit; its answer is still awaited, and shown when it comes.
 */
export function shapingIntentSuperseded(view: ShapingConfigView, intent: ShapingIntent): boolean {
  return (intent.kind === "enable" || intent.kind === "remove" || intent.kind === "place") && intent.expect !== undefined
    && shapingViewRevision(view, intent.id) !== intent.expect;
}

/** The lock every move within `stage` holds while it awaits its answer. */
export function shapingStageLockKey(stage: string): string {
  return `stage:${stage}`;
}

/** A daemon commit: the process that made it, and its number in that process. */
export interface ShapingCommit {
  instance: string;
  commit: number;
}

/** The commit a view shows, or null for a view that names none, from a daemon older than commits. */
export function shapingViewCommit(view: { readonly instance?: unknown; readonly commit?: unknown }): ShapingCommit | null {
  const { instance, commit } = view;
  return typeof instance === "string" && typeof commit === "number" && Number.isSafeInteger(commit) ? { instance, commit } : null;
}

/**
 * Whether `view` shows `awaited` or a later commit. A view from another daemon process is past it
 * too: that process sent its own snapshot, which is what is stored now, whatever came before.
 */
export function shapingViewReached(view: ShapingConfigView, awaited: ShapingCommit): boolean {
  const shown = shapingViewCommit(view);
  return shown === null || shown.instance !== awaited.instance || shown.commit >= awaited.commit;
}

/**
 * The commit a row waits for, given the one it already waits for and the one a newly arrived answer
 * made. Answers can arrive in any order, so a late answer for an earlier commit never lowers what
 * the row waits for: within one daemon process the later commit stands. An answer from another
 * process was compared against a view from that process (`shapingRowsAhead`), so it is the one
 * the stream will deliver, and stands.
 */
export function shapingLaterCommit(held: ShapingCommit | undefined, made: ShapingCommit): ShapingCommit {
  return held !== undefined && held.instance === made.instance && held.commit >= made.commit ? held : made;
}

/**
 * What a frame is measured against before it counts as an import's receipt: whether the view
 * already showed the import stored when it was sent, the shaper's revision then, and the daemon
 * process that issued that revision.
 */
export interface ShapingReceiptBaseline {
  shown: boolean;
  revision: string | null;
  instance: string | null;
}

/** The baseline for `request`, an import, as `view` stood when it was sent. */
export function shapingReceiptBaseline(view: ShapingConfigView | null, request: ShapingIntent): ShapingReceiptBaseline {
  const id = request.kind === "upsert" ? (request.shaper as { id: string }).id : null;
  return {
    shown: view !== null && shapingIntentReflected(view, request),
    revision: view !== null && id !== null ? shapingViewRevision(view, id) : null,
    instance: view !== null ? shapingViewCommit(view)?.instance ?? null : null,
  };
}

/**
 * Whether `config`, a frame that shows the import stored, is evidence of the import itself. When
 * the view already showed it stored as it was sent, as an identical reimport is, any frame would
 * show it: only one where the shaper's revision has moved on from the one it had then counts, and
 * only when the same daemon process issued both, since a restarted daemon issues every revision
 * anew. With no revision or process to compare, as from a daemon that sends none, no frame counts,
 * and only the daemon's answer can settle the outcome.
 */
export function shapingFrameIsReceipt(baseline: ShapingReceiptBaseline, config: ShapingConfigView, id: string): boolean {
  if (!baseline.shown) return true;
  const now = shapingViewRevision(config, id);
  const instance = shapingViewCommit(config)?.instance ?? null;
  return baseline.revision !== null && now !== null && now !== baseline.revision
    && baseline.instance !== null && instance === baseline.instance;
}

/**
 * The shapers an accepted write's `answer` shows at a revision `view` does not, when `view` shows
 * an earlier commit than the answer. A write's answer can arrive before the frame that carries it,
 * and a frame from another writer can land in between, moving a row's revision on without reaching
 * this write's: either way, until the stream reaches the answer's commit, an action on such a row
 * would name a revision the daemon has moved past, and be refused.
 */
export function shapingRowsAhead(view: ShapingConfigView, answer: ShapingConfigView): string[] {
  const made = shapingViewCommit(answer);
  if (made === null || shapingViewReached(view, made) || !shapingViewHasRevisions(answer)) return [];
  return Object.keys(answer.revisions).filter((id) => shapingViewRevision(answer, id) !== shapingViewRevision(view, id));
}

/**
 * Every control a write can affect, all locked while it awaits its answer and all required free
 * before it is sent. An import stores its shaper switched off, so it also holds that shaper's row:
 * a switch on sent while it waits could otherwise be undone by the import landing after it, and an
 * import is not sent while a write on that row awaits its own answer. A move places its shaper
 * among the rest of its stage, so it holds that stage: a move of another row there, sent while it
 * waits, could otherwise be undone by it landing after. A whole reorder holds every stage.
 */
export function shapingLockKeys(intent: ShapingIntent, key: string, view: ShapingConfigView | null = null): string[] {
  const keys = new Set([key]);
  if (intent.kind === "upsert") keys.add(`row:${(intent.shaper as { id?: unknown }).id}`);
  if (intent.kind === "move" || intent.kind === "place") {
    const entry = view?.shapers.find((candidate) => candidate.id === intent.id && !isUnsupportedShaper(candidate));
    if (entry && !isUnsupportedShaper(entry)) keys.add(shapingStageLockKey(entry.stage));
  }
  if (intent.kind === "reorder") for (const stage of SHAPING_STAGES) keys.add(shapingStageLockKey(stage));
  return [...keys];
}

export function sameShapingView(a: ShapingConfigView, b: ShapingConfigView): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Whether `view` shows the outcome `intent` asked for: what confirms a write. Each intent is
 * checked against its own result, never against the preview, because the daemon may apply an
 * intent with effects the preview cannot know - a removal that keeps a folder shaper's id off,
 * or a move it makes room for - and a preview that drew nothing must not count as confirmation.
 */
export function shapingIntentReflected(view: ShapingConfigView, intent: ShapingIntent): boolean {
  switch (intent.kind) {
    case "remove":
      // The registration is gone. What the daemon kept for a folder shaper of that id is its own.
      return !view.shapers.some((entry) => entry.id === intent.id);
    case "enable":
      // The choice alone is not this request's outcome: a peer may have replaced the shaper and
      // switched the replacement the same way. Bound to a revision, it counts only for the
      // definition it was sent for; an enable never changes a revision, so a stored one keeps it.
      return view.overrides[intent.id] === intent.enabled
        && (intent.expect === undefined || shapingViewRevision(view, intent.id) === intent.expect);
    case "move":
    case "place": {
      // The shaper sits right after the named neighbour, or first, among its stage's rows, and for
      // a placement it is still the definition sent for: a replacement placed there is not its outcome.
      if (intent.kind === "place" && shapingViewRevision(view, intent.id) !== intent.expect) return false;
      const group = shapingList(view).find((candidate) => candidate.stage !== null && candidate.rows.some((row) => row.id === intent.id));
      if (!group) return false;
      const rows = group.rows.map((row) => row.id);
      const at = rows.indexOf(intent.id);
      return intent.after === null ? at === 0 : at > 0 && rows[at - 1] === intent.after;
    }
    case "upsert": {
      // The definition is stored as sent, and switched off. Its revision is the daemon's.
      const parsed = ShaperSchema.safeParse(intent.shaper);
      if (!parsed.success) return false;
      const stored = view.shapers.find((entry) => entry.id === parsed.data.id);
      return stored !== undefined && canonicalJson(stored) === canonicalJson(parsed.data) && view.overrides[parsed.data.id] === false;
    }
    case "reorder":
    case "settings":
      return sameShapingView(previewShapingIntent(view, intent), view);
  }
}

// ---------------------------------------------------------------------------------------------
// What a shaper runs or calls

/** One labelled fact about where a shaper reaches. */
export interface ShaperReachLine {
  label: string;
  value: string;
}

/** Quote an argument only when it needs it, so the common case reads as typed. */
function shellWord(word: string): string {
  return word === "" || /[\s"'\\$`]/.test(word) ? JSON.stringify(word) : word;
}

/** What an intent did, in words, so a refusal that lands after a newer write names its own action. */
export function describeShapingIntent(intent: ShapingIntent): string {
  switch (intent.kind) {
    case "upsert": return `importing ${intent.shaper.id}`;
    case "remove": return `removing ${intent.id}`;
    case "enable": return `switching ${intent.id} ${intent.enabled ? "on" : "off"}`;
    case "move":
    case "place": return `moving ${intent.id}`;
    case "reorder": return "reordering the shapers";
    case "settings": return "saving the caller identity and budgets";
  }
}

/**
 * The text a refusal shows. A refusal for a write that a newer one has since followed says it
 * belongs to the earlier action, so it never reads as the outcome of the change just made.
 */
export function shapingRefusalText(intent: ShapingIntent, reason: string, superseded: boolean): string {
  return superseded ? `An earlier change, ${describeShapingIntent(intent)}, was refused: ${reason}` : reason;
}

/**
 * The text for a write whose answer never arrived. Not a refusal: the daemon may have stored it.
 * `shown` is whether an event stream update showed the change stored at the time. It says what
 * that update showed, in the past tense: a later write may have changed it, and the list shows
 * what is stored now.
 */
export function shapingUnconfirmedText(intent: ShapingIntent, shown: boolean, superseded: boolean, cause: string): string {
  const outcome = shown
    ? `${cause} An update from the daemon showed this change stored, but no answer confirmed it. The list shows what is stored now.`
    : `${cause} Whether this change was stored is unknown: this shows the daemon's current settings, so make the change again if it is missing.`;
  return superseded ? `An earlier change, ${describeShapingIntent(intent)}, is unconfirmed: ${outcome}` : outcome;
}

function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args].map(shellWord).join(" ");
}

function headerLines(headers: Readonly<Record<string, string>>): ShaperReachLine[] {
  return Object.entries(headers).map(([name, value]) => ({ label: `Header ${name}`, value }));
}

/**
 * The sign-in a marked shaper makes: its scope, and the authorization server's origin, which is
 * the issuer's when the marker names one and the server's own otherwise. None for no marker.
 */
function signInLines(shaper: Shaper): ShaperReachLine[] {
  const target = shaperSignInTarget(shaper);
  if (!target) return [];
  return [{ label: "Signs in", value: `OAuth, scope ${target.scope}, at ${new URL(target.issuer ?? target.url).origin}` }];
}

/**
 * Exactly what a shaper runs or calls: the command line, the URL, headers and sign-in, or the
 * built-in and the files it reads. Header values are config, and the schema holds every credential as a
 * `{env:NAME}` reference, so nothing here is a secret.
 */
export function shaperReach(shaper: Shaper): ShaperReachLine[] {
  const transport = shaper.transport;
  switch (transport.type) {
    case "command":
      return [{ label: "Runs", value: commandLine(transport.command, transport.args) }];
    case "mcp": {
      const server = transport.server;
      const where = server.type === "stdio"
        ? [{ label: "Runs MCP server", value: commandLine(server.command, server.args) }]
        : [{ label: "Calls MCP server", value: server.url }, ...headerLines(server.headers), ...signInLines(shaper)];
      return [
        ...where,
        { label: "Tool", value: transport.tool },
        { label: "Context", value: transport.contextDelivery === "argument" ? "As a fourth argument, context" : "Folded into the task argument" },
      ];
    }
    case "http":
      return [{ label: "Calls", value: `POST ${transport.url}` }, ...headerLines(transport.headers), ...signInLines(shaper)];
    case "builtin": {
      const reads = repositoryFilesReads(shaper) ?? [];
      return [
        { label: "Built in", value: transport.builtin },
        { label: "Reads", value: reads.length > 0 ? reads.join(", ") : "No files" },
      ];
    }
  }
}

/**
 * The repository paths a `repository-files` shaper reads: its `include` paths, then its `summary`
 * and `facts` files, in that order, as written in the definition. Null for any other shaper. The one
 * reader of that list, shared by Settings' "Reads" line and the review dialog's file list.
 */
export function repositoryFilesReads(shaper: Shaper): string[] | null {
  const transport = shaper.transport;
  if (transport.type !== "builtin" || transport.builtin !== "repository-files") return null;
  const { include, summary, facts } = transport.options;
  return [...include.map((entry) => entry.path), ...(summary ? [summary] : []), ...(facts ? [facts] : [])];
}

/** What the config view and the folder scan hold now, the two places a shaper's definition lives. */
export interface ShapingDefinitions {
  config: Pick<ShapingConfigView, "shapers"> & { definitions?: unknown } | null;
  discovered: readonly DiscoveredShaper[];
}

/**
 * The definition that would run for `id` now: the registered owner when it is a known entry, else
 * the shapers folder's entry when it is in state `ok`. The same precedence a launch resolves by, since
 * a registered shaper shadows a folder one. Null when neither can run, or when `config` is unknown.
 */
function currentDefinition(
  { config, discovered }: ShapingDefinitions,
  id: string,
): { shaper: Shaper; hash: string | null } | null {
  if (!config) return null;
  const owner = config.shapers.find((entry) => entry.id === id);
  if (owner) {
    // The first entry stored under an id owns it, and an unsupported owner cannot run at all.
    return isUnsupportedShaper(owner) ? null : { shaper: owner, hash: shapingViewDefinition(config, id) };
  }
  const found = discovered.find((entry) => entry.id === id);
  return found && found.state === "ok" && found.shaper ? { shaper: manifestDefinition(found.shaper), hash: found.sha256 } : null;
}

/**
 * Whether the definition configured now is the one a launch ran, for one shaper of its record:
 * `match` when both hashes are known and equal, `changed` when both are known and differ, `unknown`
 * when either is missing - the daemon sent no `definitions` map, the record carries no hash, or the
 * shaper is gone or cannot run. It never guesses: only `match` lets the dialog offer Open.
 */
export function definitionMatch(
  definitions: ShapingDefinitions,
  ran: Pick<ShapingShaperSummary, "id" | "sha256">,
): "match" | "changed" | "unknown" {
  const now = currentDefinition(definitions, ran.id)?.hash ?? null;
  if (!ran.sha256 || !now) return "unknown";
  return ran.sha256 === now ? "match" : "changed";
}

/**
 * The files the shaper configured now reads: a list, empty for a repository-files shaper that names
 * none, or null when the shaper is gone, cannot run, or is not a repository-files shaper.
 */
export function currentRepositoryFiles(definitions: ShapingDefinitions, id: string): string[] | null {
  const current = currentDefinition(definitions, id);
  return current ? repositoryFilesReads(current.shaper) : null;
}

/** The one-line form a row shows under its label. */
export function shaperReachSummary(shaper: Shaper): string {
  const [first] = shaperReach(shaper);
  return first ? `${first.label}: ${first.value}` : "";
}

/**
 * Every environment variable a shaper names, in order and once each: the ones it asks to be
 * passed through, and every `{env:NAME}` its headers reference. Names only, never values.
 */
export function shaperEnvironmentNames(shaper: Shaper): string[] {
  const names: string[] = [];
  const transport = shaper.transport;
  const headerReferences = (headers: Readonly<Record<string, string>>): string[] =>
    Object.values(headers).flatMap((value) => (shapingReferences(value) ?? [])
      .filter((reference) => reference.startsWith("env:"))
      .map((reference) => reference.slice(4)));
  switch (transport.type) {
    case "command":
      names.push(...transport.env);
      break;
    case "mcp":
      names.push(...(transport.server.type === "stdio" ? transport.server.env : headerReferences(transport.server.headers)));
      break;
    case "http":
      names.push(...headerReferences(transport.headers));
      break;
    case "builtin":
      break;
  }
  return [...new Set(names)];
}

/** Each named variable with whether the daemon has it set, where the reply says so. Never a value. */
export function shaperEnvironmentStatus(
  shaper: Shaper,
  references: ShapingReferenceStatus,
): Array<{ name: string; status: "set" | "unset" | null }> {
  return shaperEnvironmentNames(shaper).map((name) => ({
    name,
    status: Object.hasOwn(references, name) ? references[name]! : null,
  }));
}

/**
 * What the shaper is given, stated beside it. A remote shaper is never sent a local path, a
 * file's contents or a token other than its own header references and, for a shaper that signs
 * in, the access token from that sign-in; `plan.md` fixes the list.
 */
export function shaperReceives(shaper: Shaper): { remote: boolean; sent: string[]; never: string | null } {
  if (shaper.transport.type === "builtin") {
    return {
      remote: false,
      sent: ["Runs inside Mission Control and reads only the files its options name, in each repository's worktree."],
      never: null,
    };
  }
  if (shaperIsLocal(shaper)) {
    return {
      remote: false,
      sent: [
        "Runs on this machine as you, with a scrubbed environment plus the variables it names.",
        "Receives the task's prompt, its context, and each repository's name and local path.",
      ],
      never: null,
    };
  }
  const signsIn = shaperSignInTarget(shaper) !== null;
  return {
    remote: true,
    sent: [
      "The task's prompt",
      "The task's context: title, kind, labels, priority, harness, runtime and after-work workflow",
      "Repository names, with the facts and summary a gatherer produced",
      "The launch's trace context, when it has one",
      "The headers above, each {env:NAME} resolved when it is called",
      ...(signsIn ? ["An access token from your sign-in, sent only to the server's origin"] : []),
    ],
    // Scoped to the fields the transport leaves out. The prompt, the title and a gatherer's facts
    // and summary are free text, so they carry whatever was typed or read into them.
    never: `Mission Control leaves out the repositories' local paths and every credential except the header references above${
      signsIn ? " and the access token from your sign-in" : ""}. `
      + "The text it does send is passed on as written: a prompt, title, fact or summary that contains a path, "
      + "file contents or a secret sends that too.",
  };
}

// ---------------------------------------------------------------------------------------------
// Signing a shaper in

/** One control a marked row's sign-in offers. Each is drawn with an `aria-label` that names the shaper. */
export type ShaperSignInControl = "sign-in" | "open" | "copy" | "cancel" | "sign-out";

/** What a marked row says about its sign-in, and the controls it offers. */
export type ShaperSignInRow =
  /** `shaper-sign-in` is off: one sentence and no control. */
  | { kind: "off"; text: string }
  | {
    kind: "status";
    state: ShapingSignInView["state"];
    text: string;
    /** The daemon's fixed sentence for this state, when it gave one. */
    reason: string | null;
    controls: ShaperSignInControl[];
    /** The connection the row's sign-in is, or null before the daemon lists one. */
    connection: string | null;
    /** The authorization URL this window holds for the pending sign-in, or null. */
    link: string | null;
  };

export const SIGN_IN_OFF_TEXT = `Sign-in is switched off, so this shaper is not called. Turn on the Shaper sign-in feature flag (${SHAPER_SIGN_IN_FLAG_ID}) to sign in here.`;

/** Each state's sentence, as the row shows it. */
export const SIGN_IN_STATE_TEXT = Object.freeze({
  signedOut: "Not signed in.",
  pendingHere: "Waiting for the browser.",
  pendingElsewhere: "Waiting for the browser. Started in another window, or before this page was reloaded.",
  keychain: "Signed in. Kept in the macOS Keychain.",
  memory: "Signed in until Mission Control restarts. Kept in memory.",
  renewing: "Renewing the sign-in.",
} as const);

/** The sign-in a row shows: the entry whose `shapers` holds the row's id. */
export function signInForShaper(signIns: readonly ShapingSignInView[], id: string): ShapingSignInView | null {
  return signIns.find((entry) => entry.shapers.includes(id)) ?? null;
}

/** The options a sign-in row is built with. `now` is the clock the expiry phrase reads, for a test to pin. */
export interface SignInRowOptions {
  enabled: boolean;
  links: Readonly<Record<string, string>>;
  now?: number;
}

/**
 * What a connection says about its sign-in, and the controls its state offers: the one builder
 * every surface draws from, whether it is keyed by a shaper (Settings) or by the connection
 * (Setup and the lapse banner). A connection with no entry in the list is signed out. A pending
 * sign-in offers the link only to the window that started it and still holds it in `links`,
 * since the list never carries the authorization URL; any other window offers Sign in, which
 * starts a new sign-in that replaces the pending one, and Cancel sign-in. A signed-in sentence
 * ends with how long the access token is valid, when the list says.
 */
export function signInConnectionRow(view: ShapingSignInView | null, options: SignInRowOptions): ShaperSignInRow {
  if (!options.enabled) return { kind: "off", text: SIGN_IN_OFF_TEXT };
  const status = (text: string, controls: ShaperSignInControl[], link: string | null = null): ShaperSignInRow => ({
    kind: "status", state: view?.state ?? "signed_out", text, reason: view?.reason ?? null, controls, connection: view?.id ?? null, link,
  });
  if (!view) return status(SIGN_IN_STATE_TEXT.signedOut, ["sign-in"]);
  switch (view.state) {
    case "signed_out":
      return status(SIGN_IN_STATE_TEXT.signedOut, ["sign-in"]);
    case "pending": {
      const link = Object.hasOwn(options.links, view.id) ? options.links[view.id]! : null;
      return link
        ? status(SIGN_IN_STATE_TEXT.pendingHere, ["open", "copy", "cancel"], link)
        : status(SIGN_IN_STATE_TEXT.pendingElsewhere, ["sign-in", "cancel"]);
    }
    case "signed_in": {
      const kept = view.storage === "keychain" ? SIGN_IN_STATE_TEXT.keychain : SIGN_IN_STATE_TEXT.memory;
      const valid = signInExpiryPhrase(view, options.now ?? Date.now());
      return status(valid ? `${kept} ${valid}.` : kept, ["sign-out"]);
    }
    case "renewing":
      return status(SIGN_IN_STATE_TEXT.renewing, ["sign-in", "sign-out"]);
  }
}

/**
 * What a row says about its shaper's sign-in, or null for a shaper with no `auth` marker. A
 * marked shaper with no entry in the list yet is signed out. See `signInConnectionRow` for the
 * states and their controls.
 */
export function shaperSignInRow(
  shaper: Shaper,
  id: string,
  options: SignInRowOptions & { signIns: readonly ShapingSignInView[] },
): ShaperSignInRow | null {
  if (!shaperSignInTarget(shaper)) return null;
  return signInConnectionRow(signInForShaper(options.signIns, id), options);
}

/** The sign-ins no known shaper names, which Settings lists apart so each can be signed out. */
export function unusedSignIns(signIns: readonly ShapingSignInView[]): ShapingSignInView[] {
  return signIns.filter((entry) => entry.shapers.length === 0);
}

/**
 * Whether the dashboard may open an authorization URL the daemon sent: `https:`, or plain
 * `http:` to this machine's loopback, the rule every sign-in URL already follows. The desktop
 * bridge checks nothing about a URL, so this is the check before it.
 */
export function signInUrlOpenable(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === "https:" || (url.protocol === "http:" && residentMcpLoopbackHost(url));
}

/** A connection's state in a sign-in list, or `absent` when the list does not name it. */
export type SignInListState = ShapingSignInView["state"] | "absent";

/** The state `signIns` shows for `connection`. */
export function signInStateIn(signIns: readonly ShapingSignInView[], connection: string | null): SignInListState {
  return (connection === null ? undefined : signIns.find((entry) => entry.id === connection)?.state) ?? "absent";
}

/**
 * Which attempt `signIns` shows pending for `connection`: the entry's `attempt`, the one the
 * sign-in reply that started it carried. Null when the connection is not pending.
 */
export function signInAttemptIn(signIns: readonly ShapingSignInView[], connection: string | null): number | null {
  const entry = connection === null ? undefined : signIns.find((item) => item.id === connection);
  return entry?.state === "pending" ? entry.attempt ?? null : null;
}

/** Where a list leaves a connection: its state, and which attempt when it is pending. */
export interface SignInPosition {
  state: SignInListState;
  attempt: number | null;
}

/** The position `signIns` shows for `connection`. */
export function signInPositionIn(signIns: readonly ShapingSignInView[], connection: string | null): SignInPosition {
  return { state: signInStateIn(signIns, connection), attempt: signInAttemptIn(signIns, connection) };
}

function samePosition(a: SignInPosition, b: SignInPosition): boolean {
  return a.state === b.state && a.attempt === b.attempt;
}

/**
 * How many times each connection's position has changed in the lists a window has seen, by
 * connection id: its state, or which attempt is pending, so one pending sign-in replacing another
 * counts. A request records the counts as it is sent, and its reply compares them with the counts
 * when it lands: a change in between is not undone by the state coming back to what it was, as a
 * sign-in that went pending and was cancelled elsewhere comes back to signed out.
 */
export type SignInMoves = Readonly<Record<string, number>>;

/** The counts after the list goes from `before` to `after`. Returns `moves` itself when no position changed. */
export function signInMovesAfter(
  moves: SignInMoves,
  before: readonly ShapingSignInView[],
  after: readonly ShapingSignInView[],
): SignInMoves {
  let next: Record<string, number> | null = null;
  for (const id of new Set([...before, ...after].map((entry) => entry.id))) {
    if (samePosition(signInPositionIn(before, id), signInPositionIn(after, id))) continue;
    next ??= { ...moves };
    next[id] = (next[id] ?? 0) + 1;
  }
  return next ?? moves;
}

/** How many times `connection` changed position between the counts a request was sent with and those now. */
export function signInMovesSince(sent: SignInMoves, now: SignInMoves, connection: string | null): number {
  return connection === null ? 0 : (now[connection] ?? 0) - (sent[connection] ?? 0);
}

/** Whether `connection` changed position between the counts a request was sent with and those now. */
export function signInMovedSince(sent: SignInMoves, now: SignInMoves, connection: string | null): boolean {
  return signInMovesSince(sent, now, connection) !== 0;
}

/**
 * The link a window keeps when a sign-in reply hands it `url` for `connection`, or null.
 * `attempt` is the reply's `attempt`, which names the sign-in it started, and `moves` is how
 * many times the connection changed position while the request was in flight:
 *
 * - the list shows this attempt pending: its event came first, and the link is seen pending;
 * - no change: the reply came first, and the link waits for its event, as long as the list keeps
 *   showing what it shows now; on a row already pending that is the attempt this one replaces;
 * - the list shows an older attempt pending: whatever moved, this attempt's own event is still
 *   to come, since a daemon lists its attempts in the order it begins them, and the link waits;
 * - anything else: the sign-in moved on before the reply landed. It finished, was cancelled or
 *   was replaced elsewhere, even back to the state it started in. There is no link to keep or
 *   open, so a later pending sign-in is never offered a link it did not start.
 */
export function signInLinkFor(
  signIns: readonly ShapingSignInView[],
  connection: string,
  reply: { url: string; attempt: number },
  moves: number,
): ShaperSignInLink | null {
  const now = signInPositionIn(signIns, connection);
  const { url, attempt } = reply;
  if (now.state === "pending" && now.attempt === attempt) return { url, attempt, seenPending: true, waitingIn: null };
  return moves === 0 || olderAttempt(now, attempt) ? { url, attempt, seenPending: false, waitingIn: now } : null;
}

/**
 * Whether `position` shows an attempt pending that began before `attempt`. One daemon numbers its
 * attempts in the order it begins them, and lists them in that order, so while the list shows an
 * older attempt, `attempt`'s own event has yet to arrive.
 */
function olderAttempt(position: SignInPosition, attempt: number): boolean {
  return position.state === "pending" && position.attempt !== null && position.attempt < attempt;
}

/**
 * The links a window keeps once a reply hands it `link` for `connection`. A link replaces an
 * earlier attempt's on that connection, never a later one's: two rows that share a connection can
 * each send Sign in, the later attempt replaces the earlier at the daemon, and the earlier reply
 * may land last, with no link or with one still waiting for its event. Either way the later
 * attempt's link stays. Whatever is held still ends through `signInLinksAfter` once the list can
 * no longer show its own attempt pending. Returns `current` itself when nothing is kept.
 *
 * Attempt order holds within one daemon. A link left waiting for its event when the daemon
 * restarted can outrank the new daemon's numbers, which start at a random point. It is never
 * offered, as no list shows its attempt again, but until the list leaves pending it keeps the new
 * daemon's link from being held, and the row reads as pending elsewhere and offers Sign in.
 */
export function signInLinkHeld(
  current: Readonly<Record<string, ShaperSignInLink>>,
  connection: string,
  link: ShaperSignInLink | null,
): Readonly<Record<string, ShaperSignInLink>> {
  return signInLinkKept(current, connection, link) ? { ...current, [connection]: link } : current;
}

/**
 * Whether `signInLinkHeld` keeps `link`: there is one, and no later attempt's link is held on its
 * connection. A reply whose link is not kept started an attempt a later one already replaced, so
 * it opens no page and shows no refusal: its URL would end on the callback's "The sign-in did not
 * finish." page.
 */
export function signInLinkKept(
  current: Readonly<Record<string, ShaperSignInLink>>,
  connection: string,
  link: ShaperSignInLink | null,
): link is ShaperSignInLink {
  if (!link) return false;
  const held = Object.hasOwn(current, connection) ? current[connection]! : null;
  return !held || held.attempt <= link.attempt;
}

const SIGN_IN_ROW_PREFIX = "row:";
const SIGN_IN_CONNECTION_PREFIX = "connection:";

/** The key of a shaper row's sign-in controls: their busy state and refusals live under it. */
export function signInRowKey(shaper: string): string {
  return `${SIGN_IN_ROW_PREFIX}${shaper}`;
}

/**
 * The key of a connection's own controls: an unused entry's Sign out, and the busy state of every
 * Cancel sign-in or Sign out of that connection, whichever row or entry sent it.
 */
export function signInConnectionKey(connection: string): string {
  return `${SIGN_IN_CONNECTION_PREFIX}${connection}`;
}

/** The shaper id a row control's key names, or null for an unused entry's connection key. */
export function signInRowShaper(key: string): string | null {
  return key.startsWith(SIGN_IN_ROW_PREFIX) ? key.slice(SIGN_IN_ROW_PREFIX.length) : null;
}

/**
 * A connection in a state, as one comparable string: what a refusal is shown against. A pending
 * one names its attempt too, so a refusal about one pending sign-in goes once another replaces it.
 */
export function signInSubject(connection: string | null, state: SignInListState, attempt: number | null = null): string {
  const pending = state === "pending" && attempt !== null ? `@${attempt}` : "";
  return `${connection ?? ""}|${state}${pending}`;
}

/** The connection a sign-in control acts on: a row's is the one whose `shapers` names it. */
export function signInControlConnection(signIns: readonly ShapingSignInView[], key: string): string | null {
  return key.startsWith(SIGN_IN_ROW_PREFIX) ? signInForShaper(signIns, key.slice(SIGN_IN_ROW_PREFIX.length))?.id ?? null
    : key.startsWith(SIGN_IN_CONNECTION_PREFIX) ? key.slice(SIGN_IN_CONNECTION_PREFIX.length) : null;
}

/** Whether a link not yet seen pending may still see its attempt pending at `position`. */
function stillWaiting(position: SignInPosition, link: ShaperSignInLink): boolean {
  return (link.waitingIn !== null && samePosition(position, link.waitingIn)) || olderAttempt(position, link.attempt);
}

/** Whether `signIns` shows the attempt `link` started as the one pending on its connection. */
function linkPending(signIns: readonly ShapingSignInView[], connection: string, link: ShaperSignInLink): boolean {
  // Only a pending entry names an attempt, so a match is that attempt pending.
  return signInAttemptIn(signIns, connection) === link.attempt;
}

/**
 * The links a window keeps for its pending sign-ins after the list changes. A link lives while
 * the list shows its own attempt pending on its connection. One not yet seen pending is kept while
 * the list still shows the position it was stored in, or an attempt pending that began before its
 * own, so a reply that lands before its event, or before the events of the attempts ahead of it,
 * does not lose it. It is dropped at the first other position that is not its attempt. Once seen
 * pending, any other position ends it: another state, none, or another attempt pending, as when
 * another window's sign-in replaced it. Returns `current` itself when nothing changed.
 */
export function signInLinksAfter(
  current: Readonly<Record<string, ShaperSignInLink>>,
  signIns: readonly ShapingSignInView[],
): Readonly<Record<string, ShaperSignInLink>> {
  let changed = false;
  const next: Record<string, ShaperSignInLink> = {};
  for (const [connection, link] of Object.entries(current)) {
    if (linkPending(signIns, connection, link)) {
      if (link.seenPending) next[connection] = link;
      else { next[connection] = { ...link, seenPending: true, waitingIn: null }; changed = true; }
    } else if (!link.seenPending && stillWaiting(signInPositionIn(signIns, connection), link)) {
      next[connection] = link;
    } else {
      changed = true;
    }
  }
  return changed ? next : current;
}

/**
 * The authorization URL each row may offer, by connection: only a held link whose own attempt is
 * the one the list shows pending. A link still waiting for its event, or one whose sign-in another
 * window replaced in the list just drawn, offers nothing, so a row never opens or copies a link
 * that would end on the callback's "The sign-in did not finish." page.
 */
export function signInLinksShown(
  held: Readonly<Record<string, ShaperSignInLink>>,
  signIns: readonly ShapingSignInView[],
): Readonly<Record<string, string>> {
  const shown: Record<string, string> = {};
  for (const [connection, link] of Object.entries(held)) {
    if (linkPending(signIns, connection, link)) shown[connection] = link.url;
  }
  return shown;
}

/**
 * What a sign-in control's refusal is about: the connection the control acts on and the state
 * the list shows for it, as one comparable string. A row's control (`row:<shaper id>`) acts on
 * the connection whose `shapers` names it; an unused entry's (`connection:<id>`) on that id.
 */
export function signInControlSubject(signIns: readonly ShapingSignInView[], key: string): string {
  const connection = signInControlConnection(signIns, key);
  return signInSubject(connection, signInStateIn(signIns, connection), signInAttemptIn(signIns, connection));
}

/**
 * Whether a refusal that just landed still describes its row. `target` is the connection the
 * request acted on as it was sent: a Sign out's connection, or the connection a row named when
 * its Sign in went out, null when it named none. The refusal no longer applies once the row names
 * another connection than the one targeted, such as after another window changed the shaper's
 * scope, or once that connection changed state while the request was in flight.
 */
export function signInRefusalApplies(
  request: { sent: SignInMoves; target: string | null },
  now: { moves: SignInMoves; signIns: readonly ShapingSignInView[]; key: string },
): boolean {
  const current = signInControlConnection(now.signIns, now.key);
  if (request.target !== null && current !== request.target) return false;
  return !signInMovedSince(request.sent, now.moves, request.target ?? current);
}

/**
 * What each listed shaper signs in to, by id, as one comparable string: its `auth` target's URL,
 * scope and issuer, or null for a shaper that does not sign in. Read from the definitions the
 * list draws, so it holds for a row whether or not the sign-in list has an entry for it. A shadowed
 * folder shaper is left out, as its row offers no sign-in; the registered one of that id is used.
 */
export function signInTargetsByShaper(groups: readonly ShapingListGroup[]): Readonly<Record<string, string | null>> {
  const targets: Record<string, string | null> = {};
  for (const row of groups.flatMap((group) => group.rows)) {
    if (row.duplicate || (row.origin === "discovered" && row.folderState === "shadowed") || Object.hasOwn(targets, row.id)) continue;
    const target = row.shaper ? shaperSignInTarget(row.shaper) : null;
    targets[row.id] = target ? canonicalJson(target) : null;
  }
  return targets;
}

/**
 * Whether a shaper row still signs in to what it did when a request went out. A refusal or a
 * link from before another window changed the shaper's URL, scope or issuer is about a
 * connection the row no longer has, whether or not the sign-in list names either one.
 */
export function signInTargetUnchanged(
  sent: Readonly<Record<string, string | null>>,
  now: Readonly<Record<string, string | null>>,
  shaper: string,
): boolean {
  return (Object.hasOwn(sent, shaper) ? sent[shaper] : null) === (Object.hasOwn(now, shaper) ? now[shaper] : null);
}

/** A sign-in control's refusal, with the subject it was shown against. */
export interface ShaperSignInRefusal {
  text: string;
  /** `signInControlSubject` while the refusal still applies. */
  subject: string;
  /**
   * For a row's refusal, what the shaper signed in to when it was shown, from
   * `signInTargetsByShaper`. Absent for an unused entry's, which names its connection itself.
   */
  target?: string | null;
}

/**
 * The refusals a window keeps after the list or the shaper definitions change. A refusal answers
 * one moment of its control's connection: once the list shows that connection in another state,
 * or the row's shaper on another connection, such as another window signing it in or out, the
 * refusal no longer describes the row and is dropped. A row's refusal is dropped too once its
 * shaper signs in to another URL, scope or issuer, which `targets` shows even when the list names
 * no connection for the row at either time. Returns `current` itself when nothing changed.
 */
export function signInRefusalsAfter(
  current: Readonly<Record<string, ShaperSignInRefusal>>,
  signIns: readonly ShapingSignInView[],
  targets?: Readonly<Record<string, string | null>>,
): Readonly<Record<string, ShaperSignInRefusal>> {
  let changed = false;
  const next: Record<string, ShaperSignInRefusal> = {};
  for (const [key, refusal] of Object.entries(current)) {
    const shaper = signInRowShaper(key);
    const retargeted = targets !== undefined && shaper !== null && refusal.target !== undefined
      && !signInTargetUnchanged({ [shaper]: refusal.target }, targets, shaper);
    if (!retargeted && signInControlSubject(signIns, key) === refusal.subject) next[key] = refusal;
    else changed = true;
  }
  return changed ? next : current;
}

/** A pending sign-in's link, as the window that started it holds it. */
export interface ShaperSignInLink {
  url: string;
  /** The attempt the link is for, from the sign-in reply, as the list's pending entry names it. */
  attempt: number;
  /** Whether the list has shown this attempt pending since the link arrived. */
  seenPending: boolean;
  /** Before then, the position the list showed when the link arrived, which it may keep showing. */
  waitingIn: SignInPosition | null;
}

// ---------------------------------------------------------------------------------------------
// Importing a manifest

export type ManifestReading =
  | { ok: true; shaper: Shaper; ignoredEnabled: boolean }
  | { ok: false; reason: string };

function issueText(issue: { path: PropertyKey[]; message: string; code: string } | undefined): string {
  if (!issue) return "The manifest is not a valid shaper.";
  const at = issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
  const message = issue.code === "unrecognized_keys" ? "This build does not recognise a field the manifest names." : issue.message;
  return `${at}${message}`;
}

/**
 * Read a pasted or chosen manifest the way the daemon will: `ShaperManifestSchema` first, so a
 * folder manifest pastes as it is, then the registered definition, which refuses what only a
 * folder can hold, such as a `./` command. A refusal names the field and why, credential rule
 * included, and nothing is sent. The manifest's own `enabled` does not apply to a registered
 * shaper: a save always stores it switched off.
 */
export function readShaperManifest(text: string): ManifestReading {
  if (text.trim() === "") return { ok: false, reason: "Paste a shaper manifest, or choose its file." };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: `This is not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const manifest = ShaperManifestSchema.safeParse(json);
  if (!manifest.success) return { ok: false, reason: issueText(manifest.error.issues[0]) };
  const { enabled, ...definition } = manifest.data;
  const shaper = ShaperSchema.safeParse(definition);
  if (!shaper.success) return { ok: false, reason: issueText(shaper.error.issues[0]) };
  return { ok: true, shaper: shaper.data, ignoredEnabled: enabled !== undefined };
}

// ---------------------------------------------------------------------------------------------
// Reading a dry run's reply

/** One injected entry, as `POST /api/shaping/test` answers it (`ShapingInjectedEntry`). */
const ShapingInjectedEntryReplySchema = z.object({
  shaperId: z.string(),
  label: z.string(),
  stage: z.string(),
  repo: z.string(),
  id: z.string(),
  title: z.string().nullable(),
  path: z.string().nullable(),
  body: z.string(),
  truncated: z.boolean(),
  omittedBytes: z.number().int().nonnegative(),
});

/** The dry run's whole reply, `ShapingRun`: every field present, none supplied by the reader. */
const ShapingRunReplySchema = z.object({
  summary: TaskShapingSchema.nullable(),
  section: z.string(),
  entries: z.array(ShapingInjectedEntryReplySchema),
  // Optional: a daemon from before routing answers without it, and a run with no router has none.
  skills: z.array(ShapingSkillSummarySchema).optional(),
});

/**
 * A dry run's success reply, or null when it is not a complete run. Nothing is filled in: a
 * reply missing its summary, section or entries is a broken contract, and drawing it as a run
 * that adds nothing would hide that.
 */
export function readShapingRun(data: unknown): ShapingRun | null {
  const parsed = ShapingRunReplySchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------------------------
// One row's controls

/** What a row's controls read besides the row: the panel's write state and the view. */
export interface ShapingRowState {
  /** No write may be sent: the config has not arrived, the stream is not ready, or a write is pending. */
  busy: boolean;
  /** Controls whose request still awaits its answer. */
  locked: ReadonlySet<string>;
  /** Rows an accepted write left at a revision the view does not show yet. */
  awaitingRevision: ReadonlySet<string>;
  config: ShapingConfigView | null;
  /** Whether the daemon says it binds a folder shaper's dry run to its manifest. */
  folderDryRun?: boolean;
}

/** What a dry run of a row is bound to: a registered shaper's revision, or a folder shaper's manifest. */
export type ShapingDryRunBinding = { expect: string } | { manifest: string };

/**
 * Every rule a row's controls follow, in one place, so the compact line and the row's Details
 * never disagree about what may be clicked: the On switch, its tooltip and the intent it sends,
 * the moves, Remove and Dry run.
 */
export interface ShapingRowControls {
  /** The key the row's writes go under, and its outcomes are shown against. */
  key: string;
  /** A shaper found in the shapers folder rather than registered. */
  found: boolean;
  /** Whether the row draws an On switch at all: a shadowed folder shaper has nothing to switch. */
  switchable: boolean;
  /** Whether it may be switched as it stands: an entry that cannot run may only be switched off. */
  canSwitch: boolean;
  /** An accepted write left the row at a revision the view does not show yet. */
  awaitingUpdate: boolean;
  /** No action here can say which definition it acts on. */
  unbound: boolean;
  /** This row's own write still awaits its answer, or no write may be sent. */
  rowBusy: boolean;
  /** A move in this row's stage still awaits its answer, or the row is busy. */
  stageBusy: boolean;
  switchDisabled: boolean;
  switchTooltip: string;
  /** The intent a click on the switch sends. */
  switchIntent: Extract<ShapingIntent, { kind: "enable" }>;
  /** Whether the row offers moves: registered shapers within a stage. */
  movable: boolean;
  /** Whether the row offers Dry run, and what it is bound to. Null for a row that offers none. */
  dryRun: ShapingDryRunBinding | null;
  /** Whether the row offers Remove: registered shapers only. */
  removable: boolean;
}

/**
 * The rules for one row, lifted from the row itself so the compact line that owns the switch and
 * the Details that own the rest read the same answers. Nothing here is new: each rule is the one
 * the row followed before it was split.
 */
export function shapingRowControls(entry: ShapingListRow, group: ShapingListGroup, state: ShapingRowState): ShapingRowControls {
  const key = `row:${entry.id}`;
  const found = entry.origin === "discovered";
  // A shadowed folder shaper has nothing to switch: its id's stored choice is the registered one's.
  const switchable = !(found && entry.folderState === "shadowed");
  // An entry that cannot run may only be switched off, never on (`plan.md`).
  const canSwitch = entry.on || entry.problem === null;
  // Without the daemon's revision nothing here can say which definition it acts on: a view from
  // a daemon older than this dashboard carries none, and an import still being drawn has none yet.
  // A write that changed it was accepted, but the revision it now has has not reached the view:
  // any action here would name an older one and be refused, so none is offered until it arrives.
  const awaitingUpdate = state.awaitingRevision.has(key);
  // A folder shaper has no stored revision: switching it on is bound to the manifest's hash instead.
  // Switching off needs no hash, so a shaper stored on whose folder is now refused, or whose
  // manifest can no longer be read, can always be switched off.
  const unbound = found ? entry.manifest === null && !entry.on : entry.revision === null || awaitingUpdate;
  // This row's own write still awaits its answer: none of its writes is offered until it arrives.
  const rowBusy = state.busy || state.locked.has(key);
  // A move in this stage still awaits its answer: no other row here moves until it arrives.
  const stageBusy = rowBusy || (group.stage !== null && state.locked.has(shapingStageLockKey(group.stage)));
  const switchTooltip = found && !unbound && canSwitch && entry.problem === null
    ? `Switch ${entry.label} ${entry.on ? "off" : "on"} immediately in every window. This choice is stored and always wins over the folder's manifest.`
    : awaitingUpdate
    ? "Waiting for the update that carries this shaper's latest change."
    : unbound
    ? "Unavailable until the daemon says which definition this is. Reload the page."
    : !canSwitch
    ? found ? "It cannot run as it is on disk, so it cannot be switched on." : "This build cannot run it, so it cannot be switched on."
    : entry.problem !== null
      ? found ? "Stored on, but it cannot run as it is on disk. Switch it off." : "Stored on, but this build never runs it. Switch it off."
      : `Switch ${entry.label} ${entry.on ? "off" : "on"} immediately in every window.`;
  const switchIntent: Extract<ShapingIntent, { kind: "enable" }> = found
    ? { kind: "enable", id: entry.id, enabled: !entry.on, manifest: entry.manifest ?? undefined }
    : { kind: "enable", id: entry.id, enabled: !entry.on, expect: entry.revision ?? undefined };
  // Only with the daemon's revision, or the manifest's hash: an optimistic import has neither yet,
  // and a dry run sent without one could run a replacement written before its frame arrives.
  const dryRun = shapingDryRunTarget(entry, group, state.awaitingRevision, state.folderDryRun ?? false).binding;
  return {
    key, found, switchable, canSwitch, awaitingUpdate, unbound, rowBusy, stageBusy,
    switchDisabled: rowBusy || !canSwitch || unbound,
    switchTooltip,
    switchIntent,
    movable: group.stage !== null && !found,
    dryRun,
    removable: !found,
  };
}

// ---------------------------------------------------------------------------------------------
// Run all

/** One switched-on shaper Run all dry-runs, and what that run is bound to. */
export interface ShapingRunTarget {
  id: string;
  label: string;
  binding: ShapingDryRunBinding;
}

/** A switched-on shaper Run all leaves out, and why. */
export interface ShapingRunSkip {
  id: string;
  label: string;
  reason: string;
}

/** The key a result is kept under: a result for a replaced definition no longer matches it. */
export function shapingRunKey(target: { id: string; binding: ShapingDryRunBinding }): string {
  return "expect" in target.binding ? `${target.id}@revision:${target.binding.expect}` : `${target.id}@manifest:${target.binding.manifest}`;
}

/** Said for a folder shaper when the daemon does not say it binds a dry run to a manifest. */
export const FOLDER_DRY_RUN_UNBOUND = "This Mission Control does not say it binds a folder shaper's dry run to the manifest shown here, so it is not dry-run. Restart Mission Control on the current version.";

/**
 * Whether a row can be dry-run now, and what the run is bound to, or why not: the one owner of
 * that rule, read by the row's Dry run and by Run all alike. A registered shaper is bound to the
 * revision the view shows, and waits while the view has not caught up with a write. A folder
 * shaper is bound to its manifest's hash, only while its scan is `ok`, and only against a daemon
 * that says it enforces that binding (`folderDryRun`): an older one would drop the hash and run
 * whatever the folder holds then. An entry this build cannot run is never dry-run.
 */
export function shapingDryRunTarget(
  row: ShapingListRow,
  group: ShapingListGroup,
  awaitingRevision: ReadonlySet<string>,
  folderDryRun: boolean,
): { binding: ShapingDryRunBinding; reason: null } | { binding: null; reason: string } {
  const no = (reason: string) => ({ binding: null, reason }) as const;
  if (group.stage === null) return no(row.problem ?? "It cannot run.");
  if (row.origin === "discovered") {
    if (row.folderState !== "ok" || row.manifest === null) return no(row.problem ?? "Its manifest could not be read.");
    return folderDryRun ? { binding: { manifest: row.manifest }, reason: null } : no(FOLDER_DRY_RUN_UNBOUND);
  }
  if (row.revision === null) return no("The daemon did not say which definition it is. Reload the page.");
  if (awaitingRevision.has(`row:${row.id}`)) return no("Waiting for the update that carries its latest change.");
  return { binding: { expect: row.revision }, reason: null };
}

/**
 * The switched-on shapers Run all calls, in run order, and those it leaves out with the reason
 * `shapingDryRunTarget` gives.
 */
export function runAllTargets(
  groups: readonly ShapingListGroup[],
  awaitingRevision: ReadonlySet<string> = new Set(),
  folderDryRun = false,
): { targets: ShapingRunTarget[]; skipped: ShapingRunSkip[] } {
  const targets: ShapingRunTarget[] = [];
  const skipped: ShapingRunSkip[] = [];
  for (const group of groups) {
    for (const row of group.rows) {
      if (!row.on || row.duplicate) continue;
      const { id, label } = row;
      const target = shapingDryRunTarget(row, group, awaitingRevision, folderDryRun);
      if (target.binding) targets.push({ id, label, binding: target.binding });
      else skipped.push({ id, label, reason: target.reason });
    }
  }
  return { targets, skipped };
}

/** What became of one shaper's run in Run all. */
export type ShapingRunAllResult = {
  /** The definition the run was bound to (`shapingRunKey`). */
  key: string;
  /** When the result was recorded, epoch milliseconds. */
  at: number;
  /** The repository it ran against: a result for another one says nothing of the one picked now. */
  repository: string;
} & (
  | { state: "running" }
  /** The daemon answered with a run: the shaper's own outcome, or null when it did not apply. */
  | { state: "ran"; summary: ShapingShaperSummary | null; entries: number }
  /** The request failed or was refused, as a definition that changed since it was shown is. */
  | { state: "refused"; reason: string }
  | { state: "stopped" }
);

/**
 * Why a result no longer describes the shaper and repository shown now, or null while it does:
 * the shaper's definition changed since it ran, or another repository is picked.
 */
export type ShapingRunStale = "definition" | "repository" | "folder" | "folder-unread" | null;

/**
 * Whether `result` still describes `target` run against `repository`. A folder shaper can change
 * or go on disk with nothing written here, so its result also waits for a read of the folder
 * that began after it (`folderScannedAt`): until then the manifest shown may already be gone.
 */
export function shapingRunStale(
  result: ShapingRunAllResult,
  target: { id: string; binding: ShapingDryRunBinding },
  repository: string,
  folderScannedAt: number | null = null,
  folderReadFailed = false,
): ShapingRunStale {
  if (result.key !== shapingRunKey(target)) return "definition";
  if (result.repository !== repository.trim()) return "repository";
  if ("manifest" in target.binding && result.state !== "running") {
    // A failed read leaves only an older reading, which may no longer be what is on disk.
    if (folderReadFailed) return "folder-unread";
    if (folderScannedAt === null || folderScannedAt < result.at) return "folder";
  }
  return null;
}

/** One shaper's result as a line reads it. */
export function runAllResultText(label: string, result: ShapingRunAllResult | undefined, stale: ShapingRunStale): { state: "ok" | "warn" | "idle"; text: string } {
  if (!result) return { state: "idle", text: `${label}: not run yet.` };
  // A refusal says what happened, and why, whatever changed since: a folder whose manifest was
  // replaced is exactly what it reports, and Run all again is the way on.
  if (result.state === "refused") return { state: "warn", text: `${label}: not run. ${result.reason}` };
  if (stale === "definition") return { state: "idle", text: `${label}: changed since it was run. Run all again.` };
  if (stale === "repository") return { state: "idle", text: `${label}: last run against another repository. Run all again for this one.` };
  if (stale === "folder") return { state: "idle", text: `${label}: checking that the shapers folder still holds what ran…` };
  if (stale === "folder-unread") return { state: "idle", text: `${label}: the shapers folder could not be read just now, so this answer is not counted until it is.` };
  switch (result.state) {
    case "running": return { state: "idle", text: `${label}: running…` };
    case "stopped": return { state: "idle", text: `${label}: stopped before it finished.` };
    case "ran": {
      const summary = result.summary;
      // A dry run runs the shaper whatever its kinds and repositories (`resolveShaperById`), so a
      // run with no record of it is not a scope; it is no evidence that it answers either.
      if (!summary) return { state: "idle", text: `${label}: the run kept no record of it, so it did not answer here.` };
      const outcome = SHAPER_OUTCOME_WORDS[summary.outcome];
      const added = `${result.entries} ${result.entries === 1 ? "entry" : "entries"}`;
      const time = `${summary.durationMs.toLocaleString()} ms`;
      if (summary.outcome === "ok") return { state: "ok", text: `${label}: ${outcome}, ${added}, ${time}.` };
      return { state: "warn", text: `${label}: ${outcome}, ${time}.${summary.reason ? ` ${summary.reason}` : ""}` };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The last shaped launch

/** The newest launch any task's current record describes. */
export interface ShapedLaunch {
  taskId: string;
  title: string;
  /** The task's repository, by its folder's name. */
  repository: string;
  sessionId: string;
  record: TaskShaping;
}

/**
 * The newest record by `at` among the tasks' current ones (`currentShaping`), with the task's
 * title, repository and session. A record left by an earlier delivery does not count.
 */
export function latestShapedLaunch(tasks: readonly Task[]): ShapedLaunch | null {
  let newest: ShapedLaunch | null = null;
  for (const task of tasks) {
    const record = currentShaping(task);
    if (!record?.sessionId || (newest && newest.record.at >= record.at)) continue;
    const repository = task.repoRoot.split("/").filter(Boolean).at(-1) ?? task.repoRoot;
    newest = { taskId: task.id, title: task.title, repository, sessionId: record.sessionId, record };
  }
  return newest;
}

// ---------------------------------------------------------------------------------------------
// The checklist

export type ShapingCheckState = "ok" | "warn" | "idle";

export type ShapingCheckId = "flags" | "found" | "switched-on" | "signed-in" | "environment" | "dry-run" | "last-launch";

/** One line under a check. A sign-in line carries what its controls need. */
export type ShapingCheckLine =
  | { kind: "text"; key: string; state: ShapingCheckState; text: string }
  | {
    kind: "sign-in";
    key: string;
    state: ShapingCheckState;
    /** What the connection is called here: its host and scope, never a shaper's label. */
    label: string;
    /** The switched-on shaper a Sign in starts from: the daemon derives the connection from it. */
    shaper: string;
    row: ShaperSignInRow;
    /** Where this line's busy state and refusals live. */
    controlKey: string;
  };

/** The control beside a check that fixes it. */
export type ShapingCheckFix =
  | { kind: "import" }
  | { kind: "flag"; flag: string }
  | { kind: "run-all" }
  /** Switch on, from the check, the shapers that could run: each is the row's own switch, under its rules. */
  | { kind: "switch-on"; ids: string[] }
  | { kind: "open-session"; sessionId: string; live: boolean };

export interface ShapingCheck {
  id: ShapingCheckId;
  state: ShapingCheckState;
  title: string;
  detail: string;
  lines: ShapingCheckLine[];
  fix: ShapingCheckFix | null;
}

export interface ShapingVerdict {
  /** `pending`: nothing is wrong, but no current dry run has shown every shaper answering yet. */
  state: "ready" | "attention" | "pending" | "empty";
  title: string;
}

/** What the checklist reads. All of it is already in the window: nothing here is fetched. */
export interface ShapingChecklistInput {
  /** Null while the config has not arrived. */
  config: ShapingConfigView | null;
  discovered: readonly DiscoveredShaper[];
  folder: ShapingFolderStatus | null;
  references: ShapingReferenceStatus;
  flags: { shaping: boolean; signIn: boolean };
  signIns: readonly ShapingSignInView[];
  links: Readonly<Record<string, string>>;
  awaitingRevision?: ReadonlySet<string>;
  /** Whether the daemon says it binds a folder shaper's dry run to its manifest. */
  folderDryRun?: boolean;
  /** When the latest read of the shapers folder began, or null before the first or after a failed one. */
  folderScannedAt?: number | null;
  /** The latest read of the shapers folder failed. */
  folderReadFailed?: boolean;
  /** Run all's results by shaper id, whether it is running, and why it could not start, if so. */
  runAll: {
    results: Readonly<Record<string, ShapingRunAllResult>>;
    running: boolean;
    problem?: string | null;
    /** The repository picked now: a result from another one is stale. */
    repository?: string;
  };
  launch: ShapedLaunch | null;
  /** Whether the last launch's session is still open, so Open can go to it. */
  launchLive: boolean;
  now: number;
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** The host and scope a connection is named by on the checklist. */
export function signInCheckLabel(url: string, scope: string): string {
  let host = url;
  try { host = new URL(url).host; } catch { /* named as written */ }
  return `${host}, scope ${scope}`;
}

/**
 * "Is task shaping working?": the ordered checks, each with what it found and the control that
 * fixes it, and the verdict they add up to. One pure function over what the window holds, so a
 * static render can show every state and the panel and its tests read the same answer.
 */
export function shapingChecklist(input: ShapingChecklistInput): { verdict: ShapingVerdict; checks: ShapingCheck[] } {
  const config = input.config;
  const groups = config ? shapingList(config, input.discovered) : [];
  const rows = groups.flatMap((group) => group.rows.map((row) => ({ row, group }))).filter(({ row }) => !row.duplicate);
  const runnable = rows.filter(({ group }) => group.stage !== null);
  const on = runnable.filter(({ row }) => row.on);
  const registered = config ? new Set(config.shapers.map((entry) => entry.id)).size : 0;
  const onDisk = input.discovered.length;
  const checks: ShapingCheck[] = [];

  // 1. Feature flags.
  const marked = on.filter(({ row }) => row.shaper !== null && shaperSignInTarget(row.shaper) !== null);
  const signInFlag = input.flags.signIn
    ? "Shaper sign-in is on, so a shaper that signs in is called once you sign in."
    : marked.length > 0
      ? `Shaper sign-in is off, so ${marked.length === 1 ? "the switched-on shaper that signs in is" : `the ${marked.length} switched-on shapers that sign in are`} not called.`
      : "Shaper sign-in is off. No switched-on shaper signs in, so none needs it.";
  checks.push({
    id: "flags",
    state: !input.flags.shaping || (!input.flags.signIn && marked.length > 0) ? "warn" : "ok",
    title: input.flags.shaping ? "Task shaping is on" : "Task shaping is off",
    detail: input.flags.shaping ? signInFlag : "No shaper is called while the Task shaping feature flag is off.",
    lines: [],
    fix: !input.flags.shaping ? { kind: "flag", flag: "task-shaping" }
      : !input.flags.signIn && marked.length > 0 ? { kind: "flag", flag: SHAPER_SIGN_IN_FLAG_ID } : null,
  });

  // 2. Shapers found.
  const problems = rows.filter(({ row, group }) => group.stage === null && row.problem !== null);
  const total = registered + onDisk;
  checks.push({
    id: "found",
    state: config === null || total === 0 ? "idle" : problems.length > 0 ? "warn" : input.folderReadFailed ? "idle" : "ok",
    title: config === null ? "Reading the shapers…" : total === 0 ? "No shapers found" : `${plural(total, "shaper", "shapers")} found`,
    detail: config === null ? "" : total === 0
      ? input.folder ? `Import a manifest, or put a shaper's folder in ${input.folder.path}.` : "Import a manifest to add one."
      : `${plural(registered, "registered", "registered")}, ${onDisk} found on disk in the shapers folder.`,
    lines: [
      // The folder could not be read just now: what IT installed since the last good read is not
      // known, so the list above may be missing a shaper or still showing one that is gone.
      ...(input.folderReadFailed ? [{ kind: "text" as const, key: "found:folder-unread", state: "idle" as const, text: FOLDER_UNREAD_TEXT }] : []),
      ...problems.map(({ row }) => ({
        kind: "text" as const, key: `found:${row.id}`, state: "warn" as const,
        text: `${row.label}: ${row.origin === "discovered" && row.folderState ? `${FOLDER_STATE_LABEL[row.folderState]}. ` : ""}${row.problem}`,
      })),
    ],
    fix: config !== null && total === 0 ? { kind: "import" } : null,
  });

  // 3. Switched on.
  const off = runnable.filter(({ row }) => !row.on);
  checks.push({
    id: "switched-on",
    state: runnable.length === 0 ? "idle" : on.length === 0 ? "warn" : "ok",
    title: runnable.length === 0 ? "Nothing to switch on" : `${on.length} of ${runnable.length} switched on`,
    detail: runnable.length === 0 ? "No shaper here can run yet."
      : on.length === 0 ? "No shaper is called at dispatch. Switch one on here, or from its line in the list."
      : off.length === 0 ? "Every shaper that can run is called at dispatch."
      : `Off: ${off.map(({ row }) => row.label).join(", ")}.`,
    lines: [],
    // With none on, nothing is called: the fix is to switch one on, from here. With some on, a
    // shaper left off may be the operator's choice, so it is named and no fix is pressed on it.
    fix: on.length === 0 && runnable.length > 0 ? { kind: "switch-on", ids: off.map(({ row }) => row.id) } : null,
  });

  // 4. Signed in: one line per connection a switched-on shaper names.
  const signInLines: ShapingCheckLine[] = [];
  const seen = new Set<string>();
  // Shapers a missing sign-in keeps from being called, counted per shaper rather than per connection.
  let notCalled = 0;
  for (const { row } of marked) {
    const target = shaperSignInTarget(row.shaper!)!;
    const view = signInForShaper(input.signIns, row.id);
    if (!input.flags.signIn || view?.state !== "signed_in") notCalled += 1;
    // One line per connection: the list's entry once the daemon names it, and before then the
    // target itself, so two shapers signing in to one server never draw two sets of controls.
    const dedupe = view ? `connection:${view.id}` : `target:${canonicalJson(target)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const signInRow = signInConnectionRow(view, { enabled: input.flags.signIn, links: input.links, now: input.now });
    signInLines.push({
      kind: "sign-in", key: `sign-in:${dedupe}`,
      state: signInRow.kind === "status" && signInRow.state === "signed_in" ? "ok" : "warn",
      label: signInCheckLabel(view?.url ?? target.url, view?.scope ?? target.scope),
      shaper: row.id, row: signInRow,
      controlKey: view ? signInConnectionKey(view.id) : signInRowKey(row.id),
    });
  }
  const signedIn = signInLines.filter((line) => line.state === "ok").length;
  checks.push({
    id: "signed-in",
    state: signInLines.length === 0 ? "idle" : signedIn === signInLines.length ? "ok" : "warn",
    title: signInLines.length === 0 ? "No sign-in needed" : signedIn === signInLines.length ? "Signed in" : `${signedIn} of ${plural(signInLines.length, "sign-in", "sign-ins")} held`,
    detail: signInLines.length === 0 ? "No switched-on shaper signs in." : input.flags.signIn ? "" : SIGN_IN_OFF_TEXT,
    lines: signInLines,
    fix: null,
  });

  // 5. Environment variables a switched-on shaper names, reported unset. A name the daemon has
  // not reported on is neither set nor unset: until it says, the check waits rather than passing.
  const unset: ShapingCheckLine[] = [];
  const unknown: ShapingCheckLine[] = [];
  let named = 0;
  for (const { row } of on) {
    if (!row.shaper) continue;
    const status = shaperEnvironmentStatus(row.shaper, input.references);
    named += status.length;
    const missing = status.filter((entry) => entry.status === "unset").map((entry) => entry.name);
    if (missing.length > 0) unset.push({ kind: "text", key: `env:${row.id}`, state: "warn", text: `${row.label}: ${missing.join(", ")} not set.` });
    const unreported = status.filter((entry) => entry.status === null).map((entry) => entry.name);
    if (unreported.length > 0) {
      unknown.push({ kind: "text", key: `env-unknown:${row.id}`, state: "idle", text: `${row.label}: ${unreported.join(", ")} not reported yet.` });
    }
  }
  checks.push({
    id: "environment",
    state: named === 0 ? "idle" : unset.length > 0 ? "warn" : unknown.length > 0 ? "idle" : "ok",
    title: named === 0 ? "No environment variables named"
      : unset.length > 0 ? "Environment variables not set"
      : unknown.length > 0 ? "Checking environment variables…"
      : "Environment variables set",
    detail: named === 0 ? "No switched-on shaper names one."
      : unset.length > 0 ? "Set each one where Mission Control is started, then restart it."
      : unknown.length > 0 ? "Mission Control has not said yet whether each one is set."
      : "Every variable a switched-on shaper names is set.",
    lines: [...unset, ...unknown],
    fix: null,
  });

  // 6. Dry run results.
  const { targets, skipped } = runAllTargets(groups, input.awaitingRevision, input.folderDryRun ?? false);
  const runLines: ShapingCheckLine[] = targets.map((target) => {
    const result = input.runAll.results[target.id];
    const line = runAllResultText(target.label, result,
      result === undefined ? null
        : shapingRunStale(result, target, input.runAll.repository ?? "", input.folderScannedAt ?? null, input.folderReadFailed ?? false));
    return { kind: "text", key: `run:${target.id}`, ...line };
  });
  for (const skip of skipped) runLines.push({ kind: "text", key: `run:${skip.id}`, state: "warn", text: `${skip.label}: not run. ${skip.reason}` });
  // A Run all that could not read the list to start from says so first, rather than reading as
  // a run that was never started.
  if (input.runAll.problem) runLines.unshift({ kind: "text", key: "run:problem", state: "warn", text: input.runAll.problem });
  const ran = runLines.filter((line) => line.state !== "idle");
  checks.push({
    id: "dry-run",
    state: targets.length === 0 && skipped.length === 0 ? "idle"
      : runLines.some((line) => line.state === "warn") ? "warn"
      : ran.length === runLines.length ? "ok" : "idle",
    title: input.runAll.running ? "Dry-running the switched-on shapers…"
      : input.runAll.problem ? "Run all could not start"
      : targets.length === 0 && skipped.length === 0 ? "Nothing to dry-run"
      : ran.length === 0 ? "Not dry-run in this window yet" : "Dry run results",
    detail: "Run all runs each switched-on shaper alone against one repository, one after another, and saves nothing. It does not show what a dispatch would add from the other shapers.",
    lines: runLines,
    // While a run is going its Stop stays, even once no shaper is left to start another.
    fix: targets.length > 0 || input.runAll.running ? { kind: "run-all" } : null,
  });

  // 7. The last shaped launch.
  const launch = input.launch;
  checks.push({
    id: "last-launch",
    state: !launch ? "idle" : launch.record.state === "ok" ? "ok" : "warn",
    title: !launch ? "No shaped launch yet" : `Last shaped launch received ${shapingCountsLabel(launch.record)}`,
    detail: !launch ? "Once a task launches with a shaper switched on, what it received shows here."
      : `${launch.title} in ${launch.repository}, ${relativeTime(launch.record.at, input.now)}: ${shapingSummaryLine(launch.record)}.`,
    lines: [],
    fix: launch ? { kind: "open-session", sessionId: launch.sessionId, live: input.launchLive } : null,
  });

  return {
    verdict: shapingVerdict(config, total, on.length, notCalled, checks, input.folderReadFailed ?? false, input.folderScannedAt ?? null),
    checks,
  };
}

/** The shapers-found check's line while the shapers folder cannot be read. */
export const FOLDER_UNREAD_TEXT = "The shapers folder could not be read just now, so a shaper IT installed since may be missing here.";

/** The verdict before the panel's first read of the shapers folder has answered. */
export const FOLDER_FIRST_READ_VERDICT = "Reading the shapers folder before saying every shaper answers.";

/** The verdict while the shapers folder cannot be read. */
export const FOLDER_UNREAD_VERDICT = "Waiting to read the shapers folder again before saying every shaper answers.";

/** What a folder entry's scan state is called, on its row's chip and in the shapers-found check alike. */
export const FOLDER_STATE_LABEL = { ok: "Found on disk", invalid: "Invalid", refused: "Refused", shadowed: "Shadowed" } as const;

/** Each check's fixed name, which its list item carries for assistive technology and for specs. */
export const SHAPING_CHECK_NAMES: Readonly<Record<ShapingCheckId, string>> = {
  flags: "Feature flags",
  found: "Shapers found",
  "switched-on": "Switched on",
  "signed-in": "Signed in",
  environment: "Environment variables",
  "dry-run": "Dry run",
  "last-launch": "Last shaped launch",
};

function shapingVerdict(
  config: ShapingConfigView | null, total: number, on: number, notSignedIn: number, checks: readonly ShapingCheck[], folderReadFailed: boolean,
  folderScannedAt: number | null,
): ShapingVerdict {
  if (config === null) return { state: "empty", title: "Reading task shaping…" };
  if (total === 0) return { state: "empty", title: "Nothing is set up yet." };
  if (on === 0) return { state: "attention", title: "No shaper is switched on." };
  if (notSignedIn > 0) return { state: "attention", title: notSignedIn === 1 ? "One shaper is not being called." : `${notSignedIn} shapers are not being called.` };
  // Says what needs a look without claiming shaping runs: nothing here shows that until a dry run.
  if (checks.some((check) => check.state === "warn")) return { state: "attention", title: "Something here needs a look." };
  // Every switched-on shaper includes ones IT installed since the last good read of the folder:
  // while it cannot be read, there is no knowing that every one answered.
  if (folderReadFailed) return { state: "pending", title: FOLDER_UNREAD_VERDICT };
  // Before the first read answers, the folder's shapers are not known yet either.
  if (folderScannedAt === null) return { state: "pending", title: FOLDER_FIRST_READ_VERDICT };
  // Working means answering: until every switched-on shaper has a current dry run that answered,
  // the verdict says what is left to find out rather than that it works.
  if (checks.find((check) => check.id === "dry-run")?.state !== "ok") {
    return { state: "pending", title: "Set up. Run all to check that each shaper answers." };
  }
  return { state: "ready", title: "Task shaping is working." };
}
