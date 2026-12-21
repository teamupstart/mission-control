import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { Icon } from "./Icon.tsx";
import type { DeleteTaskWithSourceClose } from "@shared/protocol.ts";
import type {
  GithubDeleteCloseReason,
  TaskSourceCloseInspection,
  TaskSourceCloseRecovery,
  TaskSourceCloseStepState,
  TaskSourceCloseTransition,
} from "@shared/task-source.ts";
import type { Task } from "@shared/types.ts";
import { api } from "../lib/api.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

function freshOperationKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Return the saved Jira transition ID only when the live list still maps it to the same target status. */
export function matchingRecoveryJiraTransitionId(
  transitions: readonly TaskSourceCloseTransition[],
  recovery: Pick<TaskSourceCloseRecovery, "jiraTransitionId" | "closeTarget">,
): string {
  if (!recovery.jiraTransitionId) return "";
  const savedTarget = recovery.closeTarget?.trim().toLowerCase() ?? "";
  const matched = transitions.find(
    (t) =>
      t.id === recovery.jiraTransitionId &&
      (!savedTarget || (t.to || t.name).trim().toLowerCase() === savedTarget),
  );
  return matched ? matched.id : "";
}

function stepStateLabel(state: TaskSourceCloseStepState, kind: "close" | "comment"): string {
  switch (state) {
    case "done":
      return kind === "close" ? "Closed upstream" : "Posted (will not duplicate on retry)";
    case "already-closed":
      return "Already closed upstream";
    case "skipped":
      return kind === "comment" ? "No comment needed" : "Skipped";
    case "pending":
      return kind === "close" ? "Not closed yet" : "Not posted yet";
    case "failed":
      return "Failed (safe to retry)";
    case "unknown":
      return "Unknown - check upstream first";
  }
}

export interface BacklogDeleteModalViewProps {
  task: Pick<Task, "id" | "title" | "source" | "sourceClose">;
  inspection: TaskSourceCloseInspection | null;
  loadingInspection: boolean;
  inspectionError: string | null;
  recovery: TaskSourceCloseRecovery | null;
  closeUpstream: boolean;
  githubCloseReason: GithubDeleteCloseReason;
  jiraTransitionId: string;
  jiraTargetStatus: string;
  reason: string;
  busy: "local" | "close" | "dismiss" | null;
  actionError: string | null;
  onCloseUpstreamChange: (checked: boolean) => void;
  onGithubCloseReasonChange: (reason: GithubDeleteCloseReason) => void;
  onJiraTransitionIdChange: (id: string) => void;
  onJiraTargetStatusChange: (status: string) => void;
  onReasonChange: (reason: string) => void;
  onRecheck: () => void;
  onDeleteLocalOnly: () => void;
  onSubmitClose: (recoveryAction?: DeleteTaskWithSourceClose["recoveryAction"]) => void;
  onDismissRecovery: () => void;
  onClose: () => void;
}

/**
 * Pure presentation for the backlog-delete source-close confirmation and recovery modal.
 * Exported so unit render tests can exercise every state without a DOM or daemon.
 */
