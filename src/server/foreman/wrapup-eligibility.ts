import type { TaskKind } from "@shared/types.ts";
import { hasOperatorHandoffHold } from "@shared/goal.ts";
import { explicitHandoffRestriction, withoutHandoffRestrictions } from "../goal/handoff-restrictions.ts";

/**
 * Why Foreman must withhold the automatic handoff to a review Workflow or PR prompt.
 *
 * These are policy reasons, not persisted ids. They stay structured so callers can log the
 * stable explanation while tests assert the decision without depending on prose.
 */
/** A human-ended kind (chat, resident) with no explicit Workflow: completion is the human's. */
type AutomaticHumanEndedWrapupBlock = { kind: "human_ended"; reason: string };

type AutomaticScoutWrapupBlock = { kind: "scout"; reason: string };

export type AutomaticWrapupBlock =
  | AutomaticHumanEndedWrapupBlock
  | AutomaticScoutWrapupBlock
  | { kind: "operator_hold"; reason: string }
  | { kind: "review_artifact"; reason: string };

export interface AutomaticWrapupInput {
  /** The durable task kind when this session belongs to a Mission Control task. */
  taskKind: TaskKind | null;
  /** The task's resolved Workflow selection, or null when completion belongs to the human. */
  workflowId: string | null;
  /**
   * Whether the session has an active `foreman_complete` Workflow binding, such as one attached
   * from the console bind chip. That binding is the operator's explicit Workflow choice even
   * though it never writes `task.workflowId`.
   *
   * Required, never defaulted: `false` is the answer that retires a chat or resident completion
   * as human-ended, and that retirement consumes it. Each caller states what it knows.
   */
  automaticBinding: boolean;
  /** The resolved completion contract Foreman is about to claim. */
  objective: string | null;
  /** Repo-relative paths from the completed diff, when that evidence is available. */
  changedPaths?: readonly string[] | null;
  /** Whether the operator wants scout completions retired before automatic wrap-up. */
  skipScoutWrapup: boolean;
  /** Whether the operator wants review-only artifacts retired before automatic wrap-up. */
  skipReviewArtifactWrapup: boolean;
}

/**
 * Outputs that are meant for human review rather than automatic shipping.
 *
 * Kept deliberately narrower than every noun a scout might produce. Task kind is the durable
 * answer for investigations, audits and reports. Text classification reads only a scout and a
 * session with no task, whose wording is the best evidence of their output. A ship, bugfix or
 * Workflow-reviewed chat task's wording never decides it; see `KIND_REVIEW_ARTIFACT_EVIDENCE`.
 */
const REVIEW_ARTIFACT =
  /\b(?:mock[- ]?ups?|wireframes?|prototypes?|storyboards?|design\s+(?:concepts?|explorations?|options?)|plans?|reports?|analys(?:is|es)|research|audit\s+findings?|recommendations?)\b/i;

