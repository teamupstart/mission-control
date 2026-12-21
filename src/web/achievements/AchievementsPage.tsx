import { useContext, useEffect, useMemo, useRef } from "react";
import { Sparkles } from "lucide-react";

import { CONDUCTOR_INTEGRATION_ENABLED } from "@shared/conductor-integration.ts";
import { MAX_LEVEL } from "@shared/achievements.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { useUiConfig } from "../lib/uiConfig.ts";
import { Icon } from "../components/Icon.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useAchievements } from "./store.ts";
import { AchievementEmblem } from "./AchievementEmblem.tsx";
import { LevelTrack, NextStopPanel } from "./LevelTrack.tsx";
import {
  LADDERS_BLURB,
  achievementAnchorId,
  achievementsModel,
  type AchievementGroupModel,
  type AchievementItemModel,
  type LadderModel,
} from "./model.ts";

/**
 * One achievement: its emblem, name and tags, what you did (or how to unlock it), and when.
 * A locked item has a dashed border; one a level needs has a gold border and a `◆ Level n` tag.
 * `target` is the item a View link named: it glows once and settles, or under reduced motion
 * keeps a static highlight.
 */
export function AchievementItem({ item, target }: { item: AchievementItemModel; target: boolean }): React.JSX.Element {
  const { def, unlock } = item;
  const locked = unlock === null;
  return (
    <li
      id={achievementAnchorId(def.id)}
      className={`achievement-item${locked ? " is-locked" : ""}${def.gatesLevel !== undefined ? " is-gate" : ""}${target ? " is-target" : ""}`}
      {...(target ? { "aria-current": "true" as const } : {})}
    >
      <AchievementEmblem emblem={def.emblem} locked={locked} />
      <div className="achievement-item-body">
        <span className="achievement-item-name">
          {def.name}
          {item.featureTag && <span className="achievement-tag">{item.featureTag}</span>}
          {def.gatesLevel !== undefined && <span className="achievement-tag is-gate">◆ Level {def.gatesLevel}</span>}
        </span>
        <span className="achievement-item-text">
          {locked && <span className="achievement-how-label">How: </span>}
          {item.text}
        </span>
        <span className="achievement-item-when">{item.when}</span>
      </div>
    </li>
  );
}

/**
 * A ladder: what it counts, its value against the next tier, and a log-spaced rail with a tick
 * per tier. `◆` follows each tier a level needs.
 */
export function LadderCard({ ladder, target }: { ladder: LadderModel; target: boolean }): React.JSX.Element {
  const { def, value, next } = ladder;
  return (
    <li
      id={achievementAnchorId(`${def.id}:${def.tiers[0]}`)}
      className={`ladder-card${target ? " is-target" : ""}`}
      {...(target ? { "aria-current": "true" as const } : {})}
    >
      <div className="ladder-card-top">
        <AchievementEmblem emblem={def.emblem} locked={ladder.reachedTiers === 0} />
        <span className="ladder-card-name">
          {def.name}
          <small>{def.counts}</small>
        </span>
        <span className="ladder-card-value">
          {value.toLocaleString("en")}
          {next !== null && <small> / {next.toLocaleString("en")}</small>}
          <span className="sr-only">, {ladder.reachedTiers} of {def.tiers.length} tiers reached</span>
        </span>
      </div>
      <div className="ladder-ticks" aria-hidden>
        <span className="ladder-ticks-base"><span style={{ width: `${ladder.fill}%` }} /></span>
        {ladder.ticks.map((tick) => (
          <span
            key={tick.threshold}
            className={`ladder-tick${tick.reached ? " is-reached" : ""}${tick.gatesLevel !== null ? " is-gate" : ""}`}
            style={{ left: `${tick.at}%` }}
          >
            <b />
            <span>{tick.label}{tick.gatesLevel !== null ? "◆" : ""}</span>
          </span>
        ))}
      </div>
    </li>
  );
}

function GroupSection({ group, target }: { group: AchievementGroupModel; target: string | null }): React.JSX.Element {
  const headingId = `achievement-group-${group.id}`;
  return (
    <section className="achievement-group" aria-labelledby={headingId}>
      <div className="achievement-group-head">
        <h3 id={headingId}>{group.title}</h3>
        <span className="achievement-group-count">{group.earned} of {group.items.length}</span>
      </div>
      <p className="achievement-group-blurb">{group.blurb}</p>
      <ul className="achievement-list">
        {group.items.map((item) => <AchievementItem key={item.def.id} item={item} target={target === item.def.id} />)}
      </ul>
    </section>
  );
}

