import { useEffect, useState } from "react";
import { z } from "zod";
import type { VoiceState } from "@shared/voice.ts";
import { VoicePracticeStopSchema } from "@shared/voice-practice.ts";
import { VOICE_PRACTICE_STEPS, type VoicePracticeStepId } from "../tour/tours/voice-practice.ts";

/** A settings detour can start even on a passed step. The first unfinished step is not its return address. */
const RETURN_KEY = "mission-control.voice-practice.return";
export type PracticeReturn = VoicePracticeStepId | "finished";

export function readPracticeReturn(): PracticeReturn | null {
  try {
    const saved = sessionStorage.getItem(RETURN_KEY);
    return saved === "finished" ? saved : VOICE_PRACTICE_STEPS.find(step => step === saved) ?? null;
  } catch {
    return null;
  }
}

export function savePracticeReturn(step: PracticeReturn | null): void {
  try {
    if (step) sessionStorage.setItem(RETURN_KEY, step);
    else sessionStorage.removeItem(RETURN_KEY);
  } catch {
    // App also keeps the return step in memory when storage is unavailable.
  }
}

const CLEANUP_KEY = "mission-control.voice-practice.cleanup";
// Never restore an unscoped stop. An empty stop would close every window's agents.
const savedCleanup = VoicePracticeStopSchema.required({ runId: true }).extend({ error: z.string().nullable() });
type PracticeClosure =
  | { state: "closed" }
  | { state: "closing"; runId: string; taskIds: readonly string[] }
  | { state: "failed"; error: string | null; runId: string; taskIds: readonly string[] };

function readPracticeClosure(): PracticeClosure {
  try {
    const raw = sessionStorage.getItem(CLEANUP_KEY);
    if (raw) {
      const { runId, taskIds, error } = savedCleanup.parse(JSON.parse(raw));
      return { state: "failed", runId, taskIds: taskIds ?? [], error };
    }
  } catch {
    // Storage is unavailable or the saved retry target is invalid.
  }
  return { state: "closed" };
}

/** App owns the result so a stop can settle while the finished page is away in Settings. */
export function usePracticeClosure() {
  const [closure, setClosure] = useState<PracticeClosure>(readPracticeClosure);
  useEffect(() => {
    try {
      if (closure.state === "closed") sessionStorage.removeItem(CLEANUP_KEY);
      else {
        const { taskIds, runId } = closure;
        // A reload interrupts observation of an in-flight stop. Offer a scoped retry.
        const error = closure.state === "failed" ? closure.error : null;
        sessionStorage.setItem(CLEANUP_KEY, JSON.stringify({ runId, taskIds: taskIds.length ? taskIds : undefined, error }));
      }
    } catch {
      // The in-memory result still survives navigation in this window.
    }
  }, [closure]);
  return [closure, setClosure] as const;
}

export interface PracticeRequirement {
  title: string;
  detail: string;
  showListeningModeCheck?: boolean;
}

/** Read the live capture state. The optional spoken-reply model and mute preference never gate entry. */
export function practiceRequirement(enabled: boolean | null, voice: VoiceState | null): PracticeRequirement | null {
  if (enabled === false) return {
    title: "Voice addressing is off",
    detail: "Go to Settings > Setup > Voice to turn on Voice addressing, download the speech model and check microphone access.",
  };
  if (enabled === null || !voice || voice.mode === "off" || !voice.model.backend) return {
    title: "Checking Voice", detail: "Waiting for Mission Control to report the speech model and listener status.",
  };
  const { model, reasons, capabilities, listenerMicrophone } = voice;
  if (model.status === "downloading" || model.status === "verifying") return {
    title: model.status === "downloading" ? "Downloading the speech model" : "Verifying the speech model",
    detail: "You can follow progress in Voice setup. This page updates automatically.",
  };
  if (model.backend === "sherpa-onnx") return {
    title: "Live microphone capture is unavailable",
    detail: "Sherpa processes recordings only. Live practice needs the FluidAudio listener on an Apple silicon Mac with macOS 14 or later. Downloading the Sherpa model alone won’t enable live practice.",
  };
  if (model.status === "missing") return model.revision === null ? {
    title: "No speech model is available",
    detail: model.error ?? "This build has no speech model for the selected backend. Check your Voice settings.",
  } : {
    title: "Download the speech model",
    detail: "In Settings > Setup > Voice, choose Download next to Voice speech model. Then allow microphone access in the Mac desktop app so the listener can start.",
  };
  if (model.status === "failed") return {
    title: "The speech model isn’t ready",
    detail: `${model.error ?? "Download or verification failed."} Choose Retry in Voice setup.`,
  };
  const shell = capabilities.microphone;
  const shellPermission = shell?.available === false ? shell.reason ?? "unknown" : null;
  // A shell capability alone cannot contradict a working listener. A live denial that
  // blocks capture needs its own remedy even if the listener has a different permission.
  const desktopDenied = reasons.includes("microphone") && shellPermission === "denied";
  const permission = listenerMicrophone ?? shellPermission;
  if (desktopDenied || permission === "denied") {
    const source = desktopDenied ? "The desktop app reports a denial. " : "";
    const listenerAction = listenerMicrophone === "restricted"
      ? " A policy also restricts the listener. Ask your administrator to allow microphone access."
      : listenerMicrophone === "not-determined"
        ? " If the listener still needs permission, choose Ask macOS in Voice setup."
        : "";
    return {
      title: "Microphone access is denied",
      detail: `${source}In Voice setup, open System Settings and allow Mission Control under Privacy & Security > Microphone. Then choose Check again.${listenerAction}`,
    };
  }
  if (permission === "restricted") return {
    title: "Microphone access is restricted",
    detail: "A device policy blocks the microphone. Ask your administrator to allow access, then check again in Voice setup.",
  };
  if (permission === "not-determined") return {
    title: "Allow microphone access",
    detail: "Open Voice setup in the desktop app and choose Ask macOS under Microphone access.",
  };
  // A daemon block still prevents practice even without an identified source.
  if (reasons.includes("microphone")) return {
    title: "Microphone access is blocked",
    detail: "In Voice setup, choose Check again under Microphone access to see what’s blocking capture.",
  };
  if (permission !== null && permission !== "granted") return {
    title: "Checking microphone access",
    detail: "The microphone permission could not be confirmed. Choose Check again under Microphone access in Voice setup.",
  };
  if (reasons.includes("listener") || capabilities.listener?.available === false) return {
    title: "Waiting for the voice listener",
    detail: capabilities.listener?.reason ?? "Open the Mission Control desktop app on your Mac and check microphone access in Voice setup. The browser alone can’t start the listener.",
  };
  if (reasons.includes("model")) return {
    title: "Waiting for the listener to load the speech model",
    detail: "The download is verified. If the listener doesn’t finish loading it, restart the desktop app.",
  };
  if (reasons.includes("shortcut")) return {
    title: "Push-to-talk needs a shortcut",
    showListeningModeCheck: true,
    detail: "Open the desktop app. In Voice settings, confirm your Push-to-talk hotkey or switch to Always-on.",
  };
  if (voice.mode === "unavailable") return {
    title: "Voice is unavailable", detail: "Check the speech model and microphone in Voice setup.",
  };
  return null;
}
