import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { parseGitHubRepositoryReference } from "../shared/github-repository.mjs";
import { REPOSITORY_CLONE_FLAG_ID } from "../shared/feature-flag-registry.ts";
import { REPO_CLONE_TERMINAL_STATES, type RepoCloneConfigView, type RepoCloneError, type RepoCloneJob, type RepoCloneRequestCancelled, type RepoCloneResolution } from "../shared/repo-clone.ts";
import { DaemonAnswerError, daemonCall } from "./daemon-call.ts";
import { grantWorkflowTrust, resolveRepoRoot, type TrustDeps } from "./trust.ts";

/**
 * `mctl clone`, as a client of the daemon's clone routes (`src/server/repo-clone/routes.ts`). It
 * resolves a repository, starts a job and follows it, and never clones, saves the clone folder or
 * touches an allowlist itself. Per DP1 the CLI asks for `trust: "none"` and nothing else, because
 * the daemon refuses more to a caller that carries the harness token; trust is granted afterwards
 * through the call `mctl trust` already makes (`grantWorkflowTrust`), Workflows only.
 *
 * The command (`commands/clone.ts`) and the `repositories` step of `mctl setup` both run
 * `cloneRepository`, so the two cannot disagree about folders, progress, Ctrl-C or trust.
 */

/** What a clone run needs from the process: the daemon, the person, and the clock. Tests inject all of it. */
export interface CloneRuntime extends TrustDeps {
  stdout: (text: string) => void;
  /** Progress and prompts: kept off stdout so `--json` output stays one object. */
  stderr: (text: string) => void;
  /** Asks one line; present only when a person can answer. Without it nothing is asked and no trust is granted. */
  ask?: (question: string) => Promise<string | null>;
  /** Redraw a single progress line (`\r`) instead of printing one per change. */
  progressInPlace: boolean;
  /** Subscribes to Ctrl-C while the clone is followed. Absent: the run cannot be cancelled from here. */
  onInterrupt?: (handler: () => void) => () => void;
  sleep: (ms: number) => Promise<void>;
  /** A fresh id for one start request; `crypto.randomUUID` when absent. Tests inject a fixed one. */
  newRequestId?: () => string;
}

export interface CloneRequest {
  /** What the person typed: `owner/name`, or a GitHub URL. */
  reference: string;
  /** `--into`: a clone folder for this run only. The CLI never saves the setting. */
  into?: string;
  /** `--trust`: grant Workflows without asking. */
  trust: boolean;
  /** Print the final job as JSON on stdout and ask nothing. */
  json: boolean;
  /** Where a relative `--into` is resolved from. */
  cwd: string;
}

export type CloneOutcome =
  | { status: "cloned"; exitCode: 0; message: string }
  | { status: "on-disk"; exitCode: 0; message: string }
  | { status: "cancelled"; exitCode: 130; message: string }
  | { status: "failed"; exitCode: 1 | 2; message: string };

const POLL_MS = 500;
const CALL_MS = 30_000;
const LOST_CONTACT_AFTER = 5;

export const CLONE_FLAG_OFF_MESSAGE =
  'cloning is a preview and is turned off. Turn on "Clone repositories from GitHub" in Mission Control under Settings > Feature flags, then try again';
const UNSUPPORTED_MESSAGE = "this Mission Control does not have the clone routes; update it and try again";
const UNPARSEABLE_MESSAGE = "that is not a github.com repository. Use owner/name or paste a https://github.com/owner/name address";

