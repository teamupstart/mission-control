import { workflowFindingReason } from "@shared/workflow-reasons.ts";
import { z } from "zod";
import { PersonaVerdictSchema, RepositoryEvidenceReferenceSchema } from "@shared/protocol.ts";
import { LLM_REPLY_COLLECTION_MAX } from "@shared/llm.ts";
import {
  CONTEXT_EVIDENCE_REF_KINDS,
  PERSONA_FINDING_BASES,
  WORKFLOW_EXECUTION_LIMITS,
  type EvidenceRef,
  type PersonaVerdict,
  type RequestedChange,
} from "@shared/workflow.ts";
import { personaCitations, type PersonaCitations } from "./persona-citations.ts";
import { nullAsAbsent } from "../llm/json-schema.ts";
import { ModelReplyMiss, describeReplyIssues, isResultEnvelope, parseModelReply, type ResultEnvelope } from "../llm/structured.ts";

// The model-facing shape is intentionally looser only where normalization is safe.
// Structural errors stay parse failures so infrastructure trouble can never turn into a
// Persona fail verdict.
//
// Every optional field reads `null` as absent: models routinely send `"path": null` on
// `decision` and `transcript` evidence, and rejecting the whole verdict over it threw away
// valid reviews. The normalized verdict is unchanged, since null and omission both leave the
// key out.
const EvidenceInputSchema = z.object({
  kind: z.enum(CONTEXT_EVIDENCE_REF_KINDS),
  quote: z.string(),
  path: nullAsAbsent(z.string().optional()),
  line: nullAsAbsent(z.number().finite().optional()),
});
const repositoryEvidence = z.union([EvidenceInputSchema, RepositoryEvidenceReferenceSchema]);
const RequestedChangeInputSchema = z.object({
  category: z.unknown().optional(),
  basis: nullAsAbsent(z.enum(PERSONA_FINDING_BASES).optional()),
  title: z.string(),
  rationale: z.string(),
  evidence: z.array(EvidenceInputSchema).min(1).max(LLM_REPLY_COLLECTION_MAX),
  path: nullAsAbsent(z.string().optional()),
  line: nullAsAbsent(z.number().finite().optional()),
});
const PersonaVerdictInputSchema = z.discriminatedUnion("verdict", [
  z.object({
    verdict: z.literal("pass"),
    summary: z.string(),
    approvalDetails: z.object({
      reason: z.string(),
      evidence: z.array(EvidenceInputSchema).max(LLM_REPLY_COLLECTION_MAX),
    }),
    confidence: z.number().finite(),
  }),
  z.object({
    verdict: z.literal("fail"),
    summary: z.string(),
    requestedChanges: z.array(RequestedChangeInputSchema).min(1).max(LLM_REPLY_COLLECTION_MAX),
    confidence: z.number().finite(),
  }),
]);

const RepositoryVerdictInputSchema = z.discriminatedUnion("verdict", [
  PersonaVerdictInputSchema.options[0].extend({
    approvalDetails: PersonaVerdictInputSchema.options[0].shape.approvalDetails.extend({
      evidence: z.array(repositoryEvidence).max(LLM_REPLY_COLLECTION_MAX),
    }),
  }),
  PersonaVerdictInputSchema.options[1].extend({
    requestedChanges: z.array(RequestedChangeInputSchema.extend({
      evidence: z.array(repositoryEvidence).min(1).max(LLM_REPLY_COLLECTION_MAX),
    })).min(1).max(LLM_REPLY_COLLECTION_MAX),
  }),
]);

function clipped(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max);
}

function line(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Math.max(1, Math.min(WORKFLOW_EXECUTION_LIMITS.verdictLine, Math.trunc(value)));
}

function evidenceRef(value: z.infer<typeof repositoryEvidence>, citations: PersonaCitations): EvidenceRef {
  if (value.kind === "repository") return value;
  let path = value.path;
  if (path !== undefined) {
    path = value.kind === "artifact" || value.kind === "image"
      ? citations[value.kind].paths.get(path)
      : clipped(path, WORKFLOW_EXECUTION_LIMITS.verdictPath);
  }
  return {
    kind: value.kind,
    quote: clipped(value.quote, WORKFLOW_EXECUTION_LIMITS.verdictReason),
    ...(path === undefined ? {} : { path }),
    ...(line(value.line) === undefined ? {} : { line: line(value.line) }),
  };
}

