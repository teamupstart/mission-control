import { getVoiceConfig } from "./config.ts";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ResidentProfile } from "@shared/residents.ts";
import {
  residentSpeakerKey, SpeakerMuteRequestSchema, VOICE_SPOKEN_REPLIES_FLAG, type SpeakerSummary,
} from "@shared/voice-announcements.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { resolveSpeaker, type AnnouncerRegistry } from "./announcements.ts";
import { speakerStore, type SpeakerStore } from "./speakers.ts";
import { voiceStateStore, type VoiceStateStore } from "./state.ts";

const limitBody = bodyLimit({
  maxSize: 4096,
  onError: (c) => c.json({ error: "request_too_large", reason: "The request body is too large." }, 413),
});

type SpeakerRegistry = Pick<AnnouncerRegistry, "getSession" | "getTask" | "listResidentRuns"> & {
  listResidentProfiles(): ResidentProfile[];
};

/**
 * Speaker identity and source mute, behind the `voice-spoken-replies` preview. A session reads as
 * itself, or as its resident when it is a resident run (voice from the pinned revision); a
 * resident profile reads as its assigned default. A mute applies live to every pending and
 * playing line from that source; it never changes what is delivered or filed.
 */
export function registerSpeakerRoutes(
  app: Hono,
  registry: SpeakerRegistry,
  store: VoiceStateStore = voiceStateStore,
  speakers: SpeakerStore = speakerStore,
): void {
  const gate = requireFeature(VOICE_SPOKEN_REPLIES_FLAG);
  const summary = (sourceKey: string, voiceId: string): SpeakerSummary => {
    const state = store.state();
    const unavailable = store.speakerUnavailable(voiceId, state);
    const directAnswerUnavailable = store.speakerUnavailable(voiceId, state, true);
    return { sourceKey, voiceId, muted: speakers.muted(sourceKey), unavailable,
      ...(directAnswerUnavailable !== unavailable && { directAnswerUnavailable }),
      ...(!getVoiceConfig().spokenReplies.directAnswers && { directAnswersOff: true }) };
  };
  const known = (sourceKey: string): boolean => {
    const [kind, id] = [sourceKey.slice(0, sourceKey.indexOf(":")), sourceKey.slice(sourceKey.indexOf(":") + 1)];
    return kind === "resident" ? registry.listResidentProfiles().some(profile => profile.id === id) : registry.getSession(id) !== undefined;
  };

  app.get("/api/voice/speakers", gate, c => {
    const resident = c.req.query("resident");
    const session = c.req.query("session");
    if (resident) {
      const sourceKey = residentSpeakerKey(resident);
      const profile = registry.listResidentProfiles().find(candidate => candidate.id === resident);
      if (!profile) return c.json({ error: "unknown_speaker" }, 404);
      // The voice its next launch pins: the current revision's choice, or the assigned default.
      return c.json(summary(sourceKey, profile.settings.identity.voice ?? speakers.voice(sourceKey)));
    }
    if (!session || !registry.getSession(session)) return c.json({ error: "unknown_speaker" }, 404);
    const speaker = resolveSpeaker(registry, speakers, { sessionId: session });
    return c.json(summary(speaker.sourceKey, speaker.voiceId));
  });

  app.put("/api/voice/speakers/mute", gate, limitBody, async c => {
    const parsed = await parseBody(c, SpeakerMuteRequestSchema);
    if (!parsed.ok) return parsed.res;
    const { sourceKey, muted } = parsed.data;
    if (!known(sourceKey)) return c.json({ error: "unknown_speaker" }, 404);
    speakers.setMuted(sourceKey, muted);
    // Stop what this source is saying and drop what it has waiting.
    store.speakerMuteChanged();
    return c.json({ sourceKey, muted: speakers.muted(sourceKey) });
  });
}
