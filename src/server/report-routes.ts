import type { Context, Hono } from "hono";
import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  McpPostReportSchema,
  ReportFollowUpSchema,
  ReportGuidanceUpdateSchema,
  ReportMuteBodySchema,
  ReportPublishSchema,
  ReportReadAllSchema,
  ReportReadWithReplySchema,
  ReportReplySchema,
} from "@shared/protocol.ts";
import { reportReceipt } from "@shared/reports.ts";
import { checkToken } from "./auth.ts";
import { disabledFeatureResponse } from "./feature-flags/index.ts";
import { parseBody } from "./http-body.ts";
import { loopbackOriginOnly } from "./loopback.ts";
import { operatorRefusal as baseOperatorRefusal } from "./operator-policy.ts";
import { readReportGuidance, writeReportGuidance } from "./report-guidance.ts";
import type { Registry } from "./registry.ts";
import { replyBriefsEnabled, voiceRepliesEnabled } from "./voice-replies.ts";
import { ReportDocumentError, readStoredReportDocument, reportDocumentMediaType } from "./report-document.ts";
import {
  ReportRefusal,
  type FollowUpTaskPort,
  type ReportManager,
  type ReportPublisherPort,
  type SubmitOperatorTurn,
} from "./reports.ts";

/**
 * Why this request may not act for the operator on a report, or null when it may. Opening and
 * marking read are the operator's: an agent (the machine token, a signed agent credential, or an
 * agent-attributed request) and Foreman never mark a report read or record that it was opened.
 */
const REPORT_OPERATOR_REFUSAL =
  "Only the operator can open, mark read, reply to, follow up, publish or mute reports, or change their guidance";

function operatorRefusal(c: Context): string | null {
  return baseOperatorRefusal(c, REPORT_OPERATOR_REFUSAL);
}

/**
 * A refused reply or follow-up body, as the one sentence its card prints beneath it: the first
 * schema issue's message, read from `parseBody`'s structured issues. A body that could not be
 * read at all has no issues, and its own sentence already reads well.
 */
export function bodyRefusal(c: Context, refused: { error: string; issues?: readonly { message: string }[] }) {
  return c.json({ error: refused.issues?.[0]?.message ?? refused.error }, 400);
}

/**
 * Agent reports' routes.
 *
 * `reports` is optional so an app built without the manager answers 503 rather than building a
 * second owner of the table here.
 */
