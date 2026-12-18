// Hand-written types for pr-command.mjs, so the TypeScript side (its test) can import
// the same predicate the bare-node hook runs. Same arrangement as harness-runtime.d.mts.

export const PR_CREATE_RE: RegExp;

/** Whether `command` opens a pull request. Deliberately accepts unknown - the hook feeds
 *  it a field off a JSON payload, and a non-string is never a match. */
export function opensPullRequest(command: unknown): boolean;

/** A literal base, null for an unresolved explicit argument, or undefined when no base was specified. */
export function pullRequestCommandBase(command: string): string | null | undefined;

/** Whether a shell tool runs the native CLI edit, with its optional writing digest. */
export interface PullRequestEditTarget {
  repository: string;
  number: number;
}

export interface PullRequestEdit {
  writingDigest: string | null;
  checkout?: string | null;
  targetPullRequest?: PullRequestEditTarget;
}
export function pullRequestEdit(command: unknown): PullRequestEdit | undefined;

/** The shell line that sets `$repo` to the checkout's origin as `owner/name`. */
export const originRepositoryShell: string;

/** The REST command Mission Control's instructions give for opening a pull request on `base`. */
export function openPullRequestCommand(base: string): string;

export const PR_URL_RE: RegExp;

/** Every distinct PR URL in `text`, in order. Accepts unknown for the same reason as above. */
export function pullRequestUrlsIn(text: unknown): string[];

/** The first PR URL in `text`, or null. Accepts unknown for the same reason as above. */
export function pullRequestUrlIn(text: unknown): string | null;
