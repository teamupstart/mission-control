import type { PersonaTransportFailure } from "@shared/workflow-lifecycle.ts";
import { isTokenExhaustion, providerFailureKind } from "../llm/provider-failure.ts";

const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const CONNECTION_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN", "UND_ERR_SOCKET"]);

export const PERSONA_INFRASTRUCTURE_COOL_OFFS_MS = [5 * 60_000, 15 * 60_000] as const;

/** Classify a thrown transport error while its typed cause is still available. */
export function classifyPersonaTransport(error: unknown): PersonaTransportFailure | null {
  if (!(error instanceof Error)) return null;
  const provider = providerFailureKind(error);
  if ((provider && provider !== "retryable") || isTokenExhaustion(error.message)) return null;
  const fault = error.cause instanceof Error ? error.cause : error;
  const code = "code" in fault && typeof fault.code === "string" ? fault.code : "";
  if (fault.name === "TimeoutError" || TIMEOUT_CODES.has(code)) return "timeout";
  if (CONNECTION_CODES.has(code)) return "connection";
  if (/^(?:(?:codex (?:exec|sdk run)|gemini (?:sdk|headless) run|Claude Agent SDK one-shot) timed out|(?:request|connection) timed out)(?:[.!]|$)/i.test(error.message)) return "timeout";
  if (/^(?:socket hang up|connection (?:reset|refused|closed)|stream disconnected before completion)(?:[.!:]|$)/i.test(error.message)) return "connection";
  return null;
}

const PROVIDER_TRANSPORT_CODES = { timeout: "persona_provider_timeout", connection: "persona_provider_connection" } as const;
const LOCAL_TRANSPORT_CODES = { timeout: "persona_transport_timeout", connection: "persona_transport_connection" } as const;

export function personaTransportCode(failure: PersonaTransportFailure, provider: boolean): string {
  return (provider ? PROVIDER_TRANSPORT_CODES : LOCAL_TRANSPORT_CODES)[failure];
}

export function personaTransportFailure(code: string | null): PersonaTransportFailure | null {
  if (code === LOCAL_TRANSPORT_CODES.timeout || code === PROVIDER_TRANSPORT_CODES.timeout) return "timeout";
  if (code === LOCAL_TRANSPORT_CODES.connection || code === PROVIDER_TRANSPORT_CODES.connection) return "connection";
  return null;
}

export const PERSONA_PROVIDER_RETRY_CODES = ["persona_provider_retryable", ...Object.values(PROVIDER_TRANSPORT_CODES)];

export function isPersonaProviderRetry(code: string | null): boolean {
  return code !== null && PERSONA_PROVIDER_RETRY_CODES.includes(code);
}
