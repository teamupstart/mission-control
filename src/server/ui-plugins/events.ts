import { PLUGINS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { NO_UI_PLUGIN_SCREENS, type UiPluginScreens, type UiPluginView } from "@shared/ui-plugins.ts";
import { featureEnabled, onFeatureFlagsChanged } from "../feature-flags/index.ts";
import { uiPluginStore, type UiPluginStore } from "./store.ts";
import { uiPluginUpdates, type UiPluginUpdates } from "./updates.ts";

/**
 * Keep open windows' plugin list and chosen screens right, wired once at daemon start.
 *
 * While the `plugins` flag is off the store is not read, checked or tidied, and nothing is
 * deleted. Turning it on, or starting with it on, sends the list with every approved copy unchecked, then
 * checks them and sends it again. If that check fails, they stay unchecked until the next one.
 * Turning it off sends an empty list and no choice, which clears every window and deletes nothing. The
 * daily checks for newer versions run over the same time. Returns the unsubscribe.
 */
export function wireUiPluginEvents(
  emit: (plugins: UiPluginView[], screens: UiPluginScreens) => void,
  store: UiPluginStore = uiPluginStore(),
  updates: Pick<UiPluginUpdates, "start"> = uiPluginUpdates(),
): () => void {
  let stopStore: (() => void) | null = null;
  let stopUpdates: (() => void) | null = null;
  const reconcile = (): void => {
    if (!featureEnabled(PLUGINS_FLAG_ID)) {
      stopUpdates?.();
      stopStore?.();
      stopUpdates = stopStore = null;
      emit([], NO_UI_PLUGIN_SCREENS);
      return;
    }
    if (stopStore) return;
    stopStore = store.onChanged(() => emit(store.list(), store.screens()));
    // Started first, so the list sent now says which copies are still unchecked.
    const started = store.start();
    emit(store.list(), store.screens());
    void started.catch((error: unknown) => {
      console.warn(`[plugins] could not check the approved copies: ${error instanceof Error ? error.message : String(error)}`);
    });
    stopUpdates = updates.start();
  };
  const stopFlags = onFeatureFlagsChanged(reconcile);
  reconcile();
  return () => {
    stopFlags();
    stopUpdates?.();
    stopStore?.();
    stopUpdates = stopStore = null;
  };
}
