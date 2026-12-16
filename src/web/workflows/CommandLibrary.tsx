import { useFeatureFlag } from "../useFeatureFlag.ts";
import { INSPECTOR_RECOVERY_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { DEFAULT_LOCAL_INSPECTOR_SEVERITY, INSPECTOR_SEVERITIES } from "@shared/inspector-review.ts";
import { workflowCommandName } from "@shared/workflow.ts";
import { useWorkflowCommandSlots } from "./useWorkflowCommandSlots.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  WORKFLOW_CHECK_SLOTS,
  CODERABBIT_COMMAND_HELP,
  CODERABBIT_SEVERITIES,
  DEFAULT_CODERABBIT_COMMAND,
  WORKFLOW_COMMAND_PURPOSE,
  WORKFLOW_COMMAND_DEFAULT_MAX_RUNS,
  WORKFLOW_COMMAND_DEFAULT_TIMEOUT_MS,
  WORKFLOW_LIMITS,
  checkCommandRoot,
  codeRabbitReviewArgv,
  formatCheckCommand,
  isCodeRabbitCommand,
  parseCheckCommand,
  workflowCommandFact,
  workflowCommandRunsFact,
  WORKFLOW_COMMAND_UNKNOWN,
} from "@shared/workflow.ts";
import type {
  CodeRabbitSeverity,
  WorkflowCheckSlot,
  WorkflowCommandOverride,
  WorkflowCommandFailurePolicy,
  WorkflowCommandView,
} from "@shared/workflow.ts";
import { fetchRepos, fetchWorkflowRepoAllowlist, resolveRepo } from "../lib/api.ts";
import { RepoCombobox } from "../components/RepoCombobox.tsx";
import { RepositoryName } from "../components/RepositoryName.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { LibraryBackRow } from "../library/LibraryBackRow.tsx";
import { LibraryRailGroup, LibraryRailRow } from "../library/LibraryRail.tsx";
import {
  LibraryPropertyChip,
  LibraryPropertyChips,
} from "../library/LibraryPropertyChip.tsx";
import { LibraryWorkspaceHeader } from "../library/LibraryWorkspaceHeader.tsx";
import { useLibraryEscape } from "../library/useLibraryEscape.ts";
import { workflowRequest, WorkflowApiError } from "./workflowApi.ts";
import { useTourTargetRef } from "../tour/target-context.tsx";
import {
  WorkflowConfirmModal,
  type WorkflowConfirmRequest,
} from "./WorkflowConfirmModal.tsx";

/**
 * The Global Command catalog, as a Library authoring surface: what each portable workflow
 * slot runs on this machine, and where that is not true.
 *
 * Structurally the Persona and SessionAction libraries - fixed rail on the left, one editor
 * on the right, a local draft, a discard guard and a compare-and-swap save - because an
 * operator who has navigated one should not have to learn a third shape. It draws the rail
 * out of the SHARED primitives under `src/web/library/` rather than a fourth copy of them.
 * What is different is that the rail is CLOSED: built-in slots ship with the product,
 * so there is no New, no duplicate, no archive, and no empty state. A slot nobody has
 * configured is still a row.
 *
 * The body is one TABLE OF RULES, and that is this screen's whole argument. A slot holds one
 * repository-neutral default plus a list of exceptions, and the longest matching path wins -
 * but the screen used to draw the default as its own titled section above an unrelated list,
 * so the one structure an operator has to hold in their head (these are rules, and they are
 * ordered) was the one thing the layout denied. The default is now the first row of the same
 * table, labelled as the rule it actually is; the add row is visibly an add row rather than a
 * third entry indistinguishable from the two saved ones; and every rule carries its parsed
 * argv, which is where a quoting mistake becomes visible.
 *
 * It reads the catalog off the SSE stream through `MissionState` and writes through the
 * dedicated `/api/workflow-commands/:slot` route. There is no second fetch of the catalog
 * and no legacy `checkCommands` write anywhere in this file: one durable authority, reached
 * one way.
 *
 * Nothing here executes anything. Saving a Command stores an argv; a workflow reaching the
 * slot in a Trust-granted repository is what runs it, later, in a commit-pinned checkout.
 */

/** The editor's local draft: the default as TYPED text, and the override rows as argv. */
export interface CommandDraft {
  /** Blank means "no global default", which is `null` on the wire and never an empty argv. */
  defaultText: string;
  overrides: (WorkflowCommandOverride & { reviewCommandText?: string })[];
  /**
   * How many times this Command may execute in one workflow run.
   *
   * A NUMBER in the draft rather than typed text, because the control is a bounded select
   * and there is no half-typed state to represent. That is the whole reason it is a select:
   * every other field here can be mid-edit and invalid, and a budget that could be blank,
   * `abc`, or `0` would need three refusal sentences for a value with twenty legal answers.
   */
  maxRuns: number;
  inspectorSeverity?: WorkflowCommandView["inspectorSeverity"];
  timeoutMs?: number | null;
  onUnavailable?: WorkflowCommandFailurePolicy;
  onBudgetExhausted?: WorkflowCommandFailurePolicy;
}

/** Every budget an operator may choose, smallest first. */
export const COMMAND_MAX_RUNS_CHOICES: number[] = Array.from(
  { length: WORKFLOW_LIMITS.commandMaxRunsMax - WORKFLOW_LIMITS.commandMaxRunsMin + 1 },
  (_unused, index) => WORKFLOW_LIMITS.commandMaxRunsMin + index,
);

/**
 * One budget as its option label.
 *
 * The ceiling says "every round" because that is what it MEANS rather than what it counts: a
 * run is an initial submission plus at most `repairRoundsMax` repair rounds, so a budget of
 * one more than that cap can never be spent, and an operator looking for "keep running this
 * like it used to" needs to find it without doing that arithmetic themselves.
 */
export function commandMaxRunsLabel(runs: number): string {
  if (runs === 1) return "Once per run";
  if (runs >= WORKFLOW_LIMITS.commandMaxRunsMax) return `${runs} times per run (every round)`;
  return `${runs} times per run`;
}

/**
 * Override rows in the order the daemon returns them: `repo_root ASC` under SQLite's binary
 * collation.
 *
 * Matched rather than re-invented so a saved draft looks identical to the row that comes
 * back over SSE - otherwise every save would visibly reorder the list. Compared by code unit
 * rather than through `localeCompare`, because the store's `ORDER BY` is not locale-aware
 * and a list sorted two ways is a list that flickers on save.
 */
function byRepoRoot(a: WorkflowCommandOverride, b: WorkflowCommandOverride): number {
  if (a.repoRoot === b.repoRoot) return 0;
  return a.repoRoot < b.repoRoot ? -1 : 1;
}

/** Compare typed rules by value, independent of JSON object property insertion order. */
function copyCommandRule(entry: WorkflowCommandOverride): WorkflowCommandOverride {
  return { repoRoot: entry.repoRoot, command: [...entry.command],
    ...(entry.review ? { review: {
      kind: "coderabbit", baseRef: entry.review.baseRef, severity: entry.review.severity,
      ...(entry.review.command ? { command: [...entry.review.command] } : {}),
    } } : {}) };
}

