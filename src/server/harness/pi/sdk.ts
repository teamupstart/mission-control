import { operatorInputGuidance } from "../../ask-channel-prompt.ts";
import { injectionFingerprint } from "../../injections.ts";
import { startPi } from "./sdk-startup.ts";
import { withWorkUnit } from "../../agent-work-unit.ts";
import type { PiUIBridge } from "./sdk-ui.ts";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { SdkSendDisposition, ThinkingLevel } from "@shared/types.ts";
import { EventStream } from "../../sdk/event-stream.ts";
import { transcriptSnapshot } from "../../transcript-boundary.ts";
import { providerOverflowFigures, turnOverflowMessage } from "@shared/context-fit.ts";
import type {
  SdkEvent,
  SessionRequestAnswer,
  SdkLaunchOptions,
  LaunchedSdkSession,
  SdkSessionHandle,
  SdkSpec,
  SdkTurn,
  SdkUsage,
} from "../types.ts";
import { defaultPiSdkDeps } from "./sdk-deps.ts";
import { PiSdkError, classifyPiFailure, piTurnFailure, redact } from "./sdk-errors.ts";
import type {
  PiAssistantSummary,
  PiImage,
  PiModelRef,
  PiRuntime,
  PiSdk,
  PiSdkDeps,
  PiSession,
  PiSessionEvent,
  PiStreamingBehavior,
  PiThinkingLevel,
} from "./sdk-types.ts";

// Pi, driven MANAGED - `@earendil-works/pi-coding-agent`'s own session runtime behind
// `SdkSpec`. The third driver, and the first one with no subprocess at all.
//
// ## What this module is allowed to know
//
// The Pi vocabulary stops at `sdk-types.ts`. Everything above speaks `SdkEvent`, and the
// READ path is untouched: Pi's `SessionManager` writes the same
// `~/.pi/agent/sessions/--<cwd>--/<ts>_<uuid>.jsonl` a pane-backed session writes, so
// `piTranscript.locate`, `piMessages` and `piPassiveRead` go on working with no arm of
// their own - and `pi --session <id>` reopens the very conversation this driver created,
// which is what makes "continue in terminal" a handoff rather than a fork.
//
// Mission MCP, managed multi-repository write grants, permission modes, and terminal
// presentation remain outside this adapter. Pi owns provider credentials and project trust.

/** What a card shows while Pi is between an LLM response and its next request. */
const ACTIVITY_RESPONDING = "responding";

/** Bytes of a tool argument that reach a card's activity line. */
const ACTIVITY_ARG_CAP = 80;

/** Image extensions Pi's providers accept, mapped to what a provider is told they are. */
const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * Split a Mission Control model id into the pair Pi's `ModelRuntime` asks for.
 *
 * EXACTLY ONCE, at the FIRST `/`, and the original string is never rewritten: Pi's catalog
 * emits ids whose model half contains slashes of its own (`openrouter/anthropic/claude…`),
 * so splitting on the last separator - or on every one - renames the model. Mission Control
 * stores, dispatches, and displays `amazon-bedrock/deepseek.v3.2` verbatim; this pair
 * exists only for the duration of one catalog lookup.
 *
 * Null for an id with no provider half at all, which Pi cannot resolve: its own catalog
 * always qualifies, so a bare id is a stored value from somewhere else and must fail
 * rather than be guessed at.
 */
export function splitPiModelId(id: string): PiModelRef | null {
  const at = id.indexOf("/");
  if (at <= 0 || at === id.length - 1) return null;
  return { provider: id.slice(0, at), id: id.slice(at + 1) };
}

/**
 * The app's effort level in Pi's vocabulary.
 *
 * `THINKING_LEVELS` is a strict subset of Pi's seven, so this is a widening rather than a
 * translation - and null stays null, meaning "let Pi's own configured default stand".
 * `off` and `minimal` can only ever arrive FROM Pi; nothing here can request them.
 */
export function piThinkingLevel(effort: ThinkingLevel | null): PiThinkingLevel | null {
  return effort;
}

/** A short, bounded description of what Pi is doing right now. */
export function toolActivity(toolName: string, command: string | null): string {
  if (!command) return toolName;
  const clipped = command.replace(/\s+/g, " ").trim();
  const shown =
    clipped.length > ACTIVITY_ARG_CAP ? `${clipped.slice(0, ACTIVITY_ARG_CAP - 1)}…` : clipped;
  return shown ? `${toolName}: ${shown}` : toolName;
}

/** The operator's line for queued messages an interrupt cleared out of Pi before Pi read them. */
function droppedMessagesNote(texts: readonly string[]): string {
  const shown = texts.slice(0, 3).map((text) => `"${text.replace(/\s+/g, " ").trim().slice(0, 80)}"`);
  const more = texts.length > shown.length ? ` and ${texts.length - shown.length} more` : "";
  const what = texts.length === 1 ? "A queued message was" : `${texts.length} queued messages were`;
  return `Interrupted: ${what} not delivered. Send again: ${shown.join(", ")}${more}`;
}

