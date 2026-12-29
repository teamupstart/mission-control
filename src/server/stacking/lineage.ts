import type { InspectorPr, Task } from "@shared/types.ts";
import { openPullRequestCommand, pullRequestCommandBase } from "@shared/pr-command.mjs";
import { expectedStackBase, parentMergedOffDefault, stackPrNumber, stackReleased, type Ancestry } from "@shared/stacking.ts";
import {
  getInspectorPr,
  latestStackLineage,
  noteInspectorPrStack,
  recordInspectorPrLineage,
  releaseInspectorPrStack,
  revokeInspectorPrStack,
  updateInspectorPr,
} from "../db.ts";
import { parsePrUrl, type PrSnapshot } from "../inspector/github.ts";
import type { GitHubTransient } from "../github/quota.ts";
import type { StackGitHub } from "./github.ts";
import { canonicalWorktreePath } from "../worktrees/path.ts";
import { isGitBranchName } from "../git/branch-name.ts";

// A stacked pull request's lineage on its Inspector row, the base it belongs on, and the
// release check that frees it to merge. All of it runs from GitHub data; nothing here runs
// git in a worktree, and the only GitHub write is a base edit.

/** What adoption needs to know about the session that opened the pull request. */
export interface LineageSource {
  /** The task the opening session is running, if any. */
  task: Task | undefined;
  /** The session's work episode at adoption. */
  episodeId: string | null;
}

/**
 * Write the lineage onto a freshly adopted pull request row, when the session that opened it
 * is running a stacked task and the pull request is in that task's PRIMARY repository.
 *
 * SYNCHRONOUS, and called in the same turn that adopts the row, before anything can inspect
 * it. That ordering is the safety property: a stacked child opened straight against the
 * default branch carries no stacking signal on GitHub, so if its row could be read before
 * its lineage was written, the merge gate would see an ordinary pull request and skip the
 * stack hold. With no await between adoption and this write there is no such window.
 *
 * "Primary repository" is decided without a network or git read: the child's pull request
 * must be in the same GitHub repository as the parent pull request it was cut on, and
 * readiness only ever stamps a parent pull request it proved is in the prerequisite's primary
 * repository (the same repository as the child's, since stacking is same-repository only).
 * A pull request in a secondary repository is therefore in a different GitHub repository
 * and gets no lineage.
 *
 * The first child pull request of a work episode is seeded from the task's dispatch. A later
 * one for the same task, repository and episode - a replacement opened after its parent
 * closed, say - copies the most recently adopted previous row's lineage unchanged, so a
 * replacement never reverts to the parent the task was originally cut on. Written once:
 * `recordInspectorPrLineage` refuses to overwrite existing lineage.
 */
export function adoptStackLineage(prKey: string, source: LineageSource, now: number): boolean {
  const row = getInspectorPr(prKey);
  const task = source.task;
  if (!row || row.stack || !task?.stackParentTaskId || !task.stackPrUrl) return false;
  const parent = parsePrUrl(task.stackPrUrl);
  if (!parent) return false;
  if (parent.owner.toLowerCase() !== row.owner.toLowerCase() || parent.repo.toLowerCase() !== row.repo.toLowerCase()) {
    return false;
  }
  const inherited = latestStackLineage(task.id, row.owner, row.repo, source.episodeId, prKey);
  return recordInspectorPrLineage(prKey, {
    taskId: task.id,
    episode: source.episodeId,
    adoptedAt: now,
    parentPrUrl: inherited?.parentPrUrl ?? task.stackPrUrl,
    baseSha: inherited ? inherited.baseSha : task.stackBaseSha ?? null,
    history: inherited?.history ?? [],
  });
}

/**
 * Point a stacked pull request at the branch it belongs on, if it is not there already.
 *
 * The expected base comes from the row's CURRENT parent, never from the task: the parent's
 * branch while it is open, and the default branch once it has merged or closed. So a
 * replacement child opened against the default branch after its parent closed is left there,
 * and nothing is ever retargeted to a finished parent's (possibly deleted) branch. Unknown
 * state retargets nothing.
 */
/**
 * Pull requests whose base is being edited right now. The adoption-time correction and the
 * Inspector tick's reconciliation both retarget, and a second edit started before the first
 * lands would ask GitHub for the same change twice; whichever comes second waits a tick.
 */