function parseCodeRabbitCommand(text: string) {
  const parsed = parseCheckCommand(text);
  return parsed.ok && !isCodeRabbitCommand(parsed.argv)
    ? { ok: false as const, error: CODERABBIT_COMMAND_HELP }
    : parsed;
}

function codeRabbitCommandPreview(text: string, inherited: string, severity: CodeRabbitSeverity, base: string): string {
  const parsed = parseCodeRabbitCommand(text.trim() ? text : inherited);
  return parsed.ok
    ? formatCheckCommand(codeRabbitReviewArgv(parsed.argv, severity, base))
    : "Enter a supported CodeRabbit command to preview the review.";
}

/** The draft one stored slot opens as. */
export function commandDraftFrom(view: WorkflowCommandView | null): CommandDraft {
  return {
    defaultText: view?.defaultCommand ? formatCheckCommand(view.defaultCommand) : "",
    overrides: (view?.overrides ?? []).map((entry) => ({
      ...copyCommandRule(entry),
      ...(entry.review ? { reviewCommandText: entry.review.command ? formatCheckCommand(entry.review.command) : "" } : {}),
    })),
    // A slot the catalog has not delivered opens at the same budget a fresh one carries, so
    // the control never shows a number the daemon would disagree with.
    maxRuns: view?.maxRuns ?? WORKFLOW_COMMAND_DEFAULT_MAX_RUNS,
    timeoutMs: view?.timeoutMs ?? null,
    ...(view?.inspectorSeverity === undefined ? {} : { inspectorSeverity: view.inspectorSeverity }),
    onUnavailable: view?.onUnavailable ?? "skip",
    onBudgetExhausted: view?.onBudgetExhausted ?? "skip",
  };
}

/**
 * Whether the draft says anything the stored slot does not.
 *
 * The default is compared as PARSED argv rather than as text, so trailing whitespace and a
 * re-quoted-but-identical line are not unsaved changes an operator has to answer a dialog
 * about. A line that does not parse is dirty by definition - it cannot equal any stored
 * argv - which is the honest answer while it is still being typed.
 */
export function commandDraftDirty(draft: CommandDraft, view: WorkflowCommandView | null): boolean {
  const update = commandUpdateBody(draft, view?.revision ?? 0, view?.slot);
  if (!update.ok) return true;
  if (JSON.stringify(update.body.defaultCommand) !== JSON.stringify(view?.defaultCommand ?? null)) return true;
  if (draft.inspectorSeverity !== view?.inspectorSeverity) return true;
  if (draft.maxRuns !== (view?.maxRuns ?? WORKFLOW_COMMAND_DEFAULT_MAX_RUNS)) return true;
  if ((draft.timeoutMs ?? null) !== (view?.timeoutMs ?? null)) return true;
  if ((draft.onUnavailable ?? "skip") !== (view?.onUnavailable ?? "skip")) return true;
  if ((draft.onBudgetExhausted ?? "skip") !== (view?.onBudgetExhausted ?? "skip")) return true;
  return JSON.stringify(update.body.overrides.map(copyCommandRule))
    !== JSON.stringify((view?.overrides ?? []).map(copyCommandRule));
}

/**
 * The draft as the update body Phase 1's route accepts, or the sentence saying why it is not
 * one yet.
 *
 * Every field is always present, because the route replaces a slot's COMPLETE state in one
 * compare-and-swap: omitting `overrides` would clear every exception, omitting
 * `defaultCommand` would clear the machine-wide command, and the route refuses a body with no
 * `maxRuns` rather than guessing at a budget. There is no partial save to make.
 *
 * Pure and exported: a static render cannot type into the box, so this is the only place the
 * blank-means-null rule and the parse refusal are assertable.
 */
export function commandUpdateBody(
  draft: CommandDraft,
  expectedRevision: number,
  slot?: WorkflowCheckSlot,
): {
  ok: true;
  body: {
    expectedRevision: number;
    defaultCommand: string[] | null;
    overrides: WorkflowCommandOverride[];
    maxRuns: number;
    inspectorSeverity?: WorkflowCommandView["inspectorSeverity"];
    timeoutMs: number | null;
    onUnavailable: WorkflowCommandFailurePolicy;
    onBudgetExhausted: WorkflowCommandFailurePolicy;
  };
}
  | { ok: false; error: string } {
  const line = draft.defaultText.trim();
  let defaultCommand: string[] | null = null;
  if (line !== "") {
    const parsed = slot === "coderabbit" ? parseCodeRabbitCommand(draft.defaultText) : parseCheckCommand(draft.defaultText);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    defaultCommand = parsed.argv;
  }
  const overrides: WorkflowCommandOverride[] = [];
  for (const { reviewCommandText, ...rule } of draft.overrides) {
    if (rule.review && reviewCommandText !== undefined) {
      const { kind, baseRef, severity } = rule.review;
      rule.review = { kind, baseRef, severity };
      if (reviewCommandText.trim()) {
        const parsed = parseCodeRabbitCommand(reviewCommandText);
        if (!parsed.ok) return { ok: false, error: `${rule.repoRoot}: ${parsed.error}` };
        rule.review = { ...rule.review, command: parsed.argv };
      }
    }
    overrides.push(rule);
  }
  return {
    ok: true,
    body: {
      expectedRevision,
      defaultCommand,
      overrides: overrides.sort(byRepoRoot),
      maxRuns: draft.maxRuns,
      ...(slot === "inspector" ? { inspectorSeverity: draft.inspectorSeverity ?? DEFAULT_LOCAL_INSPECTOR_SEVERITY } : {}),
      timeoutMs: draft.timeoutMs ?? null,
      onUnavailable: draft.onUnavailable ?? "skip",
      onBudgetExhausted: draft.onBudgetExhausted ?? "skip",
    },
  };
}

/**
 * What the editor should do when the streamed view, its baseline and a held conflict are
 * compared - the whole synchronization decision, as one pure function.
 *
 * Extracted because the interesting cases cannot be reached by rendering: they are races
 * between a compare-and-swap refusal and an SSE delivery, and every one of them is a way to
 * lose an operator's typing or strand them in a retry loop.
 *
 * The rule is that **the stream is only ever adopted when it is NEWER than what this editor
 * already holds, and a conflict is only retired when the stream has caught up to the
 * revision that conflict names.** Those are two different questions, and conflating them is
 * what a comparison against the baseline alone does: a 409 is the server saying a newer
 * revision exists, and the stream still sitting at the baseline says nothing about whether
 * that is still true. It is not merely stale - it is an answer to a different question.
 */
export interface CommandSyncState {
  /** The slot as the live catalog has it, or null before the snapshot. */
  selected: WorkflowCommandView | null;
  /** The revision the open draft was taken from. */
  baseline: WorkflowCommandView | null;
  /** A newer committed view already being held, from a refusal or an earlier delivery. */
  conflict: WorkflowCommandView | null;
  dirty: boolean;
}

