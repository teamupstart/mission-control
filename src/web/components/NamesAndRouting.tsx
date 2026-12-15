import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import type { ResidentProfile } from "@shared/residents.ts";
import type { Session, Task } from "@shared/types.ts";
import {
  VOICE_FLAG,
  type VoiceDecisionProvider,
  type VoiceState,
  type VoiceWhenUnsure,
} from "@shared/voice.ts";
import {
  VOICE_KEY_ENV,
  VOICE_KEY_PROVIDER_LABEL,
  VOICE_KEY_PROVIDERS,
  voiceRoutingWithoutProvider,
  type VoiceKeyProvider,
  type VoiceKeySource,
} from "@shared/voice-decide.ts";
import {
  spokenNameLabel,
  spokenNameWarningLabel,
  spokenNameWarningText,
  validateSpokenName,
  type SpokenName,
} from "@shared/voice-names.ts";
import {
  NAMES_AND_ROUTING_SECTIONS,
  type NamesAndRoutingSectionId,
} from "../lib/voice-settings-tabs.ts";
import {
  rosterAgentName,
  rosterShownInSettings,
  rosterWithout,
  sessionsWithoutSpokenName,
  SPOKEN_NAME_STATE_LABEL,
  VOICE_ROSTER_VISIBLE_ROWS,
} from "../lib/voice-roster.ts";
import { residentAccentStyle } from "../residents/marker.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import type { FeatureFlagsSettings } from "../useFeatureFlagsSettings.ts";
import type { VoiceConfigState, VoiceDecisionKeyState } from "../useVoiceConfig.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "@shared/voice-custom-words.ts";
import { PracticeNameHolders, practiceNameHolders } from "./PracticeNameHolders.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { emptyCustomWordsDraft, VoiceCustomWords, type CustomWordDraft, type CustomWordsDraftCache } from "./VoiceCustomWords.tsx";

const UNSURE_CHOICES: readonly { id: VoiceWhenUnsure; label: string; description: string }[] = [
  { id: "ask", label: "Ask", description: "Ask aloud which agent you meant, and answer by name." },
  { id: "show", label: "Show", description: "Show the agents it could have been, and say or click one." },
];

/** The provider menu's choices: Automatic is the stored null, Off stores `off`. */
const DECISION_PROVIDER_CHOICES: readonly { value: string; stored: VoiceDecisionProvider | null; label: string }[] = [
  { value: "auto", stored: null, label: "Automatic" },
  { value: "off", stored: "off", label: "Off" },
  { value: "openai", stored: "openai", label: VOICE_KEY_PROVIDER_LABEL.openai },
  { value: "jev", stored: "jev", label: VOICE_KEY_PROVIDER_LABEL.jev },
];

/** What a key row says about where its provider's key comes from. */
export const VOICE_KEY_SOURCE_TEXT: Record<Exclude<VoiceKeySource, null> | "none", string> = {
  environment: "From the environment",
  settings: "Saved on this Mac",
  none: "Not set",
};

/** The group's line when no decision model is in use. */
export const VOICE_ROUTING_WITHOUT_PROVIDER = `Not set: ${voiceRoutingWithoutProvider()}`;

/** The group's line: the provider in use and what it is sent, or that none is. */
export function fasterRoutingLine(provider: VoiceKeyProvider | null, savedKeysUnavailable = false): string {
  if (!provider) return savedKeysUnavailable ? `Saved key status unavailable: ${voiceRoutingWithoutProvider()}` : VOICE_ROUTING_WITHOUT_PROVIDER;
  const name = VOICE_KEY_PROVIDER_LABEL[provider];
  return `Using ${name}. Sends the sentence with candidate names or the card question, options and option details.`;
}

