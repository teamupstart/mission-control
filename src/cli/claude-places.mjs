import { join } from "node:path";

/**
 * The places Claude Code puts itself that are often missing from a GUI-launched `PATH`.
 * One owner for the list: `mctl setup` (`claude-cli.ts`) and `npm run dev:headless-mode`
 * (`scripts/dev-headless-mode.mjs`) both read it, so the binary setup verifies is the one the
 * dev launcher opens. Plain ESM so the script can import it without a TypeScript loader.
 */
export function knownClaudePlaces(home) {
  const places = ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"];
  if (home) places.unshift(join(home, ".claude", "local", "claude"), join(home, ".local", "bin", "claude"), join(home, ".npm-global", "bin", "claude"));
  return places;
}
