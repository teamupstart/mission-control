import { GEMINI_INTEGRATION_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { LLM_RUNNER_IDS, pickableLlmProviders, resolveLlmEffort, unreadableLlmProviderReason } from "@shared/llm.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { launchEffortLevels } from "@shared/harness-capabilities.ts";
import type { LlmRunnerId, ResolvedLlmRunner } from "@shared/llm.ts";
import type { ModelChoiceSpec, ResolvedModel } from "@shared/model-choice.ts";
import { guardProviderModel } from "@shared/model.ts";
import type { LlmProviderView, ThinkingLevel } from "@shared/types.ts";
import { ModelField } from "./ModelField.tsx";
import { Tooltip } from "./Tooltip.tsx";

// The settings TABLE: a set of slots down the side, the choices that make one up across the
// top, and the value each slot resolved to in the cells.
//
// Why a table and not more stacked field cards. Settings grew one control per question, and
// that shape answers "what is this knob" well and "which of these five is different from the
// others" not at all - which is the only question anyone brings to a page of slots. Five
// jobs times two choices as ten cards is a scroll; as a grid it is one glance, and an
// inherited row is visibly quieter than a pinned one without reading a word.
//
// Presentational, and deliberately knows nothing about jobs, Foreman roles or task kinds. It
// takes column definitions and rows; the caller says what a cell contains. That is what lets
// the later phases add a Foreman group and a task-kind grid by declaring more columns rather
// than forking a second table that drifts on the first fix.
//
// NO `data-testid` anywhere in here, per the house rule: every control a row puts in a cell
// carries its own accessible name, and that is what a spec selects on.

/** One choice a slot makes, rendered as a column. */
export interface SettingsMatrixColumn {
  /** Stable key, matched against the keys in a row's `cells`. */
  key: string;
  /** The column heading, as read. */
  label: string;
}

export function modelSlotColumns(): SettingsMatrixColumn[] {
  return [
    { key: "provider", label: "Provider" },
    { key: "model", label: "Model" },
    { key: "effort", label: "Reasoning effort" },
  ];
}

/** One slot, rendered as a row. */
export interface SettingsMatrixRow {
  key: string;
  /** The row heading - the name of the thing being configured. */
  label: string;
  /** One line under the heading saying what this slot actually does. */
  blurb?: string;
  /** This row's settings anchor, `<category>/<slug>`, or null when search cannot reach it. */
  anchor?: string | null;
  /**
   * A row that is showing an INHERITED value rather than one of its own - drawn muted and
   * with its controls disabled.
   *
   * Phases 2 and 3 render the app-wide defaults as this kind of first row, so a grid of
   * overrides always says what it is overriding. A row with no override of its own is not
   * this: it is an ordinary editable row whose controls happen to read "Inherit".
   */
  inherited?: boolean;
  /** Cell content per column key. A missing key renders an empty cell. */
  cells: Record<string, React.ReactNode>;
  /** A full-width line under the row - what was reset, or what could not be honoured. */
  note?: React.ReactNode;
}

/**
 * A labelled grid of settings slots.
 *
 * Wide content scrolls inside the wrapper rather than widening the page: a settings page
 * that scrolls sideways hides the rail and the search box, and Phase 3's grid is four
 * columns wide.
 */
export function SettingsMatrix({
  caption,
  columns,
  rows,
}: {
  /** What this grid is a grid OF. Rendered as the table's accessible name. */
  caption: string;
  columns: SettingsMatrixColumn[];
  rows: SettingsMatrixRow[];
}): React.JSX.Element {
  return (
    <div className="settings-matrix-scroll">
      <table className="settings-matrix">
        <caption className="settings-matrix-caption">{caption}</caption>
        <thead>
          <tr>
            {/* Visually empty rather than captioned: the row headings below name themselves,
                and a printed word here ("Job", "Role") would be a third vocabulary for the
                same thing. A screen reader still gets a column name instead of a blank. */}
            <th scope="col" className="settings-matrix-corner">
              <span className="sr-only">Setting</span>
            </th>
            {columns.map((column) => (
              <th scope="col" key={column.key}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <SettingsMatrixRowCells key={row.key} row={row} columns={columns} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SettingsMatrixRowCells({
  row,
  columns,
}: {
  row: SettingsMatrixRow;
  columns: SettingsMatrixColumn[];
}): React.JSX.Element {
  const className = [
    "settings-matrix-row",
    row.inherited ? "is-inherited" : "",
    // The note is drawn as a second `<tr>` but has to READ as part of this row's card, so the
    // card's bottom edge moves down onto it rather than closing above it.
    row.note ? "has-note" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <>
      <tr className={className} data-anchor={row.anchor ?? undefined}>
        <th scope="row" className="settings-matrix-slot">
          <span className="settings-matrix-slot-label">{row.label}</span>
          {row.blurb && <span className="settings-matrix-slot-blurb">{row.blurb}</span>}
        </th>
        {columns.map((column) => (
          <td key={column.key}>{row.cells[column.key] ?? null}</td>
        ))}
      </tr>
      {row.note && (
        <tr className={row.inherited ? "settings-matrix-note-row is-inherited" : "settings-matrix-note-row"}>
          {/* Spans the whole row: what was dropped is a fact about the PAIR, not about the
              provider cell or the model cell, and putting it under one of them would read as
              a complaint about that control alone. */}
          <td colSpan={columns.length + 1} className="settings-matrix-note">
            {row.note}
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * The provider half of a slot: inherit, or one of the providers this build has.
 *
 * A `<select>` rather than a radio group, because every row can inherit the app-wide provider
 * default and needs a compact control inside the matrix.
 */
export function ProviderSelect({
  id,
  name,
  tooltip,
  value,
  inherited,
  providers,
  disabled,
  onCommit,
}: {
  id: string;
  /**
   * What this control is FOR, spoken. Becomes the accessible name, because the row heading
   * beside it is a `<th>` a screen reader announces separately and a specification cannot
   * select on - "Goal provider" is one name for one control.
   */
  name: string;
  /** The hover description. Owned here, so the control cannot ship without one. */
  tooltip: string;
  /** The stored override, or "" for inherit. */
  value: string;
  /**
   * What choosing Inherit would actually give this slot - the app-wide resolution, NOT what
   * this row resolves to right now.
   *
   * The distinction only shows up on a row that has an override, and there it is the whole
   * question: a row pinned to Codex under an app-wide Claude was labelling its own Inherit
   * option "Inherit - Codex", which is the one thing selecting it will not do.
   */
  inherited: ResolvedLlmRunner | undefined;
  providers: LlmProviderView[];
  disabled: boolean;
  /**
   * The narrowed choice, never the raw event value: every option this renders is either a
   * provider this build has or the empty inherit row, so a caller should not have to
   * re-validate a string to write a strictly-typed patch.
   */
  onCommit: (next: LlmRunnerId | "") => void;
}): React.JSX.Element {
  const inheritedLabel =
    providers.find((provider) => provider.id === inherited?.id)?.label ?? inherited?.id ?? "app-wide";
  // A preview provider is offered while its flag is on, and kept (never offered) on a row that
  // already saved it, so an unrelated edit cannot rewrite that saved choice.
  const pickable = pickableLlmProviders(providers, useFeatureFlag(GEMINI_INTEGRATION_FLAG_ID), value);
  /**
   * The stored value, or Inherit when this build cannot read it.
   *
   * A `<select>` whose value matches no option shows an empty box - neither the saved value
   * nor the one actually in force, and the operator's only reading of it is "unset". The
   * honest rendering is the option that IS in force, which for an unreadable override is
   * Inherit, with the row's note beside it naming the id that was dropped. Narrowed here
   * rather than at each caller so every row on the page answers this the same way.
   */
  const selected = knownRunner(value) ?? "";
  return (
    <Tooltip label={tooltip}>
      <select
        id={id}
        aria-label={name}
        className="field-input settings-matrix-provider"
        value={selected}
        disabled={disabled}
        onChange={(event) => onCommit(knownRunner(event.target.value) ?? "")}
      >
        {/* Named with what it resolves to, the same honesty `ModelField`'s "Default - x" row
            keeps: an option reading only "Inherit" makes an operator hunt for the app-wide
            default to find out what this row is actually running on. */}
        <option value="">Inherit - {inheritedLabel}</option>
        {pickable.map((provider) => (
          <option key={provider.id} value={provider.id}>
            {provider.label}
          </option>
        ))}
      </select>
    </Tooltip>
  );
}

/**
 * Whether a provider change would strand the model pinned beside it.
 *
 * The second half of the pinning rule, and the reason it exists: a slot's own Provider
 * select is a statement about exactly that slot, so its model has to follow. Without this,
 * one click stores a Claude id under a Codex runner and hands the job a pair no runner can
 * honour.
 *
 * Delegates to `guardProviderModel` rather than asking the catalog directly, and that is the
 * whole point of the function still existing: the panel and the resolver have to answer
 * "can this provider run this model" the SAME way, or the two disagree and the disagreement
 * is a bug in two places. Asking `modelChoicesFor(provider)` for membership was a stricter,
 * parallel rule - it cleared any id neither catalog recognises, which is exactly the custom
 * or newly-released id the resolver deliberately keeps because it cannot prove it is
 * incompatible. That made selecting a provider silently delete a configured model the server
 * would have honoured.
 *
 * So a model is reset only when it is POSITIVELY KNOWN to belong to another provider. Three
 * cases survive: an empty box (already inheriting, nothing to reset), a model the new
 * provider also offers, and an id in no catalog at all - model ids are free text.
 */
export function modelSurvivesProviderChange(model: string, provider: LlmRunnerId): boolean {
  const pinned = model.trim();
  if (!pinned) return true;
  return guardProviderModel(provider, pinned).unsupported === null;
}

/**
 * One slot's row: a provider picker, the model picker beside it, and what the pair resolved.
 *
 * Returned as a row DEFINITION rather than as markup, so the table owns its own cells and a
 * later phase can add a third column - effort, or a task kind's harness - without this
 * having to know a table exists.
 */
export function modelSlotRow({
  key,
  anchor,
  spec,
  nameScope,
  providers,
  runnerValue,
  runnerResolved,
  inheritedRunner,
  modelValue,
  fixedModels,
  originalProviderOnly = false,
  modelResolved,
  disabled,
  reset,
  effort,
  onCommit,
}: {
  key: string;
  anchor: string | null;
  spec: ModelChoiceSpec;
  /**
   * Which group this row belongs to, prefixed onto the two controls' ACCESSIBLE names.
   *
   * The page now carries three groups' rows, and two of them label a row "Review" - Foreman's
   * deep judgement and the GitHub Inspector's pull-request pass are genuinely both called that.
   * The visible headings disambiguate them; a screen reader reading a control on its own, and a
   * spec selecting one by name, get "Review provider" twice and no way to tell which account is
   * about to be charged. The heading in the row stays short; only the control names carry the
   * group.
   */
  nameScope?: string;
  providers: LlmProviderView[];
  /** The stored provider override, or "" for inherit. */
  runnerValue: string;
  /**
   * What this row resolves to TODAY - its own override when it has a readable one, otherwise
   * the app-wide answer. Read for the catalog and for `unknown`, never for the Inherit case.
   */
  runnerResolved: ResolvedLlmRunner | undefined;
  /**
   * What this row would resolve to if it chose Inherit - the app-wide answer, always.
   *
   * Separate from `runnerResolved` because on an overridden row the two DIFFER, and every
   * question about the Inherit option is a question about this one: what the option is
   * labelled, and which provider a model has to survive when the operator picks it.
   */
  inheritedRunner: ResolvedLlmRunner | undefined;
  /** The stored model override, or "" for the ladder. */
  modelValue: string;
  fixedModels?: Record<LlmRunnerId, string>;
  /** When true, the job always runs on the subject's verified original provider (no provider override dropdown). */
  originalProviderOnly?: boolean;
  modelResolved: (ResolvedModel & { unsupported?: string | null }) | undefined;
  disabled: boolean;
  /** What this row reset, and why - shown until the operator's next edit to it. */
  reset: string | null;
  effort?: {
    value: ThinkingLevel | null;
    onCommit: (value: ThinkingLevel | null) => void;
  };
  /** Both halves of one write. A provider change may carry its model back to Inherit. */
  onCommit: (patch: { runner?: LlmRunnerId | ""; model?: string }) => void;
}): SettingsMatrixRow {
  // The row's own provider, unless the daemon reported it could not honour it (a preview
  // provider whose flag is off): then the model list is the one the row really runs on.
  const ownRunner = knownRunner(runnerValue);
  const ownRunnerHonoured = ownRunner !== null && ownRunner !== runnerResolved?.unknown;
  const runnerForCatalog: LlmRunnerId = (ownRunnerHonoured ? ownRunner : runnerResolved?.id) ?? "claude";
  const name = nameScope ? `${nameScope} ${spec.label}` : spec.label;
  const dropped = modelResolved?.unsupported ?? null;
  const unreadableProvider = runnerResolved?.unknown ?? null;
  return {
    key,
    label: spec.label,
    blurb: spec.blurb,
    anchor,
    cells: {
      provider: originalProviderOnly ? (
        <Tooltip label="This job always uses each conversation's verified original provider and falls back to the local preview when that provider cannot be verified.">
          <span className="settings-hint">Original provider (verified)</span>
        </Tooltip>
      ) : (
        <ProviderSelect
          id={`${key}-provider`}
          name={`${name} provider`}
          tooltip={`Which provider runs ${name.toLowerCase()}. Inherit follows the app-wide provider default.`}
          value={runnerValue}
          inherited={inheritedRunner}
          providers={providers}
          disabled={disabled}
          onCommit={(next) => {
            // The provider this row will run on AFTER the change - which for an empty pick is
            // the app-wide one, not the override being abandoned. Reading the row's current
            // resolution here let a row drop from Codex back to Inherit under an app-wide
            // Claude while keeping its Codex model: the stored pair was then mismatched, and
            // only the resolution guard downstream stopped it reaching a runner. The panel
            // must not write a pair it already knows is wrong.
            const provider = next || inheritedRunner?.id || "claude";
            // Pinning a model pins its provider, and a slot's own provider control is a
            // statement about that slot - so the model follows rather than being stranded.
            // Reset, not refuse: "run this job on Codex instead" is the common case, and the
            // dispatch form already resets its model when the agent under it changes.
            onCommit(
              modelSurvivesProviderChange(modelValue, provider)
                ? { runner: next }
                : { runner: next, model: "" },
            );
          }}
        />
      ),
      model: fixedModels ? <code>{fixedModels[runnerForCatalog]}</code> : (
        <ModelField
          id={`${key}-model`}
          anchor={null}
          spec={nameScope ? { ...spec, label: name } : spec}
          value={modelValue}
          resolved={modelResolved}
          runner={runnerForCatalog}
          disabled={disabled}
          label="none"
          blurb="hover"
          onCommit={(next) =>
            // Pinning a model PINS ITS PROVIDER, and this is the moment of pinning - so the
            // provider is recorded here rather than inferred later. Leaving `runners[job]`
            // empty made the rule true only along the path that writes config: `setLlmConfig`
            // materialises the outgoing provider when the app-wide default moves, but
            // `MISSION_LLM_RUNNER` changing between daemon restarts moves the effective
            // provider with NO write at all, so the pin never materialised and a saved Claude
            // model silently inherited Codex and was replaced by the resolver guard.
            //
            // Two cases deliberately left alone. A CLEARED model pins nothing - the row is
            // going back to the ladder, and recording a provider for a model that no longer
            // exists is inventing a choice. And a row that already carries its own provider
            // value keeps it verbatim, including one this build cannot read: a model pick is
            // not the place to quietly resolve away an override the operator typed.
            //
            // One override is replaced, and only by this explicit pick: a known provider the
            // daemon cannot honour right now (a preview provider whose flag is off). The list
            // offered is the fallback provider's, so a model-only patch would store a Gemini
            // row with a Claude model, which breaks the row the day the flag returns. The pick
            // is a choice of the provider it came from, so the pair is saved together.
            //
            // Original-provider-only jobs (such as `inbox-summary`) skip pinning `runner`
            // because the daemon resolves their provider per conversation and rejects any
            // stored `runners[job]` override.
            onCommit(
              !originalProviderOnly
                && next.trim()
                && (!runnerValue.trim() || (ownRunner !== null && !ownRunnerHonoured))
                ? { model: next, runner: runnerForCatalog }
                : { model: next },
            )
          }
        />
      ),
      effort: effort && (
        <ModelSlotEffort
          name={name}
          runner={runnerResolved?.id}
          model={modelResolved?.id}
          disabled={disabled}
          {...effort}
        />
      ),
    },
    note: reset || dropped || unreadableProvider
      ? (
        <>
          {reset && <span className="settings-matrix-reset">{reset}</span>}
          {/* An override this build cannot resolve, said out loud. Replaced silently, the
              inherited provider reads as this row's own choice - the same failure the
              app-wide default's `unknown` state exists to prevent, and the reason a per-job
              override reports it too rather than relying on another control. */}
          {unreadableProvider && (
            <span className="settings-matrix-reset">
              {`${unreadableLlmProviderReason(unreadableProvider)}, so this row is inheriting instead.`}
            </span>
          )}
          {dropped && (
            <span className="settings-matrix-reset">
              {`"${dropped}" is not a model this provider offers, so this job is running on its default instead.`}
            </span>
          )}
        </>
      )
      : undefined,
  };
}

/** A stored provider string this build can actually resolve, or null. */
function ModelSlotEffort({
  name,
  runner,
  model,
  value,
  disabled,
  onCommit,
}: {
  name: string;
  runner: LlmRunnerId | undefined;
  model: string | undefined;
  value: ThinkingLevel | null;
  disabled: boolean;
  onCommit: (value: ThinkingLevel | null) => void;
}): React.JSX.Element {
  const ready = runner !== undefined && model !== undefined;
  const levels = ready ? launchEffortLevels(runner, model) : [];
  const unsupported = ready ? resolveLlmEffort(runner, model, value).unsupported : null;
  return (
    <>
      <Tooltip label="How much reasoning the selected model uses for this work.">
        <select
          aria-label={`${name} effort`}
          className="field-input"
          disabled={disabled || !ready}
          value={value ?? ""}
          onChange={(event) => {
            const selected = levels.find((level) => level === event.target.value);
            onCommit(selected ?? null);
          }}
        >
          <option value="">Provider default</option>
          {value && !levels.includes(value) && (
            <option value={value} disabled>{value}{unsupported && " (unsupported)"}</option>
          )}
          {levels.map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
      </Tooltip>
      {unsupported && (
        <p className="foreman-model-source" role="status">
          This model uses provider default because it does not support {unsupported} effort.
        </p>
      )}
    </>
  );
}

function knownRunner(value: string): LlmRunnerId | null {
  const asked = value.trim();
  return (LLM_RUNNER_IDS as readonly string[]).includes(asked) ? (asked as LlmRunnerId) : null;
}
