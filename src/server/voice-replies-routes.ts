import type { Hono, MiddlewareHandler } from "hono";
import { VOICE_FLAG } from "@shared/voice.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { ReplyMuteRequestSchema, VOICE_INBOX_REPLIES_FLAG } from "@shared/voice-replies.ts";
import { disabledFeatureResponse } from "./feature-flags/index.ts";
import { loopbackOriginOnly } from "./loopback.ts";
import { parseBody } from "./http-body.ts";
import type { ReplyManager } from "./voice-replies.ts";

/**
 * The Replies section's routes (`voice-inbox-replies`), over `ReplyManager`, the one owner of the
 * tables they read and change. Each answers 404 while the feature is off: its flag, or either of
 * the two it builds on. Phase 4 adds Reply and Start a follow-up task here.
 *
 * - `GET /api/voice/replies`: the filed Replies not yet handled, and the muted speakers.
 * - `GET /api/voice/replies/:id/play`: why Play cannot speak this Reply now, or null.
 * - `POST /api/voice/replies/:id/play`: speak its stored spoken version in its recorded voice.
 *   Repeatable; never clears the Reply.
 * - `POST /api/voice/replies/:id/read`: Mark read.
 * - `GET`, `POST /api/voice/replies/mutes` and `DELETE /api/voice/replies/mutes/:sourceKey`.
 */
export function registerVoiceReplyRoutes(app: Hono, replies: ReplyManager | undefined): void {
  const gate: MiddlewareHandler = async (c, next) => disabledFeatureResponse(c, VOICE_FLAG)
    ?? disabledFeatureResponse(c, VOICE_SPOKEN_REPLIES_FLAG) ?? disabledFeatureResponse(c, VOICE_INBOX_REPLIES_FLAG)
    ?? (replies ? next() : c.json({ error: "Replies are unavailable." }, 503));
  // Play, Mark read and the mutes change state: a page on another site cannot reach them.
  const write: MiddlewareHandler = async (c, next) => loopbackOriginOnly(c) ? next() : c.json({ error: "forbidden" }, 403);

  app.get("/api/voice/replies", gate, c => c.json({ replies: replies!.list(), mutes: replies!.listMutes() }));

  app.get("/api/voice/replies/mutes", gate, c => c.json({ mutes: replies!.listMutes() }));

  app.post("/api/voice/replies/mutes", gate, write, async c => {
    const parsed = await parseBody(c, ReplyMuteRequestSchema);
    if (!parsed.ok) return parsed.res;
    const mute = replies!.mute(parsed.data.sourceKey);
    return mute ? c.json({ mute }) : c.json({ error: "No reply from this speaker is stored." }, 404);
  });

  app.delete("/api/voice/replies/mutes/:sourceKey", gate, write, c => {
    const removed = replies!.unmute(c.req.param("sourceKey"));
    return removed ? c.json({ ok: true }) : c.json({ error: "This speaker's replies are not muted." }, 404);
  });

  app.get("/api/voice/replies/:id/play", gate, c => {
    const unavailable = replies!.playUnavailable(c.req.param("id"));
    return unavailable === undefined ? c.json({ error: "This reply is not in the inbox." }, 404) : c.json({ unavailable });
  });

  app.post("/api/voice/replies/:id/play", gate, write, c => {
    const result = replies!.play(c.req.param("id"));
    return result.ok ? c.json({ id: result.jobId }) : c.json({ error: result.reason, reason: result.reason }, result.status);
  });

  app.post("/api/voice/replies/:id/read", gate, write, c => {
    const reply = replies!.markRead(c.req.param("id"));
    return reply ? c.json({ reply }) : c.json({ error: "This reply is not in the inbox." }, 404);
  });
}
