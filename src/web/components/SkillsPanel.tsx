import { Fragment } from "react";
import { ENFORCEMENT_LABEL, enforcementHint, PULL_REQUEST_SKILL } from "@shared/skills.ts";
import { agentList } from "@shared/agent.ts";
import { capabilitiesFor, skillLoadingAgents, skillsAgents, visibleAgentTypes } from "@shared/harness-capabilities.ts";
import { GEMINI_INTEGRATION_FLAG_ID, PULL_REQUEST_WRITING_FLAG_ID, SESSION_SCOPED_SKILLS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import type { SettingsScopeId } from "@shared/settings-registry.ts";
import type { AgentType, SkillRow, SkillsView } from "@shared/types.ts";
import type { SkillsState } from "../useSkills.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { Tooltip } from "./Tooltip.tsx";
import { PullRequestWritingEditor } from "./PullRequestWritingEditor.tsx";

// The skills catalog, as a settings section. Rows are the `.kb-row` shape the
// keyboard editor already uses - label, description, control - because that is what
// this is. Each skill row uses a `fieldset disabled` cascade from the master toggle.
// Shared preferences beside the rows remain editable because workflows use them
// independently of skill installation.

/**
 * Who this switch actually reaches, and who it leaves alone - read off the `skills`
 * capability rather than off the word "claude".
 *
 * Every sentence in this panel names an agent, and each one was a separate literal. A
 * second skill-loading harness would have left all of them saying "Claude" over a grid
 * that is no longer only Claude - which is the same "a toggle that lies about what it
 * does" failure the panel is otherwise careful about.
 */
function skillsAudience(geminiEnabled: boolean) {
  // A preview harness is named nowhere while its flag is off: the reconciler writes nothing
  // into its directory then, so naming it would promise a reach the switch does not have.
  const visible = new Set(visibleAgentTypes(geminiEnabled));
  const skilled = skillLoadingAgents().filter((a) => visible.has(a));
  /**
   * The agents a change still has to be TYPED at, which is a different list from `skilled`
   * and is why the pending count below names its own.
   *
   * Codex loads the same skills and watches its directory for them, so it is in `skilled`
   * and not here. Counting it as pending would leave the panel promising a pick-up that no
   * keystroke is coming for; leaving it out of `skilled` would say the switch does not
   * reach it, which is the "toggle that lies about what it does" failure the rest of this
   * panel is careful about.
   */
  const reloaded = skillsAgents().filter((a) => visible.has(a));
  return {
    skilled,
    skilledLabel: agentList(skilled),
    unskilled: [...visible].filter((a) => !capabilitiesFor(a).skills),
    reloaded,
    hookReloaded: reloaded.filter((a) => capabilitiesFor(a).skills?.reloadIdleSource === "hooks"),
    identityReloaded: reloaded.filter((a) => capabilitiesFor(a).skills?.reloadIdleSource === "transcript"),
    selfReloading: skilled.filter((a) => !reloaded.includes(a) && !capabilitiesFor(a).skills?.loadsAtLaunchOnly),
    launchLoaded: skilled.filter((a) => !reloaded.includes(a) && capabilitiesFor(a).skills?.loadsAtLaunchOnly),
    /**
     * Where the links actually go, read off the same `homeDir` the reconciler symlinks
     * into. Spelled out rather than said in prose because the operator may want to look:
     * a path typed here by hand is one that can quietly stop being where the files are.
     */
    skilledDirs: skilled.map((a) => `~/${capabilitiesFor(a).skills!.homeDir.join("/")}`),
  };
}

/**
 * The Skills panel header's badge. `Writes ~/` is the registry's claim for this category, and it
 * is true while our links go into the home folders. Under the session-scoped-skills preview
 * with the global switch off, no harness gets them (`delivery` says which do), so the badge
 * says what the panel then does: change this machine's own sessions.
 */
export function skillsPanelScope(view: SkillsView | null, declared: SettingsScopeId): SettingsScopeId {
  if (!view?.delivery) return declared;
  return view.delivery.some((row) => row.global) ? declared : "machine";
}

/** How one harness gets the skills, as a sentence a person reads. */
function deliveryWords(row: { session: boolean; global: boolean }): string {
  if (!row.session) return "Installed globally: no per-session mechanism yet";
  return row.global ? "Loaded per session, and installed globally" : "Loaded per session";
}

/**
 * The global install switch and each harness's delivery, drawn only while the
 * session-scoped-skills preview is on. The switch follows the browser's flag, the same gate
 * the settings palette indexes it under, so a jump to `skills/global-install` lands even
 * before the first poll answers (disabled until it does). The delivery list waits for the
 * daemon's `view.delivery`, which is null while the preview is off on its side.
 */
function GlobalInstall({
  view,
  dirs,
  update,
}: {
  view: SkillsView | null;
  dirs: readonly string[];
  update: SkillsState["update"];
}): React.JSX.Element {
  return (
    <>
      <div className="kb-row" data-anchor="skills/global-install">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="skills-global-install">
            Also install for sessions Mission Control didn't start
          </label>
          <span className="kb-row-desc">
            Writes{" "}
            {dirs.map((dir, i) => (
              <span key={dir}>
                {i > 0 && (i === dirs.length - 1 ? " and " : ", ")}
                <code>{dir}</code>
              </span>
            ))}
            , so every session on this machine loads the skills, including ones you start yourself. Off, those
            folders hold none of Mission Control's skills.
          </span>
        </div>
        <div className="kb-row-controls">
          <Tooltip label="Link the skill set into every harness's global skills folder">
            <span className="skill-switch">
              <input
                id="skills-global-install"
                type="checkbox"
                checked={view?.globalInstall ?? false}
                disabled={!view?.enabled}
                onChange={(e) => void update({ globalInstall: e.target.checked })}
              />
            </span>
          </Tooltip>
        </div>
      </div>
      {view?.delivery && (
        <ul className="skills-delivery" aria-label="Skill delivery by harness">
          {view.delivery.map((row) => (
            <li key={row.agent}>
              <span className="skills-delivery-agent">{AGENT_IDENTITY[row.agent].label}</span>
              <span className="skills-delivery-how">{deliveryWords(row)}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/**
 * What the enforcement rung actually promises, said out loud on every row.
 *
 * Native skills are MODEL-INVOKED. Enabling one loads its description into context;
 * whether the agent reaches for it is the agent's call. A reload command fixes delivery,
 * not activation - a reloaded skill is loaded, not obeyed - so a panel that renders a
 * toggle and nothing else is quietly promising enforcement it cannot deliver. The
 * badge is where the promise gets scoped back down to the truth.
 */
function EnforcementBadge({ row }: { row: SkillRow }): React.JSX.Element {
  return (
    <Tooltip label={enforcementHint(row.enforcement)}>
      <span className={`skill-badge skill-badge-${row.enforcement}`}>
        {ENFORCEMENT_LABEL[row.enforcement]}
      </span>
    </Tooltip>
  );
}

/** One catalog row: what it is, how firmly it binds, and who it reaches. */
function SkillRowView({
  row,
  unskilled,
  skilled,
  disabled,
  perSession,
  onToggle,
}: {
  row: SkillRow;
  unskilled: readonly AgentType[];
  skilled: readonly AgentType[];
  disabled: boolean;
  /** The session-scoped-skills preview is on, so a skill reaches the sessions Mission Control starts. */
  perSession: boolean;
  onToggle: (on: boolean) => void;
}): React.JSX.Element {
  return (
    <fieldset className="kb-row skill-row" data-anchor={`skills/${row.id}`} disabled={disabled}>
      <div className="kb-row-text">
        <span className="kb-row-label">
          /{row.name}
          <EnforcementBadge row={row} />
          {/*
            Named on every row, because there is no version of this that works on a
            harness with no `skills` capability: no reload command and no skills
            directory, so the loop filters it out entirely. A toggle that silently
            no-ops on half the grid is the same failure that disqualified launch flags -
            saying so on the row is what keeps it from being one.

            And rendered only while there IS someone it leaves out. With every shipped
            harness reached, "claude only" is false and the title composes to a sentence
            that opens with a blank - a caveat about nobody, which is worse than silence.
          */}
          {unskilled.length > 0 && (
            <Tooltip
              label={`${agentList(unskilled)} sessions are unaffected - they have no skills directory.`}
            >
              <span className="skill-badge skill-badge-agent">{agentList(skilled)} only</span>
            </Tooltip>
          )}
        </span>
        <span className="kb-row-desc">{row.description}</span>
      </div>
      <div className="kb-row-controls">
        <Tooltip label={perSession
          ? `Load /${row.name} in every ${agentList(skilled)} session Mission Control starts`
          : `Symlink /${row.name} into every ${agentList(skilled)} session's skills directory`}>
          <label className="skill-switch">
            <input
              type="checkbox"
              checked={row.enabled}
              disabled={disabled}
              onChange={(e) => onToggle(e.target.checked)}
              aria-label={perSession
                ? `Enable /${row.name} in every ${agentList(skilled)} session Mission Control starts`
                : `Enable /${row.name} in every ${agentList(skilled)} session`}
            />
          </label>
        </Tooltip>
      </div>
    </fieldset>
  );
}

export function SkillsPanel({ state }: { state: SkillsState }): React.JSX.Element {
  const { view, update, error } = state;
  const geminiEnabled = useFeatureFlag(GEMINI_INTEGRATION_FLAG_ID);
  const sessionScopedSkills = useFeatureFlag(SESSION_SCOPED_SKILLS_FLAG_ID);
  const pullRequestWriting = useFeatureFlag(PULL_REQUEST_WRITING_FLAG_ID);
  const audience = skillsAudience(geminiEnabled);
  const { unskilled } = audience;
  const draftPreference = (
    <div className="kb-row" data-anchor="skills/always-draft-pr">
      <div className="kb-row-text">
        <label className="kb-row-label" htmlFor="always-draft-pr">Always create draft PRs</label>
        <span className="kb-row-desc">Applies to the Pull Request skill and workflow PR phases in every repository. Only a human promotes drafts to ready for review. Existing PRs keep their status.</span>
      </div>
      <div className="kb-row-controls">
        <Tooltip label="Create new skill and workflow PRs as drafts for human promotion">
          <input id="always-draft-pr" type="checkbox" checked={view?.alwaysDraftPr ?? false} disabled={!view}
            onChange={(event) => void update({ alwaysDraftPr: event.target.checked })} />
        </Tooltip>
      </div>
    </div>
  );
  const pullRequestPreferences = (
    <Fragment key="pull-request-preferences">
      {draftPreference}
      {pullRequestWriting && <PullRequestWritingEditor />}
    </Fragment>
  );
  const catalogRows = view?.skills.map((row) => (
    <SkillRowView
      key={`skill-${row.id}`}
      row={row}
      unskilled={unskilled}
      skilled={audience.skilled}
      disabled={!view.enabled}
      perSession={view.delivery !== null}
      onToggle={(on) => void update({ skills: { [row.id]: on } })}
    />
  )) ?? [];
  const pullRequestIndex = view?.skills.findIndex((row) => row.id === PULL_REQUEST_SKILL) ?? -1;
  // Keep one keyed sibling as the catalog arrives so the open editor retains its draft.
  catalogRows.splice(pullRequestIndex < 0 ? catalogRows.length : pullRequestIndex + 1, 0, pullRequestPreferences);

  return (
    <section className="settings-section">
      <p className="settings-hint skills-blurb">
        Shipped skills start enabled on a new installation. You can switch off all of them
        here or switch off individual rows. {" "}
        {view?.delivery ? (
          <>
            Skills switched on here reach the {audience.skilledLabel} <strong>sessions Mission Control starts</strong>,
            each from its own folder.
            {view.globalInstall && " They are also installed globally, so sessions you start yourself load them too."}
          </>
        ) : (
          <>
            Skills switched on here are symlinked into{" "}
            {audience.skilledDirs.map((dir, i) => (
              <span key={dir}>
                {i > 0 && " and "}
                <code>{dir}</code>
              </span>
            ))}
            , so they reach <strong>every</strong> {audience.skilledLabel} session on this machine - including
            ones this app never launched.
          </>
        )}
        {audience.hookReloaded.length > 0 &&
          ` Running ${agentList(audience.hookReloaded)} sessions pick changes up at their next idle moment.`}
        {audience.identityReloaded.length > 0 &&
          ` Dispatched, identity-bound ${agentList(audience.identityReloaded)} sessions also reload at idle; operator-started ${agentList(audience.identityReloaded)} sessions load changes on their next launch or restart.`}
        {audience.selfReloading.length > 0 && ` Changes are picked up automatically by ${agentList(audience.selfReloading)}.`}
        {audience.launchLoaded.length > 0 &&
          ` ${agentList(audience.launchLoaded)} sessions load changes when they next launch or resume.`}
      </p>

      {error && <p className="settings-error">{error}</p>}
      {/*
        A catalog problem is persistent and needs a human (a malformed SKILL.md, a
        directory in the way), so it renders separately from `error`, which is about
        the click you just made and is cleared by the next one that works.
      */}
      {view?.problems.map((p) => (
        <p className="settings-error" key={p}>
          {p}
        </p>
      ))}

      <Tooltip label="Master switch - off means nothing is symlinked, whatever the rows below say">
        <label className="alert-row skills-master" data-anchor="skills/enabled">
          <input
            type="checkbox"
            checked={view?.enabled ?? false}
            disabled={!view}
            onChange={(e) => void update({ enabled: e.target.checked })}
          />
          Enable Mission Control skills
        </label>
      </Tooltip>

      {sessionScopedSkills && <GlobalInstall view={view} dirs={audience.skilledDirs} update={update} />}

      <div className="kb-row" data-anchor="skills/plan-storage">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="plan-storage">Plan storage</label>
          <span className="kb-row-desc">New plans use this destination. Local plans stay on this machine outside Git. Existing plans keep their saved policy.</span>
        </div>
        <Tooltip label="Choose where new managed plans are kept">
          <select id="plan-storage" value={view?.planStorage ?? "repository"} disabled={!view}
            onChange={(event) => void update({ planStorage: event.target.value as "repository" | "local" })}>
            <option value="repository">Repository</option>
            <option value="local">Local plan store</option>
          </select>
        </Tooltip>
      </div>
      <div className="kb-row" data-anchor="skills/commit-plan-html">
        <div className="kb-row-text">
          <label className="kb-row-label" htmlFor="commit-plan-html">Commit generated HTML plan files</label>
          <span className="kb-row-desc">{view?.planStorage === "local" ? "Local mode keeps the complete bundle outside Git. Your HTML preference is saved for when you return to Repository." : "New managed plans commit Markdown by default. HTML is still generated and retained locally for review. Existing plans keep their policy."}</span>
        </div>
        <Tooltip label="Include rendered HTML in Git for new managed plans; existing plans keep their saved policy">
          <input id="commit-plan-html" type="checkbox" checked={view?.commitPlanHtml ?? false}
            disabled={!view || view.planStorage === "local"} onChange={(event) => void update({ commitPlanHtml: event.target.checked })} />
        </Tooltip>
      </div>

      {/* Only skill rows inherit the master switch; shared preferences stay editable.
          Off means no skills are symlinked, whatever the rows say. The
          `skills/catalog` anchor is the settings-search jump target for the catalog as a
          whole - the per-skill rows are dynamic and are not indexed individually. */}
      <div className="skills-list" data-anchor="skills/catalog">
        {catalogRows}
      </div>

      {view && view.skills.length === 0 && (
        <p className="settings-hint">
          No skills in the catalog yet. They live in <code>skills/</code> in this repo, one
          directory per skill.
        </p>
      )}

      {/*
        Counts only harnesses a reload has to be TYPED at (`audience.reloaded`), not everyone the
        skill reaches, or the number lies on a mixed set of sessions in the other
        direction: a Codex session that already has the skill would be counted as still
        waiting for it, and the figure would never reach zero. Phrased as a promise about
        WHEN, not whether: the daemon waits for a session to be genuinely at its prompt
        before typing, so a busy session is behind rather than missed.
      */}
      {view && view.pending > 0 && (
        <p className="settings-hint">
          {view.pending === 1
            ? `1 ${agentList(audience.reloaded)} session will pick this up when it next goes idle.`
            : `${view.pending} ${agentList(audience.reloaded)} sessions will pick this up when they next go idle.`}
        </p>
      )}
    </section>
  );
}
