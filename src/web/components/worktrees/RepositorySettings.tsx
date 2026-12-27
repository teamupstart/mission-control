import { useState } from "react";
import type { WorktreesConfigPatch } from "@shared/protocol.ts";
import type { WorktreeRepositoryView } from "@shared/worktrees.ts";
import { useRepositoryPolicyDraft } from "../../useRepositoryPolicyDraft.ts";
import type { WorktreesState } from "../../useWorktrees.ts";
import { Tooltip } from "../Tooltip.tsx";
import { NumberSetting, SettingRow, SwitchSetting } from "./parts.tsx";

const SETUP_ARGUMENT_LIMIT = 32;

/** One repository's own settings. Each replaces a default for this repository only. */
export function RepositorySettings({ repo, overridden, updateConfig }: {
  repo: WorktreeRepositoryView;
  overridden: boolean;
  updateConfig: WorktreesState["updateConfig"];
}): React.JSX.Element {
  const draft = useRepositoryPolicyDraft(repo.policy);
  const [editing, setEditing] = useState<"paths" | "setup" | null>(null);
  const saved = repo.policy.setupArgv ?? [];
  const kept = repo.policy.preservePaths ?? [];
  const patch = (value: NonNullable<WorktreesConfigPatch["repositories"]>[string]) =>
    updateConfig({ repositories: { [repo.commonDirectory]: value } });
  // An edit made during a save would be dropped when the saved value comes back, so none can be.
  const [saving, setSaving] = useState(false);
  async function saveAndClose(value: NonNullable<WorktreesConfigPatch["repositories"]>[string]): Promise<void> {
    setSaving(true);
    try {
      if ((await patch(value)).ok) setEditing(null);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="wtv-card">
      <SwitchSetting id={`wtv-enabled-${repo.id}`} label="Reuse worktrees in this repository" checked={repo.policy.enabled}
        desc="When off, new tasks here get their own separate checkout. Worktrees you have now stay."
        onChange={(enabled) => patch({ enabled })} />
      <NumberSetting id={`wtv-limit-${repo.id}`} label="Worktree limit" value={repo.policy.maxSlots} min={1} max={128}
        desc="The most Mission Control keeps here. Lowering it never deletes anything."
        onSave={(maxSlots) => patch({ maxSlots })} />
      <SettingRow label="Keep between tasks"
        desc={kept.length ? <>Kept so the next task starts faster: {kept.map((path, index) => <span key={path}>{index > 0 && ", "}<code>{path}</code></span>)}</>
          : "Files or folders that stay when a worktree is cleaned for the next task. None are set."}>
        {editing !== "paths" && (
          <Tooltip label="Choose files or folders to keep when a worktree is cleaned">
            <button type="button" className="btn btn-sm" aria-label="Edit kept paths" disabled={saving} onClick={() => setEditing("paths")}>Edit</button>
          </Tooltip>
        )}
      </SettingRow>
      {editing === "paths" && (
        <div className="wtv-editor">
          <label htmlFor={`wtv-paths-${repo.id}`}>Paths to keep, one per line</label>
          <textarea id={`wtv-paths-${repo.id}`} className="field-input" rows={4} value={draft.paths} disabled={saving} aria-describedby={`wtv-paths-note-${repo.id}`}
            onChange={(event) => draft.setPaths(event.target.value)} />
          <p className="wtv-note" id={`wtv-paths-note-${repo.id}`}>
            Relative to the repository, with <code>*</code> for one folder or file name. Copied env files are always removed. So is anything else Git ignores, except what the setup command installed.
          </p>
          {!draft.pathsValid && <p className="wtv-invalid" role="alert">Enter up to 64 paths inside the repository. Use * for one level only.</p>}
          <div className="wtv-editor-actions">
            <Tooltip label="Save the paths to keep in this repository's worktrees">
              <button type="button" className="btn btn-sm" disabled={saving || !draft.pathsValid || !draft.pathsChanged} onClick={() => void saveAndClose({ preservePaths: draft.preservePaths })}>{saving ? "Saving…" : "Save paths"}</button>
            </Tooltip>
            <Tooltip label="Close without saving these paths">
              <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={() => { draft.setPaths(kept.join("\n")); setEditing(null); }}>Cancel</button>
            </Tooltip>
          </div>
        </div>
      )}
      <SettingRow label="Setup command"
        desc={saved.length ? <>Runs when a worktree is created or its dependencies are cleared: <code>{saved.join(" ")}</code></>
          : "A command to run when a worktree is created, such as installing dependencies. None is set."}>
        {editing !== "setup" && (
          <Tooltip label="Choose the command that prepares a new worktree">
            <button type="button" className="btn btn-sm" aria-label="Edit setup command" disabled={saving} onClick={() => { if (!draft.setup.length) draft.setSetup([""]); setEditing("setup"); }}>Edit</button>
          </Tooltip>
        )}
      </SettingRow>
      {editing === "setup" && (
        <div className="wtv-editor" role="group" aria-label="Setup command">
          <p className="wtv-note">Enter the program first, then one argument per box. No shell is involved, so quotes and <code>&amp;&amp;</code> have no special meaning.</p>
          {draft.setup.map((arg, index) => (
            <div className="wtv-argument" key={index}>
              <input className="field-input" aria-label={index === 0 ? "Program" : `Argument ${index}`} placeholder={index === 0 ? "npm" : ""} value={arg} disabled={saving}
                onChange={(event) => draft.setSetup((current) => current.map((value, at) => at === index ? event.target.value : value))} />
              <Tooltip label="Remove this box from the command">
                <button type="button" className="btn btn-ghost btn-sm" aria-label={index === 0 ? "Remove program" : `Remove argument ${index}`} disabled={saving}
                  onClick={() => draft.setSetup((current) => current.filter((_, at) => at !== index))}>Remove</button>
              </Tooltip>
            </div>
          ))}
          <div className="wtv-editor-actions">
            <Tooltip label={draft.setup.length ? "Save this setup command" : "Save with no setup command"}>
              <button type="button" className="btn btn-sm" disabled={saving || !draft.setupChanged || draft.setup.some((arg) => !arg)}
                onClick={() => void saveAndClose({ setupArgv: draft.setup.length ? draft.setup : null })}>{saving ? "Saving…" : "Save command"}</button>
            </Tooltip>
            <Tooltip label="Add another box to the command">
              <button type="button" className="btn btn-ghost btn-sm" disabled={saving || draft.setup.length >= SETUP_ARGUMENT_LIMIT} onClick={() => draft.setSetup((current) => [...current, ""])}>Add argument</button>
            </Tooltip>
            <Tooltip label="Close without saving this command">
              <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={() => { draft.setSetup(saved); setEditing(null); }}>Cancel</button>
            </Tooltip>
          </div>
        </div>
      )}
      <SettingRow label="Use the defaults" desc={overridden
        ? "Removes everything set for this repository alone, including kept paths and the setup command. Worktrees stay."
        : "This repository has no settings of its own, so it follows the Settings tab."}>
        <Tooltip label="Remove this repository's own settings and follow the defaults">
          <button className="btn btn-sm" type="button" disabled={saving || !overridden} onClick={() => void updateConfig({ repositories: { [repo.commonDirectory]: null } })}>Use defaults</button>
        </Tooltip>
      </SettingRow>
    </div>
  );
}