/** Per-turn usage from the assistant message that ended it, or null when Pi reported none. */
export function usageFrom(assistant: PiAssistantSummary | null): SdkUsage | null {
  if (!assistant?.usage) return null;
  const usage = assistant.usage;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.reasoning !== null ? { reasoningOutput: usage.reasoning } : {}),
    modelId: assistant.modelId,
    costUsd: usage.costUsd,
    // No `turnId` and no `models`, which is what keeps this OUT of the spend ledger - and
    // that is now load-bearing rather than merely conservative. `HARNESSES.pi.usage` reads
    // Pi's own session JSONL and writes the ledger from it, and it reads the SAME file this
    // driver reports as `transcriptPath`, so a driver that also wrote would bill every
    // managed turn twice. This is Codex's arrangement exactly: one writer per harness, and
    // for Pi it is the file reader.
    //
    // The identity is missing anyway. `SdkUsage` takes `turnId` and `models` together or not
    // at all, and Pi mints no turn identity that survives a restart - its session entries are
    // renumbered per file, so a resumed conversation would re-record turns already paid for.
    //
    // The flat view still reaches the card's chip, which is what a pane-backed Pi session
    // shows too.
  };
}

/** Read one upload into the base64 Pi wants, or refuse it by name rather than silently. */
async function encodeImage(path: string, mediaType: string | null): Promise<PiImage> {
  const type = mediaType ?? IMAGE_MEDIA_TYPES[extname(path).toLowerCase()] ?? null;
  if (!type) throw new Error(`Pi cannot tell what kind of image ${path} is`);
  return { data: (await readFile(path)).toString("base64"), mimeType: type };
}

/**
 * One managed Pi session: one `AgentSessionRuntime`, one conversation at a time.
 *
 * Everything the supervisor can do to it is a method here; everything it learns arrives on
 * `events`. The conversation underneath is REPLACEABLE - `clearContext` swaps it - so
 * nothing in this class holds an `AgentSession`: it reaches `runtime.session` each time,
 * and re-subscribes through `onSessionReplaced`.
 */
class PiSdkSession implements SdkSessionHandle {
  acceptedPromptFingerprint: string | null = null;
  private unsubscribe: () => void = () => {};
  private session: PiSession;
  private stopped = false;
  private stopping?: Promise<void>;
  runtimeClosed?: Promise<void>;
  /** Set while `clearContext` is in flight, so the rebind knows the binding is a clear. */
  private clearing = false;
  /** The last `state` we published, so a stream of deltas does not become a stream of events. */
  private published: { state: "working" | "idle"; activity: string | null } | null = null;
  /** The newest finished assistant message, which is where a turn's usage and error live. */
  private lastAssistant: PiAssistantSummary | null = null;
  /** What Pi is doing, rebuilt as tools start and finish. */
  private activity: string | null = null;
  /** `agent_settled` count, so a delivery can tell whether ITS run produced a completion. */
  private settled = 0;
  private turnActive = false;
  /**
   * The sessions an `interrupt()` is aborting, so only THEIR settle is deferred to the interrupt
   * that owns each. A clear mid-abort lets a second interrupt abort the replacement while the
   * first is still waiting, so this cannot be one slot: the first's exit would release the second's.
   */
  private readonly abortingSessions = new Set<PiSession>();
  /** Aborting sessions Pi settled meanwhile, so completing their turn is that interrupt's to do. */
  private readonly settledWhileAborting = new Set<PiSession>();
  /** The interrupt in progress on `session`; a second one on it waits rather than racing its queue clear. */
  private interrupting: { session: PiSession; promise: Promise<void> } | null = null;
  private activeUserMessageSeen = false;
  private activeTurnLifecycle: ((delivered: boolean) => void) | null = null;
  private readonly steeredQueue: Array<{
    fingerprint: string | null;
    /** What the sender typed, so an interrupt can tell an operator what it dropped. */
    text: string;
    /** Carries a turn lifecycle: a workflow packet, whose loss the workflow already records. */
    workflow: boolean;
    onAccepted: () => void;
    onFinished: (delivered: boolean) => void;
    decrementCount: () => void;
  }> = [];
  private readonly consumedSteered: Array<{
    onFinished: (delivered: boolean) => void;
  }> = [];
  /**
   * Per-session ledger behind `beforeStart`: how many earlier turns carried the same text, and
   * where the transcript stood at the first one. It mirrors `dispatchedBySession` in
   * `../gemini/sdk.ts`, which fills the same fields for the Gemini driver with its own cap (512)
   * and queue pinning. Keep the two in step, and the manager's reading of them in
   * `workflows/manager.ts`, until one shared module replaces both.
   */
  private static readonly MAX_DISPATCHED_FINGERPRINTS_PER_SESSION = 256;
  private readonly dispatchedBySession = new Map<
    string,
    Map<string, { count: number; firstOffset: number | null; firstFileId: string | null }>
  >();
  private readonly prTools = new Set<string>();
  private modelId: string | null;

  constructor(
    private readonly runtime: PiRuntime,
    private readonly out: EventStream,
    private readonly ui: PiUIBridge,
    private readonly repositories: readonly string[],
    private config: { model: string | null; effort: ThinkingLevel | null },
  ) {
    this.session = runtime.session;
    this.modelId = this.session.modelId;
    this.ui.onDiagnostic((message) => this.note(message));
  }

