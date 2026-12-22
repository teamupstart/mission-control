import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { ArchiveArtifactView, ArchiveDetail } from "@shared/archives.ts";
import { api } from "../../lib/api.ts";
import { formatBytes } from "../../lib/format.ts";
import { HTML_PREVIEW_LINK_MESSAGE, HTML_PREVIEW_SANDBOX, htmlPreviewSource } from "../../lib/htmlPreview.ts";
import { Markdown } from "../Markdown.tsx";

/** The largest artifact this pane will render inline rather than offer as a download. */
const MAX_INLINE_PREVIEW_BYTES = 2 * 1024 * 1024;

/**
 * The media type WITHOUT its parameters.
 *
 * A manifest records `text/html; charset=utf-8`, not `text/html`, so every equality test
 * against a bare type silently fails and the primary report renders as its own source in a
 * `<pre>` instead of in the sandbox. Caught by opening a real archive; no type says this,
 * because both spellings are a `string`.
 */
function mediaEssence(mediaType: string): string {
  return mediaType.split(";")[0]!.trim().toLowerCase();
}

function isTextual(mediaType: string): boolean {
  const essence = mediaEssence(mediaType);
  return (
    essence.startsWith("text/") ||
    essence === "application/json" ||
    essence === "application/xml"
  );
}

function isMarkdown(mediaType: string, archivePath: string): boolean {
  return mediaEssence(mediaType) === "text/markdown"
    || archivePath.endsWith(".md");
}

/** What an artifact's bytes turned into, once fetched. */
type Loaded =
  | { kind: "html"; text: string }
  | { kind: "markdown"; text: string }
  | { kind: "text"; text: string }
  | { kind: "image"; url: string }
  | { kind: "opaque" }
  | { kind: "error"; error: string }
  | { kind: "loading" };

/** Resolve only relative links to captured ids. Never hand an unclaimed path to the browser. */
export function companionId(detail: ArchiveDetail, from: ArchiveArtifactView, href: string): string | undefined {
  if (!href || /^[\s/#?]|^[a-z][a-z0-9+.-]*:|\\/i.test(href)) return;
  try {
    const base = from.archivePath.split("/").map(encodeURIComponent).join("/");
    const url = new URL(href, `mission:/${base}`);
    const path = decodeURIComponent(url.pathname.slice(1));
    return detail.artifacts.find((artifact) => artifact.archivePath === path)?.id;
  } catch {
    return;
  }
}

/** The archive and Inbox readers share the byte cap, sandbox and captured-link policy. */
export function ScoutArtifactPreview({ detail, active, onSelect }: {
  detail: ArchiveDetail;
  active: ArchiveArtifactView;
  onSelect: (id: string) => void;
}): React.JSX.Element {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const frame = useRef<HTMLIFrameElement>(null);
  const { key } = detail;
  const { id, bytes, mediaType, archivePath } = active;

  // A refreshed manifest can describe the same file after a transient read failure.
  // Retry only on a refresh so a persistent error cannot loop or reset a healthy reader.
  const [attempt, setAttempt] = useState(0);
  const retryFailedRead = useEffectEvent(() => {
    if (loaded.kind === "error") setAttempt((previous) => previous + 1);
  });
  useEffect(() => {
    retryFailedRead();
  }, [detail]);

  useEffect(() => {
    const isImage = mediaEssence(mediaType).startsWith("image/");
    if ((!isImage && !isTextual(mediaType)) || bytes > MAX_INLINE_PREVIEW_BYTES) {
      setLoaded({ kind: "opaque" });
      return;
    }
    const controller = new AbortController();
    let url: string | undefined;
    setLoaded({ kind: "loading" });
    void api.archiveArtifact(key, id, controller.signal).then(async (result) => {
      if (controller.signal.aborted) return;
      if (!result.ok) {
        setLoaded({ kind: "error", error: result.error });
        return;
      }
      if (isImage) {
        url = URL.createObjectURL(result.value.blob);
        setLoaded({ kind: "image", url });
        return;
      }
      const text = await result.value.blob.text();
      if (controller.signal.aborted) return;
      if (mediaEssence(mediaType) === "text/html") setLoaded({ kind: "html", text });
      else if (isMarkdown(mediaType, archivePath)) setLoaded({ kind: "markdown", text });
      else setLoaded({ kind: "text", text });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [key, id, bytes, mediaType, archivePath, attempt]);

  const artifactLink = useCallback((href: string) => {
    const match = companionId(detail, active, href);
    return match ? () => onSelect(match) : undefined;
  }, [detail, active, onSelect]);

  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = event.data as { type?: string; href?: string } | null;
      if (data?.type !== HTML_PREVIEW_LINK_MESSAGE || typeof data.href !== "string") return;
      artifactLink(data.href)?.();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [artifactLink]);

  return (
    <>
      {loaded.kind === "loading" ? (
        <p className="scouts-loading" role="status">Loading…</p>
      ) : loaded.kind === "error" ? (
        <p className="scouts-doc-error" role="alert">{loaded.error}</p>
      ) : loaded.kind === "html" ? (
        <iframe
          ref={frame}
          className="scouts-preview"
          title={`Report ${active.archivePath}`}
          sandbox={HTML_PREVIEW_SANDBOX}
          srcDoc={htmlPreviewSource(loaded.text)}
        />
      ) : loaded.kind === "markdown" ? (
        <div className="scouts-markdown">
          <Markdown textOnly artifactLink={artifactLink}>{loaded.text}</Markdown>
        </div>
      ) : loaded.kind === "image" ? (
        <img className="scouts-image" src={loaded.url} alt={active.archivePath} />
      ) : loaded.kind === "text" ? (
        <pre className="scouts-text">{loaded.text}</pre>
      ) : (
        <p className="scouts-opaque">
          {active.bytes > MAX_INLINE_PREVIEW_BYTES
            ? `This file is ${formatBytes(active.bytes)}, too large to preview here.`
            : `Mission Control does not preview ${active.mediaType} files.`}
          {" "}Download it or open it in another application.
        </p>
      )}
    </>
  );
}
