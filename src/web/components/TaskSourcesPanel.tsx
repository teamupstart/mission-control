import { InlineTaskSourceSync, pendingSourceReview, TaskSourceSync, TaskSourceSyncSetting } from "./TaskSourceSync.tsx";
import { useEffect, useId, useMemo, useRef, useState, type ComponentProps } from "react";
import { AlertTriangle, X } from "lucide-react";
import { Icon } from "./Icon.tsx";
import {
  type AgentType,
  type TaskKind,
  type TaskPriority,
} from "@shared/types.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { pickableAgentTypes } from "@shared/harness-capabilities.ts";
import { GEMINI_INTEGRATION_FLAG_ID, GITHUB_KIND_MAPPING_EDITOR_FLAG_ID, TASK_SOURCE_SYNC_REVIEW_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import type { CheckoutRepository } from "@shared/github-repository.mjs";
import {
  BACKLOG_TASK_KINDS,
  PRIORITY_LABELS,
  TASK_KIND_INFO,
  TASK_PRIORITIES,
} from "@shared/task.ts";
import {
  DEFAULT_SWEEP_INTERVAL_MS,
  DEFAULT_MAX_PER_SWEEP,
  GithubIssuesConfigSchema,
  JiraConfigSchema,
  MAX_SWEEP_INTERVAL_MS,
  MIN_SWEEP_INTERVAL_MS,
  TASK_SOURCE_KIND_INFO,
  type GithubIssuesConfig,
  type JiraConfig,
  type TaskSourceInstance,
  type TaskSourceKind,
  type TaskSourceStatus,
  type TaskSourceWritebackStatus,
} from "@shared/task-source.ts";
import type { TaskSourcesState } from "../useTaskSources.ts";
import { fetchRepos, resolveRepo } from "../lib/api.ts";
import { repoLeaf } from "../lib/format.ts";
import { RepoCombobox } from "./RepoCombobox.tsx";
import { ago } from "./InspectorSettingsPanel.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { ConsoleState, type ConsoleTone } from "./settings-console.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { GithubKindMapping } from "./GithubKindMapping.tsx";
import {
  WorkStreamCombobox,
  type WorkStreamsPickerContext,
} from "./work-streams/WorkStreamCombobox.tsx";

export interface TaskSourceReassignHighlight {
  sourceId: string;
  streamId: string;
  streamName: string;
}

// The Task sources settings category: what pulls work INTO the backlog from systems that
// already hold it.
//
// The copy here carries one claim the controls cannot: what a SWEEP does is file backlog
// rows and nothing else. It never dispatches an agent, never cuts a worktree and never types
// into a pane, which is what makes turning one on a much smaller decision than turning on the
// Inspector or Shipping. Said out loud, because "a background thing that watches GitHub
// and creates work" reads as far more alarming than it is.
//
// The claim is about the sweep rather than about the source because there is now one outward
// verb too: a backlog task can be filed upstream as an issue from its own editor. That does
// not weaken anything said above - it is per-task, it is a click a human makes, and it never
// runs from the loop this panel switches on - but it does mean the copy cannot say a source
// only ever reads. What it can say, and what matters for the consent this panel is asking
// for, is that nothing here is unattended except the sweep.

/** A source with no label of its own still needs something to be called. */
function nameOf(src: TaskSourceInstance, kindLabel: string): string {
  return src.label.trim() || kindLabel;
}

/** Minutes, for a field a human types into. The stored value is ms and clamped server-side. */
function minutesOf(ms: number): number {
  return Math.round(ms / 60_000);
}

/** The github config as this build understands it, with defaults filled in. */
function githubConfigOf(src: TaskSourceInstance): GithubIssuesConfig {
  const parsed = GithubIssuesConfigSchema.safeParse(src.config ?? {});
  // A blob this build cannot read still has to render SOMETHING to edit, and the schema's
  // own defaults are the only honest answer - the alternative is a blank panel over a
  // stored config that goes on sweeping with settings nobody can see.
  return parsed.success ? parsed.data : GithubIssuesConfigSchema.parse({});
}

/** The jira config as this build understands it, on the same terms. */
function jiraConfigOf(src: TaskSourceInstance): JiraConfig {
  const parsed = JiraConfigSchema.safeParse(src.config ?? {});
  return parsed.success ? parsed.data : JiraConfigSchema.parse({});
}

/**
 * Text fields that commit on blur rather than per keystroke.
 *
 * Every change here is a PUT, and a PUT per character would both hammer the daemon and let
 * the 4s poll snap a half-typed value back under the cursor. One hook rather than a copy
 * per field group, so a new kind's fields cannot accidentally commit on a different beat.
 */
function useDraftText(): {
  /** The draft for this key, else what is stored. */
  val: (key: string, stored: string) => string;
  edit: (key: string, v: string) => void;
  /** Hand the draft to `apply` and forget it. A key never edited applies nothing. */
  commit: (key: string, apply: (v: string) => void) => void;
  /** The raw drafts, for a control that must know whether a field differs from storage. */
  draft: Record<string, string>;
} {
  const [text, setText] = useState<Record<string, string>>({});
  return {
    draft: text,
    val: (key, stored) => text[key] ?? stored,
    edit: (key, v) => setText((t) => ({ ...t, [key]: v })),
    commit: (key, apply) => {
      const v = text[key];
      setText((t) => {
        const next = { ...t };
        delete next[key];
        return next;
      });
      if (v !== undefined) apply(v);
    },
  };
}

/** Comma-separated, the way every label field in this app takes them. */
function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * What one source's last sweep says about itself, in one line.
 *
 * "No current sweep" and "swept, found nothing" are deliberately different states. A null
 * timestamp also follows a pause that invalidated older health, so it means the source has
 * not swept in its current lifecycle, not necessarily that it has never swept in process
 * history. The concise UI still calls that "Never swept" to distinguish it from an empty
 * successful result.
 */
function statusLine(status: TaskSourceStatus | undefined, now: number): string {
  if (!status) return "No status yet.";
  if (status.sweeping) return "Sweeping now…";
  if (status.lastSweepAt === null) return "Never swept yet.";
  const filed =
    status.lastFiled === 0 ? "filed nothing new" : `filed ${status.lastFiled} task(s)`;
  return `Last swept ${ago(status.lastSweepAt, now)} - ${filed}.`;
}

/** One editable mapping row: a GitHub label, and the priority it should confer. */
function PriorityRow({
  label,
  priority,
  onChange,
  onRemove,
}: {
  label: string;
  priority: TaskPriority;
  onChange: (label: string, priority: TaskPriority) => void;
  onRemove: () => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="ts-prio-row">
      <input
        className="field-input mono"
        value={draft ?? label}
        aria-label="GitHub label"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const next = (draft ?? label).trim();
          setDraft(null);
          if (next && next !== label) onChange(next, priority);
        }}
      />
      <Tooltip label={`Priority given to an issue carrying the "${label}" label`}>
        <select
          className="harnesses-select"
          value={priority}
          aria-label={`Priority for the ${label} label`}
          onChange={(e) => onChange(label, e.target.value as TaskPriority)}
        >
          {TASK_PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {PRIORITY_LABELS[p]}
            </option>
          ))}
        </select>
      </Tooltip>
      <Tooltip label={`Stop mapping the "${label}" label to a priority`}>
        <button className="foreman-repo-remove" onClick={onRemove} aria-label={`Stop mapping ${label}`}>
          <Icon icon={X} size="sm" />
        </button>
      </Tooltip>
    </div>
  );
}

/**
 * What a blank Repository resolves to, in the words the editor shows under the field: the
 * repository and where it came from, or the resolver's reason there is none.
 */
export function repositoryHint(resolution: CheckoutRepository): string {
  if (!resolution.ok) return resolution.error;
  return `Resolves to ${resolution.repo} (from ${resolution.source === "gh-default" ? "gh default" : "origin"})`;
}

