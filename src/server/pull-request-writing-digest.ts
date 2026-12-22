import { createHash } from "node:crypto";

/** Stable identity of the effective Markdown for the Pull Request skill. */
export function writingDigest(markdown: string): string {
  return createHash("sha256").update(markdown).digest("hex");
}
