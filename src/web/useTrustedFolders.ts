import { useCallback, useEffect, useRef, useState } from "react";
import type { TrustedFolderWriteResult } from "@shared/trusted-folders.ts";
import type { TrustedFoldersResult } from "./lib/api.ts";
import { fetchTrustedFolders } from "./lib/api.ts";
import { useSettingsConfigRevision } from "./lib/settings-config-refresh.ts";
import {
  createTrustedFoldersController,
  type TrustedFoldersController,
  type TrustedFoldersSnapshot,
} from "./lib/trusted-folders-state.ts";

export interface TrustedFoldersState extends TrustedFoldersSnapshot {
  /**
   * The view was read against other allowlist contents than the page holds now (`basis`), so it
   * cannot say whether an entry it never saw is a folder. A read against the current contents is
   * on its way; until it answers, nothing may be edited as if every unclassified entry were one
   * repository.
   */
  stale: boolean;
  /**
   * Send a trusted-folder write behind any still in flight, and take its answer as the current
   * view, so the pane shows it without another read; an answer whose repository scan could not
   * run is read again at once. Every folder write the pane makes goes through here, so their
   * answers land in order.
   */
  write: (send: () => Promise<TrustedFoldersResult<TrustedFolderWriteResult>>) => Promise<TrustedFoldersResult<TrustedFolderWriteResult>>;
}

const EMPTY: TrustedFoldersSnapshot = { view: null, error: null, coverageUnknown: false, basis: null };

/** How often a failed read is tried again, until one answers. */
const STALE_RETRY_MS = 5000;

/**
 * Settings > Trust's trusted folders (`trusted-folders` preview), kept current while the pane is
 * open: read on mount, again whenever `indexRevision` changes (a focus rescan found a different
 * repository list, so the folders may cover different repositories), whenever the Foreman,
 * Workflows or GitHub Inspector config is invalidated, and whenever `listsKey` - the contents of
 * those three lists as the page holds them - changes, which an entry saved by anything outside
 * this page reaches through their polls. A view read against other contents is `stale`, and is
 * read again every few seconds while its read keeps failing, as is any other failed read.
 *
 * The ordering and failure rules (newest wins, one write at a time, a failed read keeps the last
 * good view) live in `createTrustedFoldersController`; this hook only connects it to React.
 * Off (`enabled` false) it reads nothing and answers an empty snapshot.
 */
export function useTrustedFolders(enabled: boolean, indexRevision: number, listsKey: string): TrustedFoldersState {
  const foreman = useSettingsConfigRevision("foreman");
  const workflows = useSettingsConfigRevision("workflows");
  const inspector = useSettingsConfigRevision("inspector");
  const [snapshot, setSnapshot] = useState<TrustedFoldersSnapshot>(EMPTY);
  const controller = useRef<TrustedFoldersController | null>(null);
  const key = useRef(listsKey);
  key.current = listsKey;

  // Declared before the read effect, so on mount the controller exists when the first read runs.
  useEffect(() => {
    if (!enabled) return;
    const current = createTrustedFoldersController({
      read: fetchTrustedFolders,
      publish: setSnapshot,
      basis: () => key.current,
    });
    controller.current = current;
    return () => {
      current.dispose();
      controller.current = null;
      setSnapshot(EMPTY);
    };
  }, [enabled]);

  useEffect(() => {
    controller.current?.read();
  }, [enabled, indexRevision, foreman, workflows, inspector, listsKey]);

  const stale = enabled && snapshot.view !== null && snapshot.basis !== listsKey;
  // Every failed read is retried: a first read that never answered, a refresh of a view the
  // lists have moved on from, and a refresh of one they have not, whose coverage can still be out
  // of date. A tick never supersedes a read still out (`retry`).
  const retrying = enabled && snapshot.error !== null;
  useEffect(() => {
    if (!retrying) return;
    const id = setInterval(() => controller.current?.retry(), STALE_RETRY_MS);
    return () => clearInterval(id);
  }, [retrying]);

  const write = useCallback(
    (send: () => Promise<TrustedFoldersResult<TrustedFolderWriteResult>>): Promise<TrustedFoldersResult<TrustedFolderWriteResult>> =>
      controller.current ? controller.current.write(send) : send(),
    [],
  );
  return { ...(enabled ? snapshot : EMPTY), stale, write };
}
