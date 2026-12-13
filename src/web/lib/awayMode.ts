import { useSettingsConfigRevision } from "./settings-config-refresh.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AwayConfig } from "@shared/protocol.ts";
import type { AwayBufferSummary, AwayDigest } from "@shared/away-buffer.ts";
import { api, fetchAwayBuffer, fetchAwayConfig, fetchAwayDigest } from "./api.ts";

/** How often to re-read away state, so a toggle from another window/tray lands here too. */
const POLL_MS = 5000;

/**
 * Whether a buffer response that has just landed still describes the window we are in.
 *
 * A buffer read is two round trips behind a moving target: the config read that decided
 * to ask, then the buffer read itself, with a human able to flip away mode in between.
 * Two independent things can therefore have gone stale, and BOTH have to be checked
 * because neither catches the other's case.
 *
 * `epoch` catches a local toggle DURING the read. Comparing against `cfg` alone cannot:
 * `cfg` was read in the same pass, so a response describing the window `cfg` names still
 * agrees with it, even though that window has since ended. That is the race that shows a
 * previous window's count - the optimistic `away: true` written on the way back in still
 * carries the OLD `awaySince` until the server answers, so the panel's own window check
 * accepts the stale summary too.
 *
 * `cfg` catches the window moving with no local toggle at all - another dashboard window
 * or a tray toggle - which bumps no epoch here.
 *
 * Note it is compared against the CONFIG WE FETCHED, never against the optimistic React
 * state, so an unconfirmed guess can never be what makes a summary look current.
 */
export function bufferReadIsCurrent({
  buf,
  cfg,
  epochAtStart,
  epochNow,
}: {
  buf: AwayBufferSummary;
  cfg: AwayConfig;
  /** The toggle generation when this read was issued. */
  epochAtStart: number;
  /** The toggle generation now that it has landed. */
  epochNow: number;
}): boolean {
  if (epochAtStart !== epochNow) return false;
  // Not away, or away with no stamp to match: nothing can be current for a window that
  // is not open. `awaySince` is null exactly when `away` is false, but both are checked
  // rather than inferred, because a null on each side must not read as a match.
  if (!cfg.away || cfg.awaySince === null || buf.since === null) return false;
  return buf.since === cfg.awaySince;
}

/**
 * Whether to read the digest because achievement lines are waiting for a card
 * (`AchievementsView.awayDigestWaiting`), not because this dashboard saw the return. A dashboard
 * opened after the return, or after a daemon restart, still shows them. Not while away (the
 * lines are not ready), not while a card is showing or a read or receipt is in flight (one card at
 * a time; a receipt's event turns `waiting` false), and not before Away's first read.
 */
export function shouldReadWaitingDigest({
  waiting,
  away,
  showing,
  busy,
}: {
  waiting: boolean;
  away: AwayConfig | null;
  showing: boolean;
  busy: boolean;
}): boolean {
  return waiting && away !== null && !away.away && !showing && !busy;
}

/**
 * The card to show after a read lands while `showing` is up. A read that brings nothing but
 * achievement lines the card already shows (a second read racing the receipt) keeps the card;
 * anything else replaces it, as a return always has.
 */
export function nextDigest(showing: AwayDigest | null, read: AwayDigest): AwayDigest {
  if (!showing || read.lines.length > 0) return read;
  const shown = new Set(showing.achievementBatchIds ?? []);
  const ids = read.achievementBatchIds ?? [];
  return ids.length > 0 && ids.every((id) => shown.has(id)) ? showing : read;
}

/** The batches a digest's achievement lines came from: what its receipt names. */
export function digestReceiptIds(digest: AwayDigest | null): string[] {
  return digest?.achievements?.length ? [...(digest.achievementBatchIds ?? [])] : [];
}

/**
 * Read the digest, or null when there is none or the read failed. A failed read shows no card,
 * so no receipt is sent and the achievement lines stay waiting for the next read.
 */
export async function readDigest(read: () => Promise<AwayDigest | null>): Promise<AwayDigest | null> {
  try {
    const digest = await read();
    return digest && !digest.empty ? digest : null;
  } catch {
    return null;
  }
}

/**
 * Tell the daemon a card rendered these achievement lines (`POST /api/achievements/digest/ack`).
 * A plain request: achievements record no telemetry action. Resolves either way.
 */
