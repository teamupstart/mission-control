// The Dispatch trust card: missing trust fixed in place, behind the `trusted-folders` preview.
//
// Shown by the dispatch form only when missing trust would block or hold the task: a Live-delivery
// workflow refused for this repository, or a backlog task autopilot could not schedule. It offers
// to trust the repository's indexed folder, when the daemon would accept that folder, and to trust
// only this repository. Both write the Add repositories set (Foreman, Workflows, GitHub
// Inspector), never YOLO merges. The card only offers: it never disables or replaces a dispatch
// control, so a dispatch the operator chooses to send without trust goes exactly as it did.
import { useEffect, useRef, useState, type RefObject } from "react";
import type { TrustedRepositoryOffer } from "@shared/trusted-folders.ts";
import * as api from "../lib/api.ts";
import { trustFolderButtonLabel, trustRepositoryButtonLabel } from "../lib/dispatch-trust.ts";
import { Tooltip } from "./Tooltip.tsx";
import { useRepositoryTrustOffers } from "../useRepositoryTrustOffers.ts";

export interface DispatchTrustCardProps {
  /** The repository to trust, as the draft names it; the daemon resolves its main checkout. */
  repoRoot: string;
  /** Why the card is here, in the words the surface that raised it already uses. */
  reason: string;
  /** How many repositories the reason names, so the per-repository button can say which. */
  missingCount?: number;
  /** A trust write committed. The card's owner decides what the form says next. */
  onTrusted: () => void;
  /**
   * Where focus goes when the card leaves while it holds focus: the control that takes the step
   * the card cleared. The card leaves with the button that was pressed, and focus must stay in
   * the dialog rather than fall to the page behind it.
   */
  returnFocusTo: RefObject<HTMLElement | null>;
  /**
   * Where focus goes instead when `returnFocusTo` is disabled (Add to backlog with no task
   * written yet): focusing a disabled control does nothing, and focus would fall to the page.
   */
  fallbackFocusTo?: RefObject<HTMLElement | null>;
  /**
   * The daemon's offer for `repoRoot`, when the owner has already read it (the autopilot hold
   * resolves every draft repository through the same read before it judges). The card then
   * draws from it and reads nothing itself; omitted, the card reads its own.
   */
  offer?: TrustedRepositoryOffer;
  /**
   * Passed to the card's own offer read (when no `offer` is given) as its refresh key: the
   * owner's indexed repository list, so a rescan that changes it reads the folder offer again.
   */
  offerRefreshKey?: string;
}

