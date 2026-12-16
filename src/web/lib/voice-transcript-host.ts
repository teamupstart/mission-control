import { createContext, useContext } from "react";

export type SetVoiceTranscriptHostFn = (token: symbol, element: HTMLElement | null) => void;

export const VoiceTranscriptHostContext = createContext<HTMLElement | null>(null);
export const VoiceTranscriptHostRegisterContext = createContext<SetVoiceTranscriptHostFn | null>(null);

/** The active topmost modal panel that opted into hosting the live voice transcript, or null. */
export function useVoiceTranscriptHost(): HTMLElement | null {
  return useContext(VoiceTranscriptHostContext);
}
