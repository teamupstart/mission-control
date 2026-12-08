import { homedir } from "node:os";

/**
 * A home directory an environment variable names, as a harness reads it: trimmed, with a
 * leading `~` expanded to the account's home, or null when the variable is unset or blank.
 */
export function configuredHome(value: string | undefined): string | null {
  const configured = value?.trim();
  return configured ? configured.replace(/^~(?=$|[/\\])/, homedir()) : null;
}
