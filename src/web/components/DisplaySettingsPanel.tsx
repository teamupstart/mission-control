import { Fragment } from "react";
import {
  CreditCard,
  LayoutPanelLeft,
  MessageSquare,
  Palette,
  PanelTop,
  PauseCircle,
  type LucideIcon,
} from "lucide-react";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { DISPLAY_ANCHORS } from "@shared/session-settings-metadata.ts";
import { skinById } from "@shared/skins.ts";
import type { ConversationView, UiConfig } from "@shared/protocol.ts";
import {
  DISPLAY_CHOICES,
  DISPLAY_ITEMS,
  isDisplayItemShown,
} from "../lib/board-card.ts";
import { CONVERSATION_VIEW_OPTIONS, useConversationView } from "../lib/conversation-view.ts";
import { LAYOUTS, type LayoutMode } from "../lib/layout.ts";
import { LINE_DENSITY_OPTIONS, useLineChoice, type LineChoice } from "../lib/line-density.ts";
import {
  PAUSE_CARD_CONTROL_COPY,
  PAUSE_CONSOLE_CONTROL_COPY,
} from "../lib/pause-controls.ts";
import { useRichText } from "../lib/rich-text.ts";
import {
  isTopbarItemShown,
  TOPBAR_ITEMS,
  topbarItemAvailable,
  useTopbarLayout,
  type OptionalTopbarItemId,
  type TopbarItemContext,
  type TopbarLayout,
} from "../lib/topbar-items.ts";
import { useUiConfig } from "../lib/uiConfig.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { useTopbarItemContext } from "../achievements/availability.ts";
import { FormatMessagesSection, SkinSection } from "./AppearancePanel.tsx";
import { BLOCKED_PLACEMENT_COPY, BlockedPlacementPanel } from "./BlockedPlacementPanel.tsx";
import {
  BOARD_CARD_SETTINGS_ANCHORS,
  BoardCardSettingsSection,
  CONVERSATION_DISPLAY_ANCHORS,
  ConversationDisplaySection,
} from "./BoardCardPanel.tsx";
import { ConversationViewPanel } from "./ConversationViewPanel.tsx";
import type { UiPluginScreens, UiPluginView } from "@shared/ui-plugins.ts";
import { LayoutPanel } from "./LayoutPanel.tsx";
import { PauseControlsPanel } from "./PauseControlsPanel.tsx";
import { RESIDENT_PLACEMENT_COPY, ResidentPlacementPanel } from "./ResidentPlacementPanel.tsx";
import { SettingsHub, type SettingsHubSection, type SummaryPill } from "./SettingsHub.tsx";
import { TopbarPanel } from "./TopbarPanel.tsx";

export interface DisplaySectionRenderProps {
  layout: LayoutMode;
  onLayoutChange: (mode: LayoutMode) => void;
  uiPlugins?: readonly UiPluginView[];
  uiPluginScreens?: UiPluginScreens;
}

interface DisplayContentBlock {
  readonly key: string;
  readonly anchors: readonly string[];
  readonly render: (props: DisplaySectionRenderProps) => React.JSX.Element;
}

interface DisplaySectionDefinition<Id extends string = string> extends SettingsHubSection<Id> {
  readonly blocks: readonly DisplayContentBlock[];
  readonly anchors: readonly [string, ...string[]];
}

function defineDisplaySection<const Id extends string>(spec: {
  readonly id: Id;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly description: string;
  readonly blocks: readonly DisplayContentBlock[];
}): DisplaySectionDefinition<Id> {
  const anchors = spec.blocks.flatMap((block) => block.anchors);
  const first = anchors[0];
  if (!first) throw new Error(`Display section "${spec.id}" owns no anchors`);
  return {
    ...spec,
    anchors: [first, ...anchors.slice(1)],
  };
}

/**
 * Single source of truth for Display's six sub-panels: each section composes anchored
 * content blocks and derives both its rendered markup and its deep-link routing anchors
 * from that same block list.
 */