/** The kind-specific half of a github-issues source. */
function GithubFields({
  cfg,
  resolution,
  onChange,
}: {
  cfg: GithubIssuesConfig;
  /** What the daemon resolved the stored blank Repository to; absent when one is set. */
  resolution?: CheckoutRepository;
  onChange: (next: GithubIssuesConfig) => void;
}): React.JSX.Element {
  const { val, edit, commit } = useDraftText();
  const hintId = useId();
  // Shown only while the field is blank, as typed: a filled-in Repository is what the
  // sweep names, so there is nothing to explain.
  const hint = resolution && !val("repo", cfg.repo).trim() ? repositoryHint(resolution) : null;

  // Three mutually exclusive answers to one question, so they are one radio group rather
  // than two checkboxes. As checkboxes the pair that selects NOTHING is reachable, and
  // the schema refuses it - which would mean a panel that lets you build a config it then
  // rejects, with the explanation arriving as a validation error.
  const assignee = cfg.assignedToMe ? "me" : cfg.unassignedOnly ? "nobody" : "any";

  return (
    <div className="ts-fields">
      {/* A div rather than the wrapping label the other fields use, so the hint describes the
          input instead of becoming part of its name. */}
      <div className="ts-field">
        <label className="ts-field-label" htmlFor={`${hintId}-input`}>Repository (optional)</label>
        <input
          id={`${hintId}-input`}
          className="field-input mono"
          placeholder="owner/repo - blank uses the checkout"
          value={val("repo", cfg.repo)}
          aria-describedby={hint ? hintId : undefined}
          onChange={(e) => edit("repo", e.target.value)}
          onBlur={() => commit("repo", (v) => onChange({ ...cfg, repo: v.trim() }))}
        />
        {hint && (
          <span id={hintId} className={resolution?.ok ? "settings-hint ts-repo-hint" : "settings-warn ts-repo-hint"}>
            {hint}
          </span>
        )}
      </div>

      <label className="ts-field">
        <span className="ts-field-label">Labels (any of)</span>
        <input
          className="field-input mono"
          placeholder="bug, good first issue"
          value={val("labelsAny", cfg.labelsAny.join(", "))}
          onChange={(e) => edit("labelsAny", e.target.value)}
          onBlur={() =>
            commit("labelsAny", (v) => onChange({ ...cfg, labelsAny: splitList(v) }))
          }
        />
      </label>

      <label className="ts-field">
        <span className="ts-field-label">Milestone (optional)</span>
        <input
          className="field-input mono"
          value={val("milestone", cfg.milestone ?? "")}
          onChange={(e) => edit("milestone", e.target.value)}
          onBlur={() =>
            commit("milestone", (v) => onChange({ ...cfg, milestone: v.trim() || null }))
          }
        />
      </label>

      <label className="ts-field">
        <span className="ts-field-label">Issues per sweep</span>
        <input
          className="field-input"
          type="number"
          min={1}
          max={200}
          value={cfg.limit}
          onChange={(e) => onChange({ ...cfg, limit: Number(e.target.value) || cfg.limit })}
        />
      </label>

      <fieldset className="ts-radios">
        <legend>Assignee</legend>
        {(
          [
            ["any", "Anyone - every open issue the filters match"],
            ["me", "Assigned to me"],
            ["nobody", "Unassigned - the up-for-grabs sweep"],
          ] as const
        ).map(([value, text]) => (
          <label className="alert-row" key={value}>
            <Tooltip label={`Sweep issues: ${text}`}>
              <input
                type="radio"
                name="ts-assignee"
                checked={assignee === value}
                onChange={() =>
                  onChange({
                    ...cfg,
                    assignedToMe: value === "me",
                    unassignedOnly: value === "nobody",
                  })
                }
              />
            </Tooltip>
            <span>{text}</span>
          </label>
        ))}
      </fieldset>

      <label className="alert-row ts-check">
        <Tooltip label="Carry each issue's GitHub labels across onto the task this files">
          <input
            type="checkbox"
            checked={cfg.copyLabels}
            onChange={(e) => onChange({ ...cfg, copyLabels: e.target.checked })}
          />
        </Tooltip>
        <span>Copy the issue's GitHub labels onto the task</span>
      </label>

      <div className="ts-prios">
        <p className="settings-group-label">Priority from a label</p>
        <p className="settings-hint">
          The first of these an issue carries decides its priority. An issue carrying none
          takes the source's default below.
        </p>
        {Object.entries(cfg.priorityFrom).map(([label, priority]) => (
          <PriorityRow
            key={label}
            label={label}
            priority={priority}
            onChange={(nextLabel, nextPriority) => {
              const map = { ...cfg.priorityFrom };
              delete map[label];
              map[nextLabel] = nextPriority;
              onChange({ ...cfg, priorityFrom: map });
            }}
            onRemove={() => {
              const map = { ...cfg.priorityFrom };
              delete map[label];
              onChange({ ...cfg, priorityFrom: map });
            }}
          />
        ))}
        <div className="ts-prio-row">
          <input
            className="field-input mono"
            placeholder="a GitHub label, e.g. P0"
            aria-label="Add a label to map"
            value={val("newPrio", "")}
            onChange={(e) => edit("newPrio", e.target.value)}
            onBlur={() =>
              commit("newPrio", (v) => {
                const label = v.trim();
                if (!label || cfg.priorityFrom[label]) return;
                onChange({ ...cfg, priorityFrom: { ...cfg.priorityFrom, [label]: "high" } });
              })
            }
          />
          <span className="settings-hint ts-prio-hint">added as High - change it after</span>
        </div>
      </div>
    </div>
  );
}

/**
 * The kind-specific half of a jira source.
 *
 * The site, query path, and filter carry the whole configuration because everything
 * else a Jira query needs is already IN the JQL, and re-expressing project/status/assignee
 * as controls beside it would give two places to say one thing. The credential is
 * deliberately not here: it is either the operator's `jira` CLI / environment credential or
 * UpstartClaw's existing interactive authentication, so this panel stores no secret.
 */
function JiraFields({
  cfg,
  onChange,
}: {
  cfg: JiraConfig;
  onChange: (next: JiraConfig) => void;
}): React.JSX.Element {
  const { val, edit, commit } = useDraftText();

  return (
    <div className="ts-fields">
      <label className="ts-field">
        <span className="ts-field-label">Jira site</span>
        <input
          className="field-input mono"
          placeholder="your-org.atlassian.net"
          value={val("site", cfg.site)}
          onChange={(e) => edit("site", e.target.value)}
          onBlur={() => commit("site", (v) => onChange({ ...cfg, site: v.trim() }))}
        />
      </label>

      <label className="ts-field">
        {/* PAGE size, not a per-sweep cap: a sweep walks pages until the filter is exhausted,
            because a filter read only as its first page can never reach its own tail. What is
            actually FILED is bounded by "Most tasks per sweep" above. */}
        <span className="ts-field-label">Issues per page</span>
        <Tooltip label={cfg.queryVia === "acli"
          ? "acli chooses its page size automatically and reads up to the sweep ceiling. Narrow the JQL to reduce the work it reads"
          : "How many issues one request asks Jira for. A sweep keeps asking until the filter is exhausted, so this is a request size rather than a limit on what it finds"}>
          <input
            className="field-input"
            type="number"
            min={1}
            max={200}
            disabled={cfg.queryVia === "acli"}
            value={cfg.limit}
            onChange={(e) => onChange({ ...cfg, limit: Number(e.target.value) || cfg.limit })}
          />
        </Tooltip>
      </label>

      <label className="ts-field ts-field-wide">
        <span className="ts-field-label">Query via</span>
        <Tooltip label="Choose local Jira credentials, Atlassian CLI OAuth, or the UpstartClaw Claude skill">
          <select
            className="field-input"
            aria-label="How Jira queries are authenticated"
            value={cfg.queryVia}
            onChange={(e) =>
              onChange({ ...cfg, queryVia: e.target.value as JiraConfig["queryVia"] })
            }
          >
            <option value="local">Jira CLI or API token</option>
            <option value="upstartclaw">UpstartClaw Claude skill</option>
            <option value="acli">Atlassian CLI (acli)</option>
          </select>
        </Tooltip>
      </label>

      {cfg.queryVia === "acli" && (
        <p className="settings-hint ts-upstartclaw-note">
          Install acli and sign in from{" "}
          <Tooltip label="Open Setup's Jira checks, which install acli and run its browser sign-in">
            <a href="#/settings/setup">Setup</a>
          </Tooltip>
          , or run{" "}
          <code>acli jira auth login --web</code> yourself. The active acli site must match this
          source's Jira site.
        </p>
      )}

      {cfg.queryVia === "upstartclaw" && (
        <p className="settings-warn ts-upstartclaw-note">
          UpstartClaw runs unattended with your Claude user settings. User-level Claude hooks can
          run on every check and scheduled sweep.
        </p>
      )}

      {/* Last of the inputs rather than second, though it is the most important one: it spans
          the row, so anything after it leaves a half-empty row above - and here it sits
          directly over the warning and the priority switch, which are both about it. */}
      <label className="ts-field ts-field-wide">
        <span className="ts-field-label">JQL filter</span>
        <input
          className="field-input mono"
          placeholder='project = MC AND status = "To Do" ORDER BY created DESC'
          value={val("jql", cfg.jql)}
          onChange={(e) => edit("jql", e.target.value)}
          onBlur={() => commit("jql", (v) => onChange({ ...cfg, jql: v.trim() }))}
        />
      </label>

      <label className="alert-row ts-check">
        <Tooltip label="Take the task's priority from the issue's own Jira priority - Highest and P0 become Blocker, High becomes High, and so on. A name this build doesn't recognise leaves the source's default in place">
          <input
            type="checkbox"
            checked={cfg.priorityFromJira}
            onChange={(e) => onChange({ ...cfg, priorityFromJira: e.target.checked })}
          />
        </Tooltip>
        <span>Take each task's priority from the Jira issue's own</span>
      </label>

      {/* Said here rather than left to the first sweep: an empty filter is a storable
          config that files nothing, which is exactly what a healthy quiet source looks
          like. "Check it works" says the same thing, and this says it before you ask. */}
      {!cfg.jql.trim() && (
        <p className="settings-warn ts-no-jql">
          Without a JQL filter this source sweeps nothing. Paste the query from Jira's
          search bar - <strong>Check it works</strong> below runs it against one issue.
        </p>
      )}
    </div>
  );
}

