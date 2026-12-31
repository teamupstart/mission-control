import { PLUGINS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { UiPluginView } from "@shared/ui-plugins.ts";
import { featureEnabled, onFeatureFlagsChanged } from "../feature-flags/index.ts";
import { uiPluginStore, type UiPluginStore } from "./store.ts";

/**
 * Keep open windows' plugin list right, wired once at daemon start.
 *
 * While the `plugins` flag is off the store is not read, checked or tidied, and nothing is
 * deleted. Turning it on, or starting with it on, checks every approved copy and sends the list.
 * Turning it off sends an empty list, which clears every window. Returns the unsubscribe.
 */
export function wireUiPluginEvents(
  emit: (plugins: UiPluginView[]) => void,
  store: UiPluginStore = uiPluginStore(),
): () => void {
  let stopStore: (() => void) | null = null;
  const reconcile = (): void => {
    if (!featureEnabled(PLUGINS_FLAG_ID)) {
      stopStore?.();
      stopStore = null;
      emit([]);
      return;
    }
    if (stopStore) return;
    stopStore = store.onChanged(() => emit(store.list()));
    emit(store.list());
    void store.start().catch((error: unknown) => {
      console.warn(`[plugins] could not check the approved copies: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  const stopFlags = onFeatureFlagsChanged(reconcile);
  reconcile();
  return () => {
    stopFlags();
    stopStore?.();
    stopStore = null;
  };
}