export function BacklogDeleteModalView({
  task,
  inspection,
  loadingInspection,
  inspectionError,
  recovery,
  closeUpstream,
  githubCloseReason,
  jiraTransitionId,
  jiraTargetStatus,
  reason,
  busy,
  actionError,
  onCloseUpstreamChange,
  onGithubCloseReasonChange,
  onJiraTransitionIdChange,
  onJiraTargetStatusChange,
  onReasonChange,
  onRecheck,
  onDeleteLocalOnly,
  onSubmitClose,
  onDismissRecovery,
  onClose,
}: BacklogDeleteModalViewProps): React.JSX.Element {
  const checkboxId = useId();
  const ghReasonId = useId();
  const jiraTransitionSelectId = useId();
  const jiraStatusInputId = useId();
  const reasonId = useId();

  const ref = task.source;
  const inRecovery = recovery !== null;
  const externalId = inspection?.externalId ?? recovery?.externalId ?? ref?.externalId ?? "source item";
  const externalUrl = inspection?.externalUrl ?? recovery?.externalUrl ?? ref?.url ?? null;
  const destinationLabel =
    inspection?.destinationLabel ?? recovery?.destinationLabel ?? externalId;
  const sourceSummary = inspection?.sourceLabel
    ? `${inspection.sourceLabel}${inspection.providerLabel && inspection.sourceLabel !== inspection.providerLabel ? ` (${inspection.providerLabel})` : ""}`
    : inspection?.reasonCode === "source_missing"
      ? "Removed task source"
      : "Task source";

  const jira = inspection?.jira;
  const github = inspection?.github;
  const trimmedReason = reason.trim();
  const isJira =
    Boolean(jira) ||
    inspection?.providerKind === "jira" ||
    recovery?.providerKind === "jira";
  const isGithub =
    Boolean(github) ||
    inspection?.providerKind === "github-issues" ||
    recovery?.providerKind === "github-issues";

  // Determine selected Jira destination label for clear consequence copy.
  const selectedJiraTransition = useMemo(() => {
    if (!jira?.transitions) return null;
    return jira.transitions.find((t) => t.id === jiraTransitionId) ?? null;
  }, [jira?.transitions, jiraTransitionId]);

  const jiraDeferred = Boolean(jira?.deferred);
  const githubDeferred = Boolean(github?.deferred);
  const jiraTargetReady = useMemo(() => {
    if (!jira) return true;
    if (jira.deferred) return false;
    if (jira.alreadyClosed) return true;
    if (jira.transitions !== null) {
      return selectedJiraTransition !== null;
    }
    return jiraTargetStatus.trim().length > 0;
  }, [jira, jiraTargetStatus, selectedJiraTransition]);

  const jiraWillAlreadyBeClosed = Boolean(jira && !jira.deferred && jira.alreadyClosed);

  const recoveryCloseAlreadyDone =
    recovery?.closeState === "done" || recovery?.closeState === "already-closed";
  const recoveryCommentAlreadyDone = recovery?.commentState === "done";
  // When upstream closure and comment are already settled (only local task removal remains),
  // expired CLI auth must not disable retrying local deletion. Jira `already-closed` still
  // re-verifies upstream status on retry, so only Jira `done` bypasses the auth gate.
  const recoveryLocalDeleteOnly =
    inRecovery &&
    recovery.status === "failed" &&
    recoveryCloseAlreadyDone &&
    (recoveryCommentAlreadyDone || recovery.commentState === "skipped") &&
    (!isJira || recovery.closeState === "done");
  const canConfirmClose =
    !busy &&
    !loadingInspection &&
    (recoveryLocalDeleteOnly ||
      (!githubDeferred &&
        Boolean(inspection?.supported) &&
        (!isJira || recoveryCloseAlreadyDone || jiraTargetReady)));
  const canConfirmSkipClose =
    !busy &&
    !loadingInspection &&
    !githubDeferred &&
    Boolean(inspection?.supported);
  // Finishing after verifying an unknown comment when closure is already confirmed needs no
  // GitHub CLI call (and no Jira call once a transition is confirmed), so expired CLI auth
  // must not block clearing the local task without re-posting.
  const canFinishVerifiedComment =
    !busy &&
    !loadingInspection &&
    recovery !== null &&
    recovery.status === "unknown" &&
    recovery.commentState === "unknown" &&
    recoveryCloseAlreadyDone &&
    (!isJira || recovery.closeState === "done" || Boolean(inspection?.supported));
  const canEditJiraTargetInRecovery =
    inRecovery && isJira && !recoveryCloseAlreadyDone && Boolean(inspection?.supported);
  const canEditReasonInRecovery =
    inRecovery &&
    !recoveryCommentAlreadyDone &&
    recovery.commentState !== "skipped" &&
    recovery.commentState !== "unknown";

  const heading = inRecovery ? "Finish or retry source close" : "Delete backlog task";

  const closeActionLabel = (): string => {
    if (busy === "close") return "Closing upstream…";
    if (isJira && jiraWillAlreadyBeClosed) return "Confirm closed & delete task";
    return isJira ? "Resolve upstream & delete task" : "Close upstream & delete task";
  };

  const retryButtonLabel = (): string => {
    if (busy === "close") return "Retrying…";
    if (!recovery) return "Retry";
    if (recovery.status === "unknown") return "Retry after checking";
    if (recoveryLocalDeleteOnly) return "Retry local delete";
    if (recoveryCloseAlreadyDone && recovery.commentState === "failed") {
      return "Retry comment & delete task";
    }
    if (recoveryCommentAlreadyDone && recovery.closeState === "failed") {
      return isJira ? "Retry transition & delete task" : "Retry close & delete task";
    }
    return isJira ? "Retry resolve & delete task" : "Retry close & delete task";
  };

  const consequenceLine = (): string => {
    if (!closeUpstream || !inspection?.supported) {
      return `Deletes "${task.title}" from your Mission Control backlog only. ${destinationLabel} stays open upstream and will not be re-imported automatically.`;
    }
    if (isGithub) {
      const stateWord = githubCloseReason === "completed" ? "completed" : "not planned";
      const commentClause = trimmedReason
        ? " and posts your reason as a comment"
        : " without posting a comment";
      return `Closes ${destinationLabel} as ${stateWord}${commentClause} (never deletes the upstream issue), then deletes "${task.title}" from your backlog. If closing upstream fails, the local task stays in your backlog.`;
    }
    if (isJira) {
      if (jiraWillAlreadyBeClosed) {
        return trimmedReason
          ? `${destinationLabel} is already in "${jira?.currentStatus}". Confirming keeps its current Jira status, posts your reason as a comment, and deletes "${task.title}" from your backlog.`
          : `${destinationLabel} is already in "${jira?.currentStatus}". Confirming deletes "${task.title}" from your backlog without changing Jira.`;
      }
      const destName =
        selectedJiraTransition
          ? selectedJiraTransition.to || selectedJiraTransition.name
          : jiraTargetStatus.trim() || "the selected status";
      if (!trimmedReason) {
        return `Moves ${destinationLabel} to "${destName}" without posting a comment (never deletes the Jira issue), then deletes "${task.title}" from your backlog. If updating Jira fails, the local task stays in your backlog.`;
      }
      if (jira?.transitions === null) {
        return `Moves ${destinationLabel} to "${destName}" and posts your reason as a comment after the move succeeds (never deletes the Jira issue), then deletes "${task.title}" from your backlog. If updating Jira fails, the local task stays in your backlog.`;
      }
      return `Moves ${destinationLabel} to "${destName}" and posts your reason as a comment (never deletes the Jira issue), then deletes "${task.title}" from your backlog. Your reason is posted first while the issue is editable; if Jira refuses the transition, the comment stays on Jira (it will not duplicate on retry) and the local task stays in your backlog.`;
    }
    return `Closes ${destinationLabel} upstream (never deletes it), then deletes "${task.title}" from your backlog.`;
  };

  return (
    <Overlay
      id={OVERLAY_IDS.backlogTaskDelete}
      onClose={onClose}
      className="modal backlog-delete-modal"
      role="dialog"
      ariaLabel={heading}
      ariaModal
      closable={busy === null}
    >
      <header className="modal-head">
        <h2>{heading}</h2>
        <Tooltip label={busy ? "Waiting for the request to finish" : "Cancel (Escape)"}>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close"
            onClick={onClose}
            disabled={busy !== null}
          >
            <Icon icon={X} size="md" />
          </button>
        </Tooltip>
      </header>

      <div className="modal-body backlog-delete-body">
        <dl className="backlog-delete-meta">
          <div>
            <dt>Local task</dt>
            <dd>{task.title}</dd>
          </div>
          <div>
            <dt>Source</dt>
            <dd>{sourceSummary}</dd>
          </div>
          <div>
            <dt>Destination</dt>
            <dd>
              {externalUrl ? (
                <Tooltip label={`Open ${destinationLabel} in a new tab`}>
                  <a
                    className="source-provenance-link"
                    href={externalUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {destinationLabel}
                  </a>
                </Tooltip>
              ) : (
                destinationLabel
              )}
            </dd>
          </div>
        </dl>

        {loadingInspection && !inRecovery && (
          <p className="field-hint" role="status">
            Checking task source capabilities…
          </p>
        )}

        {inspectionError && (
          <div className="backlog-delete-callout is-error" role="alert">
            <p>{inspectionError}</p>
            <Tooltip label="Retry inspecting the linked task source">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={onRecheck}
                disabled={busy !== null || loadingInspection}
              >
                Re-check source
              </button>
            </Tooltip>
          </div>
        )}

        {inRecovery ? (
          <div className="backlog-delete-recovery">
            <div
              className={`backlog-delete-callout ${recovery.status === "unknown" ? "is-warn" : "is-error"}`}
              role="alert"
            >
              <strong>
                {recovery.status === "unknown"
                  ? "Upstream outcome unknown - check the source item before retrying"
                  : "Upstream update did not complete - local task was kept"}
              </strong>
              <p>
                {actionError ?? recovery.lastError ?? "The upstream source could not be confirmed."}
              </p>
            </div>

            <dl className="backlog-delete-steps">
              <div>
                <dt>{isJira ? "Jira status transition" : "GitHub issue close"}</dt>
                <dd>{stepStateLabel(recovery.closeState, "close")}</dd>
              </div>
              <div>
                <dt>Reason comment</dt>
                <dd>{stepStateLabel(recovery.commentState, "comment")}</dd>
              </div>
              <div>
                <dt>Local backlog task</dt>
                <dd>Kept in backlog</dd>
              </div>
            </dl>

            {inspection &&
              !inspection.supported &&
              (!recoveryCloseAlreadyDone ||
                recovery.commentState === "failed" ||
                recovery.commentState === "unknown") && (
              <div className="backlog-delete-callout is-warn" role="status">
                <p>
                  {inspection.unsupportedReason ??
                    "The upstream source is currently unavailable."}
                </p>
                <Tooltip label="Re-check whether the linked task source is available">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={onRecheck}
                    disabled={busy !== null || loadingInspection}
                  >
                    Re-check source
                  </button>
                </Tooltip>
              </div>
            )}

            {canEditJiraTargetInRecovery && jira && (
              <div className="backlog-delete-controls">
                {jiraDeferred || loadingInspection ? (
                  <p className="field-hint" role="status">
                    Checking live Jira status and transitions…
                  </p>
                ) : (
                  <>
                    {jira.currentStatus && (
                      <p className="field-hint">
                        Current Jira status: <strong>{jira.currentStatus}</strong>
                      </p>
                    )}
                    {jira.alreadyClosed ? (
                      <p className="backlog-delete-callout is-info" role="status">
                        {jira.issueKey} is already in &ldquo;{jira.currentStatus}&rdquo;. Confirming
                        preserves its current Jira status
                        {canEditReasonInRecovery && trimmedReason
                          ? " and posts your reason as a comment."
                          : "."}
                      </p>
                    ) : jira.transitions !== null ? (
                      jira.transitions.length > 0 ? (
                        <label className="field" htmlFor={jiraTransitionSelectId}>
                          <span className="field-label">Jira transition</span>
                          <Tooltip label="Choose which Jira workflow transition to run on retry">
                            <select
                              id={jiraTransitionSelectId}
                              className="field-input"
                              value={jiraTransitionId}
                              onChange={(e) => onJiraTransitionIdChange(e.target.value)}
                              disabled={busy !== null}
                            >
                              <option value="">Select a transition…</option>
                              {jira.transitions.map((t) => (
                                <option key={t.id} value={t.id}>
                                  {t.to && t.to.toLowerCase() !== t.name.toLowerCase()
                                    ? `${t.name} (to ${t.to})`
                                    : t.name}
                                </option>
                              ))}
                            </select>
                          </Tooltip>
                        </label>
                      ) : (
                        <p className="field-hint">
                          {jira.issueKey} offers no available transitions from &ldquo;{jira.currentStatus}&rdquo;.
                        </p>
                      )
                    ) : (
                      <label className="field" htmlFor={jiraStatusInputId}>
                        <span className="field-label">Target Jira status</span>
                        <input
                          id={jiraStatusInputId}
                          className="field-input"
                          type="text"
                          placeholder="e.g. Done, Won't Do, Closed"
                          value={jiraTargetStatus}
                          onChange={(e) => onJiraTargetStatusChange(e.target.value)}
                          disabled={busy !== null}
                        />
                      </label>
                    )}
                    <Tooltip label="Refresh live Jira status and available workflow transitions">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={onRecheck}
                        disabled={busy !== null || loadingInspection}
                      >
                        Re-check transitions
                      </button>
                    </Tooltip>
                  </>
                )}
              </div>
            )}

            {canEditReasonInRecovery && (
              <label className="field" htmlFor={reasonId}>
                <span className="field-label">
                  Close reason <span className="field-hint">optional</span>
                </span>
                <textarea
                  id={reasonId}
                  className="field-input backlog-delete-reason"
                  rows={3}
                  maxLength={2000}
                  value={reason}
                  onChange={(e) => onReasonChange(e.target.value)}
                  disabled={busy !== null}
                />
              </label>
            )}

            {recovery.commentState === "unknown" && recovery.reasonText && (
              <div className="field">
                <span className="field-label">Saved close reason to verify upstream</span>
                <p className="backlog-delete-callout is-info">{recovery.reasonText}</p>
              </div>
            )}

            {recovery.status === "unknown" && (
              <p className="field-hint">
                Verify{" "}
                {externalUrl ? (
                  <Tooltip label={`Open ${externalId} upstream to check its current state`}>
                    <a className="source-provenance-link" href={externalUrl} target="_blank" rel="noreferrer">
                      {externalId}
                    </a>
                  </Tooltip>
                ) : (
                  externalId
                )}{" "}
                upstream first.{" "}
                {recovery.commentState === "unknown" ? (
                  recoveryCloseAlreadyDone ? (
                    <>
                      Check whether the saved close reason comment already landed. If it did, choose{" "}
                      <strong>Finish without re-posting</strong>; otherwise choose{" "}
                      <strong>Retry after checking</strong> or <strong>Delete local task only</strong>.
                    </>
                  ) : (
                    <>
                      Check whether the saved close reason comment already landed. If it did, choose{" "}
                      <strong>Close without re-commenting</strong>; otherwise choose{" "}
                      <strong>Retry after checking</strong> or <strong>Delete local task only</strong>.
                    </>
                  )
                ) : (
                  <>
                    If it is already closed, choose <strong>Delete local task only</strong>.
                  </>
                )}
              </p>
            )}
          </div>
        ) : (
          <>
            {inspection && !inspection.supported && (
              <div className="backlog-delete-callout is-warn" role="status">
                <strong>Upstream closure unavailable</strong>
                <p>
                  {inspection.unsupportedReason ??
                    "This task source cannot close upstream items. You can still delete the local backlog task."}
                </p>
                {(inspection.reasonCode === "upstream_error" ||
                  inspection.reasonCode === "credentials_unavailable") && (
                  <Tooltip label="Re-check whether this task source can close the item now">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={onRecheck}
                      disabled={busy !== null || loadingInspection}
                    >
                      Re-check source
                    </button>
                  </Tooltip>
                )}
              </div>
            )}

            {inspection?.supported && (
              <div className="backlog-delete-choice">
                <label className="backlog-delete-checkbox" htmlFor={checkboxId}>
                  <Tooltip label="Opt in to close or resolve the linked upstream item alongside deleting this local task">
                    <input
                      id={checkboxId}
                      type="checkbox"
                      checked={closeUpstream}
                      onChange={(e) => onCloseUpstreamChange(e.target.checked)}
                      disabled={busy !== null}
                    />
                  </Tooltip>
                  <span>
                    {isJira
                      ? `Also resolve Jira issue ${externalId}`
                      : `Also close GitHub issue ${externalId}`}
                  </span>
                </label>
                <p className="field-hint">
                  {inspection.autoWritebackResolveEnabled
                    ? "Source-wide automatic write-back settings never pre-select this option. Check it to close this item now."
                    : "Selecting this authorizes a one-time close for this task without changing source-wide automatic write-back settings."}
                </p>

                {closeUpstream && (
                  <div className="backlog-delete-controls">
                    {github && (
                      githubDeferred || loadingInspection ? (
                        <p className="field-hint" role="status">
                          Checking GitHub CLI authentication…
                        </p>
                      ) : (
                        <label className="field" htmlFor={ghReasonId}>
                          <span className="field-label">GitHub close state</span>
                          <Tooltip label="Choose whether GitHub marks the issue closed as not planned or completed">
                            <select
                              id={ghReasonId}
                              className="field-input"
                              value={githubCloseReason}
                              onChange={(e) =>
                                onGithubCloseReasonChange(e.target.value as GithubDeleteCloseReason)
                              }
                              disabled={busy !== null}
                            >
                              <option value="not-planned">Not planned</option>
                              <option value="completed">Completed</option>
                            </select>
                          </Tooltip>
                        </label>
                      )
                    )}

                    {jira && (
                      jiraDeferred || loadingInspection ? (
                        <p className="field-hint" role="status">
                          Checking live Jira status and transitions…
                        </p>
                      ) : (
                      <>
                        {jira.currentStatus && (
                          <p className="field-hint">
                            Current Jira status: <strong>{jira.currentStatus}</strong>
                          </p>
                        )}
                        {jira.alreadyClosed ? (
                          <p className="backlog-delete-callout is-info" role="status">
                            {jira.issueKey} is already in &ldquo;{jira.currentStatus}&rdquo;. Confirming
                            preserves its current Jira status
                            {trimmedReason ? " and posts your reason as a comment." : " without modifying Jira."}
                          </p>
                        ) : jira.transitions !== null ? (
                          jira.transitions.length > 0 ? (
                            <label className="field" htmlFor={jiraTransitionSelectId}>
                              <span className="field-label">Jira transition</span>
                              <Tooltip label="Choose which Jira workflow transition to apply to the issue">
                                <select
                                  id={jiraTransitionSelectId}
                                  className="field-input"
                                  value={jiraTransitionId}
                                  onChange={(e) => onJiraTransitionIdChange(e.target.value)}
                                  disabled={busy !== null}
                                >
                                  <option value="">Select a transition…</option>
                                  {jira.transitions.map((t) => (
                                    <option key={t.id} value={t.id}>
                                      {t.to && t.to.toLowerCase() !== t.name.toLowerCase()
                                        ? `${t.name} (to ${t.to})`
                                        : t.name}
                                    </option>
                                  ))}
                                </select>
                              </Tooltip>
                            </label>
                          ) : (
                            <p className="backlog-delete-callout is-warn" role="status">
                              {jira.issueKey} offers no available transitions from &ldquo;{jira.currentStatus}&rdquo; for
                              your account. Check Jira workflow or permissions, or uncheck to delete only
                              the local task.
                            </p>
                          )
                        ) : (
                          <label className="field" htmlFor={jiraStatusInputId}>
                            <span className="field-label">Target Jira status</span>
                            <input
                              id={jiraStatusInputId}
                              className="field-input"
                              type="text"
                              placeholder="e.g. Done, Won't Do, Closed"
                              value={jiraTargetStatus}
                              onChange={(e) => onJiraTargetStatusChange(e.target.value)}
                              disabled={busy !== null}
                            />
                            <span className="field-hint">
                              Jira workflows vary by project and acli does not list transitions for this issue. Enter the exact status name to move {jira.issueKey} to.
                            </span>
                          </label>
                        )}
                      </>
                      )
                    )}

                    <label className="field" htmlFor={reasonId}>
                      <span className="field-label">
                        Close reason <span className="field-hint">optional</span>
                      </span>
                      <textarea
                        id={reasonId}
                        className="field-input backlog-delete-reason"
                        rows={3}
                        maxLength={2000}
                        placeholder={
                          isJira
                            ? "Optional reason to post as a comment on Jira"
                            : "Optional reason to post as a comment on GitHub"
                        }
                        value={reason}
                        onChange={(e) => onReasonChange(e.target.value)}
                        disabled={busy !== null}
                      />
                      <span className="field-hint">
                        Leave blank to finish without posting a comment.
                      </span>
                    </label>
                  </div>
                )}
              </div>
            )}

            <p className="backlog-delete-consequence">{consequenceLine()}</p>

            {actionError && (
              <p className="dispatch-error" role="alert">
                {actionError}
              </p>
            )}
          </>
        )}
      </div>

      <footer className="modal-foot">
        {inRecovery ? (
          <>
            <Tooltip label="Dismiss this recovery notice and keep the task in your backlog">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={onDismissRecovery}
                disabled={busy !== null}
              >
                {busy === "dismiss" ? "Keeping…" : "Keep task"}
              </button>
            </Tooltip>
            <Tooltip label="Delete the local backlog task without sending another upstream request">
              <button
                type="button"
                className="btn btn-danger-ghost"
                onClick={onDeleteLocalOnly}
                disabled={busy !== null}
              >
                {busy === "local" ? "Deleting…" : "Delete local task only"}
              </button>
            </Tooltip>
            <span className="actions-spacer" />
            {recovery.status === "unknown" &&
              recovery.commentState === "unknown" &&
              recovery.closeState === "pending" && (
                <Tooltip label="Close the upstream item without re-posting the comment, then delete the local task">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => onSubmitClose("skip-comment")}
                    disabled={!canConfirmClose}
                  >
                    Close without re-commenting
                  </button>
                </Tooltip>
              )}
            {recovery.status === "unknown" &&
              recovery.commentState === "unknown" &&
              recoveryCloseAlreadyDone && (
                <Tooltip label="Confirm the comment already landed upstream and delete the local task without re-posting">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => onSubmitClose("skip-comment")}
                    disabled={!canFinishVerifiedComment}
                  >
                    Finish without re-posting
                  </button>
                </Tooltip>
              )}
            {recovery.status === "unknown" &&
              recovery.closeState === "unknown" &&
              recovery.commentState === "pending" &&
              trimmedReason.length > 0 && (
                <Tooltip label="Post your reason comment without repeating the close, then delete the local task">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => onSubmitClose("skip-close")}
                    disabled={!canConfirmSkipClose}
                  >
                    Post reason &amp; delete
                  </button>
                </Tooltip>
              )}
            <Tooltip label="Retry the remaining upstream step and delete the local task once confirmed">
              <button
                type="button"
                className="btn btn-danger"
                data-dialog-default
                onClick={() => onSubmitClose(recovery.status === "unknown" ? "retry-unknown" : "default")}
                disabled={!canConfirmClose}
              >
                {retryButtonLabel()}
              </button>
            </Tooltip>
          </>
        ) : (
          <>
            <Tooltip label="Cancel deletion and keep the task in your backlog">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={onClose}
                disabled={busy !== null}
              >
                Cancel
              </button>
            </Tooltip>
            <span className="actions-spacer" />
            {closeUpstream && inspection?.supported ? (
              <Tooltip label="Apply the selected upstream update and delete the local backlog task">
                <button
                  type="button"
                  className="btn btn-danger"
                  data-dialog-default
                  onClick={() => onSubmitClose("default")}
                  disabled={!canConfirmClose}
                >
                  {closeActionLabel()}
                </button>
              </Tooltip>
            ) : (
              <Tooltip label="Delete the task from your Mission Control backlog without changing the source">
                <button
                  type="button"
                  className="btn btn-danger"
                  data-dialog-default
                  onClick={onDeleteLocalOnly}
                  disabled={busy !== null}
                >
                  {busy === "local" ? "Deleting…" : "Delete local task"}
                </button>
              </Tooltip>
            )}
          </>
        )}
      </footer>
    </Overlay>
  );
}