export async function sendDigestReceipt(batchIds: readonly string[]): Promise<void> {
  if (batchIds.length === 0) return;
  try {
    await fetch("/api/achievements/digest/ack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ batchIds }),
    });
  } catch {
    // The batches stay `digest`: the next read shows their lines again, and its receipt settles them.
  }
}

/** The digest reads and receipts of one window, kept from overlapping. See `createDigestClaims`. */
export interface DigestClaims {
  /** Read the digest now, or once nothing is in flight and this window can draw the card. */
  claim(): void;
  /** Send the receipt for lines a card rendered; counted as in flight until it settles. */
  receipt(batchIds: readonly string[]): void;
  /** Whether this window can draw the card; turning true claims a return kept meanwhile. */
  setCanShow(canShow: boolean): void;
  /** A read or a receipt is in flight. */
  busy(): boolean;
}

/**
 * Digest reads and receipts, counted rather than flagged: a receipt that settles while a later read
 * is still out must not let a third read start beside it, or the older response could replace the
 * newer card. A claim that cannot run yet - one arriving mid-read or mid-receipt, or while the
 * window cannot draw the card (the standalone voice card, which must not take the digest from a
 * dashboard: the daemon hands it to whichever window asks first) - is kept, and runs once nothing
 * is in flight and the card can show.
 */
export function createDigestClaims({
  read,
  sendReceipt,
  onRead,
  canShow,
}: {
  read: () => Promise<AwayDigest | null>;
  sendReceipt: (batchIds: readonly string[]) => Promise<void>;
  onRead: (digest: AwayDigest) => void;
  canShow: boolean;
}): DigestClaims {
  let inFlight = 0;
  let waiting = false;
  let showable = canShow;
  const settle = (): void => {
    inFlight -= 1;
    if (inFlight === 0 && waiting) claim();
  };
  function claim(): void {
    if (!showable || inFlight > 0) {
      waiting = true;
      return;
    }
    waiting = false;
    inFlight += 1;
    void readDigest(read).then((d) => {
      if (d) onRead(d);
    }).finally(settle);
  }
  return {
    claim,
    receipt(batchIds) {
      if (batchIds.length === 0) return;
      inFlight += 1;
      void sendReceipt(batchIds).finally(settle);
    },
    setCanShow(next) {
      showable = next;
      if (showable && waiting) claim();
    },
    busy: () => inFlight > 0,
  };
}

/**
 * Away mode's durable state, read from the daemon rather than localStorage.
 *
 * Polled rather than pushed: away state changes when a human flips it, which is
 * rare, and adding an SSE event for it would mean touching the registry's event
 * plumbing for a single boolean. A 5s poll of one tiny row costs nothing and keeps
 * two dashboard windows (and, later, a tray toggle) in agreement.
 *
 * `null` until the first read lands - callers should treat that as "not away yet"
 * rather than guessing, so a slow daemon can't silently buffer alerts nobody sees.
 */
