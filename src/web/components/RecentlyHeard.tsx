import { useContext, useEffect, useRef, useState } from "react";
import { VOICE_MODE_LABEL, type VoiceMode } from "@shared/voice.ts";
import type { HeardEntry } from "@shared/voice-routing.ts";
import { HEARD_LOG_PAGE_MAX, type HeardLogStatus } from "@shared/voice-heard-log.ts";
import { quotedReferenceName, type SpokenName } from "@shared/voice-names.ts";
import { voiceFocusedBySound, voiceFocusNameOffset } from "@shared/voice-commands.ts";
import { WakeWordHintContext } from "../lib/agent-names.ts";
import { fetchHeardLogPage, fetchRecentlyHeard } from "../lib/api.ts";
import { addNewerRows, addOlderPage, canShowOlder, newerRowsSince, nextOlderCursor, NO_OLDER_ROWS, olderForStatus, olderRowsToShow,
  settlingRowIds, type OlderRows } from "../lib/heard-log-older.ts";
import { clearVoiceHistory, useVoiceSettingsActions, voiceSettingsActionsSnapshot } from "../lib/voice-settings-actions.ts";
import { residentAccentStyle } from "../residents/marker.ts";
import { Tooltip } from "./Tooltip.tsx";

const HISTORY_REQUEST_TIMEOUT_MS = 5000;
// Twice the live list, so a page always adds rows when the log holds any the live list does not.
const OLDER_PAGE = 100;

const ruleLabels: Record<string, string> = {
  exact: "exact first word", phonetic: "sounds like", "near-miss": "near miss rejected",
  "no-name": "no opening name", "no-message": "name without a message",
  "capture-limit": "duration limit", "not-sent": "not sent", "nothing-pending": "nothing to cancel", "ambiguous-name": "ambiguous name",
  "second-name": "second name", cancel: "spoken cancel", pick: "spoken selection",
  "separator-only": "separator word only", "cut-off": "cut off by a spoken reply",
  "recovered-prefix": "name within the first five words", "suggested-prefix": "possible name within the first five words",
  "unaddressed-hold": "no clear recipient",
  "near-wake-word": "near miss of the wake word", "wake-word-unconfirmed": "wake word not in the finished text",
  focus: "focus command", "focus-unsure": "focus: which agent?",
  resend: "resend command", "resend-nothing": "nothing to resend", "resend-expired": "too old to resend",
  "resend-delivered": "already delivered", "resend-in-flight": "still on its way", "resend-duplicate": "already resent",
  "resend-stop": "a stop is not resent", "resend-two-parts": "two unsent parts", "resend-no-recipient": "no such recipient",
};

/** "40s", "3m", "2h", "1d": how long ago, as the Ago column reads it. */
function agoText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? seconds + "s" : seconds < 3600 ? Math.floor(seconds / 60) + "m"
    : seconds < 86_400 ? Math.floor(seconds / 3600) + "h" : Math.floor(seconds / 86_400) + "d";
}

/** The link between a resend command and its source, from either side. Rows offer no actions. */
function resendLine({ resendOf, resentBy }: HeardEntry, now: number): string | null {
  if (resendOf) return `Resends “${resendOf.words}”, heard ${agoText(now - resendOf.heardAt)} ago`;
  if (!resentBy) return null;
  if (resentBy.state === "choosing") return "Resending: choosing a recipient";
  if (resentBy.state === "pending") return `Resending to ${resentBy.recipient}`;
  return `Resent to ${resentBy.recipient} ${agoText(now - resentBy.at)} ago`;
}
const outcomes: Record<HeardEntry["outcome"], string> = {
  pending: "Pending", resolving: "Resolving", unsure: "Unsure", cancelled: "Cancelled", sent: "Routed",
  queued: "Queued", held: "Held", "not-running": "Not running", failed: "Failed", control: "Control", ignored: "Not routed",
};

