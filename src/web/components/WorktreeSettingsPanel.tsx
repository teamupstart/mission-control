import { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, LEFTOVER_CHECKOUTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WorktreePreservePathsSchema } from "@shared/protocol.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { RECOVERY_DIFF_RETENTION_MAX_DAYS, RECOVERY_DIFF_RETENTION_MIN_DAYS, TASK_RETENTION_MIN_DAYS, TASK_RETENTION_MAX_DAYS } from "@shared/worktree-retention.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { WorktreesConfigPatch } from "@shared/protocol.ts";
import type { TerminalBackendId } from "@shared/terminal.ts";
import type {
  DeadWorktreeRegistrationView,
  EmptyPoolOrdinalView,
  LeftoverCheckoutKind,
  NativeWorktreeSlotView,
  WorktreeActionPreview,
  WorktreeActionRequest,
  WorktreeLeftoversView,
  WorktreeOperationView,
  WorktreeRepositoryView,
  WorktreeRiskKey,
} from "@shared/worktrees.ts";
import { leftoverRootsComplete, worktreeRetryRequest } from "@shared/worktrees.ts";
import { useSavedDaysDraft, type WorktreesState } from "../useWorktrees.ts";
import { COPY_FEEDBACK_LABEL, useCopyFeedback } from "../lib/clipboard.ts";
import { relativeTime } from "../lib/format.ts";
import { openWorktreeTerminal } from "../lib/api.ts";
import { useTerminalTargets } from "../lib/terminalTargets.ts";
import { capacityGeometry, type CapacityGeometry } from "../lib/worktree-capacity.ts";
import { BULK_SELECTION_LIMIT, changeSelection } from "../lib/worktree-selection.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { CleanupHistoryPanel } from "./CleanupResults.tsx";
import { CleanupCases } from "./CleanupCases.tsx";
import { AutomaticCleanupPending, AutomaticCleanupSettings } from "./AutomaticCleanupSettings.tsx";