// ---- writing back to the item a task was swept from ----
//
// The consent surface for the outward direction, and the reason it is a section of its own
// rather than three more checkboxes among the sweep's filters: everything above this point
// only READS somebody else's tracker, and everything in here WRITES to it. A comment on an
// issue is visible to whoever is watching that issue, and closing one moves work in a place
// other people plan around - neither is undone by deleting a row here.
//
// So all three switches ship off, the resolve switch is unreachable until the trigger that
// would fire it is on, and a capability this build does not have renders DISABLED WITH THE
// REASON rather than hidden. That last one matters more than it looks: "this kind cannot do
// that" and "you have not turned that on" are different facts, and a hidden switch makes
// them look identical - so an operator would go looking for a setting that was never there.

/**
 * What a kind can do to the items it swept, as this panel needs to know it.
 *
 * Passed in rather than read off `TASK_SOURCE_KIND_INFO` inside the component, so the
 * disabled-with-a-reason rendering can be exercised against a kind that cannot write back
 * WITHOUT pinning a shipped kind's current flags - those are expected to change as each
 * kind's implementation lands, and a test that read them would go red on a change that made
 * the product strictly better.
 */
export interface WritebackCapabilities {
  canAnnotate: boolean;
  canResolve: boolean;
}

/** One consent switch, with what it does and - when it is unavailable - why. */
function WritebackSwitch({
  label,
  title,
  desc,
  tooltip,
  checked,
  disabledWhy,
  onChange,
}: {
  /** The accessible name. Names the source, so two cards' switches are distinguishable. */
  label: string;
  title: string;
  desc: string;
  tooltip: string;
  checked: boolean;
  /** Why this cannot be turned on right now, or null when it can. */
  disabledWhy: string | null;
  onChange: (next: boolean) => void;
}): React.JSX.Element {
  return (
    <label
      className={`settings-toggle${checked ? " is-on" : ""}${disabledWhy ? " is-unavailable" : ""}`}
    >
      {/* The tooltip goes on saying what the switch WOULD do, even while it cannot be
          pressed. The reason it cannot is in the description instead, because a tooltip on
          a disabled control is the one place a person will not look: they read the label,
          find they cannot click it, and leave. */}
      <Tooltip label={tooltip}>
        <input
          type="checkbox"
          checked={checked}
          disabled={disabledWhy !== null}
          aria-label={label}
          onChange={(e) => onChange(e.target.checked)}
        />
      </Tooltip>
      <span className="settings-toggle-text">
        <span className="settings-toggle-label">{title}</span>
        <span className="settings-toggle-desc">{disabledWhy ?? desc}</span>
      </span>
    </label>
  );
}

/**
 * One source's delivery queue, in one line.
 *
 * `failed` and `unknown` are counted separately all the way to here and are never summed
 * into "problems", because the operator's next move differs: a failure is proof that
 * nothing was written and is safe to retry, while an unknown outcome may already be a
 * comment on somebody's issue. The sentence has to be able to say which.
 */
function queueLine(q: TaskSourceWritebackStatus | undefined): {
  tone: ConsoleTone;
  text: string;
} {
  if (!q) return { tone: "unknown", text: "No queue reported for this source yet." };
  const parts: string[] = [];
  if (q.pending > 0) parts.push(`${q.pending} waiting`);
  if (q.failed > 0) parts.push(`${q.failed} failed`);
  if (q.unknown > 0) parts.push(`${q.unknown} may already have landed`);
  if (q.delivered > 0) parts.push(`${q.delivered} delivered`);
  if (parts.length === 0) return { tone: "off", text: "Nothing written back yet." };
  const tone: ConsoleTone = q.failed > 0 || q.unknown > 0 ? "attention" : "ok";
  return { tone, text: `${parts.join(", ")}.` };
}

/** GitHub's own write-back setting: how `resolve` closes the issue. */
function GithubWritebackFields({
  cfg,
  onChange,
}: {
  cfg: GithubIssuesConfig;
  onChange: (next: GithubIssuesConfig) => void;
}): React.JSX.Element {
  return (
    <div className="ts-fields">
      <label className="ts-field">
        <span className="ts-field-label">Close reason</span>
        <Tooltip label="Which reason GitHub records when an issue is closed by a resolve. Completed for work that shipped; Not planned for work that will not be done">
          <select
            className="harnesses-select"
            aria-label="How a resolved GitHub issue is closed"
            value={cfg.closeReason}
            onChange={(e) =>
              onChange({
                ...cfg,
                closeReason: e.target.value as GithubIssuesConfig["closeReason"],
              })
            }
          >
            <option value="completed">Completed</option>
            <option value="not-planned">Not planned</option>
          </select>
        </Tooltip>
      </label>
    </div>
  );
}

/**
 * Jira's own write-back settings: the status a finished issue should land in, and how the
 * pull request is attached to it.
 *
 * The target status is typed rather than picked from a list because the list is a property
 * of the ISSUE, not of the source: Jira offers the transitions reachable from wherever an
 * issue is standing right now, and every project names "finished" whatever it likes. What
 * this stores is the name to look for; the daemon matches it when the moment comes and
 * refuses with the names actually on offer when it does not fit.
 */
function JiraWritebackFields({
  cfg,
  resolving,
  onChange,
}: {
  cfg: JiraConfig;
  /** Whether auto-resolve is on, which is what makes an empty target status a problem. */
  resolving: boolean;
  onChange: (next: JiraConfig) => void;
}): React.JSX.Element {
  const { val, edit, commit } = useDraftText();
  return (
    <div className="ts-fields">
      <label className="ts-field">
        <span className="ts-field-label">Target status</span>
        <Tooltip label="The status a finished issue should land in, e.g. Done. Matched against the transitions Jira offers from the issue's current status when the moment comes">
          <input
            className="field-input mono"
            placeholder="Done"
            value={val("resolveTransition", cfg.resolveTransition)}
            onChange={(e) => edit("resolveTransition", e.target.value)}
            onBlur={() =>
              commit("resolveTransition", (v) =>
                onChange({ ...cfg, resolveTransition: v.trim() }),
              )
            }
          />
        </Tooltip>
      </label>

      <label className="ts-field">
        <span className="ts-field-label">Link style</span>
        <Tooltip label="A remote link is where somebody looks for what work touched this issue; a comment is what reaches the activity feed and a notification. Both, by default, because they answer different questions">
          <select
            className="harnesses-select"
            aria-label="How the pull request is attached to a Jira issue"
            value={cfg.linkVia}
            onChange={(e) => onChange({ ...cfg, linkVia: e.target.value as JiraConfig["linkVia"] })}
          >
            <option value="both">Remote link and comment</option>
            <option value="remote-link">Remote link only</option>
            <option value="comment">Comment only</option>
          </select>
        </Tooltip>
      </label>

      {cfg.queryVia === "acli" && cfg.linkVia !== "comment" && (
        <p className="settings-hint ts-field-wide">
          acli cannot post a remote link. The comment carries the pull request link instead.
        </p>
      )}

      {/* Said here rather than left to the first delivery, for the reason the empty-JQL
          warning is said above: a stored-but-empty target status is a switch that looks
          configured and refuses every time it fires. */}
      {resolving && !cfg.resolveTransition.trim() && (
        <p className="settings-warn ts-no-transition">
          Without a target status nothing can be resolved. Type the status a finished issue
          should land in, exactly as your project names it.
        </p>
      )}
    </div>
  );
}

/**
 * The write-back consent block: the three switches, the kind's own settings, and the queue.
 *
 * Exported for the same reason `SourceCard` is - the editor is gated on an effect that
 * picks a selection, and a static render runs no effects, so this is the only way any
 * layer below a browser can see it at all.
 */
