// Clone jobs: the one place a repository arrives. A job resolves the repository, clones it with
// `gh repo clone` into a hidden sibling of its destination (`.<name>.mission-clone-<id>`, which the
// scanner never enters), then renames it into place, indexes the folder, applies the trust the
// operator chose and lists what the clone configures. Cancel, failure and timeout stop the whole
// process group and remove the hidden folder before the job reads as ended, so a half-written
// checkout is never listed, indexed or dispatched. Jobs live in memory: the last 20 finished ones
// are kept, and a stale hidden folder left by a restart is swept when the daemon starts.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  REPO_CLONE_TERMINAL_STATES,
  type RepoCloneError,
  type RepoCloneJob,
  type RepoCloneLayout,
  type RepoCloneResolution,
  type RepoCloneState,
  type RepoCloneTrust,
} from "@shared/repo-clone.ts";
import { MAX_INDEXED_DIRECTORIES } from "@shared/repo-index.ts";
import { TRUSTED_FOLDER_GRANTS, indexedRootFor } from "@shared/trusted-folders.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { setAppConfig } from "../db.ts";
import { canonicalize, getRepoIndexConfig, indexedDirectories, repositoryIndexEnvironmentOverride, validateIndexedDirectories } from "../repo-index-config.ts";
import { setRepoIndexConfig } from "../repo-index.ts";
import { invalidateReposCache } from "../repos.ts";
import { repositoryTrustOffer } from "../trust/folders.ts";
import { detectAgentConfig } from "./agent-config.ts";
import { forgetHiddenClone, journaledHiddenClones, recordHiddenClone, settleJournal } from "./journal.ts";
import { classifyGhFailure, runGh } from "./gh.ts";
import { forgetRepoCloneViewer } from "./viewer.ts";
import { destinationFolderName, entryKind, resolveRepoClone } from "./resolve.ts";

/** The most finished jobs kept in memory. */
export const FINISHED_JOBS_KEPT = 20;
const TRUST_RANK: Record<RepoCloneTrust, number> = { none: 0, repository: 1, folder: 2 };
const PROGRESS_EMIT_MS = 250;
const MIN_TIMEOUT_MS = 10 * 60 * 1000;
const PER_100_MB_MS = 60 * 1000;
const MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const STALE_CLONE_FOLDER = /^\..+\.mission-clone-[0-9a-f-]{8,}$/;

export interface RepoCloneJobDeps {
  /** A job changed. Content-free: windows re-read the list. */
  changed: (id: string) => void;
  /** The indexed directories changed because of a clone, so every window drops its repository list. */
  indexChanged: () => void;
  /** Write the trust the operator chose; the caller applies every post-save effect. */
  grantTrust: (grant: { kind: "repository"; repoRoot: string } | { kind: "folder"; folder: string }) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Whether the Trusted folders feature is on; `folder` trust is refused without it. */
  trustedFoldersEnabled: () => boolean;
}

export interface RepoCloneRequest {
  owner: string;
  name: string;
  /** The validated, absolute clone folder. */
  directory: string;
  layout: RepoCloneLayout;
  trust: RepoCloneTrust;
  /** The client's id for this start, when it sent one. */
  requestId?: string;
}

/** How long a cancelled request id is remembered, and how many are kept, so a start that is still on its way can be refused. */
const CANCELLED_REQUEST_TTL_MS = 10 * 60_000;
const CANCELLED_REQUESTS_KEPT = 200;
/** The most request ids one job lists. */
export const REQUEST_IDS_PER_JOB = 20;

export type StartOutcome =
  | { ok: true; job: RepoCloneJob; joined: boolean }
  | { ok: false; status: 400 | 409 | 503; error: RepoCloneError };

interface ActiveJob {
  job: RepoCloneJob;
  request: RepoCloneRequest;
  abort: AbortController;
  /** Resolves once the job has ended and its folder is gone. */
  done: Promise<void>;
  /** Past the point where cancel can undo anything: the clone is in place. */
  committed: boolean;
}

const keyOf = (owner: string, name: string) => `${owner}/${name}`.toLowerCase();

/** The topmost folder `mkdir -p directory` would create, or null when it already exists. */
function topmostMissing(directory: string): string | null {
  let top: string | null = null;
  for (let at = directory; entryKind(at) === "missing"; at = dirname(at)) {
    top = at;
    if (dirname(at) === at) break;
  }
  return top;
}