export function bytes(value: number | null): string {
  if (value === null) return "size unknown";
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KiB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(1)} GiB`;
}

function shortSha(value: string | null): string {
  return value?.slice(0, 9) ?? "unknown";
}

function StateChip({ label, tone = "neutral" }: { label: string; tone?: string }): React.JSX.Element {
  return <span className={`wt-chip wt-chip-${tone}`}>{label}</span>;
}

const ACTION_VERBS: Record<WorktreeActionRequest["action"], string> = {
  return: "Return",
  rebuildLayer: "Rebuild layer",
  prune: "Prune",
  reconcile: "Reconcile",
  recover: "Recover",
  destroy: "Destroy",
  legacyReturn: "Legacy return",
  trimIdle: "Remove idle",
  removeLeftovers: "Remove leftovers",
  pruneRegistrations: "Prune registrations",
  removeEmptyOrdinals: "Remove empty folders",
};

/**
 * One line naming what an accepted cleanup is for. A removal is counted by its removal set,
 * never by every path it touches: destroying or returning one task-owned slot also affects
 * the task's other resources, and those are named as affected paths, not as more worktrees.
 */
function operationSubject(operation: WorktreeOperationView): string {
  if (operation.removals.length === 1) return operation.removals[0]!.path;
  if (operation.removals.length > 1) return `${operation.removals.length} worktrees`;
  if (operation.targets.length === 0) return "pool";
  const request = operation.request;
  const primary = (request.action === "return"
    ? operation.targets.find((target) => target.id === request.slotId)
    : undefined) ?? operation.targets[0]!;
  const others = operation.targets.length - 1;
  return others > 0 ? `${primary.path} (+${others} affected ${others === 1 ? "path" : "paths"})` : primary.path;
}

/**
 * Accepted cleanups that have not finished, and failures nobody has read yet.
 *
 * Execute answers as soon as the preview is claimed, so this is where the rest of the work
 * is reported. A stale preview is the ordinary failure and gets the ordinary remedy: preview
 * the same request again from current state.
 */
function OperationList({
  operations,
  onRetry,
  onDismiss,
}: {
  operations: WorktreeOperationView[];
  onRetry: (operation: WorktreeOperationView, request: WorktreeActionRequest, trigger: HTMLButtonElement) => void;
  onDismiss: (operation: WorktreeOperationView) => void;
}): React.JSX.Element | null {
  if (operations.length === 0) return null;
  const pending = operations.filter((operation) => operation.state !== "failed");
  const failed = operations.filter((operation) => operation.state === "failed");
  return (
    <section className="wt-operations" aria-label="Background cleanup">
      {pending.length > 0 && (
        <ul className="wt-operation-list" role="status">
          {pending.map((operation) => (
            <li key={operation.id} className="wt-operation">
              <StateChip label={operation.state === "running" ? "in progress" : "queued"} tone="working" />
              <span><strong>{ACTION_VERBS[operation.request.action]}</strong> <code>{operationSubject(operation)}</code></span>
            </li>
          ))}
        </ul>
      )}
      {failed.length > 0 && (
        <ul className="wt-operation-list">
          {failed.map((operation) => {
            const retry = worktreeRetryRequest(operation);
            const removed = operation.completed.length;
            const remaining = retry?.action === "destroy" && retry.target.kind === "slots" ? retry.target.slotIds.length : null;
            return (
              <li key={operation.id} className="wt-operation wt-operation-failed">
                <StateChip label={removed > 0 ? "partly done" : "failed"} tone="danger" />
                <span>
                  <strong>{ACTION_VERBS[operation.request.action]}</strong> <code>{operationSubject(operation)}</code>
                  {operation.changed ? <em>State changed after this preview.</em> : null}
                  {removed > 0 && (
                    <em>
                      {removed} {removed === 1 ? "worktree was" : "worktrees were"} removed before this stopped
                      {remaining !== null ? `; ${remaining} left in place` : ""}.
                    </em>
                  )}
                  {removed > 0 && (
                    <ul className="wt-operation-removed" aria-label="Already removed">
                      {operation.completed.map((target) => <li key={target.id}><code>{target.path}</code></li>)}
                    </ul>
                  )}
                  <span className="wt-operation-error">{operation.error}</span>
                </span>
                <span className="wt-operation-actions">
                  {retry && (
                    <Tooltip label={removed > 0 ? "Build a new safety preview for only what this left in place" : "Build a new safety preview for the same request from current state"}>
                      <button className="btn btn-secondary" type="button" onClick={(event) => onRetry(operation, retry, event.currentTarget)}>Preview again</button>
                    </Tooltip>
                  )}
                  <Tooltip label={removed > 0
                    ? "Hide this report; the worktrees listed as removed stay removed"
                    // No confirmed removal is not proof of no change: a task or check owner
                    // may already have been recovered before the failure. Stay neutral.
                    : "Hide this report; dismissing it does not undo or retry anything"}>
                    <button className="btn btn-ghost" type="button" onClick={() => onDismiss(operation)}>Dismiss</button>
                  </Tooltip>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * The pane's one new primitive, and the only place its boldness is spent.
 *
 * The track's width is the pool's configured maximum, so the hatched remainder reads as
 * room to grow and lowering `Default maximum` visibly reflows every bar. All of the
 * arithmetic lives in `capacityGeometry`; this only paints it.
 *
 * Nothing here is carried by colour, or by the absence of it. Every lifecycle count is
 * restated as text in the legend beneath the bar - zeroes included, since a state the
 * track cannot paint is still a state the operator asked about - and the bar itself is a
 * `role="img"` with a composed label naming all four counts and the maximum. Over capacity
 * is spelled out in words; the amber hatching is a second cue, never the only one.
 *
 * The track is the configured maximum and nothing else, so 100% of it is `maxSlots` on
 * every bar and lowering `Default maximum` rewidths every segment drawn against it. An
 * over-capacity pool therefore fills its ceiling and spills: the excess cannot be laid out
 * inside a track that by definition has no room for it, so it is carried by the hatched cap
 * pinned to the track's end, by `N over the maximum` in the legend, and by the sentence and
 * right-size preview below. The cap is a fixed width because it marks that there IS spill,
 * not how much - the count says how much.
 */
function CapacityBar({ geometry }: { geometry: CapacityGeometry }): React.JSX.Element {
  return (
    <div className="wt-bar" role="img" aria-label={geometry.label}>
      {geometry.segments.map((segment) => (
        <span
          key={segment.key}
          className={`wt-bar-seg wt-bar-${segment.key}`}
          style={{ width: `${segment.percent}%` }}
        />
      ))}
      {geometry.overflow && <span className="wt-bar-over" />}
    </div>
  );
}

/**
 * Reads `geometry.legend`, never `geometry.segments`: the track drops a zero-count state
 * because it has no width, but "0 available" is precisely what an operator asking "do I
 * have room" needs told. All four lifecycle counts appear here in every state.
 */
function CapacityLegend({ geometry }: { geometry: CapacityGeometry }): React.JSX.Element {
  return (
    <ul className="wt-legend">
      {geometry.legend.map((entry) => (
        <li key={entry.key} className={`wt-legend-item wt-legend-${entry.key}${entry.count === 0 ? " wt-legend-zero" : ""}`}>
          <span className="wt-swatch" aria-hidden />
          {entry.label}
        </li>
      ))}
      {geometry.overflow && (
        <li className="wt-legend-item wt-legend-over">
          <span className="wt-swatch" aria-hidden />
          {geometry.overflow.label}
        </li>
      )}
    </ul>
  );
}

/**
 * Why a slot is quarantined, when it entered, and whether Reconcile can bring it back. The time
 * is the moment of the transition, never of a later observation, so an operator can tell a
 * quarantine from this morning's process-listing outage apart from one that is days old.
 *
 * Under Lease-owned slot state a lease-free quarantine never waits for a person: the slot is
 * rebuilt in the background, or waits for its task's archive. A manual lease is the exception:
 * its operator returns it before anything is rebuilt.
 */
function QuarantineDetail({ slot, reason }: {
  slot: NativeWorktreeSlotView;
  reason: string;
}): React.JSX.Element {
  const at = slot.quarantinedAt;
  const outlook = slot.quarantineRecoverable === null
    ? null
    : slot.quarantineRecoverable
      ? "Reconcile returns it once re-proven"
      : slot.rebuildOutlook === "rebuild" ? "Rebuilt automatically in the background"
        : slot.rebuildOutlook === "task" ? "Rebuilt once its task ends and its archive is saved"
          : "Needs operator action";
  return (
    <div className="wt-quarantine">
      <p className="wt-diagnostic">{reason}</p>
      <p className="wt-quarantine-meta">
        {at !== null
          ? (
            <span>
              Quarantined{" "}
              <Tooltip label={new Date(at).toLocaleString()}>
                <time dateTime={new Date(at).toISOString()}>{relativeTime(at)}</time>
              </Tooltip>
            </span>
          )
          : <span>Quarantine time not recorded</span>}
        {outlook && !slot.heldReason && <span>{outlook}</span>}
      </p>
      {slot.heldReason && (
        <p className="wt-quarantine-meta" role="status">
          Held until its task&rsquo;s archive is saved, and retried automatically. It uses none of the
          pool&rsquo;s capacity. {slot.heldReason}
        </p>
      )}
    </div>
  );
}

/**
 * What a slot keeps between leases under Lease-owned slot state. Every other ignored file is
 * deleted when its lease returns.
 */
function PreparedLayer({ slot }: { slot: NativeWorktreeSlotView }): React.JSX.Element {
  const label = `Prepared layer of slot ${slot.ordinal}`;
  if (!slot.preparedLayer) {
    return <div className="wt-owner wt-layer" role="group" aria-label={label}><span>layer</span> Not recorded. The next lease runs setup and the claim and records it.</div>;
  }
  if (slot.preparedLayer.length === 0) {
    return <div className="wt-owner wt-layer" role="group" aria-label={label}><span>layer</span> Empty. Every ignored file leaves with its lease.</div>;
  }
  return (
    <div className="wt-owner wt-layer">
      <span>layer</span>
      <ul aria-label={label}>
        {slot.preparedLayer.map((path) => <li key={path}><code>{path}</code></li>)}
      </ul>
    </div>
  );
}

function SlotCard({
  slot,
  pending,
  selected,
  selectionFull,
  onSelect,
  onAction,
}: {
  slot: NativeWorktreeSlotView;
  /** A queued or running cleanup already covers this slot; no second one may be started. */
  pending: WorktreeOperationView | null;
  selected: boolean;
  /** The bulk selection holds its maximum; an unticked slot cannot join it. */
  selectionFull: boolean;
  onSelect: (slotId: string, selected: boolean) => void;
  onAction: (request: WorktreeActionRequest, trigger: HTMLButtonElement) => void;
}): React.JSX.Element {
  const copy = useCopyFeedback({ resetOn: slot.path });
  const terminals = useTerminalTargets();
  const [openError, setOpenError] = useState<string | null>(null);
  const [terminalId, setTerminalId] = useState<TerminalBackendId | null>(null);
  const terminal = terminals.targets?.find((target) => target.id === terminalId && target.unavailable === null)
    ?? terminals.targets?.find((target) => target.unavailable === null)
    ?? null;
  useEffect(() => {
    if (terminal && terminal.id !== terminalId) setTerminalId(terminal.id);
  }, [terminal, terminalId]);
  const tone = slot.state === "available"
    ? "ready"
    : slot.state === "quarantined"
      ? "danger"
      : slot.state === "leased"
        ? "working"
        : "attention";

  async function openTerminal(): Promise<void> {
    if (!terminal) return;
    setOpenError(null);
    const result = await openWorktreeTerminal(slot.id, terminal.id);
    if (!result.ok) setOpenError(result.error);
  }

  return (
    <article className={`wt-slot wt-slot-${tone}`} aria-label={`Slot ${slot.ordinal}`}>
      <div className="wt-slot-head">
        {slot.actions.includes("destroy") && (
          <Tooltip label={pending
            ? "A cleanup for this slot is already queued"
            : selectionFull && !selected
              ? `Bulk destroy is limited to ${BULK_SELECTION_LIMIT} slots; untick one to add this`
              : "Include this slot in the next bulk destroy preview"}>
            <input
              className="wt-slot-select"
              type="checkbox"
              aria-label={`Select slot ${slot.ordinal} for bulk destroy`}
              checked={selected}
              // A pending slot cannot be newly added, but one already in the selection can
              // still be unticked: the selection is only ever changed by the operator.
              disabled={!selected && (pending !== null || selectionFull)}
              onChange={(event) => onSelect(slot.id, event.target.checked)}
            />
          </Tooltip>
        )}
        <strong>Slot {slot.ordinal}</strong>
        <StateChip label={slot.state} tone={tone} />
        {pending && <StateChip label={`${ACTION_VERBS[pending.request.action].toLowerCase()} ${pending.state === "running" ? "in progress" : "queued"}`} tone="working" />}
        {slot.dirty === true && <StateChip label="dirty" tone="danger" />}
        {slot.orphaned && <StateChip label="not a Git worktree" tone="danger" />}
        {slot.defaultRelation === "unmerged" && <StateChip label="unlanded" tone="attention" />}
        {slot.processes.state === "unknown" && <StateChip label="processes unknown" tone="danger" />}
      </div>
      <Tooltip label={slot.path}>
        <code className="wt-path">{slot.path}</code>
      </Tooltip>
      <dl className="wt-facts">
        <div><dt>HEAD</dt><dd><code>{shortSha(slot.head)}</code></dd></div>
        <div><dt>Default</dt><dd>{slot.defaultRelation}</dd></div>
        <div><dt>Processes</dt><dd>{slot.processes.count ?? "unknown"}</dd></div>
        <div><dt>Disk</dt><dd>{bytes(slot.diskBytes)}</dd></div>
      </dl>
      {slot.owner && <p className="wt-owner"><span>{slot.owner.kind}</span> {slot.owner.label}</p>}
      <PreparedLayer slot={slot} />
      {slot.owner?.cleanupDueAt != null && <p className="wt-diagnostic">Automatic cleanup due: <time dateTime={new Date(slot.owner.cleanupDueAt).toISOString()}>{new Date(slot.owner.cleanupDueAt).toLocaleString()}</time></p>}
      {slot.processes.reason && <p className="wt-diagnostic">{slot.processes.reason}</p>}
      {slot.quarantineReason
        ? <QuarantineDetail slot={slot} reason={slot.quarantineReason} />
        : slot.diagnostic && <p className="wt-diagnostic">{slot.diagnostic}</p>}
      {slot.orphaned && (
        <p className="wt-diagnostic">
          Git no longer recognizes this slot, usually because the main checkout was re-cloned or
          moved. It cannot be recovered. Destroy removes it, and its files cannot be checked first.
        </p>
      )}
      <div className="wt-slot-actions">
        <Tooltip label={copy.copied ? COPY_FEEDBACK_LABEL : "Copy exact worktree path"}>
          <button className="btn btn-ghost" type="button" onClick={() => void copy.copy(slot.path)}>
            {copy.copied ? "Copied" : "Copy path"}
          </button>
        </Tooltip>
        <Tooltip label="Choose the terminal application that opens this exact worktree path">
          <select
            aria-label={`Terminal backend for slot ${slot.ordinal}`}
            value={terminal?.id ?? ""}
            disabled={!terminals.targets}
            onChange={(event) => setTerminalId(event.target.value as TerminalBackendId)}
          >
            {!terminals.targets && <option value="">Checking terminals…</option>}
            {terminals.targets?.map((target) => <option key={target.id} value={target.id} disabled={target.unavailable !== null}>{target.label}{target.unavailable ? `: ${target.unavailable}` : ""}</option>)}
          </select>
        </Tooltip>
        <Tooltip label={terminal?.blurb ?? "No terminal backend is currently available"}>
          <button className="btn btn-ghost" type="button" disabled={!terminal} onClick={() => void openTerminal()}>Open terminal</button>
        </Tooltip>
        {!pending && slot.actions.includes("return") && (
          <Tooltip label="Preview returning this slot through its current task, check, or manual lease owner">
            <button className="btn btn-ghost" type="button" onClick={(event) => onAction({ action: "return", slotId: slot.id }, event.currentTarget)}>
              Return
            </button>
          </Tooltip>
        )}
        {!pending && slot.actions.includes("recover") && (
          <Tooltip label="Preview all safety checks before returning this quarantined slot to warm capacity">
            <button className="btn btn-ghost" type="button" onClick={(event) => onAction({ action: "recover", slotId: slot.id }, event.currentTarget)}>Recover</button>
          </Tooltip>
        )}
        {!pending && slot.actions.includes("rebuildLayer") && (
          <Tooltip label="Preview clearing this slot's prepared layer while keeping saved preservation paths">
            <button className="btn btn-ghost" type="button" onClick={(event) => onAction({ action: "rebuildLayer", slotId: slot.id }, event.currentTarget)}>
              Rebuild layer
            </button>
          </Tooltip>
        )}
        {!pending && slot.actions.includes("destroy") && (
          <Tooltip label="Preview permanently removing this manager-owned slot">
            <button className="btn btn-danger" type="button" onClick={(event) => onAction({ action: "destroy", target: { kind: "slot", slotId: slot.id } }, event.currentTarget)}>
              Destroy
            </button>
          </Tooltip>
        )}
      </div>
      {(copy.error || openError) && <p className="settings-error">{copy.error ?? openError}</p>}
    </article>
  );
}

/**
 * One pool, one full-width row: the bar needs the width a card grid cannot give it.
 *
 * The disclosure below the bar keeps the per-pool overrides, the maintenance actions, and
 * the bounded slot detail exactly as they were. Only the right-size preview is promoted
 * out of it, onto the over-capacity line, because that line is where the operator learns
 * they need it - and it is rendered exactly once either way.
 */
function PoolRow({
  repo,
  overridden,
  updateConfig,
  pendingBySlot,
  selected,
  emptyOrdinals,
  onSelect,
  onAction,
}: {
  repo: WorktreeRepositoryView;
  /** Empty `<pool>/<n>/` folders no slot row names; null while Leftover checkouts is off. */
  emptyOrdinals: readonly EmptyPoolOrdinalView[] | null;
  overridden: boolean;
  updateConfig: WorktreesState["updateConfig"];
  pendingBySlot: ReadonlyMap<string, WorktreeOperationView>;
  selected: ReadonlySet<string>;
  onSelect: (slotIds: string[], selected: boolean) => void;
  onAction: (request: WorktreeActionRequest, trigger: HTMLButtonElement) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(repo.status !== "ready");
  const savedPaths = repo.policy.preservePaths?.join("\n") ?? "";
  const [paths, setPaths] = useState(savedPaths);
  useEffect(() => setPaths(savedPaths), [savedPaths]);
  const preservePaths = paths.split("\n").filter(Boolean);
  const validPaths = WorktreePreservePathsSchema.safeParse(preservePaths).success;
  const [setup, setSetup] = useState(repo.policy.setupArgv ?? []);
  const [slotLimit, setSlotLimit] = useState(12);
  useEffect(() => setSetup(repo.policy.setupArgv ?? []), [repo.policy.setupArgv]);
  const tone = repo.status === "ready" ? "ready" : repo.status === "attention" ? "attention" : "danger";
  const geometry = capacityGeometry(repo.counts, repo.policy.maxSlots);
  const selectable = repo.slots.filter((slot) => slot.actions.includes("destroy") && !pendingBySlot.has(slot.id));
  const allSelected = selectable.length > 0 && selectable.every((slot) => selected.has(slot.id));

  function repoPatch(value: NonNullable<WorktreesConfigPatch["repositories"]>[string]): WorktreesConfigPatch {
    return { repositories: { [repo.commonDirectory]: value } };
  }

  return (
    <article className={`wt-pool wt-pool-${tone}`}>
      <header className="wt-pool-head">
        <Tooltip label={open ? `Hide ${repo.name} worktree policy and inventory` : `Show ${repo.name} worktree policy and inventory`}>
          <button type="button" className="wt-disclosure" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            <span className="wt-caret" aria-hidden>{open ? "▾" : "▸"}</span>
            <span className="wt-pool-name">
              <strong><span className={`wt-dot wt-dot-${tone}`} aria-hidden />{repo.name}</strong>
              <code>{repo.root}</code>
            </span>
          </button>
        </Tooltip>
        <div className="wt-pool-state">
          <span className="wt-pool-summary">{geometry.summary}</span>
          <StateChip label={overridden ? "override" : "inherited"} />
          <StateChip label={repo.status} tone={tone} />
        </div>
      </header>
      <CapacityBar geometry={geometry} />
      <CapacityLegend geometry={geometry} />
      {repo.status === "unavailable" && (
        <p className="wt-diagnostic">This pool&rsquo;s state could not be observed. The counts above are the last reading Mission Control took.</p>
      )}
      {geometry.overflow && (
        <div className="wt-over">
          <p><strong>{geometry.overflow.count}</strong> {geometry.overflow.count === 1 ? "slot is" : "slots are"} over the maximum of {geometry.maxSlots}. Nothing was pruned to say so.</p>
          <Tooltip label="Preview removing safe unused slots until this pool meets its configured maximum">
            <button className="btn btn-ghost" type="button" onClick={(event) => onAction({ action: "prune", poolId: repo.id, mode: "rightSize" }, event.currentTarget)}>Preview right-size</button>
          </Tooltip>
        </div>
      )}
      {repo.reconciliationError && <p className="wt-diagnostic">{repo.reconciliationError}</p>}
      {repo.rebuildNotice && (
        <p className="wt-rebuild-notice" role="status">
          {repo.rebuildNotice.count} slots rebuilt automatically in the last day. Nothing needs doing.
          The daemon log records the finding behind each rebuild.
        </p>
      )}
      {open && (
        <div className="wt-pool-detail">
          <div className="wt-policy-grid">
            <Tooltip label="Allow future native worktree acquisitions for this repository">
              <label>
                Repository enabled
                <input
                  type="checkbox"
                  checked={repo.policy.enabled}
                  onChange={(event) => void updateConfig(repoPatch({ enabled: event.target.checked }))}
                />
              </label>
            </Tooltip>
            <label>
              Maximum warm slots
              <input
                type="number"
                min={1}
                max={128}
                value={repo.policy.maxSlots}
                onChange={(event) => void updateConfig(repoPatch({ maxSlots: Number(event.target.value) }))}
              />
            </label>
          </div>
          <Tooltip label="Remove this repository's overrides, including its preserved paths and setup argv">
            <button className="btn btn-ghost" type="button" disabled={!overridden} onClick={() => void updateConfig({ repositories: { [repo.commonDirectory]: null } })}>Use global defaults</button>
          </Tooltip>
          <fieldset className="wt-argv">
            <legend>Prepared layer</legend>
            <p className="settings-hint">
              Save paths to keep in the prepared layer. Env files copied from the main checkout leave with the lease, even when a rule matches. Other ignored files outside the layer are deleted when a lease returns.
            </p>
            <label>Preserved dependency paths (one glob per line)
              <textarea className="field-input" value={paths} onChange={(event) => setPaths(event.target.value)} />
            </label>
            {!validPaths && <p role="alert">Enter up to 64 repository-relative paths using one-level globs.</p>}
            <Tooltip label="Save the dependency paths to keep in this repository’s pooled worktrees">
              <button type="button" className="btn btn-secondary" disabled={!validPaths || paths === savedPaths}
                onClick={() => void updateConfig(repoPatch({ preservePaths }))}>Save paths</button>
            </Tooltip>
          </fieldset>
          <fieldset className="wt-argv">
            <legend>Setup argv for new slots and layer rebuilds</legend>
            {setup.map((arg, index) => (
              <div className="wt-argv-row" key={index}>
                <label htmlFor={`wt-setup-${repo.id}-${index}`}>Argument {index + 1}</label>
                <input
                  className="field-input"
                  id={`wt-setup-${repo.id}-${index}`}
                  value={arg}
                  onChange={(event) => setSetup((current) => current.map((value, at) => at === index ? event.target.value : value))}
                />
                <Tooltip label={`Remove setup argument ${index + 1} from this draft`}>
                  <button type="button" className="btn btn-ghost" aria-label={`Remove setup argument ${index + 1}`} onClick={() => setSetup((current) => current.filter((_, at) => at !== index))}>Remove</button>
                </Tooltip>
              </div>
            ))}
            <div className="wt-argv-actions">
              <Tooltip label="Add one setup command argument">
                <button type="button" className="btn btn-ghost" disabled={setup.length >= 32} onClick={() => setSetup((current) => [...current, ""])}>Add argument</button>
              </Tooltip>
              <Tooltip label="Save this exact setup argument vector for the prepared layer">
                <button type="button" className="btn btn-secondary" disabled={setup.some((arg) => !arg)} onClick={() => void updateConfig(repoPatch({ setupArgv: setup.length ? setup : null }))}>Save argv</button>
              </Tooltip>
            </div>
          </fieldset>
          <div className="wt-maintenance-actions">
            <Tooltip label="Preview reconciling durable slot records with Git and filesystem state">
              <button className="btn btn-ghost" type="button" onClick={(event) => onAction({ action: "reconcile", poolId: repo.id }, event.currentTarget)}>Reconcile</button>
            </Tooltip>
            <Tooltip label="Preview removing only safe, unused native slots">
              <button className="btn btn-ghost" type="button" onClick={(event) => onAction({ action: "prune", poolId: repo.id, mode: "safe" }, event.currentTarget)}>Preview safe prune</button>
            </Tooltip>
            {selectable.length > 0 && (
              <Tooltip label={allSelected ? `Remove every ${repo.name} slot from the bulk destroy selection` : `Add every destroyable ${repo.name} slot to the bulk destroy selection`}>
                <button className="btn btn-ghost" type="button" onClick={() => onSelect(selectable.map((slot) => slot.id), !allSelected)}>
                  {allSelected ? "Deselect all slots" : "Select all slots"}
                </button>
              </Tooltip>
            )}
            {repo.slots.length > 0 && (
              <Tooltip label="Preview destroying the fixed set of slots currently in this pool">
                <button className="btn btn-danger" type="button" onClick={(event) => onAction({ action: "destroy", target: { kind: "pool", poolId: repo.id } }, event.currentTarget)}>Destroy fixed pool set</button>
              </Tooltip>
            )}
            {emptyOrdinals && emptyOrdinals.length > 0 && (
              <Tooltip label="Preview removing the empty slot folders in this pool that no slot record names">
                <button className="btn btn-ghost" type="button" onClick={(event) => onAction({ action: "removeEmptyOrdinals", poolId: repo.id }, event.currentTarget)}>
                  Remove {emptyOrdinals.length} empty {emptyOrdinals.length === 1 ? "folder" : "folders"}
                </button>
              </Tooltip>
            )}
          </div>
          {emptyOrdinals && emptyOrdinals.length > 0 && (
            <p className="settings-hint wt-empty-ordinals">
              Empty slot {emptyOrdinals.length === 1 ? "folder" : "folders"} no slot record names:{" "}
              {emptyOrdinals.map((entry) => entry.ordinal).join(", ")}.{" "}
              {emptyOrdinals.length === 1 ? "It holds nothing and was left behind by a removed slot." : "They hold nothing and were left behind by removed slots."}
            </p>
          )}
          <div className="wt-slot-scroll" role="region" aria-label={`${repo.name} native slot details`} tabIndex={0}>
            <div className="wt-slots">
              {repo.slots.slice(0, slotLimit).map((slot) => (
                <SlotCard
                  key={slot.id}
                  slot={slot}
                  pending={pendingBySlot.get(slot.id) ?? null}
                  selected={selected.has(slot.id)}
                  selectionFull={selected.size >= BULK_SELECTION_LIMIT}
                  onSelect={(slotId, next) => onSelect([slotId], next)}
                  onAction={onAction}
                />
              ))}
            </div>
          </div>
          {repo.slots.length > slotLimit && (
            <Tooltip label="Render the next twelve slots in this bounded inventory">
              <button className="btn btn-ghost" type="button" onClick={() => setSlotLimit((current) => Math.min(current + 12, repo.slots.length))}>Show more slots ({repo.slots.length - slotLimit} remaining)</button>
            </Tooltip>
          )}
        </div>
      )}
    </article>
  );
}

/** A name-width block and a track-width block per row, so the group has shape while it loads. */
function PoolSkeleton(): React.JSX.Element {
  return (
    <div className="wt-skeletons" aria-hidden>
      {[0, 1].map((row) => (
        <div className="wt-skeleton" key={row}>
          <span className="wt-skeleton-name" />
          <span className="wt-skeleton-bar" />
        </div>
      ))}
    </div>
  );
}

function dialogTitle(request: WorktreeActionRequest): string {
  if (request.action === "legacyReturn") return "Return legacy worktree";
  if (request.action === "trimIdle") {
    const count = request.slotIds.length;
    return `Remove ${count} idle ${count === 1 ? "slot" : "slots"}`;
  }
  if (request.action === "removeLeftovers") {
    const count = request.entries.length;
    return `Remove ${count} leftover ${count === 1 ? "checkout" : "checkouts"}`;
  }
  if (request.action === "pruneRegistrations") {
    const count = request.registrationIds.length;
    return `Prune ${count} dead ${count === 1 ? "registration" : "registrations"}`;
  }
  if (request.action === "removeEmptyOrdinals") return "Remove empty slot folders";
  if (request.action === "rebuildLayer") return "Rebuild prepared layer";
  if (request.action === "destroy" && request.target.kind === "slots") {
    const count = request.target.slotIds.length;
    return `Destroy ${count} selected ${count === 1 ? "worktree" : "worktrees"}`;
  }
  return `${ACTION_VERBS[request.action]} worktree`;
}

export function ActionDialog({
  preview,
  error,
  changed,
  busy,
  onClose,
  onExecute,
  onRefresh,
}: {
  preview: WorktreeActionPreview;
  error: string | null;
  changed: boolean;
  busy: boolean;
  onClose: () => void;
  onExecute: (acks: WorktreeRiskKey[]) => void;
  onRefresh: () => void;
}): React.JSX.Element {
  const dialog = useRef<HTMLDivElement>(null);
  const [acks, setAcks] = useState<Set<WorktreeRiskKey>>(new Set());
  const acknowledgementSignature = preview.requiredAcknowledgements.join(",");
  useEffect(() => {
    setAcks(new Set());
  }, [preview.token, acknowledgementSignature]);
  useEffect(() => {
    const root = dialog.current;
    if (!root) return;
    const focusable = () => [...root.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex="0"]')];
    focusable()[0]?.focus();
    function trap(event: KeyboardEvent): void {
      if (event.key !== "Tab") return;
      const items = focusable();
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    root.addEventListener("keydown", trap);
    return () => root.removeEventListener("keydown", trap);
  }, []);
  const currentAcks = [...acks].filter((key) => preview.requiredAcknowledgements.includes(key));
  const acknowledged = preview.requiredAcknowledgements.every((key) => acks.has(key));
  return (
    <Overlay id={OVERLAY_IDS.worktreeAction} onClose={onClose} className="modal wt-action-modal" role="dialog" ariaLabel={`${preview.request.action} worktree preview`} closable={!busy}>
      <div ref={dialog}>
        <header className="modal-head">
          <div><span className="wt-eyebrow">Preview first</span><h3>{dialogTitle(preview.request)}</h3></div>
          <Tooltip label="Close this action preview without changing the worktree">
            <button className="btn btn-ghost" type="button" onClick={onClose} disabled={busy}>Close</button>
          </Tooltip>
        </header>
        <div className="modal-body wt-action-body">
          {changed && <div className="wt-changed"><strong>State changed after this preview.</strong><p>{error}</p><Tooltip label="Discard the stale token and build a new safety preview"><button className="btn btn-secondary" type="button" onClick={onRefresh}>Refresh preview</button></Tooltip></div>}
          {!changed && error && <p className="settings-error">{error}</p>}
          {preview.affected.length > 0 && <section><h4>Affected paths</h4><ul className="wt-affected">{preview.affected.map((item) => <li key={`${item.provider}:${item.id}`}><code>{item.path}</code><span>{item.owner?.label ?? item.provider} · {bytes(item.diskBytes)}</span></li>)}</ul></section>}
          {preview.recovery && <section>
            <h4>Original quarantine</h4>
            <p>{preview.recovery.reason ?? "Reason not recorded"}</p>
            <p>Category: {preview.recovery.category ?? "legacy (uncategorized)"} · Quarantined: {preview.recovery.quarantinedAt === null ? "Time not recorded" : new Date(preview.recovery.quarantinedAt).toLocaleString()}</p>
            <h4>Recovery checks</h4>
            <ul>{preview.recovery.checks.map((check) => <li key={check.label}><strong>{check.label}: {check.status}</strong><span> · {check.detail}</span></li>)}</ul>
          </section>}
          {preview.blockers.length > 0 && <section className="wt-blockers"><h4>Cannot execute</h4><ul>{preview.blockers.map((item) => <li key={item}>{item}</li>)}</ul></section>}
          {preview.consequences.length > 0 && <section><h4>What happens</h4><ul>{preview.consequences.map((item) => <li key={item}>{item}</li>)}</ul></section>}
          {preview.requiredAcknowledgements.length > 0 && <fieldset className="wt-acknowledgements"><legend>Required acknowledgements</legend>{preview.risks.filter((item) => item.acknowledgeable).map((item) => <Tooltip key={item.key} label={`Acknowledge this previewed risk: ${item.label}`}><label><input type="checkbox" checked={acks.has(item.key)} onChange={(event) => setAcks((current) => { const next = new Set(current); if (event.target.checked) next.add(item.key); else next.delete(item.key); return next; })} />I understand: {item.label}</label></Tooltip>)}</fieldset>}
        </div>
        <footer className="modal-foot"><Tooltip label="Cancel without changing the worktree"><button className="btn btn-ghost" type="button" onClick={onClose} disabled={busy}>Cancel</button></Tooltip><Tooltip label="Queue this exact preview; it is rechecked against current state and runs in the background"><button data-dialog-default className="btn btn-danger" type="button" disabled={busy || changed || !preview.allowed || !acknowledged} onClick={() => onExecute(currentAcks)}>{busy ? "Queueing…" : "Execute"}</button></Tooltip></footer>
      </div>
    </Overlay>
  );
}

const LEFTOVER_KIND_LABELS: Record<LeftoverCheckoutKind, string> = {
  empty: "empty folder",
  residue: "not a Git checkout",
  orphaned: "orphaned checkout",
  "unknown-repository": "unknown repository",
  registered: "still registered",
  unreadable: "unreadable",
};

function leftoverSize(leftovers: WorktreeLeftoversView): string {
  const removable = leftovers.entries.filter((entry) => entry.removable).length;
  if (removable === 0) return "nothing to remove";
  if (leftovers.unmeasured === removable) return "size not measured yet";
  return leftovers.unmeasured > 0 ? `at least ${bytes(leftovers.bytes)}` : bytes(leftovers.bytes);
}

/**
 * Directories, Git registrations and pool folders that no task, check, slot or managed session
 * owns, so no row-driven cleanup ever removes them. Every action here builds the same server
 * preview as any other cleanup and runs on the same queue; nothing is deleted from this list.
 */
/** Settings > Worktrees > Leftover checkouts. Exported for its markup test. */
export function LeftoverCheckouts({
  leftovers,
  pendingPaths,
  onAction,
}: {
  leftovers: WorktreeLeftoversView;
  pendingPaths: ReadonlySet<string>;
  onAction: (request: WorktreeActionRequest, trigger: HTMLButtonElement) => void;
}): React.JSX.Element {
  const removable = leftovers.entries.filter((entry) => entry.removable && !pendingPaths.has(entry.path));
  // A request names at most BULK_SELECTION_LIMIT targets; a longer list goes in batches.
  const batch = removable.slice(0, BULK_SELECTION_LIMIT);
  const unreadable = (["task", "check"] as const).filter((root) => leftovers.roots[root] === "unreadable");
  const registrations = new Map<string, DeadWorktreeRegistrationView[]>();
  for (const entry of leftovers.registrations) {
    registrations.set(entry.repository, [...(registrations.get(entry.repository) ?? []), entry]);
  }
  // Absence is reported only from roots read to the end: a truncated or unreadable root may hide some.
  const nothing = leftovers.entries.length === 0 && leftovers.registrations.length === 0 && leftoverRootsComplete(leftovers);
  return (
    <section className="wt-group" data-anchor="worktrees/leftovers" aria-label="Leftover checkouts">
      <div className="settings-section-head wt-group-head">
        <div>
          <h4>Leftover checkouts</h4>
          <p className="wt-group-note">Folders, checkouts and Git registrations that no task, check or slot owns. Remove them here; while its preview is on, automatic cleanup also removes those that pass every proof.</p>
        </div>
        {removable.length > 1 && (
          <Tooltip label={removable.length > batch.length
            ? `Preview removing the first ${batch.length} removable leftover checkouts as one fixed set; the rest follow in later batches`
            : "Preview removing every removable leftover checkout listed here as one fixed set"}>
            <button className="btn btn-ghost" type="button" onClick={(event) => onAction({ action: "removeLeftovers", entries: batch.map((entry) => entry.id) }, event.currentTarget)}>
              {removable.length > batch.length ? `Preview removing ${batch.length} of ${removable.length}` : `Preview removing all ${removable.length}`}
            </button>
          </Tooltip>
        )}
      </div>
      <p className="settings-hint">
        Only checkouts and registrations in repositories Mission Control knows about are cleaned
        here. Repositories it does not know about, such as a renamed old clone, are listed but
        never touched. Files that no commit holds are archived to the library, and the archive
        verified, before a checkout is removed.
      </p>
      <p className="wt-leftover-summary">
        <strong>{leftovers.entries.length}</strong> {leftovers.entries.length === 1 ? "leftover folder" : "leftover folders"} ({leftoverSize(leftovers)})
        {" · "}<strong>{leftovers.registrations.length}</strong> dead {leftovers.registrations.length === 1 ? "registration" : "registrations"}
        {leftovers.owned > 0 && <>{" · "}{leftovers.owned} owned by a task or check, cleaned with it</>}
      </p>
      {(leftovers.roots.task === "truncated" || leftovers.roots.check === "truncated") && (
        <p className="settings-hint">Only the first entries of a crowded folder are listed. Remove some and refresh to see the rest.</p>
      )}
      {unreadable.length > 0 && (
        <p className="settings-hint">
          The {unreadable.map((root) => root === "task" ? "task worktrees" : "check worktrees").join(" and ")} folder could not be read, so leftovers in it are not listed.
        </p>
      )}
      {nothing && <p className="settings-hint">Nothing left over. Every folder and registration here has an owner that cleans it.</p>}
      {leftovers.entries.length > 0 && (
        <div className="wt-legacy-list" role="list" aria-label="Leftover folders">
          {leftovers.entries.map((entry) => {
            const pending = pendingPaths.has(entry.path);
            return (
              <article role="listitem" className={`wt-legacy-row${entry.removable ? "" : " wt-legacy-blocked"}`} key={entry.id} aria-label={`Leftover ${entry.name}`}>
                <div>
                  <StateChip label={LEFTOVER_KIND_LABELS[entry.kind]} tone={entry.removable ? "attention" : "neutral"} />
                  {pending && <StateChip label="removal queued" tone="working" />}
                  <code>{entry.path}</code>
                  <p>
                    {entry.root === "check" ? "Check worktree" : "Task worktree"}
                    {entry.repository ? ` · ${entry.repository}` : ""}
                    {" · "}{entry.diskBytes === null ? "size not measured yet" : bytes(entry.diskBytes)}
                  </p>
                  {entry.note && <p>{entry.note}</p>}
                </div>
                {entry.removable && !pending && (
                  <Tooltip label="Preview removing this leftover, archiving any files no commit holds first">
                    <button className="btn btn-ghost" type="button" aria-label={`Preview removing ${entry.name}`} onClick={(event) => onAction({ action: "removeLeftovers", entries: [entry.id] }, event.currentTarget)}>Preview removal</button>
                  </Tooltip>
                )}
              </article>
            );
          })}
        </div>
      )}
      {registrations.size > 0 && (
        <div className="wt-legacy-list" role="list" aria-label="Dead worktree registrations">
          {[...registrations].map(([repository, entries]) => {
            const prunable = entries.filter((entry) => entry.removable);
            const pruneBatch = prunable.slice(0, BULK_SELECTION_LIMIT);
            return (
              <article role="listitem" className="wt-legacy-row" key={repository} aria-label={`Dead registrations in ${repository}`}>
                <div>
                  <StateChip label={`${entries.length} dead ${entries.length === 1 ? "registration" : "registrations"}`} tone="attention" />
                  <code>{repository}</code>
                  <ul className="wt-leftover-registrations">
                    {entries.map((entry) => (
                      <li key={entry.id}>
                        <code>{entry.path}</code>{entry.note ? <span> · {entry.note}</span> : null}
                        {entry.removable && (
                          <Tooltip label="Preview dropping only this dead entry from the repository's Git worktree list">
                            <button className="btn btn-ghost wt-leftover-prune" type="button" aria-label={`Preview pruning ${entry.path}`} onClick={(event) => onAction({ action: "pruneRegistrations", registrationIds: [entry.id] }, event.currentTarget)}>Prune</button>
                          </Tooltip>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
                {prunable.length > 0 && (
                  <Tooltip label={prunable.length > pruneBatch.length
                    ? `Preview dropping the first ${pruneBatch.length} of these dead entries from the repository's Git worktree list; the rest follow in later batches`
                    : "Preview dropping these dead entries from the repository's Git worktree list"}>
                    <button className="btn btn-ghost" type="button" aria-label={`Preview prune in ${repository}`} onClick={(event) => onAction({ action: "pruneRegistrations", registrationIds: pruneBatch.map((entry) => entry.id) }, event.currentTarget)}>
                      {prunable.length > pruneBatch.length ? `Preview prune of ${pruneBatch.length} of ${prunable.length}` : "Preview prune"}
                    </button>
                  </Tooltip>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function RetentionSettings({ days, paused, save }: {
  days: number;
  paused?: boolean;
  save: WorktreesState["updateConfig"];
}): React.JSX.Element {
  const [draft, setDraft] = useSavedDaysDraft(days);
  const [saving, setSaving] = useState(false);
  const value = Number(draft);
  const valid = Number.isInteger(value) && value >= TASK_RETENTION_MIN_DAYS && value <= TASK_RETENTION_MAX_DAYS;
  return (
    <section className="wt-group" data-anchor="worktrees/retention" aria-label="Task worktree retention">
      <h4>Task worktree retention</h4>
      <p className="settings-hint">Done, failed and cancelled tasks retain their worktrees for this many days without a Git-visible change. Applies to all providers. Default: 7 days. Allowed: {TASK_RETENTION_MIN_DAYS}-{TASK_RETENTION_MAX_DAYS} days.</p>
      <p className="settings-hint" id="retention-window-checks">
        {paused === undefined
          ? "When the window expires, retention can archive local edits and non-ignored untracked files, then reset the pooled checkout. The reset clears that work from the checkout and keeps unpushed commits on their branch."
          : "After the deadline, Mission Control rechecks ownership, Git activity and process use before returning a worktree."}
      </p>
      <div className="kb-row">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="task-retention-days">Retention window (days)</label>
          <span className="kb-row-desc">Saving never deletes a tree. Deadlines update on the next successful observation. Shortening brings cleanup closer, with at least six hours of grace after that observation. Lengthening recomputes unclaimed deadlines but keeps a later grace deadline unchanged.</span>
        </div>
        <div className="kb-row-controls">
          <input id="task-retention-days" className="wt-number" type="number" min={TASK_RETENTION_MIN_DAYS} max={TASK_RETENTION_MAX_DAYS} step={1} value={draft} aria-describedby="retention-window-checks" onChange={(event) => setDraft(event.target.value)} disabled={saving} />
          <Tooltip label="Save the retention window; deadlines update on the next successful observation without deleting worktrees immediately">
            <button className="btn btn-secondary" type="button" disabled={saving || !valid || value === days} onClick={() => {
              setSaving(true);
              void save({ taskRetentionDays: value }).finally(() => setSaving(false));
            }}>{saving ? "Saving…" : "Save retention"}</button>
          </Tooltip>
        </div>
      </div>
      {paused !== undefined && (
        <div className="kb-row">
          <div className="kb-row-text">
            <label className="kb-row-label" htmlFor="task-retention-paused">Pause task worktree retention</label>
            <span className="kb-row-desc" id="task-retention-paused-hint">Holds automatic returns of finished tasks&rsquo; checkouts and pool slots in every sweep mode. Retention clocks keep running, so eligible worktrees can be returned as soon as retention resumes.</span>
          </div>
          <div className="kb-row-controls">
            <span className="skill-switch">
              <Tooltip label="Pause or resume automatic task worktree returns">
                <input id="task-retention-paused" type="checkbox" role="switch" aria-describedby="task-retention-paused-hint"
                  checked={paused} aria-checked={paused} disabled={saving}
                  onChange={(event) => {
                    setSaving(true);
                    void save({ automaticCleanup: { pauseRetention: event.target.checked } }).finally(() => setSaving(false));
                  }} />
              </Tooltip>
            </span>
          </div>
        </div>
      )}
    </section>
  );
}