export function WritebackFields({
  src,
  kindLabel,
  caps,
  queue,
  kindFields,
  busy,
  onChange,
  onRetry,
  onDiscard,
}: {
  src: TaskSourceInstance;
  kindLabel: string;
  caps: WritebackCapabilities;
  queue: TaskSourceWritebackStatus | undefined;
  /** This kind's own write-back settings, composed by the one branch that names a kind. */
  kindFields: React.ReactNode;
  busy: string | null;
  onChange: (next: TaskSourceInstance) => void;
  onRetry: (includeUnknown: boolean) => void;
  onDiscard: () => void;
}): React.JSX.Element {
  const name = nameOf(src, kindLabel);
  const wb = src.writeback;
  const line = queueLine(queue);
  const stuck = (queue?.failed ?? 0) + (queue?.unknown ?? 0);
  const cannotAnnotate = `${kindLabel} cannot write onto its items in this build, so there is nothing to switch on.`;

  return (
    <div className="ts-writeback" data-anchor="task-sources/writeback">
      <p className="settings-group-label">Writing back to the item</p>
      <p className="settings-hint">
        Everything above only <strong>reads</strong> the upstream. These write to it: a
        comment lands on the issue a task was swept from, where whoever filed it will see
        it. All three ship off, and each is only ever about items <em>this</em> source
        swept.
      </p>

      <div className="ts-writeback-switches">
        <WritebackSwitch
          label={`Comment on items from ${name} when a pull request opens`}
          title="Comment when a pull request opens"
          desc="The first pull request linked to a swept task is commented onto its item, once per repository the task touched."
          tooltip="Comment the pull request onto the item as soon as one is linked to the task"
          checked={wb.onPrOpened}
          disabledWhy={caps.canAnnotate ? null : cannotAnnotate}
          onChange={(next) =>
            onChange({ ...src, writeback: { ...wb, onPrOpened: next } })
          }
        />
        <WritebackSwitch
          label={`Comment on items from ${name} when the task completes`}
          title="Comment when the task completes"
          desc="The task's own outcome, and its pull request, are commented onto the item when it finishes."
          tooltip="Comment the outcome onto the item when the task completes"
          checked={wb.onCompleted}
          disabledWhy={caps.canAnnotate ? null : cannotAnnotate}
          onChange={(next) =>
            // Turning the trigger off takes the resolve with it, because the stored shape
            // refuses `resolve` without it - a resolve with nothing to fire it is a switch
            // that would read ON while nothing ever resolved. Dropped here so the panel
            // refuses exactly what the schema refuses, rather than composing a body the
            // daemon rejects and then explaining the rejection.
            onChange({
              ...src,
              writeback: { ...wb, onCompleted: next, resolve: next && wb.resolve },
            })
          }
        />
        <div className="ts-writeback-nested">
          <WritebackSwitch
            label={`Resolve items from ${name} when the task completes`}
            title="Also resolve the item upstream"
            desc="Close the issue, or move the ticket. Held for a settle window first, and cancelled if the task turns out not to be finished."
            tooltip="Mark the item finished upstream once the completion comment's trigger has fired"
            checked={wb.resolve}
            disabledWhy={
              !caps.canResolve
                ? `${kindLabel} cannot mark its items resolved in this build, so there is nothing to switch on.`
                : !wb.onCompleted
                  ? "Turn on the completion comment first - a resolve with nothing to trigger it would never fire."
                  : null
            }
            onChange={(next) => onChange({ ...src, writeback: { ...wb, resolve: next } })}
          />
        </div>
      </div>

      {kindFields}

      <ConsoleState tone={line.tone}>{line.text}</ConsoleState>
      {queue?.lastError && <p className="settings-error ts-error">{queue.lastError}</p>}
      {(queue?.unknown ?? 0) > 0 && (
        <p className="settings-warn ts-writeback-unknown">
          {queue?.unknown} delivery(s) never reported back, so they may already have been
          written. Look at the items upstream before retrying those.
        </p>
      )}

      <div className="ts-actions">
        <Tooltip label="Send the refused deliveries back to the queue. A refusal is proof nothing was written, so this cannot duplicate anything">
          <button
            className="btn"
            disabled={busy !== null || (queue?.failed ?? 0) === 0}
            onClick={() => onRetry(false)}
          >
            {busy === "retry" ? "Retrying…" : "Retry failed"}
          </button>
        </Tooltip>
        <Tooltip label="Also retry the deliveries whose outcome could not be read. Those may already have commented or closed, so check the items upstream first - this is you saying you have">
          <button
            className="btn"
            disabled={busy !== null || stuck === 0}
            onClick={() => onRetry(true)}
          >
            {busy === "retry-unknown" ? "Retrying…" : "Retry including unknown"}
          </button>
        </Tooltip>
        <Tooltip label="Drop this source's whole queue - what is waiting, the record of what was delivered, and the deliveries that were called off. It cannot take back anything already written">
          {/* Live for any source the daemon has answered for, rather than gated on the
              counts beside it. Those four do not include the deliveries that were CALLED
              OFF - a source switched back on, a task that turned out not to be finished -
              and a cancelled row still holds the ledger key that would otherwise swallow
              the same fact as a duplicate if it were ever observed again. So "the counts
              read zero" is not the same as "there is nothing here to drop". */}
          <button className="btn" disabled={busy !== null || !queue} onClick={onDiscard}>
            Discard queue
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

/** One configured source's editor. The overview chooses which source reaches this surface. */
export function SourceCard({
  src,
  kindLabel,
  status,
  queue,
  repos,
  now,
  onChange,
  onRemove,
  state,
  workStreams,
  reassignHighlight,
  syncReviewsInTab = false,
}: {
  src: TaskSourceInstance;
  kindLabel: string;
  status: TaskSourceStatus | undefined;
  /** This source's write-back queue, or undefined before the daemon has answered. */
  queue?: TaskSourceWritebackStatus;
  repos: string[];
  now: number;
  onChange: (next: TaskSourceInstance) => void;
  onRemove: () => void;
  state: TaskSourcesState;
  /** Shared Work streams catalogue when the preview flag is on (View 27). */
  workStreams?: WorkStreamsPickerContext;
  /** Reassignment prompt when opened from a Work stream Delete refusal (View 17 -> View 27). */
  reassignHighlight?: TaskSourceReassignHighlight | null;
  syncReviewsInTab?: boolean;
}): React.JSX.Element {
  const { val, edit, commit, draft } = useDraftText();
  const geminiEnabled = useFeatureFlag(GEMINI_INTEGRATION_FLAG_ID);
  const mappingEditor = useFeatureFlag(GITHUB_KIND_MAPPING_EDITOR_FLAG_ID);
  const workStreamsEnabled = workStreams?.enabled === true;
  const savedWorkStreamId = src.defaults.workStreamId ?? null;
  const savedWorkStream = useMemo(() => {
    if (!workStreamsEnabled || !savedWorkStreamId) return null;
    return (
      workStreams.openStreams.find((s) => s.id === savedWorkStreamId) ??
      workStreams.streamsById.get(savedWorkStreamId) ??
      null
    );
  }, [workStreamsEnabled, workStreams, savedWorkStreamId]);
  const retainedArchivedStream =
    savedWorkStream !== null && savedWorkStream.archivedAt !== null ? savedWorkStream : null;
  const ensureStreamDetail = workStreams?.ensureStreamDetail;
  useEffect(() => {
    if (!workStreamsEnabled || !savedWorkStreamId || savedWorkStream || !ensureStreamDetail) return;
    void ensureStreamDetail(savedWorkStreamId);
  }, [workStreamsEnabled, savedWorkStreamId, savedWorkStream, ensureStreamDetail]);
  const isReassignHighlighted =
    workStreamsEnabled &&
    reassignHighlight !== null &&
    reassignHighlight !== undefined &&
    reassignHighlight.sourceId === src.id &&
    savedWorkStreamId === reassignHighlight.streamId;
  const [busy, setBusy] = useState<string | null>(null);
  /**
   * Whether the discard confirm is up.
   *
   * A confirm rather than a straight press, unlike "Forget seen items" beside it, because
   * the two undo different things. Forgetting seen items makes a sweep file more; this
   * drops deliveries that have not happened yet, and the comment they would have posted
   * never appears - with nothing left to say it was owed.
   */
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  /**
   * What the last action answered, and whether that answer was a PROBLEM.
   *
   * The tone is carried rather than inferred because these three buttons answer in three
   * different voices - a sweep report, a preflight verdict, a confirmation - and the one
   * that matters most is a preflight naming a credential to go and fix. Rendered in the same
   * dim hint colour as "Forgotten - the next sweep will file these items again", it read as
   * reassurance.
   */
  const [note, setNote] = useState<{ say: string; problem: boolean } | null>(null);
  const noteRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (note) noteRef.current?.scrollIntoView({ block: "nearest" });
  }, [note]);

  async function run(
    what: string,
    fn: () => Promise<{ say: string; problem: boolean }>,
  ): Promise<void> {
    setBusy(what);
    setNote(null);
    const said = await fn();
    setBusy(null);
    setNote(said);
  }

  /**
   * This kind's two bespoke field groups, chosen ONCE.
   *
   * One branch producing both halves rather than two branches producing one each: the
   * sweep filters and the write-back settings render in different places on the card, and
   * splitting the choice would give this panel two lists of kinds to keep in step - which
   * is exactly the parallel source of truth the registry exists to remove.
   */
  const kindFields: { sweep: React.ReactNode; writeback: React.ReactNode; defaults?: React.ReactNode } =
    src.kind === "github-issues"
      ? {
          sweep: (
            <GithubFields
              cfg={githubConfigOf(src)}
              resolution={state.view?.repositories.find((r) => r.sourceId === src.id)?.resolution}
              onChange={(config) => onChange({ ...src, config })}
            />
          ),
          writeback: (
            <GithubWritebackFields
              cfg={githubConfigOf(src)}
              onChange={(config) => onChange({ ...src, config })}
            />
          ),
          defaults: mappingEditor && (
            <GithubKindMapping
              mapping={githubConfigOf(src).kindMapping}
              onChange={(kindMapping) => onChange({ ...src, config: { ...githubConfigOf(src), kindMapping } })}
            />
          ),
        }
      : src.kind === "jira"
        ? {
            sweep: (
              <JiraFields
                cfg={jiraConfigOf(src)}
                onChange={(config) => onChange({ ...src, config })}
              />
            ),
            writeback: (
              <JiraWritebackFields
                cfg={jiraConfigOf(src)}
                resolving={src.writeback.resolve}
                onChange={(config) => onChange({ ...src, config })}
              />
            ),
          }
        : { sweep: null, writeback: null };

  return (
    <div
      className={`ts-card ts-editor${isReassignHighlighted ? " is-hl" : ""}`}
      data-anchor={`task-sources/source:${src.id}`}
    >
      <div className="ts-head">
        <label className="skill-switch">
          <Tooltip
            label={
              src.enabled
                ? "Enabled - this source sweeps on its schedule. Click to pause it."
                : "Paused - this source never sweeps. Click to enable it."
            }
          >
            <input
              type="checkbox"
              checked={src.enabled}
              aria-label={`Sweep ${nameOf(src, kindLabel)} on a schedule`}
              onChange={(e) => onChange({ ...src, enabled: e.target.checked })}
            />
          </Tooltip>
        </label>
        <input
          className="field-input ts-name"
          placeholder={kindLabel}
          aria-label="What to call this source"
          value={val("label", src.label)}
          onChange={(e) => edit("label", e.target.value)}
          onBlur={() => commit("label", (v) => onChange({ ...src, label: v.trim().slice(0, 80) }))}
        />
        {!src.enabled && <span className="ws-pill-muted">Disabled</span>}
        {isReassignHighlighted && <span className="ws-pill-att">Needs reassignment</span>}
        <span className="skill-badge">{kindLabel}</span>
      </div>

      <p className={`ts-status${status?.lastError ? " ts-status-failed" : ""}`}>
        {statusLine(status, now)}
        {status && status.seenCount > 0 && ` ${status.seenCount} item(s) already filed.`}
      </p>
      {status?.lastError && <p className="settings-error ts-error">{status.lastError}</p>}

      <div className="ts-fields">
        {/* A div rather than a label: the control is a combobox plus the button that
            commits it, and a label wrapping two controls names neither. The combobox has
            no blur of its own to commit on, so the button is what says "I meant that
            path" - and it stays disabled until the text actually differs from what is
            stored, so it never invites a no-op write. */}
        <div className="ts-field ts-field-wide">
          <span className="ts-field-label">Files tasks against</span>
          <div className="ts-repo-row">
            <RepoCombobox
              repos={repos}
              value={val("repoRoot", src.repoRoot)}
              onChange={(v) => edit("repoRoot", v)}
            />
            <Tooltip label="Commit this checkout as the repo swept tasks are filed against">
              <button
                className="btn"
                disabled={!draft.repoRoot?.trim() || draft.repoRoot.trim() === src.repoRoot}
                onClick={() => commit("repoRoot", (v) => onChange({ ...src, repoRoot: v.trim() }))}
              >
                Set repo
              </button>
            </Tooltip>
          </div>
        </div>

        <label className="ts-field">
          <span className="ts-field-label">Sweep every (minutes)</span>
          <input
            className="field-input"
            type="number"
            min={minutesOf(MIN_SWEEP_INTERVAL_MS)}
            max={minutesOf(MAX_SWEEP_INTERVAL_MS)}
            value={minutesOf(src.intervalMs)}
            onChange={(e) => {
              const mins = Number(e.target.value);
              if (!Number.isFinite(mins) || mins <= 0) return;
              onChange({ ...src, intervalMs: mins * 60_000 });
            }}
          />
        </label>

        <label className="ts-field">
          <span className="ts-field-label">Most tasks per sweep</span>
          <input
            className="field-input"
            type="number"
            min={1}
            max={200}
            value={src.maxPerSweep}
            onChange={(e) =>
              onChange({ ...src, maxPerSweep: Number(e.target.value) || src.maxPerSweep })
            }
          />
        </label>
      </div>

      {/* The one place a kind is named in this panel, because a field group is bespoke JSX
          and cannot come off a registry the way the label, the blurb and the preflight
          sentence do. Everything else here is kind-agnostic on purpose - including the
          write-back block below, which takes its kind's own settings from the SAME branch
          rather than opening a second one. */}
      {kindFields.sweep}
      {syncReviewsInTab ? <TaskSourceSyncSetting src={src} onChange={onChange} tabbed /> : (
        <InlineTaskSourceSync src={src} state={state} onChange={onChange} />
      )}

      <div className="ts-defaults">
        <p className="settings-group-label">What a swept task looks like</p>
        <label className={`settings-toggle${src.defaults.enabled ? " is-on" : ""}`}>
          <Tooltip label="Set whether Foreman's backlog autopilot may automatically schedule tasks filed by this source">
            <input
              type="checkbox"
              checked={src.defaults.enabled}
              aria-label="Allow backlog autopilot to schedule swept tasks"
              onChange={(e) =>
                onChange({
                  ...src,
                  defaults: { ...src.defaults, enabled: e.target.checked },
                })
              }
            />
          </Tooltip>
          <span className="settings-toggle-text">
            <span className="settings-toggle-label">Allow backlog autopilot</span>
            <span className="settings-toggle-desc">
              On, Foreman may schedule tasks filed by this source. Off, new tasks arrive
              parked for review; you can enable or launch them manually.
            </span>
          </span>
        </label>
        <div className="ts-fields">
          <label className="ts-field">
            <span className="ts-field-label">Agent</span>
            <Tooltip label="Which harness a task swept by this source is dispatched to. Inherit follows this kind's row on Settings - Models, read as each row is filed.">
              <select
                className="harnesses-select"
                aria-label="Agent for tasks this source files"
                value={src.defaults.agent ?? ""}
                onChange={(e) =>
                  onChange({
                    ...src,
                    defaults: {
                      ...src.defaults,
                      agent: (e.target.value || null) as AgentType | null,
                    },
                  })
                }
              >
                <option value="">Inherit - this kind's agent</option>
                {pickableAgentTypes(geminiEnabled, src.defaults.agent).map((a) => (
                  <option key={a} value={a}>
                    {AGENT_IDENTITY[a].label}
                  </option>
                ))}
              </select>
            </Tooltip>
          </label>

          <label className="ts-field">
            <span className="ts-field-label">Kind</span>
            <Tooltip label="What a swept task is asked to produce">
              <select
                className="harnesses-select"
                value={src.defaults.kind}
                onChange={(e) =>
                  onChange({
                    ...src,
                    defaults: { ...src.defaults, kind: e.target.value as TaskKind },
                  })
                }
              >
                {/* Off the tuple, for the reason the Recurring Mission editor's twin is:
                    these two hand-wrote their options, in two different wordings, and a
                    hand-written list silently stops offering a kind rather than failing
                    to compile when one is added. Sentence case is gone with them - the
                    labels are the lowercase words the task itself carries. */}
                {BACKLOG_TASK_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {`${TASK_KIND_INFO[kind].label} - ${TASK_KIND_INFO[kind].purpose}`}
                  </option>
                ))}
              </select>
            </Tooltip>
          </label>

          <label className="ts-field">
            <span className="ts-field-label">Priority</span>
            <Tooltip label="Priority given to a swept task that no label above matched">
              <select
                className="harnesses-select"
                value={src.defaults.priority ?? ""}
                onChange={(e) =>
                  onChange({
                    ...src,
                    defaults: {
                      ...src.defaults,
                      priority: (e.target.value || null) as TaskPriority | null,
                    },
                  })
                }
              >
                <option value="">Unset</option>
                {TASK_PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {PRIORITY_LABELS[p]}
                  </option>
                ))}
              </select>
            </Tooltip>
          </label>

          {workStreamsEnabled && workStreams && (
            <div className="ts-field">
              <span className="ts-field-label">Default work stream</span>
              <WorkStreamCombobox
                ariaLabel="Default work stream"
                value={savedWorkStreamId}
                openStreams={workStreams.openStreams}
                streamsById={workStreams.streamsById}
                totals={workStreams.totals}
                hasMoreOpen={workStreams.hasMoreOpen}
                loadingMoreOpen={workStreams.loadingMoreOpen}
                openLoadError={workStreams.openLoadError}
                attention={isReassignHighlighted}
                focusOnMount={isReassignHighlighted}
                onLoadMoreOpen={workStreams.onLoadMoreOpen}
                onChange={(streamId) =>
                  onChange({
                    ...src,
                    defaults: { ...src.defaults, workStreamId: streamId },
                  })
                }
              />
            </div>
          )}

          <label className="ts-field ts-field-wide">
            <span className="ts-field-label">Labels on every swept task</span>
            <input
              className="field-input mono"
              placeholder="swept, triage"
              value={val("labels", src.defaults.labels.join(", "))}
              onChange={(e) => edit("labels", e.target.value)}
              onBlur={() =>
                commit("labels", (v) =>
                  onChange({ ...src, defaults: { ...src.defaults, labels: splitList(v) } }),
                )
              }
            />
          </label>
        </div>
        {isReassignHighlighted && reassignHighlight && (
          <p className="settings-hint ts-ws-reassign-note" role="status">
            {!src.enabled
              ? "Retained while disabled so re-enabling keeps routing intact. "
              : ""}
            Change to Default or another open stream to allow deleting “
            {reassignHighlight.streamName}”.
          </p>
        )}
        {retainedArchivedStream && (
          <div className="ws-warn-inline" role="status">
            <Icon icon={AlertTriangle} size="sm" />
            <span>
              <strong>{retainedArchivedStream.name} is archived.</strong> Keeping it will
              automatically reopen that stream the next time this source imports a task - or choose
              an open stream or Default now.
            </span>
          </div>
        )}
      </div>

      {kindFields.defaults}
      <WritebackFields
        src={src}
        kindLabel={kindLabel}
        caps={TASK_SOURCE_KIND_INFO[src.kind]}
        queue={queue}
        kindFields={kindFields.writeback}
        busy={busy}
        onChange={onChange}
        onRetry={(includeUnknown) =>
          void run(includeUnknown ? "retry-unknown" : "retry", async () => {
            const moved = await state.retryWriteback(src.id, includeUnknown);
            if (moved === null) return { say: "That retry could not run.", problem: true };
            return {
              say:
                moved === 0
                  ? "Nothing was waiting to be retried."
                  : `${moved} delivery(s) back in the queue.`,
              problem: false,
            };
          })
        }
        onDiscard={() => setConfirmDiscard(true)}
      />

      {/* The card's OWN actions, ruled off from the write-back block above them. Without
          the rule the two rows read as one strip of six buttons, and "Discard queue" sits
          a few pixels from "Forget seen items" - two undo gestures with different blast
          radii, which is exactly the pair that must not look like siblings. */}
      <div className="ts-actions ts-card-actions">
        <Tooltip label="Run this source's sweep right now, without waiting for its schedule">
          <button
            className="btn"
            disabled={busy !== null || status?.sweeping}
            onClick={() =>
              void run("sweep", async () => {
                const r = await state.sweep(src.id);
                if (!r) return { say: "The sweep could not run.", problem: true };
                if (r.error) return { say: r.error, problem: true };
                const bits = [`filed ${r.filed}`, `${r.alreadySeen} already filed`];
                if (r.sync) bits.push(`${r.sync.updated} updated`, `${r.sync.unchanged} unchanged`,
                  `${r.sync.conflicted} need review`, `${r.sync.skipped} not refreshed`);
                if (r.overCap > 0) bits.push(`${r.overCap} left for the next sweep`);
                if (r.refused.length > 0) bits.push(`${r.refused.length} refused`);
                // A refusal is a problem even though the sweep itself worked: those rows
                // were not filed, and nothing else on this card says so.
                return { say: `Swept: ${bits.join(", ")}.`, problem: r.refused.length > 0 };
              })
            }
          >
            {busy === "sweep" ? "Sweeping…" : "Sweep now"}
          </button>
        </Tooltip>
        <Tooltip label="Check this source's upstream is reachable and its filters return something">
          <button
            className="btn"
            disabled={busy !== null}
            onClick={() =>
              void run("preflight", async () => {
                const problem = await state.preflight(src.id);
                // The success sentence comes off the KIND, because what was proved differs
                // per upstream: this used to name `gh` and the repo's issues, which a Jira
                // source would have claimed while never going near either.
                return problem === null
                  ? { say: TASK_SOURCE_KIND_INFO[src.kind].preflightOk, problem: false }
                  : { say: problem, problem: true };
              })
            }
          >
            {busy === "preflight" ? "Checking…" : "Check it works"}
          </button>
        </Tooltip>
        <Tooltip label="Everything this source has filed becomes fileable again">
          <button
            className="btn"
            disabled={busy !== null || (status?.seenCount ?? 0) === 0}
            onClick={() =>
              void run("forget", async () => {
                await state.forget(src.id);
                return {
                  say: "Forgotten - the next sweep will file these items again.",
                  problem: false,
                };
              })
            }
          >
            {busy === "forget" ? "Forgetting…" : "Forget seen items"}
          </button>
        </Tooltip>
        <Tooltip label="Delete this task source">
          <button
            type="button"
            className="btn btn-danger"
            onClick={onRemove}
            aria-label={`Delete source: ${nameOf(src, kindLabel)}`}
          >
            Delete source
          </button>
        </Tooltip>
      </div>
      {/* What a source action just answered, BELOW them - because the card is
          taller than the pane and the buttons are at the bottom of it, so a note at the top
          put the answer off screen above the question. That is worst for the one sentence
          that has to be read: preflight naming the credential to go and fix. `lastError`
          stays up with the status line, since that is health rather than an answer. */}
      {note && (
        <p ref={noteRef} className={`${note.problem ? "settings-error" : "settings-hint"} ts-note`}>{note.say}</p>
      )}

      {/* Through `<Overlay>` rather than `window.confirm`, for the reason the workflow
          builder's removals went the same way: the registry never sees a native prompt, so
          while one is up the app believes nothing is open and the fleet's own key handler
          is still live behind it. */}
      {confirmDiscard && (
        <Overlay
          id={OVERLAY_IDS.taskSourceWritebackDiscard}
          onClose={() => setConfirmDiscard(false)}
          className="modal ts-discard-modal"
          role="dialog"
          ariaLabel={`Discard ${nameOf(src, kindLabel)}'s write-back queue`}
          closable={busy === null}
        >
          <header className="modal-head">
            <h3>Discard this queue?</h3>
          </header>
          <div className="modal-body">
            <p>
              Everything <strong>{nameOf(src, kindLabel)}</strong> still owes its items is
              dropped, along with the record of what it already delivered. The comments and
              closes that were waiting never happen, and nothing afterwards remembers they
              were owed.
            </p>
            <p className="settings-hint">
              What has already been written upstream stays written - this cannot take a
              comment back. The switches above are left exactly as they are; turn them off
              first if the queue is filling up faster than you want it to.
            </p>
          </div>
          <footer className="modal-foot">
            <Tooltip label="Leave the queue alone">
              <button
                className="btn btn-ghost"
                type="button"
                disabled={busy !== null}
                onClick={() => setConfirmDiscard(false)}
              >
                Cancel
              </button>
            </Tooltip>
            <Tooltip label="Drop every delivery this source is holding">
              <button
                data-dialog-default
                className="btn btn-danger"
                type="button"
                disabled={busy !== null}
                onClick={() =>
                  void run("discard", async () => {
                    const gone = await state.discardWriteback(src.id);
                    setConfirmDiscard(false);
                    if (gone === null) return { say: "The queue could not be discarded.", problem: true };
                    return { say: `Discarded ${gone} delivery(s).`, problem: false };
                  })
                }
              >
                {busy === "discard" ? "Discarding…" : "Discard queue"}
              </button>
            </Tooltip>
          </footer>
        </Overlay>
      )}
    </div>
  );
}