  get events(): AsyncIterable<SdkEvent> {
    return this.out;
  }

  get recoveryProcessId(): number {
    return process.pid;
  }

  // ---- wiring, called only by `launch` -------------------------------------------------

  /**
   * Subscribe, and stay subscribed across the replacements a clear performs.
   *
   * Called BEFORE turn one is delivered, so no event of the session's first turn can be
   * emitted into a stream nobody is reading yet.
   */
  attach(): void {
    this.unsubscribe = this.session.subscribe((event) => this.onEvent(event));
    this.runtime.onSessionReplaced(async (session) => {
      const previousSessionId = this.session.sessionId;
      this.finishActiveLifecycles(true);
      this.dispatchedBySession.delete(previousSessionId);
      this.ui.invalidate();
      this.ui.resume();
      this.unsubscribe();
      this.session = session;
      this.modelId = session.modelId;
      this.unsubscribe = session.subscribe((event) => this.onEvent(event));
      this.turnActive = false;
      this.prTools.clear();
      this.lastAssistant = null;
      this.activity = null;
      this.published = null;
      this.bind(this.clearing);
      this.clearing = false;
      await session.bindExtensions(this.ui.context());
    });
  }

  /** Tell the daemon which Pi conversation this card is, and where its transcript is. */
  bind(cleared = false): void {
    this.out.emit({
      kind: "bound",
      agentSessionId: this.session.sessionId,
      // Reported rather than derived: Pi hands back the exact file it is about to write, so
      // `piTranscript` reads an embedded session's turns with no directory search at all.
      transcriptPath: this.session.sessionFile,
      modelId: this.modelId,
      // No subprocess exists. Pi's SDK runs inside the daemon, which is the one structural
      // difference from the other two drivers and the reason this is null rather than a pid
      // nobody could look up.
      pid: null,
      ...(cleared ? { cleared: true as const } : {}),
    });
    this.publish(this.session.idle ? "idle" : "working");
  }

  /** Turn one, awaited to its acceptance boundary so a refused intent fails the launch. */
  async seed(prompt: string): Promise<void> {
    this.requireLive();
    await this.deliver({ text: prompt }, "steer");
    this.acceptedPromptFingerprint = injectionFingerprint(prompt);
  }

  // ---- delivery ------------------------------------------------------------------------

  /**
   * Deliver a turn, and say what Pi did with it.
   *
   * `steered` rather than `queued` when a turn is already running, because that is what Pi
   * does with the message: a steer joins the ACTIVE agent run and produces no second
   * completion, so calling it a queue would leave the supervisor holding a reservation for
   * an `agent_settled` that never comes. The same is true of Pi's `followUp`, which is why
   * this driver does not use it - both join one run, and steering is the one an operator
   * pressing Send on a busy session means.
   */
  async send(turn: SdkTurn, assertCanSubmit?: () => void): Promise<SdkSendDisposition> {
    this.requireLive();
    return (await this.deliver(turn, "steer", assertCanSubmit)) === "steered" ? "steered" : "started";
  }

  /**
   * Start a turn only while Pi is positively idle - and deliver NOTHING otherwise.
   *
   * The behaviour is deliberately withheld rather than sent, which is the whole difference
   * from `send`. Pi reads `streamingBehavior` only when it is already streaming, so omitting
   * it makes Pi REFUSE a message that arrives into a running turn instead of queueing it -
   * and refusing is the only safe answer here: this path backs Mission Control's editable
   * outbox, which keeps the row and retries on the next confirmed idle. A driver that
   * steered the message and then reported "not delivered" would have the agent read it
   * twice.
   *
   * The pre-check is an optimization; the refusal is the guarantee.
   */
  async sendIfIdle(turn: SdkTurn, assertCanSubmit?: () => void): Promise<"started" | null> {
    this.requireLive();
    if (!this.session.idle || this.ui.waiting || this.clearing) return null;
    return (await this.deliver(turn, null, assertCanSubmit)) === "refused-busy" ? null : "started";
  }