/** Positive evidence that the same output also asks for a shippable implementation. */
const SHIPPABLE_OUTPUT =
  /^\s*(?:(?:an?|the)\s+)?(?:(?:new|updated|working|production[- ]ready)\s+)*(?:implementation\b(?!\s+(?:plans?|notes?|details?|guides?|reports?|analys(?:is|es)|recommendations?))|code\s+changes?\b|pull\s+request\b|shippable\s+change\b|(?:source\s+)?code\b|(?:[a-z0-9.+#_-]+\s+){0,3}(?:test\s+suites?|tests?|components?|features?|applications?|apps?|modules?|endpoints?|services?)\b)/i;

/** A natural-language action whose object is a shippable change, not just discussion of one. */
const SHIPPABLE_ACTION =
  /\bimplement(?:ed|ing)?\b|\b(?:build|create|develop|ship|fix|refactor|update|deliver)\b[^.?!\n]{0,80}\b(?:implementation|source\s+code|code\s+changes?|working\s+(?:feature|application|app)|test\s+suites?|tests?|features?|applications?|apps?|components?|services?|endpoints?|modules?|codebase|bugs?|issues?)\b/i;

/** An implementation verb is sufficient when its own clause names no review artifact. */
const GENERIC_IMPLEMENTATION_ACTION =
  /\b(?:build|create|develop|ship|fix|refactor|update|deliver)\b/i;

/** An explicit publishing imperative, recognized only when it leads its own clause. */
const SHIPPING_DIRECTIVE =
  /^\s*(?:(?:please|next|then)\s*,?\s+)?(?:(?:open|raise|submit|publish|merge)\b[^.?!\n]{0,60}\b(?:pull\s+request|pr)\b|(?:commit|push)\b[^.?!\n]{0,60}\b(?:changes?|commits?|branch)\b)/i;

/** `a plan for code changes` names a topic, not a second implementation deliverable. */
const REVIEW_ARTIFACT_TOPIC =
  /\b(?:mock[- ]?ups?|wireframes?|prototypes?|storyboards?|design\s+(?:concepts?|explorations?|options?)|plans?|reports?|analys(?:is|es)|research|audit\s+findings?|recommendations?)\b[^.?!\n]{0,30}\b(?:for|on|about|of|to|that|which|explaining|describing|detailing|outlining|covering|discussing)\b/i;

/** An explicit task-contract field such as `Output: mockups`. */
const OUTPUT_FIELD =
  /^\s*(?:(?:expected|required)\s+)?(?:output|deliverables?|artifacts?)\s*:\s*(.+)$/gim;

/** A direct request to create a review artifact, even when it is not written as a field. */
const REVIEW_ARTIFACT_REQUEST =
  /\b(?:create|produce|prepare|present|draft|generate|write|deliver|compare|explore)\b[^.?!\n]{0,100}\b(?:mock[- ]?ups?|wireframes?|prototypes?|storyboards?|design\s+(?:concepts?|explorations?|options?)|plans?|reports?|analys(?:is|es)|research|audit\s+findings?|recommendations?)\b/i;

/** A review-only investigation stated directly as an imperative, without an output noun. */
const DIRECT_REVIEW_REQUEST =
  /(?:^|[.!?;:\n]\s*)(?:[-*]\s+)?(?:(?:please|first|next|then)\s*,?\s+)?(?:research|investigate|analy[sz]e|audit|assess|evaluate|review|study|survey|compare|explore|recommend)\b/im;

/** Conventional homes for review-only artifacts. Mixed code plus artifacts remains eligible. */
const REVIEW_ARTIFACT_PATH =
  /(?:^|\/)(?:(?:docs\/)?(?:mockups?|wireframes?|prototypes?|plans?|research|design[-_ ]explorations?)(?:\/|$)|[^/]*(?:mock[-_ ]?up|wireframe|prototype)[^/]*\.(?:html?|md|png|jpe?g|gif|svg|webp)$)/i;

function outputValuesRequestShipping(values: readonly string[]): boolean {
  // Treat coordinated fields as a list of deliverables. A shipping phrase only counts when
  // its own list member is not itself a plan, report, mockup, or other review artifact. Thus
  // `mockups and source code` ships, while `a plan for code changes` remains review-only.
  return values
    .flatMap((value) => value.split(/\s*(?:[,;/]|\band\b|\bplus\b)\s*/i))
    .some((part) => SHIPPABLE_OUTPUT.test(part) && !REVIEW_ARTIFACT.test(part));
}

function naturalLanguageRequestsShipping(objective: string): boolean {
  // Sentence and coordination boundaries separate "make the artifact" from a genuine follow-up
  // implementation action. Inside one clause, a review artifact followed by `for`, `on`, etc.
  // makes the code phrase its topic: "write a report on code changes" is not a request to code.
  return objective
    .split(/(?:[.!?;\n]|\bthen\b|\band\b)/i)
    .some((clause) => {
      if (REVIEW_ARTIFACT_TOPIC.test(clause)) return false;
      return SHIPPING_DIRECTIVE.test(clause) || SHIPPABLE_ACTION.test(clause) || (
        GENERIC_IMPLEMENTATION_ACTION.test(clause) && !REVIEW_ARTIFACT.test(clause)
      );
    });
}

function objectiveRequestsReviewArtifacts(objective: string): boolean {
  // A combined contract such as "Output: implementation and mockups" is shippable. Check the
  // value rather than the whole objective so an implementation task may still cite a mockup in
  // its context without changing its completion kind.
  OUTPUT_FIELD.lastIndex = 0;
  const outputValues = [...objective.matchAll(OUTPUT_FIELD)].map((match) => match[1] ?? "");
  if (outputValuesRequestShipping(outputValues)) return false;
  if (outputValues.some((value) => REVIEW_ARTIFACT.test(value))) {
    // An Output field is one part of the completion contract, not necessarily the whole of
    // it. `Implement the viewer. Output: mockups` still requests a shippable implementation;
    // the mockups only name the accompanying review deliverable.
    return !naturalLanguageRequestsShipping(objective);
  }

  // Natural-language fallback for prompts like "Present at least three HTML mockups". A prompt
  // that also explicitly asks for implementation remains eligible, which keeps "mock up, then
  // implement" from being mistaken for an artifact-only task.
  return (
    REVIEW_ARTIFACT_REQUEST.test(objective) || DIRECT_REVIEW_REQUEST.test(objective)
  ) && !naturalLanguageRequestsShipping(objective);
}

/** A path operand in a git diff header: C-quoted when it holds unusual bytes, else plain. */
const GIT_QUOTED = new RegExp(String.raw`^"(?:[^"\\]|\\.)*"$`);
const BINARY_HEADER = /^Binary files (.+) differ$/;
/** The one-letter side prefix git writes: `a/` and `b/`, or `i/`, `w/`, `c/`, `o/` under `diff.mnemonicPrefix`. */
const SIDE_PREFIX = /^[a-z]\//;
const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * Decode git's C-style path quoting. Git quotes a path holding non-ASCII bytes, quotes,
 * backslashes or control characters - `"b/docs/mockups/caf\303\251.html"` - unless
 * `core.quotePath` is off, and the session diff does not turn it off.
 */
function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const chars = Array.from(raw.slice(1, -1));
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch !== "\\") {
      bytes.push(...encoder.encode(ch));
      continue;
    }
    const octal = chars.slice(i + 1, i + 4).join("").match(/^[0-7]{3}/)?.[0];
    if (octal) {
      bytes.push(parseInt(octal, 8));
      i += 3;
    } else {
      const next = chars[i + 1] ?? "";
      bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** One header operand as a repo-relative path, or null for `/dev/null`. */
function operandPath(raw: string, prefix: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "/dev/null") return null;
  const path = unquoteGitPath(trimmed);
  return (prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path) || null;
}

/**
 * Split the two operands of a header that joins them with `separator`, such as
 * `a/x and b/x` in `Binary files a/x and b/x differ` or `a/x b/x` after `diff --git`.
 *
 * A plain path may itself hold the separator - `src/design-mockup and diagram.png` - so the
 * first occurrence is not trusted. A quoted operand must be whole. Among the remaining splits,
 * both sides naming the same file (with or without a one-letter side prefix) wins, then a
 * `/dev/null` side, then git's default `a/` and `b/` prefixes. Returns the operands with any
 * side prefix still on, or null when no split is credible.
 */
function splitOperands(rest: string, separator: string): [string, string] | null {
  const candidates: Array<{ left: string; right: string; rank: number }> = [];
  for (let at = rest.indexOf(separator); at >= 0; at = rest.indexOf(separator, at + 1)) {
    const left = rest.slice(0, at);
    const right = rest.slice(at + separator.length);
    const whole = (side: string) => !side.startsWith('"') || GIT_QUOTED.test(side);
    if (!left || !right || !whole(left) || !whole(right)) continue;
    const l = unquoteGitPath(left);
    const r = unquoteGitPath(right);
    const sameFile = l === r || (SIDE_PREFIX.test(l) && SIDE_PREFIX.test(r) && l.slice(2) === r.slice(2));
    const rank = sameFile ? 0
      : l === "/dev/null" || r === "/dev/null" ? 1
      : l.startsWith("a/") && r.startsWith("b/") ? 2
      : null;
    if (rank !== null) candidates.push({ left, right, rank });
  }
  const best = candidates.sort((x, y) => x.rank - y.rank)[0];
  return best ? [best.left, best.right] : null;
}

/**
 * The side prefixes one file block writes, read from its `diff --git` header: `a/` and `b/` by
 * default, other letters under `diff.mnemonicPrefix`, and none under `diff.noprefix`. Every
 * operand in the block is stripped of exactly these, so a real one-letter directory such as
 * `i/logo.png` survives a no-prefix diff.
 */
function blockPrefixes(header: string): [string, string] {
  const operands = splitOperands(header.slice("diff --git ".length), " ");
  if (!operands) return ["a/", "b/"];
  const [l, r] = operands.map((side) => unquoteGitPath(side));
  if (l === r) return ["", ""];
  return SIDE_PREFIX.test(l!) && SIDE_PREFIX.test(r!) ? [l!.slice(0, 2), r!.slice(0, 2)] : ["a/", "b/"];
}

/**
 * Every repo-relative path one file block of a unified git diff touches, or null when the
 * block names no file this parser can read.
 *
 * Both sides of the block count. A `+++ b/` header alone misses a binary file (git writes
 * `Binary files ... differ` instead), a deletion (`+++ /dev/null`) and the source of a rename,
 * and every file it misses is one the review-artifact backstop cannot see: a PNG-only mockup
 * diff looked empty, so it was never retired, while removing or moving source code into a
 * mockup path looked artifact-only. Only the header lines are read, so hunk content that
 * happens to start with `---` or `+++` is never taken for a path.
 */
function diffBlockPaths(block: string): string[] | null {
  const lines = block.split("\n");
  const hunk = lines.findIndex((line) => line.startsWith("@@"));
  const [src, dst] = blockPrefixes(lines[0] ?? "");
  const out: string[] = [];
  const add = (path: string | null) => {
    if (path) out.push(path);
  };
  for (const line of hunk < 0 ? lines : lines.slice(0, hunk)) {
    if (line.startsWith("--- ")) add(operandPath(line.slice(4), src));
    else if (line.startsWith("+++ ")) add(operandPath(line.slice(4), dst));
    else if (/^(?:rename|copy) from /.test(line)) add(operandPath(line.replace(/^\S+ from /, ""), ""));
    else if (/^(?:rename|copy) to /.test(line)) add(operandPath(line.replace(/^\S+ to /, ""), ""));
    else {
      const operands = splitOperands(line.match(BINARY_HEADER)?.[1] ?? "", " and ");
      if (operands) {
        add(operandPath(operands[0], src));
        add(operandPath(operands[1], dst));
      }
    }
  }
  if (out.length > 0) return out;
  // A block with no other header (a mode-only change) is still named by its `diff --git` line,
  // whose sides are bare under `diff.noprefix` and carry other letters under mnemonic prefixes.
  const operands = splitOperands(lines[0]?.slice("diff --git ".length) ?? "", " ");
  const path = operands ? operandPath(operands[1], dst) : null;
  return path ? [path] : null;
}

function readDiffPaths(patch: string): { paths: string[]; complete: boolean } {
  const out = new Set<string>();
  let complete = true;
  for (const block of patch.split(/^(?=diff --git )/m)) {
    if (!block.startsWith("diff --git ")) {
      // Text with no git file headers (a preamble, or a plain unified diff): every `+++`
      // header in it still names a file.
      for (const line of block.split("\n")) {
        const path = line.startsWith("+++ ") ? operandPath(line.slice(4), "b/") : null;
        if (path) out.add(path);
      }
      continue;
    }
    const paths = diffBlockPaths(block);
    if (!paths) complete = false;
    for (const path of paths ?? []) out.add(path);
  }
  return { paths: [...out], complete };
}

/**
 * Every repo-relative path a unified git diff touches: added, modified, deleted, renamed or
 * copied (both ends) and binary files alike. See `diffBlockPaths`.
 */
export function diffChangedPaths(patch: string): string[] {
  return readDiffPaths(patch).paths;
}

/**
 * The changed paths the review-artifact backstop may judge, or null when any file block names
 * no file this parser can read. A file the backstop cannot see could be the source change that
 * makes the diff mixed, so an incomplete list is never classified, the same as a truncated one.
 */
export function diffReviewPaths(patch: string): string[] | null {
  const { paths, complete } = readDiffPaths(patch);
  return complete ? paths : null;
}

function diffContainsOnlyReviewArtifacts(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every((path) => REVIEW_ARTIFACT_PATH.test(path));
}

/**
 * Which evidence the review-artifact classifier may read for a task of this kind.
 *
 * - `objective_and_diff`: the resolved objective's wording and the completed diff's paths.
 * - `diff`: only the completed diff's paths.
 * - `none`: the classifier never speaks about this kind.
 */
type ReviewArtifactEvidence = "objective_and_diff" | "diff" | "none";

/**
 * The one claim about kinds that the review-artifact classifier answers to.
 *
 * A statement about the KIND, read once and applied to both halves of the classifier, rather
 * than a negation dropped into two conditions - because it is one claim, and a claim split
 * across two `&&`s is one somebody later fixes in half.
 *
 * `ship`, `bugfix` and `chat` read the diff and never the objective. The kind is the
 * operator's durable statement of the expected output, and an attached Workflow is their
 * decision that the output gets reviewed; a description's wording must not overrule either.
 * A chat reaches this table only with a Workflow attached - without one it is human-ended by
 * `KIND_REQUIRES_EXPLICIT_WORKFLOW` first - so for a chat, `diff` means exactly "a chat the
 * operator sent to review is judged by what it changed, not by how it was described". The objective
 * half is deterministic text matching that runs before any verifier, so a bug report whose
 * Impact section opened a sentence with "Review rounds..." was retired, silently and finally,
 * with ten source files changed. The diff half stays: a diff entirely under mockup, wireframe,
 * prototype, plan or research paths is evidence of what the session actually produced, not of
 * how somebody happened to phrase the request.
 *
 * `plan` is exempt from both halves, and it is a requirement of this kind rather than a
 * consequence of it. Its objective says "write a plan", which `REVIEW_ARTIFACT_REQUEST`
 * matches, and its diff lands entirely under `docs/plans/**`, which `REVIEW_ARTIFACT_PATH`
 * matches. A mockup is produced FOR a review and then discarded, and shipping it would put a
 * throwaway on the default branch. A plan is a durable document whose landing on the default
 * branch is the thing that releases the phase tasks depending on it - `phased-plan` schedules
 * tasks carrying paths rather than content, and an unmerged plan leaves every one of those
 * paths dead. So the plan kind wants exactly what a ship task gets.
 *
 * `scout` keeps both halves. Its own branch is separately switchable, and an operator who
 * turns that one off has not asked for a scout's report or mockup-only output to start
 * shipping itself. A session with no task has no kind and is judged the same way
 * (`reviewArtifactEvidence`).
 *
 * `Record<TaskKind, ...>` for `TASK_KIND_INFO`'s reason: a new kind does not compile until it
 * has answered this, which is the one question about a new kind that is easiest to forget and
 * whose wrong answer is invisible until a completion is silently retired.
 */
const KIND_REVIEW_ARTIFACT_EVIDENCE: Record<TaskKind, ReviewArtifactEvidence> = {
  document: "none",
  ship: "diff",
  bugfix: "diff",
  scout: "objective_and_diff",
  plan: "none",
  pipeline: "none",
  chat: "diff",
  // A resident ships nothing on its own; it is judged by the human who closes it.
  resident: "none",
};

/** Kinds whose ordinary completion stays with the human unless a Workflow was selected. */
const KIND_REQUIRES_EXPLICIT_WORKFLOW: Record<TaskKind, boolean> = {
  document: false,
  ship: false,
  bugfix: false,
  scout: false,
  plan: false,
  pipeline: false,
  chat: true,
  resident: true,
};

/**
 * True when a task of this kind completes automatically only through an explicit Workflow: a
 * `workflowId` selected at dispatch, or an active Foreman Complete binding (`automaticBinding`).
 * Callers read it to decide whether the binding is worth looking up at all.
 */
export function kindRequiresExplicitWorkflow(kind: TaskKind | null | undefined): boolean {
  return kind != null && KIND_REQUIRES_EXPLICIT_WORKFLOW[kind];
}

/** A session with no linked task has no kind to answer for it, so it reads all the evidence. */
function reviewArtifactEvidence(kind: TaskKind | null): ReviewArtifactEvidence {
  return kind === null ? "objective_and_diff" : KIND_REVIEW_ARTIFACT_EVIDENCE[kind];
}

/**
 * The one automatic-shipping eligibility boundary shared by both Foreman completion triggers.
 *
 * A block means neither an existing Foreman-complete binding nor the built-in No-Mistakes
 * fallback may be submitted, and the direct Straight-to-PR instruction may not be typed. Manual
 * operator actions stay outside this predicate.
 *
 * An operator hold is answered LAST, and only for a completion that would otherwise be
 * eligible. The hold reserves the automatic handoff; a completion that is ineligible for one
 * (a scout, a review artifact, a human-ended kind) has no handoff to reserve, so it retires
 * exactly as it would without the hold. Checking the hold first turned "Write the report. Do
 * not open a PR." into a permanent, silent skip: the callers leave a held generation armed and
 * record nothing, so the completion was never consumed and a recurring mission's run never
 * concluded (#1807). The classifier reads the objective without its restriction lines, which
 * are an annotation about publication rather than part of the deliverable.
 */
export function automaticWrapupBlock(input: AutomaticWrapupInput): AutomaticWrapupBlock | null {
  const held = hasOperatorHandoffHold(input.objective)
    || Boolean(explicitHandoffRestriction(input.objective));
  const ineligible = completionIneligibility(held && input.objective
    ? { ...input, objective: withoutHandoffRestrictions(input.objective) || null }
    : input);
  if (ineligible) return ineligible;
  return held ? { kind: "operator_hold", reason: "the operator reserved the completion handoff" } : null;
}

/** The completions no automatic handoff may claim, whatever the operator reserved. */
function completionIneligibility(input: AutomaticWrapupInput): AutomaticWrapupBlock | null {
  // A chip-bound chat has no `workflowId`: the bind chip attaches a binding in the workflow
  // store and leaves the task row alone. Its active Foreman Complete binding is still the
  // operator's explicit choice that this completion be reviewed, so it counts as one.
  if (
    kindRequiresExplicitWorkflow(input.taskKind) &&
    input.workflowId === null &&
    !input.automaticBinding
  ) {
    return {
      kind: "human_ended",
      reason: `the linked ${input.taskKind} task has no explicit Workflow`,
    };
  }

  if (input.skipScoutWrapup && input.taskKind === "scout") {
    return { kind: "scout", reason: "the linked task kind is scout" };
  }

  // Read once and applied to both halves below: what the classifier may read about this task
  // is one answer about its kind, and the two halves must not be able to answer it differently.
  const evidence: ReviewArtifactEvidence = input.skipReviewArtifactWrapup
    ? reviewArtifactEvidence(input.taskKind)
    : "none";

  if (
    evidence === "objective_and_diff" &&
    input.objective &&
    objectiveRequestsReviewArtifacts(input.objective)
  ) {
    return {
      kind: "review_artifact",
      reason: "the requested output is a review artifact rather than a shippable change",
    };
  }

  if (
    evidence !== "none" &&
    input.changedPaths &&
    diffContainsOnlyReviewArtifacts(input.changedPaths)
  ) {
    return {
      kind: "review_artifact",
      reason: "the completed diff contains only review artifacts",
    };
  }

  return null;
}
