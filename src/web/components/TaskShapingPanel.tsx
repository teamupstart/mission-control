import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  canonicalJson,
  type DiscoveredShaper,
  type ShapingFolderStatus,
  type ShapingIntent,
  type ShapingReferenceStatus,
} from "@shared/shaping.ts";
import type { Session, Task } from "@shared/types.ts";
import {
  latestShapedLaunch,
  signInTargetsByShaper,
  shapingList,
  type ShapingWriteOutcome,
} from "../lib/shaping-settings.ts";
import { api, fetchRepos } from "../lib/api.ts";
import { useShaperSignInContext } from "../useShaperSignIn.ts";
import { useShapingRunAll } from "../useShapingRunAll.ts";
import type { ShapingSettings } from "../useShapingSettings.ts";
import type { ShapingTestRunner } from "./TaskShapingDialogs.tsx";
import { TaskShapingView } from "./TaskShapingView.tsx";

const NO_TASKS: readonly Task[] = [];
/** How often an open Task shaping panel reads the shapers folder again on its own. */
const FOLDER_REREAD_MS = 20_000;
const NO_SESSIONS: readonly Session[] = [];

/**
 * Settings > Task shaping. The config is the event stream's, through `useShapingSettings`, so
 * every window shows a change the moment it commits. The one read here is of facts about the
 * daemon's machine rather than the config: whether each named environment variable is set, never
 * a value, and what the shapers folder holds. It is asked again whenever the config changes.
 *
 * The checklist reads the tasks for the last shaped launch, and the window's Run all, which is
 * held above Settings so its results survive a switch to another category.
 */
