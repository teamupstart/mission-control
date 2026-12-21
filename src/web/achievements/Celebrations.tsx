import { useContext, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { LEVELS, MAX_LEVEL, yeggeLabel, type AchievementsView } from "@shared/achievements.ts";
import {
  backOnHeadline,
  backfillBreakdown,
  backfillHeadline,
  countsFromTodayLine,
  gatingProgress,
  levelEyebrow,
  levelSentence,
  namesLine,
  ribbonEyebrow,
  unlockDid,
  unlockEmblem,
  unlockName,
} from "@shared/achievement-celebrations.ts";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import { VOICE_FLAG, type VoiceState } from "@shared/voice.ts";
import { Icon } from "../components/Icon.tsx";
import { Overlay, OVERLAY_IDS } from "../components/Overlay.tsx";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { useUiConfig } from "../lib/uiConfig.ts";
import { AchievementEmblem } from "./AchievementEmblem.tsx";
import { LevelTrack } from "./LevelTrack.tsx";
import { railFill, stationModels, type StationModel } from "./model.ts";
import { useAchievements } from "./store.ts";
import { celebrationHold, useCelebrations, type Celebration } from "./celebrations.ts";

/** How long the ribbon stays before it dismisses itself, unless a pointer or focus rests on it. */
export const RIBBON_MS = 7_000;

/** One small numbered circle per level, joined by short lines, the current level filled. */
function MiniTrack({ level }: { level: number }): React.JSX.Element {
  return (
    <span className="unlock-ribbon-track" role="img" aria-label={`Level ${level} of ${MAX_LEVEL}`}>
      {LEVELS.map((def) => (
        <span key={def.level} className="unlock-ribbon-step">
          {def.level > 0 && <span className={`unlock-ribbon-join${def.level <= level ? " is-on" : ""}`} aria-hidden />}
          <span
            className={`unlock-ribbon-dot${def.level < level ? " is-on" : def.level === level ? " is-current" : ""}`}
            aria-hidden
          >
            {def.level}
          </span>
        </span>
      ))}
    </span>
  );
}

/**
 * An ordinary unlock: one row across the content, directly under the title bar. It never takes
 * focus (`role="status"`), dismisses itself after `RIBBON_MS` with a draining bar, and waits while
 * a pointer or keyboard focus rests on it. Several unlocks together are one ribbon led by the
 * biggest, with "+n more".
 */
export function UnlockRibbon({
  celebration,
  view,
  chimeOn,
  onView,
  onClose,
}: {
  celebration: Celebration;
  view: AchievementsView;
  chimeOn: boolean;
  onView: (key: string) => void;
  onClose: () => void;
}): React.JSX.Element | null {
  const lead = celebration.lead;
  // Pointer and keyboard focus pause independently: moving the pointer away while a button keeps
  // focus, or tabbing out while the pointer still rests on it, leaves the ribbon paused.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const remaining = useRef(RIBBON_MS);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    if (paused) return;
    const started = Date.now();
    const timer = setTimeout(() => close.current(), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - started));
    };
  }, [paused]);

  if (!lead) return null;
  const others = celebration.keys.filter((key) => key !== lead);
  const unlocked = new Set(view.unlocks.map((unlock) => unlock.key));
  const gating = gatingProgress(lead, unlocked, view.level);
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Pointer and focus only pause the timer while someone reads or reaches its buttons; the ribbon must stay a status live region.
    <div
      className={`unlock-ribbon${paused ? " is-paused" : ""}`}
      role="status"
      aria-label="Achievement unlocked"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); }}
    >
      <AchievementEmblem emblem={unlockEmblem(lead)} locked={false} />
      <div className="unlock-ribbon-body">
        <p className="unlock-ribbon-eyebrow">{ribbonEyebrow(lead)}</p>
        <p className="unlock-ribbon-text">
          <strong className="unlock-ribbon-name">{unlockName(lead)}</strong>
          <span className="unlock-ribbon-did"> · {unlockDid(lead)} {gating ?? "Nicely done."}</span>
        </p>
      </div>
      {others.length > 0 && (
        <span className="unlock-ribbon-more">
          +{others.length} more<span className="sr-only">: {namesLine(others)}</span>
        </span>
      )}
      <MiniTrack level={view.level} />
      {chimeOn && <span className="unlock-ribbon-chime" aria-hidden>♪ chime</span>}
      <Tooltip label="Open your track at this achievement">
        <button type="button" className="btn btn-sm unlock-ribbon-view" onClick={() => onView(lead)}>
          View on your track
        </button>
      </Tooltip>
      <Tooltip label="Dismiss">
        <button type="button" className="icon-btn" aria-label="Dismiss achievement" onClick={onClose}>
          <Icon icon={X} size="md" />
        </button>
      </Tooltip>
      <span className="unlock-ribbon-drain" aria-hidden style={{ animationDuration: `${RIBBON_MS}ms` }} />
    </div>
  );
}

