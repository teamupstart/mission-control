import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { TaskSourceInstance } from "@shared/task-source.ts";
import type { SourceContent, SourceContentGroup, SourceSyncReview } from "@shared/task-source-sync.ts";
import type { SourceSyncOperation, TaskSourcesState } from "../useTaskSources.ts";
import { Icon } from "./Icon.tsx";
import { Tooltip } from "./Tooltip.tsx";

function Content({ value, review }: { value: SourceContent; review: SourceSyncReview }) {
  return <>
    {review.conflicts.includes("brief") && <><strong>{value.title}</strong><pre>{value.intent}</pre></>}
    {review.conflicts.includes("priority") && <p>Priority: {value.priority ?? "none"}</p>}
    {review.conflicts.includes("labels") && <p>Labels: {value.labels.join(", ") || "none"}</p>}
    {review.conflicts.includes("kind") && <p>Kind: {value.kind}</p>}
    {review.conflicts.includes("dependencies") && <p>Blocked by: {value.blockedBy?.length
      ? value.blockedBy.map((blocker) => blocker.externalId).join(", ") : "none"}</p>}
  </>;
}

type SyncSettingProps = { src: TaskSourceInstance; onChange: (source: TaskSourceInstance) => void };

export function TaskSourceSyncSetting({ src, onChange, tabbed }: SyncSettingProps & { tabbed?: boolean }) {
  return (
    <label className={`settings-toggle${src.keepUpdated ? " is-on" : ""}${tabbed ? " ts-sync-setting" : ""}`}>
      <Tooltip label="Refresh imported details on each sweep while tasks have not started">
        <input type="checkbox" checked={src.keepUpdated === true} aria-label="Keep imported backlog tasks updated"
          onChange={(event) => onChange({ ...src, keepUpdated: event.target.checked })} />
      </Tooltip>
      <span className="settings-toggle-text">
        <span className="settings-toggle-label">Keep imported backlog tasks updated</span>
        <span className="settings-toggle-desc">On each sweep, refresh imported details for tasks that have not started.
          Local edits are preserved and conflicting updates appear {tabbed ? "in the Sync review tab" : "here"}.
          This does not change task status or write upstream.</span>
      </span>
    </label>
  );
}

export function pendingSourceReview(review: SourceSyncReview): boolean {
  return !!(review.remote || review.error);
}

function uncheckedReviews(reviews: SourceSyncReview[]): number {
  return reviews.filter((review) => review.adoption && !pendingSourceReview(review)).length;
}

function olderItemsText(unchecked: number): string {
  return `${unchecked} older ${unchecked === 1 ? "item needs" : "items need"} a sweep before adoption review.`;
}

function reviewContext(review: SourceSyncReview): string {
  if (review.adoption) return "Review this older task before enabling updates for it.";
  return review.conflicts.includes("kind") ? "Review the source’s proposed changes to this task."
    : "Local edits overlap with source changes.";
}

export function InlineTaskSourceSync({ src, state, onChange }: SyncSettingProps & { state: TaskSourcesState }) {
  const [busy, setBusy] = useState<string | null>(null);
  const reviews = (state.view?.sync ?? []).filter((review) => review.sourceId === src.id);
  const pending = reviews.filter(pendingSourceReview);
  const unchecked = uncheckedReviews(reviews);
  async function resolve(review: SourceSyncReview, choice: "source" | "local") {
    setBusy(review.taskId);
    try { await state.resolveSync(src.id, review.taskId, review.version, choice); }
    finally { setBusy(null); }
  }
  return <section className="ts-sync" aria-label="Imported task updates">
    <TaskSourceSyncSetting src={src} onChange={onChange} />
    {src.keepUpdated && <p className="settings-hint">{reviews.length} linked backlog {reviews.length === 1 ? "item" : "items"}.
      {unchecked > 0 && ` ${olderItemsText(unchecked)}`}</p>}
    {pending.map((review) => <article key={review.taskId} className="ts-sync-review" aria-label={`Source update for ${review.externalId}`}>
      <h4>{review.title}</h4>
      <p className="settings-hint">{review.externalId}{review.checkedAt ? ` · Checked ${new Date(review.checkedAt).toLocaleString()}` : ""}</p>
      {review.error && <p className="settings-error">{review.error}</p>}
      {review.remote && <>
        <p>{reviewContext(review)}</p>
        <div className="ts-sync-comparison">
          <div><h5>Local task</h5><Content value={review.local} review={review} /></div>
          <div><h5>Source item</h5><Content value={review.remote} review={review} /></div>
        </div>
        <div className="ts-sync-actions">
          <Tooltip label="Apply the source values shown here and accept this source revision">
            <button className="btn" disabled={!src.keepUpdated || !!review.error || busy !== null}
              onClick={() => void resolve(review, "source")}>Use source</button>
          </Tooltip>
          <Tooltip label="Keep local values and accept this source revision">
            <button className="btn" disabled={!src.keepUpdated || !!review.error || busy !== null}
              onClick={() => void resolve(review, "local")}>Keep local</button>
          </Tooltip>
        </div>
      </>}
    </article>)}
  </section>;
}