  /**
   * Hand text to Pi and resolve when Pi has ACCEPTED it - not when the turn ends.
   *
   * `prompt()` resolves only when the whole turn has finished, which is far too late for a
   * caller that has to know whether the harness took the message; Pi's `preflightResult`
   * is the exact moment it did, and a preflight refusal is followed by the rejection
   * itself. That is the ack `injectPrompt` never had: no settle window, no placeholder to
   * read back, and a rejection that is positive evidence nothing landed.
   *
   * Returns whether the message STEERED a running turn, read inside the preflight callback.
   * Pi has already queued the steer by the time it fires and has not yet started the run in
   * the idle case, so the session's own streaming flag distinguishes them exactly - a check
   * before the call could be overtaken by a turn starting in between.
   */
  private async deliver(
    turn: SdkTurn,
    whenBusy: PiStreamingBehavior | null,
    assertCanSubmit?: () => void,
  ): Promise<"started" | "steered" | "refused-busy"> {
    const images = turn.images?.length
      ? await Promise.all(turn.images.map((image) => encodeImage(image.path, image.mediaType)))
      : undefined;
    // Pi reads idle once it has settled, before `abort()` returns. A turn started in that window
    // would have its queued steers cleared and its state completed by the interrupt, so it waits.
    // Checked AFTER the encode, which yields long enough for an interrupt to start, and nothing
    // awaits between here and the prompt call below.
    if (this.interrupting?.session === this.session) await this.interrupting.promise;
    // A stop during the encode or the interrupt wait leaves nothing to hand the text to.
    this.requireLive();
    const session = this.session;
    const sessionId = session.sessionId;
    const sessionFile = session.sessionFile;
    const fingerprint = turn.text ? injectionFingerprint(turn.text) : null;
    const sessionCounts = this.dispatchedBySession.get(sessionId)
      ?? new Map<string, { count: number; firstOffset: number | null; firstFileId: string | null }>();
    if (!this.dispatchedBySession.has(sessionId)) this.dispatchedBySession.set(sessionId, sessionCounts);
    const existing = fingerprint ? sessionCounts.get(fingerprint) : undefined;
    let priorSameFingerprint = 0;
    let priorStartOffset: number | null = null;
    let priorStartFileId: string | null = null;
    if (fingerprint) {
      if (existing) {
        priorSameFingerprint = existing.count;
        priorStartOffset = existing.firstOffset;
        priorStartFileId = existing.firstFileId;
      } else if (sessionFile) {
        const snap = transcriptSnapshot(sessionFile);
        priorStartOffset = snap ? snap.size : (existsSync(sessionFile) ? null : 0);
        priorStartFileId = snap?.fileId ?? null;
      }
    }
    let counted = false;
    // The entry THIS dispatch counted: eviction can drop it and a later send of the same text
    // can start a fresh one, which this dispatch's rollback must not touch.
    let countedEntry: { count: number; firstOffset: number | null; firstFileId: string | null } | null = null;
    const decrementCount = (): void => {
      if (!counted || !fingerprint) return;
      counted = false;
      const entry = sessionCounts.get(fingerprint);
      if (!entry || entry !== countedEntry) return;
      if (entry.count > 1) entry.count -= 1;
      else sessionCounts.delete(fingerprint);
    };
    if (fingerprint) {
      if (existing) {
        existing.count += 1;
        sessionCounts.delete(fingerprint);
        sessionCounts.set(fingerprint, existing);
        countedEntry = existing;
      } else {
        countedEntry = { count: 1, firstOffset: priorStartOffset, firstFileId: priorStartFileId };
        sessionCounts.set(fingerprint, countedEntry);
      }
      if (sessionCounts.size > PiSdkSession.MAX_DISPATCHED_FINGERPRINTS_PER_SESSION) {
        const pinned = new Set<string>([fingerprint]);
        for (const queuedSteer of this.steeredQueue) {
          if (queuedSteer.fingerprint) pinned.add(queuedSteer.fingerprint);
        }
        for (const key of sessionCounts.keys()) {
          if (sessionCounts.size <= PiSdkSession.MAX_DISPATCHED_FINGERPRINTS_PER_SESSION) break;
          if (pinned.has(key)) continue;
          sessionCounts.delete(key);
        }
      }
      counted = true;
    }
    const lifecycle = turn.turnLifecycle;
    let lifecycleAccepted = false;
    let lifecycleFinished = false;
    const notifyAccepted = (): void => {
      if (lifecycleAccepted || lifecycleFinished) return;
      lifecycleAccepted = true;
      if (lifecycle?.onSettled) {
        this.invokeTurnLifecycle("accepted", sessionId, () => lifecycle.onSettled?.("accepted", true));
      }
    };
    const notifyFinished = (delivered: boolean): void => {
      if (lifecycleFinished) return;
      lifecycleFinished = true;
      if (lifecycle?.onSettled) {
        this.invokeTurnLifecycle("finished", sessionId, () => lifecycle.onSettled?.("finished", delivered));
      }
    };
    if (lifecycle?.beforeStart) {
      this.invokeTurnLifecycle("beforeStart", sessionId, () =>
        lifecycle.beforeStart?.({ priorSameFingerprint, priorStartOffset, priorStartFileId }),
      );
    }
    const before = this.settled;
    let steered = false;
    let accepted = false;
    let refusedBusy = false;
    assertCanSubmit?.();
    await new Promise<void>((resolve, reject) => {
      const running = session
        .prompt(turn.text, {
          // Sent unconditionally on the `send` path, and harmless when Pi is idle: Pi reads
          // it only inside its own streaming branch, so passing it removes the window where a
          // turn starts between our reading of `idle` and Pi's own - which Pi answers by
          // throwing. Withheld on the `sendIfIdle` path, where that throw is the point.
          ...(whenBusy ? { streamingBehavior: whenBusy } : {}),
          ...(images ? { images } : {}),
          preflightResult: (ok, outcome) => {
            if (!ok) return;
            accepted = true;
            // Pi's own word wins: it marks the run active BEFORE it reports `started`, so
            // `streaming` is already true for an idle start. `handled` and an absent outcome
            // keep reading `streaming`, which is right for both (nothing started either way).
            steered = outcome === "started" ? false : outcome === "queued" ? true : session.streaming;
            if (this.session !== session) {
              // A clear replaced this conversation while the prompt was still preparing, so the
              // replacement's turn state is not this send's to change. A steer returns early
              // below, so it is finished here; the `.then` finishes anything else.
              if (steered) notifyFinished(true);
              resolve();
              return;
            }
            if (outcome === "handled") {
              // An input hook or extension command took it: it is not a transcript turn and no
              // user record will arrive for it, so it must neither count nor wait to be accepted.
              decrementCount();
              notifyFinished(false);
            }
            if (!steered) {
              this.turnActive = true;
              this.activeUserMessageSeen = false;
              this.activeTurnLifecycle = notifyFinished;
              this.activity = null;
              this.publish("working");
              notifyAccepted();
            } else if (outcome !== "handled") {
              this.steeredQueue.push({
                fingerprint,
                text: turn.text,
                workflow: Boolean(lifecycle),
                onAccepted: notifyAccepted,
                onFinished: notifyFinished,
                decrementCount,
              });
            }
            resolve();
          },
        })
        .then(
          () => {
            if (steered) return;
            // A prompt that was accepted and STARTED a run has, by the time it resolves,
            // already emitted its `agent_settled`. One that has not is a turn that ran
            // nothing - Pi dispatches a registered extension command and returns - and the
            // supervisor is holding a completion reservation for it. Retire that here rather
            // than leaving the card working for ever over a command that already finished.
            //
            // `this.session === session` because a clear can land MID-TURN: it aborts this
            // run and rebinds onto a replacement, and this continuation may only be reached
            // afterwards. `this.settled` is still what it was, so without the identity check
            // an abandoned turn would retire a reservation the REPLACEMENT never made and
            // publish idle over a conversation that never ran it.
            if (this.session !== session) {
              notifyFinished(true);
              return;
            }
            if (accepted && this.settled === before) this.completeTurn();
            else notifyFinished(true);
          },
          (err) => {
            if (!accepted) {
              decrementCount();
              notifyFinished(false);
              // A preflight refusal while Pi is STREAMING is the withheld-behaviour refusal
              // above and nothing else: Pi's credential and model checks live in the branch
              // it takes when idle, so a busy session has only one way to say no. Reported as
              // "not delivered" rather than as an error, because that is what it is - and it
              // is what leaves the outbox row intact for the next confirmed idle.
              if (whenBusy === null && session.streaming) {
                refusedBusy = true;
                resolve();
                return;
              }
              reject(classifyPiFailure(err, this.providerOfRecord()));
              return;
            }
            if (steered) return;
            // Accepted and then failed: the turn is Pi's now, and its own `agent_settled`
            // has already retired the reservation. Surface it where an operator can see it -
            // unless a clear has since replaced the conversation, in which case this is the
            // abort that clear performed and the note belongs to nobody.
            if (this.session !== session) {
              notifyFinished(true);
              return;
            }
            if (this.turnActive && this.settled === before) this.completeTurn();
            else notifyFinished(true);
            this.note(piTurnFailure(err, this.providerOfRecord()));
          },
        );
      void running;
    });
    if (refusedBusy) return "refused-busy";
    return steered ? "steered" : "started";
  }