export function DispatchTrustCard({
  repoRoot,
  reason,
  missingCount = 1,
  onTrusted,
  returnFocusTo,
  fallbackFocusTo,
  offer,
  offerRefreshKey = "",
}: DispatchTrustCardProps): React.JSX.Element {
  // Whether focus is inside the card, kept from focus events rather than read at unmount, when
  // the removed button may already have taken focus with it.
  const holdsFocus = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const trackFocus = {
    onFocus: () => { holdsFocus.current = true; },
    // Cleared only when focus lands somewhere outside the card. A blur to nowhere is what
    // removing the focused button looks like, and is exactly when focus must be handed back.
    onBlur: (event: React.FocusEvent) => {
      const next = event.relatedTarget as Node | null;
      if (next && !rootRef.current?.contains(next)) holdsFocus.current = false;
    },
  };
  // The card is not remounted when it moves to the next missing repository, so everything it
  // learned is recorded with the repository it is about and read only while that is still the
  // one shown: the render that switches repositories never draws the previous one's folder or
  // refusal, even for the frame before the next read starts.
  //
  // Without an `offer` from the owner (the Live-delivery refusal path), the card reads its own
  // through the same hook the autopilot hold uses, so a read the daemon could not answer is
  // retried while the card is shown and the folder button returns once it recovers.
  const readsOwnOffer = offer === undefined;
  const ownRead = useRepositoryTrustOffers(readsOwnOffer ? [repoRoot] : [], offerRefreshKey).get(repoRoot);
  const upstreamRead: { repoRoot: string; offer: TrustedRepositoryOffer | null } | null = !readsOwnOffer
    ? { repoRoot, offer }
    : ownRead === undefined || ownRead.status === "pending"
      ? null
      : { repoRoot, offer: ownRead.status === "ok" ? ownRead.offer : null };
  // The offer the folder button re-read when it was pressed and found changed. It is the newest
  // thing the card knows, so it is shown until the owner's own read moves on (a newer refresh).
  const [revalidated, setRevalidated] = useState<{
    repoRoot: string;
    offer: TrustedRepositoryOffer;
    basis: TrustedRepositoryOffer | null | undefined;
  } | null>(null);
  const upstreamOffer = upstreamRead?.offer;
  const offerRead = revalidated && revalidated.repoRoot === repoRoot && revalidated.basis === upstreamOffer
    ? { repoRoot, offer: revalidated.offer }
    : upstreamRead;
  const [refusal, setRefusal] = useState<{ repoRoot: string; message: string } | null>(null);
  const [pending, setPending] = useState<null | "folder" | "repository">(null);
  // Whether this repository's folder offer is still being read. Announced as `aria-busy` on the
  // group, so assistive technology (and a test) can tell "no folder to offer" from "not asked yet".
  const offerPending = offerRead?.repoRoot !== repoRoot;

  // Moving to the next repository can remove the button that held focus (the previous
  // repository's folder button). Focus then goes to this repository's own button, still on the
  // card, rather than falling to the page - and never to `returnFocusTo`, which is for the card
  // leaving: a keyboard user's next Enter must act on the repository now shown, not shelve.
  const repositoryButtonRef = useRef<HTMLButtonElement>(null);
  const shownRepo = useRef(repoRoot);
  useEffect(() => {
    if (shownRepo.current === repoRoot) return;
    shownRepo.current = repoRoot;
    const active = document.activeElement;
    if (holdsFocus.current && (active === null || active === document.body || !active.isConnected)) {
      repositoryButtonRef.current?.focus({ preventScroll: true });
    }
  }, [repoRoot]);

  // The card leaves once trust lands - at once on the refusal path, when Foreman's allowlist
  // re-reads on the autopilot path. If it held focus, focus moves to `returnFocusTo` once the
  // card is gone; the microtask runs after the commit that removed it.
  useEffect(() => () => {
    if (!holdsFocus.current) return;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && active.isConnected) return;
      const usable = (element: HTMLElement | null | undefined): element is HTMLElement =>
        !!element?.isConnected && !element.matches(":disabled");
      const target = [returnFocusTo.current, fallbackFocusTo?.current].find(usable);
      target?.focus({ preventScroll: true });
    });
  }, [returnFocusTo, fallbackFocusTo]);

  const write = async (which: "folder" | "repository", path: string): Promise<void> => {
    if (pending) return;
    const target = repoRoot;
    setPending(which);
    setRefusal(null);
    // A folder grant trusts everything under the folder, so it is made only for the folder and
    // count the operator was shown. The offer on screen can be older than the folder (a refresh
    // that failed keeps the last good answer, and the daemon's cached scan predates a fresh
    // clone), so it is read again first against a new scan. A changed folder or count writes
    // nothing: the card shows the new offer, and the operator presses again. A count the new
    // scan could not establish cannot confirm one, so it writes nothing either.
    if (which === "folder") {
      const shown = folder;
      const fresh = await api.fetchRepositoryTrustOffer(target, { fresh: true });
      if (!fresh.ok || (fresh.view.folder !== null && fresh.view.folder.repoCount === null && shown?.repoCount !== null)) {
        setPending(null);
        setRefusal({ repoRoot: target, message: `Could not confirm what ${shown?.displayPath ?? "the folder"} covers right now, so nothing was trusted. Try again.` });
        return;
      }
      const now = fresh.view.folder;
      if (!shown || !now || now.path !== shown.path || now.repoCount !== shown.repoCount) {
        setPending(null);
        setRevalidated({ repoRoot: target, offer: fresh.view, basis: upstreamOffer });
        setRefusal({
          repoRoot: target,
          message: now
            ? `${now.displayPath} now covers ${now.repoCount === null ? "an unknown number of" : now.repoCount} ${now.repoCount === 1 ? "repository" : "repositories"}, so nothing was trusted yet. Press the folder button again to trust it.`
            : "That folder can no longer be offered, so nothing was trusted.",
        });
        return;
      }
    }
    const result = which === "folder" ? await api.trustFolder(path) : await api.trustRepository(path);
    setPending(null);
    if (!result.ok) {
      setRefusal({ repoRoot: target, message: result.error });
      return;
    }
    onTrusted();
  };

  // `aria-disabled` rather than `disabled` while a write is in flight: a disabled button drops
  // focus to the page, and the operator's place in the dialog is what the write must keep.
  const folder = offerPending ? null : offerRead?.offer?.folder ?? null;

  const refusalShown = refusal?.repoRoot === repoRoot ? refusal.message : null;
  const repositoryLabel = trustRepositoryButtonLabel(repoRoot, missingCount);
  return (
    <div
      className="dispatch-trust-card"
      role="group"
      aria-label="Fix repository trust"
      aria-busy={offerPending}
      ref={rootRef}
    >
      <p className="dispatch-trust-reason">{reason}</p>
      <div className="dispatch-trust-actions">
        {folder && (
          <Tooltip label={`Trust every repository in ${folder.displayPath}, at any depth, for Foreman, Workflows and GitHub Inspector`}>
            <button
              type="button"
              className="btn"
              aria-disabled={pending !== null}
              {...trackFocus}
              onClick={() => void write("folder", folder.path)}
            >
              {pending === "folder" ? "Trusting…" : trustFolderButtonLabel(folder)}
            </button>
          </Tooltip>
        )}
        <Tooltip label={`Trust ${repoRoot} for Foreman, Workflows and GitHub Inspector`}>
          <button
            ref={repositoryButtonRef}
            type="button"
            className="btn btn-ghost"
            aria-disabled={pending !== null}
            {...trackFocus}
            onClick={() => void write("repository", repoRoot)}
          >
            {pending === "repository" ? "Trusting…" : repositoryLabel}
          </button>
        </Tooltip>
      </div>
      {refusalShown && <p className="dispatch-trust-refusal" role="alert">{refusalShown}</p>}
    </div>
  );
}
