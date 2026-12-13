import { createHash } from "node:crypto";

/** Stable identity of the effective Markdown stored with a reviewed PR draft. */
export function writingDigest(markdown: string): string {
  return createHash("sha256").update(markdown).digest("hex");
}