/** How long a managed session's recovery diff stays restorable. Edits apply to future diffs. */
function RecoveryDiffRetentionSettings({ days, save }: { days: number; save: WorktreesState["updateConfig"] }): React.JSX.Element {
  const [draft, setDraft] = useSavedDaysDraft(days);
  const [saving, setSaving] = useState(false);
  const value = Number(draft);
  const valid = Number.isInteger(value) && value >= RECOVERY_DIFF_RETENTION_MIN_DAYS && value <= RECOVERY_DIFF_RETENTION_MAX_DAYS;
  return (
    <section className="wt-group" data-anchor="worktrees/recovery-diffs" aria-label="Recovery diffs">
      <h4>Recovery diffs</h4>
      <p className="settings-hint" id="recovery-diff-retention-note">When you end a managed session, its checkout stays held until its unfinished local work can be read safely and saved as a recovery diff, which you can restore to a separate checkout from Session history. Changes apply to future diffs; existing recovery links keep their promised dates.</p>
      <div className="kb-row">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="recovery-diff-retention-days">Recovery diff retention (days)</label>
          <span className="kb-row-desc">Default: 14 days; allowed: {RECOVERY_DIFF_RETENTION_MIN_DAYS}–{RECOVERY_DIFF_RETENTION_MAX_DAYS} days. Expired diffs are deleted automatically.</span>
        </div>
        <div className="kb-row-controls">
          <input id="recovery-diff-retention-days" className="wt-number" type="number" min={RECOVERY_DIFF_RETENTION_MIN_DAYS} max={RECOVERY_DIFF_RETENTION_MAX_DAYS} step={1} value={draft} aria-describedby="recovery-diff-retention-note" onChange={(event) => setDraft(event.target.value)} disabled={saving} />
          <Tooltip label="Save how long future recovery diffs stay restorable">
            <button className="btn btn-secondary" type="button" disabled={saving || !valid || value === days} onClick={() => {
              setSaving(true);
              void save({ recoveryDiffRetentionDays: value }).finally(() => setSaving(false));
            }}>{saving ? "Saving…" : "Save recovery retention"}</button>
          </Tooltip>
        </div>
      </div>
    </section>
  );
}

