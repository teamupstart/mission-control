import { useEffect, useState } from "react";
import type { SessionFileDocument } from "@shared/types.ts";
import { fetchSessionFile } from "../lib/api.ts";
import { mayNameCheckoutFile } from "../lib/workspaceLinks.ts";
import { HTML_PREVIEW_SANDBOX, htmlPreviewSource, inlinePreviewStyles } from "../lib/htmlPreview.ts";
import { Markdown } from "./Markdown.tsx";

/** A rendered Markdown document whose links the reader follows itself when they are ours. */
export function LinkedArticle({ onLink, children }: { onLink: (href: string) => boolean; children: React.ReactNode }): React.JSX.Element {
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- Delegated link handling: Enter on a link fires the same click, and the document keeps its article role.
    <article className="markdown" onClick={(event) => {
      const href = (event.target as Element).closest("a")?.getAttribute("href");
      if (href == null) return;
      // A missing file must never replace the dashboard and its unfinished answer.
      if (!href || onLink(href) || mayNameCheckoutFile(href)) event.preventDefault();
    }}>{children}</article>
  );
}

/** Read-only checkout content shared by the inbox and managed plan reader. */
type CheckoutPreview =
  | { state: "loading" }
  | { state: "failed"; error: string }
  | { state: "ready"; file: SessionFileDocument; source: string | null };

function revealLine(node: HTMLElement | null): void {
  node?.scrollIntoView({ block: "center" });
}

interface CheckoutDocumentProps {
  session: string;
  path: string;
  frame: React.RefObject<HTMLIFrameElement | null>;
  onLink: (href: string) => boolean;
  onFrameLoad?: () => void;
  line?: number | null;
}

/** A new checkout or path must discard the previous result before the next read starts. */
export function CheckoutDocument(props: CheckoutDocumentProps): React.JSX.Element {
  return <CheckoutDocumentContent key={JSON.stringify([props.session, props.path])} {...props} />;
}

function CheckoutDocumentContent({ session, path, frame, onLink, onFrameLoad, line }: CheckoutDocumentProps): React.JSX.Element {
  const [preview, setPreview] = useState<CheckoutPreview>({ state: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    const fail = (message = "This file cannot be previewed here.") => setPreview({ state: "failed", error: message });
    void fetchSessionFile(session, path, controller.signal).then(async (result) => {
      if (controller.signal.aborted) return;
      if (!result.ok) return fail(result.error);
      const { file } = result;
      if (typeof file?.error === "string" && file.error) return fail(file.error);
      if (typeof file?.text !== "string" && !file?.image?.dataUrl) return fail();
      const source = file.kind === "html" && typeof file.text === "string"
        ? await inlinePreviewStyles(file.text, path, async (asset) => {
            const read = await fetchSessionFile(session, asset, controller.signal);
            return read.ok && typeof read.file?.text === "string" ? read.file.text : null;
          }, controller.signal)
        : null;
      if (!controller.signal.aborted) setPreview({ state: "ready", file, source });
    }).catch(() => { if (!controller.signal.aborted) fail(); });
    return () => controller.abort();
  }, [path, session]);
  return <>
    {preview.state === "loading" && <p role="status">Loading {path}…</p>}
    {preview.state === "failed" && <p role="alert">{preview.error}</p>}
    {preview.state === "ready" && (preview.file.image ? <img src={preview.file.image.dataUrl} alt={path} />
      : !line && preview.source !== null ? <iframe className="html-preview" ref={frame} onLoad={onFrameLoad} title={`Checkout preview: ${path}`} sandbox={HTML_PREVIEW_SANDBOX} srcDoc={htmlPreviewSource(preview.source)} />
      : !line && preview.file.kind === "markdown" ? <LinkedArticle onLink={onLink}><Markdown>{preview.file.text ?? ""}</Markdown></LinkedArticle>
      : <pre>{line ? preview.file.text?.split("\n").map((text, index) => index + 1 === line
          ? <mark key={index} ref={revealLine}>{text}{"\n"}</mark>
          : text + "\n") : preview.file.text}</pre>)}
  </>;
}
