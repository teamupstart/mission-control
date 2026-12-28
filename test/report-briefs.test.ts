import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mkReport, reportCardProps } from "./helpers/report-fixture.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// `report-briefs`: the agent that posts a report writes what the operator reads first, and the
// inbox shows that instead of sentences picked out of the body by their wording.
//
// What is at stake is that a brief is only ever the agent's own words: required from a session
// that was told about it, optional from one that was not, bounded by what the operator reads, kept
// across a restart, and never invented for a report that came without one.

const home = tempDir("mission-report-briefs-");
process.env.MISSION_HOME = join(home, "state");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReportManager } = await import("../src/server/reports.ts");
const { readReportGuidance } = await import("../src/server/report-guidance.ts");
const { FOCUSED_INBOX_FLAG_ID, REPORT_BRIEFS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { buildReplyGroupLocalSummary, inboxListPreview, inboxListSnippet } = await import("../src/shared/inbox/index.ts");
const { PostReportBodySchema, ReportBriefSchema } = await import("../src/shared/protocol.ts");
const { REPORT_BRIEF_GUIDANCE, REPORT_BRIEF_LIMITS, REPORT_GUIDANCE, followUpIntent, reportReplyText } = await import("../src/shared/reports.ts");
const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
const { ReportCard } = await import("../src/web/components/ReportCard.tsx");
const { foldAttention } = await import("../src/web/lib/attention.ts");
const { inboxSplitEntries } = await import("../src/web/lib/inbox-split.ts");

type ReviewManager = import("../src/server/reviews.ts").ReviewManager;
type TaskManager = import("../src/server/tasks.ts").TaskManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const setFlags = (focused: boolean, briefs: boolean) => {
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: focused });
  applyFeatureFlagIntent({ kind: "flag", id: REPORT_BRIEFS_FLAG_ID, enabled: briefs });
};
beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
  setFlags(true, true);
});

const BRIEF = {
  outcome: "The nightly import works again.",
  needsYou: "Merge [the fix](https://example.com/pr/42) before 6pm.",
  watchOut: "Tonight's import still runs the old code until it is merged.",
};
// Five sentences the old preview calls caveats, none of which the operator has to act on.
const BODY = [
  "Fixed the nightly import. It had been dropping rows since Tuesday.",
  "However, the retry path was not changed.",
  "The old job failed twice last week.",
  "It does not affect exports.",
  "The staging copy remains on the previous version.",
  "Warning text in the log is expected.",
].join(" ");

test("a brief's lines are bounded by what the operator reads, not by their link addresses", () => {
  const address = `https://example.com/${"a".repeat(400)}`;
  const linked = ReportBriefSchema.parse({ outcome: `Merged [the fix](${address}).`, needsYou: "" });
  assert.ok(linked.outcome.length > REPORT_BRIEF_LIMITS.outcome);

  const atLimit = { outcome: "o".repeat(REPORT_BRIEF_LIMITS.outcome), needsYou: "n".repeat(REPORT_BRIEF_LIMITS.needsYou), watchOut: "w".repeat(REPORT_BRIEF_LIMITS.watchOut) };
  assert.equal(ReportBriefSchema.safeParse(atLimit).success, true);
  for (const line of ["outcome", "needsYou", "watchOut"] as const) {
    assert.equal(ReportBriefSchema.safeParse({ ...atLimit, [line]: `${atLimit[line]}x` }).success, false, line);
  }
  assert.equal(ReportBriefSchema.safeParse({ outcome: `Done [x](https://example.com/${"a".repeat(REPORT_BRIEF_LIMITS.raw)})`, needsYou: "" }).success, false);
});

