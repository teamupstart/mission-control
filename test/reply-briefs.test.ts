import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Hono } from "hono";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { InboxReplyControls } from "../src/web/components/ReplyCard.tsx";
import type { VoiceReplyItem } from "../src/shared/voice-replies.ts";
import { tempDir } from "./temp-root.mjs";

// `reply-briefs`: the agent that answers a voice request also writes what the operator reads first,
// and the inbox opens a long reply, or a conversation of several, on that.
//
// What is at stake: a brief is only ever the agent's own words, a short reply is never hidden
// behind one, an earlier reply's request is never dropped or called settled, and with the preview
// off everything reads as it did.

const home = tempDir("mission-reply-briefs-");
process.env.MISSION_HOME = join(home, "state");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setUiConfig } = await import("../src/server/ui-config.ts");
const { automaticSummariesActive, voiceReplyFollowUpIntent, voiceReplyText } = await import("../src/server/voice-replies.ts");
const { registerReportRoutes } = await import("../src/server/report-routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { fixture, play, request, setFlags } = await import("./helpers/voice-reply-filing.ts");
const { FOCUSED_INBOX_FLAG_ID, REPLY_BRIEFS_FLAG_ID, REPORT_BRIEFS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { replyIsShort, replyRow } = await import("../src/shared/inbox/reply-briefs.ts");
const { voiceReplyGroupKey } = await import("../src/shared/inbox/reply-groups.ts");
const { BriefedSpokenReplyInputSchema } = await import("../src/shared/protocol.ts");
const { REPLY_BRIEF_GUIDANCE, REPORT_BRIEF_LIMITS } = await import("../src/shared/reports.ts");
const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
const { ReplyCard, ReplyGroupCard } = await import("../src/web/components/ReplyCard.tsx");
const { foldAttention } = await import("../src/web/lib/attention.ts");
const { inboxSplitEntries } = await import("../src/web/lib/inbox-split.ts");
const { summarizeInboxSections } = await import("../src/web/lib/inbox-settings-sections.ts");

after(() => closeDb());

const setPreview = (focused: boolean, briefs: boolean) => {
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: focused });
  applyFeatureFlagIntent({ kind: "flag", id: REPLY_BRIEFS_FLAG_ID, enabled: briefs });
};
beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
  setPreview(true, true);
});

const BRIEF = {
  outcome: "The board is slow because it loads every finished task first.",
  needsYou: "Say whether to load [20 at a time](https://example.com/plan).",
  watchOut: "Searching Done would take a moment longer.",
};
const LONG = [
  "The board is slow because it loads every finished task before it draws anything.",
  ...Array.from({ length: 9 }, (_, i) => `Finding ${i + 1}: however, step ${i + 1} was not the cause, and nothing in it failed.`),
  "Should I go ahead?",
].join("\n\n");
const SHORT = "Yes, you can delete it. However, a worktree with uncommitted files is not removed.";

let sequence = 0;
const reply = (fields: Partial<VoiceReplyItem> = {}): VoiceReplyItem => ({
  id: `req-${++sequence}`, sessionId: "sdk:finch", taskId: null, repository: null,
  author: { key: "session:sdk:finch", name: "Finch", residentProfileId: null },
  text: LONG, filedAt: 1_000 + sequence, truncated: false, playable: false, voiceId: "neural:default",
  channel: "voice", followUpTaskId: null, conversationKey: "conv:one", ...fields,
});

test("the daemon takes a brief with a final reply, bounded as a report's is, and refuses one with a work update", () => {
  const final = { requestId: "q", kind: "information", takeaway: "Done." };
  assert.equal(BriefedSpokenReplyInputSchema.safeParse(final).success, true, "a session that was not told sends none");
  assert.deepEqual(BriefedSpokenReplyInputSchema.parse({ ...final, brief: BRIEF }).brief, BRIEF);
  assert.equal(BriefedSpokenReplyInputSchema.safeParse({ ...final, brief: { outcome: "Done." } }).success, false, "needsYou must be answered");
  assert.equal(BriefedSpokenReplyInputSchema.safeParse({ ...final, brief: { ...BRIEF, outcome: "o".repeat(REPORT_BRIEF_LIMITS.outcome + 1) } }).success, false);
  const update = { requestId: "q", kind: "work", final: false, update: { event: "progress", milestone: "built", spoken: "<spoken>Built.</spoken>" } };
  assert.equal(BriefedSpokenReplyInputSchema.safeParse(update).success, true);
  assert.equal(BriefedSpokenReplyInputSchema.safeParse({ ...update, brief: BRIEF }).success, false);
});

