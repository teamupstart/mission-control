import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { fetchSessionFile } from "../lib/api.ts";
import {
  artifactKind,
  classifyArtifactPreview,
  readArtifactExpanded,
  writeArtifactExpanded,
  type ArtifactPreviewResult,
  type ConversationArtifact,
} from "../lib/conversationArtifacts.ts";
import { formatBytes } from "../lib/format.ts";
import {
  HTML_PREVIEW_LINK_MESSAGE,
  HTML_PREVIEW_SANDBOX,
  htmlPreviewSource,
  inlinePreviewStyles,
} from "../lib/htmlPreview.ts";
import { checkoutPathHref } from "@shared/checkout-links.ts";
import { checkoutFragmentPath, workspaceAssetPath } from "../lib/workspaceLinks.ts";
import type { WorkspaceLinkHandler } from "./Markdown.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * `source` is what the body renders from, and the only bytes the card retains: the page text
 * with its checkout stylesheets inlined, or an image's self-contained data URL. Both are
 * released together when the card leaves eligibility.
 */
type PreviewState =
  | { status: "idle" | "loading"; result: null; source: null }
  | { status: "settled"; result: ArtifactPreviewResult; source: string | null };

const IDLE_PREVIEW: PreviewState = { status: "idle", result: null, source: null };

const UNDECODABLE_IMAGE: Extract<ArtifactPreviewResult, { kind: "refusal" }> = {
  kind: "refusal",
  title: "Image could not be displayed.",
  explanation: "The browser could not decode this file as an image. Open it in Files to inspect its details.",
  size: null,
};

export interface ConversationArtifactsProps {
  sessionId: string;
  artifacts: readonly ConversationArtifact[];
  onOpenFile?: WorkspaceLinkHandler;
  onCommentInFiles?: (path: string) => void;
  /**
   * Open this artifact in the Files pane, and nothing more.
   *
   * The sibling of `onCommentInFiles` rather than a variant of it: both land on the same
   * file in the same Preview, and the ONLY difference is whether comment mode is armed on
   * arrival. Splitting them is the point - reading a report and annotating one are separate
   * intentions, and the card used to offer just the second, so "let me see this properly"
   * meant arming an editor affordance nobody asked for and then dismissing it.
   */
  onViewInFiles?: (path: string) => void;
}

export function ConversationArtifacts({
  sessionId,
  artifacts,
  onOpenFile,
  onCommentInFiles,
  onViewInFiles,
}: ConversationArtifactsProps): React.JSX.Element | null {
  if (artifacts.length === 0) return null;
  return (
    <div className="turn-artifacts">
      {artifacts.map((artifact) => (
        <ArtifactCard
          key={artifact.path}
          sessionId={sessionId}
          path={artifact.path}
          onOpenFile={onOpenFile}
          onCommentInFiles={onCommentInFiles}
          onViewInFiles={onViewInFiles}
        />
      ))}
    </div>
  );
}

