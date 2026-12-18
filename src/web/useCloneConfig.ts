import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { RepoCloneConfigView } from "@shared/repo-clone.ts";
import { fetchCloneConfig, saveCloneDirectory } from "./lib/api.ts";
import { createCloneConfigStore } from "./lib/clone-config-store.ts";

/** One store for the window: the first-run card and Setup's Clone folder row read the same answer. */
const store = createCloneConfigStore({ read: fetchCloneConfig, save: saveCloneDirectory });

/** Forget the stored answer, so a test or a flag switch starts from a fresh read. */
export const forgetCloneConfig = (): void => store.forget();

export interface CloneConfigState {
  /** Null until the daemon answers. */
  config: RepoCloneConfigView | null;
  /** Why the read failed, while there is nothing to show yet; a retry is `reload`. */
  error: string | null;
  /** Save a folder (the operator's confirmation). Resolves with the refusal sentence, or null when saved. */
  save(directory: string): Promise<string | null>;
  /** Read it again, for a surface that opens after the folder may have changed elsewhere. */
  reload(): void;
}

export function useCloneConfig(enabled: boolean): CloneConfigState {
  const config = useSyncExternalStore(store.subscribe, store.get, store.get);
  const error = useSyncExternalStore(store.subscribe, store.getError, store.getError);
  useEffect(() => {
    if (enabled) void store.load();
  }, [enabled]);
  const save = useCallback((directory: string) => store.save(directory), []);
  const reload = useCallback(() => void store.load(), []);
  return { config: enabled ? config : null, error: enabled ? error : null, save, reload };
}
