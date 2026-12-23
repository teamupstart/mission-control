import { randomUUID } from "node:crypto";
import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MISSION_MCP_ALLOWED_CALLS_ENV, parseMissionMcpAllowedCalls } from "@shared/mission-mcp-calls.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { MISSION_SESSION_ID_ENV, SCOUT_SESSION_LOCATOR_ENV } from "@shared/harness-runtime.mjs";
import type { MissionMcpTool, verifyMissionMcpTools } from "../mission-mcp.ts";
import { CompactionError, type CompactionResult } from "../harness/compaction.ts";
import { FactoryCompactionError, FactorySelectionError, withFactorySession, type FactoryMissionMcp, type FactorySession } from "../factory-sdk.ts";
import { FactoryStartupError, factoryConnection } from "./startup.ts";
import { injectionFingerprint } from "../injections.ts";
import { EventStream } from "../sdk/event-stream.ts";
import type { LaunchedSdkSession, SdkLaunchOptions, SdkSpec, SdkTurn, SdkUsage, SessionRequestAnswer } from "../harness/types.ts";
import { FactoryDiagnostic, FactoryMissionToolsError } from "./diagnostics.ts";
import { FactoryEvidence } from "./evidence.ts";
import { FactoryInbox, type FactoryMissionTools } from "./inbox.ts";
import { openFactoryTranscript } from "./transcript.ts";

interface FactorySdkConfig {
  enabled(): boolean;
  stateDir: string | (() => string);
  binary?: string | (() => string);
  /** Offline seam for the built-bundle handshake. */
  verifyMissionTools?: typeof verifyMissionMcpTools;
  missionReadyTimeoutMs?: number;
}

function validateLaunch(opts: SdkLaunchOptions): void {
  if (opts.permissionMode !== null || opts.advisorModel != null
    || opts.scriptedAgent || opts.namedEnvironment || opts.residentStateDir != null || opts.residentCompaction
    || opts.builtinTools || opts.systemSandbox || opts.contextPreflight || opts.deferResidentOpening
    // The base retired this launch field; keep refusing it if a legacy caller still supplies it.
    || ("residentWorkspace" in opts && opts.residentWorkspace)
    || opts.residentMcp || opts.missionToolCaller || opts.missionToolsRequired
    || opts.preapprovedMissionTools?.length || opts.extraDirs.length || opts.sessionSkillsDir != null
    || opts.standingInstructions || opts.standingInstructionsPrompt) {
    throw new Error("Unsupported Factory Droid launch options.");
  }
  if (opts.resume !== null && (!z.uuidv4().safeParse(opts.resume).success || opts.prompt)) {
    throw new Error("Factory resume needs a native session ID and no initial prompt.");
  }
}

/**
 * Register only Mission's own descriptor, bound to this Mission session and restricted to the
 * calls the capability declares. The checks refuse a registration that is broader than the
 * approved subset or that carries Factory's key. Throws before any Droid process or home exists.
 */