  // ---- controls ------------------------------------------------------------------------

  async interrupt(): Promise<void> {
    // Nothing running is not a failure: Escape into an idle pane is a no-op too, and a
    // caller interrupting a session that just finished must not see an error for being late.
    if (this.stopped) return;
    // The session reads idle as soon as Pi starts aborting, so a second interrupt would skip the
    // abort and complete the turn before the first has cleared Pi's queue. It waits instead.
    const inFlight = this.interrupting;
    if (inFlight && inFlight.session === this.session) return inFlight.promise;
    const entry = { session: this.session, promise: this.abortRun() };
    this.interrupting = entry;
    try {
      await entry.promise;
    } finally {
      if (this.interrupting === entry) this.interrupting = null;
    }
  }

  private async abortRun(): Promise<void> {
    // Cancellation resumes extension code. Refuse chained questions until abort has
    // drained the accepted turn, or that continuation can block abort on a fresh ask.
    this.ui.suspend();
    // Held across the abort: a clear can replace `this.session` while it is awaited, and the
    // replacement's turn and steers are not this interrupt's to settle or drop.
    const aborted = this.session;
    this.abortingSessions.add(aborted);
    try {
      if (!aborted.idle) {
        await aborted.abort();
        // Abort ends the run but Pi KEEPS its queued steers and follow-ups and drains them at
        // the start of the next run. Drop them, or a packet reported below as never delivered
        // would still land later with no attribution.
        aborted.clearQueue();
      }
      // A clear that replaced the session already settled the aborted one's lifecycles.
      if (this.session === aborted) {
        // Pi's `clearQueue` drops operator messages too, not only workflow packets, and an
        // operator send carries no lifecycle to say it never arrived. Say what was lost.
        const lost = this.steeredQueue.filter((entry) => !entry.workflow).map((entry) => entry.text);
        this.completeTurn(true);
        if (lost.length > 0) this.note(droppedMessagesNote(lost));
      }
    } finally {
      this.abortingSessions.delete(aborted);
      // `abort()` threw after Pi had settled: no later event will complete the turn.
      if (this.settledWhileAborting.delete(aborted) && this.session === aborted) this.completeTurn(true);
      this.ui.resume();
    }
  }

