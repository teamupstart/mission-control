import type { SdkEvent, SdkRemoteTurn } from "../types.ts";
import { readTailLines } from "../../util/file-tail.ts";
import type { ClaudeSdkMessage } from "./sdk-types.ts";
import { toMessage } from "./transcript.ts";

/**
 * Telling a prompt typed on the phone or claude.ai/code apart from Mission Control's own
 * (docs/plans/remote-control-sdk-sessions/plan.md, section 4, "the one rule").
 *
 * 1. Every user frame the driver writes carries a `uuid`, recorded here (`noteSent`).
 * 2. A `command_lifecycle` frame whose `command_uuid` is not one of those is a remote command:
 *    `started` makes it the session's current remote turn.
 * 3. The SDK `UserPromptSubmit` hook callback that fires next gives its text and `prompt_id`.
 * 4. The turn's `result` ends it. The row Claude Code wrote for it (`turnAttributionKey` equal to
 *    the `command_uuid`) then confirms it came from a person on another device, and its text wins
 *    over the hook's for the transcript and Goal.
 * 5. Each step is one `remote_turn` event: at `started` (no text), when the hook pairs the text,
 *    and once confirmed with `endedAt`. The last one is always emitted, confirmed or not, so the
 *    registry's current remote turn can never stay set past the turn. Endings leave in the order
 *    the turns started, and `reset()` emits any still being read, so a stop never drops one.
 *
 * Measured on Claude Code 2.1.353 (plan 1.2): `queued` and `started` arrive before the hook, and
 * `completed` arrives after the turn's `result`, so `result` is what ends the turn here.
 */

/** How many of the driver's own frame ids to remember: far more than one session sends in flight. */
const SENT_IDS_KEPT = 512;

/** How far back the confirming read looks. A turn's own row is near the end of the file. */
const CONFIRM_TAIL_BYTES = 1024 * 1024;

/** Reads of the transcript before giving up on the row: it is usually written before `result`. */
const CONFIRM_DELAYS_MS = [0, 150, 500] as const;

export interface RemoteTurnTrackerOptions {
  /** Emit one `remote_turn` event. */
  emit: (event: Extract<SdkEvent, { kind: "remote_turn" }>) => void;
  /** The session's transcript file right now, or null when it is not known yet. */
  transcriptPath: () => string | null;
  now?: () => number;
  /** Waits between confirming reads; tests shorten them. */
  confirmDelaysMs?: readonly number[];
}

/** A bounded set that forgets its oldest member first. */
class RecentIds {
  private readonly ids = new Set<string>();
  constructor(private readonly limit: number) {}
  add(id: string): void {
    this.ids.delete(id);
    this.ids.add(id);
    if (this.ids.size > this.limit) this.ids.delete(this.ids.values().next().value!);
  }
  has(id: string): boolean { return this.ids.has(id); }
}

/** What the confirming read found for a remote command's row. */
interface RowConfirmation {
  /** The row was found and was typed by a person on another device. */
  remote: boolean;
  text: string | null;
  clientPlatform: string | null;
}

/**
 * The transcript row Claude Code wrote for one command, read back from the end of the file.
 * Null when the row is not there (yet), or the file cannot be read.
 */
export function readCommandRow(path: string, commandUuid: string): RowConfirmation | null {
  let lines: string[];
  try {
    lines = readTailLines(path, CONFIRM_TAIL_BYTES);
  } catch {
    return null;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes(commandUuid)) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (record.turnAttributionKey !== commandUuid && record.uuid !== commandUuid) continue;
    if (record.type !== "user" && record.type !== "attachment") continue;
    const message = toMessage(record);
    if (message?.origin !== "remote") return { remote: false, text: null, clientPlatform: null };
    return { remote: true, text: message.text || null, clientPlatform: message.clientPlatform ?? null };
  }
  return null;
}

export class RemoteTurnTracker {
  private readonly sent = new RecentIds(SENT_IDS_KEPT);
  private turn: SdkRemoteTurn | null = null;
  /**
   * Turns that ended and are waiting on their row, oldest first. `reset()` emits their endings at
   * once, so a session that stops mid-read never loses one.
   */
  private readonly confirming = new Map<string, SdkRemoteTurn>();
  /** Endings leave in the order their turns started, whichever row read finishes first. */
  private settled: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly delays: readonly number[];

  constructor(private readonly options: RemoteTurnTrackerOptions) {
    this.now = options.now ?? Date.now;
    this.delays = options.confirmDelaysMs ?? CONFIRM_DELAYS_MS;
  }

