import type { TranscriptMessage } from "@shared/types.ts";
import { formatTranscriptBody, formatTranscriptMessage } from "./prompt.ts";

const CAP = 60_000;
const NOTICE = "… (transcript excerpt; some turns, text or tool calls omitted) …";
const SEPARATOR = "\n\n";

type Source = { turn: number; body: string };

// These hints rank display excerpts only. Both the source text and any claimed
// revision or outcome stay inside the verifier's untrusted evidence section.
// A command-line option, a bare sha or a polling filter such as {"status":"running"}
// does not by itself describe a CI or Inspector result.
const OUTCOME = "green|clean|passed|passing|success(?:ful)?|succeeded|failed|failure|blocked|pending|cancelled|canceled|skipped|neutral|timed[ _-]out";
function reportedOutcome(subject: string): RegExp {
  return new RegExp(`(?:${subject})(?:\\s+(?:is|was|are|were|status|verdict|result))?[\\s:=,-]+(?:${OUTCOME})\\b|\\b(?:${OUTCOME})\\s+(?:${subject})\\b`, "i");
}
const CI_REPORT = reportedOutcome("CI\\b|\\bchecks?");
const INSPECTOR_REPORT = reportedOutcome("Inspector\\b");
const STRUCTURED_REPORT = new RegExp(`"(?:conclusion|verdict)"\\s*:\\s*"(?:${OUTCOME})"`, "i");
const REPORT_PATTERNS = [
  ["ci", CI_REPORT], ["inspector", INSPECTOR_REPORT], ["structured", STRUCTURED_REPORT],
] as const;

function reportKinds(text: string): string[] {
  const kinds = [];
  for (const [kind, pattern] of REPORT_PATTERNS) {
    if (pattern.test(text) && (kind !== "structured" || !kinds.length)) kinds.push(kind);
  }
  return kinds;
}

// A single large reply must leave room for the request and other report turns.
// Read its full sanitized prose before choosing bounded passages around the
// latest outcomes. Overlapping passages are emitted once, in source order.
function assistantProse(text: string): string {
  const body = formatTranscriptBody({ tools: [], text }, text.length);
  const passage = 2_048;
  if (body.length <= 2 * passage) return body;
  const starts = [0, body.length - passage];
  for (const [, pattern] of REPORT_PATTERNS) {
    let latest: number | undefined;
    for (const match of body.matchAll(new RegExp(pattern, "ig"))) latest = match.index;
    if (latest !== undefined) starts.push(Math.max(0, latest - passage / 2));
  }
  let excerpt = "";
  let end = 0;
  for (const start of starts.sort((a, b) => a - b)) {
    if (start > end) excerpt += " … ";
    excerpt += body.slice(Math.max(start, end), start + passage);
    end = start + passage;
  }
  return excerpt;
}

function excerpt(messages: TranscriptMessage[]): string {
  const sources: Source[] = [];
  const prose = new Map<number, Source>();
  const operator: Source[] = [];
  const reports: { source: Source; kinds: string[] }[] = [];

  function record(turn: number, body: string, kinds: string[]) {
    const source = { turn, body };
    sources.push(source);
    if (kinds.length) reports.push({ source, kinds });
    return source;
  }
  for (const [i, message] of messages.entries()) {
    for (const tool of message.tools) {
      const body = formatTranscriptBody({ tools: [tool], text: "" });
      // A complete call is indivisible.
      if (body.length > CAP - NOTICE.length) continue;
      record(i, body, message.role === "assistant" ? reportKinds(tool.input ?? "") : []);
    }
    const body = message.role === "assistant" ? assistantProse(message.text)
      : formatTranscriptBody({ tools: [], text: message.text });
    if (!body) continue;
    const source = record(i, body, message.role === "assistant" ? reportKinds(body) : []);
    prose.set(i, source);
    if (message.role === "user" && !message.origin && !message.originUnresolved) operator.push(source);
  }

  // A source is charged once, with one role label and separator per selected
  // turn. Selection order encodes priority; output order always follows the log.
  const selected = new Map<Source, string>();
  const turns = new Set<number>();
  let remaining = CAP - NOTICE.length;
  function keep(source: Source | undefined) {
    if (!source) return false;
    if (selected.has(source)) return true;
    const overhead = turns.has(source.turn) ? 0 : SEPARATOR.length + messages[source.turn]!.role.length + 2;
    const cost = overhead + source.body.length;
    if (cost > remaining) return false;
    remaining -= cost;
    selected.set(source, source.body);
    turns.add(source.turn);
    return true;
  }

  // Anchor the request and final reply, then reserve the newest reported
  // outcomes before spending space on older reports or routine activity.
  keep(operator[0]);
  keep(prose.get(messages.length - 1) ?? sources.at(-1));
  reports.reverse();
  const covered = new Set<string>();
  for (const { source, kinds } of reports) {
    if (kinds.some(kind => !covered.has(kind)) && keep(source)) {
      for (const kind of kinds) covered.add(kind);
    }
  }
  keep(prose.get(0));
  keep(prose.get(1));
  for (const source of operator) keep(source);

  // Every ordinary operator excerpt has had its turn. Long instructions can
  // now reclaim unused space without crowding out shorter clarifications.
  for (const source of operator) {
    if (!selected.has(source) || !remaining) continue;
    const expanded = formatTranscriptBody({ tools: [], text: messages[source.turn]!.text }, CAP);
    const budget = source.body.length + remaining;
    const body = expanded.length <= budget ? expanded : expanded.slice(0, budget - 1) + "…";
    if (body.length <= source.body.length) continue;
    selected.set(source, body);
    remaining -= body.length - source.body.length;
  }
  for (const { source } of reports) keep(source);
  for (let i = sources.length - 1; i >= 0; i--) keep(sources[i]);

  const output = [NOTICE];
  let lastTurn = -1;
  for (const source of sources) {
    const body = selected.get(source);
    if (body === undefined) continue;
    if (source.turn !== lastTurn) {
      output.push(SEPARATOR, `[${messages[source.turn]!.role}]`);
      lastTurn = source.turn;
    }
    output.push(body);
  }
  return output.join("");
}

export function verifierTranscript(messages: TranscriptMessage[]): { text: string; truncated: boolean } {
  if (!messages.length) return { text: "(no transcript turns for this item)", truncated: false };
  const ordinary: string[] = [];
  let length = 0;
  for (const message of messages) {
    const turn = formatTranscriptMessage(message, message.text.length);
    length += turn.length + (ordinary.length ? SEPARATOR.length : 0);
    if (length > CAP) return { text: excerpt(messages), truncated: true };
    ordinary.push(turn);
  }
  return { text: ordinary.join(SEPARATOR), truncated: false };
}
