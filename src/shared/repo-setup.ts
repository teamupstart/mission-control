import { z } from "zod";
import { clipToWidth, displayWidth, terminalSafe } from "./display-width.ts";
import { TASK_STATUSES } from "./types.ts";

/**
 * The repository setup contract (`docs/repo-setup.md`, plan
 * `docs/plans/repo-setup-detection-and-nudge`, section 5). One deterministic answer to "has this
 * repository run agent setup?", the per-repository Not now and Never choices, and every shape the
 * setup task, the dashboard note and the Claude Code row build on.
 *
 * Browser safe: no `node:` imports. After it ships it changes only additively, each change in its
 * own `contract:` commit, and `REPO_SETUP_REASONS` is append-only.
 */

/** The preview flag that gates every repository setup route, block and surface. */
export const REPO_SETUP_FLAG_ID = "repo-setup";

/**
 * Why a repository needs setup. Append-only. v1 produces `no-agents-md` and `no-memory-index`;
 * the three facts reasons are declared so the contract never changes shape, and only an override's
 * facts check produces them.
 */
export const REPO_SETUP_REASONS = ["no-agents-md", "no-repo-facts", "repo-facts-invalid",
  "no-memory-index", "facts-stale"] as const; // append-only
export type RepoSetupReason = (typeof REPO_SETUP_REASONS)[number];

/** What a surface may answer the nudge with. `reset` (Ask again) is the dashboard's alone. */
export const REPO_SETUP_CHOICES = ["start", "later", "never", "reset"] as const;
export type RepoSetupChoice = (typeof REPO_SETUP_CHOICES)[number];

/** How long Not now keeps the nudge quiet. */
export const REPO_SETUP_QUIET_MS = 7 * 24 * 60 * 60 * 1000;

/** The line a setup task's pull request description carries. */
export const REPO_SETUP_PR_MARKER = "mission-control-agent-setup";

/** The task label a setup task carries, for people to filter by. Never its identity. */
export const REPO_SETUP_TASK_LABEL = "agent-setup";

/** The widest `repoSetupCopy(...).line` may be, so it fits one terminal row beside its keys. */
export const REPO_SETUP_LINE_MAX_COLUMNS = 72;

export const RepoSetupReasonSchema = z.enum(REPO_SETUP_REASONS);
export const RepoSetupChoiceSchema = z.enum(REPO_SETUP_CHOICES);

const Text = z.string().min(1);
/** An absolute path, by its leading slash: Mission Control runs on POSIX hosts. */
const AbsolutePath = z.string().min(1).refine((value) => value.startsWith("/"), "must be an absolute path");
const Reasons = z.array(RepoSetupReasonSchema).min(1);

/* ------------------------------------------------------------------ the check (plan 4.1) */

/**
 * The setup check's answer for one repository, read from one committed tree.
 *
 * - `set-up`: both files are present at `baseOid`, the commit `ref` named when it was read.
 * - `needed`: at least one reason. `ref` and `baseOid` are null for a repository with no commit.
 * - `not-applicable`: not a git checkout (`not-a-checkout`), or git gave no answer (`unknown`).
 * - `error`: git failed or timed out after the checkout test passed.
 *
 * Only `needed` ever nudges.
 */
export const RepoSetupCheckSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("set-up"), ref: Text, baseOid: Text }),
  z.object({ state: z.literal("needed"), ref: Text.nullable(), baseOid: Text.nullable(), reasons: Reasons }),
  z.object({ state: z.literal("not-applicable"), why: z.enum(["not-a-checkout", "unknown"]) }),
  z.object({ state: z.literal("error"), reason: Text }),
]);
export type RepoSetupCheck = z.infer<typeof RepoSetupCheckSchema>;

/* ------------------------------------------------------------- the view (plan 4.2) */

