import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { WORKFLOW_BODY_MAX_BYTES, type WorkflowSummary } from "@shared/workflow.ts";
import type {
  ShareDecision, SharePersonaPreview, ShareSessionActionPreview, ShareStageMember, WorkflowImported, WorkflowSharePreview,
} from "@shared/workflow-v2/share.ts";
import { Icon } from "../components/Icon.tsx";
import { Overlay, OVERLAY_IDS } from "../components/Overlay.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { messageOf, WorkflowApiError, workflowRequest } from "../workflows/workflowApi.ts";

/** Import: choose a file, look at everything in it, then add it. */
export function ImportWorkflow({ disabled = false, onImported }: {
  disabled?: boolean;
  onImported: (summary: WorkflowSummary) => void;
}): React.JSX.Element {
  const input = useRef<HTMLInputElement | null>(null);
  const [file, setFile] = useState<File | null>(null);
  return (
    <>
      <Tooltip label="Add a workflow from a file. You see everything in it first">
        <button type="button" className="btn" disabled={disabled} onClick={() => input.current?.click()}>Import</button>
      </Tooltip>
      <input
        ref={input}
        className="persona-file-input"
        type="file"
        accept=".json,application/json"
        aria-label="Workflow file"
        tabIndex={-1}
        onChange={(event) => {
          setFile(event.target.files?.[0] ?? null);
          event.currentTarget.value = "";
        }}
      />
      {/* On the page itself, so the shelf or list the button sits in can't style the dialog. */}
      {file && createPortal(
        <ImportDialog
          file={file}
          onClose={() => setFile(null)}
          onImported={(summary) => {
            setFile(null);
            onImported(summary);
          }}
        />,
        document.body,
      )}
    </>
  );
}

type Reading = { raw: unknown; preview: WorkflowSharePreview };

async function readFile(file: File): Promise<Reading> {
  if (file.size > WORKFLOW_BODY_MAX_BYTES * 2) throw new Error("This file is too large to be a workflow.");
  let raw: unknown;
  try {
    raw = JSON.parse(await file.text());
  } catch {
    throw new Error("This isn't a workflow file from Mission Control.");
  }
  return { raw, preview: await workflowRequest<WorkflowSharePreview>("/api/workflows/import/preview", { method: "POST", body: JSON.stringify({ file: raw }) }) };
}

function ImportDialog({ file, onClose, onImported }: {
  file: File;
  onClose: () => void;
  onImported: (summary: WorkflowSummary) => void;
}): React.JSX.Element {
  const [reading, setReading] = useState<Reading | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [allowed, setAllowed] = useState<readonly string[]>([]);
  useEffect(() => {
    let closed = false;
    void readFile(file).then(
      (read) => { if (!closed) setReading(read); },
      (caught: unknown) => { if (!closed) setError(messageOf(caught, "This file couldn't be read.")); },
    );
    return () => { closed = true; };
  }, [file]);

  const add = async (): Promise<void> => {
    if (!reading) return;
    setAdding(true);
    setError(null);
    try {
      const { summary } = await workflowRequest<WorkflowImported>("/api/workflows/import", {
        method: "POST",
        body: JSON.stringify({ file: reading.raw, fingerprint: reading.preview.fingerprint, allowFiles: allowed }),
      });
      onImported(summary);
    } catch (caught) {
      const now = caught instanceof WorkflowApiError ? caught.body?.preview as WorkflowSharePreview | undefined : undefined;
      if (now) {
        setReading({ raw: reading.raw, preview: now });
        // Every box is off again, because what it was ticked for may be something else now.
        setAllowed([]);
      }
      setError(messageOf(caught, "The workflow couldn't be added."));
      setAdding(false);
    }
  };

  const preview = reading?.preview;
  return (
    <Overlay
      id={OVERLAY_IDS.workflowImport}
      onClose={onClose}
      className="modal wf-share-import"
      role="dialog"
      ariaLabel="Import a workflow"
      ariaModal
      closable={!adding}
    >
      <header className="modal-head">
        <h2>Import a workflow</h2>
        <Tooltip label="Close without adding anything (Escape)">
          <button type="button" className="icon-btn" aria-label="Close" disabled={adding} onClick={onClose}>
            <Icon icon={X} size="sm" />
          </button>
        </Tooltip>
      </header>
      {/* The body scrolls, so the keyboard has to be able to reach it. */}
      <div className="modal-body wf-share-body" role="region" aria-label="What is in the file" tabIndex={0}>
        {error && <p className="wf-run-error" role="alert">{error}</p>}
        {!preview && !error && <p>Reading {file.name}…</p>}
        {preview && <ImportPreview preview={preview} allowed={allowed} disabled={adding} onAllowed={setAllowed} />}
      </div>
      <footer className="modal-foot">
        <Tooltip label="Close without adding anything">
          <button type="button" className="btn btn-ghost" disabled={adding} onClick={onClose}>Cancel</button>
        </Tooltip>
        {preview && (
          <Tooltip label={preview.problems.length > 0 ? "This workflow can't be added. The reason is above" : "Add it as a published workflow, ready to bind"}>
            <button type="button" className="btn btn-primary" disabled={adding || preview.problems.length > 0} onClick={() => void add()}>
              {adding ? "Adding…" : "Add workflow"}
            </button>
          </Tooltip>
        )}
      </footer>
    </Overlay>
  );
}