export type CommandSync =
  /** Leave everything alone. */
  | { kind: "idle" }
  /** Follow the stream: replace the baseline and the draft with this view. */
  | { kind: "adopt"; view: WorkflowCommandView }
  /** Hold this newer view for the operator to decide about. */
  | { kind: "conflict"; view: WorkflowCommandView }
  /** The conflict is over - the stream reached the revision it named. */
  | { kind: "resolved" };

export function commandSync({ selected, baseline, conflict, dirty }: CommandSyncState): CommandSync {
  if (!selected) return { kind: "idle" };
  // `<=`, not `===`, and the difference is a bug of its own: after Load newer the baseline is
  // the REFUSAL's view, which the stream has not delivered yet, so it sits BEHIND. Treating
  // only equality as "nothing to do" would adopt that older streamed view a render later and
  // silently undo the adoption the operator just asked for.
  if (baseline && selected.revision <= baseline.revision) {
    return conflict && selected.revision >= conflict.revision
      ? { kind: "resolved" }
      : { kind: "idle" };
  }
  if (!dirty) return { kind: "adopt", view: selected };
  // Whichever committed view is newer. A refusal can name a revision two saves ahead of the
  // one the stream has managed to deliver, and offering the older of the two as "the newer
  // revision" would hand the operator a Load newer that still cannot be saved over.
  return {
    kind: "conflict",
    view: conflict && conflict.revision > selected.revision ? conflict : selected,
  };
}

/**
 * The paths the override picker offers: the allowlisted repositories first, then the rest of
 * the workspace scan, de-duplicated and each listed once.
 *
 * Moved here with the editor it belongs to. Two reasons it is not simply the workspace list
 * the dispatch form offers. A Command only ever RUNS in a repository granted the Workflows
 * cell in Trust - an override anywhere else passes with a note - so those are the useful
 * answers and they lead. And the allowlist holds resolved roots from anywhere on disk, while
 * `/api/repos` scans the workspace roots only, so a repository granted from outside them is
 * absent from that scan entirely: offered nowhere, the one repository a Command can run in
 * would still have to be typed from memory.
 *
 * Order-preserving rather than sorted, because the leading group is the claim being made.
 */
export function commandRepoOptions(
  workspaceRepos: readonly string[],
  allowlist: readonly string[],
): string[] {
  return [...new Set([...allowlist, ...workspaceRepos])];
}

/**
 * What the table says between the default rule and the add row when there are no exceptions -
 * which of THREE states the draft is in.
 *
 * The row exists to tell an operator what "no exceptions" means for this slot, and that
 * depends entirely on whether there is a default to fall back to. Three states, because
 * "there is text in the box" is not the same question as "there is a default":
 *
 * - blank, so nothing resolves and the slot skips;
 * - a line that PARSES, which is the only kind a repository can fall back to;
 * - a line that does not parse yet, which cannot even be saved. The operator most likely to
 *   be reading this row is the one mid-keystroke, and describing their half-typed line as
 *   active is the row asserting a state that does not exist.
 *
 * Phrased with `resolve` rather than as what will run, matching
 * `workflowCommandStatusSentence`: this section is about which argv a location picks, and
 * whether that argv is then executed is a question owned by Trust and the machine switch.
 *
 * Pure and exported because a static render types nothing, so the middle state - the one that
 * only exists between two keystrokes - is unreachable any other way.
 */
export function overridesEmptyMessage(defaultText: string): string {
  if (defaultText.trim() === "") {
    return "No exceptions, and no default - this Command resolves to nothing and skips.";
  }
  if (!parseCheckCommand(defaultText).ok) {
    return "No exceptions, and the default above is not a command yet - nothing resolves "
      + "until it is.";
  }
  return "No exceptions - every repository resolves to the default above.";
}

/** `Revision 3 · updated <date>`, or the honest answer for a slot nobody has saved yet. */
export function commandRevisionLine(view: WorkflowCommandView | null): string {
  // The same sentence every other Command surface uses for an absent view, through the same
  // constant: "the daemon has not said" is one state and deserves one wording.
  if (!view) return WORKFLOW_COMMAND_UNKNOWN;
  if (view.revision <= 1 && view.defaultCommand === null && view.overrides.length === 0) {
    return "Never configured on this machine";
  }
  return `Revision ${view.revision} · updated ${new Date(view.updatedAt).toLocaleString()}`;
}

/**
 * An argv, numbered, as the one readout every rule in the table carries.
 *
 * There is no shell anywhere in this path, so the split is OURS and an operator has to be
 * able to SEE it rather than trust it - `npm run test -- --grep "a b"` is four arguments or
 * six depending on a rule nobody can read off the box they typed into. Until this phase the
 * readout was offered for the default alone, so the two rules most likely to carry a quoting
 * mistake - the exceptions somebody wrote once and never re-read - were the two it did not
 * cover.
 *
 * One helper rather than three copies, because a rule that numbers its arguments differently
 * from the rule above it is a table you cannot compare down a column.
 */
export function argvReadout(argv: readonly string[]): string {
  return `Runs as: ${argv.map((arg, index) => `${index + 1}. ${arg}`).join("   ")}`;
}

/**
 * The typed line, split the way the daemon will split it - or the refusal, said early.
 *
 * Exported and pure because a static render cannot type into the box, so the refusal - the
 * state a half-quoted line leaves the default rule in - is unreachable any other way.
 */
export function argvPreview(line: string): string {
  if (line.trim() === "") return "Leave this empty for no machine-wide default.";
  const parsed = parseCheckCommand(line);
  return parsed.ok ? argvReadout(parsed.argv) : parsed.error;
}

function isSlot(value: string | null): value is WorkflowCheckSlot {
  return value !== null && (WORKFLOW_CHECK_SLOTS as readonly string[]).includes(value);
}

