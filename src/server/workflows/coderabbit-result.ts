import type { ReviewChangedPaths } from "./review-comparison.ts";
import { z } from "zod";
import { CODERABBIT_SEVERITIES, CODERABBIT_UNVERIFIED_LABEL, type CodeRabbitSeverity } from "@shared/workflow.ts";

export const CODERABBIT_RESULT_LIMITS = { recordBytes: 256 * 1024, findings: 1000, unverifiedFindings: 1000, findingsBytes: 4 * 1024 * 1024, suggestions: 1000, reviewedFiles: 10_000 } as const;
const severities = [...CODERABBIT_SEVERITIES, "none"] as const;
const Finding = z.object({
  type: z.literal("finding"), severity: z.enum(severities), fileName: z.string().min(1).max(4000),
  title: z.string().optional(), comment: z.string().optional(), codegenInstructions: z.string().optional(),
  suggestions: z.union([z.string(), z.array(z.unknown()).max(CODERABBIT_RESULT_LIMITS.suggestions)]).optional(),
  startLine: z.number().int().positive().optional(), endLine: z.number().int().positive().optional(),
}).refine((v) => Boolean(v.title || v.comment || v.codegenInstructions), "Finding has no content");
/**
 * A finding CodeRabbit could not verify against the code (CLI 0.9.5). It carries NO severity,
 * so it can never be placed against the gate threshold: it is advisory by construction. Only
 * the fields the CLI documented are kept - nothing else from the vendor is retained.
 */
const UnverifiedFinding = z.object({
  type: z.literal("unverified_finding"), verificationUnavailable: z.literal(true),
  fileName: z.string().min(1).max(4000), comment: z.string().min(1),
  // Both ends are part of the documented shape (every real event carries them).
  startLine: z.number().int().positive(), endLine: z.number().int().positive(),
});
// Coverage arrives in one of two shapes: an `unreviewedFileCount` (CLI 0.9.1), or the list
// of `reviewedFiles` (later CLIs, which dropped the count). Either may be present; a
// completion with neither proves nothing about coverage and is never a complete review.
const Complete = z.object({
  type: z.literal("complete"), status: z.enum(["review_completed", "review_skipped"]),
  outcome: z.enum(["completed", "success", "completed_with_warnings", "failed"]).optional(),
  unreviewedFileCount: z.number().int().nonnegative().optional(),
  reviewedFiles: z.array(z.string().min(1).max(4000)).max(CODERABBIT_RESULT_LIMITS.reviewedFiles).optional(), reused: z.boolean().optional(),
  findings: z.number().int().nonnegative().optional(),
  // How many `unverified_finding` events the CLI says it sent. `message` is vendor prose and is never read.
  unverifiedFindings: z.number().int().nonnegative().optional(),
  gate: z.object({ threshold: z.enum(CODERABBIT_SEVERITIES), status: z.enum(["passed", "blocked", "incomplete"]), blockingFindings: z.number().int().nonnegative() }),
});
/** The schema field a record failed on: our own field names (never a value), so safe to show. */
function issueField(error: z.ZodError): string {
  const path = error.issues[0]?.path.map((part) => typeof part === "number" ? "[]" : String(part)).join(".");
  return path ? `field ${path}` : "record shape";
}
/** A path safe to show: relative, no traversal, no control characters. Otherwise null. */
function safeDisplayPath(path: string): string | null {
  return !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..") && !path.split("").some((character) => character.charCodeAt(0) < 32) ? path : null;
}
/**
 * What a failure event means, named for its own cause. Fixed wording only: the event's `message`
 * and `errorType` text are vendor prose and are never repeated. Every one is a problem the
 * operator fixes outside the review (login, wait, credits, connectivity), so each points at Setup
 * and the retained output; none spends a repair round.
 */
