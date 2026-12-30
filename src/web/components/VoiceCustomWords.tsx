import { useCallback, useEffect, useRef, useState } from "react";
import type { SpokenName } from "@shared/voice-names.ts";
import {
  applyCustomWords,
  customWordKey,
  customWordWarnings,
  customWordWarningText,
  formatCustomWords,
  importCustomWords,
  VOICE_CUSTOM_WORD_BOOST_LABEL,
  VOICE_CUSTOM_WORD_BOOSTS,
  VOICE_CUSTOM_WORD_FORMS_MAX,
  VOICE_CUSTOM_WORDS_MAX,
  VoiceCustomWordSchema,
  type VoiceCustomWord,
  type VoiceCustomWordBoost,
} from "@shared/voice-custom-words.ts";
import { VOICE_WAKE_WORD_FLAG } from "@shared/voice-wake-word.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import type { VoiceConfigState } from "../useVoiceConfig.ts";
import { Tooltip } from "./Tooltip.tsx";

/** A new entry asked for from Recently heard: the misheard words, and a counter so a repeat opens it again. */
export interface CustomWordDraft { heardAs: string; request: number }

/**
 * The editor's fields, the word being edited by its key (null for a new word), and which opening
 * of the editor this is, so a save that lands later finds the editor it came from.
 */
interface Editor { session: number; editing: string | null; word: string; heardAs: string; boost: VoiceCustomWordBoost }

/** Unsaved Custom words input preserved across Names & routing section switches. */
export interface CustomWordsDraftCache {
  editor: Editor | null;
  problem: string | null;
  transfer: string | null;
  transferResult: { text: string; failed: boolean } | null;
  trial: string;
  sessions: number;
}

export function emptyCustomWordsDraft(): CustomWordsDraftCache {
  return { editor: null, problem: null, transfer: null, transferResult: null, trial: "", sessions: 0 };
}

/** Where the edited word is in `list` now, or -1 for a new word or one no longer listed. */
function editedIndex(editor: Editor | null, list: readonly VoiceCustomWord[]): number {
  if (editor?.editing == null) return -1;
  return list.findIndex(entry => customWordKey(entry.word) === editor.editing);
}

const NOT_SAVED = "The custom words were not saved. Try again.";

/** "my sequel, my sql" as the list of forms the editor saves. */
function formsOf(text: string): string[] {
  return text.split(",").map(form => form.trim()).filter(Boolean);
}

/** The editor's entry, or why it cannot be saved. */
function entryFrom(editor: Editor, list: readonly VoiceCustomWord[]): { entry: VoiceCustomWord } | { problem: string } {
  const forms = formsOf(editor.heardAs);
  if (forms.length > VOICE_CUSTOM_WORD_FORMS_MAX) return { problem: `Use at most ${VOICE_CUSTOM_WORD_FORMS_MAX} heard-as forms.` };
  const parsed = VoiceCustomWordSchema.safeParse({ word: editor.word, heardAs: forms, boost: editor.boost });
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return { problem: issue.path[0] === "heardAs" ? `Heard as: ${issue.message}` : issue.message };
  }
  const duplicate = list.findIndex(entry => customWordKey(entry.word) === customWordKey(parsed.data.word));
  if (duplicate >= 0 && duplicate !== editedIndex(editor, list)) return { problem: `“${list[duplicate]!.word}” is already in the list.` };
  return { entry: parsed.data };
}

function Warnings({ warnings }: { warnings: readonly string[] }) {
  if (!warnings.length) return <span className="voice-roster-ok">Fine</span>;
  return <ul className="voice-custom-words-warnings">
    {warnings.map(text => <li key={text} className="voice-roster-warn"><span aria-hidden>⚠</span> {text}</li>)}
  </ul>;
}

/**
 * Settings > Voice > Names & routing > Custom words (`voice-custom-words` preview): words voice
 * mishears, what it writes instead, and how strongly to favor each. Voice replaces a heard-as
 * form with its word, whole words only, in dictation, routed messages and the live preview. The
 * list is saved as one replacement, like every other voice setting, and stays on this machine.
 */
