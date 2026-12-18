import type { HomeDispatchInbox, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import type { DaemonResult } from "../../mod/client.ts";
import { askKeys, freshAsks, noticesBetween, snapshotOf, type InboxSnapshot, type Notice } from "./notices.ts";
import { POLL, nextPollDelay, type PollContext } from "./poll-policy.ts";
import { isModApiRefusal } from "./version.ts";
import { countsFromInbox, foremanStateOf, initialStatus, kindsFromInbox, sameStatus, type DegradedBy, type MissionStatus } from "./status.ts";

/**
 * Everything the poller does to the outside world, injected, so a test drives it with fakes and a
 * fake clock. `register.ts` wires these to `$`.
 */
export interface PollerDeps {
  /** The daemon's address, which every status names, even before the first answer. */
  daemonUrl: string;
  /** `POST /dispatch/sessions`. The daemon answers `/dispatch/inbox` only for a registered session. */
  register: () => Promise<DaemonResult<HomeSessionRegistrationAnswer>>;
  /** `GET /dispatch/inbox` for the registered session. */
  inbox: () => Promise<DaemonResult<HomeDispatchInbox>>;
  /** Called only when the status would draw differently from the last one published. */
  publish: (status: MissionStatus) => void | Promise<void>;
  /** Called on every poll that finds tasks newly waiting, started or in the backlog, never on the first. */
  notify: (notices: readonly Notice[]) => void;
  /** Called on a poll that finds asks newly waiting on the person (`freshAsks`), never on the first. */
  newAsks?: (keys: readonly string[]) => void;
  /** Every inbox read, the first included, for a reader that keeps its own view of it (the answer dialog). */
  read?: (inbox: HomeDispatchInbox) => void;
  after: (ms: number, fn: () => void) => { cancel: () => void };
  now: () => Promise<number>;
  log: (line: string) => void;
  /** The schedule; `nextPollDelay` unless a test pins one. */
  delayFor?: (ctx: PollContext) => number;
}

export interface Poller {
  /** Fetch now: session start, the end of a turn, a component shown again. Joins a fetch in flight. */
  refresh: () => void;
  /** The person did something (a prompt, a finished turn), so the session counts as active. */
  noteActivity: (at: number) => void;
  /** Polls only while some component is visible; hiding every component stops the timer. */
  setEnabled: (enabled: boolean) => void;
  /**
   * While nothing is enabled, keeps reading at the quiet pace (`POLL.quietMs`) for `read` alone:
   * no status toast and no `newAsks`, so a hidden banner stays silent. It is how a session learns a
   * flag that changed mid-session, such as the answer dialog's preview turning on.
   */
  setWatching: (watching: boolean) => void;
  stop: () => void;
}

/**
 * One fetch at a time, then one timer for the next. A `refresh` during a fetch is not dropped: it
 * runs as soon as the fetch settles, so a turn that ends mid-poll still gets fresh counts.
 */
export function createPoller(deps: PollerDeps): Poller {
  const delayFor = deps.delayFor ?? nextPollDelay;
  let status: MissionStatus = initialStatus(deps.daemonUrl);
  let registered = false;
  /** What the last poll saw, to tell what is new. Dropped when the daemon goes quiet, so what happened meanwhile is not announced late. */
  let seen: InboxSnapshot | null = null;
  /** The asks the last poll saw waiting on the person, dropped with `seen`. */
  let asked: ReadonlySet<string> | null = null;
  let failures = 0;
  let lastActivityAt = Number.NEGATIVE_INFINITY;
  let enabled = false;
  let watching = false;
  let stopped = false;
  let inFlight = false;
  let again = false;
  let timer: { cancel: () => void } | null = null;

  const cancelTimer = (): void => {
    timer?.cancel();
    timer = null;
  };

  const settle = (health: "unreachable" | "off" | "degraded", degradedBy: DegradedBy | null = null): MissionStatus => {
    // Any answer other than ok may mean the daemon restarted and forgot this session.
    registered = false;
    seen = null;
    asked = null;
    // An answer of any kind ends an outage, so the backoff starts over if the daemon then goes quiet again.
    failures = health === "unreachable" ? failures + 1 : 0;
    if (health === "degraded") return { health, degradedBy: degradedBy ?? "error", daemonUrl: status.daemonUrl };
    return { health, daemonUrl: status.daemonUrl };
  };

  const fromFailure = (result: Exclude<DaemonResult<unknown>, { kind: "ok" }>): MissionStatus => {
    switch (result.kind) {
      case "down":
        return settle("unreachable");
      case "error":
        // The daemon needs a newer mod: said on the banner, and nothing more is polled (`schedule`).
        if (isModApiRefusal(result)) return settle("degraded", "modApi");
        // It answered, so it is up: degraded, not unreachable.
        deps.log(`mission-controller: the daemon answered ${result.status}${result.message ? `: ${result.message}` : ""}`);
        return settle("degraded", "error");
      case "unauthorized":
        return settle("degraded", "token");
      case "off":
        return settle("off");
    }
  };

  const live = (inbox: HomeDispatchInbox): MissionStatus => {
    // A reply that lands after `stop()` (a `/clear`, an exit) belongs to a session that is gone.
    if (stopped) return status;
    failures = 0;
    deps.read?.(inbox);
    const notices = noticesBetween(seen, inbox);
    seen = snapshotOf(inbox);
    // Watching only, nothing is shown, but what was seen still moves on, so nothing is announced late.
    if (enabled && notices.length > 0) deps.notify(notices);
    const asks = askKeys(inbox);
    const fresh = freshAsks(asked, asks);
    asked = asks;
    if (enabled && fresh.length > 0) deps.newAsks?.(fresh);
    return {
      health: "healthy",
      counts: countsFromInbox(inbox.counts),
      kinds: kindsFromInbox(inbox.kindCounts),
      foreman: foremanStateOf(inbox.foreman),
      daemonUrl: deps.daemonUrl,
    };
  };

  async function fetchStatus(): Promise<MissionStatus> {
    if (!registered) {
      const answer = await deps.register();
      if (answer.kind !== "ok") return fromFailure(answer);
      registered = true;
      // Not the answer's `global` block: it has no `shelved` count, so the inbox is read in the same tick.
    }
    const reply = await deps.inbox();
    return reply.kind === "ok" ? live(reply.value) : fromFailure(reply);
  }

  const polling = (): boolean => enabled || watching;

  /** When the pending timer is due, on `deps.now`'s clock. */
  let dueAt = Number.POSITIVE_INFINITY;

  /** `onlyEarlier`: keep a pending timer that is due sooner than the new schedule would be. */
  async function schedule(onlyEarlier = false): Promise<void> {
    const now = await deps.now();
    if (stopped || !polling() || inFlight) return;
    // A refusal stands for the session: polling again would only ask the same question.
    if (status.health === "degraded" && status.degradedBy === "modApi") return;
    const paced = delayFor({ health: status.health, consecutiveFailures: failures, msSinceActivity: now - lastActivityAt });
    const delay = enabled ? paced : Math.max(paced, POLL.quietMs);
    if (onlyEarlier && timer && dueAt <= now + delay) return;
    cancelTimer();
    dueAt = now + delay;
    timer = deps.after(delay, () => void tick());
  }

  async function tick(): Promise<void> {
    if (stopped || !polling()) return;
    if (inFlight) {
      again = true;
      return;
    }
    cancelTimer();
    inFlight = true;
    try {
      const next = await fetchStatus();
      if (!stopped && !sameStatus(status, next)) {
        // Recorded once published, so a publish that fails is tried again on the next poll.
        await deps.publish(next);
        status = next;
      }
    } catch (error) {
      deps.log(`mission-controller: a poll failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      inFlight = false;
    }
    if (again) {
      again = false;
      return tick();
    }
    return schedule();
  }

  return {
    refresh: () => void tick(),
    noteActivity: (at) => {
      lastActivityAt = Math.max(lastActivityAt, at);
      // A timer set while the session was quiet would leave the banner on the slow interval through a
      // long turn. Only a healthy session is rescheduled: an outage keeps its backoff.
      if (timer && status.health === "healthy") void schedule(true);
    },
    setEnabled: (value) => {
      if (enabled === value) return;
      enabled = value;
      if (value) void tick();
      // Hidden while watching: the timer set at the live pace gives way to the quiet one.
      else if (watching) void schedule();
      else cancelTimer();
    },
    setWatching: (value) => {
      if (watching === value) return;
      watching = value;
      if (enabled) return;
      if (value) void schedule();
      else cancelTimer();
    },
    stop: () => {
      stopped = true;
      cancelTimer();
    },
  };
}
