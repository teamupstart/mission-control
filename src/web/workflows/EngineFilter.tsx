import { Tooltip } from "../components/Tooltip.tsx";
import type { EngineFilter } from "./pickable.ts";

const CHOICES: ReadonlyArray<{ value: EngineFilter; label: string; hint: string }> = [
  { value: null, label: "All", hint: "Show both V1 and V2" },
  { value: "v1", label: "V1", hint: "Show V1 only" },
  { value: "v2", label: "V2", hint: "Show V2 only" },
];

/** All, V1 or V2. The same control on the Library's workflows and on Runs. */
export function EngineFilterControl({ value, onChange }: {
  value: EngineFilter;
  onChange: (value: EngineFilter) => void;
}): React.JSX.Element {
  return (
    <div className="wf-view-toggle wf-engine-filter" role="group" aria-label="Workflow engine">
      {CHOICES.map((choice) => (
        <Tooltip key={choice.label} label={choice.hint}>
          <button
            type="button"
            className={value === choice.value ? "active" : ""}
            aria-pressed={value === choice.value}
            onClick={() => onChange(choice.value)}
          >
            {choice.label}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}
