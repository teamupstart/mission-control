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
}

export function DispatchTrustCard({
  repoRoot,
  reason,
  missingCount = 1,
  onTrusted,
  returnFocusTo,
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
  const [offer, setOffer] = useState<TrustedRepositoryOffer | null>(null);
  // Whether the folder offer is still being read. Announced as `aria-busy` on the group, so
  // assistive technology (and a test) can tell "no folder to offer" from "not asked yet".
  const [offerPending, setOfferPending] = useState(true);
  const [pending, setPending] = useState<null | "folder" | "repository">(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  // Ask the daemon which folder it would accept. A failed read only hides the folder button:
  // trusting the repository alone never depended on it.
  useEffect(() => {
    let live = true;
    setOffer(null);
    setOfferPending(true);
    void api.fetchRepositoryTrustOffer(repoRoot).then((result) => {
      if (!live) return;
      if (result.ok) setOffer(result.view);
      setOfferPending(false);
    });
    return () => { live = false; };
  }, [repoRoot]);

  // The card leaves once trust lands - at once on the refusal path, when Foreman's allowlist
  // re-reads on the autopilot path. If it held focus, focus moves to `returnFocusTo` once the
  // card is gone; the microtask runs after the commit that removed it.
  useEffect(() => () => {
    if (!holdsFocus.current) return;
    queueMicrotask(() => {
      const target = returnFocusTo.current;
      const active = document.activeElement;
      if (target?.isConnected && (active === null || active === document.body || !active.isConnected)) {
        target.focus({ preventScroll: true });
      }
    });
  }, [returnFocusTo]);

  const write = async (which: "folder" | "repository", path: string): Promise<void> => {
    if (pending) return;
    setPending(which);
    setRefusal(null);
    const result = which === "folder" ? await api.trustFolder(path) : await api.trustRepository(path);
    setPending(null);
    if (!result.ok) {
      setRefusal(result.error);
      return;
    }
    onTrusted();
  };

  // `aria-disabled` rather than `disabled` while a write is in flight: a disabled button drops
  // focus to the page, and the operator's place in the dialog is what the write must keep.
  const folder = offer?.folder ?? null;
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
      {refusal && <p className="dispatch-trust-refusal" role="alert">{refusal}</p>}
    </div>
  );
}
