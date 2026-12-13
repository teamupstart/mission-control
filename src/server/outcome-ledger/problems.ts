// The texts a lesson's `receipt_problem` records, one per failed receipt check. Fixed: a later
// phase may add a text, but never reuses one for a different meaning. A lesson with several
// problems records each, joined by "; ". No imports, so the schema migration can name one.
// See `docs/outcome-ledger.md#the-receipt`.

/** The report's review has no decision whose id is this lesson's slug. */
export const LESSON_NO_DECISION = "no decision for this lesson";
/** An added or updated file has no `approval:` front matter key at its commit. */
export const LESSON_MISSING_APPROVAL_KEY = "missing approval key";
/** The file's `approval:` key names a review other than the report's. */
export const LESSON_FOREIGN_APPROVAL_KEY = "approval key names another review";
/** A lesson recorded before receipts existed: no key was written, and none was checked. */
export const LESSON_RECORDED_BEFORE_APPROVAL_KEYS = "recorded before approval keys";
/** The file's bytes at the merge differ from those the human approved at the commit. */
export const LESSON_CONTENT_CHANGED = "content changed after approval";
/** A removed lesson's file is still there at the merge commit, so the removal did not land. */
export const LESSON_STILL_PRESENT = "file still present at merge";
/** An added or updated lesson's file is not there at the merge commit. */
export const LESSON_ABSENT_AT_MERGE = "file absent at merge";
/** The file at the merge commit is larger than a memory file may be. */
export const LESSON_TOO_LARGE_AT_MERGE = "file too large at merge";
/** The carrying pull request merged a week ago and its merge commit is still unknown or unreadable. */
export const LESSON_MERGE_COMMIT_UNKNOWN = "merge commit unknown";

/** Problems that settle a lesson's publication for good: the sweep stops evaluating it. */
export const SETTLED_PUBLICATION_PROBLEMS: readonly string[] = [
  LESSON_STILL_PRESENT,
  LESSON_ABSENT_AT_MERGE,
  LESSON_TOO_LARGE_AT_MERGE,
  LESSON_MERGE_COMMIT_UNKNOWN,
];

/** A lesson's problems as stored: each once, in the order they were found, or null for none. */
export function withProblem(existing: string | null, problem: string | null): string | null {
  const parts = existing ? existing.split("; ") : [];
  if (problem && !parts.includes(problem)) parts.push(problem);
  return parts.length ? parts.join("; ") : null;
}

export function hasProblem(stored: string | null, problem: string): boolean {
  return stored !== null && stored.split("; ").includes(problem);
}
