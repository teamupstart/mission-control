import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, Maximize2, Pencil } from "lucide-react";
import type {
  ArchiveArtifactRole,
  ArchiveDetail,
} from "@shared/archives.ts";
import { ARCHIVE_TEXT_LIMITS } from "@shared/archives.ts";
import { SCOUT_READER_LAYOUT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { OpenTargetId } from "@shared/open-targets.ts";
import {
  SCOUT_PROMPT_HEIGHT_MAX,
  SCOUT_PROMPT_HEIGHT_MIN,
  SCOUT_REPORT_MIN_HEIGHT,
} from "@shared/protocol.ts";
import { api, type ActionResult } from "../../lib/api.ts";
import { formatBytes } from "../../lib/format.ts";
import { ScoutArtifactPreview } from "./ScoutArtifactPreview.tsx";
import { COPY_FEEDBACK_LABEL, useCopyFeedback } from "../../lib/clipboard.ts";
import { Icon } from "../Icon.tsx";
import { OpenInMenu } from "../OpenInMenu.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { DeleteButton } from "../DeleteButton.tsx";
import { InlineRenameEditor } from "../InlineRenameEditor.tsx";
import { ariaKeyshortcuts, formatChord, useKeybindings } from "../../lib/keybindings.ts";
import { setScoutHeaderCollapsed, useScoutHeaderCollapsed, useScoutPromptHeight } from "../../lib/scout-reader.ts";
import { useFeatureFlag } from "../../useFeatureFlag.ts";
import { ResizablePaneDivider } from "../ResizablePaneDivider.tsx";
import type { ScoutDeleteTarget } from "./ScoutDeleteModal.tsx";
import type { ScoutDetailState } from "./useScoutsCatalog.ts";
import { SCOUT_STATUS_WORD, scoutLabel } from "./scout-labels.ts";

const ROLE_WORD: Record<ArchiveArtifactRole, string> = {
  primary_report: "Primary report",
  report_companion: "Report companion",
  supporting: "Supporting",
};

/** A delivered follow-up's timestamp in the operator's locale. */
function promptTimeLabel(at: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(at));
}

