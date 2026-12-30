import { PRIVATE_KEY_HEADER } from "@shared/secret-shapes.ts";
import { scrubCodeSecrets } from "../../util/scrub-secrets.ts";
export {
  approvedPath,
  matchesGlob,
  INSPECTOR_DENY_PATHS,
} from "@shared/repository-policy.ts";

/** Scrubbing must not shift repository line coordinates (notably multi-line PEM blocks). */
export function scrubRepositoryText(text: string): string {
  const scrubbed = scrubCodeSecrets(text);
  // Any private-key header hides every nonempty line, preserving coordinates
  // even when a missing end delimiter defeats ordinary block scrubbing.
  if (!PRIVATE_KEY_HEADER.test(text) && text.split("\n").length === scrubbed.split("\n").length) return scrubbed;
  return text
    .split("\n")
    .map((line) => (line.length ? "[redacted]" : ""))
    .join("\n");
}