export const CODERABBIT_RATE_LIMIT = "CodeRabbit reported a rate limit. Wait for the vendor wait to pass before retrying; do not authorize credits automatically";
export const CODERABBIT_AUTH_PROBLEM = "CodeRabbit reported an authentication problem. Check the stored login in Settings > Setup";
export const CODERABBIT_USAGE_LIMIT = "CodeRabbit reported a usage or credit limit. Do not authorize credits automatically";
/** An action_required event with nothing more specific to say. */
export const CODERABBIT_OPERATOR_ACTION = "CodeRabbit reported that it needs operator action. Check the retained output; do not authorize credits automatically";
export const CODERABBIT_CONNECTION_FAILURE = "CodeRabbit reported a connection error it did not mark recoverable";
export const CODERABBIT_REPORTED_ERROR = "CodeRabbit reported an error. Check the retained output";
const OPERATOR_ACTION_DIAGNOSTICS: ReadonlySet<string> = new Set([
  CODERABBIT_RATE_LIMIT, CODERABBIT_AUTH_PROBLEM, CODERABBIT_USAGE_LIMIT, CODERABBIT_OPERATOR_ACTION, CODERABBIT_CONNECTION_FAILURE, CODERABBIT_REPORTED_ERROR,
]);
/** Whether a result diagnostic came from a vendor failure event, whose remedy is Setup rather than the retained output. */
export function isCodeRabbitOperatorActionDiagnostic(diagnostic: string): boolean {
  return OPERATOR_ACTION_DIAGNOSTICS.has(diagnostic);
}
function classifyFailureEvent(event: Record<string, unknown>): string {
  const kind = event.type === "status" ? String(event.status) : event.type === "error" ? String(event.errorType ?? "") : String(event.type);
  if (/rate.?limit/i.test(kind)) return CODERABBIT_RATE_LIMIT;
  if (/auth/i.test(kind)) return CODERABBIT_AUTH_PROBLEM;
  if (/usage|credit|quota/i.test(kind)) return CODERABBIT_USAGE_LIMIT;
  if (/action_required/i.test(kind)) return CODERABBIT_OPERATOR_ACTION;
  if (/connection/i.test(kind)) return CODERABBIT_CONNECTION_FAILURE;
  return CODERABBIT_REPORTED_ERROR;
}
export type CodeRabbitFinding = z.infer<typeof Finding> & { id: string; displayPath: string | null };
/** The row exactly as it is retained: the label travels with it, so the byte budget counts it. */
export type CodeRabbitUnverifiedFinding = z.infer<typeof UnverifiedFinding> & { id: string; displayPath: string | null; verified: false; label: typeof CODERABBIT_UNVERIFIED_LABEL };
export interface CodeRabbitResult {
  status: "passed" | "failed" | "skipped" | "incomplete";
  diagnostic: string;
  counts: Record<(typeof severities)[number], number>;
  titles: string[];
  /** Findings CodeRabbit could not verify. Never in `counts`, never part of the gate. */
  unverified: number;
  unverifiedTitles: string[];
  body: Buffer;
  retryAt?: number;
  retryableConnection?: true;
  expectedDuration?: string;
}

/** Streaming stdout consumer, independent of the raw capture limit. Errors are sticky. */
export class CodeRabbitResultParser {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private pending = "";
  private findings: CodeRabbitFinding[] = [];
  private unverified: CodeRabbitUnverifiedFinding[] = [];
  /** One budget for both kinds: the findings artifact reserves `findingsBytes` once. */
  private bytes = 0;
  private terminal: z.infer<typeof Complete> | null = null;
  private error: string | null = null;
  private finished = false;
  private retryAt: number | undefined;
  private retryableConnection: true | undefined;
  private expectedDuration: string | undefined;
  /** `paths` is null only when the caller could not resolve the comparison's changed files. */
  constructor(private readonly attemptId: string, private readonly threshold: CodeRabbitSeverity,
    private readonly paths: ReviewChangedPaths | null) {}

