import { useEffect, useState } from "react";
import type { UiPluginFolderReply } from "@shared/ui-plugins.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { api } from "../lib/api.ts";
import { approveWithClick, pluginApprovalBlocked } from "./approval.ts";

/** How often an open window asks whether the folder of a plugin it shows has changed. */
const LOOK_EVERY_MS = 3_000;

/**
 * "Files changed. Load changes", for a plugin that came from a folder on this Mac. Shown with the
 * plugin's screens and in its Settings row while its folder differs from the approved copy. Draws
 * nothing otherwise.
 */
export function PluginFolderNotice(props: {
  pluginId: string;
  /** The approved copy, so an approval anywhere is noticed at once. */
  fingerprint: string;
}): React.JSX.Element {
  // Keyed, so what was found or went wrong for one approved copy is never said of another.
  return <FolderNotice key={`${props.pluginId} ${props.fingerprint}`} pluginId={props.pluginId} />;
}

function FolderNotice({ pluginId }: { pluginId: string }): React.JSX.Element | null {
  const [folder, setFolder] = useState<UiPluginFolderReply | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async (): Promise<void> => {
      if (!document.hidden) {
        const reply = await api.uiPluginFolder(pluginId);
        if (over) return;
        setFolder(reply.ok && reply.state ? reply as UiPluginFolderReply : null);
        // A failed load was about an edit that is gone once the folder is back to the approved copy.
        if (reply.ok && reply.state === "same") setFailed(null);
      }
      timer = setTimeout(() => void look(), LOOK_EVERY_MS);
    };
    void look();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [pluginId]);

  const load = async (next: string, channel: UiPluginFolderReply["approval"]): Promise<void> => {
    setLoading(true);
    const reply = await approveWithClick(pluginId, next, channel, api.loadUiPluginChanges);
    setLoading(false);
    setFailed(reply.ok ? null : reply.error ?? "The changes could not be loaded.");
    // The new copy arrives on the event stream. Until then there is nothing left to load.
    if (reply.ok) setFolder(null);
  };

  if (!folder || folder.state === "same") return null;
  const blocked = pluginApprovalBlocked(folder.approval);
  return (
    <section className="plugin-folder-notice" aria-label="Files changed">
      <span role="status">
        {folder.state === "broken" ? `Files changed, and cannot be loaded yet. ${folder.problems.join(" ")}`
          : blocked ? `Files changed. ${blocked}` : "Files changed."}
      </span>
      {folder.state === "changed" && !blocked && (
        <Tooltip label="Approve exactly these files and load them">
          <button type="button" className="btn btn-primary" disabled={loading} onClick={() => void load(folder.fingerprint, folder.approval)}>
            {loading ? "Loading…" : "Load changes"}
          </button>
        </Tooltip>
      )}
      {failed && folder.state === "changed" && <span className="settings-error" role="alert">{failed}</span>}
    </section>
  );
}