/** The page while Settings > Achievements has them off: tracking carries on, nothing is shown. */
function OffState(): React.JSX.Element {
  return (
    <div className="workflow-empty achievements-off">
      <span className="workflow-empty-mark achievements-off-mark" aria-hidden="true">
        <Icon icon={Sparkles} size="lg" />
      </span>
      <p>
        Achievements are off. Progress is still tracked on this machine.{" "}
        <Tooltip label="Turn achievements back on in Settings">
          <a href="#/settings/achievements">Open Settings › Achievements</a>
        </Tooltip>
      </p>
    </div>
  );
}

/**
 * `#/achievements`: the Career track. The level track and its gates lead, the next stop sits
 * under it, then the ladders on the left and every offered achievement, locked or unlocked, on
 * the right. Everything is read from the achievements store, so it updates live as the daemon
 * reports unlocks.
 *
 * Mounted only while the `achievements` flag is on (App withholds the route otherwise). With
 * `item`, the page scrolls to that achievement or ladder, which glows once.
 */
export function AchievementsPage({ item }: { item?: string }): React.JSX.Element {
  const { view } = useAchievements();
  const enabled = useUiConfig().achievementsEnabled;
  const flags = useContext(FeatureFlagsContext);
  const voice = resolveFeatureFlag(VOICE_FLAG, flags);
  const model = useMemo(
    () => view ? achievementsModel(view, { flags, pipelineIntegration: CONDUCTOR_INTEGRATION_ENABLED, voice, now: Date.now() }) : null,
    [view, flags, voice],
  );
  const scrolledTo = useRef<string | null>(null);
  const target = item ?? null;
  // Scroll once per named item, after the model can draw it. A later live update re-renders the
  // page but never yanks it back to the item the operator has already scrolled away from.
  useEffect(() => {
    if (!target || !model || !enabled || scrolledTo.current === target) return;
    const element = document.getElementById(achievementAnchorId(target));
    if (!element) return;
    scrolledTo.current = target;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    element.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
  }, [target, model, enabled]);

  const head = (
    <header className="workflow-page-head achievements-head">
      <div>
        <p className="workflow-eyebrow achievements-eyebrow">Achievements</p>
        <h2>Your track</h2>
      </div>
      {enabled && model && (
        <p className="workflow-page-blurb">
          Level {model.level} of {MAX_LEVEL} · {model.earned} of {model.total} earned. Kept on this machine only.
        </p>
      )}
    </header>
  );

  if (!enabled) {
    return <main className="workflow-page achievements-page">{head}<OffState /></main>;
  }
  if (!model) {
    return (
      <main className="workflow-page achievements-page">
        {head}
        <p className="achievements-loading" role="status">Reading your track…</p>
      </main>
    );
  }
  const ladderTarget = target?.includes(":") ? target.slice(0, target.lastIndexOf(":")) : null;
  return (
    <main className="workflow-page achievements-page">
      {head}
      <section className="achievements-track-card" aria-label="Your level">
        <LevelTrack stations={model.stations} railFill={model.railFill} />
      </section>
      {model.next && <NextStopPanel next={model.next} />}
      <div className="achievements-columns">
        <section className="achievements-ladders" aria-labelledby="achievement-group-ladders">
          <div className="achievement-group-head">
            <h3 id="achievement-group-ladders">Ladders</h3>
            <span className="achievement-group-count">{model.tiersEarned} of {model.tiersTotal} tiers</span>
          </div>
          <p className="achievement-group-blurb">{LADDERS_BLURB} ◆ marks a tier a level needs.</p>
          <ul className="ladder-list">
            {model.ladders.map((ladder) => (
              <LadderCard key={ladder.def.id} ladder={ladder} target={ladderTarget === ladder.def.id} />
            ))}
          </ul>
        </section>
        <div className="achievements-groups">
          {model.groups.map((group) => <GroupSection key={group.id} group={group} target={target} />)}
        </div>
      </div>
    </main>
  );
}