function ArtifactCard({
  sessionId,
  path,
  onOpenFile,
  onCommentInFiles,
  onViewInFiles,
}: {
  sessionId: string;
  path: string;
  onOpenFile?: WorkspaceLinkHandler;
  onCommentInFiles?: (path: string) => void;
  onViewInFiles?: (path: string) => void;
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(() => readArtifactExpanded(sessionId, path));
  const [near, setNear] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [preview, setPreview] = useState<PreviewState>(IDLE_PREVIEW);
  const [imageFailed, setImageFailed] = useState(false);
  const cardRef = useRef<HTMLElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const reactId = useId().replaceAll(":", "");
  const bodyId = `artifact-body-${reactId}`;
  const eligible = expanded && near;
  const kind = artifactKind(path) ?? "html";

  const slash = path.lastIndexOf("/");
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const directory = slash >= 0 ? path.slice(0, slash + 1) : "";
  const resultSize = preview.status === "settled"
    ? preview.result.kind === "ready"
      ? preview.result.document.size
      : preview.result.size
    : null;

  useEffect(() => {
    const card = cardRef.current;
    if (!card || typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const root = card.closest<HTMLElement>(".transcript-log");
    const observer = new IntersectionObserver(
      ([entry]) => setNear(entry?.isIntersecting === true),
      { root, rootMargin: "600px 0px" },
    );
    observer.observe(card);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!eligible) {
      setPreview(IDLE_PREVIEW);
      return;
    }

    let live = true;
    const abort = new AbortController();
    setPreview({ status: "loading", result: null, source: null });
    setImageFailed(false);
    void (async () => {
      try {
        const response = await fetchSessionFile(sessionId, path, abort.signal);
        if (!live || abort.signal.aborted) return;
        const result = classifyArtifactPreview(response);
        if (result.kind === "refusal") {
          setPreview({ status: "settled", result, source: null });
          return;
        }
        // An image is already self-contained: the reader returned its exact bytes as a data
        // URL, so there is no stylesheet to inline and no frame to arm.
        if (result.document.kind === "image") {
          setPreview({ status: "settled", result, source: result.document.image?.dataUrl ?? null });
          return;
        }
        const previewText = await inlinePreviewStyles(
          result.document.text ?? "",
          path,
          async (assetPath) => {
            const asset = await fetchSessionFile(sessionId, assetPath, abort.signal);
            return asset.ok ? asset.file.text : null;
          },
          abort.signal,
        );
        if (!live || abort.signal.aborted) return;
        setPreview({ status: "settled", result, source: previewText });
      } catch {
        if (!live || abort.signal.aborted) return;
        setPreview({
          status: "settled",
          result: classifyArtifactPreview({ ok: false, error: "Preview read failed" }),
          source: null,
        });
      }
    })();
    return () => {
      live = false;
      abort.abort();
    };
  }, [eligible, path, refreshNonce, sessionId]);

  useEffect(() => {
    if (!eligible || !onOpenFile || kind !== "html") return;
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: unknown; href?: unknown } | null;
      if (data?.type !== HTML_PREVIEW_LINK_MESSAGE || typeof data.href !== "string") return;
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      // A `#checkout:` link names a checkout path outright; anything else is relative to the page.
      const target = checkoutFragmentPath(data.href)?.path ?? workspaceAssetPath(data.href, path);
      if (!target) return;
      // `onOpenFile` reads an href, so the decoded path goes back as one: `docs/a#b.html` would
      // otherwise lose its `#b.html` to the fragment parser and open `docs/a`.
      const href = checkoutPathHref(target);
      void Promise.resolve(onOpenFile(href, true)).then((exists) => {
        if (exists) void onOpenFile(href, false);
      });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [eligible, kind, onOpenFile, path]);

  const toggle = useCallback(() => {
    setExpanded((current) => {
      const next = !current;
      writeArtifactExpanded(sessionId, path, next);
      return next;
    });
  }, [path, sessionId]);

  const ready = preview.status === "settled" && preview.result.kind === "ready";
  const refusal = imageFailed
    ? UNDECODABLE_IMAGE
    : preview.status === "settled" && preview.result.kind === "refusal"
      ? preview.result
      : null;
  const retained = eligible && ready ? preview.source : null;
  const source = kind === "html" && retained !== null ? htmlPreviewSource(retained) : undefined;
  const label = `Preview of ${path}`;

  return (
    <section
      ref={cardRef}
      className={`artifact-card${expanded ? " is-open" : ""}`}
      aria-label={label}
      data-preview-source={preview.source === null ? "released" : "loaded"}
    >
      <header className="artifact-head">
        <Tooltip label={`${expanded ? "Collapse" : "Expand"} preview of ${path}`}>
          <button
            type="button"
            className="artifact-disclose"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={toggle}
          >
            <span className="artifact-caret" aria-hidden="true" />
            <span className="artifact-name">{name}</span>
            {directory && <span className="artifact-dir">{directory}</span>}
          </button>
        </Tooltip>
        <span className="artifact-size">
          {resultSize === null ? "Size unavailable" : formatBytes(resultSize)}
        </span>
        <Tooltip label="Re-read this artifact from the checkout">
          <button
            type="button"
            className="artifact-act"
            aria-label={`Refresh preview of ${path}`}
            onClick={() => setRefreshNonce((nonce) => nonce + 1)}
          >
            Refresh
          </button>
        </Tooltip>
        {/* Two ways out of this card, because they were one and that conflated two asks.
            "Comment in Files" was the only way to reach the full-size rendering, so an
            operator who just wanted to READ the report they were being shown in a 420px
            frame had to enter comment mode to get there and then leave it again.

            The labels are the bare verbs; the accessible names carry the path, so a turn
            presenting three artifacts has three distinguishable pairs rather than six
            controls all called "View". */}
        {/* Files offers no comment mode on an image - it has no lines to anchor to - so an
            image card hands off only by View rather than arming a control that is off. */}
        {onCommentInFiles && kind === "html" && (
          <Tooltip label="Open this rendered file in Files and start a comment">
            <button
              type="button"
              className="artifact-act is-primary"
              aria-label={`Comment on ${path} in Files`}
              onClick={() => onCommentInFiles(path)}
            >
              Comment
            </button>
          </Tooltip>
        )}
        {onViewInFiles && (
          <Tooltip label="Open this rendered file in the Files pane">
            <button
              type="button"
              className="artifact-act"
              aria-label={`View ${path} in Files`}
              onClick={() => onViewInFiles(path)}
            >
              View
            </button>
          </Tooltip>
        )}
      </header>
      <div
        id={bodyId}
        className={`artifact-body${refusal ? " artifact-refusal" : ""}`}
        hidden={!expanded}
      >
        {refusal ? (
          <>
            <p><strong>{refusal.title}</strong></p>
            <p>{refusal.explanation}</p>
          </>
        ) : (
          <>
            {kind === "image" ? (
              retained !== null && (
                <img
                  className="artifact-image"
                  src={retained}
                  alt={path}
                  onError={() => setImageFailed(true)}
                />
              )
            ) : (
              <iframe
                ref={frameRef}
                className="artifact-preview"
                title={label}
                sandbox={HTML_PREVIEW_SANDBOX}
                srcDoc={source}
              />
            )}
            {preview.status !== "settled" && (
              <p className="artifact-loading">
                {eligible ? "Loading preview…" : "Preview loads as it approaches the conversation."}
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
