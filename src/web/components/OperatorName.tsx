import { useEffect, useId, useState } from "react";
import { type NamePromptAnswer, OPERATOR_NAME_MAX, OperatorNameSchema, UI_CONFIG_DEFAULTS } from "@shared/protocol.ts";
import { answerNamePrompt, refreshUiPreferences, uiConfig, updateUiConfig, useUiConfig, useUiConfigHydrated } from "../lib/uiConfig.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

const description = "Sessions will call you by this name occasionally in conversation mode.";

function focusName(input: HTMLInputElement | null): void {
  input?.focus();
}

function useNameEditor(prompt: boolean) {
  const { operatorName } = useUiConfig();
  const hydrated = useUiConfigHydrated();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const id = useId();
  const value = draft ?? (prompt ? "" : operatorName);
  const parsed = value.trim() ? OperatorNameSchema.safeParse(value) : null;
  const name = parsed?.data;
  const invalid = parsed?.success === false;

  async function save(choice: NamePromptAnswer) {
    if (saving || !hydrated) return;
    setSaving(true);
    setFailed(false);
    const signal = AbortSignal.timeout(5_000);
    const ok = prompt
      ? await answerNamePrompt(choice, signal)
      : "operatorName" in choice && await updateUiConfig(choice, signal);
    if (ok) setDraft(null);
    setFailed(!ok);
    setSaving(false);
  }

  return {
    id, saving,
    close: () => void save({ namePromptSeen: true }),
    submit: (event: React.FormEvent) => { event.preventDefault(); if (name) void save({ operatorName: name }); },
    input: <input type="text" id={id} className="field-input" ref={prompt ? focusName : undefined}
      aria-describedby={id + "-hint"} aria-invalid={invalid} disabled={saving || !hydrated}
      placeholder={UI_CONFIG_DEFAULTS.operatorName} maxLength={OPERATOR_NAME_MAX} value={value}
      onChange={event => { setDraft(event.target.value); setFailed(false); }} />,
    button: <Tooltip label="Save the name sessions use in conversation mode">
      <button type="submit" className="btn btn-primary"
        disabled={!hydrated || saving || !name || (!prompt && name === operatorName)}>
        {saving ? "Saving…" : "Save"}
      </button>
    </Tooltip>,
    error: (invalid || failed) && <p role="alert" className="settings-error">
      {invalid ? parsed.error.issues[0]?.message : "Could not save your choice. Try again."}
    </p>,
  };
}

export function OperatorName({ anchor }: { anchor?: string }): React.JSX.Element {
  const editor = useNameEditor(false);
  return <form className="kb-row operator-name-row" data-anchor={anchor} onSubmit={editor.submit}>
    <div className="kb-row-text">
      <label className="kb-row-label" htmlFor={editor.id}>Your name</label>
      <span className="kb-row-desc" id={editor.id + "-hint"}>{description}</span>
      {editor.error}
    </div>
    <div className="kb-row-controls">{editor.input}{editor.button}</div>
  </form>;
}

// Concurrent dashboard windows share a single prompt. If its window closes before a choice,
// the next window gets the lock and checks whether the daemon still owes the prompt.
function usePromptWindow(pending: boolean): boolean {
  const [owned, setOwned] = useState(false);
  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const { signal } = controller;
    if (!navigator.locks) setOwned(true);
    else void navigator.locks.request("mission.operatorNamePrompt", { signal }, async () => {
      await refreshUiPreferences();
      if (signal.aborted || uiConfig().namePromptSeen) return;
      setOwned(true);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }).catch(() => {
      if (!signal.aborted) setOwned(true);
    });
    return () => {
      controller.abort();
      setOwned(false);
    };
  }, [pending]);
  return pending && owned;
}

/** Keep the dialog and its draft mounted until the daemon confirms the choice. */
export function OperatorNamePrompt({ pending }: { pending: boolean }): React.JSX.Element | null {
  const editor = useNameEditor(true);
  const show = usePromptWindow(pending || editor.saving);
  if (!show) return null;
  return <Overlay id={OVERLAY_IDS.operatorName} className="modal operator-name-prompt"
    role="dialog" ariaLabel="What should sessions call you?" ariaModal closable={!editor.saving} onClose={editor.close}>
    <header className="modal-head">
      <h2>What should sessions call you?</h2>
      <Tooltip label="Close and keep the default name">
        <button className="icon-btn" aria-label="Close" disabled={editor.saving} onClick={editor.close}>✕</button>
      </Tooltip>
    </header>
    <form onSubmit={editor.submit}>
      <div className="modal-body">
        <p id={editor.id + "-hint"}>{description} You can change it later in Settings › Setup.</p>
        <label className="field">
          <span className="field-label">Your name</span>
          {editor.input}
        </label>
        {editor.error}
      </div>
      <footer className="modal-foot">
        <Tooltip label="Discard any typed name and keep the default">
          <button type="button" className="btn btn-ghost" disabled={editor.saving} onClick={editor.close}>
            Keep {UI_CONFIG_DEFAULTS.operatorName}
          </button>
        </Tooltip>
        {editor.button}
      </footer>
    </form>
  </Overlay>;
}
