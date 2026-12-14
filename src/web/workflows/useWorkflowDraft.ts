import type { WorkflowJudgeRepairPolicy } from "@shared/workflow.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  WorkflowDefinition,
  WorkflowDetail,
  WorkflowSummary,
  WorkflowVersion,
  WorkflowVersionMetadata,
} from "@shared/workflow.ts";
import { WorkflowApiError, workflowRequest } from "./workflowApi.ts";
import { discardUnreadablePublish, reservePublish, settlePublish, usePendingPublish } from "./workflowPublishIntent.ts";

interface WorkflowWriteResponse {
  workflow: WorkflowDefinition;
  summary: WorkflowSummary;
}

interface WorkflowPublishResponse extends WorkflowWriteResponse {
  version: WorkflowVersion;
  idempotent: boolean;
}

type WorkflowEditableSnapshot = Pick<
  WorkflowDefinition,
  "name" | "description" | "draft" | "completionPolicy" | "bindingDefaults"
>;

export function workflowEditableSnapshot(
  workflow: WorkflowDefinition,
): WorkflowEditableSnapshot {
  return {
    name: workflow.name,
    description: workflow.description,
    draft: workflow.draft,
    completionPolicy: workflow.completionPolicy,
    bindingDefaults: workflow.bindingDefaults,
  };
}

export function restoreWorkflowEditableSnapshot(
  current: WorkflowDefinition,
  snapshot: WorkflowEditableSnapshot,
): WorkflowDefinition {
  return { ...current, ...snapshot };
}

export function editableFingerprint(workflow: WorkflowDefinition): string {
  return JSON.stringify(workflowEditableSnapshot(workflow));
}

export function reconcileWorkflowSave(
  current: WorkflowDefinition,
  submittedFingerprint: string,
  stored: WorkflowDefinition,
): WorkflowDefinition {
  return editableFingerprint(current) === submittedFingerprint
    ? stored
    : {
        ...current,
        draftRevision: stored.draftRevision,
        currentVersionId: stored.currentVersionId,
        archivedAt: stored.archivedAt,
        updatedAt: stored.updatedAt,
      };
}

export function workflowPublishMetadataChanged(
  before: WorkflowDefinition,
  after: WorkflowDefinition,
): boolean {
  return before.currentVersionId !== after.currentVersionId;
}

export function workflowDraftLoading(input: {
  workflowId: string | null;
  workflow: WorkflowDefinition | null;
  error: string | null;
  loading: boolean;
}): boolean {
  return input.loading || Boolean(input.workflowId && !input.workflow && !input.error);
}

export function workflowPublishBlocked(input: {
  dirty: boolean;
  saving: boolean;
  conflicted: boolean;
  valid: boolean;
  alreadyPublished: boolean;
  archived: boolean;
  /** A built-in ARRIVES published, and the daemon owns its versions. There is nothing to mint. */
  builtin: boolean;
}): boolean {
  return input.dirty || input.saving || input.conflicted || !input.valid
    || input.alreadyPublished || input.archived || input.builtin;
}

/**
 * Archive's own guard, a pure sibling of `workflowPublishBlocked` for the same reason: the
 * toolbar only exists once a draft has loaded, so a predicate is the only part of "Archive is
 * off for a built-in" a test can reach without driving a browser.
 */
export function workflowArchiveBlocked(input: {
  transitioning: boolean;
  archived: boolean;
  /** A built-in is not the operator's to retire. Duplicate produces a copy that is. */
  builtin: boolean;
}): boolean {
  return input.transitioning || input.archived || input.builtin;
}

export type WorkflowSummaryAction = "ignore" | "reload" | "conflict";

export function workflowSummaryAction(input: {
  local: WorkflowDefinition;
  summary: WorkflowSummary;
  dirty: boolean;
  saving: boolean;
}): WorkflowSummaryAction {
  const { local, summary, dirty, saving } = input;
  if (summary.id !== local.id || saving || summary.draftRevision < local.draftRevision) return "ignore";
  if (summary.draftRevision > local.draftRevision) return dirty ? "conflict" : "reload";
  const metadataChanged = summary.currentVersionId !== local.currentVersionId
    || summary.archivedAt !== local.archivedAt
    || summary.updatedAt > local.updatedAt;
  return metadataChanged && !dirty ? "reload" : "ignore";
}