test("a staged brief is filed with its reply; the last one sent wins, and a call without one keeps it", async (t) => {
  const f = await fixture(t);
  const file = (id: string, stage: () => void) => {
    const settle = request(f, id, { takeaway: "CI passed on the branch.", confirm: false });
    stage();
    settle();
    play(f.jobs.at(-1)!, "finished");
    return f.replies.get(id)!;
  };
  const staged = file("briefed", () => {
    f.replies.stage(f.sessionId, "briefed", { brief: { outcome: "First try.", needsYou: "" } });
    f.replies.stage(f.sessionId, "briefed", { brief: BRIEF });
    f.replies.stage(f.sessionId, "briefed", {});
  });
  assert.deepEqual(staged.brief, BRIEF);
  assert.ok(f.events.some((event) => event.type === "voice_reply_upsert" && event.reply.id === "briefed" && event.reply.brief?.outcome === BRIEF.outcome));
  assert.deepEqual(file("quiet", () => f.replies.stage(f.sessionId, "quiet", { brief: { outcome: "Done.", needsYou: "", watchOut: "" } })).brief,
    { outcome: "Done.", needsYou: null, watchOut: null });
  assert.equal("brief" in file("without", () => {}), false);

  openDb().prepare("UPDATE voice_replies SET brief_json = '{oops' WHERE request_id = 'briefed'").run();
  assert.equal(f.replies.get("briefed")!.brief, undefined, "an unreadable brief is none");
  assert.equal(f.replies.get("briefed")!.text, "CI passed on the branch.");
});

test("a database from before reply briefs gains the column with its replies intact and no brief invented", () => {
  openDb().exec(`DELETE FROM voice_replies;
    INSERT INTO voice_replies (request_id, session_id, state, staged_at, confirmed_at, filed_at, written_text)
      VALUES ('filed-191', 's-1', 'filed', 5, 6, 7, 'CI passed.');
    ALTER TABLE voice_replies DROP COLUMN brief_json; PRAGMA user_version = 191;`);
  closeDb();
  assert.deepEqual({ ...openDb().prepare("SELECT written_text, filed_at, brief_json FROM voice_replies").get() as object },
    { written_text: "CI passed.", filed_at: 7, brief_json: null });
});

test("new sessions are asked for a brief only while the preview is on and replies are filed", async () => {
  const app = new Hono();
  registerReportRoutes(app, { get: () => ({}) } as never, { getSession: () => undefined } as never);
  const asked = async () => {
    const response = await app.request("/mcp/reports/guidance", { headers: { "x-harness-token": ensureToken() } });
    assert.equal(response.status, 200);
    return (await response.json() as { replyBrief?: boolean }).replyBrief;
  };
  setFlags(true);
  assert.equal(await asked(), true);
  setPreview(true, false);
  assert.equal(await asked(), undefined);
  setPreview(false, true);
  assert.equal(await asked(), undefined, "Focused Inbox draws the cards");
  setPreview(true, true);
  setFlags(false);
  assert.equal(await asked(), undefined, "no reply is filed, so nothing would keep the brief");
});