type SourceFilter = "all" | "healthy" | "attention" | "pending" | "paused";
type SourceHealth = Exclude<SourceFilter, "all">;

function sourceHealth(src: TaskSourceInstance, status: TaskSourceStatus | undefined): SourceHealth {
  if (!src.enabled) return "paused";
  if (status?.lastError) return "attention";
  if (!status || status.lastSweepAt === null) return "pending";
  return "healthy";
}

interface SourceDirectoryFilters {
  health: SourceFilter;
  query: string;
  kind: TaskSourceKind | "all";
}

/**
 * How many sources are in each health, for the metrics strip and the filter chips.
 *
 * One function because the two read the same four numbers and sit a few pixels apart: a
 * strip saying "1 needs attention" over a chip saying "Attention 0" is the kind of
 * disagreement nobody reports and everybody distrusts.
 */
function healthCounts(
  sources: TaskSourceInstance[],
  statuses: Map<string, TaskSourceStatus>,
): Record<SourceHealth, number> {
  return sources.reduce(
    (all, src) => {
      all[sourceHealth(src, statuses.get(src.id))] += 1;
      return all;
    },
    { healthy: 0, attention: 0, pending: 0, paused: 0 },
  );
}

/** Status rows by source id - the join every health question needs. */
function statusesById(statuses: TaskSourceStatus[]): Map<string, TaskSourceStatus> {
  return new Map(statuses.map((s) => [s.sourceId, s]));
}