test("a brief has to say what happened and whether the operator is needed; a warning is optional", () => {
  assert.equal(ReportBriefSchema.safeParse({ outcome: "  \n ", needsYou: "" }).success, false);
  assert.equal(ReportBriefSchema.safeParse({ outcome: "Done." }).success, false);
  assert.deepEqual(ReportBriefSchema.parse({ outcome: " Done\n and  checked. ", needsYou: "" }), { outcome: "Done and checked.", needsYou: "" });
  // A session started before the preview was on has a tool that never sends one.
  assert.equal(PostReportBodySchema.safeParse({ env: {}, title: "t", body: "b" }).success, true);
  assert.equal(PostReportBodySchema.safeParse({ env: {}, title: "t", body: "b", brief: { outcome: "" , needsYou: "" } }).success, false);
});

test("a posted brief is stored and read back after a restart; blanks are none and an unreadable one is absent", async () => {
  const registry = new Registry();
  const reports = new ReportManager(registry);
  const session = mkSession({ id: "s-brief" });
  const full = await reports.post(session, { title: "Import fixed", body: BODY, brief: BRIEF });
  assert.deepEqual(full.brief, BRIEF);
  const quiet = await reports.post(session, { title: "Audit", body: "b", brief: { outcome: "No gaps found.", needsYou: "", watchOut: "" } });
  assert.deepEqual(quiet.brief, { outcome: "No gaps found.", needsYou: null, watchOut: null });
  const without = await reports.post(session, { title: "Older tool", body: "b" });
  assert.equal("brief" in without, false);
  const damaged = await reports.post(session, { title: "Damaged", body: "b", brief: BRIEF });
  const retyped = await reports.post(session, { title: "Retyped", body: "b", brief: BRIEF });
  reports.stop();
  openDb().prepare("UPDATE reports SET brief_json = '{oops' WHERE id = ?").run(damaged.id);
  openDb().prepare("UPDATE reports SET brief_json = '{\"outcome\":7}' WHERE id = ?").run(retyped.id);
  closeDb();

  const reopened = new ReportManager(new Registry());
  after(() => reopened.stop());
  const read = new Map(reopened.listForSession("s-brief").map((report) => [report.title, report.brief]));
  assert.deepEqual(read.get("Import fixed"), BRIEF);
  assert.deepEqual(read.get("Audit"), quiet.brief);
  for (const title of ["Older tool", "Damaged", "Retyped"]) assert.equal(read.get(title), undefined, title);
});

test("a database from before briefs gains the column with its reports intact and no brief invented", () => {
  const db = openDb();
  db.prepare(`INSERT INTO reports (id, session_id, author_key, author_name, title, body, root_id, version, created_at, root_created_at)
    VALUES ('r-old', 's-old', 'session:s-old', 'Old', 'Before briefs', ?, 'r-old', 1, 5, 5)`).run(BODY);
  db.exec("ALTER TABLE reports DROP COLUMN brief_json; PRAGMA user_version = 188;");
  closeDb();
  const reports = new ReportManager(new Registry());
  after(() => reports.stop());
  const [old] = reports.listForSession("s-old");
  assert.equal(old?.body, BODY);
  assert.equal(old?.brief, undefined);
});

test("new sessions are told about the brief only while Report briefs and Focused Inbox are both on", () => {
  assert.equal(readReportGuidance().brief, REPORT_BRIEF_GUIDANCE);
  setFlags(true, false);
  assert.equal(readReportGuidance().brief, undefined);
  setFlags(false, true);
  assert.equal(readReportGuidance().brief, undefined);
});

type Tool = { description: string; schema: { properties?: Record<string, unknown>; required?: string[] } };
type Post = (args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;

/** The `post_report` tool of a real MCP child, started as `sessionId` against `listener` as its daemon. */
async function withChild(
  listener: RequestListener,
  { token, sessionId }: { token: string; sessionId: string },
  check: (tool: Tool, post: Post) => Promise<void>,
): Promise<void> {
  const daemon = createServer(listener);
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client({ name: "report-briefs", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
      env: {
        ...process.env, MISSION_HOME: home, HARNESS_HOME: home, MISSION_API_TOKEN: token,
        MISSION_PORT: String(address.port), MISSION_SESSION_ID: sessionId,
      } as Record<string, string>,
      stderr: "inherit",
    }));
    const tool = (await client.listTools()).tools.find(({ name }) => name === "post_report");
    assert.ok(tool);
    await check({ description: tool.description ?? "", schema: tool.inputSchema }, async (args) => {
      const result = await client.callTool({ name: "post_report", arguments: args });
      const text = (result.content as { text: string }[]).map((item) => item.text).join("\n");
      return { isError: Boolean(result.isError), text };
    });
  } finally {
    await client.close();
    daemon.closeAllConnections();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
  }
}