const conflictLabels: Record<SourceContentGroup, string> = {
  brief: "Task brief",
  priority: "Priority",
  labels: "Labels",
  kind: "Task kind",
  dependencies: "Dependencies",
};

function ReviewRow({ review, checked, disabled, select }: {
  review: SourceSyncReview;
  checked: boolean;
  disabled: boolean;
  select: (checked: boolean) => void;
}) {
  const caption = (
    <span className="ts-directory-main">
      <strong>{review.title}</strong>
      <span>{[review.externalId, review.adoption && "Older task", review.error && "Refresh error",
        ...review.conflicts.map((group) => conflictLabels[group])].filter(Boolean).join(" · ")}</span>
    </span>
  );
  return (
    <article className={`ts-review-row${checked ? " is-selected" : ""}`} aria-label={`Source update for ${review.externalId}`}>
      <Tooltip label={disabled ? "This review is unavailable for selection" : "Select this review for bulk resolution"}>
        <input type="checkbox" aria-label={`Select ${review.title}`} checked={checked} disabled={disabled}
          onChange={(event) => select(event.target.checked)} />
      </Tooltip>
      <div className="ts-review-content">
        {review.remote ? (
          <details>
            <Tooltip label="Show or hide the local and source values">
              <summary className="ts-review-summary">{caption}<Icon icon={ChevronRight} className="ts-review-chevron" /></summary>
            </Tooltip>
            <p className="settings-hint ts-review-context">{reviewContext(review)}
              {review.checkedAt !== null && ` Checked ${new Date(review.checkedAt).toLocaleString()}.`}</p>
            <div className="ts-sync-comparison ts-review-comparison">
              <div><h4 className="settings-group-label">Local task</h4><Content value={review.local} review={review} /></div>
              <div><h4 className="settings-group-label">Source item</h4><Content value={review.remote} review={review} /></div>
            </div>
          </details>
        ) : <div className="ts-review-summary">{caption}</div>}
        {review.error && <p className="settings-error ts-review-error">{review.error}</p>}
      </div>
    </article>
  );
}