function SourceDirectory({
  sources,
  kinds,
  statuses,
  filters,
  selectedId,
  onFiltersChange,
  restoreFocusId,
  onFocusRestored,
  onSelect,
}: {
  sources: TaskSourceInstance[];
  kinds: { kind: TaskSourceKind; label: string; blurb: string }[];
  statuses: TaskSourceStatus[];
  filters: SourceDirectoryFilters;
  /** Which source the editor beside this list is showing, so the row can say it is the one. */
  selectedId: string | null;
  onFiltersChange: (filters: SourceDirectoryFilters) => void;
  restoreFocusId: string | null;
  onFocusRestored: () => void;
  onSelect: (id: string) => void;
}): React.JSX.Element {
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const directoryRef = useRef<HTMLDivElement>(null);
  const byId = statusesById(statuses);
  const counts = healthCounts(sources, byId);
  const needle = filters.query.trim().toLowerCase();
  const visible = sources.filter((src) => {
    const status = byId.get(src.id);
    const label = kinds.find((k) => k.kind === src.kind)?.label ?? src.kind;
    const matchesFilter = filters.health === "all" || sourceHealth(src, status) === filters.health;
    const matchesKind = filters.kind === "all" || src.kind === filters.kind;
    const haystack = `${nameOf(src, label)} ${label} ${src.repoRoot}`.toLowerCase();
    return matchesFilter && matchesKind && (!needle || haystack.includes(needle));
  });

  useEffect(() => {
    if (!restoreFocusId) return;
    const row = rowRefs.current.get(restoreFocusId);
    if (row) row.focus();
    else directoryRef.current?.focus();
    onFocusRestored();
  }, [onFocusRestored, restoreFocusId]);

  return (
    <>
      <div className="ts-directory-tools">
        <input
          className="field-input"
          value={filters.query}
          placeholder="Search sources, repositories or types…"
          aria-label="Search task sources"
          onChange={(e) => onFiltersChange({ ...filters, query: e.target.value })}
        />
        <Tooltip label="Show only sources of one type">
          <select className="harnesses-select" value={filters.kind} aria-label="Filter task sources by type" onChange={(e) => onFiltersChange({ ...filters, kind: e.target.value as TaskSourceKind | "all" })}>
            <option value="all">All types</option>
            {kinds.map((k) => <option key={k.kind} value={k.kind}>{k.label}</option>)}
          </select>
        </Tooltip>
      </div>
      <div className="ts-filters" aria-label="Filter task sources by health">
        {([
          ["all", `All ${sources.length}`, "Show every configured source"],
          ["healthy", `Healthy ${counts.healthy}`, "Show only sources whose last sweep succeeded"],
          ["attention", `Attention ${counts.attention}`, "Show only sources whose last sweep failed"],
          ["pending", `Pending ${counts.pending}`, "Show only sources that have never swept"],
          ["paused", `Paused ${counts.paused}`, "Show only sources that are switched off"],
        ] as const).map(([id, label, hint]) => (
          <Tooltip key={id} label={hint}>
            <button
              className={filters.health === id ? "is-active" : ""}
              aria-pressed={filters.health === id}
              onClick={() => onFiltersChange({ ...filters, health: id })}
            >
              {label}
            </button>
          </Tooltip>
        ))}
      </div>

      <div ref={directoryRef} className="ts-directory" role="list" aria-label="Configured task sources" tabIndex={-1}>
        {visible.map((src) => {
          const status = byId.get(src.id);
          const kindLabel = kinds.find((k) => k.kind === src.kind)?.label ?? src.kind;
          const health = sourceHealth(src, status);
          const healthText = health === "attention" ? "Failed" : health === "paused" ? "Paused" : status?.sweeping ? "Sweeping" : health === "pending" ? status ? "Never swept" : "No status" : "Healthy";
          return (
            <div className="ts-directory-item" role="listitem" key={src.id}>
              <Tooltip
                label={`Open ${nameOf(src, kindLabel)} - ${healthText.toLowerCase()} - ${src.repoRoot}`}
              >
                <button
                  ref={(node) => {
                    if (node) rowRefs.current.set(src.id, node);
                    else rowRefs.current.delete(src.id);
                  }}
                  className={`ts-directory-row${selectedId === src.id ? " is-active" : ""}`}
                  // The editor beside this list shows what the row names, so the row is
                  // "current" rather than "selected": one of a set of destinations, the
                  // way a nav item is, not a checkbox.
                  aria-current={selectedId === src.id}
                  onClick={() => onSelect(src.id)}
                >
                  <span className="ts-directory-main"><strong>{nameOf(src, kindLabel)}</strong><span>{kindLabel} · {repoLeaf(src.repoRoot)} · every {minutesOf(src.intervalMs)} min</span></span>
                  <span className={`ts-health ts-health-${health}`}><i />{healthText}</span>
                </button>
              </Tooltip>
            </div>
          );
        })}
        {visible.length === 0 && <p className="ts-directory-empty">No sources match these filters.</p>}
      </div>
    </>
  );
}