export function useAwayMode(awayDigestWaiting = false, canShowDigest = true): {
  away: AwayConfig | null;
  setAway: (patch: Partial<AwayConfig>) => Promise<void>;
  /** The digest for the window you just ended, until dismissed. */
  digest: AwayDigest | null;
  dismissDigest: () => void;
  /**
   * Called once the card has rendered `digest`: sends the receipt for its achievement lines, so
   * their batches are settled and no other read shows them again. Once per digest.
   */
  digestShown: (digest: AwayDigest) => void;
  /**
   * What is piling up in the window still open, for the away card. Null when you are
   * not away, which is also when nothing asks for it.
   */
  buffered: AwayBufferSummary | null;
  /**
   * True from the moment this tab asks to come back until the daemon has answered. The daemon
   * closes the away window when it handles that request, and only then marks the reports its
   * digest counted, so a report announced in between is still treated as arriving while away.
   */
  returning: boolean;
} {
  const settingsRevision = useSettingsConfigRevision("away");
  const [away, setAwayState] = useState<AwayConfig | null>(null);
  const [digest, setDigest] = useState<AwayDigest | null>(null);
  const [buffered, setBuffered] = useState<AwayBufferSummary | null>(null);
  /** The last `away` we saw, to spot the transition back. */
  const wasAway = useRef(false);
  const [returning, setReturning] = useState(false);
  /**
   * Bumped every time away mode is flipped from here, so a buffer read issued before the
   * flip cannot commit after it. See `bufferReadIsCurrent`.
   */
  const awayEpoch = useRef(0);

  const claims = useRef<DigestClaims | null>(null);
  claims.current ??= createDigestClaims({
    read: fetchAwayDigest,
    sendReceipt: sendDigestReceipt,
    onRead: (d) => setDigest((showing) => nextDigest(showing, d)),
    canShow: canShowDigest,
  });
  const claim = useCallback(() => claims.current!.claim(), []);
  useEffect(() => {
    claims.current!.setCanShow(canShowDigest);
  }, [canShowDigest]);
  /**
   * Claim the digest when away goes true -> false.
   *
   * Driven off the observed transition rather than off the toggle handler, so a
   * return triggered from another dashboard window (or later, a tray toggle) still
   * surfaces the digest here. The daemon drops it as it hands it over, so whichever
   * window asks first is the one that shows it - exactly once, never twice.
   */
  const claimIfReturned = useCallback((cfg: AwayConfig) => {
    const returned = wasAway.current && !cfg.away;
    wasAway.current = cfg.away;
    if (!returned) return;
    claim();
  }, [claim]);

  // Achievement lines waiting for a card, whether or not this dashboard saw the return: it was
  // opened afterwards, the daemon restarted, or an earlier read's response was lost.
  useEffect(() => {
    if (shouldReadWaitingDigest({ waiting: awayDigestWaiting, away, showing: digest !== null, busy: claims.current!.busy() })) claim();
  }, [awayDigestWaiting, away, digest, claim]);

  const receipted = useRef(new WeakSet<AwayDigest>());
  const digestShown = useCallback((shown: AwayDigest) => {
    if (receipted.current.has(shown)) return;
    receipted.current.add(shown);
    claims.current!.receipt(digestReceiptIds(shown));
  }, []);

  useEffect(() => {
    let alive = true;
    const read = async (): Promise<void> => {
      const cfg = await fetchAwayConfig();
      if (!alive || !cfg) return;
      setAwayState(cfg);
      claimIfReturned(cfg);
      // Only asked for while the window is open, which is the only time it says
      // anything: the buffer is null at the desk, so a read then costs a request to be
      // told what `cfg.away` already said. Cleared on return rather than left stale, or
      // the card would keep quoting a count for a window that has since been digested.
      if (!cfg.away) {
        setBuffered(null);
        return;
      }
      const epochAtStart = awayEpoch.current;
      const buf = await fetchAwayBuffer();
      if (!alive || !buf) return;
      // Dropped rather than shown late: a response that no longer describes the window
      // we are in would render a previous window's count and preview lines as if they
      // belonged to this one.
      if (!bufferReadIsCurrent({ buf, cfg, epochAtStart, epochNow: awayEpoch.current })) return;
      setBuffered(buf);
    };
    void read();
    const id = setInterval(() => void read(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [claimIfReturned, settingsRevision]);

  const setAway = useCallback(
    async (patch: Partial<AwayConfig>) => {
      // Optimistic, then reconciled: the server owns `awaySince`, so the response is
      // authoritative over whatever we guessed locally.
      setAwayState((cur) => (cur ? { ...cur, ...patch } : cur));
      // The optimistic state above keeps the OLD `awaySince` until the server answers, so
      // a summary from the window just ended would still look current to the panel's own
      // check. Bumping the epoch retires every read already in flight; clearing drops what
      // has already landed.
      if (patch.away !== undefined) {
        awayEpoch.current += 1;
        setBuffered(null);
      }
      const leaving = patch.away === false && wasAway.current;
      if (leaving) setReturning(true);
      const res = await api.setAwayConfig(patch).finally(() => {
        if (leaving) setReturning(false);
      });
      if (!res.ok) {
        // The optimistic state above is now wrong: read the daemon's, so the notifier's Away gate
        // matches the window the daemon still holds rather than waiting for the next poll.
        // A request that failed after the daemon committed it is still a return: claimed through
        // `claimIfReturned`, so its digest is fetched like any other.
        const cfg = await fetchAwayConfig();
        if (cfg) {
          setAwayState(cfg);
          claimIfReturned(cfg);
        }
        return;
      }
      const cfg = await fetchAwayConfig();
      if (!cfg) return;
      setAwayState(cfg);
      claimIfReturned(cfg);
    },
    [claimIfReturned],
  );

  const dismissDigest = useCallback(() => setDigest(null), []);

  return { away, setAway, digest, dismissDigest, digestShown, buffered, returning };
}