  /**
   * Pi has no permission modes at all (`permissionModes: null`), so there is nothing to
   * change and nothing to lie about. Null is the answer, not a stub.
   */
  setPermissionMode: null = null;

  setEffort = async (effort: ThinkingLevel): Promise<void> => {
    this.requireLive();
    this.session.setThinkingLevel(effort);
    this.config = { ...this.config, effort };
  };

  setModel = async (model: string): Promise<void> => {
    this.requireLive();
    const ref = splitPiModelId(model);
    if (!ref) throw new PiSdkError("model-unavailable", `"${model}" is not a Pi model id`);
    await this.session.setModel(ref);
    this.config = { ...this.config, model };
    this.modelId = this.session.modelId ?? model;
  };

  /**
   * Clear the conversation: a NEW Pi session in the same checkout, on the same card.
   *
   * The consequence is the one `/new` already has in a pane - Pi mints a new session id and
   * a new JSONL file - and it reaches the dashboard through the same door: `bound` re-fires
   * with `cleared`, and the registry's rebind moves the note, queue, goal and work episode
   * onto the new key. Pi aborts the running turn itself as part of the replacement, which
   * is what a `/clear` on a pane costs too.
   */
  clearContext = async (): Promise<void> => {
    this.requireLive();
    this.ui.suspend();
    this.clearing = true;
    try {
      await this.runtime.newSession();
    } catch (err) {
      throw classifyPiFailure(err, this.providerOfRecord());
    } finally {
      // Cleared here as well as in the rebind, so a replacement that never arrived cannot
      // leave the NEXT ordinary binding claiming to be a clear - which would have the
      // registry move the note, queue and work episode off a conversation nobody replaced.
      this.clearing = false;
      this.ui.resume();
    }
  };

  async answer(id: string, answer: SessionRequestAnswer): Promise<void> {
    this.ui.answer(id, answer);
  }

  stop(): Promise<void> {
    return this.stopping ??= this.disposeRuntime().catch(error => {
      this.stopping = undefined;
      throw error;
    });
  }