/** Why the nudge is hidden, first match in this order. */
export const REPO_SETUP_HIDDEN_REASONS = ["set-up", "not-applicable", "error", "quiet", "never", "task-open"] as const;
export type RepoSetupHiddenReason = (typeof REPO_SETUP_HIDDEN_REASONS)[number];

export const RepoSetupTaskRefSchema = z.object({ id: Text, title: z.string() });
export type RepoSetupTaskRef = z.infer<typeof RepoSetupTaskRefSchema>;

/**
 * The daemon's one answer for a repository: the check, folded with its stored choices and any open
 * setup task. Renderers draw `prompt.show` and never recompute it.
 */
export const RepoSetupViewSchema = z.object({
  repoRoot: Text,
  repoName: Text,
  check: RepoSetupCheckSchema,
  prompt: z.object({
    show: z.boolean(),
    hiddenBecause: z.enum(REPO_SETUP_HIDDEN_REASONS).nullable(),
    quietUntil: z.number().int().nullable(),
    setupTask: z.object({ id: Text, title: z.string(), status: z.enum(TASK_STATUSES) }).nullable(),
  }),
});
export type RepoSetupView = z.infer<typeof RepoSetupViewSchema>;

/* --------------------------------------------------- the dashboard routes (plan 4.2) */

/** `GET /api/repos/setup?repo=<root>`. */
export const RepoSetupQuerySchema = z.object({ repo: AbsolutePath });

/** `POST /api/repos/setup`. */
export const RepoSetupChoiceRequestSchema = z.object({ repoRoot: AbsolutePath, choice: RepoSetupChoiceSchema });
export type RepoSetupChoiceRequest = z.infer<typeof RepoSetupChoiceRequestSchema>;

/**
 * How a choice ended. `filed` is a new setup task (also when the dispatch door held it in the
 * backlog), `existing` the open one instead of another, and `recorded` a Not now, Never or Ask again.
 */
export const REPO_SETUP_OUTCOMES = ["filed", "existing", "recorded"] as const;
export type RepoSetupOutcome = (typeof REPO_SETUP_OUTCOMES)[number];

/** The 200 answer to `POST /api/repos/setup`. */
export const RepoSetupChoiceAnswerSchema = z.object({
  view: RepoSetupViewSchema,
  outcome: z.enum(REPO_SETUP_OUTCOMES),
  receipt: Text,
  task: RepoSetupTaskRefSchema.optional(),
});
export type RepoSetupChoiceAnswer = z.infer<typeof RepoSetupChoiceAnswerSchema>;

/**
 * Refusal kinds. 409 carries `not-applicable`, `set-up`, `open-pr` or `no-commits`; 503 carries
 * `unavailable` (a check or the pull request lookup could not answer, the setup skill is off at
 * filing, the task could not be created, or `start` in a build without the setup task).
 */
export const REPO_SETUP_REFUSALS = ["not-applicable", "set-up", "open-pr", "no-commits", "unavailable"] as const;
export type RepoSetupRefusalKind = (typeof REPO_SETUP_REFUSALS)[number];

/** The one refusal shape, for 409 and 503, on both routes. */
export const RepoSetupRefusalSchema = z.object({
  error: Text,
  kind: z.enum(REPO_SETUP_REFUSALS),
  url: z.string().optional(),
  receipt: Text,
});
export type RepoSetupRefusal = z.infer<typeof RepoSetupRefusalSchema>;

/** `GET /api/repos/setup/never`: every repository marked Never, newest first. */
export const RepoSetupNeverListSchema = z.object({
  repos: z.array(z.object({ repoRoot: Text, repoName: Text, neverAt: z.number().int() })),
});
export type RepoSetupNeverList = z.infer<typeof RepoSetupNeverListSchema>;

/* ------------------------------------------------------------------ the event (plan 4.2) */

/**
 * The server event every recorded choice emits (and, from the setup task's phase, every status
 * change of a setup task). Content-free: it names only the repository's main checkout root, and a
 * reader of that repository's view re-reads `GET /api/repos/setup`. Out of the reconnect snapshot,
 * since the view is an HTTP read. `ServerEvent` in `src/shared/types.ts` carries it as is.
 */
