import { MAX_LEVEL, yeggeLabel, yeggePhrase } from "@shared/achievements.ts";
import { AchievementEmblem } from "./AchievementEmblem.tsx";
import { TOP_LEVEL_CAPTION, TRACK_CAPTION, type GateModel, type StationModel } from "./model.ts";

const STATE_WORDS: Record<StationModel["state"], string> = {
  done: "reached",
  current: "your level",
  next: "next",
  future: "ahead",
};

function GateChip({ gate }: { gate: GateModel }): React.JSX.Element {
  return (
    <li className={`level-gate${gate.done ? " is-done" : ""}`}>
      <span className="level-gate-mark" aria-hidden>{gate.done ? "✓" : "○"}</span>
      <span className="level-gate-name">{gate.label}</span>
      {!gate.done && gate.progress && (
        <span className="level-gate-progress">
          {gate.progress.value.toLocaleString("en")}/{gate.progress.tier.toLocaleString("en")}
        </span>
      )}
      <span className="sr-only">{gate.done ? ", done" : ", still needed"}</span>
    </li>
  );
}

/**
 * Every level on a rail, one station each, filled to the current level plus the share of the
 * next level's gates already met.
 *
 * Exported for the celebrations: the level-up and summary dialogs draw the `compact` track, which
 * keeps the circles, names and Yegge lines and drops the gate checklists. The page draws the full
 * one, with each level's gates listed under it and the caption beneath.
 */
export function LevelTrack({
  stations,
  railFill,
  compact = false,
}: {
  stations: readonly StationModel[];
  /** Percent of the rail filled, from `railFill` in `model.ts`. */
  railFill: number;
  compact?: boolean;
}): React.JSX.Element {
  const top = stations.find((station) => station.state === "current")?.level.level === MAX_LEVEL;
  // The stylesheet lays out one column per station and runs the rail between the outer centres.
  const columns = { "--level-count": stations.length } as React.CSSProperties;
  return (
    <div className={`level-track${compact ? " is-compact" : ""}`} style={columns}>
      <div className="level-rail" aria-hidden>
        <span className="level-rail-fill" style={{ width: `${railFill}%` }} />
      </div>
      <ol className="level-stations" aria-label="Level track">
        {stations.map(({ level, state, gates }) => (
          <li
            key={level.level}
            className={`level-station is-${state}`}
            {...(state === "current" ? { "aria-current": "step" as const } : {})}
          >
            <span className="level-dot" aria-hidden>{level.level}</span>
            <span className="level-name">
              <span className="sr-only">Level {level.level}, </span>
              {level.name}
              <span className="sr-only">, {STATE_WORDS[state]}</span>
            </span>
            <span className="level-yegge">{yeggeLabel(level.yegge)}</span>
            {!compact && level.yegge.relation !== "below" && <span className="level-yegge-line">{level.yeggeLine}</span>}
            {!compact && (
              <ul className="level-gates" aria-label={`What ${level.name} needs`}>
                {gates.length === 0 ? (
                  <li className="level-gate is-done is-start">
                    <span className="level-gate-mark" aria-hidden>✓</span>
                    <span className="level-gate-name">Where everyone starts</span>
                  </li>
                ) : (
                  gates.map((gate) => <GateChip key={gate.key} gate={gate} />)
                )}
              </ul>
            )}
          </li>
        ))}
      </ol>
      {!compact && <p className="level-track-caption">{TRACK_CAPTION}</p>}
      {top && <p className="level-track-caption">{TOP_LEVEL_CAPTION}</p>}
    </div>
  );
}

/**
 * The level after yours and one card per gate it needs, each with its how-to and, for a ladder
 * gate, a bar of progress toward the tier. Not drawn at the top level.
 */
export function NextStopPanel({ next }: { next: StationModel }): React.JSX.Element {
  const { level, gates } = next;
  return (
    <section className="next-stop" aria-labelledby="next-stop-title">
      <div className="next-stop-label">
        <p className="next-stop-eyebrow">Next stop</p>
        <h3 id="next-stop-title">{level.level} · {level.name}</h3>
        <p className="next-stop-yegge">{yeggePhrase(level.yegge)}: {level.yeggeLine.toLowerCase()}</p>
      </div>
      <ul className="next-stop-gates">
        {gates.map((gate) => {
          const emblem = gate.achievement?.emblem ?? gate.ladder?.emblem;
          return (
            <li key={gate.key} className={`next-stop-gate${gate.done ? " is-done" : ""}`}>
              {emblem && <AchievementEmblem emblem={emblem} locked={!gate.done} />}
              <div className="next-stop-gate-body">
                <span className="next-stop-gate-name">{gate.label}</span>
                {gate.done ? (
                  <span className="next-stop-gate-how">Done.</span>
                ) : (
                  <span className="next-stop-gate-how"><span className="achievement-how-label">How: </span>{gate.how}</span>
                )}
                {gate.progress && (
                  <>
                    <span className="next-stop-bar" aria-hidden>
                      <span style={{ width: `${Math.min(100, (gate.progress.value / gate.progress.tier) * 100)}%` }} />
                    </span>
                    <span className="next-stop-count">
                      {Math.min(gate.progress.value, gate.progress.tier).toLocaleString("en")} of {gate.progress.tier.toLocaleString("en")}
                    </span>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
