import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { GeminiTransport } from "@shared/llm.ts";
import type { GeminiGenAiAuth } from "./gemini-sdk.ts";

/**
 * Daemon-process, in-memory advisory Gemini authentication state per transport.
 *
 * Updated strictly in the daemon from terminal workload results (never in the separate
 * provider worker process) and cleared when the operator changes provider or Gemini transport
 * settings. This latch is advisory for Settings readiness UI (`blocksExecution: false`): it
 * never deadlocks a retry after the operator runs `agy login` or rotates an API key.
 */
export type GeminiAuthFailureKind =
  | "signed-out"
  | "interactive-prompt"
  | "unsupported-account"
  | "authentication";

export interface GeminiAuthStateEntry {
  state: "verified" | "failed";
  kind?: GeminiAuthFailureKind;
  message?: string;
  credentialDigest?: string;
  recordedAt: number;
}

const geminiAuthState = new Map<GeminiTransport, GeminiAuthStateEntry>();

/**
 * Stable SHA-256 digest of a Gemini SDK credential configuration (never stores raw secrets).
 * For Vertex AI, includes `GOOGLE_APPLICATION_CREDENTIALS` path and (when readable on disk) a
 * hash of its contents so switching or rotating ADC credential files resets readiness.
 */
export function geminiSdkCredentialDigest(auth: GeminiGenAiAuth, env?: NodeJS.ProcessEnv): string {
  if (auth.kind === "api-key") {
    return createHash("sha256").update(`api-key:${auth.apiKey}`).digest("hex");
  }
  const credentialsPath = env?.GOOGLE_APPLICATION_CREDENTIALS?.trim() ?? "";
  let credentialsContentDigest = "";
  if (credentialsPath) {
    try {
      credentialsContentDigest = createHash("sha256").update(readFileSync(credentialsPath)).digest("hex");
    } catch {
      credentialsContentDigest = "";
    }
  }
  const payload = JSON.stringify({
    kind: "vertex",
    project: auth.project ?? "",
    location: auth.location ?? "",
    credentialsPath,
    credentialsContentDigest,
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function getGeminiAuthState(transport: GeminiTransport): GeminiAuthStateEntry | undefined {
  return geminiAuthState.get(transport);
}

export function recordGeminiAuthFailure(
  transport: GeminiTransport,
  kind: GeminiAuthFailureKind,
  message: string,
  credentialDigest?: string,
): void {
  geminiAuthState.set(transport, {
    state: "failed",
    kind,
    message,
    ...(credentialDigest ? { credentialDigest } : {}),
    recordedAt: Date.now(),
  });
}

export function recordGeminiAuthVerified(
  transport: GeminiTransport,
  credentialDigest?: string,
): void {
  geminiAuthState.set(transport, {
    state: "verified",
    ...(credentialDigest ? { credentialDigest } : {}),
    recordedAt: Date.now(),
  });
}

export function clearGeminiAuthState(transport?: GeminiTransport): void {
  if (transport) geminiAuthState.delete(transport);
  else geminiAuthState.clear();
}