async function missionLaunch(opts: SdkLaunchOptions, apiKey: string, config: FactorySdkConfig): Promise<{
  registration: FactoryMissionMcp;
  approvals: FactoryMissionTools;
} | null> {
  const descriptor = opts.mcp;
  if (!descriptor) return null;
  // Loaded on use: the module resolves the daemon's state directory when it is first imported.
  const mission = await import("../mission-mcp.ts");
  const declared = capabilitiesFor("factory").scopedMissionMcp?.calls;
  const calls = parseMissionMcpAllowedCalls(descriptor.env[MISSION_MCP_ALLOWED_CALLS_ENV]);
  const exact = declared && calls && calls.length === declared.length && declared.every((call) => calls.includes(call));
  if (descriptor.serverName !== mission.MISSION_MCP_SERVER_NAME || !exact
    || !descriptor.env[MISSION_SESSION_ID_ENV] || !descriptor.env[SCOUT_SESSION_LOCATOR_ENV]
    || JSON.stringify(descriptor).includes(apiKey)) {
    throw new Error("Factory Droid accepts only Mission Control's session-scoped tool registration.");
  }
  const tools = [...new Set(calls.map((call) => call.split(":")[0]!))];
  // The probe overlays this env on the daemon's, which may carry the Factory key.
  const probed = { ...descriptor, env: { ...descriptor.env, FACTORY_API_KEY: "" } };
  const checked = await (config.verifyMissionTools ?? mission.verifyMissionMcpTools)(tools as MissionMcpTool[], probed);
  if (!checked.ok) throw new FactoryMissionToolsError(checked.reason, checked.cause !== "missing-tools");
  return {
    registration: {
      server: {
        name: descriptor.serverName, command: descriptor.command, args: descriptor.args,
        // An empty value replaces an inherited key in the child's environment.
        env: { ...descriptor.env, FACTORY_API_KEY: "" },
      },
      tools,
      ...(config.missionReadyTimeoutMs === undefined ? {} : { readyTimeoutMs: config.missionReadyTimeoutMs }),
    },
    approvals: { serverName: descriptor.serverName, tools: new Set(tools) },
  };
}

// Supervisor stateHome is disposable and replaced on resume. Droid keeps native
// history under HOME, so give each native UUID a private, durable directory.
async function factoryHome(stateDir: string, id: string, fresh: boolean): Promise<string> {
  const home = join(stateDir, `factory-droid-${id}`);
  if (fresh) await mkdir(home, { mode: 0o700 });
  const stat = await lstat(home);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error("Factory Droid requires a private session home.");
  }
  return home;
}

interface ActiveTurn {
  inbox: FactoryInbox;
  abort: AbortController;
  accepted: Promise<"started">;
  interrupt?: Promise<void>;
}

interface TurnCompletion {
  usage: SdkUsage | null;
  activity: string | null;
}

type Transcript = ReturnType<typeof openFactoryTranscript>;
const RECENT_TOOL_IDS = 1024;

class FactoryDriver implements LaunchedSdkSession {
  readonly events = new EventStream();
  readonly recoveryProcessId: number | null;
  acceptedPromptFingerprint: string | null = null;
  readonly setPermissionMode = null;
  readonly setModel = null;
  readonly setEffort = null;
  readonly clearContext = null;
  private active: ActiveTurn | null = null;
  private unrecordedCompletion: TurnCompletion | null = null;
  private stopping = false;
  private compacting = false;
  private readonly toolIds = new Set<string>();

  constructor(
    private readonly session: FactorySession,
    private readonly transcript: Transcript,
    private readonly apiKey: string,
    private readonly missionTools: FactoryMissionTools | undefined,
    private readonly release: () => void,
    readonly runtimeClosed: Promise<void>,
  ) {
    this.recoveryProcessId = session.pid;
    for (const id of transcript.recentToolIds) this.seenTool(id);
    this.events.emit({
      kind: "bound", agentSessionId: session.id, modelId: session.modelId,
      transcriptPath: transcript.path, pid: session.pid,
    });
    session.signal.addEventListener("abort", release, { once: true });
  }

  private seenTool(id: string): boolean {
    if (this.toolIds.has(id)) return true;
    this.toolIds.add(id);
    if (this.toolIds.size > RECENT_TOOL_IDS) this.toolIds.delete(this.toolIds.values().next().value!);
    return false;
  }

  async start(prompt: string): Promise<void> {
    if (prompt) {
      await this.send({ text: prompt });
      this.acceptedPromptFingerprint = injectionFingerprint(prompt);
    } else {
      this.events.emit({ kind: "state", state: "idle", activity: null });
    }
  }

  async sendIfIdle(turn: SdkTurn): Promise<"started" | null> {
    if (this.stopping || this.session.signal.aborted) throw new Error("Factory Droid is closed.");
    return this.active || this.compacting ? null : this.send(turn);
  }