export function CommandLibrary({
  commands,
  hasSnapshot = false,
  initialSlot = null,
  isOverlayOpen,
  onLeave,
  onDirtyChange,
  onSelectionChange,
}: {
  /** The live catalog, four entries in slot order. Never fetched again here. */
  commands: WorkflowCommandView[];
  /**
   * Whether the SSE snapshot has landed. Without it an unconfigured slot and an unread one
   * look identical, and this editor would invite an operator to type over a command that is
   * about to arrive.
   */
  hasSnapshot?: boolean;
  /** The slot the ROUTE asked for, read once as this surface mounts. */
  initialSlot?: string | null;
  /**
   * Whether any `<Overlay>` owns the screen, so the Escape ladder stands down for it.
   *
   * A getter over App's ref rather than a boolean, so it is correct in the same commit a
   * modal mounts - the same contract the Persona and Action libraries already take it under
   * for their save shortcut. This surface and the workflow builder never received it before
   * the ladder needed it: its conflict confirmation and the router's dirty gate are both
   * overlays this page must not answer over.
   */
  isOverlayOpen: () => boolean;
  /**
   * Leave this surface for the Library index. App points it at the router's `navigate`, so
   * the back row and Escape leave by ONE path and an unsaved draft raises the existing
   * leave-with-unsaved-changes dialog rather than being dropped.
   */
  onLeave: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onSelectionChange?: (slot: string | null) => void;
}): React.JSX.Element {
  const visibleSlots = useWorkflowCommandSlots();
  const automaticInspector = useFeatureFlag(INSPECTOR_RECOVERY_FLAG_ID);
  const showInspector = visibleSlots.some(slot => slot === "inspector");
  const [selectedSlot, setSelectedSlot] = useState<WorkflowCheckSlot>(
    () => (isSlot(initialSlot) ? initialSlot : WORKFLOW_CHECK_SLOTS[0]),
  );
  const bySlot = useMemo(
    () => new Map(commands.map((view) => [view.slot, view])),
    [commands],
  );
  const selected = bySlot.get(selectedSlot) ?? null;

  /**
   * The stored slot this draft was taken FROM, held rather than re-read.
   *
   * It is what dirtiness is measured against and what the save's expected revision comes
   * from, and both have to survive a newer revision arriving over SSE while the operator is
   * typing - which is precisely the case the conflict below exists for.
   */
  const [baseline, setBaseline] = useState<WorkflowCommandView | null>(selected);
  const [draft, setDraft] = useState<CommandDraft>(() => commandDraftFrom(selected));
  /** A revision that landed while this draft was dirty. Never applied silently. */
  const [conflict, setConflict] = useState<WorkflowCommandView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<WorkflowConfirmRequest | null>(null);
  const [overridePath, setOverridePath] = useState("");
  const [overrideCommand, setOverrideCommand] = useState("");
  const [repos, setRepos] = useState<string[]>([]);
  const [allowlist, setAllowlist] = useState<string[]>([]);
  /** The add row's repository box, so a swallowed Escape can hand the caret back. */
  const overrideRepoRef = useRef<HTMLInputElement>(null);

  const dirty = commandDraftDirty(draft, baseline);

  // This screen has no document editor, so its ladder is the two rungs the other three
  // share minus the CodeMirror case: a press inside the default/override fields or the
  // repository combobox leaves that field, and the next one leaves the page.
  useLibraryEscape({ isOverlayOpen, onLeave });

  const adopt = useCallback((view: WorkflowCommandView | null): void => {
    setBaseline(view);
    setDraft(commandDraftFrom(view));
    setConflict(null);
    setError(null);
  }, []);

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  /**
   * A slot the ROUTE moved to while this surface stayed mounted.
   *
   * Selecting from the rail rewrites the hash through `replaceState` and builds no history
   * entry, so that is not what this is for. It is for the three moves a bookmarkable page
   * actually receives: a pasted link into the tab already here, a followed link, and Back or
   * Forward across two `#/library/commands/<slot>` entries. All three are same-document, so
   * React keeps this component and the `useState` initializer does not run again - and
   * without this the address bar would name `lint` while the editor went on showing `test`,
   * which is the deep link failing at the one job it has.
   *
   * Honoured on the EDGE of the routed value, the way `PersonaLibrary` honours `startNew`,
   * and that is load-bearing rather than stylistic: comparing `routedSlot` against
   * `selectedSlot` instead would fire the instant the operator picked a row in the rail -
   * `selectedSlot` moves first and the route follows a render later - and snap the selection
   * straight back to where it came from.
   *
   * No discard guard here, deliberately. A hash change that leaves a dirty draft is already
   * held by the router's own gate, which puts the address bar back and asks; this runs only
   * once that gate has let the route through. Asking again would be a second dialog about a
   * discard the operator has just answered for - the same reason `replaceLibrarySelection`
   * bypasses the gate in the other direction.
   */
  /*
   * The guided tour's three semantic handles on this screen: the rule that applies where no
   * override matches, the row that writes an exception, and the promoted verb that saves both
   * at once. Registration is inert unless a tour is running.
   */
  const tourDefaultRef = useTourTargetRef<HTMLTableRowElement>("library:command-default");
  const tourOverridesRef = useTourTargetRef<HTMLTableRowElement>("library:command-overrides");
  const tourSaveRef = useTourTargetRef<HTMLButtonElement>("library:command-save");
  const routedSlot = isSlot(initialSlot) ? initialSlot : null;
  const routedRef = useRef(routedSlot);
  useEffect(() => {
    if (routedSlot === routedRef.current) return;
    routedRef.current = routedSlot;
    if (!routedSlot || routedSlot === selectedSlot) return;
    setSelectedSlot(routedSlot);
    adopt(bySlot.get(routedSlot) ?? null);
    setOverridePath("");
    setOverrideCommand("");
  }, [adopt, bySlot, routedSlot, selectedSlot]);

  /**
   * What is open, reported however it came to be open. See `PersonaLibrary`.
   *
   * `routedSlot` is a dependency as well as `selectedSlot`, and it is there for the case the
   * selection alone cannot see: a hash arriving with no usable slot on it - `#/library/commands`
   * itself, or `/deploy`, which the router drops to the same thing. The editor rightly keeps
   * what it had open, so `selectedSlot` does not move and an effect keyed on it alone would
   * never fire, leaving the address bar naming the shelf while the screen shows `lint`. Re-
   * reporting stamps what is actually open back onto the hash. It cannot loop: `replace`
   * returns early once the hash already says that.
   */
  useEffect(
    () => onSelectionChange?.(selectedSlot),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- routedSlot is a trigger, not a read
    [onSelectionChange, routedSlot, selectedSlot],
  );

  /**
   * A newer revision of the OPEN slot, adopted when nothing is at stake and surfaced when
   * something is.
   *
   * A clean draft is a mirror, so it follows the daemon - which is what makes a save in
   * another window show up here. A dirty one is the operator's typing, and overwriting it
   * with somebody else's save would be this feature losing work silently; the conflict
   * banner is offered instead, and it is their decision.
   *
   * The decision itself is `commandSync`, which is where the reasoning and the tests live.
   * `conflict` is a dependency because it is now read rather than only written: this cannot
   * loop, because every branch settles on a value the next pass returns `idle` for.
   *
   * `dirty` is derived from `draft` and `baseline`, both of which are dependencies through
   * it; listing it directly is what makes "became clean, then a revision arrives" adopt.
   */
  useEffect(() => {
    const next = commandSync({ selected, baseline, conflict, dirty });
    if (next.kind === "adopt") adopt(next.view);
    else if (next.kind === "conflict") setConflict(next.view);
    else if (next.kind === "resolved") setConflict(null);
  }, [adopt, baseline, conflict, dirty, selected]);

  // Index the workspace's repositories so an override's path can be picked rather than typed
  // from memory, and lead with the ones Trust has granted the Workflows cell - the only
  // places a Command can actually run. Both are read ONCE: a workspace scan and a consent
  // grant move about as often as the app itself, and a poll beside the SSE stream would be a
  // fetch loop bought for a picker.
  useEffect(() => {
    let alive = true;
    void fetchRepos().then((list) => {
      if (alive) setRepos(list);
    });
    void fetchWorkflowRepoAllowlist().then((list) => {
      if (alive) setAllowlist(list);
    });
    return () => { alive = false; };
  }, []);

  function guardDiscard(what: string, action: () => void): void {
    if (!dirty) {
      action();
      return;
    }
    setConfirm({
      title: "Discard unsaved Command changes",
      body: `The editor has changes that have not been saved. ${what} discards them.`,
      confirmLabel: "Discard changes",
      confirmHint: "Throw the unsaved edits away and continue",
      danger: true,
      onConfirm: action,
    });
  }

  function select(slot: WorkflowCheckSlot): void {
    if (slot === selectedSlot) return;
    guardDiscard(`Opening the ${slot} Command`, () => {
      setSelectedSlot(slot);
      adopt(bySlot.get(slot) ?? null);
      setOverridePath("");
      setOverrideCommand("");
    });
  }

  const isCodeRabbit = selectedSlot === "coderabbit";
  const isInspector = selectedSlot === "inspector";
  const builtInCodeRabbitCommand = formatCheckCommand(DEFAULT_CODERABBIT_COMMAND);
  const defaultCodeRabbitCommand = draft.defaultText.trim() || builtInCodeRabbitCommand;

  async function addOverride(): Promise<void> {
    const typed = overridePath.trim();
    if (!typed || saving) return;
    const parsed = isCodeRabbit ? { ok: true as const, argv: [] } : parseCheckCommand(overrideCommand);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const resolved = await resolveRepo(typed);
      if (!resolved.ok) {
        setError(resolved.error);
        return;
      }
      // The TYPED path when it is inside the repository, not the resolved root. Resolving is
      // lossy in exactly the direction that matters - `/repo/packages/web` resolves to
      // `/repo` - so storing the root alone would make a nested override unconfigurable.
      const root = checkCommandRoot(resolved.repoRoot, resolved.path);
      if (isCodeRabbit && root !== resolved.repoRoot) { setError("CodeRabbit tuning must name the repository root"); return; }
      setDraft((current) => ({
        ...current,
        // Replace rather than append on a repeat: `(slot, repoRoot)` is one identity, and the
        // route refuses a duplicate outright rather than picking one for us.
        overrides: [
          ...current.overrides.filter((entry) => entry.repoRoot !== root),
          { repoRoot: root, command: parsed.argv, ...(isCodeRabbit ? { review: { kind: "coderabbit" as const, baseRef: null, severity: "major" as const } } : {}) },
        ].sort(byRepoRoot),
      }));
      setOverridePath("");
      setOverrideCommand("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not resolve repository");
    } finally {
      setSaving(false);
    }
  }

  function removeOverride(repoRoot: string): void {
    setDraft((current) => ({
      ...current,
      overrides: current.overrides.filter((entry) => entry.repoRoot !== repoRoot),
    }));
  }

  async function save(): Promise<void> {
    if (!baseline || saving || (isInspector && !showInspector)) return;
    const body = commandUpdateBody(draft, baseline.revision, selectedSlot);
    if (!body.ok) {
      setError(body.error);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await workflowRequest<WorkflowCommandView>(
        `/api/workflow-commands/${selectedSlot}`,
        { method: "PUT", body: JSON.stringify(body.body) },
      );
      adopt(saved);
    } catch (caught) {
      if (caught instanceof WorkflowApiError && caught.status === 409) {
        // The refusal carries the committed view, so the conflict banner can offer the
        // newer revision rather than telling the operator to reload and find it themselves.
        const current = caught.body?.current as WorkflowCommandView | undefined;
        if (current) setConflict(current);
        setError(
          "Another window saved this Command first. Your typing is untouched - load the newer "
          + "revision, or save again to write over it.",
        );
      } else {
        setError(caught instanceof Error ? caught.message : "Could not save this Command");
      }
    } finally {
      setSaving(false);
    }
  }

  /** Write the held draft onto the revision that now exists, rather than the one it started on. */
  function reapply(): void {
    if (conflict) setBaseline(conflict);
    setConflict(null);
    setError(null);
  }

  const preview = argvPreview(draft.defaultText);
  const parsedOverride = overrideCommand.trim() === "" ? null : parseCheckCommand(overrideCommand);

  return (
    <section className="wf-command-library">
      <aside className="wf-command-sidebar" aria-label="Command library">
        <LibraryBackRow onLeave={onLeave} />
        <div className="wf-command-sidebar-head">
          <div>
            <h3>Commands</h3>
            <p>{visibleSlots.length} slots</p>
          </div>
        </div>
        <div className="wf-command-list">
          {/* One group, not Built-in versus Yours: there is no second kind of slot and there
              never will be. The head still earns its place - it carries the count, and it is
              where `Built-in` is said ONCE for four rows instead of as a tag on each. */}
          <LibraryRailGroup label="Built-in slots" count={visibleSlots.length}>
            {visibleSlots.map((slot) => (
              <LibraryRailRow
                key={slot}
                className="wf-command-list-item"
                name={workflowCommandName(slot)}
                /*
                 * The durable state of the slot, through the SAME helper the shelf card and
                 * the workflow palette read. Which of the four has exceptions is the fact
                 * that tells these rows apart, and it was previously below the slot's
                 * purpose - a sentence identical for every machine, and so worth nothing in
                 * a list whose job is to distinguish. The purpose moved to the tooltip and
                 * to the workspace's own note, where it is read once.
                 */
                detail={workflowCommandFact(bySlot.get(slot) ?? null, hasSnapshot)}
                selected={selectedSlot === slot}
                tooltip={`${WORKFLOW_COMMAND_PURPOSE[slot]} Set what it runs on this machine.`}
                onSelect={() => select(slot)}
              />
            ))}
          </LibraryRailGroup>
        </div>
        {/* Why there is no New here, said where the missing control would have been. The
            other two rails end in controls; this one ends in the reason it has none. */}
        <p className="wf-command-rail-foot">
          These slots ship with Mission Control and operators cannot author another. A
          workflow names a slot, never a command.
        </p>
      </aside>

      <div className="wf-command-workspace">
        {isInspector && !showInspector ? <p role="status">This Command is unavailable.</p> : <article className="wf-command-editor">
          <LibraryWorkspaceHeader
            className="wf-command-editor-head"
            title={
              <div className="lib-work-name">
                {/* Bare, and it stays bare: the slot IS the accessible name three Playwright
                    specs open this screen by, so the built-in tag is its sibling rather than
                    a second word inside it. */}
                <h3>{workflowCommandName(selectedSlot)}</h3>
                <span className="lib-tag lib-tag-builtin">built-in slot</span>
              </div>
            }
            meta={
              <div className="lib-work-meta">
                {/* While a conflict is held, this says which revision the DRAFT is against.
                    `commandRevisionLine` describes the stored slot, and a slot nobody had
                    configured before the other window saved would otherwise read "Never
                    configured on this machine" directly under a banner announcing r2. */}
                <p className="wf-command-revision">
                  {conflict
                    ? `Editing revision ${baseline?.revision ?? 1}`
                    : commandRevisionLine(baseline)}
                </p>
              </div>
            }
            primary={{
              label: saving ? "Saving…" : "Save Command",
              hint: dirty
                ? "Replace this slot's default and overrides together"
                : "No unsaved changes",
              disabled: !baseline || saving || !dirty,
              onClick: () => void save(),
            }}
            primaryRef={tourSaveRef}
            /* No overflow menu, and that is the fixed catalog again rather than an omission:
               there is no Copy, Download, Duplicate or Archive for a slot that ships with the
               product. `LibraryOverflowMenu` draws nothing for an empty action list, so the
               header renders one promoted verb and stops. */
            menuLabel="More Command actions"
          />

          {/* Two facts about the open slot, read-only because neither is a setting: how many
              exceptions it carries, and the shape of the execution the table below configures.
              The count is the DRAFT's, so it agrees with the rows underneath it rather than
              with the rail - which carries the stored slot, and is deliberately the one place
              on this screen that still says what the daemon holds while you are typing. */}
          <LibraryPropertyChips>
            <LibraryPropertyChip
              name="overrides"
              value={String(draft.overrides.length)}
              mono
              tooltip={draft.overrides.length === 0
                ? "No exceptions in this slot - every repository resolves to the default"
                : "Repository exceptions in this slot. Where two match, the longest path wins."}
            />
            {/* Named `execution` rather than `runs`, which it was until the run budget moved
                in above it. Two chips-worth of "runs" on one screen - one meaning "how the
                command is executed", the other "how many times it may be" - is a collision an
                operator has to resolve by reading both, and only one of them is a setting. */}
            <LibraryPropertyChip
              name="execution"
              value="no shell, commit-pinned checkout"
              align="end"
              tooltip="A Command is executed without a shell, in a commit-pinned checkout, and only in a repository granted the Workflows cell in Trust"
            />
          </LibraryPropertyChips>

          {/* The one execution note on this surface. Stated once, beside the form, rather than
              repeated around every input: what is authorized is a machine-wide choice made in
              Settings and a per-repository grant made in Trust, and repeating it here would
              imply this box is a third gate.

              It OPENS with `WORKFLOW_COMMAND_PURPOSE[selectedSlot]`, and that is now the only
              place on this screen the purpose is drawn as text - which is what let the rail
              drop it. Four rows each carrying the same machine-independent sentence told you
              nothing about which row you wanted; read once, for the slot you actually opened,
              it is the sentence that says why this slot exists. The rail keeps it in each
              row's tooltip. Anything that moves this line moves the rail's justification with
              it, and `docs/library-and-line.md` describes the pair. */}
          <p className="wf-command-note">
            {WORKFLOW_COMMAND_PURPOSE[selectedSlot]}{" "}
            {isInspector ? " Enable local review in GitHub Inspector settings and grant the repository access to Workflow Commands in Trust."
              : <>{isCodeRabbit ? "Saving stores optional review tuning - it runs nothing." : "Saving stores an argv - it runs nothing."} A workflow reaching the{" "}
                <code>{selectedSlot}</code> Command runs it later, without a shell, in a
                commit-pinned checkout of a repository granted the Workflows cell in Trust.</>}
          </p>

          {conflict && (
            <p className="wf-command-conflict" role="status">
              A newer revision (r{conflict.revision}) of this Command exists. Your typing has
              not been changed.{" "}
              <Tooltip label="Discard your unsaved edits and load the newer revision">
                <button className="btn btn-ghost" onClick={() => adopt(conflict)}>
                  Load newer
                </button>
              </Tooltip>
              <Tooltip label={`Write your edits onto revision ${conflict.revision}`}>
                <button className="btn btn-ghost" onClick={reapply}>
                  Keep mine
                </button>
              </Tooltip>
            </p>
          )}
          {error && <p className="wf-error" role="alert">{error}</p>}

          {/* The one setting on this screen that is not an argv, and it sits above the table
              rather than inside it because it belongs to the SLOT: the default and every
              override are the same Command, and a budget that lived on a row would invite the
              reading that each exception carries its own.

              A select rather than a number box. Every other input here can be mid-edit and
              invalid, and that is fine for text that is parsed on save - but a budget has
              twenty legal answers, and letting an operator type `0` or leave it blank would
              buy three refusal sentences for nothing. The ceiling is `repairRoundsMax`, so
              the last option genuinely means "as often as it ever did". */}
          <div className="wf-command-budget">
            <label htmlFor="workflow-command-max-runs">How often this Command may run</label>
            <Tooltip label={isInspector ? "Local Inspector allowance shared across this run's stages and repair rounds."
              : isCodeRabbit
              ? "CodeRabbit allowance shared across all review gates and repair rounds in this run. Reported infrastructure failures return their slot."
              : "How many times a single workflow run may execute this Command, across every repair round and shared by every gate that runs it. Once the run has spent it, the gate is skipped with a note and CI is what still runs the command."}>
              <select
                id="workflow-command-max-runs"
                className="field-input"
                value={draft.maxRuns}
                onChange={(event) => {
                  const runs = Number(event.target.value);
                  setDraft((current) => ({ ...current, maxRuns: runs }));
                }}
              >
                {COMMAND_MAX_RUNS_CHOICES.map((runs) => (
                  <option key={runs} value={runs}>{commandMaxRunsLabel(runs)}</option>
                ))}
              </select>
            </Tooltip>
            <p className="wf-command-hint">
              {workflowCommandRunsFact(draft.maxRuns)}, {isCodeRabbit
                ? "shared by every gate that runs CodeRabbit. Reported infrastructure failures return their slot. "
                : "counting only the times it actually executes and shared by every gate that runs this Command. "}
              {isInspector && automaticInspector ? "Incomplete reviews always block at the limit. "
                : isInspector ? "At the limit, the policy below decides whether to block or skip. "
                : isCodeRabbit
                ? "At the limit, CodeRabbit skips with a warning unless a review is still incomplete. An incomplete review blocks the run. Raise the allowance and submit a new round to continue. Retrying the same submission uses its original allowance. "
                : "Once a workflow run has spent this budget, later gates and repair rounds skip with a note; CI still runs the command against the merge commit. "}
              Granting a run more repair rounds starts the count over.
            </p>
          </div>

          <div className="wf-command-policy-grid">
            <div className="wf-command-budget">
              <label htmlFor="workflow-command-timeout">Timeout in minutes</label>
              <div className="wf-command-timeout-row">
                <input
                  id="workflow-command-timeout"
                  className="field-input"
                  type="number"
                  min={1}
                  max={120}
                  step={1}
                  disabled={draft.timeoutMs === null}
                  value={Math.round((draft.timeoutMs
                    ?? WORKFLOW_COMMAND_DEFAULT_TIMEOUT_MS[selectedSlot]) / 60_000)}
                  onChange={(event) => setDraft((current) => ({
                    ...current,
                    timeoutMs: Math.min(120, Math.max(1, Number(event.target.value))) * 60_000,
                  }))}
                />
                <Tooltip label="Use the default timeout for this Command">
                  <label className="wf-command-timeout-default">
                    <input
                      type="checkbox"
                      checked={draft.timeoutMs === null}
                      onChange={(event) => setDraft((current) => ({
                        ...current,
                        timeoutMs: event.target.checked
                          ? null
                          : WORKFLOW_COMMAND_DEFAULT_TIMEOUT_MS[selectedSlot],
                      }))}
                    />
                    Use slot default
                  </label>
                </Tooltip>
              </div>
              <p className="wf-command-hint">
                The default is {WORKFLOW_COMMAND_DEFAULT_TIMEOUT_MS[selectedSlot] / 60_000}
                {" minutes"}. {isInspector && automaticInspector ? "Each provider call has this time limit. Automatic recovery can make multiple calls and increase cost. The first provider response spends one Command execution for the entire review."
                  : isInspector ? "A timed-out review blocks for operator action." : isCodeRabbit ? "A timed-out review blocks as incomplete and requires explicit retry. Heartbeats do not extend this hard deadline." : "A timeout remains an infrastructure failure and follows the existing bounded retry path."}
              </p>
            </div>

            <div className="wf-command-budget">
              <label htmlFor="workflow-command-unavailable">If the command is unavailable</label>
              <Tooltip label="Choose whether unavailable execution skips or waits for operator action">
                <select
                  id="workflow-command-unavailable"
                  className="field-input"
                  disabled={isCodeRabbit || isInspector}
                  value={isCodeRabbit || isInspector ? "block" : draft.onUnavailable}
                  onChange={(event) => setDraft((current) => ({
                    ...current,
                    onUnavailable: event.target.value as WorkflowCommandFailurePolicy,
                  }))}
                >
                  <option value="skip">{isCodeRabbit ? "Skip with a warning" : "Skip with a note"}</option>
                  <option value="block">Block for operator action</option>
                </select>
              </Tooltip>
            </div>

            <div className="wf-command-budget">
              <label htmlFor="workflow-command-budget-exhausted">When the run budget is exhausted</label>
              <Tooltip label="Choose whether an exhausted run allowance skips or waits for operator action">
                <select
                  id="workflow-command-budget-exhausted"
                  className="field-input"
                  disabled={isCodeRabbit}
                  value={isCodeRabbit ? "skip" : draft.onBudgetExhausted}
                  onChange={(event) => setDraft((current) => ({
                    ...current,
                    onBudgetExhausted: event.target.value as WorkflowCommandFailurePolicy,
                  }))}
                >
                  <option value="skip">{isCodeRabbit ? "Skip with a warning" : "Skip with a note"}</option>
                  <option value="block">Block for operator action</option>
                </select>
              </Tooltip>
            </div>
          </div>

          {/* The precedence, said once, above the table that draws it. Everything here used
              to be split across two section hints that never mentioned each other - one
              calling the default repository-neutral, the other saying the longest match wins -
              so the rule connecting them had to be assembled by the reader. */}
          {isInspector ? (
            <section className="wf-command-review-tuning" aria-label="Local Inspector tuning">
              <label>Blocking severity
                <Tooltip label="Choose the lowest severity that blocks the Pull Request action">
                  <select className="field-input"
                    value={draft.inspectorSeverity ?? DEFAULT_LOCAL_INSPECTOR_SEVERITY}
                    onChange={event => setDraft(current => ({
                      ...current, inspectorSeverity: event.target.value as WorkflowCommandView["inspectorSeverity"],
                    }))}
                  >
                    {INSPECTOR_SEVERITIES.map(severity => (
                      <option key={severity} value={severity}>{severity === "blocker" ? "Blocker only" : `${severity[0]!.toUpperCase()}${severity.slice(1)} and above`}</option>
                    ))}
                  </select>
                </Tooltip>
              </label>
              <p className="wf-command-hint">Lower-severity findings appear in the run without blocking the Pull Request action.</p>
            </section>
          ) : isCodeRabbit ? (
            <section className="wf-command-review-tuning" aria-label="CodeRabbit tuning">
              <p className="wf-command-note">Either a root .coderabbit.yaml or .coderabbit.config.ts enables review, unless the YAML turns it off with reviews.auto_review.enabled: false.</p>
              <p className="wf-command-hint">Derived policy: unavailable or incomplete enabled reviews block with an error and Settings &gt; Setup link. Exhausted allowance always skips with a warning. Default base: observed origin/HEAD; otherwise set an explicit ref. Default severity: major.</p>
              <label>Default CodeRabbit command
                <input className="field-input" spellCheck={false} value={draft.defaultText} placeholder={builtInCodeRabbitCommand}
                  aria-describedby="coderabbit-command-help"
                  onChange={(event) => setDraft((current) => ({ ...current, defaultText: event.target.value }))} />
              </label>
              <p className="wf-command-hint" id="coderabbit-command-help">
                {CODERABBIT_COMMAND_HELP} Leave blank to use the built-in command for this default or inherit the default for a repository.
              </p>
              <pre className="wf-command-preview">{codeRabbitCommandPreview(draft.defaultText, builtInCodeRabbitCommand, "major", "<resolved-merge-base>")}</pre>
              {draft.overrides.map((entry) => (
                <div className="wf-command-review-rule" key={entry.repoRoot}>
                  <RepositoryName path={entry.repoRoot} className="wf-command-rule-name" />
                  <span className="wf-command-rule-path">{entry.repoRoot}</span>
                  <div className="wf-command-review-fields">
                  <label>Base ref
                    <input className="field-input" aria-label={`Base ref for ${entry.repoRoot}`} placeholder="Observed origin/HEAD" value={entry.review?.baseRef ?? ""}
                      onChange={(event) => setDraft((current) => ({ ...current, overrides: current.overrides.map((row) => row.repoRoot !== entry.repoRoot ? row : { ...row, review: { kind: "coderabbit", severity: row.review?.severity ?? "major", baseRef: event.target.value || null } }) }))} />
                  </label>
                  <label>Severity
                    <Tooltip label="Review every finding and gate on this severity or higher">
                    <select className="field-input" aria-label={`Severity for ${entry.repoRoot}`} value={entry.review?.severity ?? "major"}
                      onChange={(event) => setDraft((current) => ({ ...current, overrides: current.overrides.map((row) => row.repoRoot !== entry.repoRoot ? row : { ...row, review: { kind: "coderabbit", baseRef: row.review?.baseRef ?? null, severity: event.target.value as import("@shared/workflow.ts").CodeRabbitSeverity } }) }))}>
                      {CODERABBIT_SEVERITIES.map((value) => <option key={value}>{value}</option>)}
                    </select>
                    </Tooltip>
                  </label>
                  </div>
                  <label>CodeRabbit command
                    <input className="field-input" spellCheck={false} aria-label={`CodeRabbit command for ${entry.repoRoot}`}
                      aria-describedby="coderabbit-command-help" placeholder={defaultCodeRabbitCommand}
                      value={entry.reviewCommandText ?? ""}
                      onChange={(event) => setDraft((current) => ({ ...current, overrides: current.overrides.map((row) =>
                        row.repoRoot === entry.repoRoot ? { ...row, reviewCommandText: event.target.value } : row) }))} />
                  </label>
                  <pre className="wf-command-preview">{codeRabbitCommandPreview(
                    entry.reviewCommandText ?? "", defaultCodeRabbitCommand, entry.review?.severity ?? "major",
                    `<merge-base of ${entry.review?.baseRef ?? "observed origin/HEAD"}>`,
                  )}</pre>
                  <Tooltip label="Restore effective defaults for this repository; YAML still owns enablement">
                    <button className="btn btn-ghost" onClick={() => removeOverride(entry.repoRoot)}>Remove tuning</button>
                  </Tooltip>
                </div>
              ))}
              <label htmlFor="coderabbit-tuning-repository">Repository root for CodeRabbit tuning</label>
              <RepoCombobox value={overridePath} onChange={setOverridePath} repos={commandRepoOptions(repos, allowlist)} placeholder="Repository root" id="coderabbit-tuning-repository" />
              <Tooltip label="Add optional command, base ref, and severity tuning at this repository root">
                <button className="btn btn-ghost" disabled={!overridePath.trim() || saving} onClick={() => void addOverride()}>Add repository tuning</button>
              </Tooltip>
            </section>
          ) : (<>
          <p className="wf-command-hint">
            <strong>The longest matching path wins.</strong> The default is
            repository-neutral - it is what the <code>{selectedSlot}</code> Command runs
            wherever no override matches, at the root of the checkout - and leaving it empty
            means this slot passes with a note instead of running. Give a{" "}
            <strong>subdirectory</strong> to override one package of a monorepo, and the
            command runs in that directory.
          </p>

          <div className="wf-command-rules">
            <table>
              <caption className="sr-only">
                Command rules for {selectedSlot}: the default first, then each repository
                override. Where two match, the longest path wins.
              </caption>
              <thead>
                <tr>
                  <th scope="col">Scope</th>
                  <th scope="col">Command</th>
                  <th scope="col"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {/* The default, as the first ROW rather than as its own titled section above
                    an unrelated list. It is a rule - the one that applies where nothing more
                    specific matches - and the layout now says so instead of leaving an
                    operator to infer it from two headings. */}
                <tr className="wf-command-rule is-default" ref={tourDefaultRef}>
                  <th scope="row" className="wf-command-rule-scope">
                    <strong>Every repository</strong>
                    <span className="wf-command-rule-note">
                      the default, where no override matches
                    </span>
                  </th>
                  <td className="wf-command-rule-command">
                    <label className="sr-only" htmlFor="workflow-command-default">
                      Default command
                    </label>
                    <input
                      id="workflow-command-default"
                      className="field-input"
                      value={draft.defaultText}
                      placeholder="npm test"
                      spellCheck={false}
                      onChange={(event) => setDraft((current) => ({
                        ...current,
                        defaultText: event.target.value,
                      }))}
                    />
                    <p className="wf-command-preview">{preview}</p>
                  </td>
                  <td className="wf-command-rule-action">
                    <Tooltip label="Remove the machine-wide default for this Command">
                      <button
                        className="btn btn-ghost"
                        disabled={draft.defaultText === ""}
                        onClick={() => setDraft((current) => ({ ...current, defaultText: "" }))}
                      >
                        Clear
                      </button>
                    </Tooltip>
                  </td>
                </tr>

                {draft.overrides.length === 0 && (
                  <tr className="wf-command-rule is-empty">
                    <td colSpan={3}>
                      <p className="wf-command-empty">{overridesEmptyMessage(draft.defaultText)}</p>
                    </td>
                  </tr>
                )}

                {/* Sorted by path, which is also increasing specificity: a root always sorts
                    before the packages under it, so reading down the table is reading the
                    resolution order the daemon applies. */}
                {draft.overrides.map((entry) => (
                  <tr className="wf-command-rule" key={entry.repoRoot}>
                    <th scope="row" className="wf-command-rule-scope">
                      <RepositoryName path={entry.repoRoot} className="wf-command-rule-name" />
                      <span className="wf-command-rule-path">{entry.repoRoot}</span>
                    </th>
                    <td className="wf-command-rule-command">
                      <code className="wf-command-rule-argv">
                        {formatCheckCommand(entry.command)}
                      </code>
                      {/* The readout the default has always had, now on the rules most likely
                          to be carrying a quoting mistake: the ones somebody wrote once. */}
                      <p className="wf-command-preview">{argvReadout(entry.command)}</p>
                    </td>
                    <td className="wf-command-rule-action">
                      <Tooltip label={`Stop overriding the ${selectedSlot} Command in ${entry.repoRoot}`}>
                        <button
                          className="btn btn-ghost"
                          disabled={saving}
                          onClick={() => removeOverride(entry.repoRoot)}
                        >
                          Remove
                        </button>
                      </Tooltip>
                    </td>
                  </tr>
                ))}

                {/* Visibly an add row. It sat flush against the saved exceptions before, in
                    the same list, so the two empty boxes read as a third override somebody
                    had half-configured rather than as the way to write a fourth. */}
                <tr className="wf-command-rule is-add" ref={tourOverridesRef}>
                  <td className="wf-command-rule-scope">
                    <label className="sr-only" htmlFor="workflow-command-override-path">
                      Repository path
                    </label>
                    <RepoCombobox
                      id="workflow-command-override-path"
                      inputRef={overrideRepoRef}
                      repos={commandRepoOptions(repos, allowlist)}
                      value={overridePath}
                      onChange={setOverridePath}
                      /*
                       * The press this widget SWALLOWS, handed back to the ladder as the rung
                       * it belongs to. Escape closes the list here and stops - it does not
                       * reach the page, which is right, and before Phase 1 that was the end of
                       * it. It cannot be the end of it now: focusing this box REOPENS the list,
                       * so "focused with the list shut" is a state only an Escape produces, and
                       * leaving the caret in it spent the next press blurring a field with no
                       * visible sign anything happened. Giving the caret up on the same press
                       * makes this box behave exactly like the two plain inputs beside it - one
                       * press leaves the field, the next leaves the page.
                       */
                      onEscape={() => overrideRepoRef.current?.blur()}
                      disabled={saving}
                      placeholder="/path/to/repository (or a subdirectory)"
                    />
                  </td>
                  <td className="wf-command-rule-command">
                    <label className="sr-only" htmlFor="workflow-command-override-command">
                      Override command
                    </label>
                    <input
                      id="workflow-command-override-command"
                      className="field-input"
                      value={overrideCommand}
                      placeholder="pnpm -C . test"
                      spellCheck={false}
                      onChange={(event) => setOverrideCommand(event.target.value)}
                    />
                    {parsedOverride && (
                      <p className="wf-command-preview">
                        {parsedOverride.ok
                          ? argvReadout(parsedOverride.argv)
                          : parsedOverride.error}
                      </p>
                    )}
                  </td>
                  <td className="wf-command-rule-action">
                    <Tooltip label="Add this exception to the draft - Save writes it">
                      <button
                        className="btn"
                        disabled={saving || !overridePath.trim() || !overrideCommand.trim()}
                        onClick={() => void addOverride()}
                      >
                        Add override
                      </button>
                    </Tooltip>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          </>)}
          <p className="wf-command-hint wf-command-save-note">
            {isInspector ? "Save applies the severity, run budget, timeout and exhaustion policy together."
              : "Save replaces this slot's default, its whole override list, run budget, timeout, and skip-or-block policies together, so the parts can never be stored apart."}
          </p>
        </article>}
      </div>

      {confirm && <WorkflowConfirmModal request={confirm} onClose={() => setConfirm(null)} />}
    </section>
  );
}