/** The track a dialog draws: compact, its fill sliding from `fromPercent` to the new station. */
function CelebrationTrack({ view, level, fromPercent }: { view: AchievementsView; level: number; fromPercent: number }): React.JSX.Element {
  const unlocked = new Set(view.unlocks.map((unlock) => unlock.key));
  // The compact track draws no how-to, so the voice preview plays no part here.
  const stations = stationModels(level, unlocked, view.ladders, true);
  return (
    <div className="achievement-celebration-track" style={{ "--fill-from": `${fromPercent}%` } as React.CSSProperties}>
      <LevelTrack stations={stations} railFill={railFill(level, stations)} compact />
    </div>
  );
}

function stationsAt(view: AchievementsView, level: number, voice: boolean): StationModel[] {
  return stationModels(level, new Set(view.unlocks.map((unlock) => unlock.key)), view.ladders, voice);
}

/** "Next stop" and its gate cards, each with its how-to. Absent at the top level. */
function NextStop({ next }: { next: StationModel }): React.JSX.Element {
  const { level, gates } = next;
  return (
    <section className="achievement-celebration-next" aria-label={`Next stop: ${level.level} ${level.name}`}>
      <p className="achievement-celebration-label">
        Next stop · {level.level} {level.name} · {yeggeLabel(level.yegge)}: {level.yeggeLine.toLowerCase()}
      </p>
      <ul className="achievement-celebration-gates">
        {gates.map((gate) => {
          const emblem = gate.achievement?.emblem ?? gate.ladder?.emblem;
          return (
            <li key={gate.key} className={`achievement-celebration-gate${gate.done ? " is-done" : ""}`}>
              {emblem && <AchievementEmblem emblem={emblem} locked={!gate.done} />}
              <div>
                <span className="achievement-celebration-gate-name">{gate.label}</span>
                <span className="achievement-celebration-gate-how">
                  {gate.done ? "Done." : <><span className="achievement-how-label">How: </span>{gate.how}</>}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function AlsoUnlocked({ keys, label = "Also unlocked" }: { keys: readonly string[]; label?: string }): React.JSX.Element | null {
  if (keys.length === 0) return null;
  return (
    <p className="achievement-celebration-also">
      <AchievementEmblem emblem={unlockEmblem(keys[0]!)} locked={false} />
      <span>{label}: <b>{namesLine(keys)}</b></span>
    </p>
  );
}

function DialogHead({ title, onClose }: { title: string; onClose: () => void }): React.JSX.Element {
  return (
    <header className="modal-head">
      <h2>{title}</h2>
      <Tooltip label="Close (Escape)">
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <Icon icon={X} size="md" />
        </button>
      </Tooltip>
    </header>
  );
}

/**
 * A level reached: a centred dialog with the level, what earned it, the compact track with its
 * marker sliding to the new station, the next stop with its gates (or the top-level note), and
 * what else unlocked with it. Escape, Close or ✕ dismisses it.
 */
export function LevelUpDialog({
  celebration,
  view,
  onOpenTrack,
  onClose,
}: {
  celebration: Celebration;
  view: AchievementsView;
  onOpenTrack: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const level = celebration.levelReached ?? view.level;
  // A voice gate's how-to says to turn Voice on first while the preview is off.
  const voice = resolveFeatureFlag(VOICE_FLAG, useContext(FeatureFlagsContext));
  const stations = stationsAt(view, level, voice);
  const next = level < MAX_LEVEL ? stations[level + 1]! : null;
  return (
    <Overlay
      id={OVERLAY_IDS.achievementLevelUp}
      onClose={onClose}
      className="modal achievement-celebration-dialog is-level-up"
      role="dialog"
      ariaModal
      ariaLabel="Level up"
    >
      <DialogHead title="Level up" onClose={onClose} />
      <div className="modal-bleed achievement-celebration-body">
        <p className="achievement-celebration-eyebrow">{levelEyebrow(level)}</p>
        <h3 className="achievement-celebration-title">{LEVELS[level]?.name}</h3>
        <p className="achievement-celebration-lead">{levelSentence(level)}</p>
        <CelebrationTrack view={view} level={level} fromPercent={(celebration.levelBefore / MAX_LEVEL) * 100} />
        {next && <NextStop next={next} />}
        <AlsoUnlocked keys={celebration.keys} />
      </div>
      <footer className="modal-foot">
        <span className="actions-spacer" />
        <Tooltip label="Open the achievements page">
          <button type="button" className="btn" onClick={onOpenTrack}>View your track</button>
        </Tooltip>
        <Tooltip label="Close this dialog (Escape)">
          <button type="button" data-dialog-default className="btn btn-primary" onClick={onClose}>Close</button>
        </Tooltip>
      </footer>
    </Overlay>
  );
}

/**
 * One summary for many unlocks: the first enable's backfill ("You've already earned 21
 * achievements and reached level 1, Solo."), or turning achievements back on ("3 earned while they
 * were off"). Live unlocks pending with it are listed alongside rather than celebrated again.
 */
export function AchievementsSummaryDialog({
  celebration,
  view,
  onOpenTrack,
  onClose,
}: {
  celebration: Celebration;
  view: AchievementsView;
  onOpenTrack: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const summary = celebration.summary!;
  const backfill = summary.kind === "backfill";
  const level = celebration.levelReached ?? celebration.levelBefore;
  return (
    <Overlay
      id={OVERLAY_IDS.achievementSummary}
      onClose={onClose}
      className="modal achievement-celebration-dialog is-summary"
      role="dialog"
      ariaModal
      ariaLabel={backfill ? "Achievements are on" : "Achievements are back on"}
    >
      <DialogHead title={backfill ? "Achievements are on" : "Achievements are back on"} onClose={onClose} />
      <div className="modal-bleed achievement-celebration-body">
        {backfill ? (
          <>
            <p className="achievement-celebration-eyebrow">Your starting point</p>
            <h3 className="achievement-celebration-headline">{backfillHeadline(summary.keys.length, level)}</h3>
            <CelebrationTrack view={view} level={level} fromPercent={0} />
            <p className="achievement-celebration-lead">{backfillBreakdown(summary.keys)}</p>
            <p className="achievement-celebration-lead">{countsFromTodayLine()}</p>
          </>
        ) : (
          <>
            <p className="achievement-celebration-eyebrow">While they were off</p>
            <h3 className="achievement-celebration-headline">{backOnHeadline(summary.keys.length)}</h3>
            {celebration.levelReached !== null && (
              <CelebrationTrack view={view} level={level} fromPercent={(celebration.levelBefore / MAX_LEVEL) * 100} />
            )}
            {celebration.levelReached !== null && (
              <p className="achievement-celebration-lead">
                You reached level {celebration.levelReached}, {LEVELS[celebration.levelReached]?.name}.
              </p>
            )}
            <ul className="achievement-celebration-list" aria-label="Earned while they were off">
              {summary.keys.map((key) => (
                <li key={key}>
                  <AchievementEmblem emblem={unlockEmblem(key)} locked={false} />
                  <span><b>{unlockName(key)}.</b> {unlockDid(key)}</span>
                </li>
              ))}
            </ul>
          </>
        )}
        <AlsoUnlocked keys={celebration.liveKeys.filter((key) => !summary.keys.includes(key))} label="Also unlocked just now" />
      </div>
      <footer className="modal-foot">
        <span className="actions-spacer" />
        <Tooltip label="Close this summary (Escape)">
          <button type="button" className="btn" onClick={onClose}>Later</button>
        </Tooltip>
        <Tooltip label="Open the achievements page">
          <button type="button" data-dialog-default className="btn btn-primary" onClick={onOpenTrack}>See your track</button>
        </Tooltip>
      </footer>
    </Overlay>
  );
}

/**
 * The dashboard's one place celebrations are drawn. Rendered only while the Achievements flag is
 * on; reads the achievements store, holds as `celebrationHold` says, and draws the ribbon or a
 * dialog for the celebration showing.
 */
export function AchievementCelebrations({
  voice,
  away,
  localTourActive,
  digestShowing,
  onOpenTrack,
}: {
  voice: VoiceState | null;
  away: boolean | null;
  /** A tour running in this window, before the daemon has announced the window. */
  localTourActive: boolean;
  digestShowing: boolean;
  onOpenTrack: (item?: string) => void;
}): React.JSX.Element | null {
  const { view } = useAchievements();
  const chimeOn = useUiConfig().achievementsChime;
  const hold = view
    ? celebrationHold({ voice, away, tourActive: view.tourActive || localTourActive, enabled: view.enabled, digestShowing })
    : null;
  const { current, dismiss } = useCelebrations(view, hold, chimeOn);
  // A hold that starts while one is showing suspends it: the queue keeps it as current, so it comes
  // back (a ribbon with its full time again) once the reply ends, the tour closes or Away goes off.
  // Turning achievements off dismisses it instead, in `useCelebrations`.
  if (!current || !view || hold) return null;
  const open = (item?: string) => {
    dismiss();
    onOpenTrack(item);
  };
  if (current.kind === "ribbon") {
    return <UnlockRibbon celebration={current} view={view} chimeOn={chimeOn} onView={(key) => open(key)} onClose={dismiss} />;
  }
  if (current.kind === "level-up") {
    return <LevelUpDialog celebration={current} view={view} onOpenTrack={() => open()} onClose={dismiss} />;
  }
  return <AchievementsSummaryDialog celebration={current} view={view} onOpenTrack={() => open()} onClose={dismiss} />;
}
