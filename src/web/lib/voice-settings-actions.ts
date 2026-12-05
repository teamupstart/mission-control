import { useSyncExternalStore } from "react";
import type { VoiceIndicatorId } from "@shared/voice.ts";
import { api } from "./api.ts";
import { updateVoiceIndicator } from "./uiConfig.ts";

// Each dashboard window owns its outstanding actions. The selection still comes from
// uiConfig, and utterances are read and held only by the mounted Recently heard table.
interface VoiceSettingsActions {
  saving: { id: VoiceIndicatorId; enabled: boolean } | null;
  indicatorError: string;
  clearing: boolean;
  clearError: string;
  clearingLog: boolean;
  logError: string;
  /** Advances on every confirmed deletion, so Recently heard drops the older rows it fetched. */
  cleared: number;
}

let actions: VoiceSettingsActions = { saving: null, indicatorError: "", clearing: false, clearError: "", clearingLog: false, logError: "", cleared: 0 };
const listeners = new Set<() => void>();

function publish(patch: Partial<VoiceSettingsActions>): void {
  actions = { ...actions, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => actions;
/** The current actions outside render, such as after an awaited read. */
export const voiceSettingsActionsSnapshot = snapshot;
export function useVoiceSettingsActions(): VoiceSettingsActions {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export async function saveIndicatorSelection(id: VoiceIndicatorId, enabled: boolean): Promise<void> {
  if (actions.saving) return;
  publish({ saving: { id, enabled }, indicatorError: "" });
  const result = await updateVoiceIndicator(id, enabled);
  const errors = {
    saved: "",
    failed: "Could not save the indicator selection.",
    unconfirmed: "The indicator save timed out and could not be confirmed. Check the selection and retry if needed.",
  };
  publish({ saving: null, indicatorError: errors[result] });
}

export async function clearVoiceHistory(): Promise<boolean> {
  if (actions.clearing) return false;
  publish({ clearing: true });
  const deadline = AbortSignal.timeout(5000);
  const result = await api.clearRecentlyHeard(deadline);
  const error = deadline.aborted ? "Clear timed out. Deletion is unconfirmed. Check the history and retry."
    : result.ok ? "" : result.error ?? "Could not clear recent utterances.";
  const ok = result.ok && !deadline.aborted;
  publish({ clearing: false, clearError: error, ...(ok && { cleared: actions.cleared + 1 }) });
  return ok;
}

/** Clear log in Settings > Voice: deletes the stored heard log, leaving the in-memory list. */
export async function clearHeardLog(): Promise<boolean> {
  if (actions.clearingLog) return false;
  publish({ clearingLog: true, logError: "" });
  const deadline = AbortSignal.timeout(5000);
  const result = await api.clearHeardLog(deadline);
  const error = deadline.aborted ? "Clear timed out. Deletion is unconfirmed. Check the log and retry."
    : result.ok ? "" : result.error ?? "Could not clear the heard log.";
  const ok = result.ok && !deadline.aborted;
  publish({ clearingLog: false, logError: error, ...(ok && { cleared: actions.cleared + 1 }) });
  return ok;
}
