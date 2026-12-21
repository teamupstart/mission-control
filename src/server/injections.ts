import { createHash, randomUUID } from "node:crypto";
import type { DeliveredTurnOrigin, WorkCycleSummary } from "@shared/types.ts";
import { isRecoveryNoteText } from "@shared/workflow-recovery-moves.ts";

/**
 * Who typed a given user turn - the one fact the transcript file cannot carry.
 *
 * Several non-human paths drive a session by typing into its pane: Foreman delivering work
 * items and recovery packets, workflow repair and evidence-preflight delivery, the retro
 * packet, the SDK's restart continuation, and this daemon broadcasting `/reload-skills`.
 * They land in the JSONL as ordinary user turns, byte-identical in shape to the ones a
 * person types, so a reader is told they asked for work they never asked for. Round 0 of a
 * work item is the human's intent delivered VERBATIM (see `payloadFor`), so there is nothing
 * to pattern-match on and nothing may be prepended: the agent must see the ask as written.
 * The only moment authorship is known is the moment of delivery, here in the daemon - so
 * that's where it's recorded, and the log reads it back by matching text.
 *
 * TWO readers now, and the second is why a missing `recordInjection` is worse than a
 * mislabelled log line. `Registry.captureHookGoalPrompt` asks the same question of every
 * prompt event, because the agent echoes a delivered packet straight back to its prompt hook
 * and nothing in that echo says who wrote it. A sender that does not report here has its
 * packet captured as the session's Goal, frozen onto the next workflow run, and handed to
 * the review as "Original user goal".
 *
 * Deliberately in-memory and unpersisted. This colours a LIVE conversation the human is
 * watching; a restart forgets who typed what, and those turns fall back to reading as the
 * human's own - the same thing they read as before this existed. Persisting it would mean
 * a schema, a migration and an eviction policy for a label on a log line. The Goal reader
 * inherits that trade knowingly: a restart landing between a delivery and its echo lets one
 * packet through, which is the same window the log already has and is bounded by the tick it
 * happened in.
 *
 * That trade is right for a label and wrong for an ARCHIVE, which is what `observeInjections`
 * is for. A scout's prompt trail outlives this process, so a turn that read as automation
 * before a restart and as the human's own after it would be published as something the
 * operator wrote. The observer is how a delivery reaches the durable, scout-scoped journal
 * without this module learning what a scout is.
 */

/**
 * One remembered delivery: who typed it, and how many echoes of it are still owed.
 *
 * The count is what separates the module's two readers. A LABEL is permanent - the turn in
 * the log was typed by Foreman forever, and scrolling back to it a week later must still say
 * so. A SUPPRESSION is single-use: one delivery produces exactly one prompt-hook echo, and
 * once that echo has been accounted for, the next arrival of the same text is somebody
 * retyping it. Only the human can do that, and swallowing it would leave them unable to
 * change the Goal by saying the same thing twice.
 */
type InjectionEchoHook = { transcriptPath: string | null; ts?: number };
type InjectionEchoObserver = (hook?: InjectionEchoHook) => void;

/**
 * Turn-level delivery evidence identifying the exact transcript occurrence written by a daemon
 * delivery (used for workflow recovery notes so pre-window exclusion removes only the daemon's
 * turn even in split >512 KiB windows or when an operator typed identical words before delivery).
 */
export interface InjectionTurnEvidence {
  id?: string;
  turnId?: string;
  transcriptPath?: string;
  fileId?: string;
  offset?: number;
  /** Zero-based index among matching user turns at/after `offset` (accounts for buffered earlier identical sends). */
  matchIndex?: number;
  minTs?: number;
  /** Set when a queued delivery will supply its dispatch-time turn evidence via `recordRecoveryNoteEvidence`. */
  deferred?: true;
}

export interface RecordedRecoveryNoteEvidence {
  fingerprint: string;
  evidence: InjectionTurnEvidence;
}

interface RememberedInjection {
  origin: DeliveredTurnOrigin;
  /** Receipt for one unambiguous prompt echo; never retained after consumption. */
  onEcho?: InjectionEchoObserver;
  /** Echoes delivered and not yet claimed by the Goal path. Incremented per delivery. */
  pending: number;
  /**
   * Whether any delivery of this text is known to have LANDED.
   *
   * A reservation is a claim about a send that has not happened, so it can be taken back. A
   * confirmed delivery cannot: that turn is in the conversation forever, and the log asks who
   * typed it every time it renders. Without this bit a release could not tell "undo the
   * reservation I just made" from "nothing about this text was ever delivered", and a refused
   * RETRY of a text that landed earlier - the restart continuation is a fixed string, so it
   * retries verbatim - would erase the earlier turn's label and hand it back to the human.
   */
  delivered: boolean;
  /** Number of confirmed deliveries per origin for this fingerprint (bounds recovery-note exclusion). */
  deliveredByOrigin: Partial<Record<DeliveredTurnOrigin, number>>;
  /** True when this remembered entry is a daemon-authored workflow recovery note. */
  isRecoveryNote?: boolean;
  /** Turn-level delivery anchors for workflow recovery notes that identify exact transcript occurrences. */
  recoveryEvidence?: InjectionTurnEvidence[];
  /** Count of queued workflow recovery notes awaiting dispatch-time turn evidence. */
  deferredRecoveryEvidenceCount?: number;
}

/** Fingerprint -> who typed it, per session. Collision-resistant hashes rather than the payloads themselves:
 *  a fix prompt runs to kilobytes, and this only ever answers "was this text ours, and
 *  whose?" - never "what did we say?". */
const seen = new Map<string, Map<string, RememberedInjection>>();

/**
 * Deliveries remembered per session. A session's whole visible transcript is a few dozen
 * turns, and only a fraction are ours, so this holds far more than a reader can see - and
 * an item re-sent across fix rounds is a fresh entry each time.
 */
const PER_SESSION = 200;

/**
 * Sessions tracked at once. The map is only ever added to (a session that ends is never
 * announced here), so it needs its own ceiling or a long-lived daemon accumulates one
 * entry per session it has ever driven.
 */
const SESSIONS = 500;

export function injectionFingerprint(text: string): string {
  // Trimmed: the pane gets exactly what was passed, but a turn's recorded text has been
  // through `conversationText` and a trim on the way back out.
  return createHash("sha256").update(text.trim()).digest("base64");
}