  /** Idle only: a turn, a pending request, or another compaction refuses it before the wire. */
  async compact(focus: string): Promise<CompactionResult> {
    if (this.stopping || this.session.signal.aborted) throw new CompactionError("Factory Droid is closed.", false);
    if (this.active || this.compacting) throw new CompactionError("Factory Droid is busy.");
    this.compacting = true;
    try {
      const { contextTokens, contextWindow } = await this.session.compact(focus.trim() || undefined);
      this.events.emit({ kind: "compacted" });
      return { contextTokens, contextWindow };
    } catch (error) {
      // Any failure after the request left closed the transport, so the session is not retryable.
      const message = error instanceof FactoryCompactionError ? error.message : "Factory compaction was not confirmed.";
      if (this.session.signal.aborted) this.release();
      throw new CompactionError(message, !this.session.signal.aborted);
    } finally {
      this.compacting = false;
    }
  }

  async send(turn: SdkTurn): Promise<"started"> {
    if (this.stopping || this.session.signal.aborted) throw new Error("Factory Droid is closed.");
    if (this.active || this.compacting) throw new Error("Factory Droid is busy.");
    if (turn.images?.length || turn.clientMessageId !== undefined || !turn.text.trim()) {
      throw new Error("Factory Droid requires a plain text turn.");
    }

    let accept!: (started: "started") => void;
    let reject!: (error: Error) => void;
    const accepted = new Promise<"started">((resolve, fail) => { accept = resolve; reject = fail; });
    const current: ActiveTurn = { inbox: new FactoryInbox(this.missionTools), abort: new AbortController(), accepted };
    this.active = current;
    // Droid can emit evidence before acknowledging the send. Accumulate in the same
    // bounded turn either way; only acknowledgement can publish it or write history.
    const evidence = new FactoryEvidence(this.session.id, this.apiKey, (id) => this.seenTool(id));
    let usage: SdkUsage | null = null;
    let failure: string | null = null;
    void this.session.sendText(turn.text, {
      signal: current.abort.signal,
      inbox: current.inbox,
      onAccepted: () => {
        this.transcript.start(turn.text, evidence);
        accept("started");
        this.events.emit({ kind: "state", state: "working", activity: null });
        current.inbox.accept((event) => this.events.emit(event));
      },
      onEvidence: (event) => evidence.observe(event),
      onFailure: (diagnosis) => { failure = diagnosis; },
      onUsage: (tokens) => {
        usage = {
          input: tokens.inputTokens, output: tokens.outputTokens, cacheRead: tokens.cacheReadTokens,
          cacheWrite: tokens.cacheCreationTokens, reasoningOutput: tokens.thinkingTokens,
          modelId: this.session.modelId, costUsd: null,
        };
      },
    }).then(async (outcome) => {
      // An interrupt's reply can trail the completion notification. Keep the
      // transport reserved until both arrive, so the next turn cannot race it.
      if (current.interrupt) await current.interrupt;
      if (this.stopping || this.session.signal.aborted) return;
      const activity = outcome === "failed" ? failure : outcome === "interrupted" ? "Interrupted" : null;
      const completion = { usage, activity };
      try {
        this.transcript.finish();
      } catch {
        // Droid confirmed completion. Retire the driver, but let close retry
        // the settled reply before reporting completion to the supervisor.
        this.unrecordedCompletion = completion;
        this.release();
        return;
      }
      this.completeTurn(completion);
    }).catch((error: unknown) => {
      // Never manufacture turn_done after a lost connection. The supervisor
      // needs the unfinished turn on restore. A prior acceptance stays valid.
      reject(error instanceof FactoryDiagnostic ? error : new Error("Factory did not acknowledge the message."));
      this.release();
    });
    return accepted;
  }

  private completeTurn({ usage, activity }: TurnCompletion): void {
    this.active = null;
    this.events.emit({ kind: "turn_done", usage });
    this.events.emit({ kind: "state", state: "idle", activity });
  }