export function registerReportRoutes(
  app: Hono,
  registry: Registry,
  reports: ReportManager | undefined,
  answers: {
    /** The outbox's operator submit, as the composer's Send uses it. Absent answers 503. */
    submit?: SubmitOperatorTurn;
    /** Task creation and dispatch for a follow-up. Absent answers 503. */
    followUpTasks?: FollowUpTaskPort;
    /** The archive's operator-initiated capture, for Publish as scout. Absent answers 503. */
    publisher?: ReportPublisherPort;
  } = {},
): void {
  const unavailable = (c: Context) => c.json({ error: "Reports are unavailable in this build" }, 503);
  const refused = (c: Context, error: unknown) => {
    if (error instanceof ReportRefusal) return c.json({ error: error.message }, error.status);
    throw error;
  };

  // The posting session's own report: bound to the caller the way `/mcp/reviews` is, never to a
  // body-named target.
  app.post("/mcp/reports", async (c) => {
    if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    if (!reports) return unavailable(c);
    const parsed = await parseBody(c, McpPostReportSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, cwd, ...input } = parsed.data;
    const session = registry.findSessionByEnv(env, sessionId, cwd);
    if (!session) return c.json({ error: "no matching session" }, 404);
    try {
      const report = await reports.post(session, input);
      return c.json({ report, receipt: reportReceipt(report) });
    } catch (error) {
      return refused(c, error);
    }
  });

  // The guidance in force, for the MCP child to put in `post_report`'s description when it starts.
  // The machine token, like the tool's own post. A child that gets no answer uses the default.
  app.get("/mcp/reports/guidance", (c) => {
    if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const current = readReportGuidance();
    return c.json({
      guidance: current.effective,
      ...(current.style ? { style: current.style } : {}),
      ...(current.brief ? { brief: true } : {}),
      // Asked for only while its reply would be filed at all; otherwise nothing keeps the brief.
      ...(replyBriefsEnabled() && voiceRepliesEnabled() ? { replyBrief: true } : {}),
    });
  });

  // Settings > Reports' guidance. Reading changes nothing; saving is the operator's. Null, or
  // blank text, resets to the default. Registered before `/api/reports/:id`, which would
  // otherwise read `guidance` and `mutes` as report ids.
  app.get("/api/reports/guidance", (c) => c.json(readReportGuidance()));
  app.put("/api/reports/guidance", async (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    const parsed = await parseBody(c, ReportGuidanceUpdateSchema, { strict: true });
    if (!parsed.ok) return bodyRefusal(c, parsed);
    return c.json(writeReportGuidance(parsed.data.guidance));
  });

  // Muted authors. A mute hides an author's reports from the inbox list, the to read figure, its
  // notifications and the Away digest, from now on; it never refuses a post and never marks
  // anything read. The list itself rides the snapshot and `report_mutes`.
  app.get("/api/reports/mutes", (c) => {
    if (!reports) return unavailable(c);
    return c.json({ mutes: reports.listMutes() });
  });
  app.post("/api/reports/mutes", async (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports) return unavailable(c);
    const parsed = await parseBody(c, ReportMuteBodySchema, { strict: true });
    if (!parsed.ok) return bodyRefusal(c, parsed);
    const mute = reports.mute(parsed.data.authorKey);
    return mute ? c.json({ mute, mutes: reports.listMutes() }) : c.json({ error: "no report from that author" }, 404);
  });
  app.delete("/api/reports/mutes/:authorKey", (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports) return unavailable(c);
    const removed = reports.unmute(c.req.param("authorKey"));
    return removed ? c.json({ mutes: reports.listMutes() }) : c.json({ error: "that author is not muted" }, 404);
  });

  // Mark all read: exactly the ids the Reports section listed when it was pressed, each through
  // `markRead` as `mark-all`. A report that arrived after the click is not among them, so it stays.
  app.post("/api/reports/read-all", async (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports) return unavailable(c);
    const parsed = await parseBody(c, ReportReadAllSchema, { strict: true });
    if (!parsed.ok) return bodyRefusal(c, parsed);
    return c.json({ reports: reports.markAllRead(parsed.data.ids) });
  });

  // Recorded the first time the operator opens a report, never shown as a count.
  app.post("/api/reports/:id/opened", (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports) return unavailable(c);
    const report = reports.markOpened(c.req.param("id"));
    return report ? c.json({ report }) : c.json({ error: "no such report" }, 404);
  });

  // Mark read. Idempotent: a report already read keeps when and how it was first read.
  app.post("/api/reports/:id/read", (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports) return unavailable(c);
    const report = reports.markRead(c.req.param("id"), "mark-read");
    return report ? c.json({ report }) : c.json({ error: "no such report" }, 404);
  });

  // Explicitly labeled transactional joint read for a visible paired Report + linked Reply
  // (`focused-inbox` Phase 4). Validates both IDs, exact Report version, visibility, membership,
  // snapshot token, and pending operations in one transaction before publishing either event.
  app.post("/api/reports/:id/read-with-reply", async (c) => {
    const disabled = disabledFeatureResponse(c, FOCUSED_INBOX_FLAG_ID);
    if (disabled) return disabled;
    if (!loopbackOriginOnly(c)) return c.json({ error: "forbidden" }, 403);
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports) return unavailable(c);
    const parsed = await parseBody(c, ReportReadWithReplySchema, { strict: true });
    if (!parsed.ok) return bodyRefusal(c, parsed);
    const outcome = reports.markReadWithReply(c.req.param("id"), parsed.data);
    if (outcome.ok) return c.json({ report: outcome.report, reply: outcome.reply, alreadyRead: outcome.alreadyRead });
    return c.json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) }, outcome.status);
  });

  // Reply. Delivered as the operator's own message, so it is echoed and captured exactly as a
  // typed message is, and it marks the report read only once the outbox accepted it.
  app.post("/api/reports/:id/reply", async (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports || !answers.submit) return unavailable(c);
    // Strict: a body that is present but not JSON is refused, never read as {} (for a follow-up,
    // that would start a task with no instructions). An absent body still reads as {}.
    const parsed = await parseBody(c, ReportReplySchema, { strict: true });
    if (!parsed.ok) return bodyRefusal(c, parsed);
    try {
      return c.json(reports.reply(c.req.param("id"), parsed.data.text, answers.submit));
    } catch (error) {
      return refused(c, error);
    }
  });

  // Start a follow-up task, for a report whose agent is gone. Never resumes the old session. A
  // failed dispatch answers with the task it created, and calling again dispatches that task.
  app.post("/api/reports/:id/follow-up", async (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports || !answers.followUpTasks) return unavailable(c);
    // Strict: a body that is present but not JSON is refused, never read as {} (for a follow-up,
    // that would start a task with no instructions). An absent body still reads as {}.
    const parsed = await parseBody(c, ReportFollowUpSchema, { strict: true });
    if (!parsed.ok) return bodyRefusal(c, parsed);
    const id = c.req.param("id");
    let outcome: Awaited<ReturnType<ReportManager["followUp"]>>;
    try {
      outcome = await reports.followUp(id, parsed.data.text, answers.followUpTasks);
    } catch (error) {
      // An unexpected failure while creating or dispatching. The task and its stamp on the report
      // may already be committed, so answer with the report as it stands: the card then reads
      // "created but not started" and offers Retry at once, rather than a bare 500.
      if (error instanceof ReportRefusal) return refused(c, error);
      const report = reports.get(id);
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: `The follow-up task could not be started: ${message}`, report, taskId: report?.followUpTaskId ?? null }, 500);
    }
    if (outcome.ok) return c.json({ report: outcome.report, taskId: outcome.taskId });
    return c.json({ error: outcome.error, report: outcome.report, taskId: outcome.taskId }, outcome.status);
  });

  // One report, read or not, and the latest of its chain when it was replaced: what a report
  // notification opens when the dashboard no longer holds the report (already read, or replaced
  // by one it never saw). It hands back any report on any session, whole, so like opening one
  // it is the operator's alone.
  app.get("/api/reports/:id", (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports) return unavailable(c);
    const resolved = reports.resolve(c.req.param("id"));
    return resolved ? c.json(resolved) : c.json({ error: "no such report" }, 404);
  });

  // The attached document, from the copy stored when the report was posted, so it opens after
  // its worktree is gone. Served as the archive artifact route serves a report page: always an
  // attachment, with a sandbox policy and `nosniff`, because it is content an agent wrote and must
  // never run on the daemon's origin. The reader fetches the text and draws it in a sandboxed
  // frame (HTML) or through the dashboard's Markdown renderer. Reading changes nothing: it neither
  // records an open nor marks the report read.
  app.get("/api/reports/:id/document", async (c) => {
    if (!reports) return unavailable(c);
    const report = reports.get(c.req.param("id"));
    if (!report) return c.json({ error: "no such report" }, 404);
    try {
      const document = await readStoredReportDocument(report, reports.documentStateDir);
      return c.body(new Uint8Array(document.bytes), 200, {
        "Content-Type": reportDocumentMediaType(document.kind),
        "Content-Length": String(document.bytes.byteLength),
        "Content-Disposition": "attachment",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "no-store",
      });
    } catch (error) {
      if (error instanceof ReportDocumentError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  // Publish as scout. The operator's press is the only way a report reaches the archive. The
  // request names the report in its path and carries nothing else; the daemon builds the page
  // from the stored document. Publishing marks nothing read.
  app.post("/api/reports/:id/publish", async (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) return c.json({ error: refusal }, 403);
    if (!reports || !answers.publisher) return unavailable(c);
    const parsed = await parseBody(c, ReportPublishSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const outcome = await reports.publish(c.req.param("id"), answers.publisher);
    if (outcome.ok) return c.json({ report: outcome.report, archiveKey: outcome.archiveKey, replayed: outcome.replayed });
    return c.json({ error: outcome.error, problems: outcome.problems, report: outcome.report }, outcome.status);
  });

  // A session's whole history: every version, read or not. Answered for a session that has
  // already been evicted, because the session is a report's permanent home.
  app.get("/api/sessions/:id/reports", (c) => {
    if (!reports) return unavailable(c);
    return c.json({ reports: reports.listForSession(c.req.param("id")) });
  });
}