/**
 * Confirmation and recovery dialog for deleting a backlog task linked to an external task source.
 * Local-only deletion is always the unchecked default and never touches the external provider.
 */
export function BacklogDeleteModal({
  task,
  onDeleted,
  onClose,
}: {
  task: Task;
  /** Called once the local task has been deleted (with or without upstream closure). */
  onDeleted: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const [inspection, setInspection] = useState<TaskSourceCloseInspection | null>(null);
  const [loadingInspection, setLoadingInspection] = useState(true);
  const [inspectionError, setInspectionError] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<TaskSourceCloseRecovery | null>(null);
  const [closeUpstream, setCloseUpstream] = useState(false);
  const [githubCloseReason, setGithubCloseReason] = useState<GithubDeleteCloseReason>("not-planned");
  const [jiraTransitionId, setJiraTransitionId] = useState("");
  const [jiraTargetStatus, setJiraTargetStatus] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<"local" | "close" | "dismiss" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const operationKeyRef = useRef<string>(freshOperationKey());
  const mountedRef = useRef(true);
  const inspectionRequestRef = useRef(0);
  const recoveryRef = useRef<TaskSourceCloseRecovery | null>(null);
  const reasonDirtyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleReasonChange = useCallback((next: string): void => {
    reasonDirtyRef.current = true;
    setReason(next);
  }, []);

  const loadInspection = useCallback(
    async (opts?: { localOnly?: boolean }): Promise<void> => {
      const requestId = ++inspectionRequestRef.current;
      setLoadingInspection(true);
      setInspectionError(null);
      const res = await api.inspectTaskSourceClose(task.id, opts);
      if (!mountedRef.current || requestId !== inspectionRequestRef.current) return;
      setLoadingInspection(false);
      if (!res.ok || !res.inspection) {
        setInspectionError(res.error ?? "Could not inspect this task's source.");
        return;
      }
      const info = res.inspection;
      setInspection(info);
      if (info.recovery) {
        const prevRev = recoveryRef.current?.checkpointRevision ?? null;
        const sameRecovery = prevRev === info.recovery.checkpointRevision;
        recoveryRef.current = info.recovery;
        setRecovery(info.recovery);
        operationKeyRef.current = info.recovery.operationKey;
        setCloseUpstream(true);
        if (!sameRecovery && prevRev !== null) {
          reasonDirtyRef.current = false;
          setReason(info.recovery.reasonText ?? "");
        } else if (!reasonDirtyRef.current && info.recovery.reasonText) {
          setReason(info.recovery.reasonText);
        }
        if (info.recovery.providerKind === "github-issues") {
          setGithubCloseReason(info.recovery.closeTarget === "completed" ? "completed" : "not-planned");
        }
        if (info.recovery.providerKind === "jira") {
          if (info.jira && !info.jira.deferred) {
            if (info.jira.alreadyClosed) {
              setJiraTransitionId("");
              setJiraTargetStatus("");
            } else if (info.jira.transitions !== null) {
              setJiraTransitionId(matchingRecoveryJiraTransitionId(info.jira.transitions, info.recovery));
              setJiraTargetStatus("");
            } else {
              setJiraTransitionId("");
              setJiraTargetStatus(info.recovery.closeTarget || "");
            }
          } else {
            if (info.recovery.jiraTransitionId) setJiraTransitionId(info.recovery.jiraTransitionId);
            if (info.recovery.closeTarget) setJiraTargetStatus(info.recovery.closeTarget);
          }
        }
        // If a local-only initial inspection uncovered pending recovery, fetch live provider
        // details immediately so recovery controls are populated.
        if (opts?.localOnly && (info.jira?.deferred || info.github?.deferred)) {
          void loadInspection({ localOnly: false });
        }
      } else {
        if (recoveryRef.current !== null) {
          // Recovery was dismissed or settled elsewhere: reset stale recovery state and return
          // confirmation to the unchecked local-only default.
          recoveryRef.current = null;
          setRecovery(null);
          operationKeyRef.current = freshOperationKey();
          setCloseUpstream(false);
          setActionError(null);
          reasonDirtyRef.current = false;
          setReason("");
        }
        if (info.jira && !info.jira.deferred) {
          if (info.jira.alreadyClosed) {
            setJiraTransitionId("");
            setJiraTargetStatus("");
          } else {
            if (info.jira.defaultTransitionId) {
              setJiraTransitionId(info.jira.defaultTransitionId);
            } else {
              setJiraTransitionId("");
            }
            setJiraTargetStatus(info.jira.transitions === null ? (info.jira.configuredTargetStatus ?? "") : "");
          }
        } else if (info.github) {
          setGithubCloseReason(info.github.defaultCloseReason);
        }
      }
    },
    [task.id],
  );

  // Defer live provider contact until the operator opts into upstream closure (or when opening
  // directly into recovery for an existing attempt), so local-only delete never touches the tracker.
  // Read `task.sourceClose` through a ref keyed on `task.id` so live SSE updates during an
  // in-flight close do not re-trigger inspection mid-submit.
  const hasRecoveryOnMountRef = useRef(Boolean(task.sourceClose));
  useEffect(() => {
    void loadInspection({ localOnly: !hasRecoveryOnMountRef.current });
  }, [loadInspection]);

  function handleCloseUpstreamChange(checked: boolean): void {
    setCloseUpstream(checked);
    if (checked && (inspection?.jira?.deferred || inspection?.github?.deferred) && !loadingInspection) {
      void loadInspection({ localOnly: false });
    }
  }

  async function deleteLocalOnly(): Promise<void> {
    if (busy) return;
    setBusy("local");
    setActionError(null);
    const r = await api.deleteTask(task.id);
    if (!mountedRef.current) return;
    setBusy(null);
    if (!r.ok) {
      setActionError(r.error ?? "could not delete the task");
      return;
    }
    onDeleted();
  }

  async function submitClose(
    recoveryAction: DeleteTaskWithSourceClose["recoveryAction"] = "default",
  ): Promise<void> {
    if (busy) return;
    setBusy("close");
    setActionError(null);
    const jira = inspection?.jira;
    const selectedTransition = jira?.transitions?.find((t) => t.id === jiraTransitionId) ?? null;
    const currentRecovery = recoveryRef.current ?? recovery;
    const commentSettled =
      currentRecovery?.commentState === "done" || currentRecovery?.commentState === "skipped";
    // When retrying an unknown comment, submit the exact saved reason the operator verified
    // upstream (even if this dialog opened with a blank draft before adopting another window's
    // unknown checkpoint). For definite refusals, keep using the editable draft.
    const submittedReason =
      recoveryAction === "retry-unknown" && currentRecovery?.commentState === "unknown"
        ? (currentRecovery.reasonText ?? "").trim()
        : reason.trim();
    const submittedGithubCloseReason: GithubDeleteCloseReason =
      recoveryAction === "retry-unknown" &&
      currentRecovery?.providerKind === "github-issues" &&
      currentRecovery.closeState === "unknown"
        ? currentRecovery.closeTarget === "completed"
          ? "completed"
          : "not-planned"
        : githubCloseReason;
    const body: DeleteTaskWithSourceClose = {
      operationKey: operationKeyRef.current,
      // Always send the trimmed reason when editable (including "") so clearing the field
      // during recovery explicitly cancels the stored reason instead of re-posting it.
      ...(commentSettled ? {} : { reason: submittedReason }),
      ...(inspection?.github ? { githubCloseReason: submittedGithubCloseReason } : {}),
      ...(jira
        ? jira.alreadyClosed
          ? { confirmAlreadyClosed: true }
          : {
              ...(selectedTransition ? { jiraTransitionId: selectedTransition.id } : {}),
              ...(selectedTransition
                ? { jiraTargetStatus: selectedTransition.to || selectedTransition.name }
                : jiraTargetStatus.trim()
                  ? { jiraTargetStatus: jiraTargetStatus.trim() }
                  : {}),
            }
        : {}),
      recoveryAction,
      ...(recoveryAction !== "default" && currentRecovery
        ? { recoveryRevision: currentRecovery.checkpointRevision }
        : {}),
    };
    const r = await api.deleteTaskWithSourceClose(task.id, body);
    if (!mountedRef.current) return;
    setBusy(null);
    if (r.ok && r.deleted) {
      onDeleted();
      return;
    }
    setActionError(r.error ?? "Could not close the upstream item.");
    if (r.recovery) {
      adoptRecovery(r.recovery);
    }
  }

  function adoptRecovery(next: TaskSourceCloseRecovery): void {
    const prevRev = recoveryRef.current?.checkpointRevision ?? null;
    const revChanged = prevRev !== null && prevRev !== next.checkpointRevision;
    recoveryRef.current = next;
    setRecovery(next);
    operationKeyRef.current = next.operationKey;
    if (revChanged || next.commentState === "unknown") {
      reasonDirtyRef.current = false;
      setReason(next.reasonText ?? "");
    }
    if (
      next.providerKind === "github-issues" &&
      (revChanged || next.closeState === "unknown")
    ) {
      setGithubCloseReason(next.closeTarget === "completed" ? "completed" : "not-planned");
    }
  }

  async function dismissRecovery(): Promise<void> {
    if (busy) return;
    setBusy("dismiss");
    setActionError(null);
    const rev = recoveryRef.current?.checkpointRevision ?? recovery?.checkpointRevision;
    const r = await api.dismissTaskSourceClose(task.id, rev);
    if (!mountedRef.current) return;
    setBusy(null);
    if (!r.ok) {
      setActionError(r.error ?? "Could not clear recovery status.");
      if (r.recovery) adoptRecovery(r.recovery);
      return;
    }
    onClose();
  }

  return (
    <BacklogDeleteModalView
      task={task}
      inspection={inspection}
      loadingInspection={loadingInspection}
      inspectionError={inspectionError}
      recovery={recovery}
      closeUpstream={closeUpstream}
      githubCloseReason={githubCloseReason}
      jiraTransitionId={jiraTransitionId}
      jiraTargetStatus={jiraTargetStatus}
      reason={reason}
      busy={busy}
      actionError={actionError}
      onCloseUpstreamChange={handleCloseUpstreamChange}
      onGithubCloseReasonChange={setGithubCloseReason}
      onJiraTransitionIdChange={setJiraTransitionId}
      onJiraTargetStatusChange={setJiraTargetStatus}
      onReasonChange={handleReasonChange}
      onRecheck={() => void loadInspection({ localOnly: false })}
      onDeleteLocalOnly={() => void deleteLocalOnly()}
      onSubmitClose={(action) => void submitClose(action)}
      onDismissRecovery={() => void dismissRecovery()}
      onClose={onClose}
    />
  );
}
