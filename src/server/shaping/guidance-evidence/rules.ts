import type { GuidanceEvidenceRule } from "@shared/guidance-matching.ts";
import { linesOf } from "./extractors.ts";

/**
 * Configured evidence rules, applied declaratively. This is the only place organization-specific
 * signals can come from: which files to look in, which keys carry the value, which prefix a value
 * must have. Nothing here names a scheme; the rule says all of it.
 */

const MAX_VALUES_PER_FILE = 8;
const UNSAFE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** The tracked paths one rule's `files` entries name, shallowest first. A bare name matches at any depth. */
export function ruleFilePaths(rule: GuidanceEvidenceRule, tracked: readonly string[], limit: number): { paths: string[]; limited: boolean } {
  const exact = new Set(rule.files.filter((file) => file.includes("/")));
  const bare = new Set(rule.files.filter((file) => !file.includes("/")));
  const matches = tracked.filter((path) => exact.has(path) || bare.has(path.slice(path.lastIndexOf("/") + 1)));
  const ordered = matches.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
  return { paths: ordered.slice(0, limit), limited: ordered.length > limit };
}

function depth(path: string): number {
  return path.split("/").length;
}

function fromJson(text: string, rule: GuidanceEvidenceRule): { values: string[]; parseError: boolean } {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { values: [], parseError: true }; }
  const values: string[] = [];
  for (const key of rule.keys) {
    let node: unknown = doc;
    for (const part of key.split(".")) {
      if (UNSAFE_SEGMENTS.has(part) || typeof node !== "object" || node === null || Array.isArray(node) || !Object.hasOwn(node, part)) { node = undefined; break; }
      node = (node as Record<string, unknown>)[part];
    }
    if (typeof node === "string") values.push(node);
    else if (Array.isArray(node)) for (const item of node) if (typeof item === "string") values.push(item);
  }
  return { values, parseError: false };
}

function unquote(value: string): string {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.length >= 2) {
    const close = trimmed.indexOf(quote, 1);
    return close === -1 ? trimmed.slice(1) : trimmed.slice(1, close);
  }
  // An unquoted value ends at a comment.
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function fromLines(text: string, rule: GuidanceEvidenceRule): string[] {
  const keys = new Set(rule.keys);
  const values: string[] = [];
  for (const raw of linesOf(text)) {
    const match = /^\s*(?:-\s+)?([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})\s*[:=]\s*(.*)$/.exec(raw);
    if (!match || !keys.has(match[1]!)) continue;
    const value = unquote(match[2]!);
    if (value !== "") values.push(value);
  }
  return values;
}

/**
 * Owners of an ownership file: every token after a line's path pattern. The rule's required
 * `valuePrefix` is what makes a token an identifier worth reporting, so what counts as a team is
 * entirely the configuration's word.
 */
function fromOwners(text: string): string[] {
  const values: string[] = [];
  for (const raw of linesOf(text)) {
    const line = raw.replace(/\s#.*$/, "").trim();
    if (line === "" || line.startsWith("#")) continue;
    values.push(...line.split(/\s+/).slice(1));
  }
  return values;
}

/** The values a rule reads from one file's text, before any export filter. */
export function applyRule(rule: GuidanceEvidenceRule, text: string): { values: string[]; parseError: boolean; limited: boolean } {
  const read = rule.format === "json" ? fromJson(text, rule)
    : { values: rule.format === "owners" ? fromOwners(text) : fromLines(text, rule), parseError: false };
  const prefix = rule.valuePrefix;
  const kept = prefix === undefined ? read.values : read.values.filter((value) => value.startsWith(prefix));
  const distinct = [...new Set(kept)].sort();
  return { values: distinct.slice(0, MAX_VALUES_PER_FILE), parseError: read.parseError, limited: distinct.length > MAX_VALUES_PER_FILE };
}
