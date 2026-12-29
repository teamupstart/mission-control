import { createHash } from "node:crypto";
import type {
  DeleteCloseActionInput,
  DeleteCloseActionResult,
  DeleteCloseCommentInput,
  GithubDeleteCloseReason,
  GithubIssuesConfig,
  LinkedReadResult,
  ProviderDeleteCloseInspection,
  PushContext,
  PushDraft,
  PushResult,
  SweepContext,
  SweepResult,
  TaskCandidate,
  TaskSourceImpl,
  TaskSourceRef,
  WritebackContext,
  WritebackNotice,
  WritebackResult,
} from "@shared/task-source.ts";
import { githubLabelKey, GithubIssuesConfigSchema, TASK_SOURCE_KIND_INFO } from "@shared/task-source.ts";
import type { TaskPriority, TaskSourceItemState } from "@shared/types.ts";
import { classifyGitHubSsoRefusal, ssoRefusalMessage } from "@shared/github-sso.mjs";
import { ghBin } from "../config.ts";
import { githubIssueCreateOutcome } from "../github/issue-create.ts";
import { checkoutGitHubRepository, type CheckoutRepository } from "../github/repository.ts";
import { githubRunner, githubTransientMessage } from "../github/quota.ts";
import type { RunResult } from "../util/exec.ts";
import { sanitizeProviderDiagnostic } from "./diagnostic.ts";
import { repoRootGone } from "./repo-root.ts";

const run = githubRunner("task-sources");

// The first task source, and the proof the interface is the right shape.
//
// Auth is the `gh` CLI, run with `cwd` set to the repo, which picks up the operator's
// existing `gh auth`. This feature therefore adds NO token storage, no OAuth flow and no new
// secret that can leak, which is worth more than the flexibility of an API client.
//
// The repository is never left to `gh`: every call names one, either the configured
// Repository or, when that is blank, what `checkoutGitHubRepository` resolves for the
// checkout. Left to choose, `gh` prefers a remote called `upstream`, which on a fork is the
// parent, and an organization enforcing SAML SSO refuses it to a token not authorized there.
//
// Nothing here writes to OUR database: `sweep` returns candidates for `ingest.ts` to
// decide on, `push` returns the ref GitHub minted for its own chokepoint to record, and
// `annotate` / `resolve` report what they managed to say for the write-back ledger to
// record. That is what keeps this file a pure function over a subprocess's stdout, and
// testable as one.

/** How long one `gh` call may take before it is abandoned. */
const GH_TIMEOUT_MS = 20_000;

/**
 * The fields the mapping below reads, and no more - `gh` returns exactly what you ask for.
 *
 * `blockedBy` and `parent` are the `canRelate` half (gh 2.101 lists both); `state` and
 * `stateReason` let the linked read say whether a blocking issue closed as completed or
 * as not planned. A blocker's own entry carries a state but no reason, so a closed
 * blocker is always settled by reading it, never from the sweep row.
 */
const JSON_FIELDS = "number,title,body,url,labels,assignees,updatedAt,state,stateReason,blockedBy,parent";
/**
 * What a `gh` that predates the relation fields is asked for instead. `state` goes too: read
 * without `stateReason`, a not-planned close would look completed and release a dependent.
 */
const BASE_JSON_FIELDS = "number,title,body,url,labels,assignees,updatedAt";

/** True when `gh` refused a relation field it does not know, which releases before 2.101 do. */
export function refusedRelationFields(res: Pick<RunResult, "code" | "stderr">): boolean {
  return res.code !== 0 && /Unknown JSON field: "(state|stateReason|blockedBy|parent)"/.test(res.stderr);
}

/**
 * Run one `gh ... --json` read, retrying with the base fields when this `gh` refuses the
 * relation fields, so an older `gh` keeps sweeping as it did before sources could relate.
 */
async function runGhJson(
  argsFor: (fields: string) => string[], cwd: string, relating = true,
): Promise<{ res: RunResult; relations: boolean }> {
  if (relating) {
    const res = await run(ghBin(), argsFor(JSON_FIELDS), { cwd, timeoutMs: GH_TIMEOUT_MS });
    if (!refusedRelationFields(res)) return { res, relations: true };
  }
  return { res: await run(ghBin(), argsFor(BASE_JSON_FIELDS), { cwd, timeoutMs: GH_TIMEOUT_MS }), relations: false };
}

/** Longest issue body carried into an intent, so one enormous issue can't fill a card. */
const BODY_LIMIT = 4000;

/**
 * A repository a `gh` call named, and where it came from: the source's Repository field
 * (`configured`), the item's own `owner/repo#n` id or URL (`item`), or resolved from the
 * checkout's gh default pin or `origin`.
 */
export interface GhTarget {
  repo: string;
  source: "configured" | "item" | "gh-default" | "origin";
}

/**
 * The repository this source's `gh` calls name: the configured Repository, else the
 * checkout's gh default pin, else its `origin`. Resolved on every call rather than stored,
 * so a blank Repository follows the checkout and needs no migration.
 */
export async function sourceRepository(
  cfg: GithubIssuesConfig,
  repoRoot: string,
): Promise<({ ok: true } & GhTarget) | { ok: false; error: string }> {
  if (cfg.repo) return { ok: true, repo: cfg.repo, source: "configured" };
  return checkoutGitHubRepository(repoRoot);
}

/** What a source refused by SAML SSO changes so its calls stop reaching that organization. */
const SSO_REMEDY = "To use your fork instead, set Repository on this source or pin `gh repo set-default`.";

/**
 * The SAML SSO refusal sentence for one failed `gh` call against `target`, or null when it
 * was refused for any other reason, which keeps the caller's own wording.
 *
 * Every failure path asks here BEFORE keeping gh's first line: gh prints the refusal on its
 * first line and the authorize link on a later one, so the first line alone drops the one
 * thing the operator needs. The sentence is built from what the classifier extracts (the
 * organization and gh's link), never from the rest of gh's output. It says when a gh default
 * pin on another remote chose the repository, since that pin is then what sends the call to
 * the refusing organization.
 *
 * An `item` target offers no remedy beyond authorizing: the item's own id or URL outranks both
 * Repository and the pin (`issueTargetFor`), so neither would move the call.
 */
export function ssoRefusal(res: Pick<RunResult, "stderr">, target: GhTarget): string | null {
  const refusal = classifyGitHubSsoRefusal(res.stderr);
  if (!refusal) return null;
  const named = target.source === "gh-default"
    ? `${target.repo} (this checkout's gh default pin, not origin)`
    : target.repo;
  return ssoRefusalMessage({
    target: named,
    refusal,
    ...(target.source === "item" ? {} : { remedy: SSO_REMEDY }),
  });
}

