import { scrubSecrets } from "../../util/scrub-secrets.ts";

/**
 * The export policy's text and path filters. Everything a repository says is untrusted data, and
 * nothing leaves the collector unless it passes here first: default-deny, applied locally before
 * anything is serialized. What a filter removes is counted and never named.
 */

/** What the policy removed, as counts. The same shape as the package's `filtered` section. */
export interface FilteredCounts {
  paths: number;
  signals: number;
  secrets: number;
  contacts: number;
  absolutePaths: number;
}

export function newFilteredCounts(): FilteredCounts {
  return { paths: 0, signals: 0, secrets: 0, contacts: 0, absolutePaths: 0 };
}

const REMOVED = "[removed]";
const REDACTED_MARK = "[redacted]";

// Every quantifier below is bounded or sits behind a fixed anchor, so none can backtrack
// quadratically over an untrusted file on the daemon's event loop.
const URL = /\b[A-Za-z][A-Za-z0-9+.-]{1,15}:\/\/[^\s<>"'`)\]]*/g;
const WWW = /(?<![\w.-])www\.[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+[^\s<>"'`)\]]*/gi;
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+/g;
const PHONE = /(?<![\w.])(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w])|(?<![\w.])\+\d[\d ().-]{8,16}\d(?![\w])/g;
// Any absolute path with two or more segments, wherever it points, and the usual system roots alone. A relative path or a scoped
// package name never matches, because the slash there follows a word character.
const UNIX_ABSOLUTE = /(?<![\w.:/~@-])(?:\/(?:Users|home|var|etc|opt|usr|tmp|private|mnt|root|srv|Volumes|Library|Applications|System|nix|proc|dev|bin|sbin)(?:\/[^\s"'`<>)\]]*)?|\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>)\]]+)+|~\/[^\s"'`<>)\]]*)/g;
const WINDOWS_ABSOLUTE = /(?<![\w])[A-Za-z]:[\\/][^\s"'`<>)\]]*|\\\\[\w.$-]{1,64}\\[^\s"'`<>)\]]*/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

function replaceCounting(text: string, pattern: RegExp, count: (n: number) => void): string {
  let found = 0;
  const next = text.replace(pattern, () => { found++; return REMOVED; });
  if (found > 0) count(found);
  return next;
}

function occurrences(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count++;
  return count;
}

/**
 * `text` with credentials, URLs, personal contacts and absolute paths replaced, and every
 * control character other than a line break or tab removed. `knownRoots` are literal absolute
 * paths of this machine (the checkout) that are removed wherever they appear.
 */
export function scrubText(text: string, counts: FilteredCounts, knownRoots: readonly string[] = []): string {
  let out = text.replace(/\r\n?/g, "\n").replace(CONTROL, "");
  const marksBefore = occurrences(out, REDACTED_MARK);
  out = scrubSecrets(out);
  const secrets = occurrences(out, REDACTED_MARK) - marksBefore;
  if (secrets > 0) counts.secrets += secrets;
  for (const known of knownRoots) {
    if (known.length < 2) continue;
    const found = occurrences(out, known);
    if (found === 0) continue;
    out = out.split(known).join(REMOVED);
    counts.absolutePaths += found;
  }
  out = replaceCounting(out, URL, (n) => { counts.contacts += n; });
  out = replaceCounting(out, WWW, (n) => { counts.contacts += n; });
  out = replaceCounting(out, EMAIL, (n) => { counts.contacts += n; });
  out = replaceCounting(out, PHONE, (n) => { counts.contacts += n; });
  out = replaceCounting(out, UNIX_ABSOLUTE, (n) => { counts.absolutePaths += n; });
  out = replaceCounting(out, WINDOWS_ABSOLUTE, (n) => { counts.absolutePaths += n; });
  return out;
}

/**
 * A short value as a signal may carry it, or null. Anything the scrubber would change, or that is
 * long, multi-line or shaped like an opaque token, is refused whole rather than rewritten: a
 * rewritten identifier is no longer the identifier. Counts go to `counts` either way.
 */
export function safeValue(value: string, counts: FilteredCounts, knownRoots: readonly string[] = []): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) { counts.signals++; return null; }
  const probe = newFilteredCounts();
  const scrubbed = scrubText(trimmed, probe, knownRoots);
  counts.secrets += probe.secrets;
  counts.contacts += probe.contacts;
  counts.absolutePaths += probe.absolutePaths;
  if (scrubbed !== trimmed || /[\n\t]/.test(trimmed) || opaqueToken(trimmed)) { counts.signals++; return null; }
  return trimmed;
}

/** A long unbroken run of mixed letters and digits is far more often a key or a hash than a name. */
function opaqueToken(value: string): boolean {
  if (value.length < 24 || /[\s/:._@-]/.test(value)) return false;
  return /[A-Za-z]/.test(value) && /\d/.test(value);
}

/** Longest `text` the way a UTF-8 limit counts it, cut between characters. */
export function clipBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  let end = Math.min(text.length, limit);
  while (end > 0 && Buffer.byteLength(text.slice(0, end)) > limit) end--;
  // Never end inside a surrogate pair.
  const last = text.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

/* ------------------------------------------------------------------------------- paths */

/** Directories no tracked path may pass through: their contents are never listed, read or named. */
const SENSITIVE_DIRS = new Set([
  ".git", ".ssh", ".aws", ".gnupg", ".gpg", ".kube", ".azure", ".gcloud", ".docker", ".secrets", "secrets", ".password-store",
]);

/** Dependency, build output and generated trees: not first-party structure, so never described. */
export const EXCLUDED_TREES = new Set([
  "node_modules", "bower_components", "vendor", "dist", "build", "target", ".venv", "venv", "__pycache__", "third_party",
  "third-party", "generated", "__generated__", ".next", ".nuxt", ".gradle", ".terraform", "coverage", "site-packages", "pods",
  ".tox", ".mypy_cache", ".pytest_cache", ".cache", ".idea", ".vscode",
]);

const SECRET_NAME = [
  /^\.env(?:$|\.)/i,
  /\.(?:pem|key|p12|pfx|p8|jks|keystore|ppk|gpg|asc|secret|secrets|tfstate|tfvars)$/i,
  /\.tfstate\.backup$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/i,
  /^(?:credentials?|secrets?)(?:$|[._-])/i,
  /(?:^|[._-])(?:secrets?|credentials?|passwords?|passwd)(?:[._-]|$)/i,
  /^kubeconfig/i,
  /^\.(?:npmrc|netrc|pypirc|htpasswd|git-credentials|dockercfg)$/i,
  /service[-_]?account.*\.json$/i,
];

/** The reasons a tracked path never reaches the package. */
export type PathVerdict = "ok" | "secret" | "sensitive" | "hostile" | "absolute" | "excluded";

/** One decision per tracked path. The same function runs for every path before anything uses it. */
export function classifyPath(path: string): PathVerdict {
  if (path.length === 0 || path.length > 256) return "hostile";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.includes("\\")) return "absolute";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff\ufffd]/.test(path)) return "hostile";
  const segments = path.split("/");
  if (segments.some((part) => part === "" || part === "." || part === ".." || part.length > 128)) return "hostile";
  if (path.includes("://") || EMAIL_SHAPE.test(path)) return "hostile";
  const lower = segments.map((part) => part.toLowerCase());
  if (lower.some((part) => SENSITIVE_DIRS.has(part))) return "sensitive";
  const base = segments[segments.length - 1]!;
  if (SECRET_NAME.some((pattern) => pattern.test(base))) return "secret";
  if (lower.slice(0, -1).some((part) => EXCLUDED_TREES.has(part)) || (segments.length === 1 && EXCLUDED_TREES.has(lower[0]!))) return "excluded";
  return "ok";
}

const EMAIL_SHAPE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}\.[A-Za-z]{2,}/;