  /** The remote turn running now, or null. Its `text` is the hook's, null until the hook fires. */
  get current(): SdkRemoteTurn | null {
    return this.turn ? { ...this.turn } : null;
  }

  /** Remember a user frame Mission Control wrote, so its own lifecycle frames are never remote. */
  noteSent(uuid: string): void {
    this.sent.add(uuid);
  }

  /**
   * Read one `command_lifecycle` frame. Returns true when it started a remote turn, which the
   * driver marks as a running turn exactly as it would a turn it sent itself.
   */
  observe(message: ClaudeSdkMessage): boolean {
    const commandUuid = typeof message.command_uuid === "string" ? message.command_uuid : null;
    if (!commandUuid || this.sent.has(commandUuid)) return false;
    // `queued` says nothing yet, and `completed` follows the turn's `result`, which ended it.
    if (message.state !== "started" || this.turn?.commandUuid === commandUuid) return false;
    // A second phone message the CLI starts before the first one's turn ended: the first is
    // over as far as gating goes, and the newer one is the turn now running.
    if (this.turn) this.end();
    this.turn = { commandUuid, promptId: null, text: null, clientPlatform: null, startedAt: this.now() };
    this.options.emit({ kind: "remote_turn", ...this.turn });
    return true;
  }

  /**
   * The SDK `UserPromptSubmit` hook callback. It fires for every prompt, Mission Control's own
   * included, so it pairs only with a remote turn that has started and has no text yet.
   */
  promptSubmitted(input: Record<string, unknown>): void {
    const turn = this.turn;
    if (!turn || turn.text !== null || turn.promptId !== null) return;
    const text = typeof input.prompt === "string" && input.prompt.trim() ? input.prompt : null;
    const promptId = typeof input.prompt_id === "string" && input.prompt_id ? input.prompt_id : null;
    if (text === null && promptId === null) return;
    this.turn = { ...turn, text, promptId };
    this.options.emit({ kind: "remote_turn", ...this.turn });
  }

  /**
   * The turn's `result`: end the current remote turn, and confirm it from its transcript row.
   * The ending is emitted whatever the read finds, so nothing waits on a row that never comes.
   */
  end(): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.confirming.set(turn.commandUuid, turn);
    const row = this.readRow(turn);
    // One ending that fails to emit must not hold back the ones after it.
    this.settled = this.settled.then(async () => this.settle(turn, await row)).catch((error: unknown) => {
      console.warn(`[claude-sdk] remote command ${turn.commandUuid}: its ending was not emitted: ${String(error)}`);
    });
  }

  /**
   * The query or the session is going away: end the current remote turn now, unconfirmed, so the
   * ending is emitted before the driver's last event.
   */
  reset(): void {
    // Turns still waiting on their row end first, unconfirmed with the hook's text: they started
    // before the running one, and nothing will be read for them after this.
    const waiting = [...this.confirming.values()];
    this.confirming.clear();
    const turn = this.turn;
    this.turn = null;
    for (const ended of turn ? [...waiting, turn] : waiting) {
      this.options.emit({ kind: "remote_turn", ...ended, endedAt: this.now() });
    }
  }

  /** The turn's row, read a few times while Claude Code writes it. Null when it never appears. */
  private async readRow(turn: SdkRemoteTurn): Promise<RowConfirmation | null> {
    try {
      for (const delay of this.delays) {
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        if (!this.confirming.has(turn.commandUuid)) return null;
        const path = this.options.transcriptPath();
        const row = path ? readCommandRow(path, turn.commandUuid) : null;
        if (row) return row;
      }
    } catch {
      // Unreadable: the ending carries the hook's text.
    }
    return null;
  }

  /** Emit one confirmed ending, unless `reset()` already ended the turn. */
  private settle(turn: SdkRemoteTurn, row: RowConfirmation | null): void {
    if (!this.confirming.delete(turn.commandUuid)) return;
    // The row's own words win for the transcript and Goal; a row that says the host typed it
    // was never a phone prompt, so it carries no text to capture. No row: the hook's text.
    const ended = row
      ? { ...turn, text: row.remote ? row.text ?? turn.text : null, clientPlatform: row.clientPlatform }
      : turn;
    if (row?.remote && row.text !== null && turn.text !== null && row.text.trim() !== turn.text.trim()) {
      console.warn(`[claude-sdk] remote command ${turn.commandUuid}: the transcript's text differs from the prompt hook's; the transcript's is kept`);
    }
    this.options.emit({ kind: "remote_turn", ...ended, endedAt: this.now() });
  }
}
