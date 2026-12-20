import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { SHAPER_SIGN_IN_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { ShapingConfigView, ShapingSignInView } from "@shared/shaping.ts";
import {
  signInConnectionKey,
  signInControlConnection,
  signInControlSubject,
  signInAttemptIn,
  signInLinkFor,
  signInLinkHeld,
  signInLinkKept,
  signInLinksAfter,
  signInLinksShown,
  signInMovedSince,
  signInMovesAfter,
  signInMovesSince,
  signInRefusalApplies,
  signInRefusalsAfter,
  signInRowShaper,
  signInSubject,
  signInTargetUnchanged,
  signInUrlOpenable,
  type ShaperSignInLink,
  type ShaperSignInRefusal,
  type SignInMoves,
} from "./lib/shaping-settings.ts";
import { api } from "./lib/api.ts";
import { openExternalChecked } from "./lib/open-external.ts";
import { NO_SHAPING_SIGN_INS } from "./lib/shaping-sign-ins.ts";
import { useFeatureFlag } from "./useFeatureFlag.ts";

/**
 * What a window holds for shaper sign-in: whether the flag is on, the daemon's sign-in list,
 * the authorization links this window started, and the actions. The links live in this window's
 * state alone, so a reload drops them.
 */
export interface ShaperSignInProps {
  enabled: boolean;
  signIns: readonly ShapingSignInView[];
  /** The authorization URL of each pending sign-in this window started, by connection id. */
  links: Readonly<Record<string, string>>;
  /**
   * Requests awaiting their answer: a row's Sign in under `signInRowKey`, and any Cancel sign-in
   * or Sign out under the connection's `signInConnectionKey`, whichever row or entry sent it.
   */
  busy: ReadonlySet<string>;
  /** The latest refusal under each control: a row's under its row key, an unused entry's under its connection key. */
  errors: Readonly<Record<string, string>>;
  onSignIn: (shaper: string, key: string) => void;
  onSignOut: (connection: string, key: string) => void;
  /** Opens a held sign-in link again; a refusal for it goes under `key`. */
  onOpen: (connection: string, url: string, key: string) => void;
}

/** The sign-in props of a window with `shaper-sign-in` off, or with no provider above it. */
export const SHAPER_SIGN_IN_OFF: ShaperSignInProps = {
  enabled: false, signIns: [], links: {}, busy: new Set(), errors: {},
  onSignIn: () => {}, onSignOut: () => {}, onOpen: () => {},
};

const NO_TARGETS: Readonly<Record<string, string | null>> = Object.freeze({});

/** What a row says when the daemon's sign-in link is not one the dashboard may open. */
export const SIGN_IN_URL_REFUSED = "The daemon's sign-in link is not https or this machine's loopback, so it was not opened. Start again, or check the shaper's server.";

/** What a row says when the sign-in page could not be opened: a blocked tab, or a desktop bridge that failed. */
export const SIGN_IN_TAB_NOT_OPENED = "The sign-in page did not open. Use Open the sign-in page to try again, or Copy link to open it in another browser.";

/** What a control's request recorded as it went out: the counts, the flag's activation and its target connection. */
interface SignInRequest {
  sent: SignInMoves;
  sentIn: number;
  target: string | null;
  /** What each row signed in to as the request went out. */
  targets: Readonly<Record<string, string | null>>;
}

/** A refusal's sentence: the daemon's fixed reason, or what the request met when it had none. */
function refusalText(reply: { reason?: string; error?: string }, what: string): string {
  return reply.reason ?? `The ${what} did not go through: ${reply.error ?? "no answer"}.`;
}

/**
 * Shaper sign-in as this window holds it. The list is the daemon's; what is this window's own is
 * the authorization link of each sign-in it started, kept until the list shows that sign-in in
 * another state, which a reload drops too, and each control's request in flight and refusal. The
 * dashboard opens the link; the daemon never starts a browser.
 *
 * `targets` is what each shaper row signs in to, for a reply to compare with when another window
 * changes a shaper meanwhile. A connection's own controls (Setup, the lapse banner) are keyed by
 * the connection and need none, so a window that draws no shaper row passes none.
 */
export function useShaperSignIn(
  signIns: readonly ShapingSignInView[],
  targets: Readonly<Record<string, string | null>> = NO_TARGETS,
): ShaperSignInProps {
  const enabled = useFeatureFlag(SHAPER_SIGN_IN_FLAG_ID);
  const [held, setHeldState] = useState<Readonly<Record<string, ShaperSignInLink>>>({});
  // The held links as of every change made so far, ahead of the render that shows them: a reply
  // that lands right after another, before React renders, must see the link the first one kept.
  const heldNow = useRef(held);
  const setHeld = useCallback((next: (current: Readonly<Record<string, ShaperSignInLink>>) => Readonly<Record<string, ShaperSignInLink>>): void => {
    const value = next(heldNow.current);
    if (value === heldNow.current) return;
    heldNow.current = value;
    setHeldState(value);
  }, []);
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [refusals, setRefusals] = useState<Readonly<Record<string, ShaperSignInRefusal>>>({});
  // A link lives only while its sign-in is pending, so each new list may end some.
  const shown = enabled ? signIns : NO_SHAPING_SIGN_INS;
  // The list as it is now, for a reply that lands after the event it follows.
  const latest = useRef(shown);
  latest.current = shown;
  // What each row signs in to now, for a reply that lands after another window changed a shaper.
  const targetsNow = useRef(targets);
  targetsNow.current = targets;
  // Each connection's state changes, counted over every list this window has drawn, so a reply
  // can tell what happened while its request was in flight. Advanced once per new list, so a
  // second render of the same list counts nothing.
  const moves = useRef<{ list: readonly ShapingSignInView[]; moves: SignInMoves }>({ list: shown, moves: {} });
  if (moves.current.list !== shown) moves.current = { list: shown, moves: signInMovesAfter(moves.current.moves, moves.current.list, shown) };
  // Counts each time the flag changes. A reply that lands with the flag off, or after it went off
  // and on again, belongs to controls that are gone: it keeps no link and opens nothing.
  const activation = useRef({ enabled, count: 0 });
  if (activation.current.enabled !== enabled) activation.current = { enabled, count: activation.current.count + 1 };
  const stillActive = useCallback((sentIn: number): boolean => activation.current.enabled && activation.current.count === sentIn, []);
  useEffect(() => { setHeld((current) => signInLinksAfter(current, shown)); }, [shown, setHeld]);
  // A refusal describes its connection as it was: once another window, a refresh or an expiry
  // moves that connection on, the row shows the new state without the old refusal beside it.
  // A row's refusal is about what its shaper signed in to, so a change to that from another
  // window ends it too, whether or not the list names either connection.
  useEffect(() => { setRefusals((current) => signInRefusalsAfter(current, shown, targets)); }, [shown, targets]);
  /**
   * Starts a control's request. `busyKey` is what the request holds: a row's Sign in holds its
   * row, while Cancel sign-in and Sign out hold the connection, so every row and entry on that
   * connection waits for the one in flight. `key` is where the control's refusal is shown.
   */
  const begin = useCallback((busyKey: string, key: string): void => {
    setBusy((current) => new Set(current).add(busyKey));
    setRefusals((current) => { const next = { ...current }; delete next[key]; return next; });
  }, []);
  /** The refusal for `key`, recording what a row's shaper signs in to now. */
  const refusalFor = useCallback((key: string, text: string, subject: string): ShaperSignInRefusal => {
    const shaper = signInRowShaper(key);
    if (shaper === null) return { text, subject };
    return { text, subject, target: Object.hasOwn(targetsNow.current, shaper) ? targetsNow.current[shaper]! : null };
  }, []);
  /** Shows a refusal under `key` against `subject`, outside any request. */
  const refuse = useCallback((key: string, text: string, subject: string): void => {
    setRefusals((current) => ({ ...current, [key]: refusalFor(key, text, subject) }));
  }, [refusalFor]);
  /** What a control's request recorded as it went out, for its reply to compare with. */
  const requestState = useCallback((target: string | null): SignInRequest => ({
    sent: moves.current.moves, sentIn: activation.current.count, target, targets: targetsNow.current,
  }), []);
  /** Whether the row behind `key` still signs in to what it did when `request` went out. */
  const sameTarget = useCallback((request: SignInRequest, key: string): boolean => {
    const shaper = signInRowShaper(key);
    return shaper === null || signInTargetUnchanged(request.targets, targetsNow.current, shaper);
  }, []);
  /**
   * Ends a control's request: its busy key is released whatever the reply says. A refusal is
   * shown against the connection's state now, or against `subject` when it expects a state the
   * list has yet to show. It is not shown at all when it no longer describes the row: the flag
   * changed while the request was in flight, the row now names another connection than the one
   * the request targeted, or that connection changed state meanwhile, such as a sign-out another
   * window made.
   */
  const settle = useCallback((busyKey: string, key: string, error: string | null, request: SignInRequest, subject?: string): void => {
    setBusy((current) => { const next = new Set(current); next.delete(busyKey); return next; });
    if (error === null || !stillActive(request.sentIn) || !sameTarget(request, key)) return;
    if (subject === undefined && !signInRefusalApplies(request, { moves: moves.current.moves, signIns: latest.current, key })) return;
    const refusal = refusalFor(key, error, subject ?? signInControlSubject(latest.current, key));
    setRefusals((current) => ({ ...current, [key]: refusal }));
  }, [stillActive, sameTarget, refusalFor]);
  /**
   * Opens a held sign-in link for `attempt`. One that did not open leaves a refusal on the row,
   * shown while that attempt is pending, pointing at the two controls that offer the link again.
   */
  const open = useCallback((connection: string, url: string, attempt: number | null, key: string): void => {
    // The desktop bridge may answer late. A failure that lands after the sign-in moved on, such
    // as one another window cancelled or finished meanwhile, after the flag changed, or after
    // another window changed what the shaper signs in to, no longer describes the row and is not
    // shown. The last can leave the old connection pending, with no state change to notice.
    const request = requestState(connection);
    void openExternalChecked(url).then((opened) => {
      if (opened || !stillActive(request.sentIn) || !sameTarget(request, key)) return;
      if (signInMovedSince(request.sent, moves.current.moves, connection)) return;
      refuse(key, SIGN_IN_TAB_NOT_OPENED, signInSubject(connection, "pending", attempt));
    });
  }, [refuse, stillActive, requestState, sameTarget]);
  const onSignIn = useCallback((shaper: string, key: string): void => {
    begin(key, key);
    // The counts and the row's connection as the request went out, so the reply can tell
    // whether the sign-in moved on, and perhaps back, while it was in flight.
    const request = requestState(signInControlConnection(latest.current, key));
    const { sent } = request;
    void api.signInShaper(shaper).then((reply) => {
      if (!stillActive(request.sentIn) || !sameTarget(request, key)) {
        // The flag changed, or another window changed what the shaper signs in to, while the
        // request was in flight: the row's controls are not the ones that sent it, so there is no
        // refusal to show, no link to hold and no page to open.
        settle(key, key, null, request);
        return;
      }
      if (!reply.ok || !reply.authorizationUrl || !reply.connection || typeof reply.attempt !== "number") {
        settle(key, key, refusalText(reply, "sign-in"), request);
        return;
      }
      // The attempt the reply started, which the list names while it is the one pending.
      const { authorizationUrl, connection, attempt } = reply;
      const link = signInLinkFor(
        latest.current, connection, { url: authorizationUrl, attempt }, signInMovesSince(sent, moves.current.moves, connection),
      );
      // Kept only while no later attempt's link is held here: a reply that lands after the reply
      // of the attempt that replaced it, before either list frame, opens and refuses nothing.
      const kept = signInLinkKept(heldNow.current, connection, link);
      if (!signInUrlOpenable(authorizationUrl)) {
        // The daemon did start this sign-in, so the refusal stands while it is pending and goes
        // once it lapses or is cancelled, whichever of its event and this reply came first. One
        // already over or replaced when the reply lands has nothing left to refuse.
        settle(key, key, kept ? SIGN_IN_URL_REFUSED : null, request, signInSubject(connection, "pending", attempt));
        return;
      }
      setHeld((current) => signInLinkHeld(current, connection, link));
      settle(key, key, null, request);
      // A sign-in that is already over, or already replaced, has no page worth opening.
      if (kept) open(connection, authorizationUrl, attempt, key);
    });
  }, [begin, settle, open, stillActive, requestState, sameTarget, setHeld]);
  const onSignOut = useCallback((connection: string, key: string): void => {
    const busyKey = signInConnectionKey(connection);
    begin(busyKey, key);
    // The request targets this connection: a refusal that lands once the row names another is
    // about a connection the row no longer shows.
    const request = requestState(connection);
    void api.signOutShaper(connection).then((reply) => {
      if (reply.ok) setHeld((current) => { const next = { ...current }; delete next[connection]; return next; });
      settle(busyKey, key, reply.ok ? null : refusalText(reply, "sign-out"), request);
    });
  }, [begin, settle, requestState, setHeld]);
  const onOpen = useCallback((connection: string, url: string, key: string): void => {
    setRefusals((current) => { const next = { ...current }; delete next[key]; return next; });
    // A row offers a link only while the list shows its attempt pending, so that is the attempt opened.
    if (signInUrlOpenable(url)) open(connection, url, signInAttemptIn(latest.current, connection), key);
  }, [open]);
  // Drawn from the list being rendered, so a link whose attempt another window replaced is never
  // offered, not even for the render before the effect above drops it.
  const links = useMemo(() => signInLinksShown(held, shown), [held, shown]);
  const errors = useMemo(() => Object.fromEntries(Object.entries(refusals).map(([key, refusal]) => [key, refusal.text])), [refusals]);
  return useMemo(() => ({
    enabled, signIns: enabled ? signIns : NO_SHAPING_SIGN_INS, links, busy, errors, onSignIn, onSignOut, onOpen,
  }), [enabled, signIns, links, busy, errors, onSignIn, onSignOut, onOpen]);
}

/** What `ShaperSignInProvider` offers: the window's one sign-in state, and where a shaper list registers its targets. */
interface ShaperSignInContextValue {
  signIn: ShaperSignInProps;
  /** Settings registers what its rows sign in to, so a reply can tell a shaper changed meanwhile. */
  setTargets: (targets: Readonly<Record<string, string | null>>) => void;
  /** Each registered shaper's label by id, for a surface that names a connection by its shapers. */
  labels: Readonly<Record<string, string>>;
}

const ShaperSignInContext = createContext<ShaperSignInContextValue>({
  signIn: SHAPER_SIGN_IN_OFF, setTargets: () => {}, labels: {},
});

const NO_LABELS: Readonly<Record<string, string>> = Object.freeze({});

/** Each registered shaper's label by id, from the config view the event stream carries. */
export function shaperLabels(config: ShapingConfigView | null): Readonly<Record<string, string>> {
  if (!config) return NO_LABELS;
  // The first entry for an id owns it, as `shapingList` gives it the controls: a repeat never relabels it.
  const first = config.shapers.filter((entry, at) => config.shapers.findIndex((other) => other.id === entry.id) === at);
  return Object.fromEntries(first.map((entry) => [entry.id, entry.label]));
}

/**
 * Holds this window's one sign-in state. Settings, Setup and the lapse banner all read it, so a
 * link started in one is the link another offers, and a request in flight holds every control
 * on its connection.
 */
export function ShaperSignInProvider({ signIns, config, children }: {
  signIns: readonly ShapingSignInView[];
  config: ShapingConfigView | null;
  children: React.ReactNode;
}): React.JSX.Element {
  const [targets, setTargets] = useState<Readonly<Record<string, string | null>>>(NO_TARGETS);
  const signIn = useShaperSignIn(signIns, targets);
  const labels = useMemo(() => shaperLabels(config), [config]);
  const value = useMemo(() => ({ signIn, setTargets, labels }), [signIn, labels]);
  return createElement(ShaperSignInContext.Provider, { value }, children);
}

/** The window's sign-in state, or the flag-off state outside a provider. */
export function useShaperSignInContext(): ShaperSignInContextValue {
  return useContext(ShaperSignInContext);
}
