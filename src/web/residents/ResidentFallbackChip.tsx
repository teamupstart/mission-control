import { AGENT_IDENTITY } from "@shared/agent.ts";
import { modelLabel } from "@shared/model.ts";
import type { ResidentRunSummary } from "@shared/residents.ts";
import { Tooltip } from "../components/Tooltip.tsx";

type ResidentRunFallback = NonNullable<ResidentRunSummary["fallback"]>;

/** What a fallback run's chip says: the model it runs on, then why it left its primary. */
export function residentFallbackChipText(fallback: ResidentRunFallback): string {
  const model = modelLabel(fallback.model) ?? AGENT_IDENTITY[fallback.agent].label;
  return fallback.reason ? `On fallback: ${model}, ${fallback.reason}` : `On fallback: ${model}`;
}

/**
 * The chip a resident run on its fallback wears on its board card, the Console band, the drawer
 * and the dock. A blocked primary shows the reason in the Console.
 * See `docs/residents.md#model-fallback-preview`.
 */
export function ResidentFallbackChip({ fallback, problem }: {
  fallback: ResidentRunSummary["fallback"] | undefined;
  problem?: string;
}): React.JSX.Element | null {
  if (problem) {
    return <Tooltip label={problem}><span className="resident-fallback-chip" role="status">Fallback blocked</span></Tooltip>;
  }
  if (!fallback) return null;
  const text = residentFallbackChipText(fallback);
  return <Tooltip label={`${text}. It returns to its primary at a later wake once that is available again.`}>
    <span className="resident-fallback-chip" role="status">{text}</span>
  </Tooltip>;
}
