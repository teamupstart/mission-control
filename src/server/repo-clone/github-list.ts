// The GitHub group in Dispatch's Repo picker: `GET /api/github/repositories`, behind the
// `repository-clone` preview. It never indexes, mirrors or pages through GitHub (plan section 7.1):
// it asks the operator's `gh` for one small answer on demand and remembers it.
//
//   no `q`      the signed-in account's 30 most recently pushed repositories (owner, collaborator,
//               organization member), one GraphQL call, cached ten minutes per login and answered
//               from the cache while a stale one refreshes behind the answer
//   `q`         a name search scoped to the account and its organizations, 20 rows at most, only for
//               two or more characters, one GraphQL call, cached five minutes per query
//
// Identical in-flight reads are joined, a caller that goes away stops waiting without ending the
// read the others share (the last one to leave ends it), and every GraphQL answer reports the
// remaining budget: under 50 the module stops calling GitHub until the budget resets and says so
// (`paused`) instead of failing on every keystroke. `onDisk` is compared per answer and never
// cached, and only against checkouts whose folder is named for the repository.
import type { Context, Hono } from "hono";
import {
  GITHUB_SEARCH_MIN_CHARS,
  type GitHubRepositoriesView,
  type GitHubRepositoryRow,
  type GitHubSsoNote,
  type RepoCloneError,
} from "@shared/repo-clone.ts";
import { REPOSITORY_CLONE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { classifyGitHubSsoRefusal } from "@shared/github-sso.mjs";
import { requireFeature } from "../feature-flags/index.ts";
import { isScanUnavailable, listRepos } from "../repos.ts";
import { loopbackOriginOnly } from "../loopback.ts";
import { sessionControlCallerRefusal } from "../session-control.ts";
import { classifyGhFailure, runGh } from "./gh.ts";
import { findNamedCheckout, statusForRepoCloneError } from "./resolve.ts";
import { getRepoCloneViewer, type RepoCloneViewer } from "./viewer.ts";

const RECENT_COUNT = 30;
const SEARCH_COUNT = 20;
const RECENT_TTL_MS = 10 * 60 * 1000;
const SEARCH_TTL_MS = 5 * 60 * 1000;
/** Every answer, however slow GitHub or `gh` is, is given within this. */
export const GITHUB_LIST_TIMEOUT_MS = 8000;
/** Below this many remaining GraphQL points the module stops asking GitHub until the budget resets. */
export const GITHUB_BUDGET_FLOOR = 50;
/** How long a refusal that names a rate limit, with no reset time to read, holds calls back. */
const RATE_LIMIT_HOLD_MS = 60_000;
/** GitHub refuses a search query longer than this. */
const SEARCH_QUERY_MAX = 256;
/**
 * Owners that do not fit one search string are searched by further strings in the same GraphQL
 * call (aliased fields), up to this many. Owners beyond that are not searched, and the view says how many.
 */
const SEARCH_MAX_STRINGS = 3;
/** When a search refused only because other calls are in flight is worth asking again. */
const RESERVATION_RETRY_MS = 5000;

const SEARCH_CACHE_ENTRIES = 64;
/** The longest text a caller may search for. */
const QUERY_MAX_CHARS = 100;

const REPOSITORY_FIELDS = "name owner { login } visibility isFork isArchived pushedAt diskUsage";
const RECENT_QUERY = `query {
  viewer { repositories(first: ${RECENT_COUNT}, affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], orderBy: {field: PUSHED_AT, direction: DESC}) { totalCount nodes { ${REPOSITORY_FIELDS} } } }
  rateLimit { remaining resetAt }
}`;
/** One aliased `search` per search string (`s0` with `$q0`, ...), so every owner is searched in one call. */
function searchQuery(strings: number): string {
  const variables = Array.from({ length: strings }, (_, index) => `$q${index}: String!`).join(", ");
  const fields = Array.from({ length: strings }, (_, index) =>
    `s${index}: search(query: $q${index}, type: REPOSITORY, first: ${SEARCH_COUNT}) { repositoryCount nodes { ... on Repository { ${REPOSITORY_FIELDS} } } }`,
  ).join("\n  ");
  return `query(${variables}) {\n  ${fields}\n  rateLimit { remaining resetAt }\n}`;
}

let now: () => number = Date.now;
let timeoutMs = GITHUB_LIST_TIMEOUT_MS;

/** Replace the clock and the answer deadline, so a test can pass a cache window or a timeout quickly. Null restores each. */
export function setGitHubListTestHooks(hooks: { clock?: (() => number) | null; timeoutMs?: number | null }): void {
  if (hooks.clock !== undefined) now = hooks.clock ?? Date.now;
  if (hooks.timeoutMs !== undefined) timeoutMs = hooks.timeoutMs ?? GITHUB_LIST_TIMEOUT_MS;
}

type RawRow = Omit<GitHubRepositoryRow, "onDisk">;
interface RawAnswer {
  rows: RawRow[];
  hasMore: boolean;
  sso: GitHubSsoNote[];
}
type FetchResult =
  | { ok: true; answer: RawAnswer }
  | { ok: false; error: RepoCloneError; /** Set when the refusal was a rate limit: no call until then. */ holdUntil?: number };
interface Entry {
  at: number;
  answer: RawAnswer;
}
interface Flight {
  promise: Promise<FetchResult>;
  controller: AbortController;
  waiters: number;
  /** Started behind a cached answer, or joined by one: nobody leaving ends it. */
  background: boolean;
}

const recentCache = new Map<string, Entry>();
const searchCache = new Map<string, Entry>();
const flights = new Map<string, Flight>();
/** Per login: the lowest budget GitHub has reported for its current rate-limit window. */
const budgets = new Map<string, Budget>();

/**
 * What is known of a login's budget in one rate-limit window. `remaining` is the lowest figure
 * GitHub has reported (the rate-limit probe's, before any call's); `spent` is every point charged
 * for calls that ended without a report. They are kept apart because a report is measured when
 * its call ran, so it cannot include a charge made after, and absorbing one into the other would
 * lose the charge. What is left is `remaining - spent`: a report taken after a charge counts it
 * twice, which can only pause the group early, never late.
 */
interface Budget {
  remaining: number;
  resetAt: number;
  spent: number;
}
const left = (budget: Budget): number => budget.remaining - budget.spent;
/** Per login: no call until this time, after a refusal that named a rate limit. */
const holds = new Map<string, number>();
/** Per login: GraphQL calls (one point each at least) started and not yet answered, held against the budget. */
const reserved = new Map<string, number>();

/**
 * Resolves once no budget read, background refresh or GraphQL call is in flight. Tests wait on this
 * where they would otherwise sleep and hope, before asserting that nothing further was asked of GitHub.
 */
export async function whenGitHubListSettled(limitMs = 15_000): Promise<void> {
  for (const deadline = Date.now() + limitMs; (probes.size > 0 || refreshing.size > 0 || flights.size > 0) && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Forget every answer, flight and budget: a test, or an account switch that wants a clean slate. */
export function forgetGitHubRepositories(): void {
  for (const flight of flights.values()) flight.controller.abort();
  recentCache.clear();
  searchCache.clear();
  flights.clear();
  budgets.clear();
  probes.clear();
  refreshing.clear();
  holds.clear();
  reserved.clear();
}

function activeHold(login: string): number | null {
  const until = holds.get(login);
  if (until === undefined) return null;
  if (until <= now()) {
    holds.delete(login);
    return null;
  }
  return until;
}

function pausedUntil(login: string): number | null {
  const hold = activeHold(login);
  let spent: number | null = null;
  const budget = budgets.get(login);
  if (budget) {
    if (budget.resetAt <= now()) budgets.delete(login);
    else if (left(budget) < GITHUB_BUDGET_FLOOR) spent = budget.resetAt;
  }
  return hold === null ? spent : spent === null ? hold : Math.max(hold, spent);
}

/**
 * A call that reached GitHub and ended with no report (cancelled by the user typing on, timed out,
 * or failed without a body) may still have been charged. Count its points against what is known,
 * so the reservation it releases is not simply forgotten: without a report the only safe reading
 * is that it cost what it asked for. The charge stays for the rest of the window: a report that
 * arrives later was measured before it and does not erase it (see `Budget`).
 */
function chargeUnreported(login: string, points: number): void {
  const known = budgets.get(login);
  if (!known || known.resetAt <= now()) return;
  budgets.set(login, { ...known, spent: known.spent + points });
}

/**
 * Take one report of the remaining budget. Calls finish in any order, so a report is only ever
 * allowed to lower what is known for its window: within the same reset time the lower figure
 * stands, and a report from an earlier window than the one known is ignored.
 */
function recordBudget(login: string, remaining: number, resetAt: number): void {
  const known = budgets.get(login);
  if (known && known.resetAt > now()) {
    if (resetAt < known.resetAt) return;
    if (resetAt === known.resetAt) {
      budgets.set(login, { ...known, remaining: Math.min(remaining, known.remaining) });
      return;
    }
  }
  budgets.set(login, { remaining, resetAt, spent: 0 });
}

/**
 * Whether another call may start without eating into the floor: the budget last reported (or
 * read by the rate-limit probe, before any call), less the points of the calls already in flight, which have not
 * reported yet. Distinct searches typed together all
 * pass `pausedUntil` before any answer lowers the budget; this is what stops them.
 *
 * A call may start while at least `GITHUB_BUDGET_FLOOR` is left for its first point, as a
 * single-point call always could; each further point of a multi-string search must also fit above
 * the floor, so one search cannot take the budget under it by itself.
 */
function mayCall(login: string, cost: number): boolean {
  if (activeHold(login) !== null) return false;
  // No budget is known only in the moment a window's reset passes; `establishBudget` runs first.
  const budget = budgets.get(login);
  if (!budget || budget.resetAt <= now()) return false;
  return left(budget) - (reserved.get(login) ?? 0) - (cost - 1) >= GITHUB_BUDGET_FLOOR;
}

// ---- establishing the budget ----

/**
 * One read of GitHub's own figure for the GraphQL budget, `gh api rate_limit`, which GitHub does
 * not count against any limit. It runs before the first GraphQL call of a window, so admission
 * is always bounded by what the account really has left: nothing is assumed, and a signed-in
 * account with a few points left is held before it spends them. Callers share one read.
 */
const probes = new Map<string, Promise<RepoCloneError | null>>();

async function readBudget(login: string): Promise<RepoCloneError | null> {
  const run = await runGh(["api", "rate_limit"], { timeoutMs });
  if (run.code !== 0) return classifyGhFailure(run, "the rate limit");
  try {
    const graphqlLimit = (JSON.parse(run.stdout) as { resources?: { graphql?: { remaining?: unknown; reset?: unknown } } }).resources?.graphql;
    if (typeof graphqlLimit?.remaining === "number" && typeof graphqlLimit.reset === "number") {
      recordBudget(login, graphqlLimit.remaining, graphqlLimit.reset * 1000);
      return null;
    }
  } catch {
    // fall through to the refusal below
  }
  return { code: "unknown", message: "GitHub's rate limit could not be read, so Mission Control did not call it." };
}

/** Make sure this window's budget is known before a call is admitted; null when it is, else why not. */
async function establishBudget(login: string, signal: AbortSignal | undefined): Promise<RepoCloneError | null> {
  const known = budgets.get(login);
  if (known && known.resetAt > now()) return null;
  let probe = probes.get(login);
  if (!probe) {
    const started: Promise<RepoCloneError | null> = readBudget(login).finally(() => {
      if (probes.get(login) === started) probes.delete(login);
    });
    probe = started;
    probes.set(login, started);
  }
  const cancelled: RepoCloneError = { code: "unknown", message: "Cancelled while asking GitHub." };
  if (!signal) return probe;
  if (signal.aborted) return cancelled;
  return Promise.race([
    probe,
    new Promise<RepoCloneError>((resolve) => signal.addEventListener("abort", () => resolve(cancelled), { once: true })),
  ]);
}

/** How long an answer that names an organization needing SSO authorization is kept: the operator is about to authorize it. */
const SSO_NOTE_TTL_MS = 30_000;

function remember(cache: Map<string, Entry>, key: string, answer: RawAnswer, ttl: number): void {
  cache.delete(key);
  // Entries are fresh for `ttl` after `at`; an answer with an SSO note is made fresh for a short while only.
  cache.set(key, { at: answer.sso.length > 0 ? now() - ttl + SSO_NOTE_TTL_MS : now(), answer });
  while (cache.size > SEARCH_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

// ---- reading what gh printed ----

interface Connection {
  totalCount?: number;
  repositoryCount?: number;
  nodes?: unknown[];
}
interface GraphqlBody {
  data?: Record<string, unknown> | null;
  /** An array of `{ message }` from GraphQL; gh can also print a bare string. */
  errors?: unknown;
}

/** Every error message in a body, whatever shape `errors` came in. */
function errorMessages(errors: unknown): string[] {
  if (typeof errors === "string") return errors ? [errors] : [];
  if (!Array.isArray(errors)) return [];
  return errors
    .map((error) => (typeof error === "string" ? error : (error as { message?: unknown } | null)?.message))
    .filter((message): message is string => typeof message === "string" && message !== "");
}

function connection(value: unknown): Connection | null {
  return value !== null && typeof value === "object" && Array.isArray((value as Connection).nodes) ? (value as Connection) : null;
}

const RATE_LIMIT_PATTERN = /rate limit|HTTP 429|abuse detection/i;

function parseBody(stdout: string): GraphqlBody | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed !== null && typeof parsed === "object" ? (parsed as GraphqlBody) : null;
  } catch {
    return null;
  }
}

/** Every organization that withheld repositories, from gh's stderr and the body's `errors`, once each. */
function ssoNotes(texts: readonly string[]): GitHubSsoNote[] {
  const notes = new Map<string, GitHubSsoNote>();
  for (const text of texts) {
    const refusal = classifyGitHubSsoRefusal(text);
    if (!refusal) continue;
    const key = (refusal.org ?? refusal.authorizeUrl ?? "").toLowerCase();
    if (!notes.has(key)) notes.set(key, { org: refusal.org, authorizeUrl: refusal.authorizeUrl });
  }
  // A refusal that names no organization and carries no link adds nothing beside one that does.
  const all = [...notes.values()];
  const named = all.filter((note) => note.org !== null || note.authorizeUrl !== null);
  return named.length > 0 ? named : all.slice(0, 1);
}

function row(node: unknown): RawRow | null {
  if (node === null || typeof node !== "object") return null;
  const value = node as Record<string, unknown>;
  const owner = (value.owner as { login?: unknown } | null | undefined)?.login;
  if (typeof value.name !== "string" || typeof owner !== "string") return null;
  const visibility = typeof value.visibility === "string" ? value.visibility.toLowerCase() : "public";
  return {
    owner,
    name: value.name,
    visibility: visibility === "private" || visibility === "internal" ? visibility : "public",
    isFork: value.isFork === true,
    archived: value.isArchived === true,
    pushedAt: typeof value.pushedAt === "string" ? value.pushedAt : null,
    diskUsageKb: typeof value.diskUsage === "number" ? value.diskUsage : 0,
  };
}

/** One GraphQL call through gh, read into an answer, a partial answer plus SSO notes, or a refusal. */
async function graphql(login: string, args: string[], mode: "recent" | "search", strings: number, signal: AbortSignal): Promise<FetchResult> {
  const run = await runGh(["api", "graphql", ...args], { timeoutMs, signal });
  const body = run.stdout.trim() ? parseBody(run.stdout) : null;
  const messages = errorMessages(body?.errors);
  const limit = body?.data?.rateLimit as { remaining?: number; resetAt?: string } | null | undefined;
  let reported = false;
  if (limit && typeof limit.remaining === "number" && typeof limit.resetAt === "string") {
    const resetAt = Date.parse(limit.resetAt);
    if (Number.isFinite(resetAt)) {
      recordBudget(login, limit.remaining, resetAt);
      reported = true;
    }
  }
  // gh was started and said nothing about the budget: it may still have been charged.
  if (!reported && !run.notStarted) chargeUnreported(login, mode === "search" ? strings : 1);
  if (run.aborted) return { ok: false, error: { code: "unknown", message: "Cancelled while asking GitHub." } };

  const data = body?.data ?? null;
  const wanted = mode === "recent"
    ? [connection((data?.viewer as { repositories?: unknown } | null | undefined)?.repositories)]
    : Array.from({ length: strings }, (_, index) => connection(data?.[`s${index}`]));
  const connections = wanted.filter((value): value is Connection => value !== null);
  // An alias a SAML-protected organization refused comes back null beside the others' data: what was
  // readable is kept (below, when SSO is the only complaint).
  const nodes = connections.length > 0 ? connections.flatMap((value) => value.nodes ?? []) : null;
  const total = connections.reduce((sum, value) => sum + (value.totalCount ?? value.repositoryCount ?? 0), 0);
  const sso = ssoNotes([run.stderr, ...messages]);
  // gh prints the body and exits non-zero when GraphQL reports errors alongside data. An
  // organization that enforces SAML SSO for an unauthorized token is that case: the rest of the
  // answer is good, and the organization is named so the group can offer its authorize link.
  const onlySso = messages.every((message) => classifyGitHubSsoRefusal(message) !== null);
  if (nodes && ((run.code === 0 && connections.length === wanted.length) || (sso.length > 0 && onlySso))) {
    const seen = new Set<string>();
    const rows = nodes.map(row).filter((value): value is RawRow => {
      if (value === null) return false;
      const identity = `${value.owner}/${value.name}`.toLowerCase();
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    }).slice(0, mode === "recent" ? RECENT_COUNT : SEARCH_COUNT);
    return { ok: true, answer: { rows, hasMore: total > rows.length, sso } };
  }

  const text = [run.stderr, ...messages].join("\n");
  if (RATE_LIMIT_PATTERN.test(text)) {
    return {
      ok: false,
      error: { code: "network", message: "GitHub is rate limiting this account. Search resumes when the limit resets." },
      holdUntil: now() + RATE_LIMIT_HOLD_MS,
    };
  }
  return { ok: false, error: classifyGhFailure({ ...run, stderr: text }, "the repository list") };
}

// ---- the search text ----

export interface GitHubSearchTerms {
  name: string;
  /** The search strings, each within GitHub's length limit; every owner searched is in exactly one. */
  strings: string[];
  /** Owners that fit in no string (more than `SEARCH_MAX_STRINGS` strings' worth), so were not searched. */
  omitted: number;
  key: string;
}

/** A name search for `text`, scoped to the account and its organizations; null when nothing searchable is left of it. */
export function githubSearchTerms(text: string, viewer: RepoCloneViewer): GitHubSearchTerms | null {
  // The first word that is not a qualifier (`org:x`, `repo:x/y`, `in:readme`): a repository name
  // has no spaces or colons, so nothing typed can become a qualifier of the search.
  const word = text.toLowerCase().split(/\s+/).find((token) => token !== "" && !token.includes(":")) ?? "";
  const slash = word.indexOf("/");
  const ownerPart = slash === -1 ? "" : word.slice(0, slash);
  const name = (slash === -1 ? word : word.slice(word.lastIndexOf("/") + 1)).replace(/[^a-z0-9._-]/g, "");
  if (name.length < GITHUB_SEARCH_MIN_CHARS) return null;
  const all = [viewer.login, ...viewer.organizations];
  const named = all.find((owner) => owner.toLowerCase() === ownerPart);
  const { strings, omitted } = githubSearchStrings(name, named ? [named] : all, viewer.login);
  return { name, strings, omitted, key: `${named?.toLowerCase() ?? ""}/${name}` };
}

/**
 * The search strings for `name`: `<name> in:name` and owner qualifiers, filled to GitHub's length
 * limit and continued in the next string, so a long list of organizations is searched in full
 * (in one GraphQL call) up to `SEARCH_MAX_STRINGS` strings. `omitted` counts the owners beyond that.
 */
export function githubSearchStrings(name: string, owners: readonly string[], viewerLogin: string): { strings: string[]; omitted: number } {
  // GitHub leaves forks out of a repository search unless asked; the recent list includes them.
  const base = `${name} in:name fork:true`;
  const strings: string[] = [];
  let text = base;
  let holds = 0;
  let omitted = 0;
  for (const owner of owners) {
    const qualifier = owner.toLowerCase() === viewerLogin.toLowerCase() ? `user:${owner}` : `org:${owner}`;
    if (holds > 0 && text.length + 1 + qualifier.length > SEARCH_QUERY_MAX) {
      strings.push(text);
      text = base;
      holds = 0;
    }
    if (strings.length >= SEARCH_MAX_STRINGS) {
      omitted += 1;
      continue;
    }
    text += ` ${qualifier}`;
    holds += 1;
  }
  if (holds > 0) strings.push(text);
  return { strings, omitted };
}

// ---- cache, flights and the one read ----

/** Start (or join) the read for `key`; `onDone` fills the cache when it succeeds. */
function flightFor(key: string, run: (signal: AbortSignal) => Promise<FetchResult>, background: boolean, onDone: (answer: RawAnswer) => void, login: string, cost: number): Flight {
  const running = flights.get(key);
  // A read whose last caller left is being ended: a new caller starts its own.
  if (running && !running.controller.signal.aborted) {
    if (background) running.background = true;
    return running;
  }
  const controller = new AbortController();
  // The whole call is reserved: a search of three strings may cost three points.
  reserved.set(login, (reserved.get(login) ?? 0) + cost);
  const flight: Flight = {
    controller,
    waiters: 0,
    background,
    promise: run(controller.signal).catch((error: unknown): FetchResult => ({
      ok: false,
      error: { code: "unknown", message: error instanceof Error ? error.message : String(error) },
    })).then((result) => {
      if (result.ok) onDone(result.answer);
      else if (result.holdUntil) {
        holds.set(login, Math.max(result.holdUntil, holds.get(login) ?? 0));
      }
      return result;
    }).finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
      reserved.set(login, Math.max(0, (reserved.get(login) ?? cost) - cost));
    }),
  };
  flights.set(key, flight);
  return flight;
}

/** Wait for a flight as one of its callers: leaving stops this caller waiting, and the last to leave ends a foreground read. */
function wait(flight: Flight, signal: AbortSignal | undefined): Promise<FetchResult> {
  flight.waiters += 1;
  let left = false;
  const leave = (): void => {
    if (left) return;
    left = true;
    flight.waiters -= 1;
    if (flight.waiters <= 0 && !flight.background) flight.controller.abort();
  };
  const cancelled: FetchResult = { ok: false, error: { code: "unknown", message: "Cancelled while asking GitHub." } };
  if (signal?.aborted) {
    leave();
    return Promise.resolve(cancelled);
  }
  return new Promise<FetchResult>((resolve) => {
    const onAbort = (): void => {
      leave();
      resolve(cancelled);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    void flight.promise.then((result) => {
      signal?.removeEventListener("abort", onAbort);
      if (!left) {
        left = true;
        flight.waiters -= 1;
      }
      resolve(result);
    });
  });
}

/** Keys whose stale answer is being refreshed (budget read included), so a second ask does not start another. */
const refreshing = new Set<string>();

/** Refresh a stale recent list after it was served: read the budget if needed, then make the one call if it fits. */
async function refreshRecentBehind(
  key: string,
  login: string,
  run: (signal: AbortSignal) => Promise<FetchResult>,
  onDone: (answer: RawAnswer) => void,
  cost: number,
): Promise<void> {
  const running = flights.get(key);
  if (refreshing.has(key) || (running && !running.controller.signal.aborted)) return;
  refreshing.add(key);
  try {
    if ((await establishBudget(login, undefined)) !== null) return;
    if (pausedUntil(login) !== null || !mayCall(login, cost)) return;
    flightFor(key, run, true, onDone, login, cost);
  } catch {
    // A refresh behind an answer that was already given has nobody to tell.
  } finally {
    refreshing.delete(key);
  }
}

async function readAnswer(
  viewer: RepoCloneViewer,
  terms: ReturnType<typeof githubSearchTerms>,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; answer: RawAnswer | null; /** Set when no call was made because the budget is spent or reserved. */ until?: number } | { ok: false; error: RepoCloneError }> {
  const login = viewer.login;
  const search = terms !== null;
  const cache = search ? searchCache : recentCache;
  const key = search ? `${login}\nsearch\n${terms.key}` : `${login}\nrecent`;
  const ttl = search ? SEARCH_TTL_MS : RECENT_TTL_MS;
  const cached = cache.get(key);
  const fresh = cached !== undefined && now() - cached.at < ttl;
  const cost = search ? terms.strings.length : 1;
  const run = (flightSignal: AbortSignal): Promise<FetchResult> => search
    ? graphql(login, ["-f", `query=${searchQuery(terms.strings.length)}`, ...terms.strings.flatMap((text, index) => ["-f", `q${index}=${text}`])], "search", terms.strings.length, flightSignal)
    : graphql(login, ["-f", `query=${RECENT_QUERY}`], "recent", 1, flightSignal);
  const onDone = (answer: RawAnswer): void => remember(cache, key, answer, ttl);

  if (pausedUntil(login) !== null) return { ok: true, answer: cached?.answer ?? null };
  if (cached && fresh) return { ok: true, answer: cached.answer };
  // The recent list is answered from a stale cache at once, and refreshed behind the answer: the
  // budget read and the call both happen in the background, so a slow or failed read never keeps
  // the cached rows from being shown.
  if (cached && !search) {
    void refreshRecentBehind(key, login, run, onDone, cost);
    return { ok: true, answer: cached.answer };
  }
  const unknown = await establishBudget(login, signal);
  if (unknown) return { ok: false, error: unknown };
  // The budget just read may already be under the floor.
  if (pausedUntil(login) !== null) return { ok: true, answer: cached?.answer ?? null };
  // Joining a read already running costs nothing; starting one must fit under the floor with the others in flight.
  // A flight whose last caller left is being ended and is not joined (`flightFor` replaces it), so
  // it counts as absent here: a replacement is a new call and must pass the same check.
  const running = flights.get(key);
  if ((!running || running.controller.signal.aborted) && !mayCall(login, cost)) {
    // Until the hold ends, or the window resets when the reported budget itself is under the floor;
    // a refusal that only the calls in flight caused ends when they answer, which is soon.
    const budget = budgets.get(login);
    const spent = budget !== undefined && left(budget) - (cost - 1) < GITHUB_BUDGET_FLOOR;
    const resetAt = activeHold(login) ?? (spent ? budget.resetAt : now() + RESERVATION_RETRY_MS);
    return { ok: true, answer: cached?.answer ?? null, ...(cached && !search ? {} : { until: resetAt }) };
  }

  const result = await wait(flightFor(key, run, false, onDone, login, cost), signal);
  if (!result.ok) {
    // A rate-limit refusal is a pause, not a failure: the group says when it ends.
    return result.holdUntil ? { ok: true, answer: cached?.answer ?? null } : { ok: false, error: result.error };
  }
  return { ok: true, answer: result.answer };
}

/** Mark rows whose folder-named checkout is the repository. Never reads an unrelated checkout. */
/** How long the on-disk marks may take: slower than this and the rows are returned without them. */
const ON_DISK_DEADLINE_MS = 2000;

async function withOnDisk(rows: readonly RawRow[]): Promise<GitHubRepositoryRow[]> {
  let repos: string[] = [];
  try {
    repos = await listRepos();
  } catch (error) {
    if (!isScanUnavailable(error)) throw error;
  }
  if (repos.length === 0) return rows.map((value) => ({ ...value, onDisk: null }));
  // A checkout whose origin git is slow to read must not hold back the GitHub rows: each mark that
  // is not in by the deadline is "not known to be on disk", and picking the row still goes through
  // the clone row's full resolve.
  let late = false;
  const deadline = new Promise<null>((resolve) => {
    const timer = setTimeout(() => {
      late = true;
      resolve(null);
    }, ON_DISK_DEADLINE_MS);
    timer.unref?.();
  });
  const marks = rows.map(async (value): Promise<{ path: string } | null> => {
    const found = await findNamedCheckout(repos, value.owner, value.name).catch(() => null);
    return !late && found && "path" in found ? { path: found.path } : null;
  });
  return Promise.all(rows.map(async (value, index): Promise<GitHubRepositoryRow> => ({
    ...value,
    onDisk: await Promise.race([marks[index]!, deadline]),
  })));
}

export type GitHubListOutcome =
  | { ok: true; view: GitHubRepositoriesView }
  | { ok: false; status: 400 | 404 | 409 | 502 | 503; error: RepoCloneError };

/**
 * The picker's GitHub answer for `query` (null for the recent list). `signal` is the caller's
 * patience, not the read's: see `wait`.
 */
export async function listGitHubRepositories(input: { query: string | null; signal?: AbortSignal }): Promise<GitHubListOutcome> {
  const cancelled: GitHubListOutcome = { ok: false, status: 502, error: { code: "unknown", message: "Cancelled while asking GitHub." } };
  const viewerResult = await getRepoCloneViewer({ signal: input.signal });
  if (!viewerResult.ok) return { ok: false, status: statusForRepoCloneError(viewerResult.error), error: viewerResult.error };
  // A caller whose deadline passed while the identity was being read starts nothing further.
  if (input.signal?.aborted) return cancelled;
  const { viewer } = viewerResult;

  let terms: ReturnType<typeof githubSearchTerms> = null;
  if (input.query !== null) {
    terms = githubSearchTerms(input.query, viewer);
    if (!terms) {
      return {
        ok: false,
        status: 400,
        error: { code: "unparseable", message: `Type at least ${GITHUB_SEARCH_MIN_CHARS} characters of a repository name to search.` },
      };
    }
  }
  const read = await readAnswer(viewer, terms, input.signal);
  if (!read.ok) return { ok: false, status: statusForRepoCloneError(read.error), error: read.error };
  const until = read.until ?? pausedUntil(viewer.login);
  const answer = read.answer ?? { rows: [], hasMore: false, sso: [] };
  return {
    ok: true,
    view: {
      login: viewer.login,
      mode: terms ? "search" : "recent",
      query: terms ? terms.name : null,
      repositories: await withOnDisk(answer.rows),
      hasMore: answer.hasMore,
      paused: until === null ? null : { until: new Date(until).toISOString() },
      sso: answer.sso,
      omittedOwners: terms?.omitted ?? 0,
    },
  };
}

/**
 * Resolve with `work`'s answer, or with a timeout refusal after `ms`, calling `onDeadline` to stop
 * the work. Nothing is remembered from a read that ran out, and the next caller asks again.
 */
function withDeadline(work: Promise<GitHubListOutcome>, ms: number, onDeadline: () => void): Promise<GitHubListOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // The whole request stops: the identity read stops being waited on, no call is started after
      // it, and the read under it, if this was its last caller, is ended.
      onDeadline();
      resolve({
        ok: false,
        status: 502,
        error: { code: "timeout", message: "GitHub did not answer in time. Check the connection and retry." },
      });
    }, ms);
    timer.unref?.();
    void work.then(
      (outcome) => { clearTimeout(timer); resolve(outcome); },
      (error: unknown) => {
        clearTimeout(timer);
        resolve({ ok: false, status: 502, error: { code: "unknown", message: error instanceof Error ? error.message : String(error) } });
      },
    );
  });
}