export function WorktreeSettingsPanel({ state }: { state: WorktreesState }): React.JSX.Element {
  const managedCompletion = useFeatureFlag("managed-session-completion");
  const { inventory, loading, error, preview, previewError, previewChanged, busy, operations } = state;
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [lastRequest, setLastRequest] = useState<WorktreeActionRequest | null>(null);
  // The failed operation the open preview is retrying. Its report - and the fixed set of
  // slots it left - stays on screen until that retry is accepted, so a cancelled or failed
  // retry never loses it.
  const [retrying, setRetrying] = useState<string | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  // How many slots the last tick or Select all could not add because the selection was full.
  const [refused, setRefused] = useState(0);
  const pendingBySlot = useMemo(() => {
    const pending = new Map<string, WorktreeOperationView>();
    for (const operation of operations) {
      if (operation.state === "failed") continue;
      for (const target of operation.targets) if (target.provider === "mission") pending.set(target.id, operation);
    }
    return pending;
  }, [operations]);
  // The selection is exactly what the operator ticked, and it is never narrowed behind their
  // back. A slot that vanished or picked up a cleanup of its own stays in it and is counted
  // here, so the bulk preview still names it and the server blocks the changed set; only
  // Clear selection, unticking, or a successful bulk Execute removes an id.
  const selected = chosen;
  const unavailable = useMemo(() => {
    const destroyable = new Set(inventory?.repositories.flatMap((repo) => repo.slots)
      .filter((slot) => slot.actions.includes("destroy") && !pendingBySlot.has(slot.id))
      .map((slot) => slot.id) ?? []);
    return [...chosen].filter((id) => !destroyable.has(id)).length;
  }, [chosen, inventory, pendingBySlot]);

  function select(slotIds: string[], next: boolean): void {
    const change = changeSelection(chosen, slotIds, next);
    setChosen(change.next);
    setRefused(change.refused);
  }
  const leftoversEnabled = useFeatureFlag(LEFTOVER_CHECKOUTS_FLAG_ID);
  const automaticCleanupEnabled = useFeatureFlag(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
  const automaticCleanup = automaticCleanupEnabled ? inventory?.automaticCleanup ?? null : null;
  const leftovers = leftoversEnabled ? inventory?.leftovers ?? null : null;
  const pendingPaths = useMemo(() => new Set(operations
    .filter((operation) => operation.state !== "failed")
    .flatMap((operation) => operation.targets.map((target) => target.path))), [operations]);
  const config = inventory?.config;

  function request(request: WorktreeActionRequest, source: HTMLButtonElement, retryOf: string | null = null): void {
    setTrigger(source);
    setLastRequest(request);
    setRetrying(retryOf);
    void state.requestPreview(request);
  }

  function close(): void {
    setRetrying(null);
    state.discardPreview();
    trigger?.focus();
    setTrigger(null);
  }

  function execute(acks: WorktreeRiskKey[]): void {
    const submitted = preview?.request;
    const retried = retrying;
    void state.executePreview(acks).then((ok) => {
      if (!ok) return;
      // The retry was accepted and now has its own record; the old report has served its purpose.
      if (retried) void state.dismissOperation(retried);
      setRetrying(null);
      if (submitted?.action === "destroy" && submitted.target.kind === "slots") { setChosen(new Set()); setRefused(0); }
      trigger?.focus();
      setTrigger(null);
    });
  }

  return (
    <section className="settings-section wt-settings">
      <p className="settings-hint settings-blurb">
        Mission Control owns these checkouts, and only these. Every manual cleanup is{" "}
        <strong>previewed and rechecked</strong> against task, check, manual lease, Git, and
        process ownership before it can mutate a path. Executed cleanups run in the background,
        one after another, so you can keep queueing more.
      </p>

      {inventory && error && <p className="settings-error">{error}</p>}

      <section className="wt-group" data-anchor="worktrees/policy">
        <div className="settings-section-head wt-group-head">
          <div>
            <h4>Defaults</h4>
            <p className="wt-group-note">Affects future acquisitions only.</p>
          </div>
        </div>
        <div className="kb-row">
          <div className="kb-row-text">
            <span className="kb-row-label">Use native worktrees</span>
            <span className="kb-row-desc">Repositories without an override acquire native Git worktrees. Disable to send future acquisitions to their isolated fallback; existing slots are preserved either way.</span>
          </div>
          <div className="kb-row-controls">
            <Tooltip label="Set whether repositories without an override use native worktrees for future acquisitions">
              <label className="skill-switch">
                <input
                  type="checkbox"
                  aria-label="Use native worktrees by default"
                  checked={config?.enabled ?? true}
                  disabled={!config}
                  onChange={(event) => void state.updateConfig({ enabled: event.target.checked })}
                />
              </label>
            </Tooltip>
          </div>
        </div>
        <div className="kb-row">
          <div className="kb-row-text">
            <span className="kb-row-label">Default maximum slots</span>
            <span className="kb-row-desc">Every bar below whose pool has not set its own maximum is drawn against this number, and reflows when it changes. Lowering it marks the difference <strong>over the maximum</strong> and offers a right-size preview; it never prunes as a side effect.</span>
          </div>
          <div className="kb-row-controls">
            <input
              className="wt-number"
              aria-label="Default maximum native slots"
              type="number"
              min={1}
              max={128}
              disabled={!config}
              value={config?.maxSlots ?? 16}
              onChange={(event) => void state.updateConfig({ maxSlots: Number(event.target.value) })}
            />
          </div>
        </div>
        <p className="settings-hint">A repository with its own override ignores both of these. Open its pool below to see or clear that override.</p>
      </section>

      {/* Each section syncs its own draft when its saved day count changes instead of remounting
          via a numeric key; matching day counts across sibling sections would collide React keys
          and leak duplicate DOM sections on every re-render. */}
      {config && <RetentionSettings days={config.taskRetentionDays}
        paused={automaticCleanupEnabled ? config.automaticCleanup.pauseRetention === true : undefined}
        save={state.updateConfig} />}
      {config && managedCompletion && <RecoveryDiffRetentionSettings days={config.recoveryDiffRetentionDays} save={state.updateConfig} />}
      {automaticCleanupEnabled && <CleanupHistoryPanel />}
      {automaticCleanupEnabled && <CleanupCases />}
      {automaticCleanup
        ? <AutomaticCleanupSettings view={automaticCleanup} save={state.updateConfig} refresh={state.refresh} />
        : automaticCleanupEnabled && <AutomaticCleanupPending loading={!inventory} />}

      <section className="wt-group" data-anchor="worktrees/native-pools">
        <div className="settings-section-head wt-group-head">
          <div>
            <h4>Pools</h4>
            <p className="wt-group-note">One track per repository. The track&rsquo;s full width is that pool&rsquo;s configured maximum.</p>
          </div>
          <Tooltip label="Reobserve Git, filesystem, process, and durable ownership state">
            <button type="button" className="btn btn-ghost" onClick={() => void state.refresh()} disabled={loading}>Refresh</button>
          </Tooltip>
        </div>
        <OperationList
          operations={operations}
          onRetry={(operation, retry, source) => request(retry, source, operation.id)}
          onDismiss={(operation) => void state.dismissOperation(operation.id)}
        />
        {selected.size > 0 && (
          <div className="wt-bulk-bar" role="region" aria-label="Bulk destroy selection">
            <span>
              <strong>{selected.size}</strong> {selected.size === 1 ? "slot" : "slots"} selected
              {unavailable > 0 && <em className="wt-bulk-changed">{unavailable} no longer available</em>}
              {selected.size >= BULK_SELECTION_LIMIT && (
                <em className="wt-bulk-changed">
                  Limit of {BULK_SELECTION_LIMIT} reached{refused > 0 ? `; ${refused} ${refused === 1 ? "slot was" : "slots were"} not added` : ""}
                </em>
              )}
            </span>
            <Tooltip label="Preview destroying exactly the selected slots as one fixed set">
              <button className="btn btn-danger" type="button" onClick={(event) => request({ action: "destroy", target: { kind: "slots", slotIds: [...selected] } }, event.currentTarget)}>
                Destroy selected
              </button>
            </Tooltip>
            <Tooltip label="Clear the bulk destroy selection without changing any worktree">
              <button className="btn btn-ghost" type="button" onClick={() => { setChosen(new Set()); setRefused(0); }}>Clear selection</button>
            </Tooltip>
          </div>
        )}
        {!inventory && error && (
          <div className="wt-state wt-state-unavailable">
            <p><strong>Pool capacity could not be observed.</strong> {error}</p>
            <p>This is an outage, not an empty machine - existing pools and their slots are untouched. Refresh above to observe again.</p>
          </div>
        )}
        {!inventory && !error && (
          <>
            <PoolSkeleton />
            <p className="settings-hint">Observing Git, process, and provider state…</p>
          </>
        )}
        {inventory && inventory.repositories.length === 0 && (
          <div className="wt-state">
            <p><strong>No pools yet.</strong> Mission Control creates one the first time something needs a checkout in a repository.</p>
          </div>
        )}
        <div className="wt-pools">{inventory?.repositories.map((repo) => <PoolRow key={repo.id} repo={repo} overridden={Boolean(inventory.config.repositories[repo.commonDirectory])} updateConfig={state.updateConfig} pendingBySlot={pendingBySlot} selected={selected} emptyOrdinals={leftovers ? leftovers.emptyOrdinals.filter((entry) => entry.poolId === repo.id && !pendingPaths.has(entry.path)) : null} onSelect={select} onAction={request} />)}</div>
      </section>

      {leftovers && <LeftoverCheckouts leftovers={leftovers} pendingPaths={pendingPaths} onAction={request} />}

      {preview && <ActionDialog preview={preview} error={previewError} changed={previewChanged} busy={busy} onClose={close} onExecute={execute} onRefresh={() => { if (lastRequest) void state.requestPreview(lastRequest); }} />}
      {!preview && busy && <p className="wt-preview-loading" role="status">Building a fresh safety preview…</p>}
      {!preview && previewError && <p className="settings-error">{previewError}</p>}
    </section>
  );
}
