import { useRef, useState, type ReactNode } from "react";
import { SETUP_TOURS_ANCHOR } from "@shared/settings-controls.ts";
import type { TourCatalogEntry } from "../tour/catalog.ts";
import type { TourId } from "../tour/contracts.ts";
import { TourIllustration } from "./TourPicker.tsx";
import { Tooltip } from "./Tooltip.tsx";

interface TourActions {
  tours: readonly TourCatalogEntry[];
  onBrowseTours: () => void;
  onStartTour: (id: TourId) => void;
}

function TourGallery({ tours, onBrowseTours, onStartTour }: TourActions): React.JSX.Element {
  return (
    <>
      <div className="setup-tours-head">
        <p>Choose a tour to explore Mission Control step by step.</p>
        <Tooltip label="Preview all available tours and choose a walkthrough">
          <button type="button" className="btn" onClick={onBrowseTours} aria-label="Browse tours">
            Browse tours <span aria-hidden>↗</span>
          </button>
        </Tooltip>
      </div>
      <div className="setup-tours-grid">
        {tours.map(({ id, title, settings, preview, stopCount, page }) => (
          <article className="setup-tour-card" key={id} aria-labelledby={`setup-tour-${id}`}>
            <div className="setup-tour-art" data-kind={preview.illustration}>
              <TourIllustration kind={preview.illustration} />
            </div>
            <h3 id={`setup-tour-${id}`}>{title}</h3>
            <p>{settings.description}</p>
            <footer>
              <small>{stopCount} {page ? "steps" : "stops"}</small>
              <Tooltip label={settings.tooltip}>
                <button type="button" className="btn btn-send" aria-label={settings.ariaLabel}
                  onClick={() => onStartTour(id)}>
                  <span aria-hidden>▶</span> Start
                </button>
              </Tooltip>
            </footer>
          </article>
        ))}
      </div>
    </>
  );
}

const TABS = ["checks", "tours"] as const;
type Tab = typeof TABS[number];

export function SetupTabs({ enabled, children, jump, ...actions }: TourActions & {
  enabled: boolean;
  children: ReactNode;
  jump: { anchor: string; id: number } | null;
}): React.JSX.Element {
  const [active, setActive] = useState<Tab>("checks");
  const [seen, setSeen] = useState<number | null>(null);
  const buttons = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  // Reveal the requested panel before SettingsPage scrolls to the control. A repeated
  // jump to the same anchor is a new request, even after a manual tab change.
  if (jump && jump.id !== seen && jump.anchor.startsWith("setup/")) {
    setSeen(jump.id);
    setActive(enabled && jump.anchor === SETUP_TOURS_ANCHOR ? "tours" : "checks");
  } else if (!enabled && active === "tours") {
    setActive("checks");
  }

  return (
    <>
      {enabled && <div className="settings-tabs setup-tabs" role="tablist" aria-label="Setup views">
        {TABS.map((tab) => (
          <Tooltip key={tab} label={tab === "checks"
            ? "Check installed tools and resolve setup issues"
            : "Browse and start guided tours"}>
            <button type="button" role="tab" id={`setup-tab-${tab}`}
              ref={el => { buttons.current[tab] = el; }}
              aria-selected={tab === active} aria-controls={`setup-view-${tab}`}
              tabIndex={tab === active ? 0 : -1}
              className={`settings-tab${tab === active ? " is-active" : ""}`}
              onClick={() => setActive(tab)}
              onKeyDown={event => {
                const next = event.key === "Home" ? "checks" : event.key === "End" ? "tours"
                  : event.key === "ArrowLeft" || event.key === "ArrowRight" ? (tab === "checks" ? "tours" : "checks")
                  : null;
                if (!next) return;
                event.preventDefault();
                setActive(next);
                buttons.current[next]?.focus();
              }}>
              {tab === "checks" ? "Machine checks" : <>Guided tours <small aria-hidden>{actions.tours.length}</small></>}
            </button>
          </Tooltip>
        ))}
      </div>}
      {/* Keep the same parent across live flag changes so in-flight repairs and the selected family survive. */}
      <div id="setup-view-checks" role={enabled ? "tabpanel" : undefined}
        aria-labelledby={enabled ? "setup-tab-checks" : undefined} hidden={active !== "checks"}>
        {children}
      </div>
      {enabled && <div role="tabpanel" id="setup-view-tours" aria-labelledby="setup-tab-tours"
        data-anchor={SETUP_TOURS_ANCHOR} hidden={active !== "tours"}>
        {active === "tours" && <TourGallery {...actions} />}
      </div>}
    </>
  );
}