/** Told about every recorded non-human delivery, after it is remembered here. */
export type InjectionObserver = (sessionId: string, text: string, origin: DeliveredTurnOrigin) => void;

let observer: InjectionObserver | null = null;

/**
 * Watch every non-human delivery this module is told about. Pass null to stop.
 *
 * One observer on the existing chokepoint rather than a call beside each of the
 * `recordInjection` sites, and the difference is what happens to the NEXT one. Hand-placed
 * journal calls would be invisible when missed, and the thing they would miss is an
 * automated instruction archived as a human's words.
 *
 * This used to argue further that the set of senders stays complete on its own, because a
 * path that forgot would be visibly wrong in the dashboard. It does not. The SDK's restart
 * continuation went unreported for as long as it has existed, read as the operator's own
 * words in every log that carried it, and nobody noticed - a mislabelled line is only wrong
 * if somebody is looking at that line at the time. Adding a sender means adding its
 * `recordInjection`. `test/prompt-authorship.test.ts` pins the goal path's guard, and the
 * restart continuation's own record is pinned in `test/sdk-supervisor.test.ts`.
 *
 * Wired once by the daemon. It is deliberately not an injected dependency of this module's
 * callers: `workflows/manager.ts` and `retro.ts` take their authorship calls as deps already,
 * so threading a second one through them would let a caller wire the label without the
 * journal - the exact pair that must not come apart.
 *
 * EVERY sender reserves before it writes and settles afterwards. `recordInjection` on its own
 * is for a delivery whose write has already completed by the time authorship is known; a
 * sender that is about to write wants `reserveInjection`, because the prompt hook can report
 * the text back before its own send resolves. The five that write are the `/inject` route,
 * the workflow manager's delivery, the retro packet, the skills broadcast and the SDK restart
 * continuation.
 */
export function observeInjections(fn: InjectionObserver | null): void {
  observer = fn;
}

/**
 * The origins that are Mission Control's own automation: Foreman, a workflow, the harness (the
 * restart continuation, the skills broadcast, the retro packet), a resident's scheduled wake and
 * an intent notice. Not `session`: a controlling session is another agent speaking, like a person would.
 */
const AUTOMATED_ORIGINS: ReadonlySet<DeliveredTurnOrigin> = new Set<DeliveredTurnOrigin>(["foreman", "workflow", "harness", "resident", "intent"]);

/**
 * Every delivery Mission Control's automation has claimed into each session and not given back,
 * oldest first: when it was claimed and which text. A LIST, not the latest claim alone, because
 * claims overlap. Foreman can claim one delivery and a workflow another before the session's
 * next turn, and when the second provably fails to land, the first is still on its way and its
 * turn is still Mission Control's.
 */
const automatedClaims = new Map<string, Array<{ at: number; key: string; landed: boolean }>>();

/** Outstanding claims kept per session: far more than overlap in practice, never unbounded. */
const CLAIMS_PER_SESSION = 32;

/**
 * One automated delivery claimed into a session, or (`released`) the claim made at `at` that
 * provably never landed and is given back. Each claim is announced exactly once, with `key`,
 * the delivered text's `injectionFingerprint`, so a listener can match each one to the turn
 * whose prompt it is: every one that lands starts a turn of Mission Control's own.
 */
export interface AutomatedDelivery {
  sessionId: string;
  at: number;
  key: string;
  released: boolean;
}

export type AutomatedDeliveryListener = (delivery: AutomatedDelivery) => void;

const automatedListeners = new Set<AutomatedDeliveryListener>();

/**
 * Hear every delivery Mission Control's own automation claims into a session, and every such
 * claim given back. Returns the unsubscribe.
 *
 * The declared-wait writer (`Registry.noteAutomatedDelivery`): a session that declared it is
 * waiting on a background process ends that wait on its own next turn, and Mission Control's
 * own nudges must not count as that turn. Every automated sender reserves here BEFORE it types,
 * so this is told before the nudged turn can start, and the registry stores it on the wait
 * itself: the turn may only be observed after a daemon restart, and this module forgets
 * everything across one.
 *
 * A listener that throws on a claim about to be typed refuses that delivery: the claim is taken
 * back and `reserveInjection` throws `AutomatedAttributionError`, so the sender types nothing.
 * A delivery whose attribution cannot be stored must not land, or its turn would read as the
 * session's own wake.
 */
export function onAutomatedDelivery(listener: AutomatedDeliveryListener): () => void {
  automatedListeners.add(listener);
  return () => automatedListeners.delete(listener);
}

/**
 * An automated delivery refused before anything was typed, because a listener could not store
 * its attribution (`onAutomatedDelivery`). Thrown by `reserveInjection`; every sender treats it
 * as positive evidence that nothing was delivered.
 */
export class AutomatedAttributionError extends Error {
  constructor(readonly sessionId: string, cause: unknown) {
    super("Mission Control could not record this delivery as its own, so it was not sent", { cause });
    this.name = "AutomatedAttributionError";
  }
}

/** Tell every listener; each failure is logged, and the first is returned. */
function announceAutomated(delivery: AutomatedDelivery): { error: unknown } | null {
  let failure: { error: unknown } | null = null;
  for (const listener of automatedListeners) {
    try {
      listener(delivery);
    } catch (err) {
      // Logged whether or not the caller can still refuse: a nudge the declared-wait writer
      // failed to store reads as the session's wake, and this line is the trace of why.
      console.error(
        `[injections] automated delivery listener failed for ${delivery.sessionId} (${delivery.key}):`,
        err,
      );
      failure ??= { error: err };
    }
  }
  return failure;
}

/** A person's words Mission Control is about to write into a session (`notePersonDelivery`). */
export interface PersonDelivery {
  sessionId: string;
  /** This send's own id, so a withdrawal takes back only it and not another of the same words. */
  id: string;
  at: number;
  /** `injectionFingerprint` of the text, as an automated delivery's `key` is. */
  key: string;
  /** The send provably never landed, and is taken back (`withdrawPersonDelivery`). */
  released: boolean;
}

export type PersonDeliveryListener = (delivery: PersonDelivery) => void;

const personListeners = new Set<PersonDeliveryListener>();

/**
 * Hear every delivery of a person's own words Mission Control writes into a session: the
 * operator's composer turns and sends, and a controlling session's messages, and each one taken
 * back because it provably never landed. Returns the unsubscribe.
 *
 * The declared-wait writer's other half (`Registry.notePersonDelivery`). Its nudge matching
 * reads a turn's prompt, and a person can send the very words an automated delivery still on
 * its way carries. Neither turn of those words says whose it is, so the registry needs to know
 * the two are contested, and a person's turn is always the session's wake.
 */
