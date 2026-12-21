import type { AgentType } from "@shared/types.ts";
import type { EnvironmentCheckView } from "@shared/environment-checks.ts";
import type { PipelineProbe } from "@shared/pipeline.ts";
import type { TerminalBackendId, TerminalTargetView } from "@shared/terminal.ts";
import type { SetupBannerDismissal, SetupRemedy, SetupStatus, SetupRuntimeView } from "@shared/setup-catalog.ts";
import type { ExecutableId } from "@shared/executables.ts";
import type { FeatureFlagId } from "@shared/feature-flags.ts";
import type { VoiceModelState } from "@shared/voice.ts";
import type { VoiceMicrophoneReading } from "@shared/voice-models.ts";

import type { EnvironmentDeps } from "../environment/types.ts";
import type { CmuxControl } from "../terminal/cmux.ts";
import type { HerdrProbe } from "../terminal/herdr-client.ts";
import type { HerdrDesktopProbe } from "../terminal/herdr-desktop.ts";
import type { InstalledPluginsRead } from "../plugins/installed-plugins.ts";
import type { RunResult } from "../util/exec.ts";
import type { SetupShaperSignIns } from "./shaper-sign-ins.ts";

/**
 * What one probe established, and the repair that reading specifically needs.
 *
 * `remedy` is an override for this observation only, and it exists because a row can be
 * unsatisfied in more than one way: Herdr not installed wants the install guide, Herdr
 * installed with its server down wants a button that starts the server. Absent - which is
 * every probe but one - the row keeps its catalog remedy, so the catalog stays the single
 * place a dependency's ordinary repair is written.
 */
export interface SetupProbeResult {
  status: SetupStatus;
  remedy?: SetupRemedy;
}

export interface SetupRepositoryIndexRead {
  repoCount: number;
  directories: { path: string; status: string; repoCount: number | null }[];
}

export interface SetupSkillsRead {
  enabled: boolean;
  readable: boolean;
  configured: number;
  directories: string[];
  problems: string[];
}

/** Read-only seams used by the uncached Setup snapshot. */
export interface SetupDeps {
  mcpTrust?(agent: "claude" | "codex" | "gemini"): SetupStatus;
  runtime?(): SetupRuntimeView;
  canInstallPiExtension?(): boolean;
  /** One fresh login-shell PATH snapshot for this explicit machine inspection. */
  refreshPath?(): Promise<void>;
  executableDiagnostic?(id: ExecutableId): Promise<{ path: string; source: string } | null>;
  environment: EnvironmentDeps;
  /** Pi's configured agent directory; omitted fixtures use their isolated environment home. */
  piAgentDir?: string;
  agentBin(agent: AgentType): string;
  installedBackend(id: TerminalBackendId): Promise<string | null>;
  /** An adapter-level host refusal that must win before installation probing. */
  backendUnsupported?(id: TerminalBackendId): string | null;
  /** Whether Herdr's default server is up, which installation alone does not answer. */
  herdrServer(): Promise<HerdrProbe>;
  /** Whether the cmux app is open AND admitting the daemon, neither of which installation answers. */
  cmuxControl(): Promise<CmuxControl>;
  /** Whether Herdr Desktop's core answers and its window is open. Absent reads as unknown. */
  herdrDesktop?(): Promise<HerdrDesktopProbe>;
  ghBin(): string;
  /** The daemon's own environment. Absent reads as empty. */
  processEnv?(): NodeJS.ProcessEnv;
  /**
   * Which of these variables the operator's login shell sets, never their values. Absent
   * means the login shell is not consulted.
   */
  loginShellVariableNames?(names: readonly string[]): Promise<string[]>;
  /** Jira sites the configured acli task sources read, as bare hosts. */
  acliSourceSites?(): string[];
  resolveBinPath(bin: string): Promise<string | null>;
  /** `timeoutMs` overrides the unmanaged default, for a probe that shares another caller's budget. */
  runCommand(bin: string, argv: string[], managedEnv?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<RunResult>;
  installedPlugins(): Promise<InstalledPluginsRead>;
  skills(): SetupSkillsRead;
  conductorProbe(): Promise<PipelineProbe>;
  /**
   * Whether the hidden ai-conductor integration is reported. Defaults to the daemon's switch
   * (`server/pipelines/availability.ts`); a test may answer for itself.
   */
  conductorIntegration?(): boolean;
  /**
   * Whether a preview flag resolves on. Defaults to the daemon's flag store; a test may answer
   * for itself. A family that follows a flag (Voice) is probed and listed only while it is on.
   */
  flagEnabled?(id: FeatureFlagId): boolean;
  /** The speech model's state, for the `voice-model` row. Defaults to the daemon's manager. */
  voiceModel?(): VoiceModelState;
  /**
   * The microphone permission the latest listener hello or shell report gave, for the
   * `voice-microphone` row, or null when neither has reported. Defaults to the voice state store.
   */
  voiceMicrophone?(): VoiceMicrophoneReading | null;
  factoryKeyPresent?(): Promise<boolean>;
  terminalTargets(): TerminalTargetView[];
  /** The repository index this daemon walks: how many checkouts it found, and where it looked. */
  repositoryIndex(): Promise<SetupRepositoryIndexRead>;
  environmentChecks(deps: EnvironmentDeps): Promise<EnvironmentCheckView[]>;
  /**
   * Shaper sign-in's state, for the `shaper-sign-ins` row. Absent in a fixture, which then has no
   * Sign-ins row; the daemon's defaults read the live service and the shapers folder.
   */
  shaperSignIns?: SetupShaperSignIns;
  readBannerDismissal(): SetupBannerDismissal;
  writeBannerDismissal(dismissal: SetupBannerDismissal): void;
}