export function workflowSavePreflight(
  workflow: WorkflowDefinition | null,
  conflict: WorkflowSummary | null,
  savedFingerprint: string | null,
): "blocked" | "clean" | "save" {
  if (conflict) return "blocked";
  // A built-in has nothing to save: the daemon refuses the write. Answering "clean" here
  // rather than relying on every editing surface having been passed `readOnly` makes "a
  // built-in never PATCHes" true of the state machine itself, so one missed prop is a control
  // that does nothing rather than a read-only workflow raising a save error banner.
  if (!workflow || workflow.builtin || editableFingerprint(workflow) === savedFingerprint) {
    return "clean";
  }
  return "save";
}

export interface WorkflowDraftState {
  workflow: WorkflowDefinition | null;
  versions: WorkflowVersionMetadata[];
  dirty: boolean;
  saving: boolean;
  loading: boolean;
  conflict: WorkflowSummary | null;
  error: string | null;
  current: () => WorkflowDefinition | null;
  update: (patch: Partial<Pick<WorkflowDefinition, "name" | "description" | "draft" | "completionPolicy" | "bindingDefaults">>) => void;
  saveNow: () => Promise<boolean>;
  reload: () => Promise<void>;
  publish: () => Promise<WorkflowVersion | null>;
  publishRetryRevision: number | null;
  discardUnreadablePublish: (() => Promise<void>) | null;
  duplicate: (name: string) => Promise<WorkflowSummary | null>;
  /** Save built-in repair settings. Null restores the shipped value. */
  saveRoundLimit: (maxRepairRounds: number | null, judgeRepairPolicy?: WorkflowJudgeRepairPolicy | null) => Promise<boolean>;
  /** A round-limit save or reset is in flight. Held here, not in the field, so a view switch keeps it. */
  savingRoundLimit: boolean;
  /** A saved round limit landed but the version list it changed could not be refetched. */
  versionsStale: boolean;
  clearConflict: () => void;
  clearError: () => void;
  showError: (message: string) => void;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
}

/** What the editor says when a round limit saved but the version list it changed did not refetch. */
export const VERSIONS_STALE_MESSAGE = "Repair rounds saved, but the version history could not be refreshed.";

