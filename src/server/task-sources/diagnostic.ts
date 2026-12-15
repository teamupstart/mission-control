import { scrubSecrets } from "../util/scrub-secrets.ts";

/** True when a token following `Basic ` looks like a Basic-auth credential rather than English prose. */
function looksLikeBasicCredential(candidate: string): boolean {
  if (/[0-9+/=]/.test(candidate)) return true;
  if (!/^[A-Za-z][a-z]+$/.test(candidate)) return true;
  try {
    const decoded = Buffer.from(candidate, "base64").toString("utf8");
    if (decoded.length >= 2 && /^[\x20-\x7e]*:[\x20-\x7e]*$/.test(decoded)) return true;
  } catch {
    // Ignore decode failures for non-base64 text.
  }
  return false;
}

/**
 * Scrub credential, token, email, and SSN-like shapes from provider error text before storing
 * it in SQLite, logging it, or returning it to the dashboard. Shared across providers so
 * GitHub, Jira REST, and acli diagnostics follow the same privacy boundary.
 */
export function sanitizeProviderDiagnostic(text: string): string {
  return scrubSecrets(text)
    .replace(
      /(\bauthorization\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gi,
      "$1[redacted]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "Bearer [redacted]")
    .replace(
      /\b(Basic\s+)([A-Za-z0-9+/=_-]{4,})(?=$|[\s"',;)}\]])/gi,
      (match, prefix: string, candidate: string) =>
        looksLikeBasicCredential(candidate) ? `${prefix}[redacted]` : match,
    )
    .replace(
      /(\b(?:password|passwd|secret|token|access_token|refresh_token|id_token|api[_-]?key|client[_-]?secret|auth[_-]?token)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi,
      "$1[redacted]",
    )
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, "[redacted]")
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[redacted]");
}
