import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { Icon } from "./Icon.tsx";
import type { SettingsCategoryId } from "@shared/settings-registry.ts";
import { availableCardCategory, type WhatsNewCard } from "@shared/whats-new.ts";
import { api } from "../lib/api.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { CardArt } from "./CardArt.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

interface WhatsNewProps {
  cards: WhatsNewCard[];
  shortcutsReady: boolean;
  canOpenShortcut: (card: WhatsNewCard, category: SettingsCategoryId) => boolean;
  onAcknowledged: (card: WhatsNewCard, category?: SettingsCategoryId) => void;
  onAcknowledgedAll: (ids: readonly string[]) => void;
}

type BusyState =
  | { kind: "single"; cardId: string; token: symbol }
  | { kind: "all"; token: symbol };

type FailedState =
  | { kind: "single"; cardId: string }
  | { kind: "all" };

export function WhatsNew({
  cards,
  shortcutsReady,
  canOpenShortcut,
  onAcknowledged,
  onAcknowledgedAll,
}: WhatsNewProps): React.JSX.Element | null {
  const flags = useContext(FeatureFlagsContext);
  const [dismissedCount, setDismissedCount] = useState(0);
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [failed, setFailed] = useState<FailedState | null>(null);
  const [liveStatus, setLiveStatus] = useState("");
  const mountedRef = useRef(true);
  const dismissRef = useRef<HTMLButtonElement | null>(null);
  const prevCardIdRef = useRef<string | null>(null);
  const activeTokenRef = useRef<symbol | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const card = cards[0];
  const cardId = card?.id ?? null;
  const total = dismissedCount + cards.length;
  const current = dismissedCount + 1;

  // When dismissing the top card reveals the next card, keep keyboard focus anchored on the
  // newly revealed card's primary Dismiss button and announce the transition for screen readers.
  // If progress updates after SSE has already revealed the next card, refresh only the live status.
  useEffect(() => {
    const prev = prevCardIdRef.current;
    prevCardIdRef.current = cardId;
    if (!card || !prev) return;
    const cardChanged = prev !== card.id;
    setLiveStatus(`Card ${current} of ${total}: ${card.title}`);
    if (cardChanged) dismissRef.current?.focus({ preventScroll: true });
  }, [card, cardId, current, total]);

  const cardBusy = busy !== null && (
    busy.kind === "all" || (card !== undefined && busy.cardId === card.id)
  );

  const acknowledgeTop = useCallback(async (category?: SettingsCategoryId) => {
    if (!card || cardBusy) return;
    // A disconnect can precede React's update of the disabled button.
    if (category && !canOpenShortcut(card, category)) return;
    const token = Symbol("whats-new-ack");
    activeTokenRef.current = token;
    setBusy({ kind: "single", cardId: card.id, token });
    setFailed(null);
    const result = await api.acknowledgeWhatsNew(card.id);
    if (!result.ok) {
      if (mountedRef.current && activeTokenRef.current === token) {
        activeTokenRef.current = null;
        setBusy((prev) => (prev?.token === token ? null : prev));
        setFailed({ kind: "single", cardId: card.id });
      }
      return;
    }
    if (mountedRef.current) {
      if (activeTokenRef.current === token) activeTokenRef.current = null;
      setBusy((prev) => (prev?.token === token ? null : prev));
      setDismissedCount((n) => n + 1);
    }
    // A disconnected window may still show a shortcut that the daemon has withdrawn.
    onAcknowledged(card, result.availableCategory === category ? category : undefined);
  }, [canOpenShortcut, card, cardBusy, onAcknowledged]);

  const acknowledgeAll = useCallback(async () => {
    if (cardBusy || cards.length <= 1) return;
    const ids = cards.map((entry) => entry.id);
    const token = Symbol("whats-new-ack-all");
    activeTokenRef.current = token;
    setBusy({ kind: "all", token });
    setFailed(null);
    const result = await api.acknowledgeAllWhatsNew(ids);
    if (!result.ok) {
      if (mountedRef.current && activeTokenRef.current === token) {
        activeTokenRef.current = null;
        setBusy((prev) => (prev?.token === token ? null : prev));
        setFailed({ kind: "all" });
      }
      return;
    }
    if (mountedRef.current) {
      if (activeTokenRef.current === token) activeTokenRef.current = null;
      setBusy((prev) => (prev?.token === token ? null : prev));
    }
    onAcknowledgedAll(result.acknowledgedIds ?? ids);
  }, [cardBusy, cards, onAcknowledgedAll]);

  const handleClose = useCallback(() => {
    if (!cardBusy) void acknowledgeTop();
  }, [acknowledgeTop, cardBusy]);

  if (!card) return null;

  const target = availableCardCategory(card, flags);
  const showError = failed !== null && (failed.kind === "all" || failed.cardId === card.id);
  const progressText = `Card ${current} of ${total}`;

  return (
    <Overlay
      id={OVERLAY_IDS.whatsNew}
      className="modal whats-new-dialog"
      role="dialog"
      ariaLabel="What's new"
      ariaModal
      closable={!cardBusy}
      onClose={handleClose}
    >
      {cards.length >= 3 && <div className="whats-new-deck-layer depth-2" aria-hidden="true" />}
      {cards.length >= 2 && <div className="whats-new-deck-layer depth-1" aria-hidden="true" />}

      <article className="whats-new-card" aria-label={card.title}>
        <header className="modal-head whats-new-head">
          <div className="whats-new-head-left">
            <h2 id="whats-new-heading" className="whats-new-kicker">What&apos;s new</h2>
            <small className="whats-new-version">v{card.introducedIn}</small>
          </div>
          {total > 1 && (
            <div className="whats-new-head-right">
              <span className="whats-new-counter" aria-hidden="true">{current} of {total}</span>
              <div
                className="whats-new-progress-rail"
                role="progressbar"
                aria-label="What's new progress"
                aria-valuemin={1}
                aria-valuemax={total}
                aria-valuenow={current}
                aria-valuetext={progressText}
              >
                {Array.from({ length: total }, (_, index) => (
                  <span
                    key={index}
                    aria-hidden="true"
                    className={index === current - 1 ? "is-current" : index < current - 1 ? "is-past" : undefined}
                  />
                ))}
              </div>
            </div>
          )}
        </header>

        <div className="modal-bleed whats-new-art">
          <CardArt kind={card.illustration} />
        </div>

        <div className="whats-new-copy">
          <h3>{card.title}</h3>
          <p>{card.body}</p>
          {showError && <p role="alert" className="settings-error">Couldn’t save your dismissal. Try again.</p>}
        </div>

        <footer className="modal-foot whats-new-foot">
          {cards.length > 1 && (
            <Tooltip label={`Dismiss all ${cards.length} remaining cards in all windows`}>
              <button
                type="button"
                className="btn btn-ghost whats-new-dismiss-all"
                disabled={cardBusy}
                onClick={() => void acknowledgeAll()}
              >
                Dismiss all ({cards.length})
              </button>
            </Tooltip>
          )}
          <div className="whats-new-actions">
            {card.action && target && (
              <Tooltip label={shortcutsReady ? "Open these settings and dismiss this card" : "Available when Fleet reconnects"}>
                <button
                  type="button"
                  className="btn"
                  disabled={cardBusy || !shortcutsReady}
                  onClick={() => void acknowledgeTop(target)}
                >
                  {card.action.label}
                  <Icon icon={ArrowUpRight} size="sm" />
                </button>
              </Tooltip>
            )}
            <Tooltip label="Dismiss this card in all windows">
              <button
                ref={dismissRef}
                type="button"
                data-dialog-default
                autoFocus
                className="btn btn-primary"
                disabled={cardBusy}
                onClick={() => void acknowledgeTop()}
              >
                Dismiss
              </button>
            </Tooltip>
          </div>
        </footer>
      </article>
      <span className="sr-only" role="status" aria-live="polite">{liveStatus}</span>
    </Overlay>
  );
}
