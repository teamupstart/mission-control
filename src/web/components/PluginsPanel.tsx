import { useCallback, useEffect, useRef, useState } from "react";
import {
  UI_PLUGIN_FILES_CHANGED, isExactCommit, isPluginLink, pluginSourceLabel,
  type UiPluginApprovalChannel, type UiPluginGitSource, type UiPluginVersionView, type UiPluginView,
} from "@shared/ui-plugins.ts";
import { api } from "../lib/api.ts";
import { relativeTime } from "../lib/format.ts";
import { PluginFolderNotice } from "../ui-plugins/PluginFolderNotice.tsx";
import { approveWithClick, pluginApprovalBlocked } from "../ui-plugins/approval.ts";
import { retryPluginBackground, usePluginBackgroundStopped } from "../ui-plugins/background.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { PluginActivity } from "./PluginActivity.tsx";
import { SetupStatusPill } from "./SetupParts.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Settings > Plugins, shown only while the `plugins` preview is on.
 *
 * Adding a plugin copies it from its folder or Git repository and runs nothing. Approving names one exact copy, and only a
 * real click in the desktop app can do it: the button arms that click for this plugin and
 * fingerprint before the request leaves, and the daemon asks the app whether it did.
 */

const titled = (version: UiPluginVersionView | null, fallback: string): string => {
  const name = version?.manifest?.displayName ?? fallback;
  return version?.manifest?.version ? `${name} ${version.manifest.version}` : name;
};

/** Where one copy came from, down to the commit when it was read from Git. */
const cameFrom = (plugin: UiPluginView, version: UiPluginVersionView | null): string =>
  `${pluginSourceLabel(plugin.source)}${version?.commit ? `, commit ${version.commit.slice(0, 7)}` : ""}`;

const focusTitle = (heading: HTMLElement | null): void => heading?.focus({ preventScroll: true });