/** `spoken_reply` from a real MCP child whose daemon answered its guidance read with `guidance`. */
async function spokenReplyTool(guidance: Record<string, unknown>) {
  const sent: Record<string, unknown>[] = [];
  const daemon = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const answer = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (req.url === "/mcp/reports/guidance") return answer(guidance);
      if (req.url !== "/mcp/spoken-reply") return res.writeHead(404).end("unexpected");
      sent.push(JSON.parse(raw) as Record<string, unknown>);
      answer({ instruction: "ordinary", receipt: null });
    });
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client({ name: "reply-briefs", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
      env: { ...process.env, MISSION_HOME: home, HARNESS_HOME: home, MISSION_API_TOKEN: "stub-token",
        MISSION_PORT: String(address.port), MISSION_SESSION_ID: "sdk:reply-briefs" } as Record<string, string>,
      stderr: "inherit",
    }));
    const tool = (await client.listTools()).tools.find(({ name }) => name === "spoken_reply")!;
    const call = async (brief?: unknown) => {
      const result = await client.callTool({ name: "spoken_reply", arguments: { requestId: "q", kind: "information", ...(brief ? { brief } : {}) } });
      return Boolean(result.isError);
    };
    const refused = { without: await call(), with: await call(BRIEF), tooLong: await call({ ...BRIEF, needsYou: "n".repeat(REPORT_BRIEF_LIMITS.needsYou + 1) }) };
    return { description: tool.description ?? "", schema: tool.inputSchema, refused, sent };
  } finally {
    await client.close();
    daemon.closeAllConnections();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
  }
}

test("a session told about reply briefs is offered one, may leave it out, and what it sends reaches the daemon", async () => {
  const { description, schema, refused, sent } = await spokenReplyTool({ guidance: "g", replyBrief: true });
  assert.ok(description.includes(REPLY_BRIEF_GUIDANCE), description);
  assert.ok(schema.properties?.brief);
  assert.ok(!schema.required?.includes("brief"));
  assert.deepEqual(refused, { without: false, with: false, tooLong: true });
  assert.deepEqual(sent.map((body) => body.brief), [undefined, BRIEF]);
});

test("a session not told about reply briefs has the same tool as before", async () => {
  const { description, schema, refused } = await spokenReplyTool({ guidance: "g", brief: true });
  assert.ok(!description.includes(REPLY_BRIEF_GUIDANCE));
  assert.equal(schema.properties?.brief, undefined);
  assert.equal(refused.without, false);
});

test("a reply is short by how much there is to read, not by its link addresses", () => {
  assert.equal(replyIsShort(SHORT), true);
  assert.equal(replyIsShort(LONG), false);
  assert.equal(replyIsShort(`See [the run](https://example.com/${"a".repeat(2_000)}).`), true);
  assert.equal(replyIsShort(Array(8).fill("One line.").join("\n\n")), true);
  assert.equal(replyIsShort(Array(9).fill("One line.").join("\n\n")), false);
  assert.equal(replyIsShort("x".repeat(8 * 80 + 1)), false);
});

test("a row leads with the newest reply and what is needed, and never drops an earlier request", () => {
  const older = reply({ text: "The build failed.", brief: { outcome: "The build failed.", needsYou: "Add a new certificate.", watchOut: null } });
  const plain = reply({ text: "The certificate works.\n\nUploading now." });
  const done = reply({ brief: { outcome: "Version 4.12 is published.", needsYou: null, watchOut: null } });

  assert.deepEqual(replyRow([reply({ brief: BRIEF })], "concise"), { title: BRIEF.outcome, preview: "For you: Say whether to load 20 at a time." });
  assert.equal(replyRow([reply({ brief: { ...BRIEF, needsYou: null } })], "concise").preview, `Watch out: ${BRIEF.watchOut}`);
  assert.deepEqual(replyRow([done], "concise"), { title: "Version 4.12 is published.", preview: null });
  assert.equal(replyRow([older, plain, done], "concise").preview, "Earlier, for you: Add a new certificate.");
  assert.equal(replyRow([plain, done], "concise").preview, "Earlier: The certificate works.");
  // Without a brief the row is the text itself, in order, and never a sentence picked by its wording.
  assert.deepEqual(replyRow([plain], "concise"), { title: "The certificate works.", preview: "Uploading now." });
  const long = replyRow([reply({ brief: { outcome: "o ".repeat(140).trim(), needsYou: "n ".repeat(100).trim(), watchOut: null } })], "concise");
  assert.ok(long.title.length <= 120 && long.preview!.length <= 120);
});

