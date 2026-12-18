import type { Hono, MiddlewareHandler } from "hono";
import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { ReportFollowUpSchema, VoiceReplyAnswerSchema } from "@shared/protocol.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { ReplyMuteRequestSchema, VOICE_INBOX_REPLIES_FLAG, VoiceReplyReadBatchSchema } from "@shared/voice-replies.ts";
import { disabledFeatureResponse } from "./feature-flags/index.ts";
import { loopbackOriginOnly } from "./loopback.ts";
import type { FollowUpTaskPort } from "./follow-ups.ts";
import { parseBody } from "./http-body.ts";
import { operatorRefusal } from "./operator-policy.ts";
import { bodyRefusal } from "./report-routes.ts";
import type { SubmitOperatorTurn } from "./reports.ts";
import { ReplyRefusal, type ReplyManager } from "./voice-replies.ts";

/**
 * The Replies section's routes (`voice-inbox-replies`), over `ReplyManager`, the one owner of the
 * tables they read and change. Each answers 404 while the feature is off: its flag, or either of
 * the two it builds on.
 *
 * - `GET /api/voice/replies`: the filed Replies not yet handled, and the muted speakers.
 * - `GET /api/voice/replies/:id/play`: why Play cannot speak this Reply now, or null.
 * - `POST /api/voice/replies/:id/play`: speak its stored spoken version in its recorded voice.
 *   Repeatable; never clears the Reply.
 * - `POST /api/voice/replies/:id/read`: Mark read.
 * - `GET`, `POST /api/voice/replies/mutes` and `DELETE /api/voice/replies/mutes/:sourceKey`.
 * - `POST /api/voice/replies/:id/reply`: Send reply, through the agent's outbox as an operator
 *   request. Handles the Reply once the outbox accepts it.
 * - `POST /api/voice/replies/:id/follow-up`: Start a follow-up task, or Retry the one it created.
 *
 * Reply and follow-up act as the operator, so like a report's they refuse an agent or Foreman
 * caller, and their bodies are read strictly, as a report's are.
 */
export function registerVoiceReplyRoutes(
  app: Hono,
  replies: ReplyManager | undefined,
  answers: {
    /** The outbox's operator submit, as the composer's Send uses it. Absent answers 503. */
    submit?: SubmitOperatorTurn;
    /** Task creation and dispatch for a follow-up, shared with reports. Absent answers 503. */
    followUpTasks?: FollowUpTaskPort;
  } = {},
): void {
  const gate: MiddlewareHandler = async (c, next) => disabledFeatureResponse(c, VOICE_FLAG)
    ?? disabledFeatureResponse(c, VOICE_SPOKEN_REPLIES_FLAG) ?? disabledFeatureResponse(c, VOICE_INBOX_REPLIES_FLAG)
    ?? (replies ? next() : c.json({ error: "Replies are unavailable." }, 503));
  const focusedGate: MiddlewareHandler = async (c, next) => disabledFeatureResponse(c, FOCUSED_INBOX_FLAG_ID) ?? next();
  // Play, Mark read and the mutes change state: a page on another site cannot reach them.
  const write: MiddlewareHandler = async (c, next) => loopbackOriginOnly(c) ? next() : c.json({ error: "forbidden" }, 403);
  // Reply and follow-up speak for the operator: an agent or Foreman never sends one.
  const operator: MiddlewareHandler = async (c, next) => {
    const refusal = operatorRefusal(c);
    return refusal ? c.json({ error: refusal }, 403) : next();
  };
  const unavailable = { error: "Replies are unavailable in this build." };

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

  app.post("/api/voice/replies/read-batch", gate, focusedGate, write, operator, async c => {
    const parsed = await parseBody(c, VoiceReplyReadBatchSchema, { strict: true });
    if (!parsed.ok) return bodyRefusal(c, parsed);
    const outcome = replies!.markReadBatch(parsed.data);
    if (outcome.ok) return c.json({ clearedIds: outcome.clearedIds, alreadyHandledIds: outcome.alreadyHandledIds });
    return c.json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) }, outcome.status);
  });

  app.post("/api/voice/replies/:id/read", gate, write, c => {
    const reply = replies!.markRead(c.req.param("id"));
    return reply ? c.json({ reply }) : c.json({ error: "This reply is not in the inbox." }, 404);
  });

  app.delete("/api/voice/replies/failures/:id", gate, write, c => {
    try {
      const removed = replies!.dismissFailure(c.req.param("id"));
      return removed ? c.json({ ok: true }) : c.json({ error: "That delivery failure notice is already gone." }, 404);
    } catch (error) {
      console.warn("[voice-replies] dismiss failure route failed:", error instanceof Error ? error.message : String(error));
      return c.json({ error: "Could not save that dismissal. Try again." }, 503);
    }
  });

  // Send reply. Delivered as the operator's own request, so it is echoed and captured exactly as a
  // typed message is, and it handles the Reply only once the outbox accepted it.
  app.post("/api/voice/replies/:id/reply", gate, write, operator, async c => {
    if (!answers.submit) return c.json(unavailable, 503);
    const parsed = await parseBody(c, VoiceReplyAnswerSchema, { strict: true });
    if (!parsed.ok) return bodyRefusal(c, parsed);
    try {
      return c.json(replies!.reply(c.req.param("id"), parsed.data.text, answers.submit, {
        confirmTargetSessionId: parsed.data.confirmTargetSessionId,
      }));
    } catch (error) {
      if (error instanceof ReplyRefusal) {
        return c.json({ error: error.message, ...error.details }, error.status);
      }
      throw error;
    }
  });

  // Start a follow-up task, once the Reply's standard session has ended. Never resumes it. A failed
  // dispatch answers with the task it created, and calling again dispatches that task.
  app.post("/api/voice/replies/:id/follow-up", gate, write, operator, async c => {
    if (!answers.followUpTasks) return c.json(unavailable, 503);
    const parsed = await parseBody(c, ReportFollowUpSchema, { strict: true });
    if (!parsed.ok) return bodyRefusal(c, parsed);
    const id = c.req.param("id");
    let outcome: Awaited<ReturnType<ReplyManager["followUp"]>>;
    try {
      outcome = await replies!.followUp(id, parsed.data.text, answers.followUpTasks);
    } catch (error) {
      // An unexpected failure while creating or dispatching. The task and its stamp may already be
      // committed, so answer with the Reply as it stands: the card then offers Retry at once.
      const reply = replies!.get(id);
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: `The follow-up task could not be started: ${message}`, reply, taskId: reply?.followUpTaskId ?? null }, 500);
    }
    if (outcome.ok) return c.json({ reply: outcome.item, taskId: outcome.taskId });
    return c.json({ error: outcome.error, reply: outcome.item, taskId: outcome.taskId }, outcome.status);
  });
}