function requestedChange(
  value: z.infer<typeof RepositoryVerdictInputSchema.options[1]>["requestedChanges"][number],
  citations: PersonaCitations,
): RequestedChange {
  return {
    ...(value.basis ? { basis: value.basis } : {}),
    ...(value.category === undefined ? {} : { category: workflowFindingReason(value.category) }),
    title: clipped(value.title, WORKFLOW_EXECUTION_LIMITS.verdictSummary),
    rationale: clipped(value.rationale, WORKFLOW_EXECUTION_LIMITS.verdictReason),
    evidence: value.evidence
      .slice(0, WORKFLOW_EXECUTION_LIMITS.verdictEvidence)
      .map(ref => evidenceRef(ref, citations)),
    ...(value.path === undefined
      ? {}
      : { path: clipped(value.path, WORKFLOW_EXECUTION_LIMITS.verdictPath) }),
    ...(line(value.line) === undefined ? {} : { line: line(value.line) }),
  };
}

/** Normalize bounded scalar/array values while preserving the strict pass/fail union. */
export function normalizePersonaVerdict(
  value: unknown,
  currentImageIds: ReadonlySet<string> = new Set(),
  currentArtifactIds: ReadonlySet<string> = new Set(),
  currentCheckAttemptIds: ReadonlySet<string> = new Set(),
): PersonaVerdict | null {
  const verdict = parseVerdictValue(value, personaCitations(currentImageIds, currentArtifactIds), currentCheckAttemptIds);
  return verdict instanceof ModelReplyMiss ? null : verdict;
}

type CitationIssue = {
  kind: "image" | "artifact";
  submittedPath?: string;
  locator: string;
  allowed: readonly string[];
  field: string;
  fieldErrors: Map<string, string>;
  pathRejected: boolean;
  omitLine: boolean;
  quoteRepair?: "quote text" | "nonblank quote";
};

const checkPathRule = "a check reference must set path to a Check attemptId listed in this review's evidence";

/** List labels once per kind in prose and keep each exact locator for compact retries. */
export class PersonaVerdictMiss extends ModelReplyMiss {
  constructor(readonly details: readonly (string | CitationIssue)[], readonly rejectedChecks = "") {
    const listed = new Set<CitationIssue["kind"]>();
    const issues = details.map(issue => {
      if (typeof issue === "string") return issue;
      const reason = issue.fieldErrors.size ? [...issue.fieldErrors.values()].join("; ") + ". " : issue.field + ".path: ";
      const message = `${reason}Invalid ${issue.kind} citation ${issue.locator}`;
      if (listed.has(issue.kind)) return message;
      listed.add(issue.kind);
      return `${message}. Allowed ${issue.kind} labels: ${issue.allowed.join(", ") || "(none)"}`;
    });
    if (rejectedChecks) issues.push(`${rejectedChecks} (${checkPathRule})`);
    super("schema", issues);
  }
}

// A sibling schema error can stop normalization before it checks manifest membership.
// Inspect only the evidence slots of the submitted verdict, even when other fields are invalid.
function* reviewedReferences(input: unknown): Generator<{ field: string; kind: "image" | "artifact" | "check"; path: unknown; line: unknown; quote: unknown }> {
  if (!input || typeof input !== "object" || !("verdict" in input)) return;
  const pass = input.verdict === "pass";
  const groups = pass && "approvalDetails" in input ? [input.approvalDetails]
    : input.verdict === "fail" && "requestedChanges" in input ? input.requestedChanges : undefined;
  if (!Array.isArray(groups) || groups.length > LLM_REPLY_COLLECTION_MAX) return;
  for (const [index, group] of groups.entries()) {
    const evidence = group?.evidence;
    if (!Array.isArray(evidence) || evidence.length > LLM_REPLY_COLLECTION_MAX) continue;
    const owner = pass ? "approvalDetails" : `requestedChanges.${index}`;
    for (const [entry, ref] of evidence.entries()) {
      // Check membership applies to the normalized verdict, which bounds findings and evidence per finding.
      if (ref?.kind === "artifact" || ref?.kind === "image" || (ref?.kind === "check"
        && index < WORKFLOW_EXECUTION_LIMITS.verdictChanges && entry < WORKFLOW_EXECUTION_LIMITS.verdictEvidence)) {
        yield { field: `${owner}.evidence.${entry}`, kind: ref.kind, path: ref.path, line: ref.line, quote: ref.quote };
      }
    }
  }
}

function citationLocator(path: unknown): string {
  if (typeof path === "string") return JSON.stringify(path);
  if (path === undefined) return "(missing)";
  if (path === null || typeof path === "number" || typeof path === "boolean") return String(path);
  return `(${typeof path})`;
}

