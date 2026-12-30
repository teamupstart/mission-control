import { useCallback, useEffect, useState } from "react";
import {
  HEADLESS_ROWS,
  chordWarning,
  terminalChordFromEvent,
  type HeadlessKeybindingsView,
  type HeadlessRowDef,
  type HeadlessRowId,
} from "@shared/headless-shortcut-settings.ts";
import { fetchHeadlessKeybindings, saveHeadlessKeybinding } from "../lib/api.ts";
import { Tooltip } from "./Tooltip.tsx";

/** How often the file is read again while the group is up, so a hand edit of it shows. */
const REFRESH_MS = 2_000;

/**
 * Headless mode's shortcuts in Claude Code, apart from the dashboard's own: a separate key space,
 * stored in Claude Code's `keybindings.json` and read back from it. While recording, the listener
 * runs in the capture phase, as `useChordCapture` does, so no other key handler acts on the press.
 * The panel holds `recording`, so this group and the dashboard's never listen at once.
 */
export function HeadlessShortcutsGroup({ recording, onRecordingChange }: {
  recording: HeadlessRowId | null;
  onRecordingChange: (row: HeadlessRowId | null) => void;
}): React.JSX.Element {
  const [view, setView] = useState<HeadlessKeybindingsView | null>(null);
  const [asking, setAsking] = useState<{ row: HeadlessRowId; chord: string; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const next = await fetchHeadlessKeybindings(signal);
    if (signal?.aborted) return;
    setUnread(!next);
    if (next) setView(next);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const read = () => void refresh(controller.signal);
    read();
    const timer = setInterval(read, REFRESH_MS);
    window.addEventListener("focus", read);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("focus", read);
    };
  }, [refresh]);

  const save = useCallback(async (row: HeadlessRowId, chord: string, confirmed = false) => {
    setAsking(null);
    const result = await saveHeadlessKeybinding({ row, chord, ...(confirmed && { confirmed }) });
    setError(result.ok === false ? (result.error ?? "Not saved.") : null);
    await refresh();
  }, [refresh]);

  /** Refuses, asks or saves, by what the key would cost. */
  const choose = useCallback((row: HeadlessRowId, chord: string) => {
    const warning = chordWarning(row, chord);
    setError(warning?.level === "refused" ? warning.message : null);
    setAsking(warning?.level === "confirm" ? { row, chord, message: warning.message } : null);
    if (!warning || warning.level === "note") void save(row, chord);
  }, [save]);

  useEffect(() => {
    if (!recording) return;
    function onKey(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (event.key === "Escape") return onRecordingChange(null);
      const chord = terminalChordFromEvent(event);
      if (!chord || !recording) return;
      onRecordingChange(null);
      choose(recording, chord);
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, choose, onRecordingChange]);

  return (
    <HeadlessShortcutsView
      view={view}
      recording={recording}
      asking={asking}
      error={error}
      unread={unread}
      onRecord={(row) => {
        setError(null);
        setAsking(null);
        onRecordingChange(recording === row ? null : row);
      }}
      onReset={(row) => choose(row.id, row.defaultChord)}
      onConfirm={(row, chord) => void save(row, chord, true)}
      onCancel={() => setAsking(null)}
    />
  );
}