const retargeting = new Set<string>();
export function retargetInFlight(prKey: string): boolean {
  return retargeting.has(prKey);
}
export async function withRetarget<T>(prKey: string, run: () => Promise<T>): Promise<T | null> {
  if (retargeting.has(prKey)) return null;
  retargeting.add(prKey);
  try {
    return await run();
  } finally {
    retargeting.delete(prKey);
  }
}

export async function correctStackBase(
  prKey: string,
  github: StackGitHub,
  now: number,
): Promise<"unchanged" | "retargeted" | "unknown" | "failed"> {
  return (await withRetarget(prKey, () => correctStackBaseNow(prKey, github, now))) ?? "unchanged";
}

async function correctStackBaseNow(
  prKey: string,
  github: StackGitHub,
  now: number,
): Promise<"unchanged" | "retargeted" | "unknown" | "failed"> {
  const row = getInspectorPr(prKey);
  if (!row?.stack) return "unchanged";
  const cwd = row.cwd ?? row.repoRoot;
  const [parent, child] = await Promise.all([
    github.prRefs(cwd, row.stack.parentPrUrl),
    github.prRefs(cwd, row.url),
  ]);
  if (!parent.ok || !parent.value || !child.ok || !child.value) {
    noteInspectorPrStack(prKey, "could not read the stacked base from GitHub", now);
    return "unknown";
  }
  if (child.value.state !== "OPEN") return "unchanged";
  const defaultBranch = child.value.defaultBranch || null;
  if (parentMergedOffDefault(parent.value, defaultBranch)) {
    // Its parent's work never reached the default branch, so the child stays where it is.
    noteInspectorPrStack(prKey, `not retargeted: #${stackPrNumber(row.stack.parentPrUrl) ?? "?"} merged into ${parent.value.baseRefName}, not ${parent.value.defaultBranch || defaultBranch}`, now);
    return "unchanged";
  }
  const expected = expectedStackBase(parent.value, defaultBranch);
  if (!expected) {
    noteInspectorPrStack(prKey, "could not work out which branch this stacked pull request belongs on", now);
    return "unknown";
  }
  if (child.value.baseRefName === expected) return "unchanged";
  const result = await github.retarget(cwd, row.owner, row.repo, row.number, expected);
  if (!result.ok) {
    noteInspectorPrStack(prKey, `could not move the base from ${child.value.baseRefName || "?"} to ${expected}: ${(result.error ?? "refused").slice(0, 160)}`, now);
    return "failed";
  }
  noteInspectorPrStack(prKey, `base moved from ${child.value.baseRefName || "?"} to ${expected}`, now);
  return "retargeted";
}

/**
 * Run the stack release check for a lineage-bearing row against the snapshot this tick just
 * read, and record the release against that exact head when it passes. True when the row is
 * released for this head after the call.
 *
 * Asked only while the base is already the default branch - before then the check cannot
 * pass, so its compare calls would buy nothing. The current parent is read from GitHub
 * rather than from the ledger, because the ledger retires a finished pull request's row
 * and may never have polled its merge.
 *
 * A release already recorded for this head is final only when it was GRANTED under a merged
 * parent: a merge cannot be undone, and that release verified the merge commit is in this
 * head. One granted under a closed parent is re-evaluated even after that parent merges. A release granted while
 * the parent was closed is re-evaluated on every call, because a closed pull request can be
 * reopened, and a reopened parent is an unmerged prerequisite again. A release that no longer
 * passes, or whose parent can no longer be read, is revoked rather than trusted.
 */