export const DISPLAY_SETTINGS_SECTIONS = [
  defineDisplaySection({
    id: "theme-layout",
    label: "Theme & layout",
    icon: Palette,
    description:
      "Colour skin, Board or Console layout, repository grouping, and the Board drill-in sidebar.",
    blocks: [
      {
        key: "skin",
        anchors: [DISPLAY_ANCHORS.skin],
        render: () => <SkinSection />,
      },
      {
        key: "layout",
        anchors: [DISPLAY_ANCHORS.layout, DISPLAY_ANCHORS.boardGrouping],
        render: (props) => <LayoutPanel {...props} />,
      },
    ],
  }),
  defineDisplaySection({
    id: "placement",
    label: "Placement",
    icon: LayoutPanelLeft,
    description:
      "Where live residents live and where idle blocked sessions appear across Board and Console.",
    blocks: [
      {
        key: "residents",
        anchors: [DISPLAY_ANCHORS.residents],
        render: () => <ResidentPlacementPanel />,
      },
      {
        key: "blocked",
        anchors: [DISPLAY_ANCHORS.blocked],
        render: () => <BlockedPlacementPanel />,
      },
    ],
  }),
  defineDisplaySection({
    id: "board-cards",
    label: "Board cards",
    icon: CreditCard,
    description:
      "Task type, sub-agents, call sign, resident names, and every card fact beside a live card preview.",
    blocks: [
      {
        key: "board-card",
        anchors: BOARD_CARD_SETTINGS_ANCHORS,
        render: () => <BoardCardSettingsSection />,
      },
    ],
  }),
  defineDisplaySection({
    id: "conversation",
    label: "Conversation",
    icon: MessageSquare,
    description:
      "Chat or terminal rendering, markdown formatting, conversation header, and working indicator with live previews.",
    blocks: [
      {
        key: "conversation-view",
        anchors: [DISPLAY_ANCHORS.conversationView],
        render: () => <ConversationViewPanel />,
      },
      {
        key: "format-messages",
        anchors: [DISPLAY_ANCHORS.formatMessages],
        render: () => <FormatMessagesSection />,
      },
      {
        key: "conversation-display",
        anchors: CONVERSATION_DISPLAY_ANCHORS,
        render: () => <ConversationDisplaySection />,
      },
    ],
  }),
  defineDisplaySection({
    id: "pause-controls",
    label: "Pause controls",
    icon: PauseCircle,
    description:
      "Board card and Console pause and resume controls, each with dual running and paused previews.",
    blocks: [
      {
        key: "pause-controls",
        anchors: [DISPLAY_ANCHORS.pauseControls],
        render: () => <PauseControlsPanel />,
      },
    ],
  }),
  defineDisplaySection({
    id: "topbar",
    label: "Top bar & Line",
    icon: PanelTop,
    description:
      "Show or hide top bar items, keep controls minimized, and set The Line pipeline strip density.",
    blocks: [
      {
        key: "topbar",
        anchors: [DISPLAY_ANCHORS.topbar, DISPLAY_ANCHORS.lineDensity],
        render: () => <TopbarPanel />,
      },
    ],
  }),
] as const;

export type DisplaySectionId = (typeof DISPLAY_SETTINGS_SECTIONS)[number]["id"];

/** The sub-panel a deep link must open before its control can be found, or null for unknowns. */
export function displaySectionForAnchor(anchor: string): DisplaySectionId | null {
  return (
    DISPLAY_SETTINGS_SECTIONS.find((section) => section.anchors.includes(anchor))?.id ?? null
  );
}

export interface DisplaySummaryConfig {
  skin: UiConfig["skin"];
  groupBoardByRepo: UiConfig["groupBoardByRepo"];
  residentPlacement: UiConfig["residentPlacement"];
  blockedPlacement: UiConfig["blockedPlacement"];
  hiddenDisplayItems: readonly string[];
  taskKindCard: UiConfig["taskKindCard"];
  pauseCardControls: readonly string[];
  pauseConsoleControls: readonly string[];
}

export interface DisplaySummaryInput {
  config: DisplaySummaryConfig;
  layout: LayoutMode;
  conversationView: ConversationView;
  richText: boolean;
  lineChoice: LineChoice;
  topbarLayout: TopbarLayout;
  topbarContext: TopbarItemContext;
  workStreamsEnabled?: boolean;
}

function summarizePauseList(
  prefix: string,
  ids: readonly string[],
  copy: Record<string, { label: string }>,
): string {
  const valid = ids.filter((id) => Object.hasOwn(copy, id));
  if (valid.length === 0) return `${prefix}: None`;
  if (valid.length === 1) return `${prefix}: ${copy[valid[0]!]!.label}`;
  return `${prefix}: ${valid.length} active`;
}