/** Remove the folders this job created, deepest first, only while they are empty. */
function removeCreatedFolders(directory: string, top: string | null): void {
  if (!top) return;
  for (let at = directory; ; at = dirname(at)) {
    try { rmdirSync(at); } catch { return; }
    if (at === top) return;
  }
}

function isInside(path: string, folder: string): boolean {
  let canonicalFolder = folder;
  try { canonicalFolder = realpathSync.native(folder); } catch { /* as given */ }
  return path === canonicalFolder || path.startsWith(canonicalFolder.endsWith("/") ? canonicalFolder : `${canonicalFolder}/`);
}

function removeTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/**
 * The index with `directory` added, or why it cannot be. Rows that name the same folder as an
 * earlier row (`~/dev` as a symlink to `~/workspace`, both in the unsaved defaults) are dropped
 * first: the index refuses a list that names one folder twice, and a clone must not be refused
 * after it was downloaded because of a redundant row. The row kept discovers exactly what the
 * dropped one did.
 */
function plannedIndex(directory: string): { ok: true; next: { path: string }[] } | { ok: false; error: RepoCloneError } {
  const seen = new Set<string>();
  const kept = getRepoIndexConfig().directories.filter((row) => {
    const key = canonicalize(row.path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const next = [...kept, { path: directory }];
  if (next.length > MAX_INDEXED_DIRECTORIES) {
    return {
      ok: false,
      error: {
        code: "index-full",
        message: `The repository index already holds ${MAX_INDEXED_DIRECTORIES} directories, so ${directory} cannot be added to it. Remove one in Settings > Setup > Repositories, then clone again.`,
      },
    };
  }
  try {
    validateIndexedDirectories(next);
  } catch (error) {
    return { ok: false, error: { code: "directory", message: error instanceof Error ? error.message : String(error) } };
  }
  return { ok: true, next };
}

/** The timeout the plan sets from size: 10 minutes plus one per 100 MB, at most two hours. */
export function cloneTimeoutMs(diskUsageKb: number): number {
  const megabytes = Math.max(0, diskUsageKb) / 1024;
  return Math.min(MAX_TIMEOUT_MS, MIN_TIMEOUT_MS + Math.floor(megabytes / 100) * PER_100_MB_MS);
}

/**
 * Where git's progress puts a line on a bar that never moves backwards: receiving objects fills
 * the first 90 percent and resolving deltas the rest.
 */
export function progressFromLine(line: string): { percent: number; phaseText: string } | null {
  const match = /(Receiving objects|Resolving deltas):\s+(\d{1,3})%/.exec(line);
  if (!match) return null;
  const raw = Math.min(100, Number(match[2]));
  const receiving = match[1] === "Receiving objects";
  return { phaseText: match[1]!, percent: Math.round(receiving ? raw * 0.9 : 90 + raw * 0.1) };
}

/** Every job store this process built, so a daemon shutdown can stop the clones that outlive it otherwise. */
const liveStores = new Set<RepoCloneJobs>();

/**
 * Abort every running clone and wait (at most a few seconds) for each to stop its process group and
 * remove its folder. Called at daemon shutdown: the clone's `gh` and `git` are detached, so without
 * this they would go on writing into a folder nobody is watching, and the startup sweep would be
 * the only thing to clean up after them.
 */
export async function abortAllRepoClones(graceMs = 5000, stores: Iterable<RepoCloneJobs> = liveStores): Promise<void> {
  const running = [...stores].flatMap((store) => store.abortAll());
  if (running.length === 0) return;
  await Promise.race([Promise.allSettled(running), new Promise((resolve) => setTimeout(resolve, graceMs).unref())]);
}

export class RepoCloneJobs {
  private readonly active = new Map<string, ActiveJob>();
  private finished: RepoCloneJob[] = [];
  /** Request ids cancelled before any job existed for them, with when to forget each. */
  private readonly cancelledRequests = new Map<string, number>();

  constructor(private readonly deps: RepoCloneJobDeps) {
    liveStores.add(this);
  }

  /** Set at shutdown, before the abort snapshot: the HTTP server is still open then, and a clone it accepts would outlive the daemon. */
  private stopping = false;

  /**
   * Stop taking clones, then abort every job that has not put its clone in place; the promises
   * resolve once each has ended. Starts and joins are refused from here on.
   */
  abortAll(): Promise<void>[] {
    this.stopping = true;
    return [...this.active.values()].filter((entry) => !entry.committed).map((entry) => {
      entry.abort.abort();
      return entry.done;
    });
  }

  /** Active jobs first (newest first), then the last finished ones (newest first). */
  list(): RepoCloneJob[] {
    const running = [...this.active.values()].map((entry) => entry.job).sort((a, b) => b.startedAt - a.startedAt);
    return [...running, ...this.finished].map((job) => structuredClone(job));
  }

  /** Start a clone, or join the one already running for the same repository. */
  start(request: RepoCloneRequest): StartOutcome {
    if (this.stopping) {
      return {
        ok: false,
        status: 503,
        error: { code: "unknown", message: "Mission Control is shutting down, so it is not starting clones. Try again once it is back." },
      };
    }
    if (request.requestId) {
      // A start repeated with the same id (a retry after a lost answer) answers the job the first one made.
      const again = this.byRequestId(request.requestId);
      if (again) return { ok: true, job: structuredClone(again), joined: true };
      if (this.wasCancelled(request.requestId)) {
        return { ok: false, status: 409, error: { code: "cancelled", message: "This clone request was cancelled before it started, so nothing was cloned." } };
      }
    }
    const refusal = this.refuse(request);
    if (refusal) return { ok: false, status: refusal.code === "directory" ? 400 : 409, error: refusal };

    const key = keyOf(request.owner, request.name);
    const running = this.active.get(key);
    if (running && !REPO_CLONE_TERMINAL_STATES.includes(running.job.state)) return this.join(running, request);

    const abort = new AbortController();
    const job: RepoCloneJob = {
      id: randomUUID(),
      owner: request.owner,
      name: request.name,
      directory: request.directory,
      destination: join(request.directory, destinationFolderName(request.owner, request.name, request.layout)),
      state: "queued",
      percent: null,
      phaseText: "Waiting to start",
      trust: request.trust,
      trusted: false,
      trustError: null,
      error: null,
      agentConfig: [],
      requestIds: request.requestId ? [request.requestId] : [],
      startedAt: Date.now(),
      endedAt: null,
    };
    const entry: ActiveJob = { job, request, abort, committed: false, done: Promise.resolve() };
    entry.done = this.run(entry).catch((error: unknown) => {
      this.fail(entry, { code: "unknown", message: error instanceof Error ? error.message : String(error) });
    }).finally(() => this.settle(key, entry));
    this.active.set(key, entry);
    console.log(`[repo-clone] event=job_started job=${job.id} layout=${request.layout} trust=${request.trust}`);
    this.deps.changed(job.id);
    return { ok: true, job: structuredClone(job), joined: false };
  }

  /**
   * Stop a job that has not yet put the clone in place, wait until its folder is gone, and answer
   * what it became. A job already finishing or finished is left as it is.
   */
  async cancel(id: string): Promise<{ found: false } | { found: true; cancelled: boolean; job: RepoCloneJob }> {
    const entry = [...this.active.values()].find((candidate) => candidate.job.id === id);
    if (!entry) {
      const job = this.finished.find((candidate) => candidate.id === id);
      return job ? { found: true, cancelled: false, job: structuredClone(job) } : { found: false };
    }
    if (entry.committed || entry.job.state === "finishing") {
      return { found: true, cancelled: false, job: structuredClone(entry.job) };
    }
    entry.abort.abort();
    await entry.done;
    return { found: true, cancelled: entry.job.state === "cancelled", job: structuredClone(entry.job) };
  }

  /** The active or kept finished job a start request with this id made or joined, as a copy. */
  retainedJob(requestId: string): RepoCloneJob | null {
    const found = this.byRequestId(requestId);
    return found ? structuredClone(found) : null;
  }

  /** The active or kept finished job a start request with this id made or joined. */
  private byRequestId(requestId: string): RepoCloneJob | undefined {
    const running = [...this.active.values()].map((entry) => entry.job).find((job) => job.requestIds.includes(requestId));
    return running ?? this.finished.find((job) => job.requestIds.includes(requestId));
  }

  private wasCancelled(requestId: string): boolean {
    const until = this.cancelledRequests.get(requestId);
    if (until === undefined) return false;
    if (until <= Date.now()) {
      this.cancelledRequests.delete(requestId);
      return false;
    }
    return true;
  }

  /**
   * Cancel what a start request with this id made. The job is stopped as `cancel` does. With no
   * such job (its start has not reached this daemon yet, or never will) the id is remembered and a
   * start that arrives with it while the note is still held is refused. The note is bounded and
   * in memory: it lasts ten minutes, the oldest is dropped past 200, and a restart loses all of them,
   * so a start that arrives after any of those is not refused. Everything is synchronous up to the
   * job lookup, so a start cannot slip between the lookup and the note.
   */
  async cancelByRequest(requestId: string): Promise<{ job: RepoCloneJob | null; cancelled: boolean; marked: boolean }> {
    const known = this.byRequestId(requestId);
    if (known) {
      const result = await this.cancel(known.id);
      return result.found ? { job: result.job, cancelled: result.cancelled, marked: false } : { job: structuredClone(known), cancelled: false, marked: false };
    }
    const now = Date.now();
    for (const [id, until] of this.cancelledRequests) if (until <= now) this.cancelledRequests.delete(id);
    while (this.cancelledRequests.size >= CANCELLED_REQUESTS_KEPT) {
      const oldest = this.cancelledRequests.keys().next().value;
      if (oldest === undefined) break;
      this.cancelledRequests.delete(oldest);
    }
    this.cancelledRequests.set(requestId, now + CANCELLED_REQUEST_TTL_MS);
    return { job: null, cancelled: false, marked: true };
  }

  /**
   * The startup recovery: sweep `folders` (the saved clone folder, the suggestion) and every folder
   * the journal says a clone was running in when the last daemon stopped, wherever a caller chose
   * to clone, then keep on the journal only what could not be removed. Runs whether or not the
   * preview is on: a partial checkout is not left behind because a flag changed.
   */
  recover(folders: readonly string[]): RepoCloneJob[] {
    const directories = new Set<string>(folders);
    for (const hidden of journaledHiddenClones()) directories.add(dirname(hidden));
    const swept = [...directories].flatMap((directory) => this.sweep(directory));
    settleJournal();
    return swept;
  }

  /**
   * Remove the hidden folders a restart left behind in `directory`, and record each as an
   * interrupted job so a window that asks can say why a clone it started never finished.
   */
  sweep(directory: string): RepoCloneJob[] {
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch {
      return [];
    }
    const swept: RepoCloneJob[] = [];
    // The sweep can run after a clone started (it waits on the suggestion): never remove the folder
    // of a job running in this process.
    const running = [...this.active.values()].map((entry) => entry.job.id);
    for (const entry of names) {
      if (!STALE_CLONE_FOLDER.test(entry)) continue;
      if (running.some((id) => entry.endsWith(`.mission-clone-${id}`))) continue;
      const path = join(directory, entry);
      try {
        // A directory this daemon made, by its name; never a link someone planted with that name.
        if (entryKind(path) !== "directory") continue;
        removeTree(path);
      } catch (error) {
        console.warn(`[repo-clone] could not remove the stale clone folder ${path}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const id = entry.slice(entry.lastIndexOf(".mission-clone-") + ".mission-clone-".length);
      const name = entry.slice(1, entry.lastIndexOf(".mission-clone-"));
      swept.push({
        id,
        owner: "",
        name,
        directory,
        destination: join(directory, name),
        state: "interrupted",
        percent: null,
        phaseText: "Interrupted by a restart",
        trust: "none",
        trusted: false,
        trustError: null,
        error: { code: "unknown", message: "The clone was interrupted by a restart of Mission Control and its partial folder was removed. Start it again." },
        agentConfig: [],
        requestIds: [],
        startedAt: Date.now(),
        endedAt: Date.now(),
      });
    }
    this.finished = [...swept, ...this.finished].slice(0, FINISHED_JOBS_KEPT);
    for (const job of swept) this.deps.changed(job.id);
    return swept;
  }

  // ---- refusals before anything starts ----

  private refuse(request: RepoCloneRequest): RepoCloneError | null {
    if (request.trust === "folder" && !this.deps.trustedFoldersEnabled()) {
      return {
        code: "trust-folders-off",
        message: "Trusting the clone folder needs the Trusted folders feature, which is off. Trust only this repository, or turn it on in Settings > Feature flags.",
      };
    }
    const destination = join(request.directory, destinationFolderName(request.owner, request.name, request.layout));
    if (indexedRootFor(destination, indexedDirectories()) !== null) return null;
    const override = repositoryIndexEnvironmentOverride();
    if (override) {
      return {
        code: "index-managed",
        message: `${request.directory} is not in the indexed directories, which ${override.variable} sets, so the clone would be invisible. Choose a folder inside one of them, or change ${override.variable}.`,
      };
    }
    // Refused now, not after the download: the same plan `index()` will apply when the clone lands.
    const planned = plannedIndex(request.directory);
    return planned.ok ? null : planned.error;
  }

  private join(entry: ActiveJob, request: RepoCloneRequest): StartOutcome {
    const sameFolder = entry.job.directory === request.directory
      && (entry.request.layout === request.layout);
    if (!sameFolder) {
      return {
        ok: false,
        status: 409,
        error: { code: "collision", message: `${entry.job.owner}/${entry.job.name} is already being cloned into ${entry.job.directory}. Wait for it, or cancel it first.` },
      };
    }
    const attaches = request.requestId !== undefined && !entry.job.requestIds.includes(request.requestId);
    if (attaches && entry.job.requestIds.length >= REQUEST_IDS_PER_JOB) {
      // An id the job cannot list is an id its client could never find or cancel it by, so the join is refused
      // rather than accepted without it.
      return {
        ok: false,
        status: 409,
        error: { code: "collision", message: `${entry.job.owner}/${entry.job.name} is already being cloned for as many requests as one clone lists. Wait for it to finish.` },
      };
    }
    if (TRUST_RANK[request.trust] > TRUST_RANK[entry.job.trust]) {
      // Never silently drop trust the operator asked for into a job that was started without it.
      if (entry.committed || entry.job.state === "finishing") {
        return {
          ok: false,
          status: 409,
          error: { code: "collision", message: `${entry.job.owner}/${entry.job.name} is already finishing without that trust. Trust it from Trust once it lands.` },
        };
      }
      entry.job.trust = request.trust;
      this.deps.changed(entry.job.id);
    }
    if (attaches && request.requestId) {
      entry.job.requestIds.push(request.requestId);
      this.deps.changed(entry.job.id);
    }
    return { ok: true, job: structuredClone(entry.job), joined: true };
  }

  // ---- the job ----

  private update(entry: ActiveJob, patch: Partial<RepoCloneJob>, emit = true): void {
    Object.assign(entry.job, patch);
    if (emit) this.deps.changed(entry.job.id);
  }

  private state(entry: ActiveJob, state: RepoCloneState, phaseText: string): void {
    this.update(entry, { state, phaseText });
  }

  /** End a job: record how, then move it from active to the finished list. */
  private end(entry: ActiveJob, state: "done" | "failed" | "cancelled", patch: Partial<RepoCloneJob> = {}): void {
    if (REPO_CLONE_TERMINAL_STATES.includes(entry.job.state)) return;
    this.update(entry, { state, endedAt: Date.now(), ...patch });
    const { job } = entry;
    console.log(`[repo-clone] event=job_ended job=${job.id} state=${job.state} code=${job.error?.code ?? "none"} trusted=${job.trusted} ms=${(job.endedAt ?? Date.now()) - job.startedAt}`);
  }

  private fail(entry: ActiveJob, error: RepoCloneError): void {
    this.end(entry, "failed", { error, phaseText: "Failed", percent: entry.job.percent });
  }

  private settle(key: string, entry: ActiveJob): void {
    if (this.active.get(key) === entry) this.active.delete(key);
    this.finished = [structuredClone(entry.job), ...this.finished].slice(0, FINISHED_JOBS_KEPT);
    this.deps.changed(entry.job.id);
  }

  private async run(entry: ActiveJob): Promise<void> {
    const { job, request, abort } = entry;
    this.state(entry, "resolving", "Asking GitHub");
    const resolved = await resolveRepoClone({
      repository: `${request.owner}/${request.name}`,
      directory: request.directory,
      layout: request.layout,
      signal: abort.signal,
    });
    if (abort.signal.aborted) return this.end(entry, "cancelled", { phaseText: "Cancelled" });
    if (!resolved.ok) return this.fail(entry, resolved.error);

    const resolution = resolved.resolution;
    const { destination } = resolution;
    this.update(entry, { owner: resolution.owner, name: resolution.name, destination: resolution.onDisk?.path ?? destination.path }, false);

    if (destination.collision === "other" && !resolution.onDisk) {
      const offer = destination.alternative ? ` Clone into ${destination.alternative} instead, or choose another folder.` : " Choose another folder.";
      return this.fail(entry, {
        code: "collision",
        message: `${destination.path} already exists and holds something else, which is never overwritten.${offer}`,
      });
    }

    let repoRoot: string;
    let hidden: string | null = null;
    // The hidden folder as written in the journal, which `hidden` forgets once it is renamed away.
    let journaled: string | null = null;
    const createdTop = resolution.onDisk || destination.collision === "same-repository" ? null : topmostMissing(request.directory);
    try {
      if (resolution.onDisk) {
        repoRoot = resolution.onDisk.path;
      } else if (destination.collision === "same-repository") {
        repoRoot = destination.path;
      } else {
        hidden = join(request.directory, `.${basename(destination.path)}.mission-clone-${job.id}`);
        // Written down before anything is cloned, so a daemon that dies mid-clone knows which
        // folder to clean when it starts again, wherever the caller chose to clone.
        if (!recordHiddenClone(hidden)) {
          hidden = null;
          return this.fail(entry, {
            code: "unknown",
            message: "Mission Control could not record where this clone would be written, so nothing was cloned. Check that its state directory is writable, then retry.",
          });
        }
        journaled = hidden;
        const cloned = await this.clone(entry, resolution, hidden, createdTop);
        if (!cloned.ok) return;
        repoRoot = destination.path;
      }
      if (abort.signal.aborted) {
        if (hidden) removeTree(hidden);
        removeCreatedFolders(request.directory, createdTop);
        return this.end(entry, "cancelled", { phaseText: "Cancelled" });
      }

      this.state(entry, "finishing", "Adding it to the index");
      const indexBefore = getRepoIndexConfig().directories;
      const indexed = this.index(request.directory, repoRoot);
      if (!indexed.ok) {
        if (hidden) removeTree(hidden);
        removeCreatedFolders(request.directory, createdTop);
        return this.fail(entry, indexed.error);
      }
      if (hidden) {
        try {
          if (entryKind(destination.path) !== "missing") {
            removeTree(hidden);
            hidden = null;
            this.rollBackIndex(indexed.changed, indexBefore);
            return this.fail(entry, { code: "collision", message: `${destination.path} appeared while cloning, and is never overwritten. Retry.` });
          }
          renameSync(hidden, destination.path);
          hidden = null;
        } catch (error) {
          // Nothing was put in place, so the index must not keep a row for a folder that may go.
          this.rollBackIndex(indexed.changed, indexBefore);
          throw error;
        }
      }
      entry.committed = true;
      invalidateReposCache();
      if (indexed.changed) this.deps.indexChanged();
    } catch (error) {
      if (hidden) removeTree(hidden);
      removeCreatedFolders(request.directory, createdTop);
      return this.fail(entry, { code: "unknown", message: error instanceof Error ? error.message : String(error) });
    } finally {
      // Renamed into place or removed on every path out; a folder that somehow remains stays
      // written down, so the next start tries again.
      if (journaled && !existsSync(journaled)) forgetHiddenClone(journaled);
    }

    // The clone is in place from here on: nothing below may undo it or read as a failed clone.
    let canonical = repoRoot;
    try { canonical = realpathSync.native(repoRoot); } catch { /* the path as given */ }
    const agentConfig = detectAgentConfig(canonical);
    let trustError: string | null = null;
    if (job.trust !== "none") {
      this.update(entry, { phaseText: "Applying trust" });
      const grant = job.trust === "folder"
        ? { kind: "folder" as const, folder: request.directory }
        : { kind: "repository" as const, repoRoot: canonical };
      // A checkout that was already on disk may live outside the clone folder: trusting the folder
      // would cover nothing, and trusting a different one is not what the operator chose.
      const outside = grant.kind === "folder" && !isInside(canonical, request.directory);
      if (outside) {
        trustError = `${canonical} was already on disk, outside ${request.directory}, so the clone folder was not trusted. Trust it from Trust.`;
      } else {
        try {
          const granted = await this.deps.grantTrust(grant);
          if (!granted.ok) trustError = granted.error;
        } catch (error) {
          trustError = error instanceof Error ? error.message : String(error);
        }
      }
    }
    let trusted = false;
    try {
      const grants = repositoryTrustOffer(canonical, null).grants;
      trusted = TRUSTED_FOLDER_GRANTS.every((grant) => grants[grant]);
    } catch { /* leave it untrusted */ }
    this.end(entry, "done", { percent: 100, phaseText: "Done", agentConfig, trusted, trustError, destination: canonical });
  }

  /** Run `gh repo clone` into `hidden`. Answers whether it succeeded; on any failure the job has ended and nothing is left. */
  private async clone(
    entry: ActiveJob,
    resolution: RepoCloneResolution,
    hidden: string,
    createdTop: string | null,
  ): Promise<{ ok: boolean }> {
    const { request, abort, job } = entry;
    mkdirSync(request.directory, { recursive: true });
    this.update(entry, { state: "cloning", phaseText: "Starting the clone", percent: 0 });

    let lastEmit = 0;
    const timeoutMs = cloneTimeoutMs(resolution.diskUsageKb);
    const result = await runGh(
      ["repo", "clone", `${resolution.owner}/${resolution.name}`, hidden, "--", "--progress", "--config", "protocol.file.allow=never"],
      {
        timeoutMs,
        signal: abort.signal,
        onLine: (line, stream) => {
          if (stream !== "stderr") return;
          const progress = progressFromLine(line);
          if (!progress || (progress.percent === job.percent && progress.phaseText === job.phaseText)) return;
          const now = Date.now();
          const emit = progress.phaseText !== job.phaseText || now - lastEmit >= PROGRESS_EMIT_MS;
          this.update(entry, progress, emit);
          // Only an emitted update restarts the clock: git prints a line per percent, often faster
          // than the throttle, and a clock that moved on every line would never let one through.
          if (emit) lastEmit = now;
        },
      },
    );

    if (result.aborted) {
      removeTree(hidden);
      removeCreatedFolders(request.directory, createdTop);
      this.end(entry, "cancelled", { phaseText: "Cancelled" });
      return { ok: false };
    }
    if (result.code !== 0 || result.timedOut || result.notStarted) {
      removeTree(hidden);
      removeCreatedFolders(request.directory, createdTop);
      const error = result.timedOut
        ? { code: "timeout" as const, message: `The clone of ${resolution.owner}/${resolution.name} took longer than ${Math.round(timeoutMs / 60000)} minutes and was stopped. Retry, or clone it in a terminal.` }
        : classifyGhFailure(result, `${resolution.owner}/${resolution.name}`);
      if (error.code === "not-found" || error.code === "gh-auth" || error.code === "sso") forgetRepoCloneViewer();
      this.fail(entry, error);
      return { ok: false };
    }
    return { ok: true };
  }

  /** Put the indexed directories back as they were, when this job changed them and then could not land. */
  private rollBackIndex(changed: boolean, before: readonly { path: string }[]): void {
    if (!changed) return;
    try {
      // The stored list exactly as it was, written directly: it was accepted once, and may hold
      // rows a fresh validation would refuse (two names for one folder), which a save cannot take.
      setAppConfig(APP_CONFIG_ENTRIES.repoIndex, { directories: [...before] });
      invalidateReposCache();
      this.deps.indexChanged();
    } catch (error) {
      console.warn(`[repo-clone] could not take the clone folder back out of the index: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Make sure the index covers `repoRoot`, adding the clone folder when it does not. */
  private index(directory: string, repoRoot: string): { ok: true; changed: boolean } | { ok: false; error: RepoCloneError } {
    if (indexedRootFor(repoRoot, indexedDirectories()) !== null) return { ok: true, changed: false };
    // `start` refused both of these; the index may have changed since, so they are asked again.
    const override = repositoryIndexEnvironmentOverride();
    if (override) {
      return { ok: false, error: { code: "index-managed", message: `${directory} is not in the indexed directories, which ${override.variable} sets.` } };
    }
    const planned = plannedIndex(directory);
    if (!planned.ok) return planned;
    try {
      setRepoIndexConfig({ directories: planned.next });
    } catch (error) {
      return { ok: false, error: { code: "directory", message: error instanceof Error ? error.message : String(error) } };
    }
    return { ok: true, changed: true };
  }
}