export async function refreshStackRelease(
  pr: InspectorPr,
  snapshot: PrSnapshot,
  dir: string,
  github: StackGitHub,
  now: number,
): Promise<boolean> {
  const lineage = pr.stack;
  if (!lineage || !snapshot.headSha) return false;
  const releasedHere = lineage.releasedHeadSha === snapshot.headSha;
  // Final only when the release itself was granted under a MERGED parent: that is the one
  // that verified the parent's merge commit is in this head. A release granted while the
  // parent was closed verified something else (the child carries none of the parent), and a
  // parent reopened and merged since then still needs its merge commit checked.
  const finalHere = releasedHere && lineage.releasedBasis === "merged";
  // The ledger already saw the parent merge: final, and nothing to ask GitHub - unless what it
  // saw was a merge into some other branch than this child's default branch.
  if (finalHere && ledgerParentState(lineage.parentPrUrl) === "MERGED"
    && !ledgerParentMergedOffDefault(lineage.parentPrUrl, snapshot.defaultBranch || null)) return true;
  const withdraw = (): false => {
    if (releasedHere) revokeInspectorPrStack(pr.key, now);
    return false;
  };
  const base = snapshot.baseRefName || null;
  const defaultBranch = snapshot.defaultBranch || null;
  if (!base || !defaultBranch || base !== defaultBranch) return withdraw();
  const parent = await github.prRefs(dir, lineage.parentPrUrl);
  if (!parent.ok || !parent.value) return withdraw();
  // A parent that merged off the default branch releases nothing, and withdraws a release
  // granted before it merged: the child would land on the default branch without its work.
  if (parentMergedOffDefault(parent.value, defaultBranch)) return withdraw();
  if (finalHere && parent.value.state === "MERGED") return true;
  const ancestry = async (commit: string | null): Promise<Ancestry> => {
    if (!commit) return null;
    const answer = await github.isAncestor(dir, pr.owner, pr.repo, commit, snapshot.headSha);
    return answer.ok && answer.value !== undefined ? answer.value : null;
  };
  const merged = parent.value.state === "MERGED";
  const closed = parent.value.state === "CLOSED";
  const released = stackReleased({
    baseRefName: base,
    defaultBranch,
    parentState: parent.value.state,
    parentMergeCommitInHead: merged ? await ancestry(parent.value.mergeCommitSha) : null,
    stackBaseInHead: closed ? await ancestry(lineage.baseSha) : null,
    parentLastHeadInHead: closed ? await ancestry(parent.value.headSha) : null,
  });
  if (!released) return withdraw();
  const basis = merged ? "merged" : "closed";
  if (!releasedHere || lineage.releasedBasis !== basis) releaseInspectorPrStack(pr.key, snapshot.headSha, basis, now);
  return true;
}

/**
 * Whether the review recorded on `pr` still describes the pull request's diff, judged by the
 * base COMMIT rather than the base branch name.
 *
 * GitHub diffs a pull request from the merge base of its head and its base. A stacked
 * parent that is rebased or force-pushed keeps its branch name while that merge base moves,
 * so the child's diff changes under an unchanged head and an unchanged base name. A review
 * made before that cannot authorize a merge after it.
 *
 * - `current`: nothing to check, or GitHub confirms the merge base is the one reviewed. A
 *   base that only moved forward is recorded as the new reviewed tip, so the two compare
 *   calls run once per base move, not once per tick.
 * - `changed`: the merge base moved, or no reviewed base was recorded: review again.
 * - `unknown`: GitHub could not say for the current base: neither merge nor re-review.
 *
 * Checked only for a pull request with stack lineage or a known base other than the default
 * branch. A pull request on the default branch keeps the head-only rule: that branch
 * advancing never moves the merge base of an unchanged head.
 */
export async function reviewedStackBase(
  pr: InspectorPr,
  snapshot: PrSnapshot,
  dir: string,
  github: StackGitHub,
  now: number,
): Promise<"current" | "changed" | "unknown" | GitHubTransient> {
  const base = snapshot.baseRefName || null;
  const defaultBranch = snapshot.defaultBranch || null;
  const stacked = pr.stack !== null && pr.stack !== undefined;
  // An unknown base on an ordinary pull request is the merge gate's to refuse
  // (`base-not-default`), not a reason to stop reviewing it.
  if (!stacked && !(base && defaultBranch && base !== defaultBranch)) return "current";
  // A new head is reviewed again anyway, and the review gate matches heads first.
  if (!snapshot.headSha || snapshot.headSha !== pr.headSha) return "current";
  const tip = snapshot.baseSha || null;
  if (!tip) return "unknown";
  // A stacked child may have changed branches without changing the tip.
  // The legacy default-branch assumption cannot establish which diff it reviewed.
  if (stacked && base && !pr.reviewedBaseRef) return "changed";
  if (pr.reviewedBaseSha === tip) return "current";
  if (!pr.reviewedBaseSha) return "changed";
  const current = await github.mergeBase(dir, pr.owner, pr.repo, tip, snapshot.headSha);
  if (!current.ok || !current.value) return current.transient ?? "unknown";
  // A reviewed tip GitHub no longer knows (force-pushed away and collected) cannot vouch for
  // anything: review again.
  const then = await github.mergeBase(dir, pr.owner, pr.repo, pr.reviewedBaseSha, snapshot.headSha);
  if (then.transient) return then.transient;
  if (!then.ok || !then.value || then.value !== current.value) return "changed";
  updateInspectorPr(pr.key, { reviewedBaseSha: tip }, now);
  return "current";
}