export const RepoSetupChangedEventSchema = z.object({ type: z.literal("repo_setup_changed"), repoRoot: Text });
export type RepoSetupChangedEvent = z.infer<typeof RepoSetupChangedEventSchema>;

/* ------------------------------------------------------- the Claude Code door (plan 5) */

/** The choices a home session may send. `reset` is dashboard-only. */
export const HOME_REPO_SETUP_CHOICES = ["start", "later", "never"] as const;

/** `POST /dispatch/repo-setup`. The repository is always the stored session's, never the body's. */
export const HomeRepoSetupRequestSchema = z.object({ sessionId: Text, choice: z.enum(HOME_REPO_SETUP_CHOICES) });
export type HomeRepoSetupRequest = z.infer<typeof HomeRepoSetupRequestSchema>;

/** The 200 answer to `POST /dispatch/repo-setup`; refusals use `RepoSetupRefusalSchema`. */
export const HomeRepoSetupAnswerSchema = z.object({
  choice: z.enum(HOME_REPO_SETUP_CHOICES),
  outcome: z.enum(REPO_SETUP_OUTCOMES),
  receipt: Text,
  task: RepoSetupTaskRefSchema.optional(),
});
export type HomeRepoSetupAnswer = z.infer<typeof HomeRepoSetupAnswerSchema>;

/**
 * The registration answer's optional `repoSetup` block. Present only when the view says `show`, the
 * session created its row, the source is `startup`, the session is interactive, and no prompt has
 * been sent yet.
 */
export const RepoSetupRegistrationBlockSchema = z.object({
  repoName: Text,
  reasons: Reasons,
  line: Text,
});
export type RepoSetupRegistrationBlock = z.infer<typeof RepoSetupRegistrationBlockSchema>;

/* ------------------------------------------------------------------ words (plan 4.7) */

/** Each reason as the note words it. */
export const REPO_SETUP_REASON_LABELS: Record<RepoSetupReason, string> = {
  "no-agents-md": "no AGENTS.md",
  "no-repo-facts": "no repo facts",
  "repo-facts-invalid": "invalid repo facts",
  "no-memory-index": "no memory index",
  "facts-stale": "stale repo facts",
};

export interface RepoSetupCopy {
  line: string;
  start: string;
  later: string;
  laterHint: string;
  never: string;
}

const REPO_SETUP_LINE_LEAD = " is not set up for agents: ";
const REASON_SEPARATOR = " · ";
/** The fewest columns a clipped repository name keeps, its ellipsis included. */
const MIN_NAME_COLUMNS = 8;

/** Terminal columns: a repository name may hold wide characters, such as CJK or an emoji. */
const columns = displayWidth;

/** The reasons as listed: the first `kept`, then `+N more` for the rest. */
function reasonList(labels: readonly string[], kept: number): string {
  const shown = labels.slice(0, kept);
  return kept < labels.length ? [...shown, `+${labels.length - kept} more`].join(REASON_SEPARATOR) : shown.join(REASON_SEPARATOR);
}

/**
 * The nudge's words, which both surfaces show unchanged (the CLI adds its key letters).
 *
 * `line` is `{repoName} is not set up for agents: {reasons}`, the reasons listed in tuple order.
 * It never passes `REPO_SETUP_LINE_MAX_COLUMNS` terminal columns, measured by display width
 * (`displayWidth`), so a wide character counts two: when it would, the reasons that do not fit
 * fold into `+N more`, keeping the repository name at least `MIN_NAME_COLUMNS` wide, and then the
 * name is clipped with an ellipsis, never inside a character. The first reason is always named.
 * A control or bidirectional character in the name is written out as a visible escape
 * (`terminalSafe`), so the line is always one row.
 */