export function onPersonDelivery(listener: PersonDeliveryListener): () => void {
  personListeners.add(listener);
  return () => personListeners.delete(listener);
}

/**
 * A person's send refused before anything was written, because a listener could not store that
 * these words are a person's (`onPersonDelivery`). Thrown by `notePersonDelivery`; every door
 * treats it as positive evidence that nothing was delivered.
 */
export class PersonAttributionError extends Error {
  constructor(readonly sessionId: string, cause: unknown) {
    super("Mission Control could not record these words as a person's, so they were not sent", { cause });
    this.name = "PersonAttributionError";
  }
}

/** Tell every listener; each failure is logged, and the first is returned. */
function announcePerson(delivery: PersonDelivery): { error: unknown } | null {
  let failure: { error: unknown } | null = null;
  for (const listener of personListeners) {
    try {
      listener(delivery);
    } catch (err) {
      // Logged for `announceAutomated`'s reason.
      console.error(
        `[injections] person delivery listener failed for ${delivery.sessionId} (${delivery.key}):`,
        err,
      );
      failure ??= { error: err };
    }
  }
  return failure;
}

/**
 * Announce that a person's words are about to be written into this session. Called by every
 * door Mission Control carries them through, before the write, like `reserveInjection`: the
 * prompt hook can report the text back while the send is still in flight. Nothing is stored
 * here; the listeners decide what it means. The returned delivery is what
 * `withdrawPersonDelivery` takes back. Throws `PersonAttributionError` when a listener could not
 * store it; the door then writes nothing.
 */
export function notePersonDelivery(sessionId: string, text: string): PersonDelivery {
  const delivery: PersonDelivery = {
    sessionId, id: randomUUID(), at: Date.now(), key: injectionFingerprint(text), released: false,
  };
  // Not yet written, so a send whose attribution could not be stored is refused, as an
  // automated delivery's is: written anyway, a person's turn in the words of a pending nudge
  // would be used up as Mission Control's and leave the wait standing. Every listener that did
  // hear it is told it is taken back.
  const failure = announcePerson(delivery);
  if (failure) {
    announcePerson({ ...delivery, released: true });
    throw new PersonAttributionError(sessionId, failure.error);
  }
  return delivery;
}

/**
 * Take back a person's send with POSITIVE evidence that nothing landed, the same line
 * `releaseInjection` and `withdrawOtherSend` draw: a send whose outcome is unknown keeps its
 * announcement, because its turn may still start. A null delivery (a door that announced
 * nothing, such as an automated origin) is a no-op.
 */
export function withdrawPersonDelivery(delivery: PersonDelivery | null): void {
  if (!delivery || delivery.released) return;
  announcePerson({ ...delivery, released: true });
}

/**
 * Count one automated delivery into this session, once. A delivery recorded as landed after its
 * own reservation (the resident loop reserves, then records on acceptance) is the same delivery,
 * so it confirms that reservation's claim rather than adding a second turn to expect.
 */
function noteAutomatedClaim(sessionId: string, key: string, landed: boolean): void {
  const claims = automatedClaims.get(sessionId) ?? [];
  if (landed) {
    const reserved = claims.findLast((claim) => claim.key === key && !claim.landed);
    if (reserved) {
      reserved.landed = true;
      return;
    }
  }
  const at = Date.now();
  // Moved to the back on every write, so the ceiling below forgets the quietest session.
  automatedClaims.delete(sessionId);
  const claim = { at, key, landed };
  claims.push(claim);
  if (claims.length > CLAIMS_PER_SESSION) claims.shift();
  automatedClaims.set(sessionId, claims);
  if (automatedClaims.size > SESSIONS) {
    const oldest = automatedClaims.keys().next();
    if (!oldest.done) automatedClaims.delete(oldest.value);
  }
  const failure = announceAutomated({ sessionId, at, key, released: false });
  // A reservation is made before anything is typed, so a claim whose attribution could not be
  // stored is refused here: taken back, and thrown to the sender. One recorded after it already
  // landed cannot be refused, and stays logged.
  if (failure && !landed) {
    const i = claims.lastIndexOf(claim);
    if (i >= 0) claims.splice(i, 1);
    if (claims.length === 0 && automatedClaims.get(sessionId) === claims) automatedClaims.delete(sessionId);
    // Every listener that did store it is told it is taken back, as a refused person's send is:
    // a pending nudge kept for a delivery never typed would be matched by the session's real wake.
    announceAutomated({ sessionId, at, key, released: true });
    throw new AutomatedAttributionError(sessionId, failure.error);
  }
}

/**
 * The automated deliveries claimed into this session since `since` whose prompt has not come
 * back yet: each text's newest claims, as many as it still owes echoes. A wait declared while
 * one of these is on its way must count it, or its turn would read as the session's wake.
 */
export function outstandingAutomatedClaims(sessionId: string, since: number): Array<{ at: number; key: string }> {
  const claims = (automatedClaims.get(sessionId) ?? []).filter((claim) => claim.at >= since);
  const byText = seen.get(sessionId);
  const owed = new Map<string, number>();
  const out: Array<{ at: number; key: string }> = [];
  for (let i = claims.length - 1; i >= 0; i--) {
    const claim = claims[i]!;
    const left = owed.get(claim.key) ?? byText?.get(claim.key)?.pending ?? 0;
    if (left <= 0) continue;
    owed.set(claim.key, left - 1);
    out.unshift({ at: claim.at, key: claim.key });
  }
  return out;
}

/** Give back the newest outstanding automated claim of this text: it provably never landed. */
function withdrawAutomatedClaim(sessionId: string, key: string): void {
  const claims = automatedClaims.get(sessionId);
  if (!claims) return;
  for (let i = claims.length - 1; i >= 0; i--) {
    if (claims[i]!.key !== key || claims[i]!.landed) continue;
    const [withdrawn] = claims.splice(i, 1);
    if (claims.length === 0) automatedClaims.delete(sessionId);
    announceAutomated({ sessionId, at: withdrawn!.at, key, released: true });
    return;
  }
}