/** The ledger saw the parent's base, and it is not this child's default branch. */
function ledgerParentMergedOffDefault(parentPrUrl: string, defaultBranch: string | null): boolean {
  const parsed = parsePrUrl(parentPrUrl);
  const row = parsed ? getInspectorPr(parsed.key) : null;
  return Boolean(row?.baseRefName && defaultBranch && row.baseRefName !== defaultBranch);
}

/** The parent's state as far as the local ledger knows it, without asking GitHub. */
function ledgerParentState(parentPrUrl: string): "OPEN" | "CLOSED" | "MERGED" | null {
  const parsed = parsePrUrl(parentPrUrl);
  const row = parsed ? getInspectorPr(parsed.key) : null;
  if (!row) return null;
  if (row.mergedAt !== null || row.observedState === "MERGED") return "MERGED";
  if (row.observedState === "CLOSED") return "CLOSED";
  if (row.state === "open" && row.observedState === "OPEN") return "OPEN";
  return null;
}

/**
 * What to tell a stacked task's session about the base of the pull request it opens. The
 * command names origin's repository (`openPullRequestCommand`), so it works on a fork whose
 * parent enforces SAML SSO.
 *
 * Computed from the same expected-base rule base correction uses, at the moment the text is
 * built: the current parent (the most recently adopted lineage row of this task's current
 * episode, else the parent the task was cut on) and that parent's state as the ledger last
 * observed it. When that state is unknown the sentence states the rule instead of guessing.
 * Null for a task that is not stacked.
 */
function stackPublicationParent(task: Task, episodeId: string | null | undefined) {
  if (!task.stackParentTaskId || !task.stackPrUrl) return null;
  const parsed = parsePrUrl(task.stackPrUrl);
  if (!parsed) return null;
  // `undefined` is a launch: a brand-new episode that has no pull request row yet, so the
  // parent is the one this dispatch was just cut on and nothing is looked up.
  const lineage = episodeId === undefined
    ? null
    : latestStackLineage(task.id, parsed.owner, parsed.repo, episodeId, "");
  const parentUrl = lineage?.parentPrUrl ?? task.stackPrUrl;
  const number = stackPrNumber(parentUrl);
  const parentKey = parsePrUrl(parentUrl)?.key;
  const parentRow = parentKey ? getInspectorPr(parentKey) : null;
  const dispatchParent = parentUrl === task.stackPrUrl;
  const branch = parentRow?.headRefName ?? (dispatchParent ? task.stackBaseBranch ?? null : null);
  const state = ledgerParentState(parentUrl) ?? (dispatchParent ? "OPEN" : null);
  return { parentUrl, number, branch, state };
}

export type PullRequestPublicationBase = { kind: "branch"; name: string } | { kind: "default" } | { kind: "unknown" };