const SOURCE_DETAIL_TABS = ["configuration", "review"] as const;
type SourceDetailTab = (typeof SOURCE_DETAIL_TABS)[number];

function SourceDetail(props: ComponentProps<typeof SourceCard>) {
  const { src, kindLabel, state } = props;
  const enabled = useFeatureFlag(TASK_SOURCE_SYNC_REVIEW_FLAG_ID);
  const [active, setActive] = useState<SourceDetailTab>("configuration");
  const id = useId();
  const buttons = useRef<Partial<Record<SourceDetailTab, HTMLButtonElement | null>>>({});
  const reviews = (state.view?.sync ?? []).filter((review) => review.sourceId === src.id);
  const pendingCount = reviews.filter(pendingSourceReview).length;
  if (!enabled && active === "review") setActive("configuration");

  return (
    <>
      {enabled && <div className="settings-tabs ts-detail-tabs" role="tablist" aria-label={nameOf(src, kindLabel)}>
        {SOURCE_DETAIL_TABS.map((tab) => (
          <Tooltip key={tab} label={tab === "configuration" ? "Configure this task source" : "Review updates for linked backlog items"}>
            <button type="button" className={`settings-tab${active === tab ? " is-active" : ""}`}
              role="tab" id={`${id}-${tab}`} aria-selected={active === tab} aria-controls={`${id}-${tab}-panel`}
              tabIndex={active === tab ? 0 : -1}
              ref={(button) => { buttons.current[tab] = button; }}
              onClick={() => setActive(tab)}
              onKeyDown={(event) => {
                let next: SourceDetailTab;
                switch (event.key) {
                  case "Home": next = "configuration"; break;
                  case "End": next = "review"; break;
                  case "ArrowLeft":
                  case "ArrowRight": next = tab === "configuration" ? "review" : "configuration"; break;
                  default: return;
                }
                event.preventDefault();
                setActive(next);
                buttons.current[next]?.focus();
              }}>
              {tab === "configuration" ? "Configuration" : <>Sync review {pendingCount > 0 && <span className="ts-count">{pendingCount}</span>}</>}
            </button>
          </Tooltip>
        ))}
      </div>}
      <div id={`${id}-configuration-panel`} role={enabled ? "tabpanel" : undefined}
        aria-labelledby={enabled ? `${id}-configuration` : undefined} hidden={enabled && active !== "configuration"}>
        <SourceCard {...props} syncReviewsInTab={enabled} />
      </div>
      {enabled && <div id={`${id}-review-panel`} role="tabpanel" aria-labelledby={`${id}-review`}
        hidden={active !== "review"} tabIndex={0}>
        <TaskSourceSync src={src} sourceName={nameOf(src, kindLabel)} reviews={reviews}
          operation={state.syncOperations.get(src.id)} resolveReviews={state.resolveSyncReviews} />
      </div>}
    </>
  );
}

