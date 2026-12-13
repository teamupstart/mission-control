// The by-hand, real-model pass over Copilot's eval set (`docs/copilot.md#answer-quality`).
//
// It SPENDS MODEL TOKENS: every question is a real turn of the running Copilot. It is never run in
// CI, and it refuses to start without `--spend-tokens`, which stands for the operator's approval of
// the spend. CI checks only the set's structure (`test/copilot-eval.test.ts`).
//
//   node --import tsx scripts/copilot-eval.ts --spend-tokens [--url http://127.0.0.1:7317] [--session <id>] [--out <file>]
//
// It asks a live Copilot (the `copilot` preview on, Copilot running) each question in turn, in one
// conversation, waits for the answer, and writes a Markdown report. Each answer is scored
// automatically on citations: a how-to row passes provisionally when it cites one of its expected
// `docs/...#anchor` keys, and a trap when it also states a negative. Whether the answer is correct
// is the operator's call: the report puts each answer beside the expected one. The mark is at
// least 90% of rows passing, with every answer citing a doc anchor.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { renderCopilotDocsIndex } from "./copilot-knowledge.ts";

interface EvalRow { id: string; kind: "how-to" | "trap"; question: string; expected: string; citations: string[] }
interface EvalSet { passMark: number; rows: EvalRow[] }
interface SessionRow { id: string; name?: string; state: string; task?: { kind?: string } | null; workCycle?: { active: boolean } | null }

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

if (!args.includes("--spend-tokens")) {
  console.error("copilot-eval asks a real model 36 questions and spends tokens. Run it only with the operator's approval, and pass --spend-tokens.");
  process.exit(2);
}

const base = flag("--url") ?? `http://127.0.0.1:${process.env.MISSION_PORT ?? "7317"}`;
const out = flag("--out") ?? join(tmpdir(), `copilot-eval-${Date.now()}.md`);
const ANSWER_TIMEOUT_MS = 5 * 60_000;
const CITATION = /docs\/[a-z0-9-]+\.md#[\p{L}\p{N}_-]+/gu;
const NEGATIVE = /\b(there is none|there isn't one|does not|doesn't|can't|cannot|not possible|no shortcut)\b/i;

async function get<T>(path: string): Promise<T> {
  const response = await fetch(`${base}${path}`);
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

async function copilotSession(): Promise<SessionRow> {
  const sessions = await get<SessionRow[]>("/api/sessions");
  const named = flag("--session");
  const found = named
    ? sessions.find((session) => session.id === named)
    : sessions.find((session) => session.task?.kind === "resident" && /copilot/i.test(session.name ?? ""));
  if (!found) throw new Error("No live Copilot session. Turn the copilot preview on, wait for Copilot to start, or pass --session.");
  return found;
}

/**
 * The answer to one question: the assistant text that follows the question in the transcript.
 *
 * Bound to this question, not to whatever cycle finishes next. The transcript's size is recorded
 * before the send and only what was written after it is read, and the answer must follow the
 * question's own message there. An earlier cycle that completes while the question still waits in
 * the buffer therefore never counts, and an answer with no text is "" rather than the previous
 * question's reply.
 */
async function ask(sessionId: string, question: string): Promise<string> {
  const id = encodeURIComponent(sessionId);
  const { size } = await get<{ size: number | null }>(`/api/sessions/${id}/transcript/size`);
  if (size === null) throw new Error("Copilot's transcript is not readable");
  const sent = await fetch(`${base}/api/sessions/${id}/inject`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: question, buffer: true }),
  });
  if (!sent.ok) throw new Error(`the question was not delivered (${sent.status}): ${await sent.text()}`);
  const deadline = Date.now() + ANSWER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await delay(2_000);
    const session = (await get<SessionRow[]>("/api/sessions")).find((candidate) => candidate.id === sessionId);
    if (session?.state !== "idle" || session.workCycle?.active) continue;
    const window = await get<{ messages: { role: string; text: string }[] }>(`/api/sessions/${id}/transcript?since=${size}`);
    const asked = window.messages.findIndex((message) => message.role === "user" && message.text.includes(question));
    // The question has not reached the conversation yet: a cycle that just ended was an earlier one.
    if (asked < 0) continue;
    const replies = window.messages.slice(asked + 1).filter((message) => message.role === "assistant" && message.text.trim());
    return replies.at(-1)?.text ?? "";
  }
  throw new Error(`no answer within ${ANSWER_TIMEOUT_MS / 60_000} minutes`);
}

const set = JSON.parse(readFileSync(new URL("../test/fixtures/copilot-eval.json", import.meta.url), "utf8")) as EvalSet;
// A citation counts only when it names a real heading: an invented `docs/...#anchor` satisfies
// neither a row nor the every-answer-cites gate.
const docKeys = new Set(renderCopilotDocsIndex().sections.map((section) => section.key));
const session = await copilotSession();
const results: { row: EvalRow; answer: string; cited: string[]; unresolved: string[]; citesExpected: boolean; pass: boolean }[] = [];
for (const row of set.rows) {
  process.stdout.write(`${row.id} ${row.question} ... `);
  let answer: string;
  try {
    answer = await ask(session.id, row.question);
  } catch (error) {
    answer = `(no answer: ${error instanceof Error ? error.message : String(error)})`;
  }
  const named = [...new Set(answer.match(CITATION) ?? [])];
  const cited = named.filter((key) => docKeys.has(key));
  const unresolved = named.filter((key) => !docKeys.has(key));
  const citesExpected = cited.some((key) => row.citations.includes(key));
  const pass = citesExpected && (row.kind === "how-to" || NEGATIVE.test(answer));
  results.push({ row, answer, cited, unresolved, citesExpected, pass });
  console.log(pass ? "pass" : "check");
}

const passed = results.filter((result) => result.pass).length;
const everyCites = results.every((result) => result.cited.length > 0);
const rate = passed / results.length;
const meets = rate >= set.passMark && everyCites;
const report = [
  "# Copilot eval: real-model pass",
  "",
  `Run ${new Date().toISOString()} against ${base}, session ${session.id}.`,
  "",
  `Provisional score: ${passed} of ${results.length} (${Math.round(rate * 100)}%), mark ${Math.round(set.passMark * 100)}%. `
    + `Every answer cites a doc anchor: ${everyCites ? "yes" : "no"}. ${meets ? "Meets the mark" : "Below the mark"}, before the operator's correctness review.`,
  "",
  "Mark a provisional pass wrong when the answer is incorrect, and a check right when it cites an equivalent section.",
  "",
  ...results.flatMap(({ row, answer, cited, unresolved, pass }) => [
    `## ${row.id}: ${row.question}`,
    "",
    `- Provisional: ${pass ? "pass" : "check"}`,
    `- Expected: ${row.expected}`,
    `- Expected citation: ${row.citations.map((key) => `\`${key}\``).join(", ")}`,
    `- Cited: ${cited.length > 0 ? cited.map((key) => `\`${key}\``).join(", ") : "none"}`,
    ...(unresolved.length > 0 ? [`- Cited, but no such heading: ${unresolved.map((key) => `\`${key}\``).join(", ")}`] : []),
    "",
    answer.split("\n").map((line) => `> ${line}`).join("\n"),
    "",
  ]),
].join("\n");
writeFileSync(out, report);
console.log(`\n${passed}/${results.length} provisional passes; report written to ${out}`);
process.exitCode = meets ? 0 : 1;