/** The tool against a stub daemon that answers its guidance read with `guidance` and records each post. */
async function withTool(
  guidance: Record<string, unknown>,
  check: (tool: Tool, post: (args: Record<string, unknown>) => Promise<{ isError: boolean; text: string; sent: Record<string, unknown>[] }>) => Promise<void>,
): Promise<void> {
  const sent: Record<string, unknown>[] = [];
  await withChild((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const reply = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (req.url === "/mcp/reports/guidance") return reply(guidance);
      if (req.url !== "/mcp/reports") return res.writeHead(404).end("unexpected");
      sent.push(JSON.parse(raw) as Record<string, unknown>);
      reply({ receipt: "Report r-1 posted." });
    });
  }, { token: "stub-token", sessionId: "sdk:report-briefs" }, (tool, post) => check(tool, async (args) => {
    const from = sent.length;
    return { ...await post(args), sent: sent.slice(from) };
  }));
}

test("through the daemon's own routes, the flags decide the tool and a brief it sends is the one stored", async () => {
  const registry = new Registry();
  const session = registry.registerSdkSession({
    id: "sdk:brief-route", agent: "claude", name: "brief route", cwd: "/repo/brief-route", agentSessionId: "agent:brief-route",
  });
  const reports = new ReportManager(registry);
  after(() => reports.stop());
  const app = buildApp({ registry, reviews: {} as ReviewManager, tasks: {} as TaskManager, queues: {} as QueueManager, reports });
  const token = ensureToken();
  const caller = { token, sessionId: session.id };
  const guidance = async () => {
    const res = await app.request("/mcp/reports/guidance", { headers: { host: "127.0.0.1:7317", "x-harness-token": token } });
    assert.equal(res.status, 200);
    return await res.json() as { brief?: boolean };
  };

  assert.equal((await guidance()).brief, true);
  await withChild(getRequestListener(app.fetch), caller, async ({ schema }, post) => {
    assert.ok(schema.required?.includes("brief"));
    const posted = await post({ title: "Import fixed", body: BODY, brief: BRIEF });
    assert.equal(posted.isError, false, posted.text);
  });
  assert.deepEqual(reports.listForSession(session.id).map((report) => report.brief), [BRIEF]);

  // Report briefs on without Focused Inbox: no card would draw a brief, so none is asked for.
  setFlags(false, true);
  assert.equal("brief" in await guidance(), false);
  await withChild(getRequestListener(app.fetch), caller, async ({ schema }, post) => {
    assert.equal(schema.properties?.brief, undefined);
    const posted = await post({ title: "No brief asked for", body: BODY });
    assert.equal(posted.isError, false, posted.text);
  });
  assert.equal(reports.listForSession(session.id).find((report) => report.title === "No brief asked for")?.brief, undefined);
});

test("a session told about briefs must send one, and what it sends reaches the daemon", async () => {
  await withTool({ guidance: REPORT_GUIDANCE, brief: true }, async ({ description, schema }, post) => {
    assert.ok(description.includes(REPORT_BRIEF_GUIDANCE), description);
    assert.ok(schema.required?.includes("brief"));
    const brief = schema.properties?.brief as { properties: Record<string, { type?: string; description?: string }>; required: string[] };
    assert.deepEqual(brief.required, ["outcome", "needsYou"]);
    for (const line of ["outcome", "needsYou", "watchOut"]) {
      assert.equal(brief.properties[line]?.type, "string", `${line} is advertised as text`);
      assert.match(brief.properties[line]?.description ?? "", /characters/, `${line} states its length`);
    }

    const missing = await post({ title: "Import fixed", body: BODY });
    assert.equal(missing.isError, true);
    assert.deepEqual(missing.sent, []);
    const long = await post({ title: "Import fixed", body: BODY, brief: { ...BRIEF, outcome: "o".repeat(REPORT_BRIEF_LIMITS.outcome + 1) } });
    assert.equal(long.isError, true);
    assert.match(long.text, /at most 280 characters, counting a link as its label/);
    assert.deepEqual(long.sent, []);

    const posted = await post({ title: "Import fixed", body: BODY, brief: BRIEF });
    assert.equal(posted.isError, false, posted.text);
    assert.deepEqual(posted.sent.map((body) => body.brief), [BRIEF]);
  });
});