/** A daemon call that did not end in a usable answer. `kind` says what to tell the person. */
class CloneCallError extends Error {
  constructor(message: string, readonly kind: "flag-off" | "unsupported" | "unreachable" | "refused", readonly detail?: RepoCloneError) {
    super(message);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function cloneErrorOf(payload: unknown, status: number): RepoCloneError {
  const body = isRecord(payload) ? payload : {};
  const message = typeof body.error === "string" ? body.error : `the daemon answered HTTP ${status}`;
  const code = typeof body.code === "string" ? (body.code as RepoCloneError["code"]) : "unknown";
  return { code, message, ...(typeof body.authorizeUrl === "string" ? { authorizeUrl: body.authorizeUrl } : {}) };
}

async function call(rt: CloneRuntime, method: "GET" | "POST", path: string, body?: unknown, stop?: AbortSignal): Promise<unknown> {
  let response;
  try {
    response = await daemonCall({
      env: rt.env, fetch: rt.fetch, path, method, ...(body === undefined ? {} : { body }), timeoutMs: CALL_MS,
      // `stop` ends the call early (a person who stopped waiting); the call's own timeout still applies.
      ...(stop ? { signal: AbortSignal.any([stop, AbortSignal.timeout(CALL_MS)]) } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CloneCallError(error instanceof DaemonAnswerError ? message : `${message} (is the Mission Control daemon running?)`, "unreachable");
  }
  let payload: unknown = null;
  let unreadable = false;
  try { payload = await response.json(); } catch { unreadable = true; }
  // A success whose body never arrived (the connection dropped after the headers) is an answer that was lost, so the
  // callers' recovery by request id applies. An error status with no body is still judged by its status below.
  if (response.ok) {
    if (unreadable) throw new CloneCallError("the daemon's answer could not be read (is the Mission Control daemon running?)", "unreachable");
    return payload;
  }
  if (response.status === 404) {
    if (isRecord(payload) && payload.feature === REPOSITORY_CLONE_FLAG_ID) throw new CloneCallError(CLONE_FLAG_OFF_MESSAGE, "flag-off");
    if (!isRecord(payload) || typeof payload.code !== "string") throw new CloneCallError(UNSUPPORTED_MESSAGE, "unsupported");
  }
  const detail = cloneErrorOf(payload, response.status);
  throw new CloneCallError(detail.message, "refused", detail);
}

/** The clone folder and its suggestion. Throws a `CloneCallError` when the flag is off or the daemon has no clone routes. */
const readCloneConfig = async (rt: CloneRuntime): Promise<RepoCloneConfigView> => (await call(rt, "GET", "/api/repos/clone/config")) as RepoCloneConfigView;

/** Why cloning cannot be used right now (the preview is off, the daemon is older or down), or null when the routes answer. */
export async function cloneUnavailableReason(rt: CloneRuntime): Promise<string | null> {
  try {
    await readCloneConfig(rt);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The one sentence that says how to fix a refusal or a failure, in the CLI's own words (the CLI bundles no web copy). */
function remedyFor(error: RepoCloneError): string | null {
  switch (error.code) {
    case "gh-missing": return "Install the GitHub CLI from https://cli.github.com, then run `gh auth login --web`.";
    case "gh-outdated": return "Update the GitHub CLI (it needs 2.100.0 or newer): https://cli.github.com";
    case "gh-auth": return "Run `gh auth login --web`, then try again.";
    case "sso": return error.authorizeUrl ? `Authorize gh for the organization, then try again: ${error.authorizeUrl}` : "Authorize gh for the organization, then try again.";
    case "directory": return "Choose another folder with --into <folder>, or change the clone folder in Settings > Setup > Repositories > Clone folder.";
    case "index-managed": return "MISSION_WORKSPACE_DIRS manages the indexed folders, so unset it or use a folder inside one with --into <folder>.";
    case "trust-folders-off": return "Trusted folders is off; run again without folder trust.";
    default: return null;
  }
}

function describeFailure(error: RepoCloneError): string {
  const remedy = remedyFor(error);
  return remedy ? `${error.message}\n${remedy}` : error.message;
}

function sizeOf(kb: number): string {
  if (kb < 1024) return `${Math.max(kb, 0)} KB`;
  const mb = kb / 1024;
  return mb < 1024 ? `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`;
}

/** `owner/name (private, 12 MB, default branch main, owned by you or an organization you belong to)`. */
function summaryOf(resolution: RepoCloneResolution): string {
  const parts: string[] = [resolution.visibility];
  if (resolution.archived) parts.push("archived");
  if (resolution.isFork) parts.push(resolution.parent ? `fork of ${resolution.parent}` : "fork");
  parts.push(sizeOf(resolution.diskUsageKb));
  if (resolution.defaultBranch) parts.push(`default branch ${resolution.defaultBranch}`);
  parts.push(resolution.ownedByViewer ? "owned by you or an organization you belong to" : "owned by someone else");
  return `${resolution.owner}/${resolution.name} (${parts.join(", ")})`;
}

function progressTextOf(job: RepoCloneJob): string {
  const base = job.state === "queued" ? "Queued"
    : job.state === "resolving" ? "Resolving"
    : job.state === "finishing" ? "Finishing: indexing the checkout"
    : job.phaseText || "Cloning";
  return job.percent === null ? base : `${base} ${Math.round(job.percent)}%`;
}

const terminal = (job: RepoCloneJob): boolean => REPO_CLONE_TERMINAL_STATES.includes(job.state);

interface Followed {
  job: RepoCloneJob;
  /** The person pressed Ctrl-C and the daemon was asked to cancel. */
  interrupted: boolean;
  /** A second Ctrl-C, or lost contact: the run stopped waiting before the job settled. */
  abandoned: string | null;
}

/**
 * Ctrl-C presses for one clone, counted from before the start request is sent until the job
 * settles. A press that lands while the start request is in flight has no job to cancel yet, so it
 * is remembered and handed to `follow` as soon as the job is known: the daemon may well have
 * started the clone, and the CLI must not leave it running behind a keypress it swallowed.
 */
class Interrupts {
  presses = 0;
  /** Settles on the second press: the person has stopped waiting. */
  readonly second: Promise<void>;
  /** Aborts on the second press, so a call that is waiting on the daemon stops too. */
  readonly stop: AbortSignal;
  private readonly stopper = new AbortController();
  private listener: ((press: number) => void) | null = null;
  private release: (() => void) | undefined;
  private onSecond: () => void = () => undefined;

  constructor(rt: CloneRuntime) {
    this.second = new Promise<void>((done) => { this.onSecond = done; });
    this.stop = this.stopper.signal;
    this.release = rt.onInterrupt?.(() => {
      this.presses += 1;
      if (this.presses > 1) { this.onSecond(); this.stopper.abort(); }
      this.listener?.(this.presses);
    });
  }

  /** Gives `listener` every press from now on, and first the presses it missed, in order. */
  attach(listener: (press: number) => void): void {
    this.listener = listener;
    for (let press = 1; press <= this.presses; press += 1) listener(press);
  }

  detach(): void {
    this.listener = null;
  }

  dispose(): void {
    this.listener = null;
    this.release?.();
    this.release = undefined;
  }
}

/**
 * Follows a job to its end on one progress line. The first Ctrl-C asks the daemon to cancel
 * (which removes what the clone wrote) and keeps following until the job settles; a second one
 * stops waiting and leaves the daemon to finish. Presses made before the job was known count.
 */
async function follow(rt: CloneRuntime, first: RepoCloneJob, label: string, quiet: boolean, interrupts: Interrupts): Promise<Followed> {
  let job = first;
  let interrupted = false;
  let abandoned: string | null = null;
  let giveUp: () => void = () => undefined;
  const gaveUp = new Promise<void>((done) => { giveUp = done; });
  let shown = "";
  let lastKey = "";
  const draw = (current: RepoCloneJob) => {
    if (quiet) return;
    const text = `${label}: ${progressTextOf(current)}`;
    if (rt.progressInPlace) {
      if (text !== shown) rt.stderr(`\r\x1b[K${text}`);
      shown = text;
      return;
    }
    const key = `${current.state}|${current.phaseText}|${current.percent === null ? "" : Math.floor(current.percent / 10)}`;
    if (key !== lastKey) rt.stderr(`${text}\n`);
    lastKey = key;
  };
  const endLine = () => { if (!quiet && rt.progressInPlace && shown) rt.stderr("\n"); shown = ""; };

  /**
   * What is known of the cancel request. Only `accepted` means the daemon stopped the job and is cleaning up.
   * `unconfirmed` is an answer that did not cancel it: a clone already finishing is past the point where cancel
   * can undo anything, so it goes on to land.
   */
  const cancelProgress: { state: "none" | "pending" | "accepted" | "unconfirmed" | "failed" } = { state: "none" };
  const cancel = async () => {
    cancelProgress.state = "pending";
    try {
      const answer = await call(rt, "POST", `/api/repos/clones/${encodeURIComponent(job.id)}/cancel`);
      const settled = isRecord(answer) && isRecord(answer.job) ? (answer.job as unknown as RepoCloneJob) : null;
      if (settled && typeof settled.state === "string") job = settled;
      const stopped = isRecord(answer) && answer.cancelled === true || settled?.state === "cancelled";
      cancelProgress.state = stopped ? "accepted" : "unconfirmed";
      if (!stopped && !terminal(job)) {
        rt.stderr(`${shown ? "\n" : ""}the daemon could not cancel it (the clone is ${job.state}), so it may still finish and leave a checkout at ${job.destination}; waiting for it to end\n`);
        shown = "";
      }
    } catch (error) {
      cancelProgress.state = "failed";
      rt.stderr(`${shown ? "\n" : ""}could not ask the daemon to cancel: ${error instanceof Error ? error.message : String(error)}\n`);
      shown = "";
    }
  };
  const onPress = (press: number) => {
    if (press === 1) {
      interrupted = true;
      if (!quiet) rt.stderr(`${shown && rt.progressInPlace ? "\n" : ""}Cancelling and removing the partial clone (press Ctrl-C again to stop waiting)...\n`);
      shown = "";
      void cancel();
    } else giveUp();
  };
  try {
    draw(job);
    interrupts.attach(onPress);
    let failures = 0;
    /** Only a cancel the daemon accepted is cleaning up. A refused, failed or unanswered one is not, so the clone may still be running and leave a checkout. */
    const stoppedWaiting = () => cancelProgress.state === "accepted"
      ? "stopped waiting; the daemon finishes cleaning up on its own"
      : `stopped waiting, but the daemon did not confirm the cancel request, so the clone may still be running and leave a checkout at ${job.destination}`;
    while (!terminal(job)) {
      await Promise.race([rt.sleep(POLL_MS), gaveUp]);
      if (interrupts.presses > 1) { abandoned = stoppedWaiting(); break; }
      try {
        // A second press aborts this call, so stopping the wait is not held up by a daemon that is slow to answer.
        const answer = (await call(rt, "GET", "/api/repos/clones", undefined, interrupts.stop)) as { jobs?: RepoCloneJob[] };
        // The cancel reply settled the job while this poll was on its way: the poll is older than that, so it does not count.
        if (terminal(job)) break;
        // And a press made while it was on its way is honoured before its result can change the outcome.
        if (interrupts.presses > 1) { abandoned = stoppedWaiting(); break; }
        const current = answer.jobs?.find((candidate) => candidate.id === job.id);
        if (!current) throw new CloneCallError("the daemon no longer lists this clone", "refused");
        failures = 0;
        job = current;
        draw(job);
      } catch (error) {
        if (terminal(job)) break;
        if (interrupts.presses > 1) { abandoned = stoppedWaiting(); break; }
        failures += 1;
        if (failures >= LOST_CONTACT_AFTER) {
          abandoned = `lost contact with the daemon (${error instanceof Error ? error.message : String(error)}); the clone may still be running`;
          break;
        }
      }
    }
  } finally {
    interrupts.detach();
  }
  endLine();
  return { job, interrupted, abandoned };
}

const LOOKUP_ATTEMPTS = 4;

/**
 * Finds the job this request made in the daemon's list, for when its start answer never arrived.
 * The start carried `requestId`, and the daemon lists it on the job it made or joined, so a job is
 * this request's exactly when it says so: no guess from the repository, the folder or the time. The
 * request may still be on its way to the daemon, so the list is read a few times.
 */
async function findStartedJob(rt: CloneRuntime, requestId: string, stop: AbortSignal): Promise<RepoCloneJob | null> {
  for (let attempt = 0; attempt < LOOKUP_ATTEMPTS && !stop.aborted; attempt += 1) {
    try {
      const jobs = ((await call(rt, "GET", "/api/repos/clones", undefined, stop)) as { jobs?: RepoCloneJob[] }).jobs ?? [];
      const found = jobs.find((job) => Array.isArray(job.requestIds) && job.requestIds.includes(requestId));
      if (found) return found;
    } catch {
      // The daemon may be busy starting the clone; look again.
    }
    if (attempt < LOOKUP_ATTEMPTS - 1) await rt.sleep(POLL_MS);
  }
  return null;
}

/**
 * Cancels whatever this request's start made: the job when there is one and it can still be
 * stopped, otherwise the daemon remembers the id and refuses the start if it arrives while that
 * note is held (a bounded, in-memory note: ten minutes, at most 200 ids, lost on a restart).
 * Null when the daemon could not be asked.
 */
async function cancelRequest(rt: CloneRuntime, requestId: string): Promise<RepoCloneRequestCancelled | null> {
  try {
    const answer = await call(rt, "POST", `/api/repos/clone/requests/${encodeURIComponent(requestId)}/cancel`);
    if (!isRecord(answer) || typeof answer.marked !== "boolean") return null;
    return answer as unknown as RepoCloneRequestCancelled;
  } catch {
    return null;
  }
}

/** Grants Workflows trust for a checkout through the call `mctl trust` makes. Never turns Live delivery on. */
async function grantTrust(rt: CloneRuntime, path: string): Promise<{ ok: boolean; message: string }> {
  const root = (await resolveRepoRoot(rt.exec, path)) ?? path;
  try {
    const { changes, trust } = await grantWorkflowTrust(rt, root, { enableLive: false });
    const done = changes.length > 0 ? `trusted ${root} for Workflows` : `${root} is already trusted for Workflows`;
    return { ok: true, message: trust.liveEnabled ? done : `${done}; Live delivery is off, so workflows that deliver are still refused (\`mctl trust grant\` turns it on)` };
  } catch (error) {
    return { ok: false, message: `could not trust ${root} for Workflows: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * The trust a clone gets: Workflows when `--trust` says so or the person answers yes at the
 * prompt, and nothing otherwise. Without a person to ask (no terminal, `--json`) there is no
 * prompt and no trust unless `--trust` was given.
 */
async function applyTrust(rt: CloneRuntime, request: CloneRequest, path: string, alreadyCovered: boolean, canAsk: boolean): Promise<string[]> {
  if (alreadyCovered) return [`${path} is already trusted (its clone folder is trusted)`];
  let wanted = request.trust;
  if (!wanted && canAsk && rt.ask) {
    const answer = await rt.ask(`Trust ${path} for Workflows? Foreman and GitHub Inspector grants are made in Settings > Trust. [y/N] `);
    wanted = answer !== null && /^y(es)?$/i.test(answer.trim());
  }
  if (!wanted) return [];
  const result = await grantTrust(rt, path);
  return [result.ok ? result.message : `FAILED: ${result.message}`];
}

/** Lists the agent configuration a finished clone carries, so the person knows what the first agent started in it will load. */
function agentConfigNotice(rt: CloneRuntime, job: RepoCloneJob, json: boolean): void {
  if (json || job.agentConfig.length === 0) return;
  rt.stdout("This repository carries configuration that an agent started in it will load:\n");
  for (const entry of job.agentConfig) {
    const notes = [entry.symlink ? "a symlink, not followed" : null, entry.definesHooks ? "defines hooks, which run shell commands" : null].filter((note) => note !== null);
    rt.stdout(`  ${entry.path}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}\n`);
  }
}

const isTrustFailure = (lines: readonly string[]): boolean => lines.some((line) => line.startsWith("FAILED: "));
const trustText = (lines: readonly string[]): string => lines.map((line) => line.replace(/^FAILED: /, "")).join("\n");

/** The folder the daemon is asked to clone into: `--into` made absolute against the shell's directory, `~` left for the daemon. */
function intoFolder(into: string, cwd: string): string {
  return into.startsWith("~") || isAbsolute(into) ? into : resolve(cwd, into);
}

/**
 * Resolves, starts and follows one clone, printing what a person needs along the way, and
 * returns how it ended. It prints through `rt` and never exits the process.
 */
export async function cloneRepository(rt: CloneRuntime, request: CloneRequest): Promise<CloneOutcome> {
  const failed = (exitCode: 1 | 2, message: string, error?: RepoCloneError): CloneOutcome => {
    if (request.json) rt.stdout(`${JSON.stringify({ error: error ?? { code: exitCode === 2 ? "unparseable" : "unknown", message } })}\n`);
    else rt.stderr(`mctl clone: ${message}\n`);
    return { status: "failed", exitCode, message };
  };
  const reference = parseGitHubRepositoryReference(request.reference);
  if (!reference) return failed(2, UNPARSEABLE_MESSAGE, { code: "unparseable", message: UNPARSEABLE_MESSAGE });
  const slug = `${reference.owner}/${reference.name}`;
  const canAsk = !request.json && rt.ask !== undefined;
  const say = (text: string) => { if (!request.json) rt.stdout(text); };

  try {
    const config = await readCloneConfig(rt);
    const into = request.into === undefined ? undefined : intoFolder(request.into, request.cwd);
    const resolved = (await call(rt, "POST", "/api/repos/clone/resolve", { repository: slug, ...(into ? { directory: into } : {}) })) as RepoCloneResolution;
    say(`${summaryOf(resolved)}\n`);

    // The folder the clone lands in, and where it came from. The CLI never saves it (the
    // dashboard's confirmation does), so a first headless clone leaves the setting unsaved.
    const folder = resolved.destination.directory;
    const source = request.into !== undefined ? "--into" : config.source === "saved" ? "saved" : "suggested";
    say(`Clone folder: ${folder} (${source}). Change it with --into or in Settings > Setup > Repositories > Clone folder.\n`);

    if (resolved.onDisk) {
      const path = resolved.onDisk.path;
      say(`${slug} is already on disk at ${path}; nothing to clone.\n`);
      // The trust prompt belongs to a fresh clone. An explicit --trust still applies to the checkout that is already there.
      const lines = request.trust ? await applyTrust(rt, request, path, false, false) : [];
      // The one JSON object is written once trust has settled, so a refused grant is an error object and not a success.
      if (isTrustFailure(lines)) return failed(1, trustText(lines));
      if (lines.length > 0) rt.stderr(`${trustText(lines)}\n`);
      if (request.json) rt.stdout(`${JSON.stringify({ onDisk: { path } })}\n`);
      return { status: "on-disk", exitCode: 0, message: `${slug} is already on disk at ${path}` };
    }
    if (resolved.destination.collision === "other") {
      const alternative = resolved.destination.alternative ? ` A free path nearby is ${resolved.destination.alternative}.` : "";
      return failed(1, `${resolved.destination.path} already holds a different project, and a clone never overwrites it.${alternative} Choose another folder with --into <folder>.`, { code: "collision", message: `${resolved.destination.path} already holds a different project` });
    }
    if (resolved.destination.collision === "same-repository") {
      say(`${resolved.destination.path} already holds ${slug} but is not indexed; Mission Control will index it instead of cloning.\n`);
    }

    // DP1: the CLI always starts with no trust. `--trust` and the prompt grant after the clone.
    // Ctrl-C is heard from here, before the request is sent. The start carries an id of this run's own, so a
    // clone the daemon accepted behind a lost or delayed answer can be found, or cancelled before it exists, exactly.
    const interrupts = new Interrupts(rt);
    const stopStart = new AbortController();
    const requestId = (rt.newRequestId ?? randomUUID)();
    let followed: Followed;
    try {
      const starting = (call(rt, "POST", "/api/repos/clone", { repository: slug, directory: into ?? folder, trust: "none", requestId }, stopStart.signal) as Promise<{ job: RepoCloneJob; joined: boolean }>)
        .then((value) => ({ value }), (error: unknown) => ({ error }));
      const answered = await Promise.race([starting, interrupts.second.then(() => null)]);
      let started: { job: RepoCloneJob; joined: boolean } | null = null;
      /**
       * The person stopped waiting before the start answer was in hand. Cancel by the request id: the job it made, if the
       * daemon has one, is cancelled; if the request has not reached the daemon, the daemon refuses it when it does.
       */
      const stopWaitingForStart = async (): Promise<CloneOutcome> => {
        stopStart.abort();
        const outcome = await cancelRequest(rt, requestId);
        if (outcome === null) {
          return failed(1, "stopped waiting, and could not reach the daemon to cancel the request; a clone may still start or be running, so check the dashboard");
        }
        if (outcome.job === null) {
          if (request.json) rt.stdout(`${JSON.stringify({ cancelled: { beforeStart: true } })}\n`);
          else rt.stderr("mctl clone: stopped waiting; the daemon had not started a clone for this request, and it will refuse the request if it arrives\n");
          return { status: "cancelled", exitCode: 130, message: "cancelled before the clone started" };
        }
        const cancelledJob = outcome.job;
        if (!terminal(cancelledJob)) {
          return failed(1, `stopped waiting, and could not cancel the clone that had started; it may still be running (${cancelledJob.destination})`);
        }
        // A finished clone's JSON waits for the trust it was asked for; every other ending is final here.
        if (request.json && cancelledJob.state !== "done") rt.stdout(`${JSON.stringify(cancelledJob)}\n`);
        // The cancel route answers the job as it stands, and a terminal job is not always a cancelled one:
        // the clone may have finished, or failed, before the request reached it.
        if (cancelledJob.state === "done") {
          const message = `stopped waiting, but the clone had already finished, so nothing was cancelled: ${slug} is at ${cancelledJob.destination}`;
          if (!request.json) rt.stderr(`mctl clone: ${message}\n`);
          agentConfigNotice(rt, cancelledJob, request.json);
          // The clone landed, and the request id proves it is this request's, so an explicit --trust is still owed. The prompt is
          // not: the person was leaving, not asking to be questioned.
          const lines = request.trust ? await applyTrust(rt, request, cancelledJob.destination, cancelledJob.trusted, false) : [];
          if (isTrustFailure(lines)) return failed(1, `${message}; ${trustText(lines)}`);
          if (lines.length > 0) (request.json ? rt.stderr : rt.stdout)(`${trustText(lines)}\n`);
          if (request.json) rt.stdout(`${JSON.stringify(cancelledJob)}\n`);
          return { status: "cloned", exitCode: 0, message };
        }
        if (cancelledJob.state !== "cancelled") {
          const reason = cancelledJob.state === "failed" && cancelledJob.error ? describeFailure(cancelledJob.error) : `the clone ended ${cancelledJob.state}`;
          const message = `stopped waiting, but the clone had already ended without being cancelled: ${reason}`;
          if (!request.json) rt.stderr(`mctl clone: ${message}\n`);
          return { status: "failed", exitCode: 1, message };
        }
        if (!request.json) rt.stderr("mctl clone: stopped waiting; cancelled the clone that had started and removed the partial clone\n");
        return { status: "cancelled", exitCode: 130, message: "cancelled the clone that had started" };
      };
      if (answered === null) return await stopWaitingForStart();
      if ("error" in answered) {
        // The answer was lost (a timeout, a dropped connection). The job this request made, if the daemon has one, is
        // found by its request id and followed: it is provably this request's, so its outcome and trust are handled as usual.
        const lost = answered.error;
        let cancelUnconfirmed = false;
        if (lost instanceof CloneCallError && lost.kind === "unreachable") {
          const found = await findStartedJob(rt, requestId, interrupts.stop);
          // A second press during the lookups ends them: the request is cancelled by its id, as when it came before the answer.
          if (interrupts.presses > 1) return await stopWaitingForStart();
          if (found) started = { job: found, joined: false };
          else {
            // Not in the list: make sure it never starts behind this failure. The daemon answers with the job this
            // request made if one appeared since the last look (it may even have finished), and that job is the outcome.
            const cancelled = await cancelRequest(rt, requestId);
            if (cancelled?.job) started = { job: cancelled.job, joined: false };
            else if (cancelled === null) cancelUnconfirmed = true;
          }
        }
        if (!started) {
          // The request may never have reached the daemon, or it may be on its way. When the daemon could not even be
          // asked to cancel it, nothing says the clone will not start, or is not already running: say so.
          if (cancelUnconfirmed && lost instanceof CloneCallError) {
            throw new CloneCallError(`${lost.message}. The daemon could not be asked to cancel the request either, so a clone may still start or be running; check the dashboard before running \`mctl clone\` again`, lost.kind);
          }
          throw lost;
        }
        // A job that already ended runs through the normal ending below: its result, the agent notice and the trust asked for.
        say(started.job.state === "cancelled"
          ? `The daemon did not answer the start request, and the clone of ${slug} it had started was cancelled.\n`
          : terminal(started.job)
            ? `The daemon did not answer the start request, but the clone of ${slug} had already ended; reporting its outcome.\n`
            : `The daemon did not answer the start request, but the clone of ${slug} is running; following it.\n`);
      } else {
        started = answered.value;
        if (started.joined) say(`A clone of ${slug} is already running; following it.\n`);
      }
      followed = await follow(rt, started.job, `Cloning ${slug}`, request.json, interrupts);
    } finally {
      interrupts.dispose();
    }
    const job = followed.job;

    if (followed.abandoned) return failed(1, followed.abandoned);
    // A finished clone's JSON waits for the trust it was asked for, so a refused grant is an error object and not a success.
    if (request.json && job.state !== "done") rt.stdout(`${JSON.stringify(job)}\n`);
    if (job.state === "cancelled") {
      const message = followed.interrupted ? "cancelled; the partial clone was removed" : "the clone was cancelled";
      if (!request.json) rt.stderr(`mctl clone: ${message}\n`);
      return { status: "cancelled", exitCode: 130, message };
    }
    if (job.state === "interrupted") return failedJob(rt, { code: "unknown", message: "the daemon restarted during the clone; run it again" });
    if (job.state !== "done") return failedJob(rt, job.error ?? { code: "unknown", message: `the clone ended ${job.state}` });

    say(`Cloned ${slug} to ${job.destination} and added it to the index.\n`);
    agentConfigNotice(rt, job, request.json);
    // After a second press the person has stopped waiting: no prompt opens, whatever a late poll found.
    const lines = await applyTrust(rt, request, job.destination, job.trusted, canAsk && interrupts.presses < 2);
    if (isTrustFailure(lines)) return failed(1, `cloned ${slug} to ${job.destination}, but ${trustText(lines)}`);
    if (lines.length > 0) (request.json ? rt.stderr : rt.stdout)(`${trustText(lines)}\n`);
    if (request.json) rt.stdout(`${JSON.stringify(job)}\n`);
    return { status: "cloned", exitCode: 0, message: `cloned ${slug} to ${job.destination}` };
  } catch (error) {
    if (error instanceof CloneCallError) {
      if (error.kind === "refused" && error.detail) return failed(error.detail.code === "unparseable" ? 2 : 1, describeFailure(error.detail), error.detail);
      return failed(1, error.message, { code: "unknown", message: error.message });
    }
    return failed(1, error instanceof Error ? error.message : String(error));
  }
}

function failedJob(rt: CloneRuntime, error: RepoCloneError): CloneOutcome {
  // `--json` already printed the job, which carries the error; the sentence goes to stderr either way.
  const message = describeFailure(error);
  rt.stderr(`mctl clone: ${message}\n`);
  return { status: "failed", exitCode: 1, message };
}
