import { useEffect, useRef, useState } from "react";
import { optsInToGuidanceMatching } from "@shared/guidance-matching.ts";
import {
  SHAPING_LIMIT_RANGES,
  shapingViewHasRevisions,
  type DiscoveredShaper,
  type ShapingConfigView,
  type ShapingFolderStatus,
  type ShapingIntent,
  type ShapingReferenceStatus,
} from "@shared/shaping.ts";
import {
  FOLDER_STATE_LABEL,
  moveIntent,
  runAllTargets,
  SHAPING_CHECK_NAMES,
  shaperEnvironmentStatus,
  shaperReach,
  shaperSignInRow,
  shapingChecklist,
  shapingList,
  shapingRowControls,
  signInConnectionKey,
  signInRowKey,
  unusedSignIns,
  type ShapedLaunch,
  type ShapingCheck,
  type ShapingCheckLine,
  type ShapingDryRunBinding,
  type ShapingListGroup,
  type ShapingListRow,
  type ShapingWriteOutcome,
  type ShaperSignInRow,
} from "../lib/shaping-settings.ts";
import { EarlierOutcomes, ShapingImportDialog, ShapingTestDialog, type ShapingTestRunner } from "./TaskShapingDialogs.tsx";
import { SHAPER_SIGN_IN_OFF, type ShaperSignInProps } from "../useShaperSignIn.ts";
import { RUN_ALL_IDLE, type ShapingRunAll } from "../useShapingRunAll.ts";
import { RepoCombobox } from "./RepoCombobox.tsx";
import { SignInControls } from "./SignInControls.tsx";
import { Tooltip } from "./Tooltip.tsx";

export type { ShaperSignInProps } from "../useShaperSignIn.ts";

const STAGE_COPY: Record<NonNullable<ShapingListGroup["stage"]> | "unsupported" | "folder", { title: string; hint: string }> = {
  gather: { title: "Gather", hint: "Read each repository and report facts and a summary. They run first." },
  select: { title: "Select", hint: "Choose guidance for the task, with what the gatherers found." },
  route: { title: "Route", hint: "Choose skills for the task once guidance is selected. Turn one names them, and Mission Control prompts the after-work ones when the work is complete." },
  unsupported: { title: "Not supported by this build", hint: "Kept exactly as stored and never called. Switch one off or remove it." },
  folder: {
    title: "Found on disk, not run",
    hint: "Shapers in the shapers folder that cannot run, and why. The folder is read again at the next dispatch.",
  },
};

/** The stages in run order, for the explainer line above the list. */
const STAGE_ORDER = ["gather", "select", "route"] as const;

const NO_DISCOVERED: readonly DiscoveredShaper[] = [];

const NO_LOCKS: ReadonlySet<string> = new Set();

const TRANSPORT_LABEL = { command: "Command", mcp: "MCP", http: "HTTP", builtin: "Built in" } as const;

/** What the compact line's badge says of a row's sign-in. */
const SIGN_IN_BADGE = {
  signed_in: "Signed in", signed_out: "Not signed in", pending: "Waiting for sign-in", renewing: "Renewing sign-in",
} as const;


/**
 * Settings > Task shaping, drawn from props alone so a static render can show any state. The
 * panel around it owns the event-stream state and the fetches.
 *
 * It opens on "Is task shaping working?", a checklist with the fix for each check beside it,
 * then the compact list: one line per shaper with its On switch, and the rest of the row under
 * Details. Every control writes on click, one write at a time, and shows its change at once; a
 * refused write rolls back and leaves the daemon's reason on the row that sent it.
 */