export function VoiceCustomWords({ state, roster, draft, onDraftOpened, embedded = false, draftCache }: {
  state: VoiceConfigState;
  roster: readonly SpokenName[];
  draft?: CustomWordDraft | null;
  /** Called once a draft has opened the editor, so its owner can drop it. */
  onDraftOpened?: (request: number) => void;
  /** True when rendered inside its own Names & routing section panel. */
  embedded?: boolean;
  /** Optional parent-owned cache so unsaved drafts survive switching sections. */
  draftCache?: React.RefObject<CustomWordsDraftCache>;
}): React.JSX.Element {
  const list = state.config?.customWords ?? [];
  const separator = state.config?.separatorWord ?? null;
  const wakeWordOn = useFeatureFlag(VOICE_WAKE_WORD_FLAG);
  const wakeWord = wakeWordOn && state.config?.wakeWordRequired ? state.config.wakeWord : undefined;
  const [editor, setEditorState] = useState<Editor | null>(() => draftCache?.current.editor ?? null);
  const [problem, setProblemState] = useState<string | null>(() => draftCache?.current.problem ?? null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [transfer, setTransferState] = useState<string | null>(() => draftCache?.current.transfer ?? null);
  const [transferResult, setTransferResultState] = useState<{ text: string; failed: boolean } | null>(() => draftCache?.current.transferResult ?? null);
  const [trial, setTrialState] = useState(() => draftCache?.current.trial ?? "");
  const groupRef = useRef<HTMLDivElement>(null);
  const wordRef = useRef<HTMLInputElement>(null);
  const handled = useRef<number | null>(null);
  const sessions = useRef(draftCache?.current.sessions ?? 0);

  const setEditor = useCallback((next: Editor | null | ((current: Editor | null) => Editor | null)): void => {
    if (draftCache) {
      const resolved = typeof next === "function" ? next(draftCache.current.editor) : next;
      draftCache.current.editor = resolved;
      draftCache.current.sessions = sessions.current;
      setEditorState(resolved);
      return;
    }
    setEditorState(next);
  }, [draftCache]);
  const setProblem = useCallback((next: string | null): void => {
    if (draftCache) draftCache.current.problem = next;
    setProblemState(next);
  }, [draftCache]);
  const setTransfer = (next: string | null): void => {
    if (draftCache) draftCache.current.transfer = next;
    setTransferState(next);
  };
  const setTransferResult = (next: { text: string; failed: boolean } | null): void => {
    if (draftCache) draftCache.current.transferResult = next;
    setTransferResultState(next);
  };
  const setTrial = (next: string): void => {
    if (draftCache) draftCache.current.trial = next;
    setTrialState(next);
  };
  // Opening the editor asks for the Word field; the request is served once the field is drawn.
  const [focusWord, setFocusWord] = useState(0);
  useEffect(() => {
    if (focusWord) wordRef.current?.focus();
  }, [focusWord]);

  // A Fix a word from Recently heard opens a new entry with the misheard words as its form.
  useEffect(() => {
    if (!draft || handled.current === draft.request) return;
    handled.current = draft.request;
    setEditor({ session: ++sessions.current, editing: null, word: "", heardAs: draft.heardAs, boost: "normal" });
    setProblem(null);
    groupRef.current?.scrollIntoView?.({ block: "nearest" });
    setFocusWord(count => count + 1);
    onDraftOpened?.(draft.request);
  }, [draft, onDraftOpened, setEditor, setProblem]);

  const save = async (next: VoiceCustomWord[]): Promise<boolean> => {
    setSaveError(null);
    const saved = await state.update({ customWords: next });
    if (!saved) setSaveError(NOT_SAVED);
    return saved;
  };

  const commitEditor = async () => {
    if (!editor) return;
    const result = entryFrom(editor, list);
    if ("problem" in result) {
      setProblem(result.problem);
      return;
    }
    // The list may have changed while the editor was open, so the word is found again by its key.
    const next = [...list];
    const at = editedIndex(editor, list);
    if (at < 0) next.push(result.entry);
    else next[at] = result.entry;
    setProblem(null);
    // A failed save keeps the editor and what was typed, so Try again needs no retyping. After a
    // save, the editor closes unless it was changed meanwhile; then it keeps the newer fields and
    // edits the word just saved. Another editor opened meanwhile is left alone.
    const saved = customWordKey(result.entry.word);
    if (await save(next)) {
      setEditor(current => current === editor ? null
        : current?.session === editor.session ? { ...current, editing: saved } : current);
    }
  };

  const open = (fields: Omit<Editor, "session">) => {
    setEditor({ ...fields, session: ++sessions.current });
    setProblem(null);
    setFocusWord(count => count + 1);
  };

  const runImport = async () => {
    const result = importCustomWords(transfer ?? "", list);
    if (result.problems.length) {
      setTransferResult({ text: result.problems.join(" "), failed: true });
      return;
    }
    if (!result.added && !result.updated) {
      setTransferResult({ text: "Nothing to import. Write one word per line, as “Word: heard as, heard as”.", failed: true });
      return;
    }
    if (!await save(result.list)) {
      setTransferResult({ text: NOT_SAVED, failed: true });
      return;
    }
    const words = (count: number) => `${count} ${count === 1 ? "word" : "words"}`;
    setTransferResult({ text: `Imported: ${words(result.added)} added, ${words(result.updated)} updated.`, failed: false });
    setTransfer(formatCustomWords(result.list));
  };

  // Escape in any editor field abandons the edit.
  const cancelOnEscape = (event: React.KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    setEditor(null);
    setProblem(null);
  };
  const editorEntry = editor && { word: editor.word.trim(), heardAs: formsOf(editor.heardAs) };
  const editorWarnings = editorEntry?.word
    ? customWordWarnings(editorEntry, { roster, separator, wakeWord, others: list.filter((_, index) => index !== editedIndex(editor, list)) }).map(customWordWarningText)
    : [];
  const full = list.length >= VOICE_CUSTOM_WORDS_MAX;

  return (
    <div ref={groupRef} className={`${embedded ? "" : "settings-group "}voice-custom-words`} role="group" aria-labelledby="voice-custom-words-heading"
      data-anchor="voice/custom-words">
      <div className="voice-custom-words-header">
        <div className="voice-custom-words-heading-row">
          <h4 className="settings-group-label" id="voice-custom-words-heading">Custom words</h4>
          <span className="voice-custom-words-count">{list.length} of {VOICE_CUSTOM_WORDS_MAX} words · stays on this Mac</span>
        </div>
        {!editor && (
          <div className="voice-custom-words-buttons voice-custom-words-toolbar-actions">
            <Tooltip label={full ? `The list holds at most ${VOICE_CUSTOM_WORDS_MAX} words` : "Add a word voice mishears"}>
              <button type="button" className="btn btn-primary rh-btn-sm" disabled={!state.config || full}
                onClick={() => open({ editing: null, word: "", heardAs: "", boost: "normal" })}>Add word</button>
            </Tooltip>
            <Tooltip label="Copy the list as text, or paste words to add them">
              <button type="button" className="btn rh-btn-sm" aria-expanded={transfer !== null} disabled={!state.config}
                onClick={() => {
                  setTransferResult(null);
                  setTransfer(transfer === null ? formatCustomWords(list) : null);
                }}>Import or export</button>
            </Tooltip>
          </div>
        )}
      </div>
      {!embedded && (
        <p className="settings-hint">
          Words voice mishears, and what it writes instead. Voice writes the word wherever it hears one of its forms, whole
          words only, in dictation, routed messages and the live preview. The list stays on this Mac.
        </p>
      )}
      {list.length === 0 ? (
        <p className="settings-hint">No custom words yet.</p>
      ) : (
        <table className="voice-roster-table voice-custom-words-table" aria-label="Custom words">
          <thead>
            <tr>
              <th scope="col">Word</th>
              <th scope="col">Heard as</th>
              <th scope="col">Boost</th>
              <th scope="col">Check</th>
              <th scope="col"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {list.map((entry, index) => (
              <tr key={customWordKey(entry.word)}>
                <td className="voice-roster-say">{entry.word}</td>
                <td>{entry.heardAs.length ? entry.heardAs.join(", ") : <span className="voice-roster-ok">Not set</span>}</td>
                <td className="voice-roster-kind">{VOICE_CUSTOM_WORD_BOOST_LABEL[entry.boost]}</td>
                <td><Warnings warnings={customWordWarnings(entry, { roster, separator, wakeWord, others: list.slice(0, index) })
                  .map(customWordWarningText)} /></td>
                <td className="voice-custom-words-actions">
                  <Tooltip label={`Change ${entry.word}, its heard-as forms or its boost`}>
                    <button type="button" className="btn rh-btn-sm" aria-label={`Edit ${entry.word}`} disabled={!state.config}
                      onClick={() => open({ editing: customWordKey(entry.word), word: entry.word, heardAs: entry.heardAs.join(", "), boost: entry.boost })}>Edit</button>
                  </Tooltip>
                  <Tooltip label={`Take ${entry.word} off the list`}>
                    <button type="button" className="btn rh-btn-sm" aria-label={`Remove ${entry.word}`} disabled={!state.config}
                      onClick={() => {
                        if (editedIndex(editor, list) === index) setEditor(null);
                        void save(list.filter((_, at) => at !== index));
                      }}>Remove</button>
                  </Tooltip>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {saveError && <p role="alert" className="settings-error">{saveError}</p>}

      {editor && (
        <form className="voice-custom-words-editor" aria-label={editor.editing === null ? "New custom word" : `Edit ${list[editedIndex(editor, list)]?.word ?? editor.word}`}
          onSubmit={event => { event.preventDefault(); void commitEditor(); }}>
          <label className="voice-custom-words-field">
            <span>Word</span>
            <input ref={wordRef} className="field-input" type="text" autoComplete="off" spellCheck={false} maxLength={64}
              value={editor.word} placeholder="MySQL" aria-invalid={problem ? true : undefined} onKeyDown={cancelOnEscape}
              onChange={event => { setEditor({ ...editor, word: event.target.value }); setProblem(null); }} />
          </label>
          <label className="voice-custom-words-field">
            <span>Heard as</span>
            <input className="field-input" type="text" autoComplete="off" spellCheck={false} maxLength={256}
              value={editor.heardAs} placeholder="my sequel, my sql" aria-describedby="voice-custom-words-forms-hint" onKeyDown={cancelOnEscape}
              onChange={event => { setEditor({ ...editor, heardAs: event.target.value }); setProblem(null); }} />
          </label>
          <label className="voice-custom-words-field">
            <span>Boost</span>
            <Tooltip label="How strongly a listener that can favor words while it listens should favor this one">
              <select className="settings-select" value={editor.boost} onKeyDown={cancelOnEscape}
                onChange={event => setEditor({ ...editor, boost: event.target.value as VoiceCustomWordBoost })}>
                {VOICE_CUSTOM_WORD_BOOSTS.map(boost => <option key={boost} value={boost}>{VOICE_CUSTOM_WORD_BOOST_LABEL[boost]}</option>)}
              </select>
            </Tooltip>
          </label>
          <p className="settings-hint" id="voice-custom-words-forms-hint">
            Up to {VOICE_CUSTOM_WORD_FORMS_MAX} forms, separated by commas: what voice wrote instead of the word. Boost is how
            strongly a listener that can favor words while it listens should favor this one.
          </p>
          {problem && <p role="alert" className="settings-error">{problem}</p>}
          {editorWarnings.length > 0 && <Warnings warnings={editorWarnings} />}
          <div className="voice-custom-words-buttons">
            <Tooltip label="Save this word to the list">
              <button type="submit" className="btn btn-primary rh-btn-sm">Save word</button>
            </Tooltip>
            <Tooltip label="Close the editor without saving">
              <button type="button" className="btn rh-btn-sm" onClick={() => { setEditor(null); setProblem(null); }}>Cancel</button>
            </Tooltip>
          </div>
        </form>
      )}

      {transfer !== null && (
        <div className="voice-custom-words-transfer">
          <label className="voice-custom-words-field">
            <span>Custom words as text</span>
            <textarea className="field-input" rows={Math.min(10, Math.max(3, transfer.split("\n").length + 1))} spellCheck={false}
              value={transfer} placeholder={"MySQL: my sequel, my sql\nKubernetes: cube a net ease"}
              onChange={event => { setTransfer(event.target.value); setTransferResult(null); }} />
          </label>
          <p className="settings-hint">One word per line, as “Word: heard as, heard as”. Import adds new words and updates the forms of words already listed; it removes nothing.</p>
          {transferResult && <p role={transferResult.failed ? "alert" : "status"} className={transferResult.failed ? "settings-error" : "settings-hint"}>
            {transferResult.text}</p>}
          <div className="voice-custom-words-buttons">
            <Tooltip label="Add the words in the box, and update the forms of words already listed">
              <button type="button" className="btn rh-btn-sm" onClick={() => void runImport()}>Import</button>
            </Tooltip>
            <Tooltip label="Copy the list as text">
              <button type="button" className="btn rh-btn-sm" onClick={() => void navigator.clipboard?.writeText(formatCustomWords(list))}>Copy list</button>
            </Tooltip>
          </div>
        </div>
      )}

      <div className="voice-custom-words-try-box">
        <label className="voice-custom-words-field voice-custom-words-try">
          <span>Try a word</span>
          <input className="field-input" type="text" autoComplete="off" spellCheck={false} maxLength={512} value={trial}
            placeholder="Type what voice heard" onChange={event => setTrial(event.target.value)} />
        </label>
        {trial.trim() && <p className="settings-hint voice-custom-words-result">
          Voice writes: <output aria-label="Voice writes">{applyCustomWords(trial, list)}</output>
        </p>}
      </div>
    </div>
  );
}