  private async disposeRuntime(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      this.ui.close();
      this.unsubscribe();
    }
    try {
      // Aborted BEFORE disposal, because `dispose` does not: it emits Pi's shutdown event
      // and drops the session, leaving a turn that is still streaming to spend tokens
      // against a conversation nobody is looking at any more.
      await this.session.abort();
    } catch (err) {
      // Through the classifier like every other failure here. `redact` claims there is no
      // path that formats a provider failure without going through it, and an abort that
      // triggers one last request can fail with the same credential-bearing message a turn
      // would - which would then be written to the daemon's log in the clear.
      console.warn(
        `[sdk] pi could not abort before shutdown: ` +
          classifyPiFailure(err, this.providerOfRecord()).message,
      );
    }
    this.finishActiveLifecycles(true);
    try {
      await this.runtime.dispose();
      this.runtimeClosed = Promise.resolve();
    } catch (err) {
      throw classifyPiFailure(err, this.providerOfRecord());
    }
    this.out.emit({ kind: "exited", reason: "the session was stopped", resumable: true });
    this.out.end();
  }

  // ---- event normalization -------------------------------------------------------------

  private onEvent(event: PiSessionEvent): void {
    switch (event.type) {
      case "agent_start":
        this.turnActive = true;
        this.activity = null;
        this.publish("working");
        return;
      case "turn_start":
        this.activity = null;
        this.publish("working");
        return;
      case "message_start":
        this.activity = ACTIVITY_RESPONDING;
        this.publish("working");
        return;
      case "message_end":
        // The FINAL of a stream whose deltas this driver never republished: Pi emits a
        // `message_update` per token, and one `state` event each would be a firehose that
        // says nothing a card can show. The final is where the turn's usage, its model and
        // its provider error actually live.
        if (event.assistant) this.lastAssistant = event.assistant;
        if (event.user) {
          if (!this.activeUserMessageSeen) {
            this.activeUserMessageSeen = true;
          } else {
            const next = this.steeredQueue.shift();
            if (next) {
              this.consumedSteered.push(next);
              // Pi calls `sessionManager.appendMessage` synchronously right after notifying
              // subscribers of `message_end`, so a microtask observes the flushed user record.
              queueMicrotask(() => {
                if (!this.stopped) next.onAccepted();
              });
            }
          }
        }
        return;
      case "turn_end":
        this.activity = null;
        this.publish("working");
        return;
      case "tool_execution_start":
        if (event.toolName === "bash" && event.opensPullRequest && this.prTools.size < 128) this.prTools.add(event.toolCallId);
        this.activity = toolActivity(event.toolName, event.command);
        this.publish("working");
        return;
      case "tool_execution_update":
        this.publish("working");
        return;
      case "tool_execution_end": {
        const attempted = this.prTools.delete(event.toolCallId);
        if (attempted && event.toolName === "bash" && !event.isError) {
          const urls = (event.prUrls ?? []).filter((url) => this.repositories.some((repo) =>
            url.toLowerCase().startsWith(`https://github.com/${repo}/pull/`)));
          if (urls.length) this.out.emit({ kind: "pr_created", urls });
        }
        this.activity = null;
        this.publish("working");
        return;
      }
      case "compaction_start":
        this.activity = `compacting context (${event.reason})`;
        this.publish("working");
        return;
      case "compaction_end":
        this.activity = null;
        if (event.errorMessage) this.note(`compaction failed: ${event.errorMessage}`);
        else this.publish("working");
        return;
      case "auto_retry_start":
        this.activity = `retrying (attempt ${event.attempt} of ${event.maxAttempts}): ${event.errorMessage}`;
        this.publish("working");
        return;
      case "auto_retry_end":
        this.activity = null;
        this.publish("working");
        return;
      case "agent_end":
        // A run that will retry is still the SAME turn. Only `agent_settled` ends one, which
        // is why the completion below hangs off that event and not this one - counting
        // `agent_end` would report a finished turn every time a provider hiccuped.
        if (!event.willRetry) this.activity = null;
        this.publish("working");
        return;
      case "agent_settled":
        this.settled += 1;
        // Pi emits this BEFORE `abort()` resolves, while it still holds the queued steers. An
        // interrupt completes the turn itself once it has cleared them, so the steers are not
        // reported undelivered while Pi could still deliver them.
        if (this.abortingSessions.has(this.session)) this.settledWhileAborting.add(this.session);
        else this.completeTurn(false);
        return;
      case "thinking_level_changed":
        // Read back off the transcript by `piPassiveRead`, which is the one reader of a
        // session's effort. Republishing it here would be a second source for one fact.
        return;
    }
  }

  private invokeTurnLifecycle(
    phase: "beforeStart" | "accepted" | "finished",
    sessionId: string,
    fn: () => void,
  ): void {
    try {
      fn();
    } catch (err) {
      console.error(
        `[pi-sdk] turn attribution callback failed (phase=${phase}, session=${sessionId}):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private finishActiveLifecycles(aborted: boolean): void {
    this.activeUserMessageSeen = false;
    const active = this.activeTurnLifecycle;
    this.activeTurnLifecycle = null;
    active?.(true);
    const consumed = this.consumedSteered.splice(0);
    for (const entry of consumed) entry.onFinished(true);
    const pendingSteered = this.steeredQueue.splice(0);
    for (const entry of pendingSteered) {
      if (aborted) {
        entry.decrementCount();
        entry.onFinished(false);
      } else {
        entry.onFinished(true);
      }
    }
  }

  /**
   * One turn is over: report its usage, then let the card go idle.
   *
   * Exactly one of these per accepted turn, and the ordering is load-bearing - the
   * supervisor retires its completion reservation on `turn_done` and defers the idle
   * transition while any remain, so an idle emitted first would show a parked card with
   * work still outstanding.
   */
  private completeTurn(aborted = false): void {
    if (!this.turnActive || this.stopped || this.clearing) return;
    this.turnActive = false;
    this.finishActiveLifecycles(aborted);
    this.prTools.clear();
    const failure = this.lastAssistant?.stopReason === "error" || !!this.lastAssistant?.errorMessage;
    if (this.lastAssistant?.modelId) this.modelId = this.lastAssistant.modelId;
    // A request too long for the model is explained on the card and in the inbox on every such
    // turn (`SdkTurnFailure`), in place of the provider's own words on the activity line.
    const overflow = this.lastAssistant?.contextOverflow
      ? {
        kind: "context_overflow" as const,
        message: turnOverflowMessage({ fit: null, figures: providerOverflowFigures(this.lastAssistant.errorMessage ?? ""), model: this.modelId }),
      }
      : null;
    // Any other error still ends the turn unsuccessfully: it shows nothing about the size.
    const failed = failure && !overflow ? piTurnFailure(this.lastAssistant?.errorMessage, this.providerOfRecord()) : null;
    this.out.emit({
      kind: "turn_done", usage: usageFrom(this.lastAssistant),
      ...(overflow ? { failure: overflow } : failed ? { failure: { kind: "failed" as const, message: failed } } : {}),
    });
    this.activity = failed;
    this.lastAssistant = null;
    this.publish("idle");
  }

  /** Publish a state only when it says something the last one did not. */
  private publish(state: "working" | "idle"): void {
    const next = { state, activity: this.activity };
    if (this.published && this.published.state === next.state && this.published.activity === next.activity) {
      return;
    }
    this.published = next;
    this.out.emit({ kind: "state", state, activity: this.activity });
  }

  /** Put an explanation on the card without pretending the session ended. */
  private note(message: string): void {
    this.activity = redact(message);
    this.publish(this.session.idle ? "idle" : "working");
  }


  /** The provider a diagnostic should name, from the id this session is actually running. */
  private providerOfRecord(): string | null {
    const id = this.modelId ?? this.config.model;
    return id ? (splitPiModelId(id)?.provider ?? null) : null;
  }

  private requireLive(): void {
    if (this.stopped) throw new Error("this Pi session's driver has stopped");
  }
}

/**
 * Pi's managed driver.
 *
 * `deps` is the vendor seam - a test hands in a scripted `PiSdk` and drives this exact
 * code with no Pi installed, no credential read and no model spent. Production takes the
 * default, which is the only module that imports the package.
 */
export function piSdkSpec(deps: PiSdkDeps = defaultPiSdkDeps): SdkSpec {
  return {
    runsInDaemon: true,
    answersRequests: true,
    confirmStartedTranscriptTurn: true,
    async launch(opts: SdkLaunchOptions): Promise<LaunchedSdkSession> {
      // REFUSED rather than dropped. Both are capabilities Pi does not have and nothing
      // declares it does (`mcp: null`, `multiRepoDispatch: null`), so arriving here means a
      // caller composed a launch this harness cannot honour - and a session that silently
      // ran without its MCP bundle, or without write access to half the repositories its
      // intent names, is exactly the card that looks dispatched and is running something
      // else.
      if (opts.mcp) {
        throw new PiSdkError(
          "provider-error",
          "Pi has no MCP client, so a managed Pi session cannot register Mission Control's MCP server",
        );
      }
      if (opts.extraDirs.length > 0) {
        throw new PiSdkError(
          "provider-error",
          "Pi has no measured multi-repository write grant, so a managed Pi session cannot take secondary worktrees",
        );
      }
      const sdk = await deps.load();
      const ref = opts.model ? splitPiModelId(opts.model) : null;
      if (opts.model && !ref) {
        throw new PiSdkError(
          "model-unavailable",
          `"${opts.model}" is not a provider-qualified Pi model id`,
        );
      }
      const sessionPath = opts.resume ? await resumeTarget(sdk, opts.cwd, opts.resume) : null;
      const repositories = await deps.repositories(opts.cwd);
      return startPi(async (out, ui, signal, own) => {
        const resolveTrust = async (): Promise<boolean> => {
          if (!sdk.hasTrustRequiringProjectResources(opts.cwd)) return true;
          const remembered = sdk.projectTrust(opts.cwd);
          if (remembered === true || remembered === false) return remembered;
          if (remembered !== null) throw new Error("Pi returned an invalid project trust decision");
          const choice = await ui.trust(opts.cwd);
          signal.throwIfAborted();
          if (choice === undefined) return false;
          const trusted = choice === "Trust project";
          sdk.setProjectTrust(opts.cwd, trusted);
          return trusted;
        };
        let runtime: PiRuntime;
        try {
          runtime = await sdk.createRuntime({
            cwd: opts.cwd,
            sessionPath,
            model: ref,
            thinkingLevel: piThinkingLevel(opts.effort),
            ...(opts.missionToolsRequired ? { missionToolsRequired: true } : {}),
            missionToolCaller: opts.missionToolCaller,
            projectTrust: resolveTrust,
            signal,
            appendSystemPrompt: [
              ...(opts.missionToolsRequired ? [operatorInputGuidance()] : []),
              ...(opts.standingInstructions ? [opts.standingInstructions] : []),
            ],
            // This session's skill folder (`sessionSkills`, `sdk-option`), read with Pi's own.
            ...(opts.sessionSkillsDir ? { additionalSkillPaths: [opts.sessionSkillsDir] } : {}),
            // Pi runs in this process, so the environment of the tools it runs is its launch
            // environment: the work unit goes there. Pi has no remote MCP client of its own.
            toolEnv: withWorkUnit(deps.toolEnv(opts.cwd, opts.stateHome, opts.namedEnvironment), opts.workUnitId),
          });
        } catch (err) {
          throw classifyPiFailure(err, ref?.provider ?? null);
        }
        const session = new PiSdkSession(runtime, out, ui, repositories, { model: opts.model, effort: opts.effort });
        own(session);
        session.attach();
        session.bind();
        try {
          signal.throwIfAborted();
          await runtime.session.bindExtensions(ui.context());
          signal.throwIfAborted();
          const first = opts.prompt || opts.standingInstructionsPrompt;
          if (first) {
            opts.assertCanStart?.();
            await session.seed(first);
          }
        } catch (err) {
          if (!signal.aborted) await session.stop();
          throw err;
        }
        return session;
      });
    },
  };
}

/**
 * The exact stored conversation, or an explicit failure.
 *
 * Never a look-alike: a missing session file means the conversation this card is about is
 * gone, and starting a fresh one under the old Mission Control id would give the operator a
 * card whose note, goal and work episode all belong to a conversation that no longer
 * exists. `SdkSpec.launch` rejects rather than degrades, and this is the resume half of it.
 */
async function resumeTarget(sdk: PiSdk, cwd: string, sessionId: string): Promise<string> {
  let path: string | null;
  try {
    path = await sdk.findSessionFile(cwd, sessionId);
  } catch (err) {
    throw new PiSdkError(
      "resume-unavailable",
      `Pi could not read its session store for ${cwd} (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }
  if (!path) {
    throw new PiSdkError(
      "resume-unavailable",
      `Pi no longer holds the session ${sessionId} for ${cwd}`,
    );
  }
  return path;
}

/** The shipped driver. See `HARNESSES.pi.sdk`. */
export const piSdk: SdkSpec = piSdkSpec();