test("a session not told about briefs has the same tool as before", async () => {
  await withTool({ guidance: REPORT_GUIDANCE }, async ({ description, schema }, post) => {
    assert.ok(!description.includes(REPORT_BRIEF_GUIDANCE));
    assert.equal(schema.properties?.brief, undefined);
    const posted = await post({ title: "Import fixed", body: BODY });
    assert.equal(posted.isError, false, posted.text);
    assert.equal("brief" in posted.sent[0]!, false);
  });
});

test("a list row leads with what the operator has to do, then what happened, then the opening text", () => {
  assert.equal(inboxListSnippet(BODY, "detailed", "Import fixed", BRIEF), "For you: Merge the fix before 6pm.");
  assert.equal(inboxListSnippet(BODY, "detailed", "Import fixed", { ...BRIEF, needsYou: null }), BRIEF.outcome);
  const opening = inboxListSnippet(BODY, "concise", "Import fixed");
  assert.ok(opening?.startsWith("Fixed the nightly import. It had been dropping rows since Tuesday."));
  assert.ok(opening!.length <= 120);
  assert.equal(inboxListSnippet("Import fixed.", "concise", "Import fixed."), null, "never only the title again");
  assert.equal(inboxListSnippet("Import fixed. Rows are back.", "concise", "Import fixed."), "Rows are back.");
  for (const structured of ["```\nimported 40 rows\n```", "| Row | State |\n| --- | --- |\n| 1 | back |"]) {
    assert.equal(inboxListSnippet(structured, "concise", "Import fixed"), "Formatted code or table");
    assert.equal(inboxListSnippet(structured, "concise", "Import fixed"), inboxListPreview(structured, "concise", "Import fixed"));
    assert.equal(inboxListSnippet(structured, "concise", "Formatted code or table"), null, "never only the title again");
  }
});

test("the list rows follow the preview, and a change of the preview reaches a report already drawn", () => {
  const report = mkReport({ id: "r-row", title: "Import fixed", body: BODY, brief: BRIEF });
  const fold = foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [report] });
  const row = (options: Parameters<typeof inboxSplitEntries>[3]) => JSON.stringify(inboxSplitEntries(fold, [], null, options));
  const on = { focusedInbox: true, writtenDetail: "concise", reportBriefs: true } as const;
  assert.match(row(on), /For you: Merge the fix before 6pm\./);
  assert.doesNotMatch(row({ ...on, reportBriefs: false }), /For you:/);
  assert.match(row(on), /For you: Merge the fix before 6pm\./);
  assert.doesNotMatch(row({ ...on, focusedInbox: false }), /For you:/);
});

