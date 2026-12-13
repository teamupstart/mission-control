/// <reference types="vite/client" />

import { lazy, Suspense, useRef, useState } from "react";
import { PULL_REQUEST_WRITING_MAX_BYTES } from "@shared/pull-request-writing.ts";
import { parsePullRequestWriting } from "@shared/pull-request-writing-source.ts";
import { usePullRequestWritingSettings } from "../useSkills.ts";
import { Markdown } from "./Markdown.tsx";
import { Tooltip } from "./Tooltip.tsx";

const PublicationRequirements = lazy(async () => {
  const { default: markdown } = await import("../../../skills/pull-request/PUBLICATION.md?raw");
  return { default: () => <Markdown textOnly>{markdown}</Markdown> };
});

interface Draft {
  revision: string;
  markdown: string;
}

export function PullRequestWritingEditor(): React.JSX.Element {
  const { settings, readError, save, refresh } = usePullRequestWritingSettings();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const { active, revision } = settings ?? {};
  const markdown = draft?.markdown ?? active?.markdown ?? "";
  const parsed = parsePullRequestWriting(markdown, "body");
  const stale = Boolean(draft && revision && draft.revision !== revision);

  function beginDraft(markdown: string, currentRevision: string) {
    setDraft({ markdown, revision: draft?.revision ?? currentRevision });
    setError(null);
  }

  async function importSkill(file: File, currentRevision: string) {
    if (file.size > PULL_REQUEST_WRITING_MAX_BYTES) {
      setError(`Skill source is ${file.size} UTF-8 bytes. The limit is ${PULL_REQUEST_WRITING_MAX_BYTES} bytes.`);
      return;
    }
    setBusy(true);
    try {
      let bytes: ArrayBuffer;
      try { bytes = await file.arrayBuffer(); }
      catch { setError("Could not read the selected SKILL.md."); return; }
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { setError("The selected SKILL.md is not valid UTF-8."); return; }
      const candidate = parsePullRequestWriting(text);
      if ("code" in candidate) {
        setError(candidate.message);
        return;
      }
      beginDraft(candidate.markdown, currentRevision);
      editor.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  async function activate(next: string | null) {
    if (!revision || stale || readError) return;
    setBusy(true);
    setError(null);
    try {
      const result = await save({ expectedRevision: draft?.revision ?? revision, markdown: next });
      if (result.kind === "saved") {
        setDraft(null);
        setPreview(false);
        editor.current?.focus();
      } else if (result.kind === "stale") {
        if (!draft) setError("Skills settings changed. Review the active revision and try again.");
      } else {
        setError(result.error ?? "Could not save the pull request writing instructions.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function retryRead() {
    setRetrying(true);
    try {
      await refresh();
    } finally {
      setRetrying(false);
    }
  }

  return (
    <details className="pr-writing" data-anchor="skills/pull-request-writing">
      <Tooltip label="Show or hide the Markdown editor and active revision">
        <summary className="kb-row-label">
          <span>Pull request writing instructions</span>
          <span className="kb-row-desc pr-writing-status" role="status">
            {active ? `${active.source === "personal" ? "Personal copy" : "Shipped"} · Revision ${active.digest.slice(0, 12)}`
              : settings || readError ? "Active instructions unavailable" : "Loading active instructions…"}
            {draft && " · Unsaved changes"}
          </span>
        </summary>
      </Tooltip>
      <div className="pr-writing-body">
        {readError && (
          <div>
            <p className="settings-error" role="alert">{readError}</p>
            <Tooltip label="Fetch the current instructions again">
              <button className="btn" type="button" disabled={retrying} onClick={() => void retryRead()}>Retry loading instructions</button>
            </Tooltip>
          </div>
        )}
        {retrying && <p role="status">Retrying instruction load…</p>}
        {settings?.error && <p className="settings-error" role="alert">{settings.error}</p>}
        {revision && (
          <>
            <p className="kb-row-desc" id="pr-writing-hint">
              Applies across repositories on this machine. Mission Control supplies the skill name,
              invocation metadata and publication rules. An imported SKILL.md becomes a personal copy when saved.
            </p>
            <label className="kb-row-label" htmlFor="pr-skill-markdown">Instruction Markdown</label>
            <textarea id="pr-skill-markdown" ref={editor} value={markdown} readOnly={busy} spellCheck={false}
              aria-describedby="pr-writing-hint" aria-invalid={Boolean(draft && "code" in parsed)}
              onChange={(event) => beginDraft(event.target.value, revision)} />
            <input type="file" ref={fileInput} aria-label="SKILL.md to import" accept=".md,.markdown,text/markdown" hidden
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void importSkill(file, revision);
              }} />
            {error && <p className="settings-error" role="alert">{error}</p>}
            {draft && "code" in parsed && <p className="settings-error" role="alert">{parsed.message}</p>}
            {draft && stale && (
              <details className="pr-writing-review">
                <Tooltip label="Compare your unsaved edits with the currently saved instructions">
                  <summary>Skills settings changed. Review the active revision.</summary>
                </Tooltip>
                {active && <div className="pr-writing-preview markdown"><Markdown textOnly>{active.markdown}</Markdown></div>}
                <Tooltip label="Keep your draft and use the current revision when you save">
                  <button className="btn" type="button" disabled={busy || Boolean(readError)}
                    onClick={() => { setDraft({ ...draft, revision }); setError(null); editor.current?.focus(); }}>
                    Keep edits against this revision
                  </button>
                </Tooltip>
              </details>
            )}
            <div className="pr-writing-actions">
              <Tooltip label="Load a local SKILL.md into your draft">
                <button className="btn" type="button" disabled={busy} onClick={() => fileInput.current?.click()}>Choose SKILL.md</button>
              </Tooltip>
              <Tooltip label="Show or hide the rendered Markdown and publication requirements">
                <button className="btn" type="button" aria-expanded={preview} aria-controls="pr-writing-preview"
                  disabled={!preview && "code" in parsed} onClick={() => setPreview(!preview)}>Preview</button>
              </Tooltip>
              <Tooltip label="Make this draft the active personal copy across repositories">
                <button className="btn btn-send" type="button" disabled={busy || !draft || stale || Boolean(readError) || "code" in parsed}
                  onClick={() => { if ("markdown" in parsed) void activate(markdown); }}>
                  Save
                </button>
              </Tooltip>
              <Tooltip label="Discard your unsaved changes and return to the active instructions">
                <button className="btn btn-ghost" type="button" disabled={busy || !draft}
                  onClick={() => { setDraft(null); setError(null); setPreview(false); editor.current?.focus(); }}>Cancel</button>
              </Tooltip>
              <Tooltip label="Remove your personal copy and activate the shipped instructions">
                <button className="btn" type="button" disabled={busy || stale || Boolean(readError) || active?.source === "shipped"}
                  onClick={() => void activate(null)}>Restore shipped default</button>
              </Tooltip>
            </div>
            <section id="pr-writing-preview" aria-label="Instructions preview" hidden={!preview}>
              {preview && "markdown" in parsed && (
                <>
                  <p className="kb-row-label">Instructions preview</p>
                  <div className="pr-writing-preview markdown"><Markdown textOnly>{parsed.markdown}</Markdown></div>
                  <details className="pr-writing-review">
                    <Tooltip label="Show or hide the rules that apply to every pull request">
                      <summary>Fixed publication requirements</summary>
                    </Tooltip>
                    <div className="pr-writing-preview markdown">
                      <Suspense fallback={<p>Loading publication requirements…</p>}><PublicationRequirements /></Suspense>
                    </div>
                  </details>
                </>
              )}
            </section>
          </>
        )}
      </div>
    </details>
  );
}
