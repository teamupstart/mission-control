import { ChevronDown } from "lucide-react";
import type { WorkflowRunSummary } from "@shared/workflow.ts";
import { Icon } from "../components/Icon.tsx";
import { Keycap } from "../components/Keycap.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { isDragSelection, isSurfaceClick } from "../lib/pointer.ts";
import {
  WorkflowLadderPeekCard,
  WorkflowLadderPeekPlaceholder,
  type WorkflowLadderProjection,
} from "./WorkflowLadderPeek.tsx";

export interface WorkflowTileDisclosureState {
  /**
   * Whether the tile is VISIBLY showing the expanded ladder, already resolved by the host.
   *
   * Not the raw disclosure state, and the distinction is the whole reason this is documented.
   * The host owns every precondition on it - today the `workflowDetails` Display item, which
   * an operator can switch off while a tile is already expanded - and settles them into this
   * one boolean before handing it over. The tile's own `workflow-expanded` class, which
   * reserves the layout space, and this panel's `is-expanded` content state have to be the
   * SAME decision; two separately written conjunctions would be two decisions, and the first
   * change to the condition would strand a reserved-but-empty tile behind a collapsed panel.
   * See `SessionTile`'s `workflowVisiblyExpanded`, which is that owner.
   */
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  /**
   * A click that landed on this panel's own surface rather than on a control inside it.
   *
   * The panel still refuses to let such a click bubble to the tile - an expanded ladder is
   * tall enough that "anywhere in here opens the console" would fire on every miss - so the
   * host says here what its background should mean instead. Null keeps the old silence.
   */
  onSurfaceClick?: (() => void) | null;
}

export function WorkflowTileDisclosure({
  run,
  projection,
  onOpenRun,
  expanded,
  onExpandedChange,
  onSurfaceClick = null,
  progressMeter = false,
  workflowDetails = true,
  regionId,
  loadError = false,
  children,
}: {
  run: WorkflowRunSummary;
  /** The stages and the rung to show while collapsed, or null until they are known. */
  projection: WorkflowLadderProjection | null;
  onOpenRun: () => void;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onSurfaceClick?: (() => void) | null;
  progressMeter?: boolean;
  workflowDetails?: boolean;
  regionId: string;
  loadError?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  /*
   * The section stays even with the details item off, and that is deliberate rather than
   * left over. It is what stops a click inside the panel from bubbling to the tile - a
   * miss would otherwise open the console - and what asks the host what its own background
   * means. Only the row of controls and the expansion it drives are the operator's choice.
   *
   * `expanded` is read as given rather than re-derived against `workflowDetails`. It arrives
   * already resolved - see `WorkflowTileDisclosureState.expanded` - so "is this tile showing
   * the ladder" has exactly one author, the host, which is the only place every precondition
   * on it is in scope. `workflowDetails` is still read below, for a different question.
   */
  return (
    <section
      className={`tile-workflow-disclosure${expanded ? " is-expanded" : ""}`}
      // A pointer convenience: the board's arrow keys move the cursor and the ladder's own
      // "Open run" control follows the run, so the unnamed section stays presentational.
      role="presentation"
      // The stop stays: this panel is the tallest thing on a tile, and letting a stray click
      // inside it bubble would make every miss open the console. What changes is that a miss
      // is no longer nothing - the host is asked what its own surface means, and only for
      // clicks no control inside here already answers.
      onClick={(event) => {
        event.stopPropagation();
        if (!onSurfaceClick) return;
        if (isDragSelection(window.getSelection())) return;
        if (!isSurfaceClick(event.target as Element | null)) return;
        onSurfaceClick();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div className="tile-workflow-content" id={regionId}>
        {expanded
          ? children
          : projection
            ? (
                <WorkflowLadderPeekCard
                  summary={run}
                  projection={projection}
                  onOpenRun={onOpenRun}
                  progressMeter={progressMeter}
                  workflowDetails={workflowDetails}
                />
              )
            : (
                <WorkflowLadderPeekPlaceholder
                  summary={run}
                  error={loadError}
                  onOpenRun={onOpenRun}
                  progressMeter={progressMeter}
                />
              )}
      </div>
      {/* The ROW's own question, and it is not the one `expanded` answers: the control is
          drawn whenever the operator has the details item on, open or closed. That is why
          `workflowDetails` still travels separately from the resolved flag above. */}
      {workflowDetails && (
        <div className="tile-workflow-disclosure-row">
          <Tooltip label={expanded
            ? "Return to the consequential workflow rung"
            : "Show every workflow stage and action inside this Board tile"}>
            <button
              className="tile-workflow-disclosure-btn"
              type="button"
              aria-controls={regionId}
              aria-expanded={expanded}
              onClick={() => onExpandedChange(!expanded)}
            >
              <span className="tile-workflow-chevron" aria-hidden>
                <Icon icon={ChevronDown} size="xs" />
              </span>
              <Keycap action="expand" />
              {expanded ? "Collapse workflow" : "Show full workflow"}
            </button>
          </Tooltip>
          <span className="tile-workflow-disclosure-hint">
            {expanded ? "The active rung stays in context" : "Expand this tile in place"}
          </span>
        </div>
      )}
    </section>
  );
}