/** The table's columns, in order; each `col` is sized by its `rh-col-` class. */
const HEARD_COLUMNS = ["ago", "heard", "matched", "rule", "outcome"] as const;
const HEARD_COLUMN_TITLES: Record<(typeof HEARD_COLUMNS)[number], string> = {
  ago: "Ago", heard: "Heard", matched: "Matched", rule: "Decided by", outcome: "Outcome",
};

/**
 * The words selected inside `element`, without the marks around them, or "" when none are.
 * `+ # &` end a spelling rather than mark it, so a selected "C++," is "C++".
 */
function selectedWords(element: HTMLElement | null): string {
  const selection = window.getSelection();
  if (!element || !selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  if (!element.contains(selection.getRangeAt(0).commonAncestorContainer)) return "";
  return trimSelectedWords(selection.toString());
}

/** A selection as a heard-as form: single spaces, and no marks before its first or after its last word. */
export function trimSelectedWords(text: string): string {
  return text.replace(/\s+/gu, " ").replace(/^[^\p{L}\p{N}]+/u, "").replace(/[^\p{L}\p{M}\p{N}+#&]+$/u, "");
}

/**
 * Fix a word (`voice-custom-words`): add a custom word from the words selected in this row. The
 * selection is read on press, before the button can take it away, so a mouse keeps it.
 */
function FixWord({ textRef, onFixWord }: { textRef: React.RefObject<HTMLElement | null>; onFixWord(span: string): void }) {
  const picked = useRef<string | null>(null);
  return <Tooltip label="Select the misheard words in this row, then add how to write them">
    <button type="button" className="btn rh-btn-sm rh-fix-word"
      onMouseDown={(event) => {
        event.preventDefault();
        picked.current = selectedWords(textRef.current);
      }}
      onClick={() => {
        onFixWord(picked.current ?? selectedWords(textRef.current));
        picked.current = null;
      }}>Fix a word</button>
  </Tooltip>;
}

export function HeardRow({ entry, roster, now, compact, onFixWord }: { entry: HeardEntry; roster: readonly SpokenName[]; now: number; compact?: boolean;
  /** Offered while `voice-custom-words` is on: open a new custom word from the selected words. */
  onFixWord?: (span: string) => void }) {
  const textRef = useRef<HTMLTableCellElement>(null);
  const { text, matchedName, outcome, rule, detail, suggested } = entry;
  const miss = rule === "near-miss";
  // A focus marks the name it matched, after any dropped words, as an address does.
  const openingName = rule === "exact" || rule === "phonetic" || rule === "recovered-prefix" || rule === "focus" ? matchedName : null;
  // A push-to-talk picker's rows were offered for the whole capture, not heard in it.
  const count = rule === "unaddressed-hold" ? 0 : miss ? 1 : (openingName ?? suggested?.[0])?.trim().split(/\s+/u).length ?? 0;
  const wordPattern = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu;
  // Dropped words stay unmarked: the mark shows the name that was matched, which starts right after them.
  const prefixEnd = entry.prefix && text.startsWith(entry.prefix) ? entry.prefix.length : 0;
  // A focus, and a focus that asked, name the agent after the verb, which starts where the dropped
  // words end: "Um, focus on Steve" marks Steve, and "switch to Deep Focus" marks Deep Focus.
  const offset = rule === "focus" || rule === "focus-unsure" ? voiceFocusNameOffset(text, prefixEnd) ?? prefixEnd : prefixEnd;
  const words = Array.from(text.slice(offset).matchAll(wordPattern));
  const last = count ? words[count - 1] : undefined;
  const start = offset + (words[0]?.index ?? 0);
  const end = last ? offset + last.index + last[0].length : 0;
  const dropped = entry.prefix?.trim() ? "dropped: " + entry.prefix.trim() : "";
  const ago = agoText(now - entry.time);
  const resend = resendLine(entry, now);
  const color = roster.find(agent => agent.name === matchedName && agent.isReferenceName === entry.matchedReferenceName)?.colorId;
  const name = <strong className={color ? "agent-name-resident" : undefined} style={color ? residentAccentStyle(color) : undefined}>{entry.matchedReferenceName && matchedName ? quotedReferenceName(matchedName) : matchedName}</strong>;
  const tone = outcome === "sent" || outcome === "queued" ? "routed" : outcome === "cancelled" || outcome === "failed" ? "cancel" : "not";
  if (compact) return <li className="rh-pop-row">
    <span className={`rh-pop-icon is-${tone}`} aria-label={outcomes[outcome]}>{tone === "routed" ? "✓" : tone === "cancel" || outcome === "ignored" ? "×" : "·"}</span>
    <q>{text}</q><time>{ago}</time>
    {entry.typed && <span className="rh-typed">typed</span>}
    {dropped && <span className="rh-pop-dropped">{dropped}</span>}
    {resend && <span className="rh-pop-resend">{resend}</span>}
    <span className="rh-pop-reason">{tone === "routed" && matchedName ? <>To {name}</> : outcomes[outcome]} · {miss && matchedName
      ? <>near miss: {name} is only a weak match</> : rule === "phonetic" ? <>{words[0]?.[0]} sounds like {name}</>
      : detail || (outcome === "cancelled" ? "cancelled before delivery" : ruleLabels[rule] ?? rule)}</span>
  </li>;
  return <tr>
    <td className="rh-mono">{ago}</td>
    <td ref={textRef}>{end ? <>{text.slice(0, start)}<mark className={miss ? "is-miss" : undefined}>{text.slice(start, end)}</mark>{text.slice(end)}</> : text}
      {entry.typed && <span className="rh-typed">typed</span>}
      {onFixWord && !entry.typed && <FixWord textRef={textRef} onFixWord={onFixWord} />}
      {dropped && <div className="rh-dropped">{dropped}</div>}
      {entry.resendOf && <div className="rh-resend">{resend}</div>}</td>
    <td>{miss ? <>None{matchedName && <>. Closest is {name}, a weak match</>}</> : matchedName ? <>{name}{rule === "exact" ? ", exactly" : rule === "phonetic" ? ", by sound" : rule === "recovered-prefix" ? `, after “${entry.prefix?.replace(/[\p{P}\s]+$/u, "") ?? ""}”` : rule === "focus" && voiceFocusedBySound(detail) ? ", by sound" : ""}</>
      : suggested?.length ? <>Asked: {suggested.join(" or ")}</> : "None"}</td>
    <td className="rh-mono rh-rule">{ruleLabels[rule] ?? rule}{detail === "picked" && " · operator selection"}</td>
    <td><span className={`rh-out is-${tone}`}>{outcomes[outcome]}{outcome === "sent" && matchedName && <> to {name}</>}</span>
      {detail && outcome !== "control" && detail !== "picked" && <div>{detail}</div>}
      {entry.resentBy && <div className="rh-resend">{resend}</div>}
    </td>
  </tr>;
}

/**
 * Where what voice heard is kept, for the footer: the log's own wording while it records, and
 * the saved text it still holds after it stops. Until the daemon has said, only what is always true.
 */
function privacyNote(log: HeardLogStatus | undefined, compact: boolean): string {
  if (!log) return "Audio is never stored.";
  if (log.enabled) return `Text is saved on this Mac for ${log.retentionDays} days. Audio is never stored.`;
  if (log.stored > 0) return compact
    ? `New speech in memory only. Saved text kept up to ${log.retentionDays} days. Audio is never stored.`
    : `New speech stays in memory only. Saved text stays on this Mac for up to ${log.retentionDays} days. Audio is never stored.`;
  return compact ? "In memory only. Cleared on quit. Audio is never stored." : "Kept in memory, cleared when Mission Control quits. Audio is not stored.";
}

export function RecentlyHeard({ roster, mode, onFixWord }: { roster: readonly SpokenName[]; mode?: VoiceMode; onFixWord?: (span: string) => void }) {
  const wakeWord = useContext(WakeWordHintContext);
  const [entries, setEntries] = useState<HeardEntry[] | null>(null);
  const [log, setLog] = useState<HeardLogStatus>();
  const [readError, setReadError] = useState("");
  // Pages of the heard log Show older has read, shown below the live list without its rows.
  const [older, setOlder] = useState<OlderRows>(NO_OLDER_ROWS);
  const olderRef = useRef(older);
  olderRef.current = older;
  const [olderLoading, setOlderLoading] = useState(false);
  const [olderError, setOlderError] = useState("");
  const { clearing, clearError, cleared } = useVoiceSettingsActions();
  const generation = useRef(0);
  // A confirmed deletion empties what Show older read. The next poll brings the log's own count.
  useEffect(() => {
    setOlder(NO_OLDER_ROWS);
    setOlderError("");
    setLog(current => current && { ...current, stored: 0 });
  }, [cleared]);
  useEffect(() => {
    if (clearing) return;
    const lifecycle = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const current = generation.current;
      const read = await fetchRecentlyHeard(AbortSignal.any([lifecycle.signal, AbortSignal.timeout(HISTORY_REQUEST_TIMEOUT_MS)]));
      if (lifecycle.signal.aborted || current !== generation.current) return;
      if (read) {
        setEntries(read.entries);
        setLog(read.log);
        setOlder(held => olderForStatus(held, read.log));
        // While older rows are held, read the rows above them again, so speech that leaves the
        // live list joins them before it goes, then the held rows whose outcome can still change.
        const held = olderForStatus(olderRef.current, read.log);
        const since = newerRowsSince(held, read.entries);
        const batches = settlingRowIds(held, read.entries).map(ids => ({ ids }));
        for (const from of since === null ? batches : [{ since }, ...batches]) {
          const clearedBefore = voiceSettingsActionsSnapshot().cleared;
          const page = await fetchHeardLogPage(from, HEARD_LOG_PAGE_MAX,
            AbortSignal.any([lifecycle.signal, AbortSignal.timeout(HISTORY_REQUEST_TIMEOUT_MS)]));
          if (lifecycle.signal.aborted || current !== generation.current) return;
          if (page && clearedBefore === voiceSettingsActionsSnapshot().cleared) setOlder(rows => addNewerRows(rows, page, Date.now()));
        }
      }
      setReadError(read ? "" : "Could not read recent utterances.");
      timer = setTimeout(() => void poll(), 1500);
    }
    void poll();
    return () => { lifecycle.abort(); clearTimeout(timer); };
  }, [clearing]);
  async function clear() {
    generation.current++;
    if (await clearVoiceHistory()) {
      setEntries([]);
      setReadError("");
    }
  }
  /** Read the next page of the log, strictly below the last row read. The button waits while it reads. */
  async function showOlder() {
    const clearedBefore = voiceSettingsActionsSnapshot().cleared;
    setOlderLoading(true);
    setOlderError("");
    const page = await fetchHeardLogPage(nextOlderCursor(older), OLDER_PAGE, AbortSignal.timeout(HISTORY_REQUEST_TIMEOUT_MS));
    setOlderLoading(false);
    // Deleted while it read: the page holds rows that are gone.
    if (clearedBefore !== voiceSettingsActionsSnapshot().cleared) return;
    if (page) setOlder(current => addOlderPage(current, page));
    else setOlderError("Could not read the heard log.");
  }
  const now = Date.now();
  const olderRows = olderRowsToShow(older, entries, log, now);
  const offerOlder = canShowOlder(older, log);
  const knownEmpty = !readError && entries?.length === 0 && olderRows.length === 0;
  const readStatus = readError ? "History unavailable." : "Loading…";
  const saved = (log?.stored ?? 0) > 0;
  const nothingYet = <p className="rh-empty"><b>Nothing heard yet.</b>{wakeWord === undefined ? "Start with an agent's name, then say your message." : `Start with “${wakeWord}” and an agent's name, then say your message.`} Nothing is heard while voice is muted.</p>;
  const clearLabel = log && (log.enabled || saved) ? "Clear recently heard utterances and the heard log" : "Clear recently heard utterances";
  if (mode) return <section aria-label="Recently heard" className="rh-pop">
    <header>Recently heard <span className="rh-pop-mode"><i data-mode={mode} />{VOICE_MODE_LABEL[mode]}</span></header>
    {clearError && <p role="alert">{clearError}</p>}{readError && <p role="alert">{readError}</p>}
    {entries?.length ? <ul>{entries.map(entry => <HeardRow key={entry.id} entry={entry} roster={roster} now={now} compact />)}</ul>
      : <div className="rh-pop-empty">{knownEmpty ? nothingYet : readStatus}</div>}
    <footer><p className="rh-privacy">{privacyNote(log, true)}</p>
      <Tooltip label={clearLabel}><button type="button" className="btn rh-btn-sm" disabled={clearing || (knownEmpty && !saved)}
        onClick={() => void clear()}>Clear</button></Tooltip></footer>
  </section>;
  return <section aria-label="Recently heard" className="rh-dialog">
    <header className="rh-dialog-head"><strong>Recently heard</strong><span className="dim">{entries && !readError && `${entries.length} recent`}{log && saved && ` · ${log.stored} in the heard log`}</span>
      <Tooltip label={clearLabel}><button type="button" className="btn rh-btn-sm" disabled={clearing} onClick={() => void clear()}>Clear</button></Tooltip>
    </header>
    {clearError && <p role="alert" className="settings-error">{clearError}</p>}
    {readError && <p role="alert" className="settings-error">{readError}</p>}
    {olderError && <p role="alert" className="settings-error">{olderError}</p>}
    <div className="rh-scroll"><table className="rh-table" aria-label="Recently heard utterances">
      {/* Fixed widths, so every header sits over its cells and the words heard get the most room. */}
      <colgroup>{HEARD_COLUMNS.map(column => <col key={column} className={`rh-col-${column}`} />)}</colgroup>
      <thead><tr>{HEARD_COLUMNS.map(column => <th scope="col" key={column}>{HEARD_COLUMN_TITLES[column]}</th>)}</tr></thead>
      <tbody>{entries?.length ? entries.map(entry => <HeardRow key={entry.id} entry={entry} now={now} roster={roster} onFixWord={onFixWord} />) :
        olderRows.length ? null : <tr><td colSpan={HEARD_COLUMNS.length} className="rh-empty-cell">{!knownEmpty ? readStatus : offerOlder
          ? <p className="rh-empty"><b>Nothing heard since Mission Control started.</b>Show older reads earlier speech from the heard log.</p> : nothingYet}</td></tr>}</tbody>
      {olderRows.length > 0 && <tbody aria-label="Older, from the heard log">
        <tr className="rh-older-head"><th scope="rowgroup" colSpan={HEARD_COLUMNS.length}>Older, from the heard log</th></tr>
        {olderRows.map(entry => <HeardRow key={entry.id} entry={entry} now={now} roster={roster} onFixWord={onFixWord} />)}
      </tbody>}
    </table></div>
    <footer className="rh-dialog-foot"><p className="rh-privacy">{privacyNote(log, false)}</p>
      {offerOlder ? <Tooltip label="Read older utterances from the heard log on this Mac"><button type="button" className="btn rh-btn-sm"
        disabled={olderLoading} onClick={() => void showOlder()}>{olderLoading ? "Loading…" : "Show older"}</button></Tooltip>
        : older.loaded && !olderRows.length && <p className="rh-privacy">Nothing older in the heard log.</p>}</footer>
  </section>;
}