/** One roster row's Check cell: "Distinct", or each warning in a few words. */
function RosterCheck({ entry, warnings }: { entry: SpokenName; warnings: ReturnType<typeof validateSpokenName> }): React.JSX.Element {
  if (warnings.length === 0) return <span className="voice-roster-ok">Distinct</span>;
  return (
    <Tooltip label={warnings.map((warning) => spokenNameWarningText(warning, entry.name, entry.isReferenceName)).join(" ")}>
      <span className="voice-roster-warn">
        <span aria-hidden>⚠</span> {warnings.map(spokenNameWarningLabel).join(" · ")}
      </span>
    </Tooltip>
  );
}

/** "1 session has", "3 sessions have". */
function sessionsHave(count: number): string {
  return count === 1 ? "1 session has" : `${count} sessions have`;
}

/**
 * The roster table's scrollport height while it holds more than `VOICE_ROSTER_VISIBLE_ROWS`
 * rows: the bottom of the last row that fits, so exactly that many rows show under the header.
 * Rows wrap with the pane's width, so the height is measured again whenever the table resizes.
 * Null while every row fits, which leaves the table at its own height with no scroll bar.
 */
function useRosterCap(rows: number): { scrollRef: React.RefObject<HTMLDivElement | null>; maxHeight: number | null } {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  const capped = rows > VOICE_ROSTER_VISIBLE_ROWS;
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!capped || !scroller) {
      setMaxHeight(null);
      return;
    }
    const table = scroller.querySelector("table")!;
    const measure = (): void => {
      const last = table.tBodies[0]!.rows[VOICE_ROSTER_VISIBLE_ROWS - 1]!;
      const bottom = last.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + scroller.scrollTop;
      setMaxHeight(Math.ceil(bottom));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(table);
    return () => observer.disconnect();
  }, [capped, rows]);
  return { scrollRef, maxHeight: capped ? maxHeight : null };
}

/**
 * Who can be addressed: every resident and every running session with a call sign, what to say,
 * whether it is running, and any name warning. A stopped session stays on the roster voice routes
 * by, but not in this table. Names are reviewed here and set elsewhere, so the table is read-only
 * and says where. Past `VOICE_ROSTER_VISIBLE_ROWS` rows the table scrolls under a sticky header.
 */
