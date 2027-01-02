// Hand-written types for harness-runtime.mjs so the TypeScript consumers
// (src/server/config.ts, src/mcp/server.ts, vite.config.ts) can import it.

export function envVar(suffix: string, env?: Readonly<Record<string, string | undefined>>): string | undefined;

export const PORT: number;
export const HOST: string;
export const BASE_URL: string;

export const STATE_DIRS: readonly string[];
export function stateDir(): string;
export function resolveStateDir(env: Readonly<Record<string, string | undefined>>, home: string): string;
export function runtimeDir(home?: string): string;
export function agentStateRoot(home?: string): string;
export function legacyAgentStateRoot(): string;
export function migrateStateDir(): { from: string; to: string } | null;
export function desktopVoiceEndpointPath(home?: string, port?: number): string;
export function desktopLinkPath(home?: string, port?: number): string;
export function tokenPath(): string;
export const MISSION_API_TOKEN_ENV: string;
export const MISSION_API_TOKEN_FILE_ENV: string;
export const AGENT_CAPABILITIES_DIR_ENV: string;
export function readToken(): string;
export type ResolvedClientToken =
  | { ok: true; token: string; source: "env" | "state" }
  | { ok: true; token: string; source: "file"; path: string }
  | { ok: false; token: ""; source: "file"; path: string; code: string; message: string };
export function resolveClientToken(env?: Readonly<Record<string, string | undefined>>): ResolvedClientToken;
export function readClientToken(): string;
export function ensureToken(): string;
export const SCOUT_SUBMISSION_CREDENTIAL_HEADER: string;
export const SCOUT_SUBMISSION_CREDENTIAL_ENV: string;
export const SCOUT_SUBMISSION_CREDENTIAL_FILE_ENV: string;
export const SCOUT_SESSION_LOCATOR_ENV: string;
export const MISSION_SESSION_ID_ENV: string;
export const MISSION_PI_DISPATCH_INSTRUCTIONS_ENV: "MISSION_PI_DISPATCH_INSTRUCTIONS";
export const MISSION_AGENT_SESSION_ID_ENV: string;
export function daemonAgentCapabilitiesRoot(home?: string): string;
export function clientAgentCapabilitiesRoot(): string;
export function scoutSubmissionCredentialPath(cwd: string): string;
export function isolatedScoutSubmissionCredentialPath(cwd: string, home?: string): string;
export function readScoutSubmissionCredential(cwd: string): string;
export function sessionScoutCredentialDirectory(home?: string): string;
export function legacySessionScoutCredentialDirectory(): string;
export function sessionScoutCredentialPath(identity: string, home?: string): string;
export function legacySessionScoutCredentialPath(identity: string): string;
export function readSessionScoutSubmissionCredential(cwd: string): string;

export interface TerminalEnv {
  tmuxPane: string | undefined;
  weztermPane: string | undefined;
  itermSession: string | undefined;
  termProgram: string | undefined;
  /** Where the daemon's walk to the calling agent process starts. */
  agentPid: number | undefined;
}

export function captureTerminalEnv(options?: { inProcess?: boolean }): TerminalEnv;
