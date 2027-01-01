import { InspectorVerdictSchema, DEFAULT_LOCAL_INSPECTOR_SEVERITY, type LocalInspectorFinding } from "@shared/inspector-review.ts";
import { INSPECTOR_RECOVERY_FLAG_ID, LOCAL_INSPECTOR_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { approvedPath } from "@shared/repository-policy.ts";
import { holdsSecretShape } from "@shared/secret-shapes.ts";
import type { WorkflowCheckEvidence, WorkflowContextSnapshot } from "@shared/workflow.ts";
import { checkBlockedReason, effectiveWorkflowCommandTimeoutMs, emptyWorkflowCommandView, type WorkflowCheckOutcome } from "@shared/workflow.ts";
import { resolveMaxDiffBytes } from "../inspector/review-core.ts";
import { LiveRunDraining } from "../live-run.ts";
import { planLocalReview, SEVERITY_RANK } from "../inspector/verdict.ts";
import { buildLocalReviewPrompt } from "../inspector/prompt.ts";
import { renderLocalInspectorFindings } from "../inspector/findings-text.ts";
import { scrubCodeSecrets, scrubSecrets } from "../util/scrub-secrets.ts";
import { run } from "../util/exec.ts";
import { FULL_SHA, resolveCapturedCommit } from "./commit-id.ts";
import { reviewChangedPaths, type ReviewComparison } from "./review-comparison.ts";
import type { CheckResult, RunCheckInput } from "./checks.ts";
import { InspectorWaitPersisted } from "./local-inspector-recovery.ts";

interface InspectorGrants {
  preview: boolean;
  enabled: boolean;
  localReview: boolean;
}

export function liveInspectorGrants(automatic: boolean, { enabled, localReview }: Pick<InspectorGrants, "enabled" | "localReview">): InspectorGrants {
  const preview = featureEnabled(LOCAL_INSPECTOR_FLAG_ID) && (!automatic || featureEnabled(INSPECTOR_RECOVERY_FLAG_ID));
  return { preview, enabled, localReview };
}

// Shared by Command admission, serial dispatch and publication, and manual
// recovery. Captured consent and the execution allowance are separate checks.
export function localInspectorDenial(grants: InspectorGrants, policy: RunCheckInput["policy"], cwd: string | null, repoRoot: string | null) {
  if (!grants.preview || !grants.enabled || !grants.localReview)
    return "Local Inspector permission lost. Restore both previews and Local review, then retry. Merge remains on hold.";
  return checkBlockedReason(policy, cwd, repoRoot);
}

export interface LocalInspectorInput extends InspectorGrants {
  reviewer?: { evidence: string };
  serial?: (input: import("./local-inspector-serial.ts").SerialReviewInput) =>
    ReturnType<typeof import("./local-inspector-serial.ts").runSerialInspector>;
  automatic?: boolean;
  loginResumed?: boolean;
  captured: boolean | undefined;
  hasArtifact: () => boolean;
  compare: () => Promise<ReviewComparison>;
  review: (prompt: string, timeoutMs: number, offDiffFindings: ReadonlyMap<string, string>) => Promise<string>;
  retain: (findings: readonly LocalInspectorFinding[]) => WorkflowCheckOutcome["artifacts"];
  goal: string;
  round: number;
  previous: () => { findings: readonly LocalInspectorFinding[]; incomplete?: boolean };
  /** The model the review will run on; it picks the diff byte cap's default. */
  resolveModel?: () => Promise<string>;
}

/** Scrub before taking excerpts, including inherited logs and the opening ask. */
function excerpt(text: string, limit: number) {
  const clean = scrubSecrets(text);
  if (holdsSecretShape(clean)) return "[withheld]";
  if (clean.length <= limit) return clean;
  return clean.slice(0, limit / 2) + " [...] " + clean.slice(-limit / 2);
}

export function reviewerEvidence(
  evidence: Pick<WorkflowContextSnapshot["evidence"], "reviewCommit" | "artifacts" | "images">,
  checks: readonly WorkflowCheckEvidence[],
  round: number,
  reviewedHead = evidence.reviewCommit,
  legacy = false,
) {
  // Only the packet's round is bookkeeping. Use the original capture round
  // for each item so carrying it into a new submission cannot change the prompt.
  const current = legacy ? round : "current";
  // Prefer current results over inherited logs if the packet fills up.
  const artifacts = [...evidence.artifacts ?? []].sort((a, b) =>
    (b.inheritedFrom?.round ?? round) - (a.inheritedFrom?.round ?? round));
  const images = evidence.images ?? [];
  const rows = [
    { round: current, reviewedHead, capturedCommit: evidence.reviewCommit, checks: checks.length, artifacts: artifacts.length, images: images.length },
    ...checks.map(c => ({ observed: c.slot, status: c.status, exitCode: c.exitCode, commit: c.headSha, note: excerpt(c.note, 120),
      command: c.command && excerpt(c.command.join(" "), 240), output: excerpt(c.outputTail, 360), omittedBytes: c.omittedBytes })),
    ...artifacts.map(a => ({ submitted: excerpt(a.caption, 160), scope: a.repositoryScope, round: a.inheritedFrom?.round ?? round,
      excerpt: a.availability === "retained" ? excerpt(a.content, 480) : "[unavailable]" })),
    ...images.map(i => ({ imageCaptionOnly: excerpt(i.caption, 160), scope: i.repositoryScope, round: i.inheritedFrom?.round ?? round })),
  ];
  let result = "";
  for (const row of rows) {
    const line = JSON.stringify(row).replaceAll("<", "\\u003c") + "\n";
    if (Buffer.byteLength(result) + Buffer.byteLength(line) > 12_000 - 32) return result + "[further evidence omitted]";
    result += line;
  }
  return result;
}

export function localInspectorFindingsText(findings: readonly LocalInspectorFinding[], budgetBytes: number) {
  return renderLocalInspectorFindings(findings, { budgetBytes }).text;
}

async function submittedDiff(root: string, mergeBase: string, head: string, model: string | null | undefined) {
  const cap = resolveMaxDiffBytes(model);
  if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error("The Inspector diff byte cap is invalid");
  const tooLarge = new Error(`The submitted diff exceeds the Inspector byte cap of ${cap} bytes even without unchanged context. Split the submission or select a supported larger review budget before retrying.`);
  const gitDiff = async (paths: string[], budget: number, compact: boolean, filter?: "D" | "ACMTUX") => {
    // Ask Git for NUL-delimited paths from the same file pairs as the patch. Account for
    // that metadata separately so only the patch spends the Inspector's byte budget.
    const result = await run("git", ["-C", root, "diff", "--raw", "-z", "--patch", "--no-renames", "--no-ext-diff",
      "--no-textconv", "--no-color", "--no-relative", "--submodule=short",
      ...(compact ? ["--unified=0", "--inter-hunk-context=0"] : []), ...(filter ? [`--diff-filter=${filter}`] : []),
      mergeBase, head, "--", ...(filter ? paths.map(path => `:(literal)${path}`) : [])],
    { timeoutMs: 10_000, maxBuffer: budget + 8 * 1024 * 1024 });
    if (result.overflowed) {
      throw tooLarge;
    }
    if (result.code !== 0 || result.outcomeUnknown || result.stderr.trim()) {
      throw new Error("The submitted diff could not be read. Verify local Git refs and resubmit");
    }
    const split = result.stdout.indexOf("\0\0");
    const fields = split < 0 ? [] : result.stdout.slice(0, split).split("\0");
    const patch = split < 0 ? "" : result.stdout.slice(split + 2);
    const expected = new Set(paths);
    const invalidPatch = "The submitted diff could not be verified against the approved paths. Check local Git refs and retry";
    if (fields.length !== paths.length * 2 || !patch.startsWith("diff --git ")) throw new Error(invalidPatch);
    let expectedSections = 0;
    for (let i = 0; i < fields.length; i += 2) {
      const status = /^:[0-7]{6} [0-7]{6} [a-f0-9]+ [a-f0-9]+ ([ACDMTUX])$/.exec(fields[i]!)?.[1];
      if (!status || !expected.delete(fields[i + 1]!)) throw new Error(invalidPatch);
      // Git renders one type-change pair as a deletion and an addition at the same path.
      expectedSections += status === "T" ? 2 : 1;
    }
    if ([...patch.matchAll(/(?:^|\n)diff --git /g)].length !== expectedSections) throw new Error(invalidPatch);
    if (Buffer.byteLength(patch) > budget) {
      throw tooLarge;
    }
    return patch;
  };
  const { allowed, required } = await reviewChangedPaths(root, mergeBase, head);
  const safe = allowed.filter(approvedPath);
  if (safe.length === 0) return { paths: safe, text: "" };
  const render = async (compact: boolean) => {
    if (safe.length === allowed.length) return gitDiff(safe, cap, compact);
    // Literal pathspecs also match descendants. A file/directory replacement splits into
    // deletes and additions, so ask for those groups separately and verify each batch above.
    const present = new Set(required);
    const parts: string[] = [];
    let remaining = cap;
    for (const filter of ["D", "ACMTUX"] as const) {
      const group = safe.filter(path => present.has(path) === (filter !== "D"));
      for (let i = 0; i < group.length; i += 32) {
        const patch = await gitDiff(group.slice(i, i + 32), remaining, compact, filter);
        remaining -= Buffer.byteLength(patch);
        parts.push(patch);
      }
    }
    return parts.join("");
  };
  // Retry only a size refusal, from the same full commit ids. Git re-renders
  // every addition and deletion with line numbers. Recheck the complete path
  // set and the same aggregate byte limit before spending a single review.
  let patch: string;
  try { patch = await render(false); }
  catch (error) {
    if (error !== tooLarge) throw error;
    patch = await render(true);
  }
  return { paths: safe, text: scrubCodeSecrets(patch) };
}

function capacityRequest(reason: string) {
  switch (reason) {
    case "query_budget":
      return "The repository lookup allowance ran out. Provide focused caller and compatibility checks with paths and line numbers.";
    case "findings_quota":
    case "saturation":
      return "Inspector could not fit all review results. Check for repeated defects across the change and provide targeted regression results.";
    case "unsplittable":
    case "capacity":
    case "synthesis_capacity":
    case "quota":
      return "Inspector could not fit the review after planning. Check for unintended generated files or duplicate inputs and supply concise verification of the intended changes and their consumers.";
  }
}

export async function runLocalInspector(input: RunCheckInput): Promise<CheckResult> {
  const local = input.localInspector;
  const command = input.command ?? emptyWorkflowCommandView("inspector");
  const threshold = command.inspectorSeverity ?? DEFAULT_LOCAL_INSPECTOR_SEVERITY;
  const timeoutMs = effectiveWorkflowCommandTimeoutMs(command);
  const provenance = { publicationTree: input.publicationTreeOid ?? null, baseRef: null as string | null,
    mergeBase: null as string | null, blockingSeverity: threshold };
  const skip = (note: string, status: "skipped" | "budget_spent" = "skipped"): CheckResult => ({
    kind: "outcome", outcome: { slot: "inspector", status, command: null, exitCode: null,
      output: "", truncatedBytes: 0, artifacts: [], timeoutMs: null, note,
      localInspector: { ...provenance, status: "skipped", findingCount: 0 } },
  });
  const block = (reason: string, findingCount = 0, condition: "permission" | "allowance" | "snapshot" = "snapshot"): Extract<CheckResult, { kind: "action_required" }> => ({
    kind: "action_required", reason, ...(local?.automatic && { inspectorCondition: condition }),
    localInspector: { ...provenance, status: "blocked", findingCount },
  });
  const requestEvidence = (output: string): CheckResult => ({
    kind: "outcome", outcome: { slot: "inspector", status: "failed", command: null, exitCode: null,
      artifacts: [], timeoutMs, output, truncatedBytes: 0, note: "Local Inspector needs more evidence from the implementing session.",
      localInspector: { ...provenance, status: "blocked", findingCount: 0 } },
  });

  if (!local) return block("Local Inspector repository review runtime is unavailable.");
  if (local.automatic || local.loginResumed) {
    if (!(local.captured ?? (!local.automatic && local.localReview)))
      return block("Local Inspector consent is missing from this submission. Merge remains on hold.", 0, "permission");
  } else {
    if (!local.preview) return skip("Local Inspector skipped because its preview is off.");
    if (!local.enabled) return skip("Local Inspector skipped because Inspector is off.");
    if (!(local.captured ?? local.localReview)) return skip("Local Inspector skipped because local review was off for this submission.");
  }
  const denied = local.automatic || local.loginResumed ? localInspectorDenial(local, input.policy, input.cwd, input.repoRoot)
    : checkBlockedReason(input.policy, input.cwd, input.repoRoot);
  if (denied) return block(`Local Inspector requires permission to read the submitted worktree. ${denied}`, 0, "permission");

  const reservation = input.reserveRun?.();
  let keepReservation = false;
  try {
    const { findings: previous, incomplete } = local.previous();
    if (reservation && !reservation.granted) {
      const note = `Local Inspector execution allowance is exhausted (${reservation.spent}/${command.maxRuns}).`;
      const knownBlockers = previous.some(finding => SEVERITY_RANK[finding.severity] <= SEVERITY_RANK[threshold]);
      if (!local.serial && !local.loginResumed && command.onBudgetExhausted === "skip" && !knownBlockers && !incomplete)
        return skip(`${note} Review skipped.`, "budget_spent");
      const blockers = knownBlockers ? " Earlier blocking findings remain unresolved." : "";
      const unfinished = incomplete ? " An earlier review could not be completed." : "";
      return block(`${note}${blockers}${unfinished} Raise the allowance in Library > Commands and retry.`, previous.length, "allowance");
    }
    if (!input.repoRoot) return block("Local Inspector could not locate the submitted repository.");
    let comparison = await local.compare();
    if (local.reviewer && comparison.error) comparison = await local.compare();
    provenance.baseRef = comparison.baseRef;
    provenance.mergeBase = comparison.mergeBase;
    const submittedHead = input.headSha && !FULL_SHA.test(input.headSha) && !comparison.error
      ? await resolveCapturedCommit(input.repoRoot, input.headSha)
      : input.headSha;
    if (comparison.error || !comparison.head || comparison.head !== submittedHead || !comparison.mergeBase) {
      if (local.reviewer)
        return requestEvidence("Verify the captured head and the local origin/HEAD or stacked base resolve to commits with one merge base. Restore missing comparison inputs before the next capture.");
      return block("Local Inspector could not resolve the submitted comparison. Check the local origin/HEAD or stacked base and retry.");
    }
    if (!provenance.publicationTree || !local.hasArtifact()) {
      return block("Local Inspector requires the submitted checkout. Submit again to capture an active repository artifact.");
    }
    let review: { plan: ReturnType<typeof planLocalReview>; artifacts: WorkflowCheckOutcome["artifacts"]; canPublish?: () => boolean; followUp?: string };
    if (local.serial) {
      const goal = local.reviewer ? excerpt(local.goal, 6000) : local.goal;
      const result = await local.serial({ goal, previous, comparison, publicationTree: provenance.publicationTree,
        threshold, timeoutMs, reviewerEvidence: local.reviewer?.evidence });
      if (result.kind === "inspector_wait_persisted") {
        keepReservation = true;
        return result;
      }
      if (result.kind === "incomplete" && result.snapshot) {
        const { check, gapId } = result.snapshot;
        const reason = "Local Inspector could not verify the review (" + result.reason + "). Check " + check
          + " failed. Merge remains on hold. Submit a fresh snapshot. Gap " + gapId + ".";
        return { ...block(reason), inspectorSnapshot: result.snapshot,
          retryInspectorSnapshot: local.automatic && (result.reason === "incompatible" || result.reason === "object") };
      }
      if (result.kind === "incomplete" && result.reason === "resolution") {
        return block("Local Inspector must verify the earlier finding with an audited worktree line or proof that the file is absent. " +
          "The implementing session cannot supply this proof. Merge remains on hold. " +
          `Gap ${result.gapIds[0]?.slice(0, 12)}.`, previous.length);
      }
      if (result.kind === "incomplete" && local.automatic) {
        const gapTag = `Gap ${result.gapIds[0]?.slice(0, 12)}.`;
        if (local.reviewer) {
          const request = capacityRequest(result.reason);
          if (request) return requestEvidence(request + " " + gapTag);
        }
        if (result.reason === "capability" || result.reason === "capability_mismatch"
          || result.reason === "missing_binary" || result.reason === "unverified_build"
          || result.reason === "unsupported_transport") {
          const detail = result.repair?.trim()
            ? (/[.!?]$/.test(result.repair.trim()) ? result.repair.trim() : `${result.repair.trim()}.`)
            : "Local Inspector cannot run with the configured provider. Check Settings > Models.";
          return block(`${detail} Merge remains on hold. ${gapTag}`, 0, "snapshot");
        }
        const providerAuthRepair = result.reason === "authentication" && result.provider === "gemini" && result.repair
          ? result.repair
          : undefined;
        const repair = result.reason === "authorization" ? "Restore both previews, Inspector, Local review and Commands permission, then retry."
          : result.reason === "token_exhausted" ? (result.repair ?? "Check provider quota and submit again.")
          : result.reason === "authentication" ? (providerAuthRepair ?? "Refresh the configured provider login and submit again.")
          : result.reason === "restart_limit" || result.reason === "replacement_limit"
            ? "Use Resubmit to continue. Inspector will recheck eligible receipts."
          : "Check the missing evidence and submit a fresh snapshot.";
        const reason = result.reason === "evidence_exhausted" ? "Two follow-up checks could not verify the disputed evidence"
          : result.reason === "unclarified" ? "Local Inspector could not identify a verifiable check for the missing evidence"
          : result.reason === "search_exhausted" ? "Two follow-up checks could not verify the requested symbol search"
          : result.reason === "consumer_exhausted" ? "Two follow-up checks could not verify the affected callers"
          : result.reason === "unsplittable" ? "The smallest review input still exceeds the provider limit"
          : result.reason === "quota" ? "The submission exceeded Local Inspector's internal planning or storage quota"
          : result.reason === "query_budget" ? "The review unit exceeded its repository query budget"
          : result.reason === "restart_limit" ? "Local Inspector already retried this interrupted unit once on this snapshot"
          : result.reason === "replacement_limit" ? "Local Inspector used both replacement calls for this unit"
          : result.reason === "receipt" ? "Local Inspector could not verify the sealed review receipts"
          : result.reason === "deadline" ? "The review deadline elapsed"
          : "Local Inspector could not verify the review (" + result.reason.replaceAll("_", " ") + ")";
        return block(`${reason}. Merge remains on hold. ${repair} ${gapTag}`,
          0, result.reason === "authorization" ? "permission" : "snapshot");
      }
      if (result.kind === "incomplete")
        return block(`Local Inspector review incomplete (${result.reason}). Gap ${result.gapIds.join(", ")}.` +
          (result.repair ? " " + result.repair : ""));
      keepReservation = true;
      review = result;
    } else {
      const diff = await submittedDiff(input.repoRoot, comparison.mergeBase, comparison.head, await local.resolveModel?.());
      const changedPaths = new Set(diff.paths);
      const { prompt, prompted } = buildLocalReviewPrompt({
        goal: local.goal, diff: diff.text, changedPaths: diff.paths, open: previous, round: local.round,
      });
      const offDiffFindings = new Map(previous.filter(finding => prompted.has(finding.fingerprint) && !changedPaths.has(finding.path))
        .map(finding => [finding.fingerprint, finding.path]));
      const raw = await local.review(prompt, timeoutMs, offDiffFindings);
      keepReservation = true;
      const verdict = InspectorVerdictSchema.parse(JSON.parse(raw));
      const plan = planLocalReview({
        verdict, changedPaths, previous, prompted,
        blockingSeverity: threshold,
      });
      const artifacts = local.retain(plan.findings);
      if (plan.findings.length > 0 && !artifacts.some(a => a.kind === "findings" && a.availability === "retained")) {
        return block("Local Inspector findings could not be retained. Check workflow artifact storage and retry.");
      }
      review = { plan, artifacts };
    }
    const { plan, artifacts, canPublish, followUp } = review;
    const status = plan.blocked ? "failed" : "passed";
    const count = plan.findings.length;
    return { kind: "outcome", ...(canPublish && { canPublish }), outcome: {
      slot: "inspector", status, command: null, exitCode: null, artifacts, timeoutMs,
      localInspector: { ...provenance, status: followUp ? "blocked" : status, findingCount: count },
      output: followUp ?? localInspectorFindingsText(plan.findings, 3000),
      truncatedBytes: 0,
      note: followUp ? "Local Inspector needs more evidence from the implementing session."
        : plan.blocked ? `Local Inspector found issues at ${threshold} severity or above.`
        : count ? `Local Inspector found ${count} advisory ${count === 1 ? "issue" : "issues"}.`
        : "Local Inspector found no unresolved issues.",
    } };
  } catch (error) {
    if (error instanceof LiveRunDraining) throw error;
    if (error instanceof InspectorWaitPersisted) {
      keepReservation = true;
      return { kind: "inspector_wait_persisted" };
    }
    if (local.automatic) return block("Local Inspector could not verify this snapshot. Check repository access and provider setup, then submit fresh evidence. Merge remains on hold.");
    return block(`Local Inspector could not complete repository review. ${scrubSecrets(error instanceof Error ? error.message : "Retry after checking repository access and provider setup.").slice(0, 1000)}`);
  } finally {
    // A review that threw may still have returned from its provider: a repository adapter
    // rejection (malformed verdict, no verified query, audit failure) arrives here as a throw.
    // The store keeps that claim, because the workload recorded the return durably.
    if (!keepReservation && reservation?.granted) reservation.release?.();
  }
}
