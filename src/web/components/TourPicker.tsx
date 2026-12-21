import { useCallback, useRef, useState } from "react";
import { X } from "lucide-react";
import type { TourCatalogEntry } from "../tour/catalog.ts";
import type { TourId } from "../tour/contracts.ts";
import { containTourTab } from "../tour/focus-containment.ts";
import { CardArtSvg } from "./CardArt.tsx";
import { Icon } from "./Icon.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { TOUR_PREFERENCE_ERROR } from "./TourPreferenceNotice.tsx";
import { Tooltip } from "./Tooltip.tsx";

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
            autoFocus={!selected}><Icon icon={X} size="md" /></button>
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
            <CardArtSvg kind={selected.preview.illustration} />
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