/** Write the label and count one owed echo. `landed` marks the label permanent. */
function remember(sessionId: string, text: string, origin: DeliveredTurnOrigin, landed: boolean, onEcho?: InjectionEchoObserver): void {
  if (AUTOMATED_ORIGINS.has(origin)) noteAutomatedClaim(sessionId, injectionFingerprint(text), landed);
  let byText = seen.get(sessionId);
  if (!byText) {
    // Insertion order is the Map's own, so the first key is the least recently STARTED
    // session. Good enough for a ceiling nobody should reach.
    if (seen.size >= SESSIONS) {
      const oldest = seen.keys().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
    byText = new Map();
    seen.set(sessionId, byText);
  }
  // Re-inserting moves a repeated payload to the back, so an instruction that keeps being
  // re-sent can't be the one evicted for being "old".
  const key = injectionFingerprint(text);
  const prior = byText.get(key);
  byText.delete(key);
  const deliveredByOrigin: Partial<Record<DeliveredTurnOrigin, number>> = { ...prior?.deliveredByOrigin };
  if (landed) {
    deliveredByOrigin[origin] = (deliveredByOrigin[origin] ?? 0) + 1;
  }
  byText.set(key, {
    // A landed delivery owns the label; a mere RESERVATION may not take it. Two senders can
    // put byte-identical text into one session, and a reservation that is later refused would
    // otherwise leave the earlier, genuinely delivered turn credited to whoever merely tried
    // to send it next. A new delivery that lands does update it, which is the behaviour this
    // had before reservations existed.
    origin: prior?.delivered && !landed ? prior.origin : origin,
    pending: (prior?.pending ?? 0) + 1,
    // Identical outstanding sends cannot identify which delivery an echo belongs to.
    onEcho: prior?.pending ? undefined : onEcho,
    // Sticky: one confirmed delivery makes the label permanent for every later reservation
    // of the same text, which is what stops a refused retry from erasing it.
    delivered: (prior?.delivered ?? false) || landed,
    deliveredByOrigin,
    ...(prior?.isRecoveryNote || (origin === "workflow" && isRecoveryNoteText(text)) ? { isRecoveryNote: true } : {}),
    ...(prior?.recoveryEvidence ? { recoveryEvidence: prior.recoveryEvidence } : {}),
    ...(prior?.deferredRecoveryEvidenceCount ? { deferredRecoveryEvidenceCount: prior.deferredRecoveryEvidenceCount } : {}),
  });
  while (byText.size > PER_SESSION) {
    // Spend the ceiling on entries that have nothing left to answer for. An entry with an
    // echo still owed is the only kind whose loss is a DEFECT rather than forgetting: the
    // agent is about to report that text back, and with no claim on file the Goal path reads
    // it as the operator's own instruction, which is the substitution this module exists to
    // prevent. Insertion order still decides among equals, so this stays oldest-first within
    // the settled entries.
    let victim: string | null = null;
    for (const [candidate, entry] of byText) {
      if (entry.pending > 0) continue;
      victim = candidate;
      break;
    }
    // Every entry is still owed an echo. That is pathological rather than ordinary - a
    // session's deliveries are serialized and each is echoed within moments - and the ceiling
    // has to hold regardless, so the oldest goes. Bounded forgetting beats an unbounded map.
    if (victim === null) {
      const oldest = byText.keys().next();
      if (oldest.done) break;
      victim = oldest.value;
    }
    byText.delete(victim);
  }
}

/**
 * Claim authorship BEFORE attempting the delivery it describes.
 *
 * The agent's prompt hook can fire while the send is still in flight - the driver hands the
 * turn over, the agent submits it, and the hook reaches the daemon before the caller's
 * `await` has resolved. Recording afterwards therefore leaves a window in which the echo
 * arrives with no authorship on file and is captured as the human's Goal, which is the exact
 * substitution the record exists to prevent. Reserve first; call `releaseInjection` when the
 * delivery is known not to have landed.
 *
 * Deliberately does NOT notify the observer. A reservation is a claim about a send that has
 * not happened yet, and the durable journal must archive turns that exist rather than turns
 * that were attempted - so the journal waits for `recordInjection` to confirm.
 *
 * Throws `AutomatedAttributionError` for an automated origin whose claim could not be stored
 * on a waiting session's wait (`onAutomatedDelivery`). Nothing is reserved then, and the sender
 * types nothing: it handles the throw as positive evidence that nothing was delivered.
 */
export function reserveInjection(sessionId: string, text: string, origin: DeliveredTurnOrigin, onEcho?: InjectionEchoObserver): void {
  remember(sessionId, text, origin, false, onEcho);
}

/**
 * Give a reservation back, for a delivery that provably did not land.
 *
 * Only for POSITIVE evidence that nothing was delivered. An ambiguous outcome keeps its
 * reservation: an echo that may still arrive must find authorship on file, and the cost of
 * being wrong in that direction is one suppressed retype rather than a review judged against
 * this daemon's own words.
 */
export function releaseInjection(sessionId: string, text: string): void {
  const byText = seen.get(sessionId);
  if (!byText) return;
  const key = injectionFingerprint(text);
  const prior = byText.get(key);
  if (!prior) return;
  // A delivery that provably never landed nudged nobody, so its automated claim is given back,
  // and only its own: the newest outstanding claim of this text. Every other claim stays, so a
  // delivery that did land still has its turn read as Mission Control's, not as a wake.
  if (AUTOMATED_ORIGINS.has(prior.origin)) withdrawAutomatedClaim(sessionId, key);
  if (prior.pending > 1) {
    byText.set(key, { ...prior, pending: prior.pending - 1 });
    return;
  }
  // Give back only what this reservation added. A text that has landed before keeps its
  // label with nothing owed: the earlier turn is still in the conversation, and answering
  // `undefined` for it would re-attribute machine-typed words to the operator.
  if (prior.delivered) {
    byText.set(key, { ...prior, pending: 0, onEcho: undefined });
    return;
  }
  byText.delete(key);
  // And drop the session with its last delivery. This is the only path that can empty a
  // session's map - before releases existed, an entry here always held at least one
  // fingerprint - and an empty one still occupies a slot against `SESSIONS`. Left behind,
  // enough refused deliveries push the ceiling over on dead weight and evict a LIVE session
  // that still has a claim outstanding, whose next daemon echo then becomes the human's Goal.
  // That is the failure this whole module exists to prevent, arrived at through its own
  // bookkeeping.
  if (byText.size === 0) seen.delete(sessionId);
}

/**
 * Hand the delivery to the durable journal, after the live label and never instead of it.
 *
 * An observer that threw would otherwise be able to stop a delivery being attributed in the
 * conversation the operator is watching, and a durable journal is not worth that: a scout with
 * no prompt row publishes a truncated trail, while a session with no label misreads automation
 * as a person.
 */
function notifyObserver(sessionId: string, text: string, origin: DeliveredTurnOrigin): void {
  try {
    observer?.(sessionId, text, origin);
  } catch {
    /* a journal that cannot write must not break the delivery it was told about */
  }
}

function hasConcreteTurnEvidence(evidence: InjectionTurnEvidence | undefined): evidence is InjectionTurnEvidence {
  return Boolean(
    evidence
    && !evidence.deferred
    && (evidence.turnId || evidence.offset !== undefined),
  );
}

function upsertRecoveryEvidence(entry: RememberedInjection, evidence: InjectionTurnEvidence): void {
  entry.recoveryEvidence ??= [];
  if (evidence.id) {
    const idx = entry.recoveryEvidence.findIndex((item) => item.id === evidence.id);
    if (idx >= 0) {
      entry.recoveryEvidence[idx] = evidence;
      return;
    }
  }
  entry.recoveryEvidence.push(evidence);
}

function attachRecoveryEvidence(
  entry: RememberedInjection | undefined,
  origin: DeliveredTurnOrigin,
  text: string,
  evidence?: InjectionTurnEvidence,
): void {
  if (!entry || origin !== "workflow" || !isRecoveryNoteText(text) || !evidence) return;
  entry.isRecoveryNote = true;
  if (evidence.deferred) {
    entry.deferredRecoveryEvidenceCount = (entry.deferredRecoveryEvidenceCount ?? 0) + 1;
    return;
  }
  if (!hasConcreteTurnEvidence(evidence)) return;
  upsertRecoveryEvidence(entry, evidence);
}

/** Remember that `origin` - not the human - typed `text` into this session. */
export function recordInjection(
  sessionId: string,
  text: string,
  origin: DeliveredTurnOrigin,
  evidence?: InjectionTurnEvidence,
): void {
  remember(sessionId, text, origin, true);
  attachRecoveryEvidence(seen.get(sessionId)?.get(injectionFingerprint(text)), origin, text, evidence);
  notifyObserver(sessionId, text, origin);
}

/**
 * Settle a delivery this caller already reserved: journal it, and change nothing else.
 *
 * The reservation already wrote the label and already counted this send's one echo - which by
 * now may even have been spent, because the whole point of reserving early is that the echo
 * can arrive before the send resolves. So confirmation deliberately does NOT remember again.
 * Doing so would owe a second echo for a single delivery, and the surplus would be spent
 * silencing the next turn the human typed that happened to repeat the text. All that is left
 * to do is the journal entry the reservation withheld until the send was real.
 */
export function confirmReservedInjection(
  sessionId: string,
  text: string,
  origin: DeliveredTurnOrigin,
  evidence?: InjectionTurnEvidence,
): void {
  // The one thing it changes about the entry: this send really happened, so the label is now
  // permanent and no later release may take it away. The echo count is deliberately untouched
  // - the reservation already counted it, and by now it may already have been spent.
  const prior = seen.get(sessionId)?.get(injectionFingerprint(text));
  if (prior) {
    prior.delivered = true;
    prior.deliveredByOrigin[origin] = (prior.deliveredByOrigin[origin] ?? 0) + 1;
    attachRecoveryEvidence(prior, origin, text, evidence);
  }
  // Its automated claim landed too, so no later release of the same text may withdraw it.
  if (AUTOMATED_ORIGINS.has(origin)) {
    const key = injectionFingerprint(text);
    const claim = automatedClaims.get(sessionId)?.findLast((c) => c.key === key && !c.landed);
    if (claim) claim.landed = true;
  }
  notifyObserver(sessionId, text, origin);
}

/** Record or upgrade dispatch/acceptance-time turn evidence for a workflow recovery note. */
export function recordRecoveryNoteEvidence(
  sessionId: string,
  text: string,
  evidence: InjectionTurnEvidence,
  consumeDeferred = true,
): void {
  if (!isRecoveryNoteText(text) || !hasConcreteTurnEvidence(evidence)) return;
  const entry = seen.get(sessionId)?.get(injectionFingerprint(text));
  if (!entry) return;
  entry.isRecoveryNote = true;
  if (consumeDeferred && entry.deferredRecoveryEvidenceCount && entry.deferredRecoveryEvidenceCount > 0) {
    entry.deferredRecoveryEvidenceCount -= 1;
  }
  upsertRecoveryEvidence(entry, evidence);
}

/** Revoke previously recorded concrete recovery-note evidence (e.g. after a pre-acceptance refusal). */
export function revokeRecoveryNoteEvidence(
  sessionId: string,
  text: string,
  evidenceId: string,
  dropDeliveryCount = false,
): void {
  if (!isRecoveryNoteText(text)) return;
  const entry = seen.get(sessionId)?.get(injectionFingerprint(text));
  if (!entry) return;
  if (entry.recoveryEvidence?.length) {
    entry.recoveryEvidence = entry.recoveryEvidence.filter((item) => item.id !== evidenceId);
  }
  if (!dropDeliveryCount) return;
  const confirmed = entry.deliveredByOrigin.workflow ?? 0;
  if (confirmed > 0) {
    entry.deliveredByOrigin.workflow = confirmed - 1;
  }
}

/**
 * Drop a queued workflow recovery note's deferred evidence count. When `dropDeliveryCount` is true
 * (rejected before acceptance), also decrements the confirmed workflow delivery count; when false
 * (delivered, but no transcript boundary ever appeared), releases only the deferred slot so
 * fallback exclusion can still run.
 */
export function cancelDeferredRecoveryNoteEvidence(
  sessionId: string,
  text: string,
  dropDeliveryCount = true,
): void {
  if (!isRecoveryNoteText(text)) return;
  const entry = seen.get(sessionId)?.get(injectionFingerprint(text));
  if (!entry) return;
  if (entry.deferredRecoveryEvidenceCount && entry.deferredRecoveryEvidenceCount > 0) {
    entry.deferredRecoveryEvidenceCount -= 1;
  }
  if (!dropDeliveryCount) return;
  const confirmed = entry.deliveredByOrigin.workflow ?? 0;
  if (confirmed > 0) {
    entry.deliveredByOrigin.workflow = confirmed - 1;
  }
}

/**
 * Spend one owed echo for this text, answering who typed it.
 *
 * The Goal path's reader, and the reason a delivery is counted rather than merely labelled.
 * One delivery earns one suppression: the echo the agent is about to report. After that the
 * count is zero and the same text arriving again is somebody typing it, which only the human
 * can be doing - so it is captured as the instruction it is. A human who scrolls back, copies
 * a packet out of the transcript and sends it again to redirect the session is heard.
 *
 * `originOf` deliberately stays non-consuming beside this. The conversation log asks the same
 * question about the same turn every time it renders, and an answer that decayed on first read
 * would relabel automation as the operator on the second scroll past it.
 */
export function claimInjectionEcho(sessionId: string, text: string, hook?: InjectionEchoHook): DeliveredTurnOrigin | undefined {
  const byText = seen.get(sessionId);
  const prior = byText?.get(injectionFingerprint(text));
  if (!prior || prior.pending <= 0) return undefined;
  prior.pending -= 1;
  const onEcho = prior.onEcho;
  prior.onEcho = undefined;
  onEcho?.(hook);
  return prior.origin;
}

/** Who typed this exact text into this session, or undefined for "the human, as far as
 *  we know" - the answer that leaves a turn reading the way it always has. Non-consuming:
 *  see `claimInjectionEcho` for why the two readers cannot share one answer. */
export function originOf(sessionId: string, text: string): DeliveredTurnOrigin | undefined {
  return seen.get(sessionId)?.get(injectionFingerprint(text))?.origin;
}

/**
 * How many times `origin` is known to have delivered (or currently holds an active unconfirmed
 * reservation for) `text` in this session. Used so pre-window recovery-note exclusion drops only
 * the delivered recovery note(s) and preserves any verbatim operator repeat of the same words.
 */
function deliveredOriginCount(sessionId: string, text: string, origin: DeliveredTurnOrigin): number {
  const entry = seen.get(sessionId)?.get(injectionFingerprint(text));
  if (!entry) return 0;
  const confirmed = entry.deliveredByOrigin[origin] ?? 0;
  if (confirmed > 0) return confirmed;
  return entry.origin === origin && entry.pending > 0 ? entry.pending : 0;
}

/** Return all turn-level delivery anchors recorded for workflow recovery notes in this session. */
export function recoveryNoteEvidenceFor(sessionId: string): RecordedRecoveryNoteEvidence[] {
  const byText = seen.get(sessionId);
  if (!byText) return [];
  const out: RecordedRecoveryNoteEvidence[] = [];
  for (const [fingerprint, entry] of byText) {
    if (!entry.isRecoveryNote || !entry.recoveryEvidence?.length) continue;
    for (const evidence of entry.recoveryEvidence) {
      out.push({ fingerprint, evidence });
    }
  }
  return out;
}

/**
 * Count of daemon-delivered workflow recovery notes for `text` that lack turn-level delivery
 * evidence (legacy callers and non-Gemini harnesses without turn-level recovery provenance).
 */
export function unanchoredWorkflowRecoveryCount(sessionId: string, text: string): number {
  const entry = seen.get(sessionId)?.get(injectionFingerprint(text));
  if (!entry || !entry.isRecoveryNote) return 0;
  const total = deliveredOriginCount(sessionId, text, "workflow");
  const anchored = (entry.recoveryEvidence?.length ?? 0) + (entry.deferredRecoveryEvidenceCount ?? 0);
  return Math.max(0, total - anchored);
}

/** Total number of unanchored daemon-delivered workflow recovery notes remembered for this session. */
export function totalUnanchoredWorkflowRecoveryNotes(sessionId: string): number {
  const byText = seen.get(sessionId);
  if (!byText) return 0;
  let total = 0;
  for (const entry of byText.values()) {
    if (!entry.isRecoveryNote) continue;
    const confirmed = entry.deliveredByOrigin.workflow ?? 0;
    const count = confirmed > 0 ? confirmed : (entry.origin === "workflow" && entry.pending > 0 ? entry.pending : 0);
    const anchored = (entry.recoveryEvidence?.length ?? 0) + (entry.deferredRecoveryEvidenceCount ?? 0);
    total += Math.max(0, count - anchored);
  }
  return total;
}

// ---- the human's own follow-ups, expected back from the prompt hook ----

/**
 * A human follow-up sent to an Agent SDK session, waiting for its prompt-hook echo.
 *
 * The other half of the same problem, with the opposite answer. A daemon-typed packet must
 * never reach the Goal; a human follow-up must reach it exactly ONCE, and it has two doors
 * that each see it. The send's own acknowledgement captures it (`SdkSupervisor.send` for a
 * direct `/send`, `PendingTurnManager.deliverSdk` for the composer outbox), and then the
 * agent's prompt hook reports the same text back to `Registry.captureHookGoalPrompt`. Each is
 * an accepted human instruction by every test available at its door, so before this each
 * opened a prompt revision, and the second was classified against a conversation that had
 * already moved on.
 *
 * One entry per SEND, never per text. A retype of the same words is its own send with its
 * own entry, so it is captured by its own door like any other follow-up: a person repeating
 * an instruction is heard. An echo for one text goes to the oldest of its sends still waiting
 * for a revision, and is spent against an already recorded one only when none is waiting
 * (see `claimHumanEcho`).
 *
 * States, in the order a send moves through them:
 *
 * - `open`: about to be handed to the driver, not acknowledged yet. The hook may already
 *   fire, because Claude submits the turn before the send's promise resolves.
 * - `confirmed`: acknowledged, and no door has captured it.
 * - `captured`: one door's `captureAcceptedPrompt` returned a goal. `markHumanEchoCaptured`
 *   is the only way here, and every door calls it AFTER its capture succeeded, never before:
 *   a door that marked first and then failed to write would leave the other door skipping a
 *   turn that was never recorded.
 *
 * `echoed` is separate from the state because the two doors finish in either order. An entry
 * whose echo the hook already used must not answer a LATER echo of the same text - that one
 * belongs to the next send - so a claim passes over it.
 *
 * Lifetime is the turn the send belongs to. `turnGeneration` is that turn's work-cycle
 * generation: the conversation's completed generation plus one for an idle session, plus two
 * when a cycle is active at the send, because the driver queues it behind the running turn
 * and Claude fires its prompt hook only once it dequeues it, after that turn's Stop. An
 * acknowledged entry expires when its own turn completes (`expireHumanEchoes`), never at the
 * end of the turn it was queued behind; an unacknowledged one waits for the driver's answer,
 * because until then the stamp is the registry's guess. Once its turn is the next one it is ELIGIBLE, and from then on it also
 * ages out after `HUMAN_ECHO_TTL_MS`, for a session that never finishes a turn. Age is read
 * lazily on every access, so no timer exists.
 *
 * In memory, like the authorship ledger, for the same reason and with the same trade: a
 * restart between a delivery and its echo lets one duplicate revision through.
 */
interface ExpectedHumanEcho {
  spokenWords?: string;
  readonly sessionId: string;
  /** `injectionFingerprint` of the sent text. */
  readonly key: string;
  /**
   * The conversation the send was accepted into. A clear starts a different one. A launch-window
   * follow-up is registered under the session id and re-keyed when the conversation binds
   * (`rekeyHumanEchoes`).
   */
  noteKey: string;
  /** The conversation's completed work-cycle generation when the send was made. */
  readonly baseGeneration: number;
  turnGeneration: number;
  /**
   * The latest completed generation seen for this conversation. Recorded even while the entry
   * is `open`, because a completion can arrive before the driver says which turn the send
   * belongs to, and the acknowledgement settles the entry against it.
   */
  completedGeneration: number;
  /** When this entry started aging: its creation for an idle send, else when the turn ahead of it completed. */
  eligibleAt: number | null;
  state: "open" | "confirmed" | "captured";
  echoed: boolean;
}

declare const humanEchoTicket: unique symbol;

/** One send's entry, held by the door that will settle it. Opaque outside this module. */
export type HumanEchoTicket = { readonly [humanEchoTicket]: true };

/** What a prompt-hook echo should do about the follow-ups it might be the echo of. */
export type HumanEchoClaim =
  | { kind: "skip" }
  | { kind: "capture"; ticket: HumanEchoTicket; spokenWords?: string }
  | { kind: "none" };

/**
 * How long an eligible entry waits for its echo.
 *
 * A hook reports a turn within moments of the agent taking it, so this is generous on
 * purpose. It only has to be shorter than the time before a person plausibly re-sends the
 * same words with no send of their own - which on an SDK session cannot happen at all - and
 * long enough that a slow hook is not mistaken for a lost one.
 */
export const HUMAN_ECHO_TTL_MS = 120_000;

/** Session id -> outstanding follow-ups, oldest first. */
const expected = new Map<string, ExpectedHumanEcho[]>();

const asTicket = (entry: ExpectedHumanEcho): HumanEchoTicket => entry as unknown as HumanEchoTicket;
const fromTicket = (ticket: HumanEchoTicket): ExpectedHumanEcho => ticket as unknown as ExpectedHumanEcho;

/** A session's live entries, after dropping every eligible one that has aged out. */
function liveEchoes(sessionId: string, now: number): ExpectedHumanEcho[] | undefined {
  const list = expected.get(sessionId);
  if (!list) return undefined;
  const live = list.filter((e) => e.eligibleAt === null || now - e.eligibleAt <= HUMAN_ECHO_TTL_MS);
  if (live.length === 0) {
    expected.delete(sessionId);
    return undefined;
  }
  if (live.length === list.length) return list;
  expected.set(sessionId, live);
  return live;
}

/** Whether this ticket's entry is still on file once age has been applied. */
function live(entry: ExpectedHumanEcho, now: number): boolean {
  return liveEchoes(entry.sessionId, now)?.includes(entry) ?? false;
}

function drop(entry: ExpectedHumanEcho): void {
  const list = expected.get(entry.sessionId);
  if (!list) return;
  const index = list.indexOf(entry);
  if (index < 0) return;
  list.splice(index, 1);
  if (list.length === 0) expected.delete(entry.sessionId);
}

/** Both doors are done with it: acknowledged, and its echo was the one that captured. */
function settled(entry: ExpectedHumanEcho): boolean {
  return entry.state === "captured" && entry.echoed;
}

/**
 * Register a human follow-up just before the driver is handed it.
 *
 * `cycle` is the session's work cycle as the registry projects it at that moment, which is
 * what decides the turn the send belongs to (see `ExpectedHumanEcho`).
 */
export function expectHumanEcho(
  sessionId: string,
  text: string,
  options: { noteKey: string; cycle: WorkCycleSummary | undefined; now?: number; spokenWords?: string },
): HumanEchoTicket {
  const now = options.now ?? Date.now();
  let list = liveEchoes(sessionId, now);
  if (!list) {
    if (expected.size >= SESSIONS) {
      const oldest = expected.keys().next();
      if (!oldest.done) expected.delete(oldest.value);
    }
    list = [];
    expected.set(sessionId, list);
  }
  const base = options.cycle?.generation ?? 0;
  const queued = options.cycle?.active === true;
  const entry: ExpectedHumanEcho = {
    sessionId,
    key: injectionFingerprint(text),
    spokenWords: options.spokenWords,
    noteKey: options.noteKey,
    baseGeneration: base,
    turnGeneration: base + (queued ? 2 : 1),
    completedGeneration: base,
    eligibleAt: queued ? null : now,
    state: "open",
    echoed: false,
  };
  list.push(entry);
  // Oldest first. A session's follow-ups are serialized and each is echoed within moments,
  // so reaching this is pathological; the ceiling holds regardless.
  while (list.length > PER_SESSION) list.shift();
  return asTicket(entry);
}

/**
 * The driver acknowledged this follow-up. Reports whether the hook already captured it, in
 * which case the acknowledging door must not capture it again.
 *
 * `queued` is the driver's own answer that the turn waits behind a running one (`steered`).
 * The registry's projection of the cycle can lag the driver by an event, so a send stamped
 * against an idle session is moved to the turn after the running one - never earlier, which
 * would expire it before its echo.
 *
 * A capture is answered from the ticket, never from whether its entry is still on file. The
 * hook can capture the follow-up and the turn it started can complete, expiring the entry,
 * all before `handle.send` resolves: a quick turn on an idle session does exactly that. The
 * ledger has then forgotten the entry, but the send holding this ticket has not, and reading
 * "gone" as "not captured" would have it record the same turn a second time.
 */
export function confirmHumanEcho(
  ticket: HumanEchoTicket,
  options: { queued?: boolean; now?: number } = {},
): { captured: boolean } {
  const entry = fromTicket(ticket);
  if (!live(entry, options.now ?? Date.now())) return { captured: entry.state === "captured" };
  const now = options.now ?? Date.now();
  if (entry.state === "open") entry.state = "confirmed";
  if (options.queued && entry.turnGeneration < entry.baseGeneration + 2) {
    entry.turnGeneration = entry.baseGeneration + 2;
    // The turn ahead of it may already have completed while this send was unacknowledged;
    // then it is next, and ages from now.
    entry.eligibleAt = entry.turnGeneration <= entry.completedGeneration + 1 ? now : null;
  }
  const captured = entry.state === "captured";
  // Its own turn completed before the driver answered: whatever echo it had has come and gone,
  // so once this door has its answer nothing is left to wait for.
  if (settled(entry) || entry.turnGeneration <= entry.completedGeneration) drop(entry);
  return { captured };
}

/**
 * One door's `captureAcceptedPrompt` returned a goal for this follow-up. `echoed` says that
 * door was the prompt hook, so this entry's echo has been spent.
 */
export function markHumanEchoCaptured(
  ticket: HumanEchoTicket,
  options: { echoed?: boolean; now?: number } = {},
): void {
  const entry = fromTicket(ticket);
  if (!live(entry, options.now ?? Date.now())) return;
  const acknowledged = entry.state !== "open";
  entry.state = "captured";
  if (options.echoed) entry.echoed = true;
  if (acknowledged && settled(entry)) drop(entry);
}

/**
 * The prompt hook has reported this follow-up's echo, whatever its own capture did.
 *
 * Spending the echo is a separate fact from recording the turn, and the hook door marks it
 * before it attempts the capture. If that capture returns null or throws, the acknowledgement
 * still records the turn, but this entry must not stay open to an echo that has already come:
 * the next send of the same words would have its own echo matched here, skipped as this
 * one's, and lost.
 */
export function markHumanEchoSeen(ticket: HumanEchoTicket, now = Date.now()): void {
  const entry = fromTicket(ticket);
  if (!live(entry, now)) return;
  entry.echoed = true;
  if (entry.state !== "open" && settled(entry)) drop(entry);
}

/**
 * A launch-window follow-up's conversation has bound: move its entries from the session id
 * to the native key the hook will report, or drop them (`toKey` null) when a clear discarded
 * that launch generation and nothing will record them.
 */
export function rekeyHumanEchoes(sessionId: string, fromKey: string, toKey: string | null): void {
  const list = expected.get(sessionId);
  if (!list) return;
  for (const entry of list.filter((e) => e.noteKey === fromKey)) {
    if (toKey === null) drop(entry);
    else entry.noteKey = toKey;
  }
}

/**
 * The driver positively refused this follow-up, so no echo will come. A captured entry is
 * kept: its turn is in the Goal, and the only reader left is its own echo.
 */
export function releaseHumanEcho(ticket: HumanEchoTicket, now = Date.now()): void {
  const entry = fromTicket(ticket);
  if (!live(entry, now)) return;
  if (entry.state !== "captured") drop(entry);
}

/**
 * Decide a prompt-hook arrival against the follow-ups this session is waiting on.
 *
 * `capture` when an unechoed entry for this text has not been recorded yet: the hook is a
 * door for it, and the caller marks the ticket once its own capture succeeded. The entry is
 * left exactly as it was, so a capture that fails leaves the acknowledgement to record the
 * turn. `skip` when every unechoed entry for this text was already recorded: this is one of
 * their echoes, and it is spent. `none` when nothing matches, and the arrival takes the
 * ordinary path.
 */
export function claimHumanEcho(
  sessionId: string,
  noteKey: string,
  text: string,
  now = Date.now(),
): HumanEchoClaim {
  const key = injectionFingerprint(text);
  const candidates = (liveEchoes(sessionId, now) ?? []).filter(
    (e) => e.key === key && e.noteKey === noteKey && !e.echoed,
  );
  // A send still waiting for its revision first, oldest first; only then a recorded one. The
  // texts are identical, so which send an echo "belongs to" decides nothing but the count, and
  // oldest-first alone lets an earlier send whose echo never came absorb a later send's only
  // remaining path. Preferring the unrecorded send cannot double-count: the hook marks it
  // captured, and that send's own acknowledgement then skips it.
  const entry = candidates.find((e) => e.state !== "captured") ?? candidates[0];
  if (!entry) return { kind: "none" };
  if (entry.state === "captured") {
    drop(entry);
    return { kind: "skip" };
  }
  return { kind: "capture", ticket: asTicket(entry), ...(entry.spokenWords !== undefined && { spokenWords: entry.spokenWords }) };
}

/**
 * A turn of this conversation completed, leaving it at `completedGeneration`.
 *
 * Drops every acknowledged entry whose own turn that was, and starts the next turn's entries
 * aging. An entry from a conversation a clear has replaced can never be expired by generation,
 * so it starts aging too.
 *
 * An `open` entry is never dropped here, only told about the completion. Until the driver
 * answers, its turn is a guess: a send stamped against an idle session may be queued behind a
 * turn the registry has not seen start, and that turn can complete before `handle.send`
 * resolves `steered`. Dropping it then would let the acknowledgement capture the follow-up and
 * its later echo capture it again. `confirmHumanEcho` settles it against what it was told, and
 * an acknowledgement that never comes leaves it to age out.
 */
export function expireHumanEchoes(
  sessionId: string,
  noteKey: string,
  completedGeneration: number,
  now = Date.now(),
): void {
  const list = liveEchoes(sessionId, now);
  if (!list) return;
  for (const entry of list) {
    if (entry.noteKey === noteKey) {
      entry.completedGeneration = Math.max(entry.completedGeneration, completedGeneration);
    }
  }
  const kept = list.filter((entry) => entry.noteKey !== noteKey
    || entry.state === "open"
    || entry.turnGeneration > completedGeneration);
  for (const entry of kept) {
    if (entry.eligibleAt === null
      && (entry.noteKey !== noteKey || entry.turnGeneration <= completedGeneration + 1)) {
      entry.eligibleAt = now;
    }
  }
  if (kept.length === 0) expected.delete(sessionId);
  else expected.set(sessionId, kept);
}

/** Forget a session's deliveries. For tests, and for a reset that clears the context. */
export function forgetInjections(sessionId?: string): void {
  if (sessionId === undefined) {
    seen.clear();
    expected.clear();
    automatedClaims.clear();
  } else {
    seen.delete(sessionId);
    expected.delete(sessionId);
    automatedClaims.delete(sessionId);
  }
}