function RosterSection({
  roster,
  shown,
  warningsByKey,
  warningCount,
  sessions,
  residentProfiles,
  tasks,
}: {
  roster: readonly SpokenName[];
  shown: readonly SpokenName[];
  warningsByKey: ReadonlyMap<string, ReturnType<typeof validateSpokenName>>;
  warningCount: number;
  sessions: readonly Session[];
  residentProfiles: readonly ResidentProfile[];
  tasks: readonly Task[];
}): React.JSX.Element {
  const unaddressed = sessionsWithoutSpokenName(sessions, roster);
  const residentCount = shown.filter((entry) => entry.kind === "resident").length;
  const runningSessionCount = shown.filter((entry) => entry.kind === "session").length;
  const { scrollRef, maxHeight } = useRosterCap(shown.length);
  const capped = shown.length > VOICE_ROSTER_VISIBLE_ROWS;
  return (
    <div className="voice-roster" role="group" aria-labelledby="voice-roster-heading" data-anchor="voice/roster">
      <h4 className="settings-group-label" id="voice-roster-heading">Who you can address</h4>
      <div className="voice-roster-summary">
        <div className="voice-roster-summary-chips">
          <span><strong>{residentCount}</strong> {residentCount === 1 ? "resident" : "residents"}</span>
          <span><strong>{runningSessionCount}</strong> running {runningSessionCount === 1 ? "session" : "sessions"}</span>
          {warningCount > 0 && (
            <span className="voice-roster-warn">
              <span aria-hidden>⚠</span> {warningCount} {warningCount === 1 ? "name warning" : "name warnings"}
            </span>
          )}
        </div>
        <span className="voice-roster-summary-note">
          {unaddressed === 0
            ? "Every running session has a spoken name"
            : `${unaddressed} ${unaddressed === 1 ? "session" : "sessions"} without a spoken name`}
        </span>
      </div>
      {shown.length === 0 ? (
        <p className="settings-hint">No resident or running session answers to a name yet.</p>
      ) : (
        <div
          ref={scrollRef}
          className={`voice-roster-scroll${capped ? " is-capped" : ""}`}
          style={maxHeight === null ? undefined : { maxHeight }}
          role={capped ? "region" : undefined}
          aria-label={capped ? "Who you can address" : undefined}
          tabIndex={capped ? 0 : undefined}
        >
          <table className="voice-roster-table" aria-label="Agents that answer to a spoken name">
            <thead>
              <tr>
                <th scope="col">Agent</th>
                <th scope="col">Kind</th>
                <th scope="col">Say</th>
                <th scope="col">State</th>
                <th scope="col">Check</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((entry) => (
                <tr key={entry.key}>
                  <td>
                    <span
                      className={`voice-roster-agent${entry.colorId ? " agent-name-resident" : ""}`}
                      style={entry.colorId ? residentAccentStyle(entry.colorId) : undefined}
                    >
                      {rosterAgentName(entry, residentProfiles)}
                    </span>
                  </td>
                  <td className="voice-roster-kind">{entry.kind === "resident" ? "Resident" : "Session"}</td>
                  <td className="voice-roster-say">{spokenNameLabel(entry)}</td>
                  <td className={`voice-roster-state voice-roster-state-${entry.state}`}>{SPOKEN_NAME_STATE_LABEL[entry.state]}</td>
                  <td><RosterCheck entry={entry} warnings={warningsByKey.get(entry.key) ?? []} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="settings-hint">
        {unaddressed === 0
          ? "Every running session can be addressed by name."
          : `${sessionsHave(unaddressed)} no spoken name. Answer one through its open card by starting with “reply”.`}
        {" "}A resident's reference name is set on its profile, and a session's call sign in Dispatch under Advanced.
      </p>
      <PracticeNameHolders tasks={tasks} />
    </div>
  );
}

function DecisionKeyRow({ provider, keys, draft, onDraftChange }: {
  provider: VoiceKeyProvider;
  keys: VoiceDecisionKeyState;
  draft: string;
  onDraftChange(value: string): void;
}): React.JSX.Element {
  const { busy } = keys;
  const canWrite = !busy && !!keys.report?.keyRevisions?.[provider];
  const label = VOICE_KEY_PROVIDER_LABEL[provider];
  const source = keys.report?.keys[provider].source;
  const savedKeysUnavailable = keys.report?.savedKeysUnavailable;
  const from = source == null && (keys.report === null || savedKeysUnavailable) ? "Status unavailable"
    : source === undefined ? "Reading…"
    : VOICE_KEY_SOURCE_TEXT[source ?? "none"];
  const save = async (): Promise<void> => {
    const key = draft.trim();
    if (!key) return;
    // Keep the draft for correction only when the daemon explicitly rejects the key.
    if (await keys.save(provider, key) !== "refused") onDraftChange("");
  };
  return (
    <div className="kb-row voice-key-row" data-anchor={`voice/key-${provider}`} role="group" aria-label={label}>
      <div className="kb-row-text">
        <span className="kb-row-label">{label} key</span>
        <span className="kb-row-desc">
          <span className="voice-key-source">{from}</span>
          {source === "environment" && <> · <code>{VOICE_KEY_ENV[provider]}</code>. {savedKeysUnavailable ? "Saved key status unavailable" : "A key saved here overrides it on this Mac"}</>}
          {source === null && !savedKeysUnavailable && <> · or set <code>{VOICE_KEY_ENV[provider]}</code> where the daemon runs</>}
        </span>
      </div>
      <form
        className="kb-row-controls"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <input
          className="field-input mono voice-key-input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={source === "settings" ? "Type to replace it" : "Paste a key"}
          value={draft}
          disabled={busy}
          aria-label={`${label} key`}
          onChange={(event) => onDraftChange(event.target.value)}
        />
        <Tooltip label="Save this key on this Mac. It is never shown again.">
          <button className="btn" type="submit" disabled={!canWrite || !draft.trim()}>Save</button>
        </Tooltip>
        {source === "settings" && (
          <Tooltip label={`Remove the ${label} key saved on this Mac`}>
            <button className="btn btn-ghost" type="button" disabled={!canWrite}
              onClick={() => void keys.remove(provider)}>
              Remove
            </button>
          </Tooltip>
        )}
      </form>
    </div>
  );
}

/**
 * The Decision model section: which decision model settles an ambiguous sentence, opt-in consent,
 * and each provider's API key. The status line at the top names the provider in use and says what
 * is sent to it, so a key picked up from the environment is visible and one choice from Off.
 */
function DecisionModelSection({ state, keys, flags, keyDrafts, onKeyDraftChange }: {
  state: VoiceConfigState;
  keys: VoiceDecisionKeyState;
  flags?: FeatureFlagsSettings;
  keyDrafts: Readonly<Record<VoiceKeyProvider, string>>;
  onKeyDraftChange(provider: VoiceKeyProvider, value: string): void;
}): React.JSX.Element {
  const { config, update, confirmedDecisionProvider } = state;
  // A key report observes the selection and effective provider together, even if the
  // independent config poll is stalled. A newer committed selection supersedes a pending write.
  const stored = state.pendingDecisionProvider !== undefined ? state.pendingDecisionProvider
    : keys.report ? keys.report.selection : confirmedDecisionProvider;
  const chosen = DECISION_PROVIDER_CHOICES.find((choice) => choice.stored === stored)?.value ?? "unknown";
  const provider = keys.report?.provider ?? null;
  const status = keys.report?.routingOptInRequired
    ? "Model routing is off. You choose when a sentence is unclear. If you opt in, a decision provider or signed-in Codex can receive the sentence as text with candidate names or card questions, options and details. Audio stays local."
    : keys.report ? fasterRoutingLine(provider, keys.report.savedKeysUnavailable)
    : keys.report === null ? "Key status unavailable"
    : confirmedDecisionProvider === "off" ? VOICE_ROUTING_WITHOUT_PROVIDER : "Reading…";
  return (
    <div className="voice-faster-routing">
      <p data-anchor="voice/faster-routing" className={`voice-routing-line${provider ? " is-on" : ""}`} role="status" aria-label="Decision model in use">
        {status}
      </p>
      {keys.report?.routingOptInRequired && flags && (
        <div className="voice-routing-opt-in">
          <Tooltip label="Save Voice addressing as explicitly on. Turn it off in Feature flags to stop Voice and model routing.">
            <button type="button" className="btn" disabled={!flags.ready || !!flags.pending || flags.config.overrides[VOICE_FLAG] !== undefined}
              onClick={() => void flags.set({ kind: "flag", id: VOICE_FLAG, enabled: true })}>
              Allow model routing
            </button>
          </Tooltip>
        </div>
      )}
      {flags?.errors[VOICE_FLAG] && <p className="settings-error">{flags.errors[VOICE_FLAG]}</p>}
      {keys.error && <p className="settings-error">{keys.error}</p>}

      <div className="spoken-replies-subgroup" role="group" aria-labelledby="voice-decision-provider-heading">
        <h4 className="settings-group-label" id="voice-decision-provider-heading">Provider selection</h4>
        <div className="kb-row" data-anchor="voice/decision-provider">
          <div className="kb-row-text">
            <label className="kb-row-label" htmlFor="voice-decision-provider">Decision model</label>
            <span className="kb-row-desc" id="voice-decision-provider-desc">
              After opt-in, Automatic uses the first key it finds: one
              saved here, then <code>{VOICE_KEY_ENV.openai}</code> or <code>{VOICE_KEY_ENV.jev}</code> in
              the environment. Off skips both key providers. The Voice routing job can still use Codex after opt-in.
            </span>
          </div>
          <div className="kb-row-controls">
            <Tooltip label="Which decision model settles an ambiguous sentence">
              <select
                id="voice-decision-provider"
                className="settings-select"
                value={chosen}
                disabled={!config && !keys.report}
                aria-label="Decision model provider"
                aria-describedby="voice-decision-provider-desc"
                onChange={(event) => {
                  const next = DECISION_PROVIDER_CHOICES.find((choice) => choice.value === event.target.value);
                  if (next) void update({ decisionProvider: next.stored }, keys.report?.providerRevision);
                }}
              >
                {chosen === "unknown" && <option value="unknown" disabled>Checking selection…</option>}
                {DECISION_PROVIDER_CHOICES.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
              </select>
            </Tooltip>
          </div>
        </div>
      </div>

      <div className="spoken-replies-subgroup" role="group" aria-labelledby="voice-provider-keys-heading">
        <h4 className="settings-group-label" id="voice-provider-keys-heading">Provider API keys</h4>
        {VOICE_KEY_PROVIDERS.map((id) => (
          <DecisionKeyRow
            key={id}
            provider={id}
            keys={keys}
            draft={keyDrafts[id]}
            onDraftChange={(value) => onKeyDraftChange(id, value)}
          />
        ))}
      </div>
    </div>
  );
}

/** One short summary line for the Routing section's cross-link card into Decision model. */
function routingModelSummary(
  state: VoiceConfigState,
  keys: VoiceDecisionKeyState,
  fallback: string,
): { tone: "ok" | "warn" | "neutral"; text: string } {
  const stored = state.pendingDecisionProvider !== undefined ? state.pendingDecisionProvider
    : keys.report ? keys.report.selection : state.confirmedDecisionProvider;
  if (keys.report?.routingOptInRequired) {
    return { tone: "warn", text: "Model routing is off until you allow it. Unclear sentences wait for you." };
  }
  if (keys.report?.provider) {
    return {
      tone: "ok",
      text: `Decision model: ${VOICE_KEY_PROVIDER_LABEL[keys.report.provider]} settles unclear sentences before falling back to ${fallback}.`,
    };
  }
  if (stored === "off") {
    return {
      tone: "neutral",
      text: `Decision model is Off. ${voiceRoutingWithoutProvider()} Unresolved sentences fall back to ${fallback}.`,
    };
  }
  if (keys.report?.savedKeysUnavailable) {
    return {
      tone: "warn",
      text: `Saved key status unavailable. ${voiceRoutingWithoutProvider()} Unresolved sentences fall back to ${fallback}.`,
    };
  }
  if (keys.report) {
    return {
      tone: "neutral",
      text: `No decision model key is set. ${voiceRoutingWithoutProvider()} Unresolved sentences fall back to ${fallback}.`,
    };
  }
  if (keys.report === null) {
    return { tone: "neutral", text: "Decision model status is unavailable right now." };
  }
  return { tone: "neutral", text: "Checking decision model status…" };
}

/**
 * The Routing section: everyday routing behavior split cleanly into Unclear requests and
 * Voice focus commands, with a compact cross-link to Decision model & keys.
 */
function RoutingSection({
  state,
  keys,
  voice,
  onOpenDecisionModel,
}: {
  state: VoiceConfigState;
  keys: VoiceDecisionKeyState;
  voice: VoiceState | null;
  onOpenDecisionModel(): void;
}): React.JSX.Element {
  const { config, update } = state;
  const dedicated = config?.listeningMode === "push-to-talk";
  const askReason = dedicated
    ? "Ask aloud requires Always-on listening."
    : voice?.capabilities["speech-output"]?.available ? null
    : voice?.capabilities["speech-output"]?.reason ?? "No listener is running.";
  const unsure = config?.whenUnsure ?? "show";
  const fallbackLabel = unsure === "ask" && !askReason ? "Ask" : "Show";
  const modelSummary = routingModelSummary(state, keys, fallbackLabel);

  return (
    <>
      <div className="spoken-replies-subgroup" role="group" aria-labelledby="voice-unclear-heading">
        <h4 className="settings-group-label" id="voice-unclear-heading">Unclear requests</h4>
        <div className="kb-row" data-anchor="voice/when-unsure">
          <div className="kb-row-text">
            <span className="kb-row-label">When unsure</span>
            <span className="kb-row-desc">{askReason ?? "Ask aloud which agent you meant, or show the agents it could have been."}</span>
          </div>
          <div className="kb-row-controls">
            <div className="display-choice-options" role="radiogroup" aria-label="When routing is unsure">
              {UNSURE_CHOICES.map((choice) => (
                <Tooltip key={choice.id} label={choice.id === "ask" ? askReason ?? choice.description : choice.description}>
                  <label className={`display-choice-option${unsure === choice.id ? " is-on" : ""}`}>
                    <input type="radio" name="voice-when-unsure" value={choice.id}
                      aria-label={choice.id === "ask" ? "Ask aloud" : "Show on screen"}
                      checked={unsure === choice.id} disabled={!config || (choice.id === "ask" && !!askReason)}
                      onChange={() => void update({ whenUnsure: choice.id })} />
                    {choice.label}
                  </label>
                </Tooltip>
              ))}
            </div>
          </div>
        </div>
        <div className={`voice-routing-callout${modelSummary.tone === "warn" ? " is-warn" : ""}`}>
          <span className="voice-routing-callout-text">
            <span className={`voice-routing-callout-dot is-${modelSummary.tone}`} aria-hidden="true" />
            <span>{modelSummary.text}</span>
          </span>
          <Tooltip label="Open Decision model to choose a provider or manage API keys">
            <button type="button" className="settings-link" onClick={onOpenDecisionModel}>
              Configure model &amp; keys
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="spoken-replies-subgroup" role="group" aria-labelledby="voice-focus-heading">
        <h4 className="settings-group-label" id="voice-focus-heading">Voice focus commands</h4>
        <div className="kb-row" data-anchor="voice/focus-bring-forward">
          <div className="kb-row-text">
            <span className="kb-row-label">Bring Mission Control forward</span>
            <span className="kb-row-desc">
              When you say “focus”, “switch to” or “swap to” and a name while another app is in
              front, bring Mission Control forward with the cursor in that message box. Off: the conversation is prepared and a
              notice says to switch.
            </span>
          </div>
          <div className="kb-row-controls">
            <Tooltip label="Let a voice focus bring Mission Control in front of another app">
              <label className="skill-switch">
                <input type="checkbox" checked={config?.focusBringsForward ?? false} disabled={!config}
                  onChange={(e) => void update({ focusBringsForward: e.target.checked })} aria-label="Bring Mission Control forward" />
              </label>
            </Tooltip>
          </div>
        </div>
      </div>
    </>
  );
}

interface PillBadge {
  text: string;
  tone: "neutral" | "ok" | "warn";
  detail: string;
}

/**
 * Settings > Voice > Names & routing, organised into four section pills (mirroring Spoken replies):
 * Routing, Addressable names, Custom words (flag-gated), and Decision model.
 * The open section is owned by `VoiceSettingsPanel` so switching Voice tabs keeps the operator's
 * place and deep links land directly on the right section in a single render.
 */
export function NamesAndRouting({
  state,
  keys,
  featureFlagsSettings,
  voice,
  sessions = [],
  residentProfiles = [],
  tasks = [],
  wordDraft,
  onDraftOpened,
  section = "routing",
  onSectionChange = () => {},
}: {
  state: VoiceConfigState;
  keys: VoiceDecisionKeyState;
  featureFlagsSettings?: FeatureFlagsSettings;
  voice: VoiceState | null;
  sessions?: readonly Session[];
  residentProfiles?: readonly ResidentProfile[];
  tasks?: readonly Task[];
  wordDraft?: CustomWordDraft | null;
  onDraftOpened?: (request: number) => void;
  section?: NamesAndRoutingSectionId;
  onSectionChange?: (section: NamesAndRoutingSectionId) => void;
}): React.JSX.Element {
  const flags = useContext(FeatureFlagsContext);
  const customWordsEnabled = resolveFeatureFlag(VOICE_CUSTOM_WORDS_FLAG, flags);
  const sections = NAMES_AND_ROUTING_SECTIONS.filter((entry) => entry.flags.every((id) => resolveFeatureFlag(id, flags)));
  // A section whose flag was turned off while it was open falls back to the first one offered.
  const current = sections.find((entry) => entry.id === section) ?? sections[0]!;
  const tabRefs = useRef(new Map<NamesAndRoutingSectionId, HTMLButtonElement>());
  const [keyDrafts, setKeyDrafts] = useState<Record<VoiceKeyProvider, string>>({ openai: "", jev: "" });
  const customWordsDraftRef = useRef<CustomWordsDraftCache>(emptyCustomWordsDraft());
  useEffect(() => {
    if (!customWordsEnabled) customWordsDraftRef.current = emptyCustomWordsDraft();
  }, [customWordsEnabled]);
  const choose = (next: NamesAndRoutingSectionId, focus = false): void => {
    onSectionChange(next);
    if (focus) tabRefs.current.get(next)?.focus();
  };
  const onTabKey = (event: React.KeyboardEvent): void => {
    const focused = sections.findIndex((entry) => tabRefs.current.get(entry.id) === event.currentTarget);
    const index = focused >= 0 ? focused : sections.findIndex((entry) => entry.id === current.id);
    if (event.key === "Home") {
      event.preventDefault();
      choose(sections[0]!.id, true);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      choose(sections[sections.length - 1]!.id, true);
      return;
    }
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    choose(sections[(index + step + sections.length) % sections.length]!.id, true);
  };

  const roster = voice?.roster;
  const { shownRoster, warningsByKey, warningCount } = useMemo(() => {
    const entries = roster ?? [];
    const shown = rosterShownInSettings(entries);
    const warnings = new Map<string, ReturnType<typeof validateSpokenName>>();
    let count = 0;
    for (const entry of shown) {
      const entryWarnings = validateSpokenName(entry.name, rosterWithout(entries, entry.key));
      warnings.set(entry.key, entryWarnings);
      if (entryWarnings.length > 0) count += 1;
    }
    return { shownRoster: shown, warningsByKey: warnings, warningCount: count };
  }, [roster]);
  const practiceHolderCount = practiceNameHolders(tasks).length;
  const customWordCount = state.config ? state.config.customWords.length : null;
  const storedProvider = state.pendingDecisionProvider !== undefined ? state.pendingDecisionProvider
    : keys.report ? keys.report.selection : state.confirmedDecisionProvider;

  function badgeFor(id: NamesAndRoutingSectionId): PillBadge | null {
    switch (id) {
      case "routing":
        return null;
      case "roster": {
        const hasAttention = warningCount > 0 || practiceHolderCount > 0;
        const text = warningCount > 0 ? `${shownRoster.length} · ${warningCount} warn` : String(shownRoster.length);
        const detail = `${shownRoster.length} addressable${warningCount > 0 ? `, ${warningCount} ${warningCount === 1 ? "warning" : "warnings"}` : ""}${practiceHolderCount > 0 ? `, ${practiceHolderCount} holding a practice name` : ""}.`;
        return { text, tone: hasAttention ? "warn" : "neutral", detail };
      }
      case "custom-words":
        if (customWordCount === null) return null;
        return {
          text: String(customWordCount),
          tone: "neutral",
          detail: `${customWordCount} custom ${customWordCount === 1 ? "word" : "words"} saved.`,
        };
      case "decision-model": {
        if (keys.report?.routingOptInRequired) {
          return { text: "Opt in", tone: "warn", detail: "Model routing requires opt-in." };
        }
        if (keys.report?.provider) {
          const short = keys.report.provider === "openai" ? "OpenAI" : VOICE_KEY_PROVIDER_LABEL[keys.report.provider];
          return { text: short, tone: "ok", detail: `Using ${VOICE_KEY_PROVIDER_LABEL[keys.report.provider]}.` };
        }
        if (storedProvider === "off") {
          return { text: "Off", tone: "neutral", detail: "Decision model is off." };
        }
        if (keys.report?.savedKeysUnavailable) {
          return { text: "Unavailable", tone: "warn", detail: "Saved key status is unavailable." };
        }
        if (keys.report) {
          return { text: "Not set", tone: "neutral", detail: "No decision model key is set." };
        }
        return null;
      }
    }
  }

  function sectionBody(id: NamesAndRoutingSectionId): React.ReactNode {
    switch (id) {
      case "routing":
        return (
          <RoutingSection
            state={state}
            keys={keys}
            voice={voice}
            onOpenDecisionModel={() => choose("decision-model", true)}
          />
        );
      case "roster":
        return (
          <RosterSection
            roster={roster ?? []}
            shown={shownRoster}
            warningsByKey={warningsByKey}
            warningCount={warningCount}
            sessions={sessions}
            residentProfiles={residentProfiles}
            tasks={tasks}
          />
        );
      case "custom-words":
        return (
          <VoiceCustomWords
            state={state}
            roster={roster ?? []}
            draft={wordDraft}
            onDraftOpened={onDraftOpened}
            draftCache={customWordsDraftRef}
            embedded
          />
        );
      case "decision-model":
        return (
          <DecisionModelSection
            state={state}
            keys={keys}
            flags={featureFlagsSettings}
            keyDrafts={keyDrafts}
            onKeyDraftChange={(provider, value) => setKeyDrafts((current) => ({ ...current, [provider]: value }))}
          />
        );
    }
  }

  return (
    <section className="settings-group voice-names-routing" aria-label="Names & routing">
      <div className="spoken-replies-sections voice-section-pills" role="tablist" aria-label="Names & routing sections">
        {sections.map((entry) => {
          const badge = badgeFor(entry.id);
          const tooltip = badge ? `${entry.description} ${badge.detail}` : entry.description;
          return (
            <Tooltip key={entry.id} label={tooltip}>
              <button
                ref={(element) => {
                  if (element) tabRefs.current.set(entry.id, element);
                  else tabRefs.current.delete(entry.id);
                }}
                id={`names-routing-tab-${entry.id}`}
                type="button"
                role="tab"
                aria-selected={current.id === entry.id}
                aria-controls={`names-routing-panel-${entry.id}`}
                tabIndex={current.id === entry.id ? 0 : -1}
                className={`spoken-replies-section${current.id === entry.id ? " is-active" : ""}`}
                onClick={() => choose(entry.id)}
                onKeyDown={onTabKey}
              >
                <span>{entry.label}</span>
                {badge && (
                  <span className={`voice-section-badge is-${badge.tone}`} aria-hidden="true">
                    {badge.text}
                  </span>
                )}
              </button>
            </Tooltip>
          );
        })}
      </div>
      <div
        className="spoken-replies-panel voice-names-routing-panel"
        role="tabpanel"
        id={`names-routing-panel-${current.id}`}
        aria-labelledby={`names-routing-tab-${current.id}`}
        aria-describedby="names-routing-section-desc"
      >
        <p className="spoken-replies-lede" id="names-routing-section-desc">{current.description}</p>
        {sectionBody(current.id)}
      </div>
    </section>
  );
}
