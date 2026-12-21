import { INBOX_SCOUT_REPORTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import type { ArchiveDetail } from "@shared/archives.ts";
import { ScoutArtifactPreview } from "./scouts/ScoutArtifactPreview.tsx";
import { useAuthorSubject } from "../lib/inbox-subject.ts";
import { InboxSubjectName } from "./InboxHead.tsx";
import { useEffect, useRef, useState } from "react";
import type { ReportItem } from "@shared/reports.ts";
import { api } from "../lib/api.ts";
import { HTML_PREVIEW_LINK_MESSAGE, HTML_PREVIEW_SANDBOX, htmlPreviewSource } from "../lib/htmlPreview.ts";
import { Markdown } from "./Markdown.tsx";
import { OVERLAY_IDS, Overlay } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** What the reader has read so far. */
type Loaded = { state: "loading" } | { state: "ready"; text: string } | { state: "failed"; error: string };

/**
 * An agent report's attached document, read from the copy Mission Control stored
 * when the report was posted (`GET /api/reports/:id/document`), so it opens after the session's
 * worktree is gone.
 *
 * An HTML document is drawn in the dashboard's one sandboxed preview frame (`htmlPreview.ts`),
 * which runs none of the document's scripts and reaches nothing; a link it holds opens in the
 * browser only when it is an ordinary web address. A Markdown document goes through the
 * dashboard's Markdown renderer. Reading a document never marks its report read.
 */
export function ReportDocumentReader({
  report,
  onClose,
  archivesRevision,
}: {
  report: ReportItem;
  onClose: () => void;
  archivesRevision?: number;
}): React.JSX.Element {
  // Named as the inbox names the report it opened from: the call sign chip, then the session name.
  const subject = useAuthorSubject(report);
  const expanded = useFeatureFlag(INBOX_SCOUT_REPORTS_FLAG_ID);
  const document = report.document;
  const name = document?.name ?? "Scout report";
  return (
    <Overlay
      id={OVERLAY_IDS.reportDocument}
      onClose={onClose}
      className={`modal report-document-reader${expanded ? " is-expanded" : ""}`}
      role="dialog"
      ariaModal
      ariaLabel={`Report document: ${report.title}`}
    >
      <header className="modal-head">
        <div className="report-document-title">
          <strong>{report.title}</strong>
          <span className="report-document-from">
            <InboxSubjectName subject={subject} />
          </span>
          <span className="dim"> · {name}</span>
        </div>
        <Tooltip label="Close the document. The report stays where it is">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>
        </Tooltip>
      </header>
      <div className="modal-body report-document-body">
        <p className="inbox-line dim">
          {document ? "The copy Mission Control stored when this report was posted." : "Archived scout report."} Reading it does not mark the report read.
        </p>
        <ReportDocumentPreview report={report} archivesRevision={archivesRevision} />
      </div>
    </Overlay>
  );
}

/** A submitted scout has a library key and no second document in the reports store. */
export function ReportDocumentPreview({ report, archivesRevision }: {
  report: ReportItem;
  archivesRevision?: number;
}): React.JSX.Element {
  if (report.document) return <StoredDocument key={report.id} report={report} />;
  const key = report.publishedArchiveKey;
  return key
    ? <ArchivedScout key={key} archiveKey={key} revision={archivesRevision} />
    : <p role="alert">The archive is no longer available.</p>;
}

function ArchivedScout({ archiveKey, revision }: { archiveKey: string; revision?: number }): React.JSX.Element {
  const [detail, setDetail] = useState<ArchiveDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<string | null>(null);
  // Publication can beat the disposable archive index. Its archive_changed event retries the read.
  useEffect(() => {
    const controller = new AbortController();
    void api.archiveDetail(archiveKey, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setDetail(result.ok ? result.value : null);
      setError(result.ok ? result.value.error : result.error);
    });
    return () => controller.abort();
  }, [archiveKey, revision]);

  if (error) return <p role="alert" className="inbox-error">{error}</p>;
  if (!detail) return <p role="status">Loading scout report…</p>;
  const active = detail.artifacts.find((item) => item.id === selection)
    ?? detail.artifacts.find((item) => item.id === detail.primaryArtifactId);
  if (!active) return <p role="alert">This scout has no readable report.</p>;
  return (
    <div className="report-scout">
      {detail.artifacts.length > 1 && (
        <label className="report-scout-files">
          Report and evidence
          <Tooltip label="Choose the report or a captured evidence file to preview">
            <select value={active.id} onChange={(event) => setSelection(event.target.value)}>
              {detail.artifacts.map((item) => (
                <option key={item.id} value={item.id}>{item.archivePath}</option>
              ))}
            </select>
          </Tooltip>
        </label>
      )}
      <ScoutArtifactPreview key={active.id} detail={detail} active={active} onSelect={setSelection} />
    </div>
  );
}

function StoredDocument({ report }: { report: ReportItem }): React.JSX.Element {
  const name = report.document!.name;
  const preview = useFeatureFlag(INBOX_SCOUT_REPORTS_FLAG_ID);
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoaded({ state: "loading" });
    void fetch(api.reportDocumentUrl(report.id), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          const body = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `The document could not be read (HTTP ${response.status}).`);
        }
        const text = await response.text();
        if (!controller.signal.aborted) setLoaded({ state: "ready", text });
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setLoaded({ state: "failed", error: error.message });
      });
    return () => controller.abort();
  }, [report.id]);

  // The preview frame claims every navigation and posts it here. Only a web address leaves, in a
  // new browser tab; a relative link has nothing stored beside the document to open.
  useEffect(() => {
    const follow = (event: MessageEvent): void => {
      if (event.source !== frame.current?.contentWindow) return;
      const data = event.data as { type?: string; href?: string } | null;
      if (data?.type !== HTML_PREVIEW_LINK_MESSAGE || typeof data.href !== "string") return;
      if (/^https?:\/\//i.test(data.href)) window.open(data.href, "_blank", "noopener,noreferrer");
    };
    window.addEventListener("message", follow);
    return () => window.removeEventListener("message", follow);
  }, []);

  return (
    <>
      {loaded.state === "loading" && <p className="inbox-line dim" role="status">Loading {name}…</p>}
      {loaded.state === "failed" && <p className="inbox-line inbox-error" role="alert">{loaded.error}</p>}
      {loaded.state === "ready" && (report.document?.kind === "html" ? (
        <iframe
          ref={frame}
          className="report-document-frame"
          title={`Report document: ${name}`}
          sandbox={HTML_PREVIEW_SANDBOX}
          srcDoc={htmlPreviewSource(loaded.text)}
        />
      ) : (
        <article className="markdown report-document-markdown">
          <Markdown copyButton textOnly={preview}>{loaded.text}</Markdown>
        </article>
      ))}
    </>
  );
}