/** One-workflow CAS autosave state machine. No second save starts while one is in flight. */
export function useWorkflowDraft(
  workflowId: string | null,
  streamedSummary: WorkflowSummary | null,
  onDirtyChange: (dirty: boolean) => void,
  autosavePaused = false,
): WorkflowDraftState {
  const [workflow, setWorkflow] = useState<WorkflowDefinition | null>(null);
  const [versions, setVersions] = useState<WorkflowVersionMetadata[]>([]);
  const [savedFingerprint, setSavedFingerprint] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [conflict, setConflict] = useState<WorkflowSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingRoundLimit, setSavingRoundLimit] = useState(false);
  const [versionsStale, setVersionsStale] = useState(false);
  const roundLimitInFlight = useRef(false);
  const workflowIdRef = useRef(workflowId);
  const loadGeneration = useRef(0);
  workflowIdRef.current = workflowId;
  const currentWorkflow = workflow?.id === workflowId ? workflow : null;
  const currentConflict = conflict?.id === workflowId ? conflict : null;
  const workflowRef = useRef(currentWorkflow);
  const savedFingerprintRef = useRef(savedFingerprint);
  const conflictRef = useRef(currentConflict);
  const versionRefreshRef = useRef<string | null>(null);
  const { raw: pendingPublish, revision: publishRetryRevision } = usePendingPublish(workflowId);
  const inFlight = useRef<Promise<boolean> | null>(null);
  // History contains editable fields only. The CAS revision is server metadata and must
  // stay current after autosave, otherwise the first Undo after a successful save would
  // submit the obsolete revision and manufacture a conflict.
  const history = useRef<WorkflowEditableSnapshot[]>([]);
  const future = useRef<WorkflowEditableSnapshot[]>([]);
  // The refs are the stacks; this mirrors their depth into state so the returned object
  // re-derives canUndo/canRedo on every push, pop or clear.
  const [historyDepth, setHistoryDepth] = useState({ undo: 0, redo: 0 });
  const syncHistoryDepth = useCallback((): void => {
    setHistoryDepth({ undo: history.current.length, redo: future.current.length });
  }, []);
  workflowRef.current = currentWorkflow;
  savedFingerprintRef.current = savedFingerprint;
  conflictRef.current = currentConflict;

  const fingerprint = currentWorkflow ? editableFingerprint(currentWorkflow) : null;
  const dirty = fingerprint !== null && savedFingerprint !== null && fingerprint !== savedFingerprint;
  useEffect(() => onDirtyChange(dirty || saving), [dirty, onDirtyChange, saving]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const refreshVersions = useCallback(async (requestedId: string): Promise<void> => {
    const next = await workflowRequest<WorkflowVersionMetadata[]>(`/api/workflows/${requestedId}/versions`);
    if (workflowIdRef.current === requestedId) setVersions(next);
  }, []);

  const reload = useCallback(async (afterPublish = false): Promise<void> => {
    const requestedId = workflowId;
    const generation = ++loadGeneration.current;
    if (!requestedId) {
      setWorkflow(null);
      workflowRef.current = null;
      setVersions([]);
      setVersionsStale(false);
      setSavedFingerprint(null);
      savedFingerprintRef.current = null;
      setConflict(null);
      conflictRef.current = null;
      versionRefreshRef.current = null;
      setError(null);
      setLoading(false);
      return;
    }
    if (!afterPublish) {
      setLoading(true);
      setError(null);
      history.current = [];
      future.current = [];
      syncHistoryDepth();
    }
    try {
      const detail = await workflowRequest<WorkflowDetail>(`/api/workflows/${requestedId}`);
      if (loadGeneration.current !== generation || workflowIdRef.current !== requestedId) return;
      setVersions(detail.versions);
      setVersionsStale(false);
      // A publish receipt identifies an immutable version. Only a fresh read owns the
      // current pointer, and an edit started during that read still belongs to the editor.
      const local = workflowRef.current;
      if (afterPublish && local && (conflictRef.current || inFlight.current ||
        editableFingerprint(local) !== savedFingerprintRef.current || local.draftRevision > detail.workflow.draftRevision)) return;
      setWorkflow(detail.workflow);
      workflowRef.current = detail.workflow;
      const loadedFingerprint = editableFingerprint(detail.workflow);
      setSavedFingerprint(loadedFingerprint);
      savedFingerprintRef.current = loadedFingerprint;
      setConflict(null);
      conflictRef.current = null;
      versionRefreshRef.current = null;
    } catch (caught) {
      if (loadGeneration.current !== generation || workflowIdRef.current !== requestedId) return;
      setError(afterPublish ? "Version published, but the workflow could not be refreshed."
        : caught instanceof Error ? caught.message : "Could not load workflow");
    } finally {
      if (loadGeneration.current === generation && workflowIdRef.current === requestedId) setLoading(false);
    }
  }, [syncHistoryDepth, workflowId]);

  useEffect(() => { void reload(); }, [reload]);

  useEffect(() => {
    const local = workflowRef.current;
    if (!streamedSummary || !local) return;
    const action = workflowSummaryAction({ local, summary: streamedSummary, dirty, saving: saving || savingRoundLimit });
    if (action === "conflict") {
      conflictRef.current = streamedSummary;
      setConflict(streamedSummary);
    }
    if (action === "reload") void reload();
  }, [dirty, reload, saving, savingRoundLimit, streamedSummary]);

  const update = useCallback((patch: Partial<Pick<WorkflowDefinition, "name" | "description" | "draft" | "completionPolicy" | "bindingDefaults">>): void => {
    const current = workflowRef.current;
    if (!current) return;
    const next = { ...current, ...patch };
    if (editableFingerprint(current) === editableFingerprint(next)) return;
    history.current = [...history.current.slice(-49), workflowEditableSnapshot(current)];
    future.current = [];
    workflowRef.current = next;
    setWorkflow(next);
    syncHistoryDepth();
  }, [syncHistoryDepth]);

  const restoreHistory = useCallback((direction: "undo" | "redo"): void => {
    const current = workflowRef.current;
    if (!current) return;
    const source = direction === "undo" ? history : future;
    const target = direction === "undo" ? future : history;
    const next = source.current.at(-1);
    if (!next) return;
    source.current = source.current.slice(0, -1);
    target.current = [...target.current.slice(-49), workflowEditableSnapshot(current)];
    const restored = restoreWorkflowEditableSnapshot(current, next);
    workflowRef.current = restored;
    setWorkflow(restored);
    syncHistoryDepth();
  }, [syncHistoryDepth]);

  const saveNow = useCallback(async (): Promise<boolean> => {
    if (inFlight.current) return inFlight.current;
    const preflight = workflowSavePreflight(
      workflowRef.current,
      conflictRef.current,
      savedFingerprintRef.current,
    );
    if (preflight === "blocked") {
      setError("Reload or duplicate your changes before continuing");
      return false;
    }
    if (preflight === "clean" && versionRefreshRef.current !== workflowRef.current?.id) return true;
    const request = (async (): Promise<boolean> => {
      setSaving(true);
      setError(null);
      try {
        while (true) {
          const submitted = workflowRef.current;
          const next = workflowSavePreflight(
            submitted,
            conflictRef.current,
            savedFingerprintRef.current,
          );
          if (next === "blocked") return false;
          if (submitted && versionRefreshRef.current === submitted.id) {
            await refreshVersions(submitted.id);
            versionRefreshRef.current = null;
          }
          if (next === "clean") return true;
          if (!submitted) return true;
          const submittedFingerprint = editableFingerprint(submitted);
          const response = await workflowRequest<WorkflowWriteResponse>(`/api/workflows/${submitted.id}`, {
            method: "PATCH",
            body: JSON.stringify({
              expectedDraftRevision: submitted.draftRevision,
              name: submitted.name,
              description: submitted.description,
              draft: submitted.draft,
              completionPolicy: submitted.completionPolicy,
              bindingDefaults: submitted.bindingDefaults,
            }),
          });
          const refreshHistory = workflowPublishMetadataChanged(submitted, response.workflow);
          if (workflowIdRef.current === submitted.id) {
            setSavedFingerprint(submittedFingerprint);
            savedFingerprintRef.current = submittedFingerprint;
          }
          if (workflowRef.current?.id === submitted.id) {
            workflowRef.current = reconcileWorkflowSave(workflowRef.current, submittedFingerprint, response.workflow);
          }
          setWorkflow((current) => {
            if (!current || current.id !== submitted.id) return current;
            const reconciled = reconcileWorkflowSave(current, submittedFingerprint, response.workflow);
            if (workflowIdRef.current === submitted.id) workflowRef.current = reconciled;
            return reconciled;
          });
          conflictRef.current = null;
          setConflict(null);
          if (refreshHistory) {
            versionRefreshRef.current = submitted.id;
            await refreshVersions(submitted.id);
            versionRefreshRef.current = null;
          }
        }
      } catch (caught) {
        if (caught instanceof WorkflowApiError && caught.status === 409) {
          const current = caught.body?.current as WorkflowSummary | undefined;
          const nextConflict = current ?? streamedSummary ?? null;
          conflictRef.current = nextConflict;
          setConflict(nextConflict);
        }
        setError(caught instanceof Error ? caught.message : "Could not save workflow");
        return false;
      } finally {
        setSaving(false);
        inFlight.current = null;
      }
    })();
    inFlight.current = request;
    return request;
  }, [refreshVersions, streamedSummary]);

  useEffect(() => {
    if (autosavePaused || !dirty || saving || currentConflict) return;
    const timer = window.setTimeout(() => void saveNow(), 500);
    return () => window.clearTimeout(timer);
  }, [autosavePaused, currentConflict, dirty, saveNow, saving]);

  const publish = useCallback(async (): Promise<WorkflowVersion | null> => {
    const current = workflowRef.current;
    if (!current || dirty || saving || currentConflict) return null;
    setError(null);
    try {
      const intent = await reservePublish(current.id, current.draftRevision, pendingPublish);
      const response = await workflowRequest<WorkflowPublishResponse>(`/api/workflows/${current.id}/publish`, {
        method: "POST",
        body: JSON.stringify(intent),
      }).catch(async (caught: unknown) => {
        if (caught instanceof WorkflowApiError && caught.status < 500 && caught.status !== 408) {
          await settlePublish(current.id, intent.requestId);
        }
        throw caught;
      });
      if (!response?.version) throw new Error("Could not confirm the published version");
      await settlePublish(current.id, intent.requestId);
      if (workflowIdRef.current !== current.id) return response.version;
      await reload(true);
      return response.version;
    } catch (caught) {
      if (workflowIdRef.current === current.id) setError(caught instanceof Error ? caught.message : "Could not publish workflow");
      return null;
    }
  }, [currentConflict, dirty, pendingPublish, reload, saving]);

  const duplicate = useCallback(async (name: string): Promise<WorkflowSummary | null> => {
    const current = workflowRef.current;
    if (!current) return null;
    try {
      const response = await workflowRequest<WorkflowWriteResponse>("/api/workflows", {
        method: "POST",
        body: JSON.stringify({
          name,
          description: current.description,
          draft: current.draft,
          completionPolicy: current.completionPolicy,
          // Carried explicitly, because the create schema's default is `auto` and Duplicate
          // means "a copy of this one". Omitting it would silently turn a duplicate of a
          // `manual` workflow - every shipped built-in before version 7 - into one that
          // resubmits its own repair rounds.
          resumptionPolicy: current.resumptionPolicy,
          // Phase 1 duplicates always remain advisory and cannot publish enforcement.
          evidenceReadinessPolicy: "off",
          bindingDefaults: current.bindingDefaults,
        }),
      });
      return response.summary;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not duplicate workflow");
      return null;
    }
  }, []);

  const saveRoundLimit = useCallback(async (maxRepairRounds: number | null,
    judgeRepairPolicy?: WorkflowJudgeRepairPolicy | null): Promise<boolean> => {
    const current = workflowRef.current;
    // Not the draft autosave: a built-in has no draft to save, and this writes nothing else.
    if (!current?.builtin) return false;
    // One request at a time, whichever rail or button asked. The Pipeline and Graph rails each
    // mount their own field, so a guard held in the field would be lost on a view switch and
    // let a Reset race a Save, applying whichever response landed last.
    if (roundLimitInFlight.current) return false;
    roundLimitInFlight.current = true;
    setSavingRoundLimit(true);
    setError(null);
    try {
      const response = await workflowRequest<WorkflowWriteResponse>(`/api/workflows/${current.id}/round-limit`, {
        method: "PUT",
        body: JSON.stringify({ maxRepairRounds, judgeRepairPolicy }),
      });
      if (workflowIdRef.current !== current.id) return true;
      workflowRef.current = response.workflow;
      setWorkflow(response.workflow);
      const storedFingerprint = editableFingerprint(response.workflow);
      setSavedFingerprint(storedFingerprint);
      savedFingerprintRef.current = storedFingerprint;
      // Every version of the built-in now offers the new budget to a binding. The PUT has
      // already landed, so a failed refresh is not a failed save: it is stale history, said
      // as such, with Retry reloading the detail that carries the versions.
      try {
        await refreshVersions(current.id);
        // A refresh that lands clears what an earlier failed one left behind.
        if (workflowIdRef.current === current.id) {
          setVersionsStale(false);
          setError((message) => (message === VERSIONS_STALE_MESSAGE ? null : message));
        }
      } catch {
        if (workflowIdRef.current === current.id) {
          setVersionsStale(true);
          setError(VERSIONS_STALE_MESSAGE);
        }
      }
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save repair settings");
      return false;
    } finally {
      roundLimitInFlight.current = false;
      setSavingRoundLimit(false);
    }
  }, [refreshVersions]);

  return useMemo(() => ({
    workflow: currentWorkflow,
    versions,
    dirty,
    saving,
    loading: workflowDraftLoading({
      workflowId,
      workflow: currentWorkflow,
      error,
      loading,
    }),
    conflict: currentConflict,
    error,
    current: () => workflowRef.current,
    update,
    saveNow,
    reload,
    publish,
    publishRetryRevision,
    discardUnreadablePublish: workflowId && pendingPublish !== null && publishRetryRevision === null
      ? () => discardUnreadablePublish(workflowId, pendingPublish)
      : null,
    duplicate,
    saveRoundLimit,
    savingRoundLimit,
    versionsStale,
    clearConflict: () => {
      conflictRef.current = null;
      setConflict(null);
    },
    clearError: () => setError(null),
    showError: setError,
    canUndo: historyDepth.undo > 0,
    canRedo: historyDepth.redo > 0,
    undo: () => restoreHistory("undo"),
    redo: () => restoreHistory("redo"),
  }), [currentConflict, currentWorkflow, dirty, duplicate, error, historyDepth, loading, pendingPublish, publish, publishRetryRevision, reload, restoreHistory, saveNow, saveRoundLimit, saving, savingRoundLimit, update, versions, versionsStale, workflowId]);
}
