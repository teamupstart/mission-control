import { useEffect } from "react";
import { X } from "lucide-react";
import { Icon } from "./Icon.tsx";
import type { AwayDigest } from "@shared/away-buffer.ts";
import { unlockEmblem, type AwayAchievementLine } from "@shared/achievement-celebrations.ts";
import { AchievementEmblem } from "../achievements/AchievementEmblem.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

const LEVEL_EMBLEM = { kind: "glyph", glyph: "✦" } as const;

/**
 * One achievement line: its emblem, the bold opening and the rest. A level reached is the lead
 * line, on a gold-tinted band.
 */
function AchievementLine({ line }: { line: AwayAchievementLine }): React.JSX.Element {
  return (
    <li className={`away-digest-achievement${line.level ? " is-level" : ""}`}>
      <AchievementEmblem emblem={line.key ? unlockEmblem(line.key) : LEVEL_EMBLEM} locked={false} />
      <span>
        {line.title && <b>{line.title}</b>}
        {line.title && line.text ? " " : ""}
        {line.text}
      </span>
    </li>
  );
}

/** "12 minutes" / "1 hour 5 minutes" - how long you were away. */
function span(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"}`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const hours = `${h} hour${h === 1 ? "" : "s"}`;
  return m === 0 ? hours : `${hours} ${m} minute${m === 1 ? "" : "s"}`;
}

/**
 * What you come back to: one card summarising the away window, in place of the six
 * notifications the old AFK mode would have fired.
 *
 * Shown only when there is something to say - the daemon returns 204 for a quiet
 * window, so this never renders an empty "nothing happened" card. Dismissal is
 * explicit rather than timed: the whole promise is that you can read it in your own
 * time when you sit down, and a toast that faded while you were still walking back
 * would defeat the feature.
 */
export function AwayDigestCard({
  digest,
  onDismiss,
  onOpenReport,
  onOpenAchievements,
  onShown,
}: {
  digest: AwayDigest;
  onDismiss: () => void;
  onOpenReport: () => void;
  /** Opens the achievements page; offered only when the digest carries achievement lines. */
  onOpenAchievements?: () => void;
  /** Called once this digest has rendered, so the receipt for its achievement lines can go. */
  onShown?: (digest: AwayDigest) => void;
}): React.JSX.Element {
  const achievements = digest.achievements ?? [];
  useEffect(() => {
    onShown?.(digest);
  }, [digest, onShown]);
  return (
    <Overlay
      id={OVERLAY_IDS.digest}
      onClose={onDismiss}
      as="aside"
      className="away-digest"
      role="dialog"
      ariaLabel="While you were away"
    >
      <header className="away-digest-head">
        <h2>While you were away</h2>
        {/* A digest of achievement lines alone, read after a restart, has no window to measure. */}
        <span className="away-digest-span">{digest.awayMs > 0 ? span(digest.awayMs) : ""}</span>
        <Tooltip label="Dismiss this digest">
          <button className="icon-btn" aria-label="Dismiss" onClick={onDismiss}>
            <Icon icon={X} size="md" />
          </button>
        </Tooltip>
      </header>

      <div className="away-digest-body">
        {/* The model's prose when it landed; the deterministic rollup is always
            there beneath it, so a missing or logged-out claude costs the wording,
            never the summary. Without the prose the rollup IS the summary, so it
            is promoted out of its micro-label styling rather than left as a
            caption with nothing to caption. */}
        {digest.narrative && <p className="away-digest-narrative">{digest.narrative}</p>}
        <p className={`away-digest-rollup${digest.narrative ? "" : " is-lead"}`}>{digest.rollup}</p>

        <ul className="away-digest-list">
          {/* Achievements first, a level reached leading; then the window's own lines. */}
          {achievements.map((line, i) => (
            <AchievementLine key={`achievement-${i}`} line={line} />
          ))}
          {digest.lines.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      </div>

      <footer className="away-digest-foot">
        {onOpenAchievements && achievements.length > 0 && (
          <Tooltip label="Open your achievements">
            <button className="btn" onClick={onOpenAchievements}>
              Open achievements
            </button>
          </Tooltip>
        )}
        <Tooltip label="Open the full sitrep - every session and the backlog">
          <button className="btn" onClick={onOpenReport}>
            Open sitrep
          </button>
        </Tooltip>
        <Tooltip label="Dismiss this digest">
          <button data-dialog-default className="btn btn-primary" onClick={onDismiss}>
            Got it
          </button>
        </Tooltip>
      </footer>
    </Overlay>
  );
}
