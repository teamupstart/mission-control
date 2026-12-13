import { useEffect, useRef } from "react";
import { HTML_PREVIEW_KEYBOARD_MESSAGE, HTML_PREVIEW_LINK_MESSAGE } from "../lib/htmlPreview.ts";
import { checkoutLinkTarget, workspaceAssetPath } from "../lib/workspaceLinks.ts";
import { CheckoutDocument } from "./CheckoutDocument.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

export interface InboxFile {
  sessionId: string;
  path: string;
  line?: number | null;
}

export function InboxFilePreview({ file, paths, onChange }: {
  file: InboxFile;
  paths?: ReadonlySet<string>;
  onChange: (next: InboxFile | null) => void;
}): React.JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null);
  const { sessionId, path, line } = file;
  function follow(href: string): boolean {
    if (!paths) return false;
    const relative = workspaceAssetPath(href, path);
    const target = relative && paths.has(relative) ? { path: relative } : checkoutLinkTarget(href, paths);
    if (!target) return false;
    onChange({ sessionId, ...target });
    return true;
  }
  useEffect(() => {
    function receive(event: MessageEvent): void {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = event.data;
      if (data?.type === HTML_PREVIEW_KEYBOARD_MESSAGE && data.action === "exit") onChange(null);
      if (data?.type === HTML_PREVIEW_LINK_MESSAGE && typeof data.href === "string") follow(data.href);
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  });
  return (
    <Overlay id={OVERLAY_IDS.inboxFile} className="modal inbox-file-preview" role="dialog"
      ariaLabel="Inbox file preview" ariaModal onClose={() => onChange(null)}>
      <header className="modal-head">
        <strong dir="auto">{path}{line ? `:${line}` : ""}</strong>
        <Tooltip label="Close this preview and continue your answer">
          <button className="btn" onClick={() => onChange(null)}>Back to inbox <kbd className="kb-hint">esc</kbd></button>
        </Tooltip>
      </header>
      <div className="modal-body">
        <CheckoutDocument session={sessionId} path={path} line={line} frame={frame} onLink={follow}
          onFrameLoad={() => frame.current?.contentWindow?.postMessage({ type: HTML_PREVIEW_KEYBOARD_MESSAGE, enabled: true }, "*")} />
      </div>
    </Overlay>
  );
}
