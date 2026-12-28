import { AGENT_IDENTITY } from "@shared/agent.ts";
import { RESIDENT_MODEL_FALLBACK_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { modelLabel } from "@shared/model.ts";
import { residentModelSpendAvailable } from "@shared/resident-spend.ts";
import {
  ResidentExecutionFallbackSchema,
  residentLoops,
  type ResidentAgent,
  type ResidentExecutionFallback,
  type ResidentFallbackTrigger,
  type ResidentProfileRevision,
} from "@shared/residents.ts";
import type { ThinkingLevel } from "@shared/types.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { ModelCatalogOptions, resolveResidentModelCatalog, useHarnessModelCatalogs } from "../model-catalog.tsx";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { useOfferedResidentAgents } from "./offered-agents.ts";

/** What the collapsed row says: Off, or the fallback's harness and model. */
export function residentFallbackSummary(fallback: ResidentExecutionFallback | null | undefined): string {
  if (!fallback) return "Off";
  return `${AGENT_IDENTITY[fallback.agent].label} · ${modelLabel(fallback.model) ?? "harness default"}`;
}

/**
 * The resident profile editor's model fallback: one collapsed "Advanced" row at the foot of the
 * Harness, model and effort card (layout B, chosen by the operator). Behind the
 * `resident-model-fallback` flag, on by default; with the flag off nothing is drawn and a saved fallback is
 * kept as it is. See `docs/residents.md#model-fallback`.
 */
export function ResidentFallbackFields({ draft, disabled, onChange }: {
  draft: ResidentProfileRevision;
  disabled: boolean;
  onChange: (fallback: ResidentExecutionFallback | null) => void;
}): React.JSX.Element | null {
  const enabled = useFeatureFlag(RESIDENT_MODEL_FALLBACK_FLAG_ID);
  const { snapshot: modelCatalogSnapshot } = useHarnessModelCatalogs();
  const fallback = draft.execution.fallback;
  const primary = draft.execution.agent;
  const offered = useOfferedResidentAgents(fallback ? [fallback.agent] : []).filter((agent) => agent !== primary);
  if (!enabled) return null;

  const primaryLabel = AGENT_IDENTITY[primary].label;
  const change = (next: Partial<ResidentExecutionFallback>): void => {
    if (fallback) onChange({ ...fallback, ...next });
  };
  const toggle = (on: boolean): void => {
    const agent = offered[0];
    onChange(on && agent ? ResidentExecutionFallbackSchema.parse({ agent }) : null);
  };
  const setTrigger = (trigger: ResidentFallbackTrigger, on: boolean): void => {
    if (!fallback) return;
    const triggers = on ? [...fallback.triggers, trigger] : fallback.triggers.filter((entry) => entry !== trigger);
    // The schema keeps the triggers in registry order, once each, and never empty.
    if (triggers.length > 0) onChange(ResidentExecutionFallbackSchema.parse({ ...fallback, triggers }));
  };
  const levels = fallback ? capabilitiesFor(fallback.agent).effort?.levels ?? [] : [];
  const unpriced = !!fallback && residentLoops(draft.loop) && !residentModelSpendAvailable(fallback.agent, fallback.model);
  const only = (trigger: ResidentFallbackTrigger): boolean => fallback?.triggers.length === 1 && fallback.triggers[0] === trigger;

  return (
    <details className="resident-fallback">
      <Tooltip label={`Show the harness and model this resident runs on when ${primaryLabel} cannot`}>
        <summary>
          <span className="resident-fallback-title">Advanced: model fallback</span>
          <span className="resident-fallback-summary">· {residentFallbackSummary(fallback)}</span>
        </summary>
      </Tooltip>
      <label className="resident-fallback-check">
        <Tooltip label={`Name a second harness for when ${primaryLabel} is unavailable or out of usage`}>
          <input
            type="checkbox"
            checked={!!fallback}
            disabled={disabled || (!fallback && offered.length === 0)}
            onChange={(event) => toggle(event.target.checked)}
          />
        </Tooltip>
        <span>Use a fallback</span>
      </label>
      {fallback && <>
        <div className="resident-fields resident-fields-row">
          <label className="field">
            <span className="field-label">Fallback harness</span>
            <Tooltip label={`The harness this resident runs on when ${primaryLabel} cannot`}>
              <select
                className="field-input"
                value={fallback.agent}
                disabled={disabled}
                onChange={(event) => change({ agent: event.target.value as ResidentAgent, model: null, effort: null })}
              >
                {offered.map((id) => <option key={id} value={id}>{AGENT_IDENTITY[id].label}</option>)}
              </select>
            </Tooltip>
          </label>
          <label className="field">
            <span className="field-label">Fallback model</span>
            <Tooltip label="The model the fallback launches with; its harness default when unset">
              <select
                className="field-input"
                value={fallback.model ?? ""}
                aria-describedby={unpriced ? "resident-fallback-spend" : undefined}
                disabled={disabled}
                onChange={(event) => change({ model: event.target.value || null })}
              >
                <option value="">harness default</option>
                <ModelCatalogOptions catalog={resolveResidentModelCatalog(modelCatalogSnapshot.catalogs[fallback.agent], fallback.agent, fallback.model ?? "")}
                  optionSuffix={(choice) => !residentLoops(draft.loop) || residentModelSpendAvailable(fallback.agent, choice.id) ? null : "spend cap unavailable"} />
              </select>
            </Tooltip>
          </label>
          <label className="field">
            <span className="field-label">Fallback effort</span>
            <Tooltip label="How much reasoning effort each fallback turn spends; its harness default when unset">
              <select
                className="field-input"
                value={fallback.effort ?? ""}
                disabled={disabled || levels.length === 0}
                onChange={(event) => change({ effort: (event.target.value || null) as ThinkingLevel | null })}
              >
                <option value="">harness default</option>
                {levels.map((level) => <option key={level} value={level}>{level}</option>)}
              </select>
            </Tooltip>
          </label>
          {unpriced && <p id="resident-fallback-spend" className="field-hint resident-fallback-warning" role="status">
            Spend cap unavailable for {fallback.model ?? "the fallback harness default model"}. While this resident runs on its
            fallback, its spend cannot be measured and the spend cap does not hold.
          </p>}
        </div>
        <label className="resident-fallback-check">
          <Tooltip label={`Launch on the fallback when ${primaryLabel} is not installed or not signed in. At least one trigger stays on.`}>
            <input
              type="checkbox"
              checked={fallback.triggers.includes("harness-unavailable")}
              disabled={disabled || only("harness-unavailable")}
              onChange={(event) => setTrigger("harness-unavailable", event.target.checked)}
            />
          </Tooltip>
          <span>{primaryLabel} is missing or signed out at launch</span>
        </label>
        <label className="resident-fallback-check">
          <Tooltip label={`Move a running resident to the fallback when ${primaryLabel} reports its usage limit. At least one trigger stays on.`}>
            <input
              type="checkbox"
              checked={fallback.triggers.includes("provider-exhausted")}
              disabled={disabled || only("provider-exhausted")}
              onChange={(event) => setTrigger("provider-exhausted", event.target.checked)}
            />
          </Tooltip>
          <span>
            {primaryLabel} reports its usage limit during a run
            <small>The run ends and a new conversation starts on the fallback. Your last unanswered message is sent again.</small>
          </span>
        </label>
        <p className="field-hint">Returns to {primaryLabel} at a later scheduled wake, once it is available and its usage limit has reset.</p>
      </>}
    </details>
  );
}
