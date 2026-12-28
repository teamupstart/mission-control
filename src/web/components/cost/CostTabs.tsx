import { useEffect, useRef, type ReactNode } from "react";
import { COST_DASHBOARD_ANCHORS } from "@shared/settings-controls.ts";
import type { CostView } from "../../lib/cost-view.ts";
import { Tooltip } from "../Tooltip.tsx";
import { CostDashboard } from "./CostDashboard.tsx";

const TABS = [
  { id: "dashboard", label: "Dashboard", tip: "What a merged pull request costs, and what the money was spent on" },
  { id: "settings", label: "Settings", tip: "Track Claude's cost, and choose what the top bar leads with" },
] as const;

/** Settings > Cost with the dashboard on. `children` is the page as it is without it. */
export function CostTabs({ view, onView, jump, children }: {
  view: CostView;
  onView: (view: CostView) => void;
  /** A setting to reveal. Each request has its own id, so asking for the same one again counts. */
  jump: { anchor: string; id: number } | null;
  children: ReactNode;
}): React.JSX.Element {
  const buttons = useRef<Partial<Record<CostView["tab"], HTMLButtonElement | null>>>({});
  const show = (tab: CostView["tab"]): void => { if (tab !== view.tab) onView({ ...view, tab }); };
  const wanted = !jump?.anchor.startsWith("cost/") ? null : COST_DASHBOARD_ANCHORS.includes(jump.anchor) ? "dashboard" : "settings";
  const reveal = useRef(show);
  reveal.current = show;
  useEffect(() => { if (wanted) reveal.current(wanted); }, [wanted, jump?.id]);
  return (
    <>
      <div className="settings-tabs" role="tablist" aria-label="Cost views">
        {TABS.map(({ id, label, tip }, index) => (
          <Tooltip key={id} label={tip}>
            <button type="button" role="tab" id={`cost-tab-${id}`} ref={(el) => { buttons.current[id] = el; }}
              aria-selected={view.tab === id} aria-controls={`cost-view-${id}`} tabIndex={view.tab === id ? 0 : -1}
              className={`settings-tab${view.tab === id ? " is-active" : ""}`} onClick={() => show(id)}
              onKeyDown={(event) => {
                const next = event.key === "Home" ? TABS[0] : event.key === "End" ? TABS[1]
                  : event.key === "ArrowLeft" || event.key === "ArrowRight" ? TABS[1 - index] : undefined;
                if (!next) return;
                event.preventDefault();
                show(next.id);
                buttons.current[next.id]?.focus();
              }}>
              {label}
            </button>
          </Tooltip>
        ))}
      </div>
      <div role="tabpanel" id={`cost-view-${view.tab}`} aria-labelledby={`cost-tab-${view.tab}`} className="cost-tabpanel">
        {view.tab === "dashboard" ? <CostDashboard view={view} onView={onView} /> : children}
      </div>
    </>
  );
}
