import { useCallback, useRef, useState } from "react";
import type { CardIllustration } from "@shared/whats-new.ts";
import type { TourCatalogEntry } from "../tour/catalog.ts";
import type { TourId } from "../tour/contracts.ts";
import { containTourTab } from "../tour/focus-containment.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { TOUR_PREFERENCE_ERROR } from "./TourPreferenceNotice.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** Decorative product shapes, with a generic preview for future catalog registrations. */
function TourIllustration({ kind }: { kind?: CardIllustration }): React.JSX.Element {
  return (
    <svg className="tour-picker-illustration" viewBox="0 0 440 148" aria-hidden="true" focusable="false">
      <rect className="tour-art-panel" x="12" y="8" width="416" height="132" rx="10" />
      <path className="tour-art-line" d="M12 34H428" />
      <circle className="tour-art-accent" cx="27" cy="21" r="3" />
      <path className="tour-art-line" d="M39 21H98" />
      {kind === "setup" ? <>
        {[52, 80, 108].map((y, i) => <g key={y}>
          <rect className="tour-art-accent" x="30" y={y} width="16" height="16" rx="4" />
          <path className="tour-art-check" d={`M34 ${y + 8}l3 3 5-6`} />
          <path className="tour-art-line" d={`M60 ${y + 8}H${[250, 212, 276][i]}`} />
          <rect className="tour-art-panel" x="342" y={y} width="64" height="16" rx="8" />
        </g>)}
      </> : kind === "review" ? <>
        <path className="tour-art-line" d="M52 90h68V60h194v60H120V90m194 0h72" />
        {[[52, 90], [120, 60], [120, 120], [314, 90], [386, 90]].map(([x, y]) => (
          <g key={`${x}-${y}`} transform={`translate(${x} ${y})`}>
            <circle className="tour-art-accent" r="11" />
            <path className="tour-art-check" d="M-5 0l4 4 6-8" />
          </g>
        ))}
        {[60, 120].map(y => <g key={y}>
          <rect className="tour-art-card" x="172" y={y - 15} width="88" height="30" rx="6" />
          <path className="tour-art-line" d={`M188 ${y}h56`} />
        </g>)}
      </> : kind === "residents" ? <>
        {[30, 98, 166].map((x) => (
          <rect key={x} className="tour-art-card" x={x} y="50" width="56" height="74" rx="6" />
        ))}
        <rect className="tour-art-panel" x="248" y="44" width="166" height="86" rx="8" />
        <path className="tour-art-line" d="M262 58H340" />
        <circle className="tour-art-accent" cx="398" cy="58" r="5" />
        {[72, 101].map((y, i) => <g key={y}>
          <rect className="tour-art-card" x="258" y={y} width="146" height="22" rx="5" />
          <circle className="tour-art-accent" cx="271" cy={y + 11} r="4" />
          <path className="tour-art-line" d={`M284 ${y + 11}H${[372, 344][i]}`} />
        </g>)}
      </> : kind === "voice" ? <>
        <circle className="tour-art-card" cx="80" cy="88" r="34" />
        <rect className="tour-art-accent" x="72" y="68" width="16" height="28" rx="8" />
        <path className="tour-art-line" d="M64 88a16 16 0 0 0 32 0M80 104v8" />
        {[56, 82, 108].map((y, i) => <g key={y}>
          <rect className="tour-art-card" x={150 + i * 18} y={y - 8} width={250 - i * 18} height="20" rx="10" />
          <circle className="tour-art-accent" cx={164 + i * 18} cy={y + 2} r="4" />
          <path className="tour-art-line" d={`M${176 + i * 18} ${y + 2}H${[340, 304, 372][i]}`} />
        </g>)}
      </> : kind === "library" ? <>
        {[30, 158, 286].map((x) => <g key={x}>
          <rect className="tour-art-card" x={x} y="50" width="112" height="72" rx="6" />
          <path className="tour-art-accent" d={`M${x + 14} 64h20v24h-20z`} />
          <path className="tour-art-line" d={`M${x + 14} 102h76M${x + 46} 72h48M${x + 46} 82h30`} />
        </g>)}
      </> : <>
        {[30, 158, 286].map((x, i) => <g key={x}>
          <path className="tour-art-line" d={`M${x} 51h110`} />
          <rect className="tour-art-card" x={x} y="63" width="112" height={48 + i * 6} rx="6" />
          <circle className="tour-art-accent" cx={x + 15} cy="79" r="4" />
          <path className="tour-art-line" d={`M${x + 28} 79h66M${x + 12} 95h76`} />
        </g>)}
      </>}
    </svg>
  );
}

export function TourCardArt({ kind = "work" }: { kind?: CardIllustration }) {
  return (
    <div className="tour-card-art" data-kind={kind}>
      <TourIllustration kind={kind} />
    </div>
  );
}