const DEFAULT_BASE_PHRASE = /^(?:the )?(?:repository(?:'s)? default(?: branch)?|default branch)\b/i;
const EXPLICIT_DEFAULT_BASE = Symbol("explicit default PR base");
const CONVENTIONAL_BASE_NAME = /^(?:main|trunk|staging|production)$/i;
const REVIEW_PURPOSE_VERB = /^(?:review|test)$/i;
const PUBLICATION_CLAUSE = /(?:^|[.!?,;]\s+|\s+(?:and|then)\s+)(?:please\s+)?(?:open|create|submit)\s+(?:(?:a|the|this|its)\s+)?(?:draft\s+)?(?:PR|pull request)\s+(?:on\s+github(?:\.com)?,?\s+)?(against|into|to|on|targeting|with (?:the )?base(?: branch)?)(?:\s+|$)/gi;

function prosePublicationBase(destination: string, text: string): string | typeof EXPLICIT_DEFAULT_BASE | null | undefined {
  const needsBranchHint = destination === "to";
  const clause = text.replace(/^the\s+/i, "");
  if (DEFAULT_BASE_PHRASE.test(clause)) return EXPLICIT_DEFAULT_BASE;
  if (destination === "on" && /^github(?:\.com)?(?=$|\s|[.,;!?](?=\s|$))/i.test(clause)) return undefined;
  const labeled = /^branch(?:\s+|$)/i.exec(clause);
  const target = labeled ? clause.slice(labeled[0].length) : clause;
  if (/^[`'"]/.test(target)) return /^(`+|['"])(.*?)\1(?=$|[\s.,;!?])/.exec(target)?.[2] ?? null;

  const bare = /^(\S+?)(?=$|[.,;!?]\s+\S|\s+(?:branch|rather than|instead of|before|after|once|when|while|until|if|and|so|with|for|to|in order to)\b)/i.exec(target)?.[1];
  const branchShape = /[/+]|[._-]\d/;
  // Generic prose such as "against the correct base" leaves the selection to the repository.
  if (!bare) {
    if (!labeled && /^correct base\b/i.test(target)) return undefined;
    const firstWord = target.split(/\s/, 1)[0]!;
    return labeled || !target || !needsBranchHint || branchShape.test(firstWord) || CONVENTIONAL_BASE_NAME.test(firstWord)
      ? null : undefined;
  }
  // “To” can introduce a purpose. Branch syntax or an independent instruction can
  // mark a destination. A timing clause alone can modify either a verb or a branch.
  const remainder = target.slice(bare.length);
  const requestsPullRequestUrl = /^,?\s+and\s+(?:report|return|send|share|provide)\s+(?:(?:me|us)\s+)?(?:the|its)\s+(?:(?:PR|pull request)\s+)?(?:URL|link)\b/i.test(remainder);
  const explicitBranch = labeled || branchShape.test(bare) || /^\s+branch\b/i.test(remainder);
  const separateInstruction = requestsPullRequestUrl || /^(?:(?:,|\s+and)\s+then\b|[.!?]\s+)/i.test(remainder);
  const branch = bare.replace(/[.,;!?]$/, "");
  if (branch === "default" && !labeled) return EXPLICIT_DEFAULT_BASE;
  if (needsBranchHint && !explicitBranch) {
    // A conventional branch name can end the request or precede a separate instruction.
    // Other plain words can be purpose verbs and need a branch cue.
    if (CONVENTIONAL_BASE_NAME.test(branch)) {
      return !remainder || separateInstruction || /^,?\s+and\b/i.test(remainder) ? branch : null;
    }
    if (REVIEW_PURPOSE_VERB.test(branch) && (!remainder || /^[.!?]\s/.test(remainder))) return undefined;
    return !remainder || separateInstruction || /^\s+(?:before|after|once|when|while|until|if)\b/i.test(remainder) ? null : undefined;
  }
  return branch;
}

/** Read an explicit base from the operator's task text. Ambiguous instructions need clarification. */
function requestedPublicationBase(intent: string): PullRequestPublicationBase | null {
  const bases = new Set<string | typeof EXPLICIT_DEFAULT_BASE>();
  for (const rawLine of intent.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*]\s+/, "");
    const directive = /^(?:PR|pull request) base(?: branch)?\s*:\s*(.*)$/i.exec(line)?.[1];
    let selections: Array<string | typeof EXPLICIT_DEFAULT_BASE | null | undefined>;
    if (directive !== undefined) {
      const text = directive.trim();
      const label = /^(?:the\s+)?branch\s+/i.exec(text);
      const target = label ? text.slice(label[0].length) : text;
      selections = [!label && (target === "default" || DEFAULT_BASE_PHRASE.test(target)) ? EXPLICIT_DEFAULT_BASE
        : /^[`'"]/.test(target) ? /^(`+|['"])(.*?)\1$/.exec(target)?.[2] ?? null : target];
    } else {
      const code = /^(`+)(.*?)\1(?=$|[\s.,;!?])/.exec(line)?.[2];
      const clauses = [...line.matchAll(PUBLICATION_CLAUSE)];
      selections = clauses.map((clause, index) => prosePublicationBase(clause[1]!.toLowerCase(),
        line.slice(clause.index! + clause[0].length, clauses[index + 1]?.index).trim()));
      if (selections.every(selection => selection === undefined)) {
        selections = [pullRequestCommandBase(code ?? line.replace(/^`+/, ""))];
      }
    }
    for (const branch of selections) {
      if (branch === undefined) continue;
      if (branch === null || (branch !== EXPLICIT_DEFAULT_BASE && !isGitBranchName(branch))) return { kind: "unknown" };
      bases.add(branch);
    }
  }
  if (bases.size > 1) return { kind: "unknown" };
  const [branch] = bases;
  if (branch === undefined) return null;
  return typeof branch === "string" ? { kind: "branch", name: branch } : { kind: "default" };
}

/** The intended base and its stack provenance for the issued repository. */
export function taskPublicationTarget(task: Task | undefined, episodeId: string | null | undefined, repoRoot: string | null): {
  base: PullRequestPublicationBase;
  parent: ReturnType<typeof stackPublicationParent>;
  stackParentTaskId?: string;
} {
  if (!task?.repoRoot || !repoRoot || canonicalWorktreePath(task.repoRoot) !== canonicalWorktreePath(repoRoot)) {
    return { base: { kind: "default" }, parent: null };
  }
  const requested = requestedPublicationBase(task.intent ?? "");
  if (!task.stackParentTaskId) return { base: requested ?? { kind: "default" }, parent: null };
  const { stackParentTaskId } = task;
  const parent = stackPublicationParent(task, episodeId);
  const finished = parent?.state === "MERGED" || parent?.state === "CLOSED";
  const parentBranch = parent ? parent.branch : task.stackBaseBranch;
  const branch = task.stackPrUrl && parent?.state !== "OPEN" ? null : parentBranch;
  const base: PullRequestPublicationBase = finished ? { kind: "default" }
    : branch ? { kind: "branch", name: branch } : { kind: "unknown" };
  // A named parent branch remains compatible with the stack's transition to the default.
  // An unrelated branch or an explicit default while the parent is open needs confirmation.
  const compatible = !requested || (requested.kind === "branch" && requested.name === (finished ? parentBranch : branch))
    || (requested.kind === "default" && finished);
  return { base: compatible ? base : { kind: "unknown" }, parent, stackParentTaskId };
}

export function taskPullRequestInstruction(task: Task, episodeId: string | null | undefined, repoRoot: string | null = task.repoRoot): string | null {
  return renderTaskPublicationInstruction(taskPublicationTarget(task, episodeId, repoRoot));
}

export function renderTaskPublicationInstruction({ base, parent }: ReturnType<typeof taskPublicationTarget>): string | null {
  if (!parent) {
    if (base.kind === "branch") {
      // A literal ref may itself contain backticks. Render that name as data in its own block.
      if (base.name.includes("`")) return `Open the pull request against the task's requested base branch given in this JSON string.\n~~~json\n${JSON.stringify(base.name)}\n~~~`;
      return `Open the pull request against the task's requested base branch \`${base.name}\`.`;
    }
    if (base.kind === "unknown") return "Confirm the intended pull request base before publishing.";
    return null;
  }
  const { parentUrl, number, branch, state } = parent;
  const stackedLine = `Start the pull request description with "Stacked on #${number ?? "?"}" (${parentUrl}).`;
  const lines = ["## Stacked pull request", `This task is stacked on ${parentUrl}.`];
  if (base.kind === "branch") {
    const command = openPullRequestCommand(base.name);
    lines.push("Open its pull request in this repository using the parent branch.",
      `~~~sh\n${command}\n~~~`, stackedLine);
  } else if (base.kind === "default") {
    lines.push(
      `That pull request has ${state === "MERGED" ? "merged" : "closed"}, so open this one against the repository's default branch.`,
      stackedLine,
    );
  } else {
    lines.push(
      `Confirm the intended pull request base and the state of #${number ?? "?"} before publishing. Its head branch${branch ? ` (\`${branch}\`)` : ""} is the base while it is open. After it merges or closes, use the repository's default branch.`,
      stackedLine,
    );
  }
  lines.push("Mission Control corrects the base automatically if it is wrong, and never merges a pull request whose base is not the default branch.");
  return lines.join("\n");
}