export function TaskShapingPanel({ state, tasks = NO_TASKS, sessions = NO_SESSIONS, onOpenSession, onOpenFlag, jumpAnchor = null, jumpRequestId = null }: {
  state?: ShapingSettings;
  tasks?: readonly Task[];
  sessions?: readonly Session[];
  onOpenSession?: (sessionId: string) => void;
  onOpenFlag?: (flag: string) => void;
  jumpAnchor?: string | null;
  jumpRequestId?: number | string | null;
}): React.JSX.Element {
  const config = state?.config ?? null;
  const ready = state?.ready ?? false;
  const [references, setReferences] = useState<ShapingReferenceStatus>({});
  // The shapers folder, as the daemon's scan reported it. Read when Settings opens and again
  // whenever the config changes, since a stored choice changes what each row shows.
  const [discovered, setDiscovered] = useState<readonly DiscoveredShaper[]>([]);
  const [folder, setFolder] = useState<ShapingFolderStatus | null>(null);
  // Whether the daemon binds a folder shaper's dry run to the manifest shown. An older one does
  // not say so, and is never sent a folder dry run.
  const [folderDryRun, setFolderDryRun] = useState(false);
  // Keyed on the config the stream confirmed, not the optimistic one: an import is drawn before
  // it commits, and a read taken then knows nothing of the variables it names. The confirming
  // frame changes this key, so the status is read again once the daemon holds the import.
  const confirmed = state?.confirmed ?? null;
  const configKey = confirmed ? canonicalJson(confirmed) : null;
  // A refused write changes no config, yet a folder shaper's refusal says its manifest changed on
  // disk. So every write that settles, whatever its outcome, counts one more folder read: the row
  // then shows what is on disk now, and the operator's next click names that manifest.
  const [settledWrites, setSettledWrites] = useState(0);
  // An IT-installed shaper can change or go on disk with no write here, so the folder is read
  // again on its own too: once a Run all ends, when the window comes back to the front, and
  // every so often while it is shown. When that read began is kept, so a folder shaper's dry
  // run counts only once a read taken after it agrees (`shapingRunStale`).
  const [folderRereads, setFolderRereads] = useState(0);
  const [folderScannedAt, setFolderScannedAt] = useState<number | null>(null);
  const [folderReadFailed, setFolderReadFailed] = useState(false);
  const runAll = useShapingRunAll();
  const wasRunning = useRef(runAll.running);
  useEffect(() => {
    if (wasRunning.current && !runAll.running) setFolderRereads((count) => count + 1);
    wasRunning.current = runAll.running;
  }, [runAll.running]);
  useEffect(() => {
    const reread = (): void => { if (document.visibilityState === "visible") setFolderRereads((count) => count + 1); };
    const timer = window.setInterval(reread, FOLDER_REREAD_MS);
    window.addEventListener("focus", reread);
    document.addEventListener("visibilitychange", reread);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", reread);
      document.removeEventListener("visibilitychange", reread);
    };
  }, []);
  const set = useCallback(async (intent: ShapingIntent, key: string): Promise<ShapingWriteOutcome> => {
    if (!state) return "not_sent";
    const outcome = await state.set(intent, key);
    if (outcome !== "not_sent") setSettledWrites((count) => count + 1);
    return outcome;
  }, [state]);
  useEffect(() => {
    if (!ready || configKey === null) return;
    let current = true;
    const startedAt = Date.now();
    // A read that fails says nothing of what the folder holds now: the last good reading may be
    // gone, so no folder shaper's result counts again until a read succeeds.
    const failed = (): void => { if (current) { setFolderScannedAt(null); setFolderReadFailed(true); } };
    void api.getShaping().then((reply) => {
      if (!current) return;
      if (!reply.ok) { failed(); return; }
      setFolderScannedAt(startedAt);
      setFolderReadFailed(false);
      if (reply.references) setReferences(reply.references);
      setDiscovered(Array.isArray(reply.discovered) ? reply.discovered : []);
      setFolder(reply.folder ?? null);
      setFolderDryRun(reply.dryRunManifest === true);
    }, failed);
    return () => { current = false; };
  }, [ready, configKey, settledWrites, folderRereads]);
  // The folder's shapers, read when a removal is confirmed, so the confirmation can say a folder
  // shaper with the same id stays switched off. Null when the read fails.
  const readFolderIds = useCallback(async (): Promise<string[] | null> => {
    const reply = await api.getShaping();
    return reply.ok && Array.isArray(reply.discovered) ? reply.discovered.map((entry) => entry.id) : null;
  }, []);
  const onTest = useCallback<ShapingTestRunner>((request, signal) => api.testShaper(request, signal), []);
  // What each row signs in to, from the definitions the list draws, for a reply to compare with.
  const targets = useMemo(() => (config ? signInTargetsByShaper(shapingList(config, discovered)) : {}), [config, discovered]);
  // The window's one sign-in state (`ShaperSignInProvider`), so a link started from Setup or the
  // lapse banner is the one these rows offer. These rows tell it what they sign in to.
  const { signIn, setTargets } = useShaperSignInContext();
  useEffect(() => { setTargets(targets); }, [targets, setTargets]);
  const repositories = useCallback(() => fetchRepos(), []);
  const launch = useMemo(() => latestShapedLaunch(tasks), [tasks]);
  const launchLive = launch !== null && sessions.some((session) => session.id === launch.sessionId);
  return (
    <TaskShapingView
      config={config}
      references={references}
      pending={state?.pending ?? null}
      errors={state?.errors ?? {}}
      earlier={state?.earlier ?? {}}
      outcomeArrivals={state?.outcomeArrivals ?? {}}
      outcomeSubjects={state?.outcomeSubjects ?? {}}
      locked={state?.locked}
      awaitingRevision={state?.awaitingRevision}
      onDismiss={state?.dismiss}
      ready={ready}
      onSet={set}
      onTest={onTest}
      repositories={repositories}
      readFolderIds={readFolderIds}
      discovered={discovered}
      folder={folder}
      signIn={signIn}
      runAll={runAll}
      launch={launch}
      launchLive={launchLive}
      onOpenSession={onOpenSession}
      onOpenFlag={onOpenFlag}
      jumpAnchor={jumpAnchor}
      jumpRequestId={jumpRequestId}
      folderDryRun={folderDryRun}
      folderScannedAt={folderScannedAt}
      folderReadFailed={folderReadFailed}
    />
  );
}
