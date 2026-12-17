/**
 * What a session may read of a run: the operator's record without the findings CodeRabbit could not
 * verify. The dashboard keeps them (card, chip, labelled block); the MCP routes a session reads
 * through pass their answer here first.
 *
 * Structural rather than path-based, so the same rule holds wherever a recorded review summary
 * appears (an attempt's output, an event payload, a nested detail). A summary loses its
 * `unverified` count and titles, and the outcome that holds it loses its operator-facing `warning`.
 */
/**
 * The safe wording a session reads in place of a diagnostic that speaks of unverified findings: it says the
 * review did not complete consistently and where the cause is, and nothing about their count or shape.
 */
export const SESSION_SAFE_INCOMPLETE = "CodeRabbit's review did not complete consistently. The cause is recorded for the operator";
// A diagnostic sentence is a run of text between periods and line breaks. One that is about CodeRabbit AND
// unverified findings is replaced whole. Segmenting with a single character class is linear in the string
// (an alternation of nested wildcards is not, on a long string with no period), and this runs over every
// string in a run record, some of them large.
const SENTENCE = /[^.\n]+/g;
// Only fields that carry a diagnostic are rewritten. A verified finding's own text (a comment, a quote, a
// rationale, a command's output) may legitimately mention both words and is the session's to read.
const DIAGNOSTIC_KEYS: ReadonlySet<string> = new Set(["diagnostic", "error", "reason", "detail", "diagnosticError"]);
// Any appearance of the word, inside a field name too (`unverifiedFindings`), not only the standalone word.
const aboutUnverified = (sentence: string): boolean => sentence.includes("CodeRabbit") && /unverified/i.test(sentence);
const redactSentences = (text: string): string =>
  /unverified/i.test(text) ? text.replace(SENTENCE, (sentence) => aboutUnverified(sentence) ? SESSION_SAFE_INCOMPLETE : sentence) : text;

function isReviewSummary(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && "comparison" in value && "counts" in value && "diagnostic" in value;
}

export function redactUnverifiedForSession<T>(value: T): T {
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const record = node as Record<string, unknown>;
    if (isReviewSummary(record)) {
      delete record.unverified;
      delete record.unverifiedTitles;
    } else if (isReviewSummary(record.review) && ((record.review as Record<string, unknown>).unverified ?? 0) !== 0) {
      // Checked before the summary's own fields are cleared below: the warning exists only to
      // announce that count.
      delete record.warning;
    }
    for (const [key, child] of Object.entries(record)) {
      // Diagnostics, attempt errors and event payloads carry the cause as prose, counts included.
      if (typeof child === "string") { if (DIAGNOSTIC_KEYS.has(key)) record[key] = redactSentences(child); }
      else walk(child);
    }
  };
  walk(value);
  return value;
}

/** The same rule over a JSON response body. A body that is not JSON passes through untouched. */
export async function redactUnverifiedResponse(response: Response): Promise<Response> {
  // Only a JSON body can carry a recorded review. Everything else (an image, a download) is returned as it
  // is: reading it as text would rewrite its bytes.
  if (!response.ok || !/\bjson\b/i.test(response.headers.get("content-type") ?? "")) return response;
  const text = await response.text();
  const headers = { "content-type": response.headers.get("content-type") ?? "application/json" };
  try {
    return new Response(JSON.stringify(redactUnverifiedForSession(JSON.parse(text))), { status: response.status, headers });
  } catch {
    return new Response(text, { status: response.status, headers });
  }
}