/** The repository half of an `owner/repo#123` external id, else the id itself. */
function repositoryOf(externalId: string): string {
  return externalId.replace(/#\d+$/, "");
}

/** What a blank Repository resolves to, for the editor's hint. Null when one is configured. */
async function resolveRepository(
  cfg: GithubIssuesConfig,
  repoRoot: string,
): Promise<CheckoutRepository | null> {
  return cfg.repo ? null : checkoutGitHubRepository(repoRoot);
}

/** One issue, as much of `gh`'s JSON as we read. Everything is optional: it is a wire shape. */
interface GhIssue {
  number?: unknown;
  title?: unknown;
  body?: unknown;
  url?: unknown;
  labels?: unknown;
  state?: unknown;
  stateReason?: unknown;
  /** `{nodes: [{number, title, state, url}], totalCount}` */
  blockedBy?: unknown;
  /** `{number, title, state, url}`, or null for an issue with no parent. */
  parent?: unknown;
}

/** A linked issue (a blocker, a parent) as a ref, or null when it carries no usable URL. */
function linkedRef(raw: unknown, ctx: SweepContext): TaskSourceRef | null {
  const url = (raw as { url?: unknown } | null)?.url;
  if (typeof url !== "string" || !url) return null;
  return { sourceId: ctx.sourceId, externalId: externalIdFor(url), url };
}

/** The issues blocking this one, de-duplicated, in the order GitHub returned them. */
export function blockedByRefs(raw: unknown, ctx: SweepContext): TaskSourceRef[] {
  const nodes = (raw as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes)) return [];
  const out = new Map<string, TaskSourceRef>();
  for (const node of nodes) {
    const ref = linkedRef(node, ctx);
    if (ref && !out.has(ref.externalId)) out.set(ref.externalId, ref);
  }
  return [...out.values()];
}

/**
 * An issue's state in our three words, or undefined when `gh` did not say.
 *
 * GitHub closes an issue as completed, not planned, or duplicate. A duplicate is read as
 * not planned: the work will not happen under THIS issue, and a dependent released on it
 * would start on a base nobody laid. A closed issue with no reason is an older close,
 * which GitHub records as completed. Any other state is unknown, because completed releases
 * a dependent for good.
 */
export function issueState(issue: Pick<GhIssue, "state" | "stateReason">): TaskSourceItemState | undefined {
  if (typeof issue.state !== "string") return undefined;
  const state = issue.state.toUpperCase();
  if (state === "OPEN") return "open";
  if (state !== "CLOSED") return undefined;
  const reason = typeof issue.stateReason === "string" ? issue.stateReason.toUpperCase() : "";
  return reason === "NOT_PLANNED" || reason === "DUPLICATE" ? "not_planned" : "completed";
}

/**
 * The `gh issue list` argv for this config, against `repo`.
 *
 * `repo` is required and always becomes `--repo`, so no sweep or preflight leaves the
 * repository to `gh`'s own choice (see `sourceRepository`).
 *
 * Split out and exported because it is the half worth testing: a filter that quietly
 * matches nothing looks exactly like a repo with no open issues, and a background sweep
 * gives nobody the chance to notice. The awkward part is that `--label` is AND (an issue
 * must carry every one you pass), while the config asks for ANY - so more than one label
 * has to go through `--search`, where GitHub's comma is OR.
 */
export function ghIssueListArgs(cfg: GithubIssuesConfig, repo: string, fields = JSON_FIELDS): string[] {
  const args = ["issue", "list", "--state", "open", "--limit", String(cfg.limit), "--repo", repo];

  const search: string[] = [];
  if (cfg.labelsAny.length === 1) {
    // One label needs no search syntax, so it also needs no quoting rules - and a label
    // with a comma in it (`Type: Bug, maybe`) survives here where `label:a,b` would split it.
    args.push("--label", cfg.labelsAny[0]!);
  } else if (cfg.labelsAny.length > 1) {
    search.push(`label:${cfg.labelsAny.map(quoteTerm).join(",")}`);
  }
  if (cfg.assignedToMe) args.push("--assignee", "@me");
  // `--assignee` has no "nobody" spelling, so the unassigned sweep is a search term. The
  // schema has already refused the pair, so this can never fight the flag above.
  if (cfg.unassignedOnly) search.push("no:assignee");
  if (cfg.milestone) args.push("--milestone", cfg.milestone);
  if (search.length > 0) args.push("--search", search.join(" "));

  args.push("--json", fields);
  return args;
}