test("a single reply's row opens with its own text; without the preview it is unchanged", () => {
  const reply = {
    id: "req-1", sessionId: "s-1", taskId: null, repository: null,
    author: { key: "session:s-1", name: "Finch", residentProfileId: null },
    text: BODY, filedAt: 1000, truncated: false, playable: false, voiceId: "neural:default",
    channel: "voice" as const, followUpTaskId: null,
  };
  const before = buildReplyGroupLocalSummary([reply], "concise", false);
  const written = buildReplyGroupLocalSummary([reply], "concise", true);
  assert.equal(before.listPreview, inboxListPreview(BODY, "concise", before.listTitle));
  assert.equal(written.listPreview, inboxListSnippet(BODY, "concise", written.listTitle));
  assert.deepEqual({ ...written, listPreview: null }, { ...before, listPreview: null });

  // Toggled over the same reply, the list row changes each time: its cached summary is per setting.
  const fold = foldAttention({ sessions: [], reviews: [], ensembles: [], voiceReplies: [reply], focusedInbox: true });
  const preview = (reportBriefs: boolean) => {
    const rows = inboxSplitEntries(fold, [], null, { focusedInbox: true, writtenDetail: "concise", reportBriefs });
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.ok(row?.type === "item");
    return row.preview;
  };
  assert.notEqual(before.listPreview, written.listPreview);
  assert.deepEqual([false, true, false, true].map(preview), [before, written, before, written].map((summary) => summary.listPreview));
});

test("a conversation of several replies is summarized the same with the preview on or off", () => {
  const replies = ["First pass finished.", BODY].map((text, index) => ({
    id: `req-${index}`, sessionId: "s-1", taskId: null, repository: null,
    author: { key: "session:s-1", name: "Finch", residentProfileId: null },
    text, filedAt: 1000 + index, truncated: false, playable: false, voiceId: "neural:default",
    channel: "voice" as const, followUpTaskId: null,
  }));
  for (const detail of ["concise", "detailed"] as const) {
    assert.deepEqual(buildReplyGroupLocalSummary(replies, detail, true), buildReplyGroupLocalSummary(replies, detail, false));
  }
});

test("a reply and a follow-up restate the brief the operator was answering", () => {
  const report = mkReport({ id: "r-7", title: "Import fixed", body: BODY, brief: { ...BRIEF, watchOut: null } });
  const lines = `Import fixed\n\n${BRIEF.outcome}\nFor the operator: ${BRIEF.needsYou}\n\n${BODY}`;
  assert.ok(reportReplyText(report, "Merged.", 60_000).includes(lines));
  assert.ok(followUpIntent(report, "Merge it.").includes(lines));
  assert.ok(!reportReplyText(report, "Merged.", 60_000).includes("Watch out"));
});

const card = (report: ReturnType<typeof mkReport>, briefs: boolean, focused = true) => renderToStaticMarkup(
  createElement(
    FeatureFlagsContext.Provider,
    { value: { enableAll: false, overrides: { [FOCUSED_INBOX_FLAG_ID]: focused, [REPORT_BRIEFS_FLAG_ID]: briefs } } },
    createElement(ReportCard, { report, open: true, ...reportCardProps(), now: 1 }),
  ),
);

test("a briefed report shows its three lines, its link, and no extracted boxes", () => {
  const html = card(mkReport({ id: "r-a", body: BODY, brief: BRIEF }), true);
  assert.match(html, /The nightly import works again\./);
  assert.match(html, /<dt>For you<\/dt>/);
  assert.match(html, /href="https:\/\/example\.com\/pr\/42"/);
  assert.match(html, /<dt>Watch out<\/dt>/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, />Full report</);
  assert.doesNotMatch(html, /Caveats|References|Show full text|retry path was not changed/);

  const quiet = card(mkReport({ id: "r-b", body: BODY, brief: { ...BRIEF, needsYou: null, watchOut: null } }), true);
  assert.match(quiet, /Nothing needed\./);
  assert.doesNotMatch(quiet, /Watch out/);
});

test("a report without a brief shows all its text as written, in order, with no extracted boxes", () => {
  const html = card(mkReport({ id: "r-c", body: BODY }), true);
  assert.ok(html.includes(BODY.replaceAll("'", "&#x27;")), html);
  assert.doesNotMatch(html, /Caveats|References|For you/);
});

test("with either flag off, a stored brief is not drawn and the report reads as it did", () => {
  const plain = mkReport({ id: "r-d", body: BODY });
  const briefed = { ...plain, brief: BRIEF };
  assert.equal(card(briefed, false), card(plain, false));
  assert.match(card(briefed, false), /Caveats/);
  assert.equal(card(briefed, true, false), card(plain, false, false));
});
