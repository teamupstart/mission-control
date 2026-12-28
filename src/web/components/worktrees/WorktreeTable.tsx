import { Fragment, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { TerminalBackendId } from "@shared/terminal.ts";
import type { NativeWorktreeSlotView, WorktreeOperationView } from "@shared/worktrees.ts";
import { openWorktreeTerminal } from "../../lib/api.ts";
import { useCopyFeedback } from "../../lib/clipboard.ts";
import { formatBytes, relativeTime } from "../../lib/format.ts";
import { useTerminalTargets, type TerminalTargetsState } from "../../lib/terminalTargets.ts";
import { BULK_SELECTION_LIMIT } from "../../lib/worktree-selection.ts";
import { heldByFinishedTask, sortWorktrees, worktreeStatus, type LeftForPerson } from "../../lib/worktree-view.ts";
import type { RequestWorktreeAction, WorktreeActions } from "../../useWorktreeActions.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { ActionMenu, type MenuAction } from "./ActionMenu.tsx";
import { StatusLabel } from "./parts.tsx";

const PAGE = 25;

interface RowAction {
  label: string;
  tooltip: string;
  run: (source: HTMLButtonElement) => void;
}

/** How a held worktree is freed, named for what is holding it. */
function freeAction(slot: NativeWorktreeSlotView, onAction: RequestWorktreeAction): RowAction {
  const run = (source: HTMLButtonElement) => onAction({ action: "return", slotId: slot.id }, source);
  if (slot.owner?.kind === "check") {
    return { label: "Stop check and free…", tooltip: "Review stopping this check and cleaning its worktree for the next one", run };
  }
  if (slot.owner?.kind === "manual") {
    return { label: "Release…", tooltip: "Review giving this worktree back so the next task can use it", run };
  }
  return slot.owner?.kind === "task" && !heldByFinishedTask(slot)
    ? { label: "Stop task and free…", tooltip: "Review stopping this task, archiving its work and cleaning its worktree", run }
    : { label: "Free…", tooltip: "Review archiving what is left here and cleaning the worktree for the next task", run };
}

function mergedWords(slot: NativeWorktreeSlotView): string {
  return slot.defaultRelation === "merged" ? "merged into the default branch"
    : slot.defaultRelation === "unmerged" ? "not merged into the default branch" : "could not tell whether it is merged";
}

function Fact({ term, children }: { term: string; children: React.ReactNode }): React.JSX.Element {
  return <div><dt>{term}</dt><dd>{children}</dd></div>;
}

/** Everything known about one worktree, for whoever needs more than its row says. */
function WorktreeDetails({ slot, terminals, terminal, onTerminal, onOpen }: {
  slot: NativeWorktreeSlotView;
  terminals: TerminalTargetsState;
  terminal: TerminalBackendId | null;
  onTerminal: (id: TerminalBackendId) => void;
  onOpen: () => void;
}): React.JSX.Element {
  const due = slot.owner?.cleanupDueAt;
  return (
    <div className="wtv-details">
      <dl>
        <Fact term="Folder"><code>{slot.path}</code></Fact>
        <Fact term="Commit">{slot.head ? <><code>{slot.head.slice(0, 9)}</code>, {mergedWords(slot)}</> : "Not known"}</Fact>
        <Fact term="Uncommitted files">{slot.dirty === null ? "Could not check" : slot.dirty ? "Yes" : "None"}</Fact>
        <Fact term="Programs in it">{slot.processes.count ?? "Could not check"}{slot.processes.reason && <span className="wtv-note"> {slot.processes.reason}</span>}</Fact>
        {slot.diskBytes !== null && <Fact term="Size">{formatBytes(slot.diskBytes)}</Fact>}
        {due != null && <Fact term="Freed after"><time dateTime={new Date(due).toISOString()}>{new Date(due).toLocaleString()}</time></Fact>}
        <Fact term="Kept between tasks">
          {!slot.preparedLayer ? "Not recorded yet. The next task that uses it runs setup and records it."
            : slot.preparedLayer.length === 0 ? "Nothing. Files Git ignores are removed after each task."
              : <ul>{slot.preparedLayer.map((path) => <li key={path}><code>{path}</code></li>)}</ul>}
        </Fact>
        {slot.state === "quarantined" && (
          <Fact term="Held back">
            {slot.quarantinedAt === null ? "Time not recorded"
              : <time dateTime={new Date(slot.quarantinedAt).toISOString()}>{relativeTime(slot.quarantinedAt)}, {new Date(slot.quarantinedAt).toLocaleString()}</time>}
            {slot.quarantineReason && <span className="wtv-note"> {slot.quarantineReason}</span>}
            {slot.heldReason && <span className="wtv-note"> {slot.heldReason}</span>}
          </Fact>
        )}
        {slot.diagnostic && !slot.quarantineReason && <Fact term="Last problem">{slot.diagnostic}</Fact>}
      </dl>
      <div className="wtv-details-open">
        <Tooltip label="Choose which terminal app opens this folder">
          <select aria-label={`Terminal app for worktree ${slot.ordinal}`} value={terminal ?? ""} disabled={!terminals.targets}
            onChange={(event) => onTerminal(event.target.value as TerminalBackendId)}>
            {!terminals.targets && <option value="">{terminals.failed ? "Could not check terminals" : "Checking terminals…"}</option>}
            {terminals.targets?.map((target) => (
              <option key={target.id} value={target.id} disabled={target.unavailable !== null}>{target.label}{target.unavailable ? `: ${target.unavailable}` : ""}</option>
            ))}
          </select>
        </Tooltip>
        <Tooltip label={terminal ? "Open a shell in this folder" : terminals.failed ? "Could not check which terminal apps are available" : "No terminal app is available"}>
          <button className="btn btn-sm" type="button" disabled={!terminal} onClick={onOpen}>Open in terminal</button>
        </Tooltip>
      </div>
    </div>
  );
}

function WorktreeRow({ slot, pending, left, actions, terminals, terminal, onTerminal }: {
  slot: NativeWorktreeSlotView;
  pending: WorktreeOperationView | null;
  left: LeftForPerson;
  actions: WorktreeActions;
  terminals: TerminalTargetsState;
  terminal: TerminalBackendId | null;
  onTerminal: (id: TerminalBackendId) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const copy = useCopyFeedback({ resetOn: slot.path });
  const status = worktreeStatus(slot, pending, left);
  const selected = actions.selected.has(slot.id);
  const full = actions.selected.size >= BULK_SELECTION_LIMIT;
  const deletable = slot.actions.includes("destroy");

  async function openTerminal(): Promise<void> {
    if (!terminal) return;
    setOpenError(null);
    const result = await openWorktreeTerminal(slot.id, terminal);
    if (!result.ok) setOpenError(result.error);
  }

  // A worktree with a cleanup waiting offers no second one, exactly as the daemon would refuse it.
  const can = (action: NativeWorktreeSlotView["actions"][number]) => pending === null && slot.actions.includes(action);
  const free = can("return") ? freeAction(slot, actions.request) : null;
  const remove: RowAction | null = can("destroy") ? {
    label: "Delete…", tooltip: "Review what is in this worktree before deleting it",
    run: (source) => actions.request({ action: "destroy", target: { kind: "slot", slotId: slot.id } }, source),
  } : null;
  const primary: RowAction | null = can("recover")
    ? { label: "Check and reuse…", tooltip: "Run every safety check on this worktree, then let the next task use it. Deletes nothing",
        run: (source) => actions.request({ action: "recover", slotId: slot.id }, source) }
    : free ?? remove;
  const menu: MenuAction[] = [
    { label: "Open in terminal", tooltip: terminal ? "Open a shell in this folder" : "No terminal app is available", disabled: !terminal, run: () => void openTerminal() },
    { label: "Copy path", tooltip: "Copy this worktree's folder path", run: () => void copy.copy(slot.path) },
    ...(free && free !== primary ? [{ ...free, note: "Cleans it for the next task" }] : []),
    ...(can("rebuildLayer") ? [{
      label: "Reinstall dependencies…", note: "Clears what is installed. The next task installs it again",
      tooltip: "Review clearing the installed dependencies in this worktree",
      run: (source: HTMLButtonElement) => actions.request({ action: "rebuildLayer", slotId: slot.id }, source),
    }] : []),
    ...(remove && remove !== primary ? [{
      ...remove, label: "Delete worktree…", danger: true,
      note: slot.owner?.kind === "task" || slot.owner?.kind === "check" ? `Frees it from its ${slot.owner.kind} first` : "Removes the folder and what is in it",
    }] : []),
  ];

  return (
    <Fragment>
      <tr className={open ? "is-open" : undefined} aria-label={`Worktree ${slot.ordinal}`}>
        <td className="wtv-col-select">
          {deletable && (
            <Tooltip label={pending ? "An action on this worktree is already waiting"
              : full && !selected ? `You can select up to ${BULK_SELECTION_LIMIT} worktrees. Clear one to add this`
                : "Select this worktree to delete it together with others"}>
              <input type="checkbox" aria-label={`Select worktree ${slot.ordinal}`} checked={selected}
                // One already selected can always be cleared; only the operator changes the selection.
                disabled={!selected && (pending !== null || full)}
                onChange={(event) => actions.select([slot.id], event.target.checked)} />
            </Tooltip>
          )}
        </td>
        <td className="wtv-col-id">
          <Tooltip label={open ? "Hide the details of this worktree" : "Show this worktree's folder, commit and what it keeps"}>
            <button type="button" className="wtv-expand" aria-expanded={open} aria-label={`Details of worktree ${slot.ordinal}`} onClick={() => setOpen((value) => !value)}>
              <Icon icon={ChevronRight} size="sm" />#{slot.ordinal}
            </button>
          </Tooltip>
        </td>
        <td className="wtv-col-status"><StatusLabel status={status} /></td>
        <td className="wtv-col-what">
          <span>{status.what}</span>
          <small role={copy.copied ? "status" : undefined}>{copy.copied ? "Path copied" : status.note}</small>
          {(copy.error || openError) && <small className="wtv-danger" role="alert">{copy.error ?? openError}</small>}
        </td>
        <td className="wtv-col-actions">
          <div>
            {primary && (
              <Tooltip label={primary.tooltip}>
                <button className={`btn btn-sm${status.group === "attention" ? "" : " btn-ghost"}`} type="button" onClick={(event) => primary.run(event.currentTarget)}>{primary.label}</button>
              </Tooltip>
            )}
            <ActionMenu label={`More actions for worktree ${slot.ordinal}`} title={`Worktree #${slot.ordinal}`} actions={menu} />
          </div>
        </td>
      </tr>
      {open && (
        <tr className="wtv-details-row">
          <td colSpan={5}>
            <WorktreeDetails slot={slot} terminals={terminals} terminal={terminal} onTerminal={onTerminal} onOpen={() => void openTerminal()} />
          </td>
        </tr>
      )}
    </Fragment>
  );
}

/** One repository's worktrees: what each is doing, what is in it and the one thing to do about it. */
export function WorktreeTable({ name, slots, left, actions }: {
  name: string;
  slots: readonly NativeWorktreeSlotView[];
  left: LeftForPerson;
  actions: WorktreeActions;
}): React.JSX.Element {
  const [limit, setLimit] = useState(PAGE);
  const terminals = useTerminalTargets();
  const [chosenTerminal, setChosenTerminal] = useState<TerminalBackendId | null>(null);
  const usable = terminals.targets?.filter((target) => target.unavailable === null) ?? [];
  const terminal = (usable.find((target) => target.id === chosenTerminal) ?? usable[0])?.id ?? null;
  const sorted = sortWorktrees(slots, left);
  const selectable = slots.filter((slot) => slot.actions.includes("destroy") && !actions.pendingBySlot.has(slot.id));
  const chosen = selectable.filter((slot) => actions.selected.has(slot.id)).length;
  const all = selectable.length > 0 && chosen === selectable.length;
  const remaining = sorted.length - limit;
  return (
    <>
      <table className="wtv-table" aria-label={`${name} worktrees`}>
        <thead>
          <tr>
            <th className="wtv-col-select" scope="col">
              <Tooltip label={all ? `Clear every ${name} worktree from the selection` : `Select every ${name} worktree that can be deleted, including those in use`}>
                <input type="checkbox" aria-label={`Select all ${name} worktrees`} checked={all} disabled={selectable.length === 0}
                  ref={(node) => { if (node) node.indeterminate = chosen > 0 && !all; }}
                  onChange={() => actions.select(selectable.map((slot) => slot.id), !all)} />
              </Tooltip>
            </th>
            <th className="wtv-col-id" scope="col">#</th>
            <th className="wtv-col-status" scope="col">Status</th>
            <th className="wtv-col-what" scope="col">What is in it</th>
            <th className="wtv-col-actions" scope="col"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {sorted.slice(0, limit).map((slot) => (
            <WorktreeRow key={slot.id} slot={slot} pending={actions.pendingBySlot.get(slot.id) ?? null} left={left} actions={actions}
              terminals={terminals} terminal={terminal} onTerminal={setChosenTerminal} />
          ))}
        </tbody>
      </table>
      {remaining > 0 && (
        <Tooltip label={`Show the next worktrees in ${name}`}>
          <button className="btn btn-ghost" type="button" onClick={() => setLimit((current) => current + PAGE)}>Show {Math.min(PAGE, remaining)} more of {remaining}</button>
        </Tooltip>
      )}
    </>
  );
}