function verdictMiss(issues: z.ZodIssue[], input: unknown, citations: PersonaCitations, checkIds: ReadonlySet<string>): PersonaVerdictMiss {
  const byEntry = new Map<string, z.ZodIssue[]>();
  for (const issue of issues) {
    const evidence = issue.path.indexOf("evidence");
    if (evidence < 0 || typeof issue.path[evidence + 1] !== "number") continue;
    const field = issue.path.slice(0, evidence + 2).join(".");
    const existing = byEntry.get(field);
    if (existing) existing.push(issue);
    else byEntry.set(field, [issue]);
  }

  const diagnostics: (string | CitationIssue)[] = [];
  const reported = new Set<z.ZodIssue>();
  const allowed = {
    artifact: [...citations.artifact.labels.values()],
    image: [...citations.image.labels.values()],
  };
  const submittedPaths = { artifact: new Map<unknown, CitationIssue>(), image: new Map<unknown, CitationIssue>() };
  const rejectedChecks = new Set<string>();
  for (const { field, kind, path, line, quote } of reviewedReferences(input)) {
    if (kind === "check") {
      const normalized = typeof path === "string" ? clipped(path, WORKFLOW_EXECUTION_LIMITS.verdictPath) : undefined;
      if (!normalized || !checkIds.has(normalized)) rejectedChecks.add(citationLocator(path));
      continue;
    }
    const shapeErrors = byEntry.get(field) ?? [];
    for (const issue of shapeErrors) reported.add(issue);
    // Repository verdicts use a union with repository handles, so Zod may report only
    // "invalid union" at the entry. Its explicit image/artifact kind selects the context schema.
    let details = shapeErrors;
    if (shapeErrors.some(issue => issue.code === "invalid_union")) {
      const parsed = EvidenceInputSchema.safeParse({ kind, path, line, quote });
      if (!parsed.success) {
        const owner = shapeErrors[0]!.path.slice(0, shapeErrors[0]!.path.indexOf("evidence") + 2);
        details = parsed.error.issues.map(issue => ({ ...issue, path: [...owner, ...issue.path] }));
      }
    }
    const reasons = details.flatMap(issue => describeReplyIssues([issue]));
    // The strict verdict's no-line and nonblank quote checks also apply when a sibling
    // failed the input schema and normalization never reached the strict schema.
    if (line != null && !reasons.some(message => message.startsWith(field + ".line:"))) {
      reasons.push(`${field}.line: ${kind === "image" ? "Image" : "Artifact"} evidence has no line number`);
    }
    if (typeof quote === "string" && !quote.trim() && !reasons.some(message => message.startsWith(field + ".quote:"))) {
      reasons.push(`${field}.quote: Provide a nonblank observation`);
    }
    const pathRejected = typeof path !== "string" || !citations[kind].paths.has(path);
    if (!reasons.length && !pathRejected) continue;
    let issue = submittedPaths[kind].get(path);
    if (!issue) {
      issue = { kind, submittedPath: typeof path === "string" ? path : undefined, locator: citationLocator(path),
        field, allowed: allowed[kind], fieldErrors: new Map(), pathRejected, omitLine: false };
      submittedPaths[kind].set(path, issue);
      diagnostics.push(issue);
    }
    // Keep each compact instruction attached to the original submitted locator, even
    // when different occurrences of that locator failed different field checks.
    if (line != null) issue.omitLine = true;
    if (typeof quote !== "string") issue.quoteRepair ??= "quote text";
    else if (!quote.trim()) issue.quoteRepair = "nonblank quote";
    for (const message of reasons) {
      const key = message.slice(field.length);
      if (!issue.fieldErrors.has(key)) issue.fieldErrors.set(key, message);
    }
  }
  diagnostics.push(...describeReplyIssues(issues.filter(issue => !reported.has(issue))));
  const hasManifestIssues = submittedPaths.artifact.size > 0 || submittedPaths.image.size > 0;
  const checkHint = hasManifestIssues && rejectedChecks.size ? "Rejected Check paths: " + [...rejectedChecks].join(",") : "";
  return new PersonaVerdictMiss(diagnostics, checkHint);
}

function parseVerdictValue(
  value: unknown,
  citations: PersonaCitations,
  currentCheckAttemptIds: ReadonlySet<string>,
  repository = false,
): PersonaVerdict | ModelReplyMiss {
  const parsed = (repository ? RepositoryVerdictInputSchema : PersonaVerdictInputSchema).safeParse(value);
  if (!parsed.success) return verdictMiss(parsed.error.issues, value, citations, currentCheckAttemptIds);
  return normalizeValidatedVerdict(parsed.data, citations, currentCheckAttemptIds, value);
}

