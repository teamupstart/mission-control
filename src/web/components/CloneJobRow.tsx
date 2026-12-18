import { useState } from "react";
import {
  REPO_CLONE_LAYOUTS,
  type RepoCloneErrorCode,
  type RepoCloneJob,
  type RepoCloneLayout,
  type RepoCloneResolution,
} from "@shared/repo-clone.ts";
import { cancelClone, startClone } from "../lib/api.ts";
import {
  CLONE_COPY,
  LARGE_CLONE_KB,
  agentConfigLine,
  cloneErrorActions,
  cloneErrorHint,
  cloneJobStatusText,
  resolutionSummary,
} from "../lib/repo-clone-copy.ts";
import { GhSignInAction } from "./GhSignInAction.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** What a row draws: what `gh` proved before a clone, or a clone job in any state. */
export type CloneRowSubject =
  | { kind: "resolved"; resolution: RepoCloneResolution }
  | { kind: "job"; job: RepoCloneJob };

/**
 * A daemon sentence with its `backtick` spans drawn as code, so a command it names (`gh auth
 * login --web`) reads as one. Plain text otherwise.
 */
export function InlineCode({ text }: { text: string }): React.JSX.Element {
  const parts = text.split(/`([^`]+)`/);
  return <>{parts.map((part, index) => (index % 2 === 1 ? <code key={index}>{part}</code> : part))}</>;
}

/**
 * The layout a job was started with, read from where it landed: the `<owner>-<name>` folder, else
 * `<name>`. `RepoCloneJob` carries no layout, and the shared Phase 2 contract changes by the
 * operator's decision rather than here, so this relies on the daemon building the destination from
 * `directory` with exactly these two folder names (`destinationFolderName`). A third layout would
 * need a field on the job.
 */
export function layoutOfJob(job: Pick<RepoCloneJob, "owner" | "name" | "destination">): RepoCloneLayout {
  const folder = job.destination.replace(/\/+$/, "").split("/").pop() ?? "";
  return folder.toLowerCase() === `${job.owner}-${job.name}`.toLowerCase() ? REPO_CLONE_LAYOUTS[1] : REPO_CLONE_LAYOUTS[0];
}

/**
 * A job that ended at a checkout this machine already had: it landed somewhere other than a
 * folder directly inside the clone folder (an indexed checkout the daemon found by its GitHub
 * origin), so nothing was downloaded. Both paths come from the daemon, `directory` validated
 * through symlinks and the destination built from it, and are compared as strings.
 */
export function reusedCheckout(job: Pick<RepoCloneJob, "directory" | "destination">): boolean {
  const parent = job.destination.replace(/\/+$/, "").split("/").slice(0, -1).join("/");
  return parent !== job.directory.replace(/\/+$/, "");
}

const ACTIVE_STATES: readonly RepoCloneJob["state"][] = ["queued", "resolving", "cloning"];

/**
 * One clone, in every state, drawn the same wherever it appears: the first-run card, Setup's
 * Clones list and, in later phases, the Repo field and the GitHub group. It owns the actions a
 * job offers itself (Cancel, Retry, Sign in with gh, the SSO link) so no surface re-implements
 * them; what a surface owns it passes in: where Setup is, how to change the folder, and what to
 * do once the job is done.
 */
export function CloneJobRow({
  subject,
  sizeKb,
  coveredBy = null,
  onChanged,
  onOpenSetup,
  onChangeFolder,
  onDismiss,
  doneNote,
  children,
}: {
  subject: CloneRowSubject;
  /** The repository's size from `gh`, so a large clone can say the form may be closed. */
  sizeKb?: number;
  /** The trusted folder that covers the clone, when it is covered without the job granting anything. */
  coveredBy?: string | null;
  /** The job moved (cancel, retry): the caller re-reads the jobs. */
  onChanged?: (job: RepoCloneJob | null) => void;
  onOpenSetup?: (code: RepoCloneErrorCode) => void;
  onChangeFolder?: () => void;
  /** A finished row can be put away. Absent, the row has no Dismiss. */
  onDismiss?: () => void;
  /** A line a surface adds under a finished clone's trust line, such as "It is now the Repo for this dispatch." */
  doneNote?: React.ReactNode;
  /** Extra controls a surface puts beside the row's own, such as the card's Clone button. */
  children?: React.ReactNode;
}): React.JSX.Element {
  if (subject.kind === "resolved") {
    return <ResolvedRow resolution={subject.resolution}>{children}</ResolvedRow>;
  }
  return (
    <JobRow
      job={subject.job}
      sizeKb={sizeKb}
      coveredBy={coveredBy}
      onChanged={onChanged}
      onOpenSetup={onOpenSetup}
      onChangeFolder={onChangeFolder}
      onDismiss={onDismiss}
      note={doneNote}
    >
      {children}
    </JobRow>
  );
}

function ResolvedRow({ resolution, children }: { resolution: RepoCloneResolution; children?: React.ReactNode }): React.JSX.Element {
  const { destination } = resolution;
  return (
    <div className="clone-row is-resolved">
      <div className="cr-main">
        <strong className="cr-title">{resolutionSummary(resolution)}</strong>
        <span className="cr-line">
          {resolution.onDisk
            ? <>Already on this machine at <code>{resolution.onDisk.path}</code>.</>
            : <>Will be cloned to <code>{destination.path}</code>.</>}
        </span>
        {!resolution.onDisk && destination.collision === "same-repository" && (
          <span className="cr-line">{CLONE_COPY.useExisting}</span>
        )}
        {!resolution.onDisk && destination.collision === "other" && (
          <span className="cr-line is-warn">
            <code>{destination.path}</code> already holds something else, which is never overwritten.
            {destination.alternative ? <> It can go to <code>{destination.alternative}</code> instead.</> : " Choose another folder."}
          </span>
        )}
      </div>
      {children && <div className="cr-actions">{children}</div>}
    </div>
  );
}

function JobRow({
  job,
  sizeKb,
  coveredBy,
  onChanged,
  onOpenSetup,
  onChangeFolder,
  onDismiss,
  note,
  children,
}: {
  job: RepoCloneJob;
  sizeKb?: number;
  coveredBy: string | null;
  onChanged?: (job: RepoCloneJob | null) => void;
  onOpenSetup?: (code: RepoCloneErrorCode) => void;
  onChangeFolder?: () => void;
  onDismiss?: () => void;
  note?: React.ReactNode;
  children?: React.ReactNode;
}): React.JSX.Element {
  const [acting, setActing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The row's own "change the folder, then retry": for a surface that has no form of its own to
  // bring back (Setup's Clones list), so a folder failure is never left without a way forward.
  const [editingFolder, setEditingFolder] = useState(false);
  const [folderDraft, setFolderDraft] = useState("");
  // Folder trust was the person's choice for the folder they picked, not for whichever they pick
  // next, so a different folder asks again, unticked: trusting it is never done on their behalf.
  // The choice is the exact folder it was ticked for, cleared by any edit of the path, and checked
  // against the folder sent, so consent for one path can never ride along to another.
  const [trustedReplacement, setTrustedReplacement] = useState<string | null>(null);
  const [trustFolderRefused, setTrustFolderRefused] = useState(false);
  const active = ACTIVE_STATES.includes(job.state);
  const reference = `${job.owner}/${job.name}`;

  async function cancel(): Promise<void> {
    setActing(true);
    setProblem(null);
    const answer = await cancelClone(job.id);
    setActing(false);
    if (!answer.ok) setProblem(answer.error);
    else onChanged?.(answer.value.job);
  }

  /** Start this clone again, in `directory` when the person chose another, with its layout and trust kept. */
  async function retry(directory: string = job.directory, withoutTrust = false): Promise<void> {
    setActing(true);
    setProblem(null);
    const replaced = job.trust === "folder" && directory !== job.directory;
    const answer = await startClone({
      repository: reference,
      directory,
      layout: layoutOfJob(job),
      trust: withoutTrust || (replaced && trustedReplacement !== directory) ? "none" : job.trust,
    });
    setActing(false);
    if (!answer.ok) {
      setProblem(answer.error);
      // Trusted folders was switched off after the clone asked for folder trust: Retry would be
      // refused the same way forever, so the way out - the same clone, untrusted - is offered.
      setTrustFolderRefused(answer.code === "trust-folders-off");
      return;
    }
    setTrustFolderRefused(false);
    setEditingFolder(false);
    onChanged?.(answer.value.job);
  }

  return (
    <div className={`clone-row is-${job.state}`} data-clone-state={job.state}>
      <div className="cr-main">
        <strong className="cr-title">{reference}</strong>
        {job.state !== "done" && <span className="cr-line" role="status">{cloneJobStatusText(job)}</span>}
        {active && (
          // Determinate once git reports a percentage; until then the bar has no value and reads
          // as indeterminate, which is the truth: nothing has been received yet.
          <progress
            className="cr-bar"
            aria-label={`Clone progress for ${reference}`}
            {...(job.percent === null ? {} : { value: job.percent })}
            max={100}
          />
        )}
        {active && sizeKb !== undefined && sizeKb >= LARGE_CLONE_KB && (
          <span className="cr-line">{CLONE_COPY.closeWhileCloning}</span>
        )}
        {job.state === "done" && <DoneDetail job={job} coveredBy={coveredBy} note={note} />}
        {job.state === "failed" && job.error && (
          <CloneRefusal
            error={job.error}
            acting={acting}
            onRetry={() => void retry()}
            onRetryUntrusted={job.trust === "none" ? undefined : () => void retry(job.directory, true)}
            onOpenSetup={onOpenSetup}
            onChangeFolder={onChangeFolder ?? (() => {
              setFolderDraft(job.directory);
              setTrustedReplacement(null);
              setEditingFolder(true);
            })}
          />
        )}
        {job.state === "failed" && editingFolder && (
          <form
            className="cr-folder-edit"
            onSubmit={(event) => {
              event.preventDefault();
              if (folderDraft.trim() && !acting) void retry(folderDraft.trim());
            }}
          >
            <input
              className="field-input"
              type="text"
              value={folderDraft}
              aria-label={CLONE_COPY.folderInput}
              spellCheck={false}
              onChange={(event) => {
                setFolderDraft(event.target.value);
                setTrustedReplacement(null);
              }}
            />
            {job.trust === "folder" && folderDraft.trim() !== job.directory && (
              <div className="cr-folder-trust">
                <label className="frc-trust-box">
                  <Tooltip label="Trust every repository in this folder for Foreman, Workflows and GitHub Inspector. Never turns on YOLO merges">
                    <input
                      type="checkbox"
                      checked={trustedReplacement === folderDraft.trim()}
                      onChange={(event) => setTrustedReplacement(event.target.checked ? folderDraft.trim() : null)}
                    />
                  </Tooltip>
                  <span>{CLONE_COPY.trustFolderLabel(folderDraft.trim() || "this folder")}</span>
                </label>
                <span className="frc-trust-note">{CLONE_COPY.retryFolderTrustNote}</span>
              </div>
            )}
            <Tooltip label="Start this clone again in the folder typed here, keeping its repository and layout">
              <button className="btn btn-primary" type="submit" disabled={acting || !folderDraft.trim()}>
                {CLONE_COPY.retryInFolder}
              </button>
            </Tooltip>
            <Tooltip label="Close this editor without retrying">
              <button className="btn btn-ghost" type="button" onClick={() => setEditingFolder(false)}>
                {CLONE_COPY.folderCancel}
              </button>
            </Tooltip>
          </form>
        )}
        {(job.state === "cancelled" || job.state === "interrupted") && (
          <span className="cr-line">
            {job.state === "cancelled" ? "Nothing was left behind." : "Anything it had written was removed when Mission Control restarted."}
          </span>
        )}
        {problem && <span className="cr-line is-warn" role="alert">{problem}</span>}
        {problem && trustFolderRefused && job.trust !== "none" && (
          <span className="cr-fail-actions">
            <Tooltip label="Start this clone again without trusting anything; trust it from Trust when you are ready">
              <button type="button" className="btn" disabled={acting} onClick={() => void retry(job.directory, true)}>
                {CLONE_COPY.retryUntrusted}
              </button>
            </Tooltip>
          </span>
        )}
      </div>
      <div className="cr-actions">
        {children}
        {(job.state === "queued" || job.state === "resolving" || job.state === "cloning") && (
          <Tooltip label="Stop this clone and remove what it wrote">
            <button type="button" className="btn btn-ghost" disabled={acting} onClick={() => void cancel()}>
              {CLONE_COPY.cancelClone}
            </button>
          </Tooltip>
        )}
        {(job.state === "cancelled" || job.state === "interrupted") && (
          <Tooltip label="Start this clone again">
            <button type="button" className="btn" disabled={acting} onClick={() => void retry()}>
              {CLONE_COPY.retry}
            </button>
          </Tooltip>
        )}
        {onDismiss && !active && job.state !== "finishing" && (
          <Tooltip label="Put this away. It stays listed under Clones in Setup > Repositories">
            <button type="button" className="btn btn-ghost" onClick={onDismiss}>
              {CLONE_COPY.dismiss}
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}

/**
 * A refusal or a failure with its next step: the daemon's sentence, one line on what to do, and
 * the actions its code calls for. Shared by a failed job and by a refused resolve, so the same
 * problem (a signed-out gh, an SSO organization) reads and resolves the same wherever it is met.
 */
export function CloneRefusal({
  error,
  acting = false,
  onRetry,
  onRetryUntrusted,
  onOpenSetup,
  onChangeFolder,
}: {
  error: Pick<NonNullable<RepoCloneJob["error"]>, "code" | "message" | "authorizeUrl">;
  acting?: boolean;
  /** Absent, Retry is not drawn: there is nothing for this surface to start again. */
  onRetry?: () => void;
  /** Start it again without the trust it asked for; absent, the action is not drawn. */
  onRetryUntrusted?: () => void;
  onOpenSetup?: (code: RepoCloneErrorCode) => void;
  onChangeFolder?: () => void;
}): React.JSX.Element {
  const actions = cloneErrorActions(error.code);
  return (
    <>
      <span className="cr-line is-error" role="alert"><InlineCode text={error.message} /></span>
      <span className="cr-line"><InlineCode text={cloneErrorHint(error.code)} /></span>
      <span className="cr-fail-actions">
        {actions.includes("sign-in") && <GhSignInAction />}
        {actions.includes("authorize") && error.authorizeUrl && (
          <Tooltip label="Open GitHub to authorize this token for the organization, then retry">
            <a className="btn btn-primary" href={error.authorizeUrl} target="_blank" rel="noreferrer">
              {CLONE_COPY.authorize}
            </a>
          </Tooltip>
        )}
        {actions.includes("open-setup") && onOpenSetup && (
          <Tooltip label="Open the Setup row where this is repaired">
            <button type="button" className="btn" onClick={() => onOpenSetup(error.code)}>{CLONE_COPY.openSetup}</button>
          </Tooltip>
        )}
        {actions.includes("change-folder") && onChangeFolder && (
          <Tooltip label="Choose another clone folder for this repository">
            <button type="button" className="btn" onClick={onChangeFolder}>Change folder</button>
          </Tooltip>
        )}
        {actions.includes("retry-untrusted") && onRetryUntrusted && (
          <Tooltip label="Start this clone again without trusting anything; trust it from Trust when you are ready">
            <button type="button" className="btn" disabled={acting} onClick={onRetryUntrusted}>{CLONE_COPY.retryUntrusted}</button>
          </Tooltip>
        )}
        {actions.includes("retry") && onRetry && (
          <Tooltip label="Try again">
            <button type="button" className="btn" disabled={acting} onClick={onRetry}>{CLONE_COPY.retry}</button>
          </Tooltip>
        )}
      </span>
    </>
  );
}

function DoneDetail({ job, coveredBy, note }: { job: RepoCloneJob; coveredBy: string | null; note?: React.ReactNode }): React.JSX.Element {
  const trustLine = job.trusted
    ? job.trust === "none"
      // Without the covering folder's name the line says only that one covers it: the clone folder
      // is not necessarily the trusted one, since a trusted ancestor covers it too.
      ? (coveredBy ? CLONE_COPY.trustedByFolder(coveredBy) : CLONE_COPY.trustedByAFolder)
      : CLONE_COPY.trustedFor
    : job.trustError
      ? CLONE_COPY.trustFailed(job.trustError)
      : CLONE_COPY.notTrusted;
  return (
    <>
      <span className="cr-line" role="status">
        {reusedCheckout(job)
          ? <>Already on this machine at <code>{job.destination}</code>.</>
          : <>Cloned to <code>{job.destination}</code>.</>}
      </span>
      <span className={`cr-line${job.trusted ? "" : job.trustError ? " is-warn" : ""}`}>{trustLine}</span>
      {note}
      <div className="cr-config" aria-label="Agent configuration this repository carries">
        {job.agentConfig.length === 0
          ? <span className="cr-line">{CLONE_COPY.agentConfigNone}</span>
          : (
            <>
              <span className="cr-line"><strong>{CLONE_COPY.agentConfigHeading}</strong></span>
              <ul className="cr-config-list">
                {job.agentConfig.map((entry) => {
                  const line = agentConfigLine(entry);
                  return (
                    <li key={entry.path}>
                      <code>{line.label}</code>
                      {line.note ? ` ${line.note}` : ""}
                      <span className="cr-config-path"> {line.path}</span>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
      </div>
    </>
  );
}