export function ImportPreview({ preview, allowed, disabled, onAllowed }: {
  preview: WorkflowSharePreview;
  /** The keys of the Personas whose box is ticked. */
  allowed: readonly string[];
  disabled: boolean;
  onAllowed: (keys: readonly string[]) => void;
}): React.JSX.Element {
  const { settings, stages, personas, sessionActions, problems, warnings } = preview;
  return (
    <>
      <h3>{preview.name}</h3>
      {preview.description && <p className="wf-v2-text">{preview.description}</p>}
      <p className="wf-v2-said">Exported by Mission Control {preview.appVersion}, {exportedOn(preview.exportedAt)}.</p>
      {problems.length > 0 && (
        <section className="wf-share-problems" aria-label="Why it can't be added">
          <h4>It can't be added</h4>
          <ul className="wf-v2-notes">{problems.map((item) => <li key={item}>{item}</li>)}</ul>
        </section>
      )}
      {warnings.length > 0 && (
        <section className="wf-share-warnings" aria-label="Good to know">
          <h4>Good to know</h4>
          <ul className="wf-v2-notes">{warnings.map((item) => <li key={item.message}>{item.message}</li>)}</ul>
        </section>
      )}
      <section aria-label="What it does">
        <h4>What it does</h4>
        <ol className="wf-share-stages">
          {stages.map((stage, index) => (
            // Stages have no name of their own, and this list never changes order.
            // oxlint-disable-next-line react/no-array-index-key
            <li key={index}>{stage.map(memberText).join(", ")}</li>
          ))}
        </ol>
        <ul className="wf-v2-notes">
          <li>{settings.start === "automatic" ? "It starts when the session submits its work." : "It starts when you start it."}</li>
          <li>{settings.delivery === "live" ? "Findings are typed into the session." : "Findings are shown to you, and nothing is typed into the session."}</li>
          <li>The work can go back {times(settings.maxRepairRounds)}. A judge that has sent it back {times(settings.judgeLimit.rounds)} {
            settings.judgeLimit.then === "skip" ? "is skipped after that." : "stops the run after that, and asks you."}</li>
        </ul>
      </section>
      {personas.length > 0 && (
        <section aria-label="Personas">
          <h4>Personas</h4>
          {personas.map((item) => (
            <Item key={item.key} item={item} text={item.guidanceMarkdown}>
              <p className="wf-v2-said">{executionText(item)}</p>
              <FileAccess
                item={item}
                ticked={allowed.includes(item.key)}
                disabled={disabled}
                onTick={(on) => onAllowed(on ? [...allowed, item.key] : allowed.filter((key) => key !== item.key))}
              />
            </Item>
          ))}
        </section>
      )}
      {sessionActions.length > 0 && (
        <section aria-label="Session Actions">
          <h4>Session Actions</h4>
          {sessionActions.map((item) => (
            <Item key={item.key} item={item} text={item.promptMarkdown}>
              <p className="wf-v2-said">{actionText(item)}</p>
            </Item>
          ))}
        </section>
      )}
    </>
  );
}

/** One Persona or Session Action, with its text in full: this is the only look there is. */
function Item({ item, text, children }: {
  item: { name: string; fileName: string; description: string; decision: ShareDecision };
  text: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <article className="wf-share-item" aria-label={item.name}>
      <h5>{item.name} <em className="wf-list-tag">{item.decision.kind === "create" ? "New" : "Yours is used"}</em></h5>
      {item.decision.kind === "reuse" && (
        <p className="wf-v2-said">
          {item.fileName === item.name ? "You have" : `In the file it is called “${item.fileName}”. You have`} this one already, with the same text and settings. It stays as it is.
        </p>
      )}
      {item.description && <p className="wf-v2-text">{item.description}</p>}
      {children}
      <details open>
        <Tooltip label="Show or hide the full text">
          <summary>Full text</summary>
        </Tooltip>
        <pre>{text}</pre>
      </details>
    </article>
  );
}

function FileAccess({ item, ticked, disabled, onTick }: {
  item: SharePersonaPreview;
  ticked: boolean;
  disabled: boolean;
  onTick: (on: boolean) => void;
}): React.JSX.Element | null {
  if (item.files === "offered") {
    return (
      <label className="wf-share-access">
        <Tooltip label="Off unless you turn it on. You can change it later in the Persona editor">
          <input type="checkbox" checked={ticked} disabled={disabled} onChange={(event) => onTick(event.target.checked)} />
        </Tooltip>
        <span>Give {item.name} read-only repository access. The file asks for it. Without it, {item.name} sees only the changes.</span>
      </label>
    );
  }
  if (item.decision.kind === "reuse") {
    if (item.files === "read") return <p className="wf-v2-said">Yours has read-only repository access, and keeps it.</p>;
    return item.asksForFiles
      ? <p className="wf-v2-said">The file asks for read-only repository access. Yours doesn't have it, and that stays so.</p>
      : null;
  }
  return item.asksForFiles
    ? <p className="wf-v2-said">The file asks for read-only repository access. That is turned off in Settings &gt; Feature flags, so it is added without it.</p>
    : null;
}

const times = (count: number): string => (count === 1 ? "once" : `${count} times`);

function memberText(member: ShareStageMember): string {
  const { override } = member;
  const what = member.kind === "command" ? `the ${member.name} Command` : member.name;
  const with_ = override ? ` with ${[override.runner, override.model, override.effort].filter(Boolean).join(" ")}` : "";
  return `${what}${with_}${member.recheckAfterRepair ? ", again after every repair" : ""}`;
}

const executionText = ({ runner, model, effort }: SharePersonaPreview): string =>
  `Provider: ${runner ?? "default"}. Model: ${model ?? "default"}. Effort: ${effort ?? "default"}.`;

function actionText({ requiredSkillId, completion }: ShareSessionActionPreview): string {
  const ends = {
    session_turn: "It is done when the session finishes its turn.",
    pull_request: "It is done when there is a pull request.",
    repo_commit: "It is done when there is a commit.",
  }[completion.kind];
  return requiredSkillId ? `Needs the skill ${requiredSkillId}. ${ends}` : ends;
}

function exportedOn(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "at an unknown time" : date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}
