import { useCallback, useEffect, useRef, useState } from "react";
import { TRUSTED_FOLDERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { RepoCloneError, RepoCloneJob, RepoCloneLayout, RepoCloneResolution } from "@shared/repo-clone.ts";
import type { TrustedFolderView } from "@shared/trusted-folders.ts";
import { fetchTrustedFolders, resolveClone, startClone } from "./lib/api.ts";
import { trustBox, trustToSend, trustedFolderCovering, type TrustBox } from "./lib/first-run-clone.ts";
import {
  type CloneFollowUp,
  afterCloneLanded,
  doneCloneStillThere,
  repoFieldCloneReadiness,
  reopenedCloneJob,
  type RepoFieldCloneReadiness,
} from "./lib/repo-field-clone.ts";
import { RESOLVE_DEBOUNCE_MS } from "./components/FirstRunCloneCard.tsx";
import { useCloneConfig, type CloneConfigState } from "./useCloneConfig.ts";
import { fresherJob, useCloneJobs, type CloneJobs } from "./useCloneJobs.ts";
import { useFeatureFlag } from "./useFeatureFlag.ts";

type Resolved =
  | { state: "idle" }
  | { state: "loading"; reference: string; directory: string }
  | { state: "ok"; reference: string; directory: string; resolution: RepoCloneResolution }
  | { state: "error"; reference: string; directory: string; error: RepoCloneError };

export interface RepoFieldClone {
  /** The `owner/name` the field offers to clone, or null when it offers nothing. */
  reference: string | null;
  /** Whether the row is drawn: a reference to clone, or the clone it started, through its done row. */
  shown: boolean;
  config: CloneConfigState;
  jobs: CloneJobs;
  resolved: Resolved;
  /** The resolution, with the destination the row will use once the `<owner>-<name>` folder is chosen. */
  previewed: RepoCloneResolution | null;
  layout: RepoCloneLayout;
  chooseAlternative(): void;
  box: TrustBox | null;
  ticked: boolean;
  setTicked(ticked: boolean): void;
  coveredBy: string | null;
  /** The clone this field started or picked up, in whatever state it is now. */
  job: RepoCloneJob | null;
  follow(job: RepoCloneJob | null): void;
  readiness: RepoFieldCloneReadiness;
  starting: boolean;
  startError: string | null;
  /** Start the clone in front of `operation`; it is sent once the clone lands without agent configuration. */
  start(operation: CloneFollowUp | null): Promise<void>;
  /** The operation to send now that its clone has landed and the Repo value is its destination. */
  pendingSubmit: { operation: CloneFollowUp; destination: string } | null;
  consumePendingSubmit(): void;
  editingFolder: boolean;
  setEditingFolder(editing: boolean): void;
  retryResolve(): void;
}

function sameReference(job: Pick<RepoCloneJob, "owner" | "name">, reference: string | null): boolean {
  return reference !== null && `${job.owner}/${job.name}`.toLowerCase() === reference.toLowerCase();
}

/**
 * Clone from Dispatch's Repo field: resolve what the field names through `gh` once typing pauses,
 * offer the clone folder, trust and the taken-folder choices, start the clone in front of a footer
 * operation, and say when that operation may go. `onLanded` fires once for each clone this field
 * follows to done, for the form to make its destination the Repo value.
 *
 * `reference` comes from `repoFieldCloneReference`. `value` is the field's raw text, so a done row
 * stays while the field holds the destination it set, and goes as soon as the field holds anything
 * else.
 */
export function useRepoFieldClone({
  enabled,
  reference,
  value,
  onLanded,
}: {
  enabled: boolean;
  reference: string | null;
  value: string;
  onLanded: (job: RepoCloneJob) => void;
}): RepoFieldClone {
  const trustedFoldersOn = useFeatureFlag(TRUSTED_FOLDERS_FLAG_ID);
  const config = useCloneConfig(enabled && reference !== null);
  const jobs = useCloneJobs(enabled);
  const directory = config.config?.directory ?? "";
  const configReady = config.config !== null;

  const [resolved, setResolved] = useState<Resolved>({ state: "idle" });
  const [layout, setLayout] = useState<RepoCloneLayout>("name");
  const [tickedChoice, setTickedChoice] = useState<boolean | null>(null);
  const [started, setStarted] = useState<RepoCloneJob | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [intent, setIntent] = useState<{ jobId: string; operation: CloneFollowUp } | null>(null);
  const [pendingSubmit, setPendingSubmit] = useState<RepoFieldClone["pendingSubmit"]>(null);
  const [editingFolder, setEditingFolder] = useState(false);
  const [folders, setFolders] = useState<TrustedFolderView[] | null>(null);
  const [resolveAgain, setResolveAgain] = useState(0);
  const reads = useRef(0);
  const landed = useRef<string | null>(null);
  // The reference the form opened with: a clone of it found running or done is picked up again.
  const opened = useRef(reference);
  const reopenChecked = useRef(false);

  const job = fresherJob(jobs.byId(started?.id ?? null), started);
  // Every edit of the field, counted. A press belongs to the field as it was when it was made: an
  // answer that arrives after any edit, even one that has since come back to the same name, is
  // not that press's to keep, so the field cannot send an operation it was moved away from.
  const fieldEdits = useRef(0);
  const editedValue = useRef(value);
  useEffect(() => {
    if (editedValue.current === value) return;
    editedValue.current = value;
    fieldEdits.current += 1;
  }, [value]);

  // Reopen: while the field still holds what the form opened with, a clone of it that is running
  // or done is the row. A running one is picked up at once. A done one is history, so it waits for
  // this name's fresh resolution and is taken back only if that still places the repository where
  // the clone landed (`doneCloneStillThere`); otherwise the field just resolves the name. Settled
  // by that, or by the first edit.
  useEffect(() => {
    if (reopenChecked.current || started) return;
    if (reference !== opened.current) {
      reopenChecked.current = true;
      return;
    }
    const found = reopenedCloneJob(jobs.jobs, reference);
    if (!found) return;
    if (found.state !== "done") {
      reopenChecked.current = true;
      setStarted(found);
      return;
    }
    if (resolved.state === "idle" || resolved.state === "loading" || resolved.reference !== reference) return;
    reopenChecked.current = true;
    if (resolved.state === "ok" && doneCloneStillThere(found, resolved.resolution)) setStarted(found);
  }, [jobs.jobs, reference, started, resolved]);

  // A field that moves to another repository (or to a path that is not this clone's) lets go of
  // the clone it was following; the clone itself keeps going and is listed in Setup.
  useEffect(() => {
    if (!job) return;
    if (sameReference(job, reference)) return;
    if (job.state === "done" && value.trim() === job.destination) return;
    setStarted(null);
    setIntent(null);
  }, [job, reference, value]);

  // One hand-back per landed clone, however often the jobs are re-read; the operation a button
  // started it for goes ahead only when the clone carries no agent configuration (G6). Only for
  // the repository the field still names: a clone the field has moved away from is let go by the
  // effect above, and in the same commit this one must not fill the field or send its operation.
  useEffect(() => {
    if (job?.state !== "done" || landed.current === job.id || !sameReference(job, reference)) return;
    landed.current = job.id;
    onLanded(job);
    if (intent?.jobId === job.id) {
      if (afterCloneLanded(job) === "submit") setPendingSubmit({ operation: intent.operation, destination: job.destination });
      setIntent(null);
    }
  }, [job, intent, onLanded, reference]);

  // A clone that failed or was cancelled takes nothing further: its row's Retry clones again, and
  // the footer's button starts it again in front of its operation.
  useEffect(() => {
    if (job && intent?.jobId === job.id && (job.state === "failed" || job.state === "cancelled" || job.state === "interrupted")) {
      setIntent(null);
    }
  }, [job, intent]);

  // Trusted folders, for "Covered by the trusted folder X".
  useEffect(() => {
    if (!trustedFoldersOn || reference === null) return;
    let live = true;
    void fetchTrustedFolders().then((answer) => {
      if (live && answer.ok) setFolders(answer.view.folders);
    });
    return () => {
      live = false;
    };
  }, [trustedFoldersOn, reference, directory]);

  // Ask `gh` about the reference once typing pauses. Every change retires the read in flight, so
  // an answer for text no longer in the field never reappears under it.
  useEffect(() => {
    const mine = ++reads.current;
    setStartError(null);
    setLayout("name");
    setTickedChoice(null);
    if (!enabled || reference === null) {
      setResolved({ state: "idle" });
      return;
    }
    if (!configReady) return;
    setResolved({ state: "loading", reference, directory });
    const timer = setTimeout(() => {
      void resolveClone(reference, directory || undefined).then((answer) => {
        if (reads.current !== mine) return;
        setResolved(answer.ok
          ? { state: "ok", reference, directory, resolution: answer.value }
          : { state: "error", reference, directory, error: { code: answer.code ?? "unknown", message: answer.error, authorizeUrl: answer.authorizeUrl } });
      });
    }, RESOLVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [enabled, reference, directory, configReady, resolveAgain]);

  const resolution = resolved.state === "ok" && resolved.reference === reference ? resolved.resolution : null;
  const destination = resolution?.destination ?? null;
  const previewed = resolution && destination && layout === "owner-name" && destination.alternative
    ? { ...resolution, destination: { ...destination, path: destination.alternative, collision: null, alternative: null } }
    : resolution;
  const covering = trustedFolderCovering(folders, directory);
  // One repository's grants, as the plan's phase 3 rules give them for a single clone: the folder
  // box belongs to the first-run card, where the folder is being chosen.
  const box = resolution?.onDisk ? null : trustBox({ trustedFoldersOn: false, resolution, directory, covering });
  const ticked = tickedChoice ?? (box?.kind === "offer" ? box.checked : false);

  const readiness = repoFieldCloneReadiness({
    reference,
    resolving: resolved.state === "loading" || (reference !== null && resolved.state === "idle"),
    resolution,
    refused: resolved.state === "error",
    alternativeChosen: layout === "owner-name" && destination?.alternative !== null,
    job: job && sameReference(job, reference) ? job : null,
    editingFolder,
    starting,
  });

  const start = useCallback(async (operation: CloneFollowUp | null): Promise<void> => {
    if (!resolution || starting) return;
    const pressedAt = fieldEdits.current;
    setStarting(true);
    setStartError(null);
    const answer = await startClone({
      repository: `${resolution.owner}/${resolution.name}`,
      directory: directory || undefined,
      layout,
      trust: trustToSend(box, ticked),
    });
    setStarting(false);
    // The field was edited while the daemon answered, even if it is back on the same name: the
    // clone it accepted carries on (and is listed in Setup), but neither it nor the press's
    // operation is this form's any more. Pressing again starts, or joins, it afresh.
    if (fieldEdits.current !== pressedAt) {
      jobs.refresh();
      return;
    }
    if (!answer.ok) {
      setStartError(answer.error);
      return;
    }
    setStarted(answer.value.job);
    setIntent(operation ? { jobId: answer.value.job.id, operation } : null);
    jobs.refresh();
  }, [resolution, starting, directory, layout, box, ticked, jobs]);

  const follow = useCallback((next: RepoCloneJob | null) => {
    jobs.refresh();
    if (next) {
      // A retry from the row is a clone only; the operation is the footer's to start again.
      setIntent(null);
      setStarted(next);
    }
  }, [jobs]);

  const shown = enabled && (reference !== null || (job !== null && job.state === "done" && value.trim() === job.destination));

  return {
    reference,
    shown,
    config,
    jobs,
    resolved,
    previewed,
    layout,
    chooseAlternative: () => setLayout("owner-name"),
    box,
    ticked,
    setTicked: setTickedChoice,
    coveredBy: covering?.displayPath ?? null,
    job: job && (sameReference(job, reference) || (job.state === "done" && value.trim() === job.destination)) ? job : null,
    follow,
    readiness,
    starting,
    startError,
    start,
    pendingSubmit,
    consumePendingSubmit: () => setPendingSubmit(null),
    editingFolder,
    setEditingFolder: (editing) => {
      setEditingFolder(editing);
      // The folder editor lives in the form a shown job replaces: put a finished job away so it is back.
      if (editing && job && job.state !== "done") setStarted(null);
    },
    retryResolve: () => setResolveAgain((n) => n + 1),
  };
}