  push(chunk: Buffer): void {
    if (this.finished || this.error && !this.retryableConnection) return; // The supervisor continues draining both pipes.
    try { this.consume(this.decoder.decode(chunk, { stream: true })); }
    catch { this.fail("CodeRabbit stdout is not valid UTF-8 NDJSON"); }
  }
  private consume(text: string): void {
    this.pending += text;
    let cut: number;
    while ((!this.error || this.retryableConnection) && (cut = this.pending.indexOf("\n")) >= 0) {
      const record = this.pending.slice(0, cut);
      this.pending = this.pending.slice(cut + 1);
      if (Buffer.byteLength(record) > CODERABBIT_RESULT_LIMITS.recordBytes) {
        this.fail("CodeRabbit semantic record exceeds 256 KiB"); break;
      }
      if (record.trim()) this.record(record);
    }
    if (Buffer.byteLength(this.pending) > CODERABBIT_RESULT_LIMITS.recordBytes) this.fail("CodeRabbit semantic record exceeds 256 KiB");
    if (this.error && !this.retryableConnection) this.pending = "";
  }
  private fail(diagnostic: string): void {
    this.error = diagnostic;
    this.retryableConnection = undefined;
  }
  private record(line: string): void {
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; }
    catch { this.fail("Malformed CodeRabbit NDJSON"); return; }
    if (!event || typeof event.type !== "string") { this.fail("Invalid CodeRabbit event"); return; }
    const failureEvent = ["error", "action_required", "auth", "usage", "rate_limit"].includes(event.type)
      || event.type === "status" && /error|failed|action_required|auth|usage|rate.limit|credit/i.test(String(event.status));
    // A connection failure stays incomplete, but a later auth/credit decision must revoke
    // recovery. Ignore later findings/completions rather than letting them clear the error.
    if (this.error && !failureEvent) return;
    if (this.terminal && event.type === "complete") { this.fail("CodeRabbit sent a second completion event after the first"); return; }
    if (this.terminal && event.type === "finding") { this.fail("CodeRabbit sent a finding after its completion event"); return; }
    if (this.terminal && event.type === "unverified_finding") { this.fail("CodeRabbit sent an unverified finding after its completion event"); return; }
    if (event.type === "unverified_finding") {
      // The CLI documents that an unverified finding has NO severity. One that carries it is a
      // different record than the contract describes, and must not slip past the gate unseen.
      if ("severity" in event) { this.fail("CodeRabbit unverified finding carries a severity, which the CLI documents it does not"); return; }
      const parsed = UnverifiedFinding.safeParse(event);
      if (!parsed.success) { this.fail(`Invalid CodeRabbit unverified finding (${issueField(parsed.error)})`); return; }
      const value = parsed.data;
      if (value.endLine && value.startLine && value.endLine < value.startLine) { this.fail("Invalid CodeRabbit line range"); return; }
      const finding: CodeRabbitUnverifiedFinding = { ...value, id: `${this.attemptId}:u${this.unverified.length + 1}`, displayPath: safeDisplayPath(value.fileName), verified: false, label: CODERABBIT_UNVERIFIED_LABEL };
      const bytes = Buffer.byteLength(JSON.stringify(finding)) + 1;
      if (this.unverified.length >= CODERABBIT_RESULT_LIMITS.unverifiedFindings || this.bytes + bytes > CODERABBIT_RESULT_LIMITS.findingsBytes) {
        this.fail("CodeRabbit normalized findings capacity exceeded"); return;
      }
      this.bytes += bytes; this.unverified.push(finding);
    } else if (event.type === "finding") {
      const parsed = Finding.safeParse(event);
      if (!parsed.success) { this.fail(`Invalid CodeRabbit finding (${issueField(parsed.error)})`); return; }
      const value = parsed.data;
      if (value.endLine && value.startLine && value.endLine < value.startLine) { this.fail("Invalid CodeRabbit line range"); return; }
      const finding: CodeRabbitFinding = { ...value, id: `${this.attemptId}:${this.findings.length + 1}`, displayPath: safeDisplayPath(value.fileName) };
      const bytes = Buffer.byteLength(JSON.stringify(finding)) + 1;
      if (this.findings.length >= CODERABBIT_RESULT_LIMITS.findings || this.bytes + bytes > CODERABBIT_RESULT_LIMITS.findingsBytes) {
        this.fail("CodeRabbit normalized findings capacity exceeded"); return;
      }
      this.bytes += bytes; this.findings.push(finding);
    } else if (event.type === "review_context") {
      if (typeof event.expectedDuration === "string" || typeof event.expectedDuration === "number") this.expectedDuration = String(event.expectedDuration).slice(0, 250);
    } else if (event.type === "complete") {
      const parsed = Complete.safeParse(event);
      if (!parsed.success) this.fail(`Invalid CodeRabbit completion/gate (${issueField(parsed.error)})`);
      else this.terminal = parsed.data;
    } else if (failureEvent) {
      // Never surface arbitrary vendor text that could contain a credential in compact SSE.
      if (typeof event.retryAfterSeconds === "number" && Number.isFinite(event.retryAfterSeconds) && event.retryAfterSeconds > 0) {
        // Preserve waits longer than a day; clamp only to the largest representable Date.
        this.retryAt = Math.max(this.retryAt ?? 0, Math.min(8_640_000_000_000_000, Date.now() + event.retryAfterSeconds * 1000));
      }
      // A second failure event never relabels the first, nor can it make it recoverable: the first
      // is the cause, later ones are echoes (only their retry timing, above, is kept).
      if (this.error !== null && !this.retryableConnection) return;
      this.retryableConnection = event.type === "error" && event.errorType === "connection" && event.recoverable === true ? true : undefined;
      this.error = this.retryableConnection
        ? event.message === "Connection failed: WebSocket closed"
          ? "CodeRabbit connection failed: WebSocket closed (provider marked recoverable)"
          : "CodeRabbit connection failed (provider marked recoverable)"
        : classifyFailureEvent(event);
    }
  }
  finish(exitCode: number, emptyComparison: boolean): CodeRabbitResult {
    if (!this.finished) {
      try { this.consume(this.decoder.decode()); if (this.pending.trim() && (!this.error || this.retryableConnection)) this.record(this.pending); }
      catch { this.fail("CodeRabbit stdout is not valid UTF-8 NDJSON"); }
      this.pending = ""; this.finished = true;
    }
    const counts = Object.fromEntries(severities.map((s) => [s, 0])) as CodeRabbitResult["counts"];
    for (const finding of this.findings) counts[finding.severity]++;
    const blocking = severities.slice(0, severities.indexOf(this.threshold) + 1).reduce((n, s) => n + counts[s], 0);
    const terminal = this.terminal;
    const unverified = this.unverified.length;
    // The ONE case where a gate that says "incomplete" is accepted: the review finished and the
    // only thing it could not do is verify some findings. `unverifiedOnly` is evaluated before
    // any other check can accept it, and every remaining check below still runs.
    let unverifiedOnly = false;
    let diagnostic = this.error ?? (terminal ? this.completionProblem(terminal, exitCode) : this.missingCompletion(exitCode));
    if (!diagnostic && terminal) {
      unverifiedOnly = terminal.gate.status === "incomplete";
      diagnostic = this.coverageGap(terminal);
    }
    if (!diagnostic && terminal) diagnostic = this.consistencyProblem(terminal, exitCode, blocking, unverifiedOnly);
    if (!diagnostic && terminal) {
      if (terminal.status === "review_skipped") {
        if (!emptyComparison) diagnostic = "CodeRabbit skipped the review as having no changes, but the pinned comparison has changes";
        else if (this.findings.length > 0) diagnostic = "CodeRabbit skipped the review as having no changes, but sent findings";
      } else if (emptyComparison) diagnostic = "CodeRabbit completed a review, but the pinned comparison has no changes";
    }
    const status = diagnostic ? "incomplete" : terminal!.status === "review_skipped" ? "skipped" : blocking ? "failed" : "passed";
    const blockingLabel = blocking === 1 ? "finding" : "findings";
    const verifiedLabel = this.findings.length === 1 ? "finding" : "findings";
    return { status, diagnostic: diagnostic ?? (status === "skipped" ? "Warning: pinned comparison has no changes; review skipped"
      : `Complete CodeRabbit review: ${blocking} ${blockingLabel} at or above ${this.threshold}; all ${this.findings.length} verified ${verifiedLabel} retained`),
      counts, titles: this.findings.slice(0, 8).map((f) => `${f.severity}: ${f.title ?? f.comment ?? "Finding"} (${f.displayPath ?? "unsafe path omitted"}:${f.startLine ?? "?"})`.slice(0, 250)),
      unverified,
      unverifiedTitles: this.unverified.slice(0, 8).map((f) => `${CODERABBIT_UNVERIFIED_LABEL}: ${f.comment.replace(/\s+/g, " ").trim()} (${f.displayPath ?? "unsafe path omitted"}:${f.startLine ?? "?"})`.slice(0, 250)),
      ...(this.retryableConnection ? { retryableConnection: true as const } : {}),
      ...(this.retryAt ? { retryAt: this.retryAt } : {}),
      ...(this.expectedDuration ? { expectedDuration: this.expectedDuration } : {}),
      // Verified findings first, then the advisory ones under their own type and an explicit label.
      body: Buffer.from([...this.findings.map((f) => JSON.stringify(f)),
        ...this.unverified.map((f) => JSON.stringify(f))].join("\n") + (this.findings.length + unverified ? "\n" : "")), };
  }
  /**
   * The completion's own numbers against what was actually parsed, each mismatch named for itself.
   * Numbers and fixed words (severity names, gate statuses) only, never vendor prose.
   */
  private consistencyProblem(terminal: z.infer<typeof Complete>, exitCode: number, blocking: number, unverifiedOnly: boolean): string | null {
    if (terminal.gate.threshold !== this.threshold) return `CodeRabbit gated at ${terminal.gate.threshold} but the review was pinned to ${this.threshold}`;
    if (terminal.gate.blockingFindings !== blocking) return `CodeRabbit's gate counted ${terminal.gate.blockingFindings} blocking findings but its verified findings contain ${blocking} at or above ${this.threshold}`;
    if (terminal.findings !== undefined && terminal.findings !== this.findings.length) return `CodeRabbit reported ${terminal.findings} verified findings but sent ${this.findings.length}`;
    const implied = blocking ? 2 : 0;
    if (!unverifiedOnly && terminal.gate.status !== (blocking ? "blocked" : "passed")) return `CodeRabbit's gate status ${terminal.gate.status} disagrees with its ${blocking} blocking findings`;
    // The CLI's exit code for a gate-incomplete review is not recorded anywhere Mission Control may
    // read (retained output holds stdout and stderr only), and a guess narrower than the CLI's own
    // vocabulary would re-block exactly the review this accepts. The structured completion already
    // established gate, counts and coverage, so for that case the exit code only has to be one the
    // CLI defines: 0 (passed), 1 (error or incomplete) or 2 (gate blocked). The observed code is kept
    // on the recorded outcome so a later look can settle it. Everything else, a signal, a launcher
    // failure or a crash, is not a completed review.
    if (unverifiedOnly) {
      if (![0, 1, 2].includes(exitCode)) return `CodeRabbit exited with code ${exitCode}, which is not one the CLI defines (0, 1 or 2)`;
    } else if (exitCode !== implied) {
      return `CodeRabbit exited with code ${exitCode}, but its ${blocking} blocking findings imply ${implied}`;
    }
    return null;
  }
  /** No completion event: what ended the stream is the only thing worth naming. Numbers only, never vendor text. */
  private missingCompletion(exitCode: number): string {
    return exitCode < 0 ? "CodeRabbit ended without a completion event or an exit code"
      : `CodeRabbit ended without a completion event (exit code ${exitCode})`;
  }
  /**
   * Why a completion event cannot be accepted as a finished, fresh review, named for its real
   * cause. Null when it can. Diagnostics carry numbers and fixed words only: the CLI's own
   * `message` and any other vendor prose are never repeated.
   */
  private completionProblem(terminal: z.infer<typeof Complete>, exitCode: number): string | null {
    const unverified = this.unverified.length;
    if (exitCode < 0) return "CodeRabbit did not exit normally";
    if (terminal.outcome === "failed") return "CodeRabbit reported that the review failed";
    if ((terminal.unreviewedFileCount ?? 0) > 0) return `CodeRabbit left ${terminal.unreviewedFileCount} changed ${terminal.unreviewedFileCount === 1 ? "file" : "files"} unreviewed`;
    if (terminal.reused) return "CodeRabbit reused an earlier review instead of reviewing this commit";
    if (terminal.gate.status === "incomplete") {
      // Each of these is its own fact the CLI reported, so each is named for itself.
      if (terminal.status === "review_skipped") return "CodeRabbit reported the review as skipped while its gate was incomplete, so the incomplete gate is not explained by unverified findings";
      if (terminal.outcome === undefined) return "CodeRabbit's gate-incomplete completion did not report an outcome, so it cannot be accepted as a completed review";
      if (terminal.outcome !== "completed") return `CodeRabbit's gate-incomplete completion reported the outcome ${terminal.outcome}, not completed`;
      // The legacy unreviewed-file count proves nothing about WHICH files were reviewed. Accepting a
      // gate that is not "passed" or "blocked" needs the list, checked against the pinned comparison.
      if (terminal.reviewedFiles === undefined) return "CodeRabbit's gate-incomplete completion did not list the files it reviewed, so its coverage cannot be checked against the pinned comparison";
      // The verified finding count is what lets the parsed findings be checked against what the CLI
      // says it found; without it an unverified-only review would be accepted on an unchecked claim.
      if (terminal.findings === undefined) return "CodeRabbit's gate-incomplete completion did not report its verified finding count, so the parsed findings cannot be checked against it";
      if (unverified === 0 && !terminal.unverifiedFindings) return "CodeRabbit gate was incomplete for a reason other than unverified findings (it reported none)";
      if (terminal.unverifiedFindings === undefined) return `CodeRabbit sent ${unverified} unverified findings but no count of them`;
      if (terminal.unverifiedFindings !== unverified) return `CodeRabbit reported ${terminal.unverifiedFindings} unverified ${terminal.unverifiedFindings === 1 ? "finding" : "findings"} but sent ${unverified}`;
      return null;
    }
    if (unverified > 0 || terminal.unverifiedFindings) return "CodeRabbit reported unverified findings but its gate was not incomplete";
    if (exitCode === 1) return "CodeRabbit exited with failure code 1 although its gate did not report incomplete";
    return null;
  }
  /** Counts only: reviewed paths are repository content, not something compact SSE repeats. */
  private coverageGap(terminal: z.infer<typeof Complete>): string | null {
    if (terminal.unreviewedFileCount === undefined && terminal.reviewedFiles === undefined) return "CodeRabbit completion reported no review coverage";
    if (terminal.reviewedFiles === undefined) return null;
    if (!this.paths) return "CodeRabbit reported reviewed files, but the pinned comparison's changed files are unavailable to check them against";
    const reviewed = new Set(terminal.reviewedFiles);
    const allowed = new Set(this.paths.allowed);
    const missed = this.paths.required.filter((path) => !reviewed.has(path)).length;
    const outside = [...reviewed].filter((path) => !allowed.has(path)).length;
    if (!missed && !outside) return null;
    return `CodeRabbit review coverage disagrees with the pinned comparison: ${missed} of ${this.paths.required.length} changed files not reviewed, ${outside} reviewed files outside the comparison`;
  }
}
