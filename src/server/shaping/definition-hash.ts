import { createHash } from "node:crypto";
import { canonicalJson, type StoredShaper } from "@shared/shaping.ts";

/**
 * The SHA-256 of a registered shaper's stored entry: its canonical JSON, hex. The config view
 * publishes it as `definitions`, so the review dialog can compare it with the `sha256` a launch
 * recorded. It is the same derivation as the engine's `shaperSha256` for a registered shaper, which
 * the engine keeps as it was; `test/shaping-revisions.test.ts` holds the two equal. A leaf module,
 * so `revisions.ts` need not import the engine.
 */
export function storedDefinitionSha256(stored: StoredShaper): string {
  return createHash("sha256").update(canonicalJson(stored)).digest("hex");
}
