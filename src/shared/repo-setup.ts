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

/**
 * `POST /dispatch/repo-setup/pending`, the one read a mod makes after a registration answered
 * `repoSetupPending: true`. The repository is the stored session's, never the body's.
 */
export const HomeRepoSetupPendingRequestSchema = z.object({ sessionId: Text });
export type HomeRepoSetupPendingRequest = z.infer<typeof HomeRepoSetupPendingRequestSchema>;

/**
 * The 200 answer to `POST /dispatch/repo-setup/pending`: the registration block when the setup
 * view finished and says `show`, and `{}` for everything else (the view says hide, it did not
 * finish in time, the result is gone, or the session is not eligible or not registered). Never a refusal for those.
 */
export const HomeRepoSetupPendingAnswerSchema = z.object({
  repoSetup: RepoSetupRegistrationBlockSchema.optional(),
});
export type HomeRepoSetupPendingAnswer = z.infer<typeof HomeRepoSetupPendingAnswerSchema>;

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

/* ------------------------------------------------------------ the setup task (plan 4.3) */

/** The title every setup task is filed under. Fixed after the setup task ships. */
export function repoSetupTaskTitle(repoName: string): string {
  return `Set up agent context in ${repoName}`;
}

/**
 * The head branch prefix Mission Control's starting branch name (`harness/<slugify(title)>-<id>`)
 * gives a setup task. An agent can publish from a branch it named, which the other signals cover.
 */
export const REPO_SETUP_TASK_BRANCH_PREFIX = "harness/set-up-agent-context-in-";

/**
 * The files the setup skill writes, and so the files a previous setup run's pull request changes:
 * `AGENTS.md` or `CLAUDE.md` at any depth, `.agents/repo-facts.json`, and anything under
 * `.agents/memory/`. The pull request lookup and the agent's first-step command are both
 * generated from these, so a rule changes in one place.
 */
export const REPO_SETUP_PATHS = {
  /** A file of one of these names, in any directory. */
  anyDepth: ["AGENTS.md", "CLAUDE.md"],
  /** These paths from the repository root. */
  exact: [".agents/repo-facts.json"],
  /** Anything under these directories from the repository root. */
  under: [".agents/memory/"],
} as const;

