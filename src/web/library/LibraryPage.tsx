import { useEffect, useState } from "react";
import {
  Clock,
  Layers,
  ListChecks,
  MessageSquareQuote,
  Plus,
  Terminal,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { Icon } from "../components/Icon.tsx";
import { useWorkflowCommandSlots } from "../workflows/useWorkflowCommandSlots.ts";
import type { EnsembleSummary } from "@shared/ensemble.ts";
import type { EnsembleStrategyId } from "@shared/ensemble.ts";
import type { MissionSchedule } from "@shared/schedules.ts";
import type {
  PersonaUpstreamState,
  PersonaView,
  SessionAction,
  WorkflowCommandView,
  WorkflowRunSummary,
  WorkflowSummary,
} from "@shared/workflow.ts";
import { WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { EngineFilterControl } from "../workflows/EngineFilter.tsx";
import { ImportWorkflow } from "../workflows-v2/ImportWorkflow.tsx";
import { ENGINE_LABELS, enginesShown, type EngineFilter } from "../workflows/pickable.ts";
import { useTourTargetRef } from "../tour/target-context.tsx";
import {
  FOREMAN_PROFILE_DESCRIPTION,
  FOREMAN_PROFILE_ID,
  foremanProfileFact,
  type ForemanProfileSummary,
} from "../lib/foreman-profile.ts";
import type { LibraryShelf, LibrarySurface } from "../workflows/useWorkflowRoute.ts";
import {
  actionCards,
  actionWaitsCrossLink,
  commandCards,
  ensembleStrategyCards,
  ensemblesCrossLink,
  libraryShelfCopy,
  missionCards,
  missionsCrossLink,
  personaCards,
  TASK_SOURCES_CARD_ID,
  taskSourcesCard,
  workflowCards,
  workflowRunsCrossLink,
  type LibraryCard,
  type ShelfCrossLink,
} from "./library-model.ts";

/**
 * The Library: the one home for everything an operator authors once and reuses.
 *
 * It renders no live execution state. Each shelf carries a single cross-link to where its
 * assets are actually running, and that is the whole of the traffic between authoring and execution -
 * a shelf that grew a status column would be a second, slower answer to a question the runs
 * and ensembles surfaces already answer properly.
 */

const SHELF_ICONS: Record<LibraryShelf, LucideIcon> = {
  missions: Clock,
  workflows: Workflow,
  commands: Terminal,
  personas: MessageSquareQuote,
  actions: ListChecks,
  ensembles: Layers,
};

function ShelfCard({
  card,
  icon: glyphIcon,
  onOpen,
  openHint,
}: {
  card: LibraryCard;
  icon: LucideIcon;
  onOpen: () => void;
  openHint: string;
}): React.JSX.Element {
  return (
    <Tooltip label={openHint}>
      <button className="lib-asset" onClick={onOpen}>
        <span className="lib-asset-head">
          <span className="lib-asset-glyph" aria-hidden="true">
            <Icon icon={glyphIcon} size="md" />
          </span>
          <span className="lib-asset-name">{card.name}</span>
          {card.tags.map((tag) => (
            <em key={tag.label} className={`lib-tag lib-tag-${tag.tone}`}>{tag.label}</em>
          ))}
        </span>
        <span className="lib-asset-desc">{card.description || "No description"}</span>
        <span className={`lib-asset-fact${card.factTone ? ` is-${card.factTone}` : ""}`}>
          {card.fact}
        </span>
      </button>
    </Tooltip>
  );
}

/** The fixed System profile is projected beside Personas, never inserted into their catalog. */
export function foremanProfileCard(summary: ForemanProfileSummary): LibraryCard {
  return {
    id: FOREMAN_PROFILE_ID,
    name: "Foreman",
    description: FOREMAN_PROFILE_DESCRIPTION,
    tags: [{ label: "system", tone: "system" }],
    fact: foremanProfileFact(summary),
  };
}

function Shelf({
  id,
  cards,
  filter,
  crossLink,
  crossLinkHint,
  onCrossLink,
  onOpenCard,
  openHint,
  newCard,
  empty,
  tools,
}: {
  id: Parameters<typeof libraryShelfCopy>[0];
  cards: LibraryCard[];
  filter: string;
  /**
   * Where this shelf's assets are running, or null on a shelf where that question has no
   * honest answer.
   *
   * Nullable for Commands and Commands alone. A Command is not an asset with runs of its
   * own - it is what a workflow's node executes, and those runs are already counted by the
   * Workflows shelf's link. Pointing all four cards at the same run list to satisfy a prop
   * would be a number this shelf did not measure.
   */
  crossLink: ShelfCrossLink | null;
  crossLinkHint: string;
  onCrossLink: () => void;
  onOpenCard: (card: LibraryCard) => void;
  openHint: (card: LibraryCard) => string;
  /** The dashed "＋ New" affordance, or null on a shelf that authors nothing. */
  newCard: { label: string; hint: string; sub: string; onClick: () => void } | null;
  /** What to say when the shelf has no cards yet. */
  empty: string;
  /** Controls for this shelf alone, beside its eyebrow. */
  tools?: React.ReactNode;
}): React.JSX.Element {
  const copy = libraryShelfCopy(id);
  const query = filter.trim().toLowerCase();
  const matches = (text: string): boolean => text.toLowerCase().includes(query);
  const visibleCards = cards.filter((card) => matches([
    card.name, card.description || "No description", card.fact,
    ...card.tags.map((tag) => tag.label),
  ].join(" ")));
  const showNewCard = newCard && matches(`${newCard.label} ${newCard.sub}`);
  return (
    <section className="lib-shelf" aria-labelledby={`lib-shelf-${id}`}>
      <div className="lib-shelf-top">
        <span className="lib-shelf-eyebrow">{copy.eyebrow}</span>
        {tools}
        {crossLink && (
          <Tooltip label={crossLinkHint}>
            <button
              className={`lib-shelf-live${crossLink.attention ? " is-attention" : ""}`}
              onClick={onCrossLink}
            >
              {crossLink.label}
            </button>
          </Tooltip>
        )}
      </div>
      {/* The QUESTION is the heading and the noun is the eyebrow above it. That inversion is
          the page: an operator who has never opened this product learns what a workflow is
          for by reading the shelf, not by clicking into one. */}
      <h3 id={`lib-shelf-${id}`}>{copy.question}</h3>
      <p className="lib-shelf-why">{copy.why}</p>
      <div className="lib-shelf-row">
        {visibleCards.map((card) => (
          <ShelfCard
            key={card.id}
            card={card}
            icon={SHELF_ICONS[id]}
            onOpen={() => onOpenCard(card)}
            openHint={openHint(card)}
          />
        ))}
        {visibleCards.length === 0 && (!query || !showNewCard) && (
          <p className="lib-shelf-empty">{query ? "No matching cards." : empty}</p>
        )}
        {showNewCard && (
          <Tooltip label={newCard.hint}>
            <button className="lib-asset lib-asset-new" onClick={newCard.onClick}>
              <span className="lib-asset-new-label">
                <Icon icon={Plus} size="sm" />
                {newCard.label}
              </span>
              <span className="lib-asset-new-sub">{newCard.sub}</span>
            </button>
          </Tooltip>
        )}
      </div>
    </section>
  );
}

export function LibraryPage({
  filter = "",
  workflowSummaries = [],
  personas = [],
  foremanSummary = { runner: null, models: null },
  personaUpstream,
  sessionActions = [],
  workflowCommands = [],
  hasSnapshot = false,
  workflowRuns = [],
  ensembleSummaries = [],
  ensembleAttentionCount = 0,
  schedules = [],
  onOpenAsset,
  onCreateAsset,
  onLaunchEnsemble,
  onOpenRuns,
  onOpenEnsembles,
  onOpenMissions,
  onOpenTaskSources,
}: {
  /** The app's top-bar filter, applied to every shelf's visible card text. */
  filter?: string;
  workflowSummaries?: WorkflowSummary[];
  personas?: PersonaView[];
  /** App-owned Foreman execution summary for the fixed System card. */
  foremanSummary?: ForemanProfileSummary;
  /** What the last upstream check found for each imported Persona; badges the reviewer cards. */
  personaUpstream?: ReadonlyMap<string, PersonaUpstreamState>;
  sessionActions?: SessionAction[];
  /**
   * The Global Command catalog, straight off the SSE stream. Four entries, always - see
   * `commandCards`, which projects the registry rather than this list.
   */
  workflowCommands?: WorkflowCommandView[];
  /**
   * Whether the SSE snapshot has landed.
   *
   * Defaults to FALSE, which is the safe direction rather than the convenient one: every fact
   * derived from it is a claim about durable state, and a page that assumed it was loaded
   * would publish those claims with no evidence. Only the Commands shelf reads it today - the
   * other five draw cards from lists that are simply empty until they arrive.
   */
  hasSnapshot?: boolean;
  /** Read for the per-shelf cross-link counts only; no run is rendered on this page. */
  workflowRuns?: WorkflowRunSummary[];
  ensembleSummaries?: EnsembleSummary[];
  /** The daemon's own count, passed down rather than re-folded here. */
  ensembleAttentionCount?: number;
  schedules?: MissionSchedule[];
  /** Open an authoring surface one level deeper, on this asset. */
  onOpenAsset: (shelf: LibrarySurface, assetId: string) => void;
  /** Open an authoring surface one level deeper, on a new draft. */
  onCreateAsset: (shelf: LibrarySurface) => void;
  onLaunchEnsemble: (strategyId: EnsembleStrategyId) => void;
  onOpenRuns: () => void;
  onOpenEnsembles: () => void;
  onOpenMissions: () => void;
  onOpenTaskSources: () => void;
}): React.JSX.Element {
  const workflowsV2On = useFeatureFlag(WORKFLOWS_V2_FLAG_ID);
  const showEngines = enginesShown(workflowsV2On, workflowSummaries);
  const [chosenEngine, setEngine] = useState<EngineFilter>(null);
  // Opened only once the list has it: the builder opens another workflow when it can't find this one.
  const [importedId, setImportedId] = useState<string | null>(null);
  const importedHere = importedId !== null && workflowSummaries.some((summary) => summary.id === importedId);
  useEffect(() => {
    if (!importedHere || importedId === null) return;
    setImportedId(null);
    onOpenAsset("workflows", importedId);
  }, [importedHere, importedId, onOpenAsset]);
  const engine = showEngines ? chosenEngine : null;
  const workflows = workflowCards(workflowSummaries, { showEngine: showEngines, engine });
  const reviewers = [foremanProfileCard(foremanSummary), ...personaCards(personas, personaUpstream)];
  const actions = actionCards(sessionActions);
  const strategies = ensembleStrategyCards();
  const missions = missionCards(schedules);
  const commands = commandCards(workflowCommands, hasSnapshot, useWorkflowCommandSlots());
  const tourRef = useTourTargetRef<HTMLElement>("library:library-page");

  return (
    <main className="lib-page" ref={tourRef}>
      <header className="lib-head">
        <div>
          <p className="workflow-eyebrow">Authoring</p>
          <h2>Library</h2>
        </div>
        {/* "Nothing RUNS FROM HERE", not "nothing here runs". The distinction is load-bearing
            now that Commands are shelved beside the rest: a Command is an executable argv, and
            saving one still executes nothing - a workflow reaching its slot does, later, in a
            repository Trust has granted. The old phrasing would have read as a claim that the
            box you just typed `npm test` into is inert, which is a different promise. */}
        <p className="lib-sub">
          Everything you author once and reuse. Nothing runs from here - live state stays on
          the runs and ensembles pages.
        </p>
      </header>

      <Shelf
        id="missions"
        filter={filter}
        cards={[...missions, taskSourcesCard()]}
        crossLink={missionsCrossLink(schedules)}
        crossLinkHint="Open recurring missions - cadence, preview, and run history"
        onCrossLink={onOpenMissions}
        onOpenCard={(card) => {
          if (card.id === TASK_SOURCES_CARD_ID) onOpenTaskSources();
          else onOpenMissions();
        }}
        openHint={(card) => (card.id === TASK_SOURCES_CARD_ID
          ? "Open task sources in Settings"
          : `Open ${card.name} in recurring missions`)}
        newCard={{
          label: "New mission",
          sub: "file a task on a cadence",
          hint: "Schedule a recurring mission - it files a backlog task and never launches an agent",
          onClick: onOpenMissions,
        }}
        // The sources card is always present, so this only shows if the shelf model itself
        // returned nothing - which it cannot. Kept honest rather than removed.
        empty="No missions or sources yet."
      />

      <Shelf
        id="workflows"
        filter={filter}
        cards={workflows}
        crossLink={workflowRunsCrossLink(workflowRuns)}
        crossLinkHint="Watch the workflow runs these are bound to"
        onCrossLink={onOpenRuns}
        onOpenCard={(card) => onOpenAsset("workflows", card.id)}
        openHint={(card) => `Open ${card.name} in the workflow builder`}
        newCard={{
          label: "New workflow",
          sub: "pipeline or graph editor",
          hint: "Create a workflow draft and open it in the builder",
          onClick: () => onCreateAsset("workflows"),
        }}
        empty={engine ? `No ${ENGINE_LABELS[engine]} workflows yet.` : "No workflows yet."}
        tools={showEngines && (
          <div className="lib-shelf-tools">
            <EngineFilterControl value={engine} onChange={setEngine} />
            {workflowsV2On && <ImportWorkflow onImported={(summary) => setImportedId(summary.id)} />}
          </div>
        )}
      />

      <Shelf
        id="commands"
        filter={filter}
        cards={commands}
        // No cross-link, and no ＋ New card. The slots ship with the product, and their
        // runs are the workflow runs the first shelf already links to.
        crossLink={null}
        crossLinkHint=""
        onCrossLink={() => {}}
        onOpenCard={(card) => onOpenAsset("commands", card.id)}
        openHint={(card) => `Set what the ${card.name} Command runs on this machine`}
        newCard={null}
        // Unreachable: `commandCards` projects the built-in slots, so the shelf is
        // never empty. Kept honest rather than removed.
        empty="This build offers no Command slots."
      />

      <Shelf
        id="personas"
        filter={filter}
        cards={reviewers}
        crossLink={workflowRunsCrossLink(workflowRuns)}
        crossLinkHint="Watch the runs where these reviewers return verdicts"
        onCrossLink={onOpenRuns}
        onOpenCard={(card) => onOpenAsset("personas", card.id)}
        openHint={(card) => card.id === FOREMAN_PROFILE_ID
          ? "Edit Foreman standing guidance; unavailable to workflows or ensembles"
          : `Open ${card.name} in the Persona editor`}
        newCard={{
          label: "New Persona",
          sub: "or import .md",
          hint: "Author a new reviewer Persona",
          onClick: () => onCreateAsset("personas"),
        }}
        empty="No Personas yet."
      />

      <Shelf
        id="actions"
        filter={filter}
        cards={actions}
        crossLink={actionWaitsCrossLink(workflowRuns)}
        crossLinkHint="Watch the runs waiting on a session to carry out an action"
        onCrossLink={onOpenRuns}
        onOpenCard={(card) => onOpenAsset("actions", card.id)}
        openHint={(card) => `Open ${card.name} in the Action editor`}
        newCard={{
          label: "New action",
          sub: "exact Markdown, one skill",
          hint: "Author a new instruction a workflow stage can send",
          onClick: () => onCreateAsset("actions"),
        }}
        empty="No actions yet."
      />

      <Shelf
        id="ensembles"
        filter={filter}
        cards={strategies}
        crossLink={ensemblesCrossLink(ensembleSummaries, ensembleAttentionCount)}
        crossLinkHint="Watch ensembles, their evidence, and their decisions"
        onCrossLink={onOpenEnsembles}
        onOpenCard={(card) => onLaunchEnsemble(card.id as EnsembleStrategyId)}
        openHint={(card) => `Launch an ensemble using ${card.name}`}
        // Nothing to author: a strategy ships with the build, so the only affordance is to
        // start one.
        newCard={null}
        empty="This build offers no ensemble strategies."
      />
    </main>
  );
}