export function TaskShapingView({
  config,
  references = {},
  pending = null,
  errors = {},
  earlier = {},
  outcomeArrivals = {},
  outcomeSubjects = {},
  locked = NO_LOCKS,
  awaitingRevision = NO_LOCKS,
  onDismiss,
  ready = true,
  onSet,
  onTest,
  repositories,
  readFolderIds,
  discovered = NO_DISCOVERED,
  folder = null,
  signIn = SHAPER_SIGN_IN_OFF,
  shapingFlag = true,
  runAll = RUN_ALL_IDLE,
  launch = null,
  launchLive = false,
  onOpenSession,
  onOpenFlag,
  jumpAnchor = null,
  jumpRequestId = null,
  folderDryRun = false,
  folderScannedAt = null,
  folderReadFailed = false,
  now,
}: {
  /** Null while the config has not arrived. */
  config: ShapingConfigView | null;
  /** The shapers folder's entries, as the daemon's latest scan reported them. */
  discovered?: readonly DiscoveredShaper[];
  /** Where the folder scan looked, or null when the daemon has not said. */
  folder?: ShapingFolderStatus | null;
  references?: ShapingReferenceStatus;
  pending?: ShapingIntent | null;
  errors?: Record<string, string>;
  /** Older outcomes under each control, newest first, kept apart from its current one. */
  earlier?: Record<string, string[]>;
  /** When each control's latest outcome arrived, in arrival order. */
  outcomeArrivals?: Record<string, number>;
  /** The shaper each control's newest outcome was for. */
  outcomeSubjects?: Record<string, string>;
  /** Controls whose request still awaits its answer: each takes no new write until it arrives. */
  locked?: ReadonlySet<string>;
  /** Rows an accepted write left at a revision the view does not show yet. */
  awaitingRevision?: ReadonlySet<string>;
  /** Clears the outcomes shown under one control, for those drawn above the list. */
  onDismiss?: (key: string) => void;
  ready?: boolean;
  onSet: (intent: ShapingIntent, key: string) => Promise<ShapingWriteOutcome>;
  onTest: ShapingTestRunner;
  /** The repositories a dry run may pick from. */
  repositories: () => Promise<string[]>;
  /**
   * Reads, now, the ids of the shapers folder's shapers, or null when the read fails. Asked when
   * a removal is confirmed, so the confirmation can say that a folder shaper with the same id
   * stays switched off rather than taking over.
   */
  readFolderIds?: () => Promise<readonly string[] | null>;
  /** Shaper sign-in's state and actions. Without it every marked row reads as switched off. */
  signIn?: ShaperSignInProps;
  /** Whether the `task-shaping` flag is on. The panel is drawn only while it is, so this is for completeness. */
  shapingFlag?: boolean;
  /** This window's Run all. */
  runAll?: ShapingRunAll;
  /** The newest launch a task's current record describes, or null. */
  launch?: ShapedLaunch | null;
  /** Whether that launch's session is still open. */
  launchLive?: boolean;
  /** Opens a session, for the last launch's Open. */
  onOpenSession?: (sessionId: string) => void;
  /** Opens Settings > Feature flags at one flag, for the flags check. */
  onOpenFlag?: (flag: string) => void;
  /** A search jump not yet handled, so the shaper it names opens its Details before the page flashes it. */
  jumpAnchor?: string | null;
  jumpRequestId?: number | string | null;
  /**
   * Whether the daemon says it binds a folder shaper's dry run to the manifest shown. Without it
   * no folder shaper is dry-run here: an older daemon would drop the hash and run the folder's
   * current manifest, whatever it is.
   */
  folderDryRun?: boolean;
  /** When the latest read of the shapers folder began: a folder shaper's dry run counts only after one. */
  folderScannedAt?: number | null;
  /** The latest read of the shapers folder failed: no folder shaper's result counts until one succeeds. */
  folderReadFailed?: boolean;
  /** The clock the checklist reads, for a test to pin. */
  now?: number;
}): React.JSX.Element {
  const [importing, setImporting] = useState(false);
  // Numbers each opening of the import dialog. A save answers after the stream may already have
  // freed the dialog, and by then the operator may have closed it and opened a new one: the
  // answer closes only the dialog that sent it.
  const importSession = useRef(0);
  // How far the import outcomes had arrived when the dialog opened: any that arrives after it,
  // from a save sent by a dialog closed meanwhile and an earlier one arriving late included, is
  // shown in the open dialog, which covers the list.
  const importOpenedAt = useRef(0);
  const openImport = (): void => {
    importSession.current += 1;
    importOpenedAt.current = outcomeArrivals.import ?? 0;
    setImporting(true);
  };
  // Each of these is bound to the definition the operator was shown: when another window
  // replaces that shaper, the confirmation or dialog no longer applies to what is stored, and
  // the daemon refuses any intent still carrying the old revision or manifest.
  const [testing, setTesting] = useState<{ id: string; label: string; stage: string | null; guidanceMatching: boolean; binding: ShapingDryRunBinding } | null>(null);
  const [removing, setRemoving] = useState<{ id: string; revision: string | null; folder: boolean | null } | null>(null);
  // Which rows' Details the operator has open. A search jump to a row opens it in the same
  // render, before the page looks for the anchor to flash, so the jump lands on what it names.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const [jumpSeen, setJumpSeen] = useState<number | string | null>(null);
  const jumped = jumpAnchor?.startsWith("task-shaping/") ? jumpAnchor.slice("task-shaping/".length) : null;
  if (jumpRequestId !== null && jumpRequestId !== jumpSeen) {
    setJumpSeen(jumpRequestId);
    if (jumped !== null) setOpened((current) => new Set(current).add(jumped));
  }
  const setDetailsOpen = (id: string, open: boolean): void => {
    setOpened((current) => {
      if (current.has(id) === open) return current;
      const next = new Set(current);
      if (open) next.add(id); else next.delete(id);
      return next;
    });
  };
  const confirmRemoval = (entry: ShapingListRow): void => {
    setRemoving({ id: entry.id, revision: entry.revision, folder: null });
    if (!readFolderIds) return;
    void readFolderIds().then((ids) => setRemoving((current) => current?.id === entry.id && current.revision === entry.revision
      ? { ...current, folder: ids === null ? null : ids.includes(entry.id) } : current));
  };
  const busy = !ready || pending !== null || config === null;
  const groups = config ? shapingList(config, discovered) : [];
  const listed = new Set(groups.flatMap((group) => group.rows.map((entry) => `row:${entry.id}`)));
  const orphans = config === null ? [] : [...new Set([...Object.keys(errors), ...Object.keys(earlier)])]
    .filter((key) => key.startsWith("row:") && !listed.has(key)).sort();
  const count = (config?.shapers.length ?? 0) + (config ? discovered.length : 0);
  const rowState = { busy, locked, awaitingRevision, config, folderDryRun };
  const checklist = shapingChecklist({
    config, discovered, folder, references,
    flags: { shaping: shapingFlag, signIn: signIn.enabled },
    signIns: signIn.signIns, links: signIn.links, awaitingRevision, folderDryRun, folderScannedAt, folderReadFailed,
    runAll: { results: runAll.results, running: runAll.running, problem: runAll.problem, repository: runAll.repository },
    launch, launchLive, now: now ?? Date.now(),
  });
  const runnable = runAllTargets(groups, awaitingRevision, folderDryRun).targets.length;

  const row = (entry: ShapingListRow, group: ShapingListGroup, at: number): React.JSX.Element => {
    if (entry.duplicate) {
      // A repeat of an id an earlier entry owns: information only. Every intent naming this id,
      // and every revision, belongs to the owning row, so no control here can act on it.
      return (
        <div className="shaping-row" key={`${entry.id}:repeat:${at}`} role="group" aria-label={`${entry.label} (repeated id)`}>
          <div className="shaping-row-copy">
            <div className="shaping-row-title">
              <strong>{entry.label}</strong>
              <code className="shaping-row-id">{entry.id}</code>
              <span className="shaping-chip">Repeated id</span>
            </div>
            {entry.problem && <p className="shaping-row-problem">{entry.problem}</p>}
            <p className="shaping-row-note">
              It never runs. Removing the shaper that owns the id {entry.id} removes this entry too.
            </p>
          </div>
        </div>
      );
    }
    const shaper = entry.shaper;
    const controls = shapingRowControls(entry, group, rowState);
    const { key, found, unbound, rowBusy, stageBusy } = controls;
    const environment = shaper ? shaperEnvironmentStatus(shaper, references) : [];
    // A confirmation opened for an earlier definition of this id does not apply to its replacement.
    const confirmRemove = removing?.id === entry.id && removing.revision === entry.revision;
    // A shadowed folder shaper is never the one a sign-in starts for: the registered shaper of the
    // same id is, so that row alone offers the controls.
    const signInRow = shaper && !(found && entry.folderState === "shadowed")
      ? shaperSignInRow(shaper, entry.id, signIn) : null;
    // Details opens itself for what inside it needs the operator: a removal to confirm, or a
    // refusal of one of its sign-in controls.
    const connection = signInRow?.kind === "status" ? signInRow.connection : null;
    const signInRefused = signIn.errors[signInRowKey(entry.id)] !== undefined
      || (connection !== null && signIn.errors[signInConnectionKey(connection)] !== undefined);
    const open = opened.has(entry.id) || confirmRemove || signInRefused;
    return (
      <div className="shaping-row" key={entry.id} data-anchor={`task-shaping/${entry.id}`} role="group" aria-label={entry.label}>
        <div className="shaping-row-line">
          {group.stage !== null && <span className={`shaping-stage-badge is-${group.stage}`}>{STAGE_COPY[group.stage].title}</span>}
          <div className="shaping-row-title">
            <strong>{entry.label}</strong>
            {/* A folder shaper whose manifest was not read is labelled by its id: it is not shown twice. */}
            {entry.label !== entry.id && <code className="shaping-row-id">{entry.id}</code>}
            <span className="shaping-chip">{found ? "Found on disk" : "Registered"}</span>
            {found && entry.folderState !== "ok" && entry.folderState !== null && (
              <span className={`shaping-chip is-${entry.folderState}`}>{FOLDER_STATE_LABEL[entry.folderState]}</span>
            )}
            {shaper && <span className="shaping-chip">{TRANSPORT_LABEL[shaper.transport.type]}</span>}
            {signInRow && <SignInBadge row={signInRow} />}
          </div>
          {controls.switchable && <Tooltip label={controls.switchTooltip}>
            <button type="button" className={`settings-grant ${entry.on ? "is-on" : "is-off"}`}
              disabled={controls.switchDisabled} aria-label={`${entry.label}: ${entry.on ? "on" : "off"}`} aria-pressed={entry.on}
              onClick={() => void onSet(controls.switchIntent, key)}>
              <span className="settings-grant-dot" aria-hidden />{entry.on ? "On" : "Off"}
            </button>
          </Tooltip>}
        </div>
        {/* The row's writes share one key, so the switch, a move and a removal each leave their
            outcome here, on the line that is always shown. */}
        {errors[key] && <p role="alert">{errors[key]}</p>}
        <EarlierOutcomes messages={earlier[key]} />
        <details className="shaping-row-details" open={open}
          onToggle={(event) => setDetailsOpen(entry.id, event.currentTarget.open)}>
          <Tooltip label="Show or hide the rest of this shaper's row">
            <summary>Details</summary>
          </Tooltip>
          <div className="shaping-row-body">
            <div className="shaping-row-copy">
              {found && entry.path && (
                <p className="shaping-row-path">Path: <code>{entry.path}</code></p>
              )}
              {shaper && shaperReach(shaper).map((line) => (
                <p className="shaping-row-reach" key={line.label + ":" + line.value}>{line.label + ": " + line.value}</p>
              ))}
              {signInRow && <ShaperSignIn id={entry.id} label={entry.label} row={signInRow} signIn={signIn} />}
              {environment.length > 0 && (
                <ul className="shaping-env" aria-label={`Environment variables ${entry.label} names`}>
                  {environment.map(({ name, status }) => (
                    <li key={name} className={status ? `is-${status}` : undefined}>
                      <code>{name}</code>
                      {status && <span>{status === "set" ? "set" : "not set"}</span>}
                    </li>
                  ))}
                </ul>
              )}
              {entry.problem && <p className="shaping-row-problem">{entry.problem}</p>}
              {entry.startsOff && (
                <p className="shaping-row-note">Its manifest asks to start switched off. Switch it on to run it.</p>
              )}
              {entry.repeats > 0 && (
                <p className="shaping-row-note">
                  {entry.repeats === 1
                    ? `Another stored entry repeats the id ${entry.id}. Removing this shaper removes it too.`
                    : `${entry.repeats} more stored entries repeat the id ${entry.id}. Removing this shaper removes them too.`}
                </p>
              )}
              {confirmRemove && removing.folder && (
                <p className="shaping-row-note">
                  A shaper in the shapers folder also has the id {entry.id}. Removing this registration leaves that one
                  switched off; switch it on afterwards if you want it to run.
                </p>
              )}
            </div>
            <div className="shaping-row-actions">
              {controls.movable && (
                <>
                  <Tooltip label="Run it earlier in its stage">
                    <button type="button" className="btn btn-ghost shaping-move" aria-label={`Move ${entry.label} up`}
                      disabled={stageBusy || unbound || !config || moveIntent(config, entry.id, -1) === null}
                      onClick={() => { const intent = config && moveIntent(config, entry.id, -1); if (intent) void onSet(intent, key); }}>↑</button>
                  </Tooltip>
                  <Tooltip label="Run it later in its stage">
                    <button type="button" className="btn btn-ghost shaping-move" aria-label={`Move ${entry.label} down`}
                      disabled={stageBusy || unbound || !config || moveIntent(config, entry.id, 1) === null}
                      onClick={() => { const intent = config && moveIntent(config, entry.id, 1); if (intent) void onSet(intent, key); }}>↓</button>
                  </Tooltip>
                </>
              )}
              {group.stage !== null && (!found || controls.dryRun !== null) && (
                <Tooltip label="Run this shaper once against a repository and see what it would add. Nothing is saved.">
                  {/* Only with the daemon's revision, or a folder shaper's manifest hash: an
                      optimistic import has none yet, and a dry run sent without one could run a
                      replacement written before its frame arrives. */}
                  <button type="button" className="btn btn-ghost" aria-label={`Dry-run ${entry.label}`} disabled={!ready || controls.dryRun === null}
                    onClick={() => { if (controls.dryRun) setTesting({ id: entry.id, label: entry.label, stage: entry.shaper?.stage ?? null, guidanceMatching: entry.shaper ? optsInToGuidanceMatching(entry.shaper) : false, binding: controls.dryRun }); }}>Dry run</button>
                </Tooltip>
              )}
              {!controls.removable ? null : confirmRemove ? (
                <>
                  <Tooltip label="Keep this shaper">
                    <button type="button" className="btn btn-ghost" onClick={() => setRemoving(null)}>Keep</button>
                  </Tooltip>
                  <Tooltip label="Delete this shaper's stored definition and its on or off choice">
                    <button type="button" className="btn btn-danger" aria-label={`Confirm removing ${entry.label}`} disabled={rowBusy || unbound}
                      onClick={() => { setRemoving(null); void onSet({ kind: "remove", id: entry.id, expect: entry.revision ?? undefined }, key); }}>Remove</button>
                  </Tooltip>
                </>
              ) : (
                <Tooltip label="Remove this shaper. Asks once more first.">
                  <button type="button" className="btn btn-ghost" aria-label={`Remove ${entry.label}`} disabled={rowBusy || unbound}
                    onClick={() => confirmRemoval(entry)}>Remove</button>
                </Tooltip>
              )}
            </div>
          </div>
        </details>
      </div>
    );
  };

  // The switched-on check's fix: a row's own switch, drawn beside the check, so it follows the
  // row's rules and its outcome lands on the row's line.
  const switchOn = (id: string): React.JSX.Element | null => {
    const group = groups.find((candidate) => candidate.stage !== null && candidate.rows.some((entry) => entry.id === id && !entry.duplicate));
    const entry = group?.rows.find((candidate) => candidate.id === id && !candidate.duplicate);
    if (!group || !entry || entry.on) return null;
    const controls = shapingRowControls(entry, group, rowState);
    if (!controls.switchable) return null;
    return (
      <Tooltip key={id} label={controls.switchTooltip}>
        <button type="button" className="btn" disabled={controls.switchDisabled}
          onClick={() => void onSet(controls.switchIntent, controls.key)}>{`Switch on ${entry.label}`}</button>
      </Tooltip>
    );
  };
  const testingRow = testing ? groups.flatMap((group) => group.rows).find((entry) => entry.id === testing.id && !entry.duplicate) : undefined;
  return (
    <section className="settings-section task-shaping" aria-label="Task shaping">
      <ShapingChecklist checks={checklist.checks} verdict={checklist.verdict} signIn={signIn} runAll={runAll}
        runnable={runnable} repositories={repositories} ready={ready} onOpenSession={onOpenSession} onOpenFlag={onOpenFlag}
        onImport={busy ? undefined : openImport} switchOn={switchOn} />
      <p className="settings-hint">
        Shapers are programs and services that gather context about a task&apos;s repositories and choose
        guidance for it. A shaper you register is stored switched off: dry-run it, then switch it on. Every
        change applies at once in every open window.
      </p>
      {config && <ShapingSettingsForm config={config} busy={busy} locked={locked.has("settings")} error={errors.settings ?? null} earlier={earlier.settings} onSet={onSet} />}
      <div className="feature-flag-list shaping-list" data-anchor="task-shaping/shapers">
        <div className="settings-pane-head shaping-list-head">
          <div className="settings-pane-title-row">
            <h3 className="settings-pane-title">Shapers</h3>
            <span className="settings-pane-count">{count}</span>
          </div>
          <span data-anchor="task-shaping/import">
            <Tooltip label="Paste or choose a shaper manifest and review what it runs or calls before saving it">
              <button type="button" className="btn" disabled={busy} onClick={openImport}>Import manifest…</button>
            </Tooltip>
          </span>
        </div>
        {/* The dialog is the only other place an import's outcome shows. A stream frame can free it
            before the answer lands, and the operator may close it then: a refusal that arrives
            afterwards is shown here, beside the button that opens the dialog again. */}
        {config !== null && count > 0 && !shapingViewHasRevisions(config) && (
          // A daemon older than this dashboard sends no revisions, so no row can say which
          // definition an action would act on.
          <p className="shaping-list-outcome shaping-revisions-missing" role="status">
            The daemon did not say which definition each shaper is, so switching, removing and dry runs
            are unavailable here. Reload the page to load the dashboard that matches it.
          </p>
        )}
        {/* A row's outcome is drawn inside the row. One for a shaper no longer listed, such as a
            removal refused because another window removed it first, would vanish with its row,
            so it is shown here instead. */}
        {orphans.length > 0 && (
          <div className="shaping-list-outcome" role="group" aria-label="Shapers no longer listed">
            {orphans.map((key) => {
              const id = key.slice("row:".length);
              // The row is gone, so the outcome names its shaper itself: a message such as an
              // unconfirmed write says nothing of which shaper it was for.
              return (
                <div key={key} className="shaping-orphan-outcome" role="group" aria-label={`Outcome for ${id}`}>
                  <div className="shaping-orphan-copy">
                    <code className="shaping-row-id">{id}</code>
                    {errors[key] && <p role="alert">{errors[key]}</p>}
                    <EarlierOutcomes messages={earlier[key]} />
                  </div>
                  {onDismiss && <DismissOutcome label={id} onDismiss={() => onDismiss(key)} />}
                </div>
              );
            })}
          </div>
        )}
        {!importing && (errors.import || earlier.import) && (
          <div className="shaping-list-outcome" role="group" aria-label="Last import">
            <div className="shaping-orphan-outcome">
              <div className="shaping-orphan-copy">
                {outcomeSubjects.import && <code className="shaping-row-id">{outcomeSubjects.import}</code>}
                {errors.import && <p role="alert">{errors.import}</p>}
                <EarlierOutcomes messages={earlier.import} />
              </div>
              {onDismiss && <DismissOutcome label="the last import" onDismiss={() => onDismiss("import")} />}
            </div>
          </div>
        )}
        {config === null && <p className="feature-flag-empty">Loading shapers…</p>}
        {config !== null && count === 0 && (
          <p className="feature-flag-empty">No shapers registered. Import a manifest to add one.</p>
        )}
        {config !== null && count > 0 && (
          // One line for the three stages, in run order, in place of a heading over each stage:
          // every shaper's line carries its stage's badge.
          <p className="shaping-stage-explainer">
            {STAGE_ORDER.map((stage) => (
              <span key={stage}><strong>{STAGE_COPY[stage].title}</strong> {STAGE_COPY[stage].hint}</span>
            ))}
          </p>
        )}
        {config !== null && count > 0 && groups.map((group) => {
          const copyKey = group.stage ?? (group.folder ? "folder" : "unsupported");
          const copy = STAGE_COPY[copyKey];
          // A stage with no shaper draws nothing: the explainer line already says where one lands.
          if (group.stage !== null && group.rows.length === 0) return null;
          return (
            <div className="shaping-stage" key={copyKey} role="group" aria-label={copy.title}>
              {group.stage === null && (
                <div className="shaping-stage-head">
                  <h4>{copy.title}</h4>
                  <p>{copy.hint}</p>
                </div>
              )}
              {group.rows.map((entry, at) => row(entry, group, at))}
            </div>
          );
        })}
        {signIn.enabled && <UnusedSignIns signIn={signIn} />}
        {folder && (
          <p className="settings-hint shaping-folder-note">
            To install a shaper without a click, put a folder holding its <code>shaper.json</code> in{" "}
            <code>{folder.path}</code>. It runs from the next dispatch unless its manifest says{" "}
            <code>&quot;enabled&quot;: false</code>. Switch it on or off here and that choice always wins.
            {folder.ignored > 0 && ` ${folder.ignored} more ${folder.ignored === 1 ? "entry was" : "entries were"} not read: at most 32 are.`}
          </p>
        )}
      </div>
      {importing && config && (
        <ShapingImportDialog config={config} busy={busy || locked.has("import")} locked={locked} saving={pending?.kind === "upsert"} error={errors.import ?? null} earlier={earlier.import} subject={outcomeSubjects.import ?? null}
          fresh={(outcomeArrivals.import ?? 0) > importOpenedAt.current}
          onClose={() => setImporting(false)}
          onSave={async (shaper) => {
            const session = importSession.current;
            const outcome = await onSet({ kind: "upsert", shaper }, "import");
            // Closing is the dialog's to do, and only for the dialog that sent this save.
            return outcome === "saved" && importSession.current === session;
          }} />
      )}
      {testing && (
        <ShapingTestDialog id={testing.id} label={testing.label} stage={testing.stage} guidanceMatching={testing.guidanceMatching}
          revision={"expect" in testing.binding ? testing.binding.expect : null}
          manifest={"manifest" in testing.binding ? testing.binding.manifest : null}
          current={"manifest" in testing.binding ? testingRow?.manifest ?? null : testingRow?.revision ?? null}
          waiting={awaitingRevision.has(`row:${testing.id}`)}
          repositories={repositories} onTest={onTest} onClose={() => setTesting(null)} />
      )}
    </section>
  );
}