export function ScoutReader({
  detail,
  state,
  error,
  libraryPath,
  onDelete,
  onBack,
  onSourceSession,
  renaming,
  onRenameStart,
  onRenameClose,
  onRename,
}: {
  detail: ArchiveDetail | null;
  state: ScoutDetailState;
  error: string | null;
  libraryPath: string | null;
  onDelete: (target: ScoutDeleteTarget, from: HTMLElement) => void;
  onBack: () => void;
  onSourceSession?: () => void;
  renaming: boolean;
  onRenameStart: () => void;
  onRenameClose: () => void;
  onRename: (title: string) => Promise<ActionResult>;
}): React.JSX.Element {
  const { bindings } = useKeybindings();
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  /** Prompt context is open on arrival; collapsing it is per-archive and not persisted. */
  const [promptsOpen, setPromptsOpen] = useState(true);
  const copyBundle = useCopyFeedback({ resetOn: detail?.key ?? null });
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const artifacts = useMemo(() => detail?.artifacts ?? [], [detail]);
  const promptCount = detail?.prompts?.entries.length ?? 0;
  // The primary report opens by default; a scout's answer is the point of the page.
  const activeId = selectedArtifactId ?? detail?.primaryArtifactId ?? artifacts[0]?.id ?? null;
  const active = artifacts.find((artifact) => artifact.id === activeId) ?? null;
  const layoutOn = useFeatureFlag(SCOUT_READER_LAYOUT_FLAG_ID);
  const headerCollapsed = useScoutHeaderCollapsed();
  const [promptHeight, setPromptHeight] = useScoutPromptHeight();
  const readerRef = useRef<HTMLElement>(null);
  const promptRef = useRef<HTMLDivElement>(null);
  /*
    Full reader view folds everything above the report. A bundle with nothing to read keeps its
    header, which is where the reason is, and an open rename brings the header back to hold it.
  */
  const collapsible = layoutOn && active !== null;
  const readerView = collapsible && headerCollapsed && !renaming;

  useEffect(() => setSelectedArtifactId(null), [detail?.key]);
  useEffect(() => setPromptsOpen(true), [detail?.key]);

  async function openArtifact(target: OpenTargetId): Promise<void> {
    if (!detail || !active) return;
    setOpening(true);
    setOpenError(null);
    const result = await api.openArchiveArtifact(detail.key, active.id, target);
    setOpening(false);
    if (!result.ok) setOpenError(result.error ?? "That artifact could not be opened.");
  }

  if (state === "error") {
    return (
      <section className="scouts-reader" aria-label="Scout report">
        <div className="scouts-empty" role="alert">
          <p className="empty-title">This scout could not be read</p>
          <p className="empty-sub">{error}</p>
          <Tooltip label="Return to the archive list">
            <button type="button" className="btn" onClick={onBack}>Back to all scouts</button>
          </Tooltip>
        </div>
      </section>
    );
  }

  if (!detail) {
    return (
      <section className="scouts-reader" aria-label="Scout report">
        <div className="scouts-empty">
          <p className="empty-title">
            {state === "loading" ? "Opening the archive…" : "No scout selected"}
          </p>
          <p className="empty-sub">
            {state === "loading" ? "" : "Choose an archive to read its report."}
          </p>
        </div>
      </section>
    );
  }

  // A checkout is a file bundle. It has no designated primary report by design.
  const filesOnly = detail.kind === "checkout" && detail.status === "partial" && !detail.hasPrimaryReport &&
    detail.missing.length === 1 && detail.missing[0]?.kind === "primary_report";
  const repos = detail.repositories.map((repo) => repo.label).filter(Boolean).join(", ");
  /*
    `danger`, not `exited`. Everywhere else this page marks unreadable it uses `--danger`;
    `--exited` is the muted gray of a finished session, so the reader header was showing the one
    state that most needs to stand out as merely idle-adjacent, while the rail row beside it
    showed red.
  */
  const statusBadge = (
    <span className={`badge badge-${filesOnly || detail.status === "ready"
      ? "idle"
      : detail.status === "partial" ? "attention" : "danger"}`}
    >
      <span className="badge-dot" />
      {filesOnly ? "Local files" : SCOUT_STATUS_WORD[detail.status]}
    </span>
  );
  const restoreLabel = detail.prompts || detail.question ? "Show prompt" : "Show details";

  return (
    <>
      <section
        ref={readerRef}
        className={`scouts-reader${layoutOn ? " is-resizable" : ""}`}
        aria-label="Scout report"
      >
        <header className={`scouts-head${readerView ? " is-reader-view" : ""}`}>
          <Tooltip label="Return to the archive list">
            <button type="button" className="btn btn-ghost scouts-back" onClick={onBack}>
              <Icon icon={ArrowLeft} size="sm" /> All scouts
            </button>
          </Tooltip>
          {layoutOn ? (
            // The toggle keeps one place in this row in both states, so the keyboard stays on
            // it when the header folds away under it and when it comes back.
            <div className="scouts-head-bar">
              {readerView ? (
                <>
                  <h1 className="scouts-reader-title">{scoutLabel(detail)}</h1>
                  {statusBadge}
                </>
              ) : (
                <p className="scouts-eyebrow">Scout report</p>
              )}
              <span className="spacer" />
              {collapsible ? (
                <Tooltip
                  label={`${readerView
                    ? "Bring back the header and prompt"
                    : "Hide the header and prompt to give the report the whole pane"
                  } (${formatChord(bindings.scoutReaderView)})`}
                >
                  <button
                    type="button"
                    className="btn btn-ghost scouts-reader-toggle"
                    aria-expanded={!readerView}
                    aria-keyshortcuts={ariaKeyshortcuts(bindings.scoutReaderView)}
                    onClick={() => setScoutHeaderCollapsed(!readerView)}
                  >
                    <Icon icon={readerView ? ChevronDown : Maximize2} size="xs" />
                    {readerView ? restoreLabel : "Full reader"}
                  </button>
                </Tooltip>
              ) : null}
            </div>
          ) : (
            <p className="scouts-eyebrow">Scout report</p>
          )}
          {readerView ? null : renaming ? (
            <div className="scouts-question scouts-question-renaming">
              <InlineRenameEditor
                initialValue={scoutLabel(detail)}
                ariaLabel="Rename scout"
                onSubmit={onRename}
                onClose={onRenameClose}
                fallbackError="The scout could not be renamed."
                maxLength={ARCHIVE_TEXT_LIMITS.title}
              />
            </div>
          ) : (
            <h1 className="scouts-question" aria-label={scoutLabel(detail)}>
              <Tooltip label={`Rename "${scoutLabel(detail)}" (${formatChord(bindings.rename)})`}>
                <button
                  type="button"
                  className="card-title-edit scouts-question-edit"
                  onClick={onRenameStart}
                >
                  <span className="card-title-name">{scoutLabel(detail)}</span>
                  <span className="rename-pencil" aria-hidden>
                    <Icon icon={Pencil} size="xs" />
                  </span>
                </button>
              </Tooltip>
            </h1>
          )}
          {readerView ? null : (
            <>
              {!detail.prompts && detail.question ? (
                // Bundles from before prompt trails still carry the question preview. Keep it
                // visible here instead of making a concise title erase the only request context
                // that older archive can provide.
                <p className="scouts-legacy-question">{detail.question}</p>
              ) : null}
              {detail.sourceSession && (
                <div className="scouts-source-session">
                  <span>Source session</span>{" "}
                  <Tooltip label="Show reports from this session">
                    <button type="button" className="btn btn-ghost" onClick={onSourceSession}>
                      {detail.sourceSession.name}
                    </button>
                  </Tooltip>
                  <span className="mono">{detail.sourceSession.id}</span>
                </div>
              )}
              <div className="scouts-provenance">
                {statusBadge}
                {detail.agent ? <span className="chip mono">{detail.agent}</span> : null}
                {detail.model ? <span className="chip mono">{detail.model}</span> : null}
                {repos ? <span className="chip mono">{repos}</span> : null}
                {detail.source ? <span className="chip mono">source {detail.source}</span> : null}
                <span className="chip mono">{formatBytes(detail.bytes)}</span>
                {detail.producerLabel ? (
                  // A producer label is an UNVERIFIED claim out of a manifest that may have been
                  // copied here from another machine. It is shown because it is useful and
                  // labelled because it is not an identity.
                  <Tooltip label="A claim from this bundle's manifest. Mission Control does not verify producer identity.">
                    <span className="chip mono scouts-foreign">
                      {detail.producerLabel} (unverified)
                    </span>
                  </Tooltip>
                ) : null}
                <span className="spacer" />
                <DeleteButton
                  type="button"
                  className="btn btn-danger-ghost"
                  shortcutPrimary
                  tooltip="Delete this archive from the library on this machine"
                  onClick={(event) =>
                    onDelete(
                      {
                        key: detail.key,
                        title: scoutLabel(detail),
                        producerLabel: detail.producerLabel,
                        bytes: detail.bytes,
                      },
                      event.currentTarget,
                    )
                  }
                >
                  Delete scout
                </DeleteButton>
              </div>
              {/*
                The daemon's own diagnostic for a bundle it could not read.

                This is the ONLY thing this pane can honestly say about an unreadable archive,
                and leaving it out was a real defect caught by looking at the running page: the
                body below promises "its manifest says why above" while the reason sat only in
                the rail row, so the reader asserted an explanation it was not showing.
              */}
              {detail.error ? (
                <p className="scouts-unreadable" role="alert">
                  <strong>This bundle could not be read.</strong> {detail.error}
                </p>
              ) : null}
              {!filesOnly && detail.missing.length > 0 ? (
                <ul className="scouts-missing" aria-label="Missing evidence">
                  {detail.missing.map((missing, index) => (
                    <li key={index}>
                      <strong>{missing.kind.replace(/_/g, " ")}</strong>
                      {missing.expectedSource ? (
                        <> · <span className="mono">{missing.expectedSource}</span></>
                      ) : null}
                      {" · "}{missing.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </header>

        {detail.prompts && !readerView ? (
          // Archive metadata, deliberately outside the report iframe. React owns every text
          // node here, so prompt-looking markup stays escaped text and receives none of the
          // Markdown or HTML preview behavior used by report artifacts below.
          <section className="scouts-prompt-context" aria-labelledby="scouts-prompt-context-heading">
            <h2 id="scouts-prompt-context-heading" className="scouts-prompt-context-heading">
              <Tooltip label={promptsOpen ? "Hide prompt context" : "Show prompt context"}>
                <button
                  type="button"
                  className="scouts-prompt-disclosure"
                  aria-expanded={promptsOpen}
                  onClick={() => setPromptsOpen((open) => !open)}
                >
                  <span className="scouts-prompt-caret" aria-hidden>
                    <Icon icon={promptsOpen ? ChevronDown : ChevronRight} size="xs" />
                  </span>
                  Prompt context
                  <span className="mono scouts-prompt-count">
                    {promptCount} prompt{promptCount === 1 ? "" : "s"}
                  </span>
                </button>
              </Tooltip>
            </h2>
            {promptsOpen && detail.prompts.truncated ? (
              <p className="scouts-prompt-truncated">
                This trail is incomplete. Older or oversized prompt text was omitted when the
                archive was created.
              </p>
            ) : null}
            {promptsOpen ? (
              /*
                The whole ledger is one bounded scroller, not one per prompt. A scout's
                opening request is routinely a page of dispatch text and a dispatch carries
                several prompts, so capping each body separately still let the section stack
                its way over the report - the answer someone came for. Capping the ledger
                bounds what the section can ever cost regardless of how many prompts it
                holds, and leaves exactly one place to scroll. Focusable because a scroll
                container a mouse can reach and a keyboard cannot is a trap.
              */
              <div ref={promptRef} className="scouts-prompt-scroll" role="region" aria-label="Prompt trail" tabIndex={0}>
                <ol className="scouts-prompt-list">
                  {detail.prompts.entries.map((entry, index) => (
                    <li className="scouts-prompt-entry" key={`${entry.kind}-${index}`}>
                      <div className="scouts-prompt-entry-meta">
                        <span className="scouts-prompt-label">
                          {entry.kind === "initial" ? "Original request" : "Follow-up"}
                        </span>
                        {entry.kind === "follow_up" && entry.at ? (
                          <time className="scouts-prompt-time" dateTime={entry.at}>
                            {promptTimeLabel(entry.at)}
                          </time>
                        ) : null}
                      </div>
                      <p className="scouts-prompt-text">{entry.text}</p>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}
          </section>
        ) : null}

        {layoutOn && detail.prompts && promptsOpen && !readerView ? (
          <ResizablePaneDivider
            // One per archive: a new prompt is a new length to measure the bounds against.
            key={detail.key}
            orientation="horizontal"
            containerRef={readerRef}
            leadingPaneRef={promptRef}
            label="Resize prompt text"
            sizeProperty="--scout-prompt-height"
            className="scouts-prompt-divider"
            minLeadingSize={SCOUT_PROMPT_HEIGHT_MIN}
            maxLeadingSize={SCOUT_PROMPT_HEIGHT_MAX}
            minTrailingSize={SCOUT_REPORT_MIN_HEIGHT}
            overlay
            value={promptHeight}
            onCommit={setPromptHeight}
          />
        ) : null}

        <div className="scouts-doc">
          {active ? (
            <>
              <p className="scouts-sandbox-note mono">
                sandboxed {active.archivePath} · scripts and network blocked
              </p>
              <ScoutArtifactPreview key={`${detail.key}:${active.id}`} detail={detail} active={active} onSelect={setSelectedArtifactId} />
            </>
          ) : (
            <p className="scouts-opaque">
              {detail.error
                ? "There is nothing to read in this bundle. The diagnostic above is all Mission Control could recover; the files are still on disk and can be deleted from here."
                : "This archive has no readable primary report. Any missing evidence is listed above."}
            </p>
          )}
        </div>
      </section>

      <aside className="scouts-spine" aria-label="Evidence">
        <h2 className="scouts-spine-head">
          Evidence
          <span className="mono scouts-spine-count">
            {artifacts.length} file{artifacts.length === 1 ? "" : "s"}
          </span>
        </h2>
        <ul className="scouts-stops">
          {artifacts.map((artifact) => (
            <li
              key={artifact.id}
              className={`scouts-stop${artifact.id === activeId ? " is-selected" : ""}`}
            >
              <Tooltip label={`Read ${artifact.archivePath} (${ROLE_WORD[artifact.role]})`}>
              <button
                type="button"
                className="scouts-stop-open"
                aria-current={artifact.id === activeId ? "true" : undefined}
                onClick={() => setSelectedArtifactId(artifact.id)}
              >
                <span className="scouts-stop-node" aria-hidden />
                <span className="scouts-stop-name mono">{artifact.archivePath}</span>
                <span className="scouts-stop-role">{ROLE_WORD[artifact.role]}</span>
                <span className="scouts-stop-meta mono">
                  {artifact.mediaType} · {formatBytes(artifact.bytes)}
                </span>
                {artifact.originalPath ? (
                  <span className="scouts-stop-origin mono">from {artifact.originalPath}</span>
                ) : null}
                <span className="scouts-stop-digest mono">{artifact.sha256.slice(0, 19)}…</span>
              </button>
              </Tooltip>
              {artifact.id === activeId ? (
                <div className="scouts-stop-actions">
                  <Tooltip label={`Save ${artifact.archivePath} out of the archive`}>
                    <a
                      className="btn btn-ghost"
                      href={`/api/archives/${encodeURIComponent(detail.key)}/artifacts/${
                        encodeURIComponent(artifact.id)
                      }`}
                      download
                    >
                      Download
                    </a>
                  </Tooltip>
                  <OpenInMenu
                    disabled={false}
                    busy={opening}
                    onChoose={(target) => { void openArtifact(target); }}
                  />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
        {openError ? <p className="scouts-open-error" role="alert">{openError}</p> : null}

        <div className="scouts-bundle">
          <h3 className="scouts-eyebrow">Bundle</h3>
          <p className="scouts-bundle-path mono">{detail.bundlePath}</p>
          <Tooltip label="Copy this bundle's absolute directory to the clipboard">
            <button
              className="btn"
              type="button"
              onClick={() => { void copyBundle.copy(() => detail.bundlePath); }}
            >
              {copyBundle.copied ? COPY_FEEDBACK_LABEL : "Copy path"}
            </button>
          </Tooltip>
          {libraryPath ? (
            <p className="scouts-library mono">Library: {libraryPath}</p>
          ) : null}
        </div>
      </aside>
    </>
  );
}
