import { useEffect, useState } from "react";
import { TRUSTED_FOLDERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { TrustedFoldersOfferFolder, TrustedFoldersOfferView } from "@shared/trusted-folders.ts";
import { answerTrustedFoldersOffer, fetchTrustedFoldersOffer } from "../lib/api.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The one-time Trusted folders offer in Settings > Setup > Repositories, for an install that
 * upgraded into the feature: trust the default indexed directories that exist and hold
 * repositories, each ticked, or **Not now**. Upgrading trusts nothing by itself; a fresh install
 * trusted these silently when it was created and never sees this card. The daemon decides whether
 * it shows (`GET /api/trust/folders/offer`), and either answer records it as answered, so it does
 * not come back. A refused answer changes nothing and keeps the card with the daemon's sentence.
 */
export function TrustedFoldersOfferCard(): React.JSX.Element | null {
  const enabled = useFeatureFlag(TRUSTED_FOLDERS_FLAG_ID);
  const [offer, setOffer] = useState<TrustedFoldersOfferView | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setOffer(null);
      return;
    }
    let live = true;
    void fetchTrustedFoldersOffer().then((read) => {
      // A read that fails shows nothing: the offer is a convenience, never a blocker in Setup.
      if (!live || !read.ok) return;
      setOffer(read.view);
      setSelected(new Set(read.view.folders.map((folder) => folder.path)));
    });
    return () => { live = false; };
  }, [enabled]);

  if (!enabled || !offer?.show || offer.folders.length === 0) return null;

  const answer = async (trust: readonly string[]) => {
    setBusy(true);
    setError(null);
    const result = await answerTrustedFoldersOffer(trust);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setOffer(result.view);
  };

  const toggle = (path: string, on: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  return (
    <TrustedFoldersOffer
      folders={offer.folders}
      selected={selected}
      busy={busy}
      error={error}
      onToggle={toggle}
      onAnswer={(trust) => void answer(trust)}
    />
  );
}

export interface TrustedFoldersOfferProps {
  folders: readonly TrustedFoldersOfferFolder[];
  selected: ReadonlySet<string>;
  busy: boolean;
  error: string | null;
  onToggle(path: string, on: boolean): void;
  /** The ticked folders for **Trust selected folders**, none for **Not now**. */
  onAnswer(trust: readonly string[]): void;
}

/** The card itself, drawn from the offer the daemon answered. */
export function TrustedFoldersOffer({ folders, selected, busy, error, onToggle, onAnswer }: TrustedFoldersOfferProps): React.JSX.Element {
  const picked = folders.filter((folder) => selected.has(folder.path)).map((folder) => folder.path);
  return (
    <article className="setup-row trusted-folders-offer" aria-label="Trust your repository folders">
      <div className="setup-row-main">
        <div className="setup-row-title"><strong>Trust your repository folders</strong></div>
        <p className="setup-impact">
          Every repository inside a trusted folder, at any depth, gets Foreman, Workflows and GitHub
          Inspector, including repositories cloned there later. YOLO merges stay per repository.
          Nothing is trusted until you choose.
        </p>
        <ul className="trusted-folders-offer-list">
          {folders.map((folder) => (
            <li key={folder.path}>
              <label>
                <Tooltip label={`Include ${folder.displayPath} when you trust the selected folders`}>
                  <input
                    type="checkbox"
                    checked={selected.has(folder.path)}
                    disabled={busy}
                    onChange={(event) => onToggle(folder.path, event.target.checked)}
                  />
                </Tooltip>
                <Tooltip label={folder.path}>
                  <span className="trusted-folders-offer-path">{folder.displayPath}</span>
                </Tooltip>
                <span className="trusted-folders-offer-count">
                  {folder.repoCount === 0
                    ? "no repositories yet"
                    : `${folder.repoCount} ${folder.repoCount === 1 ? "repository" : "repositories"}`}
                </span>
              </label>
            </li>
          ))}
        </ul>
        <div className="trusted-folders-offer-actions">
          <Tooltip label="Trust the ticked folders for Foreman, Workflows and GitHub Inspector">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || picked.length === 0}
              onClick={() => onAnswer(picked)}
            >
              {busy ? "Saving..." : "Trust selected folders"}
            </button>
          </Tooltip>
          <Tooltip label="Trust nothing and stop offering. Folders can still be trusted in Settings > Trust.">
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onAnswer([])}>
              Not now
            </button>
          </Tooltip>
        </div>
        {error && <p className="settings-error" role="alert">{error}</p>}
      </div>
    </article>
  );
}
