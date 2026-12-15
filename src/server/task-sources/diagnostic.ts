import { scrubSecrets } from "../util/scrub-secrets.ts";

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
      /(\b(?:password|passwd|secret|token|access_token|refresh_token|id_token|api[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi,
      "$1[redacted]",
    )
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, "[redacted]")
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[redacted]");
}