export function repoSetupCopy(input: { repoName: string; reasons: readonly RepoSetupReason[] }): RepoSetupCopy {
  const ordered = REPO_SETUP_REASONS.filter((reason) => input.reasons.includes(reason));
  const labels = ordered.map((reason) => REPO_SETUP_REASON_LABELS[reason]);
  // A directory name may hold a tab, a newline or a terminal escape: written out visibly, the line
  // stays on one row and measures what it draws.
  const repoName = terminalSafe(input.repoName);
  const nameWanted = Math.min(columns(repoName), MIN_NAME_COLUMNS);
  let kept = labels.length;
  while (kept > 1 && columns(REPO_SETUP_LINE_LEAD) + columns(reasonList(labels, kept)) + nameWanted > REPO_SETUP_LINE_MAX_COLUMNS) kept--;
  const tail = `${REPO_SETUP_LINE_LEAD}${reasonList(labels, kept)}`.trimEnd();
  const name = clipToWidth(repoName, REPO_SETUP_LINE_MAX_COLUMNS - columns(tail));
  return {
    line: `${name}${tail}`,
    start: "Start agent setup",
    later: "Not now",
    laterHint: "Hide for 7 days",
    never: "Never for this repository",
  };
}

/** Everything a receipt can report: each outcome and each refusal. */
export type RepoSetupReceiptInput =
  | {
      kind: "filed";
      repoName: string;
      task: RepoSetupTaskRef;
      /** Why the dispatch door left the filed task in the backlog, or absent when it started. */
      held?: string | null;
    }
  | { kind: "existing"; repoName: string; task: RepoSetupTaskRef }
  | { kind: "later" | "never" | "reset"; repoName: string }
  | { kind: "not-applicable" | "set-up" | "no-commits"; repoName: string }
  | { kind: "open-pr"; repoName: string; url?: string | null }
  | { kind: "unavailable"; repoName: string; reason: string };

/** A trailing full stop, unless the text already ends a sentence. */
function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * The one receipt sentence for every outcome and refusal, which both surfaces show as it is, with
 * every character a terminal would act on written out visibly (`terminalSafe`), as in
 * `repoSetupCopy`. A filed task held in the backlog names the hold. The `reset` receipt confirms
 * the cleared choices and never promises the note: something else may still hide it, and the
 * answer's view says.
 */
export function repoSetupReceipt(input: RepoSetupReceiptInput): string {
  // Every part, the name, a task title, a hold reason and a URL, comes from outside this function.
  return terminalSafe(receiptSentence(input));
}

function receiptSentence(input: RepoSetupReceiptInput): string {
  const name = input.repoName;
  switch (input.kind) {
    case "filed":
      return input.held
        ? sentence(`Filed "${input.task.title}"; it is waiting in the backlog: ${input.held}`)
        : `Started "${input.task.title}".`;
    case "existing":
      return `Agent setup for ${name} is already open: "${input.task.title}".`;
    case "later":
      return `Not now: the agent setup note for ${name} is hidden for 7 days.`;
    case "never":
      return `Agent setup will not be suggested for ${name} again. Ask again from Settings > Dispatch.`;
    case "reset":
      return `Not now and Never are cleared for ${name}.`;
    case "not-applicable":
      return `${name} is not a git checkout Mission Control can read, so agent setup cannot start.`;
    case "set-up":
      return `${name} is already set up for agents.`;
    case "open-pr":
      return input.url
        ? `An earlier agent setup pull request for ${name} is still open: ${input.url}`
        : `An earlier agent setup pull request for ${name} is still open.`;
    case "no-commits":
      return `${name} has no commits yet. Make a first commit, then start agent setup.`;
    case "unavailable":
      return sentence(`Agent setup could not start for ${name}: ${input.reason}`);
  }
}

/** The reason `start` answers 503 with until the setup task ships. */
export const REPO_SETUP_START_UNAVAILABLE_REASON = "start is not available in this build";
