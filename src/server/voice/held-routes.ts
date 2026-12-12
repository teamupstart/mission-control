import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { VOICE_FLAG } from "@shared/voice.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { HeldIdsSchema } from "@shared/voice-call-holds.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { voiceStateStore, type VoiceStateStore } from "./state.ts";

const limitBody = bodyLimit({
  maxSize: 4096,
  onError: (c) => c.json({ error: "request_too_large", reason: "The request body is too large." }, 413),
});

/**
 * Spoken replies held during a call, behind Voice addressing and the `voice-spoken-replies`
 * preview. Every answer is the whole list, oldest first, so a panel shows the result of its own
 * action at once. Held words are the operator's to read: never cached.
 */
export function registerCallHoldRoutes(app: Hono, store: VoiceStateStore = voiceStateStore): void {
  const voice = requireFeature(VOICE_FLAG);
  const replies = requireFeature(VOICE_SPOKEN_REPLIES_FLAG);

  app.get("/api/voice/held", voice, replies, c => {
    c.header("Cache-Control", "no-store");
    return c.json(store.callHolds.list());
  });

  // Play the named lines, or every unread line, oldest first. Refused during a call.
  app.post("/api/voice/held/play", voice, replies, limitBody, async c => {
    const parsed = await parseBody(c, HeldIdsSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const reason = store.callHolds.play(parsed.data.ids);
    if (reason !== null) return c.json({ error: "cannot_play", reason, ...store.callHolds.list() }, 409);
    return c.json(store.callHolds.list());
  });

  app.post("/api/voice/held/stop", voice, replies, c => {
    store.callHolds.stopPlayback();
    return c.json(store.callHolds.list());
  });

  // Mark the named lines, or all of them, read without playing them.
  app.post("/api/voice/held/read", voice, replies, limitBody, async c => {
    const parsed = await parseBody(c, HeldIdsSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    store.callHolds.markRead(parsed.data.ids);
    return c.json(store.callHolds.list());
  });

  app.delete("/api/voice/held", voice, replies, c => {
    if (!store.callHolds.clear()) {
      return c.json({ error: "clear_failed", reason: "The held replies could not be deleted. Try again.", ...store.callHolds.list() }, 500);
    }
    return c.json(store.callHolds.list());
  });
}
