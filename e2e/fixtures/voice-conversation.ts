import type { APIRequestContext } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import type { VoiceState } from "../../src/shared/voice.ts";
import type { DaemonHandle } from "./daemon.ts";
import { expect } from "./test.ts";
import { beSpeaker, beVoiceShortcut, enableVoice } from "./voice.ts";

export async function setupListener(daemon: DaemonHandle, state: () => Promise<VoiceState>, options?: Parameters<typeof beSpeaker>[1]) {
  const speaker = await beSpeaker(daemon, options);
  try {
    const keys = await beVoiceShortcut(daemon, await state());
    return { speaker, keys };
  } catch (error) {
    await speaker.exit();
    throw error;
  }
}

export async function enableConversation(daemon: DaemonHandle, request: APIRequestContext, activation: "individual" | "master" = "individual") {
  const api = (path: string) => daemon.baseURL + "/api/" + path;
  const put = async (path: string, data: unknown) => {
    const response = await request.put(api(path), { data });
    expect(response.ok(), await response.text()).toBe(true);
  };
  const flag = (id: string, enabled = true) => put("feature-flags", { kind: "flag", id, enabled });
  const state = async (): Promise<VoiceState> => (await (await request.get(api("voice/mute"))).json()).state;
  await enableVoice(daemon);
  await flag("voice-spoken-replies");
  if (activation === "master") await put("feature-flags", { kind: "master", enabled: true });
  else await flag("voice-conversation");
  await put("voice/config", { listeningMode: "push-to-talk", muted: false, cancelWindow: { enabled: true, seconds: 30 },
    spokenReplies: { directAnswers: false } });
  await put("ui/config", { layout: "console", conversationView: "chat" });
  return { api, put, flag, state };
}

export async function holdOrdinaryWork(request: APIRequestContext, api: (path: string) => string, sessionId: string) {
  const work = await request.post(api("sessions/" + sessionId + "/send"), {
    data: { text: "E2E_HOLD_TURN_UNTIL_RELEASED", submit: true, origin: "human" },
  });
  expect(work.ok(), await work.text()).toBe(true);
  const session = async () => {
    const sessions: Session[] = await (await request.get(api("sessions"))).json();
    return sessions.find(s => s.id === sessionId)!;
  };
  await expect.poll(async () => (await session()).state).toBe("working");
  return session;
}