export function TaskSourcesPanel({
  state,
  workStreams,
  jumpAnchor = null,
  jumpRequestId = null,
  reassignHighlight = null,
}: {
  state: TaskSourcesState;
  /** Shared Work streams catalogue when the preview flag is on (View 27). */
  workStreams?: WorkStreamsPickerContext;
  /** Optional anchor jump (e.g. `task-sources/source:<id>` from Work stream Delete refusal). */
  jumpAnchor?: string | null;
  jumpRequestId?: number | null;
  /** Optional reassignment highlight context from Work stream Delete refusal. */
  reassignHighlight?: TaskSourceReassignHighlight | null;
}): React.JSX.Element {
  const { view, save, error } = state;
  const [repos, setRepos] = useState<string[]>([]);
  const [draftRepo, setDraftRepo] = useState("");
  const [draftKind, setDraftKind] = useState<TaskSourceKind | "">("");
  const [adding, setAdding] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [restoreFocusId, setRestoreFocusId] = useState<string | null>(null);
  const [directoryFilters, setDirectoryFilters] = useState<SourceDirectoryFilters>({
    health: "all",
    query: "",
    kind: "all",
  });

  useEffect(() => {
    void fetchRepos().then(setRepos);
  }, []);

  const viewSources = view?.sources;
  // Memoized so the selection effects below follow the list, not every render before the
  // first poll answers.
  const sources = useMemo(() => viewSources ?? [], [viewSources]);
  const kinds = view?.kinds ?? [];
  // Same stale-closure guard as the Foreman panel's: `add` does a server round-trip while
  // the view polls underneath it, so the write must extend whatever is in force when it
  // lands rather than what was on screen when the button was clicked.
  const viewRef = useRef(view);
  viewRef.current = view;
  const now = Date.now();
  const kind = draftKind || kinds[0]?.kind;
  const counts = healthCounts(sources, statusesById(view?.status ?? []));

  function replace(next: TaskSourceInstance): void {
    if (!view) return;
    void save(view.sources.map((s) => (s.id === next.id ? next : s)), view.revision);
  }

  function remove(id: string): void {
    if (!view) return;
    void save(view.sources.filter((s) => s.id !== id), view.revision);
  }

  async function add(): Promise<void> {
    const path = draftRepo.trim();
    if (!path || !kind || adding || !view) return;
    setAdding(true);
    setAddError(null);
    // Resolved before the source is minted, so a typo cannot enter a config that would
    // then be refused wholesale on every later edit to any OTHER source in the list.
    const res = await resolveRepo(path);
    setAdding(false);
    if (!res.ok) {
      setAddError(res.error);
      return;
    }
    setDraftRepo("");
    const added: TaskSourceInstance = {
      id: crypto.randomUUID(),
      kind,
      label: "",
      // Off, always. Adding a source is configuration; turning it on is consent.
      enabled: false,
      repoRoot: res.repoRoot,
      intervalMs: DEFAULT_SWEEP_INTERVAL_MS,
      keepUpdated: false,
      defaults: {
        kind: "ship",
        // Inherit, not Claude. A source the operator never opened a picker on has not chosen
        // a harness, and saying otherwise is what kept the kind default from reaching here.
        agent: null,
        priority: null,
        labels: [],
        // Parked, matching the schema's own default: what a sweep files is a machine's
        // guess at work, and reviewing it is a separate act from filing it.
        enabled: false,
      },
      maxPerSweep: DEFAULT_MAX_PER_SWEEP,
      // Every write-back switch off, for the reason `enabled` above is off: writing onto
      // somebody else's tracker is consent, and the editor is where it is given.
      writeback: { onPrOpened: false, onCompleted: false, resolve: false },
      config: {},
    };
    const current = viewRef.current;
    if (!current) return;
    const saved = await save([...current.sources, added], current.revision);
    if (saved) {
      setShowAdd(false);
      // Straight into the editor beside the list: what you just added is off, unlabelled
      // and pointed at a repo, and the next thing anyone does is configure it.
      setSelectedId(added.id);
    }
  }

  // The source under the editor went away - removed here, or by another tab between two
  // polls. Drop the selection and hand focus back to the list rather than leaving it on a
  // button that no longer exists (`restoreFocusId` falls through to the list container
  // when the row it names has gone).
  useEffect(() => {
    if (selectedId && !sources.some((s) => s.id === selectedId)) {
      setSelectedId(null);
      setRestoreFocusId(selectedId);
    }
  }, [selectedId, sources]);

  // Latch incoming deep-link jumps from Work stream Delete refusal (`task-sources/source:<id>`)
  // so target selection survives SettingsPage consuming the jump request before `sources` loads.
  const pendingSourceJumpRef = useRef<{ requestId: number | null; targetId: string } | null>(null);
  useEffect(() => {
    if (!jumpAnchor || !jumpAnchor.startsWith("task-sources/source:")) return;
    const targetId = jumpAnchor.slice("task-sources/source:".length);
    if (!targetId) return;
    pendingSourceJumpRef.current = { requestId: jumpRequestId ?? null, targetId };
  }, [jumpAnchor, jumpRequestId]);

  useEffect(() => {
    const pending = pendingSourceJumpRef.current;
    if (!pending) return;
    if (sources.some((s) => s.id === pending.targetId)) {
      pendingSourceJumpRef.current = null;
      setDirectoryFilters({ health: "all", query: "", kind: "all" });
      setSelectedId(pending.targetId);
    } else if (view) {
      // Sources loaded and the target no longer exists; release the latch.
      pendingSourceJumpRef.current = null;
    }
  }, [jumpAnchor, jumpRequestId, sources, view]);

  // Master-detail always has a detail: with sources configured and nothing selected, show
  // the first one rather than an empty pane beside a full list.
  useEffect(() => {
    const pending = pendingSourceJumpRef.current;
    if (pending && sources.some((s) => s.id === pending.targetId)) return;
    const first = sources[0];
    if (first) setSelectedId((current) => current ?? first.id);
  }, [selectedId, sources]);

  const selected = selectedId ? sources.find((s) => s.id === selectedId) : undefined;

  return (
    // Anchored at the section, not only at the controls inside it: everything below is
    // conditional on the daemon having answered, and a search hit for "task sources" has
    // to land somewhere even when it hasn't.
    <section className="settings-section ts-panel" data-anchor="task-sources/sources">
      <p className="settings-hint settings-blurb">
        Pulls work <strong>into</strong> the backlog from systems that already hold it. A
        sweep files backlog tasks and nothing else: <strong>it never dispatches an agent,
        never cuts a worktree and never types into a session</strong>. What it files is a
        list you read and delete from, and a task you delete stays deleted. Work goes the
        other way only when you say so: <strong>Create GitHub issue</strong>, in a backlog
        task's own editor, files one task upstream, and a source you switch{" "}
        <strong>Writing back to the item</strong> on comments back onto the items it swept
        as the work on them moves.
      </p>
      {/* The daemon has not answered. Said out loud rather than drawing an empty list,
          which is indistinguishable from "no sources are configured" - and would tell an
          operator nothing is being swept while the stored config sweeps on. */}
      {!view && (
        <p className="settings-warn ts-unknown">
          Can't reach the daemon, so which sources are configured is unknown. This is not
          an empty list.
        </p>
      )}

      {error && <p className="settings-error">{error}</p>}

      {view && (
        <>
          <div className="ts-overview" aria-label="Task source overview">
            <div className="ts-metric"><strong>{sources.length}</strong><span>configured sources</span></div>
            <div className="ts-metric"><strong className="ts-good">{counts.healthy}</strong><span>running normally</span></div>
            <div className="ts-metric"><strong className={counts.attention > 0 ? "ts-attention" : "ts-good"}>{counts.attention}</strong><span>need attention</span></div>
            <div className="ts-metric"><strong>{counts.pending}</strong><span>awaiting first sweep</span></div>
          </div>
          {counts.attention > 0 && (
            <p className="ts-attention-callout">
              <strong>Attention:</strong> {counts.attention} source{counts.attention === 1 ? "" : "s"} had a failed sweep. Filter to review and repair {counts.attention === 1 ? "it" : "them"}.
            </p>
          )}

          {/* Master-detail at page width, which is what the modal could not give this
              category: the directory and the source you are editing are on screen at once,
              so comparing two sources - or fixing the one that failed while the healthy
              ones stay visible - is a glance rather than a back-and-forth. */}
          <div className="ts-master-detail">
            <div className="ts-list-col" data-anchor="task-sources/directory">
              <div className="settings-section-head ts-list-head">
                <h3>Configured <span className="ts-count">· {sources.length}</span></h3>
                <Tooltip label={showAdd ? "Close the add form" : "Configure a new upstream to pull work from into the backlog"}>
                  <button className="btn" aria-expanded={showAdd} onClick={() => setShowAdd((v) => !v)}>
                    {showAdd ? "Cancel" : "+ Add source"}
                  </button>
                </Tooltip>
              </div>

              {/* Inline, above the list it will join, rather than a screen of its own: the
                  add form is three fields, and replacing the whole category with it lost
                  sight of what is already configured while you typed. */}
              {showAdd && (
                <div className="ts-add" data-anchor="task-sources/add">
                  {kinds.length > 0 && (
                    <p className="settings-hint">{kinds.find((k) => k.kind === kind)?.blurb}</p>
                  )}
                  <div className="foreman-repo-add">
                    <Tooltip label="Which upstream this new source pulls work from">
                      <select
                        className="harnesses-select"
                        value={kind ?? ""}
                        aria-label="What kind of source to add"
                        onChange={(e) => setDraftKind(e.target.value as TaskSourceKind)}
                      >
                        {kinds.map((k) => (
                          <option key={k.kind} value={k.kind}>
                            {k.label}
                          </option>
                        ))}
                      </select>
                    </Tooltip>
                    <RepoCombobox
                      repos={repos}
                      value={draftRepo}
                      onChange={(v) => {
                        setDraftRepo(v);
                        setAddError(null);
                      }}
                    />
                    <Tooltip
                      label={
                        !draftRepo.trim()
                          ? "Pick the checkout this source files tasks against"
                          : "Add this source - it starts switched off"
                      }
                    >
                      <button className="btn" disabled={!draftRepo.trim() || adding} onClick={() => void add()}>
                        {adding ? "Adding…" : "Add"}
                      </button>
                    </Tooltip>
                  </div>
                  {addError && <p className="settings-error">{addError}</p>}
                </div>
              )}

              <SourceDirectory
                sources={sources}
                kinds={kinds}
                statuses={view.status}
                filters={directoryFilters}
                selectedId={selectedId}
                onFiltersChange={setDirectoryFilters}
                restoreFocusId={restoreFocusId}
                onFocusRestored={() => setRestoreFocusId(null)}
                onSelect={setSelectedId}
              />
            </div>

            <div className="ts-detail-col" data-anchor="task-sources/editor">
              {selected ? (
                <SourceDetail
                  key={selected.id}
                  src={selected}
                  kindLabel={kinds.find((k) => k.kind === selected.kind)?.label ?? selected.kind}
                  status={view.status.find((s) => s.sourceId === selected.id)}
                  queue={view.writeback.find((w) => w.sourceId === selected.id)}
                  repos={repos}
                  now={now}
                  onChange={replace}
                  onRemove={() => remove(selected.id)}
                  state={state}
                  workStreams={workStreams}
                  reassignHighlight={reassignHighlight}
                />
              ) : (
                <p className="settings-hint ts-empty">
                  {sources.length === 0
                    ? "No sources yet - nothing is being swept. Add one; it starts switched off."
                    : "Select a source on the left to configure it."}
                </p>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