/** What the operator reads before approving. It stays on the copy it opened with. */
export function PluginApprovalWindow({
  plugin, version, stale, unavailable, ready, readError, busy, error, onApprove, onReread, onRetry, onClose,
}: {
  plugin: UiPluginView;
  version: UiPluginVersionView;
  /** The copy shown is no longer the one waiting, so it cannot be approved. */
  stale: boolean;
  /** Why this window cannot approve at all, as a browser tab cannot. */
  unavailable: string | null;
  /** The daemon has said how it takes an approval. */
  ready: boolean;
  /** Why the daemon has not said, when asking it failed. */
  readError: string | null;
  busy: boolean;
  error: string | null;
  onApprove: () => void;
  onReread: () => void;
  onRetry: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const title = `Approve ${titled(version, plugin.name)}?`;
  const blocked = unavailable ?? readError;
  return (
    <Overlay id={OVERLAY_IDS.pluginApproval} className="modal plugin-approval" role="dialog" ariaLabel={title} ariaModal onClose={onClose}>
      <header className="modal-head">
        {/* Reading starts here. On a button, its tooltip would cover the notes above it. */}
        <h2 key={version.fingerprint} ref={focusTitle} tabIndex={-1}>{title}</h2>
      </header>
      <div className="modal-body">
        <p>
          This plugin acts with your authority in Mission Control. It can message and start agents, answer
          questions and read every conversation, including in the background without asking you. Agents can run
          commands on this Mac. Approve it only if you trust who wrote it.
        </p>
        <ul className="plugin-approval-facts">
          <li><strong>From:</strong> {cameFrom(plugin, version)}</li>
          <li><strong>Adds:</strong> {version.adds.length > 0 ? version.adds.join(", ") : "nothing this version can use"}</li>
          <li><strong>Access:</strong> {version.manifest?.access ?? "unknown"}</li>
        </ul>
        {plugin.current && <p>It replaces {titled(plugin.current, plugin.name)}, which stays approved until you approve this one.</p>}
        {!stale && plugin.changes && (
          <section className="plugin-changes" aria-label="Changed files">
            <h4>{changesTitle(plugin.changes)}</h4>
            <ChangedFiles changes={plugin.changes} />
          </section>
        )}
        <PluginNotes notes={version.notes} />
        {stale && (
          <p className="settings-warn" role="alert">
            This plugin changed since you opened this window.{" "}
            <Tooltip label="Show the version that is waiting now">
              <button type="button" className="settings-link" onClick={onReread}>Read the new version</button>
            </Tooltip>
          </p>
        )}
        {error && <p className="settings-error" role="alert">{error}</p>}
      </div>
      <footer className="modal-foot plugin-approval-foot">
        {blocked && <p className="plugin-approval-blocked">{blocked}</p>}
        <Tooltip label="Close without approving. The plugin stays in this list">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Not now</button>
        </Tooltip>
        {blocked && blocked === readError && <RetryRead onRetry={onRetry} />}
        {!blocked && (
          <Tooltip label="Approve exactly these files">
            <button type="button" className="btn btn-primary" disabled={busy || stale || !ready} onClick={onApprove}>
              {busy ? "Approving…" : "Approve"}
            </button>
          </Tooltip>
        )}
      </footer>
    </Overlay>
  );
}

function RetryRead({ onRetry }: { onRetry: () => void }): React.JSX.Element {
  return (
    <Tooltip label="Ask Mission Control again">
      <button type="button" className="btn" onClick={onRetry}>Try again</button>
    </Tooltip>
  );
}

function PluginNotes({ notes }: { notes: readonly string[] }): React.JSX.Element | null {
  if (notes.length === 0) return null;
  return (
    <section className="plugin-notes" aria-label="Notes">
      <h4>Notes</h4>
      <ul>{notes.map((note) => <li key={note}>{note}</li>)}</ul>
    </section>
  );
}

type Changes = NonNullable<UiPluginView["changes"]>;
const CHANGE_WORDS = { added: "Added", changed: "Changed", removed: "Removed" } as const;

const changesTitle = ({ total }: Changes): string => `${total} ${total === 1 ? "file differs" : "files differ"} from the version you approved`;

function ChangedFiles({ changes }: { changes: Changes }): React.JSX.Element {
  const more = changes.total - changes.files.length;
  return (
    <ul aria-label="Changed files">
      {changes.files.map(({ path, change }) => <li key={path}><span>{CHANGE_WORDS[change]}</span> <code>{path}</code></li>)}
      {more > 0 && <li><span /> and {more} more</li>}
    </ul>
  );
}

/** What is followed for updates, and when it was last looked at. */
function GitUpdates({ plugin, source }: { plugin: UiPluginView; source: UiPluginGitSource }): React.JSX.Element {
  if (isExactCommit(source.ref)) return <>None. The link names one exact commit.</>;
  const checked = plugin.checkError ? "Last tried" : "Checked";
  return <>Once a day from {source.ref === null ? "the default branch" : <code>{source.ref}</code>}. {plugin.lastCheckedAt !== null && `${checked} ${relativeTime(plugin.lastCheckedAt)}.`}</>;
}

export function PluginRow({ plugin, busy, checking, error, onReview, onEnabled, onCheck, onSwap, onRemove }: {
  plugin: UiPluginView;
  busy: boolean;
  /** A check the operator asked for is under way. */
  checking: boolean;
  error: string | null;
  onReview: () => void;
  onEnabled: (enabled: boolean) => void;
  onCheck: () => void;
  /** Run the version kept beside the current one. */
  onSwap: () => void;
  onRemove: () => void;
}): React.JSX.Element {
  const [removing, setRemoving] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  // The button that was pressed is gone, so the keyboard starts from the safe answer.
  useEffect(() => { if (removing) keep.current?.focus(); }, [removing]);
  const { source, current, previous, waiting } = plugin;
  const shown = current ?? waiting;
  // After going back, the version kept beside this one is the newer of the two.
  const newer = (previous?.approvedAt ?? 0) > (current?.approvedAt ?? 0);
  const state = !plugin.current ? { tone: "needs-setup", word: "Waiting for approval" } as const
    : plugin.problem ? { tone: "missing", word: "Not running" } as const
    : plugin.enabled ? { tone: "satisfied", word: "On" } as const
    : { tone: "unknown", word: "Off" } as const;
  return (
    <li className="plugin-row" aria-label={plugin.name}>
      <div className="plugin-row-head">
        <h4>{titled(shown, plugin.name)}</h4>
        <SetupStatusPill state={state.tone}>{state.word}</SetupStatusPill>
      </div>
      {shown?.manifest?.description && <p>{shown.manifest.description}</p>}
      <dl>
        <dt>From</dt><dd>{cameFrom(plugin, shown)}</dd>
        {shown && shown.adds.length > 0 && <><dt>Adds</dt><dd>{shown.adds.join(", ")}</dd></>}
        {source.kind === "git" && <><dt>Updates</dt><dd><GitUpdates plugin={plugin} source={source} /></dd></>}
      </dl>
      {plugin.problem && <p className="settings-warn" role="alert">{plugin.problem}{plugin.problem === UI_PLUGIN_FILES_CHANGED && " Add the plugin again to repair it."}</p>}
      {plugin.checkError && <p className="settings-warn">Mission Control could not check for a newer version. {plugin.checkError}</p>}
      {current && waiting && (
        <p className="plugin-row-waiting">
          <strong>Update available.</strong> {titled(waiting, plugin.name)} is waiting for your approval. {titled(current, plugin.name)} keeps running until then.
        </p>
      )}
      {plugin.changes && (
        <details className="plugin-changes">
          <Tooltip label="Show or hide the files that are added, changed or removed"><summary>{changesTitle(plugin.changes)}</summary></Tooltip>
          <ChangedFiles changes={plugin.changes} />
        </details>
      )}
      {current && source.kind === "folder" && <PluginFolderNotice pluginId={plugin.id} fingerprint={current.fingerprint} />}
      {shown && <PluginNotes notes={shown.notes} />}
      {plugin.current && <PluginActivity pluginId={plugin.id} />}
      {removing ? (
        <div className="plugin-row-actions" role="group" aria-label={`Remove ${plugin.name}`}>
          <span>Remove {plugin.name}? What it saved in Mission Control is deleted. Its own folder is not touched.</span>
          <Tooltip label="Keep this plugin"><button type="button" className="btn btn-ghost" ref={keep} onClick={() => setRemoving(false)}>Keep it</button></Tooltip>
          <Tooltip label="Delete Mission Control's copies, your approval and what it saved">
            <button type="button" className="btn btn-danger" disabled={busy} onClick={onRemove}>Remove plugin</button>
          </Tooltip>
        </div>
      ) : (
        <div className="plugin-row-actions">
          {plugin.waiting && (
            <Tooltip label="Read what it wants before you approve it">
              <button type="button" className="btn btn-primary" onClick={onReview}>Review</button>
            </Tooltip>
          )}
          {plugin.current && (
            <Tooltip label={plugin.enabled ? "Stop using this plugin. Your approval is kept" : "Use the version you approved"}>
              <button type="button" className="btn" disabled={busy} onClick={() => onEnabled(!plugin.enabled)}>{plugin.enabled ? "Turn off" : "Turn on"}</button>
            </Tooltip>
          )}
          {source.kind === "git" && !isExactCommit(source.ref) && (
            <Tooltip label="Look for a newer version now. It waits for your approval">
              <button type="button" className="btn" disabled={busy || checking} onClick={onCheck}>{checking ? "Checking…" : "Check now"}</button>
            </Tooltip>
          )}
          {current && previous && (
            <Tooltip label={`Run ${titled(previous, plugin.name)}${previous.commit ? `, commit ${previous.commit.slice(0, 7)}` : ""}. You approved it already`}>
              <button type="button" className="btn" disabled={busy} onClick={onSwap}>{newer ? "Go forward" : "Go back"}</button>
            </Tooltip>
          )}
          <Tooltip label="Remove this plugin from Mission Control">
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setRemoving(true)}>Remove</button>
          </Tooltip>
        </div>
      )}
      {error && <p className="settings-error" role="alert">{error}</p>}
    </li>
  );
}