test("the list rows follow the preview and need Focused Inbox", () => {
  const fold = foldAttention({ sessions: [], reviews: [], ensembles: [], voiceReplies: [reply({ brief: BRIEF })] });
  const row = (options: Parameters<typeof inboxSplitEntries>[3]) => JSON.stringify(inboxSplitEntries(fold, [], null, options).map(({ title, ...rest }) => [title, "preview" in rest ? rest.preview : null]));
  const on = { focusedInbox: true, writtenDetail: "concise", replyBriefs: true } as const;
  assert.match(row(on), /For you: Say whether/);
  assert.doesNotMatch(row({ ...on, replyBriefs: false }), /For you:/);
  assert.match(row(on), /For you: Say whether/);
  assert.doesNotMatch(row({ ...on, focusedInbox: false }), /For you:/);
});

test("a reply to a reply and its follow-up restate the brief the operator was answering", () => {
  const lines = `${BRIEF.outcome}\nFor the operator: ${BRIEF.needsYou}\nWatch out: ${BRIEF.watchOut}\n\n${LONG}`;
  assert.ok(voiceReplyText(reply({ brief: BRIEF }), "Go ahead.", 60_000).includes(lines));
  assert.ok(voiceReplyFollowUpIntent(reply({ brief: BRIEF }), "Do it.").includes(lines));
  assert.ok(voiceReplyText(reply(), "Go ahead.", 60_000).includes(`Your answer:\n${LONG}`));
});

test("answering a filed reply sends its session the stored brief", async (t) => {
  const f = await fixture(t);
  const settle = request(f, "asked", { takeaway: "CI passed on the branch.", confirm: false });
  f.replies.stage(f.sessionId, "asked", { brief: BRIEF });
  settle();
  play(f.jobs.at(-1)!, "finished");
  const sent: string[] = [];
  f.replies.reply("asked", "Go ahead.", (_sessionId, text) => {
    sent.push(text);
    return { ok: true };
  });
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.includes(`Your answer:\n${BRIEF.outcome}\nFor the operator: ${BRIEF.needsYou}\nWatch out: ${BRIEF.watchOut}\n`), sent[0]);
});

test("automatic summaries are not written while the preview is on, and the saved choice comes back", () => {
  setUiConfig({ inbox: { automaticSummaries: true } });
  assert.equal(automaticSummariesActive(), false);
  setPreview(true, false);
  assert.equal(automaticSummariesActive(), true);
  const pills = (automaticSummaries: boolean | "unused") => summarizeInboxSections({
    offered: [], categories: {} as never, reportsListed: true, filing: null, muted: 0, writtenDetail: "concise",
    automaticSummaries, workflowRuns: { alerts: "off", stallMinutes: 5 },
  }).previews.map(({ text }) => text);
  assert.deepEqual([pills(true)[1], pills("unused")[1]], ["AI summaries on", "AI summaries not used"]);
});

const refuse = async () => null;
const controls: InboxReplyControls = {
  targetFor: () => ({ kind: "live", sessionId: "sdk:finch" }), onReply: refuse, onFollowUp: refuse, onMarkRead: refuse,
  onMarkGroupRead: async () => ({ ok: true, clearedCount: 2, totalCaptured: 2, remaining: [], error: null }),
  onPlay: refuse, onMute: refuse, playing: () => null, voiceRevision: null, playUnavailable: refuse,
  liveSessionIds: new Set(["sdk:finch"]), onOpenSession: () => {},
};
const draw = (card: React.ReactElement, flags: { reply?: boolean; report?: boolean; focused?: boolean }) =>
  renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: {
    [FOCUSED_INBOX_FLAG_ID]: flags.focused ?? true, [REPLY_BRIEFS_FLAG_ID]: flags.reply ?? false, [REPORT_BRIEFS_FLAG_ID]: flags.report ?? false,
  } } }, card));
const card = (item: VoiceReplyItem, flags: Parameters<typeof draw>[1]) => draw(createElement(ReplyCard, { reply: item, controls }), flags);
const group = (replies: VoiceReplyItem[], flags: Parameters<typeof draw>[1]) =>
  draw(createElement(ReplyGroupCard, { groupKey: voiceReplyGroupKey(replies[0]!), replies, controls }), flags);

