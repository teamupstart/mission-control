import { useState } from "react";
import type { WorktreesConfig } from "@shared/protocol.ts";
import {
  CLEANUP_HOLD_MAX_DAYS, CLEANUP_HOLD_MIN_DAYS, type AutomaticCleanupMode,
} from "@shared/worktree-automatic-cleanup.ts";
import {
  RECOVERY_DIFF_RETENTION_MAX_DAYS, RECOVERY_DIFF_RETENTION_MIN_DAYS, TASK_RETENTION_MAX_DAYS, TASK_RETENTION_MIN_DAYS,
} from "@shared/worktree-retention.ts";
import type { WorktreesState } from "../../useWorktrees.ts";
import { Tooltip } from "../Tooltip.tsx";
import { NumberSetting, SettingRow, SettingsCard, SwitchSetting } from "./parts.tsx";

const MODES: Array<{ id: AutomaticCleanupMode; label: string; desc: string; tooltip: string }> = [
  { id: "on", label: "On", desc: "Cleans up whatever passes every safety check.", tooltip: "Clean up automatically after tasks finish" },
  { id: "dry-run", label: "Preview only", desc: "Reports what it would clean up. Deletes nothing.", tooltip: "Only report what would be cleaned up" },
  { id: "off", label: "Off", desc: "Leftover folders stay until you delete them. Finished tasks' worktrees are still freed on time.", tooltip: "Stop automatic cleanup" },
];

/** Defaults for every repository, and how long finished work is kept. */
export function SettingsTab({ config, automatic, sessions, save }: {
  config: WorktreesConfig;
  automatic: boolean;
  /** Whether ending a session saves its unfinished work, which is what the last card is about. */
  sessions: boolean;
  save: WorktreesState["updateConfig"];
}): React.JSX.Element {
  const [savingMode, setSavingMode] = useState(false);
  const { mode, holdDays, pauseRetention } = config.automaticCleanup;
  const active = MODES.find((entry) => entry.id === mode)!;
  return (
    <div className="wtv-settings">
      <SettingsCard title="New worktrees" note="For every repository without its own setting." anchor="worktrees/policy">
        <SwitchSetting id="wtv-reuse" label="Reuse worktrees between tasks" checked={config.enabled}
          desc="Tasks start faster: a finished task's worktree is cleaned and handed to the next one."
          more="When off, each new task gets its own separate checkout. Worktrees you already have stay until you delete them."
          onChange={(enabled) => save({ enabled })} />
        <NumberSetting id="wtv-limit" label="Worktrees per repository" value={config.maxSlots} min={1} max={128}
          desc="The most Mission Control keeps for one repository."
          more="Lowering this never deletes anything. A repository over the limit is marked in Repositories, where you choose what goes."
          onSave={(maxSlots) => save({ maxSlots })} />
      </SettingsCard>
      <SettingsCard title="After a task finishes" anchor="worktrees/retention">
        <NumberSetting id="wtv-retention" label="Keep its worktree for" unit={config.taskRetentionDays === 1 ? "day" : "days"} value={config.taskRetentionDays}
          min={TASK_RETENTION_MIN_DAYS} max={TASK_RETENTION_MAX_DAYS}
          desc="Counted from the last change made in it."
          more="Then Mission Control checks that nothing is using it, archives files Git does not have, and cleans it. Commits stay on their branch. Saving a shorter time deletes nothing right away: there are always at least six hours of grace."
          onSave={(taskRetentionDays) => save({ taskRetentionDays })} />
        {automatic && (
          <SwitchSetting id="wtv-pause" label="Keep worktrees until I turn this off" checked={pauseRetention === true}
            desc="Finished tasks keep their worktrees for as long as this is on."
            more="The days keep counting while this is on, so worktrees past their time can be cleaned up as soon as you turn it off."
            onChange={(next) => save({ automaticCleanup: { pauseRetention: next } })} />
        )}
      </SettingsCard>
      {automatic && (
        <SettingsCard title="Automatic cleanup" note="Runs after tasks finish." anchor="worktrees/automatic-cleanup">
          <SettingRow label="Mode" desc={active.desc} descId="wtv-mode-desc"
            more="It cleans up finished tasks past their time, worktrees whose task or session is gone, finished checks and leftover folders. Anything in use, with uncommitted files or with commits that are not pushed is left alone and listed in Cleanup with the reason.">
            <span className="sc-seg-row" role="radiogroup" aria-label="Automatic cleanup mode" aria-describedby="wtv-mode-desc">
              {MODES.map((entry) => (
                <Tooltip key={entry.id} label={entry.tooltip}>
                  <label className={`sc-seg-opt${entry.id === mode ? " is-on" : ""}`}>
                    <input type="radio" name="wtv-mode" value={entry.id} checked={entry.id === mode} disabled={savingMode} onChange={() => {
                      setSavingMode(true);
                      void save({ automaticCleanup: { mode: entry.id } }).finally(() => setSavingMode(false));
                    }} />
                    {entry.label}
                  </label>
                </Tooltip>
              ))}
            </span>
          </SettingRow>
          <NumberSetting id="wtv-hold" label="Keep deleted folders for" unit={holdDays === 1 ? "day" : "days"} value={holdDays} min={CLEANUP_HOLD_MIN_DAYS} max={CLEANUP_HOLD_MAX_DAYS}
            desc="Until then, restore them from Recently deleted in Cleanup."
            onSave={(next) => save({ automaticCleanup: { holdDays: next } })} />
        </SettingsCard>
      )}
      {sessions && (
        <SettingsCard title="Ended sessions" anchor="worktrees/recovery-diffs">
          <NumberSetting id="wtv-recovery" label="Keep unfinished work for" unit={config.recoveryDiffRetentionDays === 1 ? "day" : "days"} value={config.recoveryDiffRetentionDays}
            min={RECOVERY_DIFF_RETENTION_MIN_DAYS} max={RECOVERY_DIFF_RETENTION_MAX_DAYS}
            desc="Saved when you end a session. Restore it from Session history."
            more="Its worktree is kept until that work is safely saved. A change here applies to sessions you end from now on. Saved work is deleted when its time is up."
            onSave={(recoveryDiffRetentionDays) => save({ recoveryDiffRetentionDays })} />
        </SettingsCard>
      )}
    </div>
  );
}