  async interrupt(): Promise<void> {
    const turn = this.active;
    if (!turn || this.stopping) return;
    await turn.accepted;
    if (turn !== this.active || this.stopping) return;
    turn.inbox.close(true);
    turn.interrupt ??= this.session.interrupt();
    await turn.interrupt;
  }

  async answer(requestId: string, answer: SessionRequestAnswer): Promise<void> {
    if (!this.active || this.stopping || this.session.signal.aborted) throw new Error("Factory has no pending request.");
    this.active.inbox.answer(requestId, answer);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.active?.inbox.close();
    this.active?.abort.abort();
    this.release();
    await this.runtimeClosed;
  }

  exited(): void {
    const diagnostic = this.session.signal.reason;
    let reason = this.stopping ? "Factory Droid stopped."
      : diagnostic instanceof FactoryDiagnostic ? diagnostic.message : "Factory Droid ended unexpectedly.";
    try {
      this.transcript.close();
      if (this.unrecordedCompletion) {
        this.completeTurn(this.unrecordedCompletion);
        reason = "Factory Droid stopped after it recovered a failed transcript write.";
      }
    } catch {
      reason = "Factory Droid exited and could not finish writing its transcript.";
    }
    this.unrecordedCompletion = null;
    this.active = null;
    this.events.emit({ kind: "exited", resumable: true, reason });
    this.events.end();
  }
}

/** Adapt the managed native conversation; Dispatch remains gated on the credential boundary (#2393). */
export function createFactorySdk(config: FactorySdkConfig): SdkSpec {
  return {
    answersRequests: true,
    async launch(opts) {
      validateLaunch(opts);
      const binary = typeof config.binary === "function" ? config.binary() : config.binary;
      const stateDir = typeof config.stateDir === "function" ? config.stateDir() : config.stateDir;
      const connection = await factoryConnection({ stateDir, binary, enabled: config.enabled() });
      const mission = await missionLaunch(opts, connection.apiKey, config);
      const id = opts.resume ?? randomUUID();
      const home = await factoryHome(stateDir, id, opts.resume === null);

      // withFactorySession owns cleanup. Its callback stays open while the
      // handle is live, including idle time between turns.
      return new Promise<LaunchedSdkSession>((resolve, reject) => {
        let release!: () => void;
        const done = new Promise<void>((finish) => { release = finish; });
        let driver: FactoryDriver | undefined;
        let handedOff = false;
        const runtimeClosed: Promise<void> = withFactorySession({
          ...connection, home, cwd: opts.cwd, managedId: id, operatorRequests: true, resumeId: opts.resume ?? undefined,
          missionMcp: mission?.registration,
          model: opts.model ?? undefined, reasoningEffort: opts.effort ?? undefined,
          childOwner: opts.childOwner, traceContext: opts.traceContext, workUnitId: opts.workUnitId,
        }, async (session) => {
          driver = new FactoryDriver(session, openFactoryTranscript(home, connection.apiKey), connection.apiKey, mission?.approvals, release, runtimeClosed);
          await driver.start(opts.prompt);
          handedOff = true;
          resolve(driver);
          await done;
        }).catch(async (error: unknown) => {
          if (!handedOff) {
            driver?.exited();
            driver = undefined;
            if (opts.resume === null) {
              // Transport has drained. No published session can reference this new home.
              await rm(home, { recursive: true, force: true }).catch((cleanupError: unknown) => {
                // Report the filesystem error code, not an arbitrary error message.
                const code = (cleanupError as NodeJS.ErrnoException | null)?.code;
                const suffix = code && /^E[A-Z0-9_]+$/u.test(code) ? ` (${code})` : "";
                console.warn(`[factory] could not remove failed startup home ${home}${suffix}`);
              });
            }
          }
          reject(error instanceof FactorySelectionError || error instanceof FactoryDiagnostic
            ? error : new FactoryStartupError("startup"));
        }).finally(() => driver?.exited());
      });
    },
  };
}
