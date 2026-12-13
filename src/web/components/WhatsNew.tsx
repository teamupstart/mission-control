import { useContext, useState } from "react";
import type { SettingsCategoryId } from "@shared/settings-registry.ts";
import { availableCardCategory, type WhatsNewCard } from "@shared/whats-new.ts";
import { api } from "../lib/api.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { Tooltip } from "./Tooltip.tsx";

interface CardControls {
  shortcutsReady: boolean;
  canOpenShortcut: (card: WhatsNewCard, category: SettingsCategoryId) => boolean;
  onAcknowledged: (card: WhatsNewCard, category?: SettingsCategoryId) => void;
}

export function WhatsNew({ cards, ...controls }: { cards: WhatsNewCard[] } & CardControls) {
  return (
    <section className="whats-new" aria-labelledby="whats-new-heading">
      <h2 id="whats-new-heading">What's new</h2>
      {cards.map(card => <Announcement key={card.id} card={card} {...controls} />)}
    </section>
  );
}

function Announcement({ card, shortcutsReady, canOpenShortcut, onAcknowledged }: { card: WhatsNewCard } & CardControls) {
  const flags = useContext(FeatureFlagsContext);
  const target = availableCardCategory(card, flags);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function acknowledge(category?: SettingsCategoryId) {
    // A disconnect can precede React's update of the disabled button.
    if (category && !canOpenShortcut(card, category)) return;
    setBusy(true);
    setFailed(false);
    const result = await api.acknowledgeWhatsNew(card.id);
    if (!result.ok) {
      setBusy(false);
      setFailed(true);
      return;
    }
    // A disconnected window may still show a shortcut that the daemon has withdrawn.
    onAcknowledged(card, result.availableCategory === category ? category : undefined);
  }

  return (
    <article className="app-banner" aria-label={card.title}>
      <div className="app-banner-copy">
        <strong>{card.title}</strong>
        <p>{card.body}</p>
        {failed && <p role="alert" className="settings-error">Couldn’t save your dismissal. Try again.</p>}
      </div>
      <div className="app-banner-actions">
        {card.action && target && (
          <Tooltip label={shortcutsReady ? "Open these settings and dismiss this card" : "Available when Fleet reconnects"}>
            <button type="button" className="btn btn-primary" disabled={busy || !shortcutsReady} onClick={() => void acknowledge(target)}>
              {card.action.label}
            </button>
          </Tooltip>
        )}
        <Tooltip label="Dismiss this card in all windows">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void acknowledge()}>
            Dismiss
          </button>
        </Tooltip>
      </div>
    </article>
  );
}