function BackgroundStopped(): React.JSX.Element | null {
  const stopped = usePluginBackgroundStopped();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!stopped) return null;
  const retry = async (): Promise<void> => {
    setBusy(true);
    setFailed(!await retryPluginBackground());
    setBusy(false);
  };
  return (
    <div className="settings-warn plugins-background-stopped" role="alert">
      <span>
        A plugin stopped responding, so Mission Control stopped the background work of every plugin. Their pages still open.
        If it happens again, turn plugins off one at a time to find which.
      </span>{" "}
      <Tooltip label="Start every plugin's background work again">
        <button type="button" className="btn" disabled={busy} onClick={() => void retry()}>Try again</button>
      </Tooltip>
      {failed && <span>The stuck plugin could not be ended. Quit Mission Control and open it again.</span>}
    </div>
  );
}

export function PluginsPanel({ plugins }: { plugins: readonly UiPluginView[] }): React.JSX.Element {
  const [path, setPath] = useState("");
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState<string | null>(null);
  const [problems, setProblems] = useState<readonly string[]>([]);
  const [channel, setChannel] = useState<UiPluginApprovalChannel | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [checking, setChecking] = useState<readonly string[]>([]);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);
  const [reviewing, setReviewing] = useState<{ plugin: UiPluginView; version: UiPluginVersionView } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  /** Why one exact copy was not approved. It belongs to that copy, whichever window is open now. */
  const [approvalError, setApprovalError] = useState<{ id: string; fingerprint: string; text: string } | null>(null);
  const alive = useRef(true);

  // Also checks the approved copies, so a change made on disk shows here. The list itself arrives
  // on the event stream.
  const read = useCallback(async (): Promise<void> => {
    const reply = await api.uiPlugins();
    if (!alive.current) return;
    if (reply.ok && reply.approval) {
      setChannel(reply.approval);
      setReadError(null);
    } else setReadError(`Mission Control could not check your plugins. ${reply.error ?? "It did not answer."}`);
  }, []);
  useEffect(() => {
    alive.current = true;
    void read();
    return () => { alive.current = false; };
  }, [read]);

  const review = (plugin: UiPluginView | undefined): void => {
    setApprovalError(null);
    setReviewing(plugin?.waiting ? { plugin, version: plugin.waiting } : null);
  };

  const add = async (): Promise<void> => {
    setAdding(true);
    setProblems([]);
    setAdded(null);
    const result = await api.addUiPlugin(path.trim());
    if (!alive.current) return;
    setAdding(false);
    if (!result.ok || !result.plugin) {
      setProblems(result.problems ?? [result.error ?? "Mission Control could not add this plugin."]);
      return;
    }
    setPath("");
    if (result.waiting) review(result.plugin);
    else setAdded(`${result.plugin.name} is already approved, and these are the same files.`);
  };

  const approve = async (): Promise<void> => {
    if (!reviewing || !channel) return;
    const { plugin, version: { fingerprint } } = reviewing;
    setApprovalError(null);
    setBusy(plugin.id);
    const result = await approveWithClick(plugin.id, fingerprint, channel, api.approveUiPlugin);
    if (!alive.current) return;
    // Another plugin's window may be open by now. This answer is not about it.
    setBusy((current) => current === plugin.id ? null : current);
    if (result.ok) setReviewing((open) => open?.plugin.id === plugin.id && open.version.fingerprint === fingerprint ? null : open);
    else setApprovalError({ id: plugin.id, fingerprint, text: result.error ?? "Mission Control could not approve this plugin." });
  };

  // A check can take a minute, so it does not hold up the plugin's other buttons.
  const check = async (id: string): Promise<void> => {
    setChecking((current) => [...current, id]);
    setRowError(null);
    const result = await api.checkUiPlugin(id);
    if (!alive.current) return;
    setChecking((current) => current.filter((other) => other !== id));
    if (!result.ok) setRowError({ id, text: result.error ?? "Mission Control could not check this plugin." });
  };

  const change = async (id: string, work: Promise<{ ok: boolean; error?: string }>): Promise<void> => {
    setBusy(id);
    setRowError(null);
    const result = await work;
    if (!alive.current) return;
    setBusy((current) => current === id ? null : current);
    if (!result.ok) setRowError({ id, text: result.error ?? "That did not work." });
  };

  const reviewError = approvalError && reviewing?.plugin.id === approvalError.id
    && reviewing.version.fingerprint === approvalError.fingerprint ? approvalError.text : null;
  const errorOn = (id: string): string | null =>
    rowError?.id === id ? rowError.text : !reviewError && approvalError?.id === id ? approvalError.text : null;
  const latest = reviewing && plugins.find((plugin) => plugin.id === reviewing.plugin.id);
  return (
    <section className="settings-section plugins-settings" aria-label="Plugins">
      <p className="settings-hint settings-blurb">
        A plugin adds screens to Mission Control, and can send messages, manage tasks and answer questions as you. Nothing in it runs until you approve that exact copy, and any
        change to its files needs a new approval. A plugin's pages open from the title bar and the command palette.
      </p>
      <form className="plugins-add" data-anchor="plugins/add" onSubmit={(event) => { event.preventDefault(); void add(); }}>
        <label htmlFor="plugin-folder">Plugin folder or Git link</label>
        <div className="plugins-add-row">
          <input id="plugin-folder" className="field-input" type="text" value={path} placeholder="~/plugins/acme-board"
            aria-describedby="plugin-folder-hint" autoComplete="off" spellCheck={false} disabled={adding} onChange={(event) => setPath(event.target.value)} />
          <Tooltip label="Copy this plugin and show what it wants. Nothing in it runs">
            <button type="submit" className="btn btn-primary" disabled={adding || path.trim() === ""}>{adding ? (isPluginLink(path) ? "Downloading…" : "Copying…") : "Add plugin"}</button>
          </Tooltip>
        </div>
        <p id="plugin-folder-hint" className="settings-hint">
          A link starts with <code>https://</code>. End it with <code>#branch:folder</code> to choose a branch, tag or
          commit, or a folder inside the repository.
        </p>
        {problems.length > 0 && (
          <div className="settings-warn" role="alert">
            This plugin was not added.
            <ul>{problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
          </div>
        )}
        {added && <p className="settings-hint" role="status">{added}</p>}
      </form>
      {readError && <div className="settings-error plugins-read-error" role="alert"><span>{readError}</span> <RetryRead onRetry={() => void read()} /></div>}
      <BackgroundStopped />
      <div data-anchor="plugins/list">
        {plugins.length === 0 ? (
          <p className="settings-hint">No plugins yet. Enter a folder that holds a <code>plugin.json</code> or a link to one, or let an agent add one with <code>mctl plugin add</code>.</p>
        ) : (
          <ul className="plugins-list" aria-label="Your plugins">
            {plugins.map((plugin) => (
              <PluginRow key={plugin.id} plugin={plugin} busy={busy === plugin.id} checking={checking.includes(plugin.id)}
                error={errorOn(plugin.id)}
                onReview={() => review(plugin)}
                onEnabled={(enabled) => void change(plugin.id, api.setUiPluginEnabled(plugin.id, enabled))}
                onCheck={() => void check(plugin.id)}
                onSwap={() => void change(plugin.id, api.goBackUiPlugin(plugin.id))}
                onRemove={() => void change(plugin.id, api.removeUiPlugin(plugin.id))} />
            ))}
          </ul>
        )}
      </div>
      {reviewing && (
        <PluginApprovalWindow version={reviewing.version}
          // What it is compared with can change while the window is open. The copy it shows cannot.
          plugin={latest?.waiting?.fingerprint === reviewing.version.fingerprint ? latest : reviewing.plugin}
          // The list can be a moment behind the reply that opened this window.
          stale={latest?.waiting != null && latest.waiting.fingerprint !== reviewing.version.fingerprint}
          unavailable={pluginApprovalBlocked(channel)} ready={channel !== null} readError={readError} busy={busy === reviewing.plugin.id} error={reviewError}
          onApprove={() => void approve()} onRetry={() => void read()} onReread={() => review(latest ?? undefined)} onClose={() => setReviewing(null)} />
      )}
    </section>
  );
}
