import { readFileSync } from "node:fs";

import { daemonBaseUrl } from "../../mod/daemon-link.ts";
import { missionControlNames } from "./labels.ts";
import { daemonsPath } from "./names.ts";

/**
 * The daemon profiles the Herdr mods read from `mods/mission-control-panels/daemons.json`: which
 * daemons this machine runs (prod, dev), where each is, and how to run its `mctl`. Each install
 * writes its own entry and keeps the others, so `npm run dev:headless-mode` adds `dev` beside `prod`.
 */
export interface DaemonEntry {
  id: string;
  label: string;
  title: string;
  url: string;
  mctl: string[];
  transport?: "installed-mctl";
  key: string;
}

export interface DaemonsFile {
  version: 1;
  daemons: DaemonEntry[];
}

/** The entry for this install: `prod` unless `MISSION_HERDR_APP_LABEL` names the daemon. */
export function daemonEntry(env: NodeJS.ProcessEnv, mctl: readonly string[], key: string): DaemonEntry {
  const names = missionControlNames(env);
  // `mission-control-dev` -> `dev`: the label is whatever follows the base name, so the id is as sanitized as the layout's.
  const label = names.mod === "mission-control" ? "prod" : names.mod.slice("mission-control-".length);
  return {
    id: label,
    label,
    title: names.title,
    url: daemonBaseUrl(env),
    mctl: [...mctl],
    transport: "installed-mctl",
    key,
  };
}

const isEntry = (value: unknown): value is DaemonEntry => {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    typeof entry.label === "string" &&
    typeof entry.title === "string" &&
    typeof entry.url === "string" &&
    typeof entry.key === "string" &&
    Array.isArray(entry.mctl) &&
    entry.mctl.every((part) => typeof part === "string")
  );
};

/** The profiles in `text`; an absent or unreadable file reads as none, so a damaged one is replaced. */
export function parseDaemons(text: string | null): DaemonsFile {
  try {
    const parsed = JSON.parse(text ?? "") as { daemons?: unknown };
    if (Array.isArray(parsed?.daemons)) return { version: 1, daemons: parsed.daemons.filter(isEntry) };
  } catch {
    /* none, or not JSON */
  }
  return { version: 1, daemons: [] };
}

/**
 * The file's text with `entry` in it: replaced where its id is already listed, else appended, the
 * other entries untouched and in order.
 */
export function upsertDaemon(text: string | null, entry: DaemonEntry): string {
  const file = parseDaemons(text);
  const at = file.daemons.findIndex((existing) => existing.id === entry.id);
  if (at >= 0) file.daemons[at] = entry;
  else file.daemons.push(entry);
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** The text of the file under a Herdr app home, or null. */
export function readDaemonsText(home: string): string | null {
  try {
    return readFileSync(daemonsPath(home), "utf8");
  } catch {
    return null;
  }
}
