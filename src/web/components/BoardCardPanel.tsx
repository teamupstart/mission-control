import { useContext, useMemo } from "react";
import { RESIDENT_CARD_NAMES_FLAG_ID, WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { DISPLAY_ANCHORS } from "@shared/session-settings-metadata.ts";
import { VOICE_FLAG, voiceCardsShowSpokenNames } from "@shared/voice.ts";
import { ResidentDrawerInertNote } from "./ResidentPlacementPanel.tsx";
import { VoiceWindow } from "./VoiceIndicators.tsx";

import {
  DISPLAY_CHOICES,
  DISPLAY_GROUP_COPY,
  DISPLAY_ITEMS,
  DISPLAY_ITEM_GROUPS,
  isDisplayItemShown,
  RESIDENT_CARD_NAME_SETTING,
  setDisplayChoice,
  setDisplayItemShown,
  setResidentCardNameStyle,
  type DisplayChoice,
  type DisplayChoiceKey,
  type DisplayItemGroup,
} from "../lib/board-card.ts";
import {
  PREVIEW_CALL_SIGN,
  PREVIEW_PIPELINE_RUN,
  PREVIEW_RESIDENT,
  PREVIEW_RESIDENT_WITH_CALL_SIGN,
  PREVIEW_WORKFLOW_RUN,
  PREVIEW_WORK_STREAM,
  previewSession,
} from "../lib/board-card-preview.ts";
import { CARD_SHORTCUT_KEYS, cardShortcutChord } from "../lib/card-shortcuts.ts";
import { useUiConfig } from "../lib/uiConfig.ts";
import { useFeatureFlag, useFeatureFlagLookup } from "../useFeatureFlag.ts";
import { ConversationHeaderPreview } from "./ConversationHeaderPreview.tsx";
import { SessionTile } from "./layouts/SessionTile.tsx";
import { SubagentTree } from "./layouts/SubagentTree.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { WorkingIndicatorPreview } from "./WorkingIndicatorPreview.tsx";

/**
 * What a session draws about itself, as a checklist the operator owns.
 *
 * A board card draws two dozen distinct things and every one of them used to be
 * compulsory. This panel is the list, and `lib/board-card.ts` is the registry this,
 * `SessionTile` and `ConsoleDetail` all read - so a new item is added there or it ships
 * un-toggleable, which is the contract `test/board-card-items.test.ts` enforces.
 *
 * One section per distinct group present in the registry, rather than one hard-coded
 * section. That is what let the console detail's `PATH`/`BRANCH` band become optional as
 * entries in the SAME array, with its section appearing here without this file being
 * restructured; a group with no entries draws nothing, so a third surface would section
 * itself the same way.
 *
 * Every group is a customizer of its own, with its own preview beside it, and each preview
 * moves only with its own group's controls: the board card beside the card's items, the
 * console header beside the conversation's, and a working conversation beside the working
 * indicator's. A single picture beside every checklist would sit next to controls that do
 * not move it - which is how the conversation's Task type picker used to read, as a set of
 * radios that changed nothing on screen.
 *
 * No props and no effects, like `DispatchSettingsPanel`: `useUiConfig()` is synchronous
 * with shipped defaults, so the anchor and every control are present on the first paint
 * and the static render harness in `test/settings-search.test.ts` can hand this nothing.
 */

/** The preview mounts one tile; a single stamp keeps its "last seen" from ticking. */
function usePreviewSession(): ReturnType<typeof previewSession> {
  return useMemo(() => previewSession(Date.now()), []);
}

/**
 * One style choice, as a segmented radio group: every option is visible at once, so the
 * operator compares the styles by name rather than opening a menu to find them. The
 * preview beside each group's checklist draws the style, so picking one moves it.
 */
function ChoicePicker<K extends DisplayChoiceKey>({
  choice,
}: {
  choice: DisplayChoice<K>;
}): React.JSX.Element | null {
  const value = useUiConfig()[choice.key];
  const name = `display-choice-${choice.key}`;
  // Asked of every choice so the hook order never depends on the list; only a flagged one uses it.
  const flagOn = useFeatureFlag(choice.flag ?? VOICE_FLAG);
  if (choice.flag && !flagOn) return null;
  return (
    <div className="display-choice">
      <span className="settings-toggle-text">
        <span className="settings-toggle-label">{choice.label}</span>
        <span className="settings-toggle-desc">{choice.description}</span>
      </span>
      {/* Named with its section as well as its label: both surfaces offer a "Task type", and
          two radio groups announcing the same name - each with an "Off" - could not be told
          apart by anyone not looking at the headings above them. */}
      <div
        className="display-choice-options"
        role="radiogroup"
        aria-label={`${DISPLAY_GROUP_COPY[choice.group].heading}: ${choice.label}`}
      >
        {choice.options.map((option) => (
          <Tooltip key={option.id} label={option.description}>
            <label className={`display-choice-option${value === option.id ? " is-on" : ""}`}>
              <input
                type="radio"
                name={name}
                value={option.id}
                checked={value === option.id}
                onChange={() => setDisplayChoice(choice.key, option.id)}
              />
              {option.label}
            </label>
          </Tooltip>
        ))}
      </div>
    </div>
  );
}

/**
 * Whether Board cards are titled by the names a person says to them right now, by the board's
 * own rule (`voiceCardsShowSpokenNames`). The preview and the picker's note read it here so the
 * picture never shows a call sign title the board would not draw: a resident's card takes its
 * call sign only while voice can hear you, and the Resident name with call sign styles only add
 * a name beside that title.
 */
function useCardsShowSpokenNames(): boolean {
  return voiceCardsShowSpokenNames(useContext(VoiceWindow)?.state);
}

/** The ChoicePicker's layout with a checkbox per style instead of radios: these styles combine. */
function ResidentCardNamePicker(): React.JSX.Element | null {
  const styles = useUiConfig().residentCardNameStyles;
  const offered = useFeatureFlag(RESIDENT_CARD_NAME_SETTING.flag);
  const listening = useCardsShowSpokenNames();
  if (!offered) return null;
  const setting = RESIDENT_CARD_NAME_SETTING;
  return (
    <div className="display-choice">
      <span className="settings-toggle-text">
        <span className="settings-toggle-label">{setting.label}</span>
        <span className="settings-toggle-desc">
          {setting.description}
          {!listening && styles.length > 0 && (
            <span className="resident-inert-note" role="note">
              Voice is not listening, so resident cards are titled by their own names and these
              styles add nothing yet. They apply while Always-on listens, or in Push-to-talk
              between and during holds.
            </span>
          )}
          <ResidentDrawerInertNote what="Resident name with call sign" />
        </span>
      </span>
      <div
        className="display-choice-options display-choice-checks"
        role="group"
        aria-label={`${DISPLAY_GROUP_COPY.card.heading}: ${setting.label}`}
      >
        {setting.options.map((option) => {
          const on = styles.includes(option.id);
          return (
            <Tooltip key={option.id} label={option.description}>
              <label className={`display-choice-option${on ? " is-on" : ""}`}>
                <input
                  type="checkbox"
                  value={option.id}
                  checked={on}
                  onChange={(e) => setResidentCardNameStyle(styles, option.id, e.target.checked)}
                />
                {option.label}
              </label>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}

/**
 * One group of the panel: its heading, its checklist and the preview that answers it.
 *
 * Laid out as three grid areas rather than two columns, so the preview has somewhere to go
 * when the panel is too narrow to hold it beside the checklist: under the group's own
 * heading, where it is still read before the controls it answers, rather than after the
 * last of them where nobody scrolls to look.
 */
const GROUP_ANCHORS: Partial<Record<DisplayItemGroup, string>> = {
  conversation: DISPLAY_ANCHORS.conversationHeader,
  working: DISPLAY_ANCHORS.workingIndicator,
};

function GroupCustomizer({
  group,
  hidden,
  showHeading,
  preview,
}: {
  group: DisplayItemGroup;
  hidden: readonly string[];
  /**
   * Whether this group names itself.
   *
   * While the registry had exactly one group the panel's own `<h3>` already named it, and
   * a sub-heading repeating "Board card" under "Board card" would have been noise. Several
   * groups have entries now, so each says itself apart - and the answer is still derived
   * from how many groups there are rather than hard-coded per group.
   */
  showHeading: boolean;
  preview: React.ReactNode;
}): React.JSX.Element | null {
  const flagOn = useFeatureFlagLookup();
  const items = DISPLAY_ITEMS.filter(
    (item) => item.group === group && (!("flag" in item) || !item.flag || flagOn(item.flag)),
  );
  if (items.length === 0) return null;
  const copy = DISPLAY_GROUP_COPY[group];
  return (
    <div className="board-card-customizer" data-anchor={GROUP_ANCHORS[group]}>
      <div className="board-card-group-head">
        {showHeading && <h4 className="settings-subhead">{copy.heading}</h4>}
        <p className="settings-hint settings-blurb">{copy.blurb}</p>
      </div>
      <div className="board-card-checklist">
        {DISPLAY_CHOICES.filter((choice) => choice.group === group).map((choice) => (
          <ChoicePicker key={choice.key} choice={choice} />
        ))}
        {group === "card" && <ResidentCardNamePicker />}
        {items.map((item) => {
          const on = isDisplayItemShown(hidden, item.id);
          return (
            <label key={item.id} className={`settings-toggle${on ? " is-on" : ""}`}>
              <Tooltip label={on ? `Stop drawing ${item.label}` : `Draw ${item.label} again`}>
                {/* Named explicitly, unlike the single-toggle panels above this one. A
                    checkbox inside a `<label>` takes the label's WHOLE text as its
                    accessible name, and these labels carry a sentence of consequence prose
                    each - so without this, eleven checkboxes announce eleven paragraphs and
                    none of them is distinguishable by its item. The prose stays reachable as
                    the description, which is what it is. */}
                <input
                  type="checkbox"
                  aria-label={item.label}
                  checked={on}
                  onChange={(e) => setDisplayItemShown(hidden, item.id, e.target.checked)}
                />
              </Tooltip>
              <span className="settings-toggle-text">
                <span className="settings-toggle-label">{item.label}</span>
                <span className="settings-toggle-desc">{item.description}</span>
                {item.id === "residentMarker" && <ResidentDrawerInertNote what="The marker on Board cards and rail rows" />}
              </span>
            </label>
          );
        })}
      </div>
      {/* `inert` is what makes each picture a preview rather than the thing itself: the
          session behind it does not exist, so its stretched open button, its pickers, its
          workflow disclosure and its reply box must not be reachable by pointer or by
          keyboard. One attribute on the host, rather than a "disabled" prop threaded through
          every control inside it, which would be a preview-shaped fork of the very
          components these previews exist to render honestly. */}
      <div className="board-card-preview">
        <span className="board-card-preview-cap" aria-hidden>
          Preview
        </span>
        <div className="board-card-preview-stage" inert>
          {preview}
        </div>
      </div>
    </div>
  );
}

function DisplayGroupsSection({
  groups: selectedGroups,
  title,
  anchor,
  showFootnote,
}: {
  groups: readonly DisplayItemGroup[];
  title: string;
  anchor: string | null;
  showFootnote: boolean;
}): React.JSX.Element {
  const config = useUiConfig();
  const hidden = config.hiddenDisplayItems;
  const session = usePreviewSession();
  // Titled by its call sign only when the board's cards are, so the Resident name with call sign
  // styles show here exactly when they show on a real resident card.
  const cardsShowSpokenNames = useCardsShowSpokenNames();
  const previewResident = useFeatureFlag(RESIDENT_CARD_NAMES_FLAG_ID) && cardsShowSpokenNames
    ? PREVIEW_RESIDENT_WITH_CALL_SIGN
    : PREVIEW_RESIDENT;
  // A second, ordinary session card while voice is on, so the Call sign choice moves a card
  // in this picture: the first card is a resident, and a resident takes no call sign.
  const callSignPreview = useFeatureFlag(VOICE_FLAG);
  const workStreamsPreview = useFeatureFlag(WORK_STREAMS_FLAG_ID);
  const callSignSession = useMemo(() => ({
    ...session,
    id: `${session.id}-call-sign`,
    name: "Migrate the billing reconciliation job to the new ledger",
  }), [session]);
  const groups = selectedGroups.filter((group) =>
    DISPLAY_ITEMS.some((item) => item.group === group),
  );
  // One picture per group, keyed so a group added to the registry does not compile until it
  // says what it shows. Each moves only with its own group's controls.
  const previews: Record<DisplayItemGroup, React.ReactNode> = {
    // The REAL `SessionTile` against a fixture rather than a picture of one: a picture would
    // be a second source of truth for the thing being configured, and it would drift on the
    // first change to the tile.
    card: (
      <>
        <SessionTile
          session={session}
          onOpen={() => {}}
          draggingRepo={null}
          onDropped={() => {}}
          onDropError={() => {}}
          onDropConfirm={() => {}}
          workflowRun={PREVIEW_WORKFLOW_RUN}
          workflowStageDetail="summary"
          pipelineRun={PREVIEW_PIPELINE_RUN}
          // The first slot, because a preview card is the first card. On the real board
          // this comes from the session's position (`lib/card-shortcuts.ts`); there is no
          // board here, so the fixture states the position the way it states the goal and
          // the branch - otherwise the Jump shortcut checkbox would be the one control in
          // this panel that looks identical checked and unchecked.
          shortcutChord={cardShortcutChord(CARD_SHORTCUT_KEYS[0])}
          resident={previewResident}
          workStream={workStreamsPreview ? PREVIEW_WORK_STREAM : null}
        />
        {/* The nested sub-cards hang beneath the card exactly as the board hangs them, so the
            Background sub-agents picker moves this picture both ways: the chip is the tile's
            own to draw, and the tree is this frame's, as it is the board's. */}
        {config.backgroundAgentsStyle === "nested" && <SubagentTree session={session} />}
        {callSignPreview && (
          <SessionTile
            session={callSignSession}
            callSignElement={PREVIEW_CALL_SIGN}
            onOpen={() => {}}
            draggingRepo={null}
            onDropped={() => {}}
            onDropError={() => {}}
            onDropConfirm={() => {}}
            shortcutChord={cardShortcutChord(CARD_SHORTCUT_KEYS[1])}
          />
        )}
      </>
    ),
    // The same fixture session, so the header and the card above it describe one session.
    conversation: (
      <ConversationHeaderPreview
        session={session}
        kindStyle={config.taskKindHeader}
        showPath={isDisplayItemShown(hidden, "detailPath")}
        showBranch={isDisplayItemShown(hidden, "detailBranch")}
        showMode={isDisplayItemShown(hidden, "detailMode")}
      />
    ),
    working: (
      <WorkingIndicatorPreview
        pinned={isDisplayItemShown(hidden, "workingPinned")}
        progressBar={isDisplayItemShown(hidden, "workingProgressBar")}
      />
    ),
  };
  return (
    <section className="settings-section" data-anchor={anchor ?? undefined}>
      <div className="settings-section-head">
        <h3>{title}</h3>
      </div>

      <div className="board-card-customizers">
        {groups.map((group) => (
          <GroupCustomizer
            key={group}
            group={group}
            hidden={hidden}
            showHeading={groups.length > 1}
            preview={previews[group]}
          />
        ))}
      </div>

      {showFootnote && (
        <p className="settings-hint">
          These are the runtime and context facts a session states. The flags that ask for you -
          a draft or escalated note, a review, a queued turn, a pull request, an Inspector
          verdict, a recurring mission, an ensemble - are always drawn and are not on this
          list, so no setting here can make a session that needs you look like one that does
          not. The choice is per browser, and a second dashboard tab picks it up on reload.
        </p>
      )}
    </section>
  );
}

interface DisplayGroupsSpec {
  readonly groups: readonly DisplayItemGroup[];
  readonly title: string;
  readonly anchor: string | null;
  readonly showFootnote: boolean;
}

function anchorsForDisplayGroups(spec: DisplayGroupsSpec): readonly string[] {
  const anchors: string[] = [];
  if (spec.anchor) anchors.push(spec.anchor);
  for (const group of spec.groups) {
    const groupAnchor = GROUP_ANCHORS[group];
    if (groupAnchor) anchors.push(groupAnchor);
  }
  return anchors;
}

const BOARD_CARD_SETTINGS_SPEC: DisplayGroupsSpec = {
  groups: ["card"],
  title: "Board card",
  // Keep `display/board-card` stable for search indexing and bookmarked deep links.
  anchor: DISPLAY_ANCHORS.boardCard,
  showFootnote: true,
};

const CONVERSATION_DISPLAY_SPEC: DisplayGroupsSpec = {
  groups: ["conversation", "working"],
  title: "Conversation & working display",
  anchor: null,
  showFootnote: false,
};

const COMBINED_SESSION_DISPLAY_SPEC: DisplayGroupsSpec = {
  groups: DISPLAY_ITEM_GROUPS,
  title: "Session display",
  anchor: DISPLAY_ANCHORS.boardCard,
  showFootnote: true,
};

/** Deep-link anchors owned by `BoardCardSettingsSection`, derived from its group spec. */
export const BOARD_CARD_SETTINGS_ANCHORS = anchorsForDisplayGroups(BOARD_CARD_SETTINGS_SPEC);

/** Deep-link anchors owned by `ConversationDisplaySection`, derived from its group spec. */
export const CONVERSATION_DISPLAY_ANCHORS = anchorsForDisplayGroups(CONVERSATION_DISPLAY_SPEC);

/** Board cards sub-panel: owns the Board card group, heading, anchor, and footnote. */
export function BoardCardSettingsSection(): React.JSX.Element {
  return <DisplayGroupsSection {...BOARD_CARD_SETTINGS_SPEC} />;
}

/** Conversation sub-panel's shared header & working-indicator customizers with live previews. */
export function ConversationDisplaySection(): React.JSX.Element {
  return <DisplayGroupsSection {...CONVERSATION_DISPLAY_SPEC} />;
}

/** Combined Session display panel (all display item groups), retained for direct callers and tests. */
export function BoardCardPanel(): React.JSX.Element {
  return <DisplayGroupsSection {...COMBINED_SESSION_DISPLAY_SPEC} />;
}