export function TourPicker({
  entries, featuredId = null, enabled, hydrated, saving, saveError, onSave, onStart, onClose,
}: {
  entries: readonly TourCatalogEntry[];
  /**
   * A tour this opening announces as new: preselected, focused, and marked New. Fixed for the
   * life of the picker - App captures it as it opens - so recording the announcement, which
   * clears it from the saved profile, never moves the selection out from under anyone.
   */
  featuredId?: TourId | null;
  enabled: boolean;
  hydrated: boolean;
  saving: boolean;
  saveError: boolean;
  onSave: (next: boolean) => void;
  onStart: (id: TourId) => void;
  onClose: () => void;
}): React.JSX.Element {
  const featured = entries.find((entry) => entry.id === featuredId) ?? null;
  const [initialId] = useState(() => featured?.id ?? entries[0]?.id);
  const [selectedId, setSelectedId] = useState(initialId);
  const selected = entries.find((entry) => entry.id === selectedId) ?? entries[0];
  const surface = useRef<HTMLElement | null>(null);
  const setSurface = useCallback((element: HTMLElement | null) => { surface.current = element; }, []);
  const containTab = useCallback((event: KeyboardEvent) => {
    if (surface.current) containTourTab(event, surface.current);
  }, []);
  return (
    <Overlay id={OVERLAY_IDS.tourPicker} className="modal tour-picker" role="dialog"
      ariaLabel="Explore Mission Control" ariaModal onClose={onClose}
      surfaceRef={setSurface}
      onKeyDown={containTab}>
      <header className="modal-head">
        <div><h2>Explore Mission Control</h2><p>
          {featured && <><strong>New tour: {featured.title}.</strong> </>}
          Choose a tour. Start when you’re ready.
        </p></div>
        <Tooltip label="Close the picker without starting a tour">
          <button className="icon-btn" aria-label="Close tour picker" onClick={onClose}
            autoFocus={!selected}>✕</button>
        </Tooltip>
      </header>
      <div className="modal-bleed tour-picker-content">
        {selected ? <>
          <fieldset className="tour-picker-list">
            <legend className="sr-only">Available tours</legend>
            {entries.map((entry) => (
              <Tooltip key={entry.id} label={`Preview ${entry.title}`}>
                <label className={`tour-picker-row${entry.id === selected.id ? " is-selected" : ""}`}>
                  <input type="radio" name="tour-picker-selection" value={entry.id}
                    checked={entry.id === selected.id} autoFocus={entry.id === initialId}
                    onChange={() => setSelectedId(entry.id)} aria-label={entry.title} />
                  <span><strong>{entry.title}</strong><small>{entry.stopCount} {entry.page ? "steps" : "stops"}</small>
                    {entry.id === featured?.id && <span className="tour-picker-new">New</span>}
                    {entry.recommended && <span className="tour-picker-recommended">Recommended first</span>}
                  </span>
                </label>
              </Tooltip>
            ))}
          </fieldset>
          <section className="tour-picker-preview" aria-label={`${selected.title} preview`}>
            <TourIllustration kind={selected.preview.illustration} />
            <h3>{selected.title}</h3>
            <p>{selected.preview.summary}</p>
            <h4>What you’ll learn</h4>
            <ul>{selected.preview.outcomes.map((outcome) => <li key={outcome}>{outcome}</li>)}</ul>
            <Tooltip label={selected.page
              ? `Open ${selected.title}. It picks up at the step you reached`
              : `Start ${selected.title} from the beginning`}>
              <button data-dialog-default className="btn btn-primary" onClick={() => onStart(selected.id)}>Start this tour</button>
            </Tooltip>
          </section>
        </> : <p className="tour-picker-empty">No tours are available.</p>}
      </div>
      <footer className="modal-foot tour-picker-footer">
        <div className="tour-picker-preference">
          <Tooltip label="Offer the tour picker in new dashboard windows and after reloads">
            <label><input type="checkbox" checked={enabled} disabled={!hydrated || saving}
              onChange={(event) => onSave(event.target.checked)} aria-describedby="tour-preference-status" />
              Show tours when Mission Control opens</label>
          </Tooltip>
          <span id="tour-preference-status" role="status">
            {!hydrated ? "Loading your saved preference…" : saving ? "Saving…" : "Applies to new windows and reloads."}
          </span>
          {saveError && <p role="alert">{TOUR_PREFERENCE_ERROR}</p>}
        </div>
        <Tooltip label="Close the picker without changing your startup preference">
          <button className="btn btn-ghost" onClick={onClose}>Dismiss</button>
        </Tooltip>
      </footer>
    </Overlay>
  );
}