/** A compact line's word for its row's sign-in, so the state reads without opening Details. */
function SignInBadge({ row }: { row: ShaperSignInRow }): React.JSX.Element {
  const state = row.kind === "status" ? row.state : "off";
  return (
    <span className={`shaping-chip shaping-compact-sign-in is-${state}`}>
      {row.kind === "status" ? SIGN_IN_BADGE[row.state] : "Sign-in switched off"}
    </span>
  );
}

const CHECK_MARK = { ok: "✓", warn: "!", idle: "·" } as const;

/**
 * "Is task shaping working?": the verdict, then each check with what it found and its fix. The
 * checks are `shapingChecklist`'s; this draws them and the controls beside them.
 */
function ShapingChecklist({ checks, verdict, signIn, runAll, runnable, repositories, ready, onOpenSession, onOpenFlag, onImport, switchOn }: {
  checks: readonly ShapingCheck[];
  verdict: ReturnType<typeof shapingChecklist>["verdict"];
  signIn: ShaperSignInProps;
  runAll: ShapingRunAll;
  runnable: number;
  repositories: () => Promise<string[]>;
  ready: boolean;
  onOpenSession?: (sessionId: string) => void;
  onOpenFlag?: (flag: string) => void;
  /** Opens the import dialog, or undefined while no write may be sent. */
  onImport?: () => void;
  /** Draws one shaper's switch-on control for the switched-on check, or null when it has none. */
  switchOn: (id: string) => React.JSX.Element | null;
}): React.JSX.Element {
  const passed = checks.filter((check) => check.state === "ok").length;
  const mark = verdict.state === "ready" ? "ready" : verdict.state === "attention" ? "attention" : "unknown";
  const glyph = verdict.state === "ready" ? "✓" : verdict.state === "attention" ? "!" : verdict.state === "pending" ? "?" : "…";
  return (
    // A shaper id or folder name never holds a "/", so no row's `task-shaping/<id>` can be this.
    <div className="shaping-verify" data-anchor="task-shaping/checklist/verify" role="group" aria-labelledby="shaping-verify-question">
      <h3 className="shaping-verify-question" id="shaping-verify-question">Is task shaping working?</h3>
      <header className="setup-verdict shaping-verdict">
        <div className={`setup-verdict-mark is-${mark}`} aria-hidden>
          {glyph}
        </div>
        <div className="setup-verdict-body">
          <h4 className="shaping-verdict-title" role="status">{verdict.title}</h4>
          <div className="setup-meter" role="img" aria-label={`${passed} of ${checks.length} checks pass`}>
            {checks.map((check) => (
              <span key={check.id} className={`setup-tick is-${check.state === "ok" ? "ready" : check.state === "warn" ? "gap" : "idle"}`} />
            ))}
          </div>
          <p className="setup-verdict-detail"><strong>{passed} of {checks.length} pass</strong></p>
        </div>
      </header>
      <ol className="shaping-checks" aria-label="Checks">
        {checks.map((check) => (
          <li key={check.id} className={`shaping-check is-${check.state}`} aria-label={SHAPING_CHECK_NAMES[check.id]}>
            <span className={`shaping-check-mark is-${check.state}`} aria-hidden>{CHECK_MARK[check.state]}</span>
            <div className="shaping-check-copy">
              <strong>{check.title}</strong>
              {check.detail && <p className="shaping-check-detail">{check.detail}</p>}
              {check.lines.length > 0 && (
                <ul className="shaping-check-lines">
                  {check.lines.map((line) => <CheckLine key={line.key} line={line} signIn={signIn} />)}
                </ul>
              )}
            </div>
            <div className="shaping-check-fix">
              <CheckFix check={check} runAll={runAll} runnable={runnable} repositories={repositories} ready={ready}
                onOpenSession={onOpenSession} onOpenFlag={onOpenFlag} onImport={onImport} switchOn={switchOn} />
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

function CheckLine({ line, signIn }: { line: ShapingCheckLine; signIn: ShaperSignInProps }): React.JSX.Element {
  if (line.kind === "text") return <li className={`is-${line.state}`}>{line.text}</li>;
  const row = line.row;
  return (
    <li className={`shaping-check-sign-in is-${line.state}`}>
      <p><code>{line.label}</code> {row.text}</p>
      {row.kind === "status" && row.reason && <p className="shaping-sign-in-reason">{row.reason}</p>}
      {row.kind === "status" && (
        <SignInControls shaper={line.shaper} label={line.label} row={row} signIn={signIn} controlKey={line.controlKey} />
      )}
    </li>
  );
}

function CheckFix({ check, runAll, runnable, repositories, ready, onOpenSession, onOpenFlag, onImport, switchOn }: {
  check: ShapingCheck;
  runAll: ShapingRunAll;
  runnable: number;
  repositories: () => Promise<string[]>;
  ready: boolean;
  onOpenSession?: (sessionId: string) => void;
  onOpenFlag?: (flag: string) => void;
  onImport?: () => void;
  switchOn: (id: string) => React.JSX.Element | null;
}): React.JSX.Element | null {
  const fix = check.fix;
  if (!fix) return null;
  switch (fix.kind) {
    case "import":
      return (
        <Tooltip label="Paste or choose a shaper manifest and review what it runs or calls before saving it">
          <button type="button" className="btn btn-ghost" disabled={!onImport} onClick={onImport}>Import a manifest…</button>
        </Tooltip>
      );
    case "flag":
      return (
        <Tooltip label="Open Settings > Feature flags at this flag">
          <button type="button" className="btn btn-ghost" disabled={!onOpenFlag} onClick={() => onOpenFlag?.(fix.flag)}>Open feature flags</button>
        </Tooltip>
      );
    case "open-session":
      return (
        <Tooltip label={fix.live ? "Open the session this launch started" : "That session is no longer open."}>
          <button type="button" className="btn btn-ghost" aria-label="Open the last shaped session"
            disabled={!fix.live || !onOpenSession} onClick={() => onOpenSession?.(fix.sessionId)}>Open</button>
        </Tooltip>
      );
    case "switch-on":
      return <div className="shaping-switch-on">{fix.ids.map((id) => switchOn(id))}</div>;
    case "run-all":
      return <RunAllControls runAll={runAll} runnable={runnable} repositories={repositories} ready={ready} />;
  }
}

/** The repository Run all points at, and Run all or Stop. */
function RunAllControls({ runAll, runnable, repositories, ready }: {
  runAll: ShapingRunAll;
  runnable: number;
  repositories: () => Promise<string[]>;
  ready: boolean;
}): React.JSX.Element {
  const [repos, setRepos] = useState<string[]>([]);
  const { repository, setRepository } = runAll;
  // The repository picked is the window's, kept across categories: the list only fills it in
  // while none is picked yet.
  const picked = useRef(repository);
  picked.current = repository;
  useEffect(() => {
    let live = true;
    void repositories().then((list) => {
      if (!live) return;
      setRepos(list);
      if (list.length > 0 && picked.current.trim() === "") setRepository(list[0]!);
    });
    return () => { live = false; };
  }, [repositories, setRepository]);
  return (
    <div className="shaping-run-all">
      <label className="sr-only" htmlFor="shaping-run-all-repo">Repository for Run all</label>
      <RepoCombobox id="shaping-run-all-repo" repos={repos} value={repository} onChange={setRepository}
        disabled={runAll.running} placeholder="/path/to/repository" />
      {runAll.running ? (
        <Tooltip label="Stop the run. The shaper running now is stopped, and the results so far stay.">
          <button type="button" className="btn btn-ghost" onClick={runAll.stop}>Stop</button>
        </Tooltip>
      ) : (
        <Tooltip label="Dry-run each switched-on shaper alone against this repository, one after another. Nothing is saved.">
          <button type="button" className="btn" disabled={!ready || runnable === 0 || repository.trim() === ""} onClick={runAll.start}>Run all</button>
        </Tooltip>
      )}
    </div>
  );
}


/**
 * A marked row's sign-in: its state in one sentence, the daemon's reason when it gave one, and
 * the controls that state offers. Every control names the shaper in its `aria-label`.
 */
function ShaperSignIn({ id, label, row, signIn }: {
  id: string;
  label: string;
  row: ShaperSignInRow;
  signIn: ShaperSignInProps;
}): React.JSX.Element {
  const name = `Sign-in for ${label}`;
  if (row.kind === "off") {
    return (
      <div className="shaping-sign-in is-off" role="group" aria-label={name}>
        <p className="shaping-sign-in-state" role="status">{row.text}</p>
      </div>
    );
  }
  return (
    <div className={`shaping-sign-in is-${row.state}`} role="group" aria-label={name}>
      <p className="shaping-sign-in-state" role="status">{row.text}</p>
      {row.reason && <p className="shaping-sign-in-reason">{row.reason}</p>}
      <SignInControls shaper={id} label={label} row={row} signIn={signIn} controlKey={signInRowKey(id)} />
    </div>
  );
}

/** Sign-ins that no known shaper names, such as one whose shaper was removed: each can be signed out. */
function UnusedSignIns({ signIn }: { signIn: ShaperSignInProps }): React.JSX.Element | null {
  const unused = unusedSignIns(signIn.signIns);
  if (unused.length === 0) return null;
  return (
    <div className="shaping-stage shaping-unused-sign-ins" role="group" aria-label="Sign-ins no shaper uses">
      <div className="shaping-stage-head">
        <h4>Sign-ins no shaper uses</h4>
        <p>No shaper names these now, so they are not renewed. Sign out to remove their tokens.</p>
      </div>
      <ul>
        {unused.map((entry) => {
          const key = signInConnectionKey(entry.id);
          return (
            <li key={entry.id}>
              <div className="shaping-unused-copy">
                <code>{entry.url}</code>
                <span>Scope {entry.scope}</span>
                {signIn.errors[key] && <p role="alert">{signIn.errors[key]}</p>}
              </div>
              <Tooltip label="Remove this sign-in's tokens from Mission Control and revoke them">
                <button type="button" className="btn btn-ghost" aria-label={`Sign out ${entry.url} (${entry.scope})`}
                  disabled={signIn.busy.has(key)} onClick={() => signIn.onSignOut(entry.id, key)}>Sign out</button>
              </Tooltip>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

type SettingsIntent = Extract<ShapingIntent, { kind: "settings" }>;

/**
 * The budget as the field shows it: whole KiB as written, otherwise to three decimals. The text is
 * for reading, not for storing: a budget saved through the API need not be a whole number of KiB,
 * so the form keeps the stored byte count until the operator edits this field.
 */
function kib(bytes: number): string {
  const value = bytes / 1024;
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

/** The form's three fields, as typed. */
/** Clears an outcome drawn above the list, which has no row or dialog of its own to go with. */
function DismissOutcome({ label, onDismiss }: { label: string; onDismiss: () => void }): React.JSX.Element {
  return (
    <Tooltip label="Clear this message. Nothing is changed.">
      <button type="button" className="btn btn-ghost shaping-outcome-dismiss" aria-label={`Dismiss the outcome for ${label}`}
        onClick={onDismiss}>Dismiss</button>
    </Tooltip>
  );
}

interface SettingsFields {
  user: string;
  deadlineMs: string;
  totalKiB: string;
}

/**
 * The caller identity and the two budgets. A field the operator types in holds a draft until it
 * is saved; every other field keeps showing the confirmed config, so a change another window
 * makes appears here at once. A save sends only the fields typed in here, so it never writes this
 * window's stale copy of a value another window has changed since.
 */
function ShapingSettingsForm({ config, busy, locked, error, earlier, onSet }: {
  config: ShapingConfigView;
  busy: boolean;
  /** Its own save still awaits its answer: the fields stay editable, but nothing is sent again. */
  locked: boolean;
  error: string | null;
  earlier?: readonly string[];
  onSet: (intent: ShapingIntent, key: string) => Promise<ShapingWriteOutcome>;
}): React.JSX.Element {
  const [draft, setDraft] = useState<Partial<SettingsFields>>({});
  const confirmed: SettingsFields = { user: config.caller.user, deadlineMs: String(config.limits.deadlineMs), totalKiB: kib(config.limits.totalBytes) };
  const shown: SettingsFields = { ...confirmed, ...draft };
  const deadline = SHAPING_LIMIT_RANGES.deadlineMs;
  const total = SHAPING_LIMIT_RANGES.totalBytes;
  const deadlineMs = Number(shown.deadlineMs);
  // An untouched field keeps the exact stored bytes: its text is a rounded rendering of them, and
  // reading that text back would silently rewrite, say, 1,025 bytes as 1,024 on an unrelated save.
  const totalBytes = shown.totalKiB === kib(config.limits.totalBytes)
    ? config.limits.totalBytes
    : Math.round(Number(shown.totalKiB) * 1024);
  const deadlineProblem = shown.deadlineMs.trim() === "" || !Number.isInteger(deadlineMs) || deadlineMs < deadline.min || deadlineMs > deadline.max
    ? `A whole number of milliseconds from ${deadline.min} to ${deadline.max.toLocaleString()}.` : null;
  // The typed KiB is checked against the input's own bounds before rounding: 64.0001 rounds to
  // the maximum in bytes, but the browser still refuses to submit a field above its max.
  const typedKiB = Number(shown.totalKiB);
  const totalProblem = shown.totalKiB.trim() === "" || !Number.isFinite(typedKiB)
    || typedKiB < total.min / 1024 || typedKiB > total.max / 1024 || totalBytes < total.min || totalBytes > total.max
    ? `From ${total.min / 1024} to ${total.max / 1024} KiB.` : null;
  const userProblem = shown.user.trim().length > 256 ? "At most 256 characters." : null;
  // Only a field typed in here counts as a change, so an untouched field is never sent.
  const changed = {
    user: draft.user !== undefined && shown.user.trim() !== config.caller.user,
    deadlineMs: draft.deadlineMs !== undefined && deadlineMs !== config.limits.deadlineMs,
    totalBytes: draft.totalKiB !== undefined && totalBytes !== config.limits.totalBytes,
  };
  const dirty = changed.user || changed.deadlineMs || changed.totalBytes;
  const edited = Object.keys(draft).length > 0;
  const valid = !deadlineProblem && !totalProblem && !userProblem;
  // Bumped by every edit of a field, so a save's answer clears only the edits it sent: typing a
  // field away and back to the submitted text while the save is in flight is a new edit.
  const generations = useRef<Partial<Record<keyof SettingsFields, number>>>({});
  /** Numbers each save, and records per field the latest save that sent it. */
  const submissions = useRef(0);
  const latestSubmission = useRef<Partial<Record<keyof SettingsFields, number>>>({});
  const edit = (patch: Partial<SettingsFields>) => {
    for (const field of Object.keys(patch) as Array<keyof SettingsFields>) {
      generations.current[field] = (generations.current[field] ?? 0) + 1;
    }
    setDraft((current) => ({ ...current, ...patch }));
  };
  const save = async (): Promise<void> => {
    const intent: SettingsIntent = { kind: "settings" };
    if (changed.user) intent.caller = { user: shown.user.trim() };
    const limits: NonNullable<SettingsIntent["limits"]> = {};
    if (changed.deadlineMs) limits.deadlineMs = deadlineMs;
    if (changed.totalBytes) limits.totalBytes = totalBytes;
    if (Object.keys(limits).length > 0) intent.limits = limits;
    // Saved or refused, the submitted fields go back to showing the daemon's config: a refusal is
    // a roll back, with its reason below. Only the edits this save sent are cleared: the stream
    // can free the form before the reply lands, and an edit made in that interval, even one that
    // types the same text again, is a new draft, not part of this save. Only fields the intent
    // carries count as sent: a draft that matched the stored value was left out, and stays a
    // draft whatever the reply says.
    const sentFields: Array<keyof SettingsFields> = [];
    if (intent.caller) sentFields.push("user");
    if (intent.limits?.deadlineMs !== undefined) sentFields.push("deadlineMs");
    if (intent.limits?.totalBytes !== undefined) sentFields.push("totalKiB");
    const submitted = Object.fromEntries(sentFields.map((field) => [field, generations.current[field]])) as
      Partial<Record<keyof SettingsFields, number>>;
    // The same draft can be sent twice without an edit, once the stream frees the form and a peer
    // changes the stored value again, so its generation alone cannot tell the two saves apart.
    // Each save is numbered, and a reply clears a field only while it answers the latest save of it.
    const submission = ++submissions.current;
    for (const field of sentFields) latestSubmission.current[field] = submission;
    const outcome = await onSet(intent, "settings");
    // An unconfirmed save may not have been stored, and one never sent certainly was not: the
    // fields keep what the operator entered, to compare with what the list shows and send again.
    if (outcome === "unconfirmed" || outcome === "not_sent") return;
    setDraft((current) => {
      const next = { ...current };
      for (const field of Object.keys(submitted) as Array<keyof SettingsFields>) {
        if (generations.current[field] === submitted[field] && latestSubmission.current[field] === submission) delete next[field];
      }
      return next;
    });
  };
  return (
    <form className="shaping-settings" aria-label="Caller identity and budgets"
      onSubmit={(event) => { event.preventDefault(); if (dirty && valid && !busy && !locked) void save(); }}>
      <div className="shaping-field" data-anchor="task-shaping/identity">
        <label htmlFor="shaping-caller-user">Caller identity</label>
        <input id="shaping-caller-user" className="field-input" type="text" value={shown.user} placeholder="you@example.com" maxLength={300}
          disabled={busy} onChange={(event) => edit({ user: event.target.value })} aria-describedby="shaping-caller-user-hint" />
        <p className="settings-hint" id="shaping-caller-user-hint">
          Sent to shapers that reference {"{caller.user}"}. Declared, not verified, and not a secret.
        </p>
        {userProblem && <p className="shaping-field-problem">{userProblem}</p>}
      </div>
      <div className="shaping-field-row" data-anchor="task-shaping/limits">
        <div className="shaping-field">
          <label htmlFor="shaping-deadline">Step deadline (ms)</label>
          <input id="shaping-deadline" className="field-input" type="number" inputMode="numeric" min={deadline.min} max={deadline.max} step={1}
            value={shown.deadlineMs} disabled={busy} onChange={(event) => edit({ deadlineMs: event.target.value })}
            aria-describedby="shaping-deadline-hint" />
          <p className="settings-hint" id="shaping-deadline-hint">
            How long all shapers together may take for one task, at most {deadline.max / 1000} s.
          </p>
          {deadlineProblem && <p className="shaping-field-problem">{deadlineProblem}</p>}
        </div>
        <div className="shaping-field">
          <label htmlFor="shaping-total">Context budget (KiB)</label>
          <input id="shaping-total" className="field-input" type="number" inputMode="decimal" min={total.min / 1024} max={total.max / 1024} step="any"
            value={shown.totalKiB} disabled={busy} onChange={(event) => edit({ totalKiB: event.target.value })}
            aria-describedby="shaping-total-hint" />
          <p className="settings-hint" id="shaping-total-hint">
            The most text shaping may add to a worker&apos;s first prompt, at most {total.max / 1024} KiB.
          </p>
          {totalProblem && <p className="shaping-field-problem">{totalProblem}</p>}
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      <EarlierOutcomes messages={earlier} />
      <div className="shaping-settings-actions">
        <Tooltip label="Put back the saved values">
          <button type="button" className="btn btn-ghost" disabled={!edited || busy} onClick={() => setDraft({})}>Reset</button>
        </Tooltip>
        <Tooltip label="Save the caller identity and budgets for every window">
          <button type="submit" className="btn" disabled={!dirty || !valid || busy || locked}>Save</button>
        </Tooltip>
      </div>
    </form>
  );
}