/** Quote a search term when it holds anything GitHub's query syntax would split on. */
function quoteTerm(t: string): string {
  return /[\s,":]/.test(t) ? `"${t.replace(/"/g, '\\"')}"` : t;
}

/**
 * `owner/repo#123` from an issue URL.
 *
 * Taken from the URL rather than composed from the configured `repo` so the id is stable
 * even if `repo` is later reconfigured or left empty - and identity is the one thing that
 * must not move, since a changed `externalId` re-files an issue that is already in the
 * backlog. An unparseable URL falls back to the URL ITSELF, which is equally stable and
 * unique; anything derived from the issue number alone would not be.
 */
export function externalIdFor(url: string): string {
  const m = /github\.[^/]+\/([^/]+)\/([^/]+)\/issues\/(\d+)/.exec(url);
  return m ? `${m[1]}/${m[2]}#${m[3]}` : url;
}

/** An issue's label names, in the order GitHub returned them. */
function labelNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((l) => (l as { name?: unknown })?.name)
    .filter((n): n is string => typeof n === "string" && n.length > 0);
}

/**
 * The priority this issue's labels ask for, or null to fall back to the source's default.
 *
 * The ISSUE's label order decides, not the map's: an issue carrying both `P0` and `P1`
 * has whichever GitHub lists first, and iterating the map instead would make the answer
 * depend on key insertion order in a config blob nobody thinks of as ordered. Matched
 * case-insensitively, because a mapping typed as `p0` should still catch `P0`.
 */
export function priorityFor(
  labels: string[],
  map: Record<string, TaskPriority>,
): TaskPriority | null {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  for (const l of labels) {
    const hit = lower.get(l.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/**
 * One issue as a candidate task.
 *
 * The intent is a BRIEF, not the raw record: it names the issue, links it, and carries
 * its body, so the agent's first prompt has the actual text rather than a number it would
 * have to go and look up. Deciding what an issue's intent should say is the part that
 * needs judgement, and it is the part a source is uniquely able to do.
 */
export function candidateFrom(
  issue: GhIssue,
  cfg: GithubIssuesConfig,
  ctx: SweepContext,
  relations = true,
): TaskCandidate | null {
  const url = typeof issue.url === "string" ? issue.url : "";
  const title = typeof issue.title === "string" ? issue.title.trim() : "";
  if (!url || !title) return null; // a row we cannot name or link back is not a task

  const number = typeof issue.number === "number" ? issue.number : null;
  const body = typeof issue.body === "string" ? issue.body.trim() : "";
  const labels = labelNames(issue.labels);
  const head = number === null ? `GitHub issue: ${title}` : `GitHub issue #${number}: ${title}`;
  const trimmed =
    body.length > BODY_LIMIT ? `${body.slice(0, BODY_LIMIT)}\n\n[issue body truncated]` : body;

  // OMITTED, not null, when no mapping matched - and the difference is the whole
  // behaviour of the source's default priority. `null` on a candidate means "this item
  // deliberately has no priority" and ingest honours it; an absent key means "I have no
  // opinion", which is what lets the source's default apply. Setting null here made every
  // swept task unset no matter what the operator chose.
  const mapped = priorityFor(labels, cfg.priorityFrom);
  const names = new Set(labels.map(githubLabelKey));
  const kind = cfg.kindMapping.enabled
    ? cfg.kindMapping.rules.find(rule => names.has(githubLabelKey(rule.label)))?.kind
    : undefined;
  const blockedBy = relations ? blockedByRefs(issue.blockedBy, ctx) : [];
  const parent = relations ? linkedRef(issue.parent, ctx) : null;
  const state = relations ? issueState(issue) : undefined;

  return {
    ref: { sourceId: ctx.sourceId, externalId: externalIdFor(url), url },
    title,
    intent: [head, url, "", trimmed || "(the issue has no description)"].join("\n"),
    repoRoot: ctx.repoRoot,
    ...(kind ? { kind } : {}),
    ...(mapped ? { priority: mapped } : {}),
    // `normalizeLabels` runs on the way in through `DispatchSchema` (see `ingest.ts`), and
    // it preserves case on purpose - `Type: Bug` has to keep matching the issue it came from.
    labels: cfg.copyLabels ? labels : [],
    ...(blockedBy.length > 0 ? { blockedBy } : {}),
    ...(parent ? { parent } : {}),
    ...(state ? { state } : {}),
    ...(relations ? {} : { relationsUnknown: true as const }),
  };
}

/**
 * Read one `gh issue list` run as a sweep result.
 *
 * The half worth testing, and the rule it exists to hold: a non-zero exit becomes
 * `{items: [], error}` and NEVER an empty success. A `gh` that is missing,
 * unauthenticated or rate-limited must not read as "there is no work" - an empty sweep is
 * indistinguishable from a healthy quiet one, and would sit there silently for as long as
 * it takes somebody to wonder why the backlog stopped growing.
 */
export function sweepResultFrom(
  res: Pick<RunResult, "stdout" | "stderr" | "code" | "missingCwd">,
  cfg: GithubIssuesConfig,
  ctx: SweepContext,
  target: GhTarget,
  relations = true,
): SweepResult {
  const gone = repoRootGone(res);
  if (gone) return { items: [], error: gone };
  if (res.code !== 0) {
    const why = ssoRefusal(res, target) ?? (res.stderr || res.stdout).trim().split("\n")[0] ?? "";
    return { items: [], error: `gh issue list failed${why ? `: ${why}` : ""}` };
  }
  if (ctx.signal.aborted) return { items: [], error: "the sweep was abandoned" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout || "[]");
  } catch {
    return { items: [], error: "gh returned output that is not JSON" };
  }
  // Malformed output is an anomaly, not "no issues" - the same reading `pr.ts` takes.
  if (!Array.isArray(parsed)) return { items: [], error: "gh returned an unexpected shape" };

  const items = parsed
    .map((i) => candidateFrom(i as GhIssue, cfg, ctx, relations))
    .filter((c): c is TaskCandidate => c !== null);
  return { items, error: null };
}

/** Ask `gh` for the open issues this config selects, from inside the repo's checkout. */
async function sweep(cfg: GithubIssuesConfig, ctx: SweepContext): Promise<SweepResult> {
  const target = await sourceRepository(cfg, ctx.repoRoot);
  if (!target.ok) return { items: [], error: target.error };
  const { res, relations } = await runGhJson((fields) => ghIssueListArgs(cfg, target.repo, fields), ctx.repoRoot);
  return sweepResultFrom(res, cfg, ctx, target, relations);
}

/**
 * "Can this run at all?" - null when fine, else a sentence naming the fix.
 *
 * Separate from `sweep` so the settings panel can tell a MISCONFIGURED source from an
 * empty one, which is the difference between "you have nothing to do" and "this has been
 * silently broken since you set it up".
 */
async function preflight(cfg: GithubIssuesConfig, ctx: SweepContext): Promise<string | null> {
  const auth = await run(ghBin(), ["auth", "status"], { cwd: ctx.repoRoot, timeoutMs: 10_000 });
  if (auth.transient) return githubTransientMessage(auth.transient);
  if (auth.code !== 0) {
    const gone = repoRootGone(auth);
    if (gone) return gone;
    return auth.stderr.includes("not found") || auth.code === 127
      ? "the gh CLI is not installed - install it and run `gh auth login`"
      : "gh is not authenticated - run `gh auth login`";
  }
  const target = await sourceRepository(cfg, ctx.repoRoot);
  if (!target.ok) return target.error;
  // Ask for one issue: this proves the repo is readable under that auth without spending
  // a page of results, and it exercises the same filters the sweep will.
  const { res: probe } = await runGhJson(
    (fields) => ghIssueListArgs({ ...cfg, limit: 1 }, target.repo, fields),
    ctx.repoRoot,
  );
  if (probe.code !== 0) {
    const why = ssoRefusal(probe, target) ?? (probe.stderr || probe.stdout).trim().split("\n")[0] ?? "";
    return `gh cannot list issues here${why ? ` - ${why}` : ""}`;
  }
  return null;
}

// ---- the outward half: one of our tasks, filed as an issue ----

/**
 * The `gh issue create` argv for this config and draft, against `repo`.
 *
 * `repo` is required, for the reason `ghIssueListArgs` requires it: an issue filed where
 * `gh` chose could land on a fork's parent.
 *
 * The labels are the source's OWN sweep filter (`labelsAny`), which is the point rather
 * than a convenience: an issue created without them would not match the filter this
 * source sweeps, so the same repo would show the issue to everyone else and hide it from
 * the source that filed it. Here `--label` repeated is exactly right - the sweep needs
 * ANY of the labels and had to fight the flag's AND semantics, but a created issue simply
 * carries all of them.
 *
 * An argv ARRAY, handed to `execFile`, so no shell parses it: a title with a backtick, a
 * body with `$(…)`, a label with a space are all passed through as written. There are no
 * quoting rules to get wrong because there is no quoting.
 *
 * A label the repo does not define makes `gh` fail the whole command rather than create
 * an unlabelled issue, and that is the behaviour we want - nothing was published, the
 * error names the label, and the operator fixes either the repo or the source's filter.
 */
export function ghIssueCreateArgs(cfg: GithubIssuesConfig, draft: PushDraft, repo: string): string[] {
  return [
    "issue",
    "create",
    "--title",
    draft.title,
    "--body",
    draft.intent,
    "--repo",
    repo,
    ...cfg.labelsAny.flatMap((l) => ["--label", l]),
  ];
}

/**
 * Read one `gh issue create` run as a push result.
 *
 * The half worth testing, and unlike `sweepResultFrom` it has THREE outcomes to tell
 * apart rather than two. A sweep that fails retracts nothing, so "it failed" is a
 * complete answer. A create that fails either published an issue or did not, and the
 * caller's correct response differs: retry, or go and look. Mapping a dead `gh` to a
 * plain refusal is how a retry files the same issue twice.
 *
 * The rules, in order:
 *
 *  1. The child never reported its own exit (`outcomeUnknown`) - our timeout, the OOM
 *     killer, a signal. GitHub may well have taken the request first. Unknown.
 *  2. A URL for the target repository on stdout proves creation. This includes gh 2.99's
 *     non-zero partial-attachment outcome; task-source pushes do not attach files, but the
 *     shared classifier must preserve the external side effect if one is reported.
 *  3. A non-zero exit without that URL is a refusal, so a retry is safe. This is where a
 *     nonexistent `--label` surfaces, loudly.
 *  4. Exit 0 with a matching URL on stdout. The URL is the identity - read
 *     through `externalIdFor`, the same function the sweep uses, so an issue pushed today
 *     and swept tomorrow has one id and is not filed twice.
 *  5. Exit 0 with no matching issue URL. `gh` says it worked, so the issue almost
 *     certainly exists, but we cannot name it - which is a worse position than a failure,
 *     not a better one. Unknown, never success and never a retryable refusal.
 */
export function pushResultFrom(
  res: RunResult,
  ctx: PushContext,
  target: GhTarget,
): PushResult {
  const outcome = githubIssueCreateOutcome(res, target.repo);
  switch (outcome.kind) {
    case "created":
      return {
        ref: {
          sourceId: ctx.sourceId,
          externalId: externalIdFor(outcome.url),
          url: outcome.url,
        },
        error: null,
        outcomeUnknown: false,
        // A push writes no blocking links, so a clean create vouches for none. A partial
        // failure (the issue exists, but gh reported an error) vouches for nothing.
        ...(outcome.partialFailure ? {} : { blockedBy: [] }),
      };
    case "refused": {
      const detail = ssoRefusal(res, target) ?? outcome.detail;
      return {
        ref: null,
        error: `gh issue create failed${detail ? `: ${detail}` : ""}`,
        outcomeUnknown: false,
      };
    }
    case "unknown":
      return {
        ref: null,
        error:
          outcome.reason === "process"
            ? "gh issue create did not report back - the issue may exist; check GitHub before retrying"
            : "gh issue create reported success but printed no issue URL - the issue may exist; check GitHub before retrying",
        outcomeUnknown: true,
      };
  }
}

/**
 * File one task as an open issue, from inside the repo's checkout.
 *
 * `ctx.signal` is deliberately NOT read, and the omission is the careful choice rather
 * than the lazy one. `sweep` checks it after its subprocess returns because a sweep that
 * arrives late can simply be dropped - it retracted nothing. A push cannot be dropped
 * that way: by the time an abort could be observed, `gh` has already run, and an issue
 * may exist. `run()` has no cancellation parameter either, so a signal check could only
 * ever mislabel a completed action. `GH_TIMEOUT_MS` and the caller's in-flight guard are
 * the real bounds.
 *
 * If a post-run aborted check is ever added here, it must read as `outcomeUnknown: true`
 * - the create may have landed - and never as a refusal.
 */
async function push(
  cfg: GithubIssuesConfig,
  draft: PushDraft,
  ctx: PushContext,
): Promise<PushResult> {
  // A resolver error means no subprocess ran, so nothing was published and a retry is safe.
  const target = await sourceRepository(cfg, ctx.repoRoot);
  if (!target.ok) return { ref: null, error: target.error, outcomeUnknown: false };
  const res = await run(ghBin(), ghIssueCreateArgs(cfg, draft, target.repo), {
    cwd: ctx.repoRoot,
    timeoutMs: GH_TIMEOUT_MS,
  });
  return pushResultFrom(res, ctx, target);
}

// ---- the write-back half: a note onto the issue a task was swept from ----
//
// Same CLI, same auth, same argv-array-to-execFile discipline as everything above: no
// token is stored, no shell parses anything, and the interesting halves - which argv, and
// how one run reads - are exported pure functions that need no subprocess to test.
//
// Where `push` CREATES, these two write onto an item somebody is already watching. The
// consent for that is stored per source and re-checked by the worker; nothing here asks.

/** What `gh` should be pointed at, and whether it needs telling which repository. */
interface IssueTarget {
  arg: string;
  repo: string;
}

/** An `owner/repo#123` external id, split into its repository and number. */
const EXTERNAL_ID = /^([^/\s]+\/[^#\s]+)#(\d+)$/;

/**
 * Address the issue this notice is about.
 *
 * From the ITEM's own id in preference to the source's `repo`, and for the reason
 * `externalIdFor` composes that id from the URL rather than from the config: the id is
 * stable, and a `repo` that was reconfigured (or left blank to resolve) after the sweep
 * would otherwise send a comment at a different repository than the one the issue is in.
 * A bare URL names its own repository - passing `--repo` alongside a URL is the one
 * combination `gh` refuses outright. The source's repository is the last fallback, for the
 * shape that carries neither, and `cfg.repo` must already be resolved by then
 * (`writebackConfig`), so it is never blank and never left to `gh`.
 */
export function issueTargetFor(cfg: GithubIssuesConfig, notice: WritebackNotice): IssueTarget {
  const m = EXTERNAL_ID.exec(notice.externalId);
  if (m) return { arg: m[2]!, repo: m[1]! };
  if (notice.externalUrl) return { arg: notice.externalUrl, repo: "" };
  return { arg: notice.externalId, repo: cfg.repo };
}

/**
 * `cfg` ready for a write-back's argv: a blank Repository resolved through the checkout when
 * the notice names no repository of its own, which is the one case `issueTargetFor` reads
 * it. Otherwise unchanged, so a write-back that never needs the fallback never fails on it.
 */
export async function writebackConfig(
  cfg: GithubIssuesConfig,
  notice: WritebackNotice,
  repoRoot: string,
): Promise<{ ok: true; cfg: GithubIssuesConfig; target: GhTarget } | { ok: false; error: string }> {
  if (cfg.repo || EXTERNAL_ID.test(notice.externalId) || notice.externalUrl) {
    const target = issueTargetFor(cfg, notice);
    const fromItem = EXTERNAL_ID.test(notice.externalId) || Boolean(notice.externalUrl);
    // A URL target carries no `--repo`; the id its URL composes names the repository.
    const repo = target.repo || repositoryOf(externalIdFor(target.arg));
    return { ok: true, cfg, target: { repo, source: fromItem ? "item" : "configured" } };
  }
  const target = await sourceRepository(cfg, repoRoot);
  if (!target.ok) return target;
  return { ok: true, cfg: { ...cfg, repo: target.repo }, target: { repo: target.repo, source: target.source } };
}

/**
 * The comment one write-back leaves on the issue.
 *
 * Short and factual, and it names Mission Control, because the person reading the thread
 * is entitled to know what wrote this and why a machine is talking on their issue. Nothing
 * about our internals goes in: no task id, no worktree, no status - the same restraint
 * `PushDraft` imposes on the other outward verb, for the same reason.
 */
export function writebackCommentBody(notice: WritebackNotice): string {
  const lines: string[] = [];
  if (notice.signal === "pr-opened") {
    lines.push("Mission Control opened a pull request for this issue.");
    if (notice.prUrl) lines.push("", notice.prUrl);
  } else {
    lines.push("Mission Control finished the task for this issue.");
    // The completion's OWN words when it left any. A completion with nothing to say gets
    // no invented sentence - the reader can see the pull request, which is the fact.
    if (notice.outcome?.trim()) lines.push("", notice.outcome.trim());
    if (notice.prUrl) lines.push("", `Pull request: ${notice.prUrl}`);
  }
  lines.push("", `Task: ${notice.taskTitle}`);
  return lines.join("\n");
}

/** The `gh issue comment` argv for this notice. */
export function ghIssueCommentArgs(
  cfg: GithubIssuesConfig,
  notice: WritebackNotice,
): string[] {
  const target = issueTargetFor(cfg, notice);
  return [
    "issue",
    "comment",
    target.arg,
    ...(target.repo ? ["--repo", target.repo] : []),
    "--body",
    writebackCommentBody(notice),
  ];
}

/**
 * Our stored close reason, in the spelling `gh` accepts.
 *
 * A MAPPING rather than a passthrough, and it is the whole reason the config stores our
 * own enum. `gh issue close --reason` takes `completed` or `not planned` WITH A SPACE
 * (gh 2.100: "Reason for closing: {completed|not planned|duplicate}"), and a persisted
 * enum with a space in it is a value nobody would think to quote correctly for the rest of
 * its life. Passing ours through unmapped is worse than a typo: every close a source is
 * configured for fails identically until the ledger row exhausts its retries.
 */
export function ghCloseReason(stored: GithubIssuesConfig["closeReason"]): string {
  return stored === "not-planned" ? "not planned" : "completed";
}

/** The `gh issue close` argv for this config and notice. */
export function ghIssueCloseArgs(cfg: GithubIssuesConfig, notice: WritebackNotice): string[] {
  const target = issueTargetFor(cfg, notice);
  return [
    "issue",
    "close",
    target.arg,
    ...(target.repo ? ["--repo", target.repo] : []),
    "--reason",
    ghCloseReason(cfg.closeReason),
  ];
}

/**
 * Read one `gh` write-back run.
 *
 * The same ordering `githubIssueCreateOutcome` established, for the same reasons:
 *
 *  1. The child never reported its own exit (`outcomeUnknown`) - our timeout, the OOM
 *     killer, a signal. GitHub may well have taken the request first, so this is
 *     UNKNOWN and is never retried automatically.
 *  2. An "already closed" answer is SUCCESS. The desired state holds; treating it as a
 *     refusal would burn six retries reaching a state that is already true, and then
 *     report a failure about an issue that is closed.
 *  3. A non-zero exit otherwise is a retry-safe refusal - nothing was written.
 *  4. Exit 0 is success.
 *
 * Process output never crosses this boundary on the success path, for the reason it does
 * not there: `gh` error text can carry local filesystem paths. The caller's `detail` is
 * what the panel shows instead.
 */
export function writebackResultFrom(res: RunResult, detail: string, target: GhTarget): WritebackResult {
  if (res.outcomeUnknown) {
    return {
      error: "gh did not report back - the write may have landed; check GitHub before retrying",
      outcomeUnknown: true,
      detail: null,
    };
  }
  const said = (res.stderr || res.stdout).trim();
  if (res.code !== 0) {
    if (/already closed/i.test(said)) {
      return { error: null, outcomeUnknown: false, detail: "already closed" };
    }
    const why = ssoRefusal(res, target) ?? (said.split("\n")[0] ?? "").slice(0, 1_000);
    return {
      error: `gh refused${why ? `: ${why}` : ""}`,
      outcomeUnknown: false,
      detail: null,
    };
  }
  return { error: null, outcomeUnknown: false, detail };
}

/**
 * Comment the notice onto its issue, from inside the source's checkout.
 *
 * `ctx.signal` is deliberately not read, for the reason `push` does not read it: by the
 * time an abort could be observed `gh` has already run and the comment may exist, and
 * `run()` has no cancellation parameter, so a signal check could only ever mislabel a
 * completed action. `GH_TIMEOUT_MS` is the real bound.
 */
async function annotate(
  cfg: GithubIssuesConfig,
  notice: WritebackNotice,
  ctx: WritebackContext,
): Promise<WritebackResult> {
  const ready = await writebackConfig(cfg, notice, ctx.repoRoot);
  // No subprocess ran, so nothing was written and the row may be retried.
  if (!ready.ok) return { error: ready.error, outcomeUnknown: false, detail: null };
  const res = await run(ghBin(), ghIssueCommentArgs(ready.cfg, notice), {
    cwd: ctx.repoRoot,
    timeoutMs: GH_TIMEOUT_MS,
  });
  return writebackResultFrom(res, "commented", ready.target);
}

/** Close the issue, with the reason this source is configured for. */
async function resolve(
  cfg: GithubIssuesConfig,
  notice: WritebackNotice,
  ctx: WritebackContext,
): Promise<WritebackResult> {
  const ready = await writebackConfig(cfg, notice, ctx.repoRoot);
  if (!ready.ok) return { error: ready.error, outcomeUnknown: false, detail: null };
  const res = await run(ghBin(), ghIssueCloseArgs(ready.cfg, notice), {
    cwd: ctx.repoRoot,
    timeoutMs: GH_TIMEOUT_MS,
  });
  return writebackResultFrom(res, `closed as ${ghCloseReason(cfg.closeReason)}`, ready.target);
}

// ---- interactive close-on-delete: one-time operator-authorized close + optional reason ----

function deleteCloseNoticeRef(ref: TaskSourceRef, repoRoot: string): WritebackNotice {
  return {
    signal: "task-completed",
    action: "resolve",
    externalId: ref.externalId,
    externalUrl: ref.url,
    taskTitle: "",
    prUrl: null,
    repoRoot,
    outcome: null,
    observedAt: 0,
  };
}

/**
 * The closing comment left on GitHub when an operator supplies a free-text reason while
 * deleting a backlog task. Keeps internal task ids, worktree paths, and local state out.
 */
export function deleteCloseCommentBody(reason: string): string {
  return ["Closed from Mission Control.", "", `Reason: ${reason.trim()}`].join("\n");
}

const GH_ISSUE_URL_PATH = /^\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)(?:\/.*)?$/;

function configuredGithubHost(repo: string): string | null {
  const parts = repo.trim().split("/").filter(Boolean);
  return parts.length === 3 ? parts[0]!.toLowerCase() : null;
}

/**
 * Resolve the GitHub issue target for interactive close-on-delete while preserving any
 * non-default GitHub host carried on `ref.url` (e.g. GitHub Enterprise). Keeps stored
 * deduplication `externalId` (`owner/repo#N`) unchanged while passing a host-qualified
 * `[HOST/]OWNER/REPO` target to `gh` whenever the linked URL points to another host.
 */
function deleteCloseIssueTarget(
  cfg: GithubIssuesConfig,
  ref: TaskSourceRef,
): { ok: true; arg: string; repo: string; host: string | null } | { ok: false; error: string } {
  const idMatch = EXTERNAL_ID.exec(ref.externalId);
  if (ref.url) {
    let parsed: URL;
    try {
      parsed = new URL(ref.url);
    } catch {
      return { ok: false, error: "The linked GitHub item has an invalid URL, so its host cannot be verified." };
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      return { ok: false, error: "The linked GitHub item URL is not a valid issue link." };
    }
    const pathMatch = GH_ISSUE_URL_PATH.exec(parsed.pathname);
    if (pathMatch) {
      const urlRepo = pathMatch[1]!;
      const urlNumber = pathMatch[2]!;
      if (idMatch && (idMatch[1]!.toLowerCase() !== urlRepo.toLowerCase() || idMatch[2]! !== urlNumber)) {
        return {
          ok: false,
          error: `The linked GitHub URL (${urlRepo}#${urlNumber}) does not match external id ${ref.externalId}.`,
        };
      }
      const host = parsed.host.toLowerCase();
      const cfgHost = configuredGithubHost(cfg.repo);
      if (cfgHost && cfgHost !== host) {
        return {
          ok: false,
          error: `This task links to ${host}, which does not match this GitHub source's configured host (${cfgHost}).`,
        };
      }
      // Always pin the validated host (including `github.com`) so a machine-level `GH_HOST`
      // default pointing at an Enterprise instance cannot redirect a github.com write.
      const qualifiedRepo = `${host}/${urlRepo}`;
      return { ok: true, arg: urlNumber, repo: qualifiedRepo, host };
    }
  }
  const fallback = issueTargetFor(cfg, deleteCloseNoticeRef(ref, ""));
  return { ok: true, arg: fallback.arg, repo: fallback.repo, host: null };
}

/** The `gh issue close` argv for one operator-authorized backlog deletion. */
export function ghDeleteCloseArgs(
  cfg: GithubIssuesConfig,
  ref: TaskSourceRef,
  closeReason: GithubDeleteCloseReason,
): string[] {
  const resolved = deleteCloseIssueTarget(cfg, ref);
  const target = resolved.ok ? resolved : issueTargetFor(cfg, deleteCloseNoticeRef(ref, ""));
  return [
    "issue",
    "close",
    target.arg,
    ...(target.repo ? ["--repo", target.repo] : []),
    "--reason",
    ghCloseReason(closeReason),
  ];
}

/** The `gh issue comment` argv for an optional free-text closing reason on backlog deletion. */
export function ghDeleteCommentArgs(
  cfg: GithubIssuesConfig,
  ref: TaskSourceRef,
  reason: string,
): string[] {
  const resolved = deleteCloseIssueTarget(cfg, ref);
  const target = resolved.ok ? resolved : issueTargetFor(cfg, deleteCloseNoticeRef(ref, ""));
  return [
    "issue",
    "comment",
    target.arg,
    ...(target.repo ? ["--repo", target.repo] : []),
    "--body",
    deleteCloseCommentBody(reason),
  ];
}

/**
 * True when a non-zero `gh` diagnostic describes a gateway/transport failure where GitHub may
 * already have committed the mutation before the response was lost.
 */
function isAmbiguousGhWriteFailure(said: string): boolean {
  return /\b(?:HTTP\s+(?:408|502|503|504)|status\s+(?:408|502|503|504)|502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout|408\s+Request\s+Timeout|i\/o\s+timeout|context\s+deadline\s+exceeded|client\.Timeout|connection\s+reset|unexpected\s+EOF|broken\s+pipe)\b/i.test(
    said,
  );
}

/**
 * Classify one `gh issue comment` run for interactive backlog deletion.
 * Accepts exit 0, preserves unknown outcomes (including ambiguous gateway/transport failures),
 * and treats definite non-zero exits as refusals so a failed comment whose stderr mentions
 * "already closed" is never misread as delivery.
 */
export function deleteCloseCommentResultFrom(
  res: RunResult,
  detail: string,
  target: GhTarget,
): WritebackResult {
  if (res.outcomeUnknown) {
    return {
      error: "gh did not report back - the closing comment may have landed; check GitHub before retrying",
      outcomeUnknown: true,
      detail: null,
    };
  }
  const gone = repoRootGone(res);
  if (gone) return { error: gone, outcomeUnknown: false, detail: null };
  if (res.code !== 0) {
    const said = (res.stderr || res.stdout).trim();
    const why =
      ssoRefusal(res, target) ??
      sanitizeProviderDiagnostic((said.split("\n")[0] ?? "").slice(0, 1_000));
    if (isAmbiguousGhWriteFailure(said)) {
      return {
        error: `gh reported an ambiguous failure${why ? ` (${why})` : ""} - the closing comment may have landed; check GitHub before retrying`,
        outcomeUnknown: true,
        detail: null,
      };
    }
    return {
      error: `gh refused${why ? `: ${why}` : ""}`,
      outcomeUnknown: false,
      detail: null,
    };
  }
  return { error: null, outcomeUnknown: false, detail };
}

/**
 * Classify one `gh issue close` run for interactive backlog deletion.
 * Recognizes GitHub CLI's already-closed diagnostic format on both exit-0 and non-zero `gh`
 * versions without misclassifying a newly closed issue (on stdout or stderr) whose title
 * contains "already closed", and marks ambiguous gateway/transport failures as unknown outcomes.
 */
export function deleteCloseActionResultFrom(
  res: RunResult,
  detail: string,
  target: GhTarget,
): DeleteCloseActionResult {
  if (res.outcomeUnknown) {
    return {
      error: "gh did not report back - the issue may have been closed; check GitHub before retrying",
      outcomeUnknown: true,
      detail: null,
      alreadyClosed: false,
    };
  }
  const gone = repoRootGone(res);
  if (gone) return { error: gone, outcomeUnknown: false, detail: null, alreadyClosed: false };
  const stdout = res.stdout.trim();
  const stderr = res.stderr.trim();
  const combined = [stderr, stdout].filter(Boolean).join("\n");
  const said = (stderr || stdout).trim();
  // `gh issue close` (including v2.101+ on stderr) prints `✓ Closed issue owner/repo#N (Title)`
  // on a new close; do not let "already closed" inside the issue title flip a real close into
  // `alreadyClosed`.
  const newlyClosedLine = res.code === 0 && /^\s*✓\s+Closed\s+issue\b/im.test(combined);
  // Match gh's already-closed diagnostic OUTSIDE any parenthesized issue title so an open issue
  // titled `This issue is already closed` never matches.
  const alreadyClosedDiagnostic =
    !newlyClosedLine &&
    /(?:^|\n)\s*(?:!\s*)?(?:(?:github\s+)?issue(?:\s+\S+)?(?:\s+\([^\n]*\))?\s+is\s+already\s+closed\b|[^\n]*:\s*issue\s+is\s+already\s+closed\b)\s*(?:\n|$)/i.test(
      said,
    );
  if (alreadyClosedDiagnostic) {
    return { error: null, outcomeUnknown: false, detail: "already closed", alreadyClosed: true };
  }
  if (res.code !== 0) {
    const why =
      ssoRefusal(res, target) ??
      sanitizeProviderDiagnostic((said.split("\n")[0] ?? "").slice(0, 1_000));
    if (isAmbiguousGhWriteFailure(said)) {
      return {
        error: `gh reported an ambiguous failure${why ? ` (${why})` : ""} - the issue may already be closed; check GitHub before retrying`,
        outcomeUnknown: true,
        detail: null,
        alreadyClosed: false,
      };
    }
    return {
      error: `gh refused${why ? `: ${why}` : ""}`,
      outcomeUnknown: false,
      detail: null,
      alreadyClosed: false,
    };
  }
  return { error: null, outcomeUnknown: false, detail, alreadyClosed: false };
}

async function inspectDeleteClose(
  cfg: GithubIssuesConfig,
  ref: TaskSourceRef,
  ctx: WritebackContext,
  opts?: { localOnly?: boolean },
): Promise<ProviderDeleteCloseInspection> {
  const itemTarget = deleteCloseIssueTarget(cfg, ref);
  if (!itemTarget.ok) {
    return {
      supported: false,
      reasonCode: "config_invalid",
      unsupportedReason: itemTarget.error,
      destinationLabel: `GitHub issue ${ref.externalId}`,
    };
  }
  const ready = await writebackConfig(cfg, deleteCloseNoticeRef(ref, ctx.repoRoot), ctx.repoRoot);
  if (!ready.ok) {
    return {
      supported: false,
      reasonCode: "config_invalid",
      unsupportedReason: ready.error,
      destinationLabel: `GitHub issue ${ref.externalId}`,
    };
  }
  const repoLabel = itemTarget.repo || ready.target.repo;
  const host = itemTarget.host ?? "github.com";
  const destinationLabel =
    itemTarget.host && itemTarget.host !== "github.com"
      ? `GitHub issue ${itemTarget.host}/${ref.externalId}`
      : `GitHub issue ${ref.externalId}`;
  if (opts?.localOnly) {
    return {
      supported: true,
      reasonCode: "ok",
      unsupportedReason: null,
      destinationLabel,
      github: {
        repo: repoLabel,
        defaultCloseReason: "not-planned",
        deferred: true,
      },
    };
  }
  // Verify `gh` CLI authentication for the active account on the target host before offering
  // live upstream closure, so an unsigned-in host fails cleanly during opt-in while a revoked
  // inactive account on the same host does not block an otherwise valid active session.
  let authRes = await run(ghBin(), ["auth", "status", "--active", "--hostname", host], {
    cwd: ctx.repoRoot,
    timeoutMs: GH_TIMEOUT_MS,
  });
  if (!authRes.transient && authRes.code !== 0 && /unknown flag:.*--active/i.test(authRes.stderr || authRes.stdout)) {
    authRes = await run(ghBin(), ["auth", "status", "--hostname", host], {
      cwd: ctx.repoRoot,
      timeoutMs: GH_TIMEOUT_MS,
    });
  }
  if (authRes.transient) {
    return {
      supported: false,
      reasonCode: "upstream_error",
      unsupportedReason: githubTransientMessage(authRes.transient),
      destinationLabel,
    };
  }
  const gone = repoRootGone(authRes);
  if (gone) {
    return {
      supported: false,
      reasonCode: "config_invalid",
      unsupportedReason: gone,
      destinationLabel,
    };
  }
  if (authRes.outcomeUnknown) {
    return {
      supported: false,
      reasonCode: "upstream_error",
      unsupportedReason: `Could not confirm GitHub CLI authentication for ${host} - check \`gh auth status\` and try again.`,
      destinationLabel,
    };
  }
  if (authRes.code !== 0) {
    const loginCmd = host === "github.com" ? "gh auth login" : `gh auth login --hostname ${host}`;
    const rawDetail = (authRes.stderr || authRes.stdout).trim().split("\n")[0] ?? "";
    const detail = rawDetail ? ` (${sanitizeProviderDiagnostic(rawDetail).slice(0, 300)})` : "";
    return {
      supported: false,
      reasonCode: "credentials_unavailable",
      unsupportedReason: `GitHub CLI is not authenticated for ${host} - run \`${loginCmd}\`${detail}. You can still delete the local backlog task.`,
      destinationLabel,
    };
  }
  return {
    supported: true,
    reasonCode: "ok",
    unsupportedReason: null,
    destinationLabel,
    github: {
      repo: repoLabel,
      defaultCloseReason: "not-planned",
    },
  };
}

async function commentDeleteClose(
  cfg: GithubIssuesConfig,
  input: DeleteCloseCommentInput,
  ctx: WritebackContext,
): Promise<WritebackResult> {
  const itemTarget = deleteCloseIssueTarget(cfg, input.ref);
  if (!itemTarget.ok) return { error: itemTarget.error, outcomeUnknown: false, detail: null };
  const ready = await writebackConfig(cfg, deleteCloseNoticeRef(input.ref, ctx.repoRoot), ctx.repoRoot);
  if (!ready.ok) return { error: ready.error, outcomeUnknown: false, detail: null };
  const target: GhTarget = { ...ready.target, repo: itemTarget.repo || ready.target.repo };
  const res = await run(ghBin(), ghDeleteCommentArgs(ready.cfg, input.ref, input.reason), {
    cwd: ctx.repoRoot,
    timeoutMs: GH_TIMEOUT_MS,
  });
  const gone = repoRootGone(res);
  if (gone) return { error: gone, outcomeUnknown: false, detail: null };
  return deleteCloseCommentResultFrom(res, "commented", target);
}

async function closeDeleteItem(
  cfg: GithubIssuesConfig,
  input: DeleteCloseActionInput,
  ctx: WritebackContext,
): Promise<DeleteCloseActionResult> {
  const itemTarget = deleteCloseIssueTarget(cfg, input.ref);
  if (!itemTarget.ok) {
    return { error: itemTarget.error, outcomeUnknown: false, detail: null, alreadyClosed: false };
  }
  const ready = await writebackConfig(cfg, deleteCloseNoticeRef(input.ref, ctx.repoRoot), ctx.repoRoot);
  if (!ready.ok) {
    return { error: ready.error, outcomeUnknown: false, detail: null, alreadyClosed: false };
  }
  const target: GhTarget = { ...ready.target, repo: itemTarget.repo || ready.target.repo };
  const closeReason: GithubDeleteCloseReason = input.githubCloseReason ?? "not-planned";
  const res = await run(ghBin(), ghDeleteCloseArgs(ready.cfg, input.ref, closeReason), {
    cwd: ctx.repoRoot,
    timeoutMs: GH_TIMEOUT_MS,
  });
  return deleteCloseActionResultFrom(res, `closed as ${ghCloseReason(closeReason)}`, target);
}

/** A linked issue remains readable after closure or leaving the source's search filter. */
export function ghLinkedIssueArgs(ref: TaskSourceRef, fields = JSON_FIELDS): string[] {
  const url = new URL(ref.url ?? "");
  if (url.protocol !== "https:" || url.username || url.password
    || !/\/issues\/\d+$/.test(url.pathname) || externalIdFor(url.href) !== ref.externalId) {
    throw new Error("the linked GitHub issue has no valid issue identity");
  }
  return ["issue", "view", url.href, "--json", fields];
}
async function readLinked(cfg: GithubIssuesConfig, refs: TaskSourceRef[], ctx: SweepContext): Promise<LinkedReadResult> {
  const items: TaskCandidate[] = [];
  const errors: [string, string][] = [];
  // Once one read learns this gh predates the relation fields, the rest skip straight to
  // the base fields instead of being refused one by one.
  let relating = true;
  async function read(ref: TaskSourceRef): Promise<void> {
    try { ghLinkedIssueArgs(ref); }
    catch {
      errors.push([ref.externalId, "The linked GitHub issue has no valid issue identity."]);
      return;
    }
    try {
      const { res, relations } = await runGhJson((fields) => ghLinkedIssueArgs(ref, fields), ctx.repoRoot, relating);
      if (!relations) relating = false;
      // Sync errors are persisted and served to the dashboard. Never copy command output
      // or parser exceptions, which can contain credentials, paths, or account details.
      // An SSO refusal is safe to name: its sentence carries only what the classifier
      // extracted, the organization and gh's authorize link.
      if (res.code !== 0) {
        errors.push([
          ref.externalId,
          ssoRefusal(res, { repo: repositoryOf(ref.externalId), source: "item" })
            ?? "The linked GitHub issue could not be read. Check access and authentication, then sweep again.",
        ]);
        return;
      }
      const candidate = candidateFrom(JSON.parse(res.stdout) as GhIssue, cfg, ctx, relations);
      if (candidate?.ref.externalId === ref.externalId) items.push(candidate);
      else errors.push([ref.externalId, "The linked GitHub issue identity changed or its content was unreadable."]);
    } catch {
      errors.push([ref.externalId, "The linked GitHub issue returned unreadable content."]);
    }
  }
  // Share a cursor so slow issues do not serialize the batch or spawn 25 subprocesses
  // at once. In-flight reads retain their own timeout; abort stops scheduling new ones.
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, refs.length) }, async () => {
    while (!ctx.signal.aborted && next < refs.length) await read(refs[next++]!);
  }));
  if (ctx.signal.aborted) return { items, error: "the linked refresh was abandoned" };
  return { items, error: null, ...(errors.length ? { itemErrors: Object.fromEntries(errors) } : {}) };
}

export const githubIssues: TaskSourceImpl<GithubIssuesConfig> = {
  // Spread rather than restated: the kind, the name and the blurb are the half the
  // settings panel renders in the browser, and it cannot import this file. The schema is
  // re-named only to recover its type - it is the same object.
  ...TASK_SOURCE_KIND_INFO["github-issues"],
  configSchema: GithubIssuesConfigSchema,
  preflight,
  sweep,
  readLinked,
  kindRefresh({ kindMapping }) {
    return {
      revision: kindMapping.enabled ? createHash("sha256").update(JSON.stringify(kindMapping)).digest("hex") : null,
    };
  },
  resolveRepository,
  // Present because the kind's `canPush` says so - the contract test holds the two
  // together in both directions.
  push,
  // Likewise for `canAnnotate` / `canResolve`.
  annotate,
  resolve,
  inspectDeleteClose,
  commentDeleteClose,
  closeDeleteItem,
};
