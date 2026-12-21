import type { FeatureFlagId } from "@shared/feature-flags.ts";
import { terminalPreviewHidden } from "@shared/terminal-previews.ts";
import type { TerminalBackendId } from "@shared/terminal.ts";

// Injected because the feature-flag store opens the database. Every preview reads as off
// until the daemon installs the reader.
let flagReader: (flag: FeatureFlagId) => boolean = () => false;

export function setTerminalPreviewFlagReader(reader: (flag: FeatureFlagId) => boolean): void {
  flagReader = reader;
}

export function terminalPreviewOff(id: TerminalBackendId): boolean {
  return terminalPreviewHidden(id, (flag) => flagReader(flag));
}
