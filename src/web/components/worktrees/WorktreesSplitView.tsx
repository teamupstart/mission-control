import { useContext, useMemo, useState } from "react";
import { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, LEFTOVER_CHECKOUTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { leftForPerson, WORKTREE_TABS, worktreeStatus, worktreeTabForAnchor, type RepositoryFilter, type WorktreeTab } from "../../lib/worktree-view.ts";
import { useFeatureFlag } from "../../useFeatureFlag.ts";
import { useWorktreeActions } from "../../useWorktreeActions.ts";
import type { WorktreesState } from "../../useWorktrees.ts";
import { CleanupContext } from "../CleanupCases.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { CleanupTab } from "./CleanupTab.tsx";
import { TabStrip } from "./parts.tsx";
import { RepositoriesTab } from "./RepositoriesTab.tsx";
import { SettingsTab } from "./SettingsTab.tsx";
import { WorktreeActionPreviewDialog } from "./WorktreeActionPreviewDialog.tsx";
import { WorktreeOperations } from "./WorktreeOperations.tsx";

const TABS: Record<WorktreeTab, { label: string; tooltip: string }> = {
  repositories: { label: "Repositories", tooltip: "Find a repository, see its worktrees and act on them" },
  cleanup: { label: "Cleanup", tooltip: "See what automatic cleanup did, and restore or delete what is left" },
  settings: { label: "Settings", tooltip: "Set limits, how long worktrees are kept and automatic cleanup" },
};

/**
 * Settings > Worktrees as three tabs, drawn while `worktrees-split-view` is on. It reads the same
 * inventory and runs the same previews as `WorktreeSettingsPanel`; only the layout and words differ.
 */
export function WorktreesSplitView({ state, jumpAnchor = null, jumpRequestId = null }: {
  state: WorktreesState;
  /** A deep link's control. Its tab opens during render, so the page can find and flash it. */
  jumpAnchor?: string | null;
  jumpRequestId?: number | null;
}): React.JSX.Element {
  const [tab, setTab] = useState<WorktreeTab>(() => (jumpAnchor && worktreeTabForAnchor(jumpAnchor)) || "repositories");
  const [seenJump, setSeenJump] = useState<number | null>(jumpAnchor ? jumpRequestId : null);
  const [filter, setFilter] = useState<RepositoryFilter>("all");
  // Each jump into Repositories starts it afresh, so a hidden search cannot hide the answer.
  const [visit, setVisit] = useState(0);
  if (jumpAnchor && jumpRequestId !== seenJump) {
    setSeenJump(jumpRequestId);
    const target = worktreeTabForAnchor(jumpAnchor);
    if (target) setTab(target);
    if (target === "repositories") {
      setFilter("all");
      setVisit((count) => count + 1);
    }
  }
  // Before the first read there is no list yet, so what stands in its place answers a link to it.
  const placeholder = tab === "repositories" ? { "data-anchor": "worktrees/native-pools" } : {};
  const actions = useWorktreeActions(state);
  const automatic = useFeatureFlag(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
  const leftoversShown = useFeatureFlag(LEFTOVER_CHECKOUTS_FLAG_ID);
  const sessions = useFeatureFlag("managed-session-completion");
  const { inventory, loading, error, preview, previewError, previewChanged, busy, operations } = state;
  const issues = useContext(CleanupContext)?.issues;
  const left = useMemo(() => leftForPerson(inventory?.repositories ?? [], (automatic && issues) || []), [inventory, automatic, issues]);
  // The reasons whose worktrees Needs attention really lists, so a link there never opens onto nothing.
  const shownReasons = new Set(inventory?.repositories.flatMap((repo) => repo.slots)
    .filter((slot) => worktreeStatus(slot, actions.pendingBySlot.get(slot.id) ?? null, left).group === "attention")
    .flatMap((slot) => left.get(slot.id)?.reason ?? []));
  const needYou = automatic
    ? inventory?.automaticCleanup?.last?.skipped.reduce((sum, skip) => sum + (skip.needsOperator ? skip.count : 0), 0) ?? 0
    : 0;
  const notes: Partial<Record<WorktreeTab, string>> = {
    ...(inventory && { repositories: String(inventory.repositories.length) }),
    ...(needYou > 0 && { cleanup: `${needYou} ${needYou === 1 ? "needs" : "need"} you` }),
  };

  function showAttention(): void {
    setFilter("attention");
    setVisit((count) => count + 1);
    setTab("repositories");
  }

  return (
    <section className="settings-section wt-settings wtv">
      <div className="wtv-tabbar">
        <TabStrip tabs={WORKTREE_TABS.map((id) => ({ id, ...TABS[id], ...(notes[id] && { note: notes[id] }) }))} active={tab} onSelect={setTab}
          label="Worktree views" idPrefix="wtv" className="settings-tabs" tabClassName="settings-tab" />
        <Tooltip label="Read the current state of every worktree again">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void state.refresh()} disabled={loading}>{loading ? "Refreshing…" : "Refresh"}</button>
        </Tooltip>
      </div>

      {inventory && error && <p className="settings-error" role="alert">{error}</p>}
      {!preview && previewError && <p className="settings-error" role="alert">{previewError}</p>}
      {!preview && busy && <p className="wt-preview-loading" role="status">Checking what this would do…</p>}
      <WorktreeOperations operations={operations} inventory={inventory} onRequest={actions.request} onDismiss={(id) => void state.dismissOperation(id)} />

      <div role="tabpanel" id={`wtv-panel-${tab}`} aria-labelledby={`wtv-tab-${tab}`}>
        {!inventory ? error ? (
          <div className="wt-state wt-state-unavailable" {...placeholder}>
            <p><strong>Your worktrees could not be read.</strong> {error}</p>
            <p>They are still there and nothing was changed. Refresh to try again.</p>
          </div>
        ) : (
          <div className="wtv-loading" role="status" {...placeholder}><span aria-hidden /><span aria-hidden /><span aria-hidden />Reading your worktrees…</div>
        ) : tab === "repositories" ? (
          <RepositoriesTab key={visit} inventory={inventory} left={left} actions={actions} leftoversShown={leftoversShown} filter={filter} onFilter={setFilter} updateConfig={state.updateConfig} />
        ) : tab === "cleanup" ? (
          <CleanupTab inventory={inventory} automatic={automatic} leftoversShown={leftoversShown} actions={actions} refresh={state.refresh}
            shownReasons={shownReasons} onShowAttention={showAttention} onOpenSettings={() => setTab("settings")} />
        ) : <SettingsTab config={inventory.config} automatic={automatic} sessions={sessions} save={state.updateConfig} />}
      </div>

      {preview && (
        <WorktreeActionPreviewDialog preview={preview} inventory={inventory} error={previewError} changed={previewChanged} busy={busy}
          onClose={actions.close} onExecute={actions.execute} onRefresh={actions.refreshPreview} />
      )}
    </section>
  );
}