/** Whether a repository-relative path is a setup file (`REPO_SETUP_PATHS`). */
export function isRepoSetupPath(path: string): boolean {
  const normalized = path.replace(/^\.\//, "").replace(/^\/+/, "");
  const name = normalized.split("/").at(-1) ?? "";
  return (REPO_SETUP_PATHS.anyDepth as readonly string[]).includes(name)
    || (REPO_SETUP_PATHS.exact as readonly string[]).includes(normalized)
    || REPO_SETUP_PATHS.under.some((dir) => normalized.startsWith(dir));
}

/** How many open pull requests one lookup lists. A full page with no match may be cut short. */
export const REPO_SETUP_PR_LIST_LIMIT = 1000;

/** What the first-step command prints for a full page of open pull requests with no match. */
export const REPO_SETUP_LIST_CUT = "list-cut";

/**
 * The `gh pr list` arguments both the daemon's lookup and the agent's first step run, for
 * `repository` (`owner/name`, origin's, which is always on github.com). Always named, host included:
 * a bare `gh pr list` lets gh choose the base repository, which in a fork with an `upstream`
 * remote is the parent, not origin, and an unqualified name follows an inherited `GH_HOST`.
 */
export function repoSetupPrListArgs(repository: string): string[] {
  // Host-qualified: an inherited GH_HOST (an Enterprise host) must not redirect the check.
  return ["pr", "list", "--repo", `github.com/${repository}`, "--state", "open", "--limit", String(REPO_SETUP_PR_LIST_LIMIT), "--json", "url,headRefName,body,files,changedFiles"];
}

/** The reason a setup task cannot be filed or launched without a GitHub `origin` (D8). */
export const REPO_SETUP_GITHUB_ORIGIN_REASON = "Agent setup needs a GitHub origin to check for an earlier setup pull request";

/** The skill gate's fix, when the setup skill cannot be invoked for the task's harness. */
export const REPO_SETUP_SKILL_FIX = "Enable Skills and the setup skill before starting an agent setup task.";

/** The two description lines a setup pull request carries, built from `REPO_SETUP_PR_MARKER`. */
export const REPO_SETUP_PR_MARKER_LINES = [`<!-- ${REPO_SETUP_PR_MARKER} -->`, REPO_SETUP_PR_MARKER] as const;

/** A JSON value as a jq literal: JSON is jq syntax. */
const jqLiteral = (value: unknown) => JSON.stringify(value);

/** One open pull request, as `gh pr list --json url,headRefName,body,files` lists it. */
export interface RepoSetupListedPr {
  url: string;
  headRefName?: string | null;
  body?: string | null;
  files?: Array<{ path?: string | null }> | null;
  /** How many files the pull request changes. `files` holds at most GitHub's first 100 of them. */
  changedFiles?: number | null;
}

/** Which signal marked an open pull request as a previous setup run. */
export type RepoSetupPrSignal = "candidate" | "marker" | "branch" | "setup-file";

/**
 * A recorded pull request URL in the one form both matchers compare: lowercased, and for a GitHub
 * pull request URL with a trailing path (`/files`, a fragment) cut back to
 * `https://github.com/{owner}/{repo}/pull/{n}`, the form `gh pr list` reports.
 */
export function repoSetupCandidateUrl(url: string): string {
  const trimmed = url.trim().toLowerCase();
  const pull = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(trimmed);
  return pull ? `https://github.com/${pull[1]}/${pull[2]}/pull/${pull[3]}` : trimmed;
}

/**
 * How a pull request is matched: each signal is data, a field of the listed pull request, an
 * operator and its operand, and nothing else. The daemon's lookup (`repoSetupPrSignal`) and the
 * agent's first-step command (`repoSetupPrJqFilter`) are both generated from this table, by one
 * interpreter per operator, so a signal's meaning is written once. The setup-file operator reads
 * `REPO_SETUP_PATHS` the same way. The shared fixture table (`test/fixtures/repo-setup-pr-lists.ts`)
 * runs every row through both forms.
 */
export const REPO_SETUP_PR_SIGNAL_RULES = [
  { signal: "candidate", field: "url", op: "in-candidates" },
  { signal: "marker", field: "body", op: "contains", operand: REPO_SETUP_PR_MARKER },
  { signal: "branch", field: "headRefName", op: "starts-with", operand: REPO_SETUP_TASK_BRANCH_PREFIX },
  { signal: "setup-file", field: "files", op: "any-setup-path" },
] as const satisfies ReadonlyArray<{
  signal: RepoSetupPrSignal;
  field: keyof RepoSetupListedPr;
  op: "in-candidates" | "contains" | "starts-with" | "any-setup-path";
  operand?: string;
}>;
type RepoSetupPrSignalRule = (typeof REPO_SETUP_PR_SIGNAL_RULES)[number];

/** One path rule of `REPO_SETUP_PATHS` at a time: what kind, and its values. */
const SETUP_PATH_RULES = [
  { kind: "name-at-any-depth", values: REPO_SETUP_PATHS.anyDepth },
  { kind: "exact", values: REPO_SETUP_PATHS.exact },
  { kind: "under", values: REPO_SETUP_PATHS.under },
] as const;

/** The daemon's interpreter: whether one listed pull request matches one rule. */
function ruleMatches(rule: RepoSetupPrSignalRule, pr: RepoSetupListedPr, candidates: readonly string[]): boolean {
  switch (rule.op) {
    case "in-candidates":
      return candidates.includes(String(pr[rule.field] ?? "").toLowerCase());
    case "contains":
      return String(pr[rule.field] ?? "").includes(rule.operand);
    case "starts-with":
      return String(pr[rule.field] ?? "").startsWith(rule.operand);
    case "any-setup-path":
      return (pr[rule.field] ?? []).some((file) => isRepoSetupPath(file.path ?? ""));
  }
}

/** The agent's interpreter: the same rule as a jq test over one element of `gh pr list`. */
function ruleJq(rule: RepoSetupPrSignalRule, candidates: readonly string[]): string {
  const field = `(.${rule.field} // "")`;
  switch (rule.op) {
    case "in-candidates":
      return `(${field} | ascii_downcase) as $v | (${jqLiteral(candidates)} | index([$v]) != null)`;
    case "contains":
      return `${field} | contains(${jqLiteral(rule.operand)})`;
    case "starts-with":
      return `${field} | startswith(${jqLiteral(rule.operand)})`;
    case "any-setup-path": {
      const pathTests = SETUP_PATH_RULES.flatMap((path) => {
        switch (path.kind) {
          case "name-at-any-depth":
            return [`((split("/") | last) as $n | ${jqLiteral(path.values)} | index([$n]) != null)`];
          case "exact":
            return [`(. as $p | ${jqLiteral(path.values)} | index([$p]) != null)`];
          case "under":
            return path.values.map((dir) => `startswith(${jqLiteral(dir)})`);
        }
      }).join(" or ");
      return `any((.${rule.field} // [])[]; (.path // "") | sub("^\\\\./"; "") | (${pathTests}))`;
    }
  }
}

/**
 * Whether GitHub returned only part of a pull request's changed files: `gh pr list --json files`
 * lists at most the first 100, so a setup file past them is not seen. Such a pull request, with
 * no signal among what was returned, makes the list unreadable (`list-cut`), never clear. Both
 * forms, side by side like the rules: the daemon's, and the agent's jq test on one element.
 */
export function repoSetupPrFilesCut(pr: RepoSetupListedPr): boolean {
  return (pr.files ?? []).length < (pr.changedFiles ?? 0);
}
const filesCutJq = `(((.files // []) | length) < (.changedFiles // 0))`;

/** The first signal an open pull request matches, or null: the daemon's form of the rules. */
export function repoSetupPrSignal(pr: RepoSetupListedPr, candidates: readonly string[]): RepoSetupPrSignal | null {
  const normalized = candidates.map(repoSetupCandidateUrl);
  return REPO_SETUP_PR_SIGNAL_RULES.find((rule) => ruleMatches(rule, pr, normalized))?.signal ?? null;
}

/**
 * The jq filter over `gh pr list --json url,headRefName,body,files` that prints each previous
 * setup run's pull request URL, or `list-cut` for a full page, or a page with a pull request whose files were cut, with no match: the agent's form of
 * the same rules (`REPO_SETUP_PR_SIGNAL_RULES`).
 */
export function repoSetupPrJqFilter(candidates: readonly string[]): string {
  const normalized = candidates.map(repoSetupCandidateUrl);
  const signal = REPO_SETUP_PR_SIGNAL_RULES.map((rule) => `(${ruleJq(rule, normalized)})`).join(" or ");
  return `. as $prs | [$prs[] | select(${signal}) | .url] as $m`
    + ` | if ($m | length) > 0 then $m[]`
    + ` elif ($prs | length) >= ${REPO_SETUP_PR_LIST_LIMIT} or ($prs | any(.[]; ${filesCutJq})) then ${jqLiteral(REPO_SETUP_LIST_CUT)}`
    + " else empty end";
}

/**
 * The git pathspecs of the setup files (`REPO_SETUP_PATHS`), for asking git which commits changed
 * one: a name at any depth, an exact path, everything under a directory.
 */
export function repoSetupGitPathspecs(): string[] {
  return [
    ...REPO_SETUP_PATHS.anyDepth.map((name) => `:(glob)**/${name}`),
    ...REPO_SETUP_PATHS.exact.map((path) => `:(literal)${path}`),
    ...REPO_SETUP_PATHS.under.map((dir) => `:(glob)${dir}**`),
  ];
}

/** One POSIX shell word. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_./=,:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The previous-run check the setup task's first step runs: plan 4.3 step 4's open pull request
 * list, filtered on all four signals with these candidates. It prints each matching URL, or
 * `list-cut`, and nothing when no open pull request is a previous setup run.
 */
export function repoSetupPrCheckCommand(candidates: readonly string[], repository: string): string {
  const argv = ["gh", ...repoSetupPrListArgs(repository), "--jq", repoSetupPrJqFilter(candidates)];
  return argv.map(shellWord).join(" ");
}

/** The heading of the turn-one block the setup task's first step points to. */
export const REPO_SETUP_FIRST_STEP_HEADING = "## Agent setup: check for an earlier pull request";

/**
 * The turn-one block the launch recheck writes from its own `none` answer: the list command over
 * the candidates that answer checked.
 */
export function repoSetupFirstStepBlock(candidates: readonly string[], repository: string): string {
  return [
    REPO_SETUP_FIRST_STEP_HEADING,
    "Run this from the repository checkout before anything else:",
    `~~~sh\n${repoSetupPrCheckCommand(candidates, repository)}\n~~~`,
    `It prints the URL of each open pull request an earlier agent setup run opened, or \`${REPO_SETUP_LIST_CUT}\` when GitHub returned ${REPO_SETUP_PR_LIST_LIMIT} open pull requests and none of them matched. It prints nothing when there is no earlier run.`,
  ].join("\n\n");
}

/**
 * The setup task's intent, identical from the dashboard and from home dispatch. `invocation` is
 * the setup skill's invocation for the task's harness, rendered by the server
 * (`skillInvocationForAgent`), never hand-written.
 */
export function repoSetupTaskIntent(input: { repoName: string; invocation: string }): string {
  const [hidden, visible] = REPO_SETUP_PR_MARKER_LINES;
  return [
    `Set up agent context in ${input.repoName} by running the setup skill on this repository.`,
    `1. First, run the command in "${REPO_SETUP_FIRST_STEP_HEADING.replace(/^#+\s*/, "")}" below. If it prints a pull request URL, call \`report_blocker\` with that URL. If it prints \`${REPO_SETUP_LIST_CUT}\`, or \`gh\` fails, call \`report_blocker\` saying so. Either way, stop without editing anything. If it prints nothing, go on.`,
    "2. Run the setup skill on this repository:",
    input.invocation,
    "Leave every change in the worktree. Change no file the setup skill does not write.",
    "3. Rules for the later pull request step:",
    "- Open the pull request as a draft.",
    `- Put these two lines in its description: \`${hidden}\` and \`${visible}\`.`,
    "- Push only this task's own branch, never the default branch.",
  ].join("\n\n");
}