export function TaskSourceSync({ src, sourceName, reviews, operation, resolveReviews }: {
  src: TaskSourceInstance;
  sourceName: string;
  reviews: SourceSyncReview[];
  operation: SourceSyncOperation | undefined;
  resolveReviews: TaskSourcesState["resolveSyncReviews"];
}) {
  const [selected, setSelected] = useState(new Map<string, string>());
  const canSelect = (review: SourceSyncReview) => src.keepUpdated && review.remote !== null && !review.error;
  const hasSelectedVersion = (review: SourceSyncReview) => selected.get(review.taskId) === review.version;
  const pending = reviews.filter(pendingSourceReview);
  const selectable = pending.filter(canSelect);
  const targets = selectable.filter(hasSelectedVersion);
  if (targets.length !== selected.size) {
    setSelected(new Map(targets.map(({ taskId, version }) => [taskId, version])));
  }
  const allSelected = selectable.length > 0 && targets.length === selectable.length;
  const unchecked = uncheckedReviews(reviews);
  const errors = pending.filter((review) => review.error).length;
  const progress = operation?.status === "running" ? operation : undefined;
  const result = operation?.status === "finished" ? operation : undefined;
  const busy = progress !== undefined || result?.waitingForQueue === true;

  function selectOne(review: SourceSyncReview, checked: boolean) {
    setSelected((previous) => {
      const next = new Map(previous);
      if (checked) next.set(review.taskId, review.version);
      else next.delete(review.taskId);
      return next;
    });
  }

  async function resolve(choice: "source" | "local") {
    await resolveReviews(src.id, targets, choice);
    setSelected(new Map());
  }

  return (
    <section className="ts-card ts-editor ts-review-panel" aria-label="Linked backlog updates">
      <div className="settings-section-head"><h3>Sync review</h3></div>
      <p className="settings-hint ts-review-meta">
        {sourceName} · {reviews.length} linked backlog {reviews.length === 1 ? "item" : "items"}
        {pending.length > 0 && ` · ${pending.length} ${pending.length === 1 ? "needs" : "need"} attention`}
      </p>
      {!src.keepUpdated && <p className="settings-hint ts-review-note">Turn on Keep imported backlog tasks updated in Configuration to resolve reviews.</p>}
      {unchecked > 0 && <p className="settings-hint ts-review-note">{olderItemsText(unchecked)}</p>}
      <p className="settings-hint ts-review-progress" role="status">
        {progress && `Resolving reviews… ${progress.attempted} of ${progress.total} processed.`}
        {result && `Resolved ${result.resolved} of ${result.total} selected ${result.total === 1 ? "review" : "reviews"}.`}
        {result?.waitingForQueue && " Waiting for the review queue to refresh."}
      </p>
      {!!result?.errors.length && <ul className="settings-error ts-review-failures" role="alert">
        {result.errors.map((error, index) => <li key={index}>{error}</li>)}
      </ul>}
      {pending.length === 0 ? (
        <p className="settings-hint ts-review-note">No sync reviews waiting.</p>
      ) : (
        <>
          <p className="settings-hint ts-review-note">
            <strong>Use source</strong> applies the source values shown for the selected items.{" "}
            <strong>Keep local</strong> keeps your edits and acknowledges the source revision. Both choices affect the local backlog only.
          </p>
          <div className="ts-review-queue">
            <div className="ts-review-toolbar">
              <Tooltip label="Select or clear all eligible reviews">
                <label className="ts-review-select-all">
                  <input type="checkbox" checked={allSelected} disabled={busy || selectable.length === 0}
                    ref={(input) => { if (input) input.indeterminate = !allSelected && targets.length > 0; }}
                    onChange={(event) => setSelected(event.target.checked
                      ? new Map(selectable.map((review) => [review.taskId, review.version])) : new Map())} />
                  Select all
                </label>
              </Tooltip>
              <span aria-live="polite">{targets.length} of {selectable.length} selected{errors > 0 && ` · ${errors} refresh ${errors === 1 ? "error" : "errors"}`}</span>
              <div className="ts-review-actions" role="group" aria-label="Resolve selected reviews">
                <Tooltip label="Keep local values and acknowledge the selected source revisions">
                  <button type="button" className="btn" disabled={busy || targets.length === 0} onClick={() => void resolve("local")}>Keep local</button>
                </Tooltip>
                <Tooltip label="Apply the source values to the selected backlog items">
                  <button type="button" className="btn" disabled={busy || targets.length === 0} onClick={() => void resolve("source")}>Use source</button>
                </Tooltip>
              </div>
            </div>
            <div className="ts-review-list" role="region" aria-label="Pending sync reviews" tabIndex={0} aria-busy={busy}>
              {pending.map((review) => {
                const eligible = canSelect(review);
                return <ReviewRow key={review.taskId} review={review} checked={eligible && hasSelectedVersion(review)}
                  disabled={busy || !eligible} select={(checked) => selectOne(review, checked)} />;
              })}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
