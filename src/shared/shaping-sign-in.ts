import type { SetupStatus } from "./setup-catalog.ts";
import { SIGN_IN_REASONS, type ShapingSignInView } from "./shaping.ts";

/**
 * Helpers shared by every surface that shows a shaper's sign-in: the Setup family, the lapse
 * banner and, in a later phase, Settings' checklist. Kept apart from `shaping.ts` so the sign-in
 * presentation does not grow that file.
 */

/** How long Remind me tomorrow holds the lapse banner back. */
export const SIGN_IN_REMINDER_MS = 24 * 60 * 60 * 1000;

/** The most connections `shapingSignInReminders` holds. A reminder is one per connection id. */
export const SIGN_IN_REMINDERS_MAX = 64;

/** Connection id to the epoch milliseconds its reminder lasts until. */
export type SignInReminders = Readonly<Record<string, number>>;

/**
 * Whether the authorization server ended this sign-in while Mission Control ran. The reason is
 * held in memory and `begin()` does not clear it, so the state is checked too: an operator's own
 * sign-out carries no reason, and a sign-in started again after a lapse is `pending`, not lapsed.
 */
export function signInLapsed(view: Pick<ShapingSignInView, "state" | "reason">): boolean {
  return view.state === "signed_out" && view.reason === SIGN_IN_REASONS.signInAgain;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/**
 * "Access token valid until 15:40", in local time, from the access token's expiry. The
 * sign-in itself may last longer or shorter than the access token: the token is renewed
 * before it expires, so this says what is held now and promises nothing else. A token that
 * expires on another day than `now` names the date too.
 *
 * Null when there is nothing true to say: no token is held, or its expiry has passed and the
 * renewal has not landed yet.
 */
export function signInExpiryPhrase(view: Pick<ShapingSignInView, "expiresAt">, now: number): string | null {
  if (view.expiresAt === null || !Number.isFinite(view.expiresAt) || view.expiresAt <= now) return null;
  const at = new Date(view.expiresAt);
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const today = new Date(now);
  const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
  const day = sameDay ? "" : `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, `;
  return `Access token valid until ${day}${time}`;
}

/** Whether a Remind me tomorrow for `connection` still holds back its banner at `now`. */
export function signInReminded(reminders: SignInReminders, connection: string, now: number): boolean {
  return Object.hasOwn(reminders, connection) && reminders[connection]! > now;
}

/**
 * The connections the lapse banner names, in the list's order: lapsed, named by the Setup
 * snapshot's `signInConnections` (the ones a switched-on shaper uses), and not reminded within
 * the last day. A connection the snapshot does not name is never listed, so a sign-in no shaper
 * uses raises no banner.
 *
 * `shown` is what the banner named a moment ago. Signing in again makes a lapsed connection
 * `pending`, which is not a lapse, yet the banner is where that sign-in was started and still
 * offers its Open the sign-in page, Copy link and Cancel sign-in. So a connection the banner
 * already named stays while it is pending, and leaves once it is signed in, signed out by the
 * operator, or reminded. One that returns to a lapse (a cancelled sign-in) is named afresh.
 */
export function lapseBannerIds(
  signIns: readonly ShapingSignInView[],
  connections: readonly string[] | undefined,
  reminders: SignInReminders,
  now: number,
  shown: ReadonlySet<string> = new Set(),
): string[] {
  if (!connections || connections.length === 0) return [];
  return signIns
    .filter((entry) => connections.includes(entry.id)
      && !signInReminded(reminders, entry.id, now)
      && (signInLapsed(entry) || (entry.state === "pending" && shown.has(entry.id))))
    .map((entry) => entry.id);
}

/** The reminders after Remind me tomorrow for `connection`: now plus a day, within the bound. */
export function signInRemindersWith(reminders: SignInReminders, connection: string, now: number): SignInReminders {
  const next: Record<string, number> = { ...reminders, [connection]: now + SIGN_IN_REMINDER_MS };
  const overflow = Object.keys(next).length - SIGN_IN_REMINDERS_MAX;
  if (overflow > 0) {
    // Drop the ones that end soonest, never the one just made.
    const oldest = Object.entries(next).filter(([id]) => id !== connection).sort((a, b) => a[1] - b[1]).slice(0, overflow);
    for (const [id] of oldest) delete next[id];
  }
  return next;
}

/**
 * The reminders that still matter, the way the Setup banner's dismissal is pruned: one is kept
 * only while its connection is still one of the Setup snapshot's, is not signed in now, and its
 * day has not passed. A connection that signed in again, or that no shaper names, drops its
 * reminder, so a later lapse raises the banner afresh and the record never outgrows its bound.
 * Returns `reminders` itself when nothing was dropped.
 */
export function pruneSignInReminders(
  reminders: SignInReminders,
  signIns: readonly ShapingSignInView[],
  connections: readonly string[] | undefined,
  now: number,
): SignInReminders {
  const kept: Record<string, number> = {};
  let changed = false;
  for (const [id, until] of Object.entries(reminders)) {
    const live = connections?.includes(id) === true
      && until > now
      && signIns.find((entry) => entry.id === id)?.state !== "signed_in";
    if (live) kept[id] = until;
    else changed = true;
  }
  return changed ? kept : reminders;
}

/** Said under an unsatisfied Sign-ins row, beside what was found. */
export const SHAPER_SIGN_INS_FALLBACK =
  "Tasks still start. Until you sign in, this shaper is not called, and each session it would have shaped shows Context degraded with the reason.";

/**
 * The Sign-ins row's status from the connections it lists and a sign-in list: satisfied when
 * every one is signed in, otherwise needs-setup. The daemon reads it from its own list for the
 * snapshot; the dashboard reads it again from the live list, so the row's tick and its family's
 * count follow a sign-in made or ended in any window without a new Setup read.
 */
export function shaperSignInsStatus(
  connections: readonly string[],
  signIns: readonly ShapingSignInView[],
): SetupStatus {
  const signedIn = connections.filter((id) => signIns.find((entry) => entry.id === id)?.state === "signed_in");
  if (signedIn.length === connections.length) {
    return { state: "satisfied", evidence: connections.length === 1 ? "Signed in." : `Signed in to all ${connections.length} services.` };
  }
  return { state: "needs-setup", why: SHAPER_SIGN_INS_FALLBACK, evidence: `${signedIn.length} of ${connections.length} signed in` };
}

/**
 * What the banner's prune effect does next. `attempted` is the pruned record it last tried to
 * write; it stops a refused write from being resubmitted, which the optimistic update and its
 * rollback would otherwise do in a loop. It is kept while there is nothing to prune (the
 * optimistic record looks pruned before the daemon answers) and cleared by the caller once the
 * write succeeds, so a later cycle that prunes to the same record writes again.
 */
export function nextReminderPrune(
  reminders: SignInReminders,
  signIns: readonly ShapingSignInView[],
  connections: readonly string[] | undefined,
  now: number,
  attempted: string,
): { write: SignInReminders | null; attempted: string } {
  const pruned = pruneSignInReminders(reminders, signIns, connections, now);
  if (pruned === reminders) return { write: null, attempted };
  const key = JSON.stringify(pruned);
  return key === attempted ? { write: null, attempted } : { write: pruned, attempted: key };
}