test("a long reply opens on its brief; a short one, and one without a brief, show as written", () => {
  const briefed = card(reply({ brief: BRIEF }), { reply: true });
  assert.match(briefed, /<dt>For you<\/dt>/);
  assert.match(briefed, /href="https:\/\/example\.com\/plan"/);
  assert.match(briefed, /<dt>Watch out<\/dt>/);
  assert.match(briefed, />Full reply</);
  assert.doesNotMatch(briefed, /Finding 1|Caveats|References/);

  const short = card(reply({ text: SHORT, brief: BRIEF }), { reply: true });
  assert.ok(short.includes(SHORT), short);
  assert.doesNotMatch(short, /For you|Full reply|Caveats/);

  const plain = card(reply(), { reply: true });
  assert.match(plain, /Finding 9/);
  assert.doesNotMatch(plain, /For you|Caveats/);
});

test("a conversation opens on the newest brief, with each earlier reply on one line that keeps its request", () => {
  const replies = [
    reply({ text: "The build failed. Error 7 in the log.", brief: { outcome: "The build failed.", needsYou: "Add a certificate.", watchOut: null }, deliveryReason: "interrupted" }),
    reply({ text: "The certificate works.\n\nUploading now." }),
    reply({ text: SHORT, brief: BRIEF }),
  ];
  const html = group(replies, { reply: true });
  // Alone, this newest reply shows as written. In a conversation its brief leads at any length.
  assert.ok(replyIsShort(SHORT));
  assert.ok(html.includes(BRIEF.outcome));
  assert.match(html, />Full reply</);
  const [later, earliest] = [html.indexOf("The certificate works."), html.indexOf("The build failed.")];
  assert.ok(later >= 0 && earliest >= 0, "both earlier replies are listed");
  assert.ok(later < earliest, "newest first");
  assert.match(html, /For you: Add a certificate\./);
  assert.match(html, /<details>/);
  assert.match(html, />Mark 3 read</);
  assert.match(html, />Show 3 originals</);
  assert.doesNotMatch(html, /Caveats|References|Conflicting updates|Local preview|local preview|Automatic summaries are on|AI summary/);

  // Each cut-off reply says so where its text is, not only the newest.
  const cutOff = /longer than the inbox keeps/g;
  assert.equal(html.match(cutOff), null);
  const cut = group(replies.map((item) => ({ ...item, truncated: true })), { reply: true });
  assert.equal(cut.match(cutOff)?.length, 3);
  const gone = group(replies.map((item) => ({ ...item, sessionId: "sdk:gone", truncated: true })), { reply: true });
  assert.equal(gone.match(cutOff), null, "never points at a conversation that is not there");
  assert.equal(gone.match(/history is no longer available/g)?.length, 3);

  // Without a brief on the newest reply its own text leads.
  const written = group([replies[0]!, reply()], { reply: true });
  assert.match(written, /Finding 9/);
  assert.doesNotMatch(written, />Full reply</);
});

test("a cut-off earlier reply says so under its own text", () => {
  const html = group([reply({ text: "Older text.", truncated: true }), reply({ text: SHORT, brief: BRIEF })], { reply: true });
  const opened = html.match(/<details>.*?<\/details>/gs) ?? [];
  assert.equal(opened.length, 1);
  assert.match(opened[0]!, /<div class="markdown">.*Older text\..*<\/div><p class="inbox-line dim">\s*This reply is longer than the inbox keeps\./s);
  assert.doesNotMatch(html.replace(opened[0]!, ""), /longer than the inbox keeps/, "the newest reply is whole");
});

test("off, a stored brief is not drawn and every card reads as it did, whatever Report briefs says", () => {
  const plain = reply({ deliveryReason: "interrupted" });
  const briefed = { ...plain, brief: BRIEF };
  for (const flags of [{}, { report: true }, { reply: true, focused: false }]) {
    assert.equal(card(briefed, flags), card(plain, flags), JSON.stringify(flags));
  }
  const older = reply({ text: "The build failed." });
  for (const flags of [{}, { report: true }]) {
    assert.equal(group([older, { ...plain, filedAt: 9e6, brief: BRIEF }], flags), group([older, { ...plain, filedAt: 9e6 }], flags));
  }
  assert.match(card(briefed, {}), /Caveats/);
  assert.match(group([older, briefed], {}), /Local preview/);
});