/** Build the live saved-value summary pills shown on each Display overview card. */
export function summarizeDisplaySections({
  config,
  layout,
  conversationView,
  richText,
  lineChoice,
  topbarLayout,
  topbarContext,
  workStreamsEnabled = false,
}: DisplaySummaryInput): Record<DisplaySectionId, readonly SummaryPill[]> {
  const skin = skinById(config.skin);
  const layoutLabel = LAYOUTS.find((entry) => entry.id === layout)?.label ?? layout;
  const cardItems = DISPLAY_ITEMS.filter(
    (item) => item.group === "card" && (workStreamsEnabled || item.id !== "workStream"),
  );
  const shownCardItems = cardItems.filter((item) => isDisplayItemShown(config.hiddenDisplayItems, item.id)).length;
  const taskKindCardChoice = DISPLAY_CHOICES.find((choice) => choice.key === "taskKindCard");
  const taskKindCardLabel =
    taskKindCardChoice?.options.find((opt) => opt.id === config.taskKindCard)?.label ?? config.taskKindCard;

  const conversationViewLabel =
    CONVERSATION_VIEW_OPTIONS.find((opt) => opt.id === conversationView)?.label ?? conversationView;
  const workingPinned = isDisplayItemShown(config.hiddenDisplayItems, "workingPinned");
  const workingBar = isDisplayItemShown(config.hiddenDisplayItems, "workingProgressBar");
  const workingSummary =
    workingPinned && workingBar
      ? "Pinned + progress bar"
      : workingPinned
        ? "Pinned status"
        : workingBar
          ? "Progress bar"
          : "Minimal status";

  const optionalTopbar = TOPBAR_ITEMS.filter(
    (item) => item.kind === "optional" && topbarItemAvailable(item, topbarContext),
  );
  const shownTopbar = optionalTopbar.filter((item) =>
    isTopbarItemShown(topbarLayout, item.id as OptionalTopbarItemId),
  ).length;
  const topbarSummary =
    shownTopbar === optionalTopbar.length
      ? topbarLayout.compact.length === 0
        ? "All items shown"
        : `All shown, ${topbarLayout.compact.length} minimized`
      : `${shownTopbar} of ${optionalTopbar.length} shown`;
  const lineLabel =
    LINE_DENSITY_OPTIONS.find((opt) => opt.id === lineChoice)?.label ?? lineChoice;

  return {
    "theme-layout": [
      { text: skin.label, swatch: skin.swatches.working },
      { text: layoutLabel },
      { text: config.groupBoardByRepo ? "Grouped by repo" : "Flat list" },
    ],
    placement: [
      { text: `Residents: ${RESIDENT_PLACEMENT_COPY[config.residentPlacement].label}` },
      { text: `Blocked: ${BLOCKED_PLACEMENT_COPY[config.blockedPlacement].label}` },
    ],
    "board-cards": [
      { text: `${shownCardItems} of ${cardItems.length} items` },
      { text: `Task type: ${taskKindCardLabel}` },
    ],
    conversation: [
      { text: conversationViewLabel },
      { text: richText ? "Markdown on" : "Literal text" },
      { text: workingSummary },
    ],
    "pause-controls": [
      { text: summarizePauseList("Card", config.pauseCardControls, PAUSE_CARD_CONTROL_COPY) },
      { text: summarizePauseList("Console", config.pauseConsoleControls, PAUSE_CONSOLE_CONTROL_COPY) },
    ],
    topbar: [
      { text: topbarSummary },
      { text: `Line: ${lineLabel}` },
    ],
  };
}

/**
 * Settings > Display, structured as an overview card hub plus six focused drill-in sub-panels.
 *
 * Landing on Display renders a compact grid of six summary cards showing live saved choices
 * across every Display surface, so nothing is buried at the bottom of a multi-screen scroll.
 * Opening a card renders that sub-panel's exact existing controls and live interactive previews.
 * `SettingsHub` owns the overview, the sibling tabs and how a deep link opens its sub-panel.
 */
export function DisplaySettingsPanel({
  layout,
  onLayoutChange,
  uiPlugins,
  uiPluginScreens,
  jumpAnchor = null,
  jumpRequestId = null,
}: DisplaySectionRenderProps & {
  jumpAnchor?: string | null;
  jumpRequestId?: number | null;
}): React.JSX.Element {
  const config = useUiConfig();
  const [conversationView] = useConversationView();
  const [richText] = useRichText();
  const [lineChoice] = useLineChoice();
  const topbarLayout = useTopbarLayout();
  const topbarContext = useTopbarItemContext();
  const workStreamsEnabled = useFeatureFlag(WORK_STREAMS_FLAG_ID);

  const summaries = summarizeDisplaySections({
    config,
    layout,
    conversationView,
    richText,
    lineChoice,
    topbarLayout,
    topbarContext,
    workStreamsEnabled,
  });

  return (
    <SettingsHub
      name="Display"
      idPrefix="display"
      intro="Choose a surface to configure. Each card shows your current saved choices, and sub-panels include live previews or examples for the controls they govern."
      sections={DISPLAY_SETTINGS_SECTIONS}
      summaries={summaries}
      sectionForAnchor={displaySectionForAnchor}
      jumpAnchor={jumpAnchor}
      jumpRequestId={jumpRequestId}
      renderSection={(id) =>
        DISPLAY_SETTINGS_SECTIONS.find((section) => section.id === id)!.blocks.map((block) => (
          <Fragment key={block.key}>{block.render({ layout, onLayoutChange, uiPlugins, uiPluginScreens })}</Fragment>
        ))
      }
    />
  );
}