function refusal(c: Context, status: 400 | 403 | 404 | 409 | 502 | 503, error: RepoCloneError | string) {
  if (typeof error === "string") return c.json({ error }, status);
  return c.json({ error: error.message, code: error.code, ...(error.authorizeUrl ? { authorizeUrl: error.authorizeUrl } : {}) }, status);
}

/** Register `GET /api/github/repositories`. Read-only, so an agent's request may read it too; another origin may not. */
export function registerGitHubRepositoriesRoute(app: Hono): void {
  const gate = requireFeature(REPOSITORY_CLONE_FLAG_ID);
  app.get("/api/github/repositories", gate, async (c) => {
    // The origin rule applies to every caller, an agent-marked request included.
    if (!loopbackOriginOnly(c) || sessionControlCallerRefusal(c) === "forbidden") return c.json({ error: "forbidden" }, 403);
    const raw = c.req.query("q");
    if (raw !== undefined && raw.length > QUERY_MAX_CHARS) {
      return refusal(c, 400, { code: "unparseable", message: `Search for at most ${QUERY_MAX_CHARS} characters.` });
    }
    const query = raw === undefined || raw.trim() === "" ? null : raw;
    // One signal for the whole request: the caller going away, or the deadline passing.
    const request = new AbortController();
    c.req.raw.signal.addEventListener("abort", () => request.abort(), { once: true });
    const outcome = await withDeadline(listGitHubRepositories({ query, signal: request.signal }), timeoutMs, () => request.abort());
    return outcome.ok ? c.json(outcome.view) : refusal(c, outcome.status, outcome.error);
  });
}
