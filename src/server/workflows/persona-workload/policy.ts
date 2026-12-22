import { PRIVATE_KEY_HEADER } from "@shared/secret-shapes.ts";
import { scrubSecrets } from "../../util/scrub-secrets.ts";
export {
  approvedPath,
  matchesGlob,
  INSPECTOR_DENY_PATHS,
} from "@shared/repository-policy.ts";

/** Scrubbing must not shift repository line coordinates (notably multi-line PEM blocks). */
export function scrubRepositoryText(text: string): string {
  const scrubbed = scrubSecrets(text);
  // An unterminated key has no closing delimiter for the ordinary scrubber.
  // Preserve coordinates but expose no lines from a potentially partial key.
  if (!PRIVATE_KEY_HEADER.test(text) && text.split("\n").length === scrubbed.split("\n").length) return scrubbed;
  return text
    .split("\n")
    .map((line) => (line.length ? "[redacted]" : ""))
    .join("\n");
}
