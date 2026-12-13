import { useSettingsConfigRevision } from "./lib/settings-config-refresh.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SkillsConfigPatch } from "@shared/skills-config.ts";
import type { PullRequestWritingUpdate } from "@shared/pull-request-writing-source.ts";
import type { SkillsView } from "@shared/types.ts";
import { api, fetchSkills, readPullRequestWritingSettings, savePullRequestWritingSettings } from "./lib/api.ts";

// The skills catalog + what's switched on, for the settings panel. Polled rather
// than streamed for the reason useForeman.ts gives about its own config: this is
// coarse, low-frequency dashboard chrome, not worth another SSE channel. The poll
// also keeps `pending` moving as sessions catch up, which is the one part of the
// view that changes without anyone touching the panel.

const POLL_MS = 4000;

/**
 * Frame a rejection as one short sentence. The daemon answers a bad patch with zod's
 * raw multi-line JSON dump, and a reconcile refusal with a joined list of problems -
 * neither of which is prose. Flatten and clamp rather than trusting it to render.
 */
function whyItFailed(error: string | undefined): string {
  const flat = (error ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "That didn't stick - the daemon refused it.";
  return `That didn't stick: ${flat.length > 140 ? `${flat.slice(0, 139)}…` : flat}`;
}

export interface SkillsState {
  view: SkillsView | null;
  /** Flip the master switch, or one skill. Optimistic, reverted if refused. */
  update: (patch: SkillsConfigPatch) => Promise<void>;
  /** Why the last edit didn't stick, or null. Cleared by the next one that does. */
  error: string | null;
}

export function useSkills(): SkillsState {
  const [view, setViewState] = useState<SkillsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Keep the displayed intent separate from the last confirmed state used by a refusal.
  const viewRef = useRef<SkillsView | null>(null);
  const confirmedView = useRef<SkillsView | null>(null);
  const writeTail = useRef<Promise<void>>(Promise.resolve());
  const writesPending = useRef(0);
  const writeRevision = useRef(0);

  const setView = useCallback((v: SkillsView | null): void => {
    viewRef.current = v;
    setViewState(v);
  }, []);

  const settingsRevision = useSettingsConfigRevision("skills");
  useEffect(() => {
    let alive = true;
    const tick = async (): Promise<void> => {
      if (writesPending.current) return;
      const revision = writeRevision.current;
      const v = await fetchSkills();
      if (alive && v && !writesPending.current && revision === writeRevision.current) {
        confirmedView.current = v;
        setView(v);
      }
    };
    void tick();
    const id = setInterval(() => void tick(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [setView, settingsRevision]);

  /**
   * Apply a change optimistically, and TAKE IT BACK if the server refuses.
   *
   * The revert is not politeness. A refused patch changed nothing - not the config, not
   * the symlinks: the daemon decides before it writes, so a refusal is a patch it never
   * began, not one it took back. A toggle left sitting in the on position would
   * therefore be the panel claiming a skill is live in every session on the machine when
   * it is live in none. The next poll would eventually snap it back with no explanation
   * of what happened. For a control whose whole promise is "this is now in force
   * across every session", showing a state that isn't in force is the whole ballgame.
   */
  const update = useCallback(
    async (patch: SkillsConfigPatch): Promise<void> => {
      const before = viewRef.current;
      if (!before) return;
      const revision = ++writeRevision.current;
      writesPending.current += 1;
      setView(optimistic(before, patch));
      const save = async (): Promise<void> => {
        try {
          const res = await api.setSkillsConfig(patch);
          const v = await fetchSkills();
          if (v) confirmedView.current = v;
          // Older confirmations must not repaint a newer optimistic choice.
          if (revision !== writeRevision.current) return;
          if (!res.ok) {
            setView(confirmedView.current ?? before);
            setError(whyItFailed(res.error));
            return;
          }
          setError(null);
          if (v) setView(v);
        } finally {
          writesPending.current -= 1;
        }
      };
      // Request order is not arrival order. Persist each click after its predecessor.
      const saved = writeTail.current.then(save, save);
      writeTail.current = saved;
      await saved;
    },
    [setView],
  );

  return { view, update, error };
}

/** The preview editor owns a draft separately from the daemon's current Skills revision. */
export function usePullRequestWritingSettings() {
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof readPullRequestWritingSettings>>>();
  const [readError, setReadError] = useState<string | null>(null);
  const requestSequence = useRef(0);
  const applied = useRef({ sequence: 0, revision: "" });
  const obsoleteRevision = useRef<{ throughSequence: number; revision: string } | null>(null);
  const settingsRevision = useSettingsConfigRevision("skills");
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++requestSequence.current;
    const result = await readPullRequestWritingSettings(signal);
    if (signal?.aborted || sequence <= applied.current.sequence) return;
    if (!result.revision) {
      if (sequence === requestSequence.current) setReadError(result.error ?? "Could not load the active instructions.");
      return;
    }
    // A read started before a write completed can still carry its starting revision.
    const obsolete = obsoleteRevision.current;
    if (obsolete && sequence <= obsolete.throughSequence && result.revision === obsolete.revision) return;
    // Failed reads leave room for an in-flight read to supply newer settings.
    applied.current = { sequence, revision: result.revision };
    setSettings(result);
    setReadError(null);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh, settingsRevision]);

  async function save(update: PullRequestWritingUpdate) {
    const sequence = ++requestSequence.current;
    const result = await savePullRequestWritingSettings(update);
    const latest = applied.current;
    const revisionChanged = Boolean(result.revision && result.revision !== update.expectedRevision);
    const stale = result.status === 409 && revisionChanged;
    if (revisionChanged && (result.ok || stale)) {
      obsoleteRevision.current = { throughSequence: requestSequence.current, revision: update.expectedRevision };
    }
    if (result.ok && result.revision) {
      // A read of the write's starting revision has not observed the commit.
      if (sequence > latest.sequence || latest.revision === update.expectedRevision) {
        applied.current = { sequence: Math.max(sequence, latest.sequence), revision: result.revision };
        setSettings(result);
      }
    }
    await refresh();
    if (result.ok) return { kind: "saved" } as const;
    if (stale) return { kind: "stale" } as const;
    return { kind: "rejected", error: result.error } as const;
  }

  return { settings, refresh, readError, save };
}

/**
 * What the panel should show the instant a toggle is clicked.
 *
 * `pending` is deliberately left alone rather than guessed at. It answers "how many
 * sessions haven't picked this up yet", which depends on whether the reconciler
 * actually changed the symlink set - toggling a skill that was already on changes
 * nothing and owes nobody a reload. Only the server knows, and it says so within the
 * poll. A number invented here would be wrong in exactly the cases the operator is
 * watching it for.
 */
function optimistic(view: SkillsView, patch: SkillsConfigPatch): SkillsView {
  return {
    ...view,
    enabled: patch.enabled ?? view.enabled,
    alwaysDraftPr: patch.alwaysDraftPr ?? view.alwaysDraftPr,
    commitPlanHtml: patch.commitPlanHtml ?? view.commitPlanHtml,
    planStorage: patch.planStorage ?? view.planStorage,
    grillFirstKinds: patch.grillFirstKinds ?? view.grillFirstKinds,
    globalInstall: patch.globalInstall ?? view.globalInstall,
    skills: view.skills.map((s) => ({ ...s, enabled: patch.skills?.[s.id] ?? s.enabled })),
  };
}