function normalizeValidatedVerdict(
  input: z.output<typeof RepositoryVerdictInputSchema>,
  citations: PersonaCitations,
  currentCheckAttemptIds: ReadonlySet<string>,
  submitted: unknown = input,
): PersonaVerdict | ModelReplyMiss {
  const confidence = Math.max(0, Math.min(1, input.confidence));
  const normalized: PersonaVerdict = input.verdict === "pass"
    ? {
        verdict: "pass",
        summary: clipped(input.summary, WORKFLOW_EXECUTION_LIMITS.verdictSummary),
        approvalDetails: {
          reason: clipped(input.approvalDetails.reason, WORKFLOW_EXECUTION_LIMITS.verdictReason),
          evidence: input.approvalDetails.evidence
            .slice(0, WORKFLOW_EXECUTION_LIMITS.verdictEvidence)
            .map(ref => evidenceRef(ref, citations)),
        },
        confidence,
      }
    : {
        verdict: "fail",
        summary: clipped(input.summary, WORKFLOW_EXECUTION_LIMITS.verdictSummary),
        requestedChanges: input.requestedChanges
          .slice(0, WORKFLOW_EXECUTION_LIMITS.verdictChanges)
          .map(change => requestedChange(change, citations)),
        confidence,
      };
  const strict = PersonaVerdictSchema.safeParse(normalized);
  // The strict schema only sees the bounded output. Check membership on all submitted references.
  const groups = input.verdict === "pass"
    ? [input.approvalDetails]
    : input.requestedChanges;
  for (const { evidence } of groups) {
    for (const ref of evidence) {
      if (ref.kind !== "artifact" && ref.kind !== "image") continue;
      if (ref.path === undefined || !citations[ref.kind].paths.has(ref.path)) {
        // Citation diagnostics use the submitted paths and fields. Include any verdict-wide
        // error, such as its UTF-8 budget, from the bounded, normalized result.
        const issues = strict.success ? [] : strict.error.issues.filter(issue => issue.path.length === 0);
        return verdictMiss(issues, submitted, citations, currentCheckAttemptIds);
      }
    }
  }
  if (!strict.success) return verdictMiss(strict.error.issues, submitted, citations, currentCheckAttemptIds);
  const refs = strict.data.verdict === "pass"
    ? strict.data.approvalDetails.evidence
    : strict.data.requestedChanges.flatMap((change) => change.evidence);
  if (refs.some((ref) =>
    ref.kind === "check" && (!ref.path || !currentCheckAttemptIds.has(ref.path)))) {
    return new ModelReplyMiss("schema", ["evidence: " + checkPathRule]);
  }
  return strict.data;
}

/** Extract and validate model JSON. Null is an infrastructure parse failure, never a fail. */
export function parsePersonaVerdict(
  raw: string,
  currentImageIds: ReadonlySet<string> = new Set(),
  currentArtifactIds: ReadonlySet<string> = new Set(),
  currentCheckAttemptIds: ReadonlySet<string> = new Set(),
): PersonaVerdict | null {
  const verdict = parsePersonaVerdictReply(raw, personaCitations(currentImageIds, currentArtifactIds), currentCheckAttemptIds);
  return verdict instanceof ModelReplyMiss ? null : verdict;
}

/** `parsePersonaVerdict`, but a rejected reply says why, for the retry and correction prompts. */
export function parsePersonaVerdictReply(
  reply: string | ResultEnvelope,
  citations: PersonaCitations = personaCitations(),
  currentCheckAttemptIds: ReadonlySet<string> = new Set(),
  repository = false,
): PersonaVerdict | ModelReplyMiss {
  const input = parseModelReply(reply, repository ? RepositoryVerdictInputSchema : PersonaVerdictInputSchema,
    (issues, candidate) => verdictMiss(issues, candidate, citations, currentCheckAttemptIds));
  return input instanceof ModelReplyMiss
    ? input
    : normalizeValidatedVerdict(input, citations, currentCheckAttemptIds);
}

/** Recover only whole replies. A byte cut may leave complete JSON inside a still-open fence. */
export function recoverClippedPersonaVerdictMiss(
  prefix: string, citations: PersonaCitations, checkIds: ReadonlySet<string>, repository: boolean,
): ModelReplyMiss | null {
  // At a retention cut, only a preserved line ending proves the closing backticks stood alone.
  const fence = /^(`{3,})(?:json)?[ \t]*(?:\r\n?|\n)([\s\S]*?)(?:\r\n?|\n)[ \t]*(`{3,})[ \t]*[\r\n]\s*$/i.exec(prefix.trimStart());
  const fencedVerdict = fence && fence[3]!.length >= fence[1]!.length ? fence[2] : undefined;
  let value: unknown;
  try { value = JSON.parse(fencedVerdict ?? prefix); } catch { return null; }
  let parsed: PersonaVerdict | ModelReplyMiss;
  if (fencedVerdict === undefined && isResultEnvelope(value)) {
    parsed = parsePersonaVerdictReply(value, citations, checkIds, repository);
  } else {
    if (!value || typeof value !== "object" || !("verdict" in value) || (value.verdict !== "pass" && value.verdict !== "fail")) return null;
    parsed = parseVerdictValue(value, citations, checkIds, repository);
  }
  return parsed instanceof ModelReplyMiss && parsed.issues.length ? parsed : null;
}

export function verdictRequestedChanges(verdict: PersonaVerdict): RequestedChange[] {
  return verdict.verdict === "fail" ? verdict.requestedChanges : [];
}
