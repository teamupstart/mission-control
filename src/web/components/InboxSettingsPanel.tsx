import { useContext, useRef, useState } from "react";
import { ListChecks, Mail, MessageSquareText, Workflow, type LucideIcon } from "lucide-react";
import { FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID, REPLY_BRIEFS_FLAG_ID, REPORT_BRIEFS_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import { INBOX_CATEGORIES, type InboxCategory } from "@shared/inbox/categories.ts";
import { AUTOMATIC_SUMMARIES_DISCLOSURE } from "@shared/inbox/automatic-summaries.ts";
import { INBOX_WRITTEN_DETAIL_LABELS, INBOX_WRITTEN_DETAILS, type InboxWrittenDetail } from "@shared/inbox/written-detail.ts";
import type { ReportMute } from "@shared/reports.ts";
import { INBOX_CATEGORY_COPY, inboxCategoryAvailable } from "@shared/settings-controls.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG, type ReplyMute } from "@shared/voice-replies.ts";
import { WorkflowAlertsSchema, WorkflowStallMinutesSchema } from "@shared/protocol.ts";
import { useUiConfig, updateUiConfig } from "../lib/uiConfig.ts";
import { useAlertSettings } from "../lib/alertSettings.ts";
import { useInboxAutomaticSummaries, useInboxCategories, useInboxWrittenDetail } from "../lib/inbox-categories.ts";
import {
  INBOX_READ_CATEGORIES,
  INBOX_SETTINGS_SECTIONS,
  inboxCategorySection,
  inboxSectionForAnchor,
  inboxSettingsHubDrawn,
  summarizeInboxSections,
  type InboxSettingsSectionId,
} from "../lib/inbox-settings-sections.ts";
import type { SettingsNavigate } from "../lib/settings-registry.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import type { VoiceConfigState } from "../useVoiceConfig.ts";
import { RepliesInInboxEditor, REPLY_FILING_LABELS, REPLY_SCOPE_LABELS } from "./SpokenReplies.tsx";
import { SettingsHub } from "./SettingsHub.tsx";
import { Tooltip } from "./Tooltip.tsx";

const WRITTEN_DETAIL_DESCRIPTIONS: Record<InboxWrittenDetail, string> = {
  concise: "Show an outcome and next step in up to two short sentences, with caveats and links kept visible. New sessions target two sentences plus indispensable evidence in Reports.",
  detailed: "Show context, evidence, and changed outcomes in up to five sentences, with caveats and links kept visible. New sessions add methods, findings, limits, and verification in Reports.",
};

/** The same two choices while `report-briefs` is on, when no Report or single Reply is shortened. */
const BRIEFS_WRITTEN_DETAIL_DESCRIPTIONS: Record<InboxWrittenDetail, string> = {
  concise: "Shorter list rows and conversation summaries. New sessions target two sentences plus indispensable evidence in Reports.",
  detailed: "Longer list rows and conversation summaries. New sessions add methods, findings, limits, and verification in Reports.",
};
/** And while `reply-briefs` is on too, when no conversation is summarized either. */
const ALL_BRIEFS_WRITTEN_DETAIL_DESCRIPTIONS: Record<InboxWrittenDetail, string> = {
  concise: "Shorter list rows. New sessions target two sentences plus indispensable evidence in Reports.",
  detailed: "Longer list rows. New sessions add methods, findings, limits, and verification in Reports.",
};

/** What Written detail still changes, and the descriptions of its choices, under the brief previews. */
function writtenDetailText(reportBriefs: boolean, replyBriefs: boolean): { applies: string; descriptions: Record<InboxWrittenDetail, string> } {
  if (reportBriefs && replyBriefs) {
    return {
      applies: "Applies immediately to list rows, and to new sessions' Report writing guidance. Reports and long single Replies open on the agent's brief, a conversation of several Replies opens on the newest one's brief, and everything else shows as written, whichever you choose. ",
      descriptions: ALL_BRIEFS_WRITTEN_DETAIL_DESCRIPTIONS,
    };
  }
  if (reportBriefs) {
    return {
      applies: "Applies immediately to list rows and grouped conversation summaries, and to new sessions' Report writing guidance. Reports open on the agent's brief, and replies and older reports show as written, whichever you choose. ",
      descriptions: BRIEFS_WRITTEN_DETAIL_DESCRIPTIONS,
    };
  }
  return {
    applies: replyBriefs
      ? "Applies immediately to list rows and to Inbox previews for Reports, and to new sessions' Report writing guidance. Long single Replies open on the agent's brief, a conversation of several opens on the newest one's brief, and other Replies show as written, whichever you choose. "
      : "Applies immediately to Inbox previews for Replies and Reports, and to new sessions' Report writing guidance. ",
    descriptions: WRITTEN_DETAIL_DESCRIPTIONS,
  };
}

const SECTION_ICONS: Record<InboxSettingsSectionId, LucideIcon> = {
  answer: ListChecks,
  read: Mail,
  previews: MessageSquareText,
  workflows: Workflow,
};

/** A save failure the panel holds, so it is still shown after its control's page is left. */
interface SaveError {
  error: string | null;
  setError: (error: string | null) => void;
}

function WorkflowAlertsControl({ error, setError }: SaveError): React.JSX.Element {
  const alerts = useUiConfig().inbox.workflowRuns.alerts;
  return (
    <div data-anchor="inbox/workflow-alerts">
      <label className="settings-toggle">
        <Tooltip label="Choose which workflow runs can send a desktop alert">
          <select aria-label="Workflow desktop alerts" value={alerts} onChange={async event => {
            const value = WorkflowAlertsSchema.parse(event.target.value);
            setError(await updateUiConfig({ inbox: { workflowRuns: { alerts: value } } }) ? null : "Could not save workflow desktop alerts.");
          }}>
            <option value="off">Off</option>
            <option value="hard">Hard blocks</option>
            <option value="all">Hard blocks and stalls</option>
          </select>
        </Tooltip>
        <span className="settings-toggle-text">
          <span className="settings-toggle-label">Workflow desktop alerts</span>
          <span className="settings-toggle-desc">Hard blocks include runs waiting for your action. Open cards still appear in the Away digest.</span>
        </span>
      </label>
      {error && <p className="settings-error" role="alert">{error}</p>}
    </div>
  );
}

function WorkflowThreshold({ draft, setDraft, error, setError }: SaveError & {
  draft: string | null;
  setDraft: (draft: string | null) => void;
}): React.JSX.Element {
  const minutes = useUiConfig().inbox.workflowRuns.stallMinutes;
  const save = async () => {
    if (draft === null) return;
    const parsed = WorkflowStallMinutesSchema.safeParse(Number(draft));
    if (!parsed.success) {
      setError("Enter a whole number from 5 to 240.");
      return;
    }
    setDraft(null);
    setError(null);
    if (minutes !== parsed.data && !await updateUiConfig({ inbox: { workflowRuns: { stallMinutes: parsed.data } } })) {
      setError("Could not save the workflow stall threshold.");
    }
  };
  return (
    <div data-anchor="inbox/workflow-stall">
      <label className="settings-toggle">
        <input type="number" min={5} max={240} step={1} aria-label="Workflow stall threshold in minutes"
          value={draft ?? minutes} onChange={event => setDraft(event.target.value)}
          onBlur={() => void save()} onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />
        <span className="settings-toggle-text">
          <span className="settings-toggle-label">Workflow stall threshold (minutes)</span>
          <span className="settings-toggle-desc">Show a waiting run after 5 to 240 minutes without progress. Hard blocks appear immediately.</span>
        </span>
      </label>
      {error && <p className="settings-error" role="alert">{error}</p>}
    </div>
  );
}

function CategoryToggle({
  category,
  checked,
  description,
  error,
  onChange,
}: {
  category: InboxCategory;
  checked: boolean;
  description?: string;
  error?: string;
  onChange: (checked: boolean) => void;
}): React.JSX.Element {
  const copy = INBOX_CATEGORY_COPY[category];
  const descId = `inbox-category-${category}-desc`;
  return (
    <>
      <label
        className={`settings-toggle${checked ? " is-on" : ""}`}
        data-anchor={`inbox/${category}`}
      >
        <Tooltip label={checked ? `Leave ${copy.label.toLowerCase()} out of the inbox` : `List ${copy.label.toLowerCase()} in the inbox`}>
          <input
            type="checkbox"
            checked={checked}
            aria-label={copy.label}
            aria-describedby={descId}
            onChange={(event) => onChange(event.target.checked)}
          />
        </Tooltip>
        <span className="settings-toggle-text">
          <span className="settings-toggle-label">{copy.label}</span>
          <span className="settings-toggle-desc" id={descId}>{description ?? copy.description}</span>
        </span>
      </label>
      {error && <p className="settings-error" role="alert">{error}</p>}
    </>
  );
}

/**
 * Settings → Inbox.
 *
 * With `focused-inbox` off, renders the existing Inbox categories checklist unchanged.
 * With `focused-inbox` on, surfaces the effective volume rules, written detail (Concise vs
 * Detailed), Replies and Reports visibility, shared Reply filing/retention controls, blocked
 * prerequisites without turning them on, and links to Reports and Voice settings.
 * With `inbox-settings-hub` also on, the same controls sit on four pages behind an overview of
 * cards, and the cards' values take the place of the effective rules list.
 */
export function InboxSettingsPanel({
  voiceConfig,
  replyMutes = [],
  reportMutes = [],
  onNavigate,
  onReturnToInbox,
  jumpAnchor = null,
  jumpRequestId = null,
}: {
  voiceConfig?: Pick<VoiceConfigState, "config" | "update"> & { error?: VoiceConfigState["error"] };
  replyMutes?: readonly ReplyMute[];
  reportMutes?: readonly ReportMute[];
  onNavigate?: SettingsNavigate;
  onReturnToInbox?: () => void;
  /** The control a deep link asks for, so the hub opens its page. */
  jumpAnchor?: string | null;
  jumpRequestId?: number | null;
}): React.JSX.Element {
  const [categories, setCategory] = useInboxCategories();
  const [writtenDetail, setWrittenDetail] = useInboxWrittenDetail();
  const [automaticSummaries, setAutomaticSummaries] = useInboxAutomaticSummaries();
  const [alerts, updateAlerts] = useAlertSettings();
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailAttempt = useRef(0);
  const [automaticError, setAutomaticError] = useState<string | null>(null);
  const automaticAttempt = useRef(0);
  const [categoryErrors, setCategoryErrors] = useState<Partial<Record<InboxCategory, string>>>({});
  const categoryAttempts = useRef<Partial<Record<InboxCategory, number>>>({});
  const [workflowAlertsError, setWorkflowAlertsError] = useState<string | null>(null);
  const [stallDraft, setStallDraft] = useState<string | null>(null);
  const [stallError, setStallError] = useState<string | null>(null);
  const replyErrorState = useState<string | null>(null);
  const uiConfig = useUiConfig();
  const flags = useContext(FeatureFlagsContext);

  const handleCategoryChange = (category: InboxCategory, checked: boolean) => {
    const attempt = (categoryAttempts.current[category] ?? 0) + 1;
    categoryAttempts.current[category] = attempt;
    setCategoryErrors((prev) => {
      if (!(category in prev)) return prev;
      const next = { ...prev };
      delete next[category];
      return next;
    });
    void setCategory(category, checked).then((ok) => {
      if (!ok && categoryAttempts.current[category] === attempt) {
        const label = INBOX_CATEGORY_COPY[category].label;
        setCategoryErrors((prev) => ({
          ...prev,
          [category]: `Could not save ${label} visibility. Reverted to the active value.`,
        }));
      }
    });
  };
  const categoryToggle = (category: InboxCategory) => (
    <CategoryToggle
      key={category}
      category={category}
      checked={categories[category]}
      error={categoryErrors[category]}
      onChange={(checked) => handleCategoryChange(category, checked)}
    />
  );

  const focusedInbox = resolveFeatureFlag(FOCUSED_INBOX_FLAG_ID, flags);
  const replyBriefs = resolveFeatureFlag(REPLY_BRIEFS_FLAG_ID, flags);
  const detailText = writtenDetailText(resolveFeatureFlag(REPORT_BRIEFS_FLAG_ID, flags), replyBriefs);
  const workflowAlerts = resolveFeatureFlag(WORKFLOW_INBOX_CARDS_FLAG_ID, flags)
    && <WorkflowAlertsControl error={workflowAlertsError} setError={setWorkflowAlertsError} />;
  const workflowThreshold = (
    <WorkflowThreshold draft={stallDraft} setDraft={setStallDraft} error={stallError} setError={setStallError} />
  );
  const titleBar = resolveFeatureFlag(INBOX_TITLE_BAR_FLAG_ID, flags);
  const voiceOn = resolveFeatureFlag(VOICE_FLAG, flags);
  const spokenRepliesOn = resolveFeatureFlag(VOICE_SPOKEN_REPLIES_FLAG, flags);
  const inboxRepliesOn = resolveFeatureFlag(VOICE_INBOX_REPLIES_FLAG, flags);

  const visibleCategories = INBOX_CATEGORIES.filter((category) =>
    inboxCategoryAvailable(category, (flag) => resolveFeatureFlag(flag, flags)),
  );

  if (!focusedInbox && !titleBar) {
    return <section className="settings-section" aria-label="Inbox">{workflowAlerts}</section>;
  }
  if (!focusedInbox) {
    return (
      <section className="settings-section" aria-label="Inbox">
        <p className="settings-hint settings-blurb">
          Which kinds of row reach the inbox. A category that is off leaves the list and the counts,
          and nothing is answered, resolved or marked read. Stored for this machine.
        </p>
        <div className="settings-section-head">
          <div>
            <h4>Inbox categories</h4>
          </div>
        </div>
        {visibleCategories.map(categoryToggle)}
        {visibleCategories.includes("workflowRuns") && workflowThreshold}
        {workflowAlerts}
      </section>
    );
  }

  const repliesReady = voiceOn && spokenRepliesOn && inboxRepliesOn;
  const missingReplyPrereqs: string[] = [];
  if (!voiceOn) missingReplyPrereqs.push("Voice addressing");
  if (!spokenRepliesOn) missingReplyPrereqs.push("Spoken inbox announcements");
  if (!inboxRepliesOn) missingReplyPrereqs.push("Voice replies in the inbox");

  const storedReplies = voiceConfig?.config?.spokenReplies ?? null;
  const reportsVisible = titleBar ? categories.reports : alerts.reportsInInbox;
  const repliesVisible = titleBar ? categories.replies : true;
  const leadingCategories = visibleCategories.filter((c) => INBOX_READ_CATEGORIES.includes(c));
  const otherCategories = visibleCategories.filter((c) => !INBOX_READ_CATEGORIES.includes(c));

  const handleDetailChange = (next: InboxWrittenDetail) => {
    const attempt = ++detailAttempt.current;
    setDetailError(null);
    void setWrittenDetail(next).then((ok) => {
      if (!ok && attempt === detailAttempt.current) {
        setDetailError("Could not save Inbox written detail. Reverted to the active value.");
      }
    });
  };

  const handleAutomaticChange = (next: boolean) => {
    const attempt = ++automaticAttempt.current;
    setAutomaticError(null);
    void setAutomaticSummaries(next).then((ok) => {
      if (!ok && attempt === automaticAttempt.current) {
        setAutomaticError("Could not save automatic Inbox summaries. Reverted to the active value.");
      }
    });
  };

  const returnToInbox = onReturnToInbox && (
    <div className="inbox-settings-return">
      <Tooltip label="Return to the Inbox with your filter, selection, scroll position, and drafts preserved">
        <button type="button" className="btn" onClick={onReturnToInbox}>
          ← Return to Inbox
        </button>
      </Tooltip>
    </div>
  );

  const writtenDetailGroup = (
    <section className="inbox-settings-group" data-anchor="inbox/written-detail" aria-labelledby="inbox-written-detail-heading">
      <div className="settings-section-head">
        <div>
          <h4 id="inbox-written-detail-heading">Written detail</h4>
          <p className="settings-hint">
            {detailText.applies}
            Running sessions keep their Report guidance. Ordinary
            conversation answers and spoken answer length stay independent.
          </p>
        </div>
      </div>
      <div className="inbox-detail-choices" role="radiogroup" aria-labelledby="inbox-written-detail-heading">
        {INBOX_WRITTEN_DETAILS.map((option) => {
          const selected = writtenDetail === option;
          const inputId = `inbox-written-detail-${option}`;
          const descId = `${inputId}-desc`;
          const description = detailText.descriptions[option];
          return (
            <label key={option} htmlFor={inputId} className={`inbox-detail-option${selected ? " is-selected" : ""}`}>
              <Tooltip label={description}>
                <input
                  id={inputId}
                  type="radio"
                  name="inbox-written-detail"
                  value={option}
                  checked={selected}
                  aria-label={INBOX_WRITTEN_DETAIL_LABELS[option]}
                  aria-describedby={descId}
                  onChange={() => handleDetailChange(option)}
                />
              </Tooltip>
              <span className="settings-toggle-text">
                <span className="settings-toggle-label">{INBOX_WRITTEN_DETAIL_LABELS[option]}</span>
                <span className="settings-toggle-desc" id={descId}>{description}</span>
              </span>
            </label>
          );
        })}
      </div>
      {detailError && <p className="settings-error" role="alert">{detailError}</p>}
    </section>
  );

  const automaticSummariesGroup = (
    <section className="inbox-settings-group" data-anchor="inbox/automatic-summaries" aria-labelledby="inbox-automatic-summaries-heading">
      <div className="settings-section-head">
        <div>
          <h4 id="inbox-automatic-summaries-heading">Automatic summaries</h4>
          <p className="settings-hint">
            {replyBriefs
              ? "Not used while Reply briefs is on: conversations open on the newest reply, and no summary is written. Your choice applies again when you turn Reply briefs off."
              : "On by default while Focused Inbox is enabled. Separate from Written detail, private announcement wording, and voice routing."}
          </p>
        </div>
      </div>
      <label className={`settings-toggle${automaticSummaries ? " is-on" : ""}`}>
        <Tooltip
          label={
            automaticSummaries
              ? "Turn off automatic AI summaries immediately and keep only the deterministic local preview"
              : "Allow automatic AI summaries for newly filed unread replies using each conversation's verified original provider"
          }
        >
          <input
            type="checkbox"
            checked={automaticSummaries}
            aria-label="Automatic Inbox summaries"
            aria-describedby="inbox-automatic-summaries-desc"
            onChange={(event) => handleAutomaticChange(event.target.checked)}
          />
        </Tooltip>
        <span className="settings-toggle-text">
          <span className="settings-toggle-label">Automatic Inbox summaries</span>
          <span className="settings-toggle-desc" id="inbox-automatic-summaries-desc">
            {AUTOMATIC_SUMMARIES_DISCLOSURE}
          </span>
        </span>
      </label>
      {automaticError && <p className="settings-error" role="alert">{automaticError}</p>}
    </section>
  );

  const readVisibility = titleBar ? (
    leadingCategories.map((category) => (
      <CategoryToggle
        key={category}
        category={category}
        checked={categories[category]}
        error={categoryErrors[category]}
        description={
          category === "replies"
            ? "Show filed Replies in the Inbox. Turning this off hides Replies from the list and counts while filing and retention continue."
            : "Show agent Reports in the Inbox and the to read count. Turning this off hides them without marking read."
        }
        onChange={(checked) => handleCategoryChange(category, checked)}
      />
    ))
  ) : (
    <div className="inbox-legacy-visibility">
      <label className={`settings-toggle${alerts.reportsInInbox ? " is-on" : ""}`}>
        <Tooltip label="Show or hide agent reports in the inbox. Off, reports stay in each conversation and are not marked read">
          <input
            type="checkbox"
            checked={alerts.reportsInInbox}
            aria-label="Agent reports are listed in the inbox"
            onChange={(event) => updateAlerts({ reportsInInbox: event.target.checked })}
          />
        </Tooltip>
        <span className="settings-toggle-text">
          <span className="settings-toggle-label">Agent reports are listed in the inbox</span>
          <span className="settings-toggle-desc">
            Off, reports stay in each conversation and are not marked read. Per-category
            filters require the Inbox in the title bar flag.
          </span>
        </span>
      </label>
      {onNavigate && (
        <p className="settings-hint">
          Inbox categories are unavailable while Inbox in the title bar is off.{" "}
          <Tooltip label="Open Settings > Feature flags to manage Inbox in the title bar">
            <button type="button" className="settings-link" onClick={() => onNavigate("feature-flags")}>
              Open Feature flags
            </button>
          </Tooltip>
        </p>
      )}
    </div>
  );

  const replyFiling = (Heading: "h4" | "h5") => (
    <div className="inbox-replies-block">
      <Heading>Reply filing and retention</Heading>
      {repliesReady && voiceConfig ? (
        <RepliesInInboxEditor
          config={voiceConfig.config}
          update={voiceConfig.update}
          mutes={replyMutes}
          idPrefix="inbox-"
          focusedInbox
          saveError={voiceConfig.error}
          errorState={replyErrorState}
        />
      ) : (
        <div className="inbox-prereq-notice" role="note">
          <p className="settings-hint">
            Reply filing is inactive because {missingReplyPrereqs.join(", ")}{" "}
            {missingReplyPrereqs.length === 1 ? "is" : "are"} off. Report controls and Written
            detail still work without Voice. Saved Reply filing preferences are preserved.
          </p>
          {onNavigate && (
            <div className="si-actions">
              <Tooltip label="Open Settings > Feature flags to review Voice prerequisites">
                <button type="button" className="btn btn-ghost" onClick={() => onNavigate("feature-flags")}>
                  Review in Feature flags
                </button>
              </Tooltip>
            </div>
          )}
        </div>
      )}
    </div>
  );

  const relatedLinks = onNavigate && (
    <div className="inbox-settings-links">
      <Tooltip label="Edit Report guidance and manage muted report authors">
        <button type="button" className="settings-link" onClick={() => onNavigate("reports", "reports/guidance")}>
          Report guidance &amp; muted agents{reportMutes.length > 0 ? ` (${reportMutes.length} muted)` : ""}
        </button>
      </Tooltip>
      {voiceOn && (
        <Tooltip label="Manage speech playback, spoken answer length, and Voice settings">
          <button type="button" className="settings-link" onClick={() => onNavigate("voice", "voice/spoken-replies")}>
            Voice spoken replies &amp; answer length
          </button>
        </Tooltip>
      )}
    </div>
  );

  const muteRules = [
    {
      mute: "Report mute",
      effect: titleBar
        ? "silences notifications and spoken announcements while keeping reports listed."
        : "silences notifications and hides that author's reports from the Inbox.",
    },
    { mute: "Reply mute", effect: "hides that speaker's Replies from Inbox lists and counts while filing continues." },
    { mute: "Spoken source mute", effect: "silences speech independently." },
  ];

  if (inboxSettingsHubDrawn(flags)) {
    const failures: { section: InboxSettingsSectionId; error: string | null | undefined }[] = [
      ...visibleCategories.map((category) => ({ section: inboxCategorySection(category), error: categoryErrors[category] })),
      { section: "read", error: repliesReady ? replyErrorState[0] ?? voiceConfig?.error : null },
      { section: "previews", error: detailError },
      { section: "previews", error: automaticError },
      { section: "workflows", error: stallError },
      { section: "workflows", error: workflowAlertsError },
    ];
    const answerCategories = visibleCategories.filter((category) => inboxCategorySection(category) === "answer");
    const available: Record<InboxSettingsSectionId, boolean> = {
      answer: answerCategories.length > 0,
      read: true,
      previews: true,
      workflows: !!workflowAlerts,
    };
    const pages: Record<InboxSettingsSectionId, () => React.ReactNode> = {
      answer: () => (
        <>
          <p className="settings-hint settings-blurb">
            Questions from agents always appear. Turning a kind off hides its rows and counts; nothing
            is answered, resolved or marked read.
          </p>
          <div className="inbox-settings-stack">{answerCategories.map(categoryToggle)}</div>
        </>
      ),
      read: () => (
        <>
          <div className="inbox-settings-stack">{readVisibility}</div>
          {replyFiling("h4")}
          <div className="inbox-settings-summary">
            <h4>How mutes differ</h4>
            <ul>
              {muteRules.map(({ mute, effect }) => <li key={mute}><strong>{mute}</strong> {effect}</li>)}
            </ul>
          </div>
          {relatedLinks}
        </>
      ),
      previews: () => <>{writtenDetailGroup}{automaticSummariesGroup}</>,
      workflows: () => (
        <div className="inbox-settings-stack">
          {visibleCategories.includes("workflowRuns") && <>{categoryToggle("workflowRuns")}{workflowThreshold}</>}
          {workflowAlerts}
        </div>
      ),
    };
    return (
      <>
        {returnToInbox}
        <SettingsHub
          name="Inbox"
          idPrefix="inbox"
          intro={
            <span className="inbox-hub-intro">
              Choose what to configure. Each card shows what is in effect right now. Stored for this machine.
            </span>
          }
          sections={INBOX_SETTINGS_SECTIONS.filter((section) => available[section.id])
            .map((section) => ({ ...section, icon: SECTION_ICONS[section.id] }))}
          summaries={summarizeInboxSections({
            offered: visibleCategories,
            categories,
            reportsListed: reportsVisible,
            filing: repliesReady ? storedReplies : "paused",
            muted: replyMutes.length + reportMutes.length,
            writtenDetail,
            automaticSummaries: replyBriefs ? "unused" : automaticSummaries,
            workflowRuns: uiConfig.inbox.workflowRuns,
          })}
          sectionForAnchor={(anchor) => inboxSectionForAnchor(anchor, flags)}
          jumpAnchor={jumpAnchor}
          jumpRequestId={jumpRequestId}
          // A page draws its own failures beside the control. Everywhere else they are named here, so
          // leaving a page before its save fails does not lose the failure.
          renderNotice={(active) => failures.filter(({ section, error }) => error && section !== active)
            .map(({ section, error }) => (
              <p key={`${section}:${error}`} className="settings-error" role="alert">
                {INBOX_SETTINGS_SECTIONS.find(({ id }) => id === section)!.label}: {error}
              </p>
            ))}
          renderSection={(id) => pages[id]()}
        />
      </>
    );
  }

  return (
    <section className="settings-section inbox-settings-focused" aria-label="Inbox">
      {returnToInbox}
      <p className="settings-hint settings-blurb">
        Control Inbox volume and how much written detail previews and future Reports show. Stored
        for this machine. Hiding a category removes rows from the Inbox and counts without marking
        anything read or stopping storage.
      </p>

      <div className="inbox-settings-summary" role="region" aria-label="Effective Inbox rules">
        <h4>What appears right now</h4>
        <ul>
          <li>
            <strong>Written detail:</strong> {INBOX_WRITTEN_DETAIL_LABELS[writtenDetail]} previews in Inbox now; new sessions receive matching Report writing guidance.
          </li>
          <li>
            <strong>Automatic summaries:</strong>{" "}
            {replyBriefs
              ? "Not used while Reply briefs is on."
              : automaticSummaries
              ? "On for 2–12 new unread replies per verified conversation using its verified original provider, with local fallback."
              : "Off. Conversation groups stay on the deterministic local preview."}
          </li>
          <li>
            <strong>Replies:</strong>{" "}
            {repliesReady
              ? storedReplies
                ? `${REPLY_FILING_LABELS[storedReplies.replyFiling]} · ${REPLY_SCOPE_LABELS[storedReplies.replyScope]} · kept ${storedReplies.replyRetentionDays} ${storedReplies.replyRetentionDays === 1 ? "day" : "days"}${!repliesVisible ? " (hidden in Inbox while filing continues)" : ""}.`
                : "Loading Reply filing preferences…"
              : `Filing is paused because ${missingReplyPrereqs.join(", ")} ${missingReplyPrereqs.length === 1 ? "is" : "are"} off.`}
          </li>
          <li>
            <strong>Reports:</strong>{" "}
            {reportsVisible
              ? `Listed in Inbox.${reportMutes.length > 0 ? ` ${reportMutes.length} muted ${reportMutes.length === 1 ? "author" : "authors"}.` : ""}`
              : "Hidden from Inbox without marking read; still saved in each conversation."}
          </li>
          <li>
            <strong>How mutes differ:</strong>{" "}
            {muteRules.map(({ mute, effect }) => `${mute} ${effect}`).join(" ")}
          </li>
        </ul>
      </div>

      {writtenDetailGroup}

      {automaticSummariesGroup}

      <section className="inbox-settings-group" aria-labelledby="inbox-volume-heading">
        <div className="settings-section-head">
          <div>
            <h4 id="inbox-volume-heading">Replies and Reports volume</h4>
            <p className="settings-hint">
              Choose whether Replies and Reports appear in the Inbox, and how Replies are filed.
            </p>
          </div>
        </div>
        {readVisibility}

        {replyFiling("h5")}

        {relatedLinks}
      </section>

      {titleBar && otherCategories.length > 0 && (
        <section className="inbox-settings-group" aria-labelledby="inbox-other-categories-heading">
          <div className="settings-section-head">
            <div>
              <h4 id="inbox-other-categories-heading">Other Inbox categories</h4>
              <p className="settings-hint">
                Questions from agents always appear. Turn off any category below to hide its rows
                and counts without resolving them.
              </p>
            </div>
          </div>
          {otherCategories.map(categoryToggle)}
          {otherCategories.includes("workflowRuns") && workflowThreshold}
        </section>
      )}
      {workflowAlerts}
    </section>
  );
}
