import { useEffect, useRef, useState } from "react";
import { VOICE_CONFIG_DEFAULTS } from "@shared/voice.ts";
import type { SpokenName } from "@shared/voice-names.ts";
import { VOICE_WAKE_WORD_DEFAULT, wakeWordProblem, wakeWordWarning } from "@shared/voice-wake-word.ts";
import type { VoiceConfigState } from "../useVoiceConfig.ts";
import { ConsoleSwitch } from "./settings-console.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Settings > Voice > Listening > Wake word: whether Always-on speech needs the wake word, and the word.
 * The word can be changed while the switch is off, and stays saved. The page checks it as the daemon
 * does (`wakeWordProblem`), so a refusal is read here in full; the daemon still decides.
 */
export function VoiceWakeWordRow({ state, dedicated, roster = [], onCustomWords }: {
  state: VoiceConfigState;
  dedicated: boolean;
  roster?: readonly SpokenName[];
  /** Opens the Custom words list. Absent when that preview is off. */
  onCustomWords?: () => void;
}) {
  const { config } = state;
  const required = config?.wakeWordRequired ?? VOICE_CONFIG_DEFAULTS.wakeWordRequired;
  const saved = config?.wakeWord ?? VOICE_CONFIG_DEFAULTS.wakeWord;
  const separator = config?.separatorWord ?? VOICE_CONFIG_DEFAULTS.separatorWord;
  const [draft, setDraft] = useState(saved);
  const [editing, setEditing] = useState(false);
  const [problem, setProblem] = useState<{ row: "switch" | "word"; text: string } | null>(null);
  const discard = useRef(false);
  // Only a save still holding the latest ticket may report a failure, as in the separator word's row.
  const latestEdit = useRef(0);
  useEffect(() => { if (!editing) setDraft(saved); }, [saved, editing]);
  useEffect(() => { if (dedicated) setProblem(null); }, [dedicated]);

  const problemWith = (word: string) => wakeWordProblem(word, { separator, names: roster.map(({ name }) => name) });

  const commit = async () => {
    setEditing(false);
    if (discard.current) {
      discard.current = false;
      setDraft(saved);
      return;
    }
    // An empty field restores the default. The switch is what turns the wake word off.
    const word = draft.trim() || VOICE_WAKE_WORD_DEFAULT;
    if (word === saved) {
      setProblem(null);
      setDraft(saved);
      return;
    }
    const edit = ++latestEdit.current;
    const issue = problemWith(word);
    if (issue) {
      setProblem({ row: "word", text: issue });
      setDraft(saved);
      return;
    }
    setProblem(null);
    setDraft(word);
    if (!await state.update({ wakeWord: word }) && edit === latestEdit.current) {
      setProblem({ row: "word", text: "The wake word was not saved. Try again." });
    }
  };

  const require = async (next: boolean) => {
    const edit = ++latestEdit.current;
    const issue = next ? problemWith(saved) : null;
    setProblem(issue ? { row: "switch", text: issue } : null);
    if (issue) return;
    if (!await state.update({ wakeWordRequired: next }) && edit === latestEdit.current) {
      setProblem({ row: "switch", text: "The change was not saved. Try again." });
    }
  };

  const example = roster.find(({ practice }) => !practice)?.name ?? "Steve";
  const warning = wakeWordWarning(saved);
  const alert = (row: "switch" | "word") => problem?.row === row &&
    <span className="settings-error voice-separator-error" role="alert">{problem.text}</span>;
  return (
    <div className="settings-group" role="group" aria-labelledby="voice-wake-word-heading" data-anchor="voice/wake-word">
      <p className="settings-group-label" id="voice-wake-word-heading">Wake word</p>
      <div className="kb-row">
        <div className="kb-row-text">
          <span className="kb-row-label">Require a wake word</span>
          <span className="kb-row-desc">{dedicated
            ? "Applies to Always-on listening. In Push-to-talk the key replaces the wake word."
            : <>Always-on listening ignores speech until you say your wake word. Example: “{saved}, {example}, check the build.”</>}</span>
          {alert("switch")}
        </div>
        <div className="kb-row-controls">
          <ConsoleSwitch label="Require a wake word" tone="ok" checked={required} disabled={!config || dedicated}
            onChange={next => void require(next)}
            tooltip="Ignore Always-on speech that does not start with your wake word" />
        </div>
      </div>
      <div className="kb-row">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="voice-wake-word">Wake word</label>
          <span className="kb-row-desc">{dedicated
            ? "Applies to Always-on listening."
            : <>Say it within the first three words, in the same breath as your message. A word that sounds the same also counts.
              {onCustomWords && <> If voice writes it as something else, add that spelling in{" "}
                <Tooltip label="Open Custom words, where you can add how voice writes a word">
                  <button type="button" className="settings-link" onClick={onCustomWords}>Custom words</button>
                </Tooltip>.</>}</>}</span>
          {!dedicated && warning && <span className="voice-roster-warn voice-wake-word-warning" role="note"><span aria-hidden>⚠</span> {warning}</span>}
          {alert("word")}
        </div>
        <div className="kb-row-controls">
          <Tooltip label={`One word. Clear the field to restore “${VOICE_WAKE_WORD_DEFAULT}”.`}>
            <input id="voice-wake-word" className="field-input voice-separator-input" type="text"
              autoComplete="off" spellCheck={false} maxLength={64} disabled={!config || dedicated}
              value={draft} aria-invalid={problem?.row === "word" ? true : undefined}
              onFocus={() => setEditing(true)}
              onChange={event => {
                latestEdit.current++;
                setEditing(true);
                setDraft(event.target.value);
                setProblem(null);
              }}
              onBlur={() => void commit()}
              onKeyDown={event => {
                if (event.key === "Enter") event.currentTarget.blur();
                if (event.key === "Escape") {
                  discard.current = true;
                  setProblem(null);
                  event.currentTarget.blur();
                }
              }} />
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