/** What the group draws, apart from the reading, recording and saving above, so it renders statically. */
export function HeadlessShortcutsView({ view, recording, asking, error, unread, onRecord, onReset, onConfirm, onCancel }: {
  view: HeadlessKeybindingsView | null;
  recording: HeadlessRowId | null;
  asking: { row: HeadlessRowId; chord: string; message: string } | null;
  error: string | null;
  /** The last read did not answer, so what the rows show may be missing or out of date. */
  unread?: boolean;
  onRecord: (row: HeadlessRowId) => void;
  onReset: (row: HeadlessRowDef) => void;
  onConfirm: (row: HeadlessRowId, chord: string) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const ready = view?.status === "ok" ? view : null;
  const combosOff = view !== null && !view.onePress;

  return (
    <div className="settings-group" role="group" aria-label="Headless mode shortcuts">
      <p className="settings-group-label">Headless mode, in Claude Code</p>
      {view && <p className="settings-hint">Saved in <code>{view.path}</code>.</p>}
      {view?.status === "invalid" && (
        <p className="settings-error" role="alert">
          Could not read {view.path}: {view.error}. Fix or move the file. Nothing is written to it until then.
        </p>
      )}
      {combosOff && (
        <p className="settings-hint">
          One-press shortcuts are not enabled, so the screen combinations cannot be changed. Turn them on in Settings, Feature flags.
        </p>
      )}
      {unread && <p className="settings-error" role="alert">Could not read the headless shortcuts from Mission Control. Trying again.</p>}
      {error && <p className="settings-error" role="alert">{error}</p>}
      {HEADLESS_ROWS.map((row) => (
        <HeadlessRow
          key={row.id}
          row={row}
          value={ready?.rows[row.id] ?? null}
          disabled={!ready || (combosOff && row.id !== "jump")}
          recording={recording === row.id}
          asking={asking?.row === row.id ? asking : null}
          onRecord={() => onRecord(row.id)}
          onReset={() => onReset(row)}
          onConfirm={(chord) => onConfirm(row.id, chord)}
          onCancel={onCancel}
        />
      ))}
    </div>
  );
}

/** One function for every render, so React calls it only as the button appears. */
const focusOnOpen = (button: HTMLButtonElement | null) => button?.focus();

/** Puts focus back on the row's recorder before the confirmation holding `from` goes. */
function focusRecorder(from: HTMLElement): void {
  from.closest(".kb-row")?.querySelector<HTMLButtonElement>(".kb-capture")?.focus();
}

function HeadlessRow({ row, value, disabled, recording, asking, onRecord, onReset, onConfirm, onCancel }: {
  row: HeadlessRowDef;
  value: { chord: string | null; others: string[] } | null;
  disabled: boolean;
  recording: boolean;
  asking: { chord: string; message: string } | null;
  onRecord: () => void;
  onReset: () => void;
  onConfirm: (chord: string) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const chord = value?.chord ?? null;
  const mixed = row.id === "jump" && !chord && value !== null && value.others.length > 0;
  const shown = chord ?? (mixed ? "Mixed" : "Not bound");
  const warning = chord ? chordWarning(row.id, chord) : null;
  const also = value && value.others.length > 0 ? value.others.join(", ") : null;
  return (
    <div className="kb-row" data-anchor={`keyboard/headless-${row.id}`} role="group" aria-label={`${row.label} headless shortcut`}>
      <div className="kb-row-text">
        <span className="kb-row-label">{row.label}</span>
        <span className="kb-row-desc">{row.description}</span>
        {warning && <span className="kb-row-note">{warning.message}</span>}
        {also && <span className="kb-row-note">{mixed ? "Jumps start with " : "Also bound to "}{also}</span>}
        {asking && (
          <span className="kb-row-confirm" role="alertdialog" aria-label={`Confirm ${asking.chord} for ${row.label}`}>
            <span>{asking.message}. Save {asking.chord} anyway?</span>
            {/* Focused as it opens: it sits before the recorder in the tab order, so Tab would pass it by. */}
            <Tooltip label={`Bind ${asking.chord} to ${row.label}`}>
              <button type="button" className="btn" ref={focusOnOpen} onClick={(e) => { focusRecorder(e.currentTarget); onConfirm(asking.chord); }}>Save anyway</button>
            </Tooltip>
            <Tooltip label="Keep the current key">
              <button type="button" className="btn btn-ghost" onClick={(e) => { focusRecorder(e.currentTarget); onCancel(); }}>Cancel</button>
            </Tooltip>
          </span>
        )}
      </div>
      <div className="kb-row-controls">
        <Tooltip label={recording ? "Press the key you want" : `Click, then press a new key for ${row.label}`}>
          <button
            type="button"
            className={`kb-capture${recording ? " is-recording" : ""}`}
            disabled={disabled}
            onClick={onRecord}
            aria-label={recording ? `Recording new headless shortcut for ${row.label}` : `Change headless shortcut for ${row.label} (currently ${shown})`}
          >
            {recording ? <span className="kb-recording">Press a key…</span> : <kbd>{shown}</kbd>}
          </button>
        </Tooltip>
        <Tooltip label={chord === row.defaultChord ? "Already the default" : `Reset to ${row.defaultChord}`}>
          <button
            type="button"
            className="kb-reset"
            disabled={disabled || chord === row.defaultChord}
            onClick={onReset}
            aria-label={`Reset headless ${row.label} shortcut to ${row.defaultChord}`}
          >
            ↺
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
